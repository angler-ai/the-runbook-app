//! Function step retries: each attempt after an exit-75
//! transient failure gets the step's full `timeout` (plus the sandbox
//! provisioning allowance) from when it becomes ready, whether or not a
//! backoff came first. Runs recorded before engine version 9 replay with
//! their original rule.
mod support;
use runbook_engine::*;
use runbook_model::{ActorRef, ExecutionStatus, ReportStatus, StepStatus};
use support::*;

/// Every function attempt's deadline also allows for sandbox provisioning.
const P: i64 = FUNCTION_PROVISION_MS;

const RUNNER: &str = "spec: {steps: [{id: fetch, timeout: 1m, \
    retry: {max_attempts: 3, backoff: 30s, on: [transient]}, \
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

fn report(status: ReportStatus) -> WorkReport {
    WorkReport {
        appended_logs: false,
        status,
        verdict: None,
        outputs: Default::default(),
        summary: Some("try later".into()),
        evidence: vec![],
        files: vec![],
        logs: vec![],
    }
}

fn claim(trace: &mut Trace, at_ms: i64) {
    let id = trace.step("fetch").id.clone().unwrap();
    trace.append(
        Event::StepClaimed {
            step_run_id: id,
            agent_version_id: None,
            claim_id: None,
        },
        runner(),
        at_ms,
    );
}

fn transient(trace: &mut Trace, at_ms: i64) {
    let id = trace.step("fetch").id.clone().unwrap();
    trace.append(
        Event::FunctionTransientReported {
            step_run_id: id,
            report: report(ReportStatus::Failed),
        },
        runner(),
        at_ms,
    );
    trace.settle();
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

#[test]
fn a_retry_after_a_backoff_gets_its_own_full_deadline() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    assert_eq!(trace.step("fetch").deadline_at_ms, Some(60_000 + P));
    claim(&mut trace, 1_000);
    transient(&mut trace, 10_000);
    assert_eq!(trace.count("RetryScheduled"), 1);
    // The spent attempt's deadline does not end the backoff wait.
    assert_eq!(trace.step("fetch").status, StepStatus::Waiting);
    assert_eq!(trace.step("fetch").deadline_at_ms, None);
    tick(&mut trace, 40_000);
    let step = trace.step("fetch");
    assert_eq!((step.status, step.attempt), (StepStatus::Ready, 2));
    assert_eq!(step.deadline_at_ms, Some(100_000 + P));
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_backoff_may_end_after_the_failed_attempts_deadline() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    claim(&mut trace, 1_000);
    // A 30s backoff from 50s before the first attempt's deadline ends
    // past it.
    transient(&mut trace, 10_000 + P);
    assert_eq!(trace.count("RetryScheduled"), 1);
    tick(&mut trace, 40_000 + P);
    assert_eq!(trace.step("fetch").attempt, 2);
    assert_eq!(trace.step("fetch").deadline_at_ms, Some(100_000 + 2 * P));
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_retry_without_backoff_restarts_the_deadline() {
    let mut trace = run_functions(
        "spec: {steps: [{id: fetch, timeout: 1m, retry: {max_attempts: 2, on: [transient]}, \
         run: {runtime: python@3.13, script: 'print(1)'}}]}",
        &["fetch"],
    );
    claim(&mut trace, 1_000);
    transient(&mut trace, 45_000);
    let step = trace.step("fetch");
    assert_eq!((step.status, step.attempt), (StepStatus::Ready, 2));
    assert_eq!(step.deadline_at_ms, Some(105_000 + P));
}

#[test]
fn a_retried_attempt_still_times_out_at_its_own_deadline() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    claim(&mut trace, 1_000);
    transient(&mut trace, 10_000);
    tick(&mut trace, 40_000);
    claim(&mut trace, 41_000);
    tick(&mut trace, 99_999 + P);
    assert_eq!(trace.step("fetch").status, StepStatus::Claimed);
    tick(&mut trace, 100_000 + P);
    // A function timeout is not a transient failure, so it is not retried.
    assert_eq!(trace.step("fetch").status, StepStatus::TimedOut);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(trace.count("RetryScheduled"), 1);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn the_last_attempt_fails_the_step() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    for (attempt, at_ms) in [(1, 1_000), (2, 41_000), (3, 81_000)] {
        assert_eq!(trace.step("fetch").attempt, attempt);
        claim(&mut trace, at_ms);
        transient(&mut trace, at_ms + 9_000);
        tick(&mut trace, at_ms + 39_000);
    }
    assert_eq!(trace.count("RetryScheduled"), 2);
    assert_eq!(trace.step("fetch").status, StepStatus::Failed);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
}

#[test]
fn an_ordinary_failure_report_is_not_retried() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    claim(&mut trace, 1_000);
    let id = trace.step("fetch").id.clone().unwrap();
    trace.append(
        Event::StepReported {
            step_run_id: id,
            report: report(ReportStatus::Failed),
        },
        runner(),
        2_000,
    );
    trace.settle();
    assert_eq!(trace.count("RetryScheduled"), 0);
    assert_eq!(trace.step("fetch").status, StepStatus::Failed);
}

#[test]
fn a_transient_report_must_be_a_function_failure() {
    let mut trace = run_functions(RUNNER, &["fetch"]);
    claim(&mut trace, 1_000);
    let id = trace.step("fetch").id.clone().unwrap();
    trace.append(
        Event::FunctionTransientReported {
            step_run_id: id,
            report: report(ReportStatus::Succeeded),
        },
        runner(),
        2_000,
    );
    assert_eq!(trace.error_codes, ["step.invalid_function_failure"]);
    let mut task = run_case("spec: {steps: [{id: fetch, title: Fetch}]}", &[]);
    let id = task.step("fetch").id.clone().unwrap();
    task.append(
        Event::FunctionTransientReported {
            step_run_id: id,
            report: report(ReportStatus::Failed),
        },
        runner(),
        2_000,
    );
    assert_eq!(task.error_codes, ["step.invalid_function_failure"]);
}

/// Version 8 logs keep one deadline across a function's attempts: a
/// backoff that ends after it is not scheduled, and one that ends before
/// it leaves the retry without a deadline. They replay unchanged.
#[test]
fn runs_before_engine_version_9_keep_the_shared_deadline() {
    let mut late = run_functions(RUNNER, &["fetch"]);
    claim(&mut late, 1_000);
    let mut late = recorded_as(late, 8);
    transient(&mut late, 50_000);
    assert_eq!(late.count("RetryScheduled"), 0);
    assert_eq!(late.step("fetch").status, StepStatus::Failed);

    let mut early = run_functions(RUNNER, &["fetch"]);
    claim(&mut early, 1_000);
    let mut early = recorded_as(early, 8);
    transient(&mut early, 10_000);
    tick(&mut early, 40_000);
    assert_eq!(early.step("fetch").attempt, 2);
    assert_eq!(early.step("fetch").deadline_at_ms, None);
}
