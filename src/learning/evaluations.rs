use super::*;
use chrono::{DateTime, Utc};
use serde::Serialize;
use sqlx::types::Json as DbJson;

pub(crate) mod queue;

pub(super) const PASS_COUNT: usize = 3;

#[derive(FromRow)]
pub(super) struct Measurement {
    pub score: f64,
    pub report: DbJson<Report>,
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct CaseReport {
    pub case_id: String,
    pub rollouts: Vec<Value>,
}

#[derive(Serialize, Deserialize)]
pub(super) struct Report {
    pub cases: Vec<CaseReport>,
}

#[derive(FromRow)]
struct Evaluation {
    id: Uuid,
    round_id: Uuid,
    role: String,
    sample: Option<i16>,
    split: String,
    version_id: Uuid,
    digest: String,
    evolve_revision: Option<i64>,
    status: String,
    score: Option<f64>,
    mean_task_tokens: Option<f64>,
    report: DbJson<Report>,
    held_out_reported_cases: Option<i32>,
    #[sqlx(default)]
    held_out_passed_cases: Option<i64>,
    created_at: DateTime<Utc>,
    started_at: Option<DateTime<Utc>>,
    case_count: i64,
    error: Option<String>,
}

impl Evaluation {
    fn document(&self, full_report: bool) -> Value {
        let mut doc = json!({
            "id":self.id, "roundId":self.round_id, "role":self.role, "sample":self.sample,
            "split":wire_split(&self.split), "versionId":self.version_id, "digest":self.digest,
            "evolveRevision":self.evolve_revision, "status":self.status, "score":self.score, "meanTaskTokens":self.mean_task_tokens, "cases":self.case_count,
            "reportedCases":self.held_out_reported_cases.map_or_else(|| self.report.cases.len(), |count| count as usize), "createdAt":self.created_at, "startedAt":self.started_at,
            "error":self.error
        });
        if self.split == "held_out" {
            doc["passedCases"] = json!(self.held_out_passed_cases.unwrap_or_else(|| {
                self.report.cases.iter().filter(|c| case_passes(c)).count() as i64
            }));
            doc["error"] = json!(self.error.as_ref().map(|_| SAFE_HELD_OUT_ERROR));
        }
        if self.split == "evolve" {
            doc["caseSummaries"] = json!(self.report.cases.iter().map(|case| {
                let passes = passed_rollouts(case);
                json!({"caseId":case.case_id,"passedRollouts":passes,"meanScore":mean_score(case)})
            }).collect::<Vec<_>>());
            if full_report {
                doc["report"] = json!(self.report.0);
            }
        }
        doc
    }
}

pub(super) fn mean_score(case: &CaseReport) -> f64 {
    case.rollouts
        .iter()
        .map(|r| r["score"].as_f64().expect("validated score"))
        .sum::<f64>()
        / case.rollouts.len().max(1) as f64
}

/// The only held-out error detail that callers see, whatever the stored cause.
pub(super) const SAFE_HELD_OUT_ERROR: &str = "held-out-evaluation-failed";

fn wire_split(split: &str) -> &str {
    if split == "held_out" {
        "heldOut"
    } else {
        split
    }
}

const EVALUATION_SCOPE: &str =
    "FROM learning_evaluations e JOIN learning_rounds r ON r.id=e.round_id
    JOIN learning_loops l USING (project_id,bundle_id)
    WHERE (r.project_id,r.bundle_id)=($1,$2)";

pub(super) async fn round_documents(
    tx: &mut Tx<'_>,
    project: &str,
    bundle: Uuid,
    round: Uuid,
    requested: Option<Uuid>,
) -> ApiResult<Vec<Value>> {
    let rows: Vec<Evaluation> = sqlx::query_as(&format!(
        "SELECT e.id,e.round_id,e.role,e.sample,e.split,e.version_id,e.digest,e.evolve_revision,
                e.status,e.score,e.mean_task_tokens,e.created_at,e.started_at,e.error,
                greatest(jsonb_array_length(e.report->'cases'),(SELECT count(DISTINCT task_id) FROM learning_rollouts WHERE evaluation_id=e.id)) AS case_count,
                CASE WHEN e.split='held_out' THEN (SELECT count(*) FROM jsonb_array_elements(e.report->'cases') c WHERE
                (SELECT count(*) FROM jsonb_array_elements(c->'rollouts') v WHERE v->>'passed'='true')>={PASS_COUNT}) END AS held_out_passed_cases,
                CASE WHEN e.split='evolve' THEN e.report ELSE '{{
                    \"cases\": []
                }}'::jsonb END AS report,
                CASE WHEN e.split='held_out' THEN jsonb_array_length(e.report->'cases') END AS held_out_reported_cases
         {EVALUATION_SCOPE} AND e.round_id=$3 AND e.measurement='initial' ORDER BY e.created_at,e.id"
    ))
    .bind(project)
    .bind(bundle)
    .bind(round)
    .fetch_all(&mut **tx)
    .await
    .map_err(db)?;
    if let Some(id) = requested {
        let row = rows
            .iter()
            .find(|r| r.id == id)
            .ok_or_else(|| missing("Learning evaluation not found in this round"))?;
        if row.split == "held_out" {
            return Err(invalid("Held-out evaluations have no readable report"));
        }
    }
    let mut documents = Vec::with_capacity(rows.len());
    for row in rows {
        documents.push(row.document(requested == Some(row.id)));
    }
    Ok(documents)
}

pub(super) fn passed_rollouts(case: &CaseReport) -> usize {
    case.rollouts
        .iter()
        .filter(|rollout| rollout["passed"] == true)
        .count()
}

pub(super) fn case_passes(case: &CaseReport) -> bool {
    passed_rollouts(case) >= PASS_COUNT
}

/// Cases in `after` that fail although the same case passed in `before`.
pub(super) fn newly_failing<'a>(
    before: &Report,
    after: &'a Report,
) -> impl Iterator<Item = &'a String> {
    let passed: std::collections::HashSet<&str> = before
        .cases
        .iter()
        .filter(|case| case_passes(case))
        .map(|case| case.case_id.as_str())
        .collect();
    after
        .cases
        .iter()
        .filter(move |case| !case_passes(case) && passed.contains(case.case_id.as_str()))
        .map(|case| &case.case_id)
}

struct NewEvaluation<'a> {
    round: Uuid,
    role: &'a str,
    split: &'a str,
    version: Uuid,
    digest: &'a str,
    evolve_revision: Option<i64>,
    sample: Option<i16>,
}

async fn insert_evaluation(tx: &mut Tx<'_>, eval: NewEvaluation<'_>) -> Result<Uuid, sqlx::Error> {
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,evolve_revision,sample)
                 VALUES($1,$2,$3,$4,$5,$6,$7,$8)")
        .bind(id)
        .bind(eval.round)
        .bind(eval.role)
        .bind(eval.split)
        .bind(eval.version)
        .bind(eval.digest)
        .bind(eval.evolve_revision)
        .bind(eval.sample)
        .execute(&mut **tx)
        .await?;
    Ok(id)
}

/// Only original rollout measurements supply a score. A previous copy resolves to the
/// same original measurement because the digest, task revision and runtime must match.
async fn reuse_score(tx: &mut Tx<'_>, evaluation: Uuid) -> Result<bool, sqlx::Error> {
    let result = sqlx::query("WITH measurement AS (
        SELECT e.report,e.score,e.mean_task_tokens FROM learning_evaluations dest
        JOIN learning_rounds current ON current.id=dest.round_id
        JOIN learning_rounds previous ON (previous.project_id,previous.bundle_id)=(current.project_id,current.bundle_id)
            AND previous.number<current.number AND previous.task_revision=current.task_revision
            AND previous.runtime=current.runtime
        JOIN learning_evaluations e ON e.round_id=previous.id AND e.digest=dest.digest AND e.split=dest.split
        WHERE dest.id=$1 AND e.status='scored' AND e.measurement='initial'
          AND EXISTS(SELECT FROM learning_rollouts l WHERE l.evaluation_id=e.id AND l.status='scored')
        ORDER BY previous.number DESC,e.created_at DESC,e.id LIMIT 1
    ) UPDATE learning_evaluations dest SET status='scored',report=m.report,score=m.score,mean_task_tokens=m.mean_task_tokens,started_at=now()
      FROM measurement m WHERE dest.id=$1")
        .bind(evaluation)
        .execute(&mut **tx)
        .await?;
    Ok(result.rows_affected() == 1)
}

/// Insert an incumbent evolve evaluation, reusing an identical prior measurement when eligible or
/// queueing fresh rollouts otherwise. Returns whether the score was reused.
pub(super) async fn queue_or_reuse_incumbent(
    tx: &mut Tx<'_>,
    round: Uuid,
    version: Uuid,
    digest: &str,
    evolve_revision: i64,
) -> Result<bool, sqlx::Error> {
    let id = insert_evaluation(
        tx,
        NewEvaluation {
            round,
            role: "incumbent",
            split: "evolve",
            version,
            digest,
            evolve_revision: Some(evolve_revision),
            sample: None,
        },
    )
    .await?;
    if reuse_score(tx, id).await? {
        Ok(true)
    } else {
        queue::queue_evaluation(tx, id).await?;
        Ok(false)
    }
}

/// Insert a candidate evolve evaluation and immediately queue its rollouts.
pub(super) async fn queue_candidate(
    tx: &mut Tx<'_>,
    round: Uuid,
    version: Uuid,
    digest: &str,
    evolve_revision: i64,
    sample: i16,
) -> Result<Uuid, sqlx::Error> {
    let id = insert_evaluation(
        tx,
        NewEvaluation {
            round,
            role: "candidate",
            split: "evolve",
            version,
            digest,
            evolve_revision: Some(evolve_revision),
            sample: Some(sample),
        },
    )
    .await?;
    queue::queue_evaluation(tx, id).await?;
    Ok(id)
}

/// Insert a retained held-out evaluation, optionally reusing an identical prior measurement.
pub(super) async fn queue_retained(
    tx: &mut Tx<'_>,
    round: Uuid,
    version: Uuid,
    digest: &str,
    allow_reuse: bool,
) -> Result<Uuid, sqlx::Error> {
    let id = insert_evaluation(
        tx,
        NewEvaluation {
            round,
            role: "retained",
            split: "held_out",
            version,
            digest,
            evolve_revision: None,
            sample: None,
        },
    )
    .await?;
    if !allow_reuse || !reuse_score(tx, id).await? {
        queue::queue_evaluation(tx, id).await?;
    }
    Ok(id)
}

/// Ensure a follow-up held-out measurement (`baseline-parent`, `confirm-parent`, `confirm-adoption`)
/// is scored, retrying a failed measurement or queueing a fresh one if absent.
pub(super) async fn ensure_measurement(
    tx: &mut Tx<'_>,
    round: Uuid,
    version: Uuid,
    kind: &str,
) -> Result<Option<Measurement>, sqlx::Error> {
    let existing: Option<(Uuid, String)> = sqlx::query_as(
        "SELECT id,status FROM learning_evaluations WHERE round_id=$1 AND measurement=$2 AND role='retained'",
    )
    .bind(round)
    .bind(kind)
    .fetch_optional(&mut **tx)
    .await?;
    match existing {
        Some((id, status)) if status == "scored" => Ok(Some(
            sqlx::query_as("SELECT score,report FROM learning_evaluations WHERE id=$1")
                .bind(id)
                .fetch_one(&mut **tx)
                .await?,
        )),
        Some((id, status)) if status == "failed" => {
            sqlx::query("UPDATE learning_rollouts SET status='queued',attempts=0,error_code=NULL,error_message=NULL,lease_token_hash=NULL WHERE evaluation_id=$1 AND status IN ('failed','cancelled')")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            sqlx::query("UPDATE learning_evaluations SET measurement_retries=measurement_retries+1,status='running',error=NULL,started_at=now() WHERE id=$1")
                .bind(id)
                .execute(&mut **tx)
                .await?;
            Ok(None)
        }
        Some(_) => Ok(None),
        None => {
            let id: Uuid = sqlx::query_scalar("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,measurement) SELECT gen_random_uuid(),$1,'retained','held_out',id,digest,$2 FROM versions WHERE id=$3 RETURNING id")
                .bind(round)
                .bind(kind)
                .bind(version)
                .fetch_one(&mut **tx)
                .await?;
            queue::queue_evaluation(tx, id).await?;
            Ok(None)
        }
    }
}

/// Cancel open follow-up (`measurement <> 'initial'`) held-out evaluations and their active rollouts.
pub(super) async fn cancel_follow_up_measurements(
    tx: &mut Tx<'_>,
    round: Uuid,
    error: Option<&str>,
) -> Result<(), sqlx::Error> {
    sqlx::query("WITH cancelled AS (UPDATE learning_evaluations SET status='cancelled',error=COALESCE($2,error) WHERE round_id=$1 AND measurement<>'initial' AND status IN ('queued','running') RETURNING id)
        UPDATE learning_rollouts SET status='cancelled',lease_token_hash=NULL WHERE evaluation_id IN (SELECT id FROM cancelled) AND status IN ('queued','running','grading')")
        .bind(round)
        .bind(error)
        .execute(&mut **tx)
        .await?;
    Ok(())
}
