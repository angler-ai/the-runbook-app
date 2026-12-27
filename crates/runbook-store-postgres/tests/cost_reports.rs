mod support;
use runbook_model::analytics_api::CostReportSettings;
use runbook_store_conformance::portable::{directory, p};
use runbook_store_postgres::cost_reports::{Delivery, claim, record, settings};
use support::factory::with_factory;

#[tokio::test]
#[ignore = "private Postgres"]
async fn local_monday_claim_is_unique_and_alert_threshold_is_strict() {
    with_factory(async |f| {
        directory(&f.fresh_directory()).await;
        let org = p().org_id;
        let initial = settings(&f.config, &org, None).await?;
        assert!(initial.channel.is_empty());
        assert_eq!(initial.tz, "UTC");
        let s = CostReportSettings {
            channel: "C12345678".into(),
            tz: "America/Los_Angeles".into(),
            ..initial
        };
        settings(&f.config, &org, Some(s)).await?;
        let c = f.admin.client();
        // Los Angeles switched to PDT on Sunday. Monday 09:00 is now
        // 16:00 UTC. Seven complete calendar days include Sunday 00:00.
        let monday = 1_773_072_000_000_i64;
        c.batch_execute(&format!(
            "UPDATE runbook.cost_report_settings SET due_at='2026-03-09 15:50Z';
             INSERT INTO runbook.analytics_cost(org_id,project_id,source_key,at_ms,model_micro_usd,source)
             SELECT '{org}','p',ts,extract(epoch FROM ts::timestamptz)*1000,value,'run'
             FROM (VALUES ('2026-03-08 08:00Z',70000000),('2026-03-09 15:00Z',10000000)) t(ts,value)"
        )).await.unwrap();
        assert!(claim(&f.config, Some(monday-300_000)).await?.is_empty());
        let (a,b) = tokio::join!(claim(&f.config,Some(monday)),claim(&f.config,Some(monday)));
        let messages = [a?, b?].concat();
        assert_eq!(messages.len(), 1);
        assert!(messages[0].text.contains("$70.00"));
        assert!(messages[0].text.contains("2026-03-02"));
        assert!(!messages[0].text.contains('%'));
        record(&f.config,&messages[0],Delivery::Refused("not_in_channel"),Some(monday)).await?;
        let failed=settings(&f.config,&org,None).await?;
        assert_eq!(failed.last_error.as_deref(),Some("not_in_channel"));
        assert_eq!(failed.failed_at_ms,Some(monday));
        assert!(claim(&f.config,Some(monday+300_000)).await?.is_empty());
        let retry=claim(&f.config,Some(monday+600_000)).await?;
        assert_eq!(retry.len(),1);
        record(&f.config,&retry[0],Delivery::Sent,Some(monday+600_000)).await?;
        assert_eq!(settings(&f.config,&org,None).await?.sent_at_ms,Some(monday+600_000));
        c.batch_execute(
            "UPDATE runbook.analytics_cost SET model_micro_usd=10000001 WHERE model_micro_usd=10000000"
        ).await.unwrap();
        let alerts=claim(&f.config,Some(monday+900_000)).await?;
        assert_eq!(alerts.len(),1);
        assert!(alerts[0].text.contains("more than 2 times the 14-day daily average of $5.00"));
        record(&f.config,&alerts[0],Delivery::Unknown,Some(monday+900_000)).await?;
        assert!(claim(&f.config,Some(monday+1_800_000)).await?.is_empty());
        Ok(())
    }).await;
}
