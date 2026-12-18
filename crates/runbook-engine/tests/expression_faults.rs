//! Engine version 9: an expression a node consumes that
//! cannot be evaluated fails that node with a recorded fault. The report
//! that made the node current is kept, and failure handling applies. Runs
//! recorded under earlier versions keep refusing the report.
mod support;
use runbook_engine::*;
use runbook_model::{ExecutionStatus, StepStatus};
use support::*;

/// `count` reports `items`; an empty list is a valid report that
/// `steps.count.outputs.items[0]` cannot index.
fn count_report(items: &[&str]) -> Input {
    let mut input = succeeded("count");
    let Input::Report { outputs, .. } = &mut input else {
        unreachable!()
    };
    outputs.insert("items".into(), serde_json::json!(items));
    input
}

const COUNT: &str = "{id: count, title: Count, outputs: {items: {type: list, items: {type: string}, required: true}}}";
const FIRST: &str = "steps.count.outputs.items[0]";

fn faults(trace: &Trace) -> Vec<RuntimeFault> {
    trace
        .events
        .iter()
        .filter_map(|e| match &e.event {
            Event::ExecutionFaulted { fault } => Some(fault.clone()),
            _ => None,
        })
        .collect()
}

#[test]
fn a_valid_report_survives_a_guard_that_cannot_be_evaluated() {
    let spec = format!(
        "spec: {{steps: [{COUNT}, {{id: ratio, title: Ratio, if: '${{{{ {FIRST} == \"x\" }}}}'}}]}}"
    );
    let trace = run_case(&spec, &[count_report(&[])]);
    let codes = trace.error_codes.clone();
    // The report is recorded with its zero output.
    assert_eq!(trace.count("StepReported"), 1);
    assert_eq!(trace.step("count").status, StepStatus::Succeeded);
    assert_eq!(trace.step("count").outputs["items"], serde_json::json!([]));
    // The guarded step fails with the fault, and so does the run.
    let recorded = faults(&trace);
    assert_eq!(recorded.len(), 1, "{codes:?}");
    let fault = &recorded[0];
    assert!(fault.code.starts_with("expression."), "{}", fault.code);
    assert_eq!(fault.step_id, "ratio");
    assert_eq!(fault.step_run_id, trace.step("ratio").id);
    let expression = fault.expression.as_ref().unwrap();
    assert_eq!(expression.path, "/spec/steps/1/if");
    assert!(!expression.detail.is_empty());
    assert_eq!(trace.step("ratio").status, StepStatus::Failed);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(trace.state.runtime_errors, recorded);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn an_earlier_engine_version_still_refuses_the_report() {
    let spec = format!(
        "spec: {{steps: [{COUNT}, {{id: ratio, title: Ratio, if: '${{{{ {FIRST} == \"x\" }}}}'}}]}}"
    );
    let trace = run_case_at_version(&spec, &[count_report(&[])], 8);
    // The harness folds the report, then the decider refuses to plan past
    // it: under version 8 the host rolls back the whole commit.
    assert!(trace.error_codes[0].starts_with("expression."));
    assert_eq!(trace.count("ExecutionFaulted"), 0);
    assert_eq!(trace.step("ratio").status, StepStatus::Pending);
    assert_eq!(trace.state.status, ExecutionStatus::Running);
}

#[test]
fn a_group_catch_handles_an_expression_fault() {
    let spec = format!(
        "spec: {{steps: [{COUNT}, {{id: guarded, steps: [{{id: ratio, title: Ratio, if: '${{{{ {FIRST} == \"x\" }}}}'}}], catch: [{{id: recover, title: Recover}}]}}]}}"
    );
    let trace = run_case(&spec, &[count_report(&[])]);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.count("CatchActivated"), 1);
    assert_eq!(trace.ready, ["recover"]);
    assert_eq!(trace.step("ratio").status, StepStatus::Failed);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn on_failure_continue_moves_past_a_faulted_set() {
    let spec = format!(
        "spec: {{vars: {{ratio: none}}, steps: [{COUNT}, {{id: compute, on_failure: continue, set: {{vars: {{ratio: '${{{{ {FIRST} }}}}'}}}}}}, {{id: next, title: Next}}]}}"
    );
    let trace = run_case(&spec, &[count_report(&[])]);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.step("compute").status, StepStatus::Failed);
    assert_eq!(trace.count("DataChanged"), 0);
    assert_eq!(trace.ready, ["next"]);
    assert_eq!(trace.state.status, ExecutionStatus::Running);
    let fault = &faults(&trace)[0];
    assert_eq!(
        fault.expression.as_ref().unwrap().path,
        "/spec/steps/1/set/vars/ratio"
    );
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_switch_that_cannot_choose_fails_without_selecting_a_branch() {
    let spec = format!(
        "spec: {{steps: [{COUNT}, {{id: choose, switch: {{cases: [{{when: '${{{{ {FIRST} == \"x\" }}}}', steps: [{{id: a, title: A}}]}}], default: {{steps: [{{id: b, title: B}}]}}}}}}]}}"
    );
    let trace = run_case(&spec, &[count_report(&[])]);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.count("BranchSelected"), 0);
    assert_eq!(trace.step("choose").status, StepStatus::Failed);
    assert!(trace.step("a").id.is_none() && trace.step("b").id.is_none());
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn an_output_that_cannot_be_evaluated_fails_the_run_but_keeps_the_report() {
    let spec = format!("spec: {{steps: [{COUNT}], outputs: {{ratio: '${{{{ {FIRST} }}}}'}}}}");
    let trace = run_case(&spec, &[count_report(&[])]);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.step("count").status, StepStatus::Succeeded);
    let fault = &faults(&trace)[0];
    assert!(fault.step_id.is_empty() && fault.step_run_id.is_none());
    assert_eq!(
        fault.expression.as_ref().unwrap().path,
        "/spec/outputs/ratio"
    );
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(
        trace.state.terminal_reason.as_deref(),
        Some(fault.code.as_str())
    );
    // A failed run closes with the outputs it can evaluate, null otherwise.
    assert_eq!(trace.state.outputs["ratio"], serde_json::Value::Null);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn an_output_fault_after_cleanup_fails_the_run() {
    let spec = format!(
        "spec: {{steps: [{COUNT}], finally: [{{id: tidy, title: Tidy}}], outputs: {{ratio: '${{{{ {FIRST} }}}}'}}}}"
    );
    let trace = run_case(&spec, &[count_report(&[]), succeeded("tidy")]);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.step("tidy").status, StepStatus::Succeeded);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_recorded_fault_is_checked_on_replay() {
    let spec = format!(
        "spec: {{steps: [{COUNT}, {{id: ratio, title: Ratio, if: '${{{{ {FIRST} == \"x\" }}}}'}}]}}"
    );
    let mut trace = run_case(&spec, &[]);
    let fault = |code: &str, path: &str| RuntimeFault {
        step_id: "ratio".into(),
        code: code.into(),
        step_run_id: Some("sr_00000000000000000000000099".parse().unwrap()),
        expression: Some(ExpressionFault {
            path: path.into(),
            detail: "x".into(),
        }),
    };
    let at = trace.state.at_ms;
    // Not on the frontier yet (`count` is open).
    trace.append(
        Event::ExecutionFaulted {
            fault: fault("expression.type_error", "/spec/steps/1/if"),
        },
        runbook_model::ActorRef::System,
        at,
    );
    // Only expression codes, with a bounded path.
    trace.append(
        Event::ExecutionFaulted {
            fault: fault("engine.invariant", "/spec/steps/1/if"),
        },
        runbook_model::ActorRef::System,
        at,
    );
    trace.append(
        Event::ExecutionFaulted {
            fault: fault(
                "expression.type_error",
                &"p".repeat(MAX_FAULT_TEXT_BYTES + 1),
            ),
        },
        runbook_model::ActorRef::System,
        at,
    );
    assert_eq!(
        *trace.error_codes,
        [
            "step.not_ready",
            "execution.invalid_fault",
            "execution.invalid_fault"
        ]
    );
    assert_eq!(trace.count("ExecutionFaulted"), 0);

    // A version 8 run refuses the fault outright.
    let mut old = run_case_at_version(&spec, &[count_report(&["x"])], 8);
    let at = old.state.at_ms;
    old.append(
        Event::ExecutionFaulted {
            fault: fault("expression.type_error", "/spec/steps/1/if"),
        },
        runbook_model::ActorRef::System,
        at,
    );
    assert!(
        old.error_codes
            .contains(&"execution.invalid_fault".to_string())
    );
}
