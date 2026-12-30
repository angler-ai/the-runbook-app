//! Git review, publication policy and outbound proposal protocol.
use super::*;
use crate::routes::{MANIFEST, Route};
use runbook_core::git_sync::*;
use std::{collections::BTreeSet, num::NonZeroU32};

const POLICY: &str = "/v1/orgs/{org}/git-publish-policy";
const STATUS: &str = "/v1/projects/{p}/git/status";
const REVIEWS: &str = "/v1/projects/{p}/git/reviews";
const REVIEW: &str = "/v1/projects/{p}/git/reviews/{batch}";
const ITEM: &str = "/v1/projects/{p}/git/reviews/{batch}/items/{slug}";
const DECISION: &str = "/v1/projects/{p}/git/reviews/{batch}/decision";
const PROPOSE: &str = "/v1/runbooks/{rb}/git/proposals";
const PROPOSAL: &str = "/v1/runbooks/{rb}/git/proposals/{id}";
const WORK: &str = "/v1/projects/{p}/git/proposals";
const REPORT: &str = "/v1/projects/{p}/git/proposals/{id}/report";
const PUSH: &str = "/v1/projects/{p}/sync";
const DETACH: &str = "/v1/runbooks/{rb}/detach";

fn is_new(route: &Route) -> bool {
    matches!(
        route.path,
        POLICY | STATUS | REVIEWS | REVIEW | ITEM | DECISION | PROPOSE | PROPOSAL | WORK | REPORT
    )
}

pub(super) fn recognizes_new(path: &str) -> bool {
    MANIFEST
        .iter()
        .filter(|route| is_new(route))
        .any(|route| crate::directory::match_path(route.path, path).is_some())
}

pub(crate) fn handles(r: &Request) -> bool {
    if r.method == "POST"
        && r.body.get("dry_run").and_then(Value::as_bool) == Some(true)
        && crate::directory::match_path(PUSH, &r.path).is_some()
    {
        return r.body.get("dependencies").is_some()
            || crate::authoring::functions::sync_uses_functions(&r.body);
    }
    recognizes_new(&r.path)
        || [PUSH, DETACH]
            .iter()
            .any(|path| crate::directory::match_path(path, &r.path).is_some())
}

impl<D: DirectoryOperations, C: CredentialStore, F: GitSyncFactory> AuthoringService<D, C, F> {
    /// Dispatch Git sync using the host's authoritative Git writer.
    pub async fn handle_git(&self, r: &Request) -> Response {
        render(r, self.dispatch_git(r).await)
    }

    /// Native Git requests may resolve function pins against authenticated
    /// heartbeat facts. Storage repeats the eligibility checks at promotion.
    pub fn with_function_registry(mut self, registry: RunnerStatusView) -> Self {
        self.function_registry = Some(registry);
        self
    }

    async fn dispatch_git(&self, r: &Request) -> Result<StoredResponse, Error> {
        let (path, params) = MANIFEST
            .iter()
            .filter(|route| {
                (is_new(route) || matches!(route.path, PUSH | DETACH)) && route.method == r.method
            })
            .find_map(|route| {
                crate::directory::match_path(route.path, &r.path).map(|params| (route.path, params))
            })
            .ok_or_else(|| {
                if handles(r) {
                    error(r, 405, "request.method_not_allowed")
                } else {
                    error(r, 404, "resource.not_found")
                }
            })?;
        for _ in 0..4 {
            match self.git_request(r, path, &params).await {
                Err(err) if err.body["code"] == "directory.concurrent_change" => continue,
                result => return result,
            }
        }
        Err(error(r, 409, "directory.concurrent_change"))
    }

    async fn git_request(
        &self,
        r: &Request,
        path: &str,
        params: &BTreeMap<String, String>,
    ) -> Result<StoredResponse, Error> {
        let (record, snapshot, now) = self.authenticate(r).await?;
        if path == POLICY {
            return self
                .policy(r, &params["org"], &record, &snapshot, now)
                .await;
        }
        let (rb, project) = self.tenant(r, &snapshot, params).await?;
        let project = project.ok_or_else(|| error(r, 404, "resource.not_found"))?;
        let dry_run = path == PUSH && r.body.get("dry_run").and_then(Value::as_bool) == Some(true);
        let scope = if matches!(path, STATUS | REVIEWS | REVIEW | ITEM) || dry_run {
            Scope::RunbooksRead
        } else {
            Scope::RunbooksPublish
        };
        let principal = authorize_scope(r, &record, &snapshot, now, &project, scope)?;
        let can_decide = r.is_browser_session()
            && matches!(&principal, Principal::Human { user_id } if matches!(
                snapshot.project_role(&project, user_id),
                Some(ProjectRole::Admin | ProjectRole::Editor)
            ))
            && record.scopes.contains(&Scope::RunbooksPublish)
            && !snapshot.archived_projects.contains(&project);
        let approver = if path == DECISION {
            match &principal {
                Principal::Human { user_id } if can_decide => Some(user_id.clone()),
                _ => return Err(error(r, 403, git_error::BROWSER_REQUIRED)),
            }
        } else {
            None
        };
        let ci = matches!(principal, Principal::Service { .. }) && r.bearer().is_some();
        if matches!(path, WORK | REPORT) && !ci {
            return Err(error(r, 403, "auth.forbidden"));
        }
        self.credentials
            .touch_last_used(&snapshot.org_id, &record.id, now)
            .await
            .map_err(|_| error(r, 503, git_error::UNAVAILABLE))?;
        let store = self.factory.git_scoped(TenantScope {
            org_id: snapshot.org_id.clone(),
            project_id: project.clone(),
        });
        let function_planning = if path == PUSH
            && (crate::authoring::functions::sync_uses_functions(&r.body)
                || r.body.get("dependencies").is_some())
        {
            let b: SyncRequest = parse(r, &r.body)?;
            git_dependencies::prepare(r, &b, r.body.get("dependencies"), &store, &principal, now)
                .await?
        } else {
            None
        };
        if dry_run {
            if let Some(planning) = &function_planning {
                let b: SyncRequest = parse(r, &r.body)?;
                let plan = self
                    .git_push_plan(r, &snapshot, &project, &store, &b, Some(planning))
                    .await?;
                planning
                    .dependencies
                    .validate_local_skills(&plan)
                    .map_err(|e| git_error_response(r, e))?;
                return Ok(response(
                    200,
                    json!({
                        "dry_run":true,"commit_sha":b.commit_sha,"branch":b.branch,
                        "runbooks":plan.items.iter().map(|item| json!({"path":item.path,
                            "slug":item.slug,"action":item.action,"runbook_id":item.runbook_id})).collect::<Vec<_>>(),
                        "dependencies":dependency_view(&planning.dependencies),
                        "blockers":*planning.blockers.borrow(),
                    }),
                ));
            }
            return match self.sync_plan(r, &snapshot, &project, &store).await? {
                sync::SyncPlan::Answer(answer) => Ok(answer),
                sync::SyncPlan::Commit(_) => Err(error(r, 503, git_error::UNAVAILABLE)),
            };
        }
        if r.method == "GET" {
            let mut answer = git_read(r, path, params, rb.as_ref(), &store, can_decide).await?;
            if path == REVIEW {
                let batch: GitBatchId = parse_id(r, &params["batch"])?;
                if let Some(dependencies) = store
                    .git_review_dependencies(&batch)
                    .await
                    .map_err(|e| git_error_response(r, e))?
                {
                    answer.body["dependencies"] = dependency_view(&dependencies);
                    if !dependencies.blockers.is_empty() {
                        answer.body["blockers"] = json!(dependencies.blockers);
                    }
                }
            }
            return Ok(answer);
        }
        let context = GitMutationContext {
            directory_revision: snapshot.revision,
            actor: audit_actor(&principal),
            now_ms: now,
        };
        let replay = git_replay(r, path, params, &project, principal.clone())?;
        let mut candidates = vec![];
        let command = match path {
            PUSH => {
                let b: SyncRequest = parse(r, &r.body)?;
                sync::validate_position(r, &b)?;
                validate_observations(r, &b)?;
                if !b.merge_observations.is_empty() && !ci {
                    return Err(error(r, 403, "auth.forbidden"));
                }
                let manifest =
                    GitManifest::from_request(&b).map_err(|e| git_error_response(r, e))?;
                let submission = GitSubmission {
                    branch: b
                        .branch
                        .clone()
                        .or_else(|| b.target.as_ref().map(|target| target.branch.clone())),
                    commit_sha: b.commit_sha.clone(),
                    target: b.target.clone(),
                    manifest,
                    retry_batch_id: b.retry_batch_id.clone(),
                    merge_observations: b.merge_observations.clone(),
                };
                // A known key or position can replay a terminal batch without
                // loading or compiling against today's catalog or secret pins.
                let probe = GitProjectCommand::Submit {
                    submission: submission.clone(),
                    plan: None,
                };
                match commit(
                    r,
                    &store,
                    context.clone(),
                    replay.clone(),
                    probe,
                    function_planning.as_ref(),
                )
                .await?
                {
                    GitCommitResult::Committed(answer) => return Ok(answer),
                    GitCommitResult::PlanRequired => {}
                }
                let plan = self
                    .git_push_plan(
                        r,
                        &snapshot,
                        &project,
                        &store,
                        &b,
                        function_planning.as_ref(),
                    )
                    .await?;
                candidates.extend(plan.items.iter().filter_map(|item| {
                    slack_candidate(&item.runbook_id, &item.publication.as_ref()?.source)
                }));
                GitProjectCommand::Submit {
                    submission,
                    plan: Some(Box::new(plan)),
                }
            }
            DECISION => {
                let batch_id: GitBatchId = parse_id(r, &params["batch"])?;
                let expected_revision = revision(r, &format!("git-review-{batch_id}"))?;
                let mut decision: GitReviewDecisionRequest = parse(r, &r.body)?;
                decision.reason = validate_review_decision(&decision)
                    .map_err(|e| git_error_response(r, e))?
                    .map(str::to_owned);
                // A review staged while the flag was on can outlive a restart.
                // An approved batch is immutable, so its reviewed sources are
                // the same sources the revision-fenced decision will promote.
                if (!self.limits.v06_formats || !self.limits.v07_formats)
                    && decision.decision == GitReviewDecision::Approve
                {
                    let review = store
                        .git_review(&batch_id)
                        .await
                        .map_err(|e| git_error_response(r, e))?;
                    if review.review.state == GitSyncState::Pending && !review.bodies_expired {
                        for item in review.items {
                            if item.action == GitSyncAction::Archive {
                                continue;
                            }
                            let body = store
                                .git_review_item(&batch_id, &item.slug)
                                .await
                                .map_err(|e| git_error_response(r, e))?;
                            if let Some(source) = body.proposed_source {
                                self.publication_format(r, &source)?;
                            }
                        }
                    }
                }
                if decision.decision == GitReviewDecision::Approve
                    && store
                        .git_review_dependencies(&batch_id)
                        .await
                        .map_err(|e| git_error_response(r, e))?
                        .is_some_and(|dependencies| dependencies.function_policy_revision.is_some())
                {
                    use runbook_core::function_store::FunctionStore;
                    let policy = store
                        .functions()
                        .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?
                        .function_policy()
                        .await
                        .map_err(|e| store_error(r, e))?;
                    let actor = approver.as_ref().expect("decision gate");
                    let role = snapshot.project_role(&project, actor);
                    if role != Some(ProjectRole::Admin)
                        && !(policy.editors_can_publish && role == Some(ProjectRole::Editor))
                    {
                        return Err(error(r, 403, "function.publish_forbidden"));
                    }
                }
                GitProjectCommand::Decide {
                    batch_id,
                    expected_revision,
                    approver: approver.expect("decision gate"),
                    decision,
                }
            }
            DETACH => GitProjectCommand::Detach {
                runbook_id: rb.expect("runbook route"),
            },
            PROPOSE => {
                if_match(r)?;
                let request = parse(r, &r.body)?;
                match store
                    .commit_git(
                        context.clone(),
                        replay.clone(),
                        GitProjectCommand::ProbeReplay,
                    )
                    .await
                    .map_err(|e| git_error_response(r, e))?
                {
                    GitCommitResult::Committed(answer) => return Ok(answer),
                    GitCommitResult::PlanRequired => {}
                }
                let proposal = self
                    .prepare_proposal(
                        r,
                        &snapshot,
                        &project,
                        &store,
                        rb.expect("runbook route"),
                        request,
                        &principal,
                        now,
                    )
                    .await?;
                GitProjectCommand::Propose(Box::new(proposal))
            }
            PROPOSAL => {
                let id: GitProposalId = parse_id(r, &params["id"])?;
                GitProjectCommand::CancelProposal {
                    runbook_id: rb.expect("runbook route"),
                    expected_row_revision: revision(r, &format!("git-proposal-{id}"))?,
                    proposal_id: id,
                }
            }
            REPORT => {
                let id: GitProposalId = parse_id(r, &params["id"])?;
                let mut request: GitProposalReportRequest = parse(r, &r.body)?;
                validate_report(r, &mut request)?;
                GitProjectCommand::Report {
                    expected_row_revision: revision(r, &format!("git-proposal-{id}"))?,
                    proposal_id: id,
                    request,
                }
            }
            _ => return Err(error(r, 404, "resource.not_found")),
        };
        let result = commit(
            r,
            &store,
            context,
            replay,
            command,
            function_planning.as_ref(),
        )
        .await;
        if let Err(e) = &result
            && (e.body["code"] == "slack_trigger.overlap"
                || e.body["code"] == "slack_app.unavailable")
        {
            if path == DECISION {
                let batch: GitBatchId = parse_id(r, &params["batch"])?;
                if let Ok(review) = store.git_review(&batch).await {
                    for item in review.items {
                        if let Ok(body) = store.git_review_item(&batch, &item.slug).await
                            && let Some(source) = body.proposed_source
                        {
                            let id = item.runbook_id.unwrap_or_else(|| {
                                "rb_00000000000000000000000000"
                                    .parse()
                                    .expect("reserved id")
                            });
                            candidates.extend(slack_candidate(&id, &source));
                        }
                    }
                }
            }
            if e.body["code"] == "slack_app.unavailable" {
                return Err(
                    slack_unavailable(r, &store, &candidates, &record, &snapshot, now).await,
                );
            }
            return Err(slack_overlap(r, &store, &candidates, &record, &snapshot, now).await);
        }
        match result? {
            GitCommitResult::Committed(answer) => Ok(answer),
            GitCommitResult::PlanRequired => Err(error(r, 503, git_error::UNAVAILABLE)),
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn prepare_proposal(
        &self,
        r: &Request,
        s: &DirectorySnapshot,
        project: &ProjectId,
        store: &F::Store,
        rb: RunbookId,
        request: GitProposalRequest,
        principal: &Principal,
        now: i64,
    ) -> Result<GitProposalWrite, Error> {
        let supplied = if_match(r)?;
        if request.proposal_id.is_some() && request.supersedes_proposal_id.is_some() {
            return Err(error(r, 422, "request.invalid"));
        }
        crate::field_caps::text("/summary", &request.summary, crate::field_caps::TEXT_BYTES)
            .map_err(|_| error(r, 422, crate::field_caps::CODE))?;
        let from_store = |e| git_error_response(r, e);
        let changed = || error(r, 409, git_error::BASE_CHANGED);
        let facts = store.git_catalog_facts(&rb).await.map_err(from_store)?;
        if facts.archived {
            return Err(error(r, 409, git_error::STATE_CONFLICT));
        }
        let catalog = store.catalog();
        let record = catalog
            .read_runbook(&rb)
            .await
            .map_err(|e| store_error(r, e))?
            .ok_or_else(|| error(r, 404, "resource.not_found"))?;
        if record.origin != facts.origin || record.archived != facts.archived {
            return Err(changed());
        }
        let target = store
            .git_status(&GitStatusQuery::default())
            .await
            .map_err(from_store)?
            .target
            .ok_or_else(|| error(r, 409, git_error::TARGET_CONFLICT))?;
        let mut base_version_id = facts.version_id.clone();
        let (source, source_etag, git_base) = match request.source {
            GitProposalSource::Managed { source } if facts.origin == RunbookOrigin::Git => {
                let id = facts.version_id.as_ref().ok_or_else(changed)?;
                let anchor = proposal_anchor(r, &facts, &target)?;
                (source, version_source_etag(id), Some(anchor))
            }
            GitProposalSource::Draft
                if facts.origin == RunbookOrigin::Ui && facts.last_import.is_none() =>
            {
                let draft = catalog
                    .get_draft(&rb)
                    .await
                    .map_err(|e| store_error(r, e))?
                    .ok_or_else(changed)?;
                if draft.revision.get() != facts.draft_revision
                    || git_digest(draft.source.as_bytes()) != facts.draft_digest
                {
                    return Err(changed());
                }
                let tag = draft_etag(&draft);
                (draft.source, tag, None)
            }
            GitProposalSource::Version { version_id } if facts.origin == RunbookOrigin::Ui => {
                let anchor = proposal_anchor(r, &facts, &target)?;
                let version = store
                    .version_data(&rb, Some(VersionSelector::Id(version_id.clone())))
                    .await
                    .map_err(|e| store_error(r, e))?;
                if version.number.is_none() {
                    return Err(error(r, 404, "resource.not_found"));
                }
                let tag = version_source_etag(&version_id);
                base_version_id = Some(version_id);
                (version.source, tag, Some(anchor))
            }
            _ => return Err(changed()),
        };
        let expected_row_revision = if let Some(id) = request
            .proposal_id
            .as_ref()
            .or(request.supersedes_proposal_id.as_ref())
        {
            Some(revision(r, &format!("git-proposal-{id}"))?)
        } else {
            if supplied != source_etag {
                return Err(error(r, 412, git_error::ETAG_CHANGED));
            }
            None
        };
        self.source_limit(r, &source)?;
        self.publication_format(r, &source)?;
        creation_slug(
            r,
            &CreateRunbookRequest {
                source: source.clone(),
                slug: Some(record.slug.clone()),
            },
        )?;
        let uses_functions = crate::authoring::functions::source_uses_functions(&source);
        if uses_functions || !request.dependencies.is_empty() {
            let path = git_base
                .as_ref()
                .map(|base| base.path.clone())
                .unwrap_or_else(|| format!("{}.yaml", record.slug));
            let manifest =
                git_dependencies::proposal_manifest(r, &source, &path, &request.dependencies)?;
            let input: SyncRequest = parse(
                r,
                &json!({"files":[{"path":path,"source":source}], "dry_run":true}),
            )?;
            let planning =
                git_dependencies::prepare(r, &input, Some(&manifest), store, principal, now)
                    .await?
                    .expect("dependency manifest supplied");
            let plan = self
                .git_push_plan(r, s, project, store, &input, Some(&planning))
                .await?;
            if planning.dependencies.skills.values().any(|upload| {
                !plan
                    .items
                    .iter()
                    .filter_map(|item| item.publication.as_ref())
                    .any(|publication| {
                        publication
                            .pins
                            .skills
                            .values()
                            .any(|hash| hash == &upload.version.hash)
                    })
            }) {
                return Err(error(r, 422, "git_sync.invalid_dependency"));
            }
        } else {
            let context = self.compile_context(r, s, project, store, &source).await?;
            runbook_core::publish::prepare(
                &record.slug,
                &source,
                &context,
                parse_id(r, &format!("rbv_{}", r.new_id))?,
            )
            .map_err(|diagnostics| diagnostics_error(r, diagnostics))?;
        }
        let proposal_id = match request.proposal_id {
            Some(id) => id,
            None => parse_id(r, &format!("gsp_{}", r.new_id))?,
        };
        Ok(GitProposalWrite {
            proposal_id,
            supersedes_proposal_id: request.supersedes_proposal_id,
            expected_row_revision,
            target,
            runbook: facts,
            base_version_id,
            git_base,
            source,
            dependencies: request.dependencies,
            summary: request.summary,
        })
    }

    async fn policy(
        &self,
        r: &Request,
        org: &str,
        record: &CredentialRecord,
        snapshot: &DirectorySnapshot,
        now: i64,
    ) -> Result<StoredResponse, Error> {
        if org != snapshot.org_id.as_str() {
            return Err(error(r, 404, "resource.not_found"));
        }
        record
            .validate()
            .map_err(|_| error(r, 401, "auth.invalid_credential"))?;
        let CredentialPrincipal::User {
            user_id,
            actor: runbook_core::credentials::ActorKind::Human,
        } = &record.principal
        else {
            return Err(error(r, 403, git_error::BROWSER_REQUIRED));
        };
        if !r.is_browser_session() {
            return Err(error(r, 403, git_error::BROWSER_REQUIRED));
        }
        if !snapshot
            .users
            .get(user_id)
            .is_some_and(|u| u.active && u.role == OrgRole::Owner)
        {
            return Err(error(r, 403, "auth.forbidden"));
        }
        let view = if r.method == "PUT" {
            let expected = revision(r, &format!("git-policy-{org}"))?;
            let b: GitPublishPolicyRequest = parse(r, &r.body)?;
            self.factory
                .set_git_policy(
                    &snapshot.org_id,
                    GitMutationContext {
                        directory_revision: snapshot.revision,
                        actor: GitActor {
                            kind: "human".into(),
                            id: user_id.to_string(),
                        },
                        now_ms: now,
                    },
                    expected,
                    b.mode,
                )
                .await
        } else {
            self.factory.git_policy(&snapshot.org_id).await
        }
        .map_err(|e| git_error_response(r, e))?;
        Ok(tagged(
            &view,
            git_policy_etag(&snapshot.org_id, view.revision),
        ))
    }
}

async fn commit(
    r: &Request,
    store: &impl GitSyncStore,
    context: GitMutationContext,
    replay: RequestReplay,
    command: GitProjectCommand,
    planning: Option<&git_dependencies::Planning>,
) -> Result<GitCommitResult, Error> {
    if let Some(planning) = planning {
        let mut dependencies = planning.dependencies.clone();
        dependencies.blockers = planning
            .blockers
            .borrow()
            .iter()
            .map(|blocker| parse(r, blocker))
            .collect::<Result<_, _>>()?;
        store
            .commit_git_dependencies(context, replay, command, dependencies)
            .await
    } else {
        store.commit_git(context, replay, command).await
    }
    .map_err(|e| git_error_response(r, e))
}

fn dependency_view(dependencies: &GitDependencies) -> Value {
    json!({
        "functions":dependencies.functions.iter().map(|(path, candidate)| json!({
            "path":path,"version":candidate.entry.version,"previous_head":candidate.expected_head,
            "source":candidate.source,"contract":candidate.entry.contract,
        })).collect::<Vec<_>>(),
        "skills":dependencies.skills.iter().map(|(path, candidate)| json!({
            "path":path,"digest":hex(&candidate.version.hash),"previous_head":candidate.expected_head.as_ref().map(|d| hex(d)),
        })).collect::<Vec<_>>(),
    })
}

async fn git_read(
    r: &Request,
    path: &str,
    params: &BTreeMap<String, String>,
    rb: Option<&RunbookId>,
    store: &impl GitSyncStore,
    can_decide: bool,
) -> Result<StoredResponse, Error> {
    let from_store = |e| git_error_response(r, e);
    match path {
        STATUS => {
            let query = GitStatusQuery {
                proposals: page(r, "proposal_limit", "proposal_cursor")?,
                detached: page(r, "detached_limit", "detached_cursor")?,
            };
            Ok(response(
                200,
                json!(store.git_status(&query).await.map_err(from_store)?),
            ))
        }
        REVIEWS => Ok(response(
            200,
            json!(
                store
                    .git_reviews(&page(r, "limit", "cursor")?)
                    .await
                    .map_err(from_store)?
            ),
        )),
        REVIEW => {
            let id = parse_id(r, &params["batch"])?;
            let mut view = store.git_review(&id).await.map_err(from_store)?;
            view.can_decide = can_decide && view.review.state == GitSyncState::Pending;
            Ok(tagged(&view, git_review_etag(&id, view.review.revision)))
        }
        ITEM => {
            let id = parse_id(r, &params["batch"])?;
            Ok(response(
                200,
                json!(
                    store
                        .git_review_item(&id, &params["slug"])
                        .await
                        .map_err(from_store)?
                ),
            ))
        }
        PROPOSAL => {
            let id = parse_id(r, &params["id"])?;
            let work = store
                .git_proposal(rb.expect("runbook route"), &id)
                .await
                .map_err(from_store)?;
            Ok(tagged(
                &work,
                git_proposal_etag(&id, work.proposal.row_revision),
            ))
        }
        WORK => {
            let required = |key| {
                r.query
                    .get(key)
                    .cloned()
                    .ok_or_else(|| error(r, 422, git_error::INVALID_TARGET))
            };
            let target = GitTarget {
                repository_key: required("repository_key")?,
                branch: required("branch")?,
                folder: required("folder")?,
            };
            validate_routing_target(r, &target)?;
            Ok(response(
                200,
                json!(
                    store
                        .git_proposals(&target, &page(r, "limit", "cursor")?)
                        .await
                        .map_err(from_store)?
                ),
            ))
        }
        _ => Err(error(r, 404, "resource.not_found")),
    }
}

fn page(r: &Request, limit: &str, cursor: &str) -> Result<GitPage, Error> {
    let mut page = GitPage::default();
    if let Some(raw) = r.query.get(limit) {
        page.limit = raw
            .parse::<NonZeroU32>()
            .ok()
            .filter(|n| n.get() <= 100)
            .ok_or_else(|| error(r, 400, "request.invalid_query"))?;
    }
    page.cursor = r.query.get(cursor).cloned();
    Ok(page)
}

fn tagged(view: &impl serde::Serialize, etag: String) -> StoredResponse {
    StoredResponse {
        status: 200,
        body: json!(view),
        etag: Some(etag),
    }
}

fn if_match(r: &Request) -> Result<&str, Error> {
    r.if_match
        .as_deref()
        .filter(|tag| !tag.is_empty())
        .ok_or_else(|| error(r, 428, "request.if_match_required"))
}

fn revision(r: &Request, key: &str) -> Result<u64, Error> {
    let tag = if_match(r)?;
    tag.strip_prefix(&format!("\"{key}-"))
        .and_then(|v| v.strip_suffix('"'))
        .and_then(|v| v.parse::<u64>().ok().filter(|n| n.to_string() == v))
        .ok_or_else(|| error(r, 412, git_error::ETAG_CHANGED))
}

fn git_replay(
    r: &Request,
    path: &str,
    params: &BTreeMap<String, String>,
    project: &ProjectId,
    principal: Principal,
) -> Result<RequestReplay, Error> {
    let unkeyed_detach = path == DETACH && r.idempotency_key.is_none();
    let key = if unkeyed_detach {
        r.new_id.as_str()
    } else {
        r.idempotency_key
            .as_deref()
            .filter(|key| !key.trim().is_empty() && key.len() <= 256)
            .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?
    };
    // Project slugs and IDs address the same scoped operation.
    let resource: BTreeMap<_, _> = params
        .iter()
        .filter(|(name, _)| name.as_str() != "p")
        .collect();
    Ok(RequestReplay {
        principal: principal_key(principal),
        operation: format!(
            "{}:{}:{}:{}{}",
            r.method,
            path,
            json!(resource),
            project,
            if unkeyed_detach { ":unkeyed" } else { "" }
        ),
        key: key.into(),
        payload: json!({"body": r.body, "if_match": r.if_match}),
    })
}

fn audit_actor(principal: &Principal) -> GitActor {
    let (kind, id) = match principal {
        Principal::Human { user_id } => ("human", user_id.to_string()),
        Principal::Agent { sponsor } => ("agent", sponsor.to_string()),
        Principal::Service { token_id, .. } => ("service", token_id.to_string()),
        Principal::GitSync { token_id, .. } => ("git_sync", token_id.to_string()),
    };
    GitActor {
        kind: kind.into(),
        id,
    }
}

pub(super) fn git_error_response(r: &Request, e: GitStoreError) -> Error {
    let (status, code) = match e {
        GitStoreError::NotFound => (404, "resource.not_found"),
        GitStoreError::DirectoryChanged => (409, "directory.concurrent_change"),
        GitStoreError::PreconditionFailed => (412, git_error::ETAG_CHANGED),
        GitStoreError::IdempotencyKeyReused => (409, "request.idempotency_key_reused"),
        GitStoreError::Conflict(code) => (409, code),
        GitStoreError::Invalid(git_error::SOURCE_LIMIT) => (413, git_error::SOURCE_LIMIT),
        GitStoreError::Invalid(code) => (422, code),
        GitStoreError::BodiesExpired => (410, git_error::BODIES_EXPIRED),
        GitStoreError::Unavailable => (503, git_error::UNAVAILABLE),
    };
    let mut response = error(r, status, code);
    if code == "function.git_review_requires_pins" {
        response.body["detail"] = json!(
            "Resolve the publication blockers and submit the same Git batch with --retry-batch to review the exact function pins."
        );
    }
    response
}

pub(super) fn version_source_etag(version: &VersionId) -> String {
    format!("\"git-source-{version}\"")
}

fn proposal_anchor(
    r: &Request,
    facts: &GitCatalogFacts,
    target: &GitTarget,
) -> Result<GitImportAnchor, Error> {
    facts
        .last_import
        .as_ref()
        .filter(|anchor| anchor.target.as_ref() == Some(target) && anchor.commit_sha.is_some())
        .cloned()
        .ok_or_else(|| error(r, 409, git_error::BASE_CHANGED))
}

fn validate_routing_target(r: &Request, target: &GitTarget) -> Result<(), Error> {
    if target.repository_key.len() > 512 || target.branch.len() > 255 || target.folder.len() > 1024
    {
        return Err(error(r, 422, git_error::INVALID_TARGET));
    }
    validate_target(target).map_err(|e| git_error_response(r, e))
}

fn valid_hex(v: &str, lengths: &[usize]) -> bool {
    lengths.contains(&v.len()) && v.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn valid_delivery(delivery: &GitDeliveryRevision) -> bool {
    delivery.revision > 0 && valid_hex(&delivery.source_digest, &[64])
}

fn valid_pr(target: &GitTarget, pr: &GitPullRequest) -> bool {
    // No URL parsing or resolution is needed. Accept only canonical HTTPS
    // review paths in the exact reported repository, with a numeric ID.
    if pr.id.len() > 20
        || !pr
            .id
            .parse::<u64>()
            .is_ok_and(|id| id > 0 && id.to_string() == pr.id)
    {
        return false;
    }
    pr.url == format!("https://{}/pull/{}", target.repository_key, pr.id)
}

fn valid_receipt(target: &GitTarget, receipt: &GitDeliveryReceipt) -> bool {
    valid_delivery(&receipt.delivered)
        && valid_hex(&receipt.head_sha, &[40, 64])
        && valid_pr(target, &receipt.pull_request)
}

fn validate_report(r: &Request, request: &mut GitProposalReportRequest) -> Result<(), Error> {
    validate_routing_target(r, &request.target)?;
    let valid = match &mut request.report {
        GitProposalReport::Intent { delivery } => {
            delivery.revision == request.revision && valid_delivery(delivery)
        }
        GitProposalReport::Delivered { receipt } => {
            receipt.delivered.revision == request.revision
                && valid_receipt(&request.target, receipt)
        }
        GitProposalReport::Closed { pull_request } => valid_pr(&request.target, pull_request),
        GitProposalReport::Failed { message } => {
            // Provider stderr can carry credentials. Persist only known
            // actionable classifications, never the caller's raw message.
            *message = match message.as_str() {
                git_error::BASE_CHANGED => {
                    "Git base changed. Rebase the proposal against the current source."
                }
                git_error::TARGET_CONFLICT => {
                    "The checkout does not match the configured publishing target."
                }
                git_error::DELIVERY_CONFLICT => {
                    "The proposal branch changed. Inspect the pull request before retrying."
                }
                _ => "CI could not deliver the proposal. Inspect the CI job and retry.",
            }
            .into();
            true
        }
    };
    if !valid || request.revision == 0 {
        return Err(error(r, 422, git_error::INVALID_REPORT));
    }
    Ok(())
}

pub(super) fn validate_observations(r: &Request, request: &SyncRequest) -> Result<(), Error> {
    let Some(target) = &request.target else {
        return if request.merge_observations.is_empty() {
            Ok(())
        } else {
            Err(error(r, 422, git_error::INVALID_REPORT))
        };
    };
    validate_routing_target(r, target)?;
    let mut seen = BTreeSet::new();
    if (!request.merge_observations.is_empty() && request.commit_sha.is_none())
        || request.merge_observations.len() > GIT_SYNC_MAX_ITEMS
        || request.merge_observations.iter().any(|observation| {
            !seen.insert(&observation.proposal_id)
                || !valid_receipt(target, &observation.receipt)
                || !valid_hex(&observation.merge_sha, &[40, 64])
        })
    {
        return Err(error(r, 422, git_error::INVALID_REPORT));
    }
    Ok(())
}
