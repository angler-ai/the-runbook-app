//! Core-owned app publication policy, proposals and review transactions.
use crate::{
    authoring::hex, credentials::CredentialPrincipal, directory_operations::StoredResponse,
    publish::PreparedPublication, publish_reach::Classification,
};
use runbook_model::{RunbookId, TokenId, UserId, VersionId};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

pub const PROPOSAL_TTL_MS: i64 = 86_400_000;
pub const MAX_OPEN_PER_CREDENTIAL: i64 = 10;

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AgentPublish {
    Auto,
    #[default]
    NonWidening,
    Propose,
}

impl AgentPublish {
    pub fn direct(self, class: Classification, exact: bool) -> bool {
        use Classification::*;
        match self {
            Self::Propose => false,
            Self::Auto => class != Unknown,
            Self::NonWidening => class == NonWidening || (exact && class != Unknown),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize, Deserialize)]
pub struct PublishPolicy {
    pub agent_publish: AgentPublish,
    pub revision: u64,
    pub changed_by: Option<UserId>,
    pub changed_at_ms: Option<i64>,
}

impl PublishPolicy {
    pub fn etag(&self) -> String {
        format!("\"publish-policy-{}\"", self.revision)
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum SubmitterCredential {
    Token { id: TokenId },
    OAuth { access_id: String },
    OAuthGrant { id: String },
    Browser { id: String },
}

impl SubmitterCredential {
    pub fn key(&self) -> String {
        match self {
            Self::Token { id } => format!("token:{id}"),
            Self::OAuth { access_id } => format!("oauth:{access_id}"),
            Self::OAuthGrant { id } => format!("oauth:grant:{id}"),
            Self::Browser { id } => format!("browser:{id}"),
        }
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct OAuthProof {
    pub verified_at: i64,
    pub method: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PublishIntent {
    pub runbook_id: RunbookId,
    pub runbook_slug: String,
    pub draft_revision: u64,
    pub base_version_id: Option<VersionId>,
    pub publish_policy_revision: u64,
    pub function_policy_revision: u64,
    pub classifier_version: u32,
    pub mode: AgentPublish,
    pub classification: Classification,
    pub review_digest: String,
    pub snapshot_digest: [u8; 32],
    pub proposer: CredentialPrincipal,
    pub credential: SubmitterCredential,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub oauth_proof: Option<OAuthProof>,
}

impl PublishIntent {
    pub fn audit(&self, proposal: Option<&str>, review: &Value) -> Value {
        json!({
            "proposal_id": proposal, "runbook_id": self.runbook_id,
            "draft_revision": self.draft_revision, "base_version_id": self.base_version_id,
            "classification": self.classification, "agent_publish": self.mode,
            "principal": self.proposer, "credential": self.credential,
            "reason_codes": review["reasons"].as_array().into_iter().flatten()
                .filter_map(|reason| reason["code"].as_str()).collect::<Vec<_>>(),
        })
    }
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PublishSlackIntent {
    pub runbook: String,
    pub draft_revision: u64,
    pub classification: Classification,
    pub sponsor: Option<UserId>,
    pub expires_at: i64,
    pub review_url: String,
}

#[derive(Clone, Debug, Serialize, Deserialize)]
pub struct PublishProposal {
    pub proposal_id: String,
    pub status: ProposalStatus,
    pub intent: PublishIntent,
    pub created_at: i64,
    pub expires_at: i64,
    pub decided_at: Option<i64>,
    pub approver: Option<UserId>,
    pub result_version_id: Option<VersionId>,
    pub review_url: String,
    pub review: Value,
    pub slack_notification_failed: bool,
}

impl PublishProposal {
    pub fn accepted(&self) -> StoredResponse {
        StoredResponse {
            status: 202,
            etag: None,
            body: json!({
                "status": "open", "proposal_id": self.proposal_id,
                "draft_revision": self.intent.draft_revision, "classification": self.intent.classification,
                "expires_at": self.expires_at, "review_url": self.review_url,
            }),
        }
    }

    pub fn view(&self, detail: bool) -> Value {
        let mut view = json!({
            "proposal_id": self.proposal_id, "status": self.status,
            "runbook_id": self.intent.runbook_id, "runbook_slug": self.intent.runbook_slug,
            "draft_revision": self.intent.draft_revision, "base_version_id": self.intent.base_version_id,
            "classification": self.intent.classification, "created_at": self.created_at,
            "expires_at": self.expires_at, "decided_at": self.decided_at,
            "approver": self.approver, "result_version_id": self.result_version_id,
            "review_url": self.review_url, "proposer": self.intent.proposer,
            "slack_notification_failed": self.slack_notification_failed,
        });
        if detail {
            view["review"] = self.review.clone();
            view["review_digest"] = json!(self.intent.review_digest);
            view["snapshot_digest"] = json!(hex(&self.intent.snapshot_digest));
            view["reasons"] = self.review["reasons"].clone();
        }
        view
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum ProposalStatus {
    Open,
    Approved,
    Rejected,
    Withdrawn,
    Stale,
    Expired,
}

impl ProposalStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Open => "open",
            Self::Approved => "approved",
            Self::Rejected => "rejected",
            Self::Withdrawn => "withdrawn",
            Self::Stale => "stale",
            Self::Expired => "expired",
        }
    }

    pub fn live(self, expiry: i64, now: i64) -> Self {
        if self == Self::Open && expiry <= now {
            Self::Expired
        } else {
            self
        }
    }
}

#[derive(Clone, Debug, Default)]
pub struct ProposalQuery {
    pub id: Option<String>,
    pub status: Option<ProposalStatus>,
    pub owner: Option<String>,
    pub before: Option<(i64, String)>,
    pub limit: u32,
}

#[derive(Clone, Debug)]
pub enum ProposalDecision {
    Approve(Box<PreparedPublication>),
    Reject { reason: Option<String> },
    Stale { code: String },
}

#[derive(Clone, Debug)]
pub enum PublishCommand {
    SetPolicy {
        expected: u64,
        mode: AgentPublish,
        user: UserId,
        actor_credential: SubmitterCredential,
    },
    Confirm {
        intent: Box<PublishIntent>,
        prepared: Box<PreparedPublication>,
        review: Value,
        proposal: Option<(String, String)>,
    },
    Withdraw {
        id: String,
        credential: SubmitterCredential,
        approver: Option<UserId>,
    },
    Decide {
        id: String,
        digest: String,
        user: UserId,
        actor_credential: SubmitterCredential,
        decision: ProposalDecision,
    },
}
