//! Webhook trigger security: a project's trigger policy and each
//! trigger's signing secret. Secrets appear only in the one-time issue
//! response.
use crate::*;

/// A project's webhook trigger settings.
pub const TRIGGER_POLICY_PATH: &str = "/v1/projects/{p}/trigger-policy";
/// The webhook triggers of a runbook's latest published version.
pub const TRIGGER_LIST_PATH: &str = "/v1/projects/{p}/runbooks/{rb}/triggers";
/// Issue (or rotate) and remove one trigger's signing secret.
pub const TRIGGER_SIGNING_PATH: &str =
    "/v1/projects/{p}/runbooks/{rb}/triggers/{trigger}/signing-secret";

pub const TRIGGER_SECURITY_ROUTES: &[PublicRoute] = &[
    PublicRoute {
        method: "GET",
        path: TRIGGER_POLICY_PATH,
        request: None,
        response: Some("TriggerPolicyView"),
        status: 200,
    },
    PublicRoute {
        method: "PUT",
        path: TRIGGER_POLICY_PATH,
        request: Some("UpdateTriggerPolicyRequest"),
        response: Some("TriggerPolicyView"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: TRIGGER_LIST_PATH,
        request: None,
        response: Some("WebhookTriggerPage"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: TRIGGER_SIGNING_PATH,
        request: None,
        response: Some("TriggerSigningSecretView"),
        status: 200,
    },
    PublicRoute {
        method: "DELETE",
        path: TRIGGER_SIGNING_PATH,
        request: None,
        response: None,
        status: 204,
    },
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TriggerPolicyView {
    /// Whether the project's triggers accept a token in their URL
    /// (`?token=`). A compatibility setting: proxies and load balancers log
    /// URLs. Off for projects created from 0.3.3 on.
    pub url_tokens: bool,
    /// Who changed it last (`human:usr_…`, `service:tok_…`).
    pub changed_by: Option<String>,
    pub changed_at_ms: Option<i64>,
    /// When a trigger last accepted a token from its URL (to within five
    /// minutes).
    pub url_token_used_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdateTriggerPolicyRequest {
    pub url_tokens: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TriggerSigningView {
    pub rotated_at_ms: i64,
    /// Who issued the current secret (`human:usr_…`, `service:tok_…`).
    pub rotated_by: String,
    /// While set, the previous secret is also accepted.
    pub previous_secret_expires_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookTriggerView {
    pub id: String,
    /// The trigger's API path, to POST the payload to.
    pub path: String,
    /// Set when callers may sign their requests instead of sending a token.
    pub signing: Option<TriggerSigningView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookTriggerPage {
    pub runbook_id: RunbookId,
    /// The published version whose triggers these are.
    pub version: NonZeroU32,
    pub items: Vec<WebhookTriggerView>,
}

/// The issue response: the only time the raw secret is shown.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TriggerSigningSecretView {
    pub trigger: WebhookTriggerView,
    /// `whsec_` signing secret, returned exactly once.
    pub secret: String,
}
