//! Fixture dependencies shared by the learning-loop test modules.
use super::*;
use acclimate_service::{ModelFuture, ModelOutcome, OpenAiModel, OptimizerModel, OptimizerPrompt};
use axum::{
    Json, Router,
    extract::State,
    response::{IntoResponse, Response},
};
use std::sync::Mutex;

pub(super) type Requests = Arc<Mutex<Vec<Value>>>;

pub(super) struct ModelServer {
    task: JoinHandle<()>,
    pub(super) requests: Requests,
    pub(super) prompt_bytes: Arc<std::sync::atomic::AtomicUsize>,
}

impl Drop for ModelServer {
    fn drop(&mut self) {
        self.task.abort();
    }
}

pub(super) async fn model(
    f: &mut Fixture,
    script: impl Fn(usize, &Value) -> (StatusCode, Value) + Send + Sync + 'static,
) -> ModelServer {
    let requests: Requests = Default::default();
    let script = Arc::new(script);
    let prompt_bytes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
    let measured = prompt_bytes.clone();
    let app = Router::new().route(
        "/chat/completions",
        axum::routing::post(
        async move |State(capture): State<Requests>, Json(body): Json<Value>| -> Response {
            assert_eq!(body["model"], "fixture");
            assert_eq!(body["max_completion_tokens"], 32768);
            assert!(body.get("temperature").is_none());
            assert!(body["messages"][0]["content"].as_str().unwrap().contains("Follow these rules."));
            measured.store(body["messages"].as_array().unwrap().iter().map(|m|m["content"].as_str().unwrap().len()).sum(),std::sync::atomic::Ordering::Relaxed);
            let raw = body["messages"][1]["content"].as_str().unwrap();
            let inner = raw.strip_prefix("<untrusted-data>\n").unwrap().strip_suffix("\n</untrusted-data>").unwrap();
            assert!(!inner.contains(['<', '>']));
            let data: Value = serde_json::from_str(inner).unwrap();
            assert!(!inner.contains(HELD_OUT));
            for marker in ["held-out-sentinel", "private-trial-log", "private-trial-result","private-gateway-log","private-judge-reason"] {
                assert!(!inner.contains(marker));
            }
            let n = {
                let mut requests = capture.lock().unwrap();
                let n = requests.len();
                requests.push(data.clone());
                n
            };
            let (status, output) = script(n, &data);
            if status.is_success() {
                Json(json!({"usage":{"total_tokens":17},"choices":[{"finish_reason":"stop","message":{"content":output.to_string()}}]})).into_response()
            } else {
                (status, Json(output)).into_response()
            }
        }
    )).layer(axum::extract::DefaultBodyLimit::max(8<<20)).with_state(requests.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    let task = tokio::spawn(async move {
        axum::serve(listener, app).await.unwrap();
    });
    f.state.optimizer = Some(Arc::new(
        OpenAiModel::new(
            &format!("http://{addr}/chat/completions"),
            "fixture".into(),
            "fixture",
            30,
            32768,
        )
        .unwrap(),
    ));
    ModelServer {
        task,
        requests,
        prompt_bytes,
    }
}

pub(super) fn screen(data: &Value, skip: bool) -> Value {
    json!({"samples":data["candidates"].as_array().unwrap().iter().map(|candidate| json!({
        "sample":candidate["sample"],"verdict": if skip {"skip"} else {"evaluate"},"reason":"Screen decision."
    })).collect::<Vec<_>>()})
}

pub(super) async fn incumbent(f: &Fixture, number: i32) -> Value {
    let item = f.item("evolve", number).await;
    assert_eq!(item["role"], "incumbent");
    evaluate(f, &item, &[result("a", 0.0), result("b", 0.0)]).await;
    item
}

pub(super) async fn retained(f: &Fixture, n: i32) -> Value {
    let item = f.item("heldOut", n).await;
    assert_eq!(item["role"], "retained");
    evaluate(f, &item, &[result("held-out-sentinel", 0.0)]).await;
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    tokio::time::timeout(Duration::from_secs(60),async {
        loop {
            let state=f.ok("GET",&round_route(&item),"reader",None,Value::Null).await;
            if state["state"]=="completed" {break state;}
            sqlx::query("UPDATE learning_rollouts l SET status='scored',score=0,passed=false FROM learning_evaluations e WHERE e.round_id=$1 AND e.id=l.evaluation_id AND e.measurement='baseline-parent' AND l.status='queued'").bind(id).execute(&f.state.db).await.unwrap();
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }).await.unwrap()
}

pub(super) async fn prepare(f: &mut Fixture) {
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
}

/// Edits these evolve tasks at task revision 2: retires each and adds its replacement. Like the
/// service, it does so in one transaction that first locks the loop. Between separate statements
/// the task set is below the start floor, and a worker tick in that moment pauses the loop with
/// `tasks-required`, after which no wait for a scheduling state can end.
pub(super) async fn revise_evolve_tasks(f: &Fixture, tasks: &str) {
    let mut tx = f.state.db.begin().await.unwrap();
    sqlx::query("UPDATE learning_loops SET task_revision=2")
        .execute(&mut *tx)
        .await
        .unwrap();
    sqlx::query(&format!(
        "UPDATE learning_tasks SET retired_revision=2 WHERE task_id IN ({tasks})"
    ))
    .execute(&mut *tx)
    .await
    .unwrap();
    sqlx::query(&format!(r#"INSERT INTO learning_tasks(project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,added_revision)
        SELECT project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,2 FROM learning_tasks WHERE task_id IN ({tasks})"#))
        .execute(&mut *tx)
        .await
        .unwrap();
    tx.commit().await.unwrap();
}

pub(super) async fn await_sql(f: &Fixture, query: &str, round: Uuid) {
    tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            let ready: bool = sqlx::query_scalar(query)
                .bind(round)
                .fetch_one(&f.state.db)
                .await
                .unwrap();
            if ready {
                return;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .unwrap_or_else(|_| panic!("database state did not become ready for round {round}: {query}"));
}

pub(super) async fn post(app: &axum::Router, path: &str, token: &str, body: Value) -> (u16, Value) {
    let response = app
        .clone()
        .oneshot(
            Request::builder()
                .method("POST")
                .uri(format!("/internal/executor/leases{path}"))
                .header("authorization", format!("Bearer {token}"))
                .header("content-type", "application/json")
                .body(Body::from(body.to_string()))
                .unwrap(),
        )
        .await
        .unwrap();
    let status = response.status().as_u16();
    let bytes = to_bytes(response.into_body(), 2_097_152).await.unwrap();
    (
        status,
        common::response_json(StatusCode::from_u16(status).unwrap(), &bytes),
    )
}
pub(super) async fn act(
    app: &axum::Router,
    lease: &Value,
    action: &str,
    body: Value,
) -> (u16, Value) {
    post(
        app,
        &format!("/{}/{action}", lease["leaseId"].as_str().unwrap()),
        lease["leaseToken"].as_str().unwrap(),
        body,
    )
    .await
}

pub(super) async fn verify_provider(app: &axum::Router, token: &str, identity: &Value) {
    let (status, probe) = post(app, "", token, json!({"executor":identity})).await;
    assert_eq!(status, 200, "{probe}");
    assert_eq!(probe["kind"], "probe");
    let models: Vec<_> = probe["models"]
        .as_array()
        .unwrap()
        .iter()
        .map(|m| json!({"model":m,"ok":true,"usage":true,"message":null}))
        .collect();
    assert_eq!(
        act(app, &probe, "result", json!({"models":models})).await.0,
        204
    );
}

pub(super) struct NoChangeModel(pub &'static str);

impl OptimizerModel for NoChangeModel {
    fn model(&self) -> &str {
        self.0
    }
    fn complete<'a>(&'a self, prompt: &'a OptimizerPrompt) -> ModelFuture<'a> {
        assert!(
            prompt
                .system
                .contains("Propose one focused, general change"),
            "no samples changed"
        );
        Box::pin(async {
            ModelOutcome::ok(
                proposal(
                    "Review the supplied diff and support every finding.\n",
                    "Review needs structure",
                )
                .to_string(),
                0,
            )
        })
    }
}

pub(super) fn proposal(text: &str, root: &str) -> Value {
    json!({
        "schemaVersion": 2, "rationale": "Check supporting evidence.",
        "edits": [], "files": [{"op": "write", "path": "instructions/review.md", "text": text}],
        "diagnosis": {"problem": {"new": root}, "predicted": ["a", "b"]}
    })
}

pub(super) async fn evaluate(f: &Fixture, item: &Value, cases: &[Value]) {
    evaluate_with_tokens(f, item, cases, 1, 2).await;
}

pub(super) async fn evaluate_with_tokens(
    f: &Fixture,
    item: &Value,
    cases: &[Value],
    input_tokens: i64,
    output_tokens: i64,
) {
    let app = f.internal();
    let id = item["evaluationId"]
        .as_str()
        .unwrap()
        .parse::<Uuid>()
        .unwrap();
    let count: i64 =
        sqlx::query_scalar("SELECT count(*) FROM learning_rollouts WHERE evaluation_id=$1")
            .bind(id)
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    for _ in 0..count {
        let (status, lease) =
            post(&app, "", &f.token, json!({"executor":Fixture::identity()})).await;
        assert_eq!(status, 200, "{lease}");
        let task = lease["input"].as_str().unwrap();
        let passed = cases
            .iter()
            .find(|c| c["caseId"] == task)
            .is_some_and(|c| c["rollouts"][0]["passed"] == true);
        let log = json!({"at":0,"route":"chat/completions","model":"task","status":200,"request":task,"response":if task.starts_with("held-out") {"private-gateway-log"} else {"evolve trace"},"usage":{}});
        let (status, grader) = act(
            &app,
            &lease,
            "output",
            json!({"output":"reply","stop":"completed","gatewayLog":[log]}),
        )
        .await;
        assert_eq!(status, 200, "{grader}");
        let task_counts = json!({"input":input_tokens,"output":output_tokens});
        let judge_counts = json!({"input":1,"output":2});
        let mut verdict = json!({"score":i32::from(passed),"passed":passed,"reasons":[]});
        if task.starts_with("held-out") {
            verdict["reasons"] = json!(["private-judge-reason"]);
        }
        if grader["grader"]["type"] == "criteria" {
            // One criterion, and the middle judgment dissents: two thirds or one third.
            verdict["votes"] = json!([passed, !passed, passed]);
            verdict["score"] = json!(if passed { 2.0 } else { 1.0 } / 3.0);
            verdict["reasons"] = json!(["Evidence is incomplete."]);
        }
        assert_eq!(
            act(
                &app,
                &lease,
                "result",
                json!({"verdict":verdict,"judgeLog":[],"tokens":{"task":task_counts,"judge":judge_counts}})
            )
            .await
            .0,
            204
        );
    }
}

/// Fails the next queued rollout on both of its attempts with this error.
pub(super) async fn fail_rollout(f: &Fixture, code: &str, message: &str) {
    let internal = f.internal();
    let mut first = Value::Null;
    for attempt in 1..=2 {
        let (status, lease) = post(
            &internal,
            "",
            &f.token,
            json!({"executor":Fixture::identity()}),
        )
        .await;
        assert_eq!(status, 200, "{lease}");
        if attempt == 1 {
            first = lease["rolloutId"].clone();
        } else {
            assert_eq!(first, lease["rolloutId"]);
        }
        let reply = act(
            &internal,
            &lease,
            "result",
            json!({"error":{"code":code,"message":message}}),
        )
        .await;
        assert_eq!(reply.0, 204, "{}", reply.1);
    }
}
