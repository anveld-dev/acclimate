use crate::{ApiErr, ApiResult, auth::Actor, db};
use axum::{Json, http::HeaderMap};
use serde_json::Value;
use sqlx::{Postgres, Transaction};

pub(crate) async fn audit_mutation(
    tx: &mut Transaction<'_, Postgres>,
    actor: &Actor,
    project: &str,
    path: &str,
    key: &str,
) -> ApiResult<()> {
    write_audit(
        tx,
        project,
        actor.user_id,
        &actor.service_principal,
        &actor.principal,
        path,
        key,
    )
    .await
}

pub(crate) async fn write_audit(
    tx: &mut Transaction<'_, Postgres>,
    project: &str,
    user: Option<uuid::Uuid>,
    service: &str,
    principal: &str,
    path: &str,
    key: &str,
) -> ApiResult<()> {
    sqlx::query("INSERT INTO mutation_audit(project_id,actor_user_id,service_principal,principal_id,path,operation_key) VALUES($1,$2,$3,$4,$5,$6)")
        .bind(project).bind(user).bind(service).bind(principal).bind(path).bind(key)
        .execute(&mut **tx).await.map_err(db)?;
    Ok(())
}

/// A durable domain command. Callers hold the domain lock and use the same
/// transaction for the mutation and receipt, including when adopting old data.
pub(crate) struct DurableCommand {
    project: String,
    scope: String,
    principal: String,
    key: String,
    request: Value,
}

#[derive(sqlx::FromRow)]
struct DurableReceipt {
    request: Value,
    response: Value,
}

impl DurableCommand {
    pub(crate) fn new(
        project: &str,
        scope_id: uuid::Uuid,
        operation: &str,
        principal: &str,
        key: impl ToString,
        request: Value,
    ) -> Self {
        Self {
            project: project.into(),
            scope: format!("learning/{scope_id}/{operation}"),
            principal: principal.into(),
            key: key.to_string(),
            request,
        }
    }

    pub(crate) fn optional(
        headers: &HeaderMap,
        project: &str,
        scope_id: uuid::Uuid,
        operation: &str,
        principal: &str,
        request: Value,
    ) -> ApiResult<Option<Self>> {
        headers
            .get("idempotency-key")
            .map(|header| {
                let key = super::validate_ascii_key(
                    header.to_str().unwrap_or(""),
                    256,
                    "Invalid idempotency key",
                )?;
                Ok(Self::new(
                    project, scope_id, operation, principal, key, request,
                ))
            })
            .transpose()
    }

    pub(crate) async fn finish_optional(
        command: Option<Self>,
        tx: Transaction<'_, Postgres>,
        response: Value,
    ) -> ApiResult<Json<Value>> {
        if let Some(command) = command {
            return command.finish(tx, response).await;
        }
        tx.commit().await.map_err(db)?;
        Ok(Json(response))
    }

    pub(crate) async fn replay(
        &self,
        tx: &mut Transaction<'_, Postgres>,
        conflict: impl FnOnce() -> ApiErr,
    ) -> ApiResult<Option<Value>> {
        let stored: Option<DurableReceipt> = sqlx::query_as(
            "SELECT request,response FROM durable_commands
             WHERE (project_id,scope,principal_id,key)=($1,$2,$3,$4)",
        )
        .bind(&self.project)
        .bind(&self.scope)
        .bind(&self.principal)
        .bind(&self.key)
        .fetch_optional(&mut **tx)
        .await
        .map_err(db)?;
        let Some(stored) = stored else {
            return Ok(None);
        };
        if stored.request == self.request {
            Ok(Some(stored.response))
        } else {
            Err(conflict())
        }
    }

    pub(crate) async fn finish(
        self,
        mut tx: Transaction<'_, Postgres>,
        response: Value,
    ) -> ApiResult<Json<Value>> {
        self.record(&mut tx, &response).await?;
        tx.commit().await.map_err(db)?;
        Ok(Json(response))
    }

    pub(crate) async fn record(
        self,
        tx: &mut Transaction<'_, Postgres>,
        response: &Value,
    ) -> ApiResult<()> {
        sqlx::query(
            "INSERT INTO durable_commands(project_id,scope,principal_id,key,request,response)
             VALUES ($1,$2,$3,$4,$5,$6)",
        )
        .bind(self.project)
        .bind(self.scope)
        .bind(self.principal)
        .bind(self.key)
        .bind(self.request)
        .bind(response)
        .execute(&mut **tx)
        .await
        .map_err(db)?;
        Ok(())
    }
}
