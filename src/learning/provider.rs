use super::*;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Provider {
    base_url: String,
    allowed_models: Vec<String>,
    api_key: Option<String>,
}

pub(super) async fn provider(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: auth::RequestAuth,
) -> Reply {
    let mut tx = auth::read_transaction(&s, &h, &p).await?;
    let row: Option<(String, Vec<String>, Value)> = sqlx::query_as(
        "SELECT base_url,allowed_models,verification FROM workspace_model_providers WHERE project_id=$1",
    )
    .bind(&p)
    .fetch_optional(&mut *tx)
    .await
    .map_err(db)?;
    Ok(Json(match row {
        Some((url, models, verification)) => {
            json!({"baseUrl":url,"allowedModels":models,"hasKey":true,"verification":verification})
        }
        None => {
            json!({"baseUrl":null,"allowedModels":[],"hasKey":false,"verification":{"status":"pending","checkedAt":null,"models":[]}})
        }
    }))
}

pub(super) async fn set_provider(
    State(s): State<AppState>,
    Path(p): Path<String>,
    h: auth::RequestAuth,
    raw: Body,
) -> Reply {
    let (mut tx, a) = actor_tx(&s, &h, &p, "promote").await?;
    if a.user_id.is_none() {
        return Err(denied());
    }
    let input: Provider = parse(&body(raw)?)?;
    let key = std::env::var("ACCLIMATE_PROVIDER_ENCRYPTION_KEY")
        .ok()
        .and_then(|k| crate::executor::ProviderKey::from_hex(&k).ok())
        .ok_or_else(|| {
            err(
                StatusCode::SERVICE_UNAVAILABLE,
                "provider-unavailable",
                "Provider encryption unavailable",
            )
        })?;
    key.store_in(
        &mut tx,
        &p,
        &input.base_url,
        &input.allowed_models,
        input.api_key.as_deref(),
    )
    .await
    .map_err(|e| {
        if e.kind() == std::io::ErrorKind::InvalidInput {
            invalid(e.to_string())
        } else {
            db(e)
        }
    })?;
    commands::audit_mutation(
        &mut tx,
        &a,
        &p,
        &format!("/v1/workspaces/{p}/model-provider"),
        &Uuid::new_v4().to_string(),
    )
    .await?;
    tx.commit().await.map_err(db)?;
    let verification = json!({"status":"pending","checkedAt":null,"models":[]});
    Ok(Json(
        json!({"baseUrl":input.base_url,"allowedModels":input.allowed_models,"hasKey":true,"verification":verification}),
    ))
}

pub(super) async fn usage(
    State(s): State<AppState>,
    Path((p, b)): Path<(String, String)>,
    h: auth::RequestAuth,
) -> Reply {
    let b = path(&b)?;
    let mut tx = auth::read_transaction(&s, &h, &p).await?;
    require_loop(&mut tx, &p, b, false).await?;
    let items: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('day',day,'rounds',rounds,'rollouts',rollouts,'optimizerTokens',optimizer_tokens,'taskTokens',task_tokens,'judgeTokens',judge_tokens) FROM learning_usage WHERE (project_id,bundle_id)=($1,$2) ORDER BY day DESC")
        .bind(p)
        .bind(b)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Json(json!({"items":items})))
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Rollback {
    round_id: Uuid,
    note: Option<String>,
}

/// Manual operator rollback: distinct authorization, durable idempotency, and alert clearing from
/// automatic held-out regression revert.
pub(super) async fn rollback(
    State(s): State<AppState>,
    Path((p, b)): Path<(String, String)>,
    h: auth::RequestAuth,
    raw: Body,
) -> Reply {
    let b = path(&b)?;
    let (mut tx, a) = actor_tx(&s, &h, &p, "promote").await?;
    let row = require_loop(&mut tx, &p, b, true).await?;
    let request = body(raw)?;
    let input: Rollback = parse(&request)?;
    let command = DurableCommand::optional(&h, &p, b, "rollback", &a.principal, request)?;
    if let Some(cmd) = &command
        && let Some(receipt) = cmd
            .replay(&mut tx, || conflict("Idempotency key already used"))
            .await?
    {
        return Ok(Json(receipt));
    }
    round::restore(
        &mut tx,
        &row,
        input.round_id,
        &a.principal,
        input.note.as_deref(),
        false,
    )
    .await?;
    sqlx::query("UPDATE learning_loops SET alert=NULL WHERE (project_id,bundle_id)=($1,$2)")
        .bind(&p)
        .bind(b)
        .execute(&mut *tx)
        .await
        .map_err(db)?;
    let row = require_loop(&mut tx, &p, b, false).await?;
    let result = loop_document(&mut tx, row, s.optimizer.is_some()).await?;
    audit(
        &mut tx,
        &a,
        &p,
        b,
        "/rollback",
        h.get("idempotency-key").and_then(|v| v.to_str().ok()),
    )
    .await?;
    DurableCommand::finish_optional(command, tx, result).await
}

pub(super) async fn blocked(
    State(s): State<AppState>,
    Path((p, b)): Path<(String, String)>,
    h: auth::RequestAuth,
) -> Reply {
    let b = path(&b)?;
    let mut tx = auth::read_transaction(&s, &h, &p).await?;
    require_loop(&mut tx, &p, b, false).await?;
    // The round is the latest one before the block that adopted a version with this payload.
    let rows: Vec<Value> = sqlx::query_scalar("SELECT jsonb_build_object('digest',b.digest,'removedBy',b.removed_by,'note',b.note,'createdAt',b.created_at,'roundId',r.id,'roundNumber',r.number)
        FROM learning_blocked_versions b LEFT JOIN LATERAL (SELECT r.id,r.number FROM learning_rounds r JOIN versions v ON v.id=r.adopted_version_id
            WHERE (r.project_id,r.bundle_id)=(b.project_id,b.bundle_id) AND v.digest=b.digest AND r.created_at<=b.created_at ORDER BY r.number DESC LIMIT 1) r ON true
        WHERE (b.project_id,b.bundle_id)=($1,$2) ORDER BY b.created_at DESC,b.digest")
        .bind(p)
        .bind(b)
        .fetch_all(&mut *tx)
        .await
        .map_err(db)?;
    Ok(Json(json!(rows)))
}

pub(super) async fn unblock(
    State(s): State<AppState>,
    Path((p, b, digest)): Path<(String, String, String)>,
    h: auth::RequestAuth,
) -> ApiResult<StatusCode> {
    let b = path(&b)?;
    let (mut tx, a) = actor_tx(&s, &h, &p, "promote").await?;
    require_loop(&mut tx, &p, b, true).await?;
    let removed = sqlx::query(
        "DELETE FROM learning_blocked_versions WHERE (project_id,bundle_id,digest)=($1,$2,$3)",
    )
    .bind(&p)
    .bind(b)
    .bind(&digest)
    .execute(&mut *tx)
    .await
    .map_err(db)?;
    if removed.rows_affected() == 0 {
        return Err(missing("Blocked version not found"));
    }
    audit(
        &mut tx,
        &a,
        &p,
        b,
        &format!("/blocked-versions/{digest}"),
        None,
    )
    .await?;
    tx.commit().await.map_err(db)?;
    Ok(StatusCode::NO_CONTENT)
}
