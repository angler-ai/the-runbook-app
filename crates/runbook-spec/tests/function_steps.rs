use runbook_spec::{normalize, parse};

#[test]
fn function_steps_normalize_inside_cleanup() {
    for runtime in ["python@3.12", "node@26"] {
        let spec = parse(&format!(
            "metadata: {{id: sample}}\nspec:\n  steps: [{{id: work}}]\n  finally:\n    - id: clean\n      run: {{runtime: '{runtime}', script: 'print(42)'}}\n"
        ))
        .unwrap();
        normalize(&spec).unwrap();
    }
}

#[test]
fn run_and_call_report_a_conflicting_step_type() {
    let spec = parse(
        "metadata: {id: sample}\nspec:\n  steps:\n    - id: work\n      run: {runtime: python, script: pass}\n      call: {runbook: other}\n",
    )
    .unwrap();
    assert_eq!(
        normalize(&spec).unwrap_err()[0].code,
        "spec.function_step_conflict"
    );
}

use runbook_model::function::*;
use runbook_spec::{
    CompileContext, compile, compile_with_functions,
    functions::{
        FunctionCompileOptions, FunctionLibraryEntry, SyntaxCheck, SyntaxError, SyntaxValidator,
        parse_typescript_contract, resolve_function_reference, source_digest,
    },
    restore,
};
use serde_json::{Value, json};
use std::collections::BTreeMap;

fn document(body: Value) -> runbook_spec::Spec {
    parse(&json!({"metadata":{"id":"sample"}, "spec":body}).to_string()).unwrap()
}

#[test]
fn function_diagnostics_identify_bad_shapes_and_inherited_retry() {
    for (body, code, path) in [
        (
            json!({"steps":[{"id":"task","actor":"agent","run":{"script":"pass","runtime":"python"}}]}),
            "spec.function_step_conflict",
            "/spec/steps/0/actor",
        ),
        (
            json!({"steps":[{"id":"task","run":{"script":"pass","runtime":"python","call":{"runbook":"hidden"}}}]}),
            "spec.function_step_conflict",
            "/spec/steps/0/run/call",
        ),
        (
            json!({"functions":{"sample":"./lib/../sample.py"},"steps":[{"id":"task"}]}),
            "spec.function_path",
            "/spec/functions/sample",
        ),
        (
            json!({"functions":{"sample":123},"steps":[{"id":"task"}]}),
            "spec.invalid_shape",
            "/spec/functions/sample",
        ),
        (
            json!({"functions":{"sample":"./sample.py"},"steps":[{"id":"task","run":{"function":"sample","runtime":"node"}}]}),
            "spec.function_runtime_family",
            "/spec/steps/0/run/runtime",
        ),
        (
            json!({"steps":[{"id":"task","run":{"script":"pass","function":"sample","runtime":"python"}}]}),
            "spec.function_source_choice",
            "/spec/steps/0/run",
        ),
        (
            json!({"steps":[{"id":"task","run":{"runtime":"python","script":[]}}]}),
            "spec.invalid_shape",
            "/spec/steps/0/run/script",
        ),
        (
            json!({"defaults":{"retry":{"max_attempts":2}},"steps":[{"id":"task","run":{"runtime":"python","script":"pass"}}]}),
            "spec.function_retry_policy",
            "/spec/steps/0/retry",
        ),
        (
            json!({"steps":[{"id":"task","retry":{"max_attempts":2,"on":["failed"]},"run":{"runtime":"python","script":"pass"}}]}),
            "spec.function_retry_policy",
            "/spec/steps/0/retry",
        ),
        (
            json!({"steps":[{"id":"task","idempotency_key":"key"}]}),
            "spec.operation_key_requires_agent_or_function",
            "/spec/steps/0/idempotency_key",
        ),
    ] {
        let err = &normalize(&document(body)).unwrap_err()[0];
        assert_eq!((&*err.code, &*err.path), (code, path));
    }
}

#[test]
fn feature_detection_includes_nested_finally_but_skips_opaque_data() {
    let spec = document(json!({
        "steps": [{
            "id":"group", "steps":[{"id":"main","with":{"run":"data"}}],
            "finally":[{"id":"cleanup","run":{"runtime":"python","script":"pass"}}]
        }]
    }));
    assert_eq!(
        spec.function_feature_path().as_deref(),
        Some("/spec/steps/0/finally/0/run")
    );
    let spec =
        document(json!({"steps":[{"id":"main","with":{"run":"data","idempotency_key":"data"}}]}));
    assert!(spec.function_feature_path().is_none());
}

#[test]
fn inline_schema_checks_literals_and_expression_shapes_without_touching_script() {
    for (provided, expected) in [
        (json!({}), Some("data.required")),
        (
            json!({"quantity": 5, "extra": "typo"}),
            Some("data.unknown_field"),
        ),
        (json!({"quantity": "five"}), Some("data.type_error")),
        (
            json!({"quantity": "${{ inputs.label }}"}),
            Some("expression.type_error"),
        ),
        (json!({"quantity": "${{ inputs.count }}"}), None),
    ] {
        let spec = document(json!({
            "inputs": {"count": {"type":"integer","required":true}, "label":{"type":"string","required":true}},
            "steps": [{"id":"main", "with":provided, "run":{
                "runtime":"node", "script":"const text = '${{ inputs.absent }}';",
                "inputs":{"quantity":{"type":"integer","required":true}}
            }}]
        }));
        let result = compile_with_functions(&spec, &CompileContext::default(), &Default::default());
        if let Some(code) = expected {
            assert_eq!(result.unwrap_err()[0].code, code);
        } else {
            let draft = result.unwrap();
            assert!(draft.snapshot_bytes().is_empty());
            assert_eq!(
                draft.admit_function_run().unwrap_err()[0].code,
                "spec.function_review_required"
            );
            assert_eq!(
                compile(&spec, &CompileContext::default()).unwrap_err()[0].code,
                "spec.function_review_required"
            );
        }
    }
}

const TS_LIBRARY: &str = "/* runbook-function:v1\ninputs:\n  quantity: { type: integer, required: true }\noutputs:\n  count: {type: integer, required: true}\nconnections: [ledger]\n*/\nexport const identity = (n: number) => n;\n";

fn library(family: RuntimeFamily) -> FunctionLibraryEntry {
    FunctionLibraryEntry {
        name: "count".into(),
        reference: None,
        family,
        version: FunctionVersionPin {
            function_id: "fn_count".into(),
            version: 1,
            digest: source_digest(TS_LIBRARY),
        },
        contract: parse_typescript_contract(TS_LIBRARY).unwrap(),
        profiles: RuntimeProfile::for_family(family).iter().copied().collect(),
    }
}

#[test]
fn library_contracts_supply_outputs_and_reject_different_assertions() {
    for (family, suffix) in [(RuntimeFamily::Python, "py"), (RuntimeFamily::Node, "ts")] {
        let body = json!({
            "functions":{"count":format!("./lib/count.{suffix}")},
            "steps":[{"id":"main","run":{"function":"count"},"with":{"quantity":1}}],
            "outputs":{"count":"${{ steps.main.outputs.count }}"}
        });
        let entries = [library(family)];
        let opts = FunctionCompileOptions {
            library: &entries,
            ..Default::default()
        };
        let draft =
            compile_with_functions(&document(body.clone()), &Default::default(), &opts).unwrap();
        let step = draft
            .ir()
            .function_feature_tasks()
            .next()
            .unwrap()
            .1
            .function
            .as_ref()
            .unwrap();
        assert_eq!(step.runtime.family(), family);
        let mut tracked = body.clone();
        tracked["steps"][0]["outputs"] =
            json!({"count":{"type":"integer","required":true,"metric":true}});
        let compiled =
            compile_with_functions(&document(tracked), &Default::default(), &opts).unwrap();
        assert_eq!(compiled.ir().metric_outputs().count(), 1);
        for (key, path) in [
            ("inputs", "/spec/steps/0/run/inputs"),
            ("outputs", "/spec/steps/0/outputs"),
        ] {
            let mut wrong = body.clone();
            if key == "inputs" {
                wrong["steps"][0]["run"][key] = json!({});
            } else {
                wrong["steps"][0][key] = json!({});
            }
            let err = &compile_with_functions(&document(wrong), &Default::default(), &opts)
                .unwrap_err()[0];
            assert_eq!(
                (&*err.code, &*err.path),
                ("spec.function_contract_mismatch", path)
            );
        }
    }
}

#[test]
fn library_resolution_prefers_exact_provenance_and_checks_the_fallback_language() {
    let mut exact = library(RuntimeFamily::Node);
    exact.name = "renamed".into();
    exact.reference = Some("lib/count.ts".into());
    let other = library(RuntimeFamily::Python);
    let entries = [other.clone(), exact];
    assert_eq!(
        resolve_function_reference(&entries, "./lib/count.ts")
            .unwrap()
            .name,
        "renamed"
    );
    assert_eq!(
        resolve_function_reference(&entries, "old/count.ts")
            .unwrap_err()
            .code,
        "spec.function_runtime_family"
    );
    assert_eq!(
        resolve_function_reference(&[other.clone(), other], "count.py")
            .unwrap_err()
            .code,
        "spec.function_ambiguous"
    );
}

#[test]
fn typescript_contract_requires_a_leading_header_and_closed_safe_yaml() {
    for (source, code) in [
        (
            "const sample = '/* runbook-function:v1';",
            "spec.function_contract_header",
        ),
        (
            "/* runbook-function:v2\ninputs: {}\n*/",
            "spec.function_contract_header",
        ),
        (
            "/* runbook-function:v1\ninputs: {}\noutputs: {}\n*/",
            "spec.function_contract_required",
        ),
        (
            "/* runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\nenvironment: tools\n*/",
            "spec.function_contract_key",
        ),
        (
            "/* runbook-function:v1\ninputs: &in {}\noutputs: *in\nconnections: []\n*/",
            "spec.yaml_feature_forbidden",
        ),
    ] {
        assert_eq!(parse_typescript_contract(source).unwrap_err().code, code);
    }
    assert_eq!(
        parse_typescript_contract(TS_LIBRARY).unwrap().connections,
        ["ledger"]
    );
}

struct ReviewedSyntax;
impl SyntaxValidator for ReviewedSyntax {
    fn check(
        &self,
        profile: RuntimeProfile,
        release: Option<&str>,
        _source: &str,
        _: bool,
    ) -> Result<SyntaxCheck, SyntaxError> {
        if profile == RuntimeProfile::Node26 && release == Some("26.8.1") {
            Ok(SyntaxCheck::default())
        } else {
            Err(SyntaxError::Unavailable {
                message: "The requested interpreter differs from the reviewed release.".into(),
            })
        }
    }
}

#[test]
fn reviewed_library_pins_round_trip_and_participate_in_the_hash() {
    let spec = document(json!({
        "functions":{"count":"./lib/count.ts"},
        "steps":[{"id":"main", "environment":"worker", "run":{"function":"count"}, "with":{"quantity":1}, "outputs":{"count":{"type":"integer","required":true,"metric":true}}}]
    }));
    let entries = [library(RuntimeFamily::Node)];
    let bytes = [(source_digest(TS_LIBRARY), TS_LIBRARY.into())].into();
    let pins = BTreeMap::from([(
        "main".into(),
        FunctionExecutionPin {
            group_id: "group".into(),
            environment_name: Some("worker".into()),
            environment: FunctionEnvironmentPin {
                environment_id: "env".into(),
                environment_version: 1,
                profile: RuntimeProfile::Node26,
                release: "26.8.1".into(),
                image_digest: format!("sha256:{}", "a".repeat(64)),
            },
            connections: BTreeMap::new(),
        },
    )]);
    let reviewed = |pins| {
        compile_with_functions(
            &spec,
            &Default::default(),
            &FunctionCompileOptions {
                library: &entries,
                library_sources: Some(&bytes),
                validator: Some(&ReviewedSyntax),
                reviewed: Some(pins),
                ..Default::default()
            },
        )
    };
    let compiled = reviewed(&pins).unwrap();
    let replayed = restore(compiled.snapshot_bytes()).unwrap();
    assert_eq!(replayed.ir().metric_outputs().count(), 1);
    assert_eq!(compiled.hash(), replayed.hash());
    assert_eq!(compiled.snapshot_bytes(), replayed.snapshot_bytes());
    assert!(replayed.admit_function_run().is_ok());
    assert_eq!(
        replayed.admit_new_run().unwrap_err()[0].code,
        "spec.function_admission_required"
    );
    let mut updated = pins.clone();
    updated
        .get_mut("main")
        .unwrap()
        .environment
        .environment_version = 2;
    assert_ne!(compiled.hash(), reviewed(&updated).unwrap().hash());
    let mut different_release = updated.clone();
    different_release
        .get_mut("main")
        .unwrap()
        .environment
        .release = "26.8.2".into();
    assert_eq!(
        reviewed(&different_release).unwrap_err()[0].code,
        "spec.function_validator_unavailable"
    );
}

#[test]
fn function_inputs_accept_number_expressions_and_runtime_defaults() {
    let spec = document(json!({
        "inputs": {"count":{"type":"integer","required":true}},
        "steps": [{"id":"main","run":{"runtime":"python","script":"pass","inputs":{
            "opts":{"type":"object","properties":{
                "factor":{"type":"number","required":true},
                "adjust":{"type":"integer","required":true,"default":2}
            }},
            "literal":{"type":"object","properties":{
                "factor":{"type":"integer","required":true,"default":1}
            }}
        }},"with":{"literal":{},"opts":{"factor":"${{ inputs.count }}"}}}]
    }));
    compile_with_functions(&spec, &Default::default(), &Default::default()).unwrap();
}

#[test]
fn function_can_override_inherited_retries_with_one_attempt() {
    let spec = document(json!({
        "defaults":{"retry":{"max_attempts":7,"on":["failed"]}},
        "steps":[{"id":"main","run":{"runtime":"python","script":"pass"},"retry":{"max_attempts":1}}]
    }));
    let ir = normalize(&spec).unwrap();
    let (_, task) = ir.function_feature_tasks().next().unwrap();
    assert_eq!(task.retry.max_attempts, 1);
    assert!(task.retry.on.is_empty());
}
