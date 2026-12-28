mod support;
use runbook_core::{
    actor::begin_actor,
    claims::{claim_step, report_step},
    retention::RunStore,
};
use runbook_model::{ClaimRequest, ReportRequest, ReportStatus, run_metrics::*};
use runbook_store_conformance::{
    parity,
    portable::{self, agent, exe, p, rb},
};
use runbook_store_postgres::analytics::{metrics, refresh};
use support::factory::with_factory;

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn metric_repair_and_expiry() {
    with_factory(check_repair_and_expiry).await;
}
async fn check_repair_and_expiry(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    let store = f.fresh_store(p()).await;
    let dir = f.fresh_directory();
    portable::directory(&dir).await;
    let c = f.admin.client();
    let source = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec: {steps: [{id: work, title: Work, outputs: {n: {type: integer, metric: {unit: kg, title: Mass}}}}]}";
    parity::publish(&store, 1, "check", source, 1).await;
    portable::start(&store, &dir, &p(), 1, 1).await;
    let w = begin_actor(&store, &dir, p(), &exe(1)).await.unwrap();
    let id = w.runtime.state.steps[0].id.clone().unwrap();
    let claim = claim_step(
        w,
        &agent(),
        &id,
        &ClaimRequest {
            take_over: false,
            session_id: "s1".into(),
            actor: None,
        },
        "clm_00000000000000000000000001".parse().unwrap(),
        None,
    )
    .await
    .unwrap();
    let w = begin_actor(&store, &dir, p(), &exe(1)).await.unwrap();
    report_step(
        w,
        &agent(),
        &ReportRequest {
            step_run_id: id,
            claim,
            status: ReportStatus::Succeeded,
            verdict: None,
            outputs: serde_json::from_value(serde_json::json!({"n":7})).unwrap(),
            summary: None,
            evidence: vec![],
            logs: vec![],
            cost: None,
        },
        None,
    )
    .await
    .unwrap();
    // A 0.6 worker committed current run facts and cleared the shared queue.
    c.batch_execute("INSERT INTO runbook.analytics_run (execution_id,org_id,project_id,runbook_id,version,sequence,membership_sequence,status,start_kind,created_at_ms,completed_at_ms) SELECT execution_id,org_id,project_id,runbook_id,1,s.sequence,s.sequence,status,'person',created_at_ms,completed_at_ms FROM runbook.run_summary s JOIN runbook.execution_owner USING(execution_id); DELETE FROM runbook.analytics_due").await.unwrap();
    refresh(&f.config, None, 10).await?;
    let count = || {
        c.query_one(
            "SELECT count(*) FROM runbook.run_metric WHERE role='value'",
            &[],
        )
    };
    assert_eq!(count().await.unwrap().get::<_, i64>(0), 1);
    c.batch_execute("INSERT INTO runbook.analytics_due SELECT execution_id,org_id,project_id,sequence,0,0 FROM runbook.analytics_run").await.unwrap();
    refresh(&f.config, None, 10).await?;
    store.delete_execution(&exe(1), "person").await?;
    assert_eq!(count().await.unwrap().get::<_, i64>(0), 1);
    c.batch_execute("UPDATE runbook.run_metric SET at_ms=1741509000000 WHERE role='value'")
        .await
        .unwrap();
    let mut q = MetricsQuery {
        from: "2025-03-09".into(),
        to: "2025-03-10".into(),
        tz: "America/Los_Angeles".into(),
        bucket: "day".into(),
        ..Default::default()
    };
    let scope = p();
    let book = rb(1);
    let read = |q| metrics::query(&f.config, &scope, book.as_str(), q);
    let result = read(q.clone()).await?;
    let response: RunMetrics = serde_json::from_value(result).unwrap();
    assert_eq!(response.metrics[0].title, "Mass");
    assert_eq!(response.metrics[0].points[0].date, "2025-03-09");
    q.key = Some(response.metrics[0].key.clone());
    q.date = Some("2025-03-09".into());
    let page: MetricValues = serde_json::from_value(read(q).await?).unwrap();
    assert_eq!(page.values.len(), 1);
    c.batch_execute("INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,step_run_id,step_id,output,series,kind,unit,version,status,at_ms,value)
 SELECT 'value',org_id,project_id,runbook_id,'run'||i,'sr_'||i,step_id,output,series,kind,unit,version,'succeeded',
 (extract(epoch FROM now())*1000)::bigint - 1000 - i*600000,to_jsonb(i)
 FROM runbook.run_metric CROSS JOIN generate_series(0,144)i WHERE role='definition'").await.unwrap();
    let runs = MetricsQuery {
        bucket: "run".into(),
        tz: "America/Los_Angeles".into(),
        ..Default::default()
    };
    let result = read(runs.clone()).await?;
    let response: RunMetrics = serde_json::from_value(result.clone()).unwrap();
    assert_eq!(response.metrics[0].points.len(), 144);
    assert_eq!(result["metrics"][0]["points"][0]["run"]["value"], 143);
    assert_eq!(result["metrics"][0]["latest"]["value"], 0);
    c.batch_execute("INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,step_run_id,step_id,output,series,kind,unit,version,status,at_ms,value)
 SELECT 'value',org_id,project_id,runbook_id,'tie'||i,'sr_'||i,step_id,output,series,kind,unit,version,'failed',
 (extract(epoch FROM now())*1000)::bigint - 100,to_jsonb(i)
 FROM runbook.run_metric CROSS JOIN generate_series(1,501)i WHERE role='definition'").await.unwrap();
    let result = read(MetricsQuery {
        status: vec!["failed".into()],
        ..runs
    })
    .await?;
    let metric = &result["metrics"][0];
    assert_eq!(metric["count"], 501);
    assert_eq!(metric["points"].as_array().unwrap().len(), 500);
    assert_eq!(
        metric["points"][499]["run"]["execution_id"],
        metric["latest"]["execution_id"]
    );
    Ok(())
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn metric_series_versions_options_and_dst() {
    with_factory(check_series_versions_options_and_dst).await;
}
async fn check_series_versions_options_and_dst(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    use runbook_core::{
        catalog::CatalogStore,
        publish::{prepare, publish_draft},
    };
    let store = f.fresh_store(p()).await;
    let dir = f.fresh_directory();
    portable::directory(&dir).await;
    let c = f.admin.client();
    let source = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec: {steps: [{id: work, title: Work, outputs: {n: {type: integer, metric: {unit: kg, title: Mass}}, ok: {type: boolean, metric: true}, grade: {type: enum, options: [b, a], metric: true}}}]}";
    parity::publish(&store, 1, "check", source, 1).await;
    let q = MetricsQuery {
        from: "2025-03-09".into(),
        to: "2025-03-10".into(),
        tz: "America/Los_Angeles".into(),
        bucket: "day".into(),
        ..Default::default()
    };
    let scope = p();
    let read = || metrics::query(&f.config, &scope, "check", q.clone());
    let empty = read().await?;
    assert_eq!(empty["metrics"].as_array().unwrap().len(), 3);
    assert!(
        empty["metrics"]
            .as_array()
            .unwrap()
            .iter()
            .all(|m| m["count"] == 0 && m["latest"].is_null())
    );
    for (revision, change) in [
        (1, source.replace("Mass", "Weight")),
        (2, source.replace("kg", "lb")),
        (3, source.replace("integer", "number").replace("kg", "lb")),
    ] {
        c.execute("INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,step_run_id,step_id,output,series,kind,unit,version,status,at_ms,value)
 SELECT 'value',org_id,project_id,runbook_id,'run'||version,'sr_'||i,step_id,output,series,kind,unit,version,'succeeded',
 (extract(epoch FROM timestamptz '2025-03-09 08:00 UTC')*1000)::bigint + 3600000*i,
 CASE kind WHEN 'boolean' THEN to_jsonb(i=0) WHEN 'enum' THEN to_jsonb('retired'::text) ELSE to_jsonb(-version) END
 FROM runbook.run_metric CROSS JOIN unnest(array[-1,0,22,23])i WHERE role='definition' AND version=$1",&[&(revision as i64)]).await.unwrap();
        store.save_draft(&rb(1), revision, change.clone()).await?;
        let prepared = prepare(
            "check",
            &change,
            &Default::default(),
            format!("rbv_{:026}", revision + 1).parse().unwrap(),
        )
        .unwrap();
        publish_draft(&store, &store, &rb(1), revision + 1, prepared)
            .await
            .unwrap();
    }
    let result = read().await?;
    let all = result["metrics"].as_array().unwrap();
    assert_eq!(all.len(), 5);
    let weight = all.iter().find(|m| m["unit"] == "kg").unwrap();
    assert_eq!(weight["title"], "Weight");
    assert_eq!(weight["count"], 6);
    assert_eq!(weight["points"][0]["avg"], -1.5);
    assert_eq!(weight["points"][0]["count"], 4);
    assert_eq!(weight["points"][1]["count"], 2);
    assert_eq!(
        all.iter().find(|m| m["type"] == "number").unwrap()["count"],
        0
    );
    assert_eq!(
        all.iter()
            .find(|m| m["type"] == "integer" && m["unit"] == "lb")
            .unwrap()["count"],
        3
    );
    let grade = all.iter().find(|m| m["type"] == "enum").unwrap();
    assert_eq!(grade["options"], serde_json::json!(["b", "a", "retired"]));
    assert_eq!(grade["points"][0]["options"]["retired"], 6);
    assert_eq!(
        all.iter().find(|m| m["type"] == "boolean").unwrap()["points"][0]["true_count"],
        3
    );
    Ok(())
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn metric_owner_removal_and_unmarked_starts() {
    with_factory(check_owner_removal_and_unmarked_starts).await;
}
async fn check_owner_removal_and_unmarked_starts(
    f: &support::factory::PostgresFactory,
) -> Result<(), runbook_core::StoreError> {
    let store = f.fresh_store(p()).await;
    let dir = f.fresh_directory();
    portable::directory(&dir).await;
    let c = f.admin.client();
    parity::publish(&store,1,"check","apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec: {steps: [{id: work, title: Work}]}",1).await;
    portable::start(&store, &dir, &p(), 1, 1).await;
    refresh(&f.config, None, 10).await?;
    assert!(
        c.query("SELECT FROM runbook.run_metric", &[])
            .await
            .unwrap()
            .is_empty()
    );
    c.batch_execute("INSERT INTO runbook.organization (org_id,title) VALUES ('gone','Expired');
 INSERT INTO runbook.run_metric(role,org_id) VALUES ('owner','gone');
 INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,step_run_id,series,version,status,value)
 VALUES ('value','gone','p','rb','e','sr','s',1,'failed','1');
 DELETE FROM runbook.organization WHERE org_id='gone'").await.unwrap();
    refresh(&f.config, None, 10).await?;
    assert!(
        c.query("SELECT FROM runbook.run_metric", &[])
            .await
            .unwrap()
            .is_empty()
    );
    Ok(())
}
