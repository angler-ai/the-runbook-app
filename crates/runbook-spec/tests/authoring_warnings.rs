//! Nonblocking publish warnings: reads of possibly skipped steps' outputs
//! and agent outputs named `summary`.
use runbook_spec::{CompileContext, compile, parse};

fn warnings(spec: &str) -> Vec<(String, String)> {
    let source = format!(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: test, title: Test}}\n{spec}"
    );
    compile(&parse(&source).unwrap(), &CompileContext::default())
        .unwrap()
        .warnings()
        .iter()
        .filter(|w| w.code != "spec.agent_model_dynamic")
        .map(|w| (w.code.clone(), w.path.clone()))
        .collect()
}
fn skippable(path: &str) -> (String, String) {
    ("spec.skippable_output_read".into(), path.into())
}

const STEPS: &str = "spec:
  inputs: {go: {type: boolean, default: true}}
  steps:
    - id: dedupe
      title: Dedupe
      outputs: {is_new: {type: boolean, required: true}}
    - id: investigate
      if: '${{ steps.dedupe.outputs.is_new }}'
      title: Investigate
      outputs: {text: {type: string}}
    - id: reply
      if: '${{ steps.dedupe.outputs.is_new }}'
      title: Reply
      with: {text: '${{ steps.investigate.outputs.text }}'}
    - id: stamp
      title: Stamp
      with: {text: '${{ steps.investigate.outputs.text }}'}
    - id: guarded
      title: Guarded
      with:
        text: \"${{ steps.dedupe.outputs.is_new ? steps.investigate.outputs.text : '' }}\"
        defaulted: \"${{ steps.investigate.outputs.text ?? '' }}\"
        status: \"${{ steps.investigate.status }}\"
";

#[test]
fn step_inputs_warn_only_when_the_producer_may_not_run_with_them() {
    assert_eq!(warnings(STEPS), [skippable("/spec/steps/3/with/text")]);
}

#[test]
fn required_run_outputs_warn_and_optional_or_defaulted_ones_do_not() {
    let spec = format!(
        "{STEPS}  outputs:
    plain: '${{{{ steps.investigate.outputs.text }}}}'
    optional: {{value: '${{{{ steps.investigate.outputs.text }}}}', required: false}}
    defaulted: \"${{{{ steps.investigate.outputs.text ?? 'none' }}}}\"
    unconditional: '${{{{ steps.dedupe.outputs.is_new }}}}'
"
    );
    assert_eq!(
        warnings(&spec),
        [
            skippable("/spec/steps/3/with/text"),
            skippable("/spec/outputs/plain"),
        ]
    );
}

#[test]
fn switch_branches_and_catch_blocks_may_be_skipped() {
    let spec = "spec:
  inputs: {mode: {type: string, default: a}}
  steps:
    - id: choose
      switch:
        cases:
          - when: \"${{ inputs.mode == 'a' }}\"
            steps:
              - {id: a, title: A, outputs: {x: {type: string}}}
              - {id: same, title: Same, with: {x: '${{ steps.a.outputs.x }}'}}
    - id: try
      steps: [{id: work, title: Work}]
      catch: [{id: rescue, title: Rescue, outputs: {x: {type: string}}}]
  outputs:
    from_case: '${{ steps.a.outputs.x }}'
    from_catch: '${{ steps.rescue.outputs.x }}'
    guarded: \"${{ inputs.mode == 'a' ? steps.a.outputs.x : '' }}\"
";
    assert_eq!(
        warnings(spec),
        [
            skippable("/spec/outputs/from_case"),
            skippable("/spec/outputs/from_catch"),
        ]
    );
}

#[test]
fn agent_outputs_named_summary_warn() {
    let spec = "spec:
  steps:
    - {id: ask, actor: agent, title: Ask, outputs: {summary: {type: string}}}
    - {id: either, actor: any, title: Either, outputs: {summary: {type: string}}}
    - {id: person, actor: human, title: Person, outputs: {summary: {type: string}}}
    - {id: fine, actor: agent, title: Fine, outputs: {reply_text: {type: string}}}
";
    assert_eq!(
        warnings(spec),
        [
            (
                "spec.output_named_summary".to_string(),
                "/spec/steps/0/outputs/summary".to_string()
            ),
            (
                "spec.output_named_summary".to_string(),
                "/spec/steps/1/outputs/summary".to_string()
            ),
        ]
    );
}
