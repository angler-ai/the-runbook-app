mod support;
use runbook_core::{ExecutionStore, actor::begin_actor, control::cancel, retention::RunStore};
use runbook_engine::{Event, RecordedCost};
use runbook_model::ActorRef;
use runbook_store_conformance::{
    parity,
    portable::{self, exe, human, p},
};
use support::factory::with_factory;

const SOURCE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec: {steps: [{id: work, title: Work}]}";

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn backfill_races_and_late_correction_survive_deletion() {
    with_factory(check_backfill).await;
}

async fn check_backfill(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    let store = f.fresh_store(p()).await;
    let dir = f.fresh_directory();
    portable::directory(&dir).await;
    parity::publish(&store, 1, "check", SOURCE, 1).await;
    portable::start(&store, &dir, &p(), 1, 1).await;
    let id = exe(1);
    let mut w = begin_actor(&store, &dir, p(), &id).await.unwrap();
    let sr = w.runtime.state.steps[0].id.clone().unwrap();
    let claim: runbook_model::ClaimId = "clm_00000000000000000000000001".parse().unwrap();
    let owner = ActorRef::Agent {
        principal_id: "runner:rn_00000000000000000000000001".into(),
        session_id: claim.to_string(),
        name: "hidden".into(),
        model: None,
        service_attribution: None,
    };
    for event in [
        Event::StepClaimed {
            step_run_id: sr.clone(),
            agent_version_id: Some("v".into()),
            claim_id: Some(claim.clone()),
        },
        Event::StepClaimReleased {
            step_run_id: sr.clone(),
            reason: None,
        },
        Event::StepCostReported {
            step_run_id: sr.clone(),
            claim_id: Some(claim.clone()),
            cost: RecordedCost {
                model_micro_usd: 100,
                ..Default::default()
            },
        },
    ] {
        w.append(event, owner.clone()).unwrap();
    }
    store.commit(w.into_commit()).await?;
    let (a, b) = tokio::join!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10),
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
    );
    assert_eq!(a?.refreshed + b?.refreshed, 1);
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        0
    );
    let sql = f.admin.client();
    {
        use runbook_core::{catalog::CatalogStore, search::RunFilters};
        let kind: String = sql
            .query_one("SELECT start_kind FROM runbook.analytics_run", &[])
            .await
            .unwrap()
            .get(0);
        let page = store
            .search_runs(
                RunFilters {
                    trigger: Some(kind),
                    ..Default::default()
                },
                None,
                25,
            )
            .await?;
        assert_eq!(page.runs.len(), 1);
        assert_eq!(page.runs[0].execution_id, id);
    }
    let first: i64 = sql
        .query_one("SELECT at_ms FROM runbook.analytics_cost", &[])
        .await
        .unwrap()
        .get(0);
    let w = begin_actor(&store, &dir, p(), &id).await.unwrap();
    cancel(&store, w, &human(4), None).await.unwrap();
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        1
    );
    let mut w = begin_actor(&store, &dir, p(), &id).await.unwrap();
    w.append(
        Event::StepCostAdjusted {
            step_run_id: sr,
            claim_id: claim,
            reservation_id: "r".into(),
            version: 1,
            total_micro_usd: 23,
        },
        owner,
    )
    .unwrap();
    store.commit(w.into_commit()).await?;
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        1
    );
    sql.batch_execute("UPDATE runbook.run_summary SET sequence=sequence-1")
        .await
        .unwrap();
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        0
    );
    store.delete_execution(&id, "person").await?;
    let row=sql.query_one("SELECT at_ms,model_micro_usd FROM runbook.analytics_cost JOIN runbook.analytics_step USING(execution_id,step_run_id) JOIN runbook.analytics_run USING(execution_id)",&[]).await.unwrap();
    assert_eq!((row.get::<_, i64>(0), row.get::<_, i64>(1)), (first, 23));
    Ok(())
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn broken_run_backs_off_and_parks_without_starving_others() {
    with_factory(check_retry_schedule).await;
}

async fn check_retry_schedule(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    let store = f.fresh_store(p()).await;
    let dir = f.fresh_directory();
    portable::directory(&dir).await;
    parity::publish(&store, 1, "check", SOURCE, 1).await;
    for n in 1..=2 {
        portable::start(&store, &dir, &p(), n, 1).await;
    }
    let sql = f.admin.client();
    let original: String = sql
        .query_one(
            "SELECT body FROM runbook.execution_start WHERE execution_id=$1",
            &[&exe(1).as_str()],
        )
        .await
        .unwrap()
        .get(0);
    sql.execute(
        "UPDATE runbook.execution_start SET body='broken' WHERE execution_id=$1",
        &[&exe(1).as_str()],
    )
    .await
    .unwrap();
    for (i, seconds) in [60, 300, 1800, 7200, 21600, 86400, 86400]
        .into_iter()
        .enumerate()
    {
        sql.batch_execute("UPDATE runbook.analytics_due SET due_ms=0")
            .await
            .unwrap();
        let (a, b) = tokio::join!(
            runbook_store_postgres::analytics::refresh(&f.config, None, 10),
            runbook_store_postgres::analytics::refresh(&f.config, None, 10)
        );
        assert_eq!(a?.refreshed + b?.refreshed, usize::from(i == 0));
        assert_eq!(
            runbook_store_postgres::analytics::refresh(&f.config, None, 10)
                .await?
                .refreshed,
            0
        );
        let row=sql.query_one(
                "SELECT failures, due_ms-floor(extract(epoch FROM statement_timestamp())*1000)::bigint FROM runbook.analytics_due",
                &[]).await.unwrap();
        assert_eq!(row.get::<_, i32>(0), (i as i32 + 1).min(6));
        let remaining = row.get::<_, i64>(1);
        assert!(
            (seconds * 1000 - 10000..=seconds * 1000).contains(&remaining),
            "unexpected retry delay {remaining} ms"
        );
    }
    sql.execute(
        "UPDATE runbook.execution_start SET body=$1 WHERE execution_id=$2",
        &[&original, &exe(1).as_str()],
    )
    .await
    .unwrap();
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        0
    );
    sql.batch_execute("UPDATE runbook.analytics_due SET due_ms=0")
        .await
        .unwrap();
    assert_eq!(
        runbook_store_postgres::analytics::refresh(&f.config, None, 10)
            .await?
            .refreshed,
        1
    );
    assert!(
        sql.query("SELECT 1 FROM runbook.analytics_due WHERE failures>0", &[])
            .await
            .unwrap()
            .is_empty()
    );
    Ok(())
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn stop_only_after_three_consecutive_object_store_errors() {
    use runbook_store_objects::ObjectStorage;
    use std::sync::Arc;
    with_factory(async |f| {
        let storage = Arc::new(ObjectStorage::new(
            Arc::new(object_store::memory::InMemory::new()),
            "runbook/",
        ));
        let store = f.fresh_store(p()).await.with_objects(Some(storage.clone()));
        let dir = f.fresh_directory();
        portable::directory(&dir).await;
        parity::publish(&store, 1, "check", SOURCE, 1).await;
        for n in 1..=5 {
            portable::start(&store, &dir, &p(), n, 1).await;
        }
        let c = f.admin.client();
        let result = runbook_store_postgres::analytics::refresh(&f.config, None, 10).await;
        assert_eq!(
            c.query("SELECT 1 FROM runbook.analytics_due WHERE failures=1", &[])
                .await
                .unwrap()
                .len(),
            3
        );
        assert_eq!(result?.outage.unwrap().1, "object.not_configured");
        f.admin
            .client()
            .batch_execute("UPDATE runbook.analytics_due SET due_ms=0")
            .await
            .unwrap();
        assert_eq!(
            runbook_store_postgres::analytics::refresh(&f.config, Some(storage), 10)
                .await?
                .refreshed,
            5
        );
        Ok(())
    })
    .await
}

use runbook_model::analytics_api::{AnalyticsQuery, DIMENSIONS, SORTS};
use runbook_store_postgres::analytics::query;

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn analytics_counting_filters_splits_and_dst() {
    with_factory(check_queries).await;
}

async fn check_queries(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    portable::directory(&f.fresh_directory()).await;
    let org = p().org_id;
    let sql = f.admin.client();
    let project = p().project_id.to_string();
    sql.batch_execute(&format!("
        INSERT INTO runbook.analytics_run(execution_id,org_id,project_id,runbook_id,sequence,status,start_kind,created_at_ms,duration_ms,completed_at_ms)
        SELECT id,'{org}','{project}','rb',1,status,'schedule',extract(epoch FROM ts::timestamptz)*1000,100,1 FROM (VALUES
        ('one','succeeded','2026-11-01 07:00Z'),('two','failed','2026-11-02 07:59Z'),
        ('three','cancelled','2026-11-01 09:30Z'),('prev','failed','2026-11-01 06:59Z'),
        ('spring','succeeded','2026-03-08 08:00Z'),('next','failed','2026-03-09 07:00Z')) v(id,status,ts);
        INSERT INTO runbook.analytics_step VALUES ('{org}','one','sr','work','approval','failed',3,0,50,50);
        INSERT INTO runbook.analytics_cost(source_key,org_id,project_id,execution_id,runbook_id,runner_group_id,agent_id,model,step_id,at_ms,model_micro_usd,compute_micro_usd,input_tokens,source)
        SELECT i::text,'{org}','{project}',id,CASE WHEN id IS NOT NULL THEN 'rb' END,'rg','ag','model','work',extract(epoch FROM ts::timestamptz)*1000,1000000,500000,10,CASE WHEN id IS NULL THEN 'invocation' ELSE 'run' END
        FROM (VALUES (1,'one','2026-11-01 08:30Z'),(2,'one','2026-11-01 09:30Z'),
        (3,'prev','2026-11-02 07:59Z'),(4,NULL,'2026-11-01 08:00Z'),(5,'two','2026-11-02 08:00Z'),
        (6,'spring','2026-03-09 06:59Z'),(7,'spring','2026-03-09 07:00Z')) v(i,id,ts);
        ")).await.unwrap();
    let base = AnalyticsQuery {
        from: "2026-11-01".into(),
        to: "2026-11-01".into(),
        tz: "America/Los_Angeles".into(),
        ..Default::default()
    };
    let ask = |q| query(&f.config, &org, q);
    let mut drill = base.clone();
    drill.drill = Some(Default::default());
    let page = ask(drill.clone()).await?;
    assert_eq!(page["items"].as_array().unwrap().len(), 3);
    assert_eq!(page["items"][0]["deleted"], true);
    assert_eq!(page["total"], 3);
    assert_eq!(page["deleted"], 3);
    assert_eq!(page["untied_usd"], 1.5);
    let mut empty = drill.clone();
    empty.drill.as_mut().unwrap().before = Some("a".into());
    let end = ask(empty).await?;
    assert_eq!(end["total"], 3);
    assert!(end["items"].as_array().unwrap().is_empty());
    drill.by = Some("step".into());
    drill.drill.as_mut().unwrap().key = Some("rb/work".into());
    assert_eq!(ask(drill).await?["items"][0]["id"], "one");
    let mut bad_zone = base.clone();
    bad_zone.tz = "Unknown/Zone".into();
    assert_eq!(
        ask(bad_zone).await,
        Err(runbook_core::StoreError::InvalidBatch(
            "analytics.invalid_zone"
        ))
    );
    let mut empty = base.clone();
    empty.filters[4].push("absent".into());
    let none = ask(empty).await?;
    assert_eq!(none["current"]["runs"], 0);
    assert!(none["current"]["success_rate"].is_null());
    assert!(none["current"]["cost_per_run_usd"].is_null());
    let result = ask(base.clone()).await?;
    let m = &result["current"];
    assert_eq!(m["runs"], 3);
    assert_eq!(m["success_rate"], 0.5);
    assert_eq!(m["total_usd"], 6.0);
    assert_eq!(m["cost_per_run_usd"], 2.25);
    assert_eq!(m["input_tokens"], 40);
    assert_eq!(m["untied_usd"], 1.5);
    assert_eq!(m["approval_wait_p50_ms"], 50.0);
    assert_eq!(result["previous"]["runs"], 1);
    assert_eq!(result["data_since"], "2026-03-08");
    let filters = [
        project,
        "rb".into(),
        "rg".into(),
        "ag".into(),
        "model".into(),
        "succeeded".into(),
        "schedule".into(),
    ];
    for i in 0..7 {
        for j in i..7 {
            let mut q = base.clone();
            for k in [i, j] {
                q.filters[k] = vec![filters[k].clone(), "missing".into()];
            }
            let got = ask(q).await?;
            let cost_filter = (2..=4).contains(&i) || (2..=4).contains(&j);
            assert_eq!(
                got["current"]["runs"],
                if cost_filter || i == 5 || j == 5 {
                    1
                } else {
                    3
                }
            );
            if [i, j].iter().any(|n| matches!(n, 1 | 5 | 6)) {
                assert_eq!(got["current"]["untied_usd"], 0.0);
            }
        }
    }
    for by in DIMENSIONS {
        let mut q = base.clone();
        q.by = Some(by.into());
        q.limit = 1;
        let got = ask(q).await?;
        assert_eq!(got["items"].as_array().unwrap().len(), 1);
        let item = &got["items"][0];
        let expected = if matches!(by, "step" | "runbook") {
            serde_json::json!("rb")
        } else {
            serde_json::Value::Null
        };
        assert_eq!(item.get("runbook_id"), Some(&expected), "{by}");
        assert_eq!(item.get("runbook_label"), Some(&expected), "{by}");
        if by == "runbook" {
            assert_eq!(got["items"][0]["label"], "rb");
            assert_eq!(got["truncated"], true);
        }
        if by == "step" {
            assert_eq!(got["items"][0]["key"], "rb/work");
            assert_eq!(got["items"][0]["attempts"], 3);
        }
    }
    // The prior day's run paid today but must not increase today's runs.
    for by in ["runner_group", "agent", "model"] {
        let mut q = base.clone();
        q.by = Some(by.into());
        q.filters[2].push("rg".into());
        let got = ask(q).await?;
        let row = &got["items"][0];
        assert_eq!(row["runs"], 1);
        assert_eq!(row["cost_per_run_usd"], 2.25);
        assert_eq!(row["total_usd"], 6.0);
    }
    for by in ["step", "runbook"] {
        let mut q = base.clone();
        q.by = Some(by.into());
        let got = ask(q).await?;
        let untied = got["items"]
            .as_array()
            .unwrap()
            .iter()
            .find(|item| item["key"] == "untied")
            .unwrap();
        assert!(untied["runbook_id"].is_null() && untied["runbook_label"].is_null());
    }
    for sort in SORTS {
        let mut q = base.clone();
        q.by = Some("project".into());
        q.sort = sort.into();
        q.asc = true;
        ask(q).await?;
    }
    for split in DIMENSIONS.iter().take(5) {
        let mut q = base.clone();
        q.split = Some(split.to_string());
        q.bucket = Some("day".into());
        ask(q).await?;
    }
    let mut q = base.clone();
    q.from = "2026-03-08".into();
    q.to = "2026-03-10".into();
    q.bucket = Some("day".into());
    let spring = ask(q).await?;
    assert_eq!(spring["points"][0]["runs"], 1);
    assert_eq!(spring["points"][0]["total_usd"], 1.5);
    assert_eq!(spring["points"][1]["runs"], 1);
    assert_eq!(spring["points"][2]["runs"], 0);
    let mut q = base.clone();
    q.from = "2026-10-31".into();
    q.bucket = Some("month".into());
    let fall = ask(q).await?;
    assert_eq!(fall["points"][0]["runs"], 1);
    assert_eq!(fall["points"][1]["runs"], 3);
    assert_eq!(fall["points"][1]["total_usd"], 6.0);
    sql.batch_execute("INSERT INTO runbook.analytics_cost(source_key,org_id,project_id,model,execution_id,runbook_id,at_ms,model_micro_usd,source) SELECT 'new'||i,org_id,project_id,'m'||i,execution_id,runbook_id,at_ms,100,'run' FROM runbook.analytics_cost CROSS JOIN generate_series(1,10)i WHERE source_key='1'").await.unwrap();
    let mut q = base.clone();
    q.bucket = Some("day".into());
    q.split = Some("model".into());
    let series = ask(q).await?;
    let points = series["points"].as_array().unwrap();
    assert_eq!(points.len(), 9);
    // Two costless runs and one run with three small model keys.
    let other = points.iter().find(|p| p["key"] == "other").unwrap();
    assert_eq!(other["runs"], 3);
    assert_eq!(other["total_usd"], 0.0003);
    let before = ask(base.clone()).await?;
    // Zero-dollar membership changes only the attributed run counts.
    sql.batch_execute("INSERT INTO runbook.analytics_cost
        (source_key,org_id,project_id,execution_id,runbook_id,runner_group_id,agent_id,model,at_ms,source)
        SELECT 'free',org_id,project_id,execution_id,runbook_id,'rg','ag','model',created_at_ms,'run'
        FROM runbook.analytics_run WHERE execution_id='two'").await.unwrap();
    assert_eq!(ask(base.clone()).await?, before);
    let mut q = base;
    q.filters[2].push("rg".into());
    assert_eq!(ask(q.clone()).await?["current"]["runs"], 2);
    for by in ["runner_group", "agent", "model"] {
        q.by = Some(by.into());
        let got = ask(q.clone()).await?;
        let row = &got["items"][0];
        assert_eq!(row["runs"], 2);
        assert_eq!(row["cost_per_run_usd"], 2.25);
        assert_eq!(row["total_usd"], 6.0);
    }
    q.filters[2].clear();
    q.by = Some("runner_group".into());
    let rows = ask(q).await?;
    let rows = rows["items"].as_array().unwrap();
    for (label, runs) in [("No runner", 1), ("Unknown runner", 1)] {
        assert_eq!(
            rows.iter().find(|row| row["label"] == label).unwrap()["runs"],
            runs
        );
    }
    Ok(())
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn concurrent_revision_outlives_the_previous_refresh() {
    with_factory(async |f| {
        let store = f.fresh_store(p()).await;
        let dir = f.fresh_directory();
        portable::directory(&dir).await;
        parity::publish(&store, 1, "check", SOURCE, 1).await;
        portable::start(&store, &dir, &p(), 1, 1).await;
        let c = f.admin.client();
        // Hold the insert on the worker connection until the summary trigger
        // has enqueued a later revision on this connection.
        c.batch_execute("BEGIN; LOCK TABLE runbook.analytics_run IN SHARE MODE").await.unwrap();
        let append = async {
            tokio::time::timeout(std::time::Duration::from_secs(10), async {
                while c.query_opt("SELECT 1 FROM pg_locks WHERE relation='runbook.analytics_run'::regclass AND NOT granted LIMIT 1", &[]).await.unwrap().is_none() {
                    tokio::time::sleep(std::time::Duration::from_millis(5)).await;
                }
            }).await.unwrap();
            c.batch_execute("UPDATE runbook.run_summary SET sequence=sequence+1; COMMIT").await.unwrap();
        };
        let (result, ())=tokio::join!(runbook_store_postgres::analytics::refresh(&f.config,None,1),append);
        assert_eq!(result?.refreshed,1);
        let row=c.query_one("SELECT d.sequence-a.sequence FROM runbook.analytics_due d JOIN runbook.analytics_run a USING(execution_id)",&[]).await.unwrap();
        assert_eq!(row.get::<_,i64>(0),1);
        c.batch_execute("UPDATE runbook.analytics_due SET failures=3,due_ms=9900000000000;
            UPDATE runbook.run_summary SET sequence=sequence+1,completed_at_ms=1").await.unwrap();
        let row=c.query_one("SELECT failures,due_ms FROM runbook.analytics_due",&[]).await.unwrap();
        assert_eq!((row.get::<_,i32>(0),row.get::<_,i64>(1)),(3,9900000000000));
        Ok(())
    }).await;
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn analytics_timeout_is_scoped_to_the_report() {
    use std::time::Duration;
    with_factory(async |f| {
        let cfg = f
            .config
            .clone()
            .with_pool_size(1)
            .with_lock_timeouts(Duration::from_secs(25), Duration::from_secs(30));
        let q = AnalyticsQuery {
            from: "2026-01-01".into(),
            to: "2026-12-31".into(),
            ..Default::default()
        };
        let c = f.admin.client();
        c.batch_execute("BEGIN; LOCK TABLE runbook.analytics_run IN ACCESS EXCLUSIVE MODE")
            .await
            .unwrap();
        let result =
            tokio::time::timeout(Duration::from_secs(15), query(&cfg, &p().org_id, q.clone()))
                .await;
        c.batch_execute("ROLLBACK").await.unwrap();
        assert_eq!(
            result.unwrap(),
            Err(runbook_core::StoreError::Backend("analytics.query_timeout"))
        );
        query(&cfg, &p().org_id, q).await?;
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn manual_deletion_refreshes_the_final_revision_and_survives_a_write_failure() {
    with_factory(async |f| {
        let store = f.fresh_store(p()).await;
        let dir = f.fresh_directory();
        portable::directory(&dir).await;
        parity::publish(&store, 1, "check", SOURCE, 1).await;
        let c = f.admin.client();
        for n in 1..=3 {
            portable::start(&store, &dir, &p(), n, 1).await;
            if n == 2 {
                runbook_store_postgres::analytics::refresh(&f.config, None, 10).await?;
            }
            let id = exe(n);
            let w = begin_actor(&store, &dir, p(), &id).await.unwrap();
            cancel(&store,w,&human(4),None).await.unwrap();
            if n == 3 {
                c.batch_execute("ALTER TABLE runbook.analytics_step ADD CONSTRAINT fail_write CHECK(false) NOT VALID").await.unwrap();
            }
            store.delete_execution(&id, "person").await?;
            let row=c.query_opt("SELECT status FROM runbook.analytics_run WHERE execution_id=$1",&[&id.as_str()]).await.unwrap();
            if n == 3 {
                assert!(row.is_none());
            } else {
                assert_eq!(row.unwrap().get::<_,String>(0),"cancelled");
            }
        }
        Ok(())
    }).await
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn imported_execution_ids_are_independent_across_organizations() {
    with_factory(async |f| {
        let c=f.admin.client();
        c.batch_execute("INSERT INTO runbook.organization VALUES
            ('org_00000000000000000000000001','A'),('org_00000000000000000000000002','B');
            INSERT INTO runbook.analytics_run(execution_id,org_id,project_id,runbook_id,sequence,status,start_kind,created_at_ms)
            SELECT 'same',org_id,'project','book',1,'succeeded','person',0 FROM runbook.organization;
            INSERT INTO runbook.analytics_step(org_id,execution_id,step_run_id,step_id,kind,status,attempts)
            SELECT org_id,'same','same','work','task','failed',1 FROM runbook.organization;
            INSERT INTO runbook.analytics_cost(source_key,org_id,project_id,execution_id,runbook_id,step_id,at_ms,source,model_micro_usd)
            SELECT 'same',org_id,'project','same','book','work',0,'run',1000000 FROM runbook.organization;").await.unwrap();
        for id in ["org_00000000000000000000000001","org_00000000000000000000000002"] {
            let q=AnalyticsQuery { from:"1970-01-01".into(),to:"1970-01-01".into(),by:Some("step".into()),..Default::default() };
            let response=query(&f.config,&id.parse().unwrap(),q).await?;
            assert_eq!(response["items"][0]["step_runs"],1);
            assert_eq!(response["items"][0]["total_usd"],1.0);
        }
        Ok(())
    }).await;
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn an_old_lease_cannot_replay_a_new_owners_events() {
    with_factory(async |f| {
        let store = f.fresh_store(p()).await;
        let dir = f.fresh_directory();
        portable::directory(&dir).await;
        parity::publish(&store, 1, "check", SOURCE, 1).await;
        portable::start(&store, &dir, &p(), 1, 1).await;
        let id = exe(1);
        let w = begin_actor(&store, &dir, p(), &id).await.unwrap();
        cancel(&store, w, &human(4), None).await.unwrap();

        // Model the view after a worker fetched the old pinned snapshot but
        // the execution ID was reused via import before it loaded the log.
        let c = f.admin.client();
        c.batch_execute(
            "UPDATE runbook.execution_owner SET org_id='org_00000000000000000000000002'",
        )
        .await
        .unwrap();
        let result = runbook_store_postgres::analytics::refresh(&f.config, None, 1).await?;
        assert_eq!(result.refreshed, 0);
        assert!(
            c.query("SELECT 1 FROM runbook.analytics_run", &[])
                .await
                .unwrap()
                .is_empty()
        );
        Ok(())
    })
    .await;
}
