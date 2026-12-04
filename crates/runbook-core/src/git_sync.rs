//! Transaction ports and pure rules shared by Git sync on both storage engines.
use crate::{
    authoring::{AuthoringFactory, AuthoringStore, hex},
    catalog::{RunbookOrigin, TenantScope},
    directory_operations::{RequestReplay, StoredResponse},
    publish::PreparedPublication,
};
use runbook_model::*;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    future::Future,
};

mod dependencies;
pub mod storage;
pub use dependencies::{GitDependencies, GitSkillUpload};

pub type GitResult<T> = Result<T, GitStoreError>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum GitStoreError {
    NotFound,
    DirectoryChanged,
    PreconditionFailed,
    IdempotencyKeyReused,
    Conflict(&'static str),
    Invalid(&'static str),
    BodiesExpired,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitManifestFile {
    /// Case-sensitive UTF-8 path. On target-bearing pushes this is a direct
    /// child of the target folder, relative to that directory.
    pub path: String,
    pub source_digest: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitManifest {
    pub prune: bool,
    /// Sorted by exact path. Digests cover raw UTF-8 bytes including line endings.
    pub files: Vec<GitManifestFile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dependency_digest: Option<String>,
}

impl GitManifest {
    /// Compiled artifacts, transport order, retry IDs and observations are
    /// independent of the raw folder's identity.
    pub fn from_request(request: &SyncRequest) -> GitResult<Self> {
        validate_intake_size(
            request.files.len(),
            0,
            request.files.iter().map(|f| f.source.len()),
        )?;
        if !request.dry_run {
            if let Some(target) = &request.target {
                validate_target(target)?;
                if request
                    .branch
                    .as_deref()
                    .is_some_and(|branch| branch != target.branch)
                {
                    return Err(GitStoreError::Conflict(git_error::TARGET_CONFLICT));
                }
            } else if !request.merge_observations.is_empty() {
                return Err(GitStoreError::Invalid(git_error::INVALID_TARGET));
            }
        }
        let mut files = Vec::with_capacity(request.files.len());
        let mut paths = BTreeSet::new();
        for file in &request.files {
            if !request.dry_run && request.target.is_some() {
                if !safe_component(&file.path) || !is_yaml(&file.path) {
                    return Err(GitStoreError::Invalid(git_error::INVALID_PATH));
                }
                if !paths.insert(&file.path) {
                    return Err(GitStoreError::Invalid(git_error::DUPLICATE_PATH));
                }
            }
            files.push(GitManifestFile {
                path: file.path.clone(),
                source_digest: git_digest(file.source.as_bytes()),
            });
        }
        files
            .sort_unstable_by(|a, b| (&a.path, &a.source_digest).cmp(&(&b.path, &b.source_digest)));
        Ok(Self {
            prune: request.prune,
            files,
            dependency_digest: None,
        })
    }

    /// Versioned, deterministic JSON encoding backed by this struct's field order.
    pub fn digest(&self) -> String {
        let bytes = serde_json::to_vec(&("git-sync-manifest-v1", self))
            .expect("Git manifest contains only serializable primitives");
        git_digest(&bytes)
    }
}

pub fn git_digest(bytes: &[u8]) -> String {
    hex(&crate::portable::sha256(bytes))
}

pub fn validate_intake_size(
    files: usize,
    prunes: usize,
    raw_sizes: impl IntoIterator<Item = usize>,
) -> GitResult<()> {
    if files.saturating_add(prunes) > GIT_SYNC_MAX_ITEMS {
        return Err(GitStoreError::Invalid(git_error::ITEM_LIMIT));
    }
    let bytes = raw_sizes.into_iter().fold(0usize, usize::saturating_add);
    if bytes > GIT_SYNC_MAX_SOURCE_BYTES {
        return Err(GitStoreError::Invalid(git_error::SOURCE_LIMIT));
    }
    Ok(())
}

fn safe_component(value: &str) -> bool {
    !matches!(value, "" | "." | "..")
        && !value.contains(['/', '\\'])
        && !value.chars().any(char::is_control)
}

fn is_yaml(path: &str) -> bool {
    path.ends_with(".yaml") || path.ends_with(".yml")
}

/// Keys and folders are exact, case-sensitive strings. The Git provider
/// adapter derives its repository key from the checkout and verifies the
/// remote separately. A repository key is a host/path, never a URL.
pub fn validate_target(target: &GitTarget) -> GitResult<()> {
    let repository = target.repository_key.split('/').collect::<Vec<_>>();
    if repository.len() < 3
        || !repository.iter().all(|part| safe_component(part))
        || target
            .repository_key
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, ':' | '?' | '#' | '@' | '%'))
        || target
            .branch
            .split('/')
            .any(|part| !safe_component(part) || part.starts_with('.') || part.ends_with(".lock"))
        || target.branch == "@"
        || target.branch.starts_with('-')
        || target.branch.ends_with('.')
        || target.branch.contains("..")
        || target.branch.contains("@{")
        || target
            .branch
            .chars()
            .any(|c| c.is_whitespace() || matches!(c, '~' | '^' | ':' | '?' | '*' | '['))
        || (!target.folder.is_empty() && !target.folder.split('/').all(safe_component))
    {
        return Err(GitStoreError::Invalid(git_error::INVALID_TARGET));
    }
    Ok(())
}

/// Choose an initial disposition only after validation and baseline capture.
/// A path-only move can use the unchanged disposition while updating the
/// exact Git anchor. This path still commits its receipt, target and audit.
pub fn initial_sync_state(
    mode: GitPublishMode,
    items: impl IntoIterator<Item = (GitSyncAction, bool)>,
) -> GitSyncState {
    match mode {
        GitPublishMode::Off => GitSyncState::Published,
        GitPublishMode::Required
            if items.into_iter().all(|(action, same_raw_bytes)| {
                action == GitSyncAction::Unchanged && same_raw_bytes
            }) =>
        {
            GitSyncState::Unchanged
        }
        GitPublishMode::Required => GitSyncState::Pending,
    }
}

pub fn validate_review_decision(request: &GitReviewDecisionRequest) -> GitResult<Option<&str>> {
    match (request.decision, request.reason.as_deref().map(str::trim)) {
        (GitReviewDecision::Approve, None) => Ok(None),
        (GitReviewDecision::Reject, Some(reason))
            if !reason.is_empty()
                && request
                    .reason
                    .as_deref()
                    .is_some_and(|raw| raw.chars().count() <= GIT_REJECTION_MAX_CHARS) =>
        {
            Ok(Some(reason))
        }
        _ => Err(GitStoreError::Invalid(git_error::INVALID_REASON)),
    }
}

pub fn review_transition(from: GitSyncState, to: GitSyncState) -> bool {
    from == GitSyncState::Pending
        && matches!(
            to,
            GitSyncState::Published | GitSyncState::Rejected | GitSyncState::Superseded
        )
}

pub fn proposal_transition(from: GitProposalState, to: GitProposalState) -> bool {
    use GitProposalState::*;
    matches!(
        (from, to),
        (Open, Open | PrOpened | Merged | Closed | Superseded)
            | (PrOpened, PrOpened | Merged | Closed | Superseded)
    )
}

pub fn retryable_review(state: GitSyncState, cause: Option<GitSupersedeCause>) -> bool {
    state == GitSyncState::Superseded
        && matches!(
            cause,
            Some(GitSupersedeCause::PolicyChanged | GitSupersedeCause::CatalogChanged)
        )
}

pub fn git_policy_etag(org: &OrganizationId, revision: u64) -> String {
    format!("\"git-policy-{org}-{revision}\"")
}

pub fn git_review_etag(id: &GitBatchId, revision: u64) -> String {
    format!("\"git-review-{id}-{revision}\"")
}

pub fn git_proposal_etag(id: &GitProposalId, row_revision: u64) -> String {
    format!("\"git-proposal-{id}-{row_revision}\"")
}

/// The route has already authenticated and checked the requested operation.
/// PostgreSQL locks and compares this directory revision in the transaction.
/// D1 authorizes at the fresh control read and compares shard-local policy
/// and catalog facts in the atomic shard write.
#[derive(Debug, Clone)]
pub struct GitMutationContext {
    pub directory_revision: u64,
    pub actor: GitActor,
    pub now_ms: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCatalogFacts {
    pub runbook_id: RunbookId,
    pub version_id: Option<VersionId>,
    pub origin: RunbookOrigin,
    pub archived: bool,
    pub draft_revision: u64,
    pub draft_digest: String,
    pub last_import: Option<GitImportAnchor>,
}

/// Captured from the same catalog reads used to plan and compile the push.
/// Explicit absent slugs guard prospective creates. For prune, compare the
/// eligible Git-owned slug/ID set exactly under project serialization.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitCatalogBaseline {
    pub slugs: BTreeMap<String, Option<GitCatalogFacts>>,
    pub prune_set: Option<BTreeMap<String, RunbookId>>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GitPlannedItem {
    pub item_id: GitItemId,
    pub slug: String,
    pub path: Option<String>,
    pub action: GitSyncAction,
    /// For a create, this ID is reserved without creating the catalog row.
    pub runbook_id: RunbookId,
    /// None only for archive. Serialized snapshot artifacts may be prewritten
    /// to the store's immutable blob port before the catalog transaction.
    pub publication: Option<Box<PreparedPublication>>,
    /// The exact raw baseline for the diff, preferably from the last import
    /// anchor. For legacy rows use the captured published source or draft.
    pub baseline_source: Option<String>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct GitPushPlan {
    pub batch_id: GitBatchId,
    pub policy_revision: u64,
    pub baseline: GitCatalogBaseline,
    pub items: Vec<GitPlannedItem>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct GitSubmission {
    pub target: Option<GitTarget>,
    /// When the caller omits branch on a target-bearing submission, use
    /// target.branch as its effective ref.
    pub branch: Option<String>,
    pub commit_sha: Option<String>,
    pub manifest: GitManifest,
    pub retry_batch_id: Option<GitBatchId>,
    pub merge_observations: Vec<GitMergeObservation>,
}

impl GitSubmission {
    /// Compact dedup key for committed positions. Project scope is supplied
    /// by the store. A branch omitted with an explicit target has one identity.
    pub fn position_key(&self) -> Option<String> {
        let commit = self.commit_sha.as_deref()?;
        let branch = self
            .branch
            .as_deref()
            .or_else(|| self.target.as_ref().map(|target| target.branch.as_str()));
        let bytes = serde_json::to_vec(&("git-sync-position-v1", &self.target, branch, commit))
            .expect("Git position contains only serializable primitives");
        Some(git_digest(&bytes))
    }
}

#[derive(Debug, Clone)]
pub struct GitProposalWrite {
    pub proposal_id: GitProposalId,
    /// The row selected by expected_row_revision when replacing stale work.
    pub supersedes_proposal_id: Option<GitProposalId>,
    pub expected_row_revision: Option<u64>,
    pub target: GitTarget,
    pub runbook: GitCatalogFacts,
    pub base_version_id: Option<VersionId>,
    pub git_base: Option<GitImportAnchor>,
    pub source: String,
    pub dependencies: Vec<GitProposalDependency>,
    pub summary: String,
}

#[derive(Debug, Clone)]
pub enum GitProjectCommand {
    /// Resolve a proposal write replay before reading mutable source or base.
    /// For a missing key, return PlanRequired without writing any state.
    ProbeReplay,
    Submit {
        submission: GitSubmission,
        /// None is a replay probe; it may reconcile observations on a known
        /// receipt. Unknown submissions return PlanRequired without writes.
        plan: Option<Box<GitPushPlan>>,
    },
    Decide {
        batch_id: GitBatchId,
        expected_revision: u64,
        approver: UserId,
        decision: GitReviewDecisionRequest,
    },
    /// Preserve the import anchor and make the runbook app-owned in the
    /// same commit as the detach audit and replay receipt.
    Detach {
        runbook_id: RunbookId,
    },
    Propose(Box<GitProposalWrite>),
    Report {
        proposal_id: GitProposalId,
        expected_row_revision: u64,
        request: GitProposalReportRequest,
    },
    CancelProposal {
        runbook_id: RunbookId,
        proposal_id: GitProposalId,
        expected_row_revision: u64,
    },
}

impl GitProjectCommand {
    pub fn may_check_review_dependencies(&self) -> bool {
        match self {
            Self::Submit { submission, .. } => {
                submission.commit_sha.is_some() || submission.retry_batch_id.is_some()
            }
            Self::Decide { decision, .. } => decision.decision == GitReviewDecision::Approve,
            _ => false,
        }
    }
}

#[derive(Debug, Clone, PartialEq)]
pub enum GitCommitResult {
    Committed(StoredResponse),
    PlanRequired,
}

#[derive(Debug, Clone)]
pub struct GitPage {
    /// Opaque and scope/filter-bound. The consumer supplies the default
    /// and caps the requested page size at 100.
    pub cursor: Option<String>,
    pub limit: std::num::NonZeroU32,
}

impl Default for GitPage {
    fn default() -> Self {
        Self {
            cursor: None,
            limit: std::num::NonZeroU32::new(100).expect("page size is nonzero"),
        }
    }
}

#[derive(Debug, Clone, Default)]
pub struct GitStatusQuery {
    pub proposals: GitPage,
    pub detached: GitPage,
}

pub trait GitPolicyStore {
    fn git_policy(
        &self,
        org: &OrganizationId,
    ) -> impl Future<Output = GitResult<GitPublishPolicyView>>;

    /// Fence directory authorization, change policy revision and append
    /// audit. Review reads can derive staleness before a terminal write.
    fn set_git_policy(
        &self,
        org: &OrganizationId,
        context: GitMutationContext,
        expected_revision: u64,
        mode: GitPublishMode,
    ) -> impl Future<Output = GitResult<GitPublishPolicyView>>;
}

/// Captured diff base and the semantic hash of its latest numbered version.
pub struct GitBaselineEntry {
    pub facts: GitCatalogFacts,
    pub semantic_hash: Option<[u8; 32]>,
    pub source: String,
}

/// Scoped to the same tenant as the authoring catalog. Catalog facts must
/// cover exact imports as well as numbered versions and drafts.
pub trait GitSyncStore: AuthoringStore {
    fn git_catalog_facts(&self, id: &RunbookId)
    -> impl Future<Output = GitResult<GitCatalogFacts>>;

    fn git_folder_baseline(
        &self,
        ids: &[RunbookId],
    ) -> impl Future<Output = GitResult<BTreeMap<RunbookId, GitBaselineEntry>>> {
        async move {
            use crate::catalog::CatalogStore;
            let mut baseline = BTreeMap::new();
            for id in ids {
                let facts = self.git_catalog_facts(id).await?;
                let version = if let Some(version) = &facts.version_id {
                    Some(
                        self.version_data(id, Some(VersionSelector::Id(version.clone())))
                            .await
                            .map_err(|_| GitStoreError::Unavailable)?,
                    )
                } else {
                    None
                };
                let semantic_hash = version.as_ref().map(|v| v.semantic_hash);
                let source = if let Some(anchor) = &facts.last_import {
                    self.git_import_source(anchor).await?
                } else if let Some(version) = version {
                    version.source
                } else {
                    let draft = self
                        .catalog()
                        .get_draft(id)
                        .await
                        .map_err(|_| GitStoreError::Unavailable)?
                        .ok_or(GitStoreError::Conflict(git_error::BASE_CHANGED))?;
                    if draft.revision.get() != facts.draft_revision
                        || git_digest(draft.source.as_bytes()) != facts.draft_digest
                    {
                        return Err(GitStoreError::Conflict(git_error::BASE_CHANGED));
                    }
                    draft.source
                };
                baseline.insert(
                    id.clone(),
                    GitBaselineEntry {
                        facts,
                        semantic_hash,
                        source,
                    },
                );
            }
            Ok(baseline)
        }
    }

    /// Resolve the exact imported source by digest, scoped to this project.
    /// This can outlive the review body that originally pinned it.
    fn git_import_source(
        &self,
        anchor: &GitImportAnchor,
    ) -> impl Future<Output = GitResult<String>>;

    fn git_status(&self, query: &GitStatusQuery) -> impl Future<Output = GitResult<GitStatusView>>;
    fn git_reviews(
        &self,
        page: &GitPage,
    ) -> impl Future<Output = GitResult<DirectoryPage<GitReviewSummary>>>;
    fn git_review(&self, id: &GitBatchId) -> impl Future<Output = GitResult<GitReviewView>>;
    fn git_review_item(
        &self,
        id: &GitBatchId,
        slug: &str,
    ) -> impl Future<Output = GitResult<GitReviewItemView>>;
    fn git_proposal(
        &self,
        runbook_id: &RunbookId,
        id: &GitProposalId,
    ) -> impl Future<Output = GitResult<GitProposalWork>>;
    fn git_proposals(
        &self,
        target: &GitTarget,
        page: &GitPage,
    ) -> impl Future<Output = GitResult<DirectoryPage<GitProposalWork>>>;

    /// Authorization precedes replay. Resolve a known key before evaluating
    /// its ETag again, and return the current disposition of a push receipt.
    /// Use compact project-lifetime receipts in git_audit. The bounded
    /// directory_request cache may be used where its directory FK is valid.
    /// Store fingerprints and compact results only. Keep delivery intent
    /// events per attempted content revision for late-report recovery.
    ///
    /// A successful intake atomically records its receipt and observations
    /// and supersedes the previous pending review. Failed validation takes
    /// no write path. Stale promotion is guarded independently of replay.
    /// Publication writes the entire catalog, outbox and audit in one commit.
    /// A caller-triggered retry must reference the newest attempt at that
    /// position, with the original manifest and a qualifying stale cause.
    /// Submit native-only candidates, or probe a previous submission with
    /// the same manifest. Approval uses the ordinary Decide command.
    fn commit_git_dependencies(
        &self,
        _context: GitMutationContext,
        _replay: RequestReplay,
        _command: GitProjectCommand,
        _dependencies: GitDependencies,
    ) -> impl Future<Output = GitResult<GitCommitResult>> {
        std::future::ready(Err(GitStoreError::Invalid(
            "git_sync.dependencies_unsupported",
        )))
    }
    fn git_review_dependencies(
        &self,
        _id: &GitBatchId,
    ) -> impl Future<Output = GitResult<Option<GitDependencies>>> {
        std::future::ready(Ok(None))
    }
    fn commit_git(
        &self,
        context: GitMutationContext,
        replay: RequestReplay,
        command: GitProjectCommand,
    ) -> impl Future<Output = GitResult<GitCommitResult>>;
}

/// Worker cron and native maintenance operate on a single data binding.
/// Retire bounded terminal bodies when their deadline has passed. Blob
/// deletion must account for live anchors, pending plans, active proposals
/// and concurrent writers. All summaries, audit and receipt keys survive.
pub trait GitRetentionStore {
    fn expire_git_bodies(
        &self,
        now_ms: i64,
        limit: std::num::NonZeroU32,
    ) -> impl Future<Output = GitResult<u32>>;
}

pub trait GitSyncFactory: AuthoringFactory<Store: GitSyncStore> + GitPolicyStore {
    /// Use the same authorization and tenant resolution as the authoring
    /// factory. Implementations can select an authoritative data binding here.
    fn git_scoped(&self, scope: TenantScope) -> Self::Store {
        self.scoped(scope)
    }
}
