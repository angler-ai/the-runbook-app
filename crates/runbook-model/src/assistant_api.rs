//! Assistant HTTP and event stream wire types.
use crate::PublicRoute;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
pub const ROUTES: [PublicRoute; 10] = [
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/assistant",
        request: None,
        response: Some("AssistantSettingsView"),
        status: 200,
    },
    PublicRoute {
        method: "PUT",
        path: "/v1/orgs/{org}/assistant",
        request: Some("AssistantSettings"),
        response: Some("AssistantSettings"),
        status: 200,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/assistant/conversations",
        request: None,
        response: Some("AssistantConversations"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/orgs/{org}/assistant/conversations",
        request: None,
        response: Some("AssistantConversation"),
        status: 201,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/assistant/conversations/{id}",
        request: None,
        response: Some("AssistantConversation"),
        status: 200,
    },
    PublicRoute {
        method: "DELETE",
        path: "/v1/orgs/{org}/assistant/conversations/{id}",
        request: None,
        response: None,
        status: 204,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/orgs/{org}/assistant/conversations/{id}/messages",
        request: Some("AssistantInput"),
        response: Some("AssistantEvent"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/orgs/{org}/assistant/conversations/{id}/actions/{action_id}",
        request: Some("AssistantDecision"),
        response: Some("AssistantEvent"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: "/v1/orgs/{org}/assistant/conversations/{id}/stop",
        request: None,
        response: None,
        status: 204,
    },
    PublicRoute {
        method: "GET",
        path: "/v1/orgs/{org}/assistant/usage",
        request: None,
        response: Some("AssistantUsage"),
        status: 200,
    },
];
pub const DESCRIPTIONS: [&str; 10] = [
    "Read settings. Members see only enabled and model.",
    "Update settings as an administrator with recent MFA.",
    "List your private conversations.",
    "Start a private conversation.",
    "Read your conversation.",
    "Delete your conversation and actions.",
    "Send a message in a browser session.",
    "Confirm or dismiss the saved proposal in a browser session.",
    "Stop the running turn.",
    "Read own usage or, for administrators, organization usage by person. Dates are inclusive UTC.",
];
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "lowercase")]
pub enum AssistantEffort {
    Low,
    Medium,
    High,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantSettings {
    /// Effective effort reported by the runner when the profile was checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantEffort", default, extend("readOnly" = true))]
    pub effort: Option<AssistantEffort>,
    pub enabled: bool,
    pub runner_id: String,
    pub runner_group_id: String,
    pub profile_id: String,
    pub org_day_usd: f64,
    pub org_month_usd: f64,
    pub user_day_usd: f64,
    pub instructions: String,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantInput {
    pub text: String,
    pub context: AssistantContext,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantSubjectKind {
    Runbook,
    Function,
    Skill,
    Agent,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantSubject {
    pub kind: AssistantSubjectKind,
    pub id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub project_id: Option<String>,
    /// Installation ID. Required for an agent and absent for other subjects.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub runner_id: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantMessageSubject {
    #[serde(flatten)]
    pub subject: AssistantSubject,
    pub name: String,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantContext {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantSubject", default)]
    pub subject: Option<AssistantSubject>,
    pub path: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub project_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub runbook_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub execution_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub step_run_id: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantDecision {
    pub decision: AssistantChoice,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantUsage {
    pub from: String,
    pub to: String,
    pub calls: i64,
    pub cost_usd: f64,
    pub users: Vec<AssistantUserUsage>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantUserUsage {
    pub user_id: String,
    pub calls: i64,
    pub cost_usd: f64,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantConversations {
    pub items: Vec<AssistantSummary>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantSummary {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantConversation {
    pub id: String,
    pub title: String,
    pub created_at: String,
    pub updated_at: String,
    pub messages: Vec<AssistantMessage>,
    /// Latest input and output tokens divided by the known model context window.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "f64", default)]
    #[schemars(range(min = 0, max = 1))]
    pub context_fraction: Option<f64>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantTermination {
    Stopped,
    Failed,
    OutputLimit,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantMessage {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub model: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantTermination", default)]
    pub termination: Option<AssistantTermination>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantMessageSubject", default)]
    pub subject: Option<AssistantMessageSubject>,
    pub id: String,
    pub role: AssistantRole,
    pub blocks: Vec<AssistantBlock>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "f64", default)]
    pub cost_usd: Option<f64>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantAction {
    pub id: String,
    pub tool: String,
    pub title: String,
    pub summary: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub project_id: Option<String>,
    pub destructive: bool,
    pub fields: Vec<AssistantField>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantDiff", default)]
    pub diff: Option<AssistantDiff>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub href: Option<String>,
    pub status: AssistantStatus,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "AssistantResult", default)]
    pub result: Option<AssistantResult>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantField {
    pub label: String,
    pub value: String,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantDiff {
    pub before: String,
    pub after: String,
    pub language: String,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantResult {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub href: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", untagged)]
pub enum AssistantSettingsView {
    Admin(AssistantSettings),
    Member {
        enabled: bool,
        #[schemars(with = "crate::RequiredNullable<String>")]
        model: Option<String>,
    },
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantChoice {
    Confirm,
    Dismiss,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantRole {
    User,
    Assistant,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantStatus {
    Pending,
    Running,
    Succeeded,
    Failed,
    Dismissed,
    Expired,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantApproval {
    Step,
    Publish,
    Runner,
    Git,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantToolStatus {
    Running,
    Done,
    Failed,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AssistantReason {
    Complete,
    Waiting,
    Stopped,
    Limit,
    Error,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", tag = "kind")]
pub enum AssistantCard {
    Approval {
        approval: AssistantApproval,
        id: String,
        project_id: Option<String>,
        runner_id: Option<String>,
        execution_id: Option<String>,
        href: String,
    },
    Run {
        execution_id: String,
        href: String,
    },
    Runbook {
        runbook_id: String,
        version: Option<u64>,
        draft: Option<String>,
        /// The same graph projection as the MCP Apps runbook resource.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schemars(with = "serde_json::Map<String, serde_json::Value>", default)]
        graph: Option<serde_json::Value>,
        href: String,
    },
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", tag = "type")]
pub enum AssistantBlock {
    Text {
        text: String,
    },
    Tool {
        id: String,
        name: String,
        title: String,
        status: AssistantToolStatus,
    },
    Action {
        action: AssistantAction,
    },
    Card {
        card: AssistantCard,
    },
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case", tag = "event", content = "data")]
pub enum AssistantEvent {
    Text {
        delta: String,
    },
    Tool {
        id: String,
        name: String,
        title: String,
        status: AssistantToolStatus,
    },
    Action(AssistantAction),
    Card(AssistantCard),
    Cost {
        turn_usd: f64,
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schemars(with = "String", default)]
        model: Option<String>,
    },
    Error {
        code: String,
        message: String,
    },
    End {
        reason: AssistantReason,
    },
}
