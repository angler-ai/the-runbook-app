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
    /// A proposal that isn't non-widening needs an approver other
    /// than its proposer, the proposing agent's sponsor, and the proposing
    /// service token's creator and owner.
    #[serde(default)]
    pub independent_review: bool,
}

impl PublishPolicy {
    pub fn etag(&self) -> String {
        format!("\"publish-policy-{}\"", self.revision)
    }

    /// Whether this policy refuses `approver` for a proposal. A
    /// non-widening proposal is never refused. `token` is the proposing
    /// service or personal token's metadata, when a token proposed it.
    pub fn refuses_reviewer(
        &self,
        intent: &PublishIntent,
        approver: &UserId,
        token: Option<&crate::credentials::issuance::TokenMetadata>,
    ) -> bool {
        if !self.independent_review || intent.classification == Classification::NonWidening {
            return false;
        }
        // A person's own proposal, or one by an agent they sponsor.
        let proposer = matches!(&intent.proposer,
            CredentialPrincipal::User { user_id, .. } if user_id == approver);
        let token_holder = token.is_some_and(|metadata| {
            metadata.created_by.as_ref() == Some(approver)
                || metadata.owner.as_ref() == Some(approver)
        });
        proposer || token_holder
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
    pub fn publisher(&self) -> String {
        match &self.proposer {
            CredentialPrincipal::User { user_id, actor } => format!(
                "{}:{user_id}",
                if *actor == crate::credentials::ActorKind::Agent {
                    "agent"
                } else {
                    "human"
                }
            ),
            _ => match &self.credential {
                SubmitterCredential::Token { id } => format!("service:{id}"),
                _ => "service".into(),
            },
        }
    }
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

/// Names the first reviewed fact that no longer holds when a proposal is
/// rebuilt for approval and its review digest differs. Reviews compare the
/// same draft revision, so the change came from the catalog, the function
/// library, the runner or the classifier rather than from the source.
pub fn invalidated_by(
    old: &PublishIntent,
    old_review: &Value,
    new: &PublishIntent,
    new_review: &Value,
) -> &'static str {
    if old.base_version_id != new.base_version_id {
        return "publish.base_changed";
    }
    let steps = |review: &Value| {
        review["functions"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(|diff| {
                let after = diff.get("after").filter(|after| !after.is_null())?;
                Some((after["node"].as_str()?.to_owned(), after.clone()))
            })
            .collect::<std::collections::BTreeMap<_, _>>()
    };
    let (before, after) = (steps(old_review), steps(new_review));
    let changed = |fields: &[&str]| {
        before.len() != after.len()
            || before.iter().any(|(node, old)| {
                after
                    .get(node)
                    .is_none_or(|new| fields.iter().any(|field| old[field] != new[field]))
            })
    };
    if changed(&["version", "source_digest", "inputs", "outputs"]) {
        return "function.head_changed";
    }
    let execution = |step: &Value| {
        let mut pin = step["execution"].clone();
        if let Some(pin) = pin.as_object_mut() {
            pin.remove("connections");
        }
        pin
    };
    if before.iter().any(|(node, old)| {
        after
            .get(node)
            .is_some_and(|new| execution(old) != execution(new))
    }) {
        return "function.environment_changed";
    }
    if changed(&["connections"])
        || before.iter().any(|(node, old)| {
            after.get(node).is_some_and(|new| {
                old["execution"]["connections"] != new["execution"]["connections"]
            })
        })
    {
        return "function.binding_changed";
    }
    if old.classification != new.classification || old_review["reasons"] != new_review["reasons"] {
        return "publish.reach_changed";
    }
    if old.snapshot_digest != new.snapshot_digest {
        return "publish.snapshot_changed";
    }
    "function.review_stale"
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
        independent_review: bool,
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

#[cfg(test)]
mod tests {
    use super::*;

    fn intent() -> PublishIntent {
        PublishIntent {
            runbook_id: format!("rb_{:026}", 1).parse().unwrap(),
            runbook_slug: "alert-investigator".into(),
            draft_revision: 3,
            base_version_id: Some(format!("rbv_{:026}", 1).parse().unwrap()),
            publish_policy_revision: 1,
            function_policy_revision: 1,
            classifier_version: crate::publish_reach::CLASSIFIER_VERSION,
            mode: AgentPublish::NonWidening,
            classification: Classification::NonWidening,
            review_digest: "a".repeat(64),
            snapshot_digest: [1; 32],
            proposer: CredentialPrincipal::Service {
                project_id: format!("prj_{:026}", 1).parse().unwrap(),
                role: runbook_model::ProjectRole::Admin,
            },
            credential: SubmitterCredential::Browser { id: "s".into() },
            oauth_proof: None,
        }
    }

    fn review() -> Value {
        json!({
            "classification": "non_widening", "reasons": [],
            "functions": [{"before": null, "after": {
                "node": "dedup", "source_digest": "d1", "version": {"version": 1},
                "inputs": {}, "outputs": {},
                "execution": {"group_id": "g", "environment_name": null,
                    "environment": {"environment_version": 3000},
                    "connections": {"bigquery": {"connection_id": "c1"}}},
                "connections": {"bigquery": {"rules": {"routes": []}}},
            }}],
        })
    }

    #[test]
    fn names_the_fact_that_invalidated_a_reviewed_proposal() {
        let (old, old_review) = (intent(), review());
        let check = |change: &dyn Fn(&mut PublishIntent, &mut Value), expected: &str| {
            let (mut new, mut new_review) = (intent(), review());
            change(&mut new, &mut new_review);
            assert_eq!(
                invalidated_by(&old, &old_review, &new, &new_review),
                expected
            );
        };
        check(
            &|new, _| new.base_version_id = Some(format!("rbv_{:026}", 2).parse().unwrap()),
            "publish.base_changed",
        );
        let after = "/functions/0/after";
        check(
            &|_, review| {
                *review
                    .pointer_mut(&format!("{after}/version/version"))
                    .unwrap() = json!(2)
            },
            "function.head_changed",
        );
        check(
            &|_, review| {
                *review
                    .pointer_mut(&format!(
                        "{after}/execution/environment/environment_version"
                    ))
                    .unwrap() = json!(3001)
            },
            "function.environment_changed",
        );
        check(
            &|_, review| {
                *review
                    .pointer_mut(&format!(
                        "{after}/execution/connections/bigquery/connection_id"
                    ))
                    .unwrap() = json!("c2")
            },
            "function.binding_changed",
        );
        check(
            &|_, review| {
                *review
                    .pointer_mut(&format!("{after}/connections/bigquery/rules"))
                    .unwrap() = json!({"routes": [{"effect": "write"}]})
            },
            "function.binding_changed",
        );
        check(
            &|new, review| {
                new.classification = Classification::Widening;
                review["reasons"] = json!([{"code": "function.added"}]);
            },
            "publish.reach_changed",
        );
        check(
            &|new, _| new.snapshot_digest = [2; 32],
            "publish.snapshot_changed",
        );
        check(&|_, _| (), "function.review_stale");
    }
}
