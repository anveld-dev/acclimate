use super::*;
use acclimate_service::{ModelFuture, ModelOutcome, OptimizerModel, OptimizerPrompt};
use support::{NoChangeModel, await_sql, evaluate, incumbent, model, prepare, proposal, retained};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn restart_replays_all_new_states_and_keeps_if_channel_moves_after_selection() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| (StatusCode::OK, match n {
        0..=4 => proposal("Revised guide.", "The review lacks structure"),
        5 => json!({"samples":data["candidates"].as_array().unwrap().iter().map(|c| json!({
            "sample":c["sample"],"reason":"Screen decision.","verdict": if c["sample"] == 2 {"evaluate"} else {"skip"}
        })).collect::<Vec<_>>()}),
        _ => json!({"decision":"adopt","sample":2,"reason":"Adopt the revision."}),
    })).await;
    prepare(&mut f).await;
    // Hold each transition after its call output commits so the worker can
    // be restarted at that checkpoint independent of when the poll runs.
    sqlx::raw_sql(
        "
        CREATE FUNCTION test_replay_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            RAISE EXCEPTION 'fixture interrupted round advancement';
        END $$;
        CREATE TRIGGER test_proposing_guard BEFORE UPDATE ON learning_rounds FOR EACH ROW
        WHEN (OLD.state='proposing' AND NEW.state IS DISTINCT FROM OLD.state)
        EXECUTE FUNCTION test_replay_guard();
        CREATE TRIGGER test_screening_guard BEFORE UPDATE ON learning_rounds FOR EACH ROW
        WHEN (OLD.state='screening' AND NEW.state IS DISTINCT FROM OLD.state)
        EXECUTE FUNCTION test_replay_guard();",
    )
    .execute(&f.state.db)
    .await
    .unwrap();
    let item = incumbent(&f, 1).await;
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    for (kind, sample, state) in [("propose", 5, "proposing"), ("screen", 0, "screening")] {
        let query = format!("SELECT EXISTS(SELECT 1 FROM learning_rounds r JOIN learning_optimizer_calls c ON r.id=c.round_id
            WHERE r.id=$1 AND r.state='{state}' AND c.kind='{kind}' AND c.sample={sample} AND c.status='succeeded')");
        await_sql(&f, &query, id).await;
        f.crash_worker().await;
        sqlx::query(&format!(
            "DROP TRIGGER test_{state}_guard ON learning_rounds"
        ))
        .execute(&f.state.db)
        .await
        .unwrap();
        f.spawn_worker();
    }
    let candidate = f.item("evolve", 1).await;
    assert_eq!(candidate["sample"], 2);

    f.crash_worker().await;
    f.spawn_worker();
    assert_eq!(
        f.item("evolve", 1).await["evaluationId"],
        candidate["evaluationId"]
    );
    // Pause while the last survivor is running; the active round continues.
    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    // A test trigger denies the adoption step, leaving the successful select
    // output committed and forcing the same transition to replay after restart.
    sqlx::raw_sql(&format!(
        "
        CREATE FUNCTION test_adopt_guard() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN
            IF NEW.id='{id}' AND NEW.decision='adopted' THEN
                RAISE EXCEPTION 'fixture interrupted adoption';
            END IF;
            RETURN NEW;
        END $$;
        CREATE TRIGGER test_adopt_guard BEFORE UPDATE ON learning_rounds
        FOR EACH ROW EXECUTE FUNCTION test_adopt_guard();"
    ))
    .execute(&f.state.db)
    .await
    .unwrap();
    evaluate(&f, &candidate, &[result("a", 1.0), result("b", 0.0)]).await;
    await_sql(&f,"SELECT EXISTS(SELECT 1 FROM learning_optimizer_calls WHERE round_id=$1 AND kind='select' AND status='succeeded')",id).await;
    f.crash_worker().await;
    let promotions: i64 = sqlx::query_scalar("SELECT count(*) FROM promotions WHERE bundle_id=$1")
        .bind(f.bundle)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    assert_eq!(promotions, 0);
    assert_eq!(
        f.ok("GET", "/memory", "reader", None, Value::Null).await["currentRevision"],
        0
    );
    let moved = Uuid::new_v4();
    sqlx::query(
        "INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by)
        SELECT $1,project_id,$2,digest,payload,'test' FROM versions WHERE id=$3",
    )
    .bind(moved)
    .bind(f.bundle)
    .bind(f.version)
    .execute(&f.state.db)
    .await
    .unwrap();
    let reply = f.app.clone().oneshot(Request::post(format!("/v1/workspaces/{}/bundles/{}/channels/stable/releases", f.project,f.bundle))
        .header("authorization","Bearer admin").header("idempotency-key","manual-release").header("content-type","application/json")
        .body(Body::from(json!({"versionId":moved,"expectedRevision":"7","unevaluatedReason":"Manual release"}).to_string())).unwrap()).await.unwrap();
    assert_eq!(
        reply.status(),
        StatusCode::CREATED,
        "{}",
        String::from_utf8_lossy(&to_bytes(reply.into_body(), 4096).await.unwrap())
    );
    f.spawn_worker();
    let round = retained(&f, 1).await;
    assert_eq!(round["decision"], "kept");
    assert_eq!(round["reason"], "channel-moved");
    assert_eq!(round["selection"]["decision"], "adopt");
    assert_eq!(round["selection"]["sample"], 2);
    assert_eq!(
        round["evaluations"]
            .as_array()
            .unwrap()
            .iter()
            .find(|e| e["role"] == "retained")
            .unwrap()["versionId"],
        json!(moved)
    );
    assert_eq!(server.requests.lock().unwrap().len(), 7);
    assert_eq!(
        f.ok("GET", "/memory", "reader", None, Value::Null).await["currentRevision"],
        0
    );
    sqlx::raw_sql(
        "DROP TRIGGER test_adopt_guard ON learning_rounds; DROP FUNCTION test_adopt_guard()",
    )
    .execute(&f.state.db)
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn failed_survivor_is_skipped_and_failed_held_out_completes() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |n, data| (StatusCode::OK, if n < 5 {
        proposal("Revised guide.", "The review lacks structure")
    } else {
        json!({"samples":data["candidates"].as_array().unwrap().iter().map(|c| json!({
            "sample":c["sample"],"reason":"Screen decision.","verdict": if c["sample"] == 1 {"evaluate"} else {"skip"}
        })).collect::<Vec<_>>()})
    })).await;
    prepare(&mut f).await;
    incumbent(&f, 1).await;
    let candidate = f.item("evolve", 1).await;

    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    sqlx::query(
        "UPDATE learning_rollouts SET status='failed',error_code='executor',attempts=2 WHERE evaluation_id=$1",
    )
    .bind(Uuid::parse_str(candidate["evaluationId"].as_str().unwrap()).unwrap())
    .execute(&f.state.db)
    .await
    .unwrap();
    let held = f.item("heldOut", 1).await;
    sqlx::query("UPDATE learning_rollouts SET status='failed',error_code='executor',attempts=2 WHERE evaluation_id=$1").bind(Uuid::parse_str(held["evaluationId"].as_str().unwrap()).unwrap()).execute(&f.state.db).await.unwrap();
    let round = f
        .wait_for(&round_route(&candidate), "reader", |r| {
            r["state"] == "completed"
        })
        .await;
    assert_eq!(round["heldOutError"], "held-out-evaluation-failed");
    assert!(f.ok("GET", "", "reader", None, Value::Null).await["alert"].is_null());
    assert_eq!(round["reason"], "no-evaluated-candidates");
    assert_eq!(round["candidates"][0]["status"], "evaluation_failed");
    assert_eq!(server.requests.lock().unwrap().len(), 6);
}

#[derive(Default)]
struct BlockFirstCall {
    requests: std::sync::atomic::AtomicUsize,
    replied: std::sync::atomic::AtomicUsize,
    entered: tokio::sync::Notify,
    release: tokio::sync::Notify,
}

impl OptimizerModel for BlockFirstCall {
    fn model(&self) -> &str {
        "fixture"
    }
    fn complete<'a>(&'a self, prompt: &'a OptimizerPrompt) -> ModelFuture<'a> {
        assert!(
            prompt
                .system
                .contains("Propose one focused, general change"),
            "no survivors were expected"
        );
        Box::pin(async {
            if self
                .requests
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst)
                == 0
            {
                self.entered.notify_one();
                self.release.notified().await;
            }
            self.replied
                .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            ModelOutcome::ok(
                proposal(
                    "Review the supplied diff and support every finding.\n",
                    "A fixture diagnosis",
                )
                .to_string(),
                0,
            )
        })
    }
}

/// Starts a round whose first proposal call to reach the model blocks there. The proposals run
/// concurrently, so the blocked call can be any sample. This waits until the other four have
/// succeeded and returns the blocked sample.
async fn blocked_proposal() -> (Fixture, Arc<BlockFirstCall>, Value, i16) {
    let mut f = Fixture::new().await;
    let model = Arc::new(BlockFirstCall::default());
    f.state.optimizer = Some(model.clone());
    prepare(&mut f).await;
    let item = incumbent(&f, 1).await;
    // The claim is visible in PostgreSQL before the task enters the model.
    tokio::time::timeout(Duration::from_secs(60), model.entered.notified())
        .await
        .expect("first proposal did not enter the model");
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    await_sql(
        &f,
        "SELECT count(*) FILTER (WHERE status='succeeded')=4 AND count(*) FILTER (WHERE status='running')=1
         FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose'",
        id,
    )
    .await;
    let sample = sqlx::query_scalar(
        "SELECT sample FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose' AND status='running'",
    )
    .bind(id)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    (f, model, item, sample)
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn orphan_claim_requeues_and_exhausted_claim_fails() {
    {
        let (mut f, _, item, sample) = blocked_proposal().await;
        let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
        let digest: String = sqlx::query_scalar(
            "SELECT input_digest FROM learning_optimizer_calls
             WHERE round_id=$1 AND kind='propose' AND sample=$2 AND status='running' AND attempts=1",
        )
        .bind(id)
        .bind(sample)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        f.crash_worker().await;
        f.ok("POST", "/pause", "admin", None, Value::Null).await;
        f.spawn_worker();
        await_sql(&f,&format!("SELECT EXISTS(SELECT 1 FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose' AND sample={sample} AND status='succeeded' AND attempts=2)"),id).await;
        let recovered_digest: String = sqlx::query_scalar(
            "SELECT input_digest FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose' AND sample=$2",
        )
        .bind(id)
        .bind(sample)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        assert_eq!(recovered_digest, digest);
        // The calls that finished were not claimed again.
        let attempts: Vec<i32> = sqlx::query_scalar(
            "SELECT attempts FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose' AND sample<>$2",
        )
        .bind(id)
        .bind(sample)
        .fetch_all(&f.state.db)
        .await
        .unwrap();
        assert_eq!(attempts, [1; 4]);
        f.crash_worker().await;
    }

    // Give the exhausted claim its own round so advancement can never
    // consume a success before we set up the orphan at its attempt limit.
    let (mut f, _, item, sample) = blocked_proposal().await;
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    f.crash_worker().await;
    f.ok("POST", "/pause", "admin", None, Value::Null).await;
    let digest: String = sqlx::query_scalar(
        "UPDATE learning_optimizer_calls SET attempts=3
         WHERE round_id=$1 AND kind='propose' AND sample=$2 AND status='running' AND attempts=1
         RETURNING input_digest",
    )
    .bind(id)
    .bind(sample)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    f.spawn_worker();
    let doc = retained(&f, 1).await;
    assert_eq!(
        doc["candidates"][sample as usize - 1]["dropReason"],
        "provider-failed"
    );
    let status: (String,String,i32) = sqlx::query_as("SELECT error,input_digest,attempts FROM learning_optimizer_calls WHERE round_id=$1 AND sample=$2")
        .bind(id).bind(sample).fetch_one(&f.state.db).await.unwrap();
    assert_eq!(status, ("attempt limit reached".into(), digest, 3));
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn live_call_is_not_requeued_and_late_reply_after_stop_is_discarded() {
    let (f, model, item, sample) = blocked_proposal().await;
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    tokio::time::sleep(Duration::from_millis(400)).await; // cross a 250 ms sweep while the provider is blocked
    let claim: (String, i32) = sqlx::query_as(
        "SELECT status,attempts FROM learning_optimizer_calls WHERE round_id=$1 AND kind='propose' AND sample=$2",
    )
    .bind(id)
    .bind(sample)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(claim, ("running".into(), 1));
    f.ok("POST", "/stop", "admin", None, Value::Null).await;
    model.release.notify_one();
    let doc = f
        .wait_for(&round_route(&item), "reader", |r| r["state"] == "stopped")
        .await;
    assert_eq!(
        doc["candidates"][sample as usize - 1]["status"],
        "generating"
    );
    let state: (String, String, i32, Option<Value>) = sqlx::query_as(
        "SELECT status,error_code,attempts,output FROM learning_optimizer_calls WHERE round_id=$1 AND sample=$2",
    )
    .bind(id)
    .bind(sample)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(state, ("failed".into(), "cancelled".into(), 1, None));
    // Wait for the released reply, then check that it changed nothing.
    tokio::time::timeout(Duration::from_secs(10), async {
        while model.replied.load(std::sync::atomic::Ordering::SeqCst) < 5 {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("the blocked call replied after release");
    tokio::time::sleep(Duration::from_millis(200)).await;
    let after: (String, String, i32, Option<Value>) = sqlx::query_as(
        "SELECT status,error_code,attempts,output FROM learning_optimizer_calls WHERE round_id=$1 AND sample=$2",
    )
    .bind(id)
    .bind(sample)
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(after, state);
    assert_eq!(model.requests.load(std::sync::atomic::Ordering::SeqCst), 5);
    assert_eq!(
        f.ok("GET", "/memory", "reader", None, Value::Null).await["currentRevision"],
        0
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn history_keeps_all_same_setting_rounds_and_omits_held_out_data() {
    let mut f = Fixture::new().await;
    let server = model(&mut f, |_, _| (StatusCode::PAYLOAD_TOO_LARGE, json!({}))).await;
    f.enroll().await;
    f.seed().await;
    // A scored Try with a recognizable task, answer and trace must stay out
    // of the entire optimizer request, including history and improvement memory.
    sqlx::query("WITH trial AS (INSERT INTO learning_trials(project_id,bundle_id,version_id,runtime,kind)
        VALUES($1,$2,$3,jsonb_build_object('taskModel','task','judgeModel','judge'),'try') RETURNING id)
        INSERT INTO learning_rollouts(trial_id,task_id,rollout,input,grader,status,score,passed,output,gateway_log)
        SELECT id,'trial-only-sentinel',1,'null','{}','scored',1,true,'trial-only-sentinel','[\"trial-only-sentinel\"]' FROM trial")
        .bind(&f.project).bind(f.bundle).bind(f.version).execute(&f.state.db).await.unwrap();
    let setting = enrollment()["setting"].clone();
    for (first, last, pin) in [
        (1, 60, setting.clone()),
        (
            61,
            61,
            json!({"domain":"support","benchmark":"v3","policyModel":"other"}),
        ),
    ] {
        sqlx::query("INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,decision,reason,parent_version_id,
            channel,channel_revision,task_revision,memory_revision,setting,incumbent_score,held_out_error,ended_at)
            SELECT gen_random_uuid(),$1,$2,n,'completed','kept','no-candidates',$3,'stable',7,1,0,$4,0,'held-out-sentinel',now()
            FROM generate_series($5::int,$6::int) n")
            .bind(&f.project).bind(f.bundle).bind(f.version).bind(pin)
            .bind(first).bind(last).execute(&f.state.db).await.unwrap();
    }
    sqlx::query("INSERT INTO learning_candidates(round_id,sample,status,rationale,diagnosis,changes,scan)
        SELECT id,1,'generated',repeat('x',10000),'{\"problem\":{\"new\":\"Fixture\"},\"predicted\":[]}',
        '{\"edits\":[],\"files\":[]}', '{\"clean\":true,\"findings\":[]}'
        FROM learning_rounds WHERE bundle_id=$1")
        .bind(f.bundle).execute(&f.state.db).await.unwrap();
    sqlx::query("UPDATE learning_loops SET next_round=62,resumed_at=now(),max_rounds_per_day=65 WHERE bundle_id=$1")
        .bind(f.bundle)
        .execute(&f.state.db)
        .await
        .unwrap();
    f.spawn_worker();
    let item = incumbent(&f, 62).await;
    f.wait_for(&round_route(&item), "reader", |r| r["state"] == "failed")
        .await;
    let requests = server.requests.lock().unwrap();
    // The first overflow fails the round. Calls already in flight, at most three, still reached
    // the provider, and all of them carried the same input.
    assert!((1..=3).contains(&requests.len()), "{}", requests.len());
    assert!(requests.iter().all(|request| *request == requests[0]));
    assert!(!requests[0].to_string().contains("trial-only-sentinel"));
    let history = requests[0]["history"].as_array().unwrap();
    assert_eq!(history.len(), 60);
    for (i, item) in history.iter().enumerate() {
        assert_eq!(item["round"], i + 1);
        assert_eq!(
            item["candidates"][0]["rationale"].as_str().unwrap().len(),
            10_000
        );
        assert_eq!(item["setting"], setting);
    }
    assert!(
        !serde_json::to_string(history)
            .unwrap()
            .contains("held-out-sentinel")
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL; run scripts/productization/rust_tests.py"]
async fn restart_with_another_model_leaves_the_pinned_round_unmixed() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
    let item = f.item("evolve", 1).await;
    f.crash_worker().await;
    f.state.optimizer = Some(Arc::new(NoChangeModel("replacement")));
    let id = Uuid::parse_str(item["roundId"].as_str().unwrap()).unwrap();
    f.spawn_worker();
    evaluate(&f, &item, &[result("a", 0.0), result("b", 0.0)]).await;
    let round = f
        .wait_for(&round_route(&item), "reader", |r| r["state"] == "failed")
        .await;
    assert_eq!(round["optimizerModel"], "fixture");
    assert_eq!(round["reason"], "optimizer-unavailable");
    let errors: Vec<String> = sqlx::query_scalar(
        "SELECT error FROM learning_optimizer_calls WHERE round_id=$1 ORDER BY sample",
    )
    .bind(id)
    .fetch_all(&f.state.db)
    .await
    .unwrap();
    assert_eq!(errors, vec!["model changed"; 5]);
}
