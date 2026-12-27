//! Arrays preserve duplicate decisions, unlike a JSON object keyed by ID.
use serde::Deserialize;
use serde_json::Value;
use std::collections::BTreeSet;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Row {
    operation: String,
    cli: Value,
    mcp: Value,
    reason: Option<String>,
    caller: String,
}

#[test]
fn api_coverage() {
    let spec: Value =
        serde_json::from_str(include_str!("../../../api/openapi.draft.json")).unwrap();
    let runner: Value =
        serde_json::from_str(include_str!("../../runbook-api/src/runner_routes.json")).unwrap();
    let mut expected = BTreeSet::new();
    for path in spec["paths"].as_object().unwrap().values() {
        for (verb, op) in path.as_object().unwrap() {
            if matches!(
                verb.as_str(),
                "parameters" | "summary" | "description" | "servers"
            ) {
                continue;
            }
            let id = op["operationId"].as_str().expect("missing operationId");
            assert!(
                expected.insert(id.to_owned()),
                "duplicate API operation {id}"
            );
        }
    }
    for route in runner["routes"].as_array().unwrap() {
        let id = format!(
            "{} {}",
            route["method"].as_str().unwrap(),
            route["path"].as_str().unwrap()
        );
        assert!(expected.insert(id.clone()), "duplicate proxy route {id}");
    }
    let tools = runbook_mcp::tool_definitions();
    eprintln!(
        "tools/list: {} tools, {} bytes",
        tools.len(),
        serde_json::to_vec(&serde_json::json!({"tools":tools}))
            .unwrap()
            .len()
    );
    let rows: Vec<Row> =
        serde_json::from_str(include_str!("../../../api/agent-coverage.json")).unwrap();
    let agent = runbook_mcp::access::catalog(runbook_mcp::backend::Caller::Agent);
    let enabled = runbook_mcp::access::catalog(runbook_mcp::backend::Caller::AgentEveryday);
    for row in rows {
        let id = row.operation;
        assert!(expected.remove(&id), "stale or duplicate operation {id}");
        assert!(
            matches!(
                row.caller.as_str(),
                "any" | "person" | "browser" | "internal" | "opt_in"
            ),
            "{id}: invalid caller"
        );
        assert!(
            !row.mcp.is_null() || !matches!(row.caller.as_str(), "any" | "opt_in"),
            "{id}: missing agent tool"
        );
        if !row.cli.is_null() {
            let cli = row.cli.as_str().unwrap();
            assert!(cli.starts_with("runbook "), "{id}: invalid command");
            super::mcp_parity_tests::check(cli).unwrap_or_else(|err| panic!("{id}: {err}"));
        }
        if !row.mcp.is_null() {
            // Function webhook targets share tools with URL webhooks,
            // whose separate operations permit agents.
            let function_only = matches!(
                id.as_str(),
                "delete_v1_projects__p__webhook_targets__id_"
                    | "patch_v1_projects__p__webhook_targets__id_"
            );
            let available = agent.iter().any(|t| t["name"] == row.mcp) && !function_only;
            let opt_in = enabled.iter().any(|t| t["name"] == row.mcp) && !function_only;
            assert_eq!(
                row.caller,
                if available {
                    "any"
                } else if opt_in {
                    "opt_in"
                } else {
                    "person"
                },
                "{id}"
            );
            assert!(
                row.mcp.is_string() && tools.iter().any(|t| t["name"] == row.mcp),
                "{id}: unknown tool {}",
                row.mcp
            );
        }
        if row.cli.is_null() || row.mcp.is_null() {
            let (kind, why) = row
                .reason
                .as_deref()
                .and_then(|r| r.split_once(": "))
                .unwrap_or_else(|| panic!("{id}: missing reason"));
            assert!(
                matches!(
                    kind,
                    "internal" | "people_only" | "browser_asset" | "secret"
                ) && why.trim_end_matches('.').split_whitespace().count() > 1
                    && why.ends_with('.'),
                "{id}: invalid reason"
            );
        }
    }
    assert!(expected.is_empty(), "missing decisions: {expected:?}");
}

#[test]
fn control_commands_parse() {
    use clap::Parser;
    for args in [
        "run continue exe_1 --source-sequence 8 --idempotency-key retry",
        "run comment add exe_1 --body hello",
        "run comment edit exe_1 cmt_1 --body updated --revision 4",
        "step reassign sr_1 --to usr_2 --revision 1",
        "run record-result sr_1 --reason late --outputs {}",
        "run test rb_1 --revision 2",
        "org analytics summary --from 2026-01-01 --to 2026-02-01 --tz UTC",
        "org audit --csv",
        "org git-publish-policy",
        "user role usr_1",
        "user offboarding usr_1",
        "function test --project demo",
        "function receipts resolve --project demo",
        "project function-capacity --project demo",
        "schedule resume --project demo --runbook rb_1 --trigger daily",
    ] {
        let cmd = format!("runbook {args} --json");
        assert!(
            super::Cli::try_parse_from(cmd.split_whitespace())
                .unwrap()
                .command
                .is_json_or_jsonl(),
            "{cmd}"
        );
    }
}
