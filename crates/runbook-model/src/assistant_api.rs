//! Assistant HTTP and event stream wire types.
use crate::PublicRoute;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
pub const ROUTES: [PublicRoute; 12] = [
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
    PublicRoute {
        method: "GET",
        path: SUMMARIES,
        request: None,
        response: Some("SummaryView"),
        status: 200,
    },
    PublicRoute {
        method: "POST",
        path: SUMMARIES,
        request: Some("SummaryRequest"),
        response: Some("SummaryView"),
        status: 200,
    },
];
pub const SUMMARIES: &str = "/v1/orgs/{org}/summaries";
pub const DESCRIPTIONS: [&str; 12] = [
    "Read settings. Members see only whether the assistant and summaries are on, and their models.",
    "Update settings as an administrator with recent MFA.",
    "List your private conversations.",
    "Start a private conversation.",
    "Read your conversation.",
    "Delete your conversation and actions.",
    "Send a message in a browser session.",
    "Confirm or dismiss the saved proposal in a browser session.",
    "Stop the running turn.",
    "Read own usage or, for administrators, organization usage by person. Dates are inclusive UTC.",
    "Read your saved, unexpired summary of a page. Never calls the model.",
    "Summarize a run, runbook, Home, project or the analytics page for yourself. Returns a saved summary unless refresh is set. Uses the assistant's spending limits.",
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
    /// Off when omitted.
    #[serde(default)]
    pub summaries: SummarySettings,
}
/// Page summaries use the assistant's runner group and spending limits, and
/// work whether or not the assistant itself is on.
#[derive(Clone, Default, Serialize, Deserialize, JsonSchema)]
pub struct SummarySettings {
    pub enabled: bool,
    pub profile_id: String,
    /// The model reported by the runner when the profile was checked.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default, extend("readOnly" = true))]
    pub model: Option<String>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct SummaryStatus {
    pub enabled: bool,
    #[schemars(with = "crate::RequiredNullable<String>")]
    pub model: Option<String>,
}
#[derive(Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SummaryKind {
    Run,
    Runbook,
    Home,
    Project,
    Analytics,
}
impl SummaryKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Run => "run",
            Self::Runbook => "runbook",
            Self::Home => "home",
            Self::Project => "project",
            Self::Analytics => "analytics",
        }
    }
}
/// The analytics page's own query. Several values of one filter match any.
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SummaryFilters {
    /// First day, YYYY-MM-DD.
    pub from: String,
    /// Last day, inclusive.
    pub to: String,
    /// IANA time zone. UTC when omitted.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub tz: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub project: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runbook: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub runner_group: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub agent: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub model: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub status: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub start_kind: Vec<String>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SummarySubject {
    pub kind: SummaryKind,
    /// Required for a run and a runbook.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub id: Option<String>,
    /// Required for a project.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "String", default)]
    pub project_id: Option<String>,
    /// Required for analytics.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[schemars(with = "SummaryFilters", default)]
    pub filters: Option<SummaryFilters>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SummaryRequest {
    pub subject: SummarySubject,
    /// Always write a new summary.
    #[serde(default)]
    pub refresh: bool,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct SummaryView {
    /// Markdown.
    pub text: String,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    /// Whether this summary was saved earlier.
    pub cached: bool,
    pub model: String,
    /// What writing this summary cost.
    pub cost_usd: f64,
    /// Some page content was left out because of its size.
    pub truncated: bool,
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
    /// All spend counted against the assistant's limits, summaries included.
    pub cost_usd: f64,
    /// The calls that wrote summaries.
    #[serde(default)]
    pub summary_calls: i64,
    /// The part of cost_usd spent on summaries.
    #[serde(default)]
    pub summaries_usd: f64,
    pub users: Vec<AssistantUserUsage>,
}
#[derive(Clone, Serialize, Deserialize, JsonSchema)]
pub struct AssistantUserUsage {
    pub user_id: String,
    pub calls: i64,
    pub cost_usd: f64,
    #[serde(default)]
    pub summary_calls: i64,
    #[serde(default)]
    pub summaries_usd: f64,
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
        summaries: SummaryStatus,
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
        /// With `assistant.budget_reached`: the limit that was reached, such as
        /// `assistant:day`, `assistant:month` or `assistant_user:day`.
        #[serde(skip_serializing_if = "Option::is_none")]
        #[schemars(with = "String", default)]
        budget: Option<String>,
    },
    End {
        reason: AssistantReason,
    },
}
