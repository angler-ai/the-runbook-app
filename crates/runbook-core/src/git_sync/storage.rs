//! Storage-facing lifecycle rules. The caller loads a scoped snapshot and
//! applies its changes with the catalog effects in one guarded transaction.
use super::*;
use crate::catalog::RunbookRecord;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Batch {
    pub batch_id: GitBatchId,
    pub state: GitSyncState,
    pub revision: u64,
    pub policy_revision: u64,
    pub acceptance_order: u64,
    pub target: Option<GitTarget>,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
    pub position_key: Option<String>,
    pub manifest_digest: String,
    pub retry_of: Option<GitBatchId>,
    pub manifest_ref: Option<GitManifest>,
    pub baseline_ref: Option<GitCatalogBaseline>,
    pub item_count: u32,
    pub submitted_by_kind: String,
    pub submitted_by: String,
    pub accepted_at_ms: i64,
    pub decided_by: Option<UserId>,
    pub disposition_reason: Option<String>,
    pub supersede_cause: Option<GitSupersedeCause>,
    pub terminal_at_ms: Option<i64>,
    pub bodies_expire_at_ms: Option<i64>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Item {
    pub batch_id: GitBatchId,
    pub item_id: GitItemId,
    pub slug: String,
    pub path: Option<String>,
    pub target_path: Option<String>,
    pub action: GitSyncAction,
    pub raw_digest: Option<String>,
    pub baseline_raw_digest: Option<String>,
    pub semantic_hash: Option<[u8; 32]>,
    pub snapshot_digest: Option<[u8; 32]>,
    pub snapshot_size: Option<u64>,
    pub source_ref: Option<String>,
    pub baseline_source_ref: Option<String>,
    pub pins: Option<crate::publish::SelectedPins>,
    pub diagnostics: Vec<Diagnostic>,
    pub expected_catalog: Option<GitCatalogFacts>,
    pub planned_runbook_id: RunbookId,
    pub planned_version_id: Option<VersionId>,
    pub published_version_id: Option<VersionId>,
    pub published_version_number: Option<u32>,
}

impl Item {
    pub fn new(
        batch: &Batch,
        item: &GitPlannedItem,
        source: Option<String>,
        baseline: Option<String>,
    ) -> Self {
        let prepared = item.publication.as_deref();
        Self {
            batch_id: batch.batch_id.clone(),
            item_id: item.item_id.clone(),
            slug: item.slug.clone(),
            path: item.path.clone(),
            target_path: batch.target.as_ref().and(item.path.clone()),
            action: item.action,
            raw_digest: prepared.map(|p| git_digest(p.source.as_bytes())),
            baseline_raw_digest: item
                .baseline_source
                .as_ref()
                .map(|s| git_digest(s.as_bytes())),
            semantic_hash: prepared.map(|p| p.semantic_hash),
            snapshot_digest: prepared.map(|p| p.snapshot_digest),
            snapshot_size: prepared.map(|p| p.snapshot_size),
            source_ref: source,
            baseline_source_ref: baseline,
            pins: prepared.map(|p| p.pins.clone()),
            diagnostics: prepared.map_or_else(Vec::new, |p| p.warnings.clone()),
            expected_catalog: batch
                .baseline_ref
                .as_ref()
                .and_then(|b| b.slugs.get(&item.slug))
                .cloned()
                .flatten(),
            planned_runbook_id: item.runbook_id.clone(),
            planned_version_id: prepared.map(|p| p.version_id.clone()),
            published_version_id: None,
            published_version_number: None,
        }
    }

    pub fn summary(&self, state: GitSyncState) -> GitReviewItemSummary {
        GitReviewItemSummary {
            item_id: self.item_id.clone(),
            slug: self.slug.clone(),
            path: self.path.clone(),
            action: self.action,
            warnings: self.diagnostics.clone(),
            runbook_id: (self.action != GitSyncAction::Create || state == GitSyncState::Published)
                .then(|| self.planned_runbook_id.clone()),
            runbook_version: self.published_version_number,
            runbook_version_id: self.published_version_id.clone(),
        }
    }

    pub fn detail(
        &self,
        state: GitSyncState,
        baseline: Option<String>,
        source: Option<String>,
    ) -> GitReviewItemView {
        let unified_diff = unified_diff(
            self.path.as_deref().unwrap_or(&self.slug),
            baseline.as_deref(),
            source.as_deref(),
        );
        GitReviewItemView {
            item: self.summary(state),
            baseline_source: baseline,
            proposed_source: source,
            unified_diff,
        }
    }

    pub fn prepared(&self, source: String) -> GitResult<PreparedPublication> {
        let corrupt = GitStoreError::Unavailable;
        if self.raw_digest.as_deref() != Some(&git_digest(source.as_bytes())) {
            return Err(corrupt);
        }
        Ok(PreparedPublication {
            function_policy_revision: None,
            function_review: None,
            publication: None,
            expected_base: None,
            version_id: self.planned_version_id.clone().ok_or(corrupt)?,
            semantic_hash: self.semantic_hash.ok_or(corrupt)?,
            snapshot_digest: self.snapshot_digest.ok_or(corrupt)?,
            snapshot_size: self.snapshot_size.ok_or(corrupt)?,
            source,
            snapshot: Vec::new(),
            pins: self.pins.clone().ok_or(corrupt)?,
            warnings: self.diagnostics.clone(),
        })
    }

    pub fn anchor(&self, batch: &Batch) -> GitResult<GitImportAnchor> {
        Ok(GitImportAnchor {
            target: batch.target.clone(),
            path: self.path.clone().ok_or(GitStoreError::Unavailable)?,
            commit_sha: batch.commit_sha.clone(),
            branch: batch.branch.clone(),
            source_digest: self.raw_digest.clone().ok_or(GitStoreError::Unavailable)?,
        })
    }
}

impl Batch {
    pub fn position(&self) -> GitPositionView {
        GitPositionView {
            batch_id: self.batch_id.clone(),
            commit_sha: self.commit_sha.clone(),
            branch: self.branch.clone(),
            accepted_at_ms: self.accepted_at_ms,
        }
    }

    pub fn summary(&self, project: &ProjectId) -> GitReviewSummary {
        GitReviewSummary {
            project_id: project.clone(),
            position: self.position(),
            state: self.state,
            revision: self.revision,
            policy_revision: self.policy_revision,
            target: self.target.clone(),
            submitted_by: GitActor {
                kind: self.submitted_by_kind.clone(),
                id: self.submitted_by.clone(),
            },
            item_count: self.item_count,
            decided_by: self.decided_by.clone(),
            terminal_at_ms: self.terminal_at_ms,
            disposition_reason: self.disposition_reason.clone(),
            supersede_cause: self.supersede_cause,
            review_url: self.review_url(project),
        }
    }

    fn review_url(&self, project: &ProjectId) -> Option<String> {
        (self.state != GitSyncState::Unchanged
            && (self.revision > 1 || self.state == GitSyncState::Pending))
            .then(|| format!("/p/{project}/git/reviews/{}", self.batch_id))
    }

    pub fn view(&self, project: &ProjectId, items: &[Item]) -> GitReviewView {
        GitReviewView {
            blockers: Vec::new(),
            can_decide: false,
            review: self.summary(project),
            items: items.iter().map(|item| item.summary(self.state)).collect(),
            bodies_expired: self.baseline_ref.is_none(),
        }
    }

    pub fn response(&self, project: &ProjectId, items: &[Item]) -> StoredResponse {
        response(
            200,
            SyncView {
                dry_run: false,
                commit_sha: self.commit_sha.clone(),
                branch: self.branch.clone(),
                runbooks: items
                    .iter()
                    .map(|item| {
                        let summary = item.summary(self.state);
                        SyncRunbookView {
                            warnings: summary.warnings,
                            path: summary.path,
                            slug: summary.slug,
                            runbook_id: summary.runbook_id,
                            action: label(&summary.action),
                            runbook_version: summary.runbook_version,
                            runbook_version_id: summary.runbook_version_id,
                        }
                    })
                    .collect(),
                state: Some(self.state),
                batch_id: Some(self.batch_id.clone()),
                review_url: self.review_url(project),
            },
            None,
        )
    }

    fn finish(&mut self, now: i64) {
        self.terminal_at_ms = Some(now);
        self.bodies_expire_at_ms = Some(now.saturating_add(GIT_TERMINAL_BODY_RETENTION_MS));
    }

    pub fn supersede(&mut self, cause: GitSupersedeCause, now: i64) {
        self.revision += 1;
        self.state = GitSyncState::Superseded;
        self.supersede_cause = Some(cause);
        self.disposition_reason = Some(label(&cause));
        self.finish(now);
    }

    pub fn decide(
        &mut self,
        context: &GitMutationContext,
        approver: UserId,
        decision: &GitReviewDecisionRequest,
    ) -> GitResult<()> {
        let reason = validate_review_decision(decision)?;
        self.revision += 1;
        self.decided_by = Some(approver);
        self.disposition_reason = reason.map(str::to_owned);
        self.state = match decision.decision {
            GitReviewDecision::Approve => GitSyncState::Published,
            GitReviewDecision::Reject => GitSyncState::Rejected,
        };
        self.finish(context.now_ms);
        Ok(())
    }
}

pub fn label(value: &impl Serialize) -> String {
    serde_json::to_value(value)
        .expect("Git enum serializes")
        .as_str()
        .expect("Git enum label")
        .to_owned()
}

pub fn response(status: u16, body: impl Serialize, etag: Option<String>) -> StoredResponse {
    StoredResponse {
        status,
        body: serde_json::to_value(body).expect("Git response serializes"),
        etag,
    }
}

/// Compare the declarations captured in the compiled snapshot and resolve
/// exactly the skill references that compilation pinned.
pub struct ReviewDependencies {
    variables: runbook_spec::DataSchema,
    skills: Vec<runbook_spec::authoring::LatestSkill>,
}

impl ReviewDependencies {
    pub fn new(
        variables: ProjectVariables,
        skills: Vec<crate::catalog::SkillVersion>,
    ) -> GitResult<Self> {
        let variables = runbook_spec::parse_declarations(&serde_json::Value::Object(
            variables.declarations.into_iter().collect(),
        ))
        .map_err(|_| GitStoreError::Unavailable)?;
        let skills = skills
            .into_iter()
            .map(|skill| runbook_spec::authoring::LatestSkill {
                name: skill.name,
                reference: skill.provenance.reference,
                hash: skill.hash,
            })
            .collect();
        Ok(Self { variables, skills })
    }

    pub fn matches(&self, snapshot: &[u8]) -> GitResult<bool> {
        let compiled = runbook_spec::restore(snapshot).map_err(|_| GitStoreError::Unavailable)?;
        Ok(compiled.project_variables() == &self.variables
            && compiled.skill_hashes().iter().all(|(reference, hash)| {
                let target = compiled.ir().skills.get(reference).unwrap_or(reference);
                runbook_spec::authoring::resolve_skill_reference(&self.skills, target)
                    == Some(*hash)
            }))
    }

    pub fn skill_fence(&self) -> impl Serialize + '_ {
        self.skills
            .iter()
            .map(|s| (&s.name, crate::authoring::hex(&s.hash), &s.reference))
            .collect::<Vec<_>>()
    }
}

pub fn baseline_matches(baseline: &GitCatalogBaseline, catalog: &Catalog) -> bool {
    baseline
        .slugs
        .iter()
        .all(|(slug, expected)| catalog.get(slug).map(|row| &row.facts) == expected.as_ref())
        && baseline.prune_set.as_ref().is_none_or(|expected| {
            catalog
                .iter()
                .filter(|(_, row)| row.facts.origin == RunbookOrigin::Git && !row.facts.archived)
                .map(|(slug, row)| (slug.clone(), row.facts.runbook_id.clone()))
                .collect::<BTreeMap<_, _>>()
                == *expected
        })
}

pub fn validate_plan(submission: &GitSubmission, plan: &GitPushPlan) -> GitResult<()> {
    validate_intake_size(
        plan.items.len(),
        0,
        plan.items
            .iter()
            .filter_map(|item| item.publication.as_ref().map(|p| p.source.len())),
    )?;
    let mut files = Vec::new();
    let mut slugs = BTreeSet::new();
    let invalid = GitStoreError::Invalid(git_error::MANIFEST_CONFLICT);
    if submission.manifest.prune != plan.baseline.prune_set.is_some() {
        return Err(invalid);
    }
    for item in &plan.items {
        if !slugs.insert(&item.slug) {
            return Err(invalid);
        }
        let expected = plan.baseline.slugs.get(&item.slug).ok_or(invalid)?;
        if expected
            .as_ref()
            .is_some_and(|facts| facts.runbook_id != item.runbook_id)
            || expected.is_none() != (item.action == GitSyncAction::Create)
        {
            return Err(invalid);
        }
        match (&item.publication, &item.path, item.action) {
            (Some(p), Some(path), action) if action != GitSyncAction::Archive => {
                files.push(SyncFile {
                    path: path.clone(),
                    source: p.source.clone(),
                });
            }
            (None, None, GitSyncAction::Archive)
                if plan
                    .baseline
                    .prune_set
                    .as_ref()
                    .is_some_and(|set| set.get(&item.slug) == Some(&item.runbook_id)) => {}
            _ => return Err(invalid),
        }
    }
    if let Some(prune_set) = &plan.baseline.prune_set
        && prune_set.keys().any(|slug| !slugs.contains(slug))
    {
        return Err(invalid);
    }
    let received = GitManifest::from_request(&SyncRequest {
        files,
        prune: submission.manifest.prune,
        dry_run: false,
        commit_sha: submission.commit_sha.clone(),
        branch: submission.branch.clone(),
        target: submission.target.clone(),
        retry_batch_id: None,
        merge_observations: vec![],
    })?;
    if received.files != submission.manifest.files || received.prune != submission.manifest.prune {
        return Err(invalid);
    }
    Ok(())
}

#[derive(Clone, Debug)]
pub struct CatalogRow {
    pub record: RunbookRecord,
    pub facts: GitCatalogFacts,
    pub detached: bool,
}
pub type Catalog = BTreeMap<String, CatalogRow>;

pub fn stale(
    batch: &Batch,
    policy: GitPublishPolicyView,
    catalog: &Catalog,
) -> Option<GitSupersedeCause> {
    if batch.state != GitSyncState::Pending {
        None
    } else if batch.policy_revision != policy.revision {
        Some(GitSupersedeCause::PolicyChanged)
    } else if batch
        .baseline_ref
        .as_ref()
        .is_none_or(|b| !baseline_matches(b, catalog))
    {
        Some(GitSupersedeCause::CatalogChanged)
    } else {
        None
    }
}

pub fn new_batch(
    submission: &GitSubmission,
    plan: &GitPushPlan,
    context: &GitMutationContext,
    policy: GitPublishPolicyView,
    order: u64,
) -> Batch {
    let state = if plan.items.iter().any(|item| {
        item.publication
            .as_ref()
            .is_some_and(|p| p.function_policy_revision.is_some())
    }) {
        GitSyncState::Pending
    } else {
        initial_sync_state(
            policy.mode,
            plan.items.iter().map(|item| {
                (
                    item.action,
                    item.publication
                        .as_ref()
                        .is_some_and(|p| item.baseline_source.as_ref() == Some(&p.source)),
                )
            }),
        )
    };
    let mut batch = Batch {
        batch_id: plan.batch_id.clone(),
        state,
        revision: 1,
        policy_revision: policy.revision,
        acceptance_order: order,
        target: submission.target.clone(),
        commit_sha: submission.commit_sha.clone(),
        branch: submission
            .branch
            .clone()
            .or_else(|| submission.target.as_ref().map(|t| t.branch.clone())),
        position_key: submission.position_key(),
        manifest_digest: submission.manifest.digest(),
        retry_of: submission.retry_batch_id.clone(),
        manifest_ref: Some(submission.manifest.clone()),
        baseline_ref: Some(plan.baseline.clone()),
        item_count: plan.items.len() as u32,
        submitted_by_kind: context.actor.kind.clone(),
        submitted_by: context.actor.id.clone(),
        accepted_at_ms: context.now_ms,
        decided_by: None,
        disposition_reason: None,
        supersede_cause: None,
        terminal_at_ms: None,
        bodies_expire_at_ms: None,
    };
    if state != GitSyncState::Pending {
        batch.finish(context.now_ms);
    }
    batch
}

/// An exact diff with one contiguous changed range. The line terminator
/// markers preserve missing final newlines, including in empty files.
fn unified_diff(path: &str, old: Option<&str>, new: Option<&str>) -> String {
    let old_lines: Vec<_> = old.unwrap_or_default().split_inclusive('\n').collect();
    let new_lines: Vec<_> = new.unwrap_or_default().split_inclusive('\n').collect();
    if old_lines == new_lines {
        return String::new();
    }
    let prefix = old_lines
        .iter()
        .zip(&new_lines)
        .take_while(|(a, b)| a == b)
        .count();
    let suffix = old_lines[prefix..]
        .iter()
        .rev()
        .zip(new_lines[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let removed = &old_lines[prefix..old_lines.len() - suffix];
    let added = &new_lines[prefix..new_lines.len() - suffix];
    let old_file = old.map_or_else(|| "/dev/null".into(), |_| format!("a/{path}"));
    let new_file = new.map_or_else(|| "/dev/null".into(), |_| format!("b/{path}"));
    let mut diff = format!(
        "--- {old_file}\n+++ {new_file}\n@@ -{},{} +{},{} @@\n",
        prefix + usize::from(!removed.is_empty()),
        removed.len(),
        prefix + usize::from(!added.is_empty()),
        added.len()
    );
    for (lines, marker) in [(removed, '-'), (added, '+')] {
        for line in lines {
            diff.push(marker);
            diff.push_str(line);
            if !line.ends_with('\n') {
                diff.push_str("\n\\ No newline at end of file\n");
            }
        }
    }
    diff
}

/// Private immutable revision body. Legacy rows contain the YAML directly.
#[derive(Debug, Serialize, Deserialize)]
pub struct ProposalBody {
    pub source: String,
    pub dependencies: Vec<GitProposalDependency>,
}

impl ProposalBody {
    pub fn encode(self) -> GitResult<String> {
        if self.dependencies.is_empty() {
            return Ok(self.source);
        }
        serde_json::to_string(&self).map_err(|_| GitStoreError::Unavailable)
    }

    pub fn decode(body: String, source_digest: &str) -> GitResult<Self> {
        if git_digest(body.as_bytes()) == source_digest {
            return Ok(Self {
                source: body,
                dependencies: Vec::new(),
            });
        }
        let parsed: Self = serde_json::from_str(&body).map_err(|_| GitStoreError::Unavailable)?;
        if git_digest(parsed.source.as_bytes()) != source_digest {
            return Err(GitStoreError::Unavailable);
        }
        Ok(parsed)
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Proposal {
    pub proposal_id: GitProposalId,
    pub runbook_id: RunbookId,
    pub state: GitProposalState,
    pub revision: u64,
    pub row_revision: u64,
    pub target: GitTarget,
    pub base_version_id: Option<VersionId>,
    pub git_base: Option<GitImportAnchor>,
    pub source_ref: Option<String>,
    pub source_digest: String,
    pub author_kind: String,
    pub author_id: String,
    pub summary: String,
    pub delivery_intent_revision: Option<u64>,
    pub delivery_intent_digest: Option<String>,
    pub delivered_revision: Option<u64>,
    pub delivered_digest: Option<String>,
    pub head_sha: Option<String>,
    pub pr_id: Option<String>,
    pub pr_url: Option<String>,
    pub merge_sha: Option<String>,
    pub delivery_error: Option<String>,
    pub created_at_ms: i64,
    pub updated_at_ms: i64,
    pub terminal_at_ms: Option<i64>,
    pub bodies_expire_at_ms: Option<i64>,
}

impl Proposal {
    pub fn active(&self) -> bool {
        self.terminal_at_ms.is_none()
    }

    pub fn receipt(&self) -> Option<GitDeliveryReceipt> {
        Some(GitDeliveryReceipt {
            delivered: GitDeliveryRevision {
                revision: self.delivered_revision?,
                source_digest: self.delivered_digest.clone()?,
            },
            head_sha: self.head_sha.clone()?,
            pull_request: GitPullRequest {
                id: self.pr_id.clone()?,
                url: self.pr_url.clone()?,
            },
        })
    }

    pub fn view(&self, slug: &str) -> GitProposalView {
        GitProposalView {
            proposal_id: self.proposal_id.clone(),
            runbook_id: self.runbook_id.clone(),
            slug: slug.into(),
            state: self.state,
            revision: self.revision,
            row_revision: self.row_revision,
            target: self.target.clone(),
            base_version_id: self.base_version_id.clone(),
            git_base: self.git_base.clone(),
            source_digest: self.source_digest.clone(),
            author: GitActor {
                kind: self.author_kind.clone(),
                id: self.author_id.clone(),
            },
            summary: self.summary.clone(),
            delivery_due: self.active() && self.delivered_revision != Some(self.revision),
            delivery_intent: self
                .delivery_intent_revision
                .zip(self.delivery_intent_digest.clone())
                .map(|(revision, source_digest)| GitDeliveryRevision {
                    revision,
                    source_digest,
                }),
            receipt: self.receipt(),
            merge_sha: self.merge_sha.clone(),
            delivery_error: self.delivery_error.clone(),
            created_at_ms: self.created_at_ms,
            updated_at_ms: self.updated_at_ms,
            terminal_at_ms: self.terminal_at_ms,
        }
    }

    fn response(&self, slug: &str, status: u16) -> StoredResponse {
        response(
            status,
            self.view(slug),
            Some(git_proposal_etag(&self.proposal_id, self.row_revision)),
        )
    }

    fn terminal(&mut self, state: GitProposalState, now: i64) {
        self.state = state;
        self.row_revision += 1;
        self.updated_at_ms = now;
        self.terminal_at_ms = Some(now);
        self.bodies_expire_at_ms = Some(now.saturating_add(GIT_TERMINAL_BODY_RETENTION_MS));
    }

    fn apply_receipt(&mut self, receipt: GitDeliveryReceipt) {
        self.delivered_revision = Some(receipt.delivered.revision);
        self.delivered_digest = Some(receipt.delivered.source_digest);
        self.head_sha = Some(receipt.head_sha);
        self.pr_id = Some(receipt.pull_request.id);
        self.pr_url = Some(receipt.pull_request.url);
        self.delivery_error = None;
    }
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub enum Receipt {
    Push(GitBatchId),
    Response(StoredResponse),
}

#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct Audit {
    pub action: &'static str,
    pub batch_id: Option<GitBatchId>,
    pub proposal_id: Option<GitProposalId>,
    pub runbook_id: Option<RunbookId>,
    pub commit_sha: Option<String>,
    pub branch: Option<String>,
    pub disposition: Option<String>,
    pub reason: Option<String>,
    pub details: Option<serde_json::Value>,
}

impl Audit {
    pub fn new(action: &'static str) -> Self {
        Self {
            action,
            batch_id: None,
            proposal_id: None,
            runbook_id: None,
            commit_sha: None,
            branch: None,
            disposition: None,
            reason: None,
            details: None,
        }
    }
    fn batch(action: &'static str, batch: &Batch) -> Self {
        Self {
            batch_id: Some(batch.batch_id.clone()),
            commit_sha: batch.commit_sha.clone(),
            branch: batch.branch.clone(),
            disposition: Some(label(&batch.state)),
            reason: batch.disposition_reason.clone(),
            ..Self::new(action)
        }
    }
    fn proposal(action: &'static str, p: &Proposal) -> Self {
        Self {
            proposal_id: Some(p.proposal_id.clone()),
            runbook_id: Some(p.runbook_id.clone()),
            disposition: Some(label(&p.state)),
            ..Self::new(action)
        }
    }
}

pub type IntentMap = BTreeMap<(GitProposalId, u64), String>;

#[derive(Default)]
pub struct Project {
    pub batches: BTreeMap<GitBatchId, Batch>,
    pub proposals: BTreeMap<GitProposalId, Proposal>,
    pub intents: IntentMap,
    pub catalog: Catalog,
    pub policy: GitPublishPolicyView,
}

#[derive(Default)]
pub struct Mutation {
    pub batches: Vec<Batch>,
    pub proposals: Vec<Proposal>,
    pub audit: Vec<Audit>,
    pub effect: Effect,
    pub receipt: Option<Receipt>,
    /// A stale decision can commit a supersession before returning a conflict.
    pub conflict: Option<GitStoreError>,
}

impl Mutation {
    pub fn stale_decision(batch: &Batch, cause: GitSupersedeCause, now: i64) -> Self {
        let mut batch = batch.clone();
        batch.supersede(cause, now);
        Self {
            audit: vec![Audit::batch("superseded", &batch)],
            batches: vec![batch],
            conflict: Some(GitStoreError::Conflict(match cause {
                GitSupersedeCause::PolicyChanged => git_error::POLICY_CHANGED,
                _ => git_error::BASE_CHANGED,
            })),
            ..Self::default()
        }
    }
}

#[derive(Default)]
pub enum Effect {
    #[default]
    None,
    Stage(Batch, Box<GitPushPlan>),
    Promote(Batch),
    Detach(RunbookId),
    ProposalSource(GitProposalId, ProposalBody),
}

pub fn payload_digest(replay: &RequestReplay) -> String {
    git_digest(&serde_json::to_vec(&replay.payload).expect("JSON payload serializes"))
}

impl Project {
    pub fn target(&self) -> Option<&GitTarget> {
        self.batches
            .values()
            .filter(|b| b.target.is_some())
            .max_by_key(|b| b.acceptance_order)
            .and_then(|b| b.target.as_ref())
    }

    pub fn pending(&self) -> Option<&Batch> {
        self.batches
            .values()
            .find(|b| b.state == GitSyncState::Pending)
    }

    pub fn slug(&self, id: &RunbookId) -> GitResult<&str> {
        self.row(id).map(|r| r.record.slug.as_str())
    }

    pub fn row(&self, id: &RunbookId) -> GitResult<&CatalogRow> {
        self.catalog
            .values()
            .find(|r| &r.record.runbook_id == id)
            .ok_or(GitStoreError::NotFound)
    }

    pub fn status(&self, query: &GitStatusQuery, scope: &TenantScope) -> GitResult<GitStatusView> {
        let proposals = self
            .proposals
            .values()
            .rev()
            .filter(|p| p.active())
            .filter_map(|p| {
                self.slug(&p.runbook_id)
                    .ok()
                    .map(|slug| (p.proposal_id.to_string(), p.view(slug)))
            });
        let mut detached = self
            .catalog
            .values()
            .filter(|row| row.detached && row.facts.origin == RunbookOrigin::Ui)
            .map(|row| {
                let id = row.facts.runbook_id.clone();
                (
                    id.to_string(),
                    GitDetachedRunbookView {
                        runbook_id: id,
                        slug: row.record.slug.clone(),
                        last_import: row.facts.last_import.clone(),
                        archived: row.facts.archived,
                    },
                )
            })
            .collect::<Vec<_>>();
        detached.sort_unstable_by(|a, b| b.0.cmp(&a.0));
        Ok(GitStatusView {
            last_accepted: self
                .batches
                .values()
                .max_by_key(|b| b.acceptance_order)
                .map(Batch::position),
            last_published: self
                .batches
                .values()
                .filter(|b| b.state == GitSyncState::Published)
                .max_by_key(|b| b.acceptance_order)
                .map(Batch::position),
            target: self.target().cloned(),
            pending_review: self.pending().map(|b| self.summary(b, &scope.project_id)),
            active_proposals: paginate(scope, "status-proposals", &query.proposals, proposals)?,
            detached_runbooks: paginate(scope, "status-detached", &query.detached, detached)?,
        })
    }

    pub fn summary(&self, batch: &Batch, project: &ProjectId) -> GitReviewSummary {
        let mut view = batch.summary(project);
        view.supersede_cause = view
            .supersede_cause
            .or_else(|| stale(batch, self.policy, &self.catalog));
        view
    }

    pub fn reviews(
        &self,
        scope: &TenantScope,
        page: &GitPage,
    ) -> GitResult<DirectoryPage<GitReviewSummary>> {
        let mut batches = self
            .batches
            .values()
            .filter(|b| b.review_url(&scope.project_id).is_some())
            .collect::<Vec<_>>();
        batches.sort_unstable_by_key(|b| std::cmp::Reverse(b.acceptance_order));
        paginate(
            scope,
            "reviews",
            page,
            batches.into_iter().map(|b| {
                (
                    format!("{:020}", b.acceptance_order),
                    self.summary(b, &scope.project_id),
                )
            }),
        )
    }

    pub fn proposals(
        &self,
        scope: &TenantScope,
        target: &GitTarget,
        page: &GitPage,
    ) -> GitResult<DirectoryPage<GitProposalView>> {
        if self.target() != Some(target) {
            return Err(GitStoreError::Conflict(git_error::TARGET_CONFLICT));
        }
        paginate(
            scope,
            &serde_json::to_string(target).expect("target serializes"),
            page,
            self.proposals
                .values()
                .rev()
                .filter(|p| p.active() && &p.target == target)
                .filter_map(|p| {
                    self.row(&p.runbook_id)
                        .ok()
                        .filter(|r| !r.record.archived)
                        .map(|row| (p.proposal_id.to_string(), p.view(&row.record.slug)))
                }),
        )
    }

    fn known_submission(&self, submission: &GitSubmission) -> Option<&Batch> {
        if let Some(position) = submission.position_key() {
            self.batches
                .values()
                .filter(|b| b.position_key.as_ref() == Some(&position))
                .max_by_key(|b| b.acceptance_order)
        } else if let Some(retry) = &submission.retry_batch_id {
            self.batches
                .values()
                .filter(|b| b.retry_of.as_ref() == Some(retry))
                .max_by_key(|b| b.acceptance_order)
                .or_else(|| self.batches.get(retry))
        } else {
            self.pending().filter(|b| {
                b.position_key.is_none()
                    && b.manifest_digest == submission.manifest.digest()
                    && b.target == submission.target
                    && b.branch.as_deref()
                        == submission
                            .branch
                            .as_deref()
                            .or_else(|| submission.target.as_ref().map(|t| t.branch.as_str()))
            })
        }
    }

    /// A pending submission replay is eligible for dependency validation once
    /// its position and manifest match and the catalog/policy checks pass.
    pub fn pending_dependency_check(&self, command: &GitProjectCommand) -> Option<&Batch> {
        let GitProjectCommand::Submit { submission, .. } = command else {
            return None;
        };
        if submission.position_key().is_none() && submission.retry_batch_id.is_none() {
            return None;
        }
        self.known_submission(submission).filter(|b| {
            b.state == GitSyncState::Pending
                && b.manifest_digest == submission.manifest.digest()
                && stale(b, self.policy, &self.catalog).is_none()
        })
    }

    pub fn plan(
        &self,
        context: &GitMutationContext,
        command: GitProjectCommand,
        project: &ProjectId,
        dependencies_changed: bool,
    ) -> GitResult<Mutation> {
        let mut m = Mutation::default();
        let now = context.now_ms;
        match command {
            GitProjectCommand::ProbeReplay => {}
            GitProjectCommand::Submit {
                mut submission,
                plan,
            } => {
                let position = submission.position_key();
                let manifest = submission.manifest.digest();
                let known = self.known_submission(&submission);
                let stale_cause = |b: &Batch| {
                    stale(b, self.policy, &self.catalog).or_else(|| {
                        dependencies_changed.then_some(GitSupersedeCause::CatalogChanged)
                    })
                };
                let automatic_retry = known
                    .filter(|b| {
                        submission.retry_batch_id.is_none()
                            && position.is_some()
                            && !self
                                .batches
                                .values()
                                .any(|newer| newer.acceptance_order > b.acceptance_order)
                    })
                    .and_then(|b| {
                        if retryable_review(b.state, b.supersede_cause) {
                            b.supersede_cause
                        } else {
                            stale_cause(b)
                        }
                    });
                if let Some(b) = known {
                    if b.manifest_digest != manifest {
                        return Err(GitStoreError::Conflict(git_error::MANIFEST_CONFLICT));
                    }
                    if (submission.retry_batch_id.is_none() && automatic_retry.is_none())
                        || b.retry_of.is_some() && b.retry_of == submission.retry_batch_id
                    {
                        self.observe(&submission, b, now, &mut m);
                        m.receipt = Some(Receipt::Push(b.batch_id.clone()));
                        return Ok(m);
                    }
                }
                let retry = if let Some(id) = &submission.retry_batch_id {
                    let b = known
                        .filter(|b| &b.batch_id == id)
                        .ok_or(GitStoreError::Conflict(git_error::STATE_CONFLICT))?;
                    let cause = stale_cause(b);
                    if cause.is_none() && !retryable_review(b.state, b.supersede_cause)
                        || b.commit_sha != submission.commit_sha
                        || b.target != submission.target
                        || b.branch.as_deref()
                            != submission
                                .branch
                                .as_deref()
                                .or_else(|| submission.target.as_ref().map(|t| t.branch.as_str()))
                    {
                        return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                    }
                    cause
                } else {
                    if automatic_retry.is_some() {
                        submission.retry_batch_id = known.map(|b| b.batch_id.clone());
                    }
                    automatic_retry
                };
                let Some(plan) = plan else { return Ok(m) };
                validate_plan(&submission, &plan)?;
                if plan.policy_revision != self.policy.revision {
                    return Err(GitStoreError::Conflict(git_error::POLICY_CHANGED));
                }
                if !baseline_matches(&plan.baseline, &self.catalog) {
                    return Err(GitStoreError::Conflict(git_error::BASE_CHANGED));
                }
                if self.batches.contains_key(&plan.batch_id) {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                if let Some(mut previous) = self.pending().cloned() {
                    let cause = retry
                        .or_else(|| stale(&previous, self.policy, &self.catalog))
                        .unwrap_or(GitSupersedeCause::NewSubmission);
                    previous.supersede(cause, now);
                    m.audit.push(Audit::batch("superseded", &previous));
                    m.batches.push(previous);
                }
                let order = self
                    .batches
                    .values()
                    .map(|b| b.acceptance_order)
                    .max()
                    .unwrap_or(0)
                    + 1;
                let batch = new_batch(&submission, &plan, context, self.policy, order);
                if let Some(target) = &batch.target
                    && self.target() != Some(target)
                {
                    m.audit.push(Audit {
                        details: Some(
                            serde_json::json!({"previous": self.target(), "target": target}),
                        ),
                        ..Audit::batch("target_changed", &batch)
                    });
                    for p in self
                        .proposals
                        .values()
                        .filter(|p| p.active() && &p.target != target)
                    {
                        let mut p = p.clone();
                        p.terminal(GitProposalState::Superseded, now);
                        m.audit.push(Audit::proposal("proposal_superseded", &p));
                        m.proposals.push(p);
                    }
                }
                self.observe(&submission, &batch, now, &mut m);
                m.audit.push(Audit::batch(
                    match batch.state {
                        GitSyncState::Pending => "accepted",
                        GitSyncState::Unchanged => "unchanged",
                        _ => "published",
                    },
                    &batch,
                ));
                m.batches.push(batch.clone());
                m.receipt = Some(Receipt::Push(batch.batch_id.clone()));
                m.effect = Effect::Stage(batch, plan);
            }
            GitProjectCommand::Decide {
                batch_id,
                expected_revision,
                approver,
                decision,
            } => {
                let mut b = self
                    .batches
                    .get(&batch_id)
                    .ok_or(GitStoreError::NotFound)?
                    .clone();
                if b.revision != expected_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                if b.state != GitSyncState::Pending {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                if let Some(cause) = stale(&b, self.policy, &self.catalog) {
                    return Ok(Mutation::stale_decision(&b, cause, now));
                }
                b.decide(context, approver, &decision)?;
                match b.state {
                    GitSyncState::Published => {
                        m.audit.push(Audit::batch("approved", &b));
                        m.audit.push(Audit::batch("published", &b));
                        m.effect = Effect::Promote(b.clone());
                    }
                    _ => m.audit.push(Audit::batch("rejected", &b)),
                }
                m.receipt = Some(Receipt::Response(response(
                    200,
                    b.summary(project),
                    Some(git_review_etag(&batch_id, b.revision)),
                )));
                m.batches.push(b);
            }
            GitProjectCommand::Detach { runbook_id } => {
                let record = &self.row(&runbook_id)?.record;
                if record.archived || record.origin != RunbookOrigin::Git {
                    return Err(GitStoreError::Conflict("runbook.not_git_managed"));
                }
                m.audit.push(Audit {
                    runbook_id: Some(runbook_id.clone()),
                    ..Audit::new("detached")
                });
                m.effect = Effect::Detach(runbook_id);
                let mut record = record.clone();
                record.origin = RunbookOrigin::Ui;
                m.receipt = Some(Receipt::Response(response(
                    200,
                    DetachView {
                        runbook_id: record.runbook_id,
                        origin: "ui".into(),
                    },
                    None,
                )));
            }
            GitProjectCommand::Propose(write) => self.propose(context, *write, &mut m)?,
            GitProjectCommand::Report {
                proposal_id,
                expected_row_revision,
                request,
            } => {
                let mut p = self
                    .proposals
                    .get(&proposal_id)
                    .ok_or(GitStoreError::NotFound)?
                    .clone();
                if p.row_revision != expected_row_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                let row = self.row(&p.runbook_id)?;
                if !p.active()
                    || row.record.archived
                    || self.target() != Some(&request.target)
                    || p.target != request.target
                {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                let conflict = GitStoreError::Conflict(git_error::DELIVERY_CONFLICT);
                let audit = match request.report {
                    GitProposalReport::Intent { delivery } => {
                        if delivery.revision != p.revision
                            || request.revision != p.revision
                            || delivery.source_digest != p.source_digest
                        {
                            return Err(conflict);
                        }
                        p.delivery_intent_revision = Some(delivery.revision);
                        p.delivery_intent_digest = Some(delivery.source_digest.clone());
                        Audit {
                            details: Some(serde_json::json!(delivery)),
                            ..Audit::proposal("delivery_intent", &p)
                        }
                    }
                    GitProposalReport::Delivered { receipt } => {
                        if request.revision != receipt.delivered.revision
                            || !self.valid_receipt(&p, &receipt)
                        {
                            return Err(conflict);
                        }
                        p.apply_receipt(receipt);
                        p.state = GitProposalState::PrOpened;
                        Audit::proposal("delivery_reported", &p)
                    }
                    GitProposalReport::Closed { pull_request } => {
                        if !valid_pr(&p.target, &pull_request)
                            || request.revision != p.revision
                            || p.pr_id.as_ref().is_some_and(|id| id != &pull_request.id)
                        {
                            return Err(conflict);
                        }
                        p.pr_id = Some(pull_request.id);
                        p.pr_url = Some(pull_request.url);
                        p.state = GitProposalState::Closed;
                        p.terminal_at_ms = Some(now);
                        p.bodies_expire_at_ms =
                            Some(now.saturating_add(GIT_TERMINAL_BODY_RETENTION_MS));
                        Audit::proposal("proposal_closed", &p)
                    }
                    GitProposalReport::Failed { message } => {
                        if request.revision != p.revision {
                            return Err(conflict);
                        }
                        p.delivery_error = Some(
                            message
                                .chars()
                                .filter(|c| !c.is_control())
                                .take(500)
                                .collect(),
                        );
                        Audit::proposal("delivery_reported", &p)
                    }
                };
                p.row_revision += 1;
                p.updated_at_ms = now;
                m.audit.push(audit);
                m.receipt = Some(Receipt::Response(p.response(&row.record.slug, 200)));
                m.proposals.push(p);
            }
            GitProjectCommand::CancelProposal {
                runbook_id,
                proposal_id,
                expected_row_revision,
            } => {
                let mut p = self
                    .proposals
                    .get(&proposal_id)
                    .filter(|p| p.runbook_id == runbook_id)
                    .ok_or(GitStoreError::NotFound)?
                    .clone();
                if p.row_revision != expected_row_revision {
                    return Err(GitStoreError::PreconditionFailed);
                }
                let row = self.row(&runbook_id)?;
                if !p.active()
                    || p.pr_id.is_some()
                    || p.delivery_intent_revision.is_some()
                    || row.record.archived
                {
                    return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
                }
                p.terminal(GitProposalState::Closed, now);
                m.audit.push(Audit::proposal("proposal_closed", &p));
                m.receipt = Some(Receipt::Response(p.response(&row.record.slug, 200)));
                m.proposals.push(p);
            }
        }
        Ok(m)
    }

    fn valid_receipt(&self, p: &Proposal, receipt: &GitDeliveryReceipt) -> bool {
        let delivery = &receipt.delivered;
        p.delivered_revision
            .is_none_or(|rev| delivery.revision >= rev)
            && p.pr_id
                .as_ref()
                .is_none_or(|id| id == &receipt.pull_request.id)
            && valid_pr(&p.target, &receipt.pull_request)
            && valid_sha(&receipt.head_sha)
            && (p.receipt().as_ref() == Some(receipt)
                || self
                    .intents
                    .get(&(p.proposal_id.clone(), delivery.revision))
                    == Some(&delivery.source_digest))
    }

    pub fn observe_replay(
        &self,
        submission: &GitSubmission,
        batch: &GitBatchId,
        now: i64,
    ) -> Mutation {
        let mut mutation = Mutation::default();
        if let Some(batch) = self.batches.get(batch) {
            self.observe(submission, batch, now, &mut mutation);
        }
        mutation
    }

    fn observe(&self, submission: &GitSubmission, batch: &Batch, now: i64, m: &mut Mutation) {
        let Some(target) = &submission.target else {
            return;
        };
        if batch.target.as_ref() != Some(target)
            || self.target().is_some_and(|current| {
                current != target
                    && m.batches.is_empty()
                    && !m.audit.iter().any(|a| a.action == "target_changed")
            })
        {
            return;
        }
        for observation in &submission.merge_observations {
            let p = self.proposals.get(&observation.proposal_id);
            let Some(p) = p.filter(|p| p.active() && &p.target == target) else {
                continue;
            };
            if m.proposals
                .iter()
                .any(|changed| changed.proposal_id == p.proposal_id)
                || !valid_sha(&observation.merge_sha)
                || !self.valid_receipt(p, &observation.receipt)
            {
                continue;
            }
            let mut p = p.clone();
            p.apply_receipt(observation.receipt.clone());
            p.merge_sha = Some(observation.merge_sha.clone());
            p.terminal(GitProposalState::Merged, now);
            m.audit.push(Audit {
                batch_id: Some(batch.batch_id.clone()),
                ..Audit::proposal("proposal_merged", &p)
            });
            m.proposals.push(p);
        }
    }

    fn propose(
        &self,
        context: &GitMutationContext,
        write: GitProposalWrite,
        m: &mut Mutation,
    ) -> GitResult<()> {
        let row = self.row(&write.runbook.runbook_id)?;
        if row.record.archived || row.facts != write.runbook {
            return Err(GitStoreError::Conflict(git_error::BASE_CHANGED));
        }
        if self.target() != Some(&write.target) {
            return Err(GitStoreError::Conflict(git_error::TARGET_CONFLICT));
        }
        validate_intake_size(1, 0, [write.source.len()])?;
        let active = self
            .proposals
            .values()
            .find(|p| p.active() && p.runbook_id == row.record.runbook_id);
        let existing = self.proposals.get(&write.proposal_id);
        let mut candidate = if let Some(p) = existing {
            if Some(p.row_revision) != write.expected_row_revision {
                return Err(GitStoreError::PreconditionFailed);
            }
            if Some(p) != active
                || p.target != write.target
                || write.supersedes_proposal_id.is_some()
            {
                return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT));
            }
            let mut p = p.clone();
            p.revision += 1;
            p.row_revision += 1;
            p
        } else {
            match (active, &write.supersedes_proposal_id) {
                (Some(old), Some(id)) if &old.proposal_id == id => {
                    if Some(old.row_revision) != write.expected_row_revision {
                        return Err(GitStoreError::PreconditionFailed);
                    }
                    let mut old = old.clone();
                    old.terminal(GitProposalState::Superseded, context.now_ms);
                    m.audit.push(Audit::proposal("proposal_superseded", &old));
                    m.proposals.push(old);
                }
                (None, None) if write.expected_row_revision.is_none() => {}
                _ => return Err(GitStoreError::Conflict(git_error::STATE_CONFLICT)),
            }
            Proposal {
                proposal_id: write.proposal_id.clone(),
                runbook_id: row.record.runbook_id.clone(),
                state: GitProposalState::Open,
                revision: 1,
                row_revision: 1,
                target: write.target,
                base_version_id: None,
                git_base: None,
                source_ref: None,
                source_digest: String::new(),
                author_kind: String::new(),
                author_id: String::new(),
                summary: String::new(),
                delivery_intent_revision: None,
                delivery_intent_digest: None,
                delivered_revision: None,
                delivered_digest: None,
                head_sha: None,
                pr_id: None,
                pr_url: None,
                merge_sha: None,
                delivery_error: None,
                created_at_ms: context.now_ms,
                updated_at_ms: context.now_ms,
                terminal_at_ms: None,
                bodies_expire_at_ms: None,
            }
        };
        candidate.base_version_id = write.base_version_id;
        candidate.git_base = write.git_base;
        candidate.source_digest = git_digest(write.source.as_bytes());
        candidate.author_kind = context.actor.kind.clone();
        candidate.author_id = context.actor.id.clone();
        candidate.summary = write.summary;
        candidate.updated_at_ms = context.now_ms;
        candidate.delivery_error = None;
        let (action, status) = if existing.is_some() {
            ("proposal_updated", 200)
        } else {
            ("proposal_created", 201)
        };
        m.audit.push(Audit::proposal(action, &candidate));
        m.receipt = Some(Receipt::Response(
            candidate.response(&row.record.slug, status),
        ));
        m.effect = Effect::ProposalSource(
            write.proposal_id,
            ProposalBody {
                source: write.source,
                dependencies: write.dependencies,
            },
        );
        m.proposals.push(candidate);
        Ok(())
    }
}

fn valid_sha(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn valid_pr(target: &GitTarget, pr: &GitPullRequest) -> bool {
    let Some((host, repo)) = target.repository_key.split_once('/') else {
        return false;
    };
    !pr.id.is_empty()
        && pr.id.bytes().all(|b| b.is_ascii_digit())
        && pr.url == format!("https://{host}/{repo}/pull/{}", pr.id)
}

pub fn paginate<T>(
    scope: &TenantScope,
    filter: &str,
    page: &GitPage,
    values: impl IntoIterator<Item = (String, T)>,
) -> GitResult<DirectoryPage<T>> {
    let namespace =
        git_digest(format!("{}/{}/{}", scope.org_id, scope.project_id, filter).as_bytes());
    let cursor = cursor_key(scope, filter, page)?;
    let limit = page.limit.get().min(100) as usize;
    let mut items = Vec::new();
    let mut last = None;
    let mut next_cursor = None;
    for (key, value) in values
        .into_iter()
        .filter(|(key, _)| cursor.is_none_or(|cursor| key.as_str() < cursor))
    {
        if items.len() == limit {
            next_cursor = last.map(|key| format!("{namespace}.{key}"));
            break;
        }
        last = Some(key);
        items.push(value);
    }
    Ok(DirectoryPage { items, next_cursor })
}

/// Metadata rows shared by the SQL stores. Compound fields are stored as
/// JSON text, while state and identity remain independently indexed.
pub mod rows {
    use super::*;
    use serde_json::{Map, Value};

    pub type TextRow = Vec<Option<String>>;

    pub struct RowLayout {
        pub table: &'static str,
        pub keys: &'static [&'static str],
        pub fields: &'static [&'static str],
        integers: &'static [&'static str],
        json: &'static [&'static str],
    }

    impl RowLayout {
        pub fn select(&self) -> String {
            self.fields
                .iter()
                .map(|field| format!("CAST({field} AS TEXT)"))
                .collect::<Vec<_>>()
                .join(",")
        }

        pub fn upsert(&self, schema: &str) -> String {
            self.upsert_from(
                schema,
                |params| format!("VALUES ({})", params.join(",")),
                false,
            )
        }

        pub fn upsert_json(&self) -> String {
            self.upsert_from(
                "",
                |params| format!("SELECT {} FROM json_each(?) WHERE TRUE", params.join(",")),
                true,
            )
        }

        fn upsert_from(
            &self,
            schema: &str,
            source: impl FnOnce(Vec<String>) -> String,
            json: bool,
        ) -> String {
            let columns = ["org_id", "project_id"]
                .into_iter()
                .chain(self.fields.iter().copied())
                .collect::<Vec<_>>();
            let params = columns
                .iter()
                .enumerate()
                .map(|(index, c)| {
                    let value = if json {
                        format!("value->>{index}")
                    } else {
                        "?".into()
                    };
                    if self.integers.contains(c) {
                        format!("CAST({value} AS BIGINT)")
                    } else {
                        value
                    }
                })
                .collect::<Vec<_>>();
            let keys = ["org_id", "project_id"]
                .into_iter()
                .chain(self.keys.iter().copied())
                .collect::<Vec<_>>();
            let assignment = self
                .fields
                .iter()
                .filter(|c| !self.keys.contains(c))
                .map(|c| format!("{c}=excluded.{c}"))
                .collect::<Vec<_>>();
            format!(
                "INSERT INTO {schema}{} ({}) {} ON CONFLICT ({}) DO UPDATE SET {}",
                self.table,
                columns.join(","),
                source(params),
                keys.join(","),
                assignment.join(",")
            )
        }

        pub fn encode(&self, value: &impl Serialize, scope: &TenantScope) -> GitResult<TextRow> {
            let value = serde_json::to_value(value).map_err(|_| GitStoreError::Unavailable)?;
            let mut vals = vec![
                Some(scope.org_id.to_string()),
                Some(scope.project_id.to_string()),
            ];
            for name in self.fields {
                let value = value.get(name).ok_or(GitStoreError::Unavailable)?;
                vals.push(match value {
                    Value::Null => None,
                    Value::String(s) if !self.json.contains(name) => Some(s.clone()),
                    v => Some(v.to_string()),
                });
            }
            Ok(vals)
        }

        pub fn decode<T: serde::de::DeserializeOwned>(&self, values: TextRow) -> GitResult<T> {
            if values.len() != self.fields.len() {
                return Err(GitStoreError::Unavailable);
            }
            let mut map = Map::new();
            for (&name, value) in self.fields.iter().zip(values) {
                let value = match value {
                    None => Value::Null,
                    Some(s) if self.integers.contains(&name) || self.json.contains(&name) => {
                        serde_json::from_str(&s).map_err(|_| GitStoreError::Unavailable)?
                    }
                    Some(s) => Value::String(s),
                };
                map.insert(name.to_owned(), value);
            }
            serde_json::from_value(Value::Object(map)).map_err(|_| GitStoreError::Unavailable)
        }
    }

    pub const BATCH: RowLayout = RowLayout {
        table: "git_sync_batch",
        keys: &["batch_id"],
        fields: &[
            "batch_id",
            "state",
            "revision",
            "policy_revision",
            "acceptance_order",
            "target",
            "commit_sha",
            "branch",
            "position_key",
            "manifest_digest",
            "retry_of",
            "manifest_ref",
            "baseline_ref",
            "item_count",
            "submitted_by_kind",
            "submitted_by",
            "accepted_at_ms",
            "decided_by",
            "disposition_reason",
            "supersede_cause",
            "terminal_at_ms",
            "bodies_expire_at_ms",
        ],
        integers: &[
            "revision",
            "policy_revision",
            "acceptance_order",
            "item_count",
            "accepted_at_ms",
            "terminal_at_ms",
            "bodies_expire_at_ms",
        ],
        json: &["target", "manifest_ref", "baseline_ref"],
    };
    pub const ITEM: RowLayout = RowLayout {
        table: "git_sync_item",
        keys: &["batch_id", "slug"],
        fields: &[
            "batch_id",
            "item_id",
            "slug",
            "path",
            "target_path",
            "action",
            "raw_digest",
            "baseline_raw_digest",
            "semantic_hash",
            "snapshot_digest",
            "snapshot_size",
            "source_ref",
            "baseline_source_ref",
            "pins",
            "diagnostics",
            "expected_catalog",
            "planned_runbook_id",
            "planned_version_id",
            "published_version_id",
            "published_version_number",
        ],
        integers: &["snapshot_size", "published_version_number"],
        json: &[
            "semantic_hash",
            "snapshot_digest",
            "pins",
            "diagnostics",
            "expected_catalog",
        ],
    };
    pub const PROPOSAL: RowLayout = RowLayout {
        table: "git_proposal",
        keys: &["proposal_id"],
        fields: &[
            "proposal_id",
            "runbook_id",
            "state",
            "revision",
            "row_revision",
            "target",
            "base_version_id",
            "git_base",
            "source_ref",
            "source_digest",
            "author_kind",
            "author_id",
            "summary",
            "delivery_intent_revision",
            "delivery_intent_digest",
            "delivered_revision",
            "delivered_digest",
            "head_sha",
            "pr_id",
            "pr_url",
            "merge_sha",
            "delivery_error",
            "created_at_ms",
            "updated_at_ms",
            "terminal_at_ms",
            "bodies_expire_at_ms",
        ],
        integers: &[
            "revision",
            "row_revision",
            "delivery_intent_revision",
            "delivered_revision",
            "created_at_ms",
            "updated_at_ms",
            "terminal_at_ms",
            "bodies_expire_at_ms",
        ],
        json: &["target", "git_base"],
    };
}

pub fn review_items_complete(batch: &Batch, items: &[Item]) -> GitResult<()> {
    if items.len() == batch.item_count as usize {
        Ok(())
    } else {
        Err(GitStoreError::Unavailable)
    }
}

pub fn snapshot_key(digest: [u8; 32]) -> crate::blob::BlobKey {
    crate::blob::BlobKey::Shared { hash: digest }
}

pub fn refresh_draft(draft_digest: &str, item: &Item) -> bool {
    item.action == GitSyncAction::Create
        || item.raw_digest.as_deref() == Some(draft_digest)
        || item.baseline_raw_digest.as_deref() == Some(draft_digest)
}

/// One cutoff for keyset pagination. Fixed-width decimal batch order
/// preserves lexical comparisons in the common in-memory pager.
pub fn cursor_key<'a>(
    scope: &TenantScope,
    filter: &str,
    page: &'a GitPage,
) -> GitResult<Option<&'a str>> {
    let namespace =
        git_digest(format!("{}/{}/{}", scope.org_id, scope.project_id, filter).as_bytes());
    page.cursor
        .as_deref()
        .map(|value| {
            value
                .strip_prefix(&namespace)
                .and_then(|value| value.strip_prefix('.'))
                .filter(|key| !key.is_empty())
                .ok_or(GitStoreError::Invalid("directory.invalid_cursor"))
        })
        .transpose()
}

pub fn review_cutoff(scope: &TenantScope, page: &GitPage) -> GitResult<i64> {
    cursor_key(scope, "reviews", page)?
        .map(str::parse)
        .transpose()
        .map(|cutoff| cutoff.unwrap_or(i64::MAX))
        .map_err(|_| GitStoreError::Invalid("directory.invalid_cursor"))
}

/// The project transaction needs the active batch and the latest durable
/// receipts. Explicit decision/retry and position lookups are added by key.
pub const CURRENT_BATCHES: &str =
    "AND (state='pending' OR batch_id = (SELECT b.batch_id FROM {schema}git_sync_batch b
        WHERE b.org_id=git_sync_batch.org_id AND b.project_id=git_sync_batch.project_id
        ORDER BY acceptance_order DESC LIMIT 1)
        OR batch_id = (SELECT b.batch_id FROM {schema}git_sync_batch b
        WHERE b.org_id=git_sync_batch.org_id AND b.project_id=git_sync_batch.project_id AND b.target IS NOT NULL
        ORDER BY acceptance_order DESC LIMIT 1)
        OR batch_id = (SELECT b.batch_id FROM {schema}git_sync_batch b
        WHERE b.org_id=git_sync_batch.org_id AND b.project_id=git_sync_batch.project_id AND b.state='published'
        ORDER BY acceptance_order DESC LIMIT 1)
        OR batch_id = ? OR retry_of = ?
        OR batch_id = (SELECT b.batch_id FROM {schema}git_sync_batch b
        WHERE b.org_id=git_sync_batch.org_id AND b.project_id=git_sync_batch.project_id AND b.position_key=?
        ORDER BY acceptance_order DESC LIMIT 1))";

pub fn batch_lookup(command: Option<&GitProjectCommand>) -> [Option<String>; 3] {
    match command {
        Some(GitProjectCommand::Decide { batch_id, .. }) => {
            [Some(batch_id.to_string()), None, None]
        }
        Some(GitProjectCommand::Submit { submission, .. }) => [
            submission.retry_batch_id.as_ref().map(ToString::to_string),
            submission.retry_batch_id.as_ref().map(ToString::to_string),
            submission.position_key(),
        ],
        _ => [None, None, None],
    }
}

/// A staged PostgreSQL or memory snapshot has a private key. This keeps
/// pending bytes out of portable exports and lets retention delete a body
/// independently of any version with the same compiled snapshot.
pub fn review_snapshot_key(item: &Item) -> GitResult<crate::blob::BlobKey> {
    let digest = item.snapshot_digest.ok_or(GitStoreError::Unavailable)?;
    let digest = serde_json::to_string(&digest).map_err(|_| GitStoreError::Unavailable)?;
    let key = format!(
        "git-review-snapshot-v1/{}/{}/{digest}",
        item.batch_id, item.item_id
    );
    Ok(snapshot_key(crate::portable::sha256(key.as_bytes())))
}
