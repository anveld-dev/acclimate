use super::{
    ACTIVE_ROUND_STATES, find_loop,
    optimizer::{self, CallKey, Kind},
    round,
};
use crate::AppState;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::task::{Id, JoinSet};
use uuid::Uuid;

pub async fn learning_worker(s: AppState) {
    let _lifetime = s.runtime.worker_started();
    let mut retry_after = HashMap::new();
    let mut next_sweep = Instant::now();
    let mut tasks = JoinSet::new();
    let mut held = HashMap::new();
    while !s.runtime.is_draining() {
        while let Some(result) = tasks.try_join_next_with_id() {
            match result {
                Ok((id, result)) => {
                    held.remove(&id);
                    if let Err(error) = result {
                        eprintln!("learning optimizer task failed: {error}");
                    }
                }
                Err(error) => {
                    held.remove(&error.id());
                    eprintln!("learning optimizer task ended: {error}");
                }
            }
        }
        if Instant::now() >= next_sweep {
            next_sweep = Instant::now() + Duration::from_secs(5);
            if let Err(error) = sweep(&s, held.values().copied().collect()).await {
                eprintln!("learning sweep failed: {error}");
            }
        }
        if let Err(error) = tick(&s, &mut retry_after).await {
            eprintln!("learning tick failed: {error}");
        }
        if let Err(error) = spawn_calls(&s, &mut tasks, &mut held).await {
            eprintln!("learning optimizer dispatch failed: {error}");
        }
        tokio::select! {
            _ = tokio::time::sleep(Duration::from_millis(500)) => {},
            _ = s.runtime.wait_for_drain() => return,
        }
    }
}

async fn tick(
    s: &AppState,
    retry_after: &mut HashMap<(String, Uuid), Instant>,
) -> Result<(), sqlx::Error> {
    let now = Instant::now();
    retry_after.retain(|_, deadline| *deadline > now);
    let loops: Vec<(String, Uuid)> = sqlx::query_as(
        "SELECT l.project_id,l.bundle_id FROM learning_loops l WHERE status='running'
         OR EXISTS (SELECT 1 FROM learning_rounds r WHERE (r.project_id,r.bundle_id)=(l.project_id,l.bundle_id)
                    AND r.state=ANY($1)) ORDER BY l.updated_at,l.project_id,l.bundle_id",
    )
    .bind(ACTIVE_ROUND_STATES)
    .fetch_all(&s.db)
    .await?;
    for (project, bundle) in loops {
        if retry_after.contains_key(&(project.clone(), bundle)) {
            continue;
        }
        if let Err(error) = advance_round(s, &project, bundle).await {
            eprintln!("learning round step failed for {project}/{bundle}: {error}");
            retry_after.insert((project, bundle), Instant::now() + Duration::from_secs(10));
        }
    }
    Ok(())
}

async fn sweep(s: &AppState, held: Vec<Uuid>) -> Result<(), sqlx::Error> {
    let Some(_permit) = s.runtime.claim_permit().await else {
        return Ok(());
    };
    crate::executor::expire_leases(&s.db).await?;
    sqlx::query(
        "UPDATE learning_optimizer_calls
        SET status=CASE WHEN attempts<3 THEN 'queued' ELSE 'failed' END,
            error_code=CASE WHEN attempts<3 THEN NULL ELSE 'provider-failed' END,
            error=CASE WHEN attempts<3 THEN NULL ELSE 'attempt limit reached' END
        WHERE status='running' AND NOT (round_id=ANY($1))",
    )
    .bind(held)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn spawn_calls(
    s: &AppState,
    tasks: &mut JoinSet<Result<(), sqlx::Error>>,
    held: &mut HashMap<Id, Uuid>,
) -> Result<(), sqlx::Error> {
    let Some(_permit) = s.runtime.claim_permit().await else {
        return Ok(());
    };
    let queued: Vec<(Uuid, String, i16)> = sqlx::query_as(
        "SELECT round_id,kind,sample FROM learning_optimizer_calls WHERE status='queued'",
    )
    .fetch_all(&s.db)
    .await?;
    for (round, kind, sample) in queued {
        if held.values().any(|id| *id == round) {
            continue;
        }
        let kind = match kind.as_str() {
            "propose" => Kind::Propose,
            "screen" => Kind::Screen,
            "select" => Kind::Select,
            _ => return Err(optimizer::invariant("Invalid optimizer call kind")),
        };
        let state = s.clone();
        let task = tasks.spawn(async move {
            optimizer::run_call(
                &state,
                CallKey {
                    round,
                    kind,
                    sample,
                },
            )
            .await
        });
        held.insert(task.id(), round);
    }
    Ok(())
}

async fn advance_round(s: &AppState, project: &str, bundle: Uuid) -> Result<(), sqlx::Error> {
    let Some(_permit) = s.runtime.claim_permit().await else {
        return Ok(());
    };
    let mut tx = s.db.begin().await?;
    if let Some(row) = find_loop(&mut tx, project, bundle, true).await? {
        round::advance_locked(&mut tx, &row, s.optimizer.as_deref()).await?;
    }
    tx.commit().await
}
