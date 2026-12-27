//! C1 WebhookStore on PostgreSQL. Each call is one transaction; every query
//! filters by organization and project. Claims lock due rows with
//! `FOR UPDATE SKIP LOCKED` and bump a generation that fences completion,
//! all on the database clock.
use crate::{
    DatabaseConfig,
    execution::{READ_COMMITTED, finish},
    pool::Pool,
    rows::{connection, db, decode, encode, int, is_unique_violation, label, uint},
};
use runbook_core::{
    StoreError,
    catalog::TenantScope,
    webhooks::{
        AttemptCompletion, AttemptRecord, DeliveryLease, DeliveryRecord, EventRecord,
        FunctionWebhookChange, InvocationFilter, StoredInvocation, Subscription, WebhookReplay,
        WebhookStore,
    },
};
use runbook_model::{DeliveryId, DeliveryState, ExecutionId, WebhookId};
use std::{cell::Cell, rc::Rc};
use tokio_postgres::Client;

mod invocations;
mod triggers;

const NOW_MS: &str = "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint";

#[derive(Clone)]
pub struct PostgresWebhooks {
    pool: Rc<Pool>,
    fail_completion: Rc<Cell<bool>>,
    quarantined: Rc<Cell<usize>>,
}
impl PostgresWebhooks {
    pub fn new(config: DatabaseConfig) -> Self {
        Self {
            pool: Pool::new(config),
            fail_completion: Rc::default(),
            quarantined: Rc::default(),
        }
    }
    /// Committed poison deliveries since the delivery worker last checked.
    pub fn take_quarantined(&self) -> usize {
        self.quarantined.take()
    }
    /// Test hook: the next completion fails before writing, as if the
    /// worker crashed after the receiver accepted.
    #[doc(hidden)]
    pub fn fail_next_completion(&self) {
        self.fail_completion.set(true);
    }
    async fn transaction<T>(
        &self,
        body: impl AsyncFnOnce(&Client) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut conn = self.pool.get().await.map_err(connection)?;
        conn.begin(READ_COMMITTED).await.map_err(db)?;
        let result = body(conn.client()).await;
        finish(&mut conn, result).await
    }
}

async fn now_ms(c: &Client) -> Result<i64, StoreError> {
    c.query_one(NOW_MS, &[]).await.map(|r| r.get(0)).map_err(db)
}
fn tenant(scope: &TenantScope) -> (&str, &str) {
    (scope.org_id.as_str(), scope.project_id.as_str())
}
async fn put_replay(
    c: &Client,
    scope: &TenantScope,
    replay: Option<WebhookReplay>,
) -> Result<(), StoreError> {
    let Some(replay) = replay else { return Ok(()) };
    let (org, project) = tenant(scope);
    // Expired rows give way to a new use of the key (D20 24-hour window).
    c.execute(
        "DELETE FROM runbook.webhook_replay WHERE org_id = $1 AND project_id = $2 \
         AND replay_key = $3 AND created_at_ms <= $4",
        &[
            &org,
            &project,
            &replay.key,
            &(replay.created_at_ms - runbook_core::start::REPLAY_RETENTION_MS),
        ],
    )
    .await
    .map_err(db)?;
    match c
        .execute(
            "INSERT INTO runbook.webhook_replay (org_id, project_id, replay_key, created_at_ms, body) \
             VALUES ($1, $2, $3, $4, $5)",
            &[&org, &project, &replay.key, &replay.created_at_ms, &encode(&replay)?],
        )
        .await
    {
        Ok(_) => Ok(()),
        Err(e) if is_unique_violation(&e) => Err(StoreError::InvalidBatch("webhooks.replay_exists")),
        Err(e) => Err(db(e)),
    }
}
async fn read_replay(
    c: &Client,
    scope: &TenantScope,
    key: &str,
    now: i64,
) -> Result<Option<WebhookReplay>, StoreError> {
    let (org, project) = tenant(scope);
    c.query_opt(
        "SELECT body FROM runbook.webhook_replay WHERE org_id = $1 AND project_id = $2 \
             AND replay_key = $3 AND created_at_ms > $4",
        &[
            &org,
            &project,
            &key,
            &(now - runbook_core::start::REPLAY_RETENTION_MS),
        ],
    )
    .await
    .map_err(db)?
    .map(|r| decode(r.get(0)))
    .transpose()
}

/// Serializes a run's deletion against fan-out of its events: deletion
/// takes this exclusively, recording an event of that run takes it shared.
const RUN_EVENTS_LOCK: &str = "hashtextextended('webhook_run:' || $1, 0)";

/// F31: a deleted run's recorded events, deliveries and attempts (envelopes
/// carry titles and recipient IDs), inside the deletion's transaction.
pub(crate) async fn delete_run_rows(
    c: &Client,
    scope: &TenantScope,
    id: &ExecutionId,
) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    c.execute(
        &format!("SELECT pg_advisory_xact_lock({RUN_EVENTS_LOCK})"),
        &[&id.as_str()],
    )
    .await
    .map_err(db)?;
    // Attempts go with their deliveries (ON DELETE CASCADE).
    for sql in [
        "DELETE FROM runbook.webhook_delivery d USING runbook.webhook_event e \
         WHERE e.org_id = $1 AND e.project_id = $2 AND e.execution_id = $3 \
         AND d.org_id = e.org_id AND d.project_id = e.project_id AND d.event_id = e.event_id",
        "DELETE FROM runbook.webhook_event \
         WHERE org_id = $1 AND project_id = $2 AND execution_id = $3",
    ] {
        c.execute(sql, &[&org, &project, &id.as_str()])
            .await
            .map_err(db)?;
    }
    Ok(())
}
async fn lock_subscription(
    c: &Client,
    scope: &TenantScope,
    id: &WebhookId,
) -> Result<Option<Subscription>, StoreError> {
    let (org, project) = tenant(scope);
    c.query_opt(
        "SELECT body FROM runbook.webhook_subscription \
         WHERE subscription_id = $1 AND org_id = $2 AND project_id = $3 AND deleted_at_ms IS NULL FOR UPDATE",
        &[&id.as_str(), &org, &project],
    )
    .await
    .map_err(db)?
    .map(|r| decode(r.get(0)))
    .transpose()
}
async fn write_subscription(c: &Client, subscription: &Subscription) -> Result<(), StoreError> {
    c.execute(
        "UPDATE runbook.webhook_subscription SET body = $2 WHERE subscription_id = $1",
        &[&subscription.id.as_str(), &encode(subscription)?],
    )
    .await
    .map_err(db)?;
    Ok(())
}
async fn insert_delivery(
    c: &Client,
    scope: &TenantScope,
    delivery: &DeliveryRecord,
) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    c.execute(
        "INSERT INTO runbook.webhook_delivery (delivery_id, org_id, project_id, subscription_id, \
         event_id, redelivery_of, state, next_attempt_at_ms, created_at_ms, body, target_kind) \
         SELECT $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11 FROM runbook.webhook_subscription s \
         WHERE s.subscription_id = $4 AND s.org_id = $2 AND s.project_id = $3",
        &[
            &delivery.id.as_str(),
            &org,
            &project,
            &delivery.subscription_id.as_str(),
            &delivery.event_id,
            &delivery.redelivery_of.as_ref().map(DeliveryId::as_str),
            &label(&delivery.state)?,
            &delivery.next_attempt_at_ms,
            &delivery.created_at_ms,
            &encode(delivery)?,
            &if delivery.function_generation.is_some() {
                "function"
            } else {
                "url"
            },
        ],
    )
    .await
    .map_err(|e| {
        if is_unique_violation(&e) {
            StoreError::InvalidBatch("webhooks.duplicate")
        } else {
            db(e)
        }
    })
    .and_then(|n| {
        if n == 1 {
            Ok(())
        } else {
            Err(StoreError::InvalidBatch("webhooks.invalid_delivery"))
        }
    })
}
async fn insert_attempt(c: &Client, attempt: &AttemptRecord) -> Result<(), StoreError> {
    c.execute(
                "INSERT INTO runbook.webhook_attempt (delivery_id, number, at_ms, body) VALUES ($1, $2, $3, $4)",
                &[
                    &attempt.delivery_id.as_str(),
                    &i32::try_from(attempt.number).map_err(|_| StoreError::InvalidBatch("webhooks.attempt_overflow"))?,
                    &attempt.at_ms,
                    &encode(attempt)?,
                ],
            )
            .await
            .map_err(db)?;
    Ok(())
}

async fn attempts(c: &Client, id: &str) -> Result<Vec<AttemptRecord>, StoreError> {
    c.query(
        "SELECT body FROM runbook.webhook_attempt WHERE delivery_id = $1 ORDER BY number",
        &[&id],
    )
    .await
    .map_err(db)?
    .iter()
    .map(|r| decode(r.get(0)))
    .collect()
}

async fn write_function_audit(
    c: &Client,
    scope: &TenantScope,
    actor: &str,
    reference: &str,
    action: &str,
    now: i64,
) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    c.execute("INSERT INTO runbook.function_webhook_audit (org_id,project_id,reference,actor,action,time_ms)
        VALUES ($1,$2,$3,$4,$5,$6)", &[&org,&project,&reference,&actor,&action,&now])
        .await.map_err(db)?;
    Ok(())
}

/// Match the heartbeat writer's install/group/worker lock order. Hold the
/// group lock across validation so access edits cannot race a confirmation.
async fn check_reviewed_runner(
    c: &Client,
    scope: &TenantScope,
    target: &runbook_core::webhooks::FunctionWebhookTarget,
    policy: &runbook_core::function_store::FunctionPolicy,
    check_environment_head: bool,
) -> Result<(), StoreError> {
    use runbook_core::function_admission as admission;
    let stale = StoreError::InvalidBatch("function.review_stale");
    let pin = &target.execution;
    if !policy.enabled
        || policy.group_id.as_deref() != Some(pin.group_id.as_str())
        || (policy.writes_blocked && pin.connections.values().any(|p| p.permits_mutation))
    {
        return Err(stale);
    }
    let org = scope.org_id.as_str();
    let install: String = c
        .query_opt(
            "SELECT id FROM runbook.runner_installs WHERE org_id=$1 FOR SHARE",
            &[&org],
        )
        .await
        .map_err(db)?
        .ok_or_else(|| stale.clone())?
        .get(0);
    c.query_opt(
        "SELECT id FROM runbook.runner_groups WHERE install_id=$1 AND id=$2 FOR SHARE",
        &[&install, &pin.group_id],
    )
    .await
    .map_err(db)?
    .ok_or_else(|| stale.clone())?;
    c.query("SELECT id FROM runbook.runner_runners WHERE install_id=$1 AND group_id=$2 ORDER BY id FOR SHARE",
        &[&install,&pin.group_id]).await.map_err(db)?;
    let now = now_ms(c).await?;
    let registry = crate::runners::registry_status(c, &scope.org_id, now)
        .await
        .map_err(|_| StoreError::Backend("runner.unavailable"))?;
    if !admission::group_allows(&registry, &scope.project_id, &pin.group_id)
        || admission::image_retired(&registry, &pin.group_id, &pin.environment)
        || !admission::group_serves_invocations(&registry, &pin.group_id, &pin.environment, now)
        || (check_environment_head
            && !admission::resolve_environment(
                &registry,
                &scope.project_id,
                Some(&pin.group_id),
                pin.environment.profile,
                pin.environment_name.as_deref(),
                now,
            )
            .is_ok_and(|entry| entry.pin == pin.environment))
    {
        return Err(stale);
    }
    let bindings = admission::group_bindings(&registry, &scope.project_id, &pin.group_id, now);
    if !pin.connections.iter().all(|(name, reviewed)| {
        bindings.get(name).is_some_and(|live| {
            &live.pin == reviewed
                && admission::webhook_binding_allowed(live)
                && target
                    .binding_rules
                    .get(name)
                    .is_some_and(|saved| admission::same_rules(saved, &live.rules))
        })
    }) {
        return Err(stale);
    }
    Ok(())
}

async fn tombstone_function_target(
    c: &Client,
    scope: &TenantScope,
    mut subscription: Subscription,
    now: i64,
) -> Result<(), StoreError> {
    let old = subscription.clone();
    subscription.enabled = false;
    subscription.updated_at_ms = now;
    subscription.revision += 1;
    subscription.revise_target(&old, now)?;
    invocations::fence_subscription_receipts(c, scope, &subscription.id, now).await?;
    invocations::cancel_subscription_invocations(c, scope, &mut subscription, now).await?;
    write_subscription(c, &subscription).await?;
    let (org, project) = tenant(scope);
    c.execute(
        "UPDATE runbook.webhook_subscription SET deleted_at_ms=$4
        WHERE org_id=$1 AND project_id=$2 AND subscription_id=$3",
        &[&org, &project, &subscription.id.as_str(), &now],
    )
    .await
    .map_err(db)?;
    Ok(())
}

async fn invocation_receipt(
    c: &Client,
    invocation: &runbook_core::webhooks::FunctionInvocation,
) -> Result<Option<runbook_core::operation_receipts::invocation::InvocationReceipt>, StoreError> {
    use crate::operation_receipts::{invocation as sql, secret};
    use runbook_core::operation_receipts::invocation::InvocationReceiptId;
    let Some(key) = secret(c, &invocation.scope).await? else {
        return Ok(None);
    };
    let id =
        InvocationReceiptId::for_event(&invocation.subscription_id, &invocation.event_id, &key);
    sql::read(c, &invocation.scope, &id).await
}

impl WebhookStore for PostgresWebhooks {
    async fn invocation_receipt(
        &self,
        invocation: &runbook_core::webhooks::FunctionInvocation,
    ) -> Result<Option<runbook_core::operation_receipts::invocation::InvocationReceipt>, StoreError>
    {
        let conn = self.pool.get().await.map_err(connection)?;
        invocation_receipt(conn.client(), invocation).await
    }

    async fn resolve_invocation_receipt(
        &self,
        invocation: &runbook_core::webhooks::FunctionInvocation,
        revision: u64,
        resolution: runbook_core::operation_receipts::ReceiptResolution,
        action: runbook_core::operation_receipts::ResolutionAction,
        mut replay: WebhookReplay,
    ) -> Result<runbook_core::operation_receipts::invocation::InvocationReceipt, StoreError> {
        self.transaction(async |c| {
            use crate::operation_receipts::invocation as sql;
            let scope = &invocation.scope;
            crate::operation_receipts::lock(c, scope).await?;
            let now = now_ms(c).await?;
            if let Some(saved) = read_replay(c, scope, &replay.key, now).await? {
                if saved.request_hash != replay.request_hash {
                    return Err(StoreError::InvalidBatch("request.idempotency_key_reused"));
                }
                return serde_json::from_value(saved.response)
                    .map_err(|_| StoreError::Backend("postgres.decode_failed"));
            }
            let mut receipt = invocation_receipt(c, invocation)
                .await?
                .ok_or(StoreError::NotFound)?;
            let active = match receipt.owner.as_ref() {
                Some(owner) => sql::live_key(c, scope, owner, now).await?.is_some(),
                None => false,
            };
            let actor = resolution.actor.clone();
            let previous = receipt.revision;
            receipt.resolve(revision, resolution, action, active, now)?;
            if receipt.revision != previous {
                sql::write(c, scope, &receipt).await?;
                write_function_audit(
                    c,
                    scope,
                    actor.as_str(),
                    &invocation.id,
                    "receipt_resolved",
                    now,
                )
                .await?;
            }
            replay.created_at_ms = now;
            replay.response = serde_json::to_value(&receipt)
                .map_err(|_| StoreError::Backend("postgres.encode_failed"))?;
            put_replay(c, scope, Some(replay)).await?;
            Ok(receipt)
        })
        .await
    }

    async fn redeliver_function_target(
        &self,
        scope: &TenantScope,
        subscription: &Subscription,
        event: &EventRecord,
        delivery: &DeliveryRecord,
        replay: WebhookReplay,
        actor: &runbook_model::UserId,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            let stale = || StoreError::InvalidBatch("function.review_stale");
            crate::publish::lock_project_catalog(c, scope).await?;
            let policy = crate::functions::policy(c, scope).await?;
            check_reviewed_runner(c, scope, subscription.target.function().ok_or_else(stale)?, &policy, false).await?;
            crate::operation_receipts::lock(c, scope).await?;
            let current = lock_subscription(c, scope, &subscription.id).await?.ok_or_else(stale)?;
            let target = current.target.function().filter(|_| current.enabled).ok_or_else(stale)?;
            if current.revision != subscription.revision || delivery.event_id != event.event_id
                || delivery.subscription_id != current.id || delivery.function_generation != Some(target.authorization_generation)
            {
                return Err(stale());
            }
            let original = delivery.redelivery_of.as_ref().ok_or_else(stale)?;
            let (org, project) = tenant(scope);
            let row = c.query_opt(
                "SELECT i.body FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING (delivery_id)
                 WHERE i.org_id=$1 AND i.project_id=$2 AND i.delivery_id=$3 AND i.subscription_id=$4
                   AND d.event_id=$5 AND d.state<>'pending'",
                &[&org,&project,&original.as_str(),&current.id.as_str(),&event.event_id],
            ).await.map_err(db)?.ok_or_else(stale)?;
            let original: runbook_core::webhooks::FunctionInvocation = decode(row.get(0))?;
            if original.target.version != target.version
                || original.target.execution != target.execution
                || original.target.sponsor != target.sponsor
                || original.target.read_source_execution != target.read_source_execution
                || original.target.reviewed_runbooks != target.reviewed_runbooks
            {
                return Err(stale());
            }
            if let Some(receipt) = invocation_receipt(c, &original).await?
                && matches!(receipt.state, runbook_core::operation_receipts::ReceiptState::OutcomeUnknown
                    | runbook_core::operation_receipts::ReceiptState::Sending)
            {
                return Err(StoreError::InvalidBatch("receipt.outcome_unknown"));
            }
            put_replay(c, scope, Some(replay)).await?;
            invocations::insert(c, scope, delivery, event, target).await?;
            write_function_audit(c, scope, actor.as_str(), delivery.id.as_str(), "redelivered", now_ms(c).await?).await
        }).await
    }

    async fn prepare_function_target(
        &self,
        scope: &TenantScope,
        actor: &runbook_model::UserId,
        review: WebhookReplay,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            write_function_audit(
                c,
                scope,
                actor.as_str(),
                &review.key,
                "prepared",
                review.created_at_ms,
            )
            .await?;
            put_replay(c, scope, Some(review)).await
        })
        .await
    }

    async fn confirm_function_target(
        &self,
        scope: &TenantScope,
        change: FunctionWebhookChange,
    ) -> Result<(), StoreError> {
        let FunctionWebhookChange {
            mut subscription,
            previous_revision,
            policy_revision,
            selected_head,
            replay,
            actor,
        } = change;
        let Some(target) = subscription.target.function().cloned() else {
            return Err(StoreError::InvalidBatch("function.review_stale"));
        };
        if subscription.scope != *scope || target.sponsor != actor {
            return Err(StoreError::InvalidBatch("function.review_stale"));
        }
        self.transaction(async |c| {
            let stale = || StoreError::InvalidBatch("function.review_stale");
            crate::publish::lock_project_catalog(c, scope).await?;
            let policy = crate::functions::policy(c, scope).await?;
            if policy.revision != policy_revision {
                return Err(stale());
            }
            check_reviewed_runner(c, scope, &target, &policy, true).await?;
            let (org, project) = tenant(scope);
            let pin = &target.version;
            let valid = c.query_opt(
                "SELECT 1 FROM runbook.function_head h JOIN runbook.function_version v
                    USING (org_id,project_id,function_id)
                 WHERE h.org_id=$1 AND h.project_id=$2 AND h.name=$3
                   AND v.function_id=$4 AND v.ordinal=$5 AND v.digest=$6
                   AND (NOT $7 OR h.ordinal=v.ordinal)",
                &[&org,&project,&target.function_name,&pin.function_id,&i64::from(pin.version),&pin.digest,&selected_head],
            ).await.map_err(db)?.is_some();
            if !valid {
                return Err(stale());
            }
            let now = now_ms(c).await?;
            put_replay(c, scope, Some(replay)).await?;
            if let Some(revision) = previous_revision {
                let old = lock_subscription(c, scope, &subscription.id).await?.ok_or_else(stale)?;
                if old.revision != revision || old.target.is_url() {
                    return Err(stale());
                }
                subscription.revise_target(&old, now)?;
                subscription.revision = revision.checked_add(1).ok_or_else(stale)?;
                write_subscription(c, &subscription).await?;
            } else {
                c.execute("SELECT pg_advisory_xact_lock(hashtextextended('webhooks:' || $1 || ':' || $2, 0))",
                    &[&org,&project]).await.map_err(db)?;
                let count: i64 = c.query_one(
                    "SELECT count(*) FROM runbook.webhook_subscription WHERE org_id=$1 AND project_id=$2 AND deleted_at_ms IS NULL",
                    &[&org,&project],
                ).await.map_err(db)?.get(0);
                if uint(count)? >= runbook_core::webhooks::SUBSCRIPTION_LIMIT as u64 {
                    return Err(StoreError::InvalidBatch("webhooks.limit_reached"));
                }
                c.execute("INSERT INTO runbook.webhook_subscription (subscription_id,org_id,project_id,created_at_ms,body)
                        VALUES ($1,$2,$3,$4,$5)",
                    &[&subscription.id.as_str(),&org,&project,&subscription.created_at_ms,&encode(&subscription)?])
                    .await.map_err(db)?;
            }
            write_function_audit(c, scope, actor.as_str(), subscription.id.as_str(), "confirmed", now).await
        }).await
    }

    async fn stop_function_target(
        &self,
        scope: &TenantScope,
        actor: &str,
        mut subscription: Subscription,
    ) -> Result<Subscription, StoreError> {
        self.transaction(async |c| {
            let old = lock_subscription(c, scope, &subscription.id)
                .await?
                .filter(|row| !row.target.is_url())
                .ok_or(StoreError::NotFound)?;
            if subscription.scope != *scope
                || old.revision != subscription.revision
                || old.target != subscription.target
                || (!old.enabled && subscription.enabled)
            {
                return Err(StoreError::InvalidBatch("function.review_stale"));
            }
            let now = now_ms(c).await?;
            subscription.revise_target(&old, now)?;
            subscription.revision += 1;
            subscription.updated_at_ms = now;
            write_subscription(c, &subscription).await?;
            let action = if old.enabled && !subscription.enabled {
                "disabled"
            } else {
                "renamed"
            };
            write_function_audit(c, scope, actor, subscription.id.as_str(), action, now).await?;
            Ok(subscription)
        })
        .await
    }

    async fn delete_function_target(
        &self,
        scope: &TenantScope,
        actor: &str,
        id: &WebhookId,
        revision: u64,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            crate::operation_receipts::lock(c, scope).await?;
            let subscription = lock_subscription(c, scope, id)
                .await?
                .filter(|s| !s.target.is_url())
                .ok_or(StoreError::NotFound)?;
            if subscription.revision != revision {
                return Err(StoreError::InvalidBatch("function.review_stale"));
            }
            let now = now_ms(c).await?;
            tombstone_function_target(c, scope, subscription, now).await?;
            write_function_audit(c, scope, actor, id.as_str(), "deleted", now).await
        })
        .await
    }

    async fn list_invocations(
        &self,
        scope: &TenantScope,
        filter: InvocationFilter,
    ) -> Result<Vec<StoredInvocation>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let (org, project) = tenant(scope);
        let (at, before) = filter
            .before
            .as_ref()
            .map_or((None, None), |(at, id)| (Some(*at), Some(id)));
        let rows = conn.client().query(
            "SELECT body,delivery,status FROM (
                SELECT i.body,d.body AS delivery,d.created_at_ms,i.invocation_id,
                  CASE WHEN d.state='delivered' THEN 'succeeded'
                       WHEN d.state='failed' AND d.body::jsonb->>'failure' IN ('subscription_disabled','target_superseded') THEN 'cancelled'
                       WHEN d.state='failed' THEN 'failed'
                       WHEN i.claim_id IS NOT NULL THEN 'running'
                       WHEN coalesce((d.body::jsonb->>'attempts')::int,0)>0 THEN 'retry_wait'
                       ELSE 'queued' END AS status
                FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING (delivery_id)
                WHERE i.org_id=$1 AND i.project_id=$2
                  AND ($3::text IS NULL OR i.body::jsonb #>> '{target,function_name}'=$3)
                  AND ($4::text IS NULL OR i.subscription_id=$4)
                  AND ($5::bigint IS NULL OR (d.created_at_ms,i.invocation_id)<($5,$6::text))
            ) listed WHERE $7::text IS NULL OR status=$7
            ORDER BY created_at_ms DESC,invocation_id DESC LIMIT $8",
            &[&org,&project,&filter.function,&filter.subscription.as_ref().map(WebhookId::as_str),
              &at,&before,&filter.status,&(filter.limit.min(101) as i64)],
        ).await.map_err(db)?;
        rows.into_iter()
            .map(|row| {
                Ok(StoredInvocation {
                    invocation: decode(row.get(0))?,
                    delivery: decode(row.get(1))?,
                    status: row.get(2),
                    attempts: Vec::new(),
                    evidence: Vec::new(),
                    compute: Vec::new(),
                })
            })
            .collect()
    }

    async fn invocation_detail(
        &self,
        scope: &TenantScope,
        id: &str,
    ) -> Result<Option<StoredInvocation>, StoreError> {
        let Some(invocation) = self
            .lookup_invocation(&scope.org_id, id)
            .await?
            .filter(|invocation| invocation.scope == *scope)
        else {
            return Ok(None);
        };
        let Some((delivery, attempts)) = self.delivery(scope, &invocation.delivery_id).await?
        else {
            return Ok(None);
        };
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let (org, project) = tenant(scope);
        let mut active = false;
        let mut evidence = Vec::new();
        for row in c
            .query(
                "SELECT generation, runner_id, body FROM runbook.function_invocation_attempt
             WHERE org_id=$1 AND project_id=$2 AND invocation_id=$3 ORDER BY generation",
                &[&org, &project, &id],
            )
            .await
            .map_err(db)?
        {
            let outcome: serde_json::Value = decode(row.get(2))?;
            active = outcome.is_null();
            evidence.push(serde_json::json!({"generation":row.get::<_,i64>(0),"runner_id":row.get::<_,Option<String>>(1),
                "logs":outcome.get("logs"),"outputs":outcome.get("outputs"),"failure":outcome.get("failure")}));
        }
        let compute = c.query("SELECT body FROM runbook.function_invocation_compute WHERE org_id=$1 AND project_id=$2 AND invocation_id=$3",
            &[&org,&project,&id]).await.map_err(db)?.into_iter().map(|row| decode(row.get(0))).collect::<Result<_,_>>()?;
        let status = match delivery.state {
            DeliveryState::Delivered => "succeeded",
            DeliveryState::Failed
                if matches!(
                    delivery.failure.as_deref(),
                    Some("subscription_disabled" | "target_superseded")
                ) =>
            {
                "cancelled"
            }
            DeliveryState::Failed => "failed",
            DeliveryState::Pending if active => "running",
            DeliveryState::Pending if delivery.attempts > 0 => "retry_wait",
            DeliveryState::Pending => "queued",
        };
        Ok(Some(StoredInvocation {
            invocation,
            delivery,
            attempts,
            status: status.into(),
            evidence,
            compute,
        }))
    }

    async fn webhook_time_ms(&self) -> Result<i64, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        now_ms(conn.client()).await
    }
    async fn list_subscriptions(
        &self,
        scope: &TenantScope,
    ) -> Result<Vec<Subscription>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let (org, project) = tenant(scope);
        conn.client()
            .query(
                "SELECT body FROM runbook.webhook_subscription WHERE org_id = $1 AND project_id = $2 AND deleted_at_ms IS NULL \
                 ORDER BY created_at_ms, subscription_id",
                &[&org, &project],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|r| decode(r.get(0)))
            .collect()
    }
    async fn get_subscription(
        &self,
        scope: &TenantScope,
        id: &WebhookId,
    ) -> Result<Option<Subscription>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let (org, project) = tenant(scope);
        conn.client()
            .query_opt(
                "SELECT body FROM runbook.webhook_subscription \
                 WHERE subscription_id = $1 AND org_id = $2 AND project_id = $3 AND deleted_at_ms IS NULL",
                &[&id.as_str(), &org, &project],
            )
            .await
            .map_err(db)?
            .map(|r| decode(r.get(0)))
            .transpose()
    }
    async fn create_subscription(
        &self,
        scope: &TenantScope,
        subscription: Subscription,
        limit: usize,
        replay: Option<WebhookReplay>,
    ) -> Result<(), StoreError> {
        if subscription.scope != *scope {
            return Err(StoreError::InvalidBatch("webhooks.duplicate"));
        }
        self.transaction(async |c| {
            let (org, project) = tenant(scope);
            // Serialize creates per project so the limit cannot be raced.
            c.execute(
                "SELECT pg_advisory_xact_lock(hashtextextended('webhooks:' || $1 || ':' || $2, 0))",
                &[&org, &project],
            )
            .await
            .map_err(db)?;
            let count: i64 = c
                .query_one(
                    "SELECT count(*) FROM runbook.webhook_subscription WHERE org_id = $1 AND project_id = $2 AND deleted_at_ms IS NULL",
                    &[&org, &project],
                )
                .await
                .map_err(db)?
                .get(0);
            if uint(count)? >= limit as u64 {
                return Err(StoreError::InvalidBatch("webhooks.limit_reached"));
            }
            put_replay(c, scope, replay).await?;
            c.execute(
                "INSERT INTO runbook.webhook_subscription (subscription_id, org_id, project_id, created_at_ms, body) \
                 VALUES ($1, $2, $3, $4, $5)",
                &[
                    &subscription.id.as_str(),
                    &org,
                    &project,
                    &subscription.created_at_ms,
                    &encode(&subscription)?,
                ],
            )
            .await
            .map_err(|e| {
                if is_unique_violation(&e) {
                    StoreError::InvalidBatch("webhooks.duplicate")
                } else {
                    db(e)
                }
            })?;
            Ok(())
        })
        .await
    }
    async fn save_subscription(
        &self,
        scope: &TenantScope,
        subscription: Subscription,
        replay: Option<WebhookReplay>,
    ) -> Result<(), StoreError> {
        if subscription.scope != *scope {
            return Err(StoreError::NotFound);
        }
        self.transaction(async |c| {
            let stored = lock_subscription(c, scope, &subscription.id)
                .await?
                .ok_or(StoreError::NotFound)?;
            if stored.revision != subscription.revision {
                return Err(StoreError::InvalidBatch("webhooks.conflict"));
            }
            put_replay(c, scope, replay).await?;
            let mut subscription = subscription;
            subscription.revise_target(&stored, now_ms(c).await?)?;
            subscription.revision += 1;
            write_subscription(c, &subscription).await
        })
        .await
    }
    async fn delete_subscription(
        &self,
        scope: &TenantScope,
        id: &WebhookId,
    ) -> Result<bool, StoreError> {
        self.transaction(async |c| {
            crate::operation_receipts::lock(c, scope).await?;
            let Some(subscription) = lock_subscription(c, scope, id).await? else {
                return Ok(false);
            };
            if !subscription.target.is_url() {
                tombstone_function_target(c, scope, subscription, now_ms(c).await?).await?;
                return Ok(true);
            }
            let (org, project) = tenant(scope);
            Ok(c.execute(
                "DELETE FROM runbook.webhook_subscription \
                     WHERE subscription_id = $1 AND org_id = $2 AND project_id = $3",
                &[&id.as_str(), &org, &project],
            )
            .await
            .map_err(db)?
                == 1)
        })
        .await
    }
    async fn find_replay(
        &self,
        scope: &TenantScope,
        key: &str,
    ) -> Result<Option<WebhookReplay>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        read_replay(c, scope, key, now_ms(c).await?).await
    }
    async fn record_event(
        &self,
        scope: &TenantScope,
        event: EventRecord,
        deliveries: Vec<DeliveryRecord>,
        replay: Option<WebhookReplay>,
    ) -> Result<bool, StoreError> {
        self.transaction(async |c| {
            let (org, project) = tenant(scope);
            if let Some(run) = &event.execution_id {
                // A fan-out racing the run's deletion records nothing.
                c.execute(
                    &format!("SELECT pg_advisory_xact_lock_shared({RUN_EVENTS_LOCK})"),
                    &[&run.as_str()],
                )
                .await
                .map_err(db)?;
                if crate::retention::tombstoned(c, run).await? {
                    return Ok(false);
                }
            }
            let inserted = c
                .execute(
                    "INSERT INTO runbook.webhook_event (org_id, project_id, event_id, execution_id, created_at_ms, body) \
                     VALUES ($1, $2, $3, $4, $5, $6) ON CONFLICT DO NOTHING",
                    &[
                        &org,
                        &project,
                        &event.event_id,
                        &event.execution_id.as_ref().map(ExecutionId::as_str),
                        &event.created_at_ms,
                        &encode(&event)?,
                    ],
                )
                .await
                .map_err(db)?;
            if inserted == 0 {
                return Ok(false);
            }
            put_replay(c, scope, replay).await?;
            for delivery in &deliveries {
                if delivery.event_id != event.event_id {
                    return Err(StoreError::InvalidBatch("webhooks.invalid_delivery"));
                }
                if delivery.function_generation.is_some() {
                    let Some(subscription) = lock_subscription(c, scope, &delivery.subscription_id).await? else { continue; };
                    let Some(target) = subscription.target.function() else { continue; };
                    if !subscription.enabled || Some(target.authorization_generation) != delivery.function_generation {
                        continue;
                    }
                    invocations::insert(c, scope, delivery, &event, target).await?;
                } else {
                    insert_delivery(c, scope, delivery).await?;
                }
            }
            Ok(true)
        })
        .await
    }
    async fn add_delivery(
        &self,
        scope: &TenantScope,
        delivery: DeliveryRecord,
        replay: Option<WebhookReplay>,
    ) -> Result<(), StoreError> {
        if delivery.redelivery_of.is_none() || delivery.function_generation.is_some() {
            return Err(StoreError::InvalidBatch("webhooks.duplicate"));
        }
        self.transaction(async |c| {
            let (org, project) = tenant(scope);
            let known = c
                .query_opt(
                    "SELECT 1 FROM runbook.webhook_event WHERE org_id = $1 AND project_id = $2 AND event_id = $3",
                    &[&org, &project, &delivery.event_id],
                )
                .await
                .map_err(db)?;
            if known.is_none() {
                return Err(StoreError::NotFound);
            }
            put_replay(c, scope, replay).await?;
            insert_delivery(c, scope, &delivery).await.map_err(|e| match e {
                StoreError::InvalidBatch("webhooks.invalid_delivery") => StoreError::NotFound,
                other => other,
            })
        })
        .await
    }
    async fn get_event(
        &self,
        scope: &TenantScope,
        event_id: &str,
    ) -> Result<Option<EventRecord>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let (org, project) = tenant(scope);
        conn.client()
            .query_opt(
                "SELECT body FROM runbook.webhook_event WHERE org_id = $1 AND project_id = $2 AND event_id = $3",
                &[&org, &project, &event_id],
            )
            .await
            .map_err(db)?
            .map(|r| decode(r.get(0)))
            .transpose()
    }
    async fn claim_deliveries(
        &self,
        scope: &TenantScope,
        limit: usize,
        lease_ms: u64,
    ) -> Result<Vec<DeliveryLease>, StoreError> {
        if lease_ms == 0 {
            return Err(StoreError::InvalidBatch("queue.invalid_lease"));
        }
        let (leases, failed) = self.transaction(async |c| {
            let now = now_ms(c).await?;
            let deadline = now
                .checked_add(i64::try_from(lease_ms).map_err(|_| StoreError::InvalidBatch("queue.lease_overflow"))?)
                .ok_or(StoreError::InvalidBatch("queue.lease_overflow"))?;
            let (org, project) = tenant(scope);
            let rows = c
                .query(
                    "SELECT d.delivery_id, d.generation, d.body, e.body, d.lease_deadline_at_ms FROM runbook.webhook_delivery d \
                     JOIN runbook.webhook_event e USING (org_id, project_id, event_id) \
                     WHERE d.org_id = $1 AND d.project_id = $2 AND d.state = 'pending' \
                     AND d.target_kind = 'url' AND d.next_attempt_at_ms <= $3 \
                     AND (d.lease_deadline_at_ms IS NULL OR d.lease_deadline_at_ms <= $3) \
                     ORDER BY d.next_attempt_at_ms, d.delivery_id LIMIT $4 \
                     FOR UPDATE OF d SKIP LOCKED",
                    &[&org, &project, &now, &int(limit as u64)?],
                )
                .await
                .map_err(db)?;
            let mut out = vec![];
            let mut failed = 0;
            for row in rows {
                let id: &str = row.get(0);
                let generation = uint(row.get(1))? + 1;
                let mut delivery: DeliveryRecord = decode(row.get(2))?;
                // A non-null deadline here means the previous owner never
                // acknowledged the lease. Record it under the same row lock
                // as the next claim, independently of normal HTTP retries.
                if let Some(expired) = row.get::<_, Option<i64>>(4) {
                    use runbook_model::AttemptOutcome;
                    let history = attempts(c, id).await?;
                    let poison = history.iter().rev().take_while(|a| a.error.as_deref() == Some("lease_expired")).count() >= 4;
                    delivery.expired_leases += 1;
                    delivery.attempts += 1;
                    insert_attempt(c, &AttemptRecord {
                        delivery_id: delivery.id.clone(), number: delivery.attempts, at_ms: expired,
                        status: None, latency_ms: 0, snippet: None, error: Some("lease_expired".into()),
                        outcome: if poison { AttemptOutcome::Failed } else { AttemptOutcome::Retry },
                    }).await?;
                    if poison {
                        delivery.state = DeliveryState::Failed;
                        delivery.next_attempt_at_ms = None;
                        delivery.failure = Some("lease_expired".into());
                        c.execute("UPDATE runbook.webhook_delivery SET state='failed', next_attempt_at_ms=NULL,
                            lease_deadline_at_ms=NULL, body=$2 WHERE delivery_id=$1", &[&id,&encode(&delivery)?]).await.map_err(db)?;
                        failed += 1;
                        continue;
                    }
                }
                c.execute(
                    "UPDATE runbook.webhook_delivery SET generation = $2, lease_deadline_at_ms = $3, body=$4 \
                     WHERE delivery_id = $1",
                    &[&id, &int(generation)?, &deadline, &encode(&delivery)?],
                )
                .await
                .map_err(db)?;
                let event: EventRecord = decode(row.get(3))?;
                out.push(DeliveryLease {
                    delivery,
                    generation,
                    claimed_at_ms: now,
                    body: event.body,
                });
            }
            Ok((out, failed))
        })
        .await?;
        self.quarantined.set(self.quarantined.get() + failed);
        Ok(leases)
    }
    async fn complete_attempt(
        &self,
        scope: &TenantScope,
        id: &DeliveryId,
        generation: u64,
        completion: AttemptCompletion,
    ) -> Result<(), StoreError> {
        if self.fail_completion.replace(false) {
            return Err(StoreError::Backend("injected"));
        }
        self.transaction(async |c| {
            let now = now_ms(c).await?;
            let (org, project) = tenant(scope);
            // F34: lock the subscription before the delivery, the order a
            // subscription delete takes (its row, then the cascade), so the
            // two serialize instead of deadlocking.
            let subscription_id: WebhookId = c
                .query_opt(
                    "SELECT subscription_id FROM runbook.webhook_delivery \
                     WHERE delivery_id = $1 AND org_id = $2 AND project_id = $3",
                    &[&id.as_str(), &org, &project],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?
                .get::<_, &str>(0)
                .parse()
                .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?;
            let mut subscription = lock_subscription(c, scope, &subscription_id).await?;
            let row = c
                .query_opt(
                    "SELECT generation, lease_deadline_at_ms, body FROM runbook.webhook_delivery \
                     WHERE delivery_id = $1 AND org_id = $2 AND project_id = $3 FOR UPDATE",
                    &[&id.as_str(), &org, &project],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?;
            let mut record: DeliveryRecord = decode(row.get(2))?;
            let deadline: Option<i64> = row.get(1);
            if record.state != DeliveryState::Pending
                || uint(row.get(0))? != generation
                || deadline.is_none_or(|t| t <= now)
                || completion.attempt.number != record.attempts + 1
            {
                return Err(StoreError::InvalidBatch("webhooks.stale_lease"));
            }
            record.attempts = completion.attempt.number;
            record.state = completion.state;
            record.next_attempt_at_ms = completion.next_attempt_at_ms;
            record.failure = completion.failure.clone();
            c.execute(
                "UPDATE runbook.webhook_delivery SET state = $2, next_attempt_at_ms = $3, \
                 lease_deadline_at_ms = NULL, body = $4 WHERE delivery_id = $1",
                &[
                    &id.as_str(),
                    &label(&record.state)?,
                    &record.next_attempt_at_ms,
                    &encode(&record)?,
                ],
            )
            .await
            .map_err(db)?;
            insert_attempt(c, &completion.attempt).await?;
            if let Some(ok) = completion.health
                && let Some(subscription) = subscription.as_mut()
            {
                let before = subscription.clone();
                subscription.record_attempt(
                    ok,
                    completion.attempt.at_ms,
                    completion.attempt.failure_label().as_deref(),
                );
                if *subscription != before {
                    subscription.revision += 1;
                    write_subscription(c, subscription).await?;
                }
            }
            Ok(())
        })
        .await
    }
    async fn deliveries(
        &self,
        scope: &TenantScope,
        subscription: &WebhookId,
        limit: usize,
        before: Option<(i64, DeliveryId)>,
    ) -> Result<Vec<(DeliveryRecord, Vec<AttemptRecord>)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let (org, project) = tenant(scope);
        let (before_at, before_id) = match &before {
            Some((at, id)) => (Some(*at), Some(id.as_str())),
            None => (None, None),
        };
        let rows = c
            .query(
                "SELECT delivery_id, body FROM runbook.webhook_delivery \
                 WHERE org_id = $1 AND project_id = $2 AND subscription_id = $3 \
                 AND ($4::bigint IS NULL OR (created_at_ms, delivery_id) < ($4, $5::text)) \
                 ORDER BY created_at_ms DESC, delivery_id DESC LIMIT $6",
                &[
                    &org,
                    &project,
                    &subscription.as_str(),
                    &before_at,
                    &before_id,
                    &int(limit as u64)?,
                ],
            )
            .await
            .map_err(db)?;
        let mut out = vec![];
        for row in rows {
            out.push((decode(row.get(1))?, attempts(c, row.get(0)).await?));
        }
        Ok(out)
    }
    async fn delivery(
        &self,
        scope: &TenantScope,
        id: &DeliveryId,
    ) -> Result<Option<(DeliveryRecord, Vec<AttemptRecord>)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let (org, project) = tenant(scope);
        let Some(row) = c
            .query_opt(
                "SELECT body FROM runbook.webhook_delivery WHERE delivery_id = $1 AND org_id = $2 AND project_id = $3",
                &[&id.as_str(), &org, &project],
            )
            .await
            .map_err(db)?
        else {
            return Ok(None);
        };
        Ok(Some((decode(row.get(0))?, attempts(c, id.as_str()).await?)))
    }
    async fn execution_events(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> Result<Vec<(EventRecord, Vec<DeliveryState>)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let (org, project) = tenant(scope);
        let rows = c
            .query(
                "SELECT e.body, COALESCE(array_agg(d.state) FILTER (WHERE d.state IS NOT NULL), '{}') \
                 FROM runbook.webhook_event e \
                 LEFT JOIN runbook.webhook_delivery d USING (org_id, project_id, event_id) \
                 WHERE e.org_id = $1 AND e.project_id = $2 AND e.execution_id = $3 \
                 GROUP BY e.event_id, e.body, e.created_at_ms ORDER BY e.created_at_ms, e.event_id",
                &[&org, &project, &execution.as_str()],
            )
            .await
            .map_err(db)?;
        rows.iter()
            .map(|row| {
                let states: Vec<String> = row.get(1);
                let states = states
                    .iter()
                    .map(|s| match s.as_str() {
                        "pending" => Ok(DeliveryState::Pending),
                        "delivered" => Ok(DeliveryState::Delivered),
                        "failed" => Ok(DeliveryState::Failed),
                        _ => Err(StoreError::Backend("postgres.decode_failed")),
                    })
                    .collect::<Result<_, _>>()?;
                Ok((decode(row.get(0))?, states))
            })
            .collect()
    }
    async fn purge_delivery_log(
        &self,
        scope: &TenantScope,
        before_ms: i64,
        limit: usize,
    ) -> Result<usize, StoreError> {
        let limit = int(limit as u64)?;
        self.transaction(async |c| {
            let (org, project) = tenant(scope);
            // Finished deliveries of non-human events; human events keep
            // their delivery states as the execution's notification verdict.
            let ids: Vec<String> = c
                .query(
                    "SELECT d.delivery_id FROM runbook.webhook_delivery d \
                     JOIN runbook.webhook_event e USING (org_id, project_id, event_id) \
                     WHERE d.org_id = $1 AND d.project_id = $2 AND d.state <> 'pending' \
                     AND d.created_at_ms < $3 \
                     AND (NOT COALESCE((e.body::jsonb ->> 'human')::boolean, false)
                       OR EXISTS (SELECT 1 FROM runbook.webhook_subscription s
                           WHERE s.subscription_id=d.subscription_id AND s.deleted_at_ms IS NOT NULL)) \
                     ORDER BY d.created_at_ms, d.delivery_id LIMIT $4 \
                     FOR UPDATE OF d SKIP LOCKED",
                    &[&org, &project, &before_ms, &limit],
                )
                .await
                .map_err(db)?
                .iter()
                .map(|row| row.get(0))
                .collect();
            let mut removed = c
                .execute(
                    "DELETE FROM runbook.webhook_attempt WHERE delivery_id = ANY($1)",
                    &[&ids],
                )
                .await
                .map_err(db)?;
            removed += c
                .execute(
                    "DELETE FROM runbook.webhook_delivery WHERE delivery_id = ANY($1)",
                    &[&ids],
                )
                .await
                .map_err(db)?;
            // F31: recorded events past the cutoff once no delivery is kept
            // for them, and D20 replay rows past their 24 hours.
            removed += c
                .execute(
                    "DELETE FROM runbook.webhook_event WHERE (org_id, project_id, event_id) IN ( \
                     SELECT e.org_id, e.project_id, e.event_id FROM runbook.webhook_event e \
                     WHERE e.org_id = $1 AND e.project_id = $2 AND e.created_at_ms < $3 \
                     AND NOT EXISTS (SELECT 1 FROM runbook.webhook_delivery d \
                     WHERE d.org_id = e.org_id AND d.project_id = e.project_id \
                     AND d.event_id = e.event_id) \
                     ORDER BY e.created_at_ms, e.event_id LIMIT $4 FOR UPDATE SKIP LOCKED)",
                    &[&org, &project, &before_ms, &limit],
                )
                .await
                .map_err(db)?;
            let replay_cutoff = now_ms(c).await? - runbook_core::start::REPLAY_RETENTION_MS;
            removed += c
                .execute(
                    "DELETE FROM runbook.webhook_replay WHERE (org_id, project_id, replay_key) IN ( \
                     SELECT org_id, project_id, replay_key FROM runbook.webhook_replay \
                     WHERE org_id = $1 AND project_id = $2 AND created_at_ms <= $3 \
                     ORDER BY created_at_ms, replay_key LIMIT $4 FOR UPDATE SKIP LOCKED)",
                    &[&org, &project, &replay_cutoff, &limit],
                )
                .await
                .map_err(db)?;
            removed += c
                .execute(
                    "DELETE FROM runbook.webhook_attempt WHERE (delivery_id, number) IN ( \
                     SELECT a.delivery_id, a.number FROM runbook.webhook_attempt a \
                     JOIN runbook.webhook_delivery d USING (delivery_id) \
                     WHERE d.org_id = $1 AND d.project_id = $2 AND a.at_ms < $3 \
                     ORDER BY a.at_ms, a.delivery_id, a.number LIMIT $4)",
                    &[&org, &project, &before_ms, &limit],
                )
                .await
                .map_err(db)?;
            removed += c.execute(
                "DELETE FROM runbook.webhook_subscription WHERE subscription_id IN (
                    SELECT s.subscription_id FROM runbook.webhook_subscription s
                    WHERE s.org_id=$1 AND s.project_id=$2 AND s.deleted_at_ms<$3
                    AND NOT EXISTS (SELECT 1 FROM runbook.webhook_delivery d WHERE d.subscription_id=s.subscription_id)
                    ORDER BY s.deleted_at_ms,s.subscription_id LIMIT $4 FOR UPDATE SKIP LOCKED)",
                &[&org,&project,&before_ms,&limit],
            ).await.map_err(db)?;
            usize::try_from(removed).map_err(|_| StoreError::Backend("postgres.count_overflow"))
        })
        .await
    }
    async fn trigger_policy(
        &self,
        scope: &TenantScope,
    ) -> Result<runbook_core::trigger_security::TriggerPolicy, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        triggers::policy(conn.client(), scope).await
    }
    async fn set_trigger_policy(
        &self,
        scope: &TenantScope,
        url_tokens: bool,
        actor: &str,
        at_ms: i64,
    ) -> Result<runbook_core::trigger_security::TriggerPolicy, StoreError> {
        self.transaction(async |c| triggers::set_policy(c, scope, url_tokens, actor, at_ms).await)
            .await
    }
    async fn note_url_token_use(&self, scope: &TenantScope, at_ms: i64) -> Result<(), StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        triggers::note_url_token_use(conn.client(), scope, at_ms).await
    }
    async fn trigger_signing(
        &self,
        scope: &TenantScope,
        runbook: &runbook_model::RunbookId,
    ) -> Result<Vec<runbook_core::trigger_security::TriggerSigning>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        triggers::signing(conn.client(), scope, runbook).await
    }
    async fn rotate_trigger_signing(
        &self,
        scope: &TenantScope,
        issue: runbook_core::trigger_security::NewSigningSecret,
        replay: Option<WebhookReplay>,
    ) -> Result<runbook_core::trigger_security::TriggerSigning, StoreError> {
        self.transaction(async |c| {
            put_replay(c, scope, replay).await?;
            triggers::rotate_signing(c, scope, issue).await
        })
        .await
    }
    async fn delete_trigger_signing(
        &self,
        scope: &TenantScope,
        runbook: &runbook_model::RunbookId,
        trigger: &str,
    ) -> Result<bool, StoreError> {
        self.transaction(async |c| triggers::delete_signing(c, scope, runbook, trigger).await)
            .await
    }
}
