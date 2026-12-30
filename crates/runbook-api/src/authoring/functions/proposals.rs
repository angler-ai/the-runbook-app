use super::*;
use crate::ResolvedSession;
use runbook_core::{publish_proposals::*, publish_reach::CLASSIFIER_VERSION};

pub(super) fn credential(
    r: &Request,
    record: &CredentialRecord,
) -> Result<SubmitterCredential, Error> {
    match &r.credential {
        Some(Credential::Session(session)) if session.scopes.is_some() => {
            let id = session
                .publication_session_id
                .clone()
                .ok_or_else(|| error(r, 401, "auth.invalid_credential"))?;
            Ok(SubmitterCredential::OAuthGrant { id })
        }
        Some(Credential::Session(session)) => {
            let CredentialPrincipal::User { user_id, .. } = &record.principal else {
                return Err(error(r, 401, "auth.invalid_credential"));
            };
            let family = session
                .publication_session_id
                .as_deref()
                .unwrap_or(&session.session_id);
            Ok(SubmitterCredential::Browser {
                id: hex(&fingerprint(&json!([user_id, family]))),
            })
        }
        _ => Ok(SubmitterCredential::Token {
            id: record.id.clone(),
        }),
    }
}

fn publish_role(
    record: &CredentialRecord,
    directory: &DirectorySnapshot,
    project: &ProjectId,
    policy: &FunctionPolicy,
) -> bool {
    let role = match &record.principal {
        CredentialPrincipal::User { user_id, .. } => directory.project_role(project, user_id),
        CredentialPrincipal::Service { role, .. } => Some(*role),
        CredentialPrincipal::GitSync { .. } => None,
    };
    role == Some(ProjectRole::Admin)
        || (role == Some(ProjectRole::Editor) && policy.editors_can_publish)
}

pub(super) fn require_publisher(
    r: &Request,
    record: &CredentialRecord,
    directory: &DirectorySnapshot,
    project: &ProjectId,
    policy: &FunctionPolicy,
) -> Result<(), Error> {
    if publish_role(record, directory, project, policy) {
        Ok(())
    } else {
        let mut problem = error(r, 403, "function.publish_forbidden");
        problem.body["next_action"] = json!("requires_project_admin_or_allowed_editor");
        Err(problem)
    }
}

pub(super) fn require_browser_mfa(
    r: &Request,
    directory: &DirectorySnapshot,
    now: i64,
    mandatory: bool,
) -> Result<(), Error> {
    let Some(Credential::Session(session)) = &r.credential else {
        return Err(error(r, 403, "auth.browser_session_required"));
    };
    if session.scopes.is_some() {
        return Err(error(r, 403, "auth.browser_session_required"));
    }
    if crate::mfa::fresh(session, directory.security, now) {
        return Ok(());
    }
    if !mandatory && session.mfa_enrolled.is_none() {
        return Err(error(r, 503, "auth.unavailable"));
    }
    if !mandatory && session.mfa_enrolled == Some(false)
        && session.principal.as_deref().is_some_and(|record| {
            matches!(&record.principal, CredentialPrincipal::User {user_id, ..}
                if directory.users.get(user_id).is_some_and(|user| !directory.security.require_mfa.applies_to(user.role)))
        }) {
        return Ok(());
    }
    Err(crate::mfa::step_up(&r.request_id, directory.security))
}

pub(super) fn replay(
    r: &Request,
    credential: &SubmitterCredential,
    operation: String,
) -> Result<RequestReplay, Error> {
    let key = r
        .idempotency_key
        .as_deref()
        .filter(|key| !key.trim().is_empty() && key.len() <= 256)
        .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?;
    Ok(RequestReplay {
        principal: credential.key(),
        operation,
        key: key.into(),
        payload: json!({"sha256":hex(&fingerprint(&json!({"body":r.body,"if_match":r.if_match})))}),
    })
}

pub(super) fn rate_limited(r: &Request, seconds: u64) -> Error {
    let mut problem = error(r, 429, "publish.rate_limited");
    problem.retry_after = std::num::NonZeroU32::new(u32::try_from(seconds).unwrap_or(u32::MAX));
    problem.body["retry_after"] = json!(seconds);
    problem
}

pub(super) fn publish_error(r: &Request, e: StoreError) -> Error {
    match e {
        StoreError::InvalidBatch("publish.policy_changed") => {
            error(r, 412, "publish.policy_changed")
        }
        StoreError::InvalidBatch("spec.function_runner_unavailable") => {
            error(r, 422, "spec.function_runner_unavailable")
        }
        StoreError::InvalidBatch("auth.invalid_credential") => {
            error(r, 401, "auth.invalid_credential")
        }
        StoreError::InvalidBatch(
            "function.head_changed" | "function.policy_changed" | "function.binding_changed",
        ) => error(r, 409, "function.review_stale"),
        other => function_error(r, other),
    }
}

fn admin(
    principal: &Principal,
    directory: &DirectorySnapshot,
    project: &ProjectId,
) -> Option<UserId> {
    match principal {
        Principal::Human { user_id }
            if directory.project_role(project, user_id) == Some(ProjectRole::Admin) =>
        {
            Some(user_id.clone())
        }
        _ => None,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyChange {
    agent_publish: AgentPublish,
    /// Omitted: unchanged.
    #[serde(default)]
    independent_review: Option<bool>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Decision {
    review_digest: String,
    reason: Option<String>,
}

impl<D: DirectoryOperations, C: CredentialStore, F: AuthoringFactory> AuthoringService<D, C, F> {
    pub(super) async fn publish_replay(
        &self,
        r: &Request,
        directory: &DirectorySnapshot,
        replay: &RequestReplay,
    ) -> Result<Option<StoredResponse>, Error> {
        match self
            .directory
            .lookup_replay(&directory.org_id, directory.revision, replay)
            .await
            .map_err(|_| error(r, 503, "storage.unavailable"))?
        {
            ReplayResult::Applied(response) => Ok(Some(response)),
            ReplayResult::Missing => Ok(None),
            ReplayResult::KeyReused => Err(error(r, 409, "request.idempotency_key_reused")),
            ReplayResult::Conflict => Err(error(r, 409, "directory.concurrent_change")),
        }
    }

    pub(super) async fn waiting_reviews<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
    ) -> Result<StoredResponse, Error> {
        let (record, directory, now) = self.authenticate(r).await?;
        if !r.is_browser_session() {
            return Err(error(r, 403, "auth.forbidden"));
        }
        let owner = credential(r, &record)?.key();
        let bad = || error(r, 400, "request.invalid_query");
        let own = match r.query.get("view").map(String::as_str) {
            None | Some("review") => false,
            Some("mine") => true,
            _ => return Err(bad()),
        };
        let limit = r
            .query
            .get("limit")
            .map_or(Ok(25), |v| v.parse::<usize>())
            .map_err(|_| bad())?;
        if !(1..=100).contains(&limit) {
            return Err(bad());
        }
        let selected = r.query.get("project");
        let binding = runbook_core::git_sync::git_digest(
            json!([directory.org_id, owner, own, selected])
                .to_string()
                .as_bytes(),
        );
        let mut after = r
            .query
            .get("cursor")
            .map(|cursor| cursor.strip_prefix(&format!("{binding}:")).ok_or_else(bad))
            .transpose()?;
        let mut items = vec![];
        let mut last = None;
        for project in directory.projects.keys() {
            if directory.archived_projects.contains(project)
                || selected.is_some_and(|p| p != project.as_str())
            {
                continue;
            }
            let Ok(principal) =
                authorize_scope(r, &record, &directory, now, project, Scope::RunbooksPublish)
            else {
                continue;
            };
            if authorize_scope(r, &record, &directory, now, project, Scope::RunbooksRead).is_err() {
                continue;
            }
            let reviewer = admin(&principal, &directory, project);
            if !own && reviewer.is_none() {
                continue;
            }
            let store = self.factory.scoped(TenantScope {
                org_id: directory.org_id.clone(),
                project_id: project.clone(),
            });
            if own {
                let policy = store
                    .functions()
                    .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?
                    .function_policy()
                    .await
                    .map_err(|e| function_error(r, e))?;
                if !publish_role(&record, &directory, project, &policy) {
                    continue;
                }
            }
            let policy = store
                .publish_policy()
                .await
                .map_err(|e| store_error(r, e))?;
            let mut before = None;
            loop {
                let rows = store
                    .publish_proposals(ProposalQuery {
                        id: None,
                        owner: own.then(|| owner.clone()),
                        status: Some(ProposalStatus::Open),
                        limit: 100,
                        before,
                    })
                    .await
                    .map_err(|e| store_error(r, e))?;
                let more = rows.len() == 100;
                before = rows.last().map(|v| (v.created_at, v.proposal_id.clone()));
                for row in rows {
                    if row.status != ProposalStatus::Open || row.expires_at <= now {
                        continue;
                    }
                    let Some(book) = store
                        .catalog()
                        .read_runbook(&row.intent.runbook_id)
                        .await
                        .map_err(|e| store_error(r, e))?
                    else {
                        continue;
                    };
                    if !own {
                        if book.archived {
                            continue;
                        }
                        let token = match &row.intent.credential {
                            SubmitterCredential::Token { id } if policy.independent_review => Some(
                                backends
                                    .token_metadata(&directory.org_id, id)
                                    .await
                                    .map_err(|_| error(r, 503, "storage.unavailable"))?,
                            ),
                            _ => None,
                        };
                        if policy.refuses_reviewer(
                            &row.intent,
                            reviewer.as_ref().expect("checked above"),
                            token.as_ref(),
                        ) {
                            continue;
                        }
                    }
                    let position = format!("{project}:{}", row.proposal_id);
                    if let Some(cursor) = after {
                        if cursor == position {
                            after = None;
                        }
                        continue;
                    }
                    if items.len() == limit {
                        return Ok(response(200, json!({"items":items,"next_cursor":last})));
                    }
                    last = Some(format!("{binding}:{position}"));
                    items.push(json!({"project_id":project,"runbook_id":book.runbook_id,"slug":book.slug,"proposal_id":row.proposal_id,"expires_at":row.expires_at,"action":if own{"withdraw"}else{"review"}}));
                }
                if !more {
                    break;
                }
            }
        }
        if after.is_some() {
            return Err(error(r, 400, "request.invalid_cursor"));
        }
        Ok(response(200, json!({"items":items,"next_cursor":null})))
    }
    pub(super) async fn publication_routes<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        params: &BTreeMap<String, String>,
    ) -> Result<StoredResponse, Error> {
        let (record, directory, now) = self.authenticate(r).await?;
        let (_, project) = self.tenant(r, &directory, params).await?;
        let project = project.ok_or_else(|| error(r, 404, "resource.not_found"))?;
        let scope = TenantScope {
            org_id: directory.org_id.clone(),
            project_id: project.clone(),
        };
        let store = self.factory.scoped(scope.clone());
        if r.path.ends_with("/publish-policy") {
            let principal =
                authorize_scope(r, &record, &directory, now, &project, Scope::ProjectAdmin)?;
            let user = admin(&principal, &directory, &project)
                .ok_or_else(|| error(r, 403, "auth.forbidden"))?;
            let policy = store
                .publish_policy()
                .await
                .map_err(|e| store_error(r, e))?;
            if r.method == "GET" {
                return Ok(StoredResponse {
                    status: 200,
                    etag: Some(policy.etag()),
                    body: json!(policy),
                });
            }
            require_browser_mfa(r, &directory, now, true)?;
            require_match(r, &policy.etag(), "publish.policy_changed")?;
            let change: PolicyChange = parse(r, &r.body)?;
            let command = PublishCommand::SetPolicy {
                expected: policy.revision,
                mode: change.agent_publish,
                independent_review: change
                    .independent_review
                    .unwrap_or(policy.independent_review),
                user,
                actor_credential: credential(r, &record)?,
            };
            return store
                .commit_authoring(
                    directory.revision,
                    None,
                    AuthoringCommand::PublishReview(Box::new(command)),
                )
                .await
                .map_err(|e| publish_error(r, e));
        }

        let id = params.get("proposal");
        let withdraw = r.path.ends_with("/withdraw");
        let principal = authorize_scope(
            r,
            &record,
            &directory,
            now,
            &project,
            Scope::RunbooksPublish,
        )
        .map_err(|e| {
            if id.is_some() && (r.method == "GET" || withdraw) && e.status == 403 {
                error(r, 404, "resource.not_found")
            } else {
                e
            }
        })?;
        let credential = credential(r, &record)?;
        let approver = admin(&principal, &directory, &project).filter(|_| r.is_browser_session());
        if r.method == "GET" {
            let owner = approver.is_none().then(|| credential.key());
            let functions = store
                .functions()
                .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?;
            let policy = functions
                .function_policy()
                .await
                .map_err(|e| function_error(r, e))?;
            if approver.is_none() && !publish_role(&record, &directory, &project, &policy) {
                return Err(error(
                    r,
                    if id.is_some() { 404 } else { 403 },
                    if id.is_some() {
                        "resource.not_found"
                    } else {
                        "function.publish_forbidden"
                    },
                ));
            }
            let mut query = ProposalQuery {
                owner,
                id: id.cloned(),
                limit: 1,
                ..Default::default()
            };
            if id.is_none() {
                query = list_query(r, query)?;
            }
            let limit = query.limit as usize;
            let mut items = store
                .publish_proposals(query)
                .await
                .map_err(|e| store_error(r, e))?;
            if id.is_some() {
                return items
                    .first()
                    .map(|proposal| response(200, proposal.view(true)))
                    .ok_or_else(|| error(r, 404, "resource.not_found"));
            }
            let next_cursor = if items.len() == limit {
                items.pop();
                items
                    .last()
                    .map(|p| format!("{}:{}", p.created_at, p.proposal_id))
            } else {
                None
            };
            return Ok(response(
                200,
                json!({
                    "items":items.iter().map(|proposal| proposal.view(false)).collect::<Vec<_>>(),
                    "next_cursor":next_cursor,
                }),
            ));
        }

        let id = id.ok_or_else(|| error(r, 404, "resource.not_found"))?;
        if withdraw {
            if !r.body.is_null() && r.body != json!({}) {
                return Err(error(r, 422, "request.invalid"));
            }
            // The state transition itself is idempotent. Standard route MFA
            // applies to both the owner and a browser project admin.
            let command = PublishCommand::Withdraw {
                id: id.clone(),
                credential,
                approver,
            };
            return store
                .commit_authoring(
                    directory.revision,
                    None,
                    AuthoringCommand::PublishReview(Box::new(command)),
                )
                .await
                .map_err(|e| publish_error(r, e))
                .and_then(|answer| decision_response(r, answer));
        }
        if !r.is_browser_session() {
            return Err(error(r, 403, "auth.browser_session_required"));
        }
        let user = approver.ok_or_else(|| error(r, 403, "auth.forbidden"))?;
        require_browser_mfa(r, &directory, now, true)?;
        let reject = r.path.ends_with("/reject");
        let action = if reject { "reject" } else { "approve" };
        let decision: Decision = parse(r, &r.body)?;
        if (!reject && decision.reason.is_some())
            || decision
                .reason
                .as_ref()
                .is_some_and(|reason| reason.len() > 2048)
        {
            return Err(error(r, 422, "request.invalid"));
        }
        let replay = replay(
            r,
            &credential,
            format!("publish.proposal:{project}:{id}:{action}"),
        )?;
        if let Some(saved) = self.publish_replay(r, &directory, &replay).await? {
            return decision_response(r, saved);
        }
        let proposal = store
            .publish_proposals(ProposalQuery {
                id: Some(id.clone()),
                limit: 1,
                ..Default::default()
            })
            .await
            .map_err(|e| store_error(r, e))?
            .into_iter()
            .next()
            .ok_or_else(|| error(r, 404, "resource.not_found"))?;
        let digest = decision.review_digest.clone();
        let decision = if reject {
            ProposalDecision::Reject {
                reason: decision
                    .reason
                    .map(|reason| runbook_core::redact::redact_lines(vec![reason]).join("\n")),
            }
        } else if proposal.status != ProposalStatus::Open {
            ProposalDecision::Stale {
                code: "publish.proposal_closed".into(),
            }
        } else {
            if decision.review_digest != proposal.intent.review_digest {
                return Err(error(r, 409, "publish.proposal_stale"));
            }
            // The store refuses the approval if the policy changed since
            // the proposal, so reading it here is enough.
            let policy = store
                .publish_policy()
                .await
                .map_err(|e| store_error(r, e))?;
            let token = match &proposal.intent.credential {
                SubmitterCredential::Token { id } if policy.independent_review => Some(
                    backends
                        .token_metadata(&directory.org_id, id)
                        .await
                        .map_err(|_| error(r, 503, "storage.unavailable"))?,
                ),
                _ => None,
            };
            if policy.refuses_reviewer(&proposal.intent, &user, token.as_ref()) {
                return Err(error(r, 403, "publish.independent_review_required"));
            }
            Box::pin(self.revalidate_proposal(
                backends,
                r,
                &directory,
                &scope,
                &store,
                &proposal.intent,
                &proposal.review,
                now,
            ))
            .await?
        };
        let candidates = match &decision {
            ProposalDecision::Approve(p) => slack_candidate(&proposal.intent.runbook_id, &p.source)
                .into_iter()
                .collect(),
            _ => vec![],
        };
        let command = PublishCommand::Decide {
            id: id.clone(),
            digest,
            user,
            actor_credential: credential,
            decision,
        };
        let answer = store
            .commit_authoring(
                directory.revision,
                Some(replay),
                AuthoringCommand::PublishReview(Box::new(command)),
            )
            .await;
        if matches!(
            answer,
            Err(StoreError::InvalidBatch("slack_app.unavailable"))
        ) {
            return Err(slack_unavailable(r, &store, &candidates, &record, &directory, now).await);
        }
        if matches!(
            answer,
            Err(StoreError::InvalidBatch("slack_trigger.overlap"))
        ) {
            return Err(slack_overlap(r, &store, &candidates, &record, &directory, now).await);
        }
        decision_response(r, answer.map_err(|e| publish_error(r, e))?)
    }

    #[allow(clippy::too_many_arguments)]
    async fn revalidate_proposal<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        directory: &DirectorySnapshot,
        scope: &TenantScope,
        store: &F::Store,
        intent: &PublishIntent,
        review: &Value,
        now: i64,
    ) -> Result<ProposalDecision, Error> {
        let stale = |code: &str| Ok(ProposalDecision::Stale { code: code.into() });
        if intent.classifier_version != CLASSIFIER_VERSION {
            return stale("publish.classifier_changed");
        }
        if store
            .publish_policy()
            .await
            .map_err(|e| store_error(r, e))?
            .revision
            != intent.publish_policy_revision
        {
            return stale("publish.policy_changed");
        }
        let functions = store
            .functions()
            .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?;
        let policy = functions
            .function_policy()
            .await
            .map_err(|e| function_error(r, e))?;
        if policy.revision != intent.function_policy_revision {
            return stale("function.policy_changed");
        }
        let mut oauth = None;
        let record = match &intent.credential {
            SubmitterCredential::Token { id } => self
                .credentials
                .find_by_id(id)
                .await
                .map_err(|_| error(r, 503, "storage.unavailable"))?,
            SubmitterCredential::OAuthGrant { id } => {
                let found = backends
                    .auth_internal(
                        "oauth/publish-submitter",
                        json!({"grant_id":id,"proof":intent.oauth_proof}),
                    )
                    .await
                    .map_err(|_| error(r, 503, "auth.unavailable"))?;
                if let Some(mut session) = found
                    .as_ref()
                    .and_then(crate::session::parse_session)
                    .filter(|s| {
                        s.scopes.is_some()
                            && s.email_verified
                            && s.publication_session_id.as_ref() == Some(id)
                    })
                {
                    match crate::session::link(backends, &mut session).await {
                        Ok(()) => oauth = Some(session),
                        Err((503, code)) => return Err(error(r, 503, code)),
                        Err(_) => return stale("auth.invalid_credential"),
                    }
                }
                oauth
                    .as_ref()
                    .and_then(|s: &ResolvedSession| s.principal.as_deref().cloned())
            }
            SubmitterCredential::Browser { .. } | SubmitterCredential::OAuth { .. } => None,
        };
        let Some(record) = record.filter(|record| {
            record.principal == intent.proposer
                && publish_role(record, directory, &scope.project_id, &policy)
        }) else {
            return stale("auth.invalid_credential");
        };
        if let Some(session) = oauth.as_ref()
            && let CredentialPrincipal::User { user_id, .. } = &record.principal
            && directory.users.get(user_id).is_some_and(|user| {
                crate::mfa::partial(session, directory.security, user.role, now)
            })
        {
            return stale("auth.mfa_required");
        }
        if authorize(
            &record,
            directory,
            now,
            &scope.project_id,
            Scope::RunbooksPublish,
        )
        .is_err()
        {
            return stale("auth.invalid_credential");
        }
        let reviewed = Box::pin(self.prepare_publication(
            backends,
            r,
            directory,
            scope,
            store,
            &intent.runbook_id,
            &policy,
            &record,
            intent.credential.clone(),
            now,
            Some(intent.draft_revision),
            Some(intent.snapshot_digest),
        ))
        .await;
        match reviewed {
            Ok(Ok(rebuilt)) if rebuilt.intent.review_digest == intent.review_digest => {
                review::catalog_snapshot(r, store, &rebuilt.publication).await?;
                Ok(ProposalDecision::Approve(Box::new(rebuilt.publication)))
            }
            Ok(Err(blocked)) => {
                let problem = review::blocked_review(r, &blocked);
                match problem.body["code"].as_str() {
                    Some("spec.function_image_retired") => stale("spec.function_image_retired"),
                    Some("spec.function_runner_unavailable") => Err(problem),
                    _ if blocked.body["blockers"]
                        .as_array()
                        .into_iter()
                        .flatten()
                        .any(|blocker| {
                            matches!(
                                blocker["code"].as_str(),
                                Some(
                                    "function.binding_unavailable"
                                        | "function.writes_blocked"
                                        | "function.beta_disabled"
                                )
                            )
                        }) =>
                    {
                        stale("function.review_stale")
                    }
                    _ => Err(problem),
                }
            }
            Ok(Ok(rebuilt)) => stale(invalidated_by(
                intent,
                review,
                &rebuilt.intent,
                &rebuilt.review,
            )),
            Err(err)
                if matches!(
                    err.body["code"].as_str(),
                    Some(
                        "resource.not_found"
                            | "runbook.git_managed"
                            | "function.review_stale"
                            | "catalog.draft_conflict"
                            | "function.policy_changed"
                            | "function.head_changed"
                            | "function.binding_changed"
                            | "auth.invalid_credential"
                            | "function.publish_forbidden"
                    )
                ) =>
            {
                stale(err.body["code"].as_str().expect("matched code"))
            }
            Err(err) => Err(err),
        }
    }
}

fn list_query(r: &Request, mut query: ProposalQuery) -> Result<ProposalQuery, Error> {
    let invalid = || error(r, 422, "request.invalid");
    query.limit = match r.query.get("limit") {
        Some(value) => value
            .parse::<u32>()
            .ok()
            .filter(|n| (1..=100).contains(n))
            .ok_or_else(invalid)?,
        None => 25,
    } + 1;
    if let Some(value) = r.query.get("status") {
        query.status = Some(serde_json::from_value(json!(value)).map_err(|_| invalid())?);
    }
    if let Some(cursor) = r.query.get("cursor") {
        let (ms, id) = cursor.split_once(':').ok_or_else(invalid)?;
        let timestamp = ms.parse().map_err(|_| invalid())?;
        if !id.starts_with("pp_") || id.len() > 64 {
            return Err(invalid());
        }
        query.before = Some((timestamp, id.to_owned()));
    }
    Ok(query)
}

pub(super) fn decision_response(
    r: &Request,
    answer: StoredResponse,
) -> Result<StoredResponse, Error> {
    if answer.status < 400 {
        return Ok(answer);
    }
    if answer.status == 429
        && let Some(seconds) = answer.body["retry_after"].as_u64()
    {
        return Err(rate_limited(r, seconds));
    }
    let code = answer.body["code"]
        .as_str()
        .unwrap_or("publish.proposal_stale");
    let mut problem = error(r, answer.status, code);
    if let Some(reason) = answer.body.get("reason_code") {
        problem.body["reason_code"] = reason.clone();
    }
    Err(problem)
}
