use super::*;
use crate::assistant::tools::Catalog;
use crate::assistant::tools::mode;
use runbook_mcp::assistant::Mode;

#[test]
fn references_and_examples_are_release_valid() {
    let schema: Value =
        serde_json::from_str(include_str!("../../../../../schemas/runbook-v1.json")).unwrap();
    let validator = jsonschema::validator_for(&schema).unwrap();
    let catalog = Catalog::new();
    let mut examples = 0;
    for (topic, text) in std::iter::once(("base", BASE.to_owned())).chain(
        GUIDES
            .iter()
            .map(|(topic, _)| (*topic, load(topic).unwrap())),
    ) {
        assert!(
            text.len() <= if topic == "base" { 2000 } else { 3000 },
            "{topic}"
        );
        for forbidden in [
            "CLI",
            " --",
            "runbook pull",
            "runbook push",
            "runbook step ",
            "runbook run ",
            "runbook docs ",
            "runbook login",
            "runbook whoami",
            "claim_step",
            "claim_id",
            "session_id",
            "generation",
            "RUNBOOK_TOKEN",
            "://",
            "/v1/",
            "/device",
            "/login",
            "/oauth",
            "](",
        ] {
            assert!(!text.contains(forbidden), "{topic}: {forbidden}");
        }
        // Guide notation: tool_name() and doc:path. No unchecked web links.
        for prefix in text.rsplit("()").skip(1) {
            let name = prefix
                .rsplit(|c: char| !c.is_ascii_alphanumeric() && c != '_')
                .next()
                .unwrap();
            assert!(
                catalog
                    .definitions()
                    .into_iter()
                    .chain(catalog.operations.iter())
                    .any(|d| d["name"] == name),
                "{topic}: {name}"
            );
            if !matches!(
                name,
                "find_tools"
                    | "use_tool"
                    | "open_page"
                    | "show_approval"
                    | "show_run"
                    | "show_runbook"
                    | "load_guide"
            ) {
                assert_ne!(mode(name), Mode::Link, "{topic}: {name}");
            }
        }
        for tail in text.split("doc:").skip(1) {
            let path = tail
                .split(|c: char| !c.is_ascii_alphanumeric() && !matches!(c, '/' | '-'))
                .next()
                .unwrap();
            assert!(
                !path.is_empty() && runbook_core::docs::read(path, None).is_some(),
                "{topic}: {path}"
            );
        }
        for block in text.split("```").skip(1).step_by(2) {
            let yaml = block.strip_prefix("yaml\n").unwrap();
            let spec = runbook_spec::parse(yaml).unwrap();
            validator.validate(spec.source_json()).unwrap();
            let report = runbook_spec::authoring::validate_source(yaml, &Default::default());
            assert!(report.diagnostics.is_empty(), "{:?}", report.diagnostics);
            let plan = runbook_spec::normalize(&spec).unwrap();
            assert_eq!(
                report.step_budget,
                Some(runbook_spec::estimate_step_runs(&plan).unwrap())
            );
            examples += 1;
        }
    }
    assert!(examples >= 2);
}

#[test]
fn cache_prefix_and_guide_selection() {
    let catalog = Catalog::new();
    let initial = catalog.definitions();
    assert_eq!(initial, Catalog::new().definitions());
    assert_eq!(
        initial.iter().filter(|n| n["name"] == "load_guide").count(),
        1
    );
    assert_eq!(catalog.find("get_function")[0]["name"], "get_function");
    for (topic, _) in GUIDES {
        assert!(read(&json!({"topic":topic})).0);
        assert!(!system("organization").contains(&load(topic).unwrap()));
    }
    assert!(load("../unknown").is_none());
    assert_eq!(initial, catalog.definitions());
}

#[test]
fn person_catalog_drops_worker_credentials_and_command_examples() {
    let catalog = Catalog::new();
    for d in catalog
        .definitions()
        .into_iter()
        .chain(catalog.operations.iter())
    {
        let rendered = d.to_string();
        for forbidden in [
            "CLI:",
            " --json",
            "claim_step",
            "claim_id",
            r#""claim""#,
            "session_id",
        ] {
            assert!(!rendered.contains(forbidden), "{}: {forbidden}", d["name"]);
        }
    }
}
