use super::*;
use crate::operation_receipts::*;

type ScopedReceipts = BTreeMap<ReceiptId, OperationReceipt>;

#[derive(Clone, Default)]
pub(super) struct MemoryReceipts {
    pub(super) secrets: BTreeMap<TenantScope, [u8; 32]>,
    pub(super) rows: BTreeMap<TenantScope, ScopedReceipts>,
}

fn active(db: &Database, scope: &TenantScope, owner: Option<&ReceiptOwner>, now_ms: i64) -> bool {
    owner.is_some_and(|owner| {
        db.owners.get(&owner.execution_id) == Some(scope)
            && db
                .runs
                .get(&owner.execution_id)
                .and_then(|r| r.claims.get(&owner.step_run_id))
                .is_some_and(|claim| owner.active(claim, now_ms))
    })
}

fn fence(
    db: &Database,
    scope: &TenantScope,
    id: &runbook_model::RunbookId,
    owner: &ReceiptOwner,
    now_ms: i64,
) -> Result<(), StoreError> {
    if !active(db, scope, Some(owner), now_ms)
        || db
            .runs
            .get(&owner.execution_id)
            .is_none_or(|r| r.projection.runbook_id != *id)
    {
        return Err(StoreError::InvalidBatch("receipt.stale_claim"));
    }
    Ok(())
}

fn read(db: &Database, scope: &TenantScope, id: &ReceiptId) -> Option<OperationReceipt> {
    db.receipts.rows.get(scope)?.get(id).cloned()
}

fn write(db: &mut Database, scope: &TenantScope, row: OperationReceipt) {
    db.receipts
        .rows
        .entry(scope.clone())
        .or_default()
        .insert(row.id.clone(), row);
}

fn observe(
    db: &mut Database,
    scope: &TenantScope,
    row: &mut OperationReceipt,
    now_ms: i64,
) -> bool {
    let revision = row.revision;
    row.observe(active(db, scope, row.owner.as_ref(), now_ms), now_ms);
    if revision == row.revision {
        return false;
    }
    write(db, scope, row.clone());
    true
}

fn check_policy(db: &Database, scope: &TenantScope) -> Result<(), StoreError> {
    db.catalog
        .functions
        .get(scope)
        .map(|state| &state.policy)
        .unwrap_or(&crate::function_store::FunctionPolicy::default())
        .check_operation_admission()
}

fn reserve(
    db: &mut Database,
    scope: &TenantScope,
    request: &OperationReservation,
    now: i64,
) -> Result<ReservationOutcome, StoreError> {
    check_policy(db, scope)?;
    let secret = db
        .receipts
        .secrets
        .get(scope)
        .copied()
        .unwrap_or(request.initial_secret);
    let id = request.id(&secret)?;
    if let Some(mut row) = read(db, scope, &id) {
        let result = row.reservation(request, active(db, scope, row.owner.as_ref(), now), now)?;
        write(db, scope, row);
        return Ok(result);
    }
    if db
        .receipts
        .rows
        .get(scope)
        .is_some_and(|rows| rows.len() as u64 >= MAX_OPERATION_RECEIPTS)
    {
        return Err(StoreError::InvalidBatch("receipt.quota"));
    }
    db.receipts.secrets.insert(scope.clone(), secret);
    let receipt = OperationReceipt::new(id, request, now);
    write(db, scope, receipt.clone());
    Ok(ReservationOutcome::Execute(receipt))
}

impl OperationReceiptStore for MemoryExecutionStore {
    async fn reserve_operation(
        &self,
        request: &OperationReservation,
    ) -> Result<ReservationOutcome, StoreError> {
        self.transaction(|db| {
            let scope = &self.scope;
            let now = self.clock.get();
            fence(db, scope, &request.runbook_id, &request.owner, now)?;
            reserve(db, scope, request, now)
        })
    }

    async fn reserve_operation_with_claim(
        &self,
        request: &OperationReservation,
        mut batch: ExecutionCommit,
        attempt_limit_reached: bool,
    ) -> Result<ClaimReservation, StoreError> {
        self.transaction(|db| {
            let scope = &self.scope;
            let now = self.clock.get();
            if db.owners.get(&request.owner.execution_id) != Some(scope) {
                return Err(StoreError::NotFound);
            }
            let head = db
                .runs
                .get(&request.owner.execution_id)
                .ok_or(StoreError::NotFound)?;
            if head.projection.runbook_id != request.runbook_id
                || head.revision != batch.expected_sequence
                || !request.matches_claim(&batch, now)
            {
                return Err(StoreError::InvalidBatch("receipt.claim_conflict"));
            }
            let replay_authorized = db
                .receipts
                .secrets
                .get(scope)
                .map(|secret| request.id(secret))
                .transpose()?
                .and_then(|id| read(db, scope, &id))
                .is_some_and(|r| r.state == ReceiptState::ResolvedNoEffect);
            let outcome = reserve(db, scope, request, now)?;
            if attempt_limit_reached
                && !replay_authorized
                && matches!(outcome, ReservationOutcome::Execute(_))
            {
                return Err(StoreError::InvalidBatch("function.attempt_limit"));
            }
            if replay_authorized || matches!(outcome, ReservationOutcome::RecoverReadOnly(_)) {
                request.exempt_recovery_claim(&mut batch);
            }
            let committed_sequence = if outcome.admits_claim() {
                match self.commit_in(db, batch, now)? {
                    CommitResult::Committed(sequence) => Some(sequence),
                    CommitResult::Conflict => {
                        return Err(StoreError::InvalidBatch("receipt.claim_conflict"));
                    }
                }
            } else {
                None
            };
            Ok(ClaimReservation {
                outcome,
                committed_sequence,
            })
        })
    }

    async fn advance_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        action: ReceiptAction,
    ) -> Result<OperationReceipt, StoreError> {
        self.transaction(|db| {
            let scope = &self.scope;
            let now = self.clock.get();
            fence(db, scope, &id.runbook_id, owner, now)?;
            if matches!(action, ReceiptAction::Send { .. }) {
                check_policy(db, scope)?;
                if db.runs[&owner.execution_id]
                    .projection
                    .steps
                    .iter()
                    .any(|step| {
                        step.step_run_id == owner.step_run_id
                            && step
                                .runner
                                .as_ref()
                                .is_some_and(|runner| runner.function.is_some())
                    })
                {
                    return Err(StoreError::InvalidBatch("function.admission_unavailable"));
                }
            }
            let mut row = read(db, scope, id).ok_or(StoreError::NotFound)?;
            row.advance(owner, expected_revision, action, now)?;
            write(db, scope, row.clone());
            Ok(row)
        })
    }

    async fn resolve_operation(
        &self,
        id: &ReceiptId,
        expected_revision: u64,
        resolution: ReceiptResolution,
        action: ResolutionAction,
    ) -> Result<OperationReceipt, StoreError> {
        self.transaction(|db| {
            let mut row = read(db, &self.scope, id).ok_or(StoreError::NotFound)?;
            let now = self.clock.get();
            row.resolve(
                expected_revision,
                resolution,
                action,
                active(db, &self.scope, row.owner.as_ref(), now),
                now,
            )?;
            write(db, &self.scope, row.clone());
            Ok(row)
        })
    }

    async fn find_operation(
        &self,
        request: &OperationReservation,
    ) -> Result<Option<OperationReceipt>, StoreError> {
        let db = self.database.borrow();
        let Some(secret) = db.receipts.secrets.get(&self.scope) else {
            return Ok(None);
        };
        Ok(read(&db, &self.scope, &request.id(secret)?))
    }

    async fn get_operation(&self, id: &ReceiptId) -> Result<Option<OperationReceipt>, StoreError> {
        self.transaction(|db| {
            let Some(mut row) = read(db, &self.scope, id) else {
                return Ok(None);
            };
            observe(db, &self.scope, &mut row, self.clock.get());
            Ok(Some(row))
        })
    }

    async fn list_operations(
        &self,
        filters: &ReceiptFilter,
        after: Option<&ReceiptCursor>,
        limit: u32,
    ) -> Result<Vec<OperationReceipt>, StoreError> {
        let db = self.database.borrow();
        let mut rows: Vec<_> = db
            .receipts
            .rows
            .get(&self.scope)
            .into_iter()
            .flat_map(|rows| rows.values())
            .filter(|r| {
                filters.id.as_ref().is_none_or(|id| id == &r.id)
                    && filters.state.is_none_or(|state| state == r.state)
                    && filters.execution_id.as_ref().is_none_or(|id| {
                        r.owner
                            .as_ref()
                            .is_some_and(|owner| &owner.execution_id == id)
                    })
                    && filters.step_run_id.as_ref().is_none_or(|id| {
                        r.owner
                            .as_ref()
                            .is_some_and(|owner| &owner.step_run_id == id)
                    })
                    && after.is_none_or(|cursor| {
                        (r.updated_at_ms, &r.id) < (cursor.updated_at_ms, &cursor.id)
                    })
            })
            .collect();
        rows.sort_by(|a, b| (b.updated_at_ms, &b.id).cmp(&(a.updated_at_ms, &a.id)));
        Ok(rows
            .into_iter()
            .take(limit.min(500) as usize)
            .cloned()
            .collect())
    }

    async fn complete_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        batch: ExecutionCommit,
    ) -> Result<CommitResult, StoreError> {
        self.transaction(|db| {
            let now = self.clock.get();
            let mut row = read(db, &self.scope, id).ok_or(StoreError::NotFound)?;
            if row.expires_at_ms.is_some_and(|expires| now < expires)
                && let Some(replay) = row.replayed_completion(owner, expected_revision, &batch)?
            {
                return Ok(replay);
            }
            fence(db, &self.scope, &id.runbook_id, owner, now)?;
            row.complete(owner, expected_revision, &batch, now)?;
            let result = self.commit_in(db, batch, now)?;
            if matches!(result, CommitResult::Committed(_)) {
                write(db, &self.scope, row);
            }
            Ok(result)
        })
    }

    async fn report_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        batch: ExecutionCommit,
        succeeded: bool,
    ) -> Result<Option<CommitResult>, StoreError> {
        self.transaction(|db| {
            let now = self.clock.get();
            let scope = &self.scope;
            let mut row = read(db, scope, id).ok_or(StoreError::NotFound)?;
            fence(db, scope, &id.runbook_id, owner, now)?;
            if row.owner.as_ref() != Some(owner) {
                return Err(StoreError::InvalidBatch("receipt.stale_claim"));
            }
            if row.state == ReceiptState::Sending {
                row.advance(owner, row.revision, ReceiptAction::MarkUnknown, now)?;
                write(db, scope, row);
                return Ok(None);
            }
            if row.state == ReceiptState::OutcomeUnknown {
                return Ok(None);
            }
            if succeeded {
                row.complete(owner, expected_revision, &batch, now)?;
            }
            let result = self.commit_in(db, batch, now)?;
            if succeeded && matches!(result, CommitResult::Committed(_)) {
                write(db, scope, row);
            }
            Ok(Some(result))
        })
    }

    async fn sweep_operations(&self, limit: u32) -> Result<u64, StoreError> {
        self.transaction(|db| {
            let now = self.clock.get();
            let rows: Vec<_> = db
                .receipts
                .rows
                .get(&self.scope)
                .into_iter()
                .flat_map(|r| r.values())
                .filter(|r| {
                    r.expires_at_ms.is_some_and(|expires| expires <= now)
                        || (r.state == ReceiptState::Sending
                            && !active(db, &self.scope, r.owner.as_ref(), now))
                })
                .take(limit as usize)
                .cloned()
                .collect();
            let count = rows
                .into_iter()
                .filter(|r| observe(db, &self.scope, &mut r.clone(), now))
                .count();
            Ok(count as u64)
        })
    }
}
