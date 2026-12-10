use super::{
    Tx,
    evaluations::{CaseReport, Report, mean_score, passed_rollouts},
};
use crate::{
    AppState, BundlePayload,
    proposal_edits::changed_files,
    proposal_scanner::{Field, findings},
};
use render::{Input, render};
use schema::{validate_proposal, validate_screen, validate_select};
use serde::Serialize;
use serde_json::{Value, json};
use sqlx::FromRow;
use std::{collections::BTreeMap, future::Future, pin::Pin};
use uuid::Uuid;

mod client;
pub(super) mod context;
mod instructions;
mod render;
mod schema;
pub use client::OpenAiModel;
pub use render::optimizer_prompt;
pub(super) use schema::{Diagnosis, DiagnosisProblem, Screen, Selection, Verdict, stored};

#[derive(Debug)]
pub enum ModelError {
    Provider(String),
    ContextTooLarge,
    Format(String),
}

/// Claims allowed per optimizer call before it fails as `provider-failed`.
pub(super) const OPTIMIZER_CALL_ATTEMPTS: i32 = 3;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum OptimizerKind {
    Propose,
    Screen,
    Select,
}

impl OptimizerKind {
    pub(super) fn parse(name: &str) -> Option<Self> {
        match name {
            "propose" => Some(Self::Propose),
            "screen" => Some(Self::Screen),
            "select" => Some(Self::Select),
            _ => None,
        }
    }

    pub(super) fn name(self) -> &'static str {
        match self {
            Self::Propose => "propose",
            Self::Screen => "screen",
            Self::Select => "select",
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct OptimizerPrompt {
    pub system: String,
    pub user: String,
}

#[derive(Debug)]
pub struct ModelOutcome {
    pub result: Result<String, ModelError>,
    pub tokens: i64,
}

impl ModelOutcome {
    pub fn ok(content: String, tokens: i64) -> Self {
        Self {
            result: Ok(content),
            tokens,
        }
    }

    pub fn err(error: ModelError, tokens: i64) -> Self {
        Self {
            result: Err(error),
            tokens,
        }
    }
}

pub type ModelFuture<'a> = Pin<Box<dyn Future<Output = ModelOutcome> + Send + 'a>>;

pub trait OptimizerModel: Send + Sync {
    fn model(&self) -> &str;
    fn reasoning_effort(&self) -> Option<&str> {
        None
    }
    fn complete<'a>(&'a self, prompt: &'a OptimizerPrompt) -> ModelFuture<'a>;
}

#[derive(Clone, Copy)]
pub(super) struct CallKey {
    pub round: Uuid,
    pub kind: OptimizerKind,
    pub sample: i16,
}

#[derive(FromRow)]
pub(super) struct Pins {
    pub id: Uuid,
    pub project_id: String,
    pub bundle_id: Uuid,
    pub number: i32,
    pub parent_version_id: Uuid,
    pub channel: String,
    pub channel_revision: i64,
    pub evolve_revision: i64,
    pub memory_revision: i64,
    pub setting: Value,
    pub runtime: Option<Value>,
    pub optimizer_model: Option<String>,
    pub optimizer_reasoning_effort: Option<String>,
    history_digest: Option<String>,
    memory_digest: Option<String>,
}

impl Pins {
    pub(super) async fn load(tx: &mut Tx<'_>, id: Uuid) -> Result<Self, sqlx::Error> {
        sqlx::query_as(
            "SELECT id,project_id,bundle_id,number,parent_version_id,channel,channel_revision,
            task_revision AS evolve_revision,memory_revision,setting,runtime,optimizer_model,optimizer_reasoning_effort,history_digest,memory_digest
            FROM learning_rounds WHERE id=$1",
        )
        .bind(id)
        .fetch_one(&mut **tx)
        .await
    }

    pub(super) async fn target(&self, tx: &mut Tx<'_>) -> Result<String, sqlx::Error> {
        sqlx::query_scalar("SELECT compatibility_target FROM bundles WHERE (project_id,id)=($1,$2)")
            .bind(&self.project_id)
            .bind(self.bundle_id)
            .fetch_one(&mut **tx)
            .await
    }
}

#[derive(FromRow, Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Candidate {
    pub sample: i16,
    pub status: String,
    pub drop_reason: Option<String>,
    pub rationale: Option<String>,
    pub changes: Option<Value>,
    pub diagnosis: Option<Value>,
    pub scan: Option<Value>,
    pub screen: Option<Value>,
    pub version_id: Option<Uuid>,
    pub evaluation_id: Option<Uuid>,
    pub evolve_score: Option<f64>,
}

pub(super) async fn candidates(
    tx: &mut Tx<'_>,
    round: Uuid,
) -> Result<Vec<Candidate>, sqlx::Error> {
    sqlx::query_as("SELECT * FROM learning_candidates WHERE round_id=$1 ORDER BY sample")
        .bind(round)
        .fetch_all(&mut **tx)
        .await
}

pub(super) fn invariant(message: impl Into<String>) -> sqlx::Error {
    sqlx::Error::Protocol(message.into())
}

pub(super) fn digest(value: &Value) -> String {
    crate::digest(value.to_string().as_bytes())
}

pub(super) async fn version(
    tx: &mut Tx<'_>,
    id: Uuid,
) -> Result<(BundlePayload, String), sqlx::Error> {
    let (bytes, digest): (Vec<u8>, _) =
        sqlx::query_as("SELECT payload,digest FROM versions WHERE id=$1")
            .bind(id)
            .fetch_one(&mut **tx)
            .await?;
    Ok((
        serde_json::from_slice(&bytes).map_err(|_| invariant("Invalid stored payload"))?,
        digest,
    ))
}

#[derive(FromRow)]
pub(super) struct EvolveEvaluation {
    pub rollouts_per_task: i32,
    pub status: String,
    pub score: Option<f64>,
    pub mean_task_tokens: Option<f64>,
    pub version_id: Uuid,
    pub evolve_revision: i64,
    pub report: sqlx::types::Json<Report>,
}

pub(super) async fn evolve_evaluation(
    tx: &mut Tx<'_>,
    round: Uuid,
    role: &str,
    id: Option<Uuid>,
) -> Result<Option<EvolveEvaluation>, sqlx::Error> {
    sqlx::query_as("SELECT status,score,mean_task_tokens,version_id,evolve_revision,report,learning_rollouts_per_task() AS rollouts_per_task
        FROM learning_evaluations WHERE round_id=$1 AND role=$2 AND split='evolve' AND ($3::uuid IS NULL OR id=$3)")
        .bind(round).bind(role).bind(id).fetch_optional(&mut **tx).await
}

impl EvolveEvaluation {
    pub(super) fn scored(&self, revision: i64) -> bool {
        self.status == "scored" && self.evolve_revision == revision
    }

    pub(super) fn summary(&self, full: bool) -> Value {
        let cases: BTreeMap<_, _> = self.report.cases.iter().map(|c| (&c.case_id, c)).collect();
        json!({"score": self.score, "meanTaskTokens": self.mean_task_tokens, "cases": cases.values().map(|case| case_summary(case, full)).collect::<Vec<_>>()})
    }
}

fn case_summary(case: &CaseReport, full: bool) -> Value {
    let mut result = json!({
        "caseId": case.case_id, "passedRollouts": passed_rollouts(case), "meanScore": mean_score(case),
    });
    if full {
        result["rollouts"] = json!(case.rollouts);
    }
    result
}

pub(super) async fn enqueue_select_if_admissible(
    tx: &mut Tx<'_>,
    round: &Pins,
) -> Result<bool, sqlx::Error> {
    let input = render(tx, round, OptimizerKind::Select).await?;
    if input.admissible_samples.is_empty() {
        return Ok(false);
    }
    sqlx::query("INSERT INTO learning_optimizer_calls(round_id,kind,sample,input_digest) VALUES($1,$2,$3,$4)")
        .bind(round.id)
        .bind(OptimizerKind::Select.name())
        .bind(0i16)
        .bind(digest(&input.data))
        .execute(&mut **tx)
        .await?;
    Ok(true)
}

pub(super) async fn enqueue(
    tx: &mut Tx<'_>,
    round: &Pins,
    kind: OptimizerKind,
    sample: i16,
) -> Result<(), sqlx::Error> {
    let input_digest = if matches!(kind, OptimizerKind::Propose) && sample > 1 {
        sqlx::query_scalar(
            "SELECT input_digest FROM learning_optimizer_calls
             WHERE (round_id,kind,sample)=($1,'propose',1)",
        )
        .bind(round.id)
        .fetch_one(&mut **tx)
        .await?
    } else {
        let input = render(tx, round, kind).await?;
        if matches!(kind, OptimizerKind::Propose) {
            sqlx::query(
                "UPDATE learning_rounds SET history_digest=$2,memory_digest=$3 WHERE id=$1",
            )
            .bind(round.id)
            .bind(digest(&input.data["history"]))
            .bind(digest(&input.data["improvementMemory"]))
            .execute(&mut **tx)
            .await?;
        }
        digest(&input.data)
    };
    if matches!(kind, OptimizerKind::Propose) {
        sqlx::query("INSERT INTO learning_candidates(round_id,sample) VALUES($1,$2)")
            .bind(round.id)
            .bind(sample)
            .execute(&mut **tx)
            .await?;
    }
    sqlx::query("INSERT INTO learning_optimizer_calls(round_id,kind,sample,input_digest) VALUES($1,$2,$3,$4)")
        .bind(round.id).bind(kind.name()).bind(sample).bind(input_digest).execute(&mut **tx).await?;
    Ok(())
}

async fn call_with_retry<T>(
    model: &dyn OptimizerModel,
    kind: OptimizerKind,
    data: &Value,
    validate: impl Fn(&str) -> Result<T, String>,
) -> (Result<T, ModelError>, i64) {
    let mut retry_data = None;
    let mut total_tokens: i64 = 0;
    loop {
        let prompt = optimizer_prompt(kind, retry_data.as_ref().unwrap_or(data));
        let outcome = model.complete(&prompt).await;
        total_tokens = total_tokens.saturating_add(outcome.tokens);
        let result = outcome
            .result
            .and_then(|content| validate(&content).map_err(ModelError::Format));
        match result {
            Err(ModelError::Format(error)) if retry_data.is_none() => {
                let mut retry = data.clone();
                retry["parserError"] = json!(error);
                retry_data = Some(retry);
            }
            _ => return (result, total_tokens),
        }
    }
}

enum CallOutput {
    Clean(Value),
    Rejected(Value),
}

fn scan_proposal(
    parent: &BundlePayload,
    changes: Value,
    candidate: BundlePayload,
    diagnosis: Diagnosis,
    rationale: String,
) -> CallOutput {
    let mut items = vec![(Field::Rationale, None, rationale.as_str())];
    if let DiagnosisProblem::New(root) = &diagnosis.problem {
        items.push((Field::RootCause, None, root.as_str()));
    }
    let changed = changed_files(parent, &candidate);
    for file in candidate
        .files
        .iter()
        .filter(|file| changed.contains(file.path.as_str()))
    {
        let path = file.path.as_str();
        if !parent.files.iter().any(|old| old.path == path) {
            items.push((Field::Path, Some(path), path));
        }
        items.push((Field::Text, Some(path), &file.text));
    }
    let findings = findings(&items, parent);
    if findings.is_empty() {
        CallOutput::Clean(json!({
            "schemaVersion": 2, "rationale": rationale, "diagnosis": diagnosis,
            "edits": changes["edits"], "files": changes["files"],
        }))
    } else {
        let diagnosis = (!findings
            .iter()
            .any(|finding| finding.field == Field::RootCause))
        .then_some(diagnosis);
        CallOutput::Rejected(
            json!({"scan": {"clean": false, "findings": findings}, "diagnosis": diagnosis}),
        )
    }
}

async fn request(
    model: &dyn OptimizerModel,
    kind: OptimizerKind,
    input: &Input,
    target: &str,
) -> (Result<CallOutput, ModelError>, i64) {
    let data = &input.data;
    if matches!(kind, OptimizerKind::Propose) {
        let (result, tokens) = call_with_retry(model, kind, data, |content| {
            validate_proposal(content, input, target)
        })
        .await;
        return (
            result.map(|(changes, candidate, diagnosis, rationale)| {
                scan_proposal(&input.parent, changes, candidate, diagnosis, rationale)
            }),
            tokens,
        );
    }
    let samples = match kind {
        OptimizerKind::Screen => &input.candidate_samples,
        OptimizerKind::Select => &input.admissible_samples,
        OptimizerKind::Propose => unreachable!(),
    };
    let (result, tokens) = call_with_retry(model, kind, data, |content| match kind {
        OptimizerKind::Screen => validate_screen(content, samples).map(|output| json!(output)),
        OptimizerKind::Select => validate_select(content, samples).map(|output| json!(output)),
        OptimizerKind::Propose => unreachable!(),
    })
    .await;
    (result.map(CallOutput::Clean), tokens)
}

pub(super) async fn run_call(s: &AppState, key: CallKey) -> Result<(), sqlx::Error> {
    let name = key.kind.name();
    let (attempt, input_digest, round, input, target) = {
        let Some(_permit) = s.runtime.claim_permit().await else {
            return Ok(());
        };
        let Some((attempt, input_digest)): Option<(i32, String)> = sqlx::query_as(
            "UPDATE learning_optimizer_calls SET status='running',attempts=attempts+1,claimed_at=now()
             WHERE (round_id,kind,sample)=($1,$2,$3) AND status='queued' AND attempts<$4 RETURNING attempts,input_digest")
            .bind(key.round).bind(name).bind(key.sample).bind(OPTIMIZER_CALL_ATTEMPTS).fetch_optional(&s.db).await?
        else { return Ok(()); };
        let mut tx = s.db.begin().await?;
        let round = Pins::load(&mut tx, key.round).await?;
        let input = render(&mut tx, &round, key.kind).await?;
        let target = round.target(&mut tx).await?;
        tx.commit().await?;
        (attempt, input_digest, round, input, target)
    };
    let data = &input.data;
    let (result, tokens) = if digest(data) != input_digest
        || round.history_digest.as_deref() != Some(&digest(&data["history"]))
        || round.memory_digest.as_deref() != Some(&digest(&data["improvementMemory"]))
    {
        (Err(ModelError::Provider("input drift".into())), 0)
    } else if let Some(model) = &s.optimizer {
        if Some(model.model()) != round.optimizer_model.as_deref() {
            (Err(ModelError::Provider("model changed".into())), 0)
        } else if model.reasoning_effort() != round.optimizer_reasoning_effort.as_deref() {
            (
                Err(ModelError::Provider("reasoning effort changed".into())),
                0,
            )
        } else {
            request(model.as_ref(), key.kind, &input, &target).await
        }
    } else {
        (Err(ModelError::Provider("optimizer unavailable".into())), 0)
    };
    let (status, output, code, error) = match result {
        Ok(CallOutput::Clean(output)) => ("succeeded", Some(output), None, None),
        Ok(CallOutput::Rejected(output)) => {
            ("failed", Some(output), Some("scanner-rejected"), None)
        }
        Err(ModelError::Provider(error)) => ("failed", None, Some("provider-failed"), Some(error)),
        Err(ModelError::Format(error)) => ("failed", None, Some("format-rejected"), Some(error)),
        Err(ModelError::ContextTooLarge) => {
            let bytes = data.to_string().len();
            eprintln!(
                "learning optimizer context too large for {} ({name}, {bytes} input bytes)",
                key.round
            );
            (
                "failed",
                None,
                Some("optimizer-context-too-large"),
                Some(bytes.to_string()),
            )
        }
    };
    let mut tx = s.db.begin().await?;
    sqlx::query(
        "UPDATE learning_optimizer_calls SET status=$4,output=$5,error_code=$6,error=$7
        WHERE (round_id,kind,sample)=($1,$2,$3) AND status='running' AND attempts=$8",
    )
    .bind(key.round)
    .bind(name)
    .bind(key.sample)
    .bind(status)
    .bind(output)
    .bind(code)
    .bind(error)
    .bind(attempt)
    .execute(&mut *tx)
    .await?;
    sqlx::query("INSERT INTO learning_usage(project_id,bundle_id,day,optimizer_tokens) VALUES($1,$2,(now() AT TIME ZONE 'UTC')::date,$3) ON CONFLICT(project_id,bundle_id,day) DO UPDATE SET optimizer_tokens=learning_usage.optimizer_tokens+excluded.optimizer_tokens").bind(round.project_id).bind(round.bundle_id).bind(tokens).execute(&mut *tx).await?;
    tx.commit().await
}
