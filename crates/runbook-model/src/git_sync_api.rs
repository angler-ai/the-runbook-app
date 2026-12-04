//! Shared wire vocabulary for Git import review and outbound delivery.
use crate::*;

domain_id!(GitBatchId, "gsb_", "^gsb_[0-7][0-9A-HJKMNP-TV-Z]{25}$");
domain_id!(GitItemId, "gsi_", "^gsi_[0-7][0-9A-HJKMNP-TV-Z]{25}$");
domain_id!(GitProposalId, "gsp_", "^gsp_[0-7][0-9A-HJKMNP-TV-Z]{25}$");

pub const GIT_SYNC_MAX_ITEMS: usize = SYNC_MAX_FILES;
pub const GIT_SYNC_MAX_SOURCE_BYTES: usize = 8 * 1024 * 1024;
pub const GIT_REJECTION_MAX_CHARS: usize = 500;
pub const GIT_TERMINAL_BODY_RETENTION_MS: i64 = 30 * 24 * 60 * 60 * 1000;

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitPublishMode {
    #[default]
    Required,
    Off,
}

#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitPublishPolicyView {
    pub mode: GitPublishMode,
    /// Revision zero is the effective policy for organizations without a row.
    pub revision: u64,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitPublishPolicyRequest {
    pub mode: GitPublishMode,
}

/// An exact CI routing tuple. Root is the empty string. Other folders use
/// slash-separated Git-root-relative components without a trailing slash.
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitTarget {
    pub repository_key: String,
    pub branch: String,
    pub folder: String,
}

/// An accepted or published position as reported by CI.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitPositionView {
    pub batch_id: GitBatchId,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
    pub accepted_at_ms: i64,
}

/// The exact raw Git import base, including imports that reused a numbered version.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitImportAnchor {
    pub target: Option<GitTarget>,
    pub path: String,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
    pub source_digest: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitSyncState {
    Pending,
    Published,
    Rejected,
    Superseded,
    Unchanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitSyncAction {
    Create,
    Update,
    Adopt,
    Restore,
    Archive,
    Unchanged,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitSupersedeCause {
    NewSubmission,
    PolicyChanged,
    CatalogChanged,
}

/// A stable audit identity. Never carries the caller's credential secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitActor {
    pub kind: String,
    pub id: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitReviewSummary {
    pub project_id: ProjectId,
    pub position: GitPositionView,
    pub state: GitSyncState,
    pub revision: u64,
    pub policy_revision: u64,
    pub target: Option<GitTarget>,
    pub submitted_by: GitActor,
    pub item_count: u32,
    pub decided_by: Option<UserId>,
    pub terminal_at_ms: Option<i64>,
    pub disposition_reason: Option<String>,
    pub supersede_cause: Option<GitSupersedeCause>,
    pub review_url: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitReviewItemSummary {
    pub item_id: GitItemId,
    pub slug: String,
    pub path: Option<String>,
    pub action: GitSyncAction,
    pub warnings: Vec<Diagnostic>,
    /// Present for an existing catalog identity or a published create.
    pub runbook_id: Option<RunbookId>,
    pub runbook_version: Option<u32>,
    pub runbook_version_id: Option<VersionId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitReviewView {
    /// Whether the current request can decide this review.
    pub can_decide: bool,
    pub review: GitReviewSummary,
    pub items: Vec<GitReviewItemSummary>,
    /// Publication blockers recorded when the batch was staged.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub blockers: Vec<GitPublicationBlocker>,
    /// True after body retention cleanup. The summary remains available.
    pub bodies_expired: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitPublicationBlocker {
    pub code: String,
    pub message: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub path: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub next_action: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub connection: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitReviewItemView {
    pub item: GitReviewItemSummary,
    pub baseline_source: Option<String>,
    pub proposed_source: Option<String>,
    pub unified_diff: String,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitReviewDecision {
    Approve,
    Reject,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitReviewDecisionRequest {
    pub decision: GitReviewDecision,
    #[schemars(length(max = 500))]
    pub reason: Option<String>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GitProposalState {
    Open,
    PrOpened,
    Merged,
    Closed,
    Superseded,
}

/// The caller selects the source. The server loads and verifies draft or
/// version bytes when the request identifies a saved source.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitProposalSource {
    Managed { source: String },
    Draft,
    Version { version_id: VersionId },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitProposalRequest {
    pub source: GitProposalSource,
    pub summary: String,
    /// Exact dependency edits relative to the project's Git folder.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<GitProposalDependency>,
    /// For edits, If-Match selects this proposal's row revision. Creation
    /// uses the applicable draft or published source ETag.
    pub proposal_id: Option<GitProposalId>,
    /// Explicitly replace a stale proposal while preserving its history.
    /// If-Match selects the stale proposal's row revision in this case.
    pub supersedes_proposal_id: Option<GitProposalId>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitProposalDependency {
    pub path: String,
    /// SHA-256 of the protected branch file, or null when the path must be absent.
    #[serde(deserialize_with = "Deserialize::deserialize")]
    #[schemars(required, extend("type" = ["string", "null"]))]
    pub base_digest: Option<String>,
    /// Standard base64 of the exact proposed bytes.
    pub content: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitPullRequest {
    pub id: String,
    pub url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitDeliveryRevision {
    pub revision: u64,
    pub source_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitDeliveryReceipt {
    pub delivered: GitDeliveryRevision,
    pub head_sha: String,
    pub pull_request: GitPullRequest,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitProposalView {
    pub proposal_id: GitProposalId,
    pub runbook_id: RunbookId,
    pub slug: String,
    pub state: GitProposalState,
    /// Content revision. It increments when an author submits an edit.
    pub revision: u64,
    /// CAS revision for If-Match. It also advances on CI reports.
    pub row_revision: u64,
    pub target: GitTarget,
    pub base_version_id: Option<VersionId>,
    pub git_base: Option<GitImportAnchor>,
    pub source_digest: String,
    pub author: GitActor,
    pub summary: String,
    pub delivery_due: bool,
    pub delivery_intent: Option<GitDeliveryRevision>,
    pub receipt: Option<GitDeliveryReceipt>,
    pub merge_sha: Option<String>,
    pub delivery_error: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub terminal_at_ms: Option<i64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitProposalWork {
    pub proposal: GitProposalView,
    /// Exact UTF-8 source the CI client may write at the current revision.
    pub source: String,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub dependencies: Vec<GitProposalDependency>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum GitProposalReport {
    Intent { delivery: GitDeliveryRevision },
    Delivered { receipt: GitDeliveryReceipt },
    Closed { pull_request: GitPullRequest },
    Failed { message: String },
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitProposalReportRequest {
    pub target: GitTarget,
    /// Content revision this report observed, paired with If-Match for the
    /// proposal row revision. An obsolete report must never clear delivery due.
    pub revision: u64,
    pub report: GitProposalReport,
}

/// A trusted CI observation accompanying a successful push. The push's
/// target supplies the repository and base branch for this receipt.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GitMergeObservation {
    pub proposal_id: GitProposalId,
    pub receipt: GitDeliveryReceipt,
    pub merge_sha: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitDetachedRunbookView {
    pub runbook_id: RunbookId,
    pub slug: String,
    pub last_import: Option<GitImportAnchor>,
    pub archived: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GitStatusView {
    pub last_accepted: Option<GitPositionView>,
    pub last_published: Option<GitPositionView>,
    pub target: Option<GitTarget>,
    pub pending_review: Option<GitReviewSummary>,
    pub active_proposals: DirectoryPage<GitProposalView>,
    pub detached_runbooks: DirectoryPage<GitDetachedRunbookView>,
}

/// Stable problem codes shared by hosts, clients and generated contracts.
pub mod git_error {
    pub const ETAG_CHANGED: &str = "git_sync.etag_changed";
    pub const STATE_CONFLICT: &str = "git_sync.state_conflict";
    pub const BASE_CHANGED: &str = "git_sync.base_changed";
    pub const POLICY_CHANGED: &str = "git_sync.policy_changed";
    pub const MANIFEST_CONFLICT: &str = "git_sync.manifest_conflict";
    pub const TARGET_CONFLICT: &str = "git_sync.target_conflict";
    pub const DELIVERY_CONFLICT: &str = "git_sync.delivery_conflict";
    pub const INVALID_TARGET: &str = "git_sync.invalid_target";
    pub const INVALID_PATH: &str = "git_sync.invalid_path";
    pub const DUPLICATE_PATH: &str = "git_sync.duplicate_path";
    pub const ITEM_LIMIT: &str = "git_sync.item_limit";
    pub const SOURCE_LIMIT: &str = "git_sync.source_limit";
    pub const INVALID_REASON: &str = "git_sync.invalid_reason";
    pub const INVALID_REPORT: &str = "git_sync.invalid_report";
    pub const BODIES_EXPIRED: &str = "git_sync.bodies_expired";
    pub const BROWSER_REQUIRED: &str = "git_sync.browser_required";
    pub const UNAVAILABLE: &str = "git_sync.unavailable";
}
