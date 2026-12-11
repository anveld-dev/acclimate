mod durable;
pub(crate) use durable::{DurableCommand, audit_mutation, write_audit};

use crate::extract::{Path, Query};
use crate::{
    ApiErr, ApiResult, AppState,
    auth::{Actor, RequestAuth},
    db, err,
};
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::{HeaderMap, StatusCode, header},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use sqlx::{Postgres, Row, Transaction};

// Operation keys are the canonical public route the client called
// (`/v1/workspaces/{p}/...`). Handlers record each retained operation under that
// path in `operation_records`, `idempotency`, `mutation_audit` and the request
// fingerprint, so `Operation.path` is the stored path unchanged.
fn operation_path(requested: &str) -> Option<&str> {
    matches!(
        requested.split('/').collect::<Vec<_>>().as_slice(),
        ["", "v1", "workspaces", _, _, ..]
    )
    .then_some(requested)
}
// This is the sole action/namespace definition for execution, replay, lookup and
// close. It parses operation keys, which are canonical request routes.
fn rights(project: &str, path: &str) -> Option<&'static [&'static str]> {
    let suffix = path.strip_prefix(&format!("/v1/workspaces/{project}/"))?;
    let p: Vec<_> = suffix.split('/').collect();
    if p.iter().any(|s| s.is_empty() || *s == "." || *s == "..") {
        return None;
    }
    if !crate::workspaces::valid_workspace_id(project) {
        return None;
    }
    let uuid = |s: &str| uuid::Uuid::parse_str(s).is_ok() && s.len() == 36;
    match p.as_slice() {
        ["bundle-setups"] => Some(&["write", "promote"]),
        // Version creation uses the same legacy UUID syntax as ordinary authoring.
        // A marked write retains its receipt; lookup/close require current write authority.
        ["bundles", b, "versions"] if uuid(b) => Some(&["write"]),
        ["bundles", b, "channels", c, "releases"]
            if uuid(b) && crate::channels::valid_channel(c) =>
        {
            Some(&["promote"])
        }
        _ => None,
    }
}
fn global(path: &str) -> bool {
    path.ends_with("/bundle-setups")
}
fn namespace(path: &str) -> &str {
    if global(path) { "" } else { path }
}
fn lock(principal: &str, project: &str, path: &str, key: &str) -> String {
    if path.is_empty() || global(path) {
        format!("content:{principal}:{project}:{key}")
    } else {
        format!("{principal}:{project}:POST:{path}:{key}")
    }
}
pub(crate) fn validate_ascii_key<'a>(
    raw: &'a str,
    max_len: usize,
    err_msg: &'static str,
) -> Result<&'a str, ApiErr> {
    if raw.is_empty() || raw.len() > max_len || !raw.bytes().all(|b| (0x20..=0x7e).contains(&b)) {
        return Err(err(StatusCode::BAD_REQUEST, "invalid_content", err_msg));
    }
    Ok(raw)
}
fn validate_key(key: &str) -> ApiResult<()> {
    validate_ascii_key(key, 128, "Invalid operation ID")?;
    Ok(())
}
async fn authorize(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    s: &AppState,
    a: &Actor,
    h: &RequestAuth,
    p: &str,
    path: &str,
) -> ApiResult<()> {
    let req_rights = rights(p, path).unwrap_or(&["write", "promote"]);
    for right in req_rights {
        crate::auth::actor(h, s, p, right)?;
    }
    crate::auth::authorize_transaction(tx, a, p, req_rights[0]).await
}
fn response(row: &sqlx::postgres::PgRow) -> Response {
    (
        StatusCode::from_u16(row.get::<i32, _>("response_status") as u16).unwrap_or(StatusCode::OK),
        [(header::CONTENT_TYPE, "application/json")],
        row.get::<Vec<u8>, _>("response_body"),
    )
        .into_response()
}
pub(crate) struct MutationTx<'a> {
    pub(crate) tx: sqlx::Transaction<'a, sqlx::Postgres>,
    principal: String,
    project: String,
    path: String,
    key: String,
    fingerprint: Vec<u8>,
    retained: bool,
    user_id: Option<uuid::Uuid>,
    service_principal: String,
}
pub(crate) enum MutationStart<'a> {
    Execute(MutationTx<'a>),
    Replay(Response),
}
pub(crate) async fn begin_mutation<'a>(
    s: &'a AppState,
    a: &Actor,
    project: &str,
    path: &str,
    h: &RequestAuth,
    body: &[u8],
) -> ApiResult<MutationStart<'a>> {
    begin_mutation_inner(s, a, project, path, h, body, false).await
}

pub(crate) async fn begin_admin_mutation<'a>(
    s: &'a AppState,
    a: &Actor,
    project: &str,
    path: &str,
    h: &RequestAuth,
    body: &[u8],
) -> ApiResult<MutationStart<'a>> {
    begin_mutation_inner(s, a, project, path, h, body, true).await
}

async fn begin_mutation_inner<'a>(
    s: &'a AppState,
    a: &Actor,
    project: &str,
    path: &str,
    h: &RequestAuth,
    body: &[u8],
    require_admin: bool,
) -> ApiResult<MutationStart<'a>> {
    let req_rights = rights(project, path);
    if let Some(req_rights) = req_rights {
        for right in req_rights {
            crate::auth::actor(h, s, project, right)?;
        }
    }
    let mut tx = s.db.begin().await.map_err(db)?;
    let tx_right = req_rights
        .and_then(|r| r.first().copied())
        .unwrap_or(&a.required_right);
    crate::auth::authorize_transaction(&mut tx, a, project, tx_right).await?;
    prepare_mutation(tx, a, project, path, h, body, require_admin).await
}

async fn prepare_mutation<'a>(
    mut tx: Transaction<'a, Postgres>,
    a: &Actor,
    project: &str,
    path: &str,
    h: &HeaderMap,
    body: &[u8],
    require_admin: bool,
) -> ApiResult<MutationStart<'a>> {
    let key = h
        .get("idempotency-key")
        .and_then(|x| x.to_str().ok())
        .ok_or_else(|| {
            err(
                StatusCode::BAD_REQUEST,
                "invalid_content",
                "Idempotency-Key required",
            )
        })?;
    validate_key(key)?;
    let audited = rights(project, path).is_some();
    let durable = global(path);
    let marked = h
        .get("x-acclimate-durable-operation")
        .is_some_and(|v| v == "true");
    let retained = durable || (audited && marked);
    let mut hash = Sha256::new();
    hash.update(b"POST\0");
    hash.update(path.as_bytes());
    hash.update([0]);
    hash.update(body);
    let fingerprint = hash.finalize().to_vec();
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(lock(&a.principal, project, path, key))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    // An unmarked retry must also honor a retained result or closed operation.
    let recorded = if audited || durable {
        sqlx::query("SELECT path,status,fingerprint,response_status,response_body FROM operation_records WHERE principal_id=$1 AND project_id=$2 AND namespace=$3 AND key=$4").bind(&a.principal).bind(project).bind(namespace(path)).bind(key).fetch_optional(&mut *tx).await.map_err(db)?
    } else {
        None
    };
    if let Some(row) = recorded.as_ref()
        && row.get::<String, _>("status") == "closed"
    {
        return Err(err(
            StatusCode::CONFLICT,
            "operation_closed",
            "Operation was closed; review a new request",
        ));
    }
    let transient = if recorded.is_none() && !durable {
        sqlx::query("SELECT path,fingerprint,response_status,response_body FROM idempotency WHERE principal_id=$1 AND project_id=$2 AND method='POST' AND path=$3 AND key=$4 AND expires_at>now() FOR UPDATE").bind(&a.principal).bind(project).bind(path).bind(key).fetch_optional(&mut *tx).await.map_err(db)?
    } else {
        None
    };
    let replay = recorded.as_ref().or(transient.as_ref());
    if let Some(row) = replay {
        if row.get::<Vec<u8>, _>("fingerprint") != fingerprint
            || row.get::<String, _>("path") != path
        {
            return Err(err(
                StatusCode::CONFLICT,
                "idempotency_conflict",
                "Key was used with different request bytes",
            ));
        }
        // A marked retry can retain an earlier transient result without executing it again.
        if retained && recorded.is_none() {
            store_receipt(
                &mut tx,
                &a.principal,
                project,
                path,
                key,
                &fingerprint,
                (row.get("response_status"), row.get("response_body")),
            )
            .await?;
        }
    }
    let result = replay.map(response);
    sqlx::query("DELETE FROM idempotency WHERE principal_id=$1 AND project_id=$2 AND method='POST' AND path=$3 AND key=$4 AND expires_at<=now()").bind(&a.principal).bind(project).bind(path).bind(key).execute(&mut *tx).await.map_err(db)?;
    if require_admin {
        crate::auth::authorize_transaction(&mut tx, a, project, "admin").await?;
    }
    if let Some(response) = result {
        if retained {
            tx.commit().await.map_err(db)?;
        }
        return Ok(MutationStart::Replay(response));
    }
    Ok(MutationStart::Execute(MutationTx {
        tx,
        principal: a.principal.clone(),
        project: project.into(),
        path: path.into(),
        key: key.into(),
        fingerprint,
        retained,
        user_id: a.user_id,
        service_principal: a.service_principal.clone(),
    }))
}
async fn store_receipt(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    principal: &str,
    project: &str,
    path: &str,
    key: &str,
    fingerprint: &[u8],
    response: (i32, Vec<u8>),
) -> ApiResult<()> {
    let (status, bytes) = response;
    sqlx::query("INSERT INTO operation_records(principal_id,project_id,namespace,key,path,status,fingerprint,response_status,response_body) VALUES($1,$2,$3,$4,$5,'committed',$6,$7,$8) ON CONFLICT DO NOTHING").bind(principal).bind(project).bind(namespace(path)).bind(key).bind(path).bind(fingerprint).bind(status).bind(bytes).execute(&mut **tx).await.map_err(db)?;
    Ok(())
}
pub(crate) async fn finish_mutation(
    mut c: MutationTx<'_>,
    status: StatusCode,
    value: impl Serialize,
) -> ApiResult<Response> {
    let bytes = serde_json::to_vec(&value).map_err(crate::internal)?;
    if c.retained {
        store_receipt(
            &mut c.tx,
            &c.principal,
            &c.project,
            &c.path,
            &c.key,
            &c.fingerprint,
            (status.as_u16() as i32, bytes.clone()),
        )
        .await?;
    } else {
        sqlx::query("INSERT INTO idempotency(principal_id,project_id,method,path,key,fingerprint,response_status,response_body,expires_at) VALUES($1,$2,'POST',$3,$4,$5,$6,$7,now()+interval '24 hours')").bind(&c.principal).bind(&c.project).bind(&c.path).bind(&c.key).bind(&c.fingerprint).bind(status.as_u16() as i32).bind(&bytes).execute(&mut *c.tx).await.map_err(db)?;
    }
    write_audit(
        &mut c.tx,
        &c.project,
        c.user_id,
        &c.service_principal,
        &c.principal,
        &c.path,
        &c.key,
    )
    .await?;
    c.tx.commit().await.map_err(db)?;
    Ok((status, [(header::CONTENT_TYPE, "application/json")], bytes).into_response())
}

#[derive(Default, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct OperationScope {
    operation_path: Option<String>,
}
pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/workspaces/{project}/operations/{id}", get(operation))
        .route(
            "/v1/workspaces/{project}/operations/{id}/close",
            post(close),
        )
}
async fn operation(
    State(s): State<AppState>,
    Path((p, id)): Path<(String, String)>,
    Query(scope): Query<OperationScope>,
    h: RequestAuth,
) -> ApiResult<Json<Value>> {
    outcome(s, p, id, scope, h, false).await
}
async fn close(
    State(s): State<AppState>,
    Path((p, id)): Path<(String, String)>,
    h: RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let scope: OperationScope = crate::json_body(&h, &body)?;
    if h.get("idempotency-key").and_then(|v| v.to_str().ok()) != Some(id.as_str()) {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Close requires the target Idempotency-Key",
        ));
    }
    outcome(s, p, id, scope, h, true).await
}
async fn outcome(
    s: AppState,
    p: String,
    id: String,
    scope: OperationScope,
    h: RequestAuth,
    closing: bool,
) -> ApiResult<Json<Value>> {
    validate_key(&id)?;
    let requested_path = scope.operation_path.as_deref().unwrap_or("");
    let path = if requested_path.is_empty() {
        ""
    } else {
        operation_path(requested_path).ok_or_else(|| {
            err(
                StatusCode::BAD_REQUEST,
                "invalid_content",
                "Unsupported operation path",
            )
        })?
    };
    if !path.is_empty() && rights(&p, path).is_none() {
        return Err(err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Unsupported operation path",
        ));
    }
    // Parse an actor with action rights rather than imposing an extra read grant.
    let first = rights(&p, path)
        .and_then(|r| r.first().copied())
        .unwrap_or(if closing { "write" } else { "read" });
    let actor = if path.is_empty() {
        let mut found = None;
        for right in ["read", "write", "promote"] {
            match crate::auth::actor(&h, &s, &p, right) {
                Ok(actor) => {
                    found = Some(actor);
                    break;
                }
                Err(e) if e.0 == StatusCode::UNAUTHORIZED => return Err(e),
                Err(_) => {}
            }
        }
        found.ok_or_else(|| {
            err(
                StatusCode::FORBIDDEN,
                "denied",
                "Current authority does not allow operation recovery",
            )
        })?
    } else {
        crate::auth::actor(&h, &s, &p, first)?
    };
    let mut tx = s.db.begin().await.map_err(db)?;
    crate::auth::authorize_transaction(&mut tx, &actor, &p, &actor.required_right).await?;
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(lock(&actor.principal, &p, path, &id))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    let row=sqlx::query("SELECT path,status,fingerprint,response_status,response_body FROM operation_records WHERE principal_id=$1 AND project_id=$2 AND namespace=$3 AND key=$4").bind(&actor.principal).bind(&p).bind(namespace(path)).bind(&id).fetch_optional(&mut *tx).await.map_err(db)?;
    let transient = if row.is_none() && !path.is_empty() && !global(path) {
        sqlx::query("SELECT path,fingerprint,response_status,response_body FROM idempotency WHERE principal_id=$1 AND project_id=$2 AND method='POST' AND path=$3 AND key=$4 AND expires_at>now()").bind(&actor.principal).bind(&p).bind(path).bind(&id).fetch_optional(&mut *tx).await.map_err(db)?
    } else {
        None
    };
    let committed = row
        .as_ref()
        .filter(|r| r.get::<String, _>("status") == "committed")
        .or(transient.as_ref());
    let actual_path = committed
        .or(row.as_ref())
        .map(|r| r.get::<String, _>("path"))
        .unwrap_or_else(|| path.into());
    if !actual_path.is_empty() || closing || row.is_some() {
        authorize(&mut tx, &s, &actor, &h, &p, &actual_path).await?;
    }
    if closing
        && row.is_none()
        && let Some(receipt) = committed
    {
        store_receipt(
            &mut tx,
            &actor.principal,
            &p,
            &actual_path,
            &id,
            &receipt.get::<Vec<u8>, _>("fingerprint"),
            (receipt.get("response_status"), receipt.get("response_body")),
        )
        .await?;
    }
    let value = if let Some(row) = committed {
        json!({"status":"committed","operationId":id,"path":actual_path,"requestFingerprint":format!("sha256:{}",hex::encode(row.get::<Vec<u8>,_>("fingerprint"))),"result":serde_json::from_slice::<Value>(&row.get::<Vec<u8>,_>("response_body")).map_err(crate::internal)?})
    } else if closing || row.is_some() {
        if closing {
            sqlx::query("INSERT INTO operation_records(principal_id,project_id,namespace,key,path,status) VALUES($1,$2,$3,$4,$5,'closed') ON CONFLICT DO NOTHING").bind(&actor.principal).bind(&p).bind(namespace(path)).bind(&id).bind(path).execute(&mut *tx).await.map_err(db)?;
        }
        json!({"status":"closed","operationId":id})
    } else {
        json!({"status":"not_observed","operationId":id})
    };
    tx.commit().await.map_err(db)?;
    Ok(Json(value))
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn operation_project_names_have_one_grammar() {
        for project in [
            "",
            ".",
            "..",
            "has/slash",
            "has%2Fslash",
            "δ",
            &"p".repeat(129),
        ] {
            assert!(!crate::workspaces::valid_workspace_id(project));
        }
        assert!(crate::workspaces::valid_workspace_id(
            "existing_project-1.2"
        ));
    }
    #[test]
    fn operation_paths_are_canonical_workspace_routes() {
        let bundle = "11111111-1111-4111-8111-111111111111";
        for path in [
            format!("/v1/workspaces/p/bundles/{bundle}/channels/releases/releases"),
            "/v1/workspaces/p/bundle-setups".to_owned(),
        ] {
            assert_eq!(operation_path(&path), Some(path.as_str()));
        }
        assert_eq!(
            rights(
                "p",
                &format!("/v1/workspaces/p/bundles/{bundle}/channels/c/releases")
            ),
            Some(["promote"].as_slice())
        );
        for rejected in [
            "/v2/workspaces/p/bundle-setups",
            "v1/workspaces/p/bundle-setups",
            "/v1/workspaces",
            "/v1/workspaces/p",
            "/bundle-setups",
        ] {
            assert!(operation_path(rejected).is_none());
        }
        assert!(
            rights(
                "p",
                &format!("/v1/workspaces/p/bundles/{bundle}/channels/c/promotions")
            )
            .is_none()
        );
    }
    #[test]
    fn version_receipts_keep_authoring_uuid_syntax_and_route_namespace() {
        for bundle in [
            "abcdefab-1111-4111-8111-111111111111",
            "ABCDEFAB-1111-4111-8111-111111111111",
        ] {
            let route = format!("/v1/workspaces/p/bundles/{bundle}/versions");
            assert_eq!(rights("p", &route), Some(["write"].as_slice()));
            assert_eq!(namespace(&route), route);
            assert!(rights("other", &route).is_none());
        }
        assert!(rights("p", "/v1/workspaces/p/bundles/not-a-uuid/versions").is_none());
        assert!(
            rights(
                "p",
                "/v1/workspaces/p/bundles/abcdefab111141118111111111111111/versions"
            )
            .is_none()
        );
    }
    #[test]
    fn namespaces_and_action_rights_remain_compatible() {
        assert_eq!(
            lock("u", "p", "/v1/workspaces/p/bundle-setups", "k"),
            "content:u:p:k"
        );
        assert_eq!(
            rights("p", "/v1/workspaces/p/bundle-setups"),
            Some(["write", "promote"].as_slice())
        );
        assert!(rights("p", "/v1/workspaces/p/credentials").is_none());
        assert!(!global(
            "/v1/workspaces/p/bundles/11111111-1111-4111-8111-111111111111/channels/drafts/releases"
        ));
    }
    #[tokio::test]
    async fn outcome_returns_401_for_unauthenticated_and_403_for_wrong_workspace() {
        use std::sync::Arc;
        let state = AppState {
            db: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://127.0.0.1:1/unused")
                .unwrap(),
            grants: Arc::new(vec![crate::Grant {
                token: "other-token".into(),
                principal_id: "other".into(),
                project_id: "other-workspace".into(),
                rights: vec!["read".into()],
            }]),
            access: Arc::new(
                crate::AccessConfig::new(
                    "https://fixture.example".into(),
                    "fixture-login".into(),
                    "fixture-console".into(),
                    vec![crate::OperatorIdentity {
                        issuer: "https://fixture.example".into(),
                        subject: "operator".into(),
                    }],
                    &[],
                )
                .unwrap(),
            ),
            runtime: Arc::new(crate::RuntimeStatus::new()),
            optimizer: None,
            provider_key: None,
            provider_http_hosts: Arc::from(""),
        };
        let unauth = outcome(
            state.clone(),
            "p".into(),
            "op-1".into(),
            OperationScope::default(),
            RequestAuth::from_headers(HeaderMap::new()),
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(unauth.0, StatusCode::UNAUTHORIZED);

        let mut bad_token = HeaderMap::new();
        bad_token.insert(header::AUTHORIZATION, "Bearer unknown".parse().unwrap());
        let unauth = outcome(
            state.clone(),
            "p".into(),
            "op-1".into(),
            OperationScope::default(),
            RequestAuth::from_headers(bad_token),
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(unauth.0, StatusCode::UNAUTHORIZED);

        let mut wrong_ws = HeaderMap::new();
        wrong_ws.insert(header::AUTHORIZATION, "Bearer other-token".parse().unwrap());
        let denied = outcome(
            state,
            "p".into(),
            "op-1".into(),
            OperationScope::default(),
            RequestAuth::from_headers(wrong_ws),
            false,
        )
        .await
        .unwrap_err();
        assert_eq!(denied.0, StatusCode::FORBIDDEN);
    }
}
