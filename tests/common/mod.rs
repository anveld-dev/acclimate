#![allow(dead_code)]
use acclimate_service::{AccessConfig, OperatorIdentity};
use std::sync::Arc;
pub const CONSOLE_TOKEN: &str = "production-fixture-console";
pub const LOGIN_TOKEN: &str = "production-fixture-login";
pub const ISSUER: &str = "https://production-fixture.example";
pub fn database_url() -> String {
    std::env::var("ACCLIMATE_TEST_DATABASE_URL")
        .expect("run scripts/productization/rust_tests.py with an isolated PostgreSQL cluster")
}

pub fn access() -> Arc<AccessConfig> {
    Arc::new(
        AccessConfig::new(
            ISSUER.into(),
            LOGIN_TOKEN.into(),
            CONSOLE_TOKEN.into(),
            vec![OperatorIdentity {
                issuer: ISSUER.into(),
                subject: "operator".into(),
            }],
            &[],
        )
        .unwrap(),
    )
}

pub async fn pool_with(max_connections: u32) -> sqlx::PgPool {
    let db = sqlx::postgres::PgPoolOptions::new()
        .max_connections(max_connections)
        .acquire_timeout(std::time::Duration::from_secs(5))
        .connect(&database_url())
        .await
        .unwrap();
    sqlx::migrate!("./migrations").run(&db).await.unwrap();
    db
}

pub async fn pool() -> sqlx::PgPool {
    pool_with(10).await
}

pub async fn send_json(
    app: &axum::Router,
    method: &str,
    uri: &str,
    headers: &[(&str, &str)],
    body: serde_json::Value,
) -> (axum::http::StatusCode, serde_json::Value) {
    use axum::body::{Body, to_bytes};
    use tower::ServiceExt;

    let mut request = axum::http::Request::builder().method(method).uri(uri);
    for (name, value) in headers {
        request = request.header(*name, *value);
    }
    if !body.is_null()
        && !headers
            .iter()
            .any(|(name, _)| name.eq_ignore_ascii_case("content-type"))
    {
        request = request.header("content-type", "application/json");
    }
    let payload = if body.is_null() {
        Body::empty()
    } else {
        Body::from(body.to_string())
    };
    let response = app
        .clone()
        .oneshot(request.body(payload).unwrap())
        .await
        .unwrap();
    let status = response.status();
    let bytes = to_bytes(response.into_body(), 2 * 1024 * 1024)
        .await
        .unwrap();
    (
        status,
        serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null),
    )
}
