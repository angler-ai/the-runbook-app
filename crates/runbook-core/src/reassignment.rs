//! A single actor transaction for one item, also used by bulk offboarding.
use crate::{
    ClaimAction, ClaimWrite, CommitResult,
    actor::{ActorError, ActorPrincipal, ActorWork, Replay},
    directory::DirectorySnapshot,
    identity::{ProjectAction, project_access, vote_eligibility},
    session::SessionStore,
};
use runbook_engine::{Event, ExecutionState, StepState};
use runbook_model::*;

fn current(state: &ExecutionState, step: &StepState) -> Vec<RecipientRef> {
    if let Some(gate) = &step.approval {
        let mut refs: Vec<_> = gate
            .requested
            .iter()
            .flat_map(|r| r.recipients.clone())
            .chain(gate.escalation.iter().flat_map(|r| r.recipients.clone()))
            .collect();
        step.route_recipients(&mut refs);
        return refs;
    }
    if let Some(change) = step.routing() {
        return vec![change.to.clone()];
    }
    if let Some(h) = &step.handoff {
        return h.eligible_recipients.clone();
    }
    if let Some(r) = step
        .strict_assignee
        .as_ref()
        .filter(|r| r.request.attempt == step.attempt)
    {
        return r.eligible_recipients.clone();
    }
    crate::execution_document::task_assignees(state, step)
}

fn eligible(
    state: &ExecutionState,
    step: &StepState,
    dir: &DirectorySnapshot,
    project: &ProjectId,
    user: &UserId,
) -> bool {
    if !project_access(dir, project, user, ProjectAction::Run) {
        return false;
    }
    let Some(gate) = &step.approval else {
        return true;
    };
    let targets: Vec<_> = gate
        .requested
        .iter()
        .flat_map(|g| g.request.targets.clone())
        .chain(
            gate.escalation
                .iter()
                .flat_map(|g| g.request.targets.clone()),
        )
        .collect();
    vote_eligibility(dir, project, user, &targets).eligible
        && runbook_engine::check_independent_vote(state, step, user).is_ok()
        && !gate
            .votes
            .iter()
            .any(|v| matches!(&v.vote.actor,ActorRef::Human{user_id} if user_id==user))
}

pub fn choices(
    state: &ExecutionState,
    step: &StepState,
    dir: &DirectorySnapshot,
    project: &ProjectId,
) -> Vec<RoutingChoice> {
    if !runbook_engine::can_route(state, step) {
        return vec![];
    }
    let refs = current(state, step);
    let mut out = vec![];
    for user in dir.users.values() {
        if eligible(state, step, dir, project, &user.id)
            && (step.approval.is_some() || !refs.contains(&RecipientRef::User(user.id.clone())))
        {
            out.push(RoutingChoice {
                id: format!("user:{}", user.id),
                name: user.name.clone(),
            });
        }
    }
    if step.approval.is_none() {
        for team in dir.teams.values() {
            if !refs.contains(&RecipientRef::Team(team.id.to_string()))
                && dir.team_members.iter().any(|(id, u)| {
                    id == &team.id && project_access(dir, project, u, ProjectAction::Run)
                })
            {
                out.push(RoutingChoice {
                    id: format!("team:{}", team.id),
                    name: format!("Team · {}", team.title),
                });
            }
        }
    }
    out
}

pub async fn reassign<S: SessionStore>(
    mut work: ActorWork<S>,
    principal: &ActorPrincipal,
    id: &StepRunId,
    request: &ReassignRequest,
    replay: Option<&Replay>,
) -> Result<Reassignment, ActorError> {
    let reject = ActorError::rejected;
    let sponsor;
    let (user, agent) = match &principal.actor {
        ActorRef::Human { user_id } => (user_id, false),
        ActorRef::Agent { principal_id, .. } if work.runtime.directory.agent_everyday_actions => {
            sponsor = principal_id
                .strip_prefix("agent:")
                .and_then(|id| id.parse::<UserId>().ok())
                .ok_or_else(|| reject("auth.forbidden"))?;
            (&sponsor, true)
        }
        _ => return Err(reject("auth.forbidden")),
    };
    let op = format!("reassign:{id}");
    if let Some(saved) = work.replayed(principal, replay, &op).await? {
        return Ok(saved);
    }
    let i = work.step_index(id)?;
    let state = &work.runtime.state;
    if state.engine_version < runbook_engine::ENGINE_VERSION {
        return Err(reject("execution.unsupported_engine_version"));
    }
    let step = &state.steps[i];
    if agent && step.approval.is_some() {
        return Err(reject("auth.forbidden"));
    }
    let dir = &work.runtime.directory;
    let project = &work.runtime.scope.project_id;
    let mut from = current(state, step);
    if !project_access(dir, project, user, ProjectAction::Write)
        && !(vote_eligibility(dir, project, user, &from).eligible
            && eligible(state, step, dir, project, user))
    {
        return Err(reject("auth.forbidden"));
    }
    if step.revision != request.revision {
        return Err(reject("step.assignment_changed"));
    }
    let now = work.at_ms();
    let mut writes = vec![];
    if let Some(c) = work
        .snapshot
        .claims
        .get(id)
        .filter(|c| !c.released)
        .cloned()
    {
        if c.lease_deadline_at_ms.is_none_or(|t| t > now) {
            return Err(reject("step.claim_active"));
        }
        if let Some(event) = crate::claims::end_decision_lease(step, &c, "expired") {
            work.append(event, ActorRef::System)?;
        } else if step.status == StepStatus::Claimed {
            work.append(
                Event::StepClaimExpired {
                    step_run_id: id.clone(),
                },
                ActorRef::System,
            )?;
        }
        writes.push(ClaimWrite {
            action: ClaimAction::Expire,
            expected_generation: c.generation,
            released: true,
            ..c
        });
    }
    for event in runbook_engine::due_timers(&work.runtime.state, now)? {
        work.append(event, ActorRef::System)?;
    }
    for command in runbook_engine::advance_time(&work.runtime.state, now)? {
        work.runtime.realize(command)?;
    }
    if work.has_pending() || !writes.is_empty() {
        work.settle()?;
        work.commit(writes).await?;
        return Err(reject("step.assignment_changed"));
    }
    let state = &work.runtime.state;
    let step = &state.steps[i];
    if !runbook_engine::can_route(state, step) {
        return Err(reject("step.not_reassignable"));
    }
    let dir = &work.runtime.directory;
    let project = &work.runtime.scope.project_id;
    let invalid = || {
        reject(if step.approval.is_some() {
            "approval.ineligible"
        } else {
            "step.invalid_assignee"
        })
    };
    let to = crate::identity::resolve_recipients(dir, project, std::slice::from_ref(&request.to))
        .ok()
        .and_then(|v| v.into_iter().next())
        .ok_or_else(invalid)?;
    if !choices(state, step, dir, project)
        .iter()
        .any(|c| c.id == request.to)
    {
        return Err(invalid());
    }
    if step.approval.is_some() {
        // A redirect moves a single invitation, never the other seats or their votes.
        let mine = RecipientRef::User(user.clone());
        let seat = step
            .routing()
            .map(|r| r.to.clone())
            .or_else(|| from.iter().find(|r| **r == mine).cloned())
            .or_else(|| {
                from.iter()
                    .find(
                        |r| matches!(r,RecipientRef::User(u) if eligible(state,step,dir,project,u)),
                    )
                    .cloned()
            })
            .ok_or_else(invalid)?;
        from = vec![seat];
    }
    if from.contains(&to) {
        return Err(reject("step.invalid_assignee"));
    }
    let reason = request
        .reason
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| crate::redact::redact_lines(s.lines().map(str::to_owned).collect()).join("\n"));
    if reason.as_ref().is_some_and(|s| s.chars().count() > 1000) {
        return Err(reject("request.invalid"));
    }
    let change = Reassignment {
        step_run_id: id.clone(),
        by: user.clone(),
        agent,
        to,
        from,
        reason,
        prior_revision: step.revision,
        revision: state.sequence + 1,
        at_ms: now,
        directory_revision: dir.revision,
        attempt: step.attempt,
    };
    work.append(
        Event::StepReassigned {
            change: Box::new(change.clone()),
        },
        principal.actor.clone(),
    )?;
    work.settle()?;
    match work.commit_replay(vec![], replay, &op, &change).await? {
        CommitResult::Committed(_) => Ok(change),
        CommitResult::Conflict => Err(reject("step.assignment_changed")),
    }
}
