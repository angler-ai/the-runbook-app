//! API port double. Real SQL atomicity, retention and retry races are tested
//! by the storage adapters; catalog selectors here use the reference store.
use super::*;
use runbook_core::{
    StoreError,
    authoring::AuthoringCommand,
    blob::{BlobKey, BlobStore},
    catalog::{RunbookOrigin, RunbookRecord, SkillVersion, VersionRecord},
    git_sync::*,
    store::memory::MemoryExecutionStore,
};
use std::{cell::RefCell, collections::BTreeMap, rc::Rc};

type Replays = BTreeMap<(String, String, String), (Value, Option<GitBatchId>, StoredResponse)>;

#[derive(Default)]
struct ProjectRows {
    records: BTreeMap<RunbookId, String>,
    imports: BTreeMap<RunbookId, (GitImportAnchor, String)>,
    batches: BTreeMap<GitBatchId, Batch>,
    accepted: Option<GitPositionView>,
    published: Option<GitPositionView>,
    target: Option<GitTarget>,
    pending: Option<GitBatchId>,
    replays: Replays,
    proposals: BTreeMap<GitProposalId, GitProposalWork>,
    detach_audit: Vec<(RunbookId, GitActor)>,
    observations: Vec<GitMergeObservation>,
}

struct Batch {
    review: GitReviewView,
    plan: GitPushPlan,
}

fn stored(body: impl serde::Serialize, etag: Option<String>) -> StoredResponse {
    StoredResponse {
        status: 200,
        etag,
        body: json!(body),
    }
}

fn items<T>(items: Vec<T>) -> DirectoryPage<T> {
    DirectoryPage {
        items,
        next_cursor: None,
    }
}

#[derive(Clone)]
pub(super) struct Factory {
    catalog: MemoryExecutionStore,
    projects: Rc<RefCell<BTreeMap<TenantScope, Rows>>>,
    policy: Rc<RefCell<GitPublishPolicyView>>,
}

impl Factory {
    pub(super) fn new() -> Self {
        let scope = TenantScope {
            org_id: org(),
            project_id: project(1),
        };
        let projection = runbook_core::ExecutionProjection {
            execution_id: "exe_00000000000000000000000009".parse().unwrap(),
            runbook_id: "rb_00000000000000000000000009".parse().unwrap(),
            version_id: "rbv_00000000000000000000000009".parse().unwrap(),
            compiled_hash: [0; 32],
            engine_version: runbook_engine::ENGINE_VERSION,
            sequence: 0,
            status: ExecutionStatus::Queued,
            phase: runbook_engine::ExecutionPhase::Ordinary,
            completed_at_ms: None,
            result: Value::Null,
            outputs: Default::default(),
            steps: vec![],
        };
        Self {
            catalog: MemoryExecutionStore::new(scope, projection, 1000),
            projects: Default::default(),
            policy: Default::default(),
        }
    }
}

type Rows = Rc<RefCell<ProjectRows>>;

pub(super) struct Store {
    catalog: MemoryExecutionStore,
    rows: Rows,
    scope: TenantScope,
    policy: Rc<RefCell<GitPublishPolicyView>>,
}

impl AuthoringFactory for Factory {
    type Store = Store;

    fn scoped(&self, scope: TenantScope) -> Store {
        let rows = self
            .projects
            .borrow_mut()
            .entry(scope.clone())
            .or_default()
            .clone();
        Store {
            catalog: self.catalog.scoped(scope.clone()),
            rows,
            scope,
            policy: self.policy.clone(),
        }
    }

    async fn project_for_runbook(
        &self,
        org: &OrganizationId,
        id: &RunbookId,
    ) -> Result<Option<ProjectId>, StoreError> {
        Ok(self
            .projects
            .borrow()
            .iter()
            .find(|(scope, rows)| &scope.org_id == org && rows.borrow().records.contains_key(id))
            .map(|(scope, _)| scope.project_id.clone()))
    }
}

impl GitSyncFactory for Factory {}

impl GitPolicyStore for Factory {
    async fn git_policy(&self, _: &OrganizationId) -> GitResult<GitPublishPolicyView> {
        Ok(*self.policy.borrow())
    }

    async fn set_git_policy(
        &self,
        _: &OrganizationId,
        context: GitMutationContext,
        expected: u64,
        mode: GitPublishMode,
    ) -> GitResult<GitPublishPolicyView> {
        assert_eq!(context.directory_revision, 1);
        assert_eq!(context.actor.kind, "human");
        let mut policy = self.policy.borrow_mut();
        if policy.revision != expected {
            return Err(GitStoreError::PreconditionFailed);
        }
        policy.revision += 1;
        policy.mode = mode;
        Ok(*policy)
    }
}

impl AuthoringStore for Store {
    type Catalog = MemoryExecutionStore;

    fn catalog(&self) -> &Self::Catalog {
        &self.catalog
    }

    async fn catalog_runbooks(&self) -> Result<Vec<RunbookRecord>, StoreError> {
        let ids: Vec<_> = self.rows.borrow().records.keys().cloned().collect();
        let mut records = Vec::new();
        for id in ids {
            if let Some(record) = self.catalog.read_runbook(&id).await? {
                records.push(record);
            }
        }
        Ok(records)
    }

    async fn version_data(
        &self,
        id: &RunbookId,
        selector: Option<VersionSelector>,
    ) -> Result<VersionRecord, StoreError> {
        let v = self.catalog.resolve_version(id, selector).await?;
        self.catalog
            .version_record(id, &v.runbook_version_id)
            .await?
            .ok_or(StoreError::NotFound)
    }

    async fn skill_versions(&self) -> Result<Vec<SkillVersion>, StoreError> {
        self.catalog.latest_skills().await
    }

    async fn commit_authoring(
        &self,
        _: u64,
        _: Option<RequestReplay>,
        _: AuthoringCommand,
    ) -> Result<StoredResponse, StoreError> {
        panic!("legacy writer should not receive a Git command")
    }
}

impl Store {
    pub(super) fn detach_audit(&self) -> Vec<(RunbookId, GitActor)> {
        self.rows.borrow().detach_audit.clone()
    }

    pub(super) fn observations(&self) -> Vec<GitMergeObservation> {
        self.rows.borrow().observations.clone()
    }

    async fn promote(
        &self,
        plan: &GitPushPlan,
        position: &GitPositionView,
        target: &Option<GitTarget>,
        review: &mut GitReviewView,
    ) {
        for (item, view) in plan.items.iter().zip(&mut review.items) {
            let Some(prepared) = &item.publication else {
                self.catalog.archive_git(&item.runbook_id).await.unwrap();
                continue;
            };
            if item.action == GitSyncAction::Create {
                self.catalog
                    .create_runbook(
                        RunbookRecord {
                            runbook_id: item.runbook_id.clone(),
                            slug: item.slug.clone(),
                            origin: RunbookOrigin::Git,
                            archived: false,
                        },
                        prepared.source.clone(),
                    )
                    .await
                    .unwrap();
                self.rows
                    .borrow_mut()
                    .records
                    .insert(item.runbook_id.clone(), item.slug.clone());
            }
            self.catalog
                .put(
                    BlobKey::Shared {
                        hash: prepared.snapshot_digest,
                    },
                    &prepared.snapshot,
                )
                .await
                .unwrap();
            let version = self
                .catalog
                .publish_git(
                    &item.runbook_id,
                    *prepared.clone(),
                    position.branch.clone(),
                    position.commit_sha.clone(),
                )
                .await
                .unwrap();
            let anchor = GitImportAnchor {
                target: target.clone(),
                path: item.path.clone().unwrap(),
                commit_sha: position.commit_sha.clone(),
                branch: position.branch.clone(),
                source_digest: git_digest(prepared.source.as_bytes()),
            };
            self.rows
                .borrow_mut()
                .imports
                .insert(item.runbook_id.clone(), (anchor, prepared.source.clone()));
            view.runbook_id = Some(item.runbook_id.clone());
            view.runbook_version = Some(version.runbook_version.get());
            view.runbook_version_id = Some(version.runbook_version_id);
        }
        self.rows.borrow_mut().published = Some(position.clone());
    }

    async fn submit(
        &self,
        context: GitMutationContext,
        submission: GitSubmission,
        plan: GitPushPlan,
    ) -> GitResult<StoredResponse> {
        let policy = *self.policy.borrow();
        assert_eq!(plan.policy_revision, policy.revision);
        for item in &plan.items {
            let facts = self.git_catalog_facts(&item.runbook_id).await.ok();
            assert_eq!(plan.baseline.slugs[&item.slug], facts);
        }
        let state = initial_sync_state(
            policy.mode,
            plan.items.iter().map(|item| {
                (
                    item.action,
                    item.publication
                        .as_ref()
                        .zip(item.baseline_source.as_ref())
                        .is_some_and(|(publication, baseline)| &publication.source == baseline),
                )
            }),
        );
        let position = GitPositionView {
            batch_id: plan.batch_id.clone(),
            commit_sha: submission.commit_sha,
            branch: submission.branch,
            accepted_at_ms: context.now_ms,
        };
        let review_url =
            (state == GitSyncState::Pending).then(|| format!("/reviews/{}", plan.batch_id));
        let mut view = GitReviewView {
            blockers: Vec::new(),
            can_decide: false,
            review: GitReviewSummary {
                project_id: self.scope.project_id.clone(),
                position: position.clone(),
                state,
                revision: 1,
                policy_revision: plan.policy_revision,
                target: submission.target.clone(),
                submitted_by: context.actor,
                item_count: plan.items.len().try_into().unwrap(),
                decided_by: None,
                terminal_at_ms: None,
                disposition_reason: None,
                supersede_cause: None,
                review_url,
            },
            items: plan
                .items
                .iter()
                .map(|item| GitReviewItemSummary {
                    item_id: item.item_id.clone(),
                    slug: item.slug.clone(),
                    path: item.path.clone(),
                    action: item.action,
                    warnings: item
                        .publication
                        .as_ref()
                        .map_or_else(Vec::new, |p| p.warnings.clone()),
                    runbook_id: (item.action != GitSyncAction::Create)
                        .then(|| item.runbook_id.clone()),
                    runbook_version: None,
                    runbook_version_id: None,
                })
                .collect(),
            bodies_expired: false,
        };
        if state == GitSyncState::Published {
            self.promote(&plan, &position, &submission.target, &mut view)
                .await;
        }
        let mut rows = self.rows.borrow_mut();
        rows.observations.extend(submission.merge_observations);
        rows.accepted = Some(position);
        if submission.target.is_some() {
            rows.target = submission.target;
        }
        if let Some(previous) = rows.pending.take() {
            let previous = &mut rows.batches.get_mut(&previous).unwrap().review.review;
            previous.state = GitSyncState::Superseded;
            previous.revision += 1;
            previous.supersede_cause = Some(GitSupersedeCause::NewSubmission);
        }
        if state == GitSyncState::Pending {
            rows.pending = Some(plan.batch_id.clone());
        }
        let answer = sync_answer(&view);
        rows.batches
            .insert(plan.batch_id.clone(), Batch { review: view, plan });
        Ok(answer)
    }
}

fn sync_answer(view: &GitReviewView) -> StoredResponse {
    let summary = &view.review;
    stored(
        SyncView {
            dry_run: false,
            commit_sha: summary.position.commit_sha.clone(),
            branch: summary.position.branch.clone(),
            state: Some(summary.state),
            batch_id: Some(summary.position.batch_id.clone()),
            review_url: summary.review_url.clone(),
            runbooks: view
                .items
                .iter()
                .map(|item| SyncRunbookView {
                    path: item.path.clone(),
                    slug: item.slug.clone(),
                    action: json!(item.action).as_str().unwrap().into(),
                    warnings: item.warnings.clone(),
                    runbook_id: item.runbook_id.clone(),
                    runbook_version: item.runbook_version,
                    runbook_version_id: item.runbook_version_id.clone(),
                })
                .collect(),
        },
        None,
    )
}

fn proposal_answer(proposal: &GitProposalView) -> StoredResponse {
    stored(
        proposal,
        Some(git_proposal_etag(
            &proposal.proposal_id,
            proposal.row_revision,
        )),
    )
}

impl GitSyncStore for Store {
    async fn git_catalog_facts(&self, id: &RunbookId) -> GitResult<GitCatalogFacts> {
        let record = self
            .catalog
            .read_runbook(id)
            .await
            .unwrap()
            .ok_or(GitStoreError::NotFound)?;
        let draft = self.catalog.get_draft(id).await.unwrap().unwrap();
        Ok(GitCatalogFacts {
            runbook_id: id.clone(),
            version_id: self
                .catalog
                .resolve_version(id, None)
                .await
                .ok()
                .map(|v| v.runbook_version_id),
            origin: record.origin,
            archived: record.archived,
            draft_revision: draft.revision.get(),
            draft_digest: git_digest(draft.source.as_bytes()),
            last_import: self
                .rows
                .borrow()
                .imports
                .get(id)
                .map(|(anchor, _)| anchor.clone()),
        })
    }

    async fn git_import_source(&self, anchor: &GitImportAnchor) -> GitResult<String> {
        self.rows
            .borrow()
            .imports
            .values()
            .find(|(candidate, _)| candidate == anchor)
            .map(|(_, source)| source.clone())
            .ok_or(GitStoreError::NotFound)
    }

    async fn git_status(&self, _: &GitStatusQuery) -> GitResult<GitStatusView> {
        let rows = self.rows.borrow();
        Ok(GitStatusView {
            last_accepted: rows.accepted.clone(),
            last_published: rows.published.clone(),
            target: rows.target.clone(),
            pending_review: rows
                .pending
                .as_ref()
                .map(|id| rows.batches[id].review.review.clone()),
            active_proposals: items(
                rows.proposals
                    .values()
                    .map(|w| w.proposal.clone())
                    .collect(),
            ),
            detached_runbooks: items(
                rows.detach_audit
                    .iter()
                    .map(|(id, _)| GitDetachedRunbookView {
                        runbook_id: id.clone(),
                        slug: rows.records[id].clone(),
                        last_import: rows.imports.get(id).map(|(anchor, _)| anchor.clone()),
                        archived: false,
                    })
                    .collect(),
            ),
        })
    }

    async fn git_reviews(&self, page: &GitPage) -> GitResult<DirectoryPage<GitReviewSummary>> {
        Ok(items(
            self.rows
                .borrow()
                .batches
                .values()
                .rev()
                .filter(|batch| batch.review.review.review_url.is_some())
                .take(page.limit.get() as usize)
                .map(|batch| batch.review.review.clone())
                .collect(),
        ))
    }

    async fn git_review(&self, id: &GitBatchId) -> GitResult<GitReviewView> {
        self.rows
            .borrow()
            .batches
            .get(id)
            .filter(|batch| batch.review.review.review_url.is_some())
            .map(|batch| batch.review.clone())
            .ok_or(GitStoreError::NotFound)
    }

    async fn git_review_item(&self, id: &GitBatchId, slug: &str) -> GitResult<GitReviewItemView> {
        let rows = self.rows.borrow();
        let batch = rows.batches.get(id).ok_or(GitStoreError::NotFound)?;
        let at = batch
            .plan
            .items
            .iter()
            .position(|item| item.slug == slug)
            .ok_or(GitStoreError::NotFound)?;
        let item = &batch.plan.items[at];
        Ok(GitReviewItemView {
            item: batch.review.items[at].clone(),
            baseline_source: item.baseline_source.clone(),
            proposed_source: item.publication.as_ref().map(|p| p.source.clone()),
            unified_diff: "fixture diff".into(),
        })
    }

    async fn git_proposal(&self, rb: &RunbookId, id: &GitProposalId) -> GitResult<GitProposalWork> {
        self.rows
            .borrow()
            .proposals
            .get(id)
            .filter(|p| &p.proposal.runbook_id == rb)
            .cloned()
            .ok_or(GitStoreError::NotFound)
    }

    async fn git_proposals(
        &self,
        target: &GitTarget,
        page: &GitPage,
    ) -> GitResult<DirectoryPage<GitProposalWork>> {
        let rows = self.rows.borrow();
        if rows.target.as_ref() != Some(target) {
            return Err(GitStoreError::Conflict(git_error::TARGET_CONFLICT));
        }
        Ok(items(
            rows.proposals
                .values()
                .take(page.limit.get() as usize)
                .cloned()
                .collect(),
        ))
    }

    async fn commit_git(
        &self,
        context: GitMutationContext,
        replay: RequestReplay,
        command: GitProjectCommand,
    ) -> GitResult<GitCommitResult> {
        assert_eq!(context.directory_revision, 1);
        let key = (replay.principal, replay.operation, replay.key);
        if let Some((payload, batch_id, answer)) = self.rows.borrow().replays.get(&key) {
            if *payload != replay.payload {
                return Err(GitStoreError::IdempotencyKeyReused);
            }
            return Ok(GitCommitResult::Committed(match batch_id {
                Some(id) => sync_answer(&self.rows.borrow().batches[id].review),
                None => answer.clone(),
            }));
        }
        let (answer, batch_id) = match command {
            GitProjectCommand::ProbeReplay | GitProjectCommand::Submit { plan: None, .. } => {
                return Ok(GitCommitResult::PlanRequired);
            }
            GitProjectCommand::Submit {
                submission,
                plan: Some(plan),
            } => {
                let id = plan.batch_id.clone();
                (self.submit(context, submission, *plan).await?, Some(id))
            }
            GitProjectCommand::Decide {
                batch_id,
                expected_revision,
                approver,
                decision,
            } => {
                assert_eq!(context.actor.id, approver.as_str());
                let (mut view, plan) = {
                    let rows = self.rows.borrow();
                    let batch = rows.batches.get(&batch_id).ok_or(GitStoreError::NotFound)?;
                    (batch.review.clone(), batch.plan.clone())
                };
                if view.review.revision != expected_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                if view.review.state != GitSyncState::Pending {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                if decision.decision == GitReviewDecision::Approve {
                    let position = view.review.position.clone();
                    let target = view.review.target.clone();
                    self.promote(&plan, &position, &target, &mut view).await;
                    view.review.state = GitSyncState::Published;
                } else {
                    view.review.state = GitSyncState::Rejected;
                    view.review.disposition_reason = decision.reason;
                }
                view.review.decided_by = Some(approver);
                view.review.revision += 1;
                let etag = git_review_etag(&batch_id, view.review.revision);
                let answer = stored(&view.review, Some(etag));
                let mut rows = self.rows.borrow_mut();
                rows.pending = None;
                rows.batches.get_mut(&batch_id).unwrap().review = view;
                (answer, None)
            }
            GitProjectCommand::Detach { runbook_id } => {
                self.catalog.detach_git(&runbook_id).await.unwrap();
                self.rows
                    .borrow_mut()
                    .detach_audit
                    .push((runbook_id.clone(), context.actor));
                (
                    stored(
                        DetachView {
                            runbook_id,
                            origin: "ui".into(),
                        },
                        None,
                    ),
                    None,
                )
            }
            GitProjectCommand::Propose(write) => {
                let mut rows = self.rows.borrow_mut();
                let id = write.proposal_id;
                let mut view = if let Some(current) = rows.proposals.get(&id) {
                    if Some(current.proposal.row_revision) != write.expected_row_revision {
                        return Err(GitStoreError::PreconditionFailed);
                    }
                    let mut view = current.proposal.clone();
                    view.row_revision += 1;
                    view.revision += 1;
                    view
                } else {
                    GitProposalView {
                        proposal_id: id.clone(),
                        runbook_id: write.runbook.runbook_id.clone(),
                        slug: rows.records[&write.runbook.runbook_id].clone(),
                        state: GitProposalState::Open,
                        revision: 1,
                        row_revision: 1,
                        target: write.target,
                        base_version_id: write.base_version_id,
                        git_base: write.git_base,
                        source_digest: String::new(),
                        author: context.actor,
                        summary: String::new(),
                        delivery_due: true,
                        delivery_intent: None,
                        receipt: None,
                        merge_sha: None,
                        delivery_error: None,
                        created_at_ms: context.now_ms,
                        updated_at_ms: context.now_ms,
                        terminal_at_ms: None,
                    }
                };
                view.source_digest = git_digest(write.source.as_bytes());
                view.summary = write.summary;
                let answer = proposal_answer(&view);
                rows.proposals.insert(
                    id,
                    GitProposalWork {
                        proposal: view,
                        source: write.source,
                        dependencies: write.dependencies,
                    },
                );
                (answer, None)
            }
            GitProjectCommand::Report {
                proposal_id,
                expected_row_revision,
                request,
            } => {
                let mut rows = self.rows.borrow_mut();
                let proposal = &mut rows
                    .proposals
                    .get_mut(&proposal_id)
                    .ok_or(GitStoreError::NotFound)?
                    .proposal;
                if proposal.row_revision != expected_row_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                if proposal.revision != request.revision || proposal.target != request.target {
                    return Err(GitStoreError::Conflict(git_error::DELIVERY_CONFLICT));
                }
                match request.report {
                    GitProposalReport::Intent { delivery } => {
                        proposal.delivery_intent = Some(delivery)
                    }
                    GitProposalReport::Delivered { receipt } => {
                        proposal.state = GitProposalState::PrOpened;
                        proposal.receipt = Some(receipt);
                        proposal.delivery_due = false;
                    }
                    GitProposalReport::Closed { .. } => proposal.state = GitProposalState::Closed,
                    GitProposalReport::Failed { message } => {
                        proposal.delivery_error = Some(message)
                    }
                }
                proposal.row_revision += 1;
                (proposal_answer(proposal), None)
            }
            GitProjectCommand::CancelProposal {
                runbook_id,
                proposal_id,
                expected_row_revision,
            } => {
                let mut rows = self.rows.borrow_mut();
                let proposal = &mut rows
                    .proposals
                    .get_mut(&proposal_id)
                    .filter(|work| work.proposal.runbook_id == runbook_id)
                    .ok_or(GitStoreError::NotFound)?
                    .proposal;
                if proposal.row_revision != expected_row_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                if proposal.receipt.is_some() || proposal.state != GitProposalState::Open {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                proposal.state = GitProposalState::Closed;
                proposal.row_revision += 1;
                (proposal_answer(proposal), None)
            }
        };
        self.rows
            .borrow_mut()
            .replays
            .insert(key, (replay.payload, batch_id, answer.clone()));
        Ok(GitCommitResult::Committed(answer))
    }
}
