//! Opt-in application observations; integration credentials never grant project access.
const CONNECTION_HEADER: &str = "x-acclimate-connection-id";
use crate::extract::{Path, Query};
use crate::{ApiResult, AppState, auth, db, err, path};
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    response::Response,
    routing::{get, post},
};
use chrono::{DateTime, Duration, Utc};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

pub fn routes() -> Router<AppState> {
    Router::new()
        .route(
            "/v1/workspaces/{project}/connection-observations",
            get(observations),
        )
        .route(
            "/v1/workspaces/{project}/connections",
            get(list).post(create),
        )
        .route(
            "/v1/workspaces/{project}/connections/{integration}/revoke",
            post(revoke),
        )
        .route(
            "/v1/workspaces/{project}/connections/{integration}/credentials",
            post(issue),
        )
        .route(
            "/v1/workspaces/{project}/connections/{integration}/credentials/{credential}/revoke",
            post(revoke_credential),
        )
        .route(
            "/v1/workspaces/{project}/connections/{integration}/receipts",
            get(receipts).post(receive),
        )
}
fn invalid(message: &'static str) -> crate::ApiErr {
    err(StatusCode::BAD_REQUEST, "invalid_content", message)
}
fn denied(message: &'static str) -> crate::ApiErr {
    err(StatusCode::FORBIDDEN, "denied", message)
}
/// An unknown or revoked `aci_` secret, or one whose connection was revoked.
fn unknown_credential() -> crate::ApiErr {
    err(
        StatusCode::UNAUTHORIZED,
        "unauthenticated",
        "Unknown or revoked connection or receipt credential",
    )
}
const LIMIT: &str = "limit must be between 1 and 100";
const NOT_PERMITTED: &str = "Integration credential does not permit this operation";
const NOT_RELEASED: &str = "This version was never released on the connection's channel";
const NEVER_RELEASED: &str =
    "This version, revision and digest were never released together on the connection's channel";
const CREDENTIALS_SUBQUERY: &str = "(SELECT COALESCE(jsonb_agg(jsonb_build_object('id',c.id,'kind',c.kind,'createdAt',c.created_at,'revokedAt',c.revoked_at) ORDER BY c.created_at DESC),'[]'::jsonb) FROM integration_credentials c WHERE c.project_id=i.project_id AND c.integration_id=i.id) AS credentials";
fn audit_key(h: &auth::RequestAuth) -> String {
    h.get("idempotency-key")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| crate::commands::validate_ascii_key(v, 256, "").ok())
        .map(str::to_owned)
        .unwrap_or_else(|| Uuid::new_v4().to_string())
}
fn integration(r: &sqlx::postgres::PgRow) -> Value {
    json!({"id":r.get::<Uuid,_>("id"),"workspaceId":r.get::<String,_>("project_id"),"bundleId":r.get::<Uuid,_>("bundle_id"),"channel":r.get::<String,_>("channel"),"displayName":r.get::<String,_>("display_name"),"enabled":r.get::<bool,_>("enabled"),"createdAt":r.get::<DateTime<Utc>,_>("created_at"),"credentials":r.try_get::<Value,_>("credentials").unwrap_or_else(|_|json!([]))})
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct NewIntegration {
    display_name: String,
    bundle_id: Uuid,
    channel: String,
}
async fn create(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Response> {
    let b: NewIntegration = crate::json_bytes(&body)?;
    if b.display_name.trim().is_empty() || b.display_name.len() > 120 {
        return Err(invalid("displayName must be 1 to 120 characters"));
    }
    if !crate::channels::valid_channel(&b.channel) {
        return Err(invalid("Invalid channel"));
    }
    let a = auth::authorize_request(
        &h,
        &s,
        &p,
        auth::Policy::WorkspaceAdminOrMachineWritePromote,
    )?;
    // Operation key: the canonical route, see commands::operation_path.
    let route = format!("/v1/workspaces/{p}/connections");
    let mut command =
        match crate::commands::begin_admin_mutation(&s, &a, &p, &route, &h, &body).await? {
            crate::commands::MutationStart::Execute(command) => command,
            crate::commands::MutationStart::Replay(response) => return Ok(response),
        };
    let exists: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM channels WHERE project_id=$1 AND bundle_id=$2 AND name=$3)",
    )
    .bind(&p)
    .bind(b.bundle_id)
    .bind(&b.channel)
    .fetch_one(&mut *command.tx)
    .await
    .map_err(db)?;
    if !exists {
        return Err(err(StatusCode::NOT_FOUND, "not_found", "Channel not found"));
    }
    let r=sqlx::query("INSERT INTO integrations(id,project_id,bundle_id,channel,display_name) VALUES($1,$2,$3,$4,$5) RETURNING *").bind(Uuid::new_v4()).bind(&p).bind(b.bundle_id).bind(b.channel).bind(b.display_name.trim()).fetch_one(&mut *command.tx).await.map_err(db)?;
    crate::commands::finish_mutation(command, StatusCode::CREATED, integration(&r)).await
}
#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Page {
    cursor: Option<Uuid>,
    limit: Option<i64>,
}
/// Safe discovery for project readers; credential administration stays separate.
async fn observations(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: auth::RequestAuth,
    Query(q): Query<Page>,
) -> ApiResult<Json<Value>> {
    let mut tx = auth::read_transaction(&s, &h, &p).await?;
    let limit = q.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(invalid(LIMIT));
    }
    // The existing recent index supports each bounded lateral lookup. All latest
    // fields come from ONE server-receive-ordered receipt, including tied events.
    let rows = sqlx::query(
        "SELECT i.id,i.display_name,i.bundle_id,i.channel,i.enabled,r.body AS observation_body,r.received_at AS observation_received_at \
         FROM integrations i LEFT JOIN LATERAL ( \
           SELECT body,received_at FROM integration_receipts \
           WHERE project_id=i.project_id AND integration_id=i.id \
             AND received_at>=now()-interval '30 days' \
           ORDER BY received_at DESC,event_id DESC LIMIT 1 \
         ) r ON true \
         WHERE i.project_id=$1 AND ($2::uuid IS NULL OR i.id<$2) \
         ORDER BY i.id DESC LIMIT $3",
    )
    .bind(&p)
    .bind(q.cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let next = (rows.len() > limit as usize).then(|| rows[limit as usize - 1].get::<Uuid, _>("id"));
    let items: Vec<_> = rows
        .iter()
        .take(limit as usize)
        .map(|row| {
            let body: Option<Value> = row.get("observation_body");
            let received: Option<DateTime<Utc>> = row.get("observation_received_at");
            let latest = body.zip(received).map(|(body, received)| {
                json!({"eventId":body["eventId"],"stage":body["stage"],
                    "versionId":body["versionId"],"digest":body["digest"],
                    "occurredAt":body["occurredAt"],"receivedAt":received})
            });
            json!({"id":row.get::<Uuid,_>("id"),
                "displayName":row.get::<String,_>("display_name"),
                "bundleId":row.get::<Uuid,_>("bundle_id"),
                "channel":row.get::<String,_>("channel"),
                "enabled":row.get::<bool,_>("enabled"),"latestObservation":latest})
        })
        .collect();
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"items":items,"nextCursor":next})))
}
async fn list(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: auth::RequestAuth,
    Query(q): Query<Page>,
) -> ApiResult<Json<Value>> {
    let (mut tx, _) = auth::open_transaction(
        &s,
        &h,
        &p,
        auth::Policy::WorkspaceAdminOrMachineWritePromote,
    )
    .await?;
    let limit = q.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(invalid(LIMIT));
    }
    let rows = sqlx::query(&format!(
        "SELECT i.*,{CREDENTIALS_SUBQUERY} FROM integrations i WHERE i.project_id=$1 AND ($2::uuid IS NULL OR i.id<$2) ORDER BY i.id DESC LIMIT $3"
    ))
    .bind(p)
    .bind(q.cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let next = if rows.len() > limit as usize {
        Some(rows[limit as usize - 1].get::<Uuid, _>("id"))
    } else {
        None
    };
    let items: Vec<_> = rows.iter().take(limit as usize).map(integration).collect();
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"items":items,"nextCursor":next})))
}
async fn revoke(
    State(s): State<AppState>,
    Path((p, i)): Path<(String, Uuid)>,
    h: auth::RequestAuth,
) -> ApiResult<Json<Value>> {
    let (mut tx, a) = auth::open_transaction(
        &s,
        &h,
        &p,
        auth::Policy::WorkspaceAdminOrMachineWritePromote,
    )
    .await?;
    let r = sqlx::query(&format!(
        "UPDATE integrations i SET enabled=false WHERE i.project_id=$1 AND i.id=$2 RETURNING i.*,{CREDENTIALS_SUBQUERY}"
    ))
    .bind(&p)
    .bind(i)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?
    .ok_or_else(|| err(StatusCode::NOT_FOUND, "not_found", "Integration not found"))?;
    crate::commands::audit_mutation(
        &mut tx,
        &a,
        &p,
        &format!("/v1/workspaces/{p}/connections/{i}/revoke"),
        &audit_key(&h),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(Json(integration(&r)))
}
#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Credential {
    kind: String,
}
async fn issue(
    State(s): State<AppState>,
    Path((p, i)): Path<(String, Uuid)>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let b: Credential = crate::json_body(&h, &body)?;
    if !matches!(b.kind.as_str(), "content-read" | "receipt-write") {
        return Err(invalid("kind must be content-read or receipt-write"));
    }
    let (mut tx, a) = auth::open_transaction(
        &s,
        &h,
        &p,
        auth::Policy::WorkspaceAdminOrMachineWritePromote,
    )
    .await?;
    let key = crate::commands::validate_ascii_key(
        h.get("idempotency-key")
            .and_then(|v| v.to_str().ok())
            .unwrap_or(""),
        128,
        "Idempotency-Key must be 1 to 128 printable ASCII characters",
    )?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("credential-issue:{p}:{i}:{}:{key}", a.principal))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    if let Some(previous)=sqlx::query("SELECT id,kind,revoked_at FROM integration_credentials WHERE project_id=$1 AND integration_id=$2 AND issued_by=$3 AND operation_key=$4").bind(&p).bind(i).bind(&a.principal).bind(key).fetch_optional(&mut *tx).await.map_err(db)? {
        if previous.get::<String,_>("kind")!=b.kind{return Err(err(StatusCode::CONFLICT,"idempotency_conflict","Key was used with different input"))}
        return Err(err(StatusCode::CONFLICT,"credential_already_issued","The credential was already issued. Confirm its revocation before issuing a replacement.").with_details(json!({"credentialId":previous.get::<Uuid,_>("id"),"kind":previous.get::<String,_>("kind"),"revokedAt":previous.get::<Option<chrono::DateTime<chrono::Utc>>,_>("revoked_at")})));
    }
    let valid: bool = sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM integrations WHERE project_id=$1 AND id=$2 AND enabled)",
    )
    .bind(&p)
    .bind(i)
    .fetch_one(&mut *tx)
    .await
    .map_err(db)?;
    if !valid {
        return Err(denied("The connection is revoked"));
    }
    let secret = format!("aci_{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let id = Uuid::new_v4();
    sqlx::query("INSERT INTO integration_credentials(id,project_id,integration_id,kind,secret_hash,issued_by,operation_key) VALUES($1,$2,$3,$4,$5,$6,$7)").bind(id).bind(&p).bind(i).bind(&b.kind).bind(crate::digest(secret.as_bytes())).bind(&a.principal).bind(key).execute(&mut *tx).await.map_err(db)?;
    crate::commands::audit_mutation(
        &mut tx,
        &a,
        &p,
        &format!("/v1/workspaces/{p}/connections/{i}/credentials"),
        key,
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"id":id,"kind":b.kind,"secret":secret})))
}
async fn revoke_credential(
    State(s): State<AppState>,
    Path((p, i, c)): Path<(String, Uuid, Uuid)>,
    h: auth::RequestAuth,
) -> ApiResult<Json<Value>> {
    let (mut tx, a) = auth::open_transaction(
        &s,
        &h,
        &p,
        auth::Policy::WorkspaceAdminOrMachineWritePromote,
    )
    .await?;
    let n=sqlx::query("UPDATE integration_credentials SET revoked_at=COALESCE(revoked_at,now()) WHERE project_id=$1 AND integration_id=$2 AND id=$3").bind(&p).bind(i).bind(c).execute(&mut *tx).await.map_err(db)?.rows_affected();
    if n == 0 {
        return Err(err(
            StatusCode::NOT_FOUND,
            "not_found",
            "Credential not found",
        ));
    }
    crate::commands::audit_mutation(
        &mut tx,
        &a,
        &p,
        &format!("/v1/workspaces/{p}/connections/{i}/credentials/{c}/revoke"),
        &audit_key(&h),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"revoked":true})))
}
async fn credential(
    s: &AppState,
    h: &auth::RequestAuth,
) -> ApiResult<Option<sqlx::postgres::PgRow>> {
    let token = h.bearer().unwrap_or("");
    if s.grants.iter().any(|g| auth::secret_eq(&g.token, token))
        || auth::secret_eq(s.access.console_token(), token)
        || !token.starts_with("aci_")
    {
        return Ok(None);
    }
    let row=sqlx::query("SELECT i.*,c.kind FROM integration_credentials c JOIN integrations i ON i.id=c.integration_id AND i.project_id=c.project_id WHERE c.secret_hash=$1 AND c.revoked_at IS NULL AND i.enabled").bind(crate::digest(token.as_bytes())).fetch_optional(&s.db).await.map_err(db)?.ok_or_else(unknown_credential)?;
    Ok(Some(row))
}
pub(crate) async fn content_transaction<'a>(
    s: &'a AppState,
    h: &auth::RequestAuth,
    p: &str,
    b: &str,
    channel: Option<&str>,
    version: Option<Uuid>,
) -> ApiResult<sqlx::Transaction<'a, sqlx::Postgres>> {
    let connection = h
        .get(CONNECTION_HEADER)
        .map(|value| {
            value
                .to_str()
                .ok()
                .and_then(|value| Uuid::parse_str(value).ok())
                .ok_or_else(|| invalid("X-Acclimate-Connection-Id must be a UUID"))
        })
        .transpose()?;
    let token = h.bearer().unwrap_or("");
    let integration_token = token.starts_with("aci_")
        && !s.grants.iter().any(|g| auth::secret_eq(&g.token, token))
        && !auth::secret_eq(s.access.console_token(), token);
    if !integration_token && connection.is_none() {
        return auth::read_transaction(s, h, p).await;
    }
    let mut tx = if integration_token {
        s.db.begin().await.map_err(db)?
    } else {
        auth::read_transaction(s, h, p).await?
    };
    let bundle = path(b)?;
    let source = if integration_token {
        let r = sqlx::query("SELECT i.project_id,i.bundle_id,i.channel,i.id,c.kind FROM integration_credentials c JOIN integrations i ON (i.project_id,i.id)=(c.project_id,c.integration_id) WHERE c.secret_hash=$1 AND c.revoked_at IS NULL AND i.enabled FOR SHARE OF c,i")
            .bind(crate::digest(token.as_bytes())).fetch_optional(&mut *tx).await.map_err(db)?.ok_or_else(unknown_credential)?;
        let id: Uuid = r.get("id");
        if r.get::<String, _>("project_id") != p
            || r.get::<Uuid, _>("bundle_id") != bundle
            || r.get::<String, _>("kind") != "content-read"
            || connection.is_some_and(|connection| connection != id)
        {
            return Err(denied(NOT_PERMITTED));
        }
        r.get::<String, _>("channel")
    } else {
        let id = connection.ok_or_else(|| denied(NOT_PERMITTED))?;
        sqlx::query_scalar("SELECT channel FROM integrations WHERE project_id=$1 AND bundle_id=$2 AND id=$3 AND enabled FOR SHARE")
            .bind(p).bind(bundle).bind(id).fetch_optional(&mut *tx).await.map_err(db)?
            .ok_or_else(|| denied("No active connection with this ID for this bundle"))?
    };
    if channel.is_some_and(|c| c != source) {
        return Err(denied("A connection reads only its own channel"));
    }
    if let Some(version) = version
        && !delivery_history(
            &mut tx,
            p,
            bundle,
            &source,
            DeliveryVersion {
                id: version,
                digest: None,
                revision: None,
            },
        )
        .await?
    {
        return Err(denied(NOT_RELEASED));
    }
    Ok(tx)
}

struct DeliveryVersion<'a> {
    id: Uuid,
    digest: Option<&'a str>,
    revision: Option<i64>,
}

async fn delivery_history(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    project: &str,
    bundle: Uuid,
    source: &str,
    version: DeliveryVersion<'_>,
) -> ApiResult<bool> {
    sqlx::query_scalar(
        "SELECT EXISTS(SELECT 1 FROM promotions p
           JOIN versions v ON (v.project_id,v.bundle_id,v.id)=(p.project_id,p.bundle_id,p.version_id)
           WHERE p.project_id=$1 AND p.bundle_id=$2 AND p.channel=$3 AND p.version_id=$4
             AND ($5::text IS NULL OR v.digest=$5) AND ($6::bigint IS NULL OR p.revision=$6))",
    ).bind(project).bind(bundle).bind(source).bind(version.id).bind(version.digest).bind(version.revision)
        .fetch_one(&mut **tx).await.map_err(db)
}

/// A receipt as sent. The service fills the omitted identifiers from the path, the
/// credential's connection and the version before it validates or fingerprints the receipt.
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct ReceiptRequest {
    event_id: Uuid,
    #[serde(rename = "connectionId")]
    integration_id: Option<Uuid>,
    #[serde(rename = "workspaceId")]
    project_id: Option<String>,
    bundle_id: Option<Uuid>,
    channel: Option<String>,
    revision: Option<String>,
    version_id: Uuid,
    digest: Option<String>,
    stage: String,
    occurred_at: DateTime<Utc>,
    source: String,
    resolved_at: Option<DateTime<Utc>>,
    stale: Option<bool>,
}

/// A complete receipt, as stored and returned.
#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Receipt {
    pub event_id: Uuid,
    #[serde(rename = "connectionId")]
    pub integration_id: Uuid,
    #[serde(rename = "workspaceId")]
    pub project_id: String,
    pub bundle_id: Uuid,
    pub channel: Option<String>,
    pub revision: Option<String>,
    pub version_id: Uuid,
    pub digest: String,
    pub stage: String,
    pub occurred_at: DateTime<Utc>,
    pub source: String,
    pub resolved_at: Option<DateTime<Utc>>,
    pub stale: Option<bool>,
}
/// Return the receipt's parsed revision, or the first rule it breaks. Each
/// message names only the receipt's own fields.
fn validate(b: &Receipt, now: DateTime<Utc>) -> ApiResult<Option<i64>> {
    if !matches!(
        b.stage.as_str(),
        "resolved" | "downloaded" | "verified" | "prepared" | "started"
    ) {
        return Err(invalid(
            "stage must be resolved, downloaded, verified, prepared or started",
        ));
    }
    if !matches!(b.source.as_str(), "network" | "cache" | "offline") {
        return Err(invalid("source must be network, cache or offline"));
    }
    if b.stage == "downloaded" && b.source != "network" {
        return Err(invalid("A downloaded receipt must have source network"));
    }
    let hex = b.digest.strip_prefix("sha256:").unwrap_or("");
    if hex.len() != 64 || !hex.bytes().all(|c| matches!(c, b'0'..=b'9' | b'a'..=b'f')) {
        return Err(invalid(
            "digest must be sha256: followed by 64 lowercase hex characters",
        ));
    }
    let mapped = b.channel.is_some();
    if mapped != b.revision.is_some()
        || mapped != b.resolved_at.is_some()
        || mapped != b.stale.is_some()
    {
        return Err(invalid(
            "revision, resolvedAt and stale must be sent together or not at all, and channel only with them",
        ));
    }
    if b.stage == "resolved" && !mapped {
        return Err(invalid(
            "A resolved receipt needs revision, resolvedAt and stale",
        ));
    }
    if b.occurred_at < now - Duration::hours(24) {
        return Err(invalid("occurredAt is more than 24 hours in the past"));
    }
    if b.occurred_at > now + Duration::minutes(5) {
        return Err(invalid("occurredAt is more than 5 minutes in the future"));
    }
    if b.resolved_at
        .is_some_and(|t| t > b.occurred_at + Duration::minutes(5))
    {
        return Err(invalid(
            "resolvedAt is more than 5 minutes after occurredAt",
        ));
    }
    b.revision
        .as_ref()
        .map(|v| {
            v.bytes()
                .all(|c| c.is_ascii_digit())
                .then(|| v.parse::<i64>().ok())
                .flatten()
        })
        .map(|v| v.ok_or_else(|| invalid("revision must be a string of decimal digits")))
        .transpose()
}
async fn receive(
    State(s): State<AppState>,
    Path((p, i)): Path<(String, Uuid)>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let Some(r) = credential(&s, &h).await? else {
        // Unknown bearer tokens get 401; any other credential cannot write receipts.
        auth::actor(&h, &s, &p, "read")?;
        return Err(denied("Only a receipt credential can send receipts"));
    };
    if r.get::<String, _>("kind") != "receipt-write" {
        return Err(denied("Only a receipt credential can send receipts"));
    }
    if r.get::<String, _>("project_id") != p || r.get::<Uuid, _>("id") != i {
        return Err(denied("This credential belongs to another connection"));
    }
    let sent: ReceiptRequest = crate::json_body(&h, &body)?;
    let bundle: Uuid = r.get("bundle_id");
    let channel: String = r.get("channel");
    if sent.integration_id.is_some_and(|x| x != i)
        || sent.project_id.as_ref().is_some_and(|x| x != &p)
        || sent.bundle_id.is_some_and(|x| x != bundle)
    {
        return Err(denied(
            "connectionId, workspaceId and bundleId must match the credential's connection",
        ));
    }
    let digest = match sent.digest {
        Some(digest) => digest,
        None => sqlx::query_scalar(
            "SELECT digest FROM versions WHERE project_id=$1 AND bundle_id=$2 AND id=$3",
        )
        .bind(&p)
        .bind(bundle)
        .bind(sent.version_id)
        .fetch_optional(&s.db)
        .await
        .map_err(db)?
        .ok_or_else(|| denied(NEVER_RELEASED))?,
    };
    // Fill the omitted fields first, so a minimal body and the complete body with the
    // same values are the same receipt and share one fingerprint.
    let b = Receipt {
        event_id: sent.event_id,
        integration_id: i,
        project_id: p.clone(),
        bundle_id: bundle,
        channel: sent
            .channel
            .or_else(|| sent.revision.is_some().then(|| channel.clone())),
        revision: sent.revision,
        version_id: sent.version_id,
        digest,
        stage: sent.stage,
        occurred_at: sent.occurred_at,
        source: sent.source,
        resolved_at: sent.resolved_at,
        stale: sent.stale,
    };
    let revision = validate(&b, Utc::now())?;
    if b.channel.as_ref().is_some_and(|c| c != &channel) {
        return Err(denied("channel is not the connection's channel"));
    }
    let body = serde_json::to_value(&b).map_err(crate::internal)?;
    let fingerprint = crate::digest(&serde_json::to_vec(&body).map_err(crate::internal)?);
    let mut tx = s.db.begin().await.map_err(db)?;
    let token = h.bearer().unwrap_or("");
    let still_valid=sqlx::query("SELECT c.id FROM integration_credentials c JOIN integrations i ON i.id=c.integration_id AND i.project_id=c.project_id WHERE c.secret_hash=$1 AND c.revoked_at IS NULL AND i.enabled AND i.id=$2 AND i.project_id=$3 AND c.kind='receipt-write' FOR SHARE OF c,i")
        .bind(crate::digest(token.as_bytes())).bind(i).bind(&p).fetch_optional(&mut *tx).await.map_err(db)?;
    if still_valid.is_none() {
        return Err(unknown_credential());
    }
    if !delivery_history(
        &mut tx,
        &p,
        b.bundle_id,
        &channel,
        DeliveryVersion {
            id: b.version_id,
            digest: Some(&b.digest),
            revision,
        },
    )
    .await?
    {
        return Err(denied(NEVER_RELEASED));
    }
    // Expire a matching dedup key older than 30 days via the primary key; global sweep runs in background.
    sqlx::query(
        "DELETE FROM integration_receipts WHERE integration_id=$1 AND event_id=$2 AND received_at<now()-interval '30 days'",
    )
    .bind(i)
    .bind(b.event_id)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    let row=sqlx::query("INSERT INTO integration_receipts(integration_id,event_id,project_id,bundle_id,version_id,body,fingerprint) VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(integration_id,event_id) DO UPDATE SET event_id=integration_receipts.event_id RETURNING body,fingerprint,received_at").bind(i).bind(b.event_id).bind(p).bind(b.bundle_id).bind(b.version_id).bind(body).bind(&fingerprint).fetch_one(&mut *tx).await.map_err(db)?;
    if row.get::<String, _>("fingerprint") != fingerprint {
        return Err(err(
            StatusCode::CONFLICT,
            "idempotency_conflict",
            "Event ID was already used for different content",
        ));
    }
    let out = receipt_row(&row);
    tx.commit().await.map_err(db)?;
    Ok(Json(out))
}
fn receipt_row(r: &sqlx::postgres::PgRow) -> Value {
    let mut b: Value = r.get("body");
    let received: DateTime<Utc> = r.get("received_at");
    let occurred = b["occurredAt"]
        .as_str()
        .and_then(|s| DateTime::parse_from_rfc3339(s).ok());
    b["receivedAt"] = json!(received);
    b["delayed"] =
        json!(occurred.is_some_and(|t| received.signed_duration_since(t) > Duration::minutes(5)));
    b
}
async fn receipts(
    State(s): State<AppState>,
    Path((p, i)): Path<(String, Uuid)>,
    h: auth::RequestAuth,
    Query(q): Query<Page>,
) -> ApiResult<Json<Value>> {
    let mut tx = auth::read_transaction(&s, &h, &p).await?;
    let limit = q.limit.unwrap_or(50);
    if !(1..=100).contains(&limit) {
        return Err(invalid(LIMIT));
    }
    let cursor: Option<(DateTime<Utc>, Uuid)> = if let Some(cursor_id) = q.cursor {
        let row = sqlx::query_as::<_, (DateTime<Utc>, Uuid)>(
            "SELECT received_at,event_id FROM integration_receipts \
             WHERE project_id=$1 AND integration_id=$2 AND event_id=$3 \
               AND received_at>=now()-interval '30 days'",
        )
        .bind(&p)
        .bind(i)
        .bind(cursor_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(|| invalid("Invalid or expired cursor"))?;
        Some(row)
    } else {
        None
    };
    let (cursor_received_at, cursor_event_id) = cursor.unzip();
    let rows = sqlx::query(
        "SELECT body,received_at,event_id FROM integration_receipts \
         WHERE project_id=$1 AND integration_id=$2 AND received_at>=now()-interval '30 days' \
           AND ($3::timestamptz IS NULL OR (received_at,event_id)<($3,$4)) \
         ORDER BY received_at DESC,event_id DESC LIMIT $5",
    )
    .bind(p)
    .bind(i)
    .bind(cursor_received_at)
    .bind(cursor_event_id)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    let next = if rows.len() > limit as usize {
        Some(rows[limit as usize - 1].get::<Uuid, _>("event_id"))
    } else {
        None
    };
    let items: Vec<_> = rows.iter().take(limit as usize).map(receipt_row).collect();
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"items":items,"nextCursor":next})))
}
