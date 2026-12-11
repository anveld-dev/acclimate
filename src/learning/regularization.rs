use super::{
    evaluations::{Report, case_passes},
    optimizer::context::HistoryRound,
};
use crate::{BundleFile, proposal_edits::file_kind_for_path};
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet, HashMap};
use uuid::Uuid;

/// Relative task-token increase allowed at zero score gain (RRSI beta_0).
pub(super) const COST_BETA0: f64 = 0.20;
/// Additional relative task-token increase bought per +1.00 score gain (RRSI beta_1).
pub(super) const COST_BETA1: f64 = 4.0;
/// Absolute task-token allowance floor so tiny initial harnesses are not blocked from adding
/// their first procedures before token baselines mature.
pub(super) const MIN_ABS_TOKEN_ALLOWANCE: f64 = 500.0;
/// Rounds without improvement above `noise_band` before flagging a stall (RRSI w).
const STALL_WINDOW: usize = 2;
/// Recent completed rounds inspected for per-kind yield and pruning (RRSI n_prune).
const PRUNE_WINDOW: usize = 4;
/// Maximum recent rejected/dropped candidate summaries surfaced to the proposer.
const MAX_REJECTED_DIRECTIONS: usize = 8;
const EPS: f64 = 1e-9;
const ALL_KINDS: [&str; 3] = ["instruction", "skill", "memory"];

#[derive(Debug, Clone, PartialEq)]
pub(super) struct Admissibility {
    pub admissible: bool,
    pub delta_score: f64,
    pub delta_task_tokens: Option<f64>,
    pub guardrail_reason: Option<&'static str>,
}

#[derive(Debug, Clone)]
pub(super) struct LineageRound {
    pub parent_version_id: Uuid,
    pub adopted_version_id: Option<Uuid>,
    pub channel_revision: i64,
    pub decision: Option<String>,
    pub reverted: bool,
    pub incumbent_score: Option<f64>,
    pub adopted_score: Option<f64>,
}

#[derive(Debug, Clone)]
pub(super) struct Signals {
    pub noise_band: f64,
    pub best_score: f64,
    pub incumbent_mean_task_tokens: Option<f64>,
    pub stalled: bool,
    pub untried_kinds: Vec<&'static str>,
    pub prune_candidates: Vec<Value>,
    pub rejected_directions: Vec<Value>,
}

impl Signals {
    pub(super) fn to_json(&self) -> Value {
        json!({
            "noiseBand": self.noise_band,
            "bestScore": self.best_score,
            "incumbentMeanTaskTokens": self.incumbent_mean_task_tokens,
            "costBudget": {
                "beta0": COST_BETA0,
                "beta1": COST_BETA1,
                "minAbsTokenAllowance": MIN_ABS_TOKEN_ALLOWANCE,
            },
            "stalled": self.stalled,
            "untriedKinds": self.untried_kinds,
            "pruneCandidates": self.prune_candidates,
            "rejectedDirections": self.rejected_directions,
        })
    }
}

/// Empirical 1-SE noise band `delta`: standard error of the difference between two evaluations on
/// the same tasks, estimated from within-task repeat-rollout variance.
pub(super) fn noise_band(report: &Report) -> f64 {
    let n = report.cases.len();
    if n == 0 {
        return 0.0;
    }
    let mut sum_mean_var = 0.0;
    for case in &report.cases {
        let scores: Vec<f64> = case
            .rollouts
            .iter()
            .filter_map(|r| r["score"].as_f64())
            .collect();
        let r = scores.len();
        if r < 2 {
            continue;
        }
        let mean = scores.iter().sum::<f64>() / r as f64;
        let sample_var = scores
            .iter()
            .map(|s| {
                let d = s - mean;
                d * d
            })
            .sum::<f64>()
            / (r - 1) as f64;
        sum_mean_var += sample_var / r as f64;
    }
    let eval_var = sum_mean_var / ((n * n) as f64);
    (2.0 * eval_var).sqrt()
}

/// Partition evolve case IDs into passing and failing sets so the proposer protects passing tasks.
pub(super) fn case_split(report: &Report) -> (Vec<String>, Vec<String>) {
    let mut passing = Vec::new();
    let mut failing = Vec::new();
    for case in &report.cases {
        if case_passes(case) {
            passing.push(case.case_id.clone());
        } else {
            failing.push(case.case_id.clone());
        }
    }
    passing.sort_unstable();
    failing.sort_unstable();
    (passing, failing)
}

/// Compute `bestScore` (`S*`) strictly over the retained lineage of `(current_parent,
/// current_channel_revision)` on the same channel, setting, task revision and runtime. Reverted
/// adoptions, rolled-back branches, and manual re-releases at a newer channel revision are
/// excluded so the noise floor never becomes unreachable.
pub(super) fn retained_best_score(
    lineage_desc: &[LineageRound],
    current_parent: Uuid,
    current_channel_revision: i64,
    incumbent_score: f64,
) -> f64 {
    let mut head_version = current_parent;
    let mut head_revision = current_channel_revision;
    let mut best = incumbent_score;
    for round in lineage_desc {
        if round.decision.as_deref() == Some("adopted")
            && !round.reverted
            && round.adopted_version_id == Some(head_version)
            && round.channel_revision + 1 == head_revision
        {
            if let Some(score) = round.adopted_score {
                best = best.max(score);
            }
            if let Some(score) = round.incumbent_score {
                best = best.max(score);
            }
            head_version = round.parent_version_id;
            head_revision = round.channel_revision;
        } else if round.parent_version_id == head_version
            && round.channel_revision == head_revision
            && let Some(score) = round.incumbent_score
        {
            best = best.max(score);
        }
    }
    best
}

fn allowed_token_increase(incumbent_tokens: f64, delta_score: f64) -> f64 {
    (COST_BETA0 * incumbent_tokens).max(MIN_ABS_TOKEN_ALLOWANCE)
        + COST_BETA1 * delta_score.max(0.0) * incumbent_tokens
}

/// Deterministic RRSI admissibility gate: enforces the noise-adjusted score floor `S' >= S* - delta`
/// and task-token cost budget `cand - inc <= max(beta0 * inc, minAbsTokenAllowance) + beta1 * max(delta_S, 0) * inc`.
pub(super) fn admissibility(
    incumbent_score: f64,
    best_score: f64,
    candidate_score: f64,
    delta: f64,
    incumbent_tokens: Option<f64>,
    candidate_tokens: Option<f64>,
) -> Admissibility {
    let delta_score = candidate_score - incumbent_score;
    let delta_task_tokens = match (incumbent_tokens, candidate_tokens) {
        (Some(inc), Some(cand)) if inc > 0.0 => Some((cand - inc) / inc),
        (Some(inc), Some(cand)) if inc == 0.0 && cand == 0.0 => Some(0.0),
        _ => None,
    };
    let floor = best_score - delta;
    if candidate_score + EPS < floor {
        return Admissibility {
            admissible: false,
            delta_score,
            delta_task_tokens,
            guardrail_reason: Some("below-noise-floor"),
        };
    }
    if let (Some(inc), Some(cand)) = (incumbent_tokens, candidate_tokens)
        && inc >= 0.0
        && cand >= 0.0
    {
        let allowed = allowed_token_increase(inc, delta_score);
        if (cand - inc) > allowed + EPS {
            return Admissibility {
                admissible: false,
                delta_score,
                delta_task_tokens,
                guardrail_reason: Some("token-cost-exceeded"),
            };
        }
    }
    Admissibility {
        admissible: true,
        delta_score,
        delta_task_tokens,
        guardrail_reason: None,
    }
}

fn kind_for_path(path: &str, declared: &BTreeMap<&str, &'static str>) -> &'static str {
    declared
        .get(path)
        .copied()
        .unwrap_or_else(|| file_kind_for_path(path))
}

fn declared_kind_map(files: &[BundleFile]) -> BTreeMap<&str, &'static str> {
    files
        .iter()
        .filter_map(|file| {
            let kind = match file.kind.as_str() {
                "instruction" => "instruction",
                "skill" => "skill",
                "memory" => "memory",
                _ => return None,
            };
            Some((file.path.as_str(), kind))
        })
        .collect()
}

fn candidate_kinds(
    changes: &Value,
    declared: &BTreeMap<&str, &'static str>,
) -> BTreeSet<&'static str> {
    let mut kinds = BTreeSet::new();
    for key in ["edits", "files"] {
        if let Some(items) = changes.get(key).and_then(Value::as_array) {
            for item in items {
                if let Some(path) = item.get("path").and_then(Value::as_str) {
                    kinds.insert(kind_for_path(path, declared));
                }
            }
        }
    }
    kinds
}

struct LineageBestTracker<'a> {
    best: HashMap<(i64, String, &'a str, Uuid, i64), f64>,
}

impl<'a> LineageBestTracker<'a> {
    fn new() -> Self {
        Self {
            best: HashMap::new(),
        }
    }

    fn step(&mut self, round: &'a HistoryRound) -> Option<f64> {
        let inc_score = round.incumbent.as_ref().and_then(|e| e.score);
        let key = (
            round.evolve_revision,
            round
                .runtime
                .as_ref()
                .map_or_else(String::new, Value::to_string),
            round.channel.as_str(),
            round.parent_version_id,
            round.channel_revision,
        );
        let round_best =
            inc_score.map(|is| self.best.get(&key).copied().map_or(is, |prev| is.max(prev)));
        if let Some(is) = inc_score {
            self.best
                .entry(key.clone())
                .and_modify(|best| *best = best.max(is))
                .or_insert(is);
        }
        if round.decision.as_deref() == Some("adopted")
            && !round.reverted
            && let Some(adopted_version_id) = round.adopted_version_id
        {
            let adopted_score = round.adopted_sample.and_then(|sample| {
                round
                    .candidates
                    .iter()
                    .find(|c| c.sample == sample)
                    .and_then(|c| c.evolve.as_ref())
                    .and_then(|e| e.score)
            });
            let lineage_best = [self.best.get(&key).copied(), adopted_score]
                .into_iter()
                .flatten()
                .reduce(f64::max);
            let adopted_key = (
                key.0,
                key.1,
                key.2,
                adopted_version_id,
                round.channel_revision + 1,
            );
            if let Some(best) = lineage_best {
                self.best.insert(adopted_key, best);
            } else {
                self.best.remove(&adopted_key);
            }
        }
        round_best
    }
}

/// Compute RRSI-inspired search regularization signals from typed same-setting history, lineage
/// baseline and current incumbent evaluation.
pub(super) fn compute_signals(
    rounds: &[HistoryRound],
    harness_files: &[BundleFile],
    task_revision: i64,
    incumbent_score: f64,
    best_score: f64,
    incumbent_report: &Report,
    incumbent_tokens: Option<f64>,
) -> Signals {
    let delta = noise_band(incumbent_report);
    let declared = declared_kind_map(harness_files);

    // Track score trajectory over completed rounds on the current task revision.
    let mut trajectory: Vec<f64> = Vec::new();
    for round in rounds {
        if round.evolve_revision == task_revision
            && round.state == "completed"
            && let Some(inc) = round.incumbent.as_ref().and_then(|e| e.score)
        {
            trajectory.push(inc);
        }
    }
    let stalled = trajectory.len() >= STALL_WINDOW
        && (incumbent_score - trajectory[trajectory.len() - STALL_WINDOW]) <= delta + EPS;

    // Recent pruning window spans the last PRUNE_WINDOW *completed* rounds.
    let completed_indices: Vec<usize> = rounds
        .iter()
        .enumerate()
        .filter_map(|(idx, round)| (round.state == "completed").then_some(idx))
        .collect();
    let recent_completed: BTreeSet<usize> = completed_indices
        .iter()
        .rev()
        .take(PRUNE_WINDOW)
        .copied()
        .collect();

    let mut tried_kinds: BTreeSet<&'static str> = BTreeSet::new();
    let mut adopted_rounds_by_kind: BTreeMap<&'static str, Vec<i64>> = BTreeMap::new();
    let mut recent_yield_by_kind: BTreeMap<&'static str, f64> = BTreeMap::new();
    let mut rejected: Vec<Value> = Vec::new();
    let mut lineage_dp = LineageBestTracker::new();

    for (idx, round) in rounds.iter().enumerate() {
        let round_num = i64::from(round.number);
        let inc_score = round.incumbent.as_ref().and_then(|e| e.score);
        let inc_tokens = round.incumbent.as_ref().and_then(|e| e.mean_task_tokens);
        let inc_delta = round.incumbent.as_ref().map_or(0.0, |e| e.noise_band);
        let decision = round.decision.as_deref();
        let round_reason = round.reason.as_deref();
        // The schema pairs adopted_sample with decision='adopted' and the selection's sample.
        let adopted_sample = round.adopted_sample.map(i64::from);
        let round_best = lineage_dp.step(round);

        for cand in &round.candidates {
            let sample = i64::from(cand.sample);
            let status = cand.status.as_str();
            let kinds = cand
                .changes
                .as_ref()
                .map(|c| candidate_kinds(c, &declared))
                .unwrap_or_default();
            let cand_score = cand.evolve.as_ref().and_then(|e| e.score);
            let cand_tokens = cand.evolve.as_ref().and_then(|e| e.mean_task_tokens);
            let is_adopted = adopted_sample == Some(sample);

            if let (Some(cs), Some(is)) = (cand_score, inc_score) {
                let ds = cs - is;
                for kind in &kinds {
                    tried_kinds.insert(kind);
                    if recent_completed.contains(&idx) {
                        recent_yield_by_kind
                            .entry(kind)
                            .and_modify(|best| *best = best.max(ds))
                            .or_insert(ds);
                    }
                    if is_adopted {
                        adopted_rounds_by_kind
                            .entry(kind)
                            .or_default()
                            .push(round_num);
                    }
                }
            }

            if round_reason == Some("channel-moved") {
                continue;
            }
            if !is_adopted && matches!(status, "evaluated" | "screened_out") {
                let ds = match (cand_score, inc_score) {
                    (Some(cs), Some(is)) => Some(cs - is),
                    _ => None,
                };
                let guardrail_reason = match (cand_score, inc_score, round_best) {
                    (Some(cs), Some(is), Some(best)) => {
                        admissibility(is, best, cs, inc_delta, inc_tokens, cand_tokens)
                            .guardrail_reason
                    }
                    _ => None,
                };
                // A round that failed or was stopped before its decision rejected only what the
                // screener and the guardrails had already ruled out. Nobody judged the rest.
                if status == "evaluated" && decision.is_none() && guardrail_reason.is_none() {
                    continue;
                }
                let reason = if status == "screened_out" {
                    cand.screen
                        .as_ref()
                        .and_then(|s| s.get("reason"))
                        .cloned()
                        .unwrap_or(Value::Null)
                } else if let Some(guardrail) = guardrail_reason {
                    json!(guardrail)
                } else if decision == Some("adopted") {
                    json!("not-selected")
                } else if let Some(sel_reason) = round.selection_reason() {
                    sel_reason.clone()
                } else if round_reason == Some("no-admissible-candidates") {
                    json!("below-noise-floor")
                } else {
                    json!(round_reason)
                };
                rejected.push(json!({
                    "round": round_num,
                    "sample": sample,
                    "status": status,
                    "kinds": kinds.into_iter().collect::<Vec<_>>(),
                    "rationale": cand.rationale,
                    "deltaScore": ds,
                    "reason": reason,
                }));
            }
        }
    }

    if rejected.len() > MAX_REJECTED_DIRECTIONS {
        let keep_from = rejected.len() - MAX_REJECTED_DIRECTIONS;
        rejected.drain(0..keep_from);
    }

    let untried_kinds: Vec<&'static str> = ALL_KINDS
        .into_iter()
        .filter(|k| !tried_kinds.contains(k))
        .collect();

    let mut prune_candidates = Vec::new();
    for kind in &tried_kinds {
        let best_recent = recent_yield_by_kind.get(kind).copied();
        let adopted_rounds = adopted_rounds_by_kind.get(kind);
        if adopted_rounds.is_some_and(|r| !r.is_empty())
            && matches!(best_recent, Some(gain) if gain <= EPS)
        {
            prune_candidates.push(json!({
                "kind": kind,
                "recentBestDeltaScore": best_recent,
                "adoptedRounds": adopted_rounds,
            }));
        }
    }

    Signals {
        noise_band: delta,
        best_score,
        incumbent_mean_task_tokens: incumbent_tokens,
        stalled,
        untried_kinds,
        prune_candidates,
        rejected_directions: rejected,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning::{
        evaluations::CaseReport,
        optimizer::context::{HistoryCandidate, HistoryEvaluation},
    };

    fn report_from(rows: &[(&str, &[f64])]) -> Report {
        Report {
            cases: rows
                .iter()
                .map(|(id, scores)| CaseReport {
                    case_id: (*id).to_owned(),
                    rollouts: scores
                        .iter()
                        .map(|s| json!({"score": *s, "passed": *s >= 1.0}))
                        .collect(),
                })
                .collect(),
        }
    }

    #[test]
    fn noise_band_is_zero_for_deterministic_rollouts_and_scales_by_total_cases() {
        let det = report_from(&[("a", &[1.0; 5]), ("b", &[0.0; 5])]);
        assert_eq!(noise_band(&det), 0.0);

        // Two tasks, each with scores [0, 0, 1, 1, 1]: sample var = 3/10 = 0.3 per task.
        // sum_mean_var = 2 * (0.3 / 5) = 0.12; eval_var = 0.12 / 4 = 0.03; delta = sqrt(0.06).
        let noisy_two = report_from(&[
            ("a", &[0.0, 0.0, 1.0, 1.0, 1.0]),
            ("b", &[0.0, 0.0, 1.0, 1.0, 1.0]),
        ]);
        let expected_two = (0.06_f64).sqrt();
        assert!((noise_band(&noisy_two) - expected_two).abs() < 1e-12);

        // A single-rollout case contributes zero variance while remaining in the N=3 mean denominator.
        let noisy_three = report_from(&[
            ("a", &[0.0, 0.0, 1.0, 1.0, 1.0]),
            ("b", &[0.0, 0.0, 1.0, 1.0, 1.0]),
            ("single", &[1.0]),
        ]);
        let expected_three = (2.0 * (0.12_f64 / 9.0)).sqrt();
        assert!((noise_band(&noisy_three) - expected_three).abs() < 1e-12);
    }

    #[test]
    fn admissibility_enforces_noise_adjusted_floor_and_token_cost_budget_with_small_harness_floor()
    {
        // Above floor, within cost budget -> admissible.
        let ok = admissibility(0.50, 0.55, 0.54, 0.02, Some(3000.0), Some(3450.0));
        assert!(ok.admissible);
        assert_eq!(ok.guardrail_reason, None);

        // Below S* - delta (0.55 - 0.02 = 0.53) -> rejected even if equal to incumbent.
        let floor_fail = admissibility(0.50, 0.55, 0.52, 0.02, Some(3000.0), Some(2800.0));
        assert!(!floor_fail.admissible);
        assert_eq!(floor_fail.guardrail_reason, Some("below-noise-floor"));

        // Mature harness (3000 tokens): zero gain with +25% (+750 > 600) exceeds beta0 -> rejected.
        let cost_fail = admissibility(0.50, 0.50, 0.50, 0.01, Some(3000.0), Some(3750.0));
        assert!(!cost_fail.admissible);
        assert_eq!(cost_fail.guardrail_reason, Some("token-cost-exceeded"));

        // +10pp gain buys beta0 + beta1 * 0.10 = 0.60 (+1800 tokens) -> +50% (+1500) is admissible.
        let paid_gain = admissibility(0.50, 0.50, 0.60, 0.01, Some(3000.0), Some(4500.0));
        assert!(paid_gain.admissible);

        // Small initial harness (400 tokens): adding 350 tokens (<= MIN_ABS_TOKEN_ALLOWANCE=500)
        // is allowed even at zero gain, while adding 600 tokens at zero gain is rejected.
        let small_ok = admissibility(0.40, 0.40, 0.40, 0.01, Some(400.0), Some(750.0));
        assert!(small_ok.admissible);
        let small_fail = admissibility(0.40, 0.40, 0.40, 0.01, Some(400.0), Some(1000.0));
        assert!(!small_fail.admissible);
        assert_eq!(small_fail.guardrail_reason, Some("token-cost-exceeded"));

        // Equal score and equal tokens (zero noise) -> admissible.
        let tie = admissibility(0.0, 0.0, 0.0, 0.0, Some(3.0), Some(3.0));
        assert!(tie.admissible);
    }

    #[test]
    fn retained_best_score_ignores_reverted_rolled_back_and_rereleased_branches() {
        let v0 = Uuid::new_v4();
        let v1 = Uuid::new_v4();
        let v2 = Uuid::new_v4();
        let v_ext = Uuid::new_v4();

        // Round 1 adopted v1 (0.80) at rev 1->2, later reverted to v0 at rev 3 (0.60).
        let after_revert = vec![LineageRound {
            parent_version_id: v0,
            adopted_version_id: Some(v1),
            channel_revision: 1,
            decision: Some("adopted".into()),
            reverted: true,
            incumbent_score: Some(0.60),
            adopted_score: Some(0.80),
        }];
        assert_eq!(retained_best_score(&after_revert, v0, 3, 0.60), 0.60);

        // Unbroken chain v0 (rev 1, 0.50) -> v1 (rev 2, 0.70) -> v2 (rev 3, 0.85).
        let chain = vec![
            LineageRound {
                parent_version_id: v1,
                adopted_version_id: Some(v2),
                channel_revision: 2,
                decision: Some("adopted".into()),
                reverted: false,
                incumbent_score: Some(0.70),
                adopted_score: Some(0.85),
            },
            LineageRound {
                parent_version_id: v0,
                adopted_version_id: Some(v1),
                channel_revision: 1,
                decision: Some("adopted".into()),
                reverted: false,
                incumbent_score: Some(0.50),
                adopted_score: Some(0.70),
            },
        ];
        // Active head (v2, rev 3) with noisy re-measurement 0.83 retains 0.85 from its lineage.
        assert_eq!(retained_best_score(&chain, v2, 3, 0.83), 0.85);
        // Toggling only `reverted = true` on Round 2 excludes its 0.85 even at the same (v2, 3).
        let mut reverted_chain = chain.clone();
        reverted_chain[0].reverted = true;
        assert_eq!(retained_best_score(&reverted_chain, v2, 3, 0.83), 0.83);
        // Active head (v1, rev 2) keeps 0.70 from Round 1 and ignores v2's 0.85.
        assert_eq!(retained_best_score(&chain, v1, 2, 0.68), 0.70);
        // External release at rev 4 resets baseline to the new version's incumbent score.
        assert_eq!(retained_best_score(&chain, v_ext, 4, 0.45), 0.45);

        // Re-releasing previously adopted v1 (originally adopted from v0 at 0.95 -> 0.60 at rev 1->2)
        // after an intermediate release (rev 3) puts v1 at rev 4; must NOT resurrect v0's 0.95.
        let rereleased = vec![LineageRound {
            parent_version_id: v0,
            adopted_version_id: Some(v1),
            channel_revision: 1,
            decision: Some("adopted".into()),
            reverted: false,
            incumbent_score: Some(0.95),
            adopted_score: Some(0.60),
        }];
        assert_eq!(retained_best_score(&rereleased, v1, 4, 0.60), 0.60);
    }

    #[test]
    fn signals_detect_stall_declared_kinds_prune_and_clean_rejected_reasons() {
        let report = report_from(&[("a", &[1.0; 5]), ("b", &[0.0; 5])]);
        let (passing, failing) = case_split(&report);
        assert_eq!(passing, ["a"]);
        assert_eq!(failing, ["b"]);

        let harness = vec![
            BundleFile {
                path: "AGENTS.md".into(),
                kind: "instruction".into(),
                text: "x".into(),
            },
            BundleFile {
                path: "notes.md".into(),
                kind: "memory".into(),
                text: "m".into(),
            },
        ];

        let v0 = Uuid::from_u128(10);
        let v1 = Uuid::from_u128(11);
        let eval = |score: f64, tokens: f64, nb: f64| HistoryEvaluation {
            score: Some(score),
            mean_task_tokens: Some(tokens),
            noise_band: nb,
            summary: json!({"score": score, "meanTaskTokens": tokens, "cases": []}),
        };
        let make_round = |number,
                          decision: Option<&str>,
                          reason: Option<&str>,
                          parent,
                          adopted,
                          adopted_sample,
                          rev,
                          selection,
                          inc,
                          candidates| HistoryRound {
            number,
            state: "completed".into(),
            decision: decision.map(str::to_owned),
            reason: reason.map(str::to_owned),
            parent_version_id: parent,
            adopted_version_id: adopted,
            adopted_sample,
            channel: "learning".into(),
            channel_revision: rev,
            reverted: false,
            setting: json!({}),
            evolve_revision: 1,
            runtime: None,
            optimizer_model: None,
            optimizer_reasoning_effort: None,
            selection,
            incumbent: Some(inc),
            candidates,
        };
        let make_cand =
            |sample, status: &str, rationale: &str, path: &str, screen, evolve| HistoryCandidate {
                sample,
                status: status.into(),
                drop_reason: None,
                rationale: Some(rationale.into()),
                diagnosis: None,
                changes: Some(
                    json!({"edits": [], "files": [{"op": "write", "path": path, "text": "x"}]}),
                ),
                screen,
                evolve,
            };

        let history = vec![
            make_round(
                1,
                Some("adopted"),
                None,
                v0,
                Some(v1),
                Some(1),
                1,
                Some(json!({"decision": "adopt", "sample": 1, "reason": "Winner rationale."})),
                eval(0.4, 3000.0, 0.02),
                vec![
                    make_cand(
                        1,
                        "evaluated",
                        "Add instruction rule.",
                        "AGENTS.md",
                        None,
                        Some(eval(0.5, 3100.0, 0.02)),
                    ),
                    make_cand(
                        2,
                        "evaluated",
                        "Try different phrasing.",
                        "AGENTS.md",
                        None,
                        Some(eval(0.45, 3050.0, 0.02)),
                    ),
                    make_cand(
                        3,
                        "evaluated",
                        "Regressing instruction.",
                        "AGENTS.md",
                        None,
                        Some(eval(0.30, 3000.0, 0.02)),
                    ),
                ],
            ),
            make_round(
                2,
                Some("kept"),
                Some("no-admissible-candidates"),
                v1,
                None,
                None,
                2,
                None,
                eval(0.5, 3100.0, 0.0),
                vec![make_cand(
                    1,
                    "evaluated",
                    "Bloated memory note.",
                    "notes.md",
                    None,
                    Some(eval(0.5, 4500.0, 0.0)),
                )],
            ),
            make_round(
                3,
                Some("kept"),
                Some("channel-moved"),
                v1,
                None,
                None,
                2,
                Some(json!({"decision": "adopt", "sample": 1, "reason": "Would have adopted."})),
                eval(0.5, 3100.0, 0.0),
                vec![make_cand(
                    1,
                    "evaluated",
                    "Ignored channel-moved.",
                    "AGENTS.md",
                    None,
                    Some(eval(0.55, 3100.0, 0.0)),
                )],
            ),
            make_round(
                4,
                Some("kept"),
                Some("selector-kept"),
                v1,
                None,
                None,
                2,
                Some(json!({"decision": "keep", "reason": "Still flat."})),
                eval(0.5, 3100.0, 0.0),
                vec![make_cand(
                    1,
                    "screened_out",
                    "Hardcoded case.",
                    "AGENTS.md",
                    Some(json!({"verdict": "skip", "reason": "Hard-codes case."})),
                    None,
                )],
            ),
        ];
        let signals = compute_signals(&history, &harness, 1, 0.5, 0.5, &report, Some(3100.0));
        assert_eq!(signals.best_score, 0.5);
        assert!(signals.stalled);
        // notes.md has declared kind "memory", so only "skill" remains untried.
        assert_eq!(signals.untried_kinds, ["skill"]);
        assert!(signals.prune_candidates.is_empty());
        // Channel-moved round is excluded; 4 rejected directions remain.
        assert_eq!(signals.rejected_directions.len(), 4);
        // Admissible losing sibling in adopted round does NOT inherit "Winner rationale.".
        assert_eq!(signals.rejected_directions[0]["reason"], "not-selected");
        // Inadmissible below-noise-floor sibling in adopted round is labeled below-noise-floor, not not-selected.
        assert_eq!(
            signals.rejected_directions[1]["reason"],
            "below-noise-floor"
        );
        // Bloated candidate in no-admissible-candidates round surfaces token-cost-exceeded.
        assert_eq!(
            signals.rejected_directions[2]["reason"],
            "token-cost-exceeded"
        );
        assert_eq!(signals.rejected_directions[3]["status"], "screened_out");
    }

    #[test]
    fn prune_candidates_are_adopted_kinds_whose_recent_edits_gained_nothing() {
        let eval = |score: f64| HistoryEvaluation {
            score: Some(score),
            mean_task_tokens: Some(1000.0),
            noise_band: 0.0,
            summary: json!({"score": score, "meanTaskTokens": 1000.0, "cases": []}),
        };
        let candidate = |sample, path: &str, score| HistoryCandidate {
            sample,
            status: "evaluated".into(),
            drop_reason: None,
            rationale: Some("Edit.".into()),
            diagnosis: None,
            changes: Some(
                json!({"edits": [], "files": [{"op": "write", "path": path, "text": "x"}]}),
            ),
            screen: None,
            evolve: Some(eval(score)),
        };
        let round = |number, adopted: bool, candidates| HistoryRound {
            number,
            state: "completed".into(),
            decision: Some(if adopted { "adopted" } else { "kept" }.into()),
            reason: (!adopted).then(|| "selector-kept".into()),
            parent_version_id: Uuid::from_u128(1),
            adopted_version_id: adopted.then(|| Uuid::from_u128(2)),
            adopted_sample: adopted.then_some(1),
            channel: "learning".into(),
            channel_revision: 1,
            reverted: false,
            setting: json!({}),
            evolve_revision: 1,
            runtime: None,
            optimizer_model: None,
            optimizer_reasoning_effort: None,
            selection: Some(json!({"decision": "keep", "reason": "No gain."})),
            incumbent: Some(eval(0.5)),
            candidates,
        };
        let harness = [
            BundleFile {
                path: "AGENTS.md".into(),
                kind: "instruction".into(),
                text: "x".into(),
            },
            BundleFile {
                path: "notes.md".into(),
                kind: "memory".into(),
                text: "m".into(),
            },
        ];
        let report = report_from(&[("a", &[1.0; 5])]);
        let prune = |history: &[HistoryRound]| {
            compute_signals(history, &harness, 1, 0.5, 0.5, &report, Some(1000.0)).prune_candidates
        };
        // An instruction edit was adopted with a gain. The memory edits were never adopted.
        let mut history = vec![round(
            1,
            true,
            vec![
                candidate(1, "AGENTS.md", 0.6),
                candidate(2, "notes.md", 0.4),
            ],
        )];
        // While that adoption is among the last four completed rounds, its gain counts.
        assert!(prune(&history).is_empty());
        for number in 2..=5 {
            history.push(round(
                number,
                false,
                vec![
                    candidate(1, "AGENTS.md", 0.5),
                    candidate(2, "notes.md", 0.3),
                ],
            ));
        }
        // Four later rounds of instruction edits gained nothing, so the adopted kind is listed.
        // Memory edits gained nothing either, but no memory edit was ever adopted.
        assert_eq!(
            prune(&history),
            [json!({"kind": "instruction", "recentBestDeltaScore": 0.0, "adoptedRounds": [1]})]
        );
        // One recent instruction edit with a gain takes the kind off the list.
        history[4].candidates[0].evolve = Some(eval(0.55));
        assert!(prune(&history).is_empty());
    }

    #[test]
    fn rejected_directions_need_a_recorded_decision() {
        let eval = |score: f64| HistoryEvaluation {
            score: Some(score),
            mean_task_tokens: Some(3000.0),
            noise_band: 0.0,
            summary: json!({"score": score, "meanTaskTokens": 3000.0, "cases": []}),
        };
        let candidate = |sample, status: &str, screen, evolve| HistoryCandidate {
            sample,
            status: status.into(),
            drop_reason: None,
            rationale: Some("Add a checklist.".into()),
            diagnosis: None,
            changes: Some(
                json!({"edits": [], "files": [{"op": "write", "path": "AGENTS.md", "text": "x"}]}),
            ),
            screen,
            evolve,
        };
        let round = |number, state: &str, decision: Option<&str>, reason: &str| HistoryRound {
            number,
            state: state.into(),
            decision: decision.map(str::to_owned),
            reason: Some(reason.into()),
            parent_version_id: Uuid::from_u128(1),
            adopted_version_id: None,
            adopted_sample: None,
            channel: "learning".into(),
            channel_revision: 1,
            reverted: false,
            setting: json!({}),
            evolve_revision: 1,
            runtime: None,
            optimizer_model: None,
            optimizer_reasoning_effort: None,
            selection: decision.map(|_| json!({"decision": "keep", "reason": "No gain."})),
            incumbent: Some(eval(0.5)),
            candidates: vec![
                candidate(1, "evaluated", None, Some(eval(0.6))),
                candidate(
                    2,
                    "screened_out",
                    Some(json!({"verdict": "skip", "reason": "Hard-codes a case."})),
                    None,
                ),
            ],
        };
        // A guardrail's verdict stands without a decision: this candidate scored below the floor.
        let mut failed_below_floor = round(7, "failed", None, "selector-unavailable");
        failed_below_floor.candidates = vec![
            candidate(1, "evaluated", None, Some(eval(0.6))),
            candidate(2, "evaluated", None, Some(eval(0.2))),
        ];
        let signals = compute_signals(
            &[failed_below_floor],
            &[],
            1,
            0.5,
            0.5,
            &report_from(&[("a", &[1.0; 5])]),
            Some(3000.0),
        );
        let listed: Vec<(i64, &Value)> = signals
            .rejected_directions
            .iter()
            .map(|d| (d["sample"].as_i64().unwrap(), &d["reason"]))
            .collect();
        assert_eq!(listed, [(2, &json!("below-noise-floor"))]);
        // Rounds 1 to 4 ended before anyone judged their evaluated candidate.
        let history = vec![
            round(1, "failed", None, "selector-unavailable"),
            round(2, "failed", None, "no-matching-executor"),
            round(3, "failed", None, "optimizer-context-too-large"),
            round(4, "stopped", None, "stopped"),
            round(5, "completed", Some("kept"), "selector-kept"),
            // The selector decided, then held-out scoring failed.
            round(6, "failed", Some("kept"), "selector-kept"),
        ];
        let report = report_from(&[("a", &[1.0; 5])]);
        let signals = compute_signals(&history, &[], 1, 0.5, 0.5, &report, Some(3000.0));
        let listed: Vec<(i64, i64, &Value)> = signals
            .rejected_directions
            .iter()
            .map(|d| {
                (
                    d["round"].as_i64().unwrap(),
                    d["sample"].as_i64().unwrap(),
                    &d["reason"],
                )
            })
            .collect();
        let screened = json!("Hard-codes a case.");
        let kept = json!("No gain.");
        // The screener's verdict on a sample stands whatever became of its round.
        assert_eq!(
            listed,
            [
                (1, 2, &screened),
                (2, 2, &screened),
                (3, 2, &screened),
                (4, 2, &screened),
                (5, 1, &kept),
                (5, 2, &screened),
                (6, 1, &kept),
                (6, 2, &screened),
            ]
        );
    }

    #[test]
    fn dp_lineage_tracker_matches_retained_best_score_across_chains_reverts_keeps_and_rereleases() {
        use crate::learning::optimizer::context::lineage_rounds;

        let v0 = Uuid::from_u128(1);
        let v1 = Uuid::from_u128(2);
        let v2 = Uuid::from_u128(3);
        let v3 = Uuid::from_u128(4);
        let rt_a = Some(json!({"taskModel": "a", "judgeModel": "j"}));
        let rt_b = Some(json!({"taskModel": "b", "judgeModel": "j"}));
        let eval = |score: Option<f64>| HistoryEvaluation {
            score,
            mean_task_tokens: Some(1000.0),
            noise_band: 0.0,
            summary: json!({"cases": [], "score": score}),
        };
        let cand = |sample: i16, score: Option<f64>| HistoryCandidate {
            sample,
            status: "evaluated".into(),
            drop_reason: None,
            rationale: Some("r".into()),
            diagnosis: None,
            changes: Some(
                json!({"edits": [], "files": [{"op": "write", "path": "AGENTS.md", "text": "x"}]}),
            ),
            screen: None,
            evolve: Some(eval(score)),
        };
        let round = |number,
                     channel: &str,
                     rev: i64,
                     evolve_rev: i64,
                     runtime: Option<Value>,
                     parent: Uuid,
                     decision: Option<&str>,
                     adopted: Option<Uuid>,
                     reverted: bool,
                     inc: Option<f64>,
                     cand_score: Option<f64>| HistoryRound {
            number,
            state: "completed".into(),
            decision: decision.map(str::to_owned),
            reason: None,
            parent_version_id: parent,
            adopted_version_id: adopted,
            adopted_sample: adopted.map(|_| 1),
            channel: channel.to_owned(),
            channel_revision: rev,
            reverted,
            setting: json!({}),
            evolve_revision: evolve_rev,
            runtime,
            optimizer_model: None,
            optimizer_reasoning_effort: None,
            selection: None,
            incumbent: inc.map(|s| eval(Some(s))),
            candidates: vec![cand(1, cand_score)],
        };

        let rounds = vec![
            // 1: keep at (v0, rev 1)
            round(
                1,
                "stable",
                1,
                1,
                rt_a.clone(),
                v0,
                Some("kept"),
                None,
                false,
                Some(0.55),
                Some(0.40),
            ),
            // 2: adopt v0 -> v1 at rev 1->2 (0.85)
            round(
                2,
                "stable",
                1,
                1,
                rt_a.clone(),
                v0,
                Some("adopted"),
                Some(v1),
                false,
                Some(0.50),
                Some(0.85),
            ),
            // 3: keep at (v1, rev 2), noisy incumbent 0.70 (must retain 0.85)
            round(
                3,
                "stable",
                2,
                1,
                rt_a.clone(),
                v1,
                Some("kept"),
                None,
                false,
                Some(0.70),
                Some(0.80),
            ),
            // 4: adopt v1 -> v2 at rev 2->3, then reverted (0.95 must NOT stick after revert)
            round(
                4,
                "stable",
                2,
                1,
                rt_a.clone(),
                v1,
                Some("adopted"),
                Some(v2),
                true,
                Some(0.72),
                Some(0.95),
            ),
            // 5: after revert back to v1 at rev 4 (new rev 4 ignores reverted round 4 and earlier rev 2)
            round(
                5,
                "stable",
                4,
                1,
                rt_a.clone(),
                v1,
                Some("kept"),
                None,
                false,
                Some(0.60),
                Some(0.75),
            ),
            // 6: adopt v1 -> v2 at rev 4->5 (0.78)
            round(
                6,
                "stable",
                4,
                1,
                rt_a.clone(),
                v1,
                Some("adopted"),
                Some(v2),
                false,
                Some(0.60),
                Some(0.78),
            ),
            // 7: different channel ("beta") at (v2, rev 5) stays isolated
            round(
                7,
                "beta",
                5,
                1,
                rt_a.clone(),
                v2,
                Some("kept"),
                None,
                false,
                Some(0.40),
                Some(0.45),
            ),
            // 8: different runtime at (v2, rev 5) stays isolated
            round(
                8,
                "stable",
                5,
                1,
                rt_b,
                v2,
                Some("kept"),
                None,
                false,
                Some(0.30),
                Some(0.35),
            ),
            // 9: different evolve_revision stays isolated
            round(
                9,
                "stable",
                5,
                2,
                rt_a.clone(),
                v2,
                Some("kept"),
                None,
                false,
                Some(0.20),
                Some(0.25),
            ),
            // 10: manual re-release of v1 at rev 6 must NOT resurrect rev 2's 0.85
            round(
                10,
                "stable",
                6,
                1,
                rt_a.clone(),
                v1,
                Some("kept"),
                None,
                false,
                Some(0.50),
                Some(0.82),
            ),
            // 11: adopt v2 -> v3 on unbroken rev 5->6 (wait, rev 5 branch) with None incumbent on adopt
            round(
                11,
                "stable",
                5,
                1,
                rt_a.clone(),
                v2,
                Some("adopted"),
                Some(v3),
                false,
                None,
                Some(0.81),
            ),
            // 12: continuation on (v3, rev 6) picks up 0.81 (not rev 2's 0.85)
            round(
                12,
                "stable",
                6,
                1,
                rt_a,
                v3,
                Some("kept"),
                None,
                false,
                Some(0.65),
                Some(0.80),
            ),
        ];

        let mut tracker = LineageBestTracker::new();
        for (idx, r) in rounds.iter().enumerate() {
            let dp_best = tracker.step(r);
            let ref_best = r.incumbent.as_ref().and_then(|e| e.score).map(|is| {
                let prefix =
                    lineage_rounds(&rounds[..idx], r.evolve_revision, &r.runtime, &r.channel);
                retained_best_score(&prefix, r.parent_version_id, r.channel_revision, is)
            });
            assert_eq!(dp_best, ref_best, "round {} mismatch", r.number);
        }

        // Verify compute_signals uses the same retained best scores to flag below-noise-floor.
        let report = report_from(&[("a", &[1.0; 5])]);
        let signals = compute_signals(&rounds, &[], 1, 0.65, 0.81, &report, Some(1000.0));
        // Round 3 has incumbent 0.70, retained best 0.85, cand 0.80 -> below-noise-floor.
        let r3 = signals
            .rejected_directions
            .iter()
            .find(|d| d["round"] == 3)
            .unwrap();
        assert_eq!(r3["reason"], "below-noise-floor");
        // Round 10 re-release of v1 at rev 6 has incumbent 0.50, retained best 0.50, cand 0.82 -> admissible!
        let r10 = signals
            .rejected_directions
            .iter()
            .find(|d| d["round"] == 10)
            .unwrap();
        assert_eq!(r10["reason"], Value::Null);
        // Round 12 on (v3, rev 6) has incumbent 0.65, retained best 0.81, cand 0.80 -> below-noise-floor.
        let r12 = signals
            .rejected_directions
            .iter()
            .find(|d| d["round"] == 12)
            .unwrap();
        assert_eq!(r12["reason"], "below-noise-floor");
    }
}
