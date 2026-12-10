use super::super::memory;
use super::{invariant, render::Input};
use crate::{
    BundlePayload,
    proposal_edits::{Changes, reconstruct},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::collections::BTreeSet;

pub(in crate::learning) fn stored<T: serde::de::DeserializeOwned>(
    value: &Value,
) -> Result<T, sqlx::Error> {
    serde_json::from_value(value.clone()).map_err(|_| invariant("Invalid stored optimizer data"))
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Proposal {
    schema_version: u8,
    rationale: String,
    edits: Vec<crate::proposal_edits::Edit>,
    files: Vec<crate::proposal_edits::FileOp>,
    diagnosis: Diagnosis,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::learning) struct Diagnosis {
    pub problem: DiagnosisProblem,
    pub predicted: Vec<String>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub(in crate::learning) enum DiagnosisProblem {
    Id(String),
    New(String),
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::learning) struct Screen {
    pub samples: Vec<ScreenSample>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(in crate::learning) struct ScreenSample {
    pub sample: i16,
    pub verdict: Verdict,
    pub reason: String,
}

#[derive(Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "lowercase")]
pub(in crate::learning) enum Verdict {
    Evaluate,
    Skip,
}

#[derive(Deserialize, Serialize)]
#[serde(tag = "decision", rename_all = "lowercase", deny_unknown_fields)]
pub(in crate::learning) enum Selection {
    Adopt { sample: i16, reason: String },
    Keep { reason: String },
}

fn parse<T: serde::de::DeserializeOwned>(content: &str) -> Result<T, String> {
    serde_json::from_str(content)
        .map_err(|e| format!("Invalid output at line {} column {}", e.line(), e.column()))
}

fn trim(text: &mut String, max: usize, field: &str) -> Result<(), String> {
    *text = text.trim().to_owned();
    if text.is_empty() || text.len() > max || text.contains('\0') {
        return Err(format!("Invalid {field} length or characters"));
    }
    Ok(())
}

fn validate_diagnosis(
    diagnosis: &mut Diagnosis,
    known_problem_ids: &BTreeSet<String>,
    evolve_case_ids: &BTreeSet<String>,
) -> Result<(), String> {
    match &mut diagnosis.problem {
        DiagnosisProblem::Id(id) => {
            if !known_problem_ids.contains(id) {
                return Err("Unknown problem ID".into());
            }
        }
        DiagnosisProblem::New(text) => {
            *text = memory::normalize_root_cause(text).ok_or("Invalid root cause")?;
        }
    }
    diagnosis.predicted.sort_unstable();
    if diagnosis
        .predicted
        .windows(2)
        .any(|pair| pair[0] == pair[1])
        || diagnosis
            .predicted
            .iter()
            .any(|id| !evolve_case_ids.contains(id))
    {
        return Err("Prediction has duplicate or unknown case IDs".into());
    }
    Ok(())
}

pub(super) fn validate_proposal(
    content: &str,
    input: &Input,
    target: &str,
) -> Result<(Value, BundlePayload, Diagnosis, String), String> {
    let mut proposal: Proposal = parse(content)?;
    if proposal.schema_version != 2 {
        return Err("Expected schemaVersion 2".into());
    }
    trim(&mut proposal.rationale, 4096, "rationale")?;
    let changes = Changes {
        edits: proposal.edits,
        files: proposal.files,
    };
    let candidate = reconstruct(&input.parent, &changes, target)?;
    validate_diagnosis(
        &mut proposal.diagnosis,
        &input.known_problem_ids,
        &input.evolve_case_ids,
    )?;
    let changes = json!(changes);
    if has_nul(&changes) {
        return Err("Changes contain a NUL character".into());
    }
    Ok((changes, candidate, proposal.diagnosis, proposal.rationale))
}

fn has_nul(value: &Value) -> bool {
    match value {
        Value::String(text) => text.contains('\0'),
        Value::Array(entries) => entries.iter().any(has_nul),
        Value::Object(entries) => entries.values().any(has_nul),
        _ => false,
    }
}

pub(super) fn validate_screen(content: &str, samples: &BTreeSet<i16>) -> Result<Screen, String> {
    let mut output: Screen = parse(content)?;
    let mut expected = samples.clone();
    for sample in &mut output.samples {
        if !expected.remove(&sample.sample) {
            return Err("Unknown or duplicate screened sample".into());
        }
        trim(&mut sample.reason, 1024, "screen reason")?;
    }
    if !expected.is_empty() {
        return Err("Missing screened sample".into());
    }
    Ok(output)
}

pub(super) fn validate_select(content: &str, samples: &BTreeSet<i16>) -> Result<Selection, String> {
    let mut output: Selection = parse(content)?;
    let reason = match &mut output {
        Selection::Adopt { sample, reason } => {
            if !samples.contains(sample) {
                let list = samples
                    .iter()
                    .map(ToString::to_string)
                    .collect::<Vec<_>>()
                    .join(", ");
                return Err(format!(
                    "Selection must name an admissible sample: [{list}]"
                ));
            }
            reason
        }
        Selection::Keep { reason } => reason,
    };
    trim(reason, 1024, "selection reason")?;
    Ok(output)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn known_problems() -> BTreeSet<String> {
        BTreeSet::from(["P1".into()])
    }

    fn known_cases() -> BTreeSet<String> {
        BTreeSet::from(["a".into(), "b".into()])
    }

    #[test]
    fn diagnosis_requires_exactly_one_known_problem_or_a_valid_new_cause() {
        let problems = known_problems();
        let cases = known_cases();
        for content in [
            r#"{"problem":{"id":"P1"},"predicted":[]}"#,
            r#"{"problem":{"new":" a  b "},"predicted":["b","a"]}"#,
        ] {
            let mut diagnosis = parse(content).unwrap();
            validate_diagnosis(&mut diagnosis, &problems, &cases).unwrap();
        }
        for content in [
            r#"{"problem":{"id":"P9"},"predicted":[]}"#,
            r#"{"problem":{"new":" "},"predicted":[]}"#,
            r#"{"problem":{"id":"P1","new":"cause"},"predicted":[]}"#,
            r#"{"problem":{},"predicted":[]}"#,
            r#"{"problem":{"id":"P1"},"predicted":["a","a"]}"#,
            r#"{"problem":{"id":"P1"},"predicted":["outsider"]}"#,
            r#"{"problem":{"id":"P1"},"predicted":[],"extra":"secret"}"#,
        ] {
            let error = parse(content)
                .and_then(|mut diagnosis| validate_diagnosis(&mut diagnosis, &problems, &cases));
            assert!(error.is_err(), "{content}");
            assert!(!error.unwrap_err().contains("secret"));
        }
        let mut diagnosis = parse(r#"{"problem":{"id":"P1"},"predicted":[]}"#).unwrap();
        assert!(validate_diagnosis(&mut diagnosis, &BTreeSet::new(), &cases).is_err());
    }

    #[test]
    fn screen_requires_each_sample_exactly_once_and_a_bounded_reason() {
        let samples = BTreeSet::from([1, 2]);
        let a = json!({"sample":1,"verdict":"skip","reason":"Reason"});
        let b = json!({"sample":2,"verdict":"evaluate","reason":"Reason"});
        assert!(validate_screen(&json!({"samples":[a,b]}).to_string(), &samples).is_ok());
        for invalid in [
            json!([a]),
            json!([a, a]),
            json!([a,{"sample":3,"verdict":"evaluate","reason":"Reason"}]),
            json!([a,{"sample":2,"verdict":"accept","reason":"Reason"}]),
            json!([a,{"sample":2,"verdict":"evaluate","reason":" "}]),
            json!([a,{"sample":2,"verdict":"evaluate","reason":"a".repeat(1025)}]),
        ] {
            assert!(validate_screen(&json!({"samples":invalid}).to_string(), &samples).is_err());
        }
    }

    #[test]
    fn selection_can_only_adopt_an_evaluated_sample() {
        let samples = BTreeSet::from([1, 2]);
        for content in [
            r#"{"decision":"adopt","sample":1,"reason":"Reason"}"#,
            r#"{"decision":"keep","reason":"Reason"}"#,
        ] {
            assert!(validate_select(content, &samples).is_ok());
        }
        for content in [
            r#"{"decision":"adopt","reason":"Reason"}"#,
            r#"{"decision":"adopt","sample":3,"reason":"Reason"}"#,
            r#"{"decision":"keep","sample":null,"reason":"Reason"}"#,
            r#"{"decision":"keep","sample":1,"reason":"Reason"}"#,
            r#"{"decision":"keep","reason":" "}"#,
        ] {
            assert!(validate_select(content, &samples).is_err(), "{content}");
        }
    }

    #[test]
    fn obsolete_or_extended_proposal_envelopes_are_invalid() {
        let input = Input {
            data: json!({}),
            parent: serde_json::from_value(
                json!({"schemaVersion":1,"files":[{"kind":"instruction","path":"guide.md","text":"old"}]}),
            )
            .unwrap(),
            known_problem_ids: known_problems(),
            evolve_case_ids: known_cases(),
            candidate_samples: BTreeSet::new(),
            admissible_samples: BTreeSet::new(),
        };
        let mut proposal = json!({"schemaVersion":2,"rationale":"Reason","edits":[],
            "files":[{"op":"write","path":"guide.md","text":"new"}],"diagnosis":{"problem":{"id":"P1"},"predicted":["a"]}});
        assert!(validate_proposal(&proposal.to_string(), &input, "generic").is_ok());
        proposal["schemaVersion"] = 1.into();
        assert!(validate_proposal(&proposal.to_string(), &input, "generic").is_err());
        proposal["schemaVersion"] = 2.into();
        proposal["extra"] = json!("extra");
        assert!(validate_proposal(&proposal.to_string(), &input, "generic").is_err());
    }
}
