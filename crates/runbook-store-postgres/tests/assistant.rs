mod support;
use runbook_store_postgres::assistant::*;
use serde_json::json;
use support::factory::with_factory;

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn owner_fencing_expiry_and_reconciliation() {
    with_factory(check).await;
}
async fn check(f: &support::factory::PostgresFactory) -> Result<(), runbook_core::StoreError> {
    let c = f.admin.client();
    c.batch_execute("INSERT INTO runbook.organization(org_id,title) VALUES ('o','test');
 INSERT INTO runbook.user_identity VALUES ('u','owner'),('v','other');
 INSERT INTO runbook.org_user(org_id,user_id,name,active) VALUES ('o','u','owner',true),('o','v','other',true)").await.unwrap();
    let s = Store {
        config: f.config.clone(),
        org: "o".into(),
        user: "u".into(),
        id: "one".into(),
    };
    let other = Store {
        user: "v".into(),
        ..s.clone()
    };
    let mut cfg = s.settings().await?;
    assert!(!cfg.settings.enabled);
    cfg.settings.enabled = true;
    cfg.settings.instructions = "private instructions".into();
    cfg.settings.org_day_usd = 3.;
    assert!(s.configure(&cfg.settings, "m", 0).await?);
    assert!(!s.configure(&cfg.settings, "m", 0).await?);
    let audit=c.query_one("SELECT old_value,new_value FROM runbook.org_audit WHERE action='assistant.settings_changed'", &[]).await.unwrap();
    let before: String = audit.get(0);
    let after: String = audit.get(1);
    assert!(!after.contains("private instructions"));
    assert_eq!(
        serde_json::from_str::<serde_json::Value>(&before).unwrap()["org_day_usd"],
        20.
    );
    let after: serde_json::Value = serde_json::from_str(&after).unwrap();
    assert_eq!(after["instructions_changed"], true);
    assert_eq!(after["org_day_usd"], 3.);
    s.create("profile").await?;
    // A settings change between validation and admission rejects the whole request.
    assert!(matches!(
        s.begin("stale-config", "profile", 0, None).await?,
        Admission::Changed
    ));
    assert!(
        s.get().await?.unwrap()["messages"]
            .as_array()
            .unwrap()
            .is_empty()
    );
    assert!(!s.live("stale-config").await?);
    // Simulate a restart after the last heartbeat.
    assert!(matches!(
        s.begin("dead", "profile", 1, None).await?,
        Admission::Ready(_)
    ));
    c.batch_execute(
        "UPDATE runbook.assistant_conversation SET deadline=deadline-interval '20 seconds'",
    )
    .await
    .unwrap();
    assert!(matches!(
        s.begin("fresh", "profile", 1, None).await?,
        Admission::Ready(_)
    ));
    s.end("dead").await?;
    assert!(s.live("fresh").await?);
    assert!(s.stop().await?);
    assert!(other.get().await?.is_none());
    assert!(!other.stop().await?);
    assert!(!other.delete().await?);
    assert!(matches!(
        other.begin("l", "profile", 1, Some(("a", true))).await?,
        Admission::Missing
    ));
    assert!(matches!(
        s.begin("l", "profile", 1, None).await?,
        Admission::Ready(_)
    ));
    assert!(matches!(
        s.begin("x", "profile", 1, None).await?,
        Admission::Busy
    ));
    for i in 2..=4 {
        let another = Store {
            id: i.to_string(),
            ..s.clone()
        };
        another.create("profile").await?;
        assert_eq!(
            matches!(
                another.begin("x", "profile", 1, None).await?,
                Admission::Busy
            ),
            i == 4
        );
    }
    let proposal = json!({"id":"a","tool":"update_project","status":"pending"});
    s.append(
        "l",
        json!({"role":"assistant","blocks":[{"type":"action","action":proposal}]}),
        &[],
        "digest",
        &[(proposal, json!({"title":"safe"}))],
        None,
    )
    .await?;
    s.end("l").await?;
    let Admission::Ready(turn) = s.begin("c", "profile", 1, Some(("a", true))).await? else {
        panic!()
    };
    assert_eq!(turn.action.unwrap().1["title"], "safe");
    s.end("c").await?;
    assert!(matches!(
        s.begin("r", "profile", 1, Some(("a", true))).await?,
        Admission::Replay(_)
    ));
    assert_eq!(
        s.get().await?.unwrap()["messages"][0]["blocks"][0]["action"]["status"],
        "running"
    );
    s.record_call("call", "r", "g", "").await?;
    assert!(sweep(&s.config).await?.is_empty());
    c.batch_execute(
        "UPDATE runbook.assistant_call SET retry_at=now()-interval '1 minute';
 UPDATE runbook.assistant_action SET claimed_at=now()-interval '11 minutes'",
    )
    .await
    .unwrap();
    assert_eq!(sweep(&s.config).await?[0].id, "call");
    assert!(sweep(&s.config).await?.is_empty());
    let Admission::Replay(a) = s.begin("r", "profile", 1, Some(("a", true))).await? else {
        panic!()
    };
    assert_eq!(a["status"], "failed");
    assert!(a["result"]["text"].as_str().unwrap().contains("unknown"));
    settle(
        &s.config,
        &json!({"call_id":"call","status":"settled","final":false,"cost_usd":0.3}),
    )
    .await?;
    let done = json!({"final":true,"call_id":"call","cost_usd":0.05,"input_tokens":10,"output_tokens":3,"cached_tokens":1,"model":"m"});
    settle(&s.config, &done).await?;
    settle(&s.config, &done).await?;
    s.record_call("refused", "r", "g", "").await?;
    settle(&s.config,&json!({"call_id":"refused","model":"m","cost_usd":0,"input_tokens":0,"output_tokens":0,"cached_tokens":0,"final":true})).await?;
    assert_eq!(s.usage("2000-01-01", "2100-01-01", true).await?["calls"], 1);
    assert_eq!(c.query_one("SELECT sum(model_micro_usd)::bigint FROM runbook.analytics_cost WHERE source='assistant'",&[]).await.unwrap().get::<_,i64>(0),50000);
    c.batch_execute(
        "UPDATE runbook.assistant_conversation SET updated_at=now()-interval '91 days';
        UPDATE runbook.assistant_call SET dispatched=now()-interval '91 days'",
    )
    .await
    .unwrap();
    s.record_call("unreachable", "r", "g", "").await?;
    c.batch_execute("UPDATE runbook.assistant_call SET dispatched=now()-interval '2 days', retry_at=now() WHERE id='unreachable'").await.unwrap();
    assert!(sweep(&s.config).await?.is_empty());
    assert_eq!(
        c.query_one(
            "SELECT count(*) FROM runbook.assistant_call WHERE id='call'",
            &[]
        )
        .await
        .unwrap()
        .get::<_, i64>(0),
        0
    );
    assert!(s.get().await?.is_none());
    assert_eq!(
        c.query_one("SELECT count(*) FROM runbook.assistant_action", &[])
            .await
            .unwrap()
            .get::<_, i64>(0),
        0
    );
    Ok(())
}
