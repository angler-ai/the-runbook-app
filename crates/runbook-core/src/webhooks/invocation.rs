use crate::catalog::TenantScope;
use runbook_model::{
    ClaimId, Data, DeliveryId, ExecutionId, RunbookId, RunnerId, StepCost, UserId, WebhookId,
    function::{FunctionExecutionPin, FunctionVersionPin},
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{BTreeMap, BTreeSet};

/// The default URL representation stays byte-compatible with existing rows.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum SubscriptionTarget {
    #[default]
    Url,
    Function(Box<FunctionWebhookTarget>),
}

impl SubscriptionTarget {
    pub fn is_url(&self) -> bool {
        matches!(self, Self::Url)
    }

    pub fn function(&self) -> Option<&FunctionWebhookTarget> {
        match self {
            Self::Url => None,
            Self::Function(target) => Some(target),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionWebhookTarget {
    pub function_name: String,
    pub version: FunctionVersionPin,
    pub execution: FunctionExecutionPin,
    pub sponsor: UserId,
    pub read_source_execution: bool,
    pub reviewed_runbooks: Option<BTreeSet<RunbookId>>,
    pub authorization_generation: u64,
    pub effective_at_ms: i64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub contract: Option<Value>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub binding_rules: BTreeMap<String, Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionInvocation {
    pub id: String,
    pub scope: TenantScope,
    pub delivery_id: DeliveryId,
    pub subscription_id: WebhookId,
    pub event_id: String,
    pub execution_id: ExecutionId,
    pub target: FunctionWebhookTarget,
    pub event: Value,
    pub deadline_at_ms: i64,
}
pub const INVOCATION_LEASE_MS: i64 = 20_000;

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct InvocationClaim {
    pub invocation: FunctionInvocation,
    pub worker: RunnerId,
    pub claim_id: ClaimId,
    pub generation: u64,
    pub lease_until_ms: i64,
    pub attempt_deadline_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct InvocationOutcome {
    #[serde(skip)]
    pub exit_code: Option<u8>,
    pub outputs: Option<Data>,
    pub failure: Option<String>,
    pub retryable: bool,
    pub logs: Vec<String>,
    pub compute: Option<StepCost>,
    pub report_digest: Option<String>,
}

impl InvocationClaim {
    pub fn receipt_owner(&self) -> crate::operation_receipts::invocation::InvocationOwner {
        crate::operation_receipts::invocation::InvocationOwner {
            invocation_id: self.invocation.id.clone(),
            claim_id: self.claim_id.clone(),
            generation: self.generation,
            runner_id: self.worker.to_string(),
        }
    }

    pub fn receipt_required(&self) -> bool {
        self.invocation
            .target
            .execution
            .connections
            .values()
            .any(|pin| pin.permits_mutation)
    }

    pub fn receipt_reservation(
        &self,
        initial_secret: [u8; 32],
    ) -> Result<crate::operation_receipts::invocation::InvocationReservation, crate::StoreError>
    {
        let operation = serde_json::to_vec(&(
            &self.invocation.target.version,
            &self.invocation.target.execution,
            &self.invocation.target.sponsor,
            &self.invocation.target.reviewed_runbooks,
            self.invocation.target.read_source_execution,
            &self.invocation.event,
        ))
        .map_err(|_| crate::StoreError::Backend("receipt.invalid_key"))?;
        Ok(
            crate::operation_receipts::invocation::InvocationReservation {
                subscription_id: self.invocation.subscription_id.clone(),
                event_id: self.invocation.event_id.clone(),
                fingerprint: crate::portable::sha256(&operation),
                initial_secret,
                detail_retention_ms: crate::operation_receipts::RECEIPT_DETAIL_MS,
                owner: self.receipt_owner(),
            },
        )
    }
}

/// The checks taken from the reviewed function catalog and submission.
pub struct FunctionWebhookChange {
    pub subscription: super::Subscription,
    pub previous_revision: Option<u64>,
    pub policy_revision: u64,
    pub selected_head: bool,
    pub replay: super::WebhookReplay,
    pub actor: UserId,
}

#[derive(Clone, Debug, Default)]
pub struct InvocationFilter {
    pub function: Option<String>,
    pub subscription: Option<WebhookId>,
    pub status: Option<String>,
    pub before: Option<(i64, String)>,
    pub limit: usize,
}

pub struct StoredInvocation {
    pub invocation: FunctionInvocation,
    pub delivery: super::DeliveryRecord,
    pub attempts: Vec<super::AttemptRecord>,
    pub status: String,
    pub evidence: Vec<Value>,
    pub compute: Vec<StepCost>,
}
