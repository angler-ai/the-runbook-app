//! The send fence shared by standalone webhook invocations.
use super::{OperationReceipt, ReceiptState, ReservationOutcome, bounded};
use crate::StoreError;
use hmac::{Hmac, Mac};
use runbook_model::{ClaimId, Data, WebhookId};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct InvocationOwner {
    pub invocation_id: String,
    pub claim_id: ClaimId,
    pub generation: u64,
    pub runner_id: String,
}

#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
pub struct InvocationReceiptId {
    pub subscription_id: WebhookId,
    pub key_hmac: [u8; 32],
}

pub struct InvocationReservation {
    pub subscription_id: WebhookId,
    pub event_id: String,
    pub fingerprint: [u8; 32],
    pub initial_secret: [u8; 32],
    pub detail_retention_ms: i64,
    pub owner: InvocationOwner,
}

pub type InvocationReceipt = OperationReceipt<InvocationReceiptId, InvocationOwner>;
pub type InvocationReservationOutcome = ReservationOutcome<InvocationReceipt>;

impl InvocationReceiptId {
    pub fn for_event(subscription: &WebhookId, event: &str, secret: &[u8; 32]) -> Self {
        let mut mac = Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts any key length");
        mac.update(subscription.as_str().as_bytes());
        mac.update(b"\0wh:v1:");
        mac.update(event.as_bytes());
        Self {
            subscription_id: subscription.clone(),
            key_hmac: mac.finalize().into_bytes().into(),
        }
    }
}

impl InvocationReservation {
    pub fn id(&self, secret: &[u8; 32]) -> Result<InvocationReceiptId, StoreError> {
        if !self.event_id.starts_with("evt_")
            || !bounded(&self.event_id, 122)
            || !bounded(&self.owner.invocation_id, 128)
            || !bounded(&self.owner.runner_id, 128)
            || self.owner.generation == 0
            || self.detail_retention_ms < 0
        {
            return Err(StoreError::InvalidBatch("receipt.invalid_key"));
        }
        Ok(InvocationReceiptId::for_event(
            &self.subscription_id,
            &self.event_id,
            secret,
        ))
    }
}

impl InvocationReceipt {
    pub fn new_invocation(
        id: InvocationReceiptId,
        request: &InvocationReservation,
        now_ms: i64,
    ) -> Self {
        Self::new_owned(
            id,
            request.fingerprint,
            request.owner.clone(),
            request.detail_retention_ms,
            now_ms,
        )
    }

    pub fn reserve_invocation(
        &mut self,
        request: &InvocationReservation,
        owner_active: bool,
        now_ms: i64,
    ) -> Result<InvocationReservationOutcome, StoreError> {
        self.reserve_owned(
            request.fingerprint,
            &request.owner,
            request.detail_retention_ms,
            owner_active,
            now_ms,
        )
    }
}

impl InvocationReceipt {
    pub fn complete_invocation(
        &mut self,
        owner: &InvocationOwner,
        revision: u64,
        outputs: Data,
        now_ms: i64,
    ) -> Result<(), StoreError> {
        self.fenced(owner, revision)?;
        if !matches!(self.state, ReceiptState::Reserved | ReceiptState::Confirmed) {
            return Err(StoreError::InvalidBatch("receipt.invalid_completion"));
        }
        if serde_json::to_vec(&outputs).map_or(true, |bytes| bytes.len() > 64 * 1024) {
            return Err(StoreError::InvalidBatch("receipt.result_too_large"));
        }
        self.outputs = outputs;
        self.state = ReceiptState::Completed;
        self.expires_at_ms = Some(now_ms.saturating_add(self.detail_retention_ms));
        self.touch(now_ms);
        Ok(())
    }
}
