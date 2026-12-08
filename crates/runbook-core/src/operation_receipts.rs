//! Durable send authorization for native keyed tasks. The API supplies
//! canonical fingerprints and validated, redacted provider references/results.
use crate::{ClaimWrite, CommitResult, ExecutionCommit, StoreError};
use hmac::{Hmac, Mac};
use runbook_model::{
    ActorRef, ClaimId, Data, ExecutionId, RunbookId, StepRunId, StepStatus, UserId,
};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

pub mod invocation;

pub const MAX_OPERATION_RECEIPTS: u64 = 100_000;
pub const RECEIPT_DETAIL_MS: i64 = 30 * 24 * 3_600_000;

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct ReceiptId {
    pub runbook_id: RunbookId,
    pub node_id: String,
    pub key_hmac: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptCursor {
    pub updated_at_ms: i64,
    pub id: ReceiptId,
}

#[derive(Default)]
pub struct ReceiptFilter {
    pub id: Option<ReceiptId>,
    pub execution_id: Option<ExecutionId>,
    pub step_run_id: Option<StepRunId>,
    pub state: Option<ReceiptState>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptOwner {
    pub execution_id: ExecutionId,
    pub step_run_id: StepRunId,
    pub claim_id: ClaimId,
    pub generation: u64,
    pub actor: ActorRef,
}

impl ReceiptOwner {
    pub fn active(&self, claim: &ClaimWrite, now_ms: i64) -> bool {
        self.execution_id == claim.execution_id
            && self.step_run_id == claim.step_run_id
            && self.claim_id == claim.claim_id
            && self.generation == claim.generation
            && self.actor == claim.owner
            && !claim.released
            && claim
                .lease_deadline_at_ms
                .is_some_and(|deadline| now_ms < deadline)
    }
}

/// Contains a raw key and an ephemeral candidate secret. Keep out of logs.
pub struct OperationReservation {
    pub runbook_id: RunbookId,
    pub node_id: String,
    pub key: String,
    pub fingerprint: [u8; 32],
    pub owner: ReceiptOwner,
    /// Generate 32 cryptographically random bytes in the trusted caller.
    /// Used only if the project has never initialized its dedup secret.
    pub initial_secret: [u8; 32],
    /// Project output retention, capped by RECEIPT_DETAIL_MS.
    pub detail_retention_ms: i64,
}

impl OperationReservation {
    pub fn id(&self, secret: &[u8; 32]) -> Result<ReceiptId, StoreError> {
        if !runbook_spec::functions::valid_operation_key(&self.key)
            || self.node_id.is_empty()
            || self.node_id.len() > 512
            || self.node_id.chars().any(char::is_control)
            || self.detail_retention_ms < 0
        {
            return Err(StoreError::InvalidBatch("receipt.invalid_key"));
        }
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts any key length");
        mac.update(self.key.as_bytes());
        Ok(ReceiptId {
            runbook_id: self.runbook_id.clone(),
            node_id: self.node_id.clone(),
            key_hmac: mac.finalize().into_bytes().into(),
        })
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ReceiptState {
    Reserved,
    Sending,
    Confirmed,
    Completed,
    OutcomeUnknown,
    ResolvedNoEffect,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptExchange {
    pub exchange_id: String,
    pub connection_id: String,
    pub request_fingerprint: [u8; 32],
    pub sent_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct ReceiptResolution {
    pub actor: UserId,
    pub reason: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
struct ReceiptCompletion {
    sequence: u64,
    batch_digest: [u8; 32],
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(bound(deserialize = "Id: Deserialize<'de>, Owner: Deserialize<'de>"))]
pub struct OperationReceipt<Id = ReceiptId, Owner = ReceiptOwner> {
    pub id: Id,
    pub fingerprint: [u8; 32],
    pub state: ReceiptState,
    pub owner: Option<Owner>,
    /// Historical origin for a disowned receipt, including across restore.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_owner: Option<Owner>,
    pub revision: u64,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub detail_retention_ms: i64,
    pub expires_at_ms: Option<i64>,
    pub exchange: Option<ReceiptExchange>,
    pub provider_ref: Option<String>,
    #[serde(default, with = "runbook_spec::stored_data")]
    pub outputs: Data,
    pub resolution: Option<ReceiptResolution>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    completion: Option<ReceiptCompletion>,
}

#[derive(Clone, Debug, PartialEq)]
pub enum ReservationOutcome<Receipt = OperationReceipt> {
    Execute(Receipt),
    RecoverReadOnly(Receipt),
    Waiting(Receipt),
    OutcomeUnknown(Receipt),
    Replay(Receipt),
    ResultExpired(Receipt),
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ReceiptAction {
    /// A successful return authorizes the first send only. Every retry fails
    /// closed even if it repeats the same revision or exchange ID.
    Send {
        exchange_id: String,
        connection_id: String,
        request_fingerprint: [u8; 32],
    },
    Confirm {
        exchange_id: String,
        provider_ref: String,
    },
    MarkUnknown,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum ResolutionAction {
    Applied { provider_ref: String },
    NoEffectVerified,
}

/// The execution claim advances only for an executable reservation.
#[derive(Clone, Debug, PartialEq)]
pub struct ClaimReservation {
    pub outcome: ReservationOutcome,
    pub committed_sequence: Option<u64>,
}

impl<Receipt> ReservationOutcome<Receipt> {
    pub fn admits_claim(&self) -> bool {
        matches!(self, Self::Execute(_) | Self::RecoverReadOnly(_))
    }
}

impl OperationReservation {
    pub fn exempt_recovery_claim(&self, batch: &mut ExecutionCommit) {
        use runbook_engine::Event;
        for envelope in &mut batch.events {
            if let Event::StepClaimed {
                step_run_id,
                agent_version_id,
                claim_id: Some(claim_id),
            } = &mut envelope.event
                && *step_run_id == self.owner.step_run_id
                && *claim_id == self.owner.claim_id
            {
                envelope.event = Event::FunctionRecoveryClaimed {
                    step_run_id: step_run_id.clone(),
                    agent_version_id: agent_version_id.take(),
                    claim_id: claim_id.clone(),
                };
            }
        }
    }

    pub fn matches_claim(&self, batch: &ExecutionCommit, now_ms: i64) -> bool {
        batch.execution_id == self.owner.execution_id
            && batch.projection.runbook_id == self.runbook_id
            && batch
                .claims
                .iter()
                .any(|c| c.action == crate::ClaimAction::Claim && self.owner.active(c, now_ms))
    }
}

#[allow(async_fn_in_trait)]
pub trait OperationReceiptStore {
    /// Apply an unkeyed native claim under the same project and execution
    /// locks as a receipt-bearing claim, without creating a receipt.
    async fn commit_function_claim(
        &self,
        _batch: ExecutionCommit,
    ) -> Result<CommitResult, StoreError> {
        Err(StoreError::Backend("function.admission_unavailable"))
    }
    async fn reserve_operation(
        &self,
        request: &OperationReservation,
    ) -> Result<ReservationOutcome, StoreError>;
    async fn reserve_operation_with_claim(
        &self,
        request: &OperationReservation,
        batch: ExecutionCommit,
        attempt_limit_reached: bool,
    ) -> Result<ClaimReservation, StoreError>;
    async fn advance_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        action: ReceiptAction,
    ) -> Result<OperationReceipt, StoreError>;
    /// Operators authenticate and document evidence before calling. The store
    /// requires a lapsed owner for NoEffectVerified as a second fence.
    async fn resolve_operation(
        &self,
        id: &ReceiptId,
        expected_revision: u64,
        resolution: ReceiptResolution,
        action: ResolutionAction,
    ) -> Result<OperationReceipt, StoreError>;
    async fn find_operation(
        &self,
        _request: &OperationReservation,
    ) -> Result<Option<OperationReceipt>, StoreError> {
        Ok(None)
    }
    async fn get_operation(&self, id: &ReceiptId) -> Result<Option<OperationReceipt>, StoreError>;
    async fn list_operations(
        &self,
        filters: &ReceiptFilter,
        after: Option<&ReceiptCursor>,
        limit: u32,
    ) -> Result<Vec<OperationReceipt>, StoreError>;
    /// Settles the step and stores the exact validated outputs in the same commit.
    async fn complete_operation(
        &self,
        id: &ReceiptId,
        owner: &ReceiptOwner,
        expected_revision: u64,
        batch: ExecutionCommit,
    ) -> Result<CommitResult, StoreError>;
    /// Commit a native report under the receipt fence. An unconfirmed
    /// send parks the step and returns `None` after committing that state.
    async fn report_operation(
        &self,
        _id: &ReceiptId,
        _owner: &ReceiptOwner,
        _expected_revision: u64,
        _batch: ExecutionCommit,
        _succeeded: bool,
    ) -> Result<Option<CommitResult>, StoreError> {
        Err(StoreError::Backend("function.admission_unavailable"))
    }
    async fn sweep_operations(&self, limit: u32) -> Result<u64, StoreError>;
}

impl OperationReceipt {
    pub fn new(id: ReceiptId, request: &OperationReservation, now_ms: i64) -> Self {
        Self::new_owned(
            id,
            request.fingerprint,
            request.owner.clone(),
            request.detail_retention_ms,
            now_ms,
        )
    }

    pub fn reservation(
        &mut self,
        request: &OperationReservation,
        owner_active: bool,
        now_ms: i64,
    ) -> Result<ReservationOutcome, StoreError> {
        self.reserve_owned(
            request.fingerprint,
            &request.owner,
            request.detail_retention_ms,
            owner_active,
            now_ms,
        )
    }
}

impl<Id: Clone, Owner: Clone + PartialEq> OperationReceipt<Id, Owner> {
    fn new_owned(
        id: Id,
        fingerprint: [u8; 32],
        owner: Owner,
        detail_retention_ms: i64,
        now_ms: i64,
    ) -> Self {
        Self {
            id,
            fingerprint,
            state: ReceiptState::Reserved,
            owner: Some(owner),
            last_owner: None,
            revision: 1,
            created_at_ms: now_ms,
            updated_at_ms: now_ms,
            expires_at_ms: None,
            detail_retention_ms: detail_retention_ms.min(RECEIPT_DETAIL_MS),
            exchange: None,
            provider_ref: None,
            outputs: Data::new(),
            resolution: None,
            completion: None,
        }
    }

    fn touch(&mut self, now_ms: i64) {
        self.revision += 1;
        self.updated_at_ms = now_ms;
    }

    fn revision(&self, expected: u64) -> Result<(), StoreError> {
        if self.revision != expected {
            return Err(StoreError::InvalidBatch("receipt.revision_changed"));
        }
        Ok(())
    }

    fn fenced(&self, owner: &Owner, expected: u64) -> Result<(), StoreError> {
        self.revision(expected)?;
        if self.owner.as_ref() != Some(owner) {
            return Err(StoreError::InvalidBatch("receipt.stale_claim"));
        }
        Ok(())
    }

    pub fn observe(&mut self, owner_active: bool, now_ms: i64) {
        if self.state == ReceiptState::Sending && !owner_active {
            self.state = ReceiptState::OutcomeUnknown;
            self.touch(now_ms);
        }
        if self.expires_at_ms.is_some_and(|expires| now_ms >= expires) {
            self.outputs.clear();
            self.provider_ref = None;
            self.exchange = None;
            self.owner = None;
            self.last_owner = None;
            self.resolution = None;
            self.completion = None;
            self.expires_at_ms = None;
            self.touch(now_ms);
        }
    }

    fn reserve_owned(
        &mut self,
        fingerprint: [u8; 32],
        owner: &Owner,
        detail_retention_ms: i64,
        owner_active: bool,
        now_ms: i64,
    ) -> Result<ReservationOutcome<Self>, StoreError> {
        if self.fingerprint != fingerprint {
            return Err(StoreError::InvalidBatch("receipt.fingerprint_conflict"));
        }
        self.observe(owner_active, now_ms);
        match self.state {
            ReceiptState::Completed if self.expires_at_ms.is_none() => {
                return Ok(ReservationOutcome::ResultExpired(self.clone()));
            }
            ReceiptState::Completed => return Ok(ReservationOutcome::Replay(self.clone())),
            ReceiptState::OutcomeUnknown => {
                return Ok(ReservationOutcome::OutcomeUnknown(self.clone()));
            }
            ReceiptState::Sending => return Ok(ReservationOutcome::Waiting(self.clone())),
            ReceiptState::Reserved | ReceiptState::Confirmed
                if owner_active && self.owner.as_ref() != Some(owner) =>
            {
                return Ok(ReservationOutcome::Waiting(self.clone()));
            }
            _ => {}
        }
        if self.owner.as_ref() != Some(owner) || self.state == ReceiptState::ResolvedNoEffect {
            self.owner = Some(owner.clone());
            self.last_owner = None;
            self.detail_retention_ms = self.detail_retention_ms.min(detail_retention_ms);
            if self.state == ReceiptState::ResolvedNoEffect {
                self.state = ReceiptState::Reserved;
            }
            self.touch(now_ms);
        }
        Ok(if self.state == ReceiptState::Confirmed {
            ReservationOutcome::RecoverReadOnly(self.clone())
        } else {
            ReservationOutcome::Execute(self.clone())
        })
    }

    pub fn advance(
        &mut self,
        owner: &Owner,
        expected: u64,
        action: ReceiptAction,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        // The HTTP handler may have read either side of the first commit.
        // Only the exact confirmation for the live owner is replayable.
        if let ReceiptAction::Confirm {
            exchange_id,
            provider_ref,
        } = &action
            && self.state == ReceiptState::Confirmed
            && (self.revision == expected || self.revision.checked_sub(1) == Some(expected))
            && self.owner.as_ref() == Some(owner)
            && self
                .exchange
                .as_ref()
                .is_some_and(|exchange| exchange.exchange_id == *exchange_id)
            && self.provider_ref.as_ref() == Some(provider_ref)
        {
            return Ok(());
        }
        self.fenced(owner, expected)?;
        match action {
            ReceiptAction::Send {
                exchange_id,
                connection_id,
                request_fingerprint,
            } if self.state == ReceiptState::Reserved
                && bounded(&exchange_id, 128)
                && bounded(&connection_id, 128) =>
            {
                // Bind the actual request even across an operator-cleared
                // retry. The stable operation fingerprint was checked at reserve.
                if self.exchange.as_ref().is_some_and(|e| {
                    e.request_fingerprint != request_fingerprint || e.connection_id != connection_id
                }) {
                    return Err(StoreError::InvalidBatch("receipt.fingerprint_conflict"));
                }
                self.exchange = Some(ReceiptExchange {
                    exchange_id,
                    connection_id,
                    request_fingerprint,
                    sent_at_ms: now_ms,
                });
                self.state = ReceiptState::Sending;
            }
            ReceiptAction::Confirm {
                exchange_id,
                provider_ref,
            } if self.state == ReceiptState::Sending
                && self
                    .exchange
                    .as_ref()
                    .is_some_and(|e| e.exchange_id == exchange_id)
                && bounded(&provider_ref, 512) =>
            {
                self.provider_ref = Some(provider_ref);
                self.state = ReceiptState::Confirmed;
            }
            ReceiptAction::MarkUnknown if self.state == ReceiptState::Sending => {
                self.state = ReceiptState::OutcomeUnknown;
            }
            _ => return Err(StoreError::InvalidBatch("receipt.invalid_transition")),
        }
        self.touch(now_ms);
        Ok(())
    }

    pub fn resolve(
        &mut self,
        expected: u64,
        resolution: ReceiptResolution,
        action: ResolutionAction,
        owner_active: bool,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        if self.revision.checked_sub(1) == Some(expected)
            && self.resolution.as_ref() == Some(&resolution)
            && match &action {
                ResolutionAction::Applied { provider_ref } => {
                    self.state == ReceiptState::Confirmed
                        && self.provider_ref.as_ref() == Some(provider_ref)
                }
                ResolutionAction::NoEffectVerified => self.state == ReceiptState::ResolvedNoEffect,
            }
        {
            return Ok(());
        }
        self.revision(expected)?;
        if self.state != ReceiptState::OutcomeUnknown || !bounded(&resolution.reason, 2048) {
            return Err(StoreError::InvalidBatch("receipt.invalid_resolution"));
        }
        match action {
            ResolutionAction::Applied { provider_ref } if bounded(&provider_ref, 512) => {
                self.provider_ref = Some(provider_ref);
                self.state = ReceiptState::Confirmed;
            }
            ResolutionAction::NoEffectVerified if !owner_active => {
                self.state = ReceiptState::ResolvedNoEffect;
                self.last_owner = self.owner.take().or(self.last_owner.take());
            }
            _ => return Err(StoreError::InvalidBatch("receipt.invalid_resolution")),
        }
        self.resolution = Some(resolution);
        self.touch(now_ms);
        Ok(())
    }

    /// Leases and dispatchers never survive the protected backup boundary.
    pub fn after_restore(&mut self) {
        self.observe(false, self.updated_at_ms);
        self.last_owner = self.owner.take().or(self.last_owner.take());
    }
}

impl OperationReceipt {
    /// Return the original reply to an exact authenticated report retry.
    /// It cannot change a released claim or repeat an external action.
    pub fn replayed_completion(
        &self,
        owner: &ReceiptOwner,
        expected: u64,
        batch: &ExecutionCommit,
    ) -> Result<Option<CommitResult>, StoreError> {
        let Some(completion) = &self.completion else {
            return Ok(None);
        };
        if self.state != ReceiptState::Completed
            || self.owner.as_ref() != Some(owner)
            || self.revision.checked_sub(1) != Some(expected)
        {
            return Ok(None);
        }
        if completion.batch_digest != completion_digest(batch)? {
            return Err(StoreError::InvalidBatch("receipt.completion_conflict"));
        }
        Ok(Some(CommitResult::Committed(completion.sequence)))
    }

    pub fn complete(
        &mut self,
        owner: &ReceiptOwner,
        expected: u64,
        batch: &ExecutionCommit,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        self.fenced(owner, expected)?;
        let step = batch
            .projection
            .steps
            .iter()
            .find(|s| s.step_run_id == owner.step_run_id)
            .filter(|s| s.status == StepStatus::Succeeded);
        if !matches!(self.state, ReceiptState::Reserved | ReceiptState::Confirmed)
            || batch.execution_id != owner.execution_id
            || batch.projection.runbook_id != self.id.runbook_id
            || batch.events.is_empty()
        {
            return Err(StoreError::InvalidBatch("receipt.invalid_completion"));
        }
        let step = step.ok_or(StoreError::InvalidBatch("receipt.invalid_completion"))?;
        if serde_json::to_vec(&step.outputs).map_or(true, |v| v.len() > 64 * 1024) {
            return Err(StoreError::InvalidBatch("receipt.result_too_large"));
        }
        self.completion = Some(ReceiptCompletion {
            sequence: batch.validate()?,
            batch_digest: completion_digest(batch)?,
        });
        self.outputs = step.outputs.clone();
        self.state = ReceiptState::Completed;
        self.expires_at_ms = Some(now_ms.saturating_add(self.detail_retention_ms));
        self.touch(now_ms);
        Ok(())
    }
}

fn completion_digest(batch: &ExecutionCommit) -> Result<[u8; 32], StoreError> {
    let bytes = serde_json::to_vec(batch)
        .map_err(|_| StoreError::InvalidBatch("receipt.invalid_completion"))?;
    Ok(crate::portable::sha256(&bytes))
}

fn bounded(s: &str, max: usize) -> bool {
    !s.trim().is_empty() && s.len() <= max && !s.chars().any(char::is_control)
}
