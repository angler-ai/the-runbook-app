//! Exercise the standalone receipt owner without a run or step row.
mod support;

use runbook_core::operation_receipts::{ReceiptAction, ReservationOutcome};
use runbook_store_conformance::scope;
use support::factory::with_factory;

use runbook_core::{
    StoreError,
    catalog::TenantScope,
    webhooks::{
        FunctionInvocation, FunctionWebhookTarget, InvocationClaim, InvocationOutcome,
        Subscription, SubscriptionTarget, WebhookStore, new_delivery,
    },
};
use runbook_model::function::{
    FunctionConnectionPin, FunctionConnectionPrivilege, FunctionEnvironmentPin,
    FunctionExecutionPin, FunctionVersionPin, RuntimeProfile,
};
use runbook_store_conformance::webhooks::{event as fixture_event, subscription};
use runbook_store_postgres::PostgresWebhooks;
use serde_json::json;
use support::factory::PostgresFactory;

fn function_target(scope: &TenantScope, now: i64) -> Subscription {
    let mut target = subscription(scope, 1, now - 100);
    target.target = SubscriptionTarget::Function(Box::new(FunctionWebhookTarget {
        function_name: "page-oncall".into(),
        version: FunctionVersionPin {
            function_id: "page-id".into(),
            version: 1,
            digest: "0".repeat(64),
        },
        execution: FunctionExecutionPin {
            group_id: "group".into(),
            environment_name: None,
            environment: FunctionEnvironmentPin {
                environment_id: "builtin:python".into(),
                environment_version: 1,
                profile: RuntimeProfile::Python312,
                release: "3.12.1".into(),
                image_digest: format!("sha256:{}", "0".repeat(64)),
            },
            connections: [(
                "pager".into(),
                FunctionConnectionPin {
                    connection_id: "credential".into(),
                    fingerprint: "0".repeat(64),
                    privilege: FunctionConnectionPrivilege::Write,
                    permits_mutation: true,
                },
            )]
            .into(),
        },
        sponsor: "usr_00000000000000000000000001".parse().unwrap(),
        reviewed_runbooks: None,
        read_source_execution: false,
        authorization_generation: 1,
        effective_at_ms: now - 100,
        contract: None,
        binding_rules: Default::default(),
    }));
    target.events = vec!["execution.completed".into()];
    target.statuses = vec!["failed".into()];
    target
}

async fn claim_job(
    store: &PostgresWebhooks,
    invocation: &FunctionInvocation,
    n: u32,
) -> Result<InvocationClaim, StoreError> {
    let worker = "rn_00000000000000000000000001".parse().unwrap();
    let claim = format!("clm_{n:026}").parse().unwrap();
    store
        .claim_invocation(invocation, &worker, &claim, None)
        .await
}

async fn queue_job(
    store: &PostgresWebhooks,
    scope: &TenantScope,
    target: &Subscription,
) -> Result<FunctionInvocation, StoreError> {
    let now = store.webhook_time_ms().await?;
    let mut event = fixture_event("evt_real_claim", now);
    event.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
    let delivery = new_delivery(
        "whd_00000000000000000000000001".parse().unwrap(),
        target,
        &event,
        None,
        now,
    );
    store
        .record_event(scope, event, vec![delivery], None)
        .await?;
    Ok(store
        .due_invocations(scope, "group", 1)
        .await?
        .pop()
        .unwrap())
}

fn send() -> ReceiptAction {
    ReceiptAction::Send {
        exchange_id: "exchange".into(),
        connection_id: "pager".into(),
        request_fingerprint: [2; 32],
    }
}

async fn expire_job(
    factory: &PostgresFactory,
    store: &PostgresWebhooks,
    job: &FunctionInvocation,
) -> Result<(), StoreError> {
    let sql = factory.admin.client();
    sql.execute(
        "UPDATE runbook.function_invocation SET lease_until_ms=0 WHERE invocation_id=$1",
        &[&job.id],
    )
    .await
    .unwrap();
    assert_eq!(store.sweep_invocations(&job.scope, 10, None).await?, 1);
    // Advance the retry clock without waiting for the 30-second backoff.
    sql.execute("UPDATE runbook.webhook_delivery SET next_attempt_at_ms=0 WHERE delivery_id=$1 AND state='pending'", &[&job.delivery_id.as_str()])
        .await.unwrap();
    Ok(())
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn invocation_send_survives_owner_loss() {
    with_factory(async |factory| {
        let scope = scope(1);
        let store = PostgresWebhooks::new(factory.config.clone());
        let target = function_target(&scope, store.webhook_time_ms().await?);
        store
            .create_subscription(&scope, target.clone(), 20, None)
            .await?;
        let job = queue_job(&store, &scope, &target).await?;
        let claim = claim_job(&store, &job, 1).await?;
        let owner = claim.receipt_owner();
        let reservation = claim.receipt_reservation([9; 32])?;
        let a = factory.fresh_store(scope.clone()).await;
        let b = factory.fresh_store(scope.clone()).await;
        let foreign = factory
            .fresh_store(runbook_store_conformance::scope(2))
            .await;
        assert!(
            foreign
                .reserve_invocation_receipt(&reservation)
                .await
                .is_err()
        );
        let ReservationOutcome::Execute(receipt) =
            a.reserve_invocation_receipt(&reservation).await?
        else {
            panic!("expected open reservation");
        };
        let (first, second) = tokio::join!(
            a.advance_invocation_receipt(&receipt.id, &owner, receipt.revision, send()),
            b.advance_invocation_receipt(&receipt.id, &owner, receipt.revision, send()),
        );
        assert_ne!(first.is_ok(), second.is_ok());
        expire_job(factory, &store, &job).await?;
        assert!(store.due_invocations(&scope, "group", 1).await?.is_empty());
        assert_eq!(
            store
                .delivery(&scope, &job.delivery_id)
                .await?
                .unwrap()
                .0
                .failure
                .as_deref(),
            Some("receipt.outcome_unknown")
        );
        assert!(b.reserve_invocation_receipt(&reservation).await.is_err());
        assert!(
            b.advance_invocation_receipt(&receipt.id, &owner, receipt.revision + 1, send())
                .await
                .is_err()
        );
        let row = factory
            .admin
            .client()
            .query_one(
                "SELECT to_regclass('runbook.invocation_receipt_claim')::text",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(row.get::<_, Option<String>>(0), None);
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn invocation_receipt_recovers_before_send_and_after_confirm() {
    with_factory(async |factory| {
        let scope = scope(1);
        let store = PostgresWebhooks::new(factory.config.clone());
        let target = function_target(&scope, store.webhook_time_ms().await?);
        store
            .create_subscription(&scope, target.clone(), 20, None)
            .await?;
        let job = queue_job(&store, &scope, &target).await?;
        let first = claim_job(&store, &job, 1).await?;
        let receipts = factory.fresh_store(scope.clone()).await;
        let ReservationOutcome::Execute(first_receipt) = receipts
            .reserve_invocation_receipt(&first.receipt_reservation([9; 32])?)
            .await?
        else {
            panic!("expected first reservation");
        };
        expire_job(factory, &store, &job).await?;
        let second = claim_job(&store, &job, 2).await?;
        let request = second.receipt_reservation([9; 32])?;
        let ReservationOutcome::Execute(second_receipt) =
            receipts.reserve_invocation_receipt(&request).await?
        else {
            panic!("expected safe pre-send retry");
        };
        assert_eq!(first_receipt.id, second_receipt.id);
        let sent = receipts
            .advance_invocation_receipt(
                &second_receipt.id,
                &request.owner,
                second_receipt.revision,
                send(),
            )
            .await?;
        receipts
            .advance_invocation_receipt(
                &sent.id,
                &request.owner,
                sent.revision,
                ReceiptAction::Confirm {
                    exchange_id: "exchange".into(),
                    provider_ref: "provider-record".into(),
                },
            )
            .await?;
        expire_job(factory, &store, &job).await?;
        let third = claim_job(&store, &job, 3).await?;
        let mut recovery = third.receipt_reservation([9; 32])?;
        let restarted = factory.fresh_store(scope.clone()).await;
        let ReservationOutcome::RecoverReadOnly(record) =
            restarted.reserve_invocation_receipt(&recovery).await?
        else {
            panic!("expected confirmed recovery");
        };
        assert_eq!(record.provider_ref.as_deref(), Some("provider-record"));
        assert!(
            restarted
                .advance_invocation_receipt(&record.id, &recovery.owner, record.revision, send())
                .await
                .is_err()
        );
        restarted
            .complete_invocation_receipt(
                &record.id,
                &recovery.owner,
                record.revision,
                Default::default(),
            )
            .await?;
        assert!(matches!(
            restarted.reserve_invocation_receipt(&recovery).await?,
            ReservationOutcome::Replay(_)
        ));
        recovery.fingerprint = [8; 32];
        assert_eq!(
            restarted.reserve_invocation_receipt(&recovery).await,
            Err(runbook_core::StoreError::InvalidBatch(
                "receipt.fingerprint_conflict"
            ))
        );
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn deleting_an_active_subscription_preserves_unknown_send_evidence() {
    with_factory(async |factory| {
        let scope = scope(1);
        let store = PostgresWebhooks::new(factory.config.clone());
        let target = function_target(&scope, store.webhook_time_ms().await?);
        store
            .create_subscription(&scope, target.clone(), 20, None)
            .await?;
        let job = queue_job(&store, &scope, &target).await?;
        let claim = claim_job(&store, &job, 1).await?;
        let reservation = claim.receipt_reservation([9; 32])?;
        let receipts = factory.fresh_store(scope.clone()).await;
        let ReservationOutcome::Execute(receipt) =
            receipts.reserve_invocation_receipt(&reservation).await?
        else {
            panic!("expected reservation");
        };
        receipts
            .advance_invocation_receipt(&receipt.id, &reservation.owner, receipt.revision, send())
            .await?;
        assert!(store.delete_subscription(&scope, &target.id).await?);
        assert!(
            receipts
                .reserve_invocation_receipt(&reservation)
                .await
                .is_err()
        );
        assert!(store.get_subscription(&scope, &target.id).await?.is_none());
        let history = store.invocation_detail(&scope, &job.id).await?.unwrap();
        assert_eq!(
            history.delivery.failure.as_deref(),
            Some("subscription_disabled")
        );
        assert_eq!(history.status, "cancelled");
        assert_eq!(history.attempts.len(), 1);
        let receipt = store
            .invocation_receipt(&history.invocation)
            .await?
            .unwrap();
        use runbook_core::{
            operation_receipts::{ReceiptResolution, ReceiptState, ResolutionAction},
            webhooks::WebhookReplay,
        };
        assert_eq!(receipt.state, ReceiptState::OutcomeUnknown);
        let resolution = ReceiptResolution {
            actor: target.target.function().unwrap().sponsor.clone(),
            reason: "Verified in provider".into(),
        };
        let action = ResolutionAction::Applied {
            provider_ref: "incident-123".into(),
        };
        let replay = WebhookReplay {
            key: "resolve-key".into(),
            request_hash: [1; 32],
            created_at_ms: 0,
            response: serde_json::Value::Null,
        };
        let resolved = store
            .resolve_invocation_receipt(
                &history.invocation,
                receipt.revision,
                resolution.clone(),
                action.clone(),
                replay.clone(),
            )
            .await?;
        assert_eq!(resolved.state, ReceiptState::Confirmed);
        assert_eq!(
            store
                .resolve_invocation_receipt(
                    &history.invocation,
                    receipt.revision,
                    resolution.clone(),
                    action.clone(),
                    replay.clone()
                )
                .await?,
            resolved
        );
        let mut mismatch = replay;
        mismatch.request_hash = [2; 32];
        assert_eq!(
            store
                .resolve_invocation_receipt(
                    &history.invocation,
                    receipt.revision,
                    resolution,
                    action,
                    mismatch
                )
                .await
                .unwrap_err(),
            StoreError::InvalidBatch("request.idempotency_key_reused")
        );
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn invocation_fanout_is_durable_and_cannot_be_claimed_by_url_delivery() {
    use runbook_core::webhooks::{ExecutionMeta, plan_fan_out};

    with_factory(async |factory| {
        let store = PostgresWebhooks::new(factory.config.clone());
        let scope = scope(1);
        let now = store.webhook_time_ms().await?;
        let target = function_target(&scope, now);
        store
            .create_subscription(&scope, target.clone(), 20, None)
            .await?;
        let execution = fixture_event("evt_native_filter", now)
            .execution_id
            .unwrap();
        let intent = runbook_engine::NotificationIntent {
            event_id: "evt_native_filter".into(),
            kind: "execution.completed".into(),
            execution_id: execution.clone(),
            sequence: 1,
            at_ms: now,
            step_run_ids: vec![],
            recipients: vec![],
            reason: None,
            link: String::new(),
            ready_steps: vec![],
            params: None,
            detail: Some(json!({"status":"succeeded"})),
            function_context: None,
        };
        let meta = ExecutionMeta {
            id: execution,
            title: "Routine success".into(),
            runbook_id: "rb_00000000000000000000000001".parse().unwrap(),
            version_id: "rbv_00000000000000000000000001".parse().unwrap(),
            runbook_slug: None,
            version: Some(1),
            url: String::new(),
            tags: vec![],
        };
        let (filtered, deliveries) =
            plan_fan_out(&scope, &intent, &meta, std::slice::from_ref(&target))?;
        assert!(deliveries.is_empty());
        store
            .record_event(&scope, filtered, deliveries, None)
            .await?;
        assert!(store.due_invocations(&scope, "group", 10).await?.is_empty());
        assert_eq!(
            factory
                .admin
                .client()
                .query_one(
                    "SELECT (SELECT count(*) FROM runbook.function_invocation)
                                  + (SELECT count(*) FROM runbook.invocation_receipt)",
                    &[]
                )
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        let mut event = fixture_event("evt_native", now);
        event.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
        let id = "whd_00000000000000000000000001".parse().unwrap();
        let delivery = new_delivery(id, &target, &event, None, now);
        assert!(
            store
                .record_event(&scope, event.clone(), vec![delivery.clone()], None)
                .await?
        );
        assert!(
            !store
                .record_event(&scope, event, vec![delivery.clone()], None)
                .await?
        );
        assert!(store.claim_deliveries(&scope, 1, 30_000).await?.is_empty());
        let fresh = PostgresWebhooks::new(factory.config.clone());
        let due = fresh.due_invocations(&scope, "group", 10).await?;
        let [invocation] = due.as_slice() else {
            panic!("expected one durable invocation");
        };
        let worker = "rn_00000000000000000000000001".parse().unwrap();
        let claim_id = "clm_00000000000000000000000001".parse().unwrap();
        let claim = fresh
            .claim_invocation(invocation, &worker, &claim_id,Some("same-request"))
            .await?;
        let different="clm_00000000000000000000000002".parse().unwrap();
        let replay=store.claim_invocation(invocation,&worker,&different,Some("same-request")).await?;
        assert_eq!(replay.claim_id,claim.claim_id);
        assert_eq!(replay.generation,claim.generation);
        assert_eq!(replay.lease_until_ms,claim.lease_until_ms);
        let other="rn_00000000000000000000000002".parse().unwrap();
        assert!(store.claim_invocation(invocation,&other,&different,Some("same-request")).await.is_err());
        assert!(
            store
                .claim_invocation(invocation, &worker, &claim_id,None)
                .await
                .is_err()
        );
        assert!(store.heartbeat_invocation(&claim).await.is_ok());
        use runbook_core::function_source_read::ReadAction;
        fresh
            .audit_invocation_read(&claim, ReadAction::Detail, Some(128))
            .await?;
        fresh
            .audit_invocation_read(&claim, ReadAction::Report, None)
            .await?;
        let read_audit = factory
            .admin
            .client()
            .query(
                "SELECT allowed,byte_count FROM runbook.function_invocation_read_audit
                 WHERE invocation_id=$1 ORDER BY allowed DESC",
                &[&invocation.id],
            )
            .await
            .unwrap();
        assert_eq!(
            read_audit
                .iter()
                .map(|row| (row.get::<_, bool>(0), row.get::<_, i64>(1)))
                .collect::<Vec<_>>(),
            [(true, 128), (false, 0)]
        );
        let receipts = factory.fresh_store(scope.clone()).await;
        let reservation = claim.receipt_reservation([8; 32])?;
        let ReservationOutcome::Execute(receipt) =
            receipts.reserve_invocation_receipt(&reservation).await?
        else {
            panic!("expected a reservation on the native invocation claim");
        };
        let sent = receipts
            .advance_invocation_receipt(
                &receipt.id,
                &reservation.owner,
                receipt.revision,
                ReceiptAction::Send {
                    exchange_id: "exchange".into(),
                    connection_id: "pager".into(),
                    request_fingerprint: [9; 32],
                },
            )
            .await?;
        receipts
            .advance_invocation_receipt(
                &sent.id,
                &reservation.owner,
                sent.revision,
                ReceiptAction::Confirm {
                    exchange_id: "exchange".into(),
                    provider_ref: "provider-ref".into(),
                },
            )
            .await?;
        store
            .report_invocation(
                &claim,
                InvocationOutcome {exit_code:None,
                    outputs: Some(Default::default()),
                    failure: None,
                    retryable: false,
                    logs: vec![],
                    compute: None,
                    report_digest: Some("same-report".into()),
                },
            )
            .await?;
        let (record, attempts) = fresh.delivery(&scope, &delivery.id).await?.unwrap();
        assert_eq!(record.state, runbook_model::DeliveryState::Delivered);
        assert_eq!(attempts.len(), 1);
        assert_eq!(attempts[0].status, None);
        assert!(
            fresh
                .invocation_report_replayed(
                    invocation,
                    &worker,
                    &claim_id,
                    claim.generation,
                    "same-report"
                )
                .await?
        );
        assert!(
            fresh
                .invocation_report_replayed(
                    invocation,
                    &worker,
                    &claim_id,
                    claim.generation,
                    "changed-report"
                )
                .await
                .is_err()
        );
        factory.admin.client().execute("INSERT INTO runbook.organization (org_id,title) VALUES ($1,'Test') ON CONFLICT DO NOTHING",&[&scope.org_id.as_str()]).await.unwrap();
        let cost = runbook_model::StepCost {
            compute_usd: 0.01,
            ..Default::default()
        };
        fresh
            .record_invocation_cost(invocation, &claim_id, &worker, &cost)
            .await?;
        fresh
            .record_invocation_cost(invocation, &claim_id, &worker, &cost)
            .await?;
        let sql = factory.admin.client();
        let charge = "SELECT compute_micro_usd::bigint FROM runbook.analytics_cost
                      WHERE source='invocation' AND execution_id IS NULL AND runner_group_id='group'";
        assert_eq!(sql.query_one(charge,&[]).await.unwrap().get::<_,i64>(0),10_000);

        // Recreate the analytics schema only inside this fixture transaction.
        // The old table has no report timestamp and accepted any finite amount.
        sql.batch_execute("BEGIN;
            DROP TRIGGER analytics_invocation ON runbook.function_invocation_compute;
            DROP FUNCTION runbook.capture_invocation_cost();
            DROP TRIGGER analytics_summary ON runbook.run_summary;
            DROP FUNCTION runbook.queue_analytics();
            DROP TABLE runbook.analytics_cost,runbook.analytics_step,runbook.analytics_run,runbook.analytics_due;")
            .await.unwrap();
        sql.batch_execute(include_str!("../migrations/0069_analytics.sql")).await.unwrap();
        assert_eq!(sql.query_one(charge,&[]).await.unwrap().get::<_,i64>(0),10_000);
        sql.batch_execute(r#"INSERT INTO runbook.function_invocation_compute
            SELECT invocation_id,org_id,project_id,'large',runner_id,'{"compute_usd":1e15}'
            FROM runbook.function_invocation_compute"#).await.unwrap();
        assert_eq!(sql.query_one("SELECT max(compute_micro_usd)::bigint FROM runbook.analytics_cost",&[]).await.unwrap().get::<_,i64>(0),1_000_000_000_000_000_000);
        sql.batch_execute("ROLLBACK").await.unwrap();
        assert_eq!(
            sql.query_one(
                "SELECT count(*) FROM runbook.function_invocation_compute",
                &[]
            )
            .await
            .unwrap()
            .get::<_, i64>(0),
            1
        );
        assert_eq!(
            sql.query_one(
                "SELECT body::jsonb->>'state' FROM runbook.invocation_receipt",
                &[]
            )
            .await
            .unwrap()
            .get::<_, String>(0),
            "completed"
        );

        let now = store.webhook_time_ms().await?;
        let mut expired = fixture_event("evt_native_expired", now);
        expired.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
        let id = "whd_00000000000000000000000002".parse().unwrap();
        let mut delivery = new_delivery(id, &target, &expired, None, now);
        delivery.window_ends_at_ms = now;
        assert!(
            store
                .record_event(&scope, expired, vec![delivery], None)
                .await?
        );
        assert_eq!(store.sweep_invocations(&scope, 10, None).await?, 1);
        let rows = store.deliveries(&scope, &target.id, 10, None).await?;
        let (expired, attempts) = rows
            .iter()
            .find(|(delivery, _)| delivery.event_id == "evt_native_expired")
            .unwrap();
        assert_eq!(expired.failure.as_deref(), Some("retries_exhausted"));
        assert_eq!(attempts[0].error.as_deref(), Some("deadline_expired"));

        let now = store.webhook_time_ms().await?;
        let mut no_runner = fixture_event("evt_native_no_runner", now);
        no_runner.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
        let id = "whd_00000000000000000000000005".parse().unwrap();
        let delivery = new_delivery(id, &target, &no_runner, None, now);
        store
            .record_event(&scope, no_runner, vec![delivery.clone()], None)
            .await?;
        let registry = runbook_core::runners::no_install();
        assert_eq!(
            store.sweep_invocations(&scope, 10, Some(&registry)).await?,
            1
        );
        let (unavailable, attempts) = store.delivery(&scope, &delivery.id).await?.unwrap();
        assert_eq!(unavailable.state, runbook_model::DeliveryState::Pending);
        assert!(unavailable.next_attempt_at_ms.unwrap() > now);
        assert_eq!(attempts[0].error.as_deref(), Some("no_eligible_runner"));
        assert!(
            store
                .ready_invocations(&scope.org_id, &[scope.project_id.to_string()], "group")
                .await?
                .is_empty()
        );

        for (ordinal, reason) in [
            (3, "function.policy_changed"),
            (4, "function.binding_changed"),
        ] {
            let now = store.webhook_time_ms().await?;
            let mut event = fixture_event(&format!("evt_native_denied_{ordinal}"), now);
            event.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
            let id = format!("whd_{ordinal:026}").parse().unwrap();
            let delivery = new_delivery(id, &target, &event, None, now);
            store
                .record_event(&scope, event, vec![delivery.clone()], None)
                .await?;
            let pending = fresh
                .due_invocations(&scope, "group", 10)
                .await?
                .pop()
                .unwrap();
            assert!(fresh.deny_invocation_admission(&pending, reason).await?);
            assert!(!fresh.deny_invocation_admission(&pending, reason).await?);
            assert!(
                fresh
                    .claim_invocation(&pending, &worker, &claim_id,None)
                    .await
                    .is_err()
            );
            let (record, attempts) = fresh.delivery(&scope, &delivery.id).await?.unwrap();
            assert_eq!(record.state, runbook_model::DeliveryState::Failed);
            assert_eq!(record.failure.as_deref(), Some(reason));
            assert_eq!(attempts.len(), 1);
            assert_eq!(attempts[0].error.as_deref(), Some(reason));
            let attempt = sql
                .query_one(
                    "SELECT body::jsonb->>'failure',claim_id,runner_id
                 FROM runbook.function_invocation_attempt WHERE invocation_id=$1",
                    &[&pending.id],
                )
                .await
                .unwrap();
            assert_eq!(attempt.get::<_, String>(0), reason);
            assert_eq!(attempt.get::<_, Option<String>>(1), None);
            assert_eq!(attempt.get::<_, Option<String>>(2), None);
        }

        let mut current = store.get_subscription(&scope, &target.id).await?.unwrap();
        current.name = "Renamed target".into();
        store.save_subscription(&scope, current, None).await?;
        let mut renamed = store.get_subscription(&scope, &target.id).await?.unwrap();
        assert_eq!(
            renamed.target.function().unwrap().authorization_generation,
            1
        );
        renamed.statuses.push("cancelled".into());
        store.save_subscription(&scope, renamed, None).await?;
        let revised = store.get_subscription(&scope, &target.id).await?.unwrap();
        assert_eq!(
            revised.target.function().unwrap().authorization_generation,
            2
        );

        store.delete_subscription(&scope, &target.id).await?;
        assert!(
            store
                .lookup_invocation(&scope.org_id, &invocation.id)
                .await?
                .is_some()
        );
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn ready_invocations_order_across_projects_and_cap_each_project() {
    with_factory(async |factory| {
        let store = PostgresWebhooks::new(factory.config.clone());
        let first = scope(1);
        let mut second = scope(2);
        second.org_id = first.org_id.clone();
        let now = store.webhook_time_ms().await?;
        let mut targets = [function_target(&first, now), function_target(&second, now)];
        targets[1].id = "whk_00000000000000000000000002".parse().unwrap();
        for target in &targets {
            store
                .create_subscription(&target.scope, target.clone(), 20, None)
                .await?;
        }
        for index in 1..=13 {
            let target = &targets[usize::from(index == 13)];
            let due = if index == 13 { now - 50 } else { now };
            let mut event = fixture_event(&format!("evt_ready_{index}"), due);
            event.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
            let delivery = new_delivery(
                format!("whd_{index:026}").parse().unwrap(),
                target,
                &event,
                None,
                due,
            );
            store
                .record_event(&target.scope, event, vec![delivery], None)
                .await?;
        }
        let projects = [first.project_id.to_string(), second.project_id.to_string()];
        let jobs = store
            .ready_invocations(&first.org_id, &projects, "group")
            .await?;
        assert_eq!(jobs.len(), 11);
        assert_eq!(jobs[0].0.scope, second);
        assert!(jobs[1..].iter().all(|(job, _)| job.scope == first));
        assert!(
            store
                .ready_invocations(&first.org_id, &projects, "other-group")
                .await?
                .is_empty()
        );
        assert!(
            store
                .ready_invocations(&scope(3).org_id, &projects, "group")
                .await?
                .is_empty()
        );
        assert!(
            store
                .deny_invocation_admission(&jobs[0].0, "function.policy_changed")
                .await?
        );
        let jobs = store
            .ready_invocations(&first.org_id, &projects, "group")
            .await?;
        assert_eq!(jobs.len(), 10);
        assert!(jobs.iter().all(|(job, _)| job.scope == first));
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only a test-owned database"]
async fn shared_capacity_fences_replicas_and_expires_with_lease() {
    with_factory(async |factory| {
        let store = PostgresWebhooks::new(factory.config.clone());
        let first = scope(1);
        let mut second = scope(2);
        second.org_id = first.org_id.clone();
        let now = store.webhook_time_ms().await?;
        let mut targets = [function_target(&first, now), function_target(&second, now)];
        targets[1].id = "whk_00000000000000000000000002".parse().unwrap();
        for target in &targets {
            store
                .create_subscription(&target.scope, target.clone(), 20, None)
                .await?;
        }
        for index in 1..=13 {
            let target = &targets[usize::from(index == 13)];
            let due = if index == 13 { now - 50 } else { now };
            let mut event = fixture_event(&format!("evt_ready_{index}"), due);
            event.function_event = Some(json!({"type":"execution.completed","status":"failed"}));
            let delivery = new_delivery(
                format!("whd_{index:026}").parse().unwrap(),
                target,
                &event,
                None,
                due,
            );
            store
                .record_event(&target.scope, event, vec![delivery], None)
                .await?;
        }
        let projects = [first.project_id.to_string(), second.project_id.to_string()];
        let jobs = store
            .ready_invocations(&first.org_id, &projects, "group")
            .await?;
        factory
            .admin
            .client()
            .batch_execute("INSERT INTO runbook.function_capacity VALUES ('','',1)")
            .await
            .unwrap();
        let other = PostgresWebhooks::new(factory.config.clone());
        let (left, right) = tokio::join!(
            claim_job(&store, &jobs[0].0, 1),
            claim_job(&other, &jobs[1].0, 2)
        );
        let (active, waiting, err) = if left.is_ok() {
            (0, 1, right)
        } else {
            (1, 0, left)
        };
        assert!(
            matches!(err, Err(StoreError::InvalidBatch("function.capacity"))),
            "{err:?}"
        );
        expire_job(factory, &store, &jobs[active].0).await?;
        let c = factory.admin.client();
        // A cancelled head (no ready projection) cannot hold the only slot.
        c.batch_execute("INSERT INTO runbook.function_queue(org_id,project_id,work_id,execution_id,ticket,seen_ms)
            VALUES ('o','p','gone','cancelled',-1,9223372036854775807)").await.unwrap();
        claim_job(&store, &jobs[waiting].0, 3).await?;
        expire_job(factory,&store,&jobs[waiting].0).await?;
        // One full project and four live waiters in another, with three free slots.
        c.batch_execute(&format!("UPDATE runbook.function_capacity SET slots=3;
          INSERT INTO runbook.function_capacity VALUES ('o','p',1);
          INSERT INTO runbook.runner_ready_steps(step_run_id,execution_id,org_id,project_id,agent_id,ready_at_ms)
            SELECT 'step'||n,'run','o',CASE WHEN n<=2 THEN 'p' ELSE 'q' END,'agent',0 FROM generate_series(1,4)n;
          INSERT INTO runbook.function_queue(org_id,project_id,work_id,execution_id,seen_ms)
            SELECT org_id,project_id,step_run_id,execution_id,{now} FROM runbook.runner_ready_steps ORDER BY step_run_id;
          INSERT INTO runbook.function_queue(org_id,project_id,work_id,seen_ms)
            VALUES ('{}','{}','{}',{now})",first.org_id,first.project_id,jobs[2].0.id)).await.unwrap();
        assert!(matches!(claim_job(&store,&jobs[2].0,4).await,Err(StoreError::InvalidBatch("function.capacity"))));
        c.batch_execute("DELETE FROM runbook.runner_ready_steps WHERE step_run_id = 'step3'").await.unwrap();
        claim_job(&store,&jobs[2].0,5).await?;
        Ok(())
    })
    .await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn limits_clear_independently_and_project_changes_are_recorded() {
    use runbook_store_conformance::portable::{directory, p, user};
    use runbook_store_postgres::function_capacity::limit;
    with_factory(async |f| {
        directory(&f.fresh_directory()).await;
        let project=p();
        let actor=user(1);
        let target=Some((&project,&actor));
        assert_eq!(limit(&f.config,None,None).await?,None);
        assert_eq!(limit(&f.config,None,Some(Some(8))).await?,Some(8));
        assert_eq!(limit(&f.config,target,Some(Some(2))).await?,Some(2));
        assert_eq!(limit(&f.config,target,Some(None)).await?,None);
        assert_eq!(limit(&f.config,None,None).await?,Some(8));
        assert_eq!(limit(&f.config,None,Some(None)).await?,None);
        assert_eq!(f.admin.client().query_one("SELECT count(*) FROM runbook.git_audit WHERE details::jsonb->>'event'='project.function_capacity_changed'",&[]).await.unwrap().get::<_,i64>(0),2);
        Ok(())
    }).await;
}
