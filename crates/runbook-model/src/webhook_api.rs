//! C1 webhook subscription wire types. Signing secrets appear only in the
//! one-time create and rotate responses; every other view omits them.
use crate::*;

domain_id!(WebhookId, "whk_", "^whk_[0-7][0-9A-HJKMNP-TV-Z]{25}$");
domain_id!(DeliveryId, "whd_", "^whd_[0-7][0-9A-HJKMNP-TV-Z]{25}$");

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CreateWebhookRequest {
    pub name: String,
    /// HTTPS endpoint. Self-hosted operators may allow http and private targets.
    pub url: String,
    /// Catalog event types, or `["*"]` for every event type.
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub statuses: Vec<String>,
    /// Only events of these runbooks; empty means every runbook.
    #[serde(default)]
    pub runbooks: Vec<RunbookId>,
    /// Only executions carrying at least one of these tags; empty means any.
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}
fn enabled_default() -> bool {
    true
}

/// Omitted fields are unchanged. The secret changes only through rotate-secret.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct UpdateWebhookRequest {
    pub name: Option<String>,
    pub url: Option<String>,
    pub events: Option<Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub statuses: Option<Vec<String>>,
    pub runbooks: Option<Vec<RunbookId>>,
    pub tags: Option<Vec<String>>,
    pub enabled: Option<bool>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookView {
    pub id: WebhookId,
    pub project_id: ProjectId,
    pub name: String,
    pub url: String,
    pub events: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub statuses: Vec<String>,
    pub runbooks: Vec<RunbookId>,
    pub tags: Vec<String>,
    pub enabled: bool,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub secret_rotated_at_ms: i64,
    /// While set, deliveries also carry a signature from the previous secret.
    pub previous_secret_expires_at_ms: Option<i64>,
    /// Start of the current run of failed attempts; cleared by a success.
    pub failing_since_ms: Option<i64>,
    /// Why the system disabled this subscription (`delivery_failing`).
    pub disabled_reason: Option<String>,
    pub disabled_at_ms: Option<i64>,
    /// Set when the system disabled this subscription; stays until an admin
    /// re-enables or deletes it.
    #[serde(default)]
    pub admin_notice: Option<WebhookNotice>,
}

/// A durable notice for project admins (PRD section 9: a subscription that
/// failed continuously for three days is disabled and admins are notified).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookNotice {
    /// `webhook.disabled`.
    pub kind: String,
    pub message: String,
    pub at_ms: i64,
    /// Start of the failing streak that disabled the subscription.
    pub failing_since_ms: i64,
    /// How the last attempt failed (`http_500`, `timeout`, …).
    pub last_failure: Option<String>,
}

/// Create and rotate responses: the only time the raw secret is shown.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookSecretView {
    pub webhook: WebhookView,
    /// `whsec_` signing secret, returned exactly once.
    pub secret: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookPage {
    pub items: Vec<WebhookView>,
}

#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum DeliveryState {
    Pending,
    Delivered,
    Failed,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AttemptOutcome {
    Delivered,
    Retry,
    Failed,
}

/// One delivery attempt. Never contains request headers, signatures or secrets.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeliveryAttemptView {
    pub number: u32,
    pub at_ms: i64,
    pub status: Option<u16>,
    pub latency_ms: u64,
    pub outcome: AttemptOutcome,
    pub error: Option<String>,
    /// First bytes of the receiver's response, redacted.
    pub response_snippet: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeliveryView {
    pub id: DeliveryId,
    pub webhook_id: WebhookId,
    pub event_id: String,
    pub event_type: String,
    pub execution_id: Option<ExecutionId>,
    pub state: DeliveryState,
    pub created_at_ms: i64,
    pub next_attempt_at_ms: Option<i64>,
    pub redelivery_of: Option<DeliveryId>,
    pub failure: Option<String>,
    pub attempts: Vec<DeliveryAttemptView>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct DeliveryPage {
    pub items: Vec<DeliveryView>,
    pub next_cursor: Option<String>,
}

/// A human event (`approval.requested|escalated|expired`, `step.blocked`)
/// that reached no subscriber: none matched, or every delivery failed.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct UndeliveredNotification {
    pub event_id: String,
    pub event_type: String,
    pub step_run_id: Option<StepRunId>,
    /// `no_subscriber` or `delivery_failed`.
    pub reason: String,
}

pub const WEBHOOK_ROUTES: &[PublicRoute] = &[
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhooks",
        request: None,
        response: Some("WebhookPage"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhooks",
        request: Some("CreateWebhookRequest"),
        response: Some("WebhookSecretView"),
        status: 201,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhooks/{id}",
        request: None,
        response: Some("WebhookView"),
        status: 200,
    },
    PublicRoute {
        method: "PATCH",
        path: "/v1/projects/{p}/webhooks/{id}",
        request: Some("UpdateWebhookRequest"),
        response: Some("WebhookView"),
        status: 200,
    },
    PublicRoute {
        method: "DELETE",
        path: "/v1/projects/{p}/webhooks/{id}",
        request: None,
        response: None,
        status: 204,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhooks/{id}/test",
        request: None,
        response: Some("DeliveryView"),
        status: 202,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhooks/{id}/deliveries",
        request: None,
        response: Some("DeliveryPage"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhooks/{id}/deliveries/{d}/redeliver",
        request: None,
        response: Some("DeliveryView"),
        status: 202,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhooks/{id}/rotate-secret",
        request: None,
        response: Some("WebhookSecretView"),
        status: 200,
    },
];

/// A proposed function subscription, resolved to immutable pins during review.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionWebhookReviewRequest {
    pub subscription_id: Option<WebhookId>,
    pub name: String,
    pub function_name: String,
    pub version: Option<u32>,
    pub runtime: Option<String>,
    pub environment: Option<String>,
    pub events: Vec<String>,
    #[serde(default)]
    pub statuses: Vec<String>,
    #[serde(default)]
    pub runbooks: Vec<RunbookId>,
    #[serde(default)]
    pub tags: Vec<String>,
    #[serde(default)]
    pub read_source_execution: bool,
    #[serde(default = "enabled_default")]
    pub enabled: bool,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ConfirmFunctionWebhookReviewRequest {
    pub review_id: String,
    /// Required for redelivery so a client must acknowledge the send.
    pub operation: Option<FunctionWebhookReviewOperation>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct StopFunctionWebhookRequest {
    pub name: Option<String>,
    /// Only false is allowed. Enabling a function target requires review.
    pub enabled: Option<bool>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum WebhookTargetView {
    Url {
        #[serde(flatten)]
        webhook: WebhookView,
    },
    Function {
        id: WebhookId,
        project_id: ProjectId,
        name: String,
        function_name: String,
        version: function::FunctionVersionPin,
        execution: Box<function::FunctionExecutionPin>,
        contract: Option<Value>,
        binding_rules: BTreeMap<String, Value>,
        read_source_execution: bool,
        update_available: bool,
        revision: u64,
        enabled: bool,
        events: Vec<String>,
        statuses: Vec<String>,
        runbooks: Vec<RunbookId>,
        tags: Vec<String>,
        created_at_ms: i64,
        updated_at_ms: i64,
        failing_since_ms: Option<i64>,
        disabled_reason: Option<String>,
        admin_notice: Option<WebhookNotice>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookTargetPage {
    pub items: Vec<WebhookTargetView>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionWebhookReviewOperation {
    Create,
    Update,
    Enable,
    Redeliver,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionWebhookRedelivery {
    pub delivery_id: DeliveryId,
    pub event_id: String,
    pub event_type: String,
    pub status: String,
    pub execution_id: ExecutionId,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionWebhookReviewView {
    pub id: String,
    pub verification_path: String,
    pub expires_at_ms: i64,
    pub target_etag: Option<String>,
    pub operation: FunctionWebhookReviewOperation,
    pub redelivery: Option<FunctionWebhookRedelivery>,
    pub previous: Option<WebhookTargetView>,
    pub target: WebhookTargetView,
    pub applied: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookTargetDeliveryView {
    pub kind: String,
    pub invocation_id: Option<String>,
    #[serde(flatten)]
    pub delivery: DeliveryView,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct WebhookTargetDeliveryPage {
    pub items: Vec<WebhookTargetDeliveryView>,
    pub next_cursor: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionInvocationView {
    pub id: String,
    pub function_name: String,
    pub version: function::FunctionVersionPin,
    pub execution: function::FunctionExecutionPin,
    pub status: String,
    pub deadline_at_ms: i64,
    pub delivery: DeliveryView,
    pub attempts: Vec<Value>,
    pub compute: Vec<StepCost>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionInvocationPage {
    pub items: Vec<FunctionInvocationView>,
    pub next_cursor: Option<String>,
}

pub const FUNCTION_WEBHOOK_ROUTES: &[PublicRoute] = &[
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhook-targets",
        request: None,
        response: Some("WebhookTargetPage"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhook-targets/function-review",
        request: Some("FunctionWebhookReviewRequest"),
        response: Some("FunctionWebhookReviewView"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhook-targets/function-review/confirm",
        request: Some("ConfirmFunctionWebhookReviewRequest"),
        response: Some("WebhookTargetView"),
        status: 201,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhook-targets/function-review/{review}",
        request: None,
        response: Some("FunctionWebhookReviewView"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhook-targets/{id}",
        request: None,
        response: Some("WebhookTargetView"),
        status: 200,
    },
    PublicRoute {
        method: "PATCH",
        path: "/v1/projects/{p}/webhook-targets/{id}",
        request: Some("StopFunctionWebhookRequest"),
        response: Some("WebhookTargetView"),
        status: 200,
    },
    PublicRoute {
        method: "DELETE",
        path: "/v1/projects/{p}/webhook-targets/{id}",
        request: None,
        response: None,
        status: 204,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/webhook-targets/{id}/deliveries",
        request: None,
        response: Some("WebhookTargetDeliveryPage"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/function-invocations",
        request: None,
        response: Some("FunctionInvocationPage"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/function-invocations/{invocation}",
        request: None,
        response: Some("FunctionInvocationView"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/webhook-targets/{id}/deliveries/{d}/redeliver",
        request: None,
        response: Some("FunctionWebhookReviewView"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/projects/{p}/function-invocations/{invocation}/receipt",
        request: None,
        response: Some("FunctionInvocationReceiptView"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/projects/{p}/function-invocations/{invocation}/receipt/resolve",
        request: Some("ResolveInvocationReceiptRequest"),
        response: Some("FunctionInvocationReceiptView"),
        status: 200,
    },
];

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionInvocationReceiptView {
    pub state: String,
    pub revision: u64,
    pub etag: String,
    pub provider_ref: Option<String>,
    pub sent_at_ms: Option<i64>,
    pub resolution: Option<Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ResolveInvocationReceiptRequest {
    pub action: String,
    pub reason: String,
    pub provider_ref: Option<String>,
}
