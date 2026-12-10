use super::*;
use support::{evaluate, incumbent, model, proposal, screen};

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn held_out_drops_alert_and_only_confirmed_clear_drops_revert() {
    for clear in [false, true] {
        let mut f = Fixture::new().await;
        let _server=model(&mut f,|n,data|(StatusCode::OK,match n {
            5=>screen(data,true),
            11=>json!({"samples":data["candidates"].as_array().unwrap().iter().map(|c| json!({"sample":c["sample"],"reason":"Screened","verdict":if c["sample"]==1 {"evaluate"}else{"skip"}})).collect::<Vec<_>>()}),
            12=>json!({"decision":"adopt","sample":1,"reason":"Better evolve results"}),
            _=>proposal("Regression fixture candidate","Review lacks structure"),
        })).await;
        let mut settings = enrollment();
        f.provider().await;
        settings["maxRoundsPerDay"] = json!(2);
        f.ok("PUT", "", "admin", None, settings.clone()).await;
        f.seed().await;
        f.spawn_worker();
        incumbent(&f, 1).await;
        let held = f.item("heldOut", 1).await;
        let _admin = session(&f, "admin").await;
        sqlx::query("UPDATE users SET email='admin@example.test',email_verified=true WHERE id IN (SELECT user_id FROM project_memberships WHERE role='admin')").execute(&f.state.db).await.unwrap();
        let before = [
            result("held-out-sentinel-1", 1.0),
            result("held-out-sentinel-2", 1.0),
        ];
        evaluate(&f, &held, &before).await;
        let candidate = f.item("evolve", 2).await;
        assert_eq!(candidate["role"], "candidate");
        evaluate(&f, &candidate, &[result("a", 1.0), result("b", 1.0)]).await;
        let held = f.item("heldOut", 2).await;
        let score = if clear { 0.0 } else { 0.05 };
        let after = [
            result("held-out-sentinel-1", score),
            result("held-out-sentinel-2", if clear { 0.0 } else { 1.0 }),
        ];
        evaluate(&f, &held, &after).await;
        if clear {
            f.item("heldOut", 2).await;
            let count=sqlx::query("UPDATE learning_rollouts l SET status='scored',score=(e.measurement='confirm-parent')::int,passed=e.measurement='confirm-parent' FROM learning_evaluations e WHERE e.round_id=$1 AND e.id=l.evaluation_id AND e.measurement LIKE 'confirm-%' AND l.status='queued'").bind(Uuid::parse_str(held["roundId"].as_str().unwrap()).unwrap()).execute(&f.state.db).await.unwrap().rows_affected();
            assert_eq!(count, 200);
        }
        let state = f
            .wait_for("", "reader", |v| v["waiting"] == "daily-cap")
            .await;
        assert_eq!(state["status"], "running");
        assert_eq!(state["alert"]["score"], score);
        let delivery: Option<(f64, f64)> =
            sqlx::query_as("SELECT previous_score,score FROM learning_alert_deliveries")
                .fetch_optional(&f.state.db)
                .await
                .unwrap();
        assert_eq!(delivery, clear.then_some((0.1, score)));
        assert_eq!(state["alert"]["reverted"], clear);
        assert_eq!(state["rounds"][0]["decision"], "adopted");
        assert!(!state.to_string().contains("held-out-sentinel"));
        let head: Uuid = sqlx::query_scalar(
            "SELECT version_id FROM channels WHERE bundle_id=$1 AND name='stable'",
        )
        .bind(f.bundle)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        assert_eq!(head == f.version, clear);
        if !clear {
            let request = json!({"roundId":held["roundId"],"note":"restore baseline"});
            let receipt = f
                .ok(
                    "POST",
                    "/rollback",
                    "admin",
                    Some("restore"),
                    request.clone(),
                )
                .await;
            assert!(receipt["alert"].is_null());
            assert_eq!(
                f.ok("POST", "/rollback", "admin", Some("restore"), request)
                    .await,
                receipt
            );
            let audits: i64 = sqlx::query_scalar(
                "SELECT count(*) FROM mutation_audit WHERE path LIKE '%/learning/rollback'",
            )
            .fetch_one(&f.state.db)
            .await
            .unwrap();
            assert_eq!(audits, 1);
        }
        let stale = f
            .req(
                "POST",
                "/rollback",
                "admin",
                None,
                json!({"roundId":held["roundId"]}),
            )
            .await;
        assert_eq!(stale.0, 409);
        let blocked = f
            .ok("GET", "/blocked-versions", "reader", None, Value::Null)
            .await;
        assert_eq!(blocked.as_array().unwrap().len(), 1);
        settings["maxRoundsPerDay"] = json!(3);
        f.ok("PUT", "", "admin", None, settings).await;
        let third = f
            .wait_for("/rounds", "reader", |p| {
                p["items"][0]["number"] == 3 && p["items"][0]["decision"] == "kept"
            })
            .await;
        let detail = f
            .ok(
                "GET",
                &format!("/rounds/{}", third["items"][0]["id"].as_str().unwrap()),
                "reader",
                None,
                Value::Null,
            )
            .await;
        assert_eq!(detail["trigger"], "adoption");
        assert!(
            detail["candidates"]
                .as_array()
                .unwrap()
                .iter()
                .all(|c| c["dropReason"] == "blocked-version")
        );
        assert!(!detail.to_string().contains("held-out-sentinel"));
        let usage = f.ok("GET", "/usage", "reader", None, Value::Null).await;
        assert_eq!(usage["items"][0]["optimizerTokens"], 18 * 17);
        let unblock = format!(
            "/blocked-versions/{}",
            blocked[0]["digest"].as_str().unwrap()
        );
        assert_eq!(
            f.req("DELETE", &unblock, "admin", None, Value::Null)
                .await
                .0,
            204
        );
        assert_eq!(
            f.ok("GET", "/blocked-versions", "reader", None, Value::Null)
                .await,
            json!([])
        );
    }
}

async fn monitor_scenario(scenario: &str) {
    let mut f = Fixture::new().await;
    f.enroll().await;
    f.seed().await;
    let child = Uuid::new_v4();
    sqlx::query("INSERT INTO versions(id,project_id,bundle_id,digest,payload,created_by) SELECT $1,project_id,bundle_id,$2,payload,'fixture' FROM versions WHERE id=$3")
        .bind(child).bind("ab".repeat(32)).bind(f.version).execute(&f.state.db).await.unwrap();
    let round = Uuid::new_v4();
    let kept = scenario == "kept";
    let prior = scenario != "first";
    if prior {
        sqlx::query("WITH prev AS (INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,decision,reason,parent_version_id,channel,channel_revision,task_revision,memory_revision,setting,runtime,incumbent_score,held_out_score,ended_at) VALUES(gen_random_uuid(),$1,$2,1,'completed','kept','no-candidates',$3,'stable',7,$4,0,'{}',$5,1,1,now()) RETURNING id)
            INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,status,started_at,score) SELECT gen_random_uuid(),prev.id,'retained','held_out',v.id,v.digest,'scored',now(),1 FROM prev,versions v WHERE v.id=$6")
            .bind(&f.project).bind(f.bundle).bind(f.version).bind(if scenario=="revision"{0_i64}else{1}).bind(if scenario=="runtime"{json!({"taskModel":"task","judgeModel":"old"})}else{json!({"taskModel":"task","judgeModel":"judge"})}).bind(if matches!(scenario,"revision"|"runtime"|"confirm"){f.version}else{child}).execute(&f.state.db).await.unwrap();
    }
    sqlx::query("INSERT INTO learning_rounds(id,project_id,bundle_id,number,state,parent_version_id,channel,channel_revision,task_revision,memory_revision,setting,runtime,incumbent_score) VALUES($1,$2,$3,$4,'selecting',$5,'stable',7,1,0,'{}',$6,1)")
        .bind(round).bind(&f.project).bind(f.bundle).bind(if prior{2}else{1}).bind(f.version).bind(json!({"taskModel":"task","judgeModel":"judge"})).execute(&f.state.db).await.unwrap();
    sqlx::query("INSERT INTO learning_candidates(round_id,sample) VALUES($1,1)")
        .bind(round)
        .execute(&f.state.db)
        .await
        .unwrap();
    sqlx::query("UPDATE learning_rounds SET state='scoring_held_out',decision=$2,adopted_sample=$3,adopted_version_id=$4,reason=$5,selection='{}' WHERE id=$1")
        .bind(round).bind(if kept{"kept"}else{"adopted"}).bind((!kept).then_some(1_i16)).bind((!kept).then_some(child)).bind(kept.then_some("no-candidates")).execute(&f.state.db).await.unwrap();
    if !kept {
        sqlx::query("UPDATE channels SET version_id=$1,revision=8 WHERE name='stable'")
            .bind(child)
            .execute(&f.state.db)
            .await
            .unwrap();
    }
    let cases = |passed| json!({"cases":[result("held-out-sentinel-1",passed),result("held-out-sentinel-2",passed)]});
    sqlx::query("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,status,started_at,score,report) SELECT gen_random_uuid(),$1,'retained','held_out',id,digest,'scored',now(),0,$3 FROM versions WHERE id=$2")
        .bind(round).bind(if kept{f.version}else{child}).bind(cases(0.0)).execute(&f.state.db).await.unwrap();
    let incomplete = matches!(
        scenario,
        "initial-failed" | "persistent-failure" | "executor-lost"
    );
    if incomplete {
        session(&f, "admin").await;
        sqlx::query("UPDATE users SET email='admin@example.test',email_verified=true WHERE issuer='https://fixture.example'").execute(&f.state.db).await.unwrap();
    }
    if scenario == "initial-failed" {
        sqlx::query("UPDATE learning_evaluations SET status='failed',error='rollout-failed',score=NULL WHERE round_id=$1").bind(round).execute(&f.state.db).await.unwrap();
    }
    if scenario == "confirm" {
        sqlx::query("UPDATE learning_evaluations SET report=$1 WHERE round_id<>$2")
            .bind(cases(1.0))
            .bind(round)
            .execute(&f.state.db)
            .await
            .unwrap();
        sqlx::query("INSERT INTO learning_evaluations(id,round_id,role,split,version_id,digest,measurement,status,error) SELECT gen_random_uuid(),$1,'retained','held_out',id,digest,'confirm-parent','failed','rollout-failed' FROM versions WHERE id=$2")
            .bind(round).bind(f.version).execute(&f.state.db).await.unwrap();
        sqlx::query("INSERT INTO learning_rollouts(evaluation_id,task_id,rollout,input,grader,status,error_code,attempts) SELECT id,'held-out-sentinel-'||n,k,'1','{}','failed','executor',2 FROM learning_evaluations CROSS JOIN generate_series(1,2) n CROSS JOIN generate_series(1,5) k WHERE round_id=$1 AND measurement='confirm-parent'").bind(round).execute(&f.state.db).await.unwrap();
    }
    sqlx::query("UPDATE learning_loops SET status='paused',pause_reason='operator'")
        .execute(&f.state.db)
        .await
        .unwrap();
    f.spawn_worker();
    let route = format!("/rounds/{round}");
    if incomplete {
        let lost = scenario == "executor-lost";
        tokio::time::timeout(Duration::from_secs(12),async {
            loop {
                if lost {
                    // No executor matches this round. Age the wait past its five-minute bound.
                    sqlx::query("UPDATE learning_rounds SET unmatched_since=now()-interval '6 minutes' WHERE id=$1 AND unmatched_since IS NOT NULL").bind(round).execute(&f.state.db).await.unwrap();
                } else {
                    sqlx::query("UPDATE learning_rollouts l SET status='failed',error_code='executor' FROM learning_evaluations e WHERE l.evaluation_id=e.id AND e.round_id=$1 AND e.measurement='baseline-parent' AND l.status='queued'").bind(round).execute(&f.state.db).await.unwrap();
                }
                let state=f.ok("GET",&route,"reader",None,Value::Null).await;
                if state["state"]==if lost {"failed"} else {"completed"} {
                    assert_eq!(state["reverted"],false);
                    assert!(state["heldOutError"].is_string());
                    if lost {
                        let stored: String = sqlx::query_scalar("SELECT held_out_error FROM learning_rounds WHERE id=$1").bind(round).fetch_one(&f.state.db).await.unwrap();
                        assert_eq!(stored, "no-matching-executor");
                    }
                    break;
                }
                tokio::time::sleep(Duration::from_millis(50)).await;
            }
        }).await.unwrap();
        let state = f.ok("GET", "", "reader", None, Value::Null).await;
        assert_eq!(state["status"], "paused");
        assert_eq!(
            state["alert"],
            json!({"kind":"regression-check-incomplete","roundId":round,"versionId":child})
        );
        let emails: i64 = sqlx::query_scalar(
            "SELECT count(*) FROM learning_alert_deliveries WHERE round_id=$1 AND score IS NULL",
        )
        .bind(round)
        .fetch_one(&f.state.db)
        .await
        .unwrap();
        assert_eq!(emails, 1);
        if scenario == "persistent-failure" {
            // One first run and two retries, then the check is abandoned.
            let retries: Vec<i32> = sqlx::query_scalar(
                "SELECT measurement_retries FROM learning_evaluations WHERE round_id=$1 AND measurement='baseline-parent'",
            )
            .bind(round)
            .fetch_all(&f.state.db)
            .await
            .unwrap();
            assert_eq!(retries, [2]);
        }
        return;
    }
    let state=tokio::time::timeout(Duration::from_secs(10),async {
        loop {
            let state=f.ok("GET",&route,"reader",None,Value::Null).await;
            let running:bool=sqlx::query_scalar("SELECT EXISTS(SELECT FROM learning_evaluations WHERE round_id=$1 AND version_id=$2 AND status='running')").bind(round).bind(f.version).fetch_one(&f.state.db).await.unwrap();
            if state["state"]!="scoring_held_out" || running {break state;}
            tokio::time::sleep(Duration::from_millis(30)).await;
        }
    }).await.unwrap();
    if kept {
        assert_eq!(state["state"], "completed");
        assert!(f.ok("GET", "", "reader", None, Value::Null).await["alert"].is_null());
    } else {
        assert_eq!(state["state"], "scoring_held_out");
        let completed=tokio::time::timeout(Duration::from_secs(12),async {
            loop {
                sqlx::query("UPDATE learning_rollouts l SET status='scored',passed=e.version_id=$2,score=(e.version_id=$2)::int FROM learning_evaluations e WHERE e.round_id=$1 AND l.evaluation_id=e.id AND l.status='queued'").bind(round).bind(f.version).execute(&f.state.db).await.unwrap();
                let r=f.ok("GET",&route,"reader",None,Value::Null).await;
                if r["state"]=="completed" {break r;}
                tokio::time::sleep(Duration::from_millis(40)).await;
            }
        }).await.unwrap();
        assert_eq!(completed["reverted"], true);
        assert_eq!(completed["confirmedParentScore"], 1.0);
        assert_eq!(completed["confirmedAdoptionScore"], 0.0);
    }
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_first() {
    monitor_scenario("first").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_revision() {
    monitor_scenario("revision").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_runtime() {
    monitor_scenario("runtime").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_restored() {
    monitor_scenario("restored").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_kept() {
    monitor_scenario("kept").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn monitor_confirm() {
    monitor_scenario("confirm").await;
}

#[tokio::test]
#[ignore = "requires isolated PostgreSQL"]
async fn incomplete_regression_checks_end_and_alert() {
    monitor_scenario("initial-failed").await;
    monitor_scenario("persistent-failure").await;
    monitor_scenario("executor-lost").await;
}
