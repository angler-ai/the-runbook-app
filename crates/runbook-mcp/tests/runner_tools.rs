use runbook_mcp::backend::{Backend, BackendError, HttpCall, HttpReply};
use runbook_mcp::{call_tool, tool_definitions};
use serde_json::{Value, json};

#[derive(Default)]
struct Runner {
    reply: Value,
    calls: Vec<HttpCall>,
}

impl Backend for Runner {
    fn caller(&mut self) -> runbook_mcp::backend::Caller {
        runbook_mcp::backend::Caller::Human
    }
    fn call(&mut self, call: HttpCall) -> Result<HttpReply, BackendError> {
        self.calls.push(call);
        Ok(HttpReply {
            body: self.reply.clone(),
            etag: None,
        })
    }

    fn random_token(&mut self) -> Result<String, BackendError> {
        Ok("nonce".into())
    }

    fn web_origin(&self) -> Option<String> {
        Some("https://runbook.example".into())
    }
}

#[test]
fn mcp_credential_tool_never_accepts_value() {
    let tool = tool_definitions()
        .into_iter()
        .find(|def| def["name"] == "create_runner_credential")
        .unwrap();
    let schema = &tool["inputSchema"];
    assert!(schema["properties"].get("value").is_none());
    assert_eq!(schema["additionalProperties"], false);
    let mut runner = Runner {
        reply: json!({"id":"cred-1","status":"needs_secret"}),
        ..Default::default()
    };
    let mut args = json!({"install_id":"ri_1","name":"MCP","type":"mcp-bearer","config":{"url":"https://example.com/mcp"}});
    args["value"] = json!("unexpected input");
    let refused = call_tool(&mut runner, "create_runner_credential", &args);
    assert_eq!(refused["isError"], true);
    assert!(runner.calls.is_empty());
    args.as_object_mut().unwrap().remove("value");
    let result = call_tool(&mut runner, "create_runner_credential", &args);
    assert_eq!(runner.calls.len(), 1);
    assert_eq!(
        runner.calls[0].path,
        "/v1/runners/ri_1/proxy/runner/v1/credentials"
    );
    assert_eq!(
        runner.calls[0].body.as_ref().unwrap(),
        &json!({"name":"MCP","type":"mcp-bearer","config":{"url":"https://example.com/mcp"}})
    );
    let result = result.to_string();
    assert!(result.contains("https://runbook.example/settings/organization"));
    assert!(result.contains("runbook runner credential set cred-1 token --install ri_1"));
    let aws = json!({"install_id":"ri_1","name":"AWS","type":"aws-keys","config":{"regions":["us-east-1"],"services":["logs"]}});
    let result = call_tool(&mut runner, "create_runner_credential", &aws).to_string();
    assert!(result.contains("runbook runner credential set cred-1 keys --install ri_1"));
    assert_eq!(
        runner.calls[1].body.as_ref().unwrap()["config"],
        aws["config"]
    );
}

#[test]
fn mcp_widening_change_returns_proposal_id() {
    let mut runner = Runner {
        reply: json!({"id":"prop-1","expires_at":"2099-01-01T00:00:00Z"}),
        ..Default::default()
    };
    let result = call_tool(
        &mut runner,
        "update_runner_agent",
        &json!({
            "install_id":"ri_1","project_id":"prj_1","agent_id":"agent-1","change":{"credentials":["cred-1"]}
        }),
    );
    let text = result["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("\"proposal_id\":\"prop-1\""), "{text}");
    assert_eq!(runner.calls[0].method, "PATCH");
    assert_eq!(
        runner.calls[0].path,
        "/v1/runners/ri_1/proxy/runner/v1/projects/prj_1/agents/agent-1"
    );
}

#[test]
fn configuration_tools_use_runner_admin_routes() {
    let cases = [
        ("get_runner_policy", "GET", "policy", json!({}), Value::Null),
        (
            "update_runner_policy",
            "PUT",
            "policy",
            json!({"change":{"org_concurrency":2}}),
            json!({"org_concurrency":2}),
        ),
        (
            "list_runner_groups",
            "GET",
            "groups",
            json!({}),
            Value::Null,
        ),
        (
            "get_runner_group",
            "GET",
            "groups/fixture",
            json!({"id":"fixture"}),
            Value::Null,
        ),
        (
            "update_runner_group",
            "PATCH",
            "groups/fixture",
            json!({"id":"fixture", "change":{"concurrency":2}}),
            json!({"concurrency":2}),
        ),
        (
            "discover_runner_mcp_tools",
            "POST",
            "mcp-servers/mcp/discover",
            json!({"id":"mcp"}),
            json!({}),
        ),
        (
            "pin_runner_mcp_snapshot",
            "POST",
            "mcp-servers/mcp/pin",
            json!({"id":"mcp","snapshot_id":"fixture"}),
            json!({"snapshot_id":"fixture"}),
        ),
        (
            "label_runner_mcp_tools",
            "PATCH",
            "mcp-servers/mcp",
            json!({"id":"mcp","tool_labels":{"lookup":"read"}}),
            json!({"tool_labels":{"lookup":"read"}}),
        ),
        (
            "list_runner_credential_types",
            "GET",
            "credentials",
            json!({}),
            Value::Null,
        ),
        (
            "label_runner_credential",
            "PATCH",
            "credentials/cred",
            json!({"credential_id":"cred","label":"write"}),
            json!({"label":"write"}),
        ),
        (
            "share_runner_credential",
            "PATCH",
            "credentials/cred",
            json!({"credential_id":"cred","projects":["prj_1"]}),
            json!({"sharing":{"projects":["prj_1"]}}),
        ),
        (
            "set_runner_agent_profiles",
            "PATCH",
            "projects/prj_1/agents/agent",
            json!({"project_id":"prj_1","agent_id":"agent","profiles":["profile"]}),
            json!({"profiles":["profile"]}),
        ),
    ];
    let check = |name: &str, method: &str, path: &str, mut args: Value, expected: Value| {
        args["install_id"] = json!("ri_1");
        let mut runner = Runner::default();
        let result = call_tool(&mut runner, name, &args);
        assert_ne!(result["isError"], true, "{name}: {result}");
        let [call] = runner.calls.as_slice() else {
            panic!("{name}: {:?}", runner.calls)
        };
        assert_eq!(call.method, method);
        assert_eq!(
            call.path,
            format!("/v1/runners/ri_1/proxy/runner/v1/{path}")
        );
        if name == "list_runner_credential_types" {
            assert_eq!(call.query, [("presets".into(), "true".into())]);
        }
        if method != "DELETE" {
            assert_eq!(call.body.as_ref().unwrap_or(&Value::Null), &expected);
        }
    };
    for (name, method, path, args, expected) in cases {
        check(name, method, path, args, expected);
    }
    for (noun, resource) in [
        ("provider", "providers"),
        ("profile", "profiles"),
        ("mcp_server", "mcp-servers"),
    ] {
        let change = json!({"name":"fixture"});
        let entry = format!("{resource}/fixture");
        for (name, method, path, args, body) in [
            (
                format!("list_runner_{noun}s"),
                "GET",
                resource,
                json!({}),
                Value::Null,
            ),
            (
                format!("get_runner_{noun}"),
                "GET",
                &entry,
                json!({"id":"fixture"}),
                Value::Null,
            ),
            (
                format!("create_runner_{noun}"),
                "POST",
                resource,
                json!({"change":change}),
                change.clone(),
            ),
            (
                format!("update_runner_{noun}"),
                "PATCH",
                &entry,
                json!({"id":"fixture","change":change}),
                change.clone(),
            ),
            (
                format!("delete_runner_{noun}"),
                "DELETE",
                &entry,
                json!({"id":"fixture"}),
                Value::Null,
            ),
        ] {
            check(&name, method, path, args, body);
        }
    }

    let mut runner = Runner::default();
    let result = call_tool(
        &mut runner,
        "set_runner_group_projects",
        &json!({
            "org_id":"org_00000000000000000000000001", "group_id":"rg_00000000000000000000000001",
            "project_ids":["prj_00000000000000000000000001"],
        }),
    );
    assert_ne!(result["isError"], true, "{result}");
    assert_eq!(runner.calls[0].method, "PUT");
    assert_eq!(
        runner.calls[0].path,
        "/v1/orgs/org_00000000000000000000000001/runner/groups/rg_00000000000000000000000001/projects"
    );
    assert_eq!(
        runner.calls[0].body,
        Some(json!({"project_ids":["prj_00000000000000000000000001"]}))
    );
}

#[test]
fn provider_tools_reject_a_plaintext_secret_before_dispatch() {
    let mut runner = Runner::default();
    let result = call_tool(
        &mut runner,
        "create_runner_provider",
        &json!({
            "install_id": "ri_1", "change": {"name":"provider","api_key":"fixture"}
        }),
    );
    assert_eq!(result["isError"], true);
    assert!(runner.calls.is_empty());
    assert!(result.to_string().contains("runner credential set"));
}

#[test]
fn create_runner_provider_accepts_google_cloud_fields() {
    // A Claude on Google Cloud provider names its Claude workspace (`wrkspc_…`)
    // besides the project and location (runner/packages/api catalog.ts).
    let change = json!({
        "name": "Claude on Google Cloud",
        "type": "anthropic-google-cloud",
        "auth": "attached",
        "project_id": "example-prod",
        "workspace_id": "wrkspc_01ABC",
        "region": "global",
        "models": [{
            "id": "claude-sonnet-5-5",
            "input_usd_per_million": 3,
            "output_usd_per_million": 15
        }],
        "sharing": {"projects": "all"}
    });
    let mut runner = Runner::default();
    let result = call_tool(
        &mut runner,
        "create_runner_provider",
        &json!({"install_id": "ri_1", "change": change}),
    );
    assert_ne!(result["isError"], true, "{result}");
    let [call] = runner.calls.as_slice() else {
        panic!("{:?}", runner.calls)
    };
    assert_eq!(call.method, "POST");
    assert_eq!(call.path, "/v1/runners/ri_1/proxy/runner/v1/providers");
    assert_eq!(call.body.as_ref(), Some(&change));

    // The same fields work through the CLI's check; a stray field still fails.
    let mut stray = change.clone();
    stray["api_key"] = json!("fixture");
    let mut runner = Runner::default();
    let result = call_tool(
        &mut runner,
        "create_runner_provider",
        &json!({"install_id": "ri_1", "change": stray}),
    );
    assert_eq!(result["isError"], true);
    assert!(runner.calls.is_empty());
}

#[test]
fn create_runner_credential_accepts_vault_storage_fields() {
    // Design §6.6: a credential stored in an Anthropic vault names its storage,
    // provider and vault, and is shared with exactly one project.
    let tool = tool_definitions()
        .into_iter()
        .find(|def| def["name"] == "create_runner_credential")
        .unwrap();
    let properties = &tool["inputSchema"]["properties"];
    assert_eq!(
        properties["storage"]["enum"],
        json!(["runbook", "anthropic_vault"])
    );
    for field in [
        "provider_id",
        "vault_name",
        "variable_name",
        "inject_body",
        "projects",
        "groups",
    ] {
        assert!(properties.get(field).is_some(), "{field}");
    }
    let mut runner = Runner {
        reply: json!({"id":"cred-1","status":"needs_secret"}),
        ..Default::default()
    };
    let args = json!({
        "install_id": "ri_1", "name": "Search key", "type": "secret",
        "config": {"hosts": ["api.example.com"]},
        "storage": "anthropic_vault", "provider_id": "prov-1", "vault_name": "marketing-prod",
        "variable_name": "SEARCH_KEY", "inject_body": false, "projects": ["prj_1"], "groups": ["rg_1"],
    });
    let result = call_tool(&mut runner, "create_runner_credential", &args);
    assert_ne!(result["isError"], true, "{result}");
    assert_eq!(
        runner.calls[0].body.as_ref().unwrap(),
        &json!({
            "name": "Search key", "type": "secret", "config": {"hosts": ["api.example.com"]},
            "storage": "anthropic_vault", "provider_id": "prov-1", "vault_name": "marketing-prod",
            "secret_name": "SEARCH_KEY", "inject_body": false,
            "sharing": {"projects": ["prj_1"]}, "groups": ["rg_1"],
        })
    );
    // The secret is still entered by a person: the handoff names its field.
    assert!(
        result
            .to_string()
            .contains("runbook runner credential set cred-1 value --install ri_1")
    );

    // A vault name outside the vault alphabet never leaves the client.
    for (field, value) in [
        ("vault_name", json!("Marketing Prod")),
        ("provider_id", json!("../providers")),
    ] {
        let mut bad = args.clone();
        bad[field] = value;
        let mut runner = Runner::default();
        let refused = call_tool(&mut runner, "create_runner_credential", &bad);
        assert_eq!(refused["isError"], true, "{field}");
        assert!(runner.calls.is_empty(), "{field}");
    }
}

#[test]
fn vault_tools_list_create_link() {
    let cases = [
        (
            "list_runner_vaults",
            "GET",
            "anthropic/vaults",
            json!({"provider_id":"prov-1"}),
            Value::Null,
            vec![("provider_id", "prov-1")],
        ),
        (
            "create_runner_vault",
            "POST",
            "anthropic/vaults",
            json!({"provider_id":"prov-1","project_id":"prj_1","name":"marketing-prod"}),
            json!({"provider_id":"prov-1","project_id":"prj_1","name":"marketing-prod"}),
            vec![],
        ),
        (
            "rename_runner_vault",
            "PATCH",
            "anthropic/vaults/vlt_1",
            json!({"vault_id":"vlt_1","name":"campaigns"}),
            json!({"name":"campaigns"}),
            vec![],
        ),
        (
            "archive_runner_vault",
            "DELETE",
            "anthropic/vaults/vlt_1",
            json!({"vault_id":"vlt_1"}),
            Value::Null,
            vec![],
        ),
        (
            "link_runner_vault",
            "POST",
            "anthropic/vaults/link",
            json!({"provider_id":"prov-1","vault_id":"vlt_console","name":"shared-crm","projects":["prj_1","prj_2"]}),
            json!({"provider_id":"prov-1","vault_id":"vlt_console","name":"shared-crm","projects":["prj_1","prj_2"]}),
            vec![],
        ),
        (
            "share_runner_vault",
            "PATCH",
            "anthropic/vaults/vlt_console",
            json!({"vault_id":"vlt_console","projects":["prj_1"]}),
            json!({"projects":["prj_1"]}),
            vec![],
        ),
        (
            "unlink_runner_vault",
            "DELETE",
            "anthropic/vaults/vlt_console",
            json!({"vault_id":"vlt_console"}),
            Value::Null,
            vec![],
        ),
        (
            "get_runner_vault_conflicts",
            "GET",
            "anthropic/vaults/conflicts",
            json!({"project_id":"prj_1","names":["default","marketing-prod"]}),
            Value::Null,
            vec![("project_id", "prj_1"), ("names", "default,marketing-prod")],
        ),
    ];
    for (name, method, path, mut args, body, query) in cases {
        assert!(
            tool_definitions().iter().any(|def| def["name"] == name),
            "{name} is not defined"
        );
        args["install_id"] = json!("ri_1");
        let mut runner = Runner::default();
        let result = call_tool(&mut runner, name, &args);
        assert_ne!(result["isError"], true, "{name}: {result}");
        let [call] = runner.calls.as_slice() else {
            panic!("{name}: {:?}", runner.calls)
        };
        assert_eq!(call.method, method, "{name}");
        assert_eq!(
            call.path,
            format!("/v1/runners/ri_1/proxy/runner/v1/{path}"),
            "{name}"
        );
        let query: Vec<(String, String)> = query
            .into_iter()
            .map(|(k, v)| (k.into(), v.into()))
            .collect();
        assert_eq!(call.query, query, "{name}");
        assert_eq!(call.body.as_ref().unwrap_or(&Value::Null), &body, "{name}");
    }
    let destructive = |name: &str| {
        tool_definitions()
            .into_iter()
            .find(|def| def["name"] == name)
            .unwrap()["annotations"]["destructiveHint"]
            .clone()
    };
    assert_eq!(destructive("archive_runner_vault"), true);
    assert_eq!(destructive("unlink_runner_vault"), true);

    // `default` names each project's own vault: a linked vault can't take it,
    // and a name outside the vault alphabet never leaves the client.
    for (name, args) in [
        (
            "link_runner_vault",
            json!({"provider_id":"prov-1","vault_id":"vlt_console","name":"default","projects":["prj_1"]}),
        ),
        (
            "create_runner_vault",
            json!({"provider_id":"prov-1","project_id":"prj_1","name":"Bad name"}),
        ),
        (
            "rename_runner_vault",
            json!({"vault_id":"vlt_1","name":"-leading"}),
        ),
        (
            "link_runner_vault",
            json!({"provider_id":"prov-1","vault_id":"vlt_console","name":"crm","projects":[]}),
        ),
    ] {
        let mut args = args;
        args["install_id"] = json!("ri_1");
        let mut runner = Runner::default();
        let result = call_tool(&mut runner, name, &args);
        assert_eq!(result["isError"], true, "{name}: {result}");
        assert!(runner.calls.is_empty(), "{name}");
    }
}

#[test]
fn set_group_projects_accepts_all() {
    // Task 16c: every project in the organization.
    let mut runner = Runner::default();
    let result = call_tool(
        &mut runner,
        "set_runner_group_projects",
        &json!({
            "org_id":"org_00000000000000000000000001", "group_id":"rg_00000000000000000000000001",
            "all": true,
        }),
    );
    assert_ne!(result["isError"], true, "{result}");
    assert_eq!(runner.calls[0].method, "PUT");
    assert_eq!(runner.calls[0].body, Some(json!({"all": true})));
    // Both, or neither, is refused before any request.
    for args in [
        json!({"org_id":"org_00000000000000000000000001", "group_id":"rg_00000000000000000000000001",
            "all": true, "project_ids": ["prj_00000000000000000000000001"]}),
        json!({"org_id":"org_00000000000000000000000001", "group_id":"rg_00000000000000000000000001"}),
    ] {
        let mut runner = Runner::default();
        let result = call_tool(&mut runner, "set_runner_group_projects", &args);
        assert_eq!(result["isError"], true, "{args}");
        assert!(runner.calls.is_empty());
    }
}

#[test]
fn negotiated_pin_reads_baseline_once_and_keeps_operation_key() {
    #[derive(Default)]
    struct Conditional(Vec<HttpCall>);
    impl Backend for Conditional {
        fn caller(&mut self) -> runbook_mcp::backend::Caller {
            runbook_mcp::backend::Caller::Human
        }
        fn call(&mut self, call: HttpCall) -> Result<HttpReply, BackendError> {
            self.0.push(call);
            match self.0.len() {
                1 => Err(BackendError::problem(
                    428,
                    "runner.precondition_required",
                    "read first",
                )),
                2 => Ok(HttpReply {
                    body: json!({}),
                    etag: Some("\"base\"".into()),
                }),
                _ => Err(BackendError::problem(
                    412,
                    "runner.resource_changed",
                    "stale",
                )),
            }
        }
        fn random_token(&mut self) -> Result<String, BackendError> {
            Ok("once".into())
        }
    }
    let mut backend = Conditional::default();
    let reply = call_tool(
        &mut backend,
        "pin_runner_mcp_snapshot",
        &json!({"install_id":"ri_1","id":"mcp","snapshot_id":"fixture"}),
    );
    assert_eq!(reply["isError"], true);
    assert_eq!(backend.0.len(), 3);
    assert_eq!(backend.0[1].method, "GET");
    assert!(backend.0[1].path.ends_with("/mcp-servers/mcp"));
    assert_eq!(backend.0[2].if_match.as_deref(), Some("\"base\""));
    assert_eq!(backend.0[2].idempotency_key, backend.0[0].idempotency_key);
}
