use super::{ModelError, ModelFuture, ModelOutcome, OptimizerModel, OptimizerPrompt};
use acclimate_executor_protocol::{
    is_context_overflow as protocol_context_overflow, parse_retry_after_at, usage_total_tokens,
};
use reqwest::{Response, StatusCode, Url};
use serde_json::{Value, json};
use std::{io, sync::Arc, time::Duration};

pub struct OpenAiModel {
    endpoint: Url,
    token: String,
    model: String,
    client: reqwest::Client,
    max_completion_tokens: u32,
    reasoning_effort: Option<String>,
}

fn setting(name: &str, range: std::ops::RangeInclusive<u32>, default: u32) -> io::Result<u32> {
    match std::env::var(name) {
        Ok(value) => value.parse().ok().filter(|n| range.contains(n)),
        Err(std::env::VarError::NotPresent) => Some(default),
        Err(_) => None,
    }
    .ok_or_else(|| io::Error::other(format!("Invalid {name}")))
}

impl OpenAiModel {
    pub fn from_env() -> io::Result<Option<Arc<dyn OptimizerModel>>> {
        const EFFORT: &str = "ACCLIMATE_MODEL_REASONING_EFFORT";
        let effort = match std::env::var(EFFORT) {
            Ok(value) => Some(value),
            Err(std::env::VarError::NotPresent) => None,
            Err(_) => return Err(io::Error::other("Invalid ACCLIMATE_MODEL_REASONING_EFFORT")),
        };
        validate_effort(effort.as_deref())?;
        let seconds = setting("ACCLIMATE_MODEL_TIMEOUT_SECONDS", 30..=3600, 600)?;
        let tokens = setting(
            "ACCLIMATE_MODEL_MAX_COMPLETION_TOKENS",
            1024..=262144,
            32768,
        )?;
        let endpoint = match std::env::var("ACCLIMATE_MODEL_ENDPOINT") {
            Ok(value) => value,
            Err(std::env::VarError::NotPresent) => return Ok(None),
            Err(_) => return Err(io::Error::other("Invalid ACCLIMATE_MODEL_ENDPOINT")),
        };
        let token = std::env::var("ACCLIMATE_MODEL_TOKEN")
            .map_err(|_| io::Error::other("ACCLIMATE_MODEL_TOKEN is required"))?;
        let model = std::env::var("ACCLIMATE_MODEL")
            .map_err(|_| io::Error::other("ACCLIMATE_MODEL is required"))?;
        Ok(Some(Arc::new(
            Self::new(&endpoint, token, &model, seconds, tokens)?.with_reasoning_effort(effort)?,
        )))
    }

    pub fn new(
        endpoint: &str,
        token: String,
        model: &str,
        seconds: u32,
        tokens: u32,
    ) -> io::Result<Self> {
        let endpoint = Url::parse(endpoint)
            .ok()
            .filter(|url| {
                matches!(url.scheme(), "http" | "https")
                    && url.has_host()
                    && url.username().is_empty()
                    && url.password().is_none()
            })
            .ok_or_else(|| io::Error::other("Invalid ACCLIMATE_MODEL_ENDPOINT"))?;
        if token.trim().is_empty() || token.chars().any(char::is_control) {
            return Err(io::Error::other("Invalid ACCLIMATE_MODEL_TOKEN"));
        }
        if model.trim().is_empty()
            || model.trim().len() > 256
            || model.trim().chars().any(char::is_control)
        {
            return Err(io::Error::other("Invalid ACCLIMATE_MODEL"));
        }
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(seconds.into()))
            .build()
            .map_err(io::Error::other)?;
        Ok(Self {
            endpoint,
            token,
            model: model.trim().into(),
            client,
            max_completion_tokens: tokens,
            reasoning_effort: None,
        })
    }

    pub fn with_reasoning_effort(mut self, effort: Option<String>) -> io::Result<Self> {
        validate_effort(effort.as_deref())?;
        self.reasoning_effort = effort;
        Ok(self)
    }

    fn request_body(&self, prompt: &OptimizerPrompt) -> Value {
        let mut body = json!({
            "model": self.model,
            "messages": [
                {"role": "system", "content": prompt.system},
                {"role": "user", "content": prompt.user}
            ],
            "response_format": {"type": "json_object"},
            "max_completion_tokens": self.max_completion_tokens,
        });
        if let Some(effort) = &self.reasoning_effort {
            body["reasoning_effort"] = json!(effort);
        }
        body
    }

    async fn complete_prompt(&self, prompt: &OptimizerPrompt) -> ModelOutcome {
        let body = self.request_body(prompt);
        let mut tokens: i64 = 0;
        for delay in [Some(5), Some(30), None] {
            let mut retry_after = 0;
            let response = self
                .client
                .post(self.endpoint.clone())
                .bearer_auth(&self.token)
                .json(&body)
                .send()
                .await;
            let retry = match response {
                Ok(resp)
                    if resp.status() == StatusCode::TOO_MANY_REQUESTS
                        || resp.status().is_server_error() =>
                {
                    let status = resp.status();
                    // An overloaded provider can name a recovery time of minutes. Wait for it.
                    retry_after = resp
                        .headers()
                        .get(reqwest::header::RETRY_AFTER)
                        .and_then(|v| v.to_str().ok())
                        .map_or(0, |v| parse_retry_after(v, chrono::Utc::now()));
                    tokens = tokens.saturating_add(read_error_usage_tokens(resp).await);
                    status_error(status)
                }
                response => {
                    let outcome = match response {
                        Ok(response) => decode(response).await,
                        Err(error) => DecodeOutcome {
                            result: Err(ReadError::Transport(error)),
                            tokens: 0,
                        },
                    };
                    tokens = tokens.saturating_add(outcome.tokens);
                    match outcome.result {
                        Ok(content) => return ModelOutcome::ok(content, tokens),
                        Err(ReadError::Model(error)) => return ModelOutcome::err(error, tokens),
                        Err(ReadError::Transport(error)) => {
                            let transient = error.is_connect() || error.is_timeout();
                            let error = transport(error);
                            if !transient {
                                return ModelOutcome::err(error, tokens);
                            }
                            error
                        }
                    }
                }
            };
            match delay {
                Some(seconds) => {
                    tokio::time::sleep(Duration::from_secs(seconds.max(retry_after))).await
                }
                None => return ModelOutcome::err(retry, tokens),
            }
        }
        unreachable!()
    }
}

const MAX_RETRY_AFTER_SECONDS: u64 = 600;

fn parse_retry_after(value: &str, now: chrono::DateTime<chrono::Utc>) -> u64 {
    parse_retry_after_at(value, now)
        .unwrap_or(0)
        .min(MAX_RETRY_AFTER_SECONDS)
}

fn validate_effort(effort: Option<&str>) -> io::Result<()> {
    match effort {
        None | Some("low" | "medium" | "high" | "xhigh" | "max" | "ultra") => Ok(()),
        _ => Err(io::Error::other("Invalid ACCLIMATE_MODEL_REASONING_EFFORT")),
    }
}

fn status_error(status: StatusCode) -> ModelError {
    ModelError::Provider(format!("provider returned {}", status.as_u16()))
}

fn transport(error: reqwest::Error) -> ModelError {
    ModelError::Provider(
        if error.is_timeout() {
            "provider timeout"
        } else if error.is_connect() {
            "provider connection failed"
        } else {
            "provider transport failed"
        }
        .into(),
    )
}

enum ReadError {
    Transport(reqwest::Error),
    Model(ModelError),
}

struct DecodeOutcome {
    result: Result<String, ReadError>,
    tokens: i64,
}

const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;

fn usage_tokens(body: &Value) -> i64 {
    usage_total_tokens(&body["usage"])
}

fn is_context_overflow(body: &Value) -> bool {
    let err = &body["error"];
    protocol_context_overflow(
        err["code"].as_str(),
        err["type"].as_str(),
        err["message"].as_str(),
    )
}

async fn read_error_usage_tokens(mut response: Response) -> i64 {
    let mut raw = Vec::new();
    while let Ok(Some(chunk)) = response.chunk().await {
        let remaining = MAX_ERROR_BODY_BYTES - raw.len();
        if chunk.len() >= remaining {
            raw.extend_from_slice(&chunk[..remaining]);
            break;
        }
        raw.extend_from_slice(&chunk);
    }
    serde_json::from_slice::<Value>(&raw)
        .map(|body| usage_tokens(&body))
        .unwrap_or(0)
}

async fn decode(mut response: Response) -> DecodeOutcome {
    let status = response.status();
    let model_error = |e, tokens| DecodeOutcome {
        result: Err(ReadError::Model(e)),
        tokens,
    };
    if status == StatusCode::PAYLOAD_TOO_LARGE {
        return model_error(
            ModelError::ContextTooLarge,
            read_error_usage_tokens(response).await,
        );
    }
    if !status.is_success() && status != StatusCode::BAD_REQUEST {
        return model_error(
            status_error(status),
            read_error_usage_tokens(response).await,
        );
    }
    let limit = if status.is_success() {
        4 * 1024 * 1024
    } else {
        MAX_ERROR_BODY_BYTES
    };
    let mut raw = Vec::new();
    loop {
        match response.chunk().await {
            Ok(Some(chunk)) => {
                let remaining = limit - raw.len();
                if chunk.len() > remaining {
                    if status.is_success() {
                        return model_error(
                            ModelError::Provider("provider response too large".into()),
                            0,
                        );
                    }
                    raw.extend_from_slice(&chunk[..remaining]);
                    break;
                }
                raw.extend_from_slice(&chunk);
                if !status.is_success() && raw.len() == limit {
                    break;
                }
            }
            Ok(None) => break,
            Err(err) => {
                return DecodeOutcome {
                    result: Err(ReadError::Transport(err)),
                    tokens: 0,
                };
            }
        }
    }
    let outer = serde_json::from_slice::<Value>(&raw);
    if status == StatusCode::BAD_REQUEST {
        if let Ok(body) = outer {
            let tokens = usage_tokens(&body);
            if is_context_overflow(&body) {
                return model_error(ModelError::ContextTooLarge, tokens);
            }
            return model_error(status_error(status), tokens);
        }
        return model_error(status_error(status), 0);
    }
    let outer = match outer {
        Ok(value) => value,
        Err(_) => return model_error(ModelError::Format("Invalid provider JSON".into()), 0),
    };
    let tokens = usage_tokens(&outer);
    match outer["choices"][0]["finish_reason"].as_str() {
        Some("stop") => match outer["choices"][0]["message"]["content"].as_str() {
            Some(content) => DecodeOutcome {
                result: Ok(content.to_owned()),
                tokens,
            },
            None => model_error(
                ModelError::Format("Provider response missing content".into()),
                tokens,
            ),
        },
        Some("length") => model_error(
            ModelError::Format(
                "output exceeded ACCLIMATE_MODEL_MAX_COMPLETION_TOKENS; return a smaller change"
                    .into(),
            ),
            tokens,
        ),
        _ => model_error(
            ModelError::Provider("provider did not stop normally".into()),
            tokens,
        ),
    }
}

impl OptimizerModel for OpenAiModel {
    fn model(&self) -> &str {
        &self.model
    }
    fn reasoning_effort(&self) -> Option<&str> {
        self.reasoning_effort.as_deref()
    }
    fn complete<'a>(&'a self, prompt: &'a OptimizerPrompt) -> ModelFuture<'a> {
        Box::pin(self.complete_prompt(prompt))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::learning::optimizer::{OptimizerKind, optimizer_prompt};

    #[test]
    fn request_body_omits_unset_effort_and_sends_configured_effort() {
        let endpoint = "http://localhost/completions";
        let model =
            OpenAiModel::new(endpoint, "fixture".into(), "gpt-6.2-astra", 30, 1234).unwrap();
        let data = json!({});
        assert!(
            model
                .request_body(&optimizer_prompt(OptimizerKind::Propose, &data))
                .get("reasoning_effort")
                .is_none()
        );
        let model = model.with_reasoning_effort(Some("high".into())).unwrap();
        for kind in [
            OptimizerKind::Propose,
            OptimizerKind::Screen,
            OptimizerKind::Select,
        ] {
            let body = model.request_body(&optimizer_prompt(kind, &data));
            assert_eq!(body["model"], "gpt-6.2-astra");
            assert_eq!(body["reasoning_effort"], "high");
        }
    }

    #[test]
    fn accepts_only_supported_efforts() {
        for effort in ["low", "medium", "high", "xhigh", "max", "ultra"] {
            assert!(validate_effort(Some(effort)).is_ok());
        }
        for effort in ["", "minimal", "High", "high ", "none"] {
            assert!(validate_effort(Some(effort)).is_err());
        }
    }

    #[test]
    fn usage_tokens_falls_back_to_prompt_plus_completion() {
        assert_eq!(usage_tokens(&json!({"usage": {"total_tokens": 42}})), 42);
        assert_eq!(
            usage_tokens(&json!({"usage": {"prompt_tokens": 11, "completion_tokens": 19}})),
            30
        );
        assert_eq!(usage_tokens(&json!({"usage": {"prompt_tokens": 15}})), 15);
        assert_eq!(
            usage_tokens(&json!({"usage": {"prompt_tokens": -1, "completion_tokens": 10}})),
            0
        );
        assert_eq!(usage_tokens(&json!({})), 0);
    }

    #[test]
    fn parse_retry_after_handles_trimmed_seconds_and_http_dates() {
        let now = chrono::DateTime::parse_from_rfc2822("Wed, 21 Oct 2015 07:28:00 GMT")
            .unwrap()
            .with_timezone(&chrono::Utc);
        assert_eq!(parse_retry_after(" 15 ", now), 15);
        assert_eq!(parse_retry_after("999", now), MAX_RETRY_AFTER_SECONDS);
        assert_eq!(
            parse_retry_after(" Wed, 21 Oct 2015 07:28:45 GMT ", now),
            45
        );
        assert_eq!(
            parse_retry_after("Wed, 21 Oct 2015 07:45:00 GMT", now),
            MAX_RETRY_AFTER_SECONDS
        );
        assert_eq!(parse_retry_after("Wed, 21 Oct 2015 07:27:00 GMT", now), 0);
        assert_eq!(parse_retry_after("not-a-date", now), 0);
    }

    #[test]
    fn bad_request_context_overflow_matches_code_type_and_message() {
        for (field, value) in [
            ("code", "context_length_exceeded"),
            ("type", "maximum_context"),
            ("code", "too_many_input_tokens"),
            ("message", "Too many input tokens for model"),
            ("message", "This model's context window was exceeded"),
            ("message", "Prompt is too long"),
        ] {
            assert!(
                is_context_overflow(&json!({"error": {field: value}})),
                "{field}={value}"
            );
        }
        assert!(!is_context_overflow(
            &json!({"error": {"code": "invalid_request", "message": "bad field"}})
        ));
    }
}
