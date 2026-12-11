use super::*;
use acclimate_service::executor;
use support::{act, post, verify_provider};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn executor_leases_recover_and_keep_secrets_out_of_storage() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
    let item = f.item("evolve", 1).await;
    f.crash_worker().await;
    let pool = &f.state.db;
    let eval: Uuid = item["evaluationId"].as_str().unwrap().parse().unwrap();
    let identity = json!({"build":"fixture","harnesses":{"chat":"1"},"sandboxRuntime":"docker","runnerImage":"fixture-image"});
    let acquire = json!({"executor":identity});
    let endpoint = "https://provider.invalid/v1";
    let secret = "private-fixture-provider-key";
    let key = executor::ProviderKey::from_hex(&"01".repeat(32)).unwrap();
    key.store(
        pool,
        &f.project,
        endpoint,
        &["task".into(), "judge".into()],
        secret,
    )
    .await
    .unwrap();
    let app = executor::router(pool.clone(), Some(Arc::new(key)), f.state.runtime.clone());
    let (id, token) = executor::create_credential(pool).await.unwrap();
    verify_provider(&app, &token, &identity).await;
    assert_eq!(post(&f.app, "", &token, acquire.clone()).await.0, 404);
    assert_eq!(
        post(&app, "", &token, json!({"executor":{"build":"wrong","harnesses":{"chat":"1"},"sandboxRuntime":"docker","runnerImage":"fixture-image"}}))
            .await
            .0,
        204
    );
    let (status, first) = post(&app, "", &token, acquire.clone()).await;
    assert_eq!(status, 200, "{first}");
    assert_eq!(first["provider"]["apiKey"], secret);
    let large_invalid = json!({"stop":"invalid","output":"x".repeat(2*1024*1024),"gatewayLog":[]});
    assert_eq!(act(&app, &first, "output", large_invalid).await.0, 400);
    assert!(first.get("grader").is_none() && first.get("expected").is_none());
    assert_eq!(act(&app, &first, "heartbeat", json!({})).await.0, 200);
    let other = post(&app, "", &token, acquire.clone()).await.1;
    let mut wrong = other.clone();
    wrong["leaseToken"] = first["leaseToken"].clone();
    assert_eq!(act(&app, &wrong, "heartbeat", json!({})).await.0, 409);
    sqlx::query("UPDATE learning_rollouts SET lease_expires_at=now() WHERE id=$1")
        .bind(
            first["rolloutId"]
                .as_str()
                .unwrap()
                .parse::<Uuid>()
                .unwrap(),
        )
        .execute(pool)
        .await
        .unwrap();
    assert_eq!(act(&app, &first, "heartbeat", json!({})).await.0, 409);
    let retry = post(&app, "", &token, acquire.clone()).await.1;
    assert_eq!(retry["rolloutId"], first["rolloutId"]);
    assert_ne!(retry["leaseToken"], first["leaseToken"]);
    let (status, grade) = act(
        &app,
        &retry,
        "output",
        json!({"output":null,"stop":"invalid-output","gatewayLog":[]}),
    )
    .await;
    assert_eq!(status, 200);
    assert_eq!(
        grade["grader"],
        json!({"type":"exact","expected":"fixture answer"})
    );
    let counts = json!({"input":1,"output":2});
    let verdict = json!({"verdict":{"passed":false,"score":0,"reasons":["Invalid provider output"]},"judgeLog":[],"tokens":{"task":counts,"judge":counts}});
    assert_eq!(act(&app, &retry, "result", verdict).await.0, 204);
    let error = json!({"error":{"code":"sandbox-start","message":"fixture"},"tokens":{"task":counts,"judge":counts}});
    assert_eq!(act(&app, &other, "result", error.clone()).await.0, 204);
    let last = post(&app, "", &token, acquire.clone()).await.1;
    assert_eq!(last["rolloutId"], other["rolloutId"]);
    assert_eq!(act(&app, &last, "result", error).await.0, 204);

    let failed:bool= sqlx::query_scalar("SELECT attempts=2 AND score IS NULL AND passed IS NULL AND error_code='sandbox-start' FROM learning_rollouts WHERE status='failed'")
        .fetch_one(pool).await.unwrap();
    assert!(failed);
    let totals: (i64, i64, i64) = sqlx::query_as(
        "SELECT rollouts,task_tokens,judge_tokens FROM learning_usage WHERE bundle_id=$1",
    )
    .bind(f.bundle)
    .fetch_one(pool)
    .await
    .unwrap();
    assert_eq!(totals, (4, 9, 9));
    let trial_rollout: Uuid = sqlx::query_scalar(
        "WITH trial AS (INSERT INTO learning_trials(project_id,bundle_id,version_id,runtime)
         SELECT r.project_id,r.bundle_id,e.version_id,r.runtime FROM learning_evaluations e
         JOIN learning_rounds r ON r.id=e.round_id WHERE e.id=$1 RETURNING id)
         INSERT INTO learning_rollouts(trial_id,task_id,rollout,input,grader)
         SELECT id,'trial',1,'null','{}' FROM trial RETURNING id",
    )
    .bind(eval)
    .fetch_one(pool)
    .await
    .unwrap();
    // A bulk admission job predates both the Try and the queued round work.
    sqlx::query("WITH bulk AS (INSERT INTO learning_trials(project_id,bundle_id,version_id,runtime,kind)
        SELECT project_id,bundle_id,version_id,runtime,'admission' FROM learning_trials WHERE id=(SELECT trial_id FROM learning_rollouts WHERE id=$1) RETURNING id)
        INSERT INTO learning_rollouts(trial_id,task_id,rollout,input,grader,created_at) SELECT id,'empty',1,'null','{}',now()-interval '1 day' FROM bulk").bind(trial_rollout).execute(pool).await.unwrap();
    let trial = post(&app, "", &token, acquire.clone()).await.1;
    assert_eq!(trial["rolloutId"], json!(trial_rollout));
    assert_eq!(trial["limits"]["judgeMaxTokens"], 64000);
    let next = post(&app, "", &token, acquire.clone()).await.1;
    assert_eq!(next["kind"], "rollout");
    executor::revoke_credential(pool, id).await.unwrap();
    assert_eq!(act(&app, &trial, "heartbeat", json!({})).await.0, 409);
    assert_eq!(post(&app, "", &token, acquire).await.0, 401);
    let leaks:bool= sqlx::query_scalar("SELECT EXISTS(SELECT FROM workspace_model_providers WHERE position($1::bytea in encrypted_key)>0) OR EXISTS(SELECT FROM learning_rollouts l WHERE strpos(to_jsonb(l)::text,$2)>0) OR EXISTS(SELECT FROM mutation_audit a WHERE strpos(to_jsonb(a)::text,$2)>0)")
        .bind(secret.as_bytes())
        .bind(secret)
        .fetch_one(pool).await.unwrap();
    assert!(!leaks);
    let entries: i64 =
        sqlx::query_scalar("SELECT count(*) FROM mutation_audit WHERE service_principal=$1")
            .bind(format!("executor:{id}"))
            .fetch_one(pool)
            .await
            .unwrap();
    assert_eq!(entries, 11);
}

/// Fixture bridge for the real-process Docker gate. Runs in its disposable cluster.
#[tokio::test]
#[ignore = "run python3 executor/tests/central_learning.py"]
async fn combined_gate_fixture() {
    let Ok(path) = std::env::var("ACCLIMATE_GATE_FIXTURE") else {
        return;
    };
    if let Ok(config) = std::env::var("ACCLIMATE_GATE_TRIALS") {
        use executor::trials::*;
        let config: Value = serde_json::from_str(&config).unwrap();
        let pool = sqlx::PgPool::connect(&common::database_url())
            .await
            .unwrap();
        let bundle = config["bundle"].as_str().unwrap().parse().unwrap();
        let project = config["workspace"].as_str().unwrap();
        let mut results = Vec::new();
        if let Some(ids) = config["ids"].as_array() {
            for id in ids {
                results.push(
                    read_trial(
                        &pool,
                        project,
                        bundle,
                        id.as_str().unwrap().parse().unwrap(),
                    )
                    .await
                    .unwrap(),
                );
            }
        } else {
            let runtime: Value =
                serde_json::from_str(&std::env::var("ACCLIMATE_GATE_RUNTIME").unwrap()).unwrap();
            let target = TrialTarget {
                project,
                bundle,
                version: config["version"].as_str().unwrap().parse().unwrap(),
                runtime: &runtime,
            };
            let mut tx = pool.begin().await.unwrap();
            for criterion in [
                "admitted",
                "reference-failed",
                "empty-passed",
                "judge-unstable",
                "no-reference",
                "no-reference-split",
            ] {
                let mut g = json!({"type":"criteria","criteria":[criterion]});
                if !criterion.starts_with("no-reference") {
                    g["reference"] = json!("answer")
                }
                results.push(json!(run_admission(&mut tx, &target, &g).await.unwrap()));
            }
            results.push(json!(queue_conversion(&mut tx,&target,&json!({"format":"rows","rows":[{"row":1,"source":"sheet#1","question":"Question","answer":"Answer"},{"row":2,"source":"sheet#2","question":"Missing answer"}]})).await.unwrap()));
            tx.commit().await.unwrap();
        }
        std::fs::write(path, json!(results).to_string()).unwrap();
        return;
    }
    let f = Fixture::new().await;
    f.enroll().await;
    let answer = std::env::var("ACCLIMATE_GATE_ANSWER").unwrap();
    let runtime: Value =
        serde_json::from_str(&std::env::var("ACCLIMATE_GATE_RUNTIME").unwrap()).unwrap();
    let round = Uuid::new_v4();
    let id = Uuid::new_v4();
    let mut tx = f.state.db.begin().await.unwrap();
    sqlx::query("INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,parent_version_id,channel,channel_revision,memory_revision,setting,runtime,task_revision) VALUES($1,$2,$3,1,'scoring_incumbent',$4,'stable',7,0,'{}',$5,1)").bind(round).bind(&f.project).bind(f.bundle).bind(f.version).bind(runtime).execute(&mut *tx).await.unwrap();
    sqlx::query("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,evolve_revision) VALUES($1,$2,'incumbent','evolve',$3,$4,1)").bind(id).bind(round).bind(f.version).bind(DIGEST).execute(&mut *tx).await.unwrap();
    for task in ["a", "b"] {
        sqlx::query(r#"INSERT INTO learning_tasks(project_id,bundle_id,task_id,"group",input,grader,source,added_revision,admission) VALUES($1,$2,$3,$3,to_jsonb($3::text),$4,'console',1,'admitted')"#)
            .bind(&f.project).bind(f.bundle).bind(task).bind(json!({"type":"exact","expected":answer})).execute(&mut *tx).await.unwrap();
    }
    executor::queue_evaluation(&mut tx, id).await.unwrap();
    tx.commit().await.unwrap();
    let schema: String = sqlx::query_scalar("SELECT current_schema()")
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    let browser = session(&f, "admin").await;
    std::fs::write(
        path,
        json!({"session":browser,"schema":schema,"evaluation":id,"workspace":f.project,"bundle":f.bundle,"version":f.version}).to_string(),
    )
    .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn trial_leases_resolve_admission_and_validate_material() {
    use executor::trials::*;
    let f = Fixture::new().await;
    f.state.runtime.ownership_acquired();
    let pool = &f.state.db;
    let identity = json!({"build":"test","sandboxRuntime":"docker","harnesses":{"chat":"1"},"runnerImage":"image"});
    let endpoint = "https://model.invalid/v1";
    let runtime =
        json!({"executor":identity,"taskModel":"task","judgeModel":"judge","baseUrl":endpoint});
    let key = executor::ProviderKey::from_hex(&"ab".repeat(32)).unwrap();
    key.store(
        pool,
        &f.project,
        endpoint,
        &["task".into(), "judge".into()],
        "hidden",
    )
    .await
    .unwrap();
    let app = executor::router(pool.clone(), Some(Arc::new(key)), f.state.runtime.clone());
    let (_, token) = executor::create_credential(pool).await.unwrap();
    verify_provider(&app, &token, &identity).await;
    let target = TrialTarget {
        project: &f.project,
        bundle: f.bundle,
        version: f.version,
        runtime: &runtime,
    };
    let mut tx = pool.begin().await.unwrap();
    let grader = json!({"type":"exact","expected":"answer"});
    let attempt = start_try(&mut tx, &target, "trial-task", &json!("question"), &grader)
        .await
        .unwrap();
    tx.commit().await.unwrap();
    sqlx::query("UPDATE learning_trials SET runtime=jsonb_set(runtime,'{executor}', to_jsonb('stale-runtime'::text)) WHERE id=$1").bind(attempt).execute(pool).await.unwrap();
    let lease = post(&app, "", &token, json!({"executor":identity})).await.1;
    assert_eq!(lease["kind"], "rollout");
    assert!(lease.get("grader").is_none());
    let output = act(
        &app,
        &lease,
        "output",
        json!({"output":"answer","stop":"completed","gatewayLog":[]}),
    )
    .await;
    assert_eq!(output.1["grader"], grader);
    let counts = json!({"input":0,"output":0});
    assert_eq!(act(&app,&lease,"result",json!({"verdict":{"passed":true,"score":1,"reasons":[]},"judgeLog":[],"tokens":{"task":counts,"judge":counts}})).await.0,204);
    let counted: i64 = sqlx::query_scalar("SELECT rollouts FROM learning_usage WHERE bundle_id=$1")
        .bind(f.bundle)
        .fetch_one(pool)
        .await
        .unwrap();
    assert_eq!(counted, 1);
    let result = read_trial(pool, &f.project, f.bundle, attempt)
        .await
        .unwrap();
    assert_eq!(result["output"], "answer");
    assert_eq!(result["verdict"]["passed"], true);
    f.ok("PUT", "", "admin", None, enrollment()).await;
    let browser = format!("console/{}", session(&f, "admin").await);
    sqlx::query("UPDATE learning_loops SET task_model='task',judge_model='judge'")
        .execute(pool)
        .await
        .unwrap();
    for outcome in [
        "admitted",
        "empty-passed",
        "reference-failed",
        "judge-unstable",
        "pending",
    ] {
        let grader = json!({"type":"criteria","criteria":["Meets requirement"],"reference":"ref"});
        let card = f
            .ok(
                "POST",
                "/tasks",
                &browser,
                None,
                json!({"input":outcome,"grader":grader}),
            )
            .await;
        for _ in 0..2 {
            let (status, lease) = post(&app, "", &token, json!({"executor":identity})).await;
            assert_eq!(status, 200, "{lease}");
            assert_eq!(lease["kind"], "grade");
            assert_eq!(lease["judgeRuns"], 3);
            for field in ["bundle", "input", "harness"] {
                assert!(lease.get(field).is_none())
            }
            let passed = if lease["output"] == "ref" {
                outcome != "reference-failed"
            } else {
                outcome == "empty-passed"
            };
            let report = if outcome == "pending" {
                json!({"error":{"code":"executor","message":"malformed"}})
            } else {
                let counts = json!({"input":0,"output":0});
                json!({"verdict":{"passed":passed,"score":if !passed {0.0} else if outcome=="judge-unstable" {2.0/3.0} else {1.0},"reasons":["Reason"],"votes":[passed,passed,passed && outcome!="judge-unstable"]},"judgeLog":[],"tokens":{"task":counts,"judge":counts}})
            };
            if outcome != "pending" {
                // One criterion and these votes cannot give a half.
                let mut impossible = report.clone();
                impossible["verdict"]["score"] = json!(0.5);
                assert_eq!(act(&app, &lease, "result", impossible).await.0, 400);
            }
            assert_eq!(act(&app, &lease, "result", report).await.0, 204);
        }
        let page = f.ok("GET", "/tasks", &browser, None, Value::Null).await;
        let checked = page["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|t| t["taskId"] == card["taskId"])
            .unwrap();
        if outcome == "pending" {
            assert_eq!(checked["admissionReason"], "check-failed");
        } else if outcome == "admitted" {
            assert_eq!(checked["admission"], outcome);
        } else {
            assert_eq!(checked["admissionReason"], outcome);
            assert_eq!(checked["admission"], "set-aside");
        }
    }
    let mut tx = pool.begin().await.unwrap();
    let material = json!({"format":"rows","rows":[{"row":4,"source":"sheet#4","q":"Hi"}]});
    let id = queue_conversion(&mut tx, &target, &material).await.unwrap();
    tx.commit().await.unwrap();
    let lease = post(&app, "", &token, json!({"executor":identity})).await.1;
    assert_eq!(lease["kind"], "conversion");
    assert_eq!(lease["material"], material);
    let mut report = json!({"cards":[{"row":8,"group":"sheet#4","input":"Hi","grader":{"type":"exact","expected":"x"},"criteriaDrafted":false}],"setAside":[],"judgeLog":[],"tokens":{"judge":{"input":10,"output":5}}});
    assert_eq!(act(&app, &lease, "result", report.clone()).await.0, 400);
    assert_eq!(
        read_trial(pool, &f.project, f.bundle, id).await.unwrap()["status"],
        "failed"
    );
    let mut tx = pool.begin().await.unwrap();
    let id = queue_conversion(&mut tx, &target, &material).await.unwrap();
    tx.commit().await.unwrap();
    let lease = post(&app, "", &token, json!({"executor":identity})).await.1;
    report["cards"][0]["row"] = json!(4);
    let mut another = report["cards"][0].clone();
    another["group"] = json!("second");
    report["cards"].as_array_mut().unwrap().push(another);
    assert_eq!(act(&app, &lease, "result", report.clone()).await.0, 204);
    assert_eq!(
        read_trial(pool, &f.project, f.bundle, id).await.unwrap()["cards"],
        report["cards"]
    );
    let receipt = f
        .ok(
            "POST",
            "/tasks/import?filename=materials.jsonl",
            "writer",
            None,
            json!({"question":"Hi","answer":"x"}),
        )
        .await;
    assert_eq!(receipt["pending"], 1);
    let path = format!("/tasks/imports/{}", receipt["importId"].as_str().unwrap());
    let lease = post(&app, "", &token, json!({"executor":identity})).await.1;
    let row = &lease["material"]["rows"][0];
    assert_eq!(row["material"]["answer"], "x");
    report["cards"].as_array_mut().unwrap().truncate(1);
    report["cards"][0]["row"] = row["row"].clone();
    report["cards"][0]["group"] = row["source"].clone();
    assert_eq!(act(&app, &lease, "result", report).await.0, 204);
    let status = f.ok("GET", &path, "reader", None, Value::Null).await;
    assert_eq!(
        (status["status"].as_str(), status["converted"].as_i64()),
        (Some("completed"), Some(1))
    );
    for _ in 0..2 {
        let lease = post(&app, "", &token, json!({"executor":identity})).await.1;
        assert_eq!(lease["kind"], "grade");
        let pass = lease["output"] == "x";
        assert_eq!(act(&app,&lease,"result",json!({"verdict":{"passed":pass,"score":u8::from(pass),"reasons":[]},"judgeLog":[],"tokens":{"task":counts,"judge":counts}})).await.0,204);
    }
    let cards = f
        .ok("GET", "/tasks?source=import", &browser, None, Value::Null)
        .await;
    assert_eq!(cards["items"][0]["admission"], "admitted");

    assert_eq!(
        post(&app, "", &token, json!({"executor":identity})).await.0,
        204
    );
    let page = f.ok("GET", "/tasks", &browser, None, Value::Null).await;
    let retried = page["items"]
        .as_array()
        .unwrap()
        .iter()
        .find(|card| card["input"] == "pending")
        .unwrap();
    assert_eq!(retried["admissionReason"], "check-failed");
}

/// PostgreSQL rejects `\u0000` in `jsonb`, so nothing on the lease path may cast stored bundle
/// bytes or bind reported model text unchecked.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn nul_characters_in_a_stored_bundle_or_model_output_do_not_stall_leasing() {
    let mut f = Fixture::new().await;
    support::prepare(&mut f).await;
    let item = f.item("evolve", 1).await;
    f.crash_worker().await;
    assert_eq!(item["versionId"], f.version.to_string());
    // A version stored before bundle validation rejected NUL.
    sqlx::query("UPDATE versions SET payload=$1 WHERE id=$2")
        .bind(&b"{\"schemaVersion\":1,\"files\":[{\"path\":\"guide.md\",\"kind\":\"instruction\",\"text\":\"a\\u0000b\"}]}\n"[..])
        .bind(f.version)
        .execute(&f.state.db)
        .await
        .unwrap();
    let app = f.internal();
    let (status, lease) = post(&app, "", &f.token, json!({"executor":Fixture::identity()})).await;
    assert_eq!(status, 200, "{lease}");
    assert_eq!(lease["bundle"]["files"][0]["text"], "a\u{0}b");

    let log = json!({"at":0,"route":"chat/completions","model":"task","status":200,"request":"a\u{0}b","response":{"text\u{0}":"c\u{0}d"},"usage":{}});
    let (status, grader) = act(
        &app,
        &lease,
        "output",
        json!({"output":"re\u{0}ply","stop":"completed","gatewayLog":[log]}),
    )
    .await;
    assert_eq!(status, 200, "{grader}");
    let rollout: Uuid = lease["rolloutId"].as_str().unwrap().parse().unwrap();
    let (output, gateway_log): (String, Value) =
        sqlx::query_as("SELECT output,gateway_log FROM learning_rollouts WHERE id=$1")
            .bind(rollout)
            .fetch_one(&f.state.db)
            .await
            .unwrap();
    assert_eq!(output, "re\u{fffd}ply");
    assert_eq!(gateway_log[0]["request"], "a\u{fffd}b");
    assert_eq!(gateway_log[0]["response"]["text\u{fffd}"], "c\u{fffd}d");

    let (status, reply) = act(
        &app,
        &lease,
        "result",
        json!({"verdict":{"score":0,"passed":false,"reasons":["judge\u{0}reason"]},"judgeLog":[{"at":0,"route":"chat/completions","model":"judge","status":200,"request":"x\u{0}","response":"y","usage":{}}],"tokens":{"task":{"input":1,"output":2},"judge":{"input":1,"output":2}}}),
    )
    .await;
    assert_eq!(status, 204, "{reply}");
    let reasons: Value = sqlx::query_scalar("SELECT reasons FROM learning_rollouts WHERE id=$1")
        .bind(rollout)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    assert_eq!(reasons, json!(["judge\u{fffd}reason"]));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn an_unreadable_stored_bundle_fails_its_rollout_and_the_next_one_is_leased() {
    let mut f = Fixture::new().await;
    support::prepare(&mut f).await;
    f.item("evolve", 1).await;
    f.crash_worker().await;
    let db = &f.state.db;
    // A try of a version whose stored bytes are not JSON is first in the queue.
    let broken = Uuid::new_v4();
    sqlx::query("INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by) VALUES($1,$2,$3,$4,$5,'test')")
        .bind(broken).bind(&f.project).bind(f.bundle).bind(DIGEST).bind(&b"{\"schemaVersion\":1,"[..])
        .execute(db).await.unwrap();
    let trial: Uuid = sqlx::query_scalar("INSERT INTO learning_trials(project_id,bundle_id,version_id,kind,runtime) SELECT project_id,bundle_id,$1,'try',runtime FROM learning_rounds RETURNING id")
        .bind(broken).fetch_one(db).await.unwrap();
    let unreadable: Uuid = sqlx::query_scalar("INSERT INTO learning_rollouts(trial_id,task_id,rollout,input,grader) VALUES($1,'try',1,'\"try\"','{\"type\":\"exact\",\"expected\":\"x\"}') RETURNING id")
        .bind(trial).fetch_one(db).await.unwrap();

    let (status, lease) = post(
        &f.internal(),
        "",
        &f.token,
        json!({"executor":Fixture::identity()}),
    )
    .await;
    assert_eq!(status, 200, "{lease}");
    assert_ne!(lease["rolloutId"], unreadable.to_string());
    assert_eq!(lease["kind"], "rollout");
    let (state, code, message): (String, Option<String>, Option<String>) =
        sqlx::query_as("SELECT status,error_code,error_message FROM learning_rollouts WHERE id=$1")
            .bind(unreadable)
            .fetch_one(db)
            .await
            .unwrap();
    assert_eq!(
        (state.as_str(), code.as_deref()),
        ("failed", Some("invalid-bundle"))
    );
    assert!(message.unwrap().contains("cannot be read"));
}

/// Dispatch queues one admission check and one conversion per lease. A source row it cannot
/// queue is set aside or failed on its own, and leases for other work go on.
#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn a_source_row_that_cannot_be_queued_does_not_stop_leasing() {
    let f = Fixture::new().await;
    f.enroll().await;
    let db = &f.state.db;
    // A grader that no longer parses, as after a protocol change, and an unrelated valid task.
    sqlx::query(r#"INSERT INTO learning_tasks(project_id,bundle_id,task_id,"group",input,grader,source,admission,added_revision)
        VALUES($1,$2,'valid','valid','"question"','{"type":"exact","expected":"answer"}','console','admitted',1),
              ($1,$2,'stored-bad','stored-bad','"question"','{"type":"retired-grader"}','console','pending',1)"#)
        .bind(&f.project).bind(f.bundle).execute(db).await.unwrap();
    // Counters say a row awaits conversion, but no row is pending.
    let import = Uuid::new_v4();
    sqlx::query("INSERT INTO learning_task_imports(id,project_id,bundle_id,source,digest,author,format,row_count) VALUES($1,$2,$3,'tickets.csv','digest','author','rows',1)")
        .bind(import).bind(&f.project).bind(f.bundle).execute(db).await.unwrap();
    let acquire = json!({"executor":Fixture::identity()});
    for _ in 0..2 {
        let trial = f
            .ok("POST", "/tasks/valid/try", "writer", None, Value::Null)
            .await["trialId"]
            .clone();
        let (status, lease) = post(&f.internal(), "", &f.token, acquire.clone()).await;
        assert_eq!(status, 200, "{lease}");
        let leased: Uuid = sqlx::query_scalar("SELECT trial_id FROM learning_rollouts WHERE id=$1")
            .bind(
                lease["rolloutId"]
                    .as_str()
                    .unwrap()
                    .parse::<Uuid>()
                    .unwrap(),
            )
            .fetch_one(db)
            .await
            .unwrap();
        assert_eq!(json!(leased), trial);
    }
    let task: (String, Option<String>, Option<Uuid>) = sqlx::query_as(
        "SELECT admission,admission_reason,admission_trial FROM learning_tasks WHERE task_id='stored-bad'",
    )
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(
        task,
        ("set-aside".into(), Some("check-failed".into()), None)
    );
    let failure: Option<String> =
        sqlx::query_scalar("SELECT failure FROM learning_task_imports WHERE id=$1")
            .bind(import)
            .fetch_one(db)
            .await
            .unwrap();
    assert_eq!(failure.as_deref(), Some("Conversion failed"));
    let queued: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM learning_trials WHERE kind IN ('admission','conversion')",
    )
    .fetch_one(db)
    .await
    .unwrap();
    assert_eq!(queued, 0);
}
