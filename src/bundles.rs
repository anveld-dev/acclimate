use crate::BundlePayload;
use std::collections::HashSet;

pub fn validate_payload(p: &BundlePayload) -> Result<(), String> {
    if p.schema_version != 1 || p.files.is_empty() || p.files.len() > 128 {
        return Err("Invalid payload schema or file count".into());
    }
    let mut paths = HashSet::new();
    let mut total = 0usize;
    for f in &p.files {
        let path = &f.path;
        if path.len() > 240
            || path.is_empty()
            || !path.is_ascii()
            || path.split('/').any(|seg| {
                seg.is_empty()
                    || seg == "."
                    || seg == ".."
                    || !seg
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b"._-".contains(&b))
                    || {
                        let stem = seg.split('.').next().unwrap_or(seg).to_ascii_uppercase();
                        matches!(stem.as_str(), "CON" | "PRN" | "AUX" | "NUL")
                            || ["COM", "LPT"].iter().any(|p| {
                                stem.strip_prefix(p)
                                    .and_then(|x| x.parse::<u8>().ok())
                                    .is_some_and(|x| (1..=9).contains(&x))
                            })
                    }
            })
        {
            return Err("Unsafe payload path".into());
        }
        if !matches!(f.kind.as_str(), "instruction" | "skill" | "memory") {
            return Err("Unsupported file kind".into());
        }
        if f.text.len() > 262144 {
            return Err("File text exceeds 256KiB".into());
        }
        // PostgreSQL stores NUL in neither `text` nor `jsonb`, where evaluation reads the files.
        if f.text.contains('\0') {
            return Err("File text contains a NUL character".into());
        }
        total += f.text.len();
        let lower = path.to_ascii_lowercase();
        if !paths.insert(lower) {
            return Err("Duplicate or case-colliding path".into());
        }
    }
    for a in &paths {
        if paths
            .iter()
            .any(|b| b.len() > a.len() && b.starts_with(&format!("{a}/")))
        {
            return Err("File and directory path collision".into());
        }
    }
    if total > 1_048_576 {
        return Err("Payload exceeds 1MiB".into());
    }
    Ok(())
}

use crate::extract::Path;
use crate::{
    ApiResult, AppState, Bundle, CreateVersionRequest, PromoteRequest, VersionMetadata, db, err,
    path,
};
use axum::{
    Json,
    body::Bytes,
    extract::State,
    http::{HeaderValue, StatusCode, header},
    response::Response,
};
use chrono::{DateTime, Utc};
use serde::Deserialize;
use sqlx::{Postgres, Row, Transaction};
use uuid::Uuid;
pub(crate) async fn create_bundle(
    State(s): State<AppState>,
    Path(project): Path<String>,
    h: crate::auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Response> {
    let a = crate::auth::actor(&h, &s, &project, "write")?;
    #[derive(Deserialize)]
    #[serde(rename_all = "camelCase", deny_unknown_fields)]
    struct NewBundle {
        name: String,
        #[serde(default = "crate::compatibility::default_target")]
        compatibility_target: String,
    }
    let req = serde_json::from_slice::<NewBundle>(&body).map_err(|_| {
        crate::err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Expected {name}",
        )
    })?;
    let name = req.name;
    if !crate::compatibility::valid_target(&req.compatibility_target) {
        return Err(crate::err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Unknown compatibility target",
        ));
    }
    if name.trim().is_empty() || name.len() > 240 {
        return Err(crate::err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Invalid name",
        ));
    }
    // Operation key: the canonical route, see commands::operation_path.
    let route = format!("/v1/workspaces/{project}/bundles");
    let mut command =
        match crate::commands::begin_mutation(&s, &a, &project, &route, &h, &body).await? {
            crate::commands::MutationStart::Execute(command) => command,
            crate::commands::MutationStart::Replay(response) => return Ok(response),
        };
    sqlx::query("INSERT INTO projects(id,name) VALUES($1,$1) ON CONFLICT(id) DO NOTHING")
        .bind(&project)
        .execute(&mut *command.tx)
        .await
        .map_err(db)?;
    let id = Uuid::new_v4();
    let row = sqlx::query(
        "INSERT INTO bundles(id,project_id,name,compatibility_target) VALUES($1,$2,$3,$4) RETURNING created_at,origin,source_label",
    )
    .bind(id)
    .bind(&project)
    .bind(name.trim())
    .bind(&req.compatibility_target)
    .fetch_one(&mut *command.tx)
    .await
    .map_err(db)?;
    let x = Bundle {
        id: id.to_string(),
        name: name.trim().into(),
        compatibility_target: req.compatibility_target,
        project_id: project,
        created_at: row.get::<DateTime<Utc>, _>("created_at").to_rfc3339(),
        origin: row.get("origin"),
        source_label: row.get("source_label"),
    };
    crate::commands::finish_mutation(command, StatusCode::CREATED, &x).await
}
pub(crate) async fn create_version(
    State(s): State<AppState>,
    Path((project, bundle)): Path<(String, String)>,
    h: crate::auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Response> {
    let a = crate::auth::actor(&h, &s, &project, "write")?;
    let bid = crate::path(&bundle)?;
    let req: CreateVersionRequest = serde_json::from_slice(&body).map_err(|_| {
        crate::err(
            StatusCode::BAD_REQUEST,
            "invalid_content",
            "Malformed request",
        )
    })?;
    validate_payload(&req.payload)
        .map_err(|e| crate::err(StatusCode::BAD_REQUEST, "invalid_content", e))?;
    let payload = crate::encode_payload(&req.payload)?;
    // Operation key: the canonical route, see commands::operation_path.
    let route = format!("/v1/workspaces/{project}/bundles/{bundle}/versions");
    let mut command =
        match crate::commands::begin_mutation(&s, &a, &project, &route, &h, &body).await? {
            crate::commands::MutationStart::Execute(command) => command,
            crate::commands::MutationStart::Replay(response) => return Ok(response),
        };
    let id = Uuid::new_v4();
    let par = req.parent_version_id.as_deref().map(path).transpose()?;
    let row=sqlx::query("INSERT INTO versions(id,project_id,bundle_id,parent_version_id,digest,payload,created_by) SELECT $1,$2,$3,$4,$5,$6,$7 WHERE EXISTS(SELECT 1 FROM bundles WHERE project_id=$2 AND id=$3) AND ($4::uuid IS NULL OR EXISTS(SELECT 1 FROM versions WHERE project_id=$2 AND bundle_id=$3 AND id=$4)) RETURNING id,bundle_id,parent_version_id,digest,created_at").bind(id).bind(&project).bind(bid).bind(par).bind(crate::digest(&payload)).bind(payload).bind(&a.principal).fetch_optional(&mut *command.tx).await.map_err(db)?.ok_or_else(||crate::err(StatusCode::NOT_FOUND,"not_found","Bundle or parent not found"))?;
    crate::commands::finish_mutation(command, StatusCode::CREATED, crate::store::meta(&row)).await
}
pub(crate) async fn get_version(
    State(s): State<AppState>,
    Path((p, b, v)): Path<(String, String, String)>,
    h: crate::auth::RequestAuth,
) -> ApiResult<Json<VersionMetadata>> {
    let mut tx =
        crate::integrations::content_transaction(&s, &h, &p, &b, None, Some(crate::path(&v)?))
            .await?;
    let r = crate::store::version_row(&mut tx, &p, crate::path(&b)?, crate::path(&v)?).await?;
    Ok(Json(crate::store::meta(&r)))
}
pub(crate) async fn get_payload(
    State(s): State<AppState>,
    Path((p, b, v)): Path<(String, String, String)>,
    h: crate::auth::RequestAuth,
) -> ApiResult<Response> {
    let mut tx =
        crate::integrations::content_transaction(&s, &h, &p, &b, None, Some(crate::path(&v)?))
            .await?;
    let r =
        sqlx::query("SELECT payload FROM versions WHERE project_id=$1 AND bundle_id=$2 AND id=$3")
            .bind(p)
            .bind(crate::path(&b)?)
            .bind(crate::path(&v)?)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?
            .ok_or_else(|| crate::err(StatusCode::NOT_FOUND, "not_found", "Version not found"))?;
    let mut resp = Response::new(axum::body::Body::from(r.get::<Vec<u8>, _>("payload")));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/json"),
    );
    Ok(resp)
}

fn invalid() -> crate::ApiErr {
    err(
        StatusCode::BAD_REQUEST,
        "invalid_content",
        "Invalid content request",
    )
}
async fn snapshot(
    tx: &mut Transaction<'_, Postgres>,
    p: &str,
    b: Uuid,
    parent: Option<Uuid>,
    bytes: Vec<u8>,
    actor: &str,
) -> ApiResult<VersionMetadata> {
    let r=sqlx::query("INSERT INTO versions(id,project_id,bundle_id,parent_version_id,digest,payload,created_by) VALUES($1,$2,$3,$4,$5,$6,$7) RETURNING id,bundle_id,parent_version_id,digest,created_at").bind(Uuid::new_v4()).bind(p).bind(b).bind(parent).bind(crate::digest(&bytes)).bind(bytes).bind(actor).fetch_one(&mut **tx).await.map_err(db)?;
    Ok(crate::store::meta(&r))
}
#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Setup {
    name: String,
    #[serde(default = "crate::compatibility::default_target")]
    compatibility_target: String,
    origin: String,
    source_label: Option<String>,
    channel: String,
    payload: BundlePayload,
    reason: String,
}
fn source_label(s: Option<String>) -> ApiResult<Option<String>> {
    s.map(|s| {
        let s = s.trim();
        if s.is_empty()
            || s.len() > 480
            || s.chars().count() > 120
            || s.chars().any(char::is_control)
            || s.starts_with('/')
            || s.starts_with('\\')
            || s.contains(':')
            || s.as_bytes().get(1) == Some(&b':')
        {
            return Err(invalid());
        }
        Ok(s.to_string())
    })
    .transpose()
}
pub(crate) async fn create_setup(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: crate::auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Response> {
    let a = crate::auth::actor(&h, &s, &p, "write")?;
    crate::auth::actor(&h, &s, &p, "promote")?;
    let req: Setup = serde_json::from_slice(&body).map_err(|_| invalid())?;
    // Operation key: the canonical route, see commands::operation_path.
    let route = format!("/v1/workspaces/{p}/bundle-setups");
    let mut cmd = match crate::commands::begin_mutation(&s, &a, &p, &route, &h, &body).await? {
        crate::commands::MutationStart::Execute(command) => command,
        crate::commands::MutationStart::Replay(response) => return Ok(response),
    };
    if !crate::compatibility::valid_target(&req.compatibility_target)
        || req.name.trim().is_empty()
        || req.name.len() > 240
        || !matches!(req.origin.as_str(), "created" | "example" | "imported")
        || !crate::channels::valid_channel(&req.channel)
    {
        return Err(invalid());
    }
    let source = source_label(req.source_label)?;
    validate_payload(&req.payload)
        .map_err(|e| err(StatusCode::BAD_REQUEST, "invalid_content", e))?;
    let bytes = crate::encode_payload(&req.payload)?;
    sqlx::query("INSERT INTO projects(id,name) VALUES($1,$1) ON CONFLICT(id) DO NOTHING")
        .bind(&p)
        .execute(&mut *cmd.tx)
        .await
        .map_err(db)?;
    let b = Uuid::new_v4();
    let row=sqlx::query("INSERT INTO bundles(id,project_id,name,origin,source_label,compatibility_target) VALUES($1,$2,$3,$4,$5,$6) RETURNING created_at").bind(b).bind(&p).bind(req.name.trim()).bind(&req.origin).bind(&source).bind(&req.compatibility_target).fetch_one(&mut *cmd.tx).await.map_err(db)?;
    let v = snapshot(&mut cmd.tx, &p, b, None, bytes, &a.principal).await?;
    let promotion = crate::channels::promote_in_tx(
        &mut cmd.tx,
        &p,
        b,
        &req.channel,
        &a.principal,
        PromoteRequest {
            version_id: v.id.clone(),
            expected_revision: "0".into(),
            unevaluated_reason: req.reason,
        },
    )
    .await?;
    let out = serde_json::json!({"bundle":{"id":b.to_string(),"workspaceId":p,"name":req.name.trim(),"origin":req.origin,"sourceLabel":source,"compatibilityTarget":req.compatibility_target,"createdAt":row.get::<DateTime<Utc>,_>("created_at").to_rfc3339()},"version":v,"resolution":{"channel":req.channel,"revision":"1","version":v},"promotion":promotion});
    crate::commands::finish_mutation(cmd, StatusCode::CREATED, out).await
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn payload_rejects_nul_in_file_text() {
        let payload = |text: &str| BundlePayload {
            schema_version: 1,
            files: vec![crate::BundleFile {
                path: "guide.md".into(),
                kind: "instruction".into(),
                text: text.into(),
            }],
        };
        assert_eq!(validate_payload(&payload("a\tb\nc")), Ok(()));
        assert_eq!(
            validate_payload(&payload("a\0b")),
            Err("File text contains a NUL character".into())
        );
    }
    #[test]
    fn labels_reject_paths_urls_controls_and_excess_bytes() {
        for s in [
            "/private/data",
            "C:\\data",
            "https://host/path",
            "bad\nlabel",
        ] {
            assert!(source_label(Some(s.into())).is_err());
        }
        assert!(source_label(Some("a".repeat(121))).is_err());
        assert_eq!(
            source_label(Some("  Selected files  ".into())).unwrap(),
            Some("Selected files".into())
        );
    }
}
