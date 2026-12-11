use super::{
    Service, Tx, audit, conflict, invalid, lock_active_lease, probe, storable, token, trials,
};
use crate::extract::Path;
use crate::{ApiResult, db};
use acclimate_executor_protocol::{CRITERIA_JUDGE_RUNS, MAX_ATTEMPTS, ResultBody};
use axum::{
    Json,
    extract::State,
    http::{HeaderMap, StatusCode},
};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

/// A judged score is the share of criteria met, averaged over the judgments. A judgment that
/// passed met every criterion, and one that failed missed at least one, which bounds the score.
fn judged_score_fits(score: f64, votes: &[bool], criteria: usize) -> bool {
    let passing = votes.iter().filter(|v| **v).count() as f64;
    let failing = votes.len() as f64 - passing;
    let runs = votes.len() as f64;
    let most = (passing + failing * (criteria as f64 - 1.0) / criteria as f64) / runs;
    // The score counts whole criteria across the judgments.
    let met = score * runs * criteria as f64;
    criteria > 0
        && (met - met.round()).abs() < 1e-6
        && score >= passing / runs - 1e-9
        && score <= most + 1e-9
}

pub(super) fn judge_runs(grader: &Value) -> usize {
    if grader["type"] == "criteria" {
        CRITERIA_JUDGE_RUNS
    } else {
        0
    }
}

pub(super) async fn result(
    State(s): State<Service>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ApiResult<StatusCode> {
    let token_hash = token(&headers)?;
    let mut tx = s.pool.begin().await.map_err(db)?;
    let req = serde_json::from_value::<ResultBody>(storable(body));
    if let Ok(ResultBody::Probe { models }) = req {
        probe::finish(&mut tx, id, &token_hash, models).await?;
        tx.commit().await.map_err(db)?;
        return Ok(StatusCode::NO_CONTENT);
    }
    let trial_id: Option<Uuid> =
        sqlx::query_scalar("SELECT trial_id FROM learning_rollouts WHERE lease_id=$1")
            .bind(id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .flatten();
    if let Some(trial) = trial_id {
        sqlx::query("SELECT id FROM learning_trials WHERE id=$1 FOR UPDATE")
            .bind(trial)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
    }
    let row = lock_active_lease(&mut tx, id, &token_hash).await?;
    let req = match req {
        Ok(ResultBody::Scored { .. })
            if row.get::<Option<String>, _>("kind").as_deref() == Some("conversion") =>
        {
            reject_conversion(&mut tx, id, row.get("trial_id"), None).await?;
            tx.commit().await.map_err(db)?;
            return Err(invalid());
        }
        Ok(body) => body,
        Err(_) if row.get::<Option<String>, _>("kind").as_deref() == Some("conversion") => {
            reject_conversion(&mut tx, id, row.get("trial_id"), None).await?;
            tx.commit().await.map_err(db)?;
            return Err(invalid());
        }
        Err(_) => return Err(invalid()),
    };
    match req {
        ResultBody::Probe { .. } => unreachable!(),
        ResultBody::Error { error, tokens } => {
            let status: String = sqlx::query_scalar(&format!(
                "UPDATE learning_rollouts SET status=CASE attempts WHEN {MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END,error_code=CASE attempts WHEN {MAX_ATTEMPTS} THEN $2 END,error_message=CASE attempts WHEN {MAX_ATTEMPTS} THEN left($3,500) END,tokens=$4,lease_token_hash=NULL WHERE lease_id=$1 RETURNING status"
            ))
            .bind(id)
            .bind(error.code.as_str())
            .bind(error.message)
            .bind(tokens.map(|counts| json!(counts)))
            .fetch_one(&mut *tx)
            .await
            .map_err(db)?;
            let kind = row.get::<Option<String>, _>("kind");
            if status == "failed" && matches!(kind.as_deref(), Some("conversion" | "admission")) {
                let trial: Uuid = row.get("trial_id");
                cancel_trial_siblings(&mut tx, trial).await?;
                if kind.as_deref() == Some("conversion") {
                    sqlx::query("UPDATE learning_task_imports SET failure='Conversion failed after two attempts' WHERE conversion_trial=$1 AND failure IS NULL")
                        .bind(trial)
                        .execute(&mut *tx)
                        .await
                        .map_err(db)?;
                }
            }
        }
        ResultBody::Converted {
            cards,
            set_aside,
            judge_log,
            tokens,
        } => {
            if row.get::<Option<String>, _>("kind").as_deref() != Some("conversion")
                || row.get::<String, _>("status") != "running"
            {
                return Err(conflict());
            }
            let applied = if trials::valid_conversion_entries(
                &row.get::<Value, _>("input"),
                &cards,
                &set_aside,
            ) {
                let card_values: Vec<Value> = cards.iter().map(|c| json!(c)).collect();
                let aside_values: Vec<Value> = set_aside.iter().map(|s| json!(s)).collect();
                crate::learning::trial_work::convert(
                    &mut tx,
                    row.get("trial_id"),
                    &card_values,
                    &aside_values,
                )
                .await
            } else {
                Err(invalid())
            };
            if let Err(error) = applied {
                if error.0.is_client_error() && error.0 != StatusCode::CONFLICT {
                    reject_conversion(&mut tx, id, row.get("trial_id"), Some(json!(tokens)))
                        .await?;
                    tx.commit().await.map_err(db)?;
                }
                return Err(error);
            }
            sqlx::query("UPDATE learning_rollouts SET status='converted',conversion_result=$2,judge_log=$3,tokens=$4,lease_token_hash=NULL WHERE lease_id=$1")
                .bind(id).bind(json!({"cards":cards,"setAside":set_aside})).bind(json!(judge_log)).bind(json!(tokens)).execute(&mut *tx).await.map_err(db)?;
        }
        ResultBody::Scored {
            verdict,
            judge_log,
            tokens,
        } => {
            let grade = row.get::<Option<String>, _>("kind").as_deref() == Some("admission");
            if row.get::<String, _>("status") != if grade { "running" } else { "grading" } {
                return Err(conflict());
            }
            let completed =
                grade || row.get::<Option<String>, _>("stop").as_deref() == Some("completed");
            let grader = row.get::<Value, _>("grader");
            if completed && grader["type"] == "criteria" {
                let votes = verdict.votes.as_ref().ok_or_else(invalid)?;
                let criteria = grader["criteria"].as_array().map(Vec::len);
                if votes.len() != CRITERIA_JUDGE_RUNS
                    || (votes.iter().filter(|v| **v).count() > CRITERIA_JUDGE_RUNS / 2)
                        != verdict.passed
                    || criteria != Some(verdict.reasons.len())
                    || verdict.reasons.iter().any(|r| r.trim().is_empty())
                    || !judged_score_fits(verdict.score, votes, verdict.reasons.len())
                {
                    return Err(invalid());
                }
            } else if verdict.votes.is_some() || verdict.score != f64::from(verdict.passed) {
                return Err(invalid());
            }
            if !completed && verdict.passed {
                return Err(invalid());
            }
            sqlx::query("UPDATE learning_rollouts SET status='scored',score=$2,passed=$3,reasons=$4,judge_log=$5,tokens=$6,votes=$7,lease_token_hash=NULL WHERE lease_id=$1")
                .bind(id)
                .bind(verdict.score)
                .bind(verdict.passed)
                .bind(json!(verdict.reasons))
                .bind(json!(judge_log))
                .bind(json!(tokens))
                .bind(verdict.votes.map(|v|json!(v)))
                .execute(&mut *tx)
                .await
                .map_err(db)?;
        }
    }
    if row.get::<Option<String>, _>("kind").as_deref() == Some("admission") {
        crate::learning::trial_work::apply(&mut tx, row.get("trial_id")).await?;
    }
    audit(
        &mut tx,
        row.get("project"),
        row.get("lease_owner"),
        id,
        &format!("/internal/executor/leases/{id}/result"),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}

async fn cancel_trial_siblings(tx: &mut Tx<'_>, trial: Uuid) -> ApiResult<()> {
    sqlx::query("UPDATE learning_rollouts SET status='cancelled',lease_token_hash=NULL WHERE trial_id=$1 AND status IN ('queued','running','grading')")
        .bind(trial)
        .execute(&mut **tx)
        .await
        .map_err(db)?;
    Ok(())
}

async fn reject_conversion(
    tx: &mut Tx<'_>,
    lease: Uuid,
    trial: Uuid,
    tokens: Option<Value>,
) -> ApiResult<()> {
    sqlx::query("UPDATE learning_rollouts SET status='failed',error_code='invalid-conversion',tokens=$2,lease_token_hash=NULL WHERE lease_id=$1").bind(lease).bind(tokens).execute(&mut **tx).await.map_err(db)?;
    cancel_trial_siblings(tx, trial).await?;
    sqlx::query("UPDATE learning_task_imports SET failure='Executor returned invalid conversion material' WHERE conversion_trial=$1 AND failure IS NULL")
        .bind(trial)
        .execute(&mut **tx)
        .await
        .map_err(db)?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::judged_score_fits;

    #[test]
    fn judged_score_must_agree_with_the_votes() {
        // Four criteria, three judgments.
        assert!(judged_score_fits(1.0, &[true, true, true], 4));
        assert!(!judged_score_fits(0.99, &[true, true, true], 4));
        // Two passing judgments give at least two thirds. The third missed a criterion.
        assert!(judged_score_fits(11.0 / 12.0, &[true, true, false], 4));
        assert!(judged_score_fits(2.0 / 3.0, &[true, true, false], 4));
        assert!(!judged_score_fits(1.0, &[true, true, false], 4));
        assert!(!judged_score_fits(0.5, &[true, true, false], 4));
        // Three failing judgments can still meet most criteria, never all.
        assert!(judged_score_fits(0.75, &[false, false, false], 4));
        assert!(!judged_score_fits(0.7, &[false, false, false], 4));
        assert!(judged_score_fits(0.0, &[false, false, false], 4));
        assert!(!judged_score_fits(1.0, &[false, false, false], 4));
        assert!(!judged_score_fits(f64::NAN, &[false, false, false], 4));
        // A single criterion leaves no room: the score is the share of passing judgments.
        assert!(judged_score_fits(1.0 / 3.0, &[true, false, false], 1));
        assert!(!judged_score_fits(0.5, &[true, false, false], 1));
    }
}
