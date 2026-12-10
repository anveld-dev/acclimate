use super::*;

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn start_and_resume_require_a_configured_optimizer() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.admit_tasks().await;
    f.set_optimizer(None);
    let refused = |reply: (u16, Value)| {
        assert_eq!(reply.0, 409, "{}", reply.1);
        assert_eq!(reply.1["error"]["code"], "optimizer-required");
        let message = reply.1["error"]["message"].as_str().unwrap();
        for setting in [
            "ACCLIMATE_MODEL_ENDPOINT",
            "ACCLIMATE_MODEL_TOKEN",
            "ACCLIMATE_MODEL",
        ] {
            assert!(message.contains(setting), "{message}");
        }
    };
    let untouched = async |f: &Fixture, started: bool| {
        let document = f.ok("GET", "", "reader", None, Value::Null).await;
        assert_eq!(document["optimizerConfigured"], false);
        assert_eq!(document["status"], "paused");
        assert_eq!(document["pauseReason"], "operator");
        assert!(document["activeRound"].is_null());
        let (began, rounds): (bool, i64) = sqlx::query_as(
            "SELECT started_at IS NOT NULL,(SELECT count(*) FROM learning_rounds) FROM learning_loops",
        )
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        assert_eq!((began, rounds), (started, 0));
    };
    untouched(&f, false).await;
    refused(f.req("POST", "/start", "admin", None, Value::Null).await);
    untouched(&f, false).await;

    f.set_optimizer(Some(Arc::new(support::NoChangeModel("fixture"))));
    let document = f.ok("GET", "", "reader", None, Value::Null).await;
    assert_eq!(document["optimizerConfigured"], true);
    let started = f.ok("POST", "/start", "admin", None, Value::Null).await;
    assert_eq!(
        (&started["status"], &started["optimizerConfigured"]),
        (&json!("running"), &json!(true))
    );
    f.ok("POST", "/pause", "admin", None, Value::Null).await;

    f.set_optimizer(None);
    refused(f.req("POST", "/resume", "admin", None, Value::Null).await);
    untouched(&f, true).await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn start_floor_pauses_on_loss_and_allows_active_round_to_finish() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.announce().await;
    sqlx::query("UPDATE learning_loops SET task_revision=1")
        .execute(&f.state.db)
        .await
        .unwrap();
    for (table, count) in [("learning_tasks", 20), ("learning_held_out_tasks", 19)] {
        sqlx::query(&format!(r#"INSERT INTO {table}(project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,added_revision)
            SELECT $1,$2,'floor-'||i,i::text,'null','{{}}','console','operator','admitted',1 FROM generate_series(1,$3::int) i"#))
            .bind(&f.project).bind(f.bundle).bind(count).execute(&f.state.db).await.unwrap();
    }
    let (status, error) = f.req("POST", "/start", "admin", None, Value::Null).await;
    assert_eq!(status, 409);
    assert!(error.to_string().contains("tasks-required"));
    sqlx::query(r#"INSERT INTO learning_held_out_tasks(project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,added_revision)
        VALUES($1,$2,'secret-held-task','secret','"private"','{}','console','operator','admitted',1)"#)
        .bind(&f.project).bind(f.bundle).execute(&f.state.db).await.unwrap();
    let started = f.ok("POST", "/start", "admin", None, Value::Null).await;
    assert_eq!(started["admittedHeldOut"], 20);
    assert!(!started.to_string().contains("secret-held-task"));
    f.spawn_worker();
    let first = f.item("evolve", 1).await;
    f.ok(
        "PATCH",
        "/tasks/floor-1",
        "writer",
        None,
        json!({"grader":{"type":"exact","expected":"updated"}}),
    )
    .await;
    sqlx::query("UPDATE executor_credentials SET last_seen_at=now()-interval '2 minutes'")
        .execute(&f.state.db)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(5), async {
        loop {
            if sqlx::query_scalar::<_, bool>(
                "SELECT unmatched_since IS NOT NULL FROM learning_rounds WHERE number=1",
            )
            .fetch_one(&f.state.db)
            .await
            .unwrap()
            {
                break;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(
        f.ok("GET", "", "reader", None, Value::Null).await["status"],
        "running"
    );
    f.ok("DELETE", "/tasks/floor-1", "writer", None, Value::Null)
        .await;
    let paused = f
        .wait_for("", "reader", |r| r["pauseReason"] == "tasks-required")
        .await;
    assert_eq!(paused["activeRound"]["id"], first["roundId"]);
    assert_eq!(paused["activeRound"]["trigger"], "start");
    assert_eq!(
        f.req("POST", "/resume", "admin", None, Value::Null).await.0,
        409
    );
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn retry_idles_then_task_change_wakes_after_rolling_cap() {
    let mut f = Fixture::new().await;
    f.provider().await;
    let mut input = enrollment();
    input["maxRoundsPerDay"] = json!(2);
    f.ok("PUT", "", "admin", None, input).await;
    f.seed().await;
    f.spawn_worker();
    let first = f.item("evolve", 1).await;
    support::evaluate(&f, &first, &[]).await;
    let held = f.item("heldOut", 1).await;
    support::evaluate(&f, &held, &[]).await;
    let idle = f
        .wait_for("", "reader", |r| r["waiting"] == "no-new-evidence")
        .await;
    assert_eq!(idle["rounds"][0]["trigger"], "retry");
    assert_eq!(idle["rounds"][0]["incumbentReused"], true);
    assert!(!idle.to_string().contains("private-id"));
    sqlx::query("UPDATE learning_held_out_tasks SET admission_revision=2 WHERE task_id='held-out-sentinel-1'").execute(&f.state.db).await.unwrap();
    sqlx::query("UPDATE learning_loops SET task_revision=2")
        .execute(&f.state.db)
        .await
        .unwrap();
    // Task revisions that change while the loop is idle must not re-score the channel head.
    let measured =
        "SELECT (SELECT count(*) FROM learning_evaluations)+(SELECT count(*) FROM learning_trials)";
    let before: i64 = sqlx::query_scalar(measured)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    for revision in 3..8 {
        sqlx::query("UPDATE learning_loops SET task_revision=$1")
            .bind(i64::from(revision))
            .execute(&f.state.db)
            .await
            .unwrap();
        // The worker ticks every 25 ms, so the window covers several ticks.
        tokio::time::sleep(Duration::from_millis(80)).await;
    }
    let after: i64 = sqlx::query_scalar(measured)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
    assert_eq!(after, before);
    assert_eq!(
        f.ok("GET", "", "reader", None, Value::Null).await["rounds"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    sqlx::query("UPDATE learning_tasks SET retired_revision=2 WHERE task_id IN ('extra-3','extra-4','extra-5','extra-6','extra-7')").execute(&f.state.db).await.unwrap();
    sqlx::query(r#"INSERT INTO learning_tasks(project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,added_revision)
        SELECT project_id,bundle_id,task_id,"group",input,grader,source,confirmed_by,admission,2 FROM learning_tasks WHERE retired_revision=2"#).execute(&f.state.db).await.unwrap();
    sqlx::query("UPDATE learning_loops SET task_revision=2")
        .execute(&f.state.db)
        .await
        .unwrap();
    f.wait_for("", "reader", |r| r["waiting"] == "daily-cap")
        .await;
    sqlx::query("UPDATE learning_rounds SET created_at=now()-interval '25 hours' WHERE bundle_id=$1 AND number=1").bind(f.bundle).execute(&f.state.db).await.unwrap();
    let wake = f
        .wait_for("", "reader", |r| {
            r["activeRound"]["trigger"] == "task-change"
        })
        .await;
    assert_eq!(wake["activeRound"]["incumbentReused"], false);
    let usage = f.ok("GET", "/usage", "reader", None, Value::Null).await;
    assert_eq!(usage["items"][0]["rounds"], 3);
    assert_eq!(usage["items"][0]["rollouts"], 200);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn two_exhausted_leases_fail_the_incumbent_and_pause_after_three_rounds() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
    for number in 1..=3 {
        let item = f.item("evolve", number).await;
        support::fail_rollout(&f, "executor", "fixture").await;
        let round = f
            .wait_for(&round_route(&item), "reader", |r| r["state"] == "failed")
            .await;
        assert_eq!(round["reason"], "incumbent-evaluation-failed");
    }
    let state = f.ok("GET", "", "reader", None, Value::Null).await;
    assert_eq!(state["pauseReason"], "failed-rounds");
    let open: i64 = sqlx::query_scalar(
        "SELECT count(*) FROM learning_rollouts WHERE status IN ('queued','running','grading')",
    )
    .fetch_one(&f.state.db)
    .await
    .unwrap();
    assert_eq!(open, 0);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn next_round_pins_the_identity_the_executor_last_declared() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
    f.item("evolve", 1).await;
    let app = f.internal();
    let lease = support::post(&app, "", &f.token, json!({"executor":Fixture::identity()}))
        .await
        .1;
    assert_eq!(lease["kind"], "rollout");
    // The executor restarts on a new build while the lease it took before is still unexpired.
    let mut restarted = Fixture::identity();
    restarted["build"] = json!("restarted");
    sqlx::query("UPDATE executor_credentials SET runtime=$1,last_seen_at=now()")
        .bind(&restarted)
        .execute(&f.state.db)
        .await
        .unwrap();
    sqlx::query("UPDATE learning_rounds SET state='failed',reason='incumbent-evaluation-failed',ended_at=now()")
        .execute(&f.state.db)
        .await
        .unwrap();
    let pinned = tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            let next: Option<Value> = sqlx::query_scalar(
                "SELECT runtime->'executor' FROM learning_rounds WHERE number=2",
            )
            .fetch_optional(&f.state.db)
            .await
            .unwrap();
            if let Some(next) = next {
                break next;
            }
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(pinned, restarted);
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn stranded_round_expires_without_pausing() {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    f.spawn_worker();
    let item = f.item("evolve", 1).await;
    let app = f.internal();
    let lease = support::post(&app, "", &f.token, json!({"executor":Fixture::identity()}))
        .await
        .1;
    assert_eq!(lease["kind"], "rollout");
    sqlx::query("UPDATE executor_credentials SET last_seen_at=now()-interval '10 minutes'")
        .execute(&f.state.db)
        .await
        .unwrap();
    assert_eq!(
        support::act(&app, &lease, "heartbeat", json!({})).await.0,
        200
    );
    assert!(
        sqlx::query_scalar::<_, bool>(
            "SELECT last_seen_at>now()-interval '1 minute' FROM executor_credentials"
        )
        .fetch_one(&f.state.db)
        .await
        .unwrap()
    );
    sqlx::query("UPDATE executor_credentials SET last_seen_at=now()-interval '10 minutes'")
        .execute(&f.state.db)
        .await
        .unwrap();
    sqlx::query("UPDATE learning_rounds SET unmatched_since=now()-interval '6 minutes'")
        .execute(&f.state.db)
        .await
        .unwrap();
    tokio::time::timeout(Duration::from_secs(10), async {
        while !sqlx::query_scalar::<_, bool>(
            "SELECT unmatched_since IS NULL AND state='scoring_incumbent' FROM learning_rounds",
        )
        .fetch_one(&f.state.db)
        .await
        .unwrap()
        {
            tokio::time::sleep(Duration::from_millis(40)).await;
        }
    })
    .await
    .unwrap();
    sqlx::query("UPDATE learning_rollouts SET lease_expires_at=now() WHERE status='running'")
        .execute(&f.state.db)
        .await
        .unwrap();
    sqlx::query("UPDATE executor_credentials SET last_seen_at=now()-interval '10 minutes'")
        .execute(&f.state.db)
        .await
        .unwrap();
    // A worker tick that read the executor as present just before the updates above can still
    // clear the wait afterwards. Keep ageing it until the round ends.
    let failed = tokio::time::timeout(Duration::from_secs(30), async {
        loop {
            sqlx::query("UPDATE learning_rounds SET unmatched_since=now()-interval '6 minutes' WHERE state<>'failed'")
                .execute(&f.state.db)
                .await
                .unwrap();
            let round = f
                .ok("GET", &round_route(&item), "reader", None, Value::Null)
                .await;
            if round["state"] == "failed" {
                break round;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
    })
    .await
    .unwrap();
    assert_eq!(failed["reason"], "no-matching-executor");
    let state = f
        .wait_for("", "reader", |r| r["waiting"] == "no-executor")
        .await;
    assert_eq!(state["status"], "running");
    assert_eq!(
        sqlx::query_scalar::<_, i32>("SELECT failed_rounds FROM learning_loops")
            .fetch_one(&f.state.db)
            .await
            .unwrap(),
        0
    );
    sqlx::query("UPDATE workspace_model_providers SET allowed_models=ARRAY['judge']")
        .execute(&f.state.db)
        .await
        .unwrap();
    f.wait_for("", "reader", |r| r["waiting"] == "models-not-allowed")
        .await;
}
