use super::{
    ACTIVE_ROUND_STATES, LoopRow, RoundSummary, Tx, active_round, evaluations,
    evaluations::Measurement,
    memory, missing,
    optimizer::{
        self, Candidate, Kind, OptimizerModel, Pins, Screen, Selection, Verdict, invariant, stored,
        version,
    },
    positive_setting, schedule,
};
use crate::{
    ApiResult, BundlePayload, PromoteRequest, channels, db, encode_payload, err,
    proposal_edits::reconstruct,
};
use axum::http::StatusCode;
use serde_json::{Value, json};
use sqlx::FromRow;
use uuid::Uuid;

const MAX_MEASUREMENT_RETRIES: i32 = 2;
const CLEAR_DROP: f64 = 0.10;
const MIN_FLIPS: usize = 2;

static CLEAN_SCAN: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| json!({"clean": true, "findings": []}));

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
            alert_incomplete_check(tx, row, round.id, version).await?;
        }
        return fail_round(tx, row, round.id, "no-matching-executor").await;
    }
    evaluations::queue::settle_round(tx, round.id).await?;
    match round.state.as_str() {
        "scoring_incumbent" => scoring_incumbent(tx, row, &round).await,
        "proposing" => {
            let pins = Pins::load(tx, round.id).await?;
            proposing(tx, row, &pins).await
        }
        "screening" => {
            let pins = Pins::load(tx, round.id).await?;
            screening(tx, row, &pins).await
        }
        "evaluating" => {
            let pins = Pins::load(tx, round.id).await?;
            evaluating(tx, row, &pins).await
        }
        "selecting" => {
            let pins = Pins::load(tx, round.id).await?;
            selecting(tx, row, &pins).await
        }
        "scoring_held_out" => scoring_held_out(tx, row, &round).await,
        _ => Err(invariant("Unknown active state")),
    }
}

async fn scoring_incumbent(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &RoundSummary,
) -> Result<(), sqlx::Error> {
    let (status, score): (String, Option<f64>) = sqlx::query_as(
        "SELECT status,score FROM learning_evaluations WHERE round_id=$1 AND role='incumbent' AND measurement='initial'",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    match status.as_str() {
        "failed" => {
            // A provider outage is not a problem with the loop, so it waits rather than pausing.
            let reason = match record_failure_cause(tx, round.id, "incumbent").await? {
                Some(true) => "provider-unavailable",
                _ => "incumbent-evaluation-failed",
            };
            fail_round(tx, row, round.id, reason).await
        }
        "scored" => {
            let pins = Pins::load(tx, round.id).await?;
            optimizer::enqueue(tx, &pins, Kind::Propose, 1).await?;
            sqlx::query(
                "UPDATE learning_rounds SET state='proposing',incumbent_score=$2 WHERE id=$1",
            )
            .bind(round.id)
            .bind(score)
            .execute(&mut **tx)
            .await?;
            Ok(())
        }
        _ => Ok(()),
    }
}

async fn scoring_held_out(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &RoundSummary,
) -> Result<(), sqlx::Error> {
    let (status, score, error): (String, Option<f64>, Option<String>) = sqlx::query_as(
        "SELECT status,score,error FROM learning_evaluations WHERE round_id=$1 AND role='retained' AND measurement='initial'",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    if !matches!(status.as_str(), "scored" | "failed") {
        return Ok(());
    }
    let exhausted: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM learning_evaluations WHERE round_id=$1 AND measurement<>'initial' AND status='failed' AND measurement_retries >= $2)")
        .bind(round.id)
        .bind(MAX_MEASUREMENT_RETRIES)
        .fetch_one(&mut **tx)
        .await?;
    if exhausted {
        evaluations::cancel_follow_up_measurements(tx, round.id, None).await?;
    }
    let error = if exhausted {
        Some("regression-check-incomplete".to_owned())
    } else {
        error
    };
    if exhausted || status == "failed" {
        record_failure_cause(tx, round.id, "retained").await?;
        if let Some(version) = round.adopted_version_id {
            alert_incomplete_check(tx, row, round.id, version).await?;
        }
    }
    if !exhausted && score.is_some() && monitor(tx, row, round).await? {
        return Ok(());
    }
    sqlx::query("UPDATE learning_rounds SET state='completed',ended_at=now(),held_out_score=$2,held_out_error=$3
                 WHERE id=$1 AND state='scoring_held_out'")
        .bind(round.id)
        .bind(score.filter(|_| error.is_none()))
        .bind(error)
        .execute(&mut **tx)
        .await?;
    sqlx::query("UPDATE learning_loops SET failed_rounds=0,updated_at=now() WHERE (project_id,bundle_id)=($1,$2)")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn set_state(tx: &mut Tx<'_>, round: &Pins, state: &str) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE learning_rounds SET state=$2 WHERE id=$1")
        .bind(round.id)
        .bind(state)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

#[derive(FromRow)]
struct Call {
    output: Option<Value>,
    error_code: Option<String>,
    input_digest: String,
}

async fn result(
    tx: &mut Tx<'_>,
    round: &Pins,
    kind: Kind,
    sample: i16,
) -> Result<Option<Call>, sqlx::Error> {
    sqlx::query_as(
        "SELECT output,error_code,input_digest FROM learning_optimizer_calls
        WHERE (round_id,kind,sample)=($1,$2,$3) AND status IN ('succeeded','failed')",
    )
    .bind(round.id)
    .bind(kind.name())
    .bind(sample)
    .fetch_optional(&mut **tx)
    .await
}

async fn rebuild(
    tx: &mut Tx<'_>,
    round: &Pins,
    changes: &Value,
) -> Result<(BundlePayload, Vec<u8>, String), sqlx::Error> {
    let (parent, parent_digest) = version(tx, round.parent_version_id).await?;
    let payload =
        reconstruct(&parent, &stored(changes)?, &round.target(tx).await?).map_err(invariant)?;
    let bytes = encode_payload(&payload).map_err(|error| invariant(error.2))?;
    Ok((payload, bytes, parent_digest))
}

async fn blocked(tx: &mut Tx<'_>, round: &Pins, digest: &str) -> Result<bool, sqlx::Error> {
    sqlx::query_scalar("SELECT EXISTS(SELECT FROM learning_blocked_versions WHERE (project_id,bundle_id,digest)=($1,$2,$3))")
        .bind(&round.project_id)
        .bind(round.bundle_id)
        .bind(digest)
        .fetch_one(&mut **tx)
        .await
}

async fn proposing(tx: &mut Tx<'_>, row: &LoopRow, round: &Pins) -> Result<(), sqlx::Error> {
    let sample: i16 = sqlx::query_scalar(
        "SELECT sample FROM learning_candidates WHERE round_id=$1 AND status='generating'",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    let Some(call) = result(tx, round, Kind::Propose, sample).await? else {
        return Ok(());
    };
    let output = call.output.unwrap_or(Value::Null);
    let (mut reason, mut scan, mut diagnosis, mut changes, mut rationale) =
        (call.error_code.as_deref(), None, None, None, None);
    match reason {
        Some("optimizer-context-too-large") => {
            return fail_round(tx, row, round.id, "optimizer-context-too-large").await;
        }
        Some("scanner-rejected") => {
            scan = Some(&output["scan"]);
            diagnosis = output.get("diagnosis").filter(|value| !value.is_null());
        }
        Some(_) => {}
        None => {
            let patch = json!({"edits":output["edits"],"files":output["files"]});
            let (_, bytes, parent_digest) = rebuild(tx, round, &patch).await?;
            let digest = crate::digest(&bytes);
            let blocked = blocked(tx, round, &digest).await?;
            if blocked {
                reason = Some("blocked-version")
            } else if digest == parent_digest {
                reason = Some("no-change");
            }
            changes = Some(patch);
            rationale = output["rationale"].as_str();
            diagnosis = Some(&output["diagnosis"]);
            scan = Some(&CLEAN_SCAN);
        }
    }
    sqlx::query("UPDATE learning_candidates SET status=$3,drop_reason=$4,rationale=$5,changes=$6,diagnosis=$7,scan=$8
        WHERE (round_id,sample)=($1,$2)")
        .bind(round.id)
        .bind(sample)
        .bind(if reason.is_some() { "dropped" } else { "generated" })
        .bind(reason)
        .bind(rationale)
        .bind(changes)
        .bind(diagnosis)
        .bind(scan)
        .execute(&mut **tx)
        .await?;
    if sample < 5 {
        optimizer::enqueue(tx, round, Kind::Propose, sample + 1).await
    } else {
        let (generated, provider_failed): (i64, i64) = sqlx::query_as("SELECT
            count(*) FILTER (WHERE status='generated'),count(*) FILTER (WHERE drop_reason='provider-failed')
            FROM learning_candidates WHERE round_id=$1")
            .bind(round.id)
            .fetch_one(&mut **tx)
            .await?;
        if generated > 0 {
            optimizer::enqueue(tx, round, Kind::Screen, 0).await?;
            set_state(tx, round, "screening").await
        } else if provider_failed == 5 {
            fail_round(tx, row, round.id, "optimizer-unavailable").await
        } else {
            keep(tx, row, round, "no-candidates", None).await
        }
    }
}

async fn selector_result(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
    kind: Kind,
) -> Result<Option<(Value, String)>, sqlx::Error> {
    let Some(call) = result(tx, round, kind, 0).await? else {
        return Ok(None);
    };
    if let Some(code) = call.error_code {
        let reason = if code == "optimizer-context-too-large" {
            "optimizer-context-too-large"
        } else {
            "selector-unavailable"
        };
        fail_round(tx, row, round.id, reason).await?;
        return Ok(None);
    }
    Ok(Some((
        call.output
            .ok_or_else(|| invariant("Missing selector output"))?,
        call.input_digest,
    )))
}

async fn screening(tx: &mut Tx<'_>, row: &LoopRow, round: &Pins) -> Result<(), sqlx::Error> {
    let Some((output, _)) = selector_result(tx, row, round, Kind::Screen).await? else {
        return Ok(());
    };
    let screen: Screen = stored(&output)?;
    for sample in screen.samples {
        let status = if sample.verdict == Verdict::Skip {
            "screened_out"
        } else {
            "generated"
        };
        sqlx::query(
            "UPDATE learning_candidates SET status=$3,screen=$4 WHERE (round_id,sample)=($1,$2)",
        )
        .bind(round.id)
        .bind(sample.sample)
        .bind(status)
        .bind(json!({"verdict": sample.verdict, "reason": sample.reason}))
        .execute(&mut **tx)
        .await?;
    }
    if queue_survivor(tx, round).await? {
        set_state(tx, round, "evaluating").await
    } else {
        keep(tx, row, round, "no-survivors", None).await
    }
}

async fn queue_survivor(tx: &mut Tx<'_>, round: &Pins) -> Result<bool, sqlx::Error> {
    let (survivor, payload_bytes, digest) = loop {
        let survivor: Option<Candidate> = sqlx::query_as("SELECT * FROM learning_candidates
        WHERE round_id=$1 AND status='generated' AND screen->>'verdict'='evaluate' ORDER BY sample LIMIT 1")
            .bind(round.id)
            .fetch_optional(&mut **tx)
            .await?;
        let Some(survivor) = survivor else {
            return Ok(false);
        };
        let changes = survivor
            .changes
            .as_ref()
            .ok_or_else(|| invariant("Missing survivor changes"))?;
        // `rebuild` already runs `reconstruct` (payload + compatibility validation against the
        // bundle's compatibility target) and canonical `encode_payload`.
        let (_, bytes, _) = rebuild(tx, round, changes).await?;
        let digest = crate::digest(&bytes);
        let blocked = blocked(tx, round, &digest).await?;
        if !blocked {
            break (survivor, bytes, digest);
        }
        sqlx::query("UPDATE learning_candidates SET status='dropped',drop_reason='blocked-version' WHERE (round_id,sample)=($1,$2)")
            .bind(round.id)
            .bind(survivor.sample)
            .execute(&mut **tx)
            .await?;
    };
    let version = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO versions(id,project_id,bundle_id,parent_version_id,digest,payload,created_by)
        VALUES($1,$2,$3,$4,$5,$6,'service:learning-loop')",
    )
    .bind(version)
    .bind(&round.project_id)
    .bind(round.bundle_id)
    .bind(round.parent_version_id)
    .bind(&digest)
    .bind(payload_bytes)
    .execute(&mut **tx)
    .await?;
    let evaluation = evaluations::queue_candidate(
        tx,
        round.id,
        version,
        &digest,
        round.evolve_revision,
        survivor.sample,
    )
    .await?;
    sqlx::query("UPDATE learning_candidates SET status='evaluating',version_id=$3,evaluation_id=$4 WHERE (round_id,sample)=($1,$2)")
        .bind(round.id)
        .bind(survivor.sample)
        .bind(version)
        .bind(evaluation)
        .execute(&mut **tx)
        .await?;
    Ok(true)
}

async fn evaluating(tx: &mut Tx<'_>, row: &LoopRow, round: &Pins) -> Result<(), sqlx::Error> {
    let (sample, status, score): (i16, String, Option<f64>) = sqlx::query_as(
        "SELECT c.sample,e.status,e.score FROM learning_candidates c JOIN learning_evaluations e ON e.id=c.evaluation_id
         WHERE c.round_id=$1 AND c.status='evaluating' AND e.role='candidate' AND e.split='evolve'",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    if status != "scored" && status != "failed" {
        return Ok(());
    }
    sqlx::query("UPDATE learning_candidates SET status=CASE WHEN $3::float8 IS NULL THEN 'evaluation_failed' ELSE 'evaluated' END,evolve_score=$3 WHERE (round_id,sample)=($1,$2)")
        .bind(round.id)
        .bind(sample)
        .bind(score)
        .execute(&mut **tx)
        .await?;
    if queue_survivor(tx, round).await? {
        return Ok(());
    }
    let evaluated: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM learning_candidates WHERE round_id=$1 AND status='evaluated')",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    if evaluated {
        if optimizer::enqueue_select_if_admissible(tx, round).await? {
            set_state(tx, round, "selecting").await
        } else {
            keep(tx, row, round, "no-admissible-candidates", None).await
        }
    } else {
        keep(tx, row, round, "no-evaluated-candidates", None).await
    }
}

async fn selecting(tx: &mut Tx<'_>, row: &LoopRow, round: &Pins) -> Result<(), sqlx::Error> {
    let Some((output, input_digest)) = selector_result(tx, row, round, Kind::Select).await? else {
        return Ok(());
    };
    let record_effort = |mut selection: Value| {
        if let Some(effort) = &round.optimizer_reasoning_effort {
            selection["reasoningEffort"] = json!(effort);
        }
        selection
    };
    match stored(&output)? {
        Selection::Keep { reason } => {
            let selection = record_effort(
                json!({"decision":"keep","sample":null,"versionId":null,"digest":null,
                "reason":reason,"model":round.optimizer_model,"inputDigest":input_digest}),
            );
            keep(tx, row, round, "selector-kept", Some(selection)).await
        }
        Selection::Adopt { sample, reason } => {
            let (version_id, digest): (Uuid, String) = sqlx::query_as(
                "SELECT v.id,v.digest FROM learning_candidates c JOIN versions v ON v.id=c.version_id
                 WHERE (c.round_id,c.sample)=($1,$2) AND c.status='evaluated'",
            )
            .bind(round.id)
            .bind(sample)
            .fetch_one(&mut **tx)
            .await?;
            let selection = record_effort(
                json!({"decision":"adopt","sample":sample,"versionId":version_id,"digest":digest,
                "reason":reason,"model":round.optimizer_model,"inputDigest":input_digest}),
            );
            adopt(tx, row, round, selection).await
        }
    }
}

async fn adopt(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
    selection: Value,
) -> Result<(), sqlx::Error> {
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!(
            "promotion:{}:{}:{}",
            row.project_id, row.bundle_id, round.channel
        ))
        .execute(&mut **tx)
        .await?;
    let revision: i64 = sqlx::query_scalar(
        "SELECT revision FROM channels WHERE (project_id,bundle_id,name)=($1,$2,$3) FOR UPDATE",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .bind(&round.channel)
    .fetch_one(&mut **tx)
    .await?;
    if revision != round.channel_revision {
        return keep(tx, row, round, "channel-moved", Some(selection)).await;
    }
    let version_id: Uuid = stored(&selection["versionId"])?;
    let sample: i16 = stored(&selection["sample"])?;
    let digest = selection["digest"]
        .as_str()
        .ok_or_else(|| invariant("Missing adoption digest"))?;
    channels::promote_in_tx(
        tx,
        &row.project_id,
        row.bundle_id,
        &round.channel,
        "service:learning-loop",
        PromoteRequest {
            version_id: version_id.to_string(),
            expected_revision: revision.to_string(),
            unevaluated_reason: format!(
                "Adopted in learning round {}, sample {sample}",
                round.number
            ),
        },
    )
    .await
    .map_err(|error| invariant(format!("Round {} promotion failed: {}", round.id, error.2)))?;
    sqlx::query("UPDATE learning_rounds SET decision='adopted',adopted_sample=$2,adopted_version_id=$3,
        selection=$4,state='scoring_held_out' WHERE id=$1 AND state='selecting' AND selection IS NULL")
        .bind(round.id)
        .bind(sample)
        .bind(version_id)
        .bind(&selection)
        .execute(&mut **tx)
        .await?;
    memory::write_back(tx, round).await?;
    evaluations::queue_retained(tx, round.id, version_id, digest, false).await?;
    Ok(())
}

async fn keep(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
    reason: &str,
    selection: Option<Value>,
) -> Result<(), sqlx::Error> {
    let (version, _, digest) = channel_head(tx, row, &round.channel).await?;
    sqlx::query("UPDATE learning_rounds SET state='scoring_held_out',decision='kept',reason=$2,selection=$3 WHERE id=$1")
        .bind(round.id)
        .bind(reason)
        .bind(selection)
        .execute(&mut **tx)
        .await?;
    evaluations::queue_retained(tx, round.id, version, &digest, true).await?;
    Ok(())
}

pub(super) async fn channel_head(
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

pub(super) async fn available_runtime(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<Option<Value>, sqlx::Error> {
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
        sqlx::query("UPDATE learning_loops SET waiting=CASE WHEN EXISTS(SELECT FROM workspace_model_providers WHERE project_id=$1 AND NOT ($3=ANY(allowed_models) AND $4=ANY(allowed_models))) THEN 'models-not-allowed' ELSE 'no-executor' END WHERE (project_id,bundle_id)=($1,$2)")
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
    sqlx::query("UPDATE learning_loops SET next_round=next_round+1,updated_at=now() WHERE (project_id,bundle_id)=($1,$2)")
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

async fn alert_incomplete_check(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: Uuid,
    version: Uuid,
) -> Result<(), sqlx::Error> {
    let alert = json!({"kind":"regression-check-incomplete","roundId":round,"versionId":version});
    sqlx::query("UPDATE learning_loops SET alert=$3 WHERE (project_id,bundle_id)=($1,$2)")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(alert)
        .execute(&mut **tx)
        .await?;
    sqlx::query("INSERT INTO learning_alert_deliveries(round_id,user_id) SELECT $1,u.id FROM project_memberships m JOIN users u ON u.id=m.user_id WHERE m.project_id=$2 AND m.role='admin' AND u.email_verified ON CONFLICT DO NOTHING")
        .bind(round)
        .bind(&row.project_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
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

pub(super) async fn restore(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: Uuid,
    actor: &str,
    note: Option<&str>,
    confirm: bool,
) -> ApiResult<bool> {
    let (channel, parent, adopted, revision): (String, Uuid, Option<Uuid>, i64) = sqlx::query_as(
        "SELECT channel,parent_version_id,adopted_version_id,channel_revision FROM learning_rounds WHERE (project_id,bundle_id,id)=($1,$2,$3)",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .bind(round)
    .fetch_optional(&mut **tx)
    .await
    .map_err(db)?
    .ok_or_else(|| missing("Learning round not found"))?;
    let stale = || {
        err(
            StatusCode::CONFLICT,
            "round-not-at-head",
            "The round has no adoption at the channel head",
        )
    };
    let adopted = adopted.ok_or_else(stale)?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!(
            "promotion:{}:{}:{}",
            row.project_id, row.bundle_id, channel
        ))
        .execute(&mut **tx)
        .await
        .map_err(db)?;
    let (head, current, digest): (Uuid, i64, String) = sqlx::query_as("SELECT c.version_id,c.revision,v.digest FROM channels c JOIN versions v ON v.id=c.version_id WHERE (c.project_id,c.bundle_id,c.name)=($1,$2,$3) FOR UPDATE OF c")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(&channel)
        .fetch_one(&mut **tx)
        .await
        .map_err(db)?;
    if confirm && (head != adopted || current != revision + 1) {
        return Ok(false);
    }
    if head != adopted {
        return Err(stale());
    }
    channels::promote_in_tx(
        tx,
        &row.project_id,
        row.bundle_id,
        &channel,
        actor,
        PromoteRequest {
            version_id: parent.to_string(),
            expected_revision: current.to_string(),
            unevaluated_reason: format!("Restore parent of learning round {round}"),
        },
    )
    .await?;
    sqlx::query("INSERT INTO learning_blocked_versions(project_id,bundle_id,digest,removed_by,note) VALUES($1,$2,$3,$4,$5) ON CONFLICT(project_id,bundle_id,digest) DO UPDATE SET removed_by=excluded.removed_by,note=excluded.note,created_at=now()")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(digest)
        .bind(actor)
        .bind(note)
        .execute(&mut **tx)
        .await
        .map_err(db)?;
    Ok(true)
}

/// A clear drop is ten points, or half the parent's pass rate when that is smaller, so a version
/// that passes few tasks can still lose most of them and revert.
fn clear_drop(parent_rate: f64) -> f64 {
    CLEAR_DROP.min(parent_rate / 2.0)
}

fn regression(parent: &Measurement, child: &Measurement) -> (bool, usize) {
    let passed: std::collections::HashSet<_> = parent
        .report
        .cases
        .iter()
        .filter(|c| evaluations::case_passes(c))
        .map(|c| &c.case_id)
        .collect();
    let flips = child
        .report
        .cases
        .iter()
        .filter(|c| passed.contains(&c.case_id) && !evaluations::case_passes(c))
        .count();
    let parent_rate = pass_rate(parent);
    (
        pass_rate(child) <= parent_rate - clear_drop(parent_rate) + f64::EPSILON
            && flips >= MIN_FLIPS,
        flips,
    )
}

/// The share of rollouts that passed. A judged rollout's score gives partial credit, so a task
/// that starts missing one criterion moves the score a little and the pass rate a lot. The
/// regression control judges on the pass rate, as it did when a score was only pass or fail.
fn pass_rate(measurement: &Measurement) -> f64 {
    let cases = &measurement.report.cases;
    let rate = |case: &evaluations::CaseReport| {
        let passed = case.rollouts.iter().filter(|r| r["passed"] == true).count();
        passed as f64 / case.rollouts.len().max(1) as f64
    };
    cases.iter().map(rate).sum::<f64>() / cases.len().max(1) as f64
}

async fn clear_alert(tx: &mut Tx<'_>, row: &LoopRow) -> Result<(), sqlx::Error> {
    sqlx::query("UPDATE learning_loops SET alert=NULL WHERE (project_id,bundle_id)=($1,$2) AND alert IS NOT NULL")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .execute(&mut **tx)
        .await?;
    Ok(())
}

async fn monitor(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &RoundSummary,
) -> Result<bool, sqlx::Error> {
    let Some(adopted) = round.adopted_version_id else {
        clear_alert(tx, row).await?;
        return Ok(false);
    };
    let live: bool = sqlx::query_scalar("SELECT EXISTS(SELECT FROM learning_rounds r JOIN channels c ON (c.project_id,c.bundle_id,c.name)=(r.project_id,r.bundle_id,r.channel) WHERE r.id=$1 AND c.version_id=r.adopted_version_id AND c.revision=r.channel_revision+1)")
        .bind(round.id)
        .fetch_one(&mut **tx)
        .await?;
    if !live {
        evaluations::cancel_follow_up_measurements(tx, round.id, Some("channel-moved")).await?;
        clear_alert(tx, row).await?;
        return Ok(false);
    }
    let baseline: Option<Measurement> = sqlx::query_as("SELECT e.score,e.report FROM learning_evaluations e JOIN learning_rounds r ON r.id=e.round_id JOIN learning_rounds current ON current.id=$1
        WHERE (r.project_id,r.bundle_id,r.task_revision,r.runtime)=(current.project_id,current.bundle_id,current.task_revision,current.runtime)
        AND r.number<current.number AND e.version_id=current.parent_version_id AND e.role='retained' AND e.status='scored'
        ORDER BY r.number DESC,e.created_at DESC,e.id LIMIT 1")
        .bind(round.id)
        .fetch_optional(&mut **tx)
        .await?;
    let parent = match baseline {
        Some(parent) => parent,
        None => {
            match evaluations::ensure_measurement(
                tx,
                round.id,
                round.parent_version_id,
                "baseline-parent",
            )
            .await?
            {
                Some(parent) => parent,
                None => return Ok(true),
            }
        }
    };
    let child: Measurement = sqlx::query_as("SELECT score,report FROM learning_evaluations WHERE round_id=$1 AND role='retained' AND measurement='initial'")
        .bind(round.id)
        .fetch_one(&mut **tx)
        .await?;
    let (previous_rate, rate) = (pass_rate(&parent), pass_rate(&child));
    if child.score >= parent.score && rate >= previous_rate {
        clear_alert(tx, row).await?;
        return Ok(false);
    }
    let (clear, flips) = regression(&parent, &child);
    let mut alert = json!({"roundId":round.id,"previousScore":parent.score,"score":child.score,"previousPassRate":previous_rate,"passRate":rate,"flippedTasks":flips,"reverted":false});
    let mut pending = false;
    if clear {
        let parent_check = evaluations::ensure_measurement(
            tx,
            round.id,
            round.parent_version_id,
            "confirm-parent",
        )
        .await?;
        let adopted_check =
            evaluations::ensure_measurement(tx, round.id, adopted, "confirm-adoption").await?;
        pending = parent_check.is_none() || adopted_check.is_none();
        if let (Some(p), Some(a)) = (parent_check, adopted_check) {
            sqlx::query("UPDATE learning_rounds SET confirmed_parent_score=$2,confirmed_adoption_score=$3 WHERE id=$1")
                .bind(round.id)
                .bind(p.score)
                .bind(a.score)
                .execute(&mut **tx)
                .await?;
            if regression(&p, &a).0 {
                let restored = restore(tx, row, round.id, "service:learning-loop", None, true)
                    .await
                    .map_err(|e| invariant(e.2))?;
                alert["reverted"] = json!(restored);
                sqlx::query("UPDATE learning_rounds SET reverted=$2 WHERE id=$1")
                    .bind(round.id)
                    .bind(restored)
                    .execute(&mut **tx)
                    .await?;
            }
            sqlx::query("INSERT INTO learning_alert_deliveries(round_id,user_id,previous_score,score,flipped_tasks)
                SELECT $1,u.id,$2,$3,$4 FROM project_memberships m JOIN users u ON u.id=m.user_id WHERE m.project_id=$5 AND m.role='admin' AND u.email_verified ON CONFLICT DO NOTHING")
                .bind(round.id)
                .bind(previous_rate)
                .bind(rate)
                .bind(flips as i32)
                .bind(&row.project_id)
                .execute(&mut **tx)
                .await?;
        }
    }
    sqlx::query("UPDATE learning_loops SET alert=$3 WHERE (project_id,bundle_id)=($1,$2) AND alert IS DISTINCT FROM $3")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(alert)
        .execute(&mut **tx)
        .await?;
    Ok(pending)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `total` judged tasks with four criteria. Tasks from `passing` on miss one criterion on
    /// every rollout, so they fail and still score 0.75.
    fn measured(total: usize, passing: usize) -> Measurement {
        let cases: Vec<_> = (0..total)
            .map(|i| {
                let (passed, score) = if i < passing {
                    (true, 1.0)
                } else {
                    (false, 0.75)
                };
                evaluations::CaseReport {
                    case_id: format!("task-{i}"),
                    rollouts: vec![json!({"score":score,"passed":passed}); 5],
                }
            })
            .collect();
        let failing = (total - passing) as f64;
        Measurement {
            score: 1.0 - 0.25 * failing / total as f64,
            report: sqlx::types::Json(evaluations::Report { cases }),
        }
    }

    /// Twenty tasks, `partial` of which fail.
    fn held_out(partial: usize) -> Measurement {
        measured(20, 20 - partial)
    }

    #[test]
    fn revert_judges_on_passing_tasks_not_on_partial_credit() {
        let (parent, child) = (held_out(0), held_out(6));
        // Six tasks stopped passing. Partial credit moves the score by less than the threshold.
        assert!(parent.score - child.score < CLEAR_DROP);
        assert!((pass_rate(&parent) - pass_rate(&child) - 0.3).abs() < 1e-9);
        assert_eq!(regression(&parent, &child), (true, 6));
        // One task is below both limits, and no change is no regression.
        assert_eq!(regression(&parent, &held_out(1)), (false, 1));
        assert_eq!(regression(&parent, &held_out(0)), (false, 0));
    }

    #[test]
    fn revert_scales_the_drop_to_a_low_pass_rate() {
        // A parent passing 10 of 130 needs a drop of half its pass rate, not ten points.
        let parent = measured(130, 10);
        assert!((clear_drop(pass_rate(&parent)) - 5.0 / 130.0).abs() < 1e-9);
        assert_eq!(regression(&parent, &measured(130, 5)), (true, 5));
        assert_eq!(regression(&parent, &measured(130, 4)), (true, 6));
        assert_eq!(regression(&parent, &measured(130, 6)), (false, 4));
        assert_eq!(regression(&parent, &measured(130, 8)), (false, 2));
        // At a high pass rate the ten-point limit applies.
        assert!((clear_drop(0.9) - CLEAR_DROP).abs() < 1e-9);
    }

    #[test]
    fn revert_needs_two_flipped_tasks_at_a_low_pass_rate() {
        // Two passing tasks falling to one halves the pass rate, but only one task flipped.
        let parent = measured(130, 2);
        assert_eq!(regression(&parent, &measured(130, 1)), (false, 1));
        assert_eq!(regression(&parent, &measured(130, 0)), (true, 2));
        // A parent that passes nothing has nothing to lose.
        assert_eq!(regression(&measured(130, 0), &measured(130, 0)), (false, 0));
    }
}
