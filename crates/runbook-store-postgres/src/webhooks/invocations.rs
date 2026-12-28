use super::*;
use runbook_core::webhooks::{
    FunctionInvocation, FunctionWebhookTarget, INVOCATION_LEASE_MS, InvocationClaim,
    InvocationOutcome, TransportResult, complete,
};
use runbook_model::{ClaimId, OrganizationId, RunnerId, RunnerStatusView};

const STALE: StoreError = StoreError::InvalidBatch("function.invocation_stale");
const ATTEMPT_MS: i64 = 30_000;

pub(super) async fn insert(
    c: &Client,
    scope: &TenantScope,
    delivery: &DeliveryRecord,
    event: &EventRecord,
    target: &FunctionWebhookTarget,
) -> Result<(), StoreError> {
    let (Some(execution_id), Some(input)) =
        (event.execution_id.as_ref(), event.function_event.as_ref())
    else {
        return Err(StoreError::InvalidBatch("function.invocation_input"));
    };
    if event.invocation_origin.is_some()
        || (delivery.redelivery_of.is_none() && target.effective_at_ms > event.created_at_ms)
    {
        return Err(StoreError::InvalidBatch("function.invocation_input"));
    }
    let invocation = FunctionInvocation {
        id: format!("inv_{}", &delivery.id.as_str()[4..]),
        scope: scope.clone(),
        subscription_id: delivery.subscription_id.clone(),
        delivery_id: delivery.id.clone(),
        event_id: event.event_id.clone(),
        execution_id: execution_id.clone(),
        target: target.clone(),
        event: input.clone(),
        deadline_at_ms: delivery.window_ends_at_ms,
    };
    insert_delivery(c, scope, delivery).await?;
    let (org, project) = tenant(scope);
    c.execute(
        "INSERT INTO runbook.function_invocation
         (invocation_id,org_id,project_id,delivery_id,subscription_id,group_id,function_id,ordinal,authorization_generation,body,deadline_at_ms)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",
        &[&invocation.id, &org, &project, &invocation.delivery_id.as_str(), &invocation.subscription_id.as_str(),
          &target.execution.group_id, &target.version.function_id, &i64::from(target.version.version),
          &int(target.authorization_generation)?, &encode(&invocation)?, &invocation.deadline_at_ms],
    ).await.map_err(db)?;
    Ok(())
}

fn valid_target(subscription: &Subscription, invocation: &FunctionInvocation) -> bool {
    subscription.enabled && subscription.target.function() == Some(&invocation.target)
}

async fn project_lock(c: &Client, scope: &TenantScope) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    c.execute("SELECT pg_advisory_xact_lock(hashtextextended('webhook-invocation:' || $1 || ':' || $2, 0))",
        &[&org, &project]).await.map_err(db)?;
    Ok(())
}

impl PostgresWebhooks {
    pub async fn lookup_invocation(
        &self,
        org: &OrganizationId,
        id: &str,
    ) -> Result<Option<FunctionInvocation>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .query_opt(
                "SELECT body FROM runbook.function_invocation WHERE org_id=$1 AND invocation_id=$2",
                &[&org.as_str(), &id],
            )
            .await
            .map_err(db)?
            .map(|row| decode(row.get(0)))
            .transpose()
    }

    pub async fn live_invocation(
        &self,
        invocation: &FunctionInvocation,
        worker: &RunnerId,
        claim: &ClaimId,
        generation: u64,
    ) -> Result<InvocationClaim, StoreError> {
        self.transaction(async |c| {
            let scope = &invocation.scope;
            let subscription = lock_subscription(c, scope, &invocation.subscription_id).await?.ok_or(STALE)?;
            if !valid_target(&subscription, invocation) { return Err(STALE); }
            let now = now_ms(c).await?;
            let (org, project) = tenant(scope);
            let row = c.query_opt("SELECT lease_until_ms,attempt_deadline_ms FROM runbook.function_invocation
                WHERE org_id=$1 AND project_id=$2 AND invocation_id=$3 AND runner_id=$4 AND claim_id=$5
                AND claim_generation=$6 AND lease_until_ms>$7",
                &[&org,&project,&invocation.id,&worker.as_str(),&claim.as_str(),&int(generation)?,&now])
                .await.map_err(db)?.ok_or(STALE)?;
            Ok(InvocationClaim { invocation: invocation.clone(), worker: worker.clone(), claim_id: claim.clone(),
                generation, lease_until_ms: row.get(0), attempt_deadline_ms: row.get(1) })
        }).await
    }

    pub async fn due_invocations(
        &self,
        scope: &TenantScope,
        group: &str,
        limit: u32,
    ) -> Result<Vec<FunctionInvocation>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let now = now_ms(c).await?;
        let (org, project) = tenant(scope);
        c.query("SELECT i.body FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING (delivery_id)
          WHERE i.org_id=$1 AND i.project_id=$2 AND i.group_id=$3 AND d.state='pending'
            AND d.next_attempt_at_ms<=$4 AND i.claim_id IS NULL
          ORDER BY d.next_attempt_at_ms,i.invocation_id LIMIT $5",
          &[&org,&project,&group,&now,&i64::from(limit.min(64))])
            .await.map_err(db)?.into_iter().map(|row| decode(row.get(0))).collect()
    }

    /// Select across all authorized projects in one snapshot with a cap per project.
    pub async fn ready_invocations(
        &self,
        org: &OrganizationId,
        projects: &[String],
        group: &str,
    ) -> Result<Vec<(FunctionInvocation, i64)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let now = now_ms(c).await?;
        let rows = c.query(
            "SELECT q.body,q.due FROM unnest($2::text[]) AS project(id)
             CROSS JOIN LATERAL (
                SELECT i.body,d.next_attempt_at_ms AS due,i.invocation_id
                FROM runbook.webhook_delivery d
                JOIN runbook.function_invocation i USING (delivery_id)
                JOIN runbook.webhook_subscription s ON s.subscription_id=i.subscription_id
                WHERE d.org_id=$1 AND d.project_id=project.id
                  AND d.target_kind='function' AND d.state='pending' AND d.next_attempt_at_ms<=$4
                  AND i.group_id=$3 AND i.claim_id IS NULL AND i.deadline_at_ms>$4
                  AND s.body::jsonb->>'enabled'='true'
                  AND s.body::jsonb #>> '{target,authorization_generation}'=i.authorization_generation::text
                ORDER BY d.next_attempt_at_ms,i.invocation_id LIMIT 10
             ) q ORDER BY q.due,q.invocation_id LIMIT 100",
            &[&org.as_str(), &projects, &group, &now],
        ).await.map_err(db)?;
        rows.into_iter()
            .map(|row| Ok((decode(row.get(0))?, row.get(1))))
            .collect()
    }

    /// The host must have checked the live native worker and reviewed pin.
    pub async fn claim_invocation(
        &self,
        invocation: &FunctionInvocation,
        worker: &RunnerId,
        claim_id: &ClaimId,
        request_digest: Option<&str>,
    ) -> Result<InvocationClaim, StoreError> {
        let scope = &invocation.scope;
        self.transaction(async |c| {
            project_lock(c, scope).await?;
            let subscription = lock_subscription(c, scope, &invocation.subscription_id).await?.ok_or(STALE)?;
            let (org, project) = tenant(scope);
            let now = now_ms(c).await?;
            if !valid_target(&subscription, invocation) || now >= invocation.deadline_at_ms {
                return Err(STALE);
            }
            if let Some(digest)=request_digest
                && let Some(row)=c.query_opt("SELECT claim_id,claim_generation,lease_until_ms,attempt_deadline_ms
                    FROM runbook.function_invocation WHERE org_id=$1 AND project_id=$2 AND invocation_id=$3
                    AND runner_id=$4 AND claim_request_digest=$5 AND lease_until_ms>$6 AND claim_id IS NOT NULL",
                    &[&org,&project,&invocation.id,&worker.as_str(),&digest,&now]).await.map_err(db)? {
                return Ok(Some(InvocationClaim { invocation:invocation.clone(),worker:worker.clone(),
                    claim_id:row.get::<_,&str>(0).parse().map_err(|_|STALE)?,generation:uint(row.get(1))?,
                    lease_until_ms:row.get(2),attempt_deadline_ms:row.get(3)}))
            }
            let active = c.query_one("SELECT count(*), count(*) FILTER (WHERE subscription_id=$3)
                FROM runbook.function_invocation WHERE org_id=$1 AND project_id=$2 AND lease_until_ms>$4",
                &[&org,&project,&invocation.subscription_id.as_str(),&now]).await.map_err(db)?;
            if active.get::<_, i64>(0) >= 2 || active.get::<_, i64>(1) >= 1 {
                return Err(StoreError::InvalidBatch("function.invocation_capacity"));
            }
            if !crate::function_capacity::admit(c,scope,&invocation.id,None).await? {return Ok(None)}
            // The attempt's run time is ATTEMPT_MS; its deadline also allows
            // for the runner waiting on a cold node to start the sandbox.
            let deadline = now
                .saturating_add(ATTEMPT_MS)
                .saturating_add(runbook_engine::FUNCTION_PROVISION_MS)
                .min(invocation.deadline_at_ms);
            let lease = now.saturating_add(INVOCATION_LEASE_MS).min(deadline);
            let row = c.query_opt("UPDATE runbook.function_invocation i SET claim_generation=claim_generation+1,
                runner_id=$4,claim_id=$5,started_at_ms=$6,lease_until_ms=$7,attempt_deadline_ms=$8,claim_request_digest=$10
                FROM runbook.webhook_delivery d WHERE i.invocation_id=$1 AND i.org_id=$2 AND i.project_id=$3
                  AND i.body=$9 AND i.claim_id IS NULL AND i.delivery_id=d.delivery_id AND d.state='pending'
                  AND d.next_attempt_at_ms<=$6 RETURNING i.claim_generation",
                &[&invocation.id,&org,&project,&worker.as_str(),&claim_id.as_str(),&now,&lease,&deadline,&encode(invocation)?,&request_digest],
            ).await.map_err(db)?.ok_or(STALE)?;
            let generation = uint(row.get(0))?;
            c.execute("INSERT INTO runbook.function_invocation_attempt(invocation_id,generation,claim_id,runner_id,body,org_id,project_id)
                VALUES ($1,$2,$3,$4,'null',$5,$6)", &[&invocation.id,&int(generation)?,&claim_id.as_str(),&worker.as_str(),&org,&project])
                .await.map_err(db)?;
            Ok(Some(InvocationClaim { invocation: invocation.clone(), worker: worker.clone(), claim_id: claim_id.clone(),
                generation, lease_until_ms: lease, attempt_deadline_ms: deadline }))
        }).await?.ok_or(crate::function_capacity::WAIT)
    }

    /// Record an admission denial only while the reviewed target and due, unclaimed job match.
    pub async fn deny_invocation_admission(
        &self,
        invocation: &FunctionInvocation,
        reason: &'static str,
    ) -> Result<bool, StoreError> {
        self.transaction(async |c| {
            let scope = &invocation.scope;
            let Some(mut subscription) =
                lock_subscription(c, scope, &invocation.subscription_id).await?
            else {
                return Ok(false);
            };
            if !valid_target(&subscription, invocation) {
                return Ok(false);
            }
            let (org, project) = tenant(scope);
            let now = now_ms(c).await?;
            let Some(row) = c
                .query_opt(
                    "SELECT i.claim_generation, d.body FROM runbook.function_invocation i
                 JOIN runbook.webhook_delivery d USING (delivery_id)
                 WHERE i.invocation_id=$1 AND i.org_id=$2 AND i.project_id=$3
                   AND i.body=$4 AND i.claim_id IS NULL AND d.state='pending'
                   AND d.next_attempt_at_ms<=$5 FOR UPDATE OF i,d",
                    &[&invocation.id, &org, &project, &encode(invocation)?, &now],
                )
                .await
                .map_err(db)?
            else {
                return Ok(false);
            };
            let generation = uint(row.get(0))?.checked_add(1).ok_or(STALE)?;
            let delivery = decode(row.get(1))?;
            c.execute(
                "UPDATE runbook.function_invocation SET claim_generation=$2 WHERE invocation_id=$1",
                &[&invocation.id, &int(generation)?],
            )
            .await
            .map_err(db)?;
            let outcome = InvocationOutcome {
                exit_code: None,
                outputs: None,
                failure: Some(reason.into()),
                retryable: false,
                logs: Vec::new(),
                compute: None,
                report_digest: None,
            };
            finish_invocation(
                c,
                invocation,
                &delivery,
                &mut subscription,
                generation,
                now,
                now,
                &outcome,
            )
            .await?;
            Ok(true)
        })
        .await
    }

    pub async fn heartbeat_invocation(&self, claim: &InvocationClaim) -> Result<i64, StoreError> {
        self.transaction(async |c| {
            let scope=&claim.invocation.scope;
            let subscription=lock_subscription(c,scope,&claim.invocation.subscription_id).await?.ok_or(STALE)?;
            if !valid_target(&subscription,&claim.invocation) { return Err(STALE); }
            crate::function_capacity::lock(c).await?;
            let now=now_ms(c).await?;
            let (org,project)=tenant(scope);
            let row=c.query_opt("UPDATE runbook.function_invocation SET lease_until_ms=least(attempt_deadline_ms,$7)
                WHERE invocation_id=$1 AND org_id=$2 AND project_id=$3 AND runner_id=$4 AND claim_id=$5
                AND claim_generation=$6 AND lease_until_ms>$8 RETURNING lease_until_ms",
                &[&claim.invocation.id,&org,&project,&claim.worker.as_str(),&claim.claim_id.as_str(),
                  &int(claim.generation)?,&now.saturating_add(INVOCATION_LEASE_MS),&now]).await.map_err(db)?.ok_or(STALE)?;
            Ok(row.get(0))
        }).await
    }

    pub async fn report_invocation(
        &self,
        claim: &InvocationClaim,
        mut outcome: InvocationOutcome,
    ) -> Result<(), StoreError> {
        if outcome.outputs.is_some() == outcome.failure.is_some()
            || outcome.logs.iter().map(String::len).sum::<usize>() > 32 * 1024
            || serde_json::to_vec(&outcome.outputs).map_or(true, |bytes| bytes.len() > 64 * 1024)
        {
            return Err(StoreError::InvalidBatch("function.invocation_report"));
        }
        outcome.logs = runbook_core::redact::redact_lines(outcome.logs);
        self.transaction(async |c| {
            crate::operation_receipts::lock(c, &claim.invocation.scope).await?;

            let scope=&claim.invocation.scope;
            let mut subscription=lock_subscription(c,scope,&claim.invocation.subscription_id).await?.ok_or(STALE)?;
            if !valid_target(&subscription,&claim.invocation) { return Err(STALE); }
            let now=now_ms(c).await?;
            let (org,project)=tenant(scope);
            let row=c.query_opt("SELECT i.started_at_ms,d.body FROM runbook.function_invocation i
                JOIN runbook.webhook_delivery d USING (delivery_id)
                WHERE i.invocation_id=$1 AND i.org_id=$2 AND i.project_id=$3 AND i.runner_id=$4 AND i.claim_id=$5
                AND i.claim_generation=$6 AND i.lease_until_ms>$7 AND d.state='pending' FOR UPDATE OF i,d",
                &[&claim.invocation.id,&org,&project,&claim.worker.as_str(),&claim.claim_id.as_str(),
                  &int(claim.generation)?,&now]).await.map_err(db)?.ok_or(STALE)?;
            let delivery: DeliveryRecord=decode(row.get(1))?;
            let started:i64=row.get(0);
            finalize_receipt(c, claim, &mut outcome, now).await?;
            finish_invocation(c,&claim.invocation,&delivery,&mut subscription,claim.generation,started,now,&outcome).await
        }).await
    }
}

#[allow(clippy::too_many_arguments)]
async fn finish_invocation(
    c: &Client,
    invocation: &FunctionInvocation,
    delivery: &DeliveryRecord,
    subscription: &mut Subscription,
    generation: u64,
    started: i64,
    now: i64,
    outcome: &InvocationOutcome,
) -> Result<(), StoreError> {
    let latency_ms = now.saturating_sub(started).max(0) as u64;
    let transport = if outcome.outputs.is_some() {
        TransportResult::Response {
            status: 200,
            latency_ms,
            snippet: String::new(),
        }
    } else if outcome.retryable {
        TransportResult::Failed {
            error: "function_failed",
            latency_ms,
        }
    } else {
        TransportResult::Blocked {
            reason: "function_failed",
        }
    };
    let mut completion = complete(delivery, &transport, started);
    completion.attempt.status = None;
    completion.attempt.latency_ms = latency_ms;
    completion.attempt.error = outcome.failure.clone();
    if completion.state == DeliveryState::Failed
        && (!outcome.retryable || completion.failure.as_deref() != Some("retries_exhausted"))
    {
        completion.failure = outcome.failure.clone();
    }
    let mut record = delivery.clone();
    record.attempts = completion.attempt.number;
    record.state = completion.state;
    record.next_attempt_at_ms = completion.next_attempt_at_ms;
    record.failure = completion.failure;
    c.execute("UPDATE runbook.webhook_delivery SET state=$2,next_attempt_at_ms=$3,body=$4 WHERE delivery_id=$1",
        &[&record.id.as_str(),&label(&record.state)?,&record.next_attempt_at_ms,&encode(&record)?]).await.map_err(db)?;
    c.execute(
        "INSERT INTO runbook.webhook_attempt(delivery_id,number,at_ms,body) VALUES ($1,$2,$3,$4)",
        &[
            &record.id.as_str(),
            &i32::try_from(record.attempts).map_err(|_| STALE)?,
            &started,
            &encode(&completion.attempt)?,
        ],
    )
    .await
    .map_err(db)?;
    let (org, project) = tenant(&invocation.scope);
    c.execute("INSERT INTO runbook.function_invocation_attempt(invocation_id,generation,body,org_id,project_id,exit_code) VALUES ($1,$2,$3,$4,$5,$6)
         ON CONFLICT (invocation_id,generation) DO UPDATE SET body=EXCLUDED.body,exit_code=EXCLUDED.exit_code",
        &[&invocation.id,&int(generation)?,&encode(outcome)?,&org,&project,&outcome.exit_code.map(i16::from)]).await.map_err(db)?;
    c.execute("UPDATE runbook.function_invocation SET claim_id=NULL,runner_id=NULL,lease_until_ms=NULL,attempt_deadline_ms=NULL WHERE invocation_id=$1",
        &[&invocation.id]).await.map_err(db)?;
    if !valid_target(subscription, invocation) {
        return Ok(());
    }
    let before = subscription.clone();
    subscription.record_attempt(
        record.state == DeliveryState::Delivered,
        now,
        outcome.failure.as_deref(),
    );
    if *subscription != before {
        subscription.revise_target(&before, now)?;
        subscription.revision += 1;
        write_subscription(c, subscription).await?;
    }
    Ok(())
}

impl PostgresWebhooks {
    pub async fn audit_invocation_read(
        &self,
        claim: &InvocationClaim,
        action: runbook_core::function_source_read::ReadAction,
        bytes: Option<usize>,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            let subscription = lock_subscription(
                c, &claim.invocation.scope, &claim.invocation.subscription_id
            ).await?.ok_or(STALE)?;
            if !valid_target(&subscription, &claim.invocation) {
                return Err(STALE);
            }
            let now=now_ms(c).await?;
            let (org,project)=tenant(&claim.invocation.scope);
            let rows=c.execute("INSERT INTO runbook.function_invocation_read_audit
                (invocation_id,generation,sponsor,action,allowed,byte_count,at_ms,org_id,project_id)
                SELECT invocation_id,claim_generation,$6,$7,$8,$9,$10,org_id,project_id FROM runbook.function_invocation
                WHERE invocation_id=$1 AND org_id=$2 AND project_id=$3 AND claim_id=$4 AND claim_generation=$5 AND lease_until_ms>$10
                  AND (SELECT count(*) FROM runbook.function_invocation_read_audit
                       WHERE invocation_id=$1 AND generation=$5)<32
                  AND (SELECT coalesce(sum(byte_count),0) FROM runbook.function_invocation_read_audit
                       WHERE invocation_id=$1 AND generation=$5)+$9::bigint<=4194304",
                &[&claim.invocation.id,&org,&project,&claim.claim_id.as_str(),&int(claim.generation)?,
                  &claim.invocation.target.sponsor.as_str(),&label(&action)?,&bytes.is_some(),
                  &int(bytes.unwrap_or(0) as u64)?,&now]).await.map_err(db)?;
            if rows!=1 { return Err(STALE); }
            Ok(())
        }).await
    }
}

async fn finalize_receipt(
    c: &Client,
    claim: &InvocationClaim,
    outcome: &mut InvocationOutcome,
    now: i64,
) -> Result<(), StoreError> {
    if !claim.receipt_required() {
        return Ok(());
    }
    use crate::operation_receipts::{invocation as sql, secret};
    use runbook_core::operation_receipts::ReceiptState;
    let scope = &claim.invocation.scope;
    let Some(key) = secret(c, scope).await? else {
        return if outcome.outputs.is_some() {
            Err(STALE)
        } else {
            Ok(())
        };
    };
    let id = claim.receipt_reservation(key)?.id(&key)?;
    let Some(mut receipt) = sql::read(c, scope, &id).await? else {
        return if outcome.outputs.is_some() {
            Err(STALE)
        } else {
            Ok(())
        };
    };
    if let Some(outputs) = outcome.outputs.clone() {
        if receipt.state == ReceiptState::Completed {
            if receipt.outputs != outputs {
                return Err(STALE);
            }
        } else if matches!(
            receipt.state,
            ReceiptState::Sending | ReceiptState::OutcomeUnknown
        ) {
            receipt.observe(false, now);
            outcome.outputs = None;
            outcome.failure = Some("receipt.outcome_unknown".into());
            outcome.retryable = false;
        } else {
            receipt.complete_invocation(&claim.receipt_owner(), receipt.revision, outputs, now)?;
        }
    } else if receipt.owner.as_ref() == Some(&claim.receipt_owner())
        && matches!(
            receipt.state,
            ReceiptState::Sending | ReceiptState::OutcomeUnknown
        )
    {
        receipt.observe(false, now);
        outcome.failure = Some("receipt.outcome_unknown".into());
        outcome.retryable = false;
    }
    sql::write(c, scope, &receipt).await
}

pub(super) async fn cancel_subscription_invocations(
    c: &Client,
    scope: &TenantScope,
    subscription: &mut Subscription,
    now: i64,
) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    let rows = c
        .query(
            "SELECT i.body,d.body,i.claim_generation,i.started_at_ms,i.claim_id IS NOT NULL
         FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING(delivery_id)
         WHERE i.org_id=$1 AND i.project_id=$2 AND i.subscription_id=$3 AND d.state='pending'
         FOR UPDATE OF i,d",
            &[&org, &project, &subscription.id.as_str()],
        )
        .await
        .map_err(db)?;
    let outcome = InvocationOutcome {
        exit_code: None,
        outputs: None,
        failure: Some("subscription_disabled".into()),
        retryable: false,
        logs: Vec::new(),
        compute: None,
        report_digest: None,
    };
    for row in rows {
        let invocation = decode(row.get(0))?;
        let delivery = decode(row.get(1))?;
        let active: bool = row.get(4);
        let generation = uint(row.get(2))? + u64::from(!active);
        let started = row
            .get::<_, Option<i64>>(3)
            .filter(|_| active)
            .unwrap_or(now);
        finish_invocation(
            c,
            &invocation,
            &delivery,
            subscription,
            generation,
            started,
            now,
            &outcome,
        )
        .await?;
    }
    Ok(())
}

pub(super) async fn fence_subscription_receipts(
    c: &Client,
    scope: &TenantScope,
    id: &WebhookId,
    now: i64,
) -> Result<(), StoreError> {
    use crate::operation_receipts::invocation as sql;
    use runbook_core::operation_receipts::invocation::InvocationReceipt;
    let (org, project) = tenant(scope);
    let rows = c
        .query(
            "SELECT body FROM runbook.invocation_receipt
         WHERE org_id=$1 AND project_id=$2 AND subscription_id=$3
           AND body::jsonb->>'state'='sending' FOR UPDATE",
            &[&org, &project, &id.as_str()],
        )
        .await
        .map_err(db)?;
    for row in rows {
        let mut receipt: InvocationReceipt = decode(row.get(0))?;
        receipt.observe(false, now);
        sql::write(c, scope, &receipt).await?;
    }
    Ok(())
}

impl PostgresWebhooks {
    pub async fn sweep_invocations(
        &self,
        scope: &TenantScope,
        limit: u32,
        registry: Option<&RunnerStatusView>,
    ) -> Result<u64, StoreError> {
        let ids = {
            let conn = self.pool.get().await.map_err(connection)?;
            let c = conn.client();
            let time = now_ms(c).await?;
            let (org, project) = tenant(scope);
            c.query(
                include_str!("sweep_candidates.sql"),
                &[
                    &org,
                    &project,
                    &time,
                    &i64::from(limit),
                    &registry.is_some(),
                ],
            )
            .await
            .map_err(db)?
            .into_iter()
            .map(|r| r.get::<_, String>(0))
            .collect::<Vec<_>>()
        };
        let mut swept = 0;
        for id in ids {
            let Some(invocation) = self.lookup_invocation(&scope.org_id, &id).await? else {
                continue;
            };
            swept += u64::from(self.transaction(async |c| {
                crate::operation_receipts::lock(c,scope).await?;
                let Some(mut subscription)=lock_subscription(c,scope,&invocation.subscription_id).await? else {return Ok(false);};
                let now=now_ms(c).await?;
                let (org,project)=tenant(scope);
                let Some(row)=c.query_opt("SELECT i.started_at_ms,i.lease_until_ms,i.runner_id,i.claim_id,
                    i.claim_generation,i.attempt_deadline_ms,d.body,d.next_attempt_at_ms FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING(delivery_id)
                    WHERE i.org_id=$1 AND i.project_id=$2 AND i.invocation_id=$3 AND d.state='pending' FOR UPDATE OF i,d",
                    &[&org,&project,&id]).await.map_err(db)? else { return Ok(false); };
                let deadline:i64=invocation.deadline_at_ms;
                let lease:Option<i64>=row.get(1);
                let enabled=valid_target(&subscription,&invocation);
                let due: Option<i64> = row.get(7);
                let pin = &invocation.target.execution;
                let retired = registry.is_some_and(|registry| {
                    runbook_core::function_admission::image_retired(registry, &pin.group_id, &pin.environment)
                });
                let no_runner = lease.is_none() && due.is_some_and(|at|at<=now) && registry.is_some_and(|registry| {
                    !registry.runners.iter().any(|worker| worker.functions.as_ref().and_then(|f|f.invocation_protocol_version)==Some(1)
                        && runbook_core::function_admission::check_worker(registry,&scope.project_id,&worker.id,pin,now).is_ok())
                });
                if enabled && now < deadline && lease.is_none_or(|t|t>now) && !no_runner && !retired {
                    return Ok(false);
                }
                let reason = if !subscription.enabled {
                    "subscription_disabled"
                } else if !enabled {
                    "target_superseded"
                } else if retired {
                    runbook_core::function_admission::Unavailable::RetiredImage.code()
                } else if lease.is_some() {
                    "lease_expired"
                } else if no_runner {
                    "no_eligible_runner"
                } else {
                    "deadline_expired"
                };
                let mut generation=uint(row.get(4))?;
                let started: Option<i64> = if lease.is_some() { row.get(0) } else { None };
                let mut outcome=InvocationOutcome {exit_code:None,
                    outputs:None,
                    failure:Some(reason.into()),retryable:enabled && !retired,
                    logs:Vec::new(),compute:None,report_digest:None,
                };
                if let (Some(worker),Some(claim_id),Some(lease))=(row.get::<_,Option<String>>(2),row.get::<_,Option<String>>(3),lease) {
                    let claim=InvocationClaim { invocation:invocation.clone(),worker:worker.parse().map_err(|_|STALE)?,
                        claim_id:claim_id.parse().map_err(|_|STALE)?,generation,lease_until_ms:lease,attempt_deadline_ms:row.get(5) };
                    finalize_receipt(c,&claim,&mut outcome,now).await?;
                } else {
                    generation+=1;
                    c.execute("UPDATE runbook.function_invocation SET claim_generation=$2 WHERE invocation_id=$1",
                        &[&id,&int(generation)?]).await.map_err(db)?;
                }
                let delivery=decode(row.get(6))?;
                finish_invocation(c,&invocation,&delivery,&mut subscription,generation,started.unwrap_or(now),now,&outcome).await?;
                Ok(true)
            }).await?);
        }
        Ok(swept)
    }
}

impl PostgresWebhooks {
    pub async fn invocation_report_replayed(
        &self,
        invocation: &FunctionInvocation,
        worker: &RunnerId,
        claim: &ClaimId,
        generation: u64,
        digest: &str,
    ) -> Result<bool, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let (org, project) = tenant(&invocation.scope);
        let row = conn
            .client()
            .query_opt(
                "SELECT a.body::jsonb->>'report_digest' FROM runbook.function_invocation_attempt a
            JOIN runbook.function_invocation i USING(invocation_id)
            WHERE i.org_id=$1 AND i.project_id=$2 AND i.invocation_id=$3 AND a.runner_id=$4
              AND a.claim_id=$5 AND a.generation=$6",
                &[
                    &org,
                    &project,
                    &invocation.id,
                    &worker.as_str(),
                    &claim.as_str(),
                    &int(generation)?,
                ],
            )
            .await
            .map_err(db)?;
        match row.and_then(|row| row.get::<_, Option<String>>(0)) {
            Some(saved) if saved == digest => Ok(true),
            Some(_) => Err(StoreError::InvalidBatch(
                "function.invocation_report_conflict",
            )),
            None => Ok(false),
        }
    }

    pub async fn record_invocation_cost(
        &self,
        invocation: &FunctionInvocation,
        claim: &ClaimId,
        runner: &RunnerId,
        cost: &runbook_model::StepCost,
    ) -> Result<(), StoreError> {
        if !cost.valid()
            || cost.model_usd != 0.0
            || cost.input_tokens != 0
            || cost.output_tokens != 0
            || cost.cached_tokens != 0
        {
            return Err(StoreError::InvalidBatch("function.invocation_compute_only"));
        }
        self.transaction(async |c| {
            let (org,project)=tenant(&invocation.scope);
            let body=encode(cost)?;
            // Migration 0069 mirrors the first insert into analytics, including old replicas.
            let changed=c.execute("INSERT INTO runbook.function_invocation_compute(invocation_id,claim_id,runner_id,body,org_id,project_id)
                SELECT i.invocation_id,a.claim_id,a.runner_id,$6,i.org_id,i.project_id FROM runbook.function_invocation i
                JOIN runbook.function_invocation_attempt a USING(invocation_id)
                WHERE i.org_id=$1 AND i.project_id=$2 AND i.invocation_id=$3 AND a.claim_id=$4 AND a.runner_id=$5
                ON CONFLICT(invocation_id,claim_id) DO UPDATE SET body=EXCLUDED.body
                WHERE runbook.function_invocation_compute.body=EXCLUDED.body",
                &[&org,&project,&invocation.id,&claim.as_str(),&runner.as_str(),&body]).await.map_err(db)?;
            if changed!=1 { return Err(STALE); }
            Ok(())
        }).await
    }
}
