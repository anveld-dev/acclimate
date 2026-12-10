use super::{
    ACTIVE_ROUND_STATES, LoopRow, Tx, active_round, evaluations,
    optimizer::{OptimizerModel, Pins, invariant},
    positive_setting, schedule,
};
use serde_json::Value;
use uuid::Uuid;

mod monitor;
mod stages;
pub(super) use monitor::restore;

/// Advance one locked learning loop across all six active Round states (`scoring_incumbent`
/// through `scoring_held_out`, including held-out regression confirmation and automatic revert).
pub(super) async fn advance_locked(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    optimizer: Option<&dyn OptimizerModel>,
) -> Result<(), sqlx::Error> {
    let below_floor =
        row.status == "running" && row.started_at.is_some() && !schedule::ready(tx, row).await?;
    if below_floor && !schedule::pending_edits_cover_floor(tx, row).await? {
        sqlx::query("UPDATE learning_loops SET status='paused',pause_reason='tasks-required',waiting=NULL,updated_at=now() WHERE (project_id,bundle_id)=($1,$2)")
            .bind(&row.project_id)
            .bind(row.bundle_id)
            .execute(&mut **tx)
            .await?;
    }
    let Some(round) = active_round(tx, &row.project_id, row.bundle_id).await? else {
        if row.status == "running"
            && !below_floor
            && row.started_at.is_some()
            && let Some(trigger) = schedule::schedule(tx, row).await?
        {
            start_round(tx, row, optimizer, trigger).await?;
        }
        return Ok(());
    };
    const UNMATCHED_TIMEOUT_SECONDS: i32 = 300;
    let expired: Option<bool> = sqlx::query_scalar("WITH availability AS (
        SELECT EXISTS(SELECT FROM learning_evaluations e JOIN learning_rollouts l ON l.evaluation_id=e.id WHERE e.round_id=r.id AND l.status='queued') AND NOT EXISTS(
          SELECT FROM present_executors c JOIN workspace_model_providers p ON p.project_id=r.project_id
          WHERE c.runtime=r.runtime->'executor'
          AND p.verification->>'status'='verified' AND p.base_url=r.runtime->>'baseUrl' AND r.task_model=ANY(p.allowed_models) AND r.judge_model=ANY(p.allowed_models)) AS missing
        FROM learning_rounds r WHERE r.id=$1)
        UPDATE learning_rounds SET unmatched_since=CASE WHEN missing THEN coalesce(unmatched_since,now()) END FROM availability
        WHERE id=$1 AND (unmatched_since IS NOT NULL OR missing) RETURNING coalesce(unmatched_since<=now()-make_interval(secs=>$2::int),false)")
        .bind(round.id)
        .bind(UNMATCHED_TIMEOUT_SECONDS)
        .fetch_optional(&mut **tx)
        .await?;
    if expired == Some(true) {
        // The release already happened, so an unfinished check must still reach the administrators.
        if round.state == "scoring_held_out"
            && let Some(version) = round.adopted_version_id
        {
            monitor::alert_incomplete_check(tx, row, round.id, version).await?;
        }
        return fail_round(tx, row, round.id, "no-matching-executor").await;
    }
    evaluations::queue::settle_round(tx, round.id).await?;
    match round.state.as_str() {
        "scoring_incumbent" => stages::scoring_incumbent(tx, row, &round).await,
        "proposing" => {
            let pins = Pins::load(tx, round.id).await?;
            stages::proposing(tx, row, &pins).await
        }
        "screening" => {
            let pins = Pins::load(tx, round.id).await?;
            stages::screening(tx, row, &pins).await
        }
        "evaluating" => {
            let pins = Pins::load(tx, round.id).await?;
            stages::evaluating(tx, row, &pins).await
        }
        "selecting" => {
            let pins = Pins::load(tx, round.id).await?;
            stages::selecting(tx, row, &pins).await
        }
        "scoring_held_out" => monitor::scoring_held_out(tx, row, &round).await,
        _ => Err(invariant("Unknown active state")),
    }
}

async fn channel_head(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    channel: &str,
) -> Result<(Uuid, i64, String), sqlx::Error> {
    sqlx::query_as(
        "SELECT c.version_id,c.revision,v.digest FROM channels c JOIN versions v
                    ON (v.project_id,v.bundle_id,v.id)=(c.project_id,c.bundle_id,c.version_id)
                    WHERE (c.project_id,c.bundle_id,c.name)=($1,$2,$3) FOR SHARE OF c",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .bind(channel)
    .fetch_one(&mut **tx)
    .await
}

async fn available_runtime(tx: &mut Tx<'_>, row: &LoopRow) -> Result<Option<Value>, sqlx::Error> {
    sqlx::query_scalar(
        // Pin the identity an executor last declared. A lease it took before a restart can still
        // be unexpired, and the view would also offer that lease's older identity.
        "SELECT jsonb_build_object('executor',c.runtime,'taskModel',$2::text,'judgeModel',$3::text,'baseUrl',p.base_url)
         FROM executor_credentials c CROSS JOIN workspace_model_providers p
         WHERE p.project_id=$1 AND p.verification->>'status'='verified' AND c.runtime IS NOT NULL
           AND c.revoked_at IS NULL AND c.id IN (SELECT id FROM present_executors)
           AND $2=ANY(p.allowed_models) AND $3=ANY(p.allowed_models)
         ORDER BY c.last_seen_at DESC,c.id LIMIT 1",
    )
    .bind(&row.project_id)
    .bind(&row.task_model)
    .bind(&row.judge_model)
    .fetch_optional(&mut **tx)
    .await
}

async fn start_round(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    optimizer: Option<&dyn OptimizerModel>,
    trigger: &str,
) -> Result<(), sqlx::Error> {
    let (version, revision, digest) = channel_head(tx, row, &row.channel).await?;
    let runtime = available_runtime(tx, row).await?;
    let Some(runtime) = runtime else {
        sqlx::query(
            "UPDATE learning_loops SET waiting=v.reason
             FROM (VALUES (CASE WHEN EXISTS(SELECT FROM workspace_model_providers WHERE project_id=$1 AND NOT ($3=ANY(allowed_models) AND $4=ANY(allowed_models))) THEN 'models-not-allowed' ELSE 'no-executor' END)) AS v(reason)
             WHERE (project_id,bundle_id)=($1,$2) AND waiting IS DISTINCT FROM v.reason",
        )
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(&row.task_model)
        .bind(&row.judge_model)
        .execute(&mut **tx)
        .await?;
        return Ok(());
    };
    let round = Uuid::new_v4();
    sqlx::query("INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,parent_version_id,channel,
                   channel_revision,task_revision,memory_revision,setting,runtime,optimizer_model,optimizer_reasoning_effort,trigger,task_model,judge_model)
                 VALUES($1,$2,$3,$4,'scoring_incumbent',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)")
        .bind(round)
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(row.next_round)
        .bind(version)
        .bind(&row.channel)
        .bind(revision)
        .bind(row.task_revision)
        .bind(row.memory_revision)
        .bind(&row.setting)
        .bind(&runtime)
        .bind(optimizer.map(OptimizerModel::model))
        .bind(optimizer.and_then(OptimizerModel::reasoning_effort))
        .bind(trigger)
        .bind(&row.task_model)
        .bind(&row.judge_model)
        .execute(&mut **tx)
        .await?;
    if evaluations::queue_or_reuse_incumbent(tx, round, version, &digest, row.task_revision).await?
    {
        sqlx::query("UPDATE learning_rounds SET incumbent_reused=true WHERE id=$1")
            .bind(round)
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("INSERT INTO learning_usage(project_id,bundle_id,day,rounds) VALUES($1,$2,(now() AT TIME ZONE 'UTC')::date,1) ON CONFLICT(project_id,bundle_id,day) DO UPDATE SET rounds=learning_usage.rounds+1")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE learning_loops SET next_round=next_round+1,updated_at=now(),waiting=NULL WHERE (project_id,bundle_id)=($1,$2)")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Records the first failed rollout of the round's evaluations in `role` as the round's failure
/// cause, and returns whether every failed rollout was a model provider failure. A held-out
/// rollout's message is never recorded, because held-out content stays with the service.
async fn record_failure_cause(
    tx: &mut Tx<'_>,
    round: Uuid,
    role: &str,
) -> Result<Option<bool>, sqlx::Error> {
    sqlx::query_scalar("WITH failed AS (
        SELECT l.error_code,l.error_message,e.split,l.task_id,l.rollout,e.created_at FROM learning_rollouts l
        JOIN learning_evaluations e ON e.id=l.evaluation_id WHERE e.round_id=$1 AND e.role=$2 AND l.status='failed'
    ), first AS (SELECT * FROM failed ORDER BY created_at,task_id COLLATE \"C\",rollout LIMIT 1)
    UPDATE learning_rounds r SET failure_code=f.error_code,failure_split=f.split,
        failure_message=CASE WHEN f.split='evolve' THEN f.error_message END
    FROM first f WHERE r.id=$1
    RETURNING (SELECT coalesce(bool_and(error_code='gateway-upstream'),false) FROM failed)")
        .bind(round)
        .bind(role)
        .fetch_optional(&mut **tx)
        .await
}

async fn fail_round(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: Uuid,
    reason: &str,
) -> Result<(), sqlx::Error> {
    cancel_children(tx, round, "round failed").await?;
    sqlx::query(
        "UPDATE learning_rounds SET state='failed',reason=CASE WHEN decision IS NULL THEN $3 ELSE reason END,held_out_error=CASE WHEN decision IS NOT NULL THEN $3 END,ended_at=now()
                 WHERE id=$1 AND state=ANY($2)",
    )
    .bind(round)
    .bind(ACTIVE_ROUND_STATES)
    .bind(reason)
    .execute(&mut **tx)
    .await?;
    // Neither reason is a fault of the bundle or the loop, so neither counts toward a pause.
    if matches!(reason, "no-matching-executor" | "provider-unavailable") {
        return Ok(());
    }
    let max = positive_setting("ACCLIMATE_LEARNING_MAX_FAILED_ROUNDS", 3);
    let pause = if reason == "optimizer-context-too-large" {
        Some(reason)
    } else if row.status == "running" && row.failed_rounds as u32 + 1 >= max {
        Some("failed-rounds")
    } else {
        None
    };
    sqlx::query(
        "UPDATE learning_loops SET failed_rounds=failed_rounds+1,updated_at=now(),
                    status=CASE WHEN $3::text IS NOT NULL THEN 'paused' ELSE status END,
                    pause_reason=COALESCE($3,pause_reason) WHERE (project_id,bundle_id)=($1,$2)",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .bind(pause)
    .execute(&mut **tx)
    .await?;
    Ok(())
}

pub(super) async fn stop_round(tx: &mut Tx<'_>, round: Uuid) -> Result<(), sqlx::Error> {
    cancel_children(tx, round, "stopped").await?;
    sqlx::query("UPDATE learning_rounds SET state='stopped',ended_at=now(),reason=CASE WHEN decision IS NULL THEN 'stopped' ELSE reason END
                 WHERE id=$1 AND state=ANY($2)")
        .bind(round)
        .bind(ACTIVE_ROUND_STATES)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

/// Whole-round cancellation: terminates all open rollouts, evaluations, optimizer calls, and
/// evaluating candidates for a failed or stopped round.
async fn cancel_children(tx: &mut Tx<'_>, round: Uuid, why: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE learning_rollouts SET status='cancelled',lease_token_hash=NULL WHERE evaluation_id IN (SELECT id FROM learning_evaluations WHERE round_id=$1) AND status IN ('queued','running','grading')")
        .bind(round)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE learning_evaluations SET status='cancelled',error=$2 WHERE round_id=$1 AND status IN ('queued','running')")
        .bind(round)
        .bind(why)
        .execute(&mut **tx)
        .await?;
    sqlx::query(
        "UPDATE learning_optimizer_calls SET status='failed',error_code='cancelled',error=$2
        WHERE round_id=$1 AND status IN ('queued','running')",
    )
    .bind(round)
    .bind(why)
    .execute(&mut **tx)
    .await?;
    sqlx::query("UPDATE learning_candidates SET status='evaluation_failed' WHERE round_id=$1 AND status='evaluating'")
        .bind(round)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
