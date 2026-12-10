use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::fmt;
use uuid::Uuid;

/// Duration of an executor lease before expiry, in seconds.
pub const LEASE_TTL_SECONDS: u64 = 45;
/// Interval at which the executor sends lease heartbeats, in seconds.
pub const HEARTBEAT_SECONDS: u64 = 15;
/// Maximum delivery attempts before a rollout or provider probe fails permanently.
pub const MAX_ATTEMPTS: i16 = 2;
/// Maximum long-poll wait duration for lease acquisition, in seconds.
pub const WAIT_SECONDS_MAX: u64 = 25;
/// Default token budget for a task rollout.
pub const TASK_MAX_TOKENS: u64 = 200_000;
/// Default token budget per judge/conversion call.
pub const JUDGE_MAX_TOKENS: u64 = 64_000;
/// Default rollout/grading execution timeout, in seconds.
pub const TIMEOUT_SECONDS: u64 = 600;
/// Maximum serialized byte size of a single conversion batch or import row.
pub const CONVERSION_BYTES: usize = 64 * 1024;
/// Maximum number of rows placed into one conversion rollout batch.
pub const CONVERSION_BATCH_ROWS: usize = 16;
/// Maximum report body size the executor sends to the service.
pub const MAX_REPORT_BYTES: usize = 16 * 1024 * 1024;
/// Maximum internal executor request body accepted by the service.
pub const SERVICE_BODY_LIMIT_BYTES: usize = 32 * 1024 * 1024;
/// Number of independent judge runs for criteria grading.
pub const CRITERIA_JUDGE_RUNS: usize = 3;
/// Maximum number of criteria allowed on a single criteria grader.
pub const MAX_CRITERIA: usize = 10;
/// Canonical harness identifier for chat rollouts.
pub const CHAT_HARNESS: &str = "chat";
/// Canonical version for the chat harness.
pub const CHAT_HARNESS_VERSION: &str = "1";

/// Runtime identity declared by an executor when polling for leases.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ExecutorIdentity {
    pub build: String,
    pub harnesses: Value,
    pub sandbox_runtime: String,
    pub runner_image: String,
}

/// Request body sent to acquire an executor lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct LeaseRequest {
    pub executor: ExecutorIdentity,
    #[serde(default)]
    pub wait_seconds: u64,
}

/// Provider endpoint and credential delivered inside a lease.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Provider {
    pub base_url: String,
    pub api_key: String,
}

/// Execution limits delivered inside a lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Limits {
    pub max_tokens: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub judge_max_tokens: Option<u64>,
    pub timeout_seconds: u64,
}

/// Job payload variants carried inside an executor lease.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(
    tag = "kind",
    rename_all = "lowercase",
    rename_all_fields = "camelCase"
)]
pub enum Job {
    Probe {
        models: Vec<String>,
    },
    Rollout {
        harness: String,
        bundle: Value,
        input: Value,
        task_model: String,
    },
    Grade {
        grader: Value,
        output: Value,
        #[serde(default)]
        judge_model: Option<String>,
        #[serde(default)]
        judge_runs: Option<u64>,
    },
    Conversion {
        material: Value,
        judge_model: String,
    },
}

/// Lease returned by the service to an executor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LeaseResponse {
    pub lease_id: Uuid,
    pub lease_token: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub expires_at: Option<String>,
    pub heartbeat_seconds: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub rollout_id: Option<Uuid>,
    pub provider: Provider,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub limits: Option<Limits>,
    #[serde(flatten)]
    pub job: Job,
}

/// Response returned by the lease heartbeat route.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HeartbeatResponse {
    pub expires_at: String,
}

/// Reason a sandboxed task rollout stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum StopReason {
    Completed,
    TokenLimit,
    TimeLimit,
    InvalidOutput,
}

impl StopReason {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Completed => "completed",
            Self::TokenLimit => "token-limit",
            Self::TimeLimit => "time-limit",
            Self::InvalidOutput => "invalid-output",
        }
    }
}

/// Single upstream model exchange logged by the executor gateway.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct GatewayEntry {
    pub at: Value,
    pub route: String,
    pub model: String,
    pub status: u16,
    pub request: Value,
    pub response: Value,
    pub usage: Value,
}

/// Output report submitted after a rollout finishes before grading begins.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct OutputReport {
    pub output: Option<String>,
    pub stop: StopReason,
    pub gateway_log: Vec<GatewayEntry>,
}

/// Grading assignment returned by the service in response to `OutputReport`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OutputResponse {
    pub grader: Value,
    #[serde(default)]
    pub judge_model: Option<String>,
    #[serde(default)]
    pub judge_runs: Option<u64>,
}

/// Per-model probe result reported for provider verification.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProbeModelResult {
    pub model: String,
    pub ok: bool,
    pub usage: bool,
    pub message: Option<String>,
}

/// Infrastructure error classifications reported by an executor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ErrorCode {
    GatewayUpstream,
    ProviderRejected,
    JudgeBudget,
    JudgeInvalidReply,
    SandboxStart,
    Executor,
}

impl ErrorCode {
    pub const fn as_str(self) -> &'static str {
        match self {
            Self::GatewayUpstream => "gateway-upstream",
            Self::ProviderRejected => "provider-rejected",
            Self::JudgeBudget => "judge-budget",
            Self::JudgeInvalidReply => "judge-invalid-reply",
            Self::SandboxStart => "sandbox-start",
            Self::Executor => "executor",
        }
    }
}

impl fmt::Display for ErrorCode {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

impl PartialEq<&str> for ErrorCode {
    fn eq(&self, other: &&str) -> bool {
        self.as_str() == *other
    }
}

/// Infrastructure failure payload sent inside `ResultBody::Error`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct InfraError {
    pub code: ErrorCode,
    pub message: String,
}

/// Input and output token counts for a single role.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Counts {
    pub input: u64,
    pub output: u64,
}

/// Token usage split across task and judge roles.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Tokens {
    pub task: Counts,
    pub judge: Counts,
}

/// Token usage for judge-only operations such as material conversion.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct JudgeTokens {
    pub judge: Counts,
}

/// Grading verdict reported for a rollout or admission check.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Verdict {
    pub passed: bool,
    pub score: f64,
    pub reasons: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub votes: Option<Vec<bool>>,
}

/// Typed task grader specification shared between service validation and executor grading.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "lowercase", deny_unknown_fields)]
pub enum Grader {
    Exact {
        expected: Value,
    },
    Criteria {
        criteria: Vec<String>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reference: Option<Value>,
    },
}

impl Grader {
    /// Returns whether the grader satisfies structural and content invariants.
    pub fn is_valid(&self) -> bool {
        match self {
            Self::Exact { .. } => true,
            Self::Criteria { criteria, .. } => {
                (1..=MAX_CRITERIA).contains(&criteria.len())
                    && criteria.iter().all(|c| !c.trim().is_empty())
            }
        }
    }

    /// Returns the number of independent judge runs required for this grader.
    pub const fn judge_runs(&self) -> usize {
        match self {
            Self::Criteria { .. } => CRITERIA_JUDGE_RUNS,
            Self::Exact { .. } => 0,
        }
    }
}

/// Converted task card emitted by the executor during material conversion.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct ConversionCard {
    pub row: u64,
    pub group: String,
    pub input: Value,
    pub grader: Grader,
    pub criteria_drafted: bool,
}

/// Set-aside reasons that an executor may emit during conversion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum ConversionAsideReason {
    NoReference,
    NotConverted,
}

/// Row set aside during material conversion.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ConversionAside {
    pub row: u64,
    pub reason: ConversionAsideReason,
}

/// Terminal result payload posted to `/internal/executor/leases/{id}/result`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(untagged, deny_unknown_fields)]
pub enum ResultBody {
    Probe {
        models: Vec<ProbeModelResult>,
    },
    Error {
        error: InfraError,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tokens: Option<Tokens>,
    },
    Converted {
        cards: Vec<ConversionCard>,
        #[serde(rename = "setAside")]
        set_aside: Vec<ConversionAside>,
        #[serde(rename = "judgeLog")]
        judge_log: Vec<GatewayEntry>,
        tokens: JudgeTokens,
    },
    Scored {
        verdict: Verdict,
        #[serde(rename = "judgeLog")]
        judge_log: Vec<GatewayEntry>,
        tokens: Tokens,
    },
}

/// Parses an HTTP `Retry-After` header value relative to `now`.
///
/// Accepts trimmed non-negative integer seconds or an RFC 2822 HTTP-date (clamped at 0 if in the
/// past). Returns `None` if `value` matches neither format.
pub fn parse_retry_after_at(value: &str, now: DateTime<Utc>) -> Option<u64> {
    let trimmed = value.trim();
    if let Ok(seconds) = trimmed.parse::<u64>() {
        return Some(seconds);
    }
    DateTime::parse_from_rfc2822(trimmed)
        .ok()
        .map(|at| u64::try_from(at.signed_duration_since(now).num_seconds()).unwrap_or(0))
}

/// Parses an HTTP `Retry-After` header value relative to `Utc::now()`.
pub fn parse_retry_after(value: &str) -> Option<u64> {
    parse_retry_after_at(value, Utc::now())
}

/// Returns whether an OpenAI-style error `code`, `type`, or `message` indicates context overflow.
pub fn is_context_overflow(
    code: Option<&str>,
    error_type: Option<&str>,
    message: Option<&str>,
) -> bool {
    [code, error_type, message]
        .into_iter()
        .flatten()
        .any(|value| {
            let normalized = value.to_ascii_lowercase().replace('_', " ");
            [
                "context length",
                "maximum context",
                "context window",
                "too many tokens",
                "too many input tokens",
                "prompt is too long",
            ]
            .iter()
            .any(|phrase| normalized.contains(phrase))
        })
}

/// Extracts total tokens from an OpenAI-compatible `usage` object.
///
/// Uses non-negative `total_tokens` when present, falling back to summing non-negative
/// `prompt_tokens` and `completion_tokens`.
pub fn usage_total_tokens(usage: &Value) -> i64 {
    if let Some(total) = usage["total_tokens"].as_i64().filter(|v| *v >= 0) {
        return total;
    }
    match (
        usage["prompt_tokens"].as_i64(),
        usage["completion_tokens"].as_i64(),
    ) {
        (Some(p), Some(c)) if p >= 0 && c >= 0 => p.saturating_add(c),
        (Some(p), None) if p >= 0 && usage.get("completion_tokens").is_none_or(Value::is_null) => p,
        (None, Some(c)) if c >= 0 && usage.get("prompt_tokens").is_none_or(Value::is_null) => c,
        _ => 0,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn grader_validates_exact_and_criteria_schemas() {
        assert!(
            serde_json::from_value::<Grader>(json!({"type": "exact", "expected": "ok"}))
                .unwrap()
                .is_valid()
        );
        assert!(
            serde_json::from_value::<Grader>(json!({"type": "exact", "expected": null}))
                .unwrap()
                .is_valid()
        );
        assert!(serde_json::from_value::<Grader>(json!({"type": "exact"})).is_err());
        assert!(
            serde_json::from_value::<Grader>(
                json!({"type": "exact", "expected": "ok", "extra": 1})
            )
            .is_err()
        );

        assert!(
            serde_json::from_value::<Grader>(json!({"type": "criteria", "criteria": ["c"]}))
                .unwrap()
                .is_valid()
        );
        assert!(
            serde_json::from_value::<Grader>(
                json!({"type": "criteria", "criteria": ["c"], "reference": "r"})
            )
            .unwrap()
            .is_valid()
        );
        assert!(
            !serde_json::from_value::<Grader>(json!({"type": "criteria", "criteria": []}))
                .unwrap()
                .is_valid()
        );
        assert!(
            !serde_json::from_value::<Grader>(json!({"type": "criteria", "criteria": ["  "]}))
                .unwrap()
                .is_valid()
        );
        let eleven: Vec<_> = (0..11).map(|i| format!("c{i}")).collect();
        assert!(
            !serde_json::from_value::<Grader>(json!({"type": "criteria", "criteria": eleven}))
                .unwrap()
                .is_valid()
        );
        assert!(
            serde_json::from_value::<Grader>(
                json!({"type": "criteria", "criteria": ["c"], "expected": "e"})
            )
            .is_err()
        );
    }

    #[test]
    fn lease_response_round_trips_all_job_variants_and_accepts_minimal_test_leases() {
        let minimal = json!({
            "leaseId": Uuid::nil(),
            "leaseToken": "lease",
            "heartbeatSeconds": 1,
            "kind": "rollout",
            "harness": "chat",
            "bundle": {},
            "input": null,
            "taskModel": "task",
            "limits": {"maxTokens": 8, "timeoutSeconds": 1},
            "provider": {"baseUrl": "http://localhost", "apiKey": "key"}
        });
        let parsed: LeaseResponse = serde_json::from_value(minimal).unwrap();
        assert_eq!(parsed.rollout_id, None);
        assert_eq!(parsed.expires_at, None);
        assert!(matches!(parsed.job, Job::Rollout { .. }));

        for lease in [
            LeaseResponse {
                lease_id: Uuid::nil(),
                lease_token: "t".into(),
                expires_at: Some("2026-01-02T03:04:05Z".into()),
                heartbeat_seconds: HEARTBEAT_SECONDS,
                rollout_id: None,
                provider: Provider {
                    base_url: "https://example.invalid".into(),
                    api_key: "k".into(),
                },
                limits: None,
                job: Job::Probe {
                    models: vec!["task".into()],
                },
            },
            LeaseResponse {
                lease_id: Uuid::nil(),
                lease_token: "t".into(),
                expires_at: Some("2026-01-02T03:04:05Z".into()),
                heartbeat_seconds: HEARTBEAT_SECONDS,
                rollout_id: Some(Uuid::nil()),
                provider: Provider {
                    base_url: "https://example.invalid".into(),
                    api_key: "k".into(),
                },
                limits: Some(Limits {
                    max_tokens: TASK_MAX_TOKENS,
                    judge_max_tokens: Some(JUDGE_MAX_TOKENS),
                    timeout_seconds: TIMEOUT_SECONDS,
                }),
                job: Job::Grade {
                    grader: json!({"type": "criteria", "criteria": ["c"]}),
                    output: json!("out"),
                    judge_model: Some("judge".into()),
                    judge_runs: Some(3),
                },
            },
            LeaseResponse {
                lease_id: Uuid::nil(),
                lease_token: "t".into(),
                expires_at: None,
                heartbeat_seconds: HEARTBEAT_SECONDS,
                rollout_id: Some(Uuid::nil()),
                provider: Provider {
                    base_url: "https://example.invalid".into(),
                    api_key: "k".into(),
                },
                limits: Some(Limits {
                    max_tokens: TASK_MAX_TOKENS,
                    judge_max_tokens: Some(JUDGE_MAX_TOKENS),
                    timeout_seconds: TIMEOUT_SECONDS,
                }),
                job: Job::Conversion {
                    material: json!({"format": "rows", "rows": []}),
                    judge_model: "judge".into(),
                },
            },
        ] {
            let wire = serde_json::to_value(&lease).unwrap();
            let decoded: LeaseResponse = serde_json::from_value(wire).unwrap();
            assert_eq!(decoded, lease);
        }
    }

    #[test]
    fn result_body_variants_round_trip_and_reject_unknown_fields_and_codes() {
        let probe = ResultBody::Probe {
            models: vec![ProbeModelResult {
                model: "task".into(),
                ok: true,
                usage: true,
                message: None,
            }],
        };
        let err = ResultBody::Error {
            error: InfraError {
                code: ErrorCode::GatewayUpstream,
                message: "503".into(),
            },
            tokens: Some(Tokens::default()),
        };
        let converted = ResultBody::Converted {
            cards: vec![ConversionCard {
                row: 1,
                group: "row:1".into(),
                input: json!("q"),
                grader: Grader::Exact {
                    expected: json!("a"),
                },
                criteria_drafted: false,
            }],
            set_aside: vec![ConversionAside {
                row: 2,
                reason: ConversionAsideReason::NoReference,
            }],
            judge_log: vec![],
            tokens: JudgeTokens {
                judge: Counts {
                    input: 10,
                    output: 5,
                },
            },
        };
        let scored = ResultBody::Scored {
            verdict: Verdict {
                passed: true,
                score: 1.0,
                reasons: vec![],
                votes: None,
            },
            judge_log: vec![],
            tokens: Tokens {
                task: Counts {
                    input: 3,
                    output: 2,
                },
                judge: Counts::default(),
            },
        };
        for body in [probe, err, converted, scored] {
            let wire = serde_json::to_value(&body).unwrap();
            let decoded: ResultBody = serde_json::from_value(wire).unwrap();
            assert_eq!(decoded, body);
        }

        assert!(
            serde_json::from_value::<ResultBody>(json!({
                "error": {"code": "unknown", "message": "x"}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ResultBody>(json!({
                "cards": [],
                "setAside": [{"row": 1, "reason": "too-large"}],
                "judgeLog": [],
                "tokens": {"judge": {"input": 0, "output": 0}}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ResultBody>(json!({
                "verdict": {"passed": true, "score": 1, "reasons": [], "extra": 1},
                "judgeLog": [],
                "tokens": {"task": {"input": 0, "output": 0}, "judge": {"input": 0, "output": 0}}
            }))
            .is_err()
        );
        assert!(
            serde_json::from_value::<ResultBody>(json!({
                "models": [],
                "extra": 1
            }))
            .is_err()
        );
    }

    #[test]
    fn output_report_and_stop_reason_reject_invalid_stop_and_unknown_fields() {
        let report = OutputReport {
            output: Some("ok".into()),
            stop: StopReason::Completed,
            gateway_log: vec![GatewayEntry {
                at: json!(0),
                route: "/chat/completions".into(),
                model: "task".into(),
                status: 200,
                request: json!({}),
                response: json!({}),
                usage: json!({}),
            }],
        };
        let wire = serde_json::to_value(&report).unwrap();
        assert_eq!(
            serde_json::from_value::<OutputReport>(wire).unwrap(),
            report
        );
        assert!(
            serde_json::from_value::<OutputReport>(json!({
                "output": null,
                "stop": "invalid",
                "gatewayLog": []
            }))
            .is_err()
        );
    }

    #[test]
    fn retry_after_parser_handles_seconds_dates_and_invalid_values() {
        let now = DateTime::parse_from_rfc2822("Wed, 21 Oct 2015 07:28:00 GMT")
            .unwrap()
            .with_timezone(&Utc);
        assert_eq!(parse_retry_after_at(" 15 ", now), Some(15));
        assert_eq!(parse_retry_after_at("0", now), Some(0));
        assert_eq!(
            parse_retry_after_at(" Wed, 21 Oct 2015 07:28:45 GMT ", now),
            Some(45)
        );
        assert_eq!(
            parse_retry_after_at("Wed, 21 Oct 2015 07:27:00 GMT", now),
            Some(0)
        );
        assert_eq!(parse_retry_after_at("garbage", now), None);
        assert_eq!(parse_retry_after_at("", now), None);
        assert_eq!(parse_retry_after_at("-3", now), None);
    }

    #[test]
    fn context_overflow_matches_code_type_and_message() {
        for (code, error_type, message) in [
            (Some("context_length_exceeded"), None, None),
            (None, Some("maximum_context"), None),
            (Some("too_many_input_tokens"), None, None),
            (None, None, Some("Too many input tokens for model")),
            (None, None, Some("This model's context window was exceeded")),
            (None, None, Some("Too many tokens")),
            (None, None, Some("Prompt is too long")),
        ] {
            assert!(is_context_overflow(code, error_type, message));
        }
        assert!(!is_context_overflow(
            Some("invalid_request"),
            Some("bad_request"),
            Some("bad field"),
        ));
    }

    #[test]
    fn usage_total_tokens_prefers_total_and_falls_back_safely() {
        assert_eq!(usage_total_tokens(&json!({"total_tokens": 42})), 42);
        assert_eq!(
            usage_total_tokens(&json!({"prompt_tokens": 11, "completion_tokens": 19})),
            30
        );
        assert_eq!(usage_total_tokens(&json!({"prompt_tokens": 15})), 15);
        assert_eq!(usage_total_tokens(&json!({"completion_tokens": 7})), 7);
        assert_eq!(
            usage_total_tokens(&json!({"prompt_tokens": -1, "completion_tokens": 10})),
            0
        );
        assert_eq!(usage_total_tokens(&Value::Null), 0);
    }
}
