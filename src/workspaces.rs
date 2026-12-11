use crate::extract::{Path, Query};
use crate::{ApiResult, AppState, auth, db, err};
use axum::{
    Json, Router,
    body::Bytes,
    extract::State,
    http::StatusCode,
    routing::{get, post, put},
};
use serde::Deserialize;
use serde_json::{Value, json};
use sqlx::Row;
use uuid::Uuid;

pub(crate) fn routes() -> Router<AppState> {
    Router::new()
        .route("/v1/workspaces/{project}/users/{user}", get(verified_user))
        .route("/v1/workspaces/{project}/memberships", get(memberships))
        .route("/v1/workspaces", get(projects).post(create_project))
        .route("/v1/workspaces/{project}/bundles", get(bundles))
        .route(
            "/v1/workspaces/{project}/bundles/{bundle}/channels",
            get(channels),
        )
        .route("/v1/auth/sessions", post(login))
        .route("/v1/auth/workspace-adoptions", post(adopt_workspace))
        .route("/v1/auth/session", get(session).delete(logout))
        .route(
            "/v1/workspaces/{project}/memberships/{user}",
            put(membership).delete(remove_membership),
        )
}
pub async fn backfill_projects(s: &AppState) -> Result<(), sqlx::Error> {
    for g in s.grants.iter() {
        sqlx::query("INSERT INTO projects(id,name) VALUES($1,$1) ON CONFLICT DO NOTHING")
            .bind(&g.project_id)
            .execute(&s.db)
            .await?;
    }
    Ok(())
}
fn invalid() -> crate::ApiErr {
    err(
        StatusCode::BAD_REQUEST,
        "invalid_content",
        "Invalid workspace request",
    )
}
/// The one workspace-ID grammar shared by workspace routes and operation keys.
pub(crate) fn valid_workspace_id(v: &str) -> bool {
    !v.is_empty()
        && !matches!(v, "." | "..")
        && v.len() <= 128
        && v.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}
fn id(v: &str) -> ApiResult<()> {
    if !valid_workspace_id(v) {
        return Err(invalid());
    }
    Ok(())
}
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct Page {
    cursor: Option<String>,
    limit: Option<i64>,
}
impl Page {
    fn bounds(&self) -> ApiResult<(String, i64)> {
        let cursor = self.cursor.as_deref().unwrap_or("");
        let raw = if cursor.is_empty() {
            String::new()
        } else {
            String::from_utf8(hex::decode(cursor).map_err(|_| invalid())?).map_err(|_| invalid())?
        };
        if raw.len() > 256 {
            return Err(invalid());
        }
        Ok((raw, self.limit.unwrap_or(50).clamp(1, 100)))
    }
    fn uuid_bounds(&self) -> ApiResult<(Option<Uuid>, i64)> {
        let (cursor, limit) = self.bounds()?;
        let cursor = (!cursor.is_empty())
            .then(|| Uuid::parse_str(&cursor).map_err(|_| invalid()))
            .transpose()?;
        Ok((cursor, limit))
    }
}
fn page(mut items: Vec<Value>, limit: i64, key: &str) -> Json<Value> {
    let next = if items.len() > limit as usize {
        items.truncate(limit as usize);
        items
            .last()
            .and_then(|v| v[key].as_str())
            .map(|v| hex::encode(v.as_bytes()))
    } else {
        None
    };
    Json(json!({"items":items,"nextCursor":next}))
}
fn machine(h: &auth::RequestAuth, s: &AppState) -> ApiResult<()> {
    let token = h.bearer();
    if token.is_some_and(|t| auth::secret_eq(t, s.access.console_token())) {
        h.browser_identity()?;
        return Ok(());
    }
    if h.contains_key("x-acclimate-session") {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "invalid_console_transport",
            "Dedicated console transport required",
        ));
    }
    if !s
        .grants
        .iter()
        .any(|g| token.is_some_and(|t| auth::secret_eq(&g.token, t)))
        && h.machine().is_none()
    {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Service credential required",
        ));
    }
    Ok(())
}
async fn projects(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Query(p): Query<Page>,
) -> ApiResult<Json<Value>> {
    machine(&h, &s)?;
    let (cursor, limit) = p.bounds()?;
    let mut tx = auth::session_read_transaction(&s, &h).await?;
    let rows = if h.contains_key("x-acclimate-session") {
        let browser = h.browser_identity()?;
        sqlx::query("SELECT p.id,p.name,m.role FROM projects p JOIN project_memberships m ON m.project_id=p.id WHERE m.user_id=$1 AND p.id>$2 ORDER BY p.id LIMIT $3 FOR SHARE OF m").bind(browser.user_id).bind(cursor).bind(limit+1).fetch_all(&mut *tx).await.map_err(db)?
    } else {
        let token = h.bearer().unwrap_or("");
        let machine = h
            .machine()
            .filter(|m| auth::rights_allow(&m.rights, "read"))
            .map(|m| m.project_id.as_str());
        let ids: Vec<&str> = s
            .grants
            .iter()
            .filter(|g| auth::secret_eq(&g.token, token) && auth::rights_allow(&g.rights, "read"))
            .map(|g| g.project_id.as_str())
            .chain(machine)
            .collect();
        sqlx::query("SELECT id,name,'operator'::text AS role FROM projects WHERE id=ANY($1) AND id>$2 ORDER BY id LIMIT $3").bind(ids).bind(cursor).bind(limit+1).fetch_all(&mut *tx).await.map_err(db)?
    };
    Ok(page(rows.iter().map(|r|json!({"id":r.get::<String,_>("id"),"name":r.get::<String,_>("name"),"role":r.get::<String,_>("role")})).collect(),limit,"id"))
}
async fn bundles(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path(project): Path<String>,
    Query(p): Query<Page>,
) -> ApiResult<Json<Value>> {
    id(&project)?;
    let mut tx = auth::read_transaction(&s, &h, &project).await?;
    let (cursor, limit) = p.uuid_bounds()?;
    let rows=sqlx::query("SELECT id,name,created_at,origin,source_label,compatibility_target FROM bundles WHERE project_id=$1 AND ($2::uuid IS NULL OR id>$2) ORDER BY id LIMIT $3").bind(&project).bind(cursor).bind(limit+1).fetch_all(&mut *tx).await.map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(page(rows.iter().map(|r|json!({"id":r.get::<Uuid,_>("id"),"name":r.get::<String,_>("name"),"workspaceId":project,"createdAt":r.get::<chrono::DateTime<chrono::Utc>,_>("created_at"),"origin":r.get::<String,_>("origin"),"sourceLabel":r.get::<Option<String>,_>("source_label"),"compatibilityTarget":r.get::<String,_>("compatibility_target")})).collect(),limit,"id"))
}
async fn channels(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path((project, bundle)): Path<(String, String)>,
    Query(p): Query<Page>,
) -> ApiResult<Json<Value>> {
    id(&project)?;
    let bundle = crate::path(&bundle)?;
    let mut tx = auth::read_transaction(&s, &h, &project).await?;
    let (cursor, limit) = p.bounds()?;
    let rows = sqlx::query(
        "SELECT name, revision, version_id FROM channels
         WHERE project_id=$1 AND bundle_id=$2 AND name>$3
         ORDER BY name LIMIT $4",
    )
    .bind(project)
    .bind(bundle)
    .bind(cursor)
    .bind(limit + 1)
    .fetch_all(&mut *tx)
    .await
    .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(page(rows.iter().map(|r|json!({"name":r.get::<String,_>("name"),"revision":r.get::<i64,_>("revision").to_string(),"versionId":r.get::<Uuid,_>("version_id")})).collect(),limit,"name"))
}
#[derive(Deserialize)]
struct Login {
    issuer: String,
    subject: String,
    #[serde(default, rename = "displayName")]
    display_name: Option<String>,
    #[serde(default)]
    email: Option<String>,
    #[serde(default, rename = "emailVerified")]
    email_verified: bool,
}
async fn login(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let v: Login = crate::json_body(&h, &body)?;
    if !h
        .bearer()
        .is_some_and(|t| auth::secret_eq(t, s.access.login_token()))
    {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Login credential required",
        ));
    }
    if v.issuer != s.access.oidc_issuer() || v.subject.trim().is_empty() || v.subject.len() > 512 {
        return Err(invalid());
    }
    let display_name = v
        .display_name
        .as_deref()
        .map(str::trim)
        .filter(|name| !name.is_empty() && name.chars().count() <= 200);
    let email = v.email.as_deref().and_then(crate::mail::normalize_email);
    if v.email_verified && email.is_none() {
        return Err(invalid());
    }
    let mut tx = s.db.begin().await.map_err(db)?;
    let user:Uuid=sqlx::query_scalar("INSERT INTO users(id,issuer,subject,display_name,email,email_verified) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT(issuer,subject) DO UPDATE SET display_name=EXCLUDED.display_name,email=EXCLUDED.email,email_verified=EXCLUDED.email_verified RETURNING id").bind(Uuid::new_v4()).bind(v.issuer).bind(v.subject).bind(display_name).bind(email).bind(v.email_verified).fetch_one(&mut *tx).await.map_err(db)?;
    // A fresh secret rotates the caller's previous session when supplied.
    if let Some(secret) = h.get("x-acclimate-session").and_then(|v| v.to_str().ok()) {
        sqlx::query("UPDATE browser_sessions SET revoked_at=now() WHERE secret_hash=$1")
            .bind(crate::digest(secret.as_bytes()))
            .execute(&mut *tx)
            .await
            .map_err(db)?;
    }
    let secret = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    let session = Uuid::new_v4();
    let expiry:chrono::DateTime<chrono::Utc>=sqlx::query_scalar("INSERT INTO browser_sessions(id,secret_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '8 hours') RETURNING expires_at").bind(session).bind(crate::digest(secret.as_bytes())).bind(user).fetch_one(&mut *tx).await.map_err(db)?;
    audit(&mut tx, "", user, "login", "/v1/auth/sessions").await?;
    tx.commit().await.map_err(db)?;
    Ok(Json(
        json!({"sessionId":session,"userId":user,"secret":secret,"expiresAt":expiry}),
    ))
}
async fn session(State(s): State<AppState>, h: auth::RequestAuth) -> ApiResult<Json<Value>> {
    machine(&h, &s)?;
    let browser = h.browser_identity()?;
    let mut tx = auth::session_read_transaction(&s, &h).await?;
    let row = sqlx::query("SELECT issuer,subject,display_name FROM users WHERE id=$1")
        .bind(browser.user_id)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
    let issuer = row.get::<String, _>("issuer");
    let subject = row.get::<String, _>("subject");
    Ok(Json(with_display_name(
        json!({
            "userId":browser.user_id,"sessionId":browser.session_id,"issuer":issuer,"subject":subject,
            "canCreateWorkspace":s.access.is_operator(&issuer, &subject)
        }),
        row.get("display_name"),
    )))
}

async fn logout(State(s): State<AppState>, h: auth::RequestAuth) -> ApiResult<StatusCode> {
    machine(&h, &s)?;
    let browser = h.browser_identity()?;
    let mut tx = s.db.begin().await.map_err(db)?;
    let revoked: Option<Uuid> = sqlx::query_scalar("UPDATE browser_sessions SET revoked_at=now() WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>now() RETURNING id")
        .bind(browser.session_id).bind(browser.user_id).fetch_optional(&mut *tx).await.map_err(db)?;
    if revoked.is_none() {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "invalid_session",
            "Invalid session",
        ));
    }
    audit(
        &mut tx,
        "",
        browser.user_id,
        "console",
        "/v1/auth/session/logout",
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}
#[derive(Deserialize)]
struct NewProject {
    id: String,
    name: String,
}
async fn create_project(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let v: NewProject = crate::json_body(&h, &body)?;
    machine(&h, &s)?;
    id(&v.id)?;
    let name = v.name.trim();
    if name.is_empty() || name.len() > 200 {
        return Err(invalid());
    }
    let browser = h.browser_identity()?;
    let mut tx = s.db.begin().await.map_err(db)?;
    require_operator(&s, &mut tx, browser.user_id, browser.session_id).await?;
    let inserted =
        sqlx::query("INSERT INTO projects(id,name) VALUES($1,$2) ON CONFLICT(id) DO NOTHING")
            .bind(&v.id)
            .bind(name)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
    if inserted.rows_affected() == 0 {
        return Err(err(
            StatusCode::CONFLICT,
            "workspace_exists",
            "Workspace ID is already registered",
        ));
    }
    sqlx::query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,'admin')")
        .bind(&v.id)
        .bind(browser.user_id)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    audit(&mut tx, &v.id, browser.user_id, "console", "/v1/workspaces").await?;
    tx.commit().await.map_err(db)?;
    Ok(Json(json!({"id":v.id,"name":name,"role":"admin"})))
}
#[derive(Deserialize)]
struct Membership {
    role: String,
}
async fn membership(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path((project, user)): Path<(String, String)>,
    body: Bytes,
) -> ApiResult<StatusCode> {
    let v: Membership = crate::json_body(&h, &body)?;
    if !matches!(v.role.as_str(), "viewer" | "editor" | "admin") {
        return Err(invalid());
    }
    change_membership(s, h, project, user, Some(v.role)).await
}
async fn remove_membership(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path((project, user)): Path<(String, String)>,
) -> ApiResult<StatusCode> {
    change_membership(s, h, project, user, None).await
}
async fn change_membership(
    s: AppState,
    h: auth::RequestAuth,
    project: String,
    user: String,
    role: Option<String>,
) -> ApiResult<StatusCode> {
    let policy = auth::Policy::BrowserAdmin {
        membership_lock: true,
        denied_message: "Browser admin required",
    };
    auth::authorize_request(&h, &s, &project, policy)?;
    let target = crate::path(&user)?;
    let (mut tx, a) = auth::open_transaction(&s, &h, &project, policy).await?;
    let previous = sqlx::query_scalar::<_, String>(
        "SELECT role FROM project_memberships WHERE project_id=$1 AND user_id=$2 FOR UPDATE",
    )
    .bind(&project)
    .bind(target)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    if previous.as_deref() == Some("admin") && role.as_deref() != Some("admin") {
        let admins: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM project_memberships WHERE project_id=$1 AND role='admin'",
        )
        .bind(&project)
        .fetch_one(&mut *tx)
        .await
        .map_err(db)?;
        if admins <= 1 {
            return Err(err(
                StatusCode::CONFLICT,
                "last_admin",
                "Add another administrator before removing or demoting the final administrator",
            ));
        }
    }
    if let Some(role) = role {
        sqlx::query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,$3) ON CONFLICT(project_id,user_id) DO UPDATE SET role=EXCLUDED.role").bind(&project).bind(target).bind(role).execute(&mut *tx).await.map_err(|e| {
            // The membership names a user who has never signed in.
            let unknown_user = e
                .as_database_error()
                .is_some_and(|e| e.constraint() == Some("project_memberships_user_id_fkey"));
            if unknown_user {
                err(StatusCode::NOT_FOUND, "not_found", "User not found")
            } else {
                db(e)
            }
        })?;
    } else {
        sqlx::query("DELETE FROM project_memberships WHERE project_id=$1 AND user_id=$2")
            .bind(&project)
            .bind(target)
            .execute(&mut *tx)
            .await
            .map_err(db)?;
    }
    audit(
        &mut tx,
        &project,
        a.user_id.unwrap(),
        &a.service_principal,
        &format!("/v1/workspaces/{project}/memberships/{target}"),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}

// `path` is the audited operation key: the canonical route
// (`/v1/workspaces/...`).
pub(crate) async fn audit(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    project: &str,
    user: Uuid,
    service: &str,
    path: &str,
) -> ApiResult<()> {
    crate::commands::write_audit(
        tx,
        project,
        Some(user),
        service,
        &format!("user:{user}"),
        path,
        &Uuid::new_v4().to_string(),
    )
    .await
}

async fn memberships(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path(project): Path<String>,
    Query(p): Query<Page>,
) -> ApiResult<Json<Value>> {
    id(&project)?;
    let policy = auth::Policy::BrowserAdmin {
        membership_lock: false,
        denied_message: "Browser admin required",
    };
    auth::authorize_request(&h, &s, &project, policy)?;
    let (cursor, limit) = p.uuid_bounds()?;
    let (mut tx, _) = auth::open_transaction(&s, &h, &project, policy).await?;
    let rows = sqlx::query("SELECT u.id,u.issuer,u.subject,u.display_name,m.role FROM project_memberships m JOIN users u ON u.id=m.user_id WHERE m.project_id=$1 AND ($2::uuid IS NULL OR m.user_id>$2) ORDER BY m.user_id LIMIT $3 FOR SHARE OF m")
        .bind(&project).bind(cursor).bind(limit+1).fetch_all(&mut *tx).await.map_err(db)?;
    let items = rows.iter().map(|r| with_display_name(json!({"id":r.get::<Uuid,_>("id"),"issuer":r.get::<String,_>("issuer"),"subject":r.get::<String,_>("subject"),"role":r.get::<String,_>("role")}),r.get("display_name"))).collect();
    tx.commit().await.map_err(db)?;
    Ok(page(items, limit, "id"))
}

async fn verified_user(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    Path((project, user)): Path<(String, String)>,
) -> ApiResult<Json<Value>> {
    let policy = auth::Policy::BrowserAdmin {
        membership_lock: false,
        denied_message: "Browser admin required",
    };
    auth::authorize_request(&h, &s, &project, policy)?;
    let user = crate::path(&user)?;
    let (mut tx, _) = auth::open_transaction(&s, &h, &project, policy).await?;
    let row = sqlx::query("SELECT u.issuer,u.subject,u.display_name,m.role FROM users u LEFT JOIN project_memberships m ON m.user_id=u.id AND m.project_id=$2 WHERE u.id=$1")
        .bind(user).bind(&project)
        .fetch_optional(&mut *tx)
        .await
        .map_err(db)?
        .ok_or_else(|| {
            err(
                StatusCode::NOT_FOUND,
                "not_found",
                "Verified user not found",
            )
        })?;
    let result = with_display_name(
        json!({"id":user,"issuer":row.get::<String,_>("issuer"),"subject":row.get::<String,_>("subject"),"role":row.get::<Option<String>,_>("role")}),
        row.get("display_name"),
    );
    tx.commit().await.map_err(db)?;
    Ok(Json(result))
}

/// A live browser session and exact configured operator pair are both rechecked
/// inside the caller's transaction. Operator capability never implies membership.
async fn require_operator(
    s: &AppState,
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    user: Uuid,
    session: Uuid,
) -> ApiResult<()> {
    let row = sqlx::query("SELECT u.issuer,u.subject FROM browser_sessions s JOIN users u ON u.id=s.user_id WHERE s.id=$1 AND s.user_id=$2 AND s.revoked_at IS NULL AND s.expires_at>now() FOR SHARE OF s")
        .bind(session).bind(user).fetch_optional(&mut **tx).await.map_err(db)?
        .ok_or_else(|| err(StatusCode::UNAUTHORIZED, "invalid_session", "Invalid session"))?;
    if !s.access.is_operator(
        &row.get::<String, _>("issuer"),
        &row.get::<String, _>("subject"),
    ) {
        return Err(err(
            StatusCode::FORBIDDEN,
            "denied",
            "Operator identity required",
        ));
    }
    Ok(())
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Adoption {
    #[serde(rename = "workspaceId")]
    project_id: String,
    reason: String,
}
async fn adopt_workspace(
    State(s): State<AppState>,
    h: auth::RequestAuth,
    body: Bytes,
) -> ApiResult<Json<Value>> {
    let v: Adoption = crate::json_body(&h, &body)?;
    machine(&h, &s)?;
    let browser = h.browser_identity()?;
    let (user, session) = (browser.user_id, browser.session_id);
    id(&v.project_id)?;
    if v.reason.trim().is_empty() || v.reason.len() > 2000 {
        return Err(invalid());
    }
    let mut tx = s.db.begin().await.map_err(db)?;
    // Same order as membership mutations: writer lock, live session, membership.
    sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
        .bind(format!("membership:{}", v.project_id))
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    require_operator(&s, &mut tx, user, session).await?;
    let exists: Option<String> =
        sqlx::query_scalar("SELECT id FROM projects WHERE id=$1 FOR SHARE")
            .bind(&v.project_id)
            .fetch_optional(&mut *tx)
            .await
            .map_err(db)?;
    if exists.is_none() {
        return Err(err(
            StatusCode::NOT_FOUND,
            "not_found",
            "Workspace not found",
        ));
    }
    let historical = sqlx::query(
        "SELECT user_id,reason,created_at FROM workspace_adoptions WHERE project_id=$1",
    )
    .bind(&v.project_id)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    let already_adopted = historical.is_some();
    let (reason, created_at) = if let Some(row) = historical {
        if row.get::<Uuid, _>("user_id") != user {
            return Err(err(
                StatusCode::CONFLICT,
                "already_adopted",
                "Workspace was adopted by another operator",
            ));
        }
        (
            row.get::<String, _>("reason"),
            row.get::<chrono::DateTime<chrono::Utc>, _>("created_at"),
        )
    } else {
        let count: i64 =
            sqlx::query_scalar("SELECT count(*) FROM project_memberships WHERE project_id=$1")
                .bind(&v.project_id)
                .fetch_one(&mut *tx)
                .await
                .map_err(db)?;
        if count != 0 {
            return Err(err(
                StatusCode::CONFLICT,
                "workspace_owned",
                "Workspace already has memberships",
            ));
        }
        let created_at = sqlx::query_scalar::<_, chrono::DateTime<chrono::Utc>>("INSERT INTO workspace_adoptions(project_id,user_id,reason) VALUES($1,$2,$3) RETURNING created_at")
            .bind(&v.project_id).bind(user).bind(&v.reason).fetch_one(&mut *tx).await.map_err(db)?;
        sqlx::query(
            "INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,'admin')",
        )
        .bind(&v.project_id)
        .bind(user)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
        audit(
            &mut tx,
            &v.project_id,
            user,
            "console",
            "/v1/auth/workspace-adoptions",
        )
        .await?;
        (v.reason, created_at)
    };
    let current_role: Option<String> = sqlx::query_scalar(
        "SELECT role FROM project_memberships WHERE project_id=$1 AND user_id=$2",
    )
    .bind(&v.project_id)
    .bind(user)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    tx.commit().await.map_err(db)?;
    Ok(Json(
        json!({ "workspaceId":v.project_id, "userId":user, "reason":reason, "createdAt":created_at, "alreadyAdopted":already_adopted, "currentRole":current_role }),
    ))
}

// Names are optional display metadata, never an authorization identity.
fn with_display_name(mut identity: Value, name: Option<String>) -> Value {
    if let Some(name) = name {
        identity["displayName"] = json!(name);
    }
    identity
}
