use runbook_spec::{compile, parse, restore};
fn source(name: &str, kind: &str, suffix: &str) -> String {
    format!(
        "metadata: {{id: run}}\nspec:\n  steps:\n    - id: task\n      title: Task\n      outputs: {{{name}: {{type: {kind}{suffix}}}}}\n"
    )
}
#[test]
fn metric_types_and_identity() {
    for kind in [
        "number",
        "integer",
        "duration",
        "boolean",
        "enum, options: [yes, no]",
    ] {
        let build = |suffix: &str| {
            compile(
                &parse(&source("sample", kind, suffix)).unwrap(),
                &Default::default(),
            )
            .unwrap()
        };
        let old = build("");
        let empty = build(", metric: false");
        assert_eq!(old.hash(), empty.hash());
        let yes = build(", metric: true");
        assert_eq!(restore(yes.snapshot_bytes()).unwrap().ir(), yes.ir());
        assert_ne!(yes.hash(), old.hash());
        assert_eq!(yes.hash(), build(", metric: {}").hash());
        let named = build(", metric: {title: Speed, unit: ms}");
        assert_ne!(yes.hash(), named.hash());
        assert_eq!(restore(named.snapshot_bytes()).unwrap().ir(), named.ir());
    }
}
fn fails(src: &str, code: &str) {
    let result = parse(src).and_then(|s| compile(&s, &Default::default()));
    assert!(result.is_err(), "accepted {src}");
    assert!(
        result.err().unwrap().iter().any(|d| d.code.contains(code)),
        "{src}"
    );
}
#[test]
fn restricted_metrics() {
    for ty in [
        "text",
        "string",
        "url",
        "email",
        "user",
        "multi_enum, options: [a]",
        "object, properties: {}",
        "list, items: {type: number}",
        "date",
        "datetime",
    ] {
        fails(&source("sample", ty, ", metric: true"), "spec.metric_type")
    }
    for key in [
        "password",
        "client_secret",
        "signature",
        "authorization",
        "private_key",
        "passwd",
        "myCredential",
    ] {
        fails(
            &source(key, "number", ", metric: true"),
            "spec.metric_secret",
        )
    }
    fails(
        &source("n", "enum, options: [xoxb-sample, safe]", ", metric: true"),
        "spec.metric_secret",
    );
    for opts in [
        "title: ''",
        "unit: ''",
        "unit: abcdefghijklmnopq",
        "other: hi",
        "title: 4",
    ] {
        fails(
            &source("sample", "number", &format!(", metric: {{{opts}}}")),
            "spec.",
        )
    }
    for section in ["inputs", "fields", "outputs"] {
        fails(
            &format!(
                "spec:\n  {section}: {{x: {{type: number, metric: true}}}}\n  steps: [{{id: go, title: Go}}]"
            ),
            "spec.",
        )
    }
    fails(
        &source(
            "outer",
            "object, properties: {x: {type: integer, metric: true}}",
            "",
        ),
        "spec.",
    );
}

#[test]
fn token_counts_are_measurements_but_enum_tokens_are_credentials() {
    for (name, kind) in [
        ("tokens_used", "integer"),
        ("input_tokens", "number"),
        ("output_token_count", "integer"),
        ("token_latency", "duration"),
        ("token_present", "boolean"),
        ("signal_sig", "number"),
    ] {
        let spec = parse(&source(name, kind, ", metric: true")).unwrap();
        compile(&spec, &Default::default()).unwrap();
    }
    for name in ["api_token", "token_value", "access_token", "some_sig"] {
        fails(
            &source(name, "enum, options: [a,b]", ", metric: true"),
            "spec.metric_secret",
        );
    }
    fails(
        &source("password_length", "integer", ", metric: true"),
        "spec.metric_secret",
    );
}
