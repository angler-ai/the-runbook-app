mod support;
use runbook_core::{slack_apps::*, webhooks::SealedSecret};
use runbook_store_conformance::scope;
use support::factory::with_factory;
#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn app_secrets_are_independent_and_scoped() {
    with_factory(check).await;
}
async fn check(f: &support::factory::PostgresFactory) -> Result<(), runbook_core::StoreError> {
    let store = f.fresh_store(scope(1)).await;
    let other = f.fresh_store(scope(2)).await;
    let user = "usr_00000000000000000000000001".parse().unwrap();
    let actor = SlackAppActor {
        user: &user,
        session: true,
    };
    let id = "sla_1";
    let mut app = SlackAppRecord {
        id: id.into(),
        org_id: scope(1).org_id,
        slug: "help".into(),
        name: "Help".into(),
        team_id: "T1".into(),
        api_app_id: "A1".into(),
        bot_user_id: "U1".into(),
        projects: Some(vec![scope(1).project_id]),
        follow_ups: false,
        redact_contacts: true,
        disabled: false,
        last_event_at_ms: None,
        last_error: None,
    };
    let pending = SlackAppRecord {
        team_id: String::new(),
        bot_user_id: String::new(),
        disabled: true,
        ..app.clone()
    };
    store
        .save(
            actor,
            &pending,
            true,
            None,
            Some(SealedSecret("second".into())),
        )
        .await?;
    assert!(store.by_slug("help").await?.unwrap().disabled);
    use runbook_core::authoring::{AuthoringFactory, AuthoringStore, SlackAppIssue};
    let catalog = runbook_store_postgres::PostgresAuthoring::new(f.config.clone()).scoped(scope(1));
    assert!(matches!(
        catalog.slack_issue("help", false).await?,
        Some(SlackAppIssue::Disabled)
    ));
    store
        .save(actor, &app, false, Some(SealedSecret("first".into())), None)
        .await?;
    assert_eq!(store.by_slug("help").await?, Some(app.clone()));
    assert!(other.get(id).await?.is_none());
    assert!(other.sealed_secrets(id).await.is_err());
    assert!(other.delete(actor, id).await.is_err());
    store.note_event(id, 123).await?;
    store
        .note_error(id, Some(SlackAppError::TokenRevoked))
        .await?;
    app.follow_ups = true;
    store
        .save(
            actor,
            &app,
            false,
            Some(SealedSecret("replacement".into())),
            None,
        )
        .await?;
    let sealed = store.sealed_secrets(id).await?;
    assert_eq!(sealed.token.0, "replacement");
    assert_eq!(sealed.signing.0, "second");
    let saved = store.get(id).await?.unwrap();
    assert_eq!(saved.last_event_at_ms, Some(123));
    assert_eq!(saved.last_error, Some(SlackAppError::TokenRevoked));
    // A failed audit insert must roll the app deletion back too.
    let c = f.admin.client();
    c.batch_execute("ALTER TABLE runbook.org_audit ADD CONSTRAINT org_audit_action_check CHECK (action <> 'slack_app.deleted')").await.unwrap();
    assert!(store.delete(actor, id).await.is_err());
    assert_eq!(store.get(id).await?, Some(saved));
    c.batch_execute("ALTER TABLE runbook.org_audit DROP CONSTRAINT org_audit_action_check")
        .await
        .unwrap();
    assert!(store.delete(actor, id).await?.is_empty());
    assert!(store.list().await?.is_empty());
    let rows = f.admin.client().query("SELECT action,actor_id,target_id,new_value,old_value FROM runbook.org_audit WHERE target_kind='slack_app' ORDER BY id",&[]).await.unwrap();
    assert_eq!(rows.len(), 4);
    for (row, action) in rows.iter().zip([
        "slack_app.created",
        "slack_app.updated",
        "slack_app.updated",
        "slack_app.deleted",
    ]) {
        assert_eq!(row.get::<_, &str>(0), action);
        assert_eq!(row.get::<_, &str>(1), "usr_00000000000000000000000001");
        assert_eq!(row.get::<_, &str>(2), id);
        assert_eq!(row.get::<_, Option<&str>>(4), None);
    }
    assert_eq!(
        rows[0].get::<_, &str>(3),
        "name, projects, contact redaction, follow-ups, disabled, credentials replaced"
    );
    assert_eq!(
        rows[2].get::<_, &str>(3),
        "follow-ups, credentials replaced"
    );
    assert_eq!(rows[3].get::<_, Option<&str>>(3), None);
    Ok(())
}
