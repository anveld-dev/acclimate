use super::*;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn task_custody_revisions_and_confirmation() {
    let f = Fixture::new().await;
    f.enroll().await;
    for (method, suffix) in [
        ("GET", "/work"),
        ("POST", "/evolve-cases"),
        ("POST", "/outcomes"),
        ("POST", "/evaluations/unused/start"),
        ("POST", "/evaluations/unused/report"),
    ] {
        assert_eq!(
            f.req(method, suffix, "admin", None, Value::Null).await.0,
            404
        );
    }
    assert_eq!(
        f.req("POST", "/resume", "admin", None, Value::Null).await.0,
        409
    );
    let person = format!("console/{}", session(&f, "editor").await);
    let mut index = 0;
    let input = loop {
        let input = json!(format!("secret {index}"));
        let group = format!("console:{}", hex::encode(Sha256::digest(input.to_string())));
        if Sha256::digest(group)[0] < 128 {
            break input;
        }
        index += 1;
    };
    let new = json!({"input":input,"grader":{"type":"exact","expected":"secret answer"}});
    assert_eq!(
        f.ok("POST", "/tasks", "writer", None, new).await,
        json!({"heldOutCount":1})
    );
    assert_eq!(
        f.req("GET", "/held-out-tasks/export", "writer", None, Value::Null)
            .await
            .0,
        403
    );
    let page = f.ok("GET", "/tasks", "writer", None, Value::Null).await;
    assert_eq!(page, json!({"heldOutCount":1,"items":[],"next":null}));
    let export = f
        .ok("GET", "/held-out-tasks/export", &person, None, Value::Null)
        .await;
    let old = &export["items"][0];
    assert_eq!(old["input"], input);
    let route = format!("/tasks/{}", old["taskId"].as_str().unwrap());
    assert!(
        sqlx::query("UPDATE learning_held_out_tasks SET admission='admitted'")
            .execute(&f.state.db)
            .await
            .is_err()
    );
    for method in ["DELETE", "PATCH"] {
        assert_eq!(
            f.req(method, &route, "writer", None, json!({"input":0}))
                .await
                .0,
            404
        );
    }
    f.ok(
        "PATCH",
        &route,
        &person,
        None,
        json!({"input":"edited","confirm":true}),
    )
    .await;
    let page = f
        .ok(
            "GET",
            "/tasks?split=held-out&source=console&admission=pending",
            &person,
            None,
            Value::Null,
        )
        .await;
    let new = &page["items"][0];
    for key in ["taskId", "group", "split"] {
        assert_eq!(old[key], new[key]);
    }
    assert_ne!(old["addedRevision"], new["addedRevision"]);
    assert!(new["confirmedBy"].is_string());
    f.ok("DELETE", &route, &person, None, Value::Null).await;
    let n: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM learning_held_out_tasks WHERE retired_revision IS NOT NULL",
    )
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(n, 2);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn streamed_import_preserves_rows_and_returns_cards_only_to_people() {
    let f = Fixture::new().await;
    f.enroll().await;
    let person = format!("console/{}", session(&f, "editor").await);
    let mut previous_id = Value::Null;
    for who in [&person, "writer"] {
        let material = json!({"input":null,"expected":{"answer":42}});
        let reply = f
            .ok(
                "POST",
                "/tasks/import?filename=tickets.jsonl",
                who,
                None,
                material,
            )
            .await;
        assert_eq!(reply["rows"], 1);
        assert_eq!(reply["converted"], 1);
        assert_eq!(reply["pending"], 0);
        if who == "writer" {
            assert!(reply.get("cards").is_none());
            assert_eq!(reply["importId"], previous_id);
        } else {
            previous_id = reply["importId"].clone();
            let card = &reply["cards"][0];
            assert_eq!(card["sourceFile"], "tickets.jsonl");
            assert_eq!(card["sourceRow"], 1);
            assert_eq!(
                card["grader"],
                json!({"type":"exact","expected":{"answer":42}})
            );
        }
    }
    let material = json!({"question":"retry conversion"});
    let first = f
        .ok(
            "POST",
            "/tasks/import?filename=retry.jsonl",
            "writer",
            None,
            material.clone(),
        )
        .await;
    sqlx::query("UPDATE learning_task_imports SET failure='Conversion failed' WHERE id=$1")
        .bind(Uuid::parse_str(first["importId"].as_str().unwrap()).unwrap())
        .execute(&f.state.db)
        .await
        .unwrap();
    let retry = f
        .ok(
            "POST",
            "/tasks/import?filename=retry.jsonl",
            "writer",
            None,
            material,
        )
        .await;
    assert_ne!(first["importId"], retry["importId"]);
    let long = "x".repeat(2 * 1024 * 1024 + 1);
    let reply = f
        .ok("POST", "/tasks/import", "writer", None, json!(long))
        .await;
    assert_eq!(reply["pending"], 0);
    let path = format!("/tasks/imports/{}", reply["importId"].as_str().unwrap());
    let status = f.ok("GET", &path, &person, None, Value::Null).await;
    assert_eq!(
        status["setAside"],
        json!([{"row":1,"source":"paste","reason":"too-large"}])
    );
    let status = f.ok("GET", &path, "writer", None, Value::Null).await;
    assert_eq!(status["setAsideCount"], 1);
    assert_eq!(status["setAside"], json!([]));
    assert_eq!(
        f.req("POST", "/tasks", "writer", None, json!({"input":long}))
            .await
            .0,
        413
    );
    // Reuse one chunk so the test exercises the streaming limit without a 65 MiB allocation.
    let chunk = axum::body::Bytes::from(vec![b'x'; 1024 * 1024]);
    let stream =
        futures_util::stream::iter((0..65).map(move |_| Ok::<_, std::io::Error>(chunk.clone())));
    let req = Request::builder()
        .method("POST")
        .uri(format!(
            "/v1/workspaces/{}/bundles/{}/learning/tasks/import",
            f.project, f.bundle
        ))
        .header("authorization", "Bearer writer")
        .header("content-type", "text/plain")
        .body(Body::from_stream(stream))
        .unwrap();
    let res = f.app.clone().oneshot(req).await.unwrap();
    assert_eq!(res.status(), StatusCode::PAYLOAD_TOO_LARGE);
    let body = to_bytes(res.into_body(), 4096).await.unwrap();
    assert!(std::str::from_utf8(&body).unwrap().contains("64 MiB"));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn model_settings_and_provider_key_custody() {
    let mut f = Fixture::new().await;
    let route = format!("/v1/workspaces/{}/model-provider", f.project);
    let provider = json!({"baseUrl":"https://example.test/v1","allowedModels":["task","judge"],"apiKey":"private-provider-fixture"});
    assert_eq!(
        f.ok("GET", &route, "reader", None, Value::Null).await["hasKey"],
        false
    );
    assert_eq!(
        f.req("PUT", &route, "admin", None, provider.clone())
            .await
            .0,
        403
    );
    let admin = format!("console/{}", session(&f, "admin").await);
    assert_eq!(
        f.req("PUT", &route, &admin, None, provider.clone()).await.0,
        503
    );
    f.state.provider_key = Some(Arc::new(Fixture::key()));
    f.app = router(f.state.clone());
    assert_eq!(
        f.req(
            "PUT",
            &route,
            &admin,
            None,
            json!({"baseUrl":"https://example.test/v1","allowedModels":["task"," task "],"apiKey":"private-provider-fixture"}),
        )
        .await
        .0,
        400
    );
    let result = f.ok("PUT", &route, &admin, None, provider).await;
    assert!(!result.to_string().contains("private-provider-fixture"));
    assert_eq!(result["verification"]["status"], "pending");
    let audits: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM mutation_audit WHERE path=$1 AND actor_user_id IS NOT NULL",
    )
    .bind(&route)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(audits, 1);
    let ciphertext: Vec<u8> =
        sqlx::query_scalar("SELECT encrypted_key FROM workspace_model_providers")
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    let update = f
        .ok(
            "PUT",
            &route,
            &admin,
            None,
            json!({"baseUrl":"https://example.test/v1","allowedModels":["judge","task"]}),
        )
        .await;
    assert_eq!(update["verification"]["status"], "pending");
    assert_eq!(
        sqlx::query_scalar::<_, Vec<u8>>("SELECT encrypted_key FROM workspace_model_providers")
            .fetch_one(&f.state.db)
            .await
            .unwrap(),
        ciphertext
    );
    assert_eq!(
        f.req(
            "PUT",
            &route,
            &admin,
            None,
            json!({"baseUrl":"https://other.test/v1","allowedModels":["task"]})
        )
        .await
        .0,
        400
    );
    f.ok(
        "PUT",
        &route,
        &admin,
        None,
        json!({"baseUrl":"https://example.test/v1","allowedModels":[" task "," judge "]}),
    )
    .await;
    let read = f.ok("GET", &route, "reader", None, Value::Null).await;
    assert_eq!(read["allowedModels"], json!(["task", "judge"]));
    assert_eq!(read["hasKey"], true);
    assert!(!read.to_string().contains("private-provider-fixture"));
    let mut settings = json!({"channel":"stable","taskModel":"task","judgeModel":"task","setting":{"domain":"support","benchmark":"v3"}});
    assert_eq!(
        f.req("PUT", "", "admin", None, settings.clone()).await.0,
        400
    );
    settings["judgeModel"] = json!("unknown");
    assert_eq!(
        f.req("PUT", "", "admin", None, settings.clone()).await.0,
        400
    );
    settings["judgeModel"] = json!("judge");
    let doc = f.ok("PUT", "", "admin", None, settings).await;
    assert_eq!(doc["status"], "paused");
    assert_eq!(doc["setting"]["policyModel"], "task");
    assert_eq!(doc["maxRoundsPerDay"], 4);
    assert_eq!(
        f.req("POST", "/start", "admin", None, Value::Null).await.0,
        409
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn machine_import_of_known_held_out_input_returns_counts() {
    let f = Fixture::new().await;
    f.enroll().await;
    let person = format!("console/{}", session(&f, "editor").await);
    let route = "/tasks/import?filename=known.JSONL";
    let mut held = None;
    for n in 0..100 {
        let input = format!("known question {n}");
        let receipt = f
            .ok(
                "POST",
                route,
                &person,
                None,
                json!({"input":input,"expected":"private-reference"}),
            )
            .await;
        let card = &receipt["cards"][0];
        if card["split"] == "held-out" {
            held = Some((input, card["taskId"].clone()));
            break;
        }
    }
    let (input, id) = held.unwrap();
    let receipt = f
        .ok(
            "POST",
            route,
            "writer",
            None,
            json!({"input":input,"expected":"writer reference"}),
        )
        .await;
    assert!(receipt["importId"].is_string());
    // The row repeats a live task's input, so it is set aside. A machine caller sees only
    // the count, never which split the matching task is in.
    assert_eq!(
        receipt,
        json!({"importId":receipt["importId"],"rows":1,"converted":0,"pending":0,"setAsideCount":1})
    );
    let status = f
        .ok(
            "GET",
            &format!("/tasks/imports/{}", receipt["importId"].as_str().unwrap()),
            "writer",
            None,
            Value::Null,
        )
        .await;
    assert_eq!(status["setAside"], json!([]));
    let page = f.ok("GET", "/tasks", "writer", None, Value::Null).await;
    for card in page["items"].as_array().unwrap() {
        assert_ne!(card["input"], input);
        assert_ne!(card["taskId"], id);
    }
    let trial = f
        .ok(
            "POST",
            &format!("/tasks/{}/try", id.as_str().unwrap()),
            &person,
            None,
            json!({}),
        )
        .await;
    let path = format!("/trials/{}", trial["trialId"].as_str().unwrap());
    assert_eq!(
        f.req("GET", &path, "writer", None, Value::Null).await.0,
        404
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn provider_probe_supersedes_old_leases_and_requires_usage() {
    let f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    let models = ["task".into(), "judge".into()];
    let app = f.internal();
    let identity = json!({"executor":Fixture::identity()});
    for i in 0..2 {
        Fixture::key()
            .store(
                &f.state.db,
                &f.project,
                "https://example.invalid",
                &models,
                "test",
            )
            .await
            .unwrap();
        let pending = f
            .ok(
                "GET",
                &format!("/v1/workspaces/{}/model-provider", f.project),
                "reader",
                None,
                Value::Null,
            )
            .await;
        assert_eq!(
            pending["verification"],
            json!({"status":"pending","checkedAt":null,"models":[]})
        );
        assert_eq!(
            f.req("POST", "/start", "admin", None, Value::Null).await.0,
            409
        );
        let lease = support::post(&app, "", &f.token, identity.clone()).await.1;
        assert_eq!(lease["kind"], "probe");
        assert_eq!(
            support::act(&app, &lease, "heartbeat", json!({})).await.0,
            200
        );
        if i == 0 {
            Fixture::key()
                .store(
                    &f.state.db,
                    &f.project,
                    "https://example.invalid",
                    &models,
                    "replacement",
                )
                .await
                .unwrap();
            assert_eq!(
                support::act(&app, &lease, "result", json!({"models":[]}))
                    .await
                    .0,
                409
            );
        } else {
            let results = json!([{"model":"judge","ok":true,"usage":false,"message":"missing usage"},{"model":"task","ok":true,"usage":true,"message":null}]);
            assert_eq!(
                support::act(&app, &lease, "result", json!({"models":results}))
                    .await
                    .0,
                204
            );
            let state = f
                .ok(
                    "GET",
                    &format!("/v1/workspaces/{}/model-provider", f.project),
                    "reader",
                    None,
                    Value::Null,
                )
                .await;
            assert_eq!(state["verification"]["status"], "failed");
            assert!(state["verification"]["checkedAt"].is_string());
            assert_eq!(state["verification"]["models"], results);
            assert_eq!(
                support::post(&app, "", &f.token, identity.clone()).await.0,
                204
            );
        }
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn idempotency_keys_belong_to_their_caller() {
    let f = Fixture::new().await;
    f.enroll().await;
    // Each caller's key is its own: another principal may reuse it, and each replays its own receipt.
    let first = f
        .ok("POST", "/pause", "admin", Some("shared-key"), Value::Null)
        .await;
    let other = f
        .ok("POST", "/pause", "app", Some("shared-key"), Value::Null)
        .await;
    assert_eq!(
        f.ok("POST", "/pause", "admin", Some("shared-key"), Value::Null)
            .await,
        first
    );
    assert_eq!(
        f.ok("POST", "/pause", "app", Some("shared-key"), Value::Null)
            .await,
        other
    );
    let enrolled = f
        .ok("PUT", "", "app", Some("enroll-key"), enrollment())
        .await;
    f.ok("PUT", "", "admin", Some("enroll-key"), enrollment())
        .await;
    assert_eq!(
        f.ok("PUT", "", "app", Some("enroll-key"), enrollment())
            .await,
        enrolled
    );
}
