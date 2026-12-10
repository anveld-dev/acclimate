use super::*;

const START_FLOOR: i64 = 20;
const MIN_CHANGED: i64 = 5;
const CHANGE_PERCENT: i64 = 10;

pub(super) async fn counts(tx: &mut Tx<'_>, p: &str, b: Uuid) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as("SELECT (SELECT count(*) FROM learning_round_tasks WHERE (project_id,bundle_id)=($1,$2)),(SELECT count(*) FROM learning_round_held_out_tasks WHERE (project_id,bundle_id)=($1,$2))")
        .bind(p)
        .bind(b)
        .fetch_one(&mut **tx)
        .await
}

pub(super) async fn ready(tx: &mut Tx<'_>, row: &LoopRow) -> Result<bool, sqlx::Error> {
    let (e, h) = counts(tx, &row.project_id, row.bundle_id).await?;
    Ok(e.min(h) >= START_FLOOR)
}

pub(super) async fn pending_edits_cover_floor(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<bool, sqlx::Error> {
    for table in ["learning_tasks", "learning_held_out_tasks"] {
        let possible: i64 = sqlx::query_scalar(&format!("SELECT count(*) FROM {table} t WHERE (project_id,bundle_id)=($1,$2) AND retired_revision IS NULL AND (admission='admitted' OR (admission='pending' AND EXISTS(SELECT FROM {table} old WHERE (old.project_id,old.bundle_id,old.task_id)=(t.project_id,t.bundle_id,t.task_id) AND old.admission='admitted' AND old.retired_revision IS NOT NULL)))"))
            .bind(&row.project_id)
            .bind(row.bundle_id)
            .fetch_one(&mut **tx)
            .await?;
        if possible < START_FLOOR {
            return Ok(false);
        }
    }
    Ok(true)
}

fn enough_changes(changes: i64, live: i64) -> bool {
    changes >= MIN_CHANGED && changes * 100 >= live * CHANGE_PERCENT
}

/// How many more evolve tasks must be added or changed before the task set wakes the loop.
/// Counting each as an addition grows the live set too, so the answer also covers edits.
fn tasks_short(changes: i64, live: i64) -> i64 {
    (0..)
        .find(|n| enough_changes(changes + n, live + n))
        .expect("the share of changes reaches the threshold")
}

/// Evolve tasks added, edited or retired since `revision`, and the live admitted evolve set.
async fn task_changes(
    tx: &mut Tx<'_>,
    row: &LoopRow,
    revision: i64,
) -> Result<(i64, i64), sqlx::Error> {
    sqlx::query_as("SELECT count(DISTINCT task_id) FILTER(WHERE admission_revision>$3 OR (admission='admitted' AND (added_revision>$3 OR retired_revision>$3))),
        count(*) FILTER(WHERE retired_revision IS NULL AND admission='admitted')
        FROM learning_tasks WHERE (project_id,bundle_id)=($1,$2)")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(revision)
        .fetch_one(&mut **tx)
        .await
}

/// After a round fails because the model provider was unavailable, the loop waits this long
/// before it tries again. Each further consecutive outage round doubles the wait, up to
/// `PROVIDER_WAIT_MAX_MINUTES`.
const PROVIDER_WAIT_MINUTES: i64 = 10;
const PROVIDER_WAIT_MAX_MINUTES: i64 = 360;
/// A round that counts toward the daily cap. An outage round does not.
const COUNTS_TOWARD_CAP: &str =
    "(state<>'failed' OR reason IS DISTINCT FROM 'provider-unavailable')";

fn provider_wait(outages: u32) -> chrono::Duration {
    let doublings = outages.saturating_sub(1).min(6);
    chrono::Duration::minutes((PROVIDER_WAIT_MINUTES << doublings).min(PROVIDER_WAIT_MAX_MINUTES))
}

/// When the provider wait after the latest round ends, if that round failed with
/// `provider-unavailable`. The outages counted for the backoff are the consecutive outage rounds
/// back to, and including, one a person started with Start or Resume, so a round that succeeded
/// or failed otherwise, or a person asking for a round, resets the backoff.
pub(super) async fn provider_wait_until(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<Option<chrono::DateTime<chrono::Utc>>, sqlx::Error> {
    let recent: Vec<(bool, bool, Option<chrono::DateTime<chrono::Utc>>)> = sqlx::query_as(
        "SELECT state='failed' AND reason IS NOT DISTINCT FROM 'provider-unavailable',trigger IN ('start','resume'),ended_at
        FROM learning_rounds WHERE (project_id,bundle_id)=($1,$2) ORDER BY number DESC LIMIT 8",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .fetch_all(&mut **tx)
    .await?;
    let Some(&(true, _, Some(ended))) = recent.first() else {
        return Ok(None);
    };
    let mut outages = 0;
    for &(outage, asked, _) in &recent {
        if !outage {
            break;
        }
        outages += 1;
        if asked {
            break;
        }
    }
    Ok(Some(ended + provider_wait(outages)))
}

pub(super) async fn schedule(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<Option<&'static str>, sqlx::Error> {
    #[derive(FromRow)]
    struct PreviousRound {
        state: String,
        decision: Option<String>,
        trigger: String,
        task_revision: i64,
        created_at: chrono::DateTime<chrono::Utc>,
    }
    let previous: Option<PreviousRound> = sqlx::query_as(
        "SELECT state,decision,trigger,task_revision,created_at
        FROM learning_rounds WHERE (project_id,bundle_id)=($1,$2) ORDER BY number DESC LIMIT 1",
    )
    .bind(&row.project_id)
    .bind(row.bundle_id)
    .fetch_optional(&mut **tx)
    .await?;
    let provider_wait = provider_wait_until(tx, row)
        .await?
        .is_some_and(|until| until > chrono::Utc::now());
    let trigger = if let Some(previous) = previous {
        if row.started_at.is_some_and(|t| {
            t > previous.created_at && row.resumed_at.is_none_or(|resumed| resumed <= t)
        }) {
            Some("start")
        } else if row.resumed_at.is_some_and(|t| t > previous.created_at) {
            Some("resume")
        } else if previous.decision.as_deref() == Some("adopted") {
            Some("adoption")
        } else {
            let (changes, live) = task_changes(tx, row, previous.task_revision).await?;
            if enough_changes(changes, live) {
                Some("task-change")
            } else if previous.state == "failed" || previous.trigger != "retry" {
                Some("retry")
            } else {
                None
            }
        }
    } else {
        Some("start")
    };
    let capped: bool = sqlx::query_scalar(&format!("SELECT count(*) >= $3::integer FROM learning_rounds WHERE (project_id,bundle_id)=($1,$2) AND created_at>now()-interval '24 hours' AND {COUNTS_TOWARD_CAP}"))
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .bind(row.max_rounds_per_day)
        .fetch_one(&mut **tx)
        .await?;
    // A person who starts or resumes the loop asks for a round now.
    let waiting = if trigger.is_none() {
        Some("no-new-evidence")
    } else if provider_wait && !matches!(trigger, Some("start" | "resume")) {
        Some("provider-unavailable")
    } else if capped {
        Some("daily-cap")
    } else {
        None
    };
    if waiting.is_some() && row.waiting.as_deref() != waiting {
        sqlx::query("UPDATE learning_loops SET waiting=$3 WHERE (project_id,bundle_id)=($1,$2)")
            .bind(&row.project_id)
            .bind(row.bundle_id)
            .bind(waiting)
            .execute(&mut **tx)
            .await?;
    }
    Ok(trigger.filter(|_| waiting.is_none()))
}

/// When a waiting loop can start its next round, for the waits that end at a known time.
pub(super) async fn next_round_at(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<Option<chrono::DateTime<chrono::Utc>>, sqlx::Error> {
    match row.waiting.as_deref() {
        // The window allows another round once the round that filled it is 24 hours old.
        Some("daily-cap") => Ok(sqlx::query_scalar(&format!("SELECT created_at+interval '24 hours' FROM learning_rounds WHERE (project_id,bundle_id)=($1,$2)
            AND created_at>now()-interval '24 hours' AND {COUNTS_TOWARD_CAP} ORDER BY created_at DESC OFFSET greatest($3-1,0) LIMIT 1"))
            .bind(&row.project_id)
            .bind(row.bundle_id)
            .bind(row.max_rounds_per_day)
            .fetch_optional(&mut **tx)
            .await?),
        Some("provider-unavailable") => provider_wait_until(tx, row).await,
        _ => Ok(None),
    }
}

/// For a loop waiting for new evidence, how many more evolve tasks must be added or changed.
pub(super) async fn tasks_to_wake(
    tx: &mut Tx<'_>,
    row: &LoopRow,
) -> Result<Option<i64>, sqlx::Error> {
    if row.waiting.as_deref() != Some("no-new-evidence") {
        return Ok(None);
    }
    let revision: Option<i64> = sqlx::query_scalar("SELECT task_revision FROM learning_rounds WHERE (project_id,bundle_id)=($1,$2) ORDER BY number DESC LIMIT 1")
        .bind(&row.project_id)
        .bind(row.bundle_id)
        .fetch_optional(&mut **tx)
        .await?;
    let Some(revision) = revision else {
        return Ok(None);
    };
    let (changes, live) = task_changes(tx, row, revision).await?;
    Ok(Some(tasks_short(changes, live)))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn provider_wait_doubles_up_to_six_hours() {
        let minutes: Vec<_> = (1..=8).map(|n| provider_wait(n).num_minutes()).collect();
        assert_eq!(minutes, [10, 20, 40, 80, 160, 320, 360, 360]);
    }

    #[test]
    fn task_change_requires_both_thresholds() {
        assert!(!enough_changes(4, 20));
        assert!(!enough_changes(5, 51));
        assert!(enough_changes(5, 50));
    }

    #[test]
    fn tasks_short_counts_the_tasks_still_needed() {
        assert_eq!(tasks_short(0, 20), 5);
        assert_eq!(tasks_short(3, 20), 2);
        assert_eq!(tasks_short(5, 50), 0);
        // Each addition grows the live set, so 100 live tasks need 12 rather than 10.
        assert_eq!(tasks_short(0, 100), 12);
        assert!(enough_changes(12, 112) && !enough_changes(11, 111));
    }
}
