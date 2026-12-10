use super::super::{memory, regularization};
use super::{
    EvolveEvaluation, OptimizerKind, OptimizerPrompt, Pins, candidates, context, evolve_evaluation,
    instructions::system_text, invariant, schema::Diagnosis, stored, version,
};
use crate::BundlePayload;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub fn optimizer_prompt(kind: OptimizerKind, data: &Value) -> OptimizerPrompt {
    let escaped = data
        .to_string()
        .replace('<', "\\u003c")
        .replace('>', "\\u003e");
    OptimizerPrompt {
        system: system_text(kind),
        user: format!("<untrusted-data>\n{escaped}\n</untrusted-data>"),
    }
}

pub(super) struct Input {
    pub data: Value,
    pub parent: BundlePayload,
    pub known_problem_ids: BTreeSet<String>,
    pub evolve_case_ids: BTreeSet<String>,
    pub candidate_samples: BTreeSet<i16>,
    pub admissible_samples: BTreeSet<i16>,
}

async fn render_feedback(
    tx: &mut super::super::Tx<'_>,
    round: &Pins,
    incumbent: &EvolveEvaluation,
) -> Result<Value, sqlx::Error> {
    let tasks: BTreeMap<String, (Value, Value)> = sqlx::query_as::<_, (String, Value, Value)>(
        "SELECT task_id,input,grader FROM learning_tasks
        WHERE (project_id,bundle_id)=($1,$2) AND added_revision <= $3 AND (retired_revision IS NULL OR retired_revision > $3)",
    )
    .bind(&round.project_id)
    .bind(round.bundle_id)
    .bind(round.evolve_revision)
    .fetch_all(&mut **tx)
    .await?
    .into_iter()
    .map(|(id, input, grader)| (id, (input, grader)))
    .collect();
    let mut doc = incumbent.summary(true);
    doc["versionId"] = json!(incumbent.version_id);
    doc["evolveRevision"] = json!(incumbent.evolve_revision);
    for case in doc["cases"].as_array_mut().expect("case array") {
        let id = case["caseId"].as_str().expect("case id");
        let (input, grader) = tasks
            .get(id)
            .ok_or_else(|| invariant("Missing pinned case"))?;
        // An exact-match failure has no judge reasons. Without the expected answer the optimizer
        // would know only that the case failed. This is the evolve split; held-out is never read here.
        let failed =
            case["passedRollouts"].as_u64() < case["rollouts"].as_array().map(|r| r.len() as u64);
        if grader["type"] == "exact" && failed {
            case["expected"] = grader["expected"].clone();
        }
        case["input"] = input.clone();
    }
    Ok(doc)
}

pub(super) async fn render(
    tx: &mut super::super::Tx<'_>,
    round: &Pins,
    kind: OptimizerKind,
) -> Result<Input, sqlx::Error> {
    let (parent, parent_digest) = version(tx, round.parent_version_id).await?;
    let mut harness = json!(parent);
    harness["versionId"] = json!(round.parent_version_id);
    harness["digest"] = json!(parent_digest);
    let incumbent = evolve_evaluation(tx, round.id, "incumbent", None)
        .await?
        .filter(|evaluation| evaluation.scored(round.evolve_revision))
        .ok_or_else(|| invariant("Missing scored incumbent"))?;
    let mut feedback = render_feedback(tx, round, &incumbent).await?;
    let prior_rounds = context::load_prior_rounds(tx, round).await?;
    let history = context::render_history_json(&prior_rounds);
    let memory = memory::render_memory(
        tx,
        &round.project_id,
        round.bundle_id,
        round.memory_revision,
    )
    .await?;
    let known_problem_ids: BTreeSet<String> = memory["problems"]
        .as_array()
        .map(|items| {
            items
                .iter()
                .filter_map(|p| p["id"].as_str().map(str::to_owned))
                .collect()
        })
        .unwrap_or_default();
    let evolve_case_ids: BTreeSet<String> = incumbent
        .report
        .cases
        .iter()
        .map(|case| case.case_id.clone())
        .collect();
    let incumbent_score = incumbent.score.unwrap_or(0.0);
    let lineage = context::lineage_rounds(
        &prior_rounds,
        round.evolve_revision,
        &round.runtime,
        &round.channel,
    );
    let best_score = regularization::retained_best_score(
        &lineage,
        round.parent_version_id,
        round.channel_revision,
        incumbent_score,
    );
    let signals = regularization::compute_signals(
        &prior_rounds,
        &parent.files,
        round.evolve_revision,
        incumbent_score,
        best_score,
        &incumbent.report,
        incumbent.mean_task_tokens,
    );
    let (passing_cases, failing_cases) = regularization::case_split(&incumbent.report);
    feedback["noiseBand"] = json!(signals.noise_band);
    feedback["bestScore"] = json!(signals.best_score);
    feedback["passingCaseIds"] = json!(passing_cases);
    feedback["failingCaseIds"] = json!(failing_cases);
    let mut data = json!({
        "setting": round.setting, "harness": harness, "feedback": feedback,
        "history": history, "regularization": signals.to_json(), "improvementMemory": memory,
    });
    let status = match kind {
        OptimizerKind::Propose => {
            return Ok(Input {
                data,
                parent,
                known_problem_ids,
                evolve_case_ids,
                candidate_samples: BTreeSet::new(),
                admissible_samples: BTreeSet::new(),
            });
        }
        OptimizerKind::Screen => "generated",
        OptimizerKind::Select => "evaluated",
    };
    let mut entries = Vec::new();
    let mut inadmissible_entries = Vec::new();
    let mut candidate_samples = BTreeSet::new();
    let mut admissible_samples = BTreeSet::new();
    for candidate in candidates(tx, round.id)
        .await?
        .into_iter()
        .filter(|c| c.status == status)
    {
        candidate_samples.insert(candidate.sample);
        let mut entry = json!({
            "sample": candidate.sample, "rationale": candidate.rationale,
            "diagnosis": candidate.diagnosis, "changes": candidate.changes,
        });
        if matches!(kind, OptimizerKind::Select) {
            let eval_id = candidate
                .evaluation_id
                .ok_or_else(|| invariant("Missing candidate evaluation ID"))?;
            let evaluation = evolve_evaluation(tx, round.id, "candidate", Some(eval_id))
                .await?
                .filter(|evaluation| evaluation.scored(round.evolve_revision))
                .ok_or_else(|| invariant("Missing scored candidate evaluation"))?;
            let diagnosis: Diagnosis = stored(&entry["diagnosis"])?;
            let outcome = memory::attempt_outcome(
                &incumbent.report,
                &evaluation.report,
                &diagnosis.predicted,
                evaluation.rollouts_per_task as usize,
            )
            .map_err(invariant)?;
            let mut evolve = evaluation.summary(true);
            evolve["fixed"] = json!(outcome.fixed);
            evolve["missed"] = json!(outcome.missed);
            let regressed: BTreeSet<_> =
                super::super::evaluations::newly_failing(&incumbent.report, &evaluation.report)
                    .collect();
            let adm = regularization::admissibility(
                incumbent_score,
                signals.best_score,
                evaluation.score.unwrap_or(0.0),
                signals.noise_band,
                incumbent.mean_task_tokens,
                evaluation.mean_task_tokens,
            );
            evolve["regressed"] = json!(regressed);
            evolve["passed"] = json!(outcome.passed);
            evolve["total"] = json!(outcome.total);
            evolve["deltaScore"] = json!(adm.delta_score);
            evolve["deltaTaskTokens"] = json!(adm.delta_task_tokens);
            evolve["admissible"] = json!(adm.admissible);
            evolve["guardrailReason"] = json!(adm.guardrail_reason);
            entry["evolve"] = evolve;
            entry["screen"] = json!(candidate.screen);
            if adm.admissible {
                admissible_samples.insert(candidate.sample);
                entries.push(entry);
            } else {
                inadmissible_entries.push(entry);
            }
            continue;
        }
        entries.push(entry);
    }
    data["candidates"] = json!(entries);
    if matches!(kind, OptimizerKind::Select) && !inadmissible_entries.is_empty() {
        data["inadmissibleCandidates"] = json!(inadmissible_entries);
    }
    Ok(Input {
        data,
        parent,
        known_problem_ids,
        evolve_case_ids,
        candidate_samples,
        admissible_samples,
    })
}
