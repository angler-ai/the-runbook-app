//! `payload: inputs` on a webhook trigger.
use runbook_spec::{CompileContext, compile, parse};
use serde_json::json;

fn source(payload: &str) -> String {
    format!(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: alert, title: Alert}}\nspec:\n  inputs:\n    alert_id: {{type: string, required: true}}\n    severity: {{type: string, required: true, default: warning}}\n  triggers:\n    webhook:\n      - id: investigate\n        payload: {payload}\n  steps:\n    - {{id: check, title: Check}}\n"
    )
}

#[test]
fn payload_inputs_compiles_like_the_written_out_form() {
    let short = compile(
        &parse(&source("inputs")).unwrap(),
        &CompileContext::default(),
    )
    .unwrap();
    let long = format!(
        "{}        inputs:\n          alert_id: '${{{{ payload.alert_id }}}}'\n          severity: '${{{{ payload.severity }}}}'\n",
        source(
            "\n          alert_id: {type: string, required: true}\n          severity: {type: string, default: warning}"
        )
        .replace("  steps:\n    - {id: check, title: Check}\n", "")
    ) + "  steps:\n    - {id: check, title: Check}\n";
    let long = compile(&parse(&long).unwrap(), &CompileContext::default()).unwrap();
    assert_eq!(short.ir().triggers, long.ir().triggers);
    assert_eq!(short.hash(), long.hash());
    let trigger = &short.ir().triggers.webhook[0];
    assert_eq!(
        serde_json::to_value(&trigger.inputs).unwrap(),
        json!({"alert_id": "${{ payload.alert_id }}", "severity": "${{ payload.severity }}"})
    );
    let restored = runbook_spec::restore(short.snapshot_bytes()).unwrap();
    assert_eq!(restored.ir().triggers, short.ir().triggers);
}

#[test]
fn payload_names_only_inputs() {
    let errors = compile(
        &parse(&source("outputs")).unwrap(),
        &CompileContext::default(),
    )
    .err()
    .unwrap();
    assert_eq!(errors[0].code, "spec.invalid_value");
    assert_eq!(errors[0].path, "/spec/triggers/webhook/0/payload");
}
