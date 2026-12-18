//! `spec.outputs` declaration form: `{ value, required }`.
use runbook_spec::{CompileContext, compile, normalize, parse};
use serde_json::{Value, json};

fn source(outputs: Value) -> runbook_spec::Spec {
    parse(
        &json!({"apiVersion":"therunbook.app/v1", "kind":"Runbook",
        "metadata":{"id":"test", "title":"Test"},
        "spec":{
            "steps":[{"id":"maybe","title":"Maybe","if":"${{ false }}",
                      "outputs":{"x":{"type":"string"}}}],
            "outputs": outputs}})
        .to_string(),
    )
    .unwrap()
}

#[test]
fn declaration_form_unwraps_the_value_and_records_optional_outputs() {
    let ir = normalize(&source(json!({
        "optional": {"value": "${{ steps.maybe.outputs.x }}", "required": false},
        "explicit": {"value": "${{ steps.maybe.status }}", "required": true},
        "plain": "${{ steps.maybe.status }}",
        // Not a declaration: another key, or a required that isn't a boolean.
        "literal": {"value": 1, "note": "kept"},
        "loose": {"value": 1, "required": "no"},
    })))
    .unwrap();
    assert_eq!(
        ir.outputs["optional"],
        json!("${{ steps.maybe.outputs.x }}")
    );
    assert_eq!(ir.outputs["explicit"], json!("${{ steps.maybe.status }}"));
    assert_eq!(ir.outputs["literal"], json!({"value": 1, "note": "kept"}));
    assert_eq!(ir.outputs["loose"], json!({"value": 1, "required": "no"}));
    assert_eq!(ir.optional_outputs.iter().collect::<Vec<_>>(), ["optional"]);
}

#[test]
fn required_declarations_hash_like_plain_values_and_optional_ones_do_not() {
    let hash = |outputs: Value| {
        *compile(&source(outputs), &CompileContext::default())
            .unwrap()
            .hash()
    };
    let plain = hash(json!({"s": "${{ steps.maybe.status }}"}));
    assert_eq!(
        plain,
        hash(json!({"s": {"value": "${{ steps.maybe.status }}", "required": true}}))
    );
    assert_ne!(
        plain,
        hash(json!({"s": {"value": "${{ steps.maybe.status }}", "required": false}}))
    );
}

#[test]
fn optional_outputs_and_declaration_shaped_values_survive_restore() {
    let compiled = compile(
        &source(json!({
            "optional": {"value": "${{ steps.maybe.outputs.x }}", "required": false},
            // A value that itself looks like a declaration stays a value.
            "nested": {"value": {"value": 1, "required": true}, "required": true},
        })),
        &CompileContext::default(),
    )
    .unwrap();
    assert_eq!(
        compiled.ir().outputs["nested"],
        json!({"value": 1, "required": true})
    );
    let restored = runbook_spec::restore(compiled.snapshot_bytes()).unwrap();
    assert_eq!(restored.ir(), compiled.ir());
    assert_eq!(restored.hash(), compiled.hash());
}
