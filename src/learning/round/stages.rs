use super::super::{
    LoopRow, RoundSummary, Tx, evaluations, memory,
    optimizer::{
        self, Candidate, OptimizerKind, Pins, Screen, Selection, Verdict, invariant, stored,
        version,
    },
};
use super::{channel_head, fail_round, record_failure_cause};
use crate::{BundlePayload, PromoteRequest, channels, encode_payload, proposal_edits::reconstruct};
use serde_json::{Value, json};
use sqlx::FromRow;
use uuid::Uuid;

/// Candidates proposed per round (the paper's k), numbered 1 through k.
const CANDIDATES_PER_ROUND: i16 = 5;

static CLEAN_SCAN: std::sync::LazyLock<Value> =
    std::sync::LazyLock::new(|| json!({"clean": true, "findings": []}));

pub(super) async fn scoring_incumbent(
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
            // The samples share one input and none reads another's output, so all of them are
            // queued together. The first renders the input and pins its digests for the rest.
            for sample in 1..=CANDIDATES_PER_ROUND {
                optimizer::enqueue(tx, &pins, OptimizerKind::Propose, sample).await?;
            }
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
    kind: OptimizerKind,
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

/// Records finished proposals in sample order and moves to screening once every sample has one.
/// The calls run concurrently, so a sample is recorded only after every lower sample is, whatever
/// order the calls finish in.
pub(super) async fn proposing(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
) -> Result<(), sqlx::Error> {
    // Every sample sends the same input, so one context overflow means the others overflow too.
    let overflow: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT FROM learning_optimizer_calls
         WHERE round_id=$1 AND kind='propose' AND error_code='optimizer-context-too-large')",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    if overflow {
        return fail_round(tx, row, round.id, "optimizer-context-too-large").await;
    }
    let pending: Vec<i16> = sqlx::query_scalar(
        "SELECT sample FROM learning_candidates WHERE round_id=$1 AND status='generating' ORDER BY sample",
    )
    .bind(round.id)
    .fetch_all(&mut **tx)
    .await?;
    let mut waiting = false;
    for &sample in &pending {
        let Some(call) = result(tx, round, OptimizerKind::Propose, sample).await? else {
            waiting = true;
            break;
        };
        if call.error_code.as_deref() == Some("optimizer-context-too-large") {
            return fail_round(tx, row, round.id, "optimizer-context-too-large").await;
        }
        record_proposal(tx, round, sample, call).await?;
    }
    // A round that started while proposals still ran one at a time has queued only some samples.
    let created: i16 =
        sqlx::query_scalar("SELECT count(*)::int2 FROM learning_candidates WHERE round_id=$1")
            .bind(round.id)
            .fetch_one(&mut **tx)
            .await?;
    for sample in created + 1..=CANDIDATES_PER_ROUND {
        optimizer::enqueue(tx, round, OptimizerKind::Propose, sample).await?;
        waiting = true;
    }
    if waiting {
        return Ok(());
    }
    let (generated, provider_failed): (i64, i64) = sqlx::query_as(
        "SELECT count(*) FILTER (WHERE status='generated'),count(*) FILTER (WHERE drop_reason='provider-failed')
        FROM learning_candidates WHERE round_id=$1",
    )
    .bind(round.id)
    .fetch_one(&mut **tx)
    .await?;
    if generated > 0 {
        optimizer::enqueue(tx, round, OptimizerKind::Screen, 0).await?;
        set_state(tx, round, "screening").await
    } else if provider_failed == i64::from(CANDIDATES_PER_ROUND) {
        fail_round(tx, row, round.id, "optimizer-unavailable").await
    } else {
        keep(tx, row, round, "no-candidates", None).await
    }
}

async fn record_proposal(
    tx: &mut Tx<'_>,
    round: &Pins,
    sample: i16,
    call: Call,
) -> Result<(), sqlx::Error> {
    let output = call.output.unwrap_or(Value::Null);
    let (mut reason, mut scan, mut diagnosis, mut changes, mut rationale) =
        (call.error_code.as_deref(), None, None, None, None);
    match reason {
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
    Ok(())
}

async fn selector_result(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
    kind: OptimizerKind,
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

pub(super) async fn screening(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
) -> Result<(), sqlx::Error> {
    let Some((output, _)) = selector_result(tx, row, round, OptimizerKind::Screen).await? else {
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

pub(super) async fn evaluating(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
) -> Result<(), sqlx::Error> {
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
    } else if record_failure_cause(tx, round.id, "candidate").await? == Some(true) {
        fail_round(tx, row, round.id, "provider-unavailable").await
    } else {
        keep(tx, row, round, "no-evaluated-candidates", None).await
    }
}

pub(super) async fn selecting(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    round: &Pins,
) -> Result<(), sqlx::Error> {
    let Some((output, input_digest)) =
        selector_result(tx, row, round, OptimizerKind::Select).await?
    else {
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
    channels::lock_promotion(tx, &row.project_id, row.bundle_id, &round.channel).await?;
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
    .map_err(|error| {
        invariant(format!(
            "Round {} promotion failed: {}",
            round.id,
            error.detail()
        ))
    })?;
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
