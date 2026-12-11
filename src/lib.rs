use axum::{
    Json, Router,
    extract::DefaultBodyLimit,
    http::StatusCode,
    response::{IntoResponse, Response},
    routing::{get, post},
};
pub mod access_config;
mod auth;
pub mod runtime;
pub use access_config::{AccessConfig, OperatorIdentity};
pub use auth::validate_grants;
pub use runtime::RuntimeStatus;
mod bundles;
mod channels;
mod commands;
pub mod compatibility;
pub mod executor;
mod extract;
mod integrations;
mod invitations;
mod learning;
pub use learning::optimizer::{
    ModelError, ModelFuture, ModelOutcome, OpenAiModel, OptimizerKind, OptimizerModel,
    OptimizerPrompt, optimizer_prompt,
};
pub use learning::worker::{WorkerTimings, learning_worker, learning_worker_with_timings};
mod machine_tokens;
pub mod mail;
pub mod proposal_edits;
pub mod proposal_scanner;
mod store;
mod types;
mod workspaces;
pub use invitations::{invitation_worker, recover_invitation_mail};
use serde_json::Value;
use sha2::{Digest, Sha256};
use sqlx::PgPool;
use std::sync::Arc;
pub use types::*;
use uuid::Uuid;
pub use workspaces::backfill_projects;

#[derive(Clone)]
pub struct AppState {
    pub db: PgPool,
    pub grants: Arc<Vec<Grant>>,
    pub access: Arc<AccessConfig>,
    pub runtime: Arc<RuntimeStatus>,
    pub optimizer: Option<Arc<dyn OptimizerModel>>,
    pub provider_key: Option<Arc<crate::executor::ProviderKey>>,
    pub provider_http_hosts: Arc<str>,
}
/// An error response: status, contract code, public message, optional typed details, and the
/// private cause, which is logged with the request ID and never sent. The optional parts are
/// boxed to keep every `ApiResult` small.
#[derive(Debug)]
pub(crate) struct ApiErr(
    StatusCode,
    &'static str,
    String,
    Option<Box<Value>>,
    Option<Box<str>>,
);
impl ApiErr {
    pub(crate) fn with_details(mut self, details: Value) -> Self {
        self.3 = Some(Box::new(details));
        self
    }
    fn caused_by(mut self, cause: impl std::fmt::Display) -> Self {
        self.4 = Some(cause.to_string().into());
        self
    }
    /// The public message followed by the private cause, for a caller that reports the failure
    /// somewhere other than an HTTP response.
    pub(crate) fn detail(&self) -> String {
        match &self.4 {
            Some(cause) => format!("{}: {cause}", self.2),
            None => self.2.clone(),
        }
    }
}
impl IntoResponse for ApiErr {
    fn into_response(self) -> Response {
        let request_id = Uuid::new_v4().to_string();
        // One line ties the request ID the client receives to the cause it does not.
        if self.0.is_server_error() || self.4.is_some() {
            eprintln!(
                "request_id={request_id} status={} code={} message={}{}",
                self.0.as_u16(),
                self.1,
                self.2,
                self.4
                    .as_deref()
                    .map(|cause| format!(" cause={cause}"))
                    .unwrap_or_default()
            );
        }
        let b = Json(ApiError {
            error: ErrorDetail {
                code: self.1.into(),
                message: self.2,
                request_id,
                details: self.3.map(|details| *details),
            },
        });
        (self.0, b).into_response()
    }
}
pub(crate) type ApiResult<T> = Result<T, ApiErr>;
pub(crate) fn err(status: StatusCode, code: &'static str, msg: impl Into<String>) -> ApiErr {
    ApiErr(status, code, msg.into(), None, None)
}

/// Parse a JSON request body with the standard error envelope instead of axum's
/// plain-text rejections. A field error names the field the body got wrong.
pub(crate) fn json_body<T: serde::de::DeserializeOwned>(
    h: &axum::http::HeaderMap,
    body: &[u8],
) -> ApiResult<T> {
    let json = h
        .get(axum::http::header::CONTENT_TYPE)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.split(';').next())
        .map(|v| v.trim().to_ascii_lowercase())
        .is_some_and(|v| {
            v == "application/json" || (v.starts_with("application/") && v.ends_with("+json"))
        });
    if !json {
        return Err(err(
            StatusCode::UNSUPPORTED_MEDIA_TYPE,
            "invalid_content",
            "Expected Content-Type: application/json",
        ));
    }
    json_bytes(body)
}

/// Parse a JSON request body with the standard field-level 400 error envelope without
/// requiring `Content-Type: application/json`.
pub(crate) fn json_bytes<T: serde::de::DeserializeOwned>(body: &[u8]) -> ApiResult<T> {
    match Json::<T>::from_bytes(body) {
        Ok(Json(value)) => Ok(value),
        Err(axum::extract::rejection::JsonRejection::JsonDataError(e)) => {
            let text = e.body_text();
            let detail = text
                .strip_prefix("Failed to deserialize the JSON body into the target type: ")
                .unwrap_or(&text);
            Err(err(
                StatusCode::BAD_REQUEST,
                "invalid_content",
                format!("Invalid request body: {detail}"),
            ))
        }
        Err(_) => Err(err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Request body is not valid JSON",
        )),
    }
}

pub(crate) fn encode_payload(p: &BundlePayload) -> Result<Vec<u8>, ApiErr> {
    let mut b = serde_json::to_vec(p).map_err(|_| {
        err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Cannot encode payload",
        )
    })?;
    b.push(b'\n');
    if b.len() > 1_048_576 {
        return Err(err(
            StatusCode::PAYLOAD_TOO_LARGE,
            "payload_too_large",
            "Payload exceeds 1MiB",
        ));
    }
    Ok(b)
}
pub(crate) fn digest(b: &[u8]) -> String {
    format!("sha256:{}", hex::encode(Sha256::digest(b)))
}

pub(crate) fn path(s: &str) -> ApiResult<Uuid> {
    (s.len() == 36)
        .then(|| Uuid::parse_str(s).ok())
        .flatten()
        .ok_or_else(|| err(StatusCode::BAD_REQUEST, "invalid_content", "Invalid UUID"))
}
async fn request_limits<const INTERNAL: bool>(
    request: axum::extract::Request,
    next: axum::middleware::Next,
) -> Response {
    static REQUESTS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> = std::sync::OnceLock::new();
    static EXECUTOR_REQUESTS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    static EXECUTOR_POLLS: std::sync::OnceLock<Arc<tokio::sync::Semaphore>> =
        std::sync::OnceLock::new();
    let matched = request.extensions().get::<axum::extract::MatchedPath>();
    let semaphore = if INTERNAL {
        if matched.is_some_and(|p| p.as_str() == "/internal/executor/leases") {
            EXECUTOR_POLLS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(256)))
        } else {
            EXECUTOR_REQUESTS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(64)))
        }
    } else {
        REQUESTS.get_or_init(|| Arc::new(tokio::sync::Semaphore::new(64)))
    };
    let Ok(_permit) = semaphore.try_acquire() else {
        let mut response = err(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Service is busy",
        )
        .into_response();
        if !INTERNAL {
            response.headers_mut().insert(
                axum::http::header::CACHE_CONTROL,
                axum::http::HeaderValue::from_static("private, no-store"),
            );
        }
        return response;
    };
    let import = request.method() == axum::http::Method::POST
        && matched.is_some_and(|path| path.as_str() == learning::IMPORT_ROUTE);
    let deadline = std::time::Duration::from_secs(if import { 600 } else { 30 });
    let mut response = match tokio::time::timeout(deadline, next.run(request)).await {
        Ok(response)
            if response.status() == StatusCode::PAYLOAD_TOO_LARGE
                && !response
                    .headers()
                    .get(axum::http::header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .is_some_and(|v| {
                        v.trim()
                            .to_ascii_lowercase()
                            .starts_with("application/json")
                    }) =>
        {
            err(
                StatusCode::PAYLOAD_TOO_LARGE,
                "payload_too_large",
                if INTERNAL {
                    "Request exceeds 32 MiB"
                } else if import {
                    "Import exceeds 64 MiB"
                } else {
                    "Request exceeds 2MiB"
                },
            )
            .into_response()
        }
        Ok(response) => response,
        Err(_) => err(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Request timed out",
        )
        .into_response(),
    };
    if !INTERNAL {
        response.headers_mut().insert(
            axum::http::header::CACHE_CONTROL,
            axum::http::HeaderValue::from_static("private, no-store"),
        );
    }
    response
}
pub fn router(state: AppState) -> Router {
    let v1 = Router::new()
        .merge(commands::routes())
        .merge(integrations::routes())
        .merge(workspaces::routes())
        .merge(invitations::routes())
        .merge(learning::routes())
        .merge(machine_tokens::routes())
        .route(
            "/v1/workspaces/{project}/bundle-setups",
            post(bundles::create_setup),
        )
        .route(
            "/v1/workspaces/{project}/bundles",
            post(bundles::create_bundle),
        )
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/versions",
            post(bundles::create_version),
        )
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/versions/{version}",
            get(bundles::get_version),
        )
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/versions/{version}/payload",
            get(bundles::get_payload),
        )
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/channels/{channel}",
            get(channels::resolve),
        )
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/channels/{channel}/releases",
            get(channels::list_promotions).post(channels::promote),
        )
        .route_layer(axum::middleware::from_fn_with_state(
            state.clone(),
            auth::session_context,
        ));
    Router::new()
        .route("/health", get(|| async { "ok" }))
        .route("/ready", get(runtime::readiness))
        .merge(v1)
        .fallback(|| async { err(StatusCode::NOT_FOUND, "not_found", "Route not found") })
        .layer(DefaultBodyLimit::max(2 * 1024 * 1024))
        .layer(axum::middleware::from_fn(request_limits::<false>))
        .with_state(state)
}

/// SQLSTATE 22021 and 22P05: PostgreSQL cannot store a NUL character in `text` or `jsonb`.
fn unstorable_text(e: &sqlx::Error) -> bool {
    e.as_database_error()
        .and_then(|e| e.code())
        .is_some_and(|code| matches!(code.as_ref(), "22021" | "22P05"))
}

/// The response for a failed database statement. Text PostgreSQL cannot store is the request's
/// fault; every other failure reads as an outage, which clients may retry or serve from cache.
/// A constraint violation that means something to the caller is handled where it occurs.
pub(crate) fn db(e: sqlx::Error) -> ApiErr {
    if unstorable_text(&e) {
        return err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Text contains a character that cannot be stored, such as NUL",
        )
        .caused_by(e);
    }
    err(
        StatusCode::SERVICE_UNAVAILABLE,
        "unavailable",
        "Database operation failed",
    )
    .caused_by(e)
}

/// The response for a failure inside the service that is not a database error, such as a stored
/// value that no longer parses.
pub(crate) fn internal(cause: impl std::fmt::Display) -> ApiErr {
    err(
        StatusCode::SERVICE_UNAVAILABLE,
        "unavailable",
        "Service could not complete the request",
    )
    .caused_by(cause)
}

#[cfg(test)]
mod validation_tests {
    use super::*;
    #[test]
    fn exact_fixture_encoding_and_digest() {
        let payload: BundlePayload =
            serde_json::from_slice(include_bytes!("../contracts/fixtures/bundle-v1.json")).unwrap();
        let bytes = encode_payload(&payload).unwrap();
        assert_eq!(
            bytes,
            include_bytes!("../contracts/fixtures/bundle-v1.json")
        );
        assert_eq!(
            digest(&bytes),
            "sha256:0067f5c5211d303528a731b3b2e4c169935dd62b40e8444c671204605a53557b"
        );
    }
    #[test]
    fn rejects_path_collisions() {
        let p = BundlePayload {
            schema_version: 1,
            files: vec![
                BundleFile {
                    path: "a".into(),
                    kind: "skill".into(),
                    text: "".into(),
                },
                BundleFile {
                    path: "a/b".into(),
                    kind: "skill".into(),
                    text: "".into(),
                },
            ],
        };
        assert!(bundles::validate_payload(&p).is_err());
    }
    #[test]
    fn error_detail_omits_null_details_and_preserves_present_details() {
        let plain = serde_json::to_value(ApiError {
            error: ErrorDetail {
                code: "invalid_content".into(),
                message: "Bad".into(),
                request_id: "req-1".into(),
                details: None,
            },
        })
        .unwrap();
        assert!(plain["error"].as_object().unwrap().get("details").is_none());
        let with_details = serde_json::to_value(ApiError {
            error: ErrorDetail {
                code: "conflict".into(),
                message: "Conflict".into(),
                request_id: "req-2".into(),
                details: Some(serde_json::json!({"field": "name"})),
            },
        })
        .unwrap();
        assert_eq!(with_details["error"]["details"]["field"], "name");
    }
    #[derive(Debug)]
    struct Sqlstate(&'static str);
    impl std::fmt::Display for Sqlstate {
        fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
            write!(f, "SQLSTATE {}", self.0)
        }
    }
    impl std::error::Error for Sqlstate {}
    impl sqlx::error::DatabaseError for Sqlstate {
        fn message(&self) -> &str {
            "fixture"
        }
        fn code(&self) -> Option<std::borrow::Cow<'_, str>> {
            Some(self.0.into())
        }
        fn as_error(&self) -> &(dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn as_error_mut(&mut self) -> &mut (dyn std::error::Error + Send + Sync + 'static) {
            self
        }
        fn into_error(self: Box<Self>) -> Box<dyn std::error::Error + Send + Sync + 'static> {
            self
        }
        fn kind(&self) -> sqlx::error::ErrorKind {
            sqlx::error::ErrorKind::Other
        }
    }
    #[test]
    fn database_errors_blame_the_request_only_for_text_postgres_cannot_store() {
        for code in ["22021", "22P05"] {
            let e = db(sqlx::Error::Database(Box::new(Sqlstate(code))));
            assert_eq!((e.0, e.1), (StatusCode::BAD_REQUEST, "invalid_content"));
        }
        // A constraint violation has no one meaning, so its call site decides. Unhandled, it
        // stays an outage, as does a failure to reach the database.
        for error in [
            sqlx::Error::Database(Box::new(Sqlstate("23503"))),
            sqlx::Error::Database(Box::new(Sqlstate("23505"))),
            sqlx::Error::Database(Box::new(Sqlstate("22P02"))),
            sqlx::Error::PoolTimedOut,
        ] {
            let e = db(error);
            assert_eq!((e.0, e.1), (StatusCode::SERVICE_UNAVAILABLE, "unavailable"));
            assert_eq!(e.2, "Database operation failed");
        }
        // The cause is kept for the log line and never becomes the public message.
        let e = db(sqlx::Error::Database(Box::new(Sqlstate("23503"))));
        assert_eq!(
            e.detail(),
            "Database operation failed: error returned from database: SQLSTATE 23503"
        );
        let e = internal("stored value is not JSON");
        assert_eq!((e.0, e.1), (StatusCode::SERVICE_UNAVAILABLE, "unavailable"));
        assert_eq!(e.2, "Service could not complete the request");
        assert_eq!(e.4.as_deref(), Some("stored value is not JSON"));
    }
    #[test]
    fn path_requires_canonical_36_char_hyphenated_uuid() {
        assert!(path("abcdefab-1111-4111-8111-111111111111").is_ok());
        assert!(path("ABCDEFAB-1111-4111-8111-111111111111").is_ok());
        assert!(path("abcdefab111141118111111111111111").is_err());
        assert!(path("{abcdefab-1111-4111-8111-111111111111}").is_err());
    }
    #[tokio::test]
    async fn health_and_404_skip_session_context_and_set_no_store() {
        use axum::body::{Body, to_bytes};
        use tower::ServiceExt;
        let state = AppState {
            db: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://127.0.0.1:1/unused")
                .unwrap(),
            grants: Arc::new(vec![]),
            access: Arc::new(
                AccessConfig::new(
                    "https://fixture.example".into(),
                    "fixture-login".into(),
                    "fixture-console".into(),
                    vec![OperatorIdentity {
                        issuer: "https://fixture.example".into(),
                        subject: "operator".into(),
                    }],
                    &[],
                )
                .unwrap(),
            ),
            runtime: Arc::new(RuntimeStatus::new()),
            optimizer: None,
            provider_key: None,
            provider_http_hosts: Arc::from(""),
        };
        let app = router(state);
        for (uri, expected_status) in [
            ("/health", StatusCode::OK),
            ("/nonexistent", StatusCode::NOT_FOUND),
        ] {
            let response = app
                .clone()
                .oneshot(
                    axum::http::Request::builder()
                        .uri(uri)
                        .header("authorization", "Bearer acm_machine_token_would_hit_db")
                        .header("x-acclimate-session", "session-secret-would-hit-db")
                        .body(Body::empty())
                        .unwrap(),
                )
                .await
                .unwrap();
            assert_eq!(response.status(), expected_status, "{uri}");
            assert_eq!(
                response
                    .headers()
                    .get(axum::http::header::CACHE_CONTROL)
                    .and_then(|v| v.to_str().ok()),
                Some("private, no-store")
            );
            let _ = to_bytes(response.into_body(), 4096).await.unwrap();
        }
        // JSON 413 from handler (encode_payload) is preserved; plain-text DefaultBodyLimit 413 is rewritten.
        let large_text = "x".repeat(1_050_000);
        let p = BundlePayload {
            schema_version: 1,
            files: vec![BundleFile {
                path: "a.md".into(),
                kind: "instruction".into(),
                text: large_text,
            }],
        };
        assert_eq!(
            encode_payload(&p).unwrap_err().0,
            StatusCode::PAYLOAD_TOO_LARGE
        );
        let oversized = app
            .oneshot(
                axum::http::Request::builder()
                    .method("POST")
                    .uri("/v1/workspaces/p/bundles")
                    .body(Body::from(vec![b'a'; 2 * 1024 * 1024 + 1]))
                    .unwrap(),
            )
            .await
            .unwrap();
        assert_eq!(oversized.status(), StatusCode::PAYLOAD_TOO_LARGE);
        let body: Value =
            serde_json::from_slice(&to_bytes(oversized.into_body(), 4096).await.unwrap()).unwrap();
        assert_eq!(body["error"]["code"], "payload_too_large");
        assert_eq!(body["error"]["message"], "Request exceeds 2MiB");
    }
}
