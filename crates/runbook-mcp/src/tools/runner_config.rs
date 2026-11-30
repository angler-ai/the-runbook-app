use super::{Args, object, ops, pattern, s, string_list, tool};
use crate::backend::{AsyncBackend, BackendError, HttpCall};
use crate::render::Outcome;
use serde_json::{Value, json};

const CATALOGS: &[(&str, &str, &str)] = &[
    ("provider", "providers", "model provider"),
    ("profile", "profiles", "model profile"),
    ("mcp_server", "mcp-servers", "upstream MCP server"),
    ("group", "groups", "runner group"),
];
const ACTIONS: &[(&str, &str, bool, bool)] = &[
    ("list", "GET", false, false),
    ("get", "GET", true, false),
    ("create", "POST", false, true),
    ("update", "PATCH", true, true),
    ("delete", "DELETE", true, false),
];

const ORG: &str = "^org_[0-7][0-9A-HJKMNP-TV-Z]{25}$";
const GROUP: &str = "^rg_[0-7][0-9A-HJKMNP-TV-Z]{25}$";

struct CatalogTool {
    name: String,
    verb: &'static str,
    method: &'static str,
    resource: &'static str,
    description: &'static str,
    id: bool,
    body: bool,
}

fn catalog_tools() -> impl Iterator<Item = CatalogTool> {
    CATALOGS.iter().flat_map(|&(noun, resource, description)| {
        ACTIONS.iter().filter_map(move |&(verb, method, id, body)| {
            if noun == "group" && matches!(verb, "create" | "delete") {
                return None;
            }
            let name = format!(
                "{verb}_runner_{noun}{}",
                if verb == "list" { "s" } else { "" }
            );
            Some(CatalogTool {
                name,
                verb,
                method,
                resource,
                description,
                id,
                body,
            })
        })
    })
}

pub(super) fn definitions() -> Vec<Value> {
    let install = || s("Runner install ID from runner_status");
    let label = || json!({"enum":["read","write","destructive"]});
    let mut definitions = Vec::new();
    for CatalogTool {
        name,
        verb,
        method,
        resource,
        description,
        id,
        body,
    } in catalog_tools()
    {
        let scope = if method == "GET" {
            "runner:read"
        } else {
            "runner:admin"
        };
        let mut about = format!("{verb} {description} configuration. Requires {scope}.");
        let mut properties = json!({"install_id": install()});
        let mut required = vec!["install_id"];
        if id {
            properties["id"] = s("Catalog entry ID");
            required.push("id");
        }
        if body {
            properties["change"] = object("Public configuration for this catalog entry");
            required.push("change");
            if resource == "providers" {
                about.push_str(" Refer to a model-provider credential by ID. Use runbook runner credential set for API keys.");
            }
        }
        let mut definition = tool(&name, &about, method == "GET", properties, &required);
        definition["annotations"]["destructiveHint"] = json!(method == "DELETE");
        definitions.push(definition);
    }
    definitions.extend([
        tool("get_runner_policy", "Read runner policy and budgets. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("update_runner_policy", "Update runner policy, budgets and project limits. Requires runner:admin.",
            false, json!({"install_id": install(), "change":object("Public runner policy fields")}),
            &["install_id", "change"]),
        tool("set_runner_group_projects", "Replace the projects allowed in a runner group. Requires a human org admin with runner:admin.",
            false, json!({"org_id":pattern(ORG, "Organization ID"), "group_id":pattern(GROUP, "Runner group ID"),
                "project_ids":string_list("Full list of allowed project IDs")}),
            &["org_id", "group_id", "project_ids"]),
        tool("discover_runner_mcp_tools", "Discover tools on the configured upstream MCP server. Requires runner:admin.",
            false, json!({"install_id": install(), "id":s("MCP server ID")}), &["install_id", "id"]),
        tool("pin_runner_mcp_snapshot", "Pin a discovered MCP tool snapshot. Requires runner:admin.",
            false, json!({"install_id": install(), "id":s("MCP server ID"), "snapshot_id":s("Discovered snapshot ID")}),
            &["install_id", "id", "snapshot_id"]),
        tool("label_runner_mcp_tools", "Replace the tool labels for an MCP server. Requires runner:admin.",
            false, json!({"install_id": install(), "id":s("MCP server ID"), "tool_labels":object("Map of tool names to read, write or destructive")}),
            &["install_id", "id", "tool_labels"]),
        tool("list_runner_credential_types", "List credential types and their secret fields. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("get_runner_credential", "Read the configuration and OAuth connection status of a runner credential. OAuth connect requires a browser session. Requires runner:read.",
            true, json!({"install_id": install(), "credential_id":s("Credential ID")}), &["install_id", "credential_id"]),
        tool("label_runner_credential", "Set a credential label through the vault. Requires a human org admin with runner:admin.",
            false, json!({"install_id": install(), "credential_id":s("Credential ID"), "label":label()}),
            &["install_id", "credential_id", "label"]),
        tool("share_runner_credential", "Replace project sharing for a credential through the vault. Requires runner:admin.",
            false, json!({"install_id": install(), "credential_id":s("Credential ID"),
                "projects":{"oneOf":[{"enum":["none","all"]},string_list("Full array of shared project IDs")]}}),
            &["install_id", "credential_id", "projects"]),
        tool("set_runner_agent_profiles", "Replace the profiles an agent may use. Requires runner:admin. Widening access requires human review.",
            false, json!({"install_id": install(), "project_id":s("Project ID"), "agent_id":s("Agent ID"),
                "profiles":string_list("Full list of allowed profile IDs")}),
            &["install_id", "project_id", "agent_id", "profiles"]),
        tool("list_runner_credentials", "List the runner credentials this credential can see: metadata, label, sharing and status, never a secret. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("list_runner_proposals", "List change proposals awaiting review: agent proposals of your projects, and credential and catalog proposals for org admins. Approving or rejecting one is for a person. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("get_runner_proposal", "Read one change proposal with its diff and status. Requires runner:read.",
            true, json!({"install_id": install(), "proposal_id": s("Proposal ID")}), &["install_id", "proposal_id"]),
        tool("list_runner_environments", "List sandbox environments with their image and whether it is approved. Creating or changing one needs a person in the web app. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("get_runner_environment", "Read one sandbox environment. Requires runner:read.",
            true, json!({"install_id": install(), "environment_id": s("Environment ID")}), &["install_id", "environment_id"]),
        tool("list_runner_environment_registries", "List the image registries sandbox environments may use. Requires runner:read.",
            true, json!({"install_id": install()}), &["install_id"]),
        tool("list_runner_budgets", "List budgets with their spend, caps and blocked steps (every page). Requires runner:read; org admins see all, others their projects.",
            true, json!({"install_id": install(),
                "scope": {"enum": ["org","group","environment","project","agent","run","step"], "description": "Only budgets of this scope"},
                "blocked": {"type": "boolean", "description": "Only budgets that are blocking steps"}}),
            &["install_id"]),
        tool("get_runner_usage", "Read model and compute usage for a day or month, grouped by level. Requires runner:read; org admins see all, others their projects.",
            true, json!({"install_id": install(),
                "level": {"enum": ["org","group","runner","project","agent","step"], "description": "Group usage by (default project)"},
                "period": {"enum": ["day","month"], "description": "Default day"},
                "date": pattern("^[0-9]{4}-[0-9]{2}-[0-9]{2}$", "A date in the period, YYYY-MM-DD (default today)")}),
            &["install_id"]),
        tool("list_runner_audit", "Export the runner audit log with its hash-chain check (every page). Requires runner:read and an org owner or admin.",
            true, json!({"install_id": install()}), &["install_id"]),
        removing(tool("delete_runner_agent", "Delete a runner agent. Requires runner:admin and project admin.",
            false, json!({"install_id": install(), "project_id": s("Project ID"), "agent_id": s("Agent ID")}),
            &["install_id", "project_id", "agent_id"])),
        tool("list_runner_agent_versions", "List a runner agent's configuration versions with the runs that used each. Requires runner:read.",
            true, json!({"install_id": install(), "project_id": s("Project ID"), "agent_id": s("Agent ID")}),
            &["install_id", "project_id", "agent_id"]),
        tool("list_runner_agent_audit", "List a runner agent's audit entries (every page). Requires runner:read and project admin.",
            true, json!({"install_id": install(), "project_id": s("Project ID"), "agent_id": s("Agent ID")}),
            &["install_id", "project_id", "agent_id"]),
        tool("get_runner_agent_activity", "Read a runner agent's activity over the last 24 hours. Requires runner:read.",
            true, json!({"install_id": install(), "project_id": s("Project ID"), "agent_id": s("Agent ID")}),
            &["install_id", "project_id", "agent_id"]),
        tool("list_runner_agent_tool_calls", "List a runner agent's tool calls, optionally for one step run. Requires runner:read.",
            true, json!({"install_id": install(), "project_id": s("Project ID"), "agent_id": s("Agent ID"),
                "step_run_id": pattern("^sr_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "Only calls for this step run")}),
            &["install_id", "project_id", "agent_id"]),
        tool("list_runner_project_mcp_tools", "List the MCP tools the project's agents can be given, by server. Requires runner:read.",
            true, json!({"install_id": install(), "project_id": s("Project ID")}), &["install_id", "project_id"]),
        tool("list_runner_mcp_server_tools", "List an MCP server's tools in its pinned snapshot, with their labels. Requires runner:read.",
            true, json!({"install_id": install(), "id": s("MCP server ID")}), &["install_id", "id"]),
        tool("get_runner_mcp_server_drift", "Compare an MCP server's live tools with its pinned snapshot. Requires runner:read.",
            true, json!({"install_id": install(), "id": s("MCP server ID")}), &["install_id", "id"]),
    ]);
    definitions
}

fn removing(mut def: Value) -> Value {
    def["annotations"]["destructiveHint"] = json!(true);
    def
}

/// Runner reads that take a query or span several pages.
pub(super) fn paged(name: &str) -> bool {
    matches!(
        name,
        "list_runner_budgets"
            | "get_runner_usage"
            | "list_runner_audit"
            | "list_runner_agent_audit"
            | "list_runner_agent_tool_calls"
    )
}

pub(super) async fn paged_read<B: AsyncBackend + ?Sized>(
    b: &mut B,
    name: &str,
    a: &Args<'_>,
) -> Result<Outcome, BackendError> {
    let install = ops::runner_segment(a.str("install_id"))?;
    let base = format!("/v1/runners/{install}/proxy/runner/v1");
    let agent = || -> Result<String, BackendError> {
        Ok(format!(
            "{base}/projects/{}/agents/{}",
            ops::runner_segment(a.str("project_id"))?,
            ops::runner_segment(a.str("agent_id"))?
        ))
    };
    let mut items = vec![];
    let mut extra = Value::Null;
    match name {
        "list_runner_budgets" => {
            let mut cursor: Option<String> = None;
            for _ in 0..100 {
                let mut call = HttpCall::get(format!("{base}/budgets")).query("limit", "100");
                if let Some(scope) = a.opt("scope") {
                    call = call.query("scope", scope);
                }
                if a.0["blocked"] == true {
                    call = call.query("blocked", "1");
                }
                if let Some(c) = &cursor {
                    call = call.query("cursor", c.clone());
                }
                let page = b.call(call).await?.body;
                if extra.is_null() {
                    extra = json!({"time_zone": page["time_zone"]});
                }
                items.extend(page["items"].as_array().cloned().unwrap_or_default());
                match page["next_cursor"].as_str() {
                    // A repeated cursor would only fetch the same page again.
                    Some(next) if !next.is_empty() && cursor.as_deref() != Some(next) => {
                        cursor = Some(next.to_owned())
                    }
                    _ => break,
                }
            }
        }
        "get_runner_usage" => {
            let mut call = HttpCall::get(format!("{base}/usage"))
                .query("level", a.opt("level").unwrap_or("project"))
                .query("period", a.opt("period").unwrap_or("day"));
            if let Some(date) = a.opt("date") {
                call = call.query("date", date);
            }
            let page = b.call(call).await?.body;
            items = page["items"].as_array().cloned().unwrap_or_default();
        }
        "list_runner_audit" | "list_runner_agent_audit" => {
            let path = if name == "list_runner_audit" {
                format!("{base}/audit")
            } else {
                format!("{}/audit", agent()?)
            };
            let mut after = "0".to_owned();
            for _ in 0..1000 {
                let page = b
                    .call(HttpCall::get(path.clone()).query("after", after.clone()))
                    .await?
                    .body;
                if extra.is_null() && !page["chain"].is_null() {
                    extra = json!({"chain": page["chain"]});
                }
                let batch = page["items"].as_array().cloned().unwrap_or_default();
                let last = batch
                    .last()
                    .and_then(|e| e["seq"].as_str())
                    .map(str::to_owned);
                items.extend(batch);
                // Page until a page adds nothing, whatever the server's page size.
                match last {
                    Some(seq) if seq != after => after = seq,
                    _ => break,
                }
            }
        }
        _ => {
            let mut call = HttpCall::get(format!("{}/tool-calls", agent()?));
            if let Some(sr) = a.opt("step_run_id") {
                call = call.query("step_run_id", sr);
            }
            let page = b.call(call).await?.body;
            if !page["items"].is_array() {
                return Ok(Outcome::new(json!({"ok": true})).data(page));
            }
            items = page["items"].as_array().cloned().unwrap_or_default();
        }
    }
    let mut control = json!({"count": items.len()});
    if let Value::Object(more) = extra {
        for (k, v) in more {
            control[k] = v;
        }
    }
    Ok(Outcome::new(control).data(json!({ "items": items })))
}

type Operation = (&'static str, String, Value);

pub(super) fn proxy_operation(name: &str, a: &Args<'_>) -> Result<Operation, BackendError> {
    let id = || ops::runner_segment(a.str("id"));
    let credential =
        || ops::runner_segment(a.str("credential_id")).map(|id| format!("credentials/{id}"));
    if let Some(CatalogTool {
        method,
        resource,
        id: has_id,
        body: has_body,
        ..
    }) = catalog_tools().find(|tool| tool.name == name)
    {
        let path = if has_id {
            format!("{resource}/{}", id()?)
        } else {
            resource.into()
        };
        let body = if has_body {
            let body = a.object("change");
            ops::check_runner_metadata(resource, &body)?;
            body
        } else {
            Value::Null
        };
        return Ok((method, path, body));
    }
    Ok(match name {
        "get_runner_policy" => ("GET", "policy".into(), Value::Null),
        "update_runner_policy" => ("PUT", "policy".into(), a.object("change")),
        "discover_runner_mcp_tools" => {
            ("POST", format!("mcp-servers/{}/discover", id()?), json!({}))
        }
        "pin_runner_mcp_snapshot" => (
            "POST",
            format!("mcp-servers/{}/pin", id()?),
            json!({"snapshot_id":ops::runner_segment(a.str("snapshot_id"))?}),
        ),
        "label_runner_mcp_tools" => {
            let labels = a.object("tool_labels");
            ops::check_runner_tool_labels(&labels)?;
            (
                "PATCH",
                format!("mcp-servers/{}", id()?),
                json!({"tool_labels":labels}),
            )
        }
        "get_runner_credential" => ("GET", credential()?, Value::Null),
        "list_runner_credentials" => ("GET", "credentials".into(), Value::Null),
        "list_runner_proposals" => ("GET", "proposals".into(), Value::Null),
        "get_runner_proposal" => (
            "GET",
            format!("proposals/{}", ops::runner_segment(a.str("proposal_id"))?),
            Value::Null,
        ),
        "list_runner_environments" => ("GET", "environments".into(), Value::Null),
        "get_runner_environment" => (
            "GET",
            format!(
                "environments/{}",
                ops::runner_segment(a.str("environment_id"))?
            ),
            Value::Null,
        ),
        "list_runner_environment_registries" => {
            ("GET", "environment-registries".into(), Value::Null)
        }
        "list_runner_project_mcp_tools" => (
            "GET",
            format!(
                "projects/{}/mcp-tools",
                ops::runner_segment(a.str("project_id"))?
            ),
            Value::Null,
        ),
        "list_runner_mcp_server_tools" => {
            ("GET", format!("mcp-servers/{}/tools", id()?), Value::Null)
        }
        "get_runner_mcp_server_drift" => {
            ("GET", format!("mcp-servers/{}/drift", id()?), Value::Null)
        }
        "delete_runner_agent" | "list_runner_agent_versions" | "get_runner_agent_activity" => {
            let project = ops::runner_segment(a.str("project_id"))?;
            let agent = ops::runner_segment(a.str("agent_id"))?;
            let path = format!("projects/{project}/agents/{agent}");
            match name {
                "delete_runner_agent" => ("DELETE", path, Value::Null),
                "list_runner_agent_versions" => ("GET", format!("{path}/versions"), Value::Null),
                _ => ("GET", format!("{path}/activity"), Value::Null),
            }
        }
        "list_runner_credential_types" => ("GET", "credentials".into(), Value::Null),
        "label_runner_credential" => ("PATCH", credential()?, json!({"label":a.str("label")})),
        "share_runner_credential" => {
            let projects = a.value("projects");
            ops::check_runner_sharing(&projects)?;
            (
                "PATCH",
                credential()?,
                json!({"sharing":{"projects":projects}}),
            )
        }
        "set_runner_agent_profiles" => {
            let project = ops::runner_segment(a.str("project_id"))?;
            let agent = ops::runner_segment(a.str("agent_id"))?;
            let profiles = a.value("profiles");
            (
                "PATCH",
                format!("projects/{project}/agents/{agent}"),
                json!({"profiles":profiles}),
            )
        }
        _ => return Err(BackendError::Usage("unknown runner tool".into())),
    })
}

pub(super) async fn set_group_projects<B: AsyncBackend + ?Sized>(
    b: &mut B,
    a: &Args<'_>,
) -> Result<Outcome, BackendError> {
    let org = ops::runner_segment(a.str("org_id"))?;
    let group = ops::runner_segment(a.str("group_id"))?;
    let body = json!({"project_ids":a.value("project_ids")});
    let request = HttpCall::write(
        "PUT",
        format!("/v1/orgs/{org}/runner/groups/{group}/projects"),
        body,
        b.random_token()?,
    );
    let reply = b.call(request).await?;
    Ok(Outcome::new(json!({"ok":true})).data(reply.body))
}
