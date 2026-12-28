//! R0-4: runner claims and release grants (runner design §6.3, §7.5).
//!
//! A runner-targeted step is claimed only with the claim token of a runner
//! in its agent's group; the claim re-checks the agent's current ceiling
//! (refused with `claim.outside_ceiling` and a recorded waiting reason
//! when the step no longer fits) and pins the agent version. A grant is a
//! JWT bound to the runner's live claim: its `exp` is the lease deadline,
//! and it is refused once the claim moved on (`grant.claim_moved`), a
//! person took the step over, or the lease lapsed (`grant.lease_expired`).
//! A credential grant must be within the step's `connections` narrowing
//! and the agent's published ceiling, and records `CredentialReleased`
//! with its delivery mode. No secret value ever passes through here.
use crate::{
    actor::{ActorError, ActorPrincipal, ActorWork, Replay},
    runners::RunnerPrincipal,
    session::SessionStore,
    signing::{GRANT_TYP, GrantClaims, JwtSigner, KeyPurpose, KeyRing},
};
use runbook_engine::{AgentTargetRef, Event};
use runbook_model::{
    ActorRef, AgentDirectoryEntry, AgentStatus, ClaimId, ClaimRef, ClaimRequest, Delivery,
    GrantKind, GrantRequest, RunnerGroupId, RunnerKind, StepRunId, StepStatus,
};
use runbook_spec::ir::{NodeKind, Task};

/// A signed grant and its expiry (the lease deadline, epoch ms).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SignedGrant {
    pub grant: String,
    pub expires_at_ms: i64,
}

struct WorkPolicy<'a> {
    target: Option<&'a runbook_spec::ir::AgentTarget>,
    limits: Option<&'a runbook_spec::ir::AgentLimits>,
    connections: Option<&'a Vec<String>>,
    model_profile: Option<&'a str>,
    model_expression: bool,
    timeout_ms: Option<u64>,
    destructive: bool,
    decision: bool,
}

fn policy_of<'a, S: SessionStore>(
    work: &'a ActorWork<S>,
    step_run_id: &StepRunId,
) -> Result<WorkPolicy<'a>, ActorError> {
    let step = &work.runtime.state.steps[work.step_index(step_run_id)?];
    let node = work
        .runtime
        .state
        .node(&step.step_id)
        .ok_or(ActorError::rejected("step.not_found"))?;
    match &node.kind {
        NodeKind::Task(task) => Ok(WorkPolicy {
            target: task.agent_target.as_ref(),
            limits: task.agent_limits.as_ref(),
            connections: task.connections.as_ref(),
            model_profile: step.runner.model_profile.as_deref().or_else(|| {
                task.agent_limits
                    .as_ref()
                    .and_then(runbook_spec::ir::AgentLimits::literal_model)
            }),
            model_expression: task
                .agent_limits
                .as_ref()
                .and_then(runbook_spec::ir::AgentLimits::model_expression)
                .is_some(),
            timeout_ms: node.timeout.map(|duration| duration.millis),
            destructive: task.destructive,
            decision: false,
        }),
        NodeKind::Approval(approval) => Ok(WorkPolicy {
            target: approval.agent_target.as_ref(),
            limits: approval.agent_limits.as_ref(),
            connections: None,
            model_profile: approval
                .agent_limits
                .as_ref()
                .and_then(|limits| limits.model.as_deref()),
            model_expression: false,
            timeout_ms: None,
            destructive: false,
            decision: true,
        }),
        _ => Err(ActorError::rejected("step.not_task")),
    }
}

/// The runner agent resolved for a task or approval.
pub fn target_agent<S: SessionStore>(
    work: &ActorWork<S>,
    step_run_id: &StepRunId,
) -> Result<Option<String>, ActorError> {
    let index = work.step_index(step_run_id)?;
    Ok(match &work.runtime.state.steps[index].runner.target {
        Some(AgentTargetRef::Runner { agent_id }) => Some(agent_id.clone()),
        Some(AgentTargetRef::External(_) | AgentTargetRef::Function { .. }) => None,
        None => match policy_of(work, step_run_id)?.target {
            Some(runbook_spec::ir::AgentTarget::Runner { agent_id, .. }) => Some(agent_id.clone()),
            _ => None,
        },
    })
}

/// The directory entry a runner's claim of a step works for: the step's
/// `agent`, in the claiming runner's group and of its kind, in the run's
/// project, and active. A grant (first and renewal) requires it, and the
/// claimed step read asks the same question, so the two cannot disagree on
/// what the step is (Anthropic runner §6.6).
pub fn claimed_entry<'a>(
    entry: Option<&'a AgentDirectoryEntry>,
    agent: &str,
    runner_group: &runbook_model::RunnerGroupId,
    runner_kind: RunnerKind,
    project: &runbook_model::ProjectId,
) -> Option<&'a AgentDirectoryEntry> {
    entry.filter(|e| {
        e.agent_id == agent
            && e.group_id == *runner_group
            && e.ceiling.runner_kind.unwrap_or_default() == runner_kind
            && e.project_id == *project
            && e.status == AgentStatus::Active
    })
}

/// Anthropic runner §6.6: the Anthropic vaults a step's sessions get, for a
/// step whose agent runs on the Anthropic runner: its runbook's
/// `spec.vaults`, or the project's `default` vault when it names none.
/// `None` for any other step (native runner agents and external agents).
pub fn anthropic_vaults(
    ir: &runbook_spec::ir::NormalizedRunbook,
    entry: Option<&AgentDirectoryEntry>,
) -> Option<Vec<String>> {
    (entry?.ceiling.runner_kind == Some(RunnerKind::Anthropic)).then(|| {
        if ir.vaults.is_empty() {
            vec![runbook_model::DEFAULT_VAULT.to_owned()]
        } else {
            ir.vaults.clone()
        }
    })
}

/// Whether the step still fits the agent's current ceiling (§6.3: limits,
/// model profile, hosts, credentials and destructive reach).
pub fn fits_ceiling(task: &Task, entry: &AgentDirectoryEntry) -> bool {
    fits_policy(
        &WorkPolicy {
            target: task.agent_target.as_ref(),
            limits: task.agent_limits.as_ref(),
            connections: task.connections.as_ref(),
            model_profile: task
                .agent_limits
                .as_ref()
                .and_then(runbook_spec::ir::AgentLimits::literal_model),
            model_expression: false,
            timeout_ms: None,
            destructive: task.destructive,
            decision: false,
        },
        entry,
    )
}

fn fits_policy(policy: &WorkPolicy<'_>, entry: &AgentDirectoryEntry) -> bool {
    let ceiling = &entry.ceiling;
    let empty = runbook_spec::ir::AgentLimits::default();
    let limits = policy.limits.unwrap_or(&empty);
    let model = policy
        .model_profile
        .is_none_or(|model| ceiling.profiles.iter().any(|p| p == model));
    let cost = limits
        .max_cost_usd
        .is_none_or(|c| c <= ceiling.max_cost_usd);
    let tokens = limits.max_tokens.is_none_or(|t| t <= ceiling.max_tokens);
    let hosts = limits
        .network
        .iter()
        .flatten()
        .all(|h| ceiling.hosts.iter().any(|c| &c.host == h));
    let credentials = policy
        .connections
        .into_iter()
        .flatten()
        .all(|id| ceiling.credentials.iter().any(|c| &c.id == id));
    let reach = runbook_model::RunnerLabel::Destructive
        != ceiling
            .tools
            .iter()
            .map(|t| t.label)
            .chain(
                ceiling
                    .credentials
                    .iter()
                    .filter(|c| {
                        c.delivery.contains(&Delivery::Model)
                            || policy
                                .connections
                                .as_ref()
                                .is_none_or(|ids| ids.contains(&c.id))
                    })
                    .map(|c| c.label),
            )
            .chain(
                ceiling
                    .hosts
                    .iter()
                    .filter(|h| {
                        limits
                            .network
                            .as_ref()
                            .is_none_or(|hosts| hosts.contains(&h.host))
                    })
                    .map(|h| h.label),
            )
            .max()
            .unwrap_or(runbook_model::RunnerLabel::Read)
        || policy.destructive
        || policy.decision;
    model && cost && tokens && hosts && credentials && reach
}

/// Record why a ready step waits (once per reason) and commit.
async fn record_waiting<S: SessionStore>(
    mut work: ActorWork<S>,
    step_run_id: &StepRunId,
    reason: &str,
    detail: Option<&str>,
) -> Result<(), ActorError> {
    let index = work.step_index(step_run_id)?;
    let step = &work.runtime.state.steps[index];
    if (step.status != StepStatus::Ready
        && !runbook_engine::decision_open(&work.runtime.state, step))
        || (step.runner.waiting_reason.as_deref() == Some(reason)
            && step.runner.waiting_detail.as_deref() == detail)
    {
        return Ok(());
    }
    work.append(
        Event::StepWaiting {
            step_run_id: step_run_id.clone(),
            reason: reason.to_owned(),
            detail: detail.map(str::to_owned),
        },
        ActorRef::System,
    )?;
    work.settle()?;
    work.commit(vec![]).await?;
    Ok(())
}

fn decision_profile<'a>(
    policy: &WorkPolicy<'_>,
    entry: &'a AgentDirectoryEntry,
) -> Option<(&'a String, &'a String)> {
    let profile = match policy.model_profile {
        Some(name) => entry.ceiling.profile_models.get_key_value(name)?,
        None => entry
            .ceiling
            .profile_models
            .get_key_value(entry.ceiling.profiles.first()?)?,
    };
    Some(profile)
}

/// A runner's claim of a step: the step must target an agent of the
/// runner's group and the run's project, active and still within its
/// current ceiling. The claim
/// pins the agent's current version.
#[allow(clippy::too_many_arguments)]
pub async fn runner_claim<S: SessionStore>(
    mut work: ActorWork<S>,
    runner: &RunnerPrincipal,
    decision_supported: bool,
    entry: Option<&AgentDirectoryEntry>,
    principal: &ActorPrincipal,
    step_run_id: &StepRunId,
    request: &ClaimRequest,
    claim_id: ClaimId,
    replay: Option<&Replay>,
    trace_id: Option<String>,
) -> Result<ClaimRef, ActorError> {
    let agent = target_agent(&work, step_run_id)?;
    let mut policy = policy_of(&work, step_run_id)?;
    if policy.model_expression {
        // The claim path checks the expression after validating the claimant.
        policy.model_profile = None;
    }
    let entry = match (agent, entry) {
        (Some(agent), Some(entry))
            if entry.agent_id == agent
                && Some(&entry.group_id) == runner.group_id.as_ref()
                && entry.project_id == work.runtime.scope.project_id
                && entry.ceiling.runner_kind.unwrap_or_default() == runner.kind =>
        {
            entry
        }
        _ => return Err(ActorError::rejected("claim.wrong_runner")),
    };
    if work
        .runtime
        .state
        .draft_test
        .as_ref()
        .is_some_and(|test| !test.pinned(entry))
    {
        return Err(ActorError::rejected("test.connection_unverified"));
    }
    if entry.status != AgentStatus::Active {
        record_waiting(work, step_run_id, "agent_paused", None).await?;
        return Err(ActorError::rejected("claim.agent_paused"));
    }
    if !fits_policy(&policy, entry) {
        record_waiting(work, step_run_id, "agent_outside_ceiling", None).await?;
        return Err(ActorError::rejected("claim.outside_ceiling"));
    }
    // §6.5 rule 2: publish proved an approval precedes a destructive step
    // on every path; the claim checks a person actually decided it in
    // this run, with an option permitted by the approval's `approves` list when declared.
    let index = work.step_index(step_run_id)?;
    if policy.destructive
        && !runbook_engine::person_approved(&work.runtime.state, &work.runtime.state.steps[index])
    {
        return Err(ActorError::rejected("claim.approval_missing"));
    }
    if policy.decision {
        if !decision_supported {
            return Err(ActorError::rejected("runner.decision_unsupported"));
        }
        let runner_id = runner
            .runner_id
            .as_ref()
            .ok_or(ActorError::rejected("claim.wrong_runner"))?;
        if request.take_over {
            return Err(ActorError::rejected("claim.wrong_runner"));
        }
        let Some((_, model)) = decision_profile(&policy, entry) else {
            record_waiting(
                work,
                step_run_id,
                "agent_outside_ceiling",
                Some("Decision model unavailable"),
            )
            .await?;
            return Err(ActorError::rejected("claim.outside_ceiling"));
        };
        work.runner_trace = trace_id;
        return crate::decisions::claim_decision(
            work,
            runner_id,
            entry,
            model,
            step_run_id,
            claim_id,
            replay,
        )
        .await;
    }
    work.runner_profiles = policy
        .model_expression
        .then(|| entry.ceiling.profiles.clone());
    work.runner_pin = Some(entry.version_id.clone());
    work.runner_trace = trace_id;
    crate::claims::claim_step(work, principal, step_run_id, request, claim_id, replay).await
}

/// The principal key a runner's claim is held under.
pub fn runner_key(runner_id: &runbook_model::RunnerId) -> String {
    format!("runner:{runner_id}")
}

/// What a grant needs beside the record.
pub struct GrantContext<'a> {
    /// The install's release token holder.
    pub runner: &'a RunnerPrincipal,
    /// Group and kind of the requested runner, if it belongs to the install.
    pub runner_assignment: Option<(RunnerGroupId, RunnerKind)>,
    pub decision_supported: bool,
    pub entry: Option<&'a AgentDirectoryEntry>,
    pub keys: &'a KeyRing,
    pub issuer: &'a str,
    pub jti: String,
}

/// Issue (or renew) a grant for the runner's live claim of a step.
pub async fn issue<S: SessionStore>(
    work: ActorWork<S>,
    context: GrantContext<'_>,
    step_run_id: &StepRunId,
    request: &GrantRequest,
) -> Result<SignedGrant, ActorError> {
    let not_allowed = || ActorError::rejected("grant.not_allowed");
    let moved = || ActorError::rejected("grant.claim_moved");
    let (runner_group, runner_kind) = context.runner_assignment.ok_or_else(not_allowed)?;
    let claim = work
        .snapshot
        .claims
        .get(step_run_id)
        .cloned()
        .ok_or_else(moved)?;
    let index = work.step_index(step_run_id)?;
    let policy = policy_of(&work, step_run_id)?;
    let step = &work.runtime.state.steps[index];
    if (policy.decision && !context.decision_supported)
        || (policy.model_expression && policy.model_profile.is_none())
    {
        return Err(not_allowed());
    }
    if claim.released
        || claim.claim_id != request.claim_id
        || claim.generation != request.generation
        || claim.session.principal != runner_key(&request.runner_id)
        || if policy.decision {
            runbook_engine::admit_decision(&work.runtime.state, step, work.at_ms()).is_err()
                || step
                    .approval
                    .as_ref()
                    .and_then(|a| a.decision_lease.as_ref())
                    .is_none_or(|lease| lease.lease_id != claim.claim_id)
        } else {
            step.status != StepStatus::Claimed
        }
    {
        return Err(moved());
    }
    let deadline = claim.lease_deadline_at_ms.ok_or_else(moved)?;
    let deadline = work
        .record
        .draft_test
        .as_ref()
        .map_or(deadline, |test| deadline.min(test.expires_at_ms));
    if deadline <= work.at_ms() {
        return Err(ActorError::rejected("grant.lease_expired"));
    }
    // The agent as it is now: still the run project's, active, and the
    // step still within its current ceiling (first grant and renewal).
    let agent = target_agent(&work, step_run_id)?.ok_or_else(not_allowed)?;
    let entry = claimed_entry(
        context.entry,
        &agent,
        &runner_group,
        runner_kind,
        &work.runtime.scope.project_id,
    )
    .filter(|e| {
        fits_policy(&policy, e)
            && work
                .runtime
                .state
                .draft_test
                .as_ref()
                .is_none_or(|test| test.pinned(e))
    })
    .ok_or_else(not_allowed)?;
    let agent_version = step
        .runner
        .agent_version_id
        .clone()
        .unwrap_or_else(|| entry.version_id.clone());
    let decision_model = if policy.decision {
        let (profile, model) = decision_profile(&policy, entry).ok_or_else(not_allowed)?;
        if !matches!(&claim.owner, ActorRef::Agent { model: Some(pinned), .. } if pinned == model) {
            return Err(not_allowed());
        }
        Some((profile.clone(), model.clone()))
    } else {
        None
    };
    let mut claims = GrantClaims {
        iss: context.issuer.to_owned(),
        aud: format!("runner:{}", request.runner_id),
        sub: step_run_id.to_string(),
        kind: request.kind,
        claim_id: claim.claim_id.to_string(),
        generation: claim.generation,
        runner_id: request.runner_id.to_string(),
        group_id: runner_group.to_string(),
        agent_id: entry.agent_id.clone(),
        agent_version,
        function: None,
        operation: None,
        project_id: work.runtime.scope.project_id.to_string(),
        destructive: policy.destructive,
        reach: policy.decision.then_some(runbook_model::RunnerLabel::Read),
        network: if policy.decision {
            Some(
                entry
                    .ceiling
                    .hosts
                    .iter()
                    .filter(|h| h.label == runbook_model::RunnerLabel::Read)
                    .map(|h| h.host.clone())
                    .collect(),
            )
        } else {
            policy.limits.and_then(|limits| limits.network.clone())
        },
        connections: if policy.decision {
            Some(
                entry
                    .ceiling
                    .credentials
                    .iter()
                    .filter(|c| c.label == runbook_model::RunnerLabel::Read)
                    .map(|c| c.id.clone())
                    .collect(),
            )
        } else {
            policy.connections.cloned()
        },
        model_profile: decision_model
            .as_ref()
            .map(|(profile, _)| profile.clone())
            .or_else(|| policy.model_profile.map(str::to_owned)),
        model_id: decision_model.map(|(_, model)| model),
        max_tokens: policy.limits.and_then(|limits| limits.max_tokens),
        timeout_ms: policy.timeout_ms,
        step_deadline_ms: step.deadline_at_ms,
        credential_id: None,
        credential_version: None,
        delivery: None,
        anthropic_vaults: (request.kind == GrantKind::Capability)
            .then(|| anthropic_vaults(work.runtime.state.compiled().ir(), Some(entry)))
            .flatten(),
        iat: work.at_ms() / 1000,
        exp: deadline / 1000,
        jti: context.jti,
    };
    match request.kind {
        GrantKind::Capability => {
            if request.credential_id.is_some()
                || request.credential_version.is_some()
                || request.delivery.is_some()
            {
                return Err(ActorError::rejected("request.invalid"));
            }
        }
        GrantKind::Credential => {
            let (Some(credential), Some(version), Some(delivery)) = (
                request.credential_id.as_ref(),
                request.credential_version,
                request.delivery,
            ) else {
                return Err(ActorError::rejected("request.invalid"));
            };
            let in_ceiling = entry.ceiling.credentials.iter().any(|c| {
                &c.id == credential
                    && c.delivery.contains(&delivery)
                    && ((!policy.decision && work.record.draft_test.is_none())
                        || c.label == runbook_model::RunnerLabel::Read)
            });
            let in_step = delivery == Delivery::Model
                || claims
                    .connections
                    .as_ref()
                    .is_none_or(|ids| ids.contains(credential));
            if !in_ceiling || !in_step {
                return Err(not_allowed());
            }
            claims.credential_id = Some(credential.clone());
            claims.credential_version = Some(version);
            claims.delivery = Some(delivery);
        }
    }
    let grant = context
        .keys
        .sign(KeyPurpose::Grant, GRANT_TYP, &claims)
        .map_err(|_| ActorError::rejected("signing.unavailable"))?;
    record_release(work, step_run_id, request).await?;
    Ok(SignedGrant {
        grant,
        expires_at_ms: deadline,
    })
}

/// Commit a validated credential grant before handing the signed token to
/// the vault. Both agent and function grants need this proof for revocation.
pub async fn record_release<S: SessionStore>(
    mut work: ActorWork<S>,
    step_run_id: &StepRunId,
    request: &GrantRequest,
) -> Result<(), ActorError> {
    if request.kind != GrantKind::Credential {
        return Ok(());
    }
    let (Some(credential), Some(version), Some(delivery)) = (
        request.credential_id.as_ref(),
        request.credential_version,
        request.delivery,
    ) else {
        return Err(ActorError::rejected("request.invalid"));
    };
    let index = work.step_index(step_run_id)?;
    // One release per claim, credential, version and delivery: a
    // renewal of a live release records nothing new.
    let renewal = work.runtime.state.steps[index]
        .runner
        .releases
        .iter()
        .any(|r| {
            r.revoked.is_none()
                && r.claim_id.as_ref() == Some(&request.claim_id)
                && &r.credential_id == credential
                && r.credential_version == version
                && r.delivery == delivery.as_str()
        });
    if renewal {
        return Ok(());
    }
    work.append(
        Event::CredentialReleased {
            step_run_id: step_run_id.clone(),
            credential_id: credential.clone(),
            credential_version: version,
            delivery: delivery.as_str().to_owned(),
            runner_id: request.runner_id.to_string(),
            claim_id: Some(request.claim_id.clone()),
        },
        ActorRef::System,
    )?;
    work.settle()?;

    match work.commit(vec![]).await? {
        crate::CommitResult::Committed(_) => Ok(()),
        crate::CommitResult::Conflict => Err(ActorError::rejected("grant.release_conflict")),
    }
}

/// Record a revocation of a credential released to the step.
pub async fn revoked<S: SessionStore>(
    mut work: ActorWork<S>,
    step_run_id: &StepRunId,
    credential_id: &str,
    reason: &str,
) -> Result<(), ActorError> {
    let index = work.step_index(step_run_id)?;
    let live = work.runtime.state.steps[index]
        .runner
        .releases
        .iter()
        .any(|r| r.credential_id == credential_id && r.revoked.is_none());
    if !live {
        return Ok(());
    }
    work.append(
        Event::CredentialRevoked {
            step_run_id: step_run_id.clone(),
            credential_id: credential_id.to_owned(),
            reason: reason.to_owned(),
        },
        ActorRef::System,
    )?;
    work.settle()?;
    work.commit(vec![]).await?;
    Ok(())
}

/// Record a waiting reason the runner's scheduler reported.
pub async fn waiting<S: SessionStore>(
    work: ActorWork<S>,
    step_run_id: &StepRunId,
    reason: &str,
    detail: Option<&str>,
) -> Result<(), ActorError> {
    record_waiting(work, step_run_id, reason, detail).await
}

/// Live checks for function work, used at claim and again at artifact and
/// release boundaries. The AST target, authenticated group and pin must agree.
pub fn function_target<'a, S: SessionStore>(
    work: &'a ActorWork<S>,
    step_run_id: &StepRunId,
) -> Option<(
    &'a runbook_spec::ir::Node,
    &'a Task,
    &'a runbook_spec::functions::FunctionStep,
)> {
    let step = work
        .runtime
        .state
        .steps
        .get(work.step_index(step_run_id).ok()?)?;
    let node = work.runtime.state.node(&step.step_id)?;
    let NodeKind::Task(task) = &node.kind else {
        return None;
    };
    Some((node, task, task.function.as_ref()?))
}

pub fn function_allowed<S: SessionStore>(
    work: &ActorWork<S>,
    step_run_id: &StepRunId,
    policy: &crate::function_store::FunctionPolicy,
    group_id: &RunnerGroupId,
) -> Result<(), ActorError> {
    let (_, task, target) = function_target(work, step_run_id)
        .ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?;
    let pin = target
        .execution
        .as_ref()
        .ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?;
    if !policy.enabled
        || policy.group_id.as_deref() != Some(group_id.as_str())
        || pin.group_id != group_id.as_str()
    {
        return Err(ActorError::rejected("function.policy_changed"));
    }
    if work.record.draft_test.is_some() && !read_only_task(task, None) {
        return Err(ActorError::rejected("test.write_connection"));
    }
    if policy.writes_blocked
        && pin
            .connections
            .values()
            .any(|binding| binding.permits_mutation)
    {
        return Err(ActorError::rejected("function.writes_blocked"));
    }
    let step = &work.runtime.state.steps[work.step_index(step_run_id)?];
    if task.destructive && !runbook_engine::person_approved(&work.runtime.state, step) {
        return Err(ActorError::rejected("claim.approval_missing"));
    }
    if step
        .deadline_at_ms
        .or(step.function_send_deadline_at_ms)
        .is_some_and(|deadline| deadline <= work.at_ms())
        || runbook_engine::authorize_at_deadline(&work.runtime.state, work.at_ms()).is_err()
    {
        return Err(ActorError::rejected("step.deadline_exceeded"));
    }
    Ok(())
}

pub fn retired_summary<S: SessionStore>(
    work: &ActorWork<S>,
    sr: &StepRunId,
) -> Result<String, ActorError> {
    let pin = &function_target(work, sr)
        .and_then(|(_, _, target)| target.execution.as_ref())
        .ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?
        .environment;
    Ok(format!(
        "Function Environment {} version {} is no longer available.",
        pin.environment_id, pin.environment_version
    ))
}

/// Explicit retirement applies to both custom and built-in Environments.
/// Only built-ins can also be retired by sustained absence from all catalogs.
/// Fail before issuing a claim or releasing credentials. A competing
/// claim or report must win over this observation of the ready step.
pub async fn fail_retired_function<S: SessionStore>(
    work: ActorWork<S>,
    sr: &StepRunId,
) -> Result<(), ActorError> {
    let summary = retired_summary(&work, sr)?;
    fail_ready_function(work, sr, summary).await
}

/// How many claims one function attempt may take. A claim released or
/// expired before its report (a restarted worker, a lost sandbox, a missed
/// lease) does not end the attempt, so the step is offered again; this
/// bounds how often, independently of the author's `retry` budget.
pub const FUNCTION_CLAIMS_PER_ATTEMPT: usize = 3;

/// Claims taken in the step's current attempt: `StepClaimed` events since
/// the attempt began. A report ends an attempt, and an operator resolving
/// an unknown receipt outcome starts the step over. Receipt recovery claims
/// (`FunctionRecoveryClaimed`) are authorized separately and not counted.
pub fn attempt_claims(events: &[runbook_engine::EventEnvelope], sr: &StepRunId) -> usize {
    events
        .iter()
        .fold(0, |claims, envelope| match &envelope.event {
            Event::StepClaimed { step_run_id, .. } if step_run_id == sr => claims + 1,
            Event::StepReported { step_run_id, .. }
            | Event::FunctionTransientReported { step_run_id, .. }
            | Event::FunctionReceiptResolved { step_run_id }
                if step_run_id == sr =>
            {
                0
            }
            _ => claims,
        })
}

pub fn claim_limit_summary() -> String {
    format!(
        "function.claim_limit: this attempt's claim was released or expired \
         {FUNCTION_CLAIMS_PER_ATTEMPT} times before the function reported, so the step \
         was not offered again. Check the runner's worker and sandbox controller logs \
         for this step run."
    )
}

/// Only these refusals are terminal. In particular a second claimant for
/// the same work must wait while the original owner is active.
pub fn refusal_summary(code: &str) -> Option<String> {
    let message = match code {
        "function.claim_limit" => return Some(claim_limit_summary()),
        "receipt.fingerprint_conflict" => {
            "Key already used for different work. Start a new run with a fresh key or change the key."
        }
        "receipt.result_expired" => {
            "The saved result expired. Verify the original operation before starting a new run with a fresh key."
        }
        "receipt.outcome_unknown" => {
            "The original operation's outcome is unknown. Ask an operator to resolve its receipt before trying again."
        }
        _ => return None,
    };
    Some(format!("{code}: {message}"))
}

/// No claim exists to append a log. Project receipt failures into the paged
/// step log in the same commit, independently of author evidence policies.
pub fn system_failure_log(event: &runbook_engine::EventEnvelope) -> Option<(&StepRunId, &str)> {
    let Event::StepReported {
        step_run_id,
        report,
    } = &event.event
    else {
        return None;
    };
    if event.actor != ActorRef::System || report.status != runbook_model::ReportStatus::Failed {
        return None;
    }
    let summary = report.summary.as_deref()?;
    summary
        .starts_with("receipt.")
        .then_some((step_run_id, summary))
}

/// Record a platform failure for a ready function step that no runner
/// claimed. A failure is never transient, so the author's retry policy
/// does not apply; `on_failure` does.
pub async fn fail_ready_function<S: SessionStore>(
    mut work: ActorWork<S>,
    sr: &StepRunId,
    summary: String,
) -> Result<(), ActorError> {
    if work.runtime.state.steps[work.step_index(sr)?].status != StepStatus::Ready {
        return Err(ActorError::rejected("step.not_claimable"));
    }
    work.append(
        Event::StepReported {
            step_run_id: sr.clone(),
            report: runbook_engine::WorkReport {
                status: runbook_model::ReportStatus::Failed,
                verdict: None,
                outputs: Default::default(),
                summary: Some(summary),
                evidence: vec![],
                logs: vec![],
                files: vec![],
                appended_logs: false,
            },
        },
        ActorRef::System,
    )?;
    work.settle()?;
    match work.commit(vec![]).await? {
        crate::CommitResult::Committed(_) => Ok(()),
        crate::CommitResult::Conflict => Err(ActorError::rejected("claim.conflict")),
    }
}

pub enum FunctionClaimResult {
    Claimed(ClaimRef),
    SavedOutputs(runbook_model::Data),
}

fn receipt_owner(claim: &crate::ClaimWrite) -> crate::operation_receipts::ReceiptOwner {
    crate::operation_receipts::ReceiptOwner {
        execution_id: claim.execution_id.clone(),
        step_run_id: claim.step_run_id.clone(),
        claim_id: claim.claim_id.clone(),
        generation: claim.generation,
        actor: claim.owner.clone(),
    }
}

pub fn function_reservation<S: SessionStore>(
    work: &ActorWork<S>,
    sr: &StepRunId,
    claim: &crate::ClaimWrite,
    initial_secret: [u8; 32],
) -> Result<Option<crate::operation_receipts::OperationReservation>, ActorError> {
    use sha2::{Digest, Sha256};
    let (node, task, target) =
        function_target(work, sr).ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?;
    let step = &work.runtime.state.steps[work.step_index(sr)?];
    let (inputs, key) = runbook_engine::function_arguments(&work.runtime.state, step, node, task)?;
    let Some(key) = key else { return Ok(None) };
    if work.record.draft_test.is_some() {
        return Err(ActorError::rejected("test.write_forbidden"));
    }
    let source_digest = match &target.source {
        runbook_spec::functions::FunctionSource::Inline { digest, .. } => digest,
        runbook_spec::functions::FunctionSource::Library {
            version: Some(pin), ..
        } => &pin.digest,
        _ => return Err(ActorError::rejected("spec.function_review_required")),
    };
    // Attempt and claim metadata never enter the operation fingerprint.
    let executable = serde_json::json!([
        source_digest,
        target.execution,
        target.inputs,
        task.outputs,
        inputs
    ]);
    Ok(Some(crate::operation_receipts::OperationReservation {
        runbook_id: work.record.runbook_id.clone(),
        node_id: node.id.clone(),
        key,
        fingerprint: Sha256::digest(executable.to_string()).into(),
        owner: receipt_owner(claim),
        initial_secret,
        detail_retention_ms: crate::operation_receipts::RECEIPT_DETAIL_MS,
    }))
}

#[allow(clippy::too_many_arguments)]
pub async fn claim_function<S: SessionStore>(
    mut work: ActorWork<S>,
    runner: &RunnerPrincipal,
    principal: &ActorPrincipal,
    sr: &StepRunId,
    request: &ClaimRequest,
    claim: ClaimId,
    replay: Option<&Replay>,
    trace_id: Option<String>,
    receipts: Option<&impl crate::operation_receipts::OperationReceiptStore>,
    initial_secret: [u8; 32],
    detail_retention_ms: i64,
) -> Result<FunctionClaimResult, ActorError> {
    use crate::operation_receipts::ReservationOutcome;
    if runner.kind != RunnerKind::Native
        || runner.purpose != crate::runners::RunnerPurpose::Claim
        || request.take_over
        || runner
            .runner_id
            .as_ref()
            .is_none_or(|id| runner_key(id) != principal.principal)
    {
        return Err(ActorError::rejected("claim.wrong_runner"));
    }
    let (node, task, _) =
        function_target(&work, sr).ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?;
    let step = &work.runtime.state.steps[work.step_index(sr)?];
    let operation = format!("claim_step:{sr}");
    if let Some(saved) = work
        .replayed::<ClaimRef>(principal, replay, &operation)
        .await?
    {
        return Ok(FunctionClaimResult::Claimed(saved));
    }
    // The engine counts attempts and enforces `retry.max_attempts`. Claims
    // are counted per attempt, so a lost claim can be retaken.
    let claim_limit_reached =
        attempt_claims(&work.snapshot.events, sr) >= FUNCTION_CLAIMS_PER_ATTEMPT;
    runbook_engine::function_arguments(&work.runtime.state, step, node, task)?;
    let keyed = task.idempotency_key.is_some();
    if step.runner.waiting_reason.as_deref() == Some("receipt.outcome_unknown") {
        return Err(ActorError::rejected("receipt.outcome_unknown"));
    }
    // An unkeyed function holds only read connections, so retaking it is
    // safe. A keyed one is refused by the receipt store only when it would
    // execute again; a confirmed or in-flight write is recovered or waits.
    if !keyed && claim_limit_reached {
        return Err(ActorError::rejected("function.claim_limit"));
    }
    work.function_claim = true;
    work.runner_pin = Some("function".into());
    work.runner_trace = trace_id;
    // The native transaction commits exactly this proposed claim generation.
    let (write, binding) =
        crate::claims::prepare_claim_step(&mut work, principal, sr, request, claim)?;
    let reservation = if keyed {
        let mut reservation = function_reservation(&work, sr, &write, initial_secret)?
            .ok_or_else(|| ActorError::rejected("function.receipt_required"))?;
        reservation.detail_retention_ms = detail_retention_ms;
        Some(reservation)
    } else {
        None
    };
    let batch = work.into_replay_commit(vec![write], replay, &operation, &binding)?;
    let receipts =
        receipts.ok_or_else(|| ActorError::rejected("function.admission_unavailable"))?;
    let Some(reservation) = reservation else {
        return match receipts.commit_function_claim(batch).await? {
            crate::CommitResult::Committed(_) => Ok(FunctionClaimResult::Claimed(binding)),
            crate::CommitResult::Conflict => Err(ActorError::rejected("claim.conflict")),
        };
    };
    let result = receipts
        .reserve_operation_with_claim(&reservation, batch, claim_limit_reached)
        .await?;
    match result.outcome {
        ReservationOutcome::Execute(_) | ReservationOutcome::RecoverReadOnly(_)
            if result.committed_sequence.is_some() =>
        {
            Ok(FunctionClaimResult::Claimed(binding))
        }
        ReservationOutcome::Replay(record) => Ok(FunctionClaimResult::SavedOutputs(record.outputs)),
        ReservationOutcome::ResultExpired(_) => Err(ActorError::rejected("receipt.result_expired")),
        ReservationOutcome::OutcomeUnknown(_) => {
            Err(ActorError::rejected("receipt.outcome_unknown"))
        }
        ReservationOutcome::Waiting(_) => Err(ActorError::rejected("receipt.waiting")),
        _ => Err(ActorError::rejected("receipt.claim_conflict")),
    }
}

/// Apply stored outputs under current admission without acquiring a sandbox.
pub async fn replay_function_result<S: SessionStore>(
    mut work: ActorWork<S>,
    principal: &ActorPrincipal,
    sr: &StepRunId,
    claim_id: ClaimId,
    outputs: runbook_model::Data,
) -> Result<(), ActorError> {
    let (_, _, target) =
        function_target(&work, sr).ok_or_else(|| ActorError::rejected("claim.wrong_runner"))?;
    if target.execution.is_none() {
        return Err(ActorError::rejected("claim.wrong_runner"));
    }
    let index = work.step_index(sr)?;
    let step = &work.runtime.state.steps[index];
    if step.status != StepStatus::Ready || !work.runtime.state.pause_reasons.is_empty() {
        return Err(ActorError::rejected("claim.conflict"));
    }
    let node = work
        .runtime
        .state
        .node(&step.step_id)
        .ok_or(ActorError::rejected("step.not_found"))?;
    let request = runbook_model::ReportRequest {
        step_run_id: sr.clone(),
        claim: ClaimRef {
            id: claim_id,
            generation: 1u64.try_into().expect("nonzero"),
        },
        status: runbook_model::ReportStatus::Succeeded,
        verdict: None,
        outputs,
        summary: None,
        evidence: vec![],
        logs: vec![],
        cost: None,
    };
    let report = runbook_engine::validate_report(node, &request, step)?;
    work.append(report.into_event(), principal.actor.clone())?;
    work.settle()?;
    match work.commit(vec![]).await? {
        crate::CommitResult::Committed(_) => Ok(()),
        crate::CommitResult::Conflict => Err(ActorError::rejected("claim.conflict")),
    }
}

pub async fn report_function<S: SessionStore>(
    mut work: ActorWork<S>,
    principal: &ActorPrincipal,
    request: &runbook_model::ReportRequest,
    replay: Option<&Replay>,
    transient: bool,
    exit_code: Option<u8>,
    receipt: Option<(
        &impl crate::operation_receipts::OperationReceiptStore,
        crate::operation_receipts::OperationReceipt,
    )>,
) -> Result<(), ActorError> {
    use crate::operation_receipts::ReceiptState;
    let operation = format!("report_step:{}", request.step_run_id);
    if work
        .replayed::<()>(principal, replay, &operation)
        .await?
        .is_some()
    {
        return Ok(());
    }
    if receipt
        .as_ref()
        .is_some_and(|(_, receipt)| receipt.state == ReceiptState::OutcomeUnknown)
    {
        // A fallback report must leave the run eligible for operator recovery.
        return Err(ActorError::rejected("receipt.outcome_unknown"));
    }
    let mut write = crate::claims::prepare_report_step(
        &mut work,
        principal,
        request,
        vec![],
        false,
        transient,
    )?;
    write.function_exit_code = exit_code;
    let outcome = if let Some((store, receipt)) = receipt {
        let owner = receipt_owner(&write);
        let batch = work.into_replay_commit(vec![write], replay, &operation, &())?;
        store
            .report_operation(
                &receipt.id,
                &owner,
                receipt.revision,
                batch,
                request.status == runbook_model::ReportStatus::Succeeded,
            )
            .await?
            .ok_or_else(|| ActorError::rejected("receipt.outcome_unknown"))?
    } else {
        work.commit_replay(vec![write], replay, &operation, &())
            .await?
    };
    match outcome {
        crate::CommitResult::Committed(_) => Ok(()),
        crate::CommitResult::Conflict => Err(ActorError::rejected("claim.conflict")),
    }
}

/// Read access must be proven from the sealed function pins or the exact
/// local runner directory version. Never infer safety from an absent label.
pub fn read_only_task(task: &Task, entry: Option<&AgentDirectoryEntry>) -> bool {
    use runbook_model::{RunnerLabel::Read, function::FunctionConnectionPrivilege};
    if task.destructive {
        return false;
    }
    if let Some(function) = &task.function {
        return function.execution.as_ref().is_some_and(|pin| {
            function
                .connections
                .iter()
                .all(|name| pin.connections.contains_key(name))
                && pin.connections.values().all(|binding| {
                    !binding.permits_mutation
                        && binding.privilege == FunctionConnectionPrivilege::Read
                })
        });
    }
    let Some(entry) = entry else { return false };
    if !fits_ceiling(task, entry) {
        return false;
    }
    let network = task
        .agent_limits
        .as_ref()
        .and_then(|limits| limits.network.as_ref());
    entry.ceiling.tools.iter().all(|tool| tool.label == Read)
        && entry
            .ceiling
            .hosts
            .iter()
            .filter(|host| network.is_none_or(|allowed| allowed.contains(&host.host)))
            .all(|host| host.label == Read)
        && entry
            .ceiling
            .credentials
            .iter()
            .filter(|credential| {
                credential.delivery.contains(&Delivery::Model)
                    || task
                        .connections
                        .as_ref()
                        .is_none_or(|allowed| allowed.contains(&credential.id))
            })
            .all(|credential| credential.label == Read)
}

#[cfg(test)]
mod tests {
    use super::*;
    use runbook_engine::{EventEnvelope, WorkReport};

    fn sr(n: u8) -> StepRunId {
        format!("sr_{n:026}").parse().unwrap()
    }

    fn envelope(seq: u64, event: Event) -> EventEnvelope {
        EventEnvelope {
            execution_id: "exe_00000000000000000000000001".parse().unwrap(),
            seq,
            at_ms: 0,
            actor: ActorRef::System,
            event,
        }
    }

    fn log(events: Vec<Event>) -> Vec<EventEnvelope> {
        events
            .into_iter()
            .enumerate()
            .map(|(n, event)| envelope(n as u64 + 1, event))
            .collect()
    }

    fn claimed(step: u8) -> Event {
        Event::StepClaimed {
            step_run_id: sr(step),
            agent_version_id: None,
            claim_id: None,
        }
    }

    fn failed() -> WorkReport {
        WorkReport {
            appended_logs: false,
            status: runbook_model::ReportStatus::Failed,
            verdict: None,
            outputs: Default::default(),
            summary: None,
            evidence: vec![],
            files: vec![],
            logs: vec![],
        }
    }

    #[test]
    fn lost_claims_count_within_one_attempt_only() {
        let released = Event::StepClaimReleased {
            step_run_id: sr(1),
            reason: None,
        };
        let expired = Event::StepClaimExpired { step_run_id: sr(1) };
        // Two lost claims and a third live one: the attempt's whole allowance.
        let events = log(vec![claimed(1), released, claimed(1), expired, claimed(1)]);
        assert_eq!(attempt_claims(&events, &sr(1)), FUNCTION_CLAIMS_PER_ATTEMPT);
        // Another step's claims never count.
        assert_eq!(attempt_claims(&events, &sr(2)), 0);
    }

    #[test]
    fn a_report_or_receipt_resolution_starts_the_count_over() {
        for end in [
            Event::FunctionTransientReported {
                step_run_id: sr(1),
                report: failed(),
            },
            Event::StepReported {
                step_run_id: sr(1),
                report: failed(),
            },
            Event::FunctionReceiptResolved { step_run_id: sr(1) },
        ] {
            let events = log(vec![
                claimed(1),
                Event::StepClaimExpired { step_run_id: sr(1) },
                claimed(1),
                end,
                claimed(1),
                claimed(2),
            ]);
            assert_eq!(attempt_claims(&events, &sr(1)), 1);
        }
    }

    #[test]
    fn receipt_recovery_claims_are_not_counted() {
        let events = log(vec![
            claimed(1),
            Event::FunctionRecoveryClaimed {
                step_run_id: sr(1),
                agent_version_id: None,
                claim_id: "clm_00000000000000000000000001".parse().unwrap(),
            },
        ]);
        assert_eq!(attempt_claims(&events, &sr(1)), 1);
    }

    #[test]
    fn the_claim_limit_summary_names_its_code_and_bound() {
        let summary = claim_limit_summary();
        assert!(summary.starts_with("function.claim_limit: "));
        assert!(summary.contains(&FUNCTION_CLAIMS_PER_ATTEMPT.to_string()));
    }
}
