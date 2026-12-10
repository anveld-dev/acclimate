//! Fixture dependencies shared by the learning-loop test modules.
use super::*;
use acclimate_service::{ModelFuture, ModelOutcome, OptimizerModel, OptimizerPrompt};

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
        serde_json::from_slice(&bytes).unwrap_or(Value::Null),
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
