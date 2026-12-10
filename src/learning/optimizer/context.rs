use super::{
    super::{
        Tx,
        regularization::{LineageRound, noise_band},
    },
    Candidate, EvolveEvaluation, Pins,
};
use serde_json::{Value, json};
use sqlx::FromRow;
use std::collections::HashMap;
use uuid::Uuid;

#[derive(Debug, Clone)]
pub(in crate::learning) struct HistoryEvaluation {
    pub score: Option<f64>,
    pub mean_task_tokens: Option<f64>,
    pub noise_band: f64,
    pub summary: Value,
}

#[derive(Debug, Clone)]
pub(in crate::learning) struct HistoryCandidate {
    pub sample: i16,
    pub status: String,
    pub drop_reason: Option<String>,
    pub rationale: Option<String>,
    pub diagnosis: Option<Value>,
    pub changes: Option<Value>,
    pub screen: Option<Value>,
    pub evolve: Option<HistoryEvaluation>,
}

#[derive(Debug, Clone)]
pub(in crate::learning) struct HistoryRound {
    pub number: i32,
    pub state: String,
    pub decision: Option<String>,
    pub reason: Option<String>,
    pub parent_version_id: Uuid,
    pub adopted_version_id: Option<Uuid>,
    pub adopted_sample: Option<i16>,
    pub channel: String,
    pub channel_revision: i64,
    pub reverted: bool,
    pub setting: Value,
    pub evolve_revision: i64,
    pub runtime: Option<Value>,
    pub optimizer_model: Option<String>,
    pub optimizer_reasoning_effort: Option<String>,
    pub selection: Option<Value>,
    pub incumbent: Option<HistoryEvaluation>,
    pub candidates: Vec<HistoryCandidate>,
}

impl HistoryRound {
    pub(in crate::learning) fn to_lineage_round(&self) -> LineageRound {
        let adopted_score = self.adopted_sample.and_then(|sample| {
            self.candidates
                .iter()
                .find(|c| c.sample == sample)
                .and_then(|c| c.evolve.as_ref())
                .and_then(|e| e.score)
        });
        LineageRound {
            parent_version_id: self.parent_version_id,
            adopted_version_id: self.adopted_version_id,
            channel_revision: self.channel_revision,
            decision: self.decision.clone(),
            reverted: self.reverted,
            incumbent_score: self.incumbent.as_ref().and_then(|e| e.score),
            adopted_score,
        }
    }

    pub(in crate::learning) fn selection_reason(&self) -> Option<&Value> {
        self.selection
            .as_ref()
            .and_then(|s| s.get("reason"))
            .filter(|r| !r.is_null())
    }
}

#[derive(FromRow)]
struct RoundRow {
    id: Uuid,
    number: i32,
    state: String,
    decision: Option<String>,
    reason: Option<String>,
    parent_version_id: Uuid,
    adopted_version_id: Option<Uuid>,
    adopted_sample: Option<i16>,
    channel: String,
    channel_revision: i64,
    reverted: bool,
    setting: Value,
    evolve_revision: i64,
    runtime: Option<Value>,
    optimizer_model: Option<String>,
    optimizer_reasoning_effort: Option<String>,
    selection: Option<Value>,
}

#[derive(FromRow)]
struct BatchEvaluationRow {
    id: Uuid,
    round_id: Uuid,
    role: String,
    #[sqlx(flatten)]
    eval: EvolveEvaluation,
}

#[derive(FromRow)]
struct BatchCandidateRow {
    round_id: Uuid,
    #[sqlx(flatten)]
    candidate: Candidate,
}

/// Load all prior same-setting rounds, their scored evolve evaluations, and their candidates
/// in three batch queries (serving both prompt history and lineage baseline projections).
pub(super) async fn load_prior_rounds(
    tx: &mut Tx<'_>,
    round: &Pins,
) -> Result<Vec<HistoryRound>, sqlx::Error> {
    let rows: Vec<RoundRow> = sqlx::query_as(
        "SELECT id, number, state, decision, reason, parent_version_id, adopted_version_id,
                adopted_sample, channel, channel_revision, reverted, setting,
                task_revision AS evolve_revision, runtime, optimizer_model,
                optimizer_reasoning_effort,
                selection - ARRAY['versionId','digest','model','inputDigest','reasoningEffort'] AS selection
         FROM learning_rounds
         WHERE (project_id, bundle_id) = ($1, $2) AND number < $3 AND setting = $4
         ORDER BY number",
    )
    .bind(&round.project_id)
    .bind(round.bundle_id)
    .bind(round.number)
    .bind(&round.setting)
    .fetch_all(&mut **tx)
    .await?;

    if rows.is_empty() {
        return Ok(Vec::new());
    }

    let round_ids: Vec<Uuid> = rows.iter().map(|r| r.id).collect();
    let eval_rows: Vec<BatchEvaluationRow> = sqlx::query_as(
        "SELECT id, round_id, role, status, score, mean_task_tokens, version_id, evolve_revision,
                jsonb_build_object(
                    'cases',
                    coalesce(
                        (
                            SELECT jsonb_agg(
                                jsonb_build_object(
                                    'caseId', c.val->'caseId',
                                    'rollouts', coalesce(
                                        (
                                            SELECT jsonb_agg(
                                                jsonb_build_object(
                                                    'score', ro.val->'score',
                                                    'passed', ro.val->'passed'
                                                )
                                                ORDER BY ro.ord
                                            )
                                            FROM jsonb_array_elements(
                                                CASE WHEN jsonb_typeof(c.val->'rollouts')='array'
                                                     THEN c.val->'rollouts'
                                                     ELSE '[]'::jsonb
                                                END
                                            ) WITH ORDINALITY ro(val, ord)
                                        ),
                                        '[]'::jsonb
                                    )
                                )
                                ORDER BY c.ord
                            )
                            FROM jsonb_array_elements(
                                CASE WHEN jsonb_typeof(report->'cases')='array'
                                     THEN report->'cases'
                                     ELSE '[]'::jsonb
                                END
                            ) WITH ORDINALITY c(val, ord)
                        ),
                        '[]'::jsonb
                    )
                ) AS report,
                learning_rollouts_per_task() AS rollouts_per_task
         FROM learning_evaluations
         WHERE round_id = ANY($1) AND split = 'evolve' AND status = 'scored'",
    )
    .bind(&round_ids)
    .fetch_all(&mut **tx)
    .await?;

    let mut incumbents: HashMap<Uuid, HistoryEvaluation> = HashMap::new();
    let mut cand_evals: HashMap<(Uuid, Uuid), HistoryEvaluation> = HashMap::new();
    for row in eval_rows {
        let hist = HistoryEvaluation {
            score: row.eval.score,
            mean_task_tokens: row.eval.mean_task_tokens,
            noise_band: noise_band(&row.eval.report),
            summary: row.eval.summary(false),
        };
        if row.role == "incumbent" {
            incumbents.entry(row.round_id).or_insert(hist);
        } else if row.role == "candidate" {
            cand_evals.insert((row.round_id, row.id), hist);
        }
    }

    let cand_rows: Vec<BatchCandidateRow> = sqlx::query_as(
        "SELECT round_id, sample, status, drop_reason, rationale, changes, diagnosis, scan,
                screen, version_id, evaluation_id, evolve_score
         FROM learning_candidates
         WHERE round_id = ANY($1)
         ORDER BY round_id, sample",
    )
    .bind(&round_ids)
    .fetch_all(&mut **tx)
    .await?;

    let mut cands_by_round: HashMap<Uuid, Vec<HistoryCandidate>> = HashMap::new();
    for row in cand_rows {
        let c = row.candidate;
        let evolve = c
            .evaluation_id
            .and_then(|eval_id| cand_evals.remove(&(row.round_id, eval_id)));
        cands_by_round
            .entry(row.round_id)
            .or_default()
            .push(HistoryCandidate {
                sample: c.sample,
                status: c.status,
                drop_reason: c.drop_reason,
                rationale: c.rationale,
                diagnosis: c.diagnosis,
                changes: c.changes,
                screen: c.screen,
                evolve,
            });
    }

    let mut history = Vec::with_capacity(rows.len());
    for row in rows {
        let incumbent = incumbents.remove(&row.id);
        let candidates = cands_by_round.remove(&row.id).unwrap_or_default();
        history.push(HistoryRound {
            number: row.number,
            state: row.state,
            decision: row.decision,
            reason: row.reason,
            parent_version_id: row.parent_version_id,
            adopted_version_id: row.adopted_version_id,
            adopted_sample: row.adopted_sample,
            channel: row.channel,
            channel_revision: row.channel_revision,
            reverted: row.reverted,
            setting: row.setting,
            evolve_revision: row.evolve_revision,
            runtime: row.runtime,
            optimizer_model: row.optimizer_model,
            optimizer_reasoning_effort: row.optimizer_reasoning_effort,
            selection: row.selection,
            incumbent,
            candidates,
        });
    }
    Ok(history)
}

/// Project the newest-first lineage slice matching a round's `(task_revision, runtime, channel)`.
pub(in crate::learning) fn lineage_rounds(
    prior: &[HistoryRound],
    evolve_revision: i64,
    runtime: &Option<Value>,
    channel: &str,
) -> Vec<LineageRound> {
    prior
        .iter()
        .rev()
        .filter(|r| {
            r.evolve_revision == evolve_revision && &r.runtime == runtime && r.channel == channel
        })
        .map(HistoryRound::to_lineage_round)
        .collect()
}

/// Render the canonical JSON `history` array (exact byte-identical schema with `reverted` excluded
/// and scanner-rejected candidate details omitted).
pub(super) fn render_history_json(prior: &[HistoryRound]) -> Value {
    let mut history = Vec::with_capacity(prior.len());
    for round in prior {
        let mut entry = json!({
            "round": round.number,
            "state": round.state,
            "decision": round.decision,
            "reason": round.reason,
            "parentVersionId": round.parent_version_id,
            "adoptedVersionId": round.adopted_version_id,
            "setting": round.setting,
            "evolveRevision": round.evolve_revision,
            "optimizerModel": round.optimizer_model,
            "selection": round.selection,
            "incumbent": round.incumbent.as_ref().map(|e| &e.summary),
        });
        if let Some(effort) = &round.optimizer_reasoning_effort {
            entry["optimizerReasoningEffort"] = json!(effort);
        }
        let mut entries = Vec::with_capacity(round.candidates.len());
        for candidate in &round.candidates {
            let mut doc = json!({
                "sample": candidate.sample,
                "status": candidate.status,
                "dropReason": candidate.drop_reason,
            });
            if candidate.drop_reason.as_deref() != Some("scanner-rejected") {
                doc["rationale"] = json!(candidate.rationale);
                doc["diagnosis"] = json!(candidate.diagnosis);
                doc["changes"] = json!(candidate.changes);
                doc["screen"] = json!(candidate.screen);
                doc["evolve"] = json!(candidate.evolve.as_ref().map(|e| &e.summary));
            }
            entries.push(doc);
        }
        entry["candidates"] = json!(entries);
        history.push(entry);
    }
    json!(history)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn render_history_json_matches_canonical_schema_and_omits_reverted_and_scanner_rejected() {
        let parent = Uuid::nil();
        let adopted = Uuid::from_u128(1);
        let round = HistoryRound {
            number: 1,
            state: "completed".into(),
            decision: Some("adopted".into()),
            reason: None,
            parent_version_id: parent,
            adopted_version_id: Some(adopted),
            adopted_sample: Some(1),
            channel: "learning".into(),
            channel_revision: 1,
            reverted: true,
            setting: json!({"policyModel": "m"}),
            evolve_revision: 2,
            runtime: Some(json!({"provider": "openai"})),
            optimizer_model: Some("opt".into()),
            optimizer_reasoning_effort: None,
            selection: Some(json!({"decision": "adopt", "sample": 1, "reason": "better"})),
            incumbent: Some(HistoryEvaluation {
                score: Some(0.5),
                mean_task_tokens: Some(1000.0),
                noise_band: 0.05,
                summary: json!({"cases": [], "meanTaskTokens": 1000.0, "score": 0.5}),
            }),
            candidates: vec![
                HistoryCandidate {
                    sample: 1,
                    status: "evaluated".into(),
                    drop_reason: None,
                    rationale: Some("keep".into()),
                    diagnosis: Some(json!({"problem": {"new": "p"}, "predicted": []})),
                    changes: Some(json!({"edits": [], "files": []})),
                    screen: Some(json!({"verdict": "evaluate", "reason": "ok"})),
                    evolve: Some(HistoryEvaluation {
                        score: Some(0.8),
                        mean_task_tokens: Some(1050.0),
                        noise_band: 0.05,
                        summary: json!({"cases": [], "meanTaskTokens": 1050.0, "score": 0.8}),
                    }),
                },
                HistoryCandidate {
                    sample: 2,
                    status: "dropped".into(),
                    drop_reason: Some("scanner-rejected".into()),
                    rationale: Some("secret leak".into()),
                    diagnosis: None,
                    changes: Some(json!({"edits": [], "files": []})),
                    screen: None,
                    evolve: None,
                },
            ],
        };
        let rendered = render_history_json(&[round]);
        let obj = rendered[0].as_object().unwrap();
        assert!(!obj.contains_key("reverted"));
        assert!(!obj.contains_key("runtime"));
        assert!(!obj.contains_key("channel"));
        assert!(!obj.contains_key("optimizerReasoningEffort"));
        let scanner_rejected = rendered[0]["candidates"][1].as_object().unwrap();
        assert_eq!(scanner_rejected.len(), 3);
        assert!(!scanner_rejected.contains_key("rationale"));
        assert!(!scanner_rejected.contains_key("changes"));
        // Keys in serde_json::Value serialize alphabetically (golden byte check).
        let expected_keys: Vec<&str> = obj.keys().map(String::as_str).collect();
        let mut sorted = expected_keys.clone();
        sorted.sort_unstable();
        assert_eq!(expected_keys, sorted);
    }

    #[sqlx::test(migrations = "./migrations")]
    #[ignore = "requires isolated PostgreSQL"]
    async fn load_prior_rounds_strips_gateway_log_and_reasons_in_sql(pool: sqlx::PgPool) {
        let mut tx = pool.begin().await.unwrap();
        let b = Uuid::new_v4();
        let v = Uuid::new_v4();
        let r1 = Uuid::new_v4();
        let r2 = Uuid::new_v4();
        sqlx::query("INSERT INTO projects(id,name) VALUES('p','p')")
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO bundles(id,project_id,name) VALUES($1,'p','b')")
            .bind(b)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by) VALUES($1,'p',$2,$3,$4,'test')")
            .bind(v)
            .bind(b)
            .bind(format!("sha256:{}", "a".repeat(64)))
            .bind(&include_bytes!("../../../contracts/fixtures/bundle-v1.json")[..])
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO channels(project_id,bundle_id,name,revision,version_id) VALUES('p',$1,'stable',1,$2)")
            .bind(b)
            .bind(v)
            .execute(&mut *tx)
            .await
            .unwrap();
        sqlx::query("INSERT INTO learning_loops(project_id,bundle_id,channel,setting,enrolled_by) VALUES('p',$1,'stable','{}','test')")
            .bind(b)
            .execute(&mut *tx)
            .await
            .unwrap();
        for (id, num) in [(r1, 1), (r2, 2)] {
            sqlx::query("INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,decision,reason,parent_version_id,channel,channel_revision,task_revision,memory_revision,setting,incumbent_score,held_out_error,ended_at) VALUES($1,'p',$2,$3,$4,$5,$6,$7,'stable',1,1,0,'{}',0.75,CASE WHEN $3=1 THEN 'e' END,CASE WHEN $3=1 THEN now() END)")
                .bind(id)
                .bind(b)
                .bind(num)
                .bind(if num == 1 { "completed" } else { "proposing" })
                .bind((num == 1).then_some("kept"))
                .bind((num == 1).then_some("no-candidates"))
                .bind(v)
                .execute(&mut *tx)
                .await
                .unwrap();
        }
        let report = json!({
            "cases": [{
                "caseId": "case-1",
                "rollouts": [
                    {"score": 1.0, "passed": true, "gatewayLog": [{"secret": "huge-trace"}], "reasons": ["verbose reason"]},
                    {"score": 0.5, "passed": false, "gatewayLog": [{"secret": "huge-trace-2"}], "reasons": ["missed criterion"]}
                ]
            }]
        });
        sqlx::query("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,evolve_revision,status,started_at,score,mean_task_tokens,report) VALUES($1,$2,'incumbent','evolve',$3,$4,1,'scored',now(),0.75,120.0,$5)")
            .bind(Uuid::new_v4())
            .bind(r1)
            .bind(v)
            .bind("d")
            .bind(report)
            .execute(&mut *tx)
            .await
            .unwrap();

        let pins = Pins::load(&mut tx, r2).await.unwrap();
        let history = load_prior_rounds(&mut tx, &pins).await.unwrap();
        assert_eq!(history.len(), 1);
        let inc = history[0].incumbent.as_ref().unwrap();
        assert_eq!(inc.score, Some(0.75));
        assert_eq!(inc.summary["cases"][0]["caseId"], "case-1");
        assert_eq!(inc.summary["cases"][0]["passedRollouts"], 1);
        assert_eq!(inc.summary["cases"][0]["meanScore"], 0.75);
        assert!(!inc.summary.to_string().contains("huge-trace"));
        assert!(!inc.summary.to_string().contains("verbose reason"));
    }
}
