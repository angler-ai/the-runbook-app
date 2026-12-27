//! A function step's deadline allows for its sandbox to start: a cold node
//! can take minutes, and the runner counts the step's `timeout` as run time
//! from when the sandbox starts. From engine version 9 the task deadline,
//! which is the deadline the core signs for the runner, is the step's
//! `timeout` plus `FUNCTION_PROVISION_MS`, still capped by the run's own
//! deadline. Version 8 runs, agent steps and human steps keep a deadline of
//! exactly `timeout`.
mod support;
use runbook_engine::*;
use runbook_model::{ActorRef, ExecutionStatus, StepStatus};
use support::*;

const P: i64 = FUNCTION_PROVISION_MS;

const FUNCTION: &str = "spec: {steps: [{id: fetch, timeout: 1m, \
    run: {runtime: python@3.13, script: 'print(1)'}}]}";

fn runner() -> ActorRef {
    ActorRef::Agent {
        principal_id: "runner:rnr_1".into(),
        session_id: "runner:rnr_1".into(),
        name: "runner".into(),
        model: None,
        service_attribution: None,
    }
}

fn claim(trace: &mut Trace, step: &str, at_ms: i64) {
    let id = trace.step(step).id.clone().unwrap();
    trace.append(
        Event::StepClaimed {
            step_run_id: id,
            agent_version_id: None,
            claim_id: None,
        },
        runner(),
        at_ms,
    );
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
}

fn tick(trace: &mut Trace, at_ms: i64) {
    for _ in 0..20 {
        let commands = advance_time(&trace.state, at_ms).unwrap();
        if commands.is_empty() {
            break;
        }
        for command in commands {
            trace.commit_command(command, at_ms);
        }
    }
    trace.settle();
}

fn signed(trace: &Trace, step: &str) -> Option<i64> {
    function_deadline(&trace.state, trace.step(step))
}

#[test]
fn the_constant_matches_the_runner() {
    assert_eq!(FUNCTION_PROVISION_MS, 300_000);
}

#[test]
fn a_function_step_gets_its_timeout_plus_the_provisioning_allowance() {
    let mut trace = run_functions(FUNCTION, &["fetch"]);
    assert_eq!(trace.state.engine_version, ENGINE_VERSION);
    assert_eq!(trace.step("fetch").deadline_at_ms, Some(60_000 + P));
    claim(&mut trace, "fetch", 0);
    assert_eq!(signed(&trace, "fetch"), Some(60_000 + P));
    // Waiting for a cold node past the 60s timeout does not end the step.
    tick(&mut trace, 60_000);
    assert_eq!(trace.step("fetch").status, StepStatus::Claimed);
    tick(&mut trace, 59_999 + P);
    assert_eq!(trace.step("fetch").status, StepStatus::Claimed);
    tick(&mut trace, 60_000 + P);
    assert_eq!(trace.step("fetch").status, StepStatus::TimedOut);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn the_run_deadline_still_caps_a_function_step() {
    let mut trace = run_functions(
        "spec: {execution: {timeout: 2m}, steps: [{id: fetch, timeout: 1m, \
         run: {runtime: python@3.13, script: 'print(1)'}}]}",
        &["fetch"],
    );
    assert_eq!(trace.state.execution_deadline_at_ms, Some(120_000));
    assert_eq!(trace.step("fetch").deadline_at_ms, Some(60_000 + P));
    claim(&mut trace, "fetch", 0);
    assert_eq!(signed(&trace, "fetch"), Some(120_000));
    tick(&mut trace, 120_000);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_ne!(trace.step("fetch").status, StepStatus::Claimed);
}

#[test]
fn runs_before_engine_version_9_keep_a_deadline_of_exactly_the_timeout() {
    let trace = recorded_as(run_functions(FUNCTION, &["fetch"]), 8);
    assert_eq!(trace.state.engine_version, 8);
    assert_eq!(trace.step("fetch").deadline_at_ms, Some(60_000));
    let mut trace = trace;
    claim(&mut trace, "fetch", 0);
    assert_eq!(signed(&trace, "fetch"), Some(60_000));
    tick(&mut trace, 60_000);
    assert_eq!(trace.step("fetch").status, StepStatus::TimedOut);
}

#[test]
fn agent_and_human_steps_keep_a_deadline_of_exactly_the_timeout() {
    for actor in ["agent", "human"] {
        let trace = run_case(
            &format!("spec: {{steps: [{{id: work, title: Work, actor: {actor}, timeout: 1m}}]}}"),
            &[],
        );
        assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
        assert_eq!(trace.state.engine_version, ENGINE_VERSION);
        assert_eq!(trace.step("work").status, StepStatus::Ready);
        assert_eq!(trace.step("work").deadline_at_ms, Some(60_000), "{actor}");
    }
}

#[test]
fn capacity_wait_preserves_the_attempt_timeout_on_replay() {
    let mut trace = run_functions(FUNCTION, &["fetch"]);
    let id = trace.step("fetch").id.clone().unwrap();
    trace.append(
        Event::StepWaiting {
            step_run_id: id,
            reason: "function.capacity".into(),
            detail: None,
        },
        ActorRef::System,
        1,
    );
    tick(&mut trace, 500_000);
    assert_eq!(trace.step("fetch").status, StepStatus::Ready);
    claim(&mut trace, "fetch", 500_000);
    assert_eq!(signed(&trace, "fetch"), Some(560_000 + P));
    assert_eq!(trace.state, trace.replay());
}
