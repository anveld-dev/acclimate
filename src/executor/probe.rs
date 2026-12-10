use super::*;
use acclimate_executor_protocol::{
    HEARTBEAT_SECONDS, Job, LEASE_TTL_SECONDS, LeaseResponse, MAX_ATTEMPTS, ProbeModelResult,
    Provider,
};

pub(super) async fn claim(
    tx: &mut Tx<'_>,
    owner: Uuid,
    key: Option<&ProviderKey>,
) -> ApiResult<Option<LeaseResponse>> {
    loop {
        let row=sqlx::query("SELECT project_id,base_url,encrypted_key,allowed_models,probe_attempts FROM workspace_model_providers WHERE verification->>'status'='pending' AND (probe_expires IS NULL OR probe_expires<=now()) ORDER BY project_id LIMIT 1 FOR UPDATE SKIP LOCKED").fetch_optional(&mut **tx).await.map_err(db)?;
        let Some(row) = row else { return Ok(None) };
        let project: String = row.get("project_id");
        let endpoint: String = row.get("base_url");
        let models: Vec<String> = row.get("allowed_models");
        let secret_key = key.and_then(|k| {
            k.open(
                &project,
                &endpoint,
                &mut row.get::<Vec<u8>, _>("encrypted_key"),
            )
        });
        if secret_key.is_none() {
            unusable_key(&project, key.is_some());
        }
        let secret_key = match (
            secret_key,
            row.get::<i16, _>("probe_attempts") < MAX_ATTEMPTS,
        ) {
            (Some(secret_key), true) => secret_key,
            (maybe_key, _) => {
                let message = if maybe_key.is_none() {
                    "Provider key unavailable"
                } else {
                    "Probe timed out"
                };
                let results: Vec<_> = models
                    .iter()
                    .map(|m| ProbeModelResult {
                        model: m.clone(),
                        ok: false,
                        usage: false,
                        message: Some(message.into()),
                    })
                    .collect();
                sqlx::query("UPDATE workspace_model_providers SET verification=jsonb_build_object('status','failed','checkedAt',now(),'models',$2::jsonb),probe_token=NULL WHERE project_id=$1").bind(project).bind(json!(results)).execute(&mut **tx).await.map_err(db)?;
                continue;
            }
        };
        let id = Uuid::new_v4();
        let bearer = secret();
        let expires: DateTime<Utc> = sqlx::query_scalar(&format!(
            "UPDATE workspace_model_providers SET probe_id=$2,probe_token=$3,probe_owner=$4,probe_expires=now()+interval '{LEASE_TTL_SECONDS} seconds',probe_attempts=probe_attempts+1 WHERE project_id=$1 RETURNING probe_expires"
        ))
        .bind(&project)
        .bind(id)
        .bind(digest(bearer.as_bytes()))
        .bind(owner)
        .fetch_one(&mut **tx)
        .await
        .map_err(db)?;
        audit(tx, &project, owner, id, "/internal/executor/leases").await?;
        return Ok(Some(LeaseResponse {
            lease_id: id,
            lease_token: bearer,
            expires_at: Some(expires.to_rfc3339_opts(chrono::SecondsFormat::AutoSi, true)),
            heartbeat_seconds: HEARTBEAT_SECONDS,
            rollout_id: None,
            provider: Provider {
                base_url: endpoint,
                api_key: secret_key,
            },
            limits: None,
            job: Job::Probe { models },
        }));
    }
}

pub(super) async fn finish(
    tx: &mut Tx<'_>,
    id: Uuid,
    hash: &str,
    models: Vec<ProbeModelResult>,
) -> ApiResult<()> {
    let (project,owner,allowed):(String,Uuid,Vec<String>)=sqlx::query_as("SELECT project_id,probe_owner,allowed_models FROM workspace_model_providers WHERE probe_id=$1 AND probe_token=$2 AND probe_expires>now() AND EXISTS(SELECT FROM executor_credentials WHERE id=probe_owner AND revoked_at IS NULL) FOR UPDATE").bind(id).bind(hash).fetch_optional(&mut **tx).await.map_err(db)?.ok_or_else(conflict)?;
    if models.len() != allowed.len()
        || !allowed.iter().all(|m| models.iter().any(|r| &r.model == m))
    {
        return Err(invalid());
    }
    let status = if models.iter().all(|r| r.ok && r.usage) {
        "verified"
    } else {
        "failed"
    };
    sqlx::query("UPDATE workspace_model_providers SET verification=jsonb_build_object('status',$2::text,'models',$3::jsonb,'checkedAt',now()),probe_token=NULL WHERE project_id=$1").bind(&project).bind(status).bind(json!(models)).execute(&mut **tx).await.map_err(db)?;
    audit(tx, &project, owner, id, "/internal/executor/leases/result").await
}
