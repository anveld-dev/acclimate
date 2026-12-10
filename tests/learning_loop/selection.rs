use super::*;
use support::{evaluate, incumbent, model, prepare, proposal, retained, screen};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn adoption_releases_only_selected_sample_and_merges_memory_across_rounds() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| {
        let turn = n % 7;
        let round = n / 7;
        let output = match turn {
            0..=4 => {
                let root = match (round, turn) {
                    (0, 1) => "The harness needs review structure",
                    (1, 1) => " The  harness needs\treview structure ",
                    _ => "Unused alternative diagnosis",
                };
                proposal(
                    &format!("Checklist step {turn} for revision {round}."),
                    root,
                )
            }
            5 => screen(data, false),
            _ => json!({"decision":"adopt","sample":2,"reason":"Prefer sample two."}),
        };
        (StatusCode::OK, output)
    })
    .await;
    let empty = {
        f.enroll().await;
        sqlx::query(r#"WITH trial AS (
            INSERT INTO learning_trials(project_id,bundle_id,version_id,runtime,held_out)
            VALUES ($1,$2,$3,'{"taskModel":"task","judgeModel":"judge"}',true) RETURNING id)
            INSERT INTO learning_rollouts(trial_id,task_id,rollout,input,grader,status,score,passed,gateway_log,reasons)
            SELECT id,'held-out-sentinel',1,'null','{}','scored',1,true,'["private-trial-log"]','["private-trial-result","private-gateway-log","private-judge-reason"]' FROM trial"#)
            .bind(&f.project).bind(f.bundle).bind(f.version).execute(&f.state.db).await.unwrap();
        f.ok("GET", "/memory", "reader", None, Value::Null).await
    };
    assert_eq!(
        empty["improvementMemory"],
        json!({"memoryRevision":0,"schemaVersion":1,"problems":[]})
    );
    f.seed().await;
    sqlx::query(r#"UPDATE learning_tasks SET grader='{"type":"criteria","criteria":["Require evidence"]}' WHERE task_id='a'"#).execute(&f.state.db).await.unwrap();
    f.spawn_worker();
    let mut prior_digest = Value::Null;
    for n in 1..=2 {
        if n == 1 {
            incumbent(&f, n).await;
        }
        for sample in 1..=5 {
            let item = f.item("evolve", n).await;
            assert_eq!(item["sample"], sample);
            let round = f
                .ok("GET", &round_route(&item), "reader", None, Value::Null)
                .await;
            assert_eq!(round["candidates"].as_array().unwrap().len(), 5);
            for candidate in round["candidates"].as_array().unwrap() {
                assert_eq!(candidate["diagnosis"]["predicted"], json!(["a", "b"]));
            }
            let scores = if sample == 2 { (1.0, 0.0) } else { (0.0, 1.0) };
            evaluate(&f, &item, &[result("a", scores.0), result("b", scores.1)]).await;
        }
        if n == 2 {
            f.ok("POST", "/pause", "admin", None, Value::Null).await;
        }
        let round = retained(&f, n).await;
        assert_eq!(round["decision"], "adopted");
        assert_eq!(round["heldOutScore"], 0.0);
        assert_eq!(round["selection"]["sample"], 2);
        assert_eq!(
            round["adoptedVersionId"],
            round["candidates"][1]["versionId"]
        );
        assert_ne!(round["adoptedVersionId"], round["parentVersionId"]);
        assert_eq!(round["incumbentReused"], n == 2);
        let memory = f.ok("GET", "/memory", "reader", None, Value::Null).await;
        assert_eq!(memory["currentRevision"], n);
        assert_eq!(
            memory["improvementMemory"]["problems"]
                .as_array()
                .unwrap()
                .len(),
            1
        );
        let problem = &memory["improvementMemory"]["problems"][0];
        assert_eq!(problem["id"], "P1");
        assert_eq!(problem["attempts"].as_array().unwrap().len(), n as usize);
        let attempt = &problem["attempts"][n as usize - 1];
        assert_eq!(attempt["sample"], 2);
        assert_eq!(
            attempt["fixed"],
            if n == 1 { json!(["a"]) } else { json!([]) }
        );
        assert_eq!(
            attempt["missed"],
            if n == 1 {
                json!(["b"])
            } else {
                json!(["a", "b"])
            }
        );
        assert_eq!(attempt["passed"], 5);
        assert_eq!(attempt["total"], 100);
        assert!(
            memory["records"][0]["provenance"]
                .get("heldOutDigest")
                .is_none()
        );
        assert!(attempt["provenance"].get("heldOutDigest").is_none());
        if n == 1 {
            prior_digest = memory["memoryDigest"].clone();
        } else {
            assert_eq!(round["memoryDigest"], prior_digest);
            assert_eq!(
                f.ok("GET", "/memory?revision=1", "reader", None, Value::Null)
                    .await["memoryDigest"],
                prior_digest
            );
        }
    }
    for table in ["learning_memory_problems", "learning_memory_attempts"] {
        for statement in [
            format!("UPDATE {table} SET problem_id=problem_id WHERE bundle_id=$1"),
            format!("DELETE FROM {table} WHERE bundle_id=$1"),
        ] {
            let error = sqlx::query(&statement)
                .bind(f.bundle)
                .execute(&f.state.db)
                .await
                .unwrap_err();
            assert!(
                error
                    .to_string()
                    .contains("improvement memory is append-only")
            );
        }
    }
    let usage = f.ok("GET", "/usage", "reader", None, Value::Null).await;
    let flag: String =
        sqlx::query_scalar("SELECT reason FROM learning_flagged_tasks(3) WHERE task_id='a'")
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    assert_eq!(flag, "judge-disagreement");
    assert_eq!(usage["items"][0]["rollouts"], 1300);
    assert_eq!(usage["items"][0]["taskTokens"], 3900);
    assert_eq!(usage["items"][0]["judgeTokens"], 3900);
    let calls = server.requests.lock().unwrap();
    assert_eq!(calls.len(), 14);
    for offset in [0, 7] {
        assert!(
            calls[offset..offset + 5]
                .iter()
                .all(|data| *data == calls[offset])
        );
    }
    let mut saw_failed_case = false;
    for (i, request) in calls.iter().enumerate() {
        if i < 7 {
            assert_eq!(
                request["feedback"]["cases"][0]["rollouts"][0]["reasons"],
                json!(["Evidence is incomplete."])
            );
            assert_eq!(
                request["feedback"]["cases"][0]["rollouts"][0]["gatewayLog"][0]["response"],
                "evolve trace"
            );
        }
        // The expected answer is given only for an exact-match case with a failed rollout.
        // Case a is graded by criteria, so its judge reasons are the feedback.
        for case in request["feedback"]["cases"].as_array().unwrap() {
            let failed = case["caseId"] != "a"
                && case["passedRollouts"].as_u64().unwrap()
                    < case["rollouts"].as_array().unwrap().len() as u64;
            assert_eq!(
                case.get("expected"),
                failed.then_some(&json!("fixture answer")),
                "{case}"
            );
            saw_failed_case |= failed;
        }
        assert!(request.get("heldOut").is_none());
    }
    assert!(saw_failed_case);
    assert!(calls[0]["history"].as_array().unwrap().is_empty());
    assert_eq!(
        calls[7]["history"][0]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        5
    );
    assert_eq!(calls[7]["history"][0]["selection"]["decision"], "adopt");
    assert_eq!(calls[7]["improvementMemory"]["memoryRevision"], 1);
    assert_eq!(calls[6]["candidates"][1]["evolve"]["fixed"], json!(["a"]));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn selector_keeps_after_scoring_survivors() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| (StatusCode::OK, match n {
        0..=4 => proposal("Updated review instructions.", "Old instructions were vague"),
        5 => json!({"samples":data["candidates"].as_array().unwrap().iter().map(|c| json!({
            "sample":c["sample"],"reason":"Screen decision.","verdict": if c["sample"] == 3 {"evaluate"} else {"skip"}
        })).collect::<Vec<_>>()}),
        _ => json!({"decision":"keep","reason":"Performance did not improve."}),
    })).await;
    prepare(&mut f).await;
    incumbent(&f, 1).await;
    let item = f.item("evolve", 1).await;
    assert_eq!(item["sample"], 3);
    evaluate(&f, &item, &[result("a", 0.0), result("b", 0.0)]).await;
    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    let round = retained(&f, 1).await;
    assert_eq!(round["reason"], "selector-kept");
    assert_eq!(round["selection"]["decision"], "keep");
    assert!(round["selection"]["versionId"].is_null());
    assert_eq!(
        server.requests.lock().unwrap()[6]["candidates"]
            .as_array()
            .unwrap()
            .len(),
        1
    );
    assert_eq!(
        f.ok("GET", "/memory", "reader", None, Value::Null).await["currentRevision"],
        0
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn every_generated_sample_can_be_screened_out() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| {
        (
            StatusCode::OK,
            if n < 5 {
                proposal("Changed review instructions.", "The review lacks structure")
            } else {
                screen(data, true)
            },
        )
    })
    .await;
    prepare(&mut f).await;
    incumbent(&f, 1).await;
    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    let round = retained(&f, 1).await;
    assert_eq!(round["reason"], "no-survivors");
    assert!(
        round["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .all(|candidate| {
                candidate["status"] == "screened_out" && candidate["versionId"].is_null()
            })
    );
    assert_eq!(server.requests.lock().unwrap().len(), 6);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn all_samples_drop_with_retry_and_scanner_findings() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| {
        let output = match n {
            0 | 1 => {
                assert_eq!(data.get("parserError").is_some(), n == 1);
                json!({"bad":"private provider response"})
            }
            2 => proposal("Call person@example.test", "A broad issue"),
            3 => proposal("General review update.", "Contact person@example.test"),
            _ => proposal(
                "Review the supplied diff and support every finding.\n",
                "A broad issue",
            ),
        };
        (StatusCode::OK, output)
    })
    .await;
    prepare(&mut f).await;
    incumbent(&f, 1).await;
    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    let round = retained(&f, 1).await;
    assert_eq!(round["reason"], "no-candidates");
    assert_eq!(round["candidates"][0]["dropReason"], "format-rejected");
    assert_eq!(
        round["candidates"][1]["scan"]["findings"][0]["rule"],
        "email"
    );
    assert_eq!(
        round["candidates"][1]["scan"]["findings"][0]["field"],
        "text"
    );
    assert_eq!(round["candidates"][2]["diagnosis"], Value::Null);
    assert_eq!(round["candidates"][4]["dropReason"], "no-change");
    assert!(!round.to_string().contains("person@example.test"));
    let calls = server.requests.lock().unwrap();
    assert_eq!(calls.len(), 6);
    let mut retry = calls[1].clone();
    retry.as_object_mut().unwrap().remove("parserError");
    assert_eq!(calls[0], retry);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn provider_failures_pause_after_three_rounds_without_format_retries() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |_, _| {
        (
            StatusCode::UNAUTHORIZED,
            json!({"error":"private provider response"}),
        )
    })
    .await;
    prepare(&mut f).await;
    for number in 1..=3 {
        if number == 1 {
            incumbent(&f, number).await;
        }
        let page = f
            .wait_for("/rounds", "reader", |p| {
                p["items"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|r| r["number"] == number && r["state"] == "failed")
            })
            .await;
        let id = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|r| r["number"] == number)
            .unwrap()["id"]
            .as_str()
            .unwrap();
        let round = f
            .ok("GET", &format!("/rounds/{id}"), "reader", None, Value::Null)
            .await;
        assert_eq!(round["reason"], "optimizer-unavailable");
        assert_eq!(round["evaluations"].as_array().unwrap().len(), 1);
    }
    let stopped = f.ok("GET", "", "reader", None, Value::Null).await;
    assert_eq!(stopped["pauseReason"], "failed-rounds");
    assert_eq!(stopped["failedRounds"], 3);
    assert_eq!(server.requests.lock().unwrap().len(), 15);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn context_overflow_pauses_immediately() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |_, _| {
        (
            StatusCode::BAD_REQUEST,
            json!({"error":{"message":"Maximum context exceeded"}}),
        )
    })
    .await;
    prepare(&mut f).await;
    let item = incumbent(&f, 1).await;
    let round = f
        .wait_for(&round_route(&item), "reader", |r| r["state"] == "failed")
        .await;
    assert_eq!(round["reason"], "optimizer-context-too-large");
    let stopped = f.ok("GET", "", "reader", None, Value::Null).await;
    assert_eq!(stopped["pauseReason"], "optimizer-context-too-large");
    assert_eq!(server.requests.lock().unwrap().len(), 1);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn invalid_screen_retries_once_and_fails_without_executing() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| {
        if n < 5 {
            (
                StatusCode::OK,
                proposal("New guide for reviewing.", "The review needs structure"),
            )
        } else {
            assert_eq!(data.get("parserError").is_some(), n == 6);
            assert_eq!(data["candidates"].as_array().unwrap().len(), 5);
            (StatusCode::OK, json!({"samples":[]}))
        }
    })
    .await;
    prepare(&mut f).await;
    let item = incumbent(&f, 1).await;
    let round = f
        .wait_for(&round_route(&item), "reader", |r| r["state"] == "failed")
        .await;
    assert_eq!(round["reason"], "selector-unavailable");
    assert_eq!(round["evaluations"].as_array().unwrap().len(), 1);
    assert!(
        round["candidates"]
            .as_array()
            .unwrap()
            .iter()
            .all(|c| c["status"] == "generated" && c["versionId"].is_null())
    );
    assert_eq!(server.requests.lock().unwrap().len(), 7);
}
