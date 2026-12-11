use super::{
    ACTIVE_ROUND_STATES, find_loop,
    optimizer::{self, CallKey, OptimizerKind},
    round,
};
use crate::AppState;
use std::{
    collections::HashMap,
    time::{Duration, Instant},
};
use tokio::task::{Id, JoinSet};
use uuid::Uuid;

#[derive(Clone, Copy)]
pub struct WorkerTimings {
    pub tick: Duration,
    pub sweep: Duration,
    pub retention: Duration,
    pub drain: Duration,
    pub error_backoff: Duration,
}

impl WorkerTimings {
    pub const DEFAULT: Self = Self {
        tick: Duration::from_millis(500),
        sweep: Duration::from_secs(5),
        retention: Duration::from_secs(300),
        drain: Duration::from_secs(20),
        error_backoff: Duration::from_secs(10),
    };
}

/// Optimizer calls this worker runs at once across every workspace. All of them go to the one
/// configured model provider, so this is also the bound on the provider's concurrent requests.
const MAX_CONCURRENT_OPTIMIZER_CALLS: usize = 4;
/// Optimizer calls one workspace may run at once. A round queues its five proposals together, and
/// this keeps one workspace from taking every slot while another workspace's round waits.
const MAX_OPTIMIZER_CALLS_PER_WORKSPACE: usize = 3;
const RETENTION_BATCH_SIZE: u64 = 1000;
const RETENTION_MAX_BATCHES_PER_TABLE: usize = 100;
const RETENTION_QUERIES: [&str; 3] = [
    "DELETE FROM idempotency WHERE ctid IN (SELECT ctid FROM idempotency WHERE expires_at <= now() LIMIT 1000)",
    "DELETE FROM browser_sessions WHERE ctid IN (SELECT ctid FROM browser_sessions WHERE expires_at <= now() - interval '1 day' LIMIT 1000)",
    "DELETE FROM integration_receipts WHERE ctid IN (SELECT ctid FROM integration_receipts WHERE received_at < now() - interval '30 days' LIMIT 1000)",
];

/// The optimizer call a spawned task runs, and the workspace it belongs to.
#[derive(Clone, PartialEq, Eq)]
struct HeldCall {
    project: String,
    round: Uuid,
    kind: String,
    sample: i16,
}

type Held = HashMap<Id, HeldCall>;

fn record_task_result(
    result: Result<(Id, Result<(), sqlx::Error>), tokio::task::JoinError>,
    held: &mut Held,
) {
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

async fn drain_tasks(
    tasks: &mut JoinSet<Result<(), sqlx::Error>>,
    held: &mut Held,
    timeout: Duration,
) {
    if tasks.is_empty() {
        return;
    }
    let drained = tokio::time::timeout(timeout, async {
        while let Some(result) = tasks.join_next_with_id().await {
            record_task_result(result, held);
        }
    })
    .await
    .is_ok();
    if !drained {
        tasks.abort_all();
        while let Some(result) = tasks.join_next_with_id().await {
            record_task_result(result, held);
        }
    }
}

pub async fn learning_worker(s: AppState) {
    learning_worker_with_timings(s, WorkerTimings::DEFAULT).await;
}

pub async fn learning_worker_with_timings(s: AppState, timings: WorkerTimings) {
    let _lifetime = s.runtime.worker_started();
    let mut retry_after = HashMap::new();
    let mut next_sweep = Instant::now();
    let mut next_retention = Instant::now();
    let mut tasks = JoinSet::new();
    let mut held = HashMap::new();
    while !s.runtime.is_draining() {
        while let Some(result) = tasks.try_join_next_with_id() {
            record_task_result(result, &mut held);
        }
        if Instant::now() >= next_sweep {
            next_sweep = Instant::now() + timings.sweep;
            if let Err(error) = sweep(&s, &held).await {
                eprintln!("learning sweep failed: {error}");
            }
        }
        if Instant::now() >= next_retention {
            next_retention = Instant::now() + timings.retention;
            if let Err(error) = retention_sweep(&s.db, &s.runtime).await {
                eprintln!("learning retention sweep failed: {error}");
            }
        }
        if let Err(error) = tick(&s, &mut retry_after, timings.error_backoff).await {
            eprintln!("learning tick failed: {error}");
        }
        if let Err(error) = spawn_calls(&s, &mut tasks, &mut held).await {
            eprintln!("learning optimizer dispatch failed: {error}");
        }
        tokio::select! {
            _ = tokio::time::sleep(timings.tick) => {},
            _ = s.runtime.wait_for_drain() => break,
        }
    }
    drain_tasks(&mut tasks, &mut held, timings.drain).await;
}

async fn tick(
    s: &AppState,
    retry_after: &mut HashMap<(String, Uuid), Instant>,
    error_backoff: Duration,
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
            retry_after.insert((project, bundle), Instant::now() + error_backoff);
        }
    }
    Ok(())
}

/// Requeues, or fails at the attempt limit, every running optimizer call that no task of this
/// worker holds: its claimant crashed or was aborted.
async fn sweep(s: &AppState, held: &Held) -> Result<(), sqlx::Error> {
    let Some(_permit) = s.runtime.claim_permit().await else {
        return Ok(());
    };
    crate::executor::expire_leases(&s.db).await?;
    let rounds: Vec<Uuid> = held.values().map(|call| call.round).collect();
    let kinds: Vec<&str> = held.values().map(|call| call.kind.as_str()).collect();
    let samples: Vec<i16> = held.values().map(|call| call.sample).collect();
    sqlx::query(
        "UPDATE learning_optimizer_calls c
        SET status=CASE WHEN attempts<$4 THEN 'queued' ELSE 'failed' END,
            error_code=CASE WHEN attempts<$4 THEN NULL ELSE 'provider-failed' END,
            error=CASE WHEN attempts<$4 THEN NULL ELSE 'attempt limit reached' END
        WHERE status='running' AND NOT EXISTS(
            SELECT FROM unnest($1::uuid[],$2::text[],$3::int2[]) h(round_id,kind,sample)
            WHERE (h.round_id,h.kind,h.sample)=(c.round_id,c.kind,c.sample))",
    )
    .bind(rounds)
    .bind(kinds)
    .bind(samples)
    .bind(optimizer::OPTIMIZER_CALL_ATTEMPTS)
    .execute(&s.db)
    .await?;
    Ok(())
}

async fn retention_sweep(
    pool: &sqlx::PgPool,
    runtime: &crate::RuntimeStatus,
) -> Result<(), sqlx::Error> {
    for query in RETENTION_QUERIES {
        for _ in 0..RETENTION_MAX_BATCHES_PER_TABLE {
            let Some(_permit) = runtime.claim_permit().await else {
                return Ok(());
            };
            let deleted = sqlx::query(query).execute(pool).await?.rows_affected();
            if deleted < RETENTION_BATCH_SIZE {
                break;
            }
        }
    }
    Ok(())
}

/// Starts queued optimizer calls up to the worker's and each workspace's bound. Calls are taken
/// round-robin across rounds, so a round's later samples wait behind other rounds' first calls.
async fn spawn_calls(
    s: &AppState,
    tasks: &mut JoinSet<Result<(), sqlx::Error>>,
    held: &mut Held,
) -> Result<(), sqlx::Error> {
    if tasks.len() >= MAX_CONCURRENT_OPTIMIZER_CALLS {
        return Ok(());
    }
    let Some(_permit) = s.runtime.claim_permit().await else {
        return Ok(());
    };
    let queued: Vec<(String, Uuid, String, i16)> = sqlx::query_as(
        "SELECT r.project_id,c.round_id,c.kind,c.sample FROM learning_optimizer_calls c
         JOIN learning_rounds r ON r.id=c.round_id WHERE c.status='queued'
         ORDER BY row_number() OVER (PARTITION BY c.round_id ORDER BY c.kind,c.sample),c.round_id,c.kind,c.sample",
    )
    .fetch_all(&s.db)
    .await?;
    for (project, round, kind, sample) in queued {
        if tasks.len() >= MAX_CONCURRENT_OPTIMIZER_CALLS {
            break;
        }
        let call = HeldCall {
            project,
            round,
            kind,
            sample,
        };
        // A task that has not claimed its call yet still sees it queued.
        if held.values().any(|held| *held == call)
            || held
                .values()
                .filter(|held| held.project == call.project)
                .count()
                >= MAX_OPTIMIZER_CALLS_PER_WORKSPACE
        {
            continue;
        }
        let kind = OptimizerKind::parse(&call.kind)
            .ok_or_else(|| optimizer::invariant("Invalid optimizer call kind"))?;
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
        held.insert(task.id(), call);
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

#[cfg(test)]
mod tests {
    use super::*;
    use crate::RuntimeStatus;
    use serde_json::json;

    #[sqlx::test(migrations = "./migrations")]
    #[ignore = "requires isolated PostgreSQL"]
    async fn retention_sweep_deletes_expired_rows_in_bounded_batches(pool: sqlx::PgPool) {
        let runtime = RuntimeStatus::new();
        runtime.ownership_acquired();

        // Seed 1,250 expired idempotency rows and 1 fresh row.
        sqlx::query(
            "INSERT INTO idempotency(principal_id,project_id,method,path,key,fingerprint,response_status,response_body,expires_at)
             SELECT 'p','ws','POST','/x','expired-'||g,'\\x00',200,'{}',now()-interval '1 minute' FROM generate_series(1,1250) g",
        )
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO idempotency(principal_id,project_id,method,path,key,fingerprint,response_status,response_body,expires_at)
             VALUES('p','ws','POST','/x','fresh','\\x00',200,'{}',now()+interval '1 hour')",
        )
        .execute(&pool)
        .await
        .unwrap();

        let u = Uuid::new_v4();
        sqlx::query(
            "INSERT INTO users(id,issuer,subject) VALUES($1,'https://fixture.example','sub')",
        )
        .bind(u)
        .execute(&pool)
        .await
        .unwrap();
        // Browser session: > 1 day expired should be deleted; < 1 day expired & active must stay.
        sqlx::query(
            "INSERT INTO browser_sessions(id,secret_hash,user_id,expires_at) VALUES
             ($1,'h1',$4,now()-interval '2 days'),
             ($2,'h2',$4,now()-interval '12 hours'),
             ($3,'h3',$4,now()+interval '1 hour')",
        )
        .bind(Uuid::new_v4())
        .bind(Uuid::new_v4())
        .bind(Uuid::new_v4())
        .bind(u)
        .execute(&pool)
        .await
        .unwrap();

        let b = Uuid::new_v4();
        let v = Uuid::new_v4();
        let integ = Uuid::new_v4();
        sqlx::query("INSERT INTO projects(id,name) VALUES('ws','ws')")
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query("INSERT INTO bundles(id,project_id,name) VALUES($1,'ws','b')")
            .bind(b)
            .execute(&pool)
            .await
            .unwrap();
        sqlx::query(
            "INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by) VALUES($1,'ws',$2,'d','{}','t')",
        )
        .bind(v)
        .bind(b)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO channels(project_id,bundle_id,name,revision,version_id) VALUES('ws',$1,'stable',1,$2)",
        )
        .bind(b)
        .bind(v)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO integrations(id,project_id,bundle_id,channel,display_name) VALUES($1,'ws',$2,'stable','w')",
        )
        .bind(integ)
        .bind(b)
        .execute(&pool)
        .await
        .unwrap();
        sqlx::query(
            "INSERT INTO integration_receipts(integration_id,event_id,project_id,bundle_id,version_id,body,fingerprint,received_at) VALUES
             ($1,$2,'ws',$4,$5,$6,'f1',now()-interval '31 days'),
             ($1,$3,'ws',$4,$5,$6,'f2',now()-interval '29 days')",
        )
        .bind(integ)
        .bind(Uuid::new_v4())
        .bind(Uuid::new_v4())
        .bind(b)
        .bind(v)
        .bind(json!({}))
        .execute(&pool)
        .await
        .unwrap();

        retention_sweep(&pool, &runtime).await.unwrap();

        let idem_keys: Vec<String> = sqlx::query_scalar("SELECT key FROM idempotency")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(idem_keys, ["fresh"]);

        let hashes: Vec<String> =
            sqlx::query_scalar("SELECT secret_hash FROM browser_sessions ORDER BY secret_hash")
                .fetch_all(&pool)
                .await
                .unwrap();
        assert_eq!(hashes, ["h2", "h3"]);

        let fps: Vec<String> = sqlx::query_scalar("SELECT fingerprint FROM integration_receipts")
            .fetch_all(&pool)
            .await
            .unwrap();
        assert_eq!(fps, ["f2"]);
    }
}
