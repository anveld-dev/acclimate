use crate::{ApiResult, AppState, Grant, err};
use std::collections::{HashMap, HashSet};

pub(crate) const RIGHTS: [&str; 3] = ["read", "write", "promote"];

pub(crate) fn rights_allow(rights: &[String], right: &str) -> bool {
    rights.iter().any(|granted| granted == right)
}

#[allow(deprecated)]
pub(crate) fn secret_eq(a: &str, b: &str) -> bool {
    ring::constant_time::verify_slices_are_equal(a.as_bytes(), b.as_bytes()).is_ok()
}

/// Validate static grants before accepting requests. Errors never contain grant values.
pub fn validate_grants(grants: &[Grant]) -> Result<(), &'static str> {
    let mut principals = HashMap::new();
    let mut pairs = HashSet::new();
    for grant in grants {
        if grant.token.is_empty()
            || grant.principal_id.trim().is_empty()
            || grant.project_id.trim().is_empty()
        {
            return Err("grant token, principal and workspace must be nonempty");
        }
        if !crate::workspaces::valid_workspace_id(&grant.project_id) {
            return Err("grant workspace must be a valid workspace ID");
        }
        if grant.principal_id.trim().contains(':') {
            return Err("grant principal must not use a reserved namespace");
        }
        if let Some(previous) = principals.insert(&grant.token, &grant.principal_id)
            && previous != &grant.principal_id
        {
            return Err("a token cannot identify multiple principals");
        }
        if !pairs.insert((&grant.token, &grant.project_id)) {
            return Err("duplicate token and workspace grant");
        }
        let mut rights = HashSet::new();
        for right in &grant.rights {
            if right == "evaluate" {
                return Err("the evaluate grant right was removed; outcome reporters need write");
            }
            if !RIGHTS.contains(&right.as_str()) {
                return Err("unknown grant right");
            }
            if !rights.insert(right) {
                return Err("duplicate grant right");
            }
        }
    }
    Ok(())
}

use axum::http::{HeaderMap, StatusCode, header};
use std::ops::Deref;

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) struct BrowserIdentity {
    pub(crate) user_id: uuid::Uuid,
    pub(crate) session_id: uuid::Uuid,
}

#[derive(Clone, Default)]
pub(crate) struct VerifiedIdentity {
    pub(crate) browser: Option<BrowserIdentity>,
    pub(crate) workspace_role: Option<String>,
    pub(crate) machine: Option<crate::machine_tokens::Trusted>,
}

/// Verified request identity populated by `session_context`, paired with raw HTTP
/// headers for non-identity fields (`Idempotency-Key`, `If-None-Match`, etc.).
#[derive(Clone)]
pub(crate) struct RequestAuth {
    headers: HeaderMap,
    verified: VerifiedIdentity,
}

impl Deref for RequestAuth {
    type Target = HeaderMap;

    fn deref(&self) -> &Self::Target {
        &self.headers
    }
}

impl RequestAuth {
    #[cfg(test)]
    pub(crate) fn from_headers(headers: HeaderMap) -> Self {
        Self {
            headers,
            verified: VerifiedIdentity::default(),
        }
    }

    pub(crate) fn bearer(&self) -> Option<&str> {
        self.headers
            .get(header::AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.strip_prefix("Bearer "))
    }

    pub(crate) fn browser_identity(&self) -> ApiResult<BrowserIdentity> {
        self.verified.browser.ok_or_else(|| {
            err(
                StatusCode::UNAUTHORIZED,
                "unauthenticated",
                "Browser session required",
            )
        })
    }

    pub(crate) fn machine(&self) -> Option<&crate::machine_tokens::Trusted> {
        self.verified.machine.as_ref()
    }
}

impl<S> axum::extract::FromRequestParts<S> for RequestAuth
where
    S: Send + Sync,
{
    type Rejection = std::convert::Infallible;

    async fn from_request_parts(
        parts: &mut axum::http::request::Parts,
        _state: &S,
    ) -> Result<Self, Self::Rejection> {
        let verified = parts
            .extensions
            .get::<VerifiedIdentity>()
            .cloned()
            .unwrap_or_default();
        Ok(Self {
            headers: parts.headers.clone(),
            verified,
        })
    }
}

#[derive(Clone, Copy)]
pub(crate) enum Policy {
    /// Standard workspace right (`read`, `write`, `promote`) for browser or machine actors.
    WorkspaceRight(&'static str),
    /// Browser workspace administrator only (never machine tokens or static grants).
    /// When `membership_lock` is true, acquires the workspace membership advisory lock
    /// before checking the transaction-scoped `admin` membership.
    BrowserAdmin {
        membership_lock: bool,
        denied_message: &'static str,
    },
    /// Connection administration: browser `admin`, or non-browser caller with `write` + `promote`.
    WorkspaceAdminOrMachineWritePromote,
    /// Learning loop access: browser `promote` maps to `admin` inside the transaction.
    LearningAccess(&'static str),
}

#[derive(Clone)]
pub(crate) struct Actor {
    pub(crate) principal: String,
    pub(crate) service_principal: String,
    pub(crate) user_id: Option<uuid::Uuid>,
    pub(crate) session_id: Option<uuid::Uuid>,
    pub(crate) required_right: String,
    /// Set for workspace-issued machine tokens; transactions recheck it is still active.
    pub(crate) machine_token: Option<uuid::Uuid>,
}
pub(crate) fn actor(h: &RequestAuth, s: &AppState, project: &str, right: &str) -> ApiResult<Actor> {
    let raw = h.bearer().ok_or_else(|| {
        err(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Bearer token required",
        )
    })?;
    if secret_eq(s.access.console_token(), raw) {
        let browser = h.browser_identity()?;
        let role = h.verified.workspace_role.as_deref();
        if !match right {
            "read" => role.is_some(),
            "admin" => role == Some("admin"),
            _ => matches!(role, Some("editor" | "admin")),
        } {
            return Err(err(
                StatusCode::FORBIDDEN,
                "denied",
                "Current membership does not allow this operation",
            ));
        }
        return Ok(Actor {
            principal: format!("user:{}", browser.user_id),
            service_principal: "console".into(),
            user_id: Some(browser.user_id),
            session_id: Some(browser.session_id),
            required_right: right.into(),
            machine_token: None,
        });
    }
    if let Some(machine) = h.machine() {
        if machine.project_id != project {
            return Err(err(
                StatusCode::FORBIDDEN,
                "denied",
                "No grant for workspace",
            ));
        }
        if !rights_allow(&machine.rights, right) {
            return Err(err(
                StatusCode::FORBIDDEN,
                "denied",
                "Required right is missing",
            ));
        }
        if h.contains_key("x-acclimate-session") {
            return Err(err(
                StatusCode::UNAUTHORIZED,
                "invalid_console_transport",
                "Browser requests require dedicated console transport",
            ));
        }
        return Ok(Actor {
            principal: machine.principal_id.clone(),
            service_principal: machine.principal_id.clone(),
            user_id: None,
            session_id: None,
            required_right: right.into(),
            machine_token: Some(machine.id),
        });
    }
    if !s.grants.iter().any(|g| secret_eq(&g.token, raw)) {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Unknown bearer token",
        ));
    }
    let g = s
        .grants
        .iter()
        .find(|g| secret_eq(&g.token, raw) && g.project_id == project)
        .ok_or_else(|| err(StatusCode::FORBIDDEN, "denied", "No grant for workspace"))?;
    if !rights_allow(&g.rights, right) {
        return Err(err(
            StatusCode::FORBIDDEN,
            "denied",
            "Required right is missing",
        ));
    }
    if h.contains_key("x-acclimate-session") {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "invalid_console_transport",
            "Browser requests require dedicated console transport",
        ));
    }
    Ok(Actor {
        principal: g.principal_id.clone(),
        service_principal: g.principal_id.clone(),
        user_id: None,
        session_id: None,
        required_right: right.into(),
        machine_token: None,
    })
}

pub(crate) fn authorize_request(
    h: &RequestAuth,
    s: &AppState,
    project: &str,
    policy: Policy,
) -> ApiResult<Actor> {
    match policy {
        Policy::WorkspaceRight(right) | Policy::LearningAccess(right) => {
            actor(h, s, project, right)
        }
        Policy::BrowserAdmin { denied_message, .. } => {
            let a = actor(h, s, project, "read")?;
            if a.user_id.is_none() {
                return Err(err(StatusCode::FORBIDDEN, "denied", denied_message));
            }
            Ok(a)
        }
        Policy::WorkspaceAdminOrMachineWritePromote => {
            let a = actor(h, s, project, "write")?;
            if a.user_id.is_none() {
                actor(h, s, project, "promote")?;
            }
            Ok(a)
        }
    }
}

pub(crate) async fn open_transaction<'a>(
    s: &'a AppState,
    h: &RequestAuth,
    project: &str,
    policy: Policy,
) -> ApiResult<(sqlx::Transaction<'a, sqlx::Postgres>, Actor)> {
    let a = authorize_request(h, s, project, policy)?;
    let mut tx = s.db.begin().await.map_err(crate::db)?;
    let tx_right = match policy {
        Policy::WorkspaceRight(right) => right,
        Policy::BrowserAdmin {
            membership_lock, ..
        } => {
            if membership_lock {
                // Serialize membership writers before caller/target locks to avoid crossed-admin cycles.
                sqlx::query("SELECT pg_advisory_xact_lock(hashtextextended($1,0))")
                    .bind(format!("membership:{project}"))
                    .execute(&mut *tx)
                    .await
                    .map_err(crate::db)?;
            }
            "admin"
        }
        Policy::WorkspaceAdminOrMachineWritePromote => "admin",
        Policy::LearningAccess(right) => {
            if right == "promote" && a.user_id.is_some() {
                "admin"
            } else {
                right
            }
        }
    };
    authorize_transaction(&mut tx, &a, project, tx_right).await?;
    Ok((tx, a))
}

fn hex_digit(b: u8) -> Option<u8> {
    match b {
        b'0'..=b'9' => Some(b - b'0'),
        b'a'..=b'f' => Some(b - b'a' + 10),
        b'A'..=b'F' => Some(b - b'A' + 10),
        _ => None,
    }
}

fn decode_path_segment(segment: &str) -> Option<String> {
    let bytes = segment.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'%'
            && i + 2 < bytes.len()
            && let (Some(hi), Some(lo)) = (hex_digit(bytes[i + 1]), hex_digit(bytes[i + 2]))
        {
            out.push((hi << 4) | lo);
            i += 3;
            continue;
        }
        out.push(bytes[i]);
        i += 1;
    }
    String::from_utf8(out)
        .ok()
        .filter(|decoded| !decoded.is_empty())
}

pub(crate) async fn session_context(
    axum::extract::State(s): axum::extract::State<AppState>,
    mut request: axum::extract::Request,
    next: axum::middleware::Next,
) -> axum::response::Response {
    use axum::response::IntoResponse;
    use sqlx::Row;
    request.extensions_mut().remove::<VerifiedIdentity>();
    request.headers_mut().remove("x-acclimate-trusted-role");
    request.headers_mut().remove("x-acclimate-trusted-user");
    request.headers_mut().remove("x-acclimate-trusted-session");
    request.headers_mut().remove("x-acclimate-trusted-machine");
    let mut verified = VerifiedIdentity::default();
    let login =
        request.uri().path() == "/v1/auth/sessions" && request.method() == axum::http::Method::POST;
    let bearer = request
        .headers()
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .map(str::to_owned);
    let console = bearer
        .as_deref()
        .is_some_and(|token| secret_eq(token, s.access.console_token()));
    let login_authority = login
        && bearer
            .as_deref()
            .is_some_and(|token| secret_eq(token, s.access.login_token()));
    let has_session = request.headers().contains_key("x-acclimate-session");
    // Never interpret a session until its transport class is authenticated. Login
    // alone may carry an opaque previous-session rotation hint.
    if !login_authority
        && (has_session || request.uri().path().starts_with("/v1/auth/"))
        && !console
    {
        return err(
            StatusCode::UNAUTHORIZED,
            "invalid_console_transport",
            "Dedicated console transport required",
        )
        .into_response();
    }
    if !login && console && !has_session {
        return err(
            StatusCode::UNAUTHORIZED,
            "invalid_session",
            "Browser session required",
        )
        .into_response();
    }
    if let Some(secret) = request
        .headers()
        .get("x-acclimate-session")
        .filter(|_| !login)
    {
        let Ok(secret) = secret.to_str() else {
            return err(
                StatusCode::UNAUTHORIZED,
                "invalid_session",
                "Invalid session",
            )
            .into_response();
        };
        let row = sqlx::query("SELECT id,user_id FROM browser_sessions WHERE secret_hash=$1 AND revoked_at IS NULL AND expires_at>now()")
            .bind(crate::digest(secret.as_bytes())).fetch_optional(&s.db).await;
        match row {
            Ok(Some(row)) => {
                verified.browser = Some(BrowserIdentity {
                    user_id: row.get("user_id"),
                    session_id: row.get("id"),
                });
            }
            Ok(None) => {
                return err(
                    StatusCode::UNAUTHORIZED,
                    "invalid_session",
                    "Invalid or expired session",
                )
                .into_response();
            }
            Err(e) => return crate::db(e).into_response(),
        }
    }
    // Workspace-issued machine tokens are resolved here so synchronous actor
    // checks see them; every transaction rechecks that the token is still active.
    if !console
        && !login_authority
        && let Some(token) = bearer
            .as_deref()
            .filter(|token| crate::machine_tokens::is_machine_token(token))
        && !s.grants.iter().any(|g| secret_eq(&g.token, token))
    {
        match crate::machine_tokens::resolve(&s, token).await {
            Ok(Some(machine)) => {
                verified.machine = Some(machine);
            }
            Ok(None) => {
                return err(
                    StatusCode::UNAUTHORIZED,
                    "unauthenticated",
                    "Unknown, expired or revoked bearer token",
                )
                .into_response();
            }
            Err(e) => return e.into_response(),
        }
    }
    // Resolve a role for synchronous actor checks. Each handler owns its single
    // authorization + data transaction; never retain a second pool connection here.
    if let Some(browser) = verified.browser {
        let parts: Vec<_> = request.uri().path().split('/').collect();
        if parts.len() >= 4
            && parts[1] == "v1"
            && parts[2] == "workspaces"
            && let Some(project) = decode_path_segment(parts[3])
        {
            let role: Option<String> = match sqlx::query_scalar(
                "SELECT role FROM project_memberships WHERE project_id=$1 AND user_id=$2",
            )
            .bind(&project)
            .bind(browser.user_id)
            .fetch_optional(&s.db)
            .await
            {
                Ok(role) => role,
                Err(e) => return crate::db(e).into_response(),
            };
            let Some(role) = role else {
                return err(StatusCode::FORBIDDEN, "denied", "No workspace membership")
                    .into_response();
            };
            verified.workspace_role = Some(role);
        }
    }
    request.extensions_mut().insert(verified);
    let mut response = next.run(request).await;
    response
        .headers_mut()
        .insert(header::CACHE_CONTROL, "private, no-store".parse().unwrap());
    response
}

async fn verify_machine_token(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    token: uuid::Uuid,
    project: &str,
) -> ApiResult<()> {
    // Shares the row lock that revocation takes, so a revoked token cannot
    // complete an operation that started after revocation committed.
    let active: Option<uuid::Uuid> = sqlx::query_scalar(
        "SELECT id FROM machine_tokens WHERE id=$1 AND project_id=$2 AND revoked_at IS NULL AND expires_at>now() FOR SHARE",
    )
    .bind(token)
    .bind(project)
    .fetch_optional(&mut **tx)
    .await
    .map_err(crate::db)?;
    if active.is_none() {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "unauthenticated",
            "Unknown, expired or revoked bearer token",
        ));
    }
    Ok(())
}

pub(crate) async fn authorize_transaction(
    tx: &mut sqlx::Transaction<'_, sqlx::Postgres>,
    a: &Actor,
    project: &str,
    right: &str,
) -> ApiResult<()> {
    use sqlx::Row;
    if let Some(token) = a.machine_token {
        return verify_machine_token(tx, token, project).await;
    }
    let (Some(user), Some(session)) = (a.user_id, a.session_id) else {
        return Ok(());
    };
    let valid: Option<uuid::Uuid> = sqlx::query_scalar("SELECT id FROM browser_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>now() FOR SHARE")
        .bind(session).bind(user).fetch_optional(&mut **tx).await.map_err(crate::db)?;
    if valid.is_none() {
        return Err(err(
            StatusCode::UNAUTHORIZED,
            "invalid_session",
            "Invalid or expired session",
        ));
    }
    let row = sqlx::query(
        "SELECT role FROM project_memberships WHERE project_id=$1 AND user_id=$2 FOR SHARE",
    )
    .bind(project)
    .bind(user)
    .fetch_optional(&mut **tx)
    .await
    .map_err(crate::db)?;
    let allowed = row.is_some_and(|r| {
        let role: String = r.get("role");
        match right {
            "read" => true,
            "admin" => role == "admin",
            _ => role == "editor" || role == "admin",
        }
    });
    if !allowed {
        return Err(err(
            StatusCode::FORBIDDEN,
            "denied",
            "Current membership does not allow this operation",
        ));
    }
    Ok(())
}

pub(crate) async fn read_transaction<'a>(
    s: &'a AppState,
    h: &RequestAuth,
    project: &str,
) -> ApiResult<sqlx::Transaction<'a, sqlx::Postgres>> {
    Ok(
        open_transaction(s, h, project, Policy::WorkspaceRight("read"))
            .await?
            .0,
    )
}
pub(crate) async fn session_read_transaction<'a>(
    s: &'a AppState,
    h: &RequestAuth,
) -> ApiResult<sqlx::Transaction<'a, sqlx::Postgres>> {
    let mut tx = s.db.begin().await.map_err(crate::db)?;
    if let Some(browser) = h.verified.browser {
        let valid: Option<uuid::Uuid> = sqlx::query_scalar(
            "SELECT id FROM browser_sessions WHERE id=$1 AND user_id=$2 AND revoked_at IS NULL AND expires_at>now() FOR SHARE",
        )
        .bind(browser.session_id)
        .bind(browser.user_id)
        .fetch_optional(&mut *tx)
        .await
        .map_err(crate::db)?;
        if valid.is_none() {
            return Err(err(
                StatusCode::UNAUTHORIZED,
                "invalid_session",
                "Invalid session",
            ));
        }
    }
    if let Some(machine) = h.machine() {
        verify_machine_token(&mut tx, machine.id, &machine.project_id).await?;
    }
    Ok(tx)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::Grant;
    use std::sync::Arc;
    #[tokio::test]
    async fn one_principal_can_have_distinct_project_grants() {
        let state = AppState {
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
            optimizer: None,
            provider_key: None,
            provider_http_hosts: Arc::from(""),
            runtime: Arc::new(crate::RuntimeStatus::new()),
            db: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://localhost/unused")
                .unwrap(),
            grants: Arc::new(vec![
                Grant {
                    token: "fixture-token".into(),
                    principal_id: "app".into(),
                    project_id: "a".into(),
                    rights: vec!["read".into()],
                },
                Grant {
                    token: "fixture-token".into(),
                    principal_id: "app".into(),
                    project_id: "b".into(),
                    rights: vec!["read".into(), "write".into()],
                },
            ]),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer fixture-token".parse().unwrap(),
        );
        let auth = RequestAuth::from_headers(headers);
        assert!(actor(&auth, &state, "b", "write").is_ok());
        assert!(actor(&auth, &state, "a", "write").is_err());
        assert!(actor(&auth, &state, "missing", "read").is_err());
    }

    #[tokio::test]
    async fn spoofed_trusted_headers_never_establish_identity() {
        let state = AppState {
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
            optimizer: None,
            provider_key: None,
            provider_http_hosts: Arc::from(""),
            runtime: Arc::new(crate::RuntimeStatus::new()),
            db: sqlx::postgres::PgPoolOptions::new()
                .connect_lazy("postgres://localhost/unused")
                .unwrap(),
            grants: Arc::new(vec![]),
        };
        let mut headers = HeaderMap::new();
        headers.insert(
            header::AUTHORIZATION,
            "Bearer fixture-console".parse().unwrap(),
        );
        headers.insert(
            "x-acclimate-trusted-user",
            uuid::Uuid::new_v4().to_string().parse().unwrap(),
        );
        headers.insert(
            "x-acclimate-trusted-session",
            uuid::Uuid::new_v4().to_string().parse().unwrap(),
        );
        headers.insert("x-acclimate-trusted-role", "admin".parse().unwrap());
        headers.insert(
            "x-acclimate-trusted-machine",
            r#"{"id":"00000000-0000-0000-0000-000000000000","project_id":"a","principal_id":"machine:spoof","rights":["read","write","promote"]}"#
                .parse()
                .unwrap(),
        );
        let auth = RequestAuth::from_headers(headers);
        assert!(auth.browser_identity().is_err());
        assert!(auth.machine().is_none());
        assert!(actor(&auth, &state, "a", "admin").is_err());
    }

    #[test]
    fn secret_eq_and_path_segment_decoding() {
        assert!(secret_eq("abc", "abc"));
        assert!(!secret_eq("abc", "abd"));
        assert!(!secret_eq("abc", "ab"));
        assert_eq!(
            decode_path_segment("my%2Dworkspace").as_deref(),
            Some("my-workspace")
        );
        assert_eq!(decode_path_segment(""), None);
        assert_eq!(decode_path_segment("%FF"), None);
    }
}

#[cfg(test)]
mod validation_tests {
    use super::*;

    fn grant(token: &str, principal: &str, project: &str, rights: &[&str]) -> Grant {
        Grant {
            token: token.into(),
            principal_id: principal.into(),
            project_id: project.into(),
            rights: rights.iter().map(|s| (*s).into()).collect(),
        }
    }

    #[test]
    fn rejects_ambiguous_and_invalid_grants_without_exposing_values() {
        let cases = [
            vec![
                grant("secret", "a", "p", &["read"]),
                grant("secret", "b", "q", &["read"]),
            ],
            vec![
                grant("secret", "a", "p", &["read"]),
                grant("secret", "a", "p", &["write"]),
            ],
            vec![grant("secret", "a", "p", &["read", "read"])],
            vec![grant("secret", "a", "p", &["admin"])],
            vec![grant("", "a", "p", &["read"])],
            vec![grant("secret", "a", ".", &["read"])],
            vec![grant("secret", "a", "..", &["read"])],
            vec![grant("secret", "a", "a/b", &["read"])],
            vec![grant(
                "secret",
                "service:connected-learning",
                "p",
                &["read"],
            )],
            vec![grant("secret", "user:spoof", "p", &["read"])],
            vec![grant("secret", "future:reserved", "p", &["read"])],
        ];
        for grants in cases {
            let error = validate_grants(&grants).unwrap_err();
            assert!(!error.contains("secret"));
        }
        assert!(
            validate_grants(&[
                grant("secret", "a", "p", &["read"]),
                grant("secret", "a", "q", &["write"])
            ])
            .is_ok()
        );
    }
}
