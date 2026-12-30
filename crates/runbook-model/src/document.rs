//! One shared view for the live execution document and its JSON report.
use crate::{
    ActorKind, ActorRef, Amendment, ApprovalView, Data, ExecutionView, MemoryId, MemoryReadRef,
    StepFollowupView, StepRunId, StepStatus, Verdict,
};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct SlackFeedback {
    pub up: i64,
    pub down: i64,
}
impl SlackFeedback {
    pub fn counts(up: i64, down: i64) -> Option<Self> {
        (up + down > 0).then_some(Self { up, down })
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ExecutionDocumentView {
    /// Final runbook outputs shown alongside a Slack delivery receipt.
    #[serde(default, skip_serializing_if = "Data::is_empty")]
    pub outputs: Data,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub slack_feedback: Option<SlackFeedback>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub continuations: Vec<crate::ExecutionId>,
    pub header: ExecutionView,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub continuation_enabled: Option<bool>,
    /// In execution step-path order, including iteration/attempt paths; not a map.
    pub sections: Vec<StepSection>,
    /// Google Cloud project used to link this run's traces.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub trace_project: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct StepSection {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing: Option<StepRouting>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub copied_from: Option<crate::ExecutionId>,
    /// Partial outputs allowed on a finished timeout, subject to project admin authorization.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub override_schema: Option<serde_json::Value>,
    pub step_run_id: StepRunId,
    pub path: String,
    pub title: String,
    pub status: StepStatus,
    pub verdict: Option<Verdict>,
    pub actor: Option<ActorRef>,
    pub summary: Option<String>,
    pub outputs: Data,
    pub evidence: Vec<String>,
    /// Includes pending actions, human signatures or an explicit system-policy decision.
    pub approval: Option<ApprovalView>,
    pub memory_read: Vec<MemoryReadRef>,
    /// Memory this step proposed (D40), in proposal order. Omitted when none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memory_proposed: Vec<MemoryProposedRef>,
    /// Live memory this step saved (MEM6), in save order. Omitted when none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memory_saved: Vec<MemoryProposedRef>,
    /// Memory this step edited (MEM6), in edit order. Omitted when none.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub memory_edited: Vec<MemoryProposedRef>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub completed_at_ms: Option<i64>,
    pub amended: bool,
    pub amendments: Vec<Amendment>,
    pub stale: bool,
    /// LANG4: a `call` step's child execution. Omitted for other steps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub call: Option<crate::StepCallView>,
    /// LANG7: a task's assignee, and whether it is strict. Omitted for
    /// steps without one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub assignee: Option<StepAssigneeView>,
    /// LANG7: the person who took over this agent task. Omitted otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub taken_over: Option<TakenOverView>,
    /// LANG7: a task's declared `actor` (`agent` tasks are what a person
    /// may take over). Omitted for other steps.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub task_actor: Option<TaskActor>,
    /// LANG9: the step's labels from its definition (`audience: customer`).
    /// Omitted when the step has none.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub labels: std::collections::BTreeMap<String, String>,
    /// LANG9: what kind of failure a failed step had (`timeout`, `failed`,
    /// `call_failed`), as `retry.on` and `catch_on` see it. Omitted unless
    /// the step failed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failure_type: Option<String>,
    /// LANG9: reminders sent for this step's current attempt and its
    /// follow-up escalation, once either has happened.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub followup: Option<StepFollowupView>,
    /// Log bodies are fetched separately; large logs do not inflate this document.
    pub logs: PagedLogRef,
}

/// LANG7: a task's assignee as the run shows it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StepAssigneeView {
    /// `user:<name>` or `team:<name>`: as written, or what an expression
    /// assignee resolved to. Omitted while an expression is unresolved.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub to: Option<String>,
    /// True for `assignment: strict` (only the assignee may claim and
    /// complete the step); false when the assignee is guidance.
    pub strict: bool,
    /// `handoff.no_recipient` when a strict assignee resolved to nobody
    /// eligible (the project admins were notified).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub routing_error: Option<String>,
    /// A strict assignee as resolved for the current attempt (user and
    /// team IDs): who may claim. Empty for guidance or while unresolved.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub recipients: Vec<crate::RecipientRef>,
}

/// LANG7: a task's declared actor.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum TaskActor {
    Human,
    Agent,
    Any,
}

/// LANG7: a person took over an agent task.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct TakenOverView {
    pub by: ActorRef,
    pub at_ms: i64,
    pub previous_actor_kind: ActorKind,
}

/// One proposal (or, on `memory_saved`, one live save) a step made.
/// `dropped` is the reason code when the catalog could not store it (for
/// example `memory.limit_reached` on an imported record).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct MemoryProposedRef {
    pub memory_id: MemoryId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dropped: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct PagedLogRef {
    pub href: String,
    pub next_cursor: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReassignRequest {
    pub to: String,
    pub revision: u64,
    pub reason: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Reassignment {
    pub step_run_id: StepRunId,
    pub attempt: u32,
    pub prior_revision: u64,
    pub revision: u64,
    pub directory_revision: u64,
    pub from: Vec<crate::RecipientRef>,
    pub to: crate::RecipientRef,
    pub by: crate::UserId,
    /// When true the user ID identifies the sponsoring person, not the author.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent: bool,
    pub reason: Option<String>,
    pub at_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RoutingChoice {
    pub id: String,
    pub name: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct StepRouting {
    pub revision: u64,
    pub choices: Vec<RoutingChoice>,
    pub history: Vec<Reassignment>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct CommentInput {
    pub step_run_id: Option<StepRunId>,
    pub body: String,
    /// The sanitized body must contain the corresponding literal @<user id>.
    #[serde(default)]
    pub mentions: Vec<crate::UserId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunComment {
    pub id: String,
    pub execution_id: crate::ExecutionId,
    pub author: crate::UserId,
    /// When true the user ID identifies the sponsoring person, not the author.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub agent: bool,
    pub created_at_ms: i64,
    pub edited_at_ms: Option<i64>,
    pub revision: u64,
    pub content: CommentInput,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct CommentPage {
    pub recipients: Vec<RoutingChoice>,
    pub untrusted_comments: Vec<RunComment>,
    pub next_cursor: Option<String>,
    pub revision: u64,
    pub total: u64,
    pub can_moderate: bool,
    pub can_post: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct UnstartedStep {
    /// Number of opened steps preceding this entry in runbook order.
    pub before_section: usize,
    pub path: String,
    pub title: String,
    pub status: UnstartedStatus,
}

#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum UnstartedStatus {
    Pending,
    Skipped,
    NotRun,
}
impl UnstartedStatus {
    pub fn label(self) -> &'static str {
        match self {
            Self::Pending => "Pending",
            Self::Skipped => "Skipped",
            Self::NotRun => "Not run",
        }
    }
}

pub enum ReportStep<'a> {
    Opened(&'a StepSection),
    Unstarted(&'a UnstartedStep),
}
impl ExecutionDocumentView {
    pub fn report_steps(&self) -> impl Iterator<Item = ReportStep<'_>> {
        let mut missing = self.header.unstarted_steps.iter().peekable();
        let mut sections = self.sections.iter().enumerate().peekable();
        std::iter::from_fn(move || {
            if missing
                .peek()
                .is_some_and(|s| sections.peek().is_none_or(|(i, _)| s.before_section <= *i))
            {
                missing.next().map(ReportStep::Unstarted)
            } else {
                sections
                    .next()
                    .map(|(_, section)| ReportStep::Opened(section))
            }
        })
    }
}
