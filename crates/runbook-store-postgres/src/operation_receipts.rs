pub(crate) mod invocation;

use crate::{
    PostgresExecutionStore,
    execution::{Head, READ_COMMITTED},
    functions::{now, policy},
    publish::lock_project_catalog,
    rows::{db, decode, encode, label},
};
use runbook_core::{
    ClaimWrite, CommitResult, ExecutionCommit, StoreError, catalog::TenantScope,
    operation_receipts::*,
};
use runbook_engine::Event;
use runbook_model::{ActorRef, StepStatus};
use tokio_postgres::Client;

fn function_status(head: &Head, owner: &ReceiptOwner) -> Option<StepStatus> {
    head.projection
        .steps
        .iter()
        .find(|step| {
            step.step_run_id == owner.step_run_id
                && step.runner.as_ref().is_some_and(|r| r.function.is_some())
        })
        .map(|step| step.status)
}

async fn park(
    store: &PostgresExecutionStore,
    c: &Client,
    head: Head,
    owner: &ReceiptOwner,
    now_ms: i64,
) -> Result<(), StoreError> {
    if matches!(
        function_status(&head, owner),
        Some(StepStatus::Ready | StepStatus::Claimed)
    ) {
        store
            .append_receipt_event(
                c,
                head,
                now_ms,
                Event::FunctionOutcomeUnknown {
                    step_run_id: owner.step_run_id.clone(),
                },
                ActorRef::System,
            )
            .await?;
    }
    Ok(())
}

pub(crate) async fn lock(c: &Client, scope: &TenantScope) -> Result<(), StoreError> {
    c.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
        &[&format!(
            "operation-receipts/{}/{}",
            scope.org_id, scope.project_id
        )],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn secret(
    c: &Client,
    scope: &TenantScope,
) -> Result<Option<[u8; 32]>, StoreError> {
    c.query_opt(
        "SELECT secret FROM runbook.operation_dedup_secret WHERE org_id=$1 AND project_id=$2",
        &[&scope.org_id.as_str(), &scope.project_id.as_str()],
    )
    .await
    .map_err(db)?
    .map(|r| {
        r.get::<_, &[u8]>(0)
            .try_into()
            .map_err(|_| StoreError::Backend("receipt.invalid_secret"))
    })
    .transpose()
}
pub(crate) async fn write_secret(
    c: &Client,
    scope: &TenantScope,
    secret: &[u8; 32],
) -> Result<(), StoreError> {
    c.execute(
        "INSERT INTO runbook.operation_dedup_secret (org_id,project_id,secret) VALUES ($1,$2,$3)",
        &[
            &scope.org_id.as_str(),
            &scope.project_id.as_str(),
            &secret.as_slice(),
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

async fn read(
    c: &Client,
    scope: &TenantScope,
    id: &ReceiptId,
) -> Result<Option<OperationReceipt>, StoreError> {
    c.query_opt(
        "SELECT body FROM runbook.operation_receipt
        WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND node_id=$4 AND key_hmac=$5",
        &[
            &scope.org_id.as_str(),
            &scope.project_id.as_str(),
            &id.runbook_id.as_str(),
            &id.node_id,
            &id.key_hmac.as_slice(),
        ],
    )
    .await
    .map_err(db)?
    .map(|r| decode(r.get(0)))
    .transpose()
}

pub(crate) async fn write(
    c: &Client,
    scope: &TenantScope,
    receipt: &OperationReceipt,
) -> Result<(), StoreError> {
    let id = &receipt.id;
    c.execute("INSERT INTO runbook.operation_receipt (org_id,project_id,runbook_id,node_id,key_hmac,state,expires_at_ms,body)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8)
        ON CONFLICT (org_id,project_id,runbook_id,node_id,key_hmac) DO UPDATE SET
        state=EXCLUDED.state,expires_at_ms=EXCLUDED.expires_at_ms,body=EXCLUDED.body",
        &[&scope.org_id.as_str(),&scope.project_id.as_str(),&id.runbook_id.as_str(),&id.node_id,&id.key_hmac.as_slice(),
            &label(&receipt.state)?,&receipt.expires_at_ms,&encode(receipt)?]).await.map_err(db)?;
    Ok(())
}

async fn active_claim(
    c: &Client,
    scope: &TenantScope,
    owner: Option<&ReceiptOwner>,
    now_ms: i64,
) -> Result<Option<ClaimWrite>, StoreError> {
    let Some(owner) = owner else {
        return Ok(None);
    };
    let row = c
        .query_opt(
            "SELECT cl.body FROM runbook.execution_claim cl
        JOIN runbook.execution_owner o USING (execution_id)
        WHERE o.org_id=$1 AND o.project_id=$2 AND cl.execution_id=$3 AND cl.step_run_id=$4",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &owner.execution_id.as_str(),
                &owner.step_run_id.as_str(),
            ],
        )
        .await
        .map_err(db)?;
    Ok(row
        .map(|r| decode::<ClaimWrite>(r.get(0)))
        .transpose()?
        .filter(|claim| owner.active(claim, now_ms)))
}

/// The same execution-row lock used by claim release, heartbeat and commits.
/// Receipt writers always take the project receipt lock before this lock.
async fn fence(
    store: &PostgresExecutionStore,
    c: &Client,
    id: &runbook_model::RunbookId,
    owner: &ReceiptOwner,
) -> Result<(Head, i64, ClaimWrite), StoreError> {
    let head = store
        .lock_head(c, &owner.execution_id)
        .await?
        .ok_or(StoreError::NotFound)?;
    let now_ms = now(c).await?;
    if head.projection.runbook_id != *id {
        return Err(StoreError::InvalidBatch("receipt.stale_claim"));
    }
    let claim = active_claim(c, &store.scope, Some(owner), now_ms)
        .await?
        .ok_or(StoreError::InvalidBatch("receipt.stale_claim"))?;
    Ok((head, now_ms, claim))
}

async fn observe(
    store: &PostgresExecutionStore,
    c: &Client,
    scope: &TenantScope,
    receipt: &mut OperationReceipt,
    now_ms: i64,
) -> Result<bool, StoreError> {
    let revision = receipt.revision;
    let mut active = false;
    let mut now_ms = now_ms;
    if receipt.state == ReceiptState::Sending
        && let Some(owner) = &receipt.owner
    {
        let head = store.lock_head(c, &owner.execution_id).await?;
        now_ms = now(c).await?;
        active = active_claim(c, scope, Some(owner), now_ms).await?.is_some();
        if !active && let Some(head) = head {
            park(store, c, head, owner, now_ms).await?;
        }
    }
    receipt.observe(active, now_ms);
    if revision != receipt.revision {
        write(c, scope, receipt).await?;
        return Ok(true);
    }
    Ok(false)
}

async fn reserve(
    store: &PostgresExecutionStore,
    c: &Client,
    scope: &TenantScope,
    request: &OperationReservation,
    now_ms: i64,
) -> Result<ReservationOutcome, StoreError> {
    let previous = secret(c, scope).await?;
    let secret = previous.unwrap_or(request.initial_secret);
    let id = request.id(&secret)?;
    if let Some(mut receipt) = read(c, scope, &id).await? {
        observe(store, c, scope, &mut receipt, now_ms).await?;
        let revision = receipt.revision;
        let active = active_claim(c, scope, receipt.owner.as_ref(), now_ms)
            .await?
            .is_some();
        let result = receipt.reservation(request, active, now_ms)?;
        if revision != receipt.revision {
            write(c, scope, &receipt).await?;
        }
        return Ok(result);
    }
    let count: i64 = c
        .query_one(
            "SELECT (SELECT count(*) FROM runbook.operation_receipt WHERE org_id=$1 AND project_id=$2)
                  + (SELECT count(*) FROM runbook.invocation_receipt WHERE org_id=$1 AND project_id=$2)",
            &[&scope.org_id.as_str(), &scope.project_id.as_str()],
        )
        .await
        .map_err(db)?
        .get(0);
    if count as u64 >= MAX_OPERATION_RECEIPTS {
        return Err(StoreError::InvalidBatch("receipt.quota"));
    }
    if previous.is_none() {
        write_secret(c, scope, &secret).await?;
    }
    let receipt = OperationReceipt::new(id, request, now_ms);
    write(c, scope, &receipt).await?;
    Ok(ReservationOutcome::Execute(receipt))
}

impl OperationReceiptStore for PostgresExecutionStore {
    async fn commit_function_claim(
        &self,
        batch: ExecutionCommit,
    ) -> Result<CommitResult, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            let head = self
                .lock_head(c, &batch.execution_id)
                .await?
                .ok_or(StoreError::NotFound)?;
            let prepared_at = batch.events.first().map(|event| event.at_ms);
            if !crate::function_capacity::step(c, &self.scope, &batch).await? {
                return Ok(None);
            }
            self.apply_commit(c, batch, Some(head), prepared_at)
                .await
                .map(Some)
        })
        .await?
        .ok_or(crate::function_capacity::WAIT)
    }

    async fn reserve_operation(
        &self,
        request: &OperationReservation,
    ) -> Result<ReservationOutcome, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock_project_catalog(c, scope).await?;
            policy(c, scope).await?.check_operation_admission()?;
            lock(c, scope).await?;
            let (_, now_ms, _) = fence(self, c, &request.runbook_id, &request.owner).await?;
            reserve(self, c, scope, request, now_ms).await
        })
        .await
    }

    async fn reserve_operation_with_claim(
        &self,
        request: &OperationReservation,
        mut batch: ExecutionCommit,
        claim_limit_reached: bool,
    ) -> Result<ClaimReservation, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            policy(c, &self.scope).await?.check_operation_admission()?;
            lock(c, &self.scope).await?;
            let head = self
                .lock_head(c, &request.owner.execution_id)
                .await?
                .ok_or(StoreError::NotFound)?;
            let now_ms = now(c).await?;
            if head.projection.runbook_id != request.runbook_id
                || head.revision != batch.expected_sequence
                || !request.matches_claim(&batch, now_ms)
            {
                return Err(StoreError::InvalidBatch("receipt.claim_conflict"));
            }
            if !crate::function_capacity::step(c, &self.scope, &batch).await? {
                return Ok(None);
            }
            let replay_authorized = match secret(c, &self.scope).await? {
                Some(secret) => read(c, &self.scope, &request.id(&secret)?)
                    .await?
                    .is_some_and(|r| r.state == ReceiptState::ResolvedNoEffect),
                None => false,
            };
            let outcome = reserve(self, c, &self.scope, request, now_ms).await?;
            if claim_limit_reached
                && !replay_authorized
                && matches!(outcome, ReservationOutcome::Execute(_))
            {
                return Err(StoreError::InvalidBatch("function.claim_limit"));
            }
            if replay_authorized || matches!(outcome, ReservationOutcome::RecoverReadOnly(_)) {
                request.exempt_recovery_claim(&mut batch);
            }
            let committed_sequence = if outcome.admits_claim() {
                let prepared_at = batch.events.first().map(|event| event.at_ms);
                match self.apply_commit(c, batch, Some(head), prepared_at).await? {
                    CommitResult::Committed(sequence) => Some(sequence),
                    CommitResult::Conflict => {
                        return Err(StoreError::InvalidBatch("receipt.claim_conflict"));
                    }
                }
            } else {
                None
            };
            Ok(Some(ClaimReservation {
                outcome,
                committed_sequence,
            }))
        })
        .await?
        .ok_or(crate::function_capacity::WAIT)
    }

    async fn advance_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        action: ReceiptAction,
    ) -> Result<OperationReceipt, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            if matches!(action, ReceiptAction::Send { .. }) {
                lock_project_catalog(c, scope).await?;
                policy(c, scope).await?.check_operation_admission()?;
            }
            lock(c, scope).await?;
            let (head, now_ms, claim) = fence(self, c, &id.runbook_id, owner).await?;
            if matches!(action, ReceiptAction::Send { .. })
                && let Some(pin) = head
                    .projection
                    .steps
                    .iter()
                    .find(|step| step.step_run_id == owner.step_run_id)
                    .and_then(|step| step.runner.as_ref()?.function.as_ref())
            {
                let runbook_model::ActorRef::Agent { principal_id, .. } = &owner.actor else {
                    return Err(StoreError::InvalidBatch("claim.wrong_runner"));
                };
                let worker = principal_id
                    .strip_prefix("runner:")
                    .and_then(|id| id.parse().ok())
                    .ok_or(StoreError::InvalidBatch("claim.wrong_runner"))?;
                let heartbeat = claim
                    .lease_deadline_at_ms
                    .map(|deadline| deadline.saturating_sub(runbook_core::claims::AGENT_LEASE_MS));
                crate::functions::verify_function_worker(c, scope, pin, &worker, heartbeat).await?;
            }
            let mut receipt = read(c, scope, id).await?.ok_or(StoreError::NotFound)?;
            let event = match &action {
                ReceiptAction::Send { .. } => Some(Event::FunctionSendStarted {
                    step_run_id: owner.step_run_id.clone(),
                }),
                ReceiptAction::Confirm { .. } if receipt.state == ReceiptState::Sending => {
                    Some(Event::FunctionSendConfirmed {
                        step_run_id: owner.step_run_id.clone(),
                    })
                }
                _ => None,
            };
            receipt.advance(owner, expected_revision, action, now_ms)?;
            if receipt.state == ReceiptState::OutcomeUnknown {
                park(self, c, head, owner, now_ms).await?;
            } else if let Some(event) = event
                && function_status(&head, owner) == Some(StepStatus::Claimed)
            {
                self.append_receipt_event(c, head, now_ms, event, ActorRef::System)
                    .await?;
            }
            write(c, scope, &receipt).await?;
            Ok(receipt)
        })
        .await
    }

    async fn resolve_operation(
        &self,
        id: &ReceiptId,
        expected_revision: u64,
        resolution: ReceiptResolution,
        action: ResolutionAction,
    ) -> Result<OperationReceipt, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock(c, scope).await?;
            let mut receipt = read(c, scope, id).await?.ok_or(StoreError::NotFound)?;
            let owner = receipt.owner.clone().or_else(|| receipt.last_owner.clone());
            let head = if let Some(owner) = &owner {
                self.lock_head(c, &owner.execution_id).await?
            } else {
                None
            };
            let now_ms = now(c).await?;
            let active = active_claim(c, scope, receipt.owner.as_ref(), now_ms)
                .await?
                .is_some();
            let actor = ActorRef::Human {
                user_id: resolution.actor.clone(),
            };
            let revision = receipt.revision;
            receipt.resolve(expected_revision, resolution, action, active, now_ms)?;
            if receipt.revision != revision
                && let (Some(mut head), Some(owner)) = (head, owner)
                && matches!(
                    function_status(&head, &owner),
                    Some(StepStatus::Waiting | StepStatus::Ready | StepStatus::Claimed)
                )
            {
                if function_status(&head, &owner) != Some(StepStatus::Waiting) {
                    park(self, c, head, &owner, now_ms).await?;
                    head = self
                        .lock_head(c, &owner.execution_id)
                        .await?
                        .ok_or(StoreError::NotFound)?;
                }
                if function_status(&head, &owner) == Some(StepStatus::Waiting) {
                    self.append_receipt_event(
                        c,
                        head,
                        now_ms,
                        Event::FunctionReceiptResolved {
                            step_run_id: owner.step_run_id,
                        },
                        actor,
                    )
                    .await?;
                }
            }
            write(c, scope, &receipt).await?;
            Ok(receipt)
        })
        .await
    }

    async fn find_operation(
        &self,
        request: &OperationReservation,
    ) -> Result<Option<OperationReceipt>, StoreError> {
        let conn = self.pool.get().await.map_err(crate::rows::connection)?;
        let c = conn.client();
        let Some(secret) = secret(c, &self.scope).await? else {
            return Ok(None);
        };
        read(c, &self.scope, &request.id(&secret)?).await
    }

    async fn get_operation(&self, id: &ReceiptId) -> Result<Option<OperationReceipt>, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock(c, scope).await?;
            let Some(mut receipt) = read(c, scope, id).await? else {
                return Ok(None);
            };
            observe(self, c, scope, &mut receipt, now(c).await?).await?;
            Ok(Some(receipt))
        })
        .await
    }

    async fn list_operations(
        &self,
        filters: &ReceiptFilter,
        after: Option<&ReceiptCursor>,
        limit: u32,
    ) -> Result<Vec<OperationReceipt>, StoreError> {
        let conn = self.pool.get().await.map_err(crate::rows::connection)?;
        let scope = &self.scope;
        let id = filters.id.as_ref();
        let state = filters.state.as_ref().map(label).transpose()?;
        let after_id = after.map(|cursor| &cursor.id);
        conn.client().query(
            "SELECT body FROM runbook.operation_receipt
             WHERE org_id=$1 AND project_id=$2
             AND ($3::text IS NULL OR (runbook_id,node_id,key_hmac)=($3,$4,$5))
             AND ($6::text IS NULL OR coalesce(body::jsonb->'owner'->>'execution_id',body::jsonb->'last_owner'->>'execution_id')=$6)
             AND ($7::text IS NULL OR coalesce(body::jsonb->'owner'->>'step_run_id',body::jsonb->'last_owner'->>'step_run_id')=$7)
             AND ($8::text IS NULL OR state=$8)
             AND ($9::bigint IS NULL OR ((body::jsonb->>'updated_at_ms')::bigint,runbook_id,node_id,key_hmac)<($9,$10,$11,$12))
             ORDER BY (body::jsonb->>'updated_at_ms')::bigint DESC,runbook_id DESC,node_id DESC,key_hmac DESC
             LIMIT $13",
            &[&scope.org_id.as_str(), &scope.project_id.as_str(),
              &id.map(|id| id.runbook_id.as_str()), &id.map(|id| id.node_id.as_str()), &id.map(|id| id.key_hmac.as_slice()),
              &filters.execution_id.as_ref().map(|id| id.as_str()), &filters.step_run_id.as_ref().map(|id| id.as_str()),
              &state, &after.map(|cursor| cursor.updated_at_ms), &after_id.map(|id| id.runbook_id.as_str()),
              &after_id.map(|id| id.node_id.as_str()), &after_id.map(|id| id.key_hmac.as_slice()),
              &i64::from(limit.min(500))],
        ).await.map_err(db)?.iter().map(|row| decode(row.get(0))).collect()
    }

    async fn complete_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        batch: ExecutionCommit,
    ) -> Result<CommitResult, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock(c, scope).await?;
            let mut receipt = read(c, scope, id).await?.ok_or(StoreError::NotFound)?;
            let now_ms = now(c).await?;
            if receipt
                .expires_at_ms
                .is_some_and(|expires| now_ms < expires)
                && let Some(replay) =
                    receipt.replayed_completion(owner, expected_revision, &batch)?
            {
                return Ok(replay);
            }
            let (head, now_ms, _) = fence(self, c, &id.runbook_id, owner).await?;
            receipt.complete(owner, expected_revision, &batch, now_ms)?;
            let prepared_at = batch.events.first().map(|event| event.at_ms);
            let result = self.apply_commit(c, batch, Some(head), prepared_at).await?;
            if matches!(result, CommitResult::Committed(_)) {
                write(c, scope, &receipt).await?;
            }
            Ok(result)
        })
        .await
    }

    async fn report_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        batch: ExecutionCommit,
        succeeded: bool,
    ) -> Result<Option<CommitResult>, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock(c, scope).await?;
            let mut receipt = read(c, scope, id).await?.ok_or(StoreError::NotFound)?;
            let observed_at_ms = now(c).await?;
            if succeeded
                && receipt
                    .expires_at_ms
                    .is_some_and(|expires| observed_at_ms < expires)
                && let Some(result) =
                    receipt.replayed_completion(owner, expected_revision, &batch)?
            {
                return Ok(Some(result));
            }
            if receipt.owner.as_ref() == Some(owner)
                && receipt.state == ReceiptState::OutcomeUnknown
            {
                return Ok(None);
            }
            let (head, now_ms, _) = fence(self, c, &id.runbook_id, owner).await?;
            if receipt.state == ReceiptState::Sending {
                receipt.advance(owner, receipt.revision, ReceiptAction::MarkUnknown, now_ms)?;
                park(self, c, head, owner, now_ms).await?;
                write(c, scope, &receipt).await?;
                return Ok(None);
            }
            if succeeded {
                receipt.complete(owner, expected_revision, &batch, now_ms)?;
            } else if receipt.owner.as_ref() != Some(owner) {
                return Err(StoreError::InvalidBatch("receipt.stale_claim"));
            }
            let prepared_at = batch.events.first().map(|event| event.at_ms);
            let result = self.apply_commit(c, batch, Some(head), prepared_at).await?;
            if succeeded && matches!(result, CommitResult::Committed(_)) {
                write(c, scope, &receipt).await?;
            }
            Ok(Some(result))
        })
        .await
    }

    async fn sweep_operations(&self, limit: u32) -> Result<u64, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock(c,scope).await?;
            let now_ms = now(c).await?;
            let mut changed = 0;
            for row in c.query("SELECT r.body FROM runbook.operation_receipt r
                LEFT JOIN runbook.execution_claim cl ON (cl.execution_id,cl.step_run_id)=(r.body::jsonb->'owner'->>'execution_id',r.body::jsonb->'owner'->>'step_run_id')
                WHERE r.org_id=$1 AND r.project_id=$2 AND (r.expires_at_ms<=$3 OR (r.state='sending' AND
                    (cl.execution_id IS NULL OR cl.lease_deadline_at_ms<=$3 OR cl.body::jsonb->>'released'='true'
                    OR cl.body::jsonb->>'claim_id' IS DISTINCT FROM r.body::jsonb->'owner'->>'claim_id'
                    OR cl.body::jsonb->>'generation' IS DISTINCT FROM r.body::jsonb->'owner'->>'generation')))
                ORDER BY r.runbook_id,r.node_id,r.key_hmac LIMIT $4",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&now_ms,&i64::from(limit)]).await.map_err(db)? {
                let mut receipt = decode(row.get(0))?;
                changed += u64::from(observe(self,c,scope,&mut receipt,now_ms).await?);
            }
            for row in c.query("SELECT body FROM runbook.invocation_receipt
                WHERE org_id=$1 AND project_id=$2 AND expires_at_ms<=$3
                ORDER BY expires_at_ms,subscription_id,key_hmac LIMIT $4",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&now_ms,&i64::from(limit).saturating_sub(changed as i64)]).await.map_err(db)? {
                let mut receipt: runbook_core::operation_receipts::invocation::InvocationReceipt = decode(row.get(0))?;
                receipt.observe(false,now_ms);
                invocation::write(c,scope,&receipt).await?;
                changed+=1;
            }
            Ok(changed)
        }).await
    }
}
