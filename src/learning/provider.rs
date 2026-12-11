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
    let mut input: Provider = parse(&body(raw)?)?;
    for model in &mut input.allowed_models {
        *model = model.trim().to_owned();
    }
    let key = s.provider_key.as_deref().ok_or_else(|| {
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
        &s.provider_http_hosts,
    )
    .await
    .map_err(|e| {
        if e.kind() == std::io::ErrorKind::InvalidInput {
            return invalid(e.to_string());
        }
        // The store reports its database errors as `io::Error`.
        match e.downcast::<sqlx::Error>() {
            Ok(e) => db(e),
            Err(e) => crate::internal(e),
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
