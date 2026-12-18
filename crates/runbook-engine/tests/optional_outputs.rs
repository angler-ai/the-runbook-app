//! Optional run outputs and `??` defaults over a skipped step.
mod support;
use runbook_model::ExecutionStatus;
use serde_json::json;
use support::*;

const SKIPPED: &str = "spec:\n  steps:\n    - id: maybe\n      if: '${{ false }}'\n      title: Maybe\n      outputs: {x: {type: string}}\n";

#[test]
fn optional_output_reading_a_skipped_step_is_null() {
    let trace = run_case(
        &format!(
            "{SKIPPED}  outputs:\n    x: {{value: '${{{{ steps.maybe.outputs.x }}}}', required: false}}\n    y: \"${{{{ steps.maybe.outputs.x ?? 'none' }}}}\"\n    z: {{value: '${{{{ steps.maybe.status }}}}', required: true}}\n"
        ),
        &[],
    );
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    assert_eq!(trace.state.status, ExecutionStatus::Succeeded);
    assert_eq!(trace.state.outputs["x"], json!(null));
    assert_eq!(trace.state.outputs["y"], json!("none"));
    assert_eq!(trace.state.outputs["z"], json!("skipped"));
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn required_output_reading_a_skipped_step_still_fails() {
    let trace = run_case(
        &format!("{SKIPPED}  outputs:\n    x: '${{{{ steps.maybe.outputs.x }}}}'\n"),
        &[],
    );
    assert_eq!(trace.error_codes, ["expression.missing_value"]);
    assert_ne!(trace.state.status, ExecutionStatus::Succeeded);
}
