mod common;
#[path = "learning_loop/executor.rs"]
mod executor_tests;
#[path = "learning_loop/failure_feedback.rs"]
mod failure_feedback;
#[path = "learning_loop/guardrails.rs"]
mod guardrails;
#[path = "learning_loop/held_out_monitor.rs"]
mod held_out_monitor;
#[path = "learning_loop/imports.rs"]
mod imports;
#[path = "learning_loop/lifecycle.rs"]
mod lifecycle;
#[path = "learning_loop/operations.rs"]
mod operations;
#[path = "learning_loop/replay_and_claims.rs"]
mod replay_and_claims;
#[path = "learning_loop/selection.rs"]
mod selection;
#[path = "learning_loop/settings.rs"]
mod settings;
#[path = "learning_loop/support.rs"]
mod support;
#[path = "learning_loop/task_review.rs"]
mod task_review;

use acclimate_service::{
    AppState, Grant, RuntimeStatus, WorkerTimings, learning_worker_with_timings, router,
};
use axum::{
    body::{Body, to_bytes},
    http::{Request, StatusCode},
};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tokio::task::JoinHandle;
use tower::ServiceExt;
use uuid::Uuid;

const DIGEST: &str = "sha256:0067f5c5211d303528a731b3b2e4c169935dd62b40e8444c671204605a53557b";
const HELD_OUT: &str = "sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

const FAST_WORKER: WorkerTimings = WorkerTimings {
    tick: Duration::from_millis(25),
    sweep: Duration::from_millis(250),
    retention: Duration::from_secs(300),
    drain: Duration::from_secs(5),
    error_backoff: Duration::from_millis(100),
};

struct Fixture {
    state: AppState,
    app: axum::Router,
    project: String,
    bundle: Uuid,
    version: Uuid,
    token: String,
    worker: Option<JoinHandle<()>>,
}

impl Drop for Fixture {
    fn drop(&mut self) {
        if let Some(worker) = self.worker.take() {
            worker.abort();
        }
    }
}

impl Fixture {
    async fn new() -> Self {
        use sqlx::{Connection, postgres::PgConnectOptions};
        let options: PgConnectOptions = common::database_url().parse().unwrap();
        let schema = format!("learning_fixture_{}", Uuid::new_v4().simple());
        let mut connection = sqlx::PgConnection::connect_with(&options).await.unwrap();
        sqlx::query(&format!("CREATE SCHEMA {schema}"))
            .execute(&mut connection)
            .await
            .unwrap();
        connection.close().await.unwrap();
        let db = sqlx::postgres::PgPoolOptions::new()
            .max_connections(4)
            .connect_with(options.options([("search_path", &schema)]))
            .await
            .unwrap();
        sqlx::migrate!("./migrations").run(&db).await.unwrap();
        let project = format!("loop-{}", Uuid::new_v4());
        sqlx::query("INSERT INTO projects(id,name) VALUES($1,$1)")
            .bind(&project)
            .execute(&db)
            .await
            .unwrap();
        let state = AppState {
            db,
            grants: Arc::new(
                [
                    ("admin", &["promote", "read"][..]),
                    ("app", &["read", "write", "promote"][..]),
                    ("other", &["read"][..]),
                    ("reader", &["read"][..]),
                    ("writer", &["read", "write"][..]),
                ]
                .into_iter()
                .map(|(principal, rights)| Grant {
                    token: principal.into(),
                    principal_id: principal.into(),
                    project_id: project.clone(),
                    rights: rights.iter().map(|right| (*right).into()).collect(),
                })
                .collect(),
            ),
            access: common::access(),
            runtime: Arc::new(RuntimeStatus::new()),
            optimizer: Some(Arc::new(support::NoChangeModel("fixture"))),
            provider_key: None,
            provider_http_hosts: Arc::from(""),
        };
        let (bundle, version) = Self::create_bundle(&state.db, &project).await;
        let app = router(state.clone());
        let (_, token) = acclimate_service::executor::create_credential(&state.db)
            .await
            .unwrap();
        Self {
            token,
            state,
            app,
            project,
            bundle,
            version,
            worker: None,
        }
    }

    async fn create_bundle(db: &sqlx::PgPool, project: &str) -> (Uuid, Uuid) {
        let (bundle, version) = (Uuid::new_v4(), Uuid::new_v4());
        sqlx::query("INSERT INTO bundles(id,project_id,name) VALUES($1,$2,'learning')")
            .bind(bundle)
            .bind(project)
            .execute(db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by) VALUES($1,$2,$3,$4,$5,'test')")
            .bind(version).bind(project).bind(bundle).bind(DIGEST).bind(&include_bytes!("../contracts/fixtures/bundle-v1.json")[..])
            .execute(db).await.unwrap();
        sqlx::query("INSERT INTO channels(project_id,bundle_id,name,revision,version_id) VALUES($1,$2,'stable',7,$3),($1,$2,'beta',1,$3)")
            .bind(project).bind(bundle).bind(version).execute(db).await.unwrap();
        (bundle, version)
    }

    fn spawn_worker(&mut self) {
        self.state.runtime.ownership_acquired();
        self.worker = Some(tokio::spawn(learning_worker_with_timings(
            self.state.clone(),
            FAST_WORKER,
        )));
    }

    async fn crash_worker(&mut self) {
        let worker = self.worker.take().unwrap();
        worker.abort();
        assert!(worker.await.unwrap_err().is_cancelled());
    }

    async fn req(
        &self,
        method: &str,
        suffix: &str,
        caller: &str,
        key: Option<&str>,
        body: Value,
    ) -> (u16, Value) {
        let uri = if suffix.starts_with("/v1/") {
            suffix.to_owned()
        } else {
            format!(
                "/v1/workspaces/{}/bundles/{}/learning{suffix}",
                self.project, self.bundle
            )
        };
        let mut req = Request::builder()
            .method(method)
            .uri(uri)
            .header("content-type", "application/json");
        if let Some(session) = caller.strip_prefix("console/") {
            req = req
                .header("authorization", format!("Bearer {}", common::CONSOLE_TOKEN))
                .header("x-acclimate-session", session);
        } else {
            req = req.header("authorization", format!("Bearer {caller}"));
        }
        if let Some(key) = key {
            req = req.header("idempotency-key", key);
        }
        let reply = self
            .app
            .clone()
            .oneshot(
                req.body(if body.is_null() {
                    Body::empty()
                } else {
                    Body::from(body.to_string())
                })
                .unwrap(),
            )
            .await
            .unwrap();
        let reply_status = reply.status();
        let status = reply_status.as_u16();
        let bytes = to_bytes(reply.into_body(), 2_097_152).await.unwrap();
        (status, common::response_json(reply_status, &bytes))
    }

    async fn ok(
        &self,
        method: &str,
        suffix: &str,
        caller: &str,
        key: Option<&str>,
        body: Value,
    ) -> Value {
        let (status, result) = self.req(method, suffix, caller, key, body).await;
        assert_eq!(status, StatusCode::OK, "{method} {suffix}: {result}");
        result
    }

    async fn enroll(&self) -> Value {
        self.provider().await;
        self.ok("PUT", "", "admin", None, enrollment()).await
    }

    fn key() -> acclimate_service::executor::ProviderKey {
        acclimate_service::executor::ProviderKey::from_hex(&"01".repeat(32)).unwrap()
    }
    async fn provider(&self) {
        Self::key()
            .store(
                &self.state.db,
                &self.project,
                "https://provider.invalid/v1",
                &["task".into(), "judge".into()],
                "private-fixture-provider-key",
            )
            .await
            .unwrap();
        self.state.runtime.ownership_acquired();
        support::verify_provider(&self.internal(), &self.token, &Self::identity()).await;
    }
    fn internal(&self) -> axum::Router {
        acclimate_service::executor::router(
            self.state.db.clone(),
            Some(Arc::new(Self::key())),
            self.state.runtime.clone(),
        )
    }
    fn identity() -> Value {
        json!({"build":"fixture","harnesses":{"chat":"1"},"sandboxRuntime":"docker","runnerImage":"fixture-image"})
    }
    async fn announce(&self) {
        self.state.runtime.ownership_acquired();
        assert_eq!(
            support::post(
                &self.internal(),
                "",
                &self.token,
                json!({"executor":Self::identity()})
            )
            .await
            .0,
            204
        );
    }
    async fn seed(&self) {
        self.admit_tasks().await;
        self.ok("POST", "/start", "admin", None, Value::Null).await;
    }

    /// Admits twenty tasks in each split and announces the executor, so the loop can start.
    async fn admit_tasks(&self) {
        for (table, identifier) in [
            (
                "learning_tasks",
                "CASE i WHEN 1 THEN 'a' WHEN 2 THEN 'b' ELSE 'extra-'||i END",
            ),
            ("learning_held_out_tasks", "'held-out-sentinel-'||i"),
        ] {
            sqlx::query(&format!(r#"INSERT INTO {table}(project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,added_revision)
              SELECT $1,$2,{identifier},i::text,to_jsonb({identifier}), '{{"type":"exact","expected":"fixture answer"}}','console','operator','admitted',1 FROM generate_series(1,20) i"#))
              .bind(&self.project).bind(self.bundle).execute(&self.state.db).await.unwrap();
        }
        sqlx::query("UPDATE learning_loops SET task_revision=1")
            .execute(&self.state.db)
            .await
            .unwrap();
        self.announce().await;
    }

    /// Serves requests from a state with this optimizer, as a restarted service would.
    fn set_optimizer(&mut self, optimizer: Option<Arc<dyn acclimate_service::OptimizerModel>>) {
        self.state.optimizer = optimizer;
        self.app = router(self.state.clone());
    }

    async fn wait_for(&self, suffix: &str, caller: &str, ready: impl Fn(&Value) -> bool) -> Value {
        let mut last = Value::Null;
        let waited = tokio::time::timeout(Duration::from_secs(60), async {
            loop {
                last = self.ok("GET", suffix, caller, None, Value::Null).await;
                if ready(&last) {
                    return;
                }
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await;
        // The last document says which state the awaited one never replaced.
        assert!(
            waited.is_ok(),
            "timed out waiting for GET {suffix:?}; last saw {last}"
        );
        last
    }

    async fn item(&self, split: &str, number: i32) -> Value {
        let split = if split == "heldOut" {
            "held_out"
        } else {
            "evolve"
        };
        tokio::time::timeout(Duration::from_secs(60),async {
            loop {
                let item:Option<Value>=sqlx::query_scalar("SELECT jsonb_build_object('evaluationId',e.id,'roundId',r.id,'versionId',e.version_id,'sample',e.sample,'role',e.role) FROM learning_evaluations e JOIN learning_rounds r ON r.id=e.round_id WHERE r.number=$1 AND e.split=$2 AND e.status='running' AND EXISTS(SELECT FROM learning_rollouts WHERE evaluation_id=e.id AND status='queued') ORDER BY e.created_at LIMIT 1")
                    .bind(number).bind(split).fetch_optional(&self.state.db).await.unwrap();
                if let Some(item)=item{return item;}
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }).await.expect("evaluation became available")
    }
}

fn enrollment() -> Value {
    json!({"channel":"stable","taskModel":"task","judgeModel":"judge","setting":{"domain":"support","benchmark":"v3","policyModel":"task"}})
}
fn result(id: &str, score: f64) -> Value {
    json!({"caseId":id,"rollouts":vec![json!({"score":score,"passed":score>=0.5});5]})
}
fn round_route(item: &Value) -> String {
    format!("/rounds/{}", item["roundId"].as_str().unwrap())
}

async fn session(f: &Fixture, role: &str) -> String {
    let user = Uuid::new_v4();
    let secret = Uuid::new_v4().to_string();
    sqlx::query("INSERT INTO users(id,issuer,subject) VALUES($1,'https://fixture.example',$2)")
        .bind(user)
        .bind(user.to_string())
        .execute(&f.state.db)
        .await
        .unwrap();
    sqlx::query("INSERT INTO project_memberships(project_id,user_id,role) VALUES($1,$2,$3)")
        .bind(&f.project)
        .bind(user)
        .bind(role)
        .execute(&f.state.db)
        .await
        .unwrap();
    let hash = format!("sha256:{}", hex::encode(Sha256::digest(secret.as_bytes())));
    sqlx::query("INSERT INTO browser_sessions(id,secret_hash,user_id,expires_at) VALUES($1,$2,$3,now()+interval '1 hour')")
        .bind(Uuid::new_v4()).bind(hash).bind(user).execute(&f.state.db).await.unwrap();
    secret
}
