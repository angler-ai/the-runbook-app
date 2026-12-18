//! Stuck runs (B6, D10): a write whose outcome is unknown, or a step routed
//! to an agent that no one claims, is marked as needing attention and
//! notifies the run's owners; a run started without a spec timeout can
//! carry a default one.
mod support;
use runbook_engine::{
    AttentionReason, Event, EventEnvelope, ExecutionLimits, StartContext, StepAttention,
    advance_time, next_wakeup, notifications_for,
};
use runbook_model::{ActorRef, AgentCeiling, AgentDirectoryEntry, AgentStatus, ExecutionStatus};
use runbook_spec::CompileContext;
use support::{Input, Trace, run_document_with_start};

const MINUTE: i64 = 60_000;

fn entry(name: &str, id: &str) -> AgentDirectoryEntry {
    AgentDirectoryEntry {
        agent_id: id.into(),
        name: name.into(),
        project_id: "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
        group_id: "rg_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
        status: AgentStatus::Active,
        version_id: format!("{id}_v1"),
        ceiling: AgentCeiling {
            runner_kind: None,
            profiles: vec!["fast".into()],
            profile_models: Default::default(),
            max_cost_usd: 1.0,
            max_tokens: 1000,
            timeout_s: 60,
            credentials: vec![],
            tools: vec![],
            hosts: vec![],
            anthropic_vaults: None,
        },
    }
}
fn context() -> CompileContext {
    CompileContext {
        agents: Some(
            [entry("checker", "agt_1")]
                .into_iter()
                .map(|e| (e.name.clone(), e))
                .collect(),
        ),
        default_agent: Some("checker".into()),
        ..Default::default()
    }
}
const AGENT: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: test, title: Test, owners: [team:ops]}\n\
    spec: {steps: [{id: check, title: Check, actor: agent}, \
    {id: human, title: Human, actor: human}]}\n";
const HUMAN: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: test, title: Test}\n\
    spec: {steps: [{id: human, title: Human, actor: human}]}\n";

fn limits(unclaimed_after_ms: Option<u64>, default_timeout_ms: Option<u64>) -> StartContext {
    StartContext {
        limits: ExecutionLimits {
            unclaimed_after_ms,
            default_timeout_ms,
            ..Default::default()
        },
        ..Default::default()
    }
}

fn run(source: &str, inputs: &[Input], start: StartContext) -> Trace {
    let mut directory = context();
    directory.teams.insert(
        "ops".into(),
        "team_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
    );
    run_document_with_start(source, inputs, directory, start)
}

fn tick(at_ms: i64) -> Input {
    Input::Tick { at_ms }
}

fn runner() -> ActorRef {
    ActorRef::Agent {
        principal_id: "runner:rn_1".into(),
        session_id: "s1".into(),
        name: "checker".into(),
        model: None,
        service_attribution: None,
    }
}

/// The intents the trace's last event produced.
fn last_intents(trace: &Trace) -> Vec<runbook_engine::NotificationIntent> {
    let last: &EventEnvelope = trace.events.last().unwrap();
    let mut before = trace.initial.clone();
    for envelope in &trace.events[..trace.events.len() - 1] {
        before = runbook_engine::apply(&before, envelope).unwrap();
    }
    notifications_for(last, &before, &trace.state)
}

#[test]
fn an_unclaimed_agent_step_is_flagged_once_after_the_threshold() {
    let start = || limits(Some(30 * MINUTE as u64), None);
    let early = run(AGENT, &[tick(30 * MINUTE - 1)], start());
    assert_eq!(early.count("StepUnclaimed"), 0);
    assert_eq!(early.step("check").attention, None);
    assert_eq!(next_wakeup(&early.state).unwrap(), Some(30 * MINUTE));

    let trace = run(AGENT, &[tick(30 * MINUTE)], start());
    assert_eq!(trace.count("StepUnclaimed"), 1);
    assert_eq!(
        trace.step("check").attention,
        Some(StepAttention {
            reason: AttentionReason::Unclaimed,
            since_ms: 30 * MINUTE,
        })
    );
    // Flagged once: nothing else is due for it.
    assert!(
        advance_time(&trace.state, 10 * 60 * MINUTE)
            .unwrap()
            .is_empty()
    );
    assert_eq!(next_wakeup(&trace.state).unwrap(), None);
    assert_eq!(trace.state, trace.replay());

    let intents = last_intents(&trace);
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].kind, "step.needs_attention");
    assert_eq!(intents[0].reason.as_deref(), Some("unclaimed"));
    assert_eq!(
        intents[0].recipients,
        vec![runbook_model::RecipientRef::Team(
            "team_01ARZ3NDEKTSV4RRFFQ69G5FAV".into()
        )]
    );
    let detail = intents[0].detail.as_ref().unwrap();
    assert_eq!(detail["path"], "check");
    assert_eq!(detail["reason"], "unclaimed");
    assert_eq!(detail["since_at_ms"], 30 * MINUTE);
}

#[test]
fn a_claim_clears_the_flag_and_a_release_starts_the_count_again() {
    let mut trace = run(
        AGENT,
        &[tick(30 * MINUTE)],
        limits(Some(30 * MINUTE as u64), None),
    );
    let id = trace.step("check").id.clone().unwrap();
    trace.append(
        Event::StepClaimed {
            step_run_id: id.clone(),
            agent_version_id: Some("agt_1_v1".into()),
            claim_id: None,
        },
        runner(),
        31 * MINUTE,
    );
    assert_eq!(trace.step("check").attention, None);
    assert_eq!(trace.step("check").ready_since_ms, None);
    // A claimed step is never flagged, however long it runs.
    assert!(advance_time(&trace.state, 600 * MINUTE).unwrap().is_empty());

    trace.append(
        Event::StepClaimReleased {
            step_run_id: id,
            reason: None,
        },
        runner(),
        40 * MINUTE,
    );
    assert_eq!(trace.step("check").ready_since_ms, Some(40 * MINUTE));
    assert_eq!(next_wakeup(&trace.state).unwrap(), Some(70 * MINUTE));
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn runs_without_the_limit_and_human_steps_are_never_flagged() {
    let unlimited = run(AGENT, &[tick(1_000 * MINUTE)], limits(None, None));
    assert_eq!(unlimited.count("StepUnclaimed"), 0);
    let human = run(
        HUMAN,
        &[tick(1_000 * MINUTE)],
        limits(Some(MINUTE as u64), None),
    );
    assert_eq!(human.count("StepUnclaimed"), 0);
    assert_eq!(human.step("human").attention, None);
}

#[test]
fn a_paused_run_counts_nothing() {
    let mut trace = run(AGENT, &[], limits(Some(30 * MINUTE as u64), None));
    trace.append(
        Event::ManualPauseChanged { paused: true },
        ActorRef::Human {
            user_id: "usr_00000000000000000000000001".parse().unwrap(),
        },
        MINUTE,
    );
    assert_eq!(trace.state.status, ExecutionStatus::Paused);
    assert!(advance_time(&trace.state, 600 * MINUTE).unwrap().is_empty());
}

#[test]
fn an_unknown_write_outcome_needs_attention_until_resolved() {
    let mut trace = run(AGENT, &[], limits(Some(30 * MINUTE as u64), None));
    let id = trace.step("check").id.clone().unwrap();
    trace.append(
        Event::FunctionOutcomeUnknown {
            step_run_id: id.clone(),
        },
        ActorRef::System,
        5 * MINUTE,
    );
    assert_eq!(
        trace.step("check").attention,
        Some(StepAttention {
            reason: AttentionReason::OutcomeUnknown,
            since_ms: 5 * MINUTE,
        })
    );
    let intents = last_intents(&trace);
    assert_eq!(intents.len(), 1);
    assert_eq!(intents[0].kind, "step.needs_attention");
    assert_eq!(intents[0].reason.as_deref(), Some("outcome_unknown"));
    assert_eq!(intents[0].step_run_ids, vec![id.clone()]);
    assert!(!intents[0].recipients.is_empty());
    // Waiting, not ready: the unclaimed timer doesn't run meanwhile.
    assert!(advance_time(&trace.state, 600 * MINUTE).unwrap().is_empty());

    trace.append(
        Event::FunctionReceiptResolved { step_run_id: id },
        ActorRef::Human {
            user_id: "usr_00000000000000000000000001".parse().unwrap(),
        },
        700 * MINUTE,
    );
    assert_eq!(trace.step("check").attention, None);
    assert_eq!(trace.step("check").ready_since_ms, Some(700 * MINUTE));
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_default_timeout_applies_only_when_the_spec_sets_none() {
    let day = 24 * 60 * MINUTE;
    let trace = run(HUMAN, &[], limits(None, Some(day as u64)));
    assert_eq!(trace.state.execution_deadline_at_ms, Some(day));
    let timed_out = run(HUMAN, &[tick(day)], limits(None, Some(day as u64)));
    assert_eq!(timed_out.state.status, ExecutionStatus::Failed);
    assert_eq!(timed_out.state.terminal_reason.as_deref(), Some("timeout"));

    let own = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
        metadata: {id: test, title: Test}\n\
        spec: {execution: {timeout: 2h}, steps: [{id: human, title: Human, actor: human}]}\n";
    let trace = run(own, &[], limits(None, Some(day as u64)));
    assert_eq!(trace.state.execution_deadline_at_ms, Some(120 * MINUTE));
    // And none without either.
    let none = run(HUMAN, &[], limits(None, None));
    assert_eq!(none.state.execution_deadline_at_ms, None);
}
