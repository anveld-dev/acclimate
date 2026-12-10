use crate::digest;
use acclimate_executor_protocol::MAX_ATTEMPTS;
use chrono::{DateTime, Utc};
use serde_json::{Value, json};
use sqlx::PgPool;
use uuid::Uuid;

pub(super) fn secret() -> String {
    format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple())
}

pub async fn create_credential(pool: &PgPool) -> Result<(Uuid, String), sqlx::Error> {
    let token = secret();
    let id =
        sqlx::query_scalar("INSERT INTO executor_credentials(token_hash) VALUES($1) RETURNING id")
            .bind(digest(token.as_bytes()))
            .fetch_one(pool)
            .await?;
    Ok((id, token))
}

type CredentialRow = (
    Uuid,
    DateTime<Utc>,
    Option<DateTime<Utc>>,
    Option<Value>,
    Option<DateTime<Utc>>,
);

/// Every executor credential, oldest first, without its token or token hash.
pub async fn list_credentials(pool: &PgPool) -> Result<Vec<Value>, sqlx::Error> {
    let rows: Vec<CredentialRow> = sqlx::query_as(
        "SELECT id,created_at,last_seen_at,runtime,revoked_at FROM executor_credentials ORDER BY created_at,id",
    )
    .fetch_all(pool)
    .await?;
    Ok(rows
        .into_iter()
        .map(|(id, created, seen, runtime, revoked)| {
            credential_summary(id, created, seen, runtime, revoked)
        })
        .collect())
}

fn credential_summary(
    id: Uuid,
    created: DateTime<Utc>,
    seen: Option<DateTime<Utc>>,
    runtime: Option<Value>,
    revoked: Option<DateTime<Utc>>,
) -> Value {
    json!({
        "id": id,
        "createdAt": created,
        "lastSeenAt": seen,
        "runtime": runtime,
        "revoked": revoked.is_some(),
        "revokedAt": revoked,
    })
}

pub async fn revoke_credential(pool: &PgPool, id: Uuid) -> Result<(), sqlx::Error> {
    let mut tx = pool.begin().await?;
    sqlx::query_scalar::<_, Uuid>("UPDATE executor_credentials SET revoked_at=coalesce(revoked_at,now()) WHERE id=$1 RETURNING id")
        .bind(id)
        .fetch_one(&mut *tx).await?;
    sqlx::query(&format!("UPDATE learning_rollouts SET status=CASE WHEN attempts={MAX_ATTEMPTS} THEN 'failed' ELSE 'queued' END,error_code=CASE WHEN attempts={MAX_ATTEMPTS} THEN 'executor' END,lease_token_hash=NULL WHERE lease_owner=$1 AND status IN ('running','grading')")).bind(id).execute(&mut *tx).await?;
    sqlx::query("UPDATE workspace_model_providers SET probe_expires=now(),probe_token=NULL WHERE probe_owner=$1").bind(id).execute(&mut *tx).await?;
    tx.commit().await
}

#[cfg(test)]
mod tests {
    use super::credential_summary;
    use serde_json::json;

    #[test]
    fn credential_summary_names_the_credential_without_its_secret() {
        let id = uuid::Uuid::nil();
        let created = "2026-01-02T03:04:05Z".parse().unwrap();
        let fresh = credential_summary(id, created, None, None, None);
        assert_eq!(
            fresh,
            json!({"id":id,"createdAt":"2026-01-02T03:04:05Z","lastSeenAt":null,"runtime":null,"revoked":false,"revokedAt":null})
        );
        let runtime = json!({"build":"b","harnesses":{"chat":"1"},"sandboxRuntime":"runsc","runnerImage":"sha256:1"});
        let seen = "2026-01-03T00:00:00Z".parse().unwrap();
        let used = credential_summary(id, created, Some(seen), Some(runtime.clone()), Some(seen));
        assert_eq!(used["runtime"], runtime);
        assert_eq!(used["lastSeenAt"], "2026-01-03T00:00:00Z");
        assert_eq!(used["revoked"], true);
        assert_eq!(used["revokedAt"], "2026-01-03T00:00:00Z");
        let mut fields: Vec<_> = used.as_object().unwrap().keys().cloned().collect();
        fields.sort();
        assert_eq!(
            fields,
            [
                "createdAt",
                "id",
                "lastSeenAt",
                "revoked",
                "revokedAt",
                "runtime"
            ]
        );
    }
}
