use super::super::{
    LoopRow, RoundSummary, Tx,
    evaluations::{self, Measurement},
    missing,
    optimizer::invariant,
};
use super::record_failure_cause;
use crate::{ApiResult, PromoteRequest, channels, db, err};
use axum::http::StatusCode;
use serde_json::json;
use uuid::Uuid;

const MAX_MEASUREMENT_RETRIES: i32 = 2;
const CLEAR_DROP: f64 = 0.10;
const MIN_FLIPS: usize = 2;

pub(super) async fn scoring_held_out(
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

pub(in crate::learning) async fn restore(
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
    channels::lock_promotion(tx, &row.project_id, row.bundle_id, &channel)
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
    let flips = evaluations::newly_failing(&parent.report, &child.report).count();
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
        evaluations::passed_rollouts(case) as f64 / case.rollouts.len().max(1) as f64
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
                    .map_err(|e| invariant(e.detail()))?;
                alert["reverted"] = json!(restored);
                sqlx::query("UPDATE learning_rounds SET reverted=$2 WHERE id=$1")
                    .bind(round.id)
                    .bind(restored)
                    .execute(&mut **tx)
                    .await?;
            }
            queue_admin_alerts(
                tx,
                round.id,
                &row.project_id,
                Some((previous_rate, rate, flips as i32)),
            )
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

pub(super) async fn alert_incomplete_check(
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
    queue_admin_alerts(tx, round, &row.project_id, None).await
}

/// Queues one alert email per verified workspace admin. `scores` is the previous pass rate,
/// the current pass rate and the flipped task count, when the alert reports a regression.
async fn queue_admin_alerts(
    tx: &mut Tx<'_>,
    round: Uuid,
    project: &str,
    scores: Option<(f64, f64, i32)>,
) -> Result<(), sqlx::Error> {
    sqlx::query("INSERT INTO learning_alert_deliveries(round_id,user_id,previous_score,score,flipped_tasks)
        SELECT $1,u.id,$2,$3,$4 FROM project_memberships m JOIN users u ON u.id=m.user_id WHERE m.project_id=$5 AND m.role='admin' AND u.email_verified ON CONFLICT DO NOTHING")
        .bind(round)
        .bind(scores.map(|s| s.0))
        .bind(scores.map(|s| s.1))
        .bind(scores.map(|s| s.2))
        .bind(project)
        .execute(&mut **tx)
        .await?;
    Ok(())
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
