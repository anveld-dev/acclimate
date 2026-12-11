mod credentials;
mod probe;
mod provider;
mod results;
pub use credentials::{create_credential, list_credentials, revoke_credential};
pub use provider::{KeyMismatch, ProviderKey, reset_provider_keys};
pub mod trials;
pub use crate::learning::evaluations::queue::queue_evaluation;

use crate::extract::Path;
use crate::{ApiResult, commands, db, digest, err};
use acclimate_executor_protocol::{
    CHAT_HARNESS, HEARTBEAT_SECONDS, HeartbeatResponse, JUDGE_MAX_TOKENS, Job, LEASE_TTL_SECONDS,
    LeaseRequest, LeaseResponse, Limits, MAX_ATTEMPTS, OutputReport, OutputResponse, Provider,
    SERVICE_BODY_LIMIT_BYTES, TASK_MAX_TOKENS, TIMEOUT_SECONDS, WAIT_SECONDS_MAX,
};
use axum::{
    Json, Router,
    extract::State,
    http::{HeaderMap, StatusCode},
    response::{IntoResponse, Response},
    routing::post,
};
use chrono::{DateTime, Utc};
use credentials::secret;
use results::judge_runs;
use serde_json::{Value, json};
use sqlx::{PgPool, Postgres, Row, Transaction, postgres::PgRow};
use std::sync::Arc;
use uuid::Uuid;

pub(super) type Tx<'a> = Transaction<'a, Postgres>;
#[derive(Clone)]
pub(super) struct Service {
    pool: PgPool,
    key: Option<Arc<ProviderKey>>,
    runtime: Arc<crate::RuntimeStatus>,
}
pub fn router(
    pool: PgPool,
    key: Option<Arc<ProviderKey>>,
    runtime: Arc<crate::RuntimeStatus>,
) -> Router {
    Router::new()
        .route("/internal/executor/leases", post(lease))
        .route("/internal/executor/leases/{id}/heartbeat", post(heartbeat))
        .route("/internal/executor/leases/{id}/output", post(output))
        .route(
            "/internal/executor/leases/{id}/result",
            post(results::result),
        )
        .layer(axum::extract::DefaultBodyLimit::max(
            SERVICE_BODY_LIMIT_BYTES,
        ))
        .layer(axum::middleware::from_fn(crate::request_limits::<true>))
        .with_state(Service { pool, key, runtime })
}
/// Say on the service why a workspace's provider now shows "Provider key unavailable".
pub(super) fn unusable_key(project: &str, configured: bool) {
    if configured {
        eprintln!(
            "The stored provider key for workspace {project} could not be decrypted with ACCLIMATE_PROVIDER_ENCRYPTION_KEY. Its provider now shows \"Provider key unavailable\" and its rounds cannot run. Restore the encryption key it was stored with, or have a workspace administrator enter the provider key again."
        );
    } else {
        eprintln!(
            "ACCLIMATE_PROVIDER_ENCRYPTION_KEY is not set, so the stored provider key for workspace {project} cannot be used. Its provider now shows \"Provider key unavailable\". Set the key the provider keys were stored with and restart the service."
        );
    }
}
fn unauthorized() -> crate::ApiErr {
    err(
        StatusCode::UNAUTHORIZED,
        "unauthorized",
        "Invalid executor credential",
    )
}
pub(super) fn conflict() -> crate::ApiErr {
    err(
        StatusCode::CONFLICT,
        "lease_conflict",
        "Lease expired or no longer accepts this transition",
    )
}
pub(super) fn token(headers: &HeaderMap) -> ApiResult<String> {
    headers
        .get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .filter(|s| !s.is_empty())
        .map(|s| digest(s.as_bytes()))
        .ok_or_else(unauthorized)
}
async fn lease(
    State(s): State<Service>,
    headers: HeaderMap,
    Json(req): Json<LeaseRequest>,
) -> ApiResult<Response> {
    let hash = token(&headers)?;
    let identity = json!(req.executor);
    sqlx::query(
        "UPDATE executor_credentials SET runtime=$2,last_seen_at=clock_timestamp()
         WHERE token_hash=$1 AND revoked_at IS NULL
           AND (runtime IS DISTINCT FROM $2 OR last_seen_at IS NULL OR last_seen_at < clock_timestamp() - interval '10 seconds')",
    )
    .bind(&hash)
    .bind(&identity)
    .execute(&s.pool)
    .await
    .map_err(db)?;
    let deadline = tokio::time::Instant::now()
        + std::time::Duration::from_secs(req.wait_seconds.min(WAIT_SECONDS_MAX));
    loop {
        if let Some(doc) = claim(&s, &hash, &identity).await? {
            return Ok(Json(doc).into_response());
        }
        if tokio::time::Instant::now() >= deadline {
            return Ok(StatusCode::NO_CONTENT.into_response());
        }
        tokio::time::sleep(std::time::Duration::from_secs(2)).await;
    }
}
pub(crate) async fn expire_leases<'a>(
    executor: impl sqlx::PgExecutor<'a>,
) -> Result<(), sqlx::Error> {
    sqlx::query(&format!(
        "UPDATE learning_rollouts SET status=CASE attempts WHEN {MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END,
        error_code=CASE attempts WHEN {MAX_ATTEMPTS} THEN 'executor' END,lease_token_hash=NULL
        WHERE status IN ('running','grading') AND lease_expires_at<=clock_timestamp()"
    ))
    .execute(executor)
    .await?;
    Ok(())
}
async fn claim(s: &Service, hash: &str, executor: &Value) -> ApiResult<Option<LeaseResponse>> {
    let _permit = s.runtime.claim_permit().await.ok_or_else(|| {
        err(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Service is not leasing work",
        )
    })?;
    let mut tx = s.pool.begin().await.map_err(db)?;
    let owner: Uuid = sqlx::query_scalar(
        "SELECT id FROM executor_credentials WHERE token_hash=$1 AND revoked_at IS NULL FOR SHARE",
    )
    .bind(hash)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(unauthorized)?;
    expire_leases(&mut *tx).await.map_err(db)?;
    if let Some(doc) = probe::claim(&mut tx, owner, s.key.as_deref()).await? {
        tx.commit().await.map_err(db)?;
        return Ok(Some(doc));
    }
    crate::learning::trial_work::dispatch(&mut tx, executor).await?;
    // The stored bundle is parsed here and not cast to `jsonb` in the query: a payload PostgreSQL
    // cannot cast, such as one holding `\u0000`, would fail the statement and with it every claim.
    let (row, bundle) = loop {
        let row = sqlx::query("SELECT l.id,l.input,l.grader,t.kind,v.project_id,v.payload,p.base_url,p.encrypted_key,coalesce(r.runtime,t.runtime) AS runtime
        FROM learning_rollouts l LEFT JOIN learning_evaluations e ON e.id=l.evaluation_id LEFT JOIN learning_rounds r ON r.id=e.round_id
        LEFT JOIN learning_trials t ON t.id=l.trial_id JOIN versions v ON v.id=coalesce(e.version_id,t.version_id)
        JOIN workspace_model_providers p ON p.project_id=v.project_id
        WHERE p.verification->>'status'='verified' AND l.status='queued' AND coalesce(r.runtime,t.runtime)->'executor'=$1 AND coalesce(r.runtime,t.runtime)->>'baseUrl'=p.base_url
        AND coalesce(r.runtime,t.runtime)->>'taskModel'=ANY(p.allowed_models)
        AND (coalesce(r.runtime,t.runtime)->>'judgeModel' IS NULL OR coalesce(r.runtime,t.runtime)->>'judgeModel'=ANY(p.allowed_models))
        ORDER BY CASE WHEN t.kind='try' THEN 0 WHEN l.evaluation_id IS NOT NULL THEN 1 ELSE 2 END,l.created_at,l.id FOR UPDATE OF l SKIP LOCKED LIMIT 1")
        .bind(executor)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?;
        let Some(row) = row else {
            tx.commit().await.map_err(db)?;
            return Ok(None);
        };
        // Only a rollout carries the bundle to the executor.
        if matches!(
            row.get::<Option<String>, _>("kind").as_deref(),
            Some("admission" | "conversion")
        ) {
            break (row, Value::Null);
        }
        match serde_json::from_slice::<Value>(&row.get::<Vec<u8>, _>("payload")) {
            Ok(bundle) => break (row, bundle),
            Err(error) => {
                // Fail this rollout alone and offer the executor the next one.
                let id: Uuid = row.get("id");
                eprintln!("rollout {id} failed: its stored bundle version cannot be read: {error}");
                sqlx::query("UPDATE learning_rollouts SET status='failed',error_code='invalid-bundle',error_message='The stored bundle version cannot be read',lease_token_hash=NULL WHERE id=$1")
                    .bind(id)
                    .execute(&mut *tx)
                    .await
                    .map_err(db)?;
            }
        }
    };
    let id: Uuid = row.get("id");
    let project: String = row.get("project_id");
    let endpoint: String = row.get("base_url");
    let runtime: Value = row.get("runtime");
    let key = s.key.as_ref().and_then(|key| {
        key.open(
            &project,
            &endpoint,
            &mut row.get::<Vec<u8>, _>("encrypted_key"),
        )
    });
    let Some(key) = key else {
        unusable_key(&project, s.key.is_some());
        sqlx::query("UPDATE workspace_model_providers SET verification=jsonb_build_object('status','failed','checkedAt',now(),'models',(SELECT jsonb_agg(jsonb_build_object('model',m,'ok',false,'usage',false,'message','Provider key unavailable')) FROM unnest(allowed_models) m)) WHERE project_id=$1 AND encrypted_key=$2").bind(&project).bind(row.get::<Vec<u8>,_>("encrypted_key")).execute(&mut *tx).await.map_err(db)?;
        tx.commit().await.map_err(db)?;
        return Ok(None);
    };
    let lease = Uuid::new_v4();
    let bearer = secret();
    let expires: DateTime<Utc> = sqlx::query_scalar(&format!(
        "UPDATE learning_rollouts SET status='running',lease_id=$2,lease_token_hash=$3,lease_owner=$4,attempts=attempts+1,lease_expires_at=clock_timestamp()+interval '{LEASE_TTL_SECONDS} seconds',output=NULL,stop=NULL,gateway_log=NULL,tokens=NULL WHERE id=$1 RETURNING lease_expires_at"
    ))
    .bind(id)
    .bind(lease)
    .bind(digest(bearer.as_bytes()))
    .bind(owner)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    audit(&mut tx, &project, owner, lease, "/internal/executor/leases").await?;
    tx.commit().await.map_err(db)?;
    let input = row.get::<Value, _>("input");
    let job = match row.get::<Option<String>, _>("kind").as_deref() {
        Some("admission") => {
            let grader = row.get::<Value, _>("grader");
            let judge_runs = judge_runs(&grader) as u64;
            Job::Grade {
                grader,
                output: input,
                judge_model: runtime["judgeModel"].as_str().map(str::to_owned),
                judge_runs: Some(judge_runs),
            }
        }
        Some("conversion") => Job::Conversion {
            material: input,
            judge_model: runtime["judgeModel"]
                .as_str()
                .unwrap_or_default()
                .to_owned(),
        },
        _ => Job::Rollout {
            harness: CHAT_HARNESS.into(),
            bundle,
            input,
            task_model: runtime["taskModel"].as_str().unwrap_or_default().to_owned(),
        },
    };
    Ok(Some(LeaseResponse {
        lease_id: lease,
        lease_token: bearer,
        expires_at: Some(expires.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)),
        heartbeat_seconds: HEARTBEAT_SECONDS,
        rollout_id: Some(id),
        provider: Provider {
            base_url: endpoint,
            api_key: key,
        },
        limits: Some(Limits {
            max_tokens: TASK_MAX_TOKENS,
            judge_max_tokens: Some(JUDGE_MAX_TOKENS),
            timeout_seconds: TIMEOUT_SECONDS,
        }),
        job,
    }))
}
pub(super) async fn audit(
    tx: &mut Tx<'_>,
    project: &str,
    owner: Uuid,
    lease: Uuid,
    path: &str,
) -> ApiResult<()> {
    let principal = format!("executor:{owner}");
    commands::write_audit(
        tx,
        project,
        None,
        &principal,
        &principal,
        path,
        &lease.to_string(),
    )
    .await
}
pub(super) async fn lock_active_lease(
    tx: &mut Tx<'_>,
    id: Uuid,
    token_hash: &str,
) -> ApiResult<PgRow> {
    sqlx::query("SELECT t.kind,l.trial_id,l.input,l.status,l.grader,l.stop,l.lease_owner,coalesce(r.project_id,t.project_id) AS project,coalesce(r.runtime,t.runtime) AS runtime FROM learning_rollouts l LEFT JOIN learning_evaluations e ON e.id=l.evaluation_id LEFT JOIN learning_rounds r ON r.id=e.round_id LEFT JOIN learning_trials t ON t.id=l.trial_id WHERE lease_id=$1 AND lease_token_hash=$2 AND lease_expires_at>clock_timestamp() AND l.status IN ('running','grading') FOR UPDATE OF l")
        .bind(id)
        .bind(token_hash)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db)?.ok_or_else(conflict)
}
async fn heartbeat(
    State(s): State<Service>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
) -> ApiResult<Json<HeartbeatResponse>> {
    let token_hash = token(&headers)?;
    // Revoke and claim lock the credential and then its leases. Renewal and presence are separate
    // statements here, so a heartbeat never holds a lease lock while it waits for the credential.
    let probe: Option<(DateTime<Utc>, Uuid)> = sqlx::query_as(&format!(
        "UPDATE workspace_model_providers SET probe_expires=now()+interval '{LEASE_TTL_SECONDS} seconds' WHERE probe_id=$1 AND probe_token=$2 AND probe_expires>now() AND EXISTS(SELECT FROM executor_credentials WHERE id=probe_owner AND revoked_at IS NULL) RETURNING probe_expires,probe_owner"
    ))
    .bind(id)
    .bind(&token_hash)
    .fetch_optional(&s.pool)
    .await
    .map_err(db)?;
    let (expires, owner) = match probe {
        Some(renewed) => renewed,
        None => sqlx::query_as(&format!(
            "UPDATE learning_rollouts SET lease_expires_at=clock_timestamp()+interval '{LEASE_TTL_SECONDS} seconds' WHERE lease_id=$1 AND lease_token_hash=$2 AND lease_expires_at>clock_timestamp() AND status IN ('running','grading') RETURNING lease_expires_at,lease_owner"
        ))
        .bind(id)
        .bind(&token_hash)
        .fetch_optional(&s.pool)
        .await
        .map_err(db)?
        .ok_or_else(conflict)?,
    };
    sqlx::query("UPDATE executor_credentials SET last_seen_at=clock_timestamp() WHERE id=$1 AND revoked_at IS NULL")
        .bind(owner)
        .execute(&s.pool)
        .await
        .map_err(db)?;
    Ok(Json(HeartbeatResponse {
        expires_at: expires.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true),
    }))
}

pub(super) fn invalid() -> crate::ApiErr {
    err(
        StatusCode::BAD_REQUEST,
        "invalid_content",
        "Invalid rollout report",
    )
}
/// Replaces each NUL character in an executor report with U+FFFD. Model output may hold NUL,
/// which PostgreSQL stores in neither `text` nor `jsonb`, and a rejected report would fail the
/// rollout as an executor error.
pub(super) fn storable(value: Value) -> Value {
    fn text(text: String) -> String {
        if text.contains('\0') {
            text.replace('\0', "\u{fffd}")
        } else {
            text
        }
    }
    match value {
        Value::String(value) => Value::String(text(value)),
        Value::Array(values) => Value::Array(values.into_iter().map(storable).collect()),
        Value::Object(entries) => Value::Object(
            entries
                .into_iter()
                .map(|(key, value)| (text(key), storable(value)))
                .collect(),
        ),
        other => other,
    }
}
async fn output(
    State(s): State<Service>,
    Path(id): Path<Uuid>,
    headers: HeaderMap,
    Json(body): Json<Value>,
) -> ApiResult<Json<OutputResponse>> {
    let req: OutputReport = serde_json::from_value(storable(body)).map_err(|_| invalid())?;
    let token_hash = token(&headers)?;
    let mut tx = s.pool.begin().await.map_err(db)?;
    let row = lock_active_lease(&mut tx, id, &token_hash).await?;
    if row.get::<String, _>("status") != "running"
        || matches!(
            row.get::<Option<String>, _>("kind").as_deref(),
            Some("admission" | "conversion")
        )
    {
        return Err(conflict());
    }
    sqlx::query("UPDATE learning_rollouts SET status='grading',output=$2,stop=$3,gateway_log=$4 WHERE lease_id=$1")
        .bind(id)
        .bind(req.output)
        .bind(req.stop.as_str())
        .bind(json!(req.gateway_log))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    tx.commit().await.map_err(db)?;
    let grader: Value = row.get("grader");
    let judge_runs = judge_runs(&grader) as u64;
    Ok(Json(OutputResponse {
        grader,
        judge_model: row.get::<Value, _>("runtime")["judgeModel"]
            .as_str()
            .map(str::to_owned),
        judge_runs: Some(judge_runs),
    }))
}
