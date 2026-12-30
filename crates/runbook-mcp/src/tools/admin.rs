//! Directory, project settings, webhooks, skills, versions and run control:
//! the REST capabilities the `runbook` CLI has beyond the agent loop and
//! authoring (CLI parity, v0.1.3). Each tool sends the same requests as its
//! CLI command and pages through every list.
//!
//! Access changes use the same API permissions as the CLI. Secret issuance
//! and private setup are handed to a person in tools/control.rs.
use super::{
    Args, Keys, Res, SEGMENT, execution_id, idempotency_key, object, pattern, project, runbook, s,
    step_run_id, string_list, tool,
};
use crate::backend::{AsyncBackend, BackendError, HttpCall};
use crate::ops;
use crate::render::Outcome;
use serde_json::{Value, json};

const ORG: &str = "^org_[0-7][0-9A-HJKMNP-TV-Z]{25}$";
const WHK: &str = "^whk_[0-7][0-9A-HJKMNP-TV-Z]{25}$";
const WHD: &str = "^whd_[0-7][0-9A-HJKMNP-TV-Z]{25}$";
const MAX_FUNCTION_SOURCE_BYTES: usize = 128 * 1024;
const NAME: &str = "^[A-Za-z0-9_-]{1,128}$";

fn org() -> Value {
    pattern(
        ORG,
        "Organization ID (default: the only one this credential sees)",
    )
}
fn webhook() -> Value {
    pattern(WHK, "Webhook ID (whk_…)")
}

/// A destructive tool: it removes something.
fn removing(mut def: Value) -> Value {
    def["annotations"]["destructiveHint"] = json!(true);
    def
}

pub(super) fn definitions() -> Vec<Value> {
    vec![
        // Directory (reads).
        tool(
            "list_orgs",
            "List the organizations this credential can see (every page).",
            true,
            json!({}),
            &[],
        ),
        tool(
            "get_org_security",
            "Read the organization's sign-in security policy. Organization owners only.",
            true,
            json!({"org_id": org()}),
            &[],
        ),
        tool(
            "list_users",
            "List the organization's users with their org role and whether they are active (every page).",
            true,
            json!({"org_id": org()}),
            &[],
        ),
        tool(
            "list_teams",
            "List the organization's teams (every page).",
            true,
            json!({"org_id": org()}),
            &[],
        ),
        tool(
            "list_team_members",
            "List a team's members (every page).",
            true,
            json!({"team": pattern(NAME, "Team ID or slug"), "org_id": org()}),
            &["team"],
        ),
        tool(
            "list_project_members",
            "List a project's members and their project roles (every page).",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "list_invitations",
            "List the organization's invitations. Organization owners and admins, with a person's own credential.",
            true,
            json!({"org_id": org()}),
            &[],
        ),
        // Projects and teams (writes).
        tool(
            "create_project",
            "Create a project as an organization owner or admin. Sponsored agents need everyday actions enabled and an organization-wide credential.",
            false,
            json!({"slug": pattern(NAME, "Lowercase kebab-case slug"), "title": s("Title"),
                   "org_id": org(), "idempotency_key": idempotency_key()}),
            &["slug", "title"],
        ),
        tool(
            "update_project",
            "Rename a project (project admin), archive or restore it (org owners and admins), or set the runner agent that unnamed agent steps target in runbooks published from now on (project admin; null clears it).",
            false,
            json!({"project": project(), "title": s("New display name (1 to 100 characters)"),
                   "archived": {"type": "boolean", "description": "true archives (hidden and read-only), false restores"},
                   "default_agent": {"type": ["string", "null"], "description": "Runner agent name, `external`, or null to clear"}}),
            &["project"],
        ),
        tool(
            "create_team",
            "Create a team as an organization owner or admin. Sponsored agents need everyday actions enabled and an organization-wide credential.",
            false,
            json!({"slug": pattern(NAME, "Lowercase kebab-case slug"), "title": s("Title"),
                   "org_id": org(), "idempotency_key": idempotency_key()}),
            &["slug", "title"],
        ),
        // Project variables.
        tool(
            "list_project_vars",
            "List a project's variables: their declarations and values. Needs runbooks:read on the project.",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "get_project_var",
            "Read one project variable's declaration and value.",
            true,
            json!({"project": project(), "name": pattern(NAME, "Variable name")}),
            &["project", "name"],
        ),
        tool(
            "set_project_var",
            "Create or change one project variable. Project admins. Without a declaration the existing one is kept (a new variable gets its value's type). Values that look like secrets are refused.",
            false,
            json!({"project": project(), "name": pattern(NAME, "Variable name"),
                   "value": {"description": "The value (any JSON)"},
                   "declaration": object("The variable's declaration, e.g. {\"type\":\"string\"}")}),
            &["project", "name", "value"],
        ),
        removing(tool(
            "delete_project_var",
            "Remove one project variable. Project admins.",
            false,
            json!({"project": project(), "name": pattern(NAME, "Variable name")}),
            &["project", "name"],
        )),
        // Slack.
        tool(
            "get_project_slack",
            "Show whether the project posts notifications to Slack, and where (a webhook URL is never shown).",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "update_project_slack",
            "Post the project's notifications to a Slack channel (needs the server's Slack app), or change whether run starts are posted. Project admins. A Slack webhook URL is set with the CLI, not here.",
            false,
            json!({"project": project(), "channel": s("Slack channel ID (C… or G…)"),
                   "notify_run_started": {"type": "boolean", "description": "Also post when a run starts"}}),
            &["project"],
        ),
        removing(tool(
            "remove_project_slack",
            "Stop posting the project's notifications to Slack. Project admins.",
            false,
            json!({"project": project()}),
            &["project"],
        )),
        // Webhooks.
        tool(
            "list_webhooks",
            "List a project's webhook subscriptions. Needs webhooks:manage.",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "get_webhook",
            "Show one webhook subscription (never its signing secret). Needs webhooks:manage.",
            true,
            json!({"project": project(), "webhook_id": webhook()}),
            &["project", "webhook_id"],
        ),
        tool(
            "update_webhook",
            "Change a webhook subscription; omitted fields are unchanged. Enabling resets its delivery health. Needs webhooks:manage. Creating one or rotating its secret is done with the CLI, which shows the secret to a person once.",
            false,
            json!({"project": project(), "webhook_id": webhook(), "name": s("New name"),
                   "url": s("New HTTPS endpoint"), "events": string_list("Event types, or * for all"),
                   "runbooks": string_list("Only events of these runbooks (rb_ IDs; empty clears)"),
                   "tags": string_list("Only executions with these tags (empty clears)"),
                   "statuses": string_list("Only events with these source statuses (empty clears)"),
                   "enabled": {"type": "boolean", "description": "Enable or disable"}}),
            &["project", "webhook_id"],
        ),
        removing(tool(
            "delete_webhook",
            "Delete a webhook subscription and its delivery log. Needs webhooks:manage.",
            false,
            json!({"project": project(), "webhook_id": webhook()}),
            &["project", "webhook_id"],
        )),
        tool(
            "test_webhook",
            "Send a webhook.test event to a subscription. Needs webhooks:manage.",
            false,
            json!({"project": project(), "webhook_id": webhook(), "idempotency_key": idempotency_key()}),
            &["project", "webhook_id"],
        ),
        tool(
            "list_webhook_deliveries",
            "List a subscription's deliveries, newest first, with their attempts (every page). Needs webhooks:manage.",
            true,
            json!({"project": project(), "webhook_id": webhook()}),
            &["project", "webhook_id"],
        ),
        tool(
            "redeliver_webhook",
            "Send a delivery's event again under a new delivery ID. Needs webhooks:manage.",
            false,
            json!({"project": project(), "webhook_id": webhook(),
                   "delivery_id": pattern(WHD, "Delivery ID (whd_…)"), "idempotency_key": idempotency_key()}),
            &["project", "webhook_id", "delivery_id"],
        ),
        tool(
            "list_function_invocations",
            "List webhook function invocations and their delivery outcomes. Needs webhooks:manage.",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "get_function_invocation",
            "Read a webhook function invocation and its available attempt evidence. Needs webhooks:manage.",
            true,
            json!({"project": project(), "invocation_id": pattern("^inv_[0-7][0-9A-HJKMNP-TV-Z]{25}$", "Invocation ID")}),
            &["project", "invocation_id"],
        ),
        // Skills.
        tool(
            "list_skills",
            "List a project's skills: every version with its hash, files and the runbooks that use it (every page). Needs skills:read.",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "get_skill",
            "Read one skill version by its hash: description, files and usages. Needs skills:read. Set files to true to include base64 file contents for editing with push_skill.",
            true,
            json!({"project": project(), "hash": pattern(NAME, "Skill version hash from list_skills"), "files":{"type":"boolean"}}),
            &["project", "hash"],
        ),
        // Functions use the same project-scoped library as the CLI.
        tool(
            "list_functions",
            "List the latest project function versions. Needs runbooks:read.",
            true,
            json!({"project": project()}),
            &["project"],
        ),
        tool(
            "get_function",
            "Read a function and its source. Omit version to read the current head. Needs runbooks:read.",
            true,
            json!({"project": project(), "name": pattern("^[A-Za-z0-9_.-]{1,128}$", "Function name"),
                   "version": {"type": "integer", "minimum": 1, "maximum": u32::MAX}}),
            &["project", "name"],
        ),
        tool(
            "list_function_versions",
            "List immutable function versions, newest first. Pass next_before as before to continue. Needs runbooks:read.",
            true,
            json!({"project": project(), "name": pattern("^[A-Za-z0-9_.-]{1,128}$", "Function name"),
                   "before": {"type": "integer", "minimum": 1, "maximum": u32::MAX},
                   "limit": {"type": "integer", "minimum": 1, "maximum": 100}}),
            &["project", "name"],
        ),
        tool(
            "push_function",
            "Save Python or TypeScript source as a library version. An update requires the current head ETag from get_function. Needs runbooks:write and the project function beta.",
            false,
            json!({"project": project(), "path": {"type": "string", "minLength": 1, "maxLength": 4096},
                   "name": pattern("^[A-Za-z0-9_.-]{1,128}$", "Optional library name (defaults to the filename stem)"),
                   "source": {"type": "string", "maxLength": MAX_FUNCTION_SOURCE_BYTES},
                   "etag": s("Current head ETag when updating a function"), "idempotency_key": idempotency_key()}),
            &["project", "path", "source"],
        ),
        // Runbook versions.
        tool(
            "list_runbook_versions",
            "List every published version of a runbook (number, rbv_ ID, Git branch and commit).",
            true,
            json!({"runbook": runbook(), "project": project()}),
            &["runbook"],
        ),
        tool(
            "get_runbook_version",
            "Read a published version's source by number, rbv_ ID or latest.",
            true,
            json!({"runbook": runbook(), "project": project(),
                   "version": pattern(NAME, "A version number, an rbv_ ID or latest")}),
            &["runbook", "version"],
        ),
        tool(
            "list_runbook_archives",
            "List a runbook's daily archives (UTC days with their sizes). Downloading one is done with the CLI.",
            true,
            json!({"runbook": runbook(), "project": project(),
                   "from": s("First day, YYYY-MM-DD"), "to": s("Last day, YYYY-MM-DD")}),
            &["runbook"],
        ),
        // Executions.
        tool(
            "get_execution_report",
            "Read an execution's report: its sections, outputs and verdicts. Needs executions:read.",
            true,
            json!({"execution_id": execution_id()}),
            &["execution_id"],
        ),
        tool(
            "list_execution_evidence",
            "List an execution's evidence files with their step run, type, size and state. Needs executions:read.",
            true,
            json!({"execution_id": execution_id()}),
            &["execution_id"],
        ),
        tool(
            "get_step_logs",
            "Read a step run's stored (redacted) log lines, every page. Needs executions:read with a person's or service's token (execution credentials cannot read logs).",
            true,
            json!({"step_run_id": step_run_id()}),
            &["step_run_id"],
        ),
        tool(
            "cancel_execution",
            "Cancel an execution. Needs executions:admin.",
            false,
            json!({"execution_id": execution_id(), "idempotency_key": idempotency_key()}),
            &["execution_id"],
        ),
        tool(
            "pause_execution",
            "Pause an execution: no new steps start until it is resumed. Needs executions:admin.",
            false,
            json!({"execution_id": execution_id(), "idempotency_key": idempotency_key()}),
            &["execution_id"],
        ),
        tool(
            "resume_execution",
            "Resume a paused execution. Needs executions:admin.",
            false,
            json!({"execution_id": execution_id(), "idempotency_key": idempotency_key()}),
            &["execution_id"],
        ),
        tool(
            "rerun_execution",
            "Start a new execution with the same inputs, on the same version or a later one. Needs executions:start.",
            false,
            json!({"execution_id": execution_id(),
                   "version": {"type": ["integer", "string"], "description": "Version number, rbv_ ID or latest (default: the original version)"},
                   "idempotency_key": idempotency_key()}),
            &["execution_id"],
        ),
        tool(
            "send_execution_signal",
            "Send a named signal to an execution that waits for it. Needs executions:act.",
            false,
            json!({"execution_id": execution_id(), "name": pattern(NAME, "Signal name"),
                   "payload": object("Signal payload"), "idempotency_key": idempotency_key()}),
            &["execution_id", "name"],
        ),
        // The caller.
        tool(
            "list_my_tasks",
            "List the open tasks and approvals assigned to the person behind this credential (every page).",
            true,
            json!({"kind": {"enum": ["approval", "human_task"], "description": "Only this kind"}}),
            &[],
        ),
        tool(
            "summarize",
            "Summarize a run, a runbook, Home, a project or the analytics page for the person behind this credential, from what this credential can read. Changes nothing, but a new summary spends from the assistant's budget. Returns the saved summary unless refresh is set. A model wrote the text: check the page before acting on it. Needs executions:read.",
            true,
            json!({
                "subject": {
                    "type": "object",
                    "description": "The page: run and runbook take id, project takes project_id, analytics takes filters, home takes nothing more",
                    "properties": {
                        "kind": {"enum": ["run", "runbook", "home", "project", "analytics"]},
                        "id": pattern(SEGMENT, "Execution ID (exe_…) or runbook ID (rb_…)"),
                        "project_id": pattern(SEGMENT, "Project ID (prj_…)"),
                        "filters": {
                            "type": "object",
                            "properties": {
                                "from": s("First day, YYYY-MM-DD"),
                                "to": s("Last day, inclusive"),
                                "tz": s("IANA time zone (default UTC)"),
                                "project": string_list("Project IDs"),
                                "runbook": string_list("Runbook IDs"),
                                "runner_group": string_list("Runner group IDs"),
                                "agent": string_list("Agent names"),
                                "model": string_list("Models"),
                                "status": string_list("succeeded, failed or cancelled"),
                                "start_kind": string_list("How runs started")
                            },
                            "required": ["from", "to"],
                            "additionalProperties": false
                        }
                    },
                    "required": ["kind"],
                    "additionalProperties": false
                },
                "refresh": {"type": "boolean", "description": "Always write a new summary"},
                "org_id": pattern(SEGMENT, "Organization ID (default: the only one visible)")
            }),
            &["subject"],
        ),
    ]
}

pub(super) fn handles(name: &str) -> bool {
    definitions().iter().any(|d| d["name"] == name)
}

/// `org_id`, or the only organization the credential sees (`/v1/me` names
/// it for a credential that may not list organizations).
pub(super) async fn org_id<B: AsyncBackend + ?Sized>(b: &mut B, a: &Args<'_>) -> Res<String> {
    if let Some(org) = a.opt("org_id") {
        return Ok(ops::check_segment("org", org)?.to_owned());
    }
    let orgs = match crate::catalog::walk(b, "/v1/orgs").await {
        Ok(items) => items,
        Err(e) if e.status() == Some(403) => {
            let me = b.call(HttpCall::get("/v1/me")).await?.body;
            vec![me["org"].clone()]
        }
        Err(e) => return Err(e),
    };
    match orgs.as_slice() {
        [one] => one["id"]
            .as_str()
            .map(str::to_owned)
            .ok_or_else(|| BackendError::Usage("missing organization ID".into())),
        [] => Err(BackendError::Usage(
            "no organization is visible to this credential".into(),
        )),
        _ => Err(BackendError::Usage(
            "this credential sees several organizations; pass org_id".into(),
        )),
    }
}

/// A `prj_` ID as given, or the ID of the project with this slug in any
/// organization the credential sees (directory routes take IDs only).
pub(super) async fn project_id<B: AsyncBackend + ?Sized>(b: &mut B, a: &Args<'_>) -> Res<String> {
    let given = ops::check_segment("project", a.str("project"))?;
    if given.starts_with("prj_") {
        return Ok(given.to_owned());
    }
    for org in crate::catalog::walk(b, "/v1/orgs").await? {
        let org = ops::check_segment("org", org["id"].as_str().unwrap_or_default())?.to_owned();
        for p in crate::catalog::walk(b, &format!("/v1/orgs/{org}/projects")).await? {
            if p["slug"] == given {
                return Ok(p["id"].as_str().unwrap_or_default().to_owned());
            }
        }
    }
    Err(BackendError::problem(
        404,
        "resource.not_found",
        format!("no project '{given}'"),
    ))
}

pub(super) async fn team_id<B: AsyncBackend + ?Sized>(
    b: &mut B,
    org: &str,
    team: &str,
) -> Res<String> {
    let team = ops::check_segment("team", team)?;
    if team.starts_with("team_") {
        return Ok(team.to_owned());
    }
    crate::catalog::walk(b, &format!("/v1/orgs/{org}/teams"))
        .await?
        .into_iter()
        .find(|t| t["slug"] == team)
        .and_then(|t| t["id"].as_str().map(str::to_owned))
        .ok_or_else(|| {
            BackendError::problem(404, "resource.not_found", format!("no team '{team}'"))
        })
}

fn delete(path: String) -> HttpCall {
    HttpCall {
        method: "DELETE",
        ..HttpCall::get(path)
    }
}

/// A list: its count in the control line, the items in the data block.
fn listed(items: Vec<Value>) -> Outcome {
    Outcome::new(json!({"count": items.len()})).data(json!({ "items": items }))
}

fn done(reply: Value) -> Outcome {
    let control = if reply.is_null() {
        json!({"ok": true})
    } else {
        json!({"ok": true, "id": reply["id"]})
    };
    Outcome::new(control).data(reply)
}

async fn project_vars_etag<B: AsyncBackend + ?Sized>(
    b: &mut B,
    project: &str,
) -> Res<(Value, String)> {
    let reply = b
        .call(HttpCall::get(format!("/v1/projects/{project}/vars")))
        .await?;
    let etag = reply
        .etag
        .ok_or_else(|| BackendError::Transport("the variables carried no revision".into()))?;
    Ok((reply.body, etag))
}

fn declaration_for(value: &Value) -> Res<Value> {
    let kind = match value {
        Value::String(_) => "string",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        _ => {
            return Err(BackendError::Usage(
                "a list or object variable needs a declaration".into(),
            ));
        }
    };
    Ok(json!({ "type": kind }))
}

pub(super) async fn call<B: AsyncBackend + ?Sized>(
    b: &mut B,
    name: &str,
    a: &Args<'_>,
    k: &mut Keys,
) -> Res<Outcome> {
    let segment = |what: &str, key: &str| ops::check_segment(what, a.str(key)).map(str::to_owned);
    // The idempotency key of a POST or run-control write: the given one or
    // a new one, echoed on errors so a retry repeats it.
    let key = if matches!(
        name,
        "create_project"
            | "create_team"
            | "push_function"
            | "test_webhook"
            | "redeliver_webhook"
            | "cancel_execution"
            | "pause_execution"
            | "resume_execution"
            | "rerun_execution"
            | "send_execution_signal"
    ) {
        k.get(b)?
    } else {
        String::new()
    };
    Ok(match name {
        "list_orgs" => listed(crate::catalog::walk(b, "/v1/orgs").await?),
        "get_org_security" => {
            let org = org_id(b, a).await?;
            let policy = b
                .call(HttpCall::get(format!("/v1/orgs/{org}/security")))
                .await?
                .body;
            Outcome::new(policy)
        }
        "list_users" | "list_teams" | "list_invitations" => {
            let org = org_id(b, a).await?;
            let collection = match name {
                "list_users" => "users",
                "list_teams" => "teams",
                _ => "invitations",
            };
            listed(crate::catalog::walk(b, &format!("/v1/orgs/{org}/{collection}")).await?)
        }
        "list_team_members" => {
            let org = org_id(b, a).await?;
            let team = team_id(b, &org, a.str("team")).await?;
            listed(crate::catalog::walk(b, &format!("/v1/orgs/{org}/teams/{team}/members")).await?)
        }
        "list_project_members" => {
            let project = project_id(b, a).await?;
            listed(crate::catalog::walk(b, &format!("/v1/projects/{project}/members")).await?)
        }
        "create_project" | "create_team" => {
            let org = org_id(b, a).await?;
            let collection = if name == "create_project" {
                "projects"
            } else {
                "teams"
            };
            let body = json!({"slug": a.str("slug"), "title": a.str("title")});
            let reply = b
                .call(HttpCall::post(
                    format!("/v1/orgs/{org}/{collection}"),
                    body,
                    key.clone(),
                ))
                .await?
                .body;
            done(reply)
        }
        "update_project" => {
            let project = segment("project", "project")?;
            let mut body = serde_json::Map::new();
            for key in ["title", "archived", "default_agent"] {
                if let Some(value) = a.0.get(key) {
                    body.insert(key.into(), value.clone());
                }
            }
            if body.is_empty() {
                return Err(BackendError::Usage(
                    "pass title, archived or default_agent".into(),
                ));
            }
            let mut call = HttpCall::get(format!("/v1/projects/{project}"));
            call.method = "PATCH";
            call.body = Some(Value::Object(body));
            done(b.call(call).await?.body)
        }
        "list_project_vars" => {
            let project = project_id(b, a).await?;
            let (vars, _) = project_vars_etag(b, &project).await?;
            Outcome::new(json!({"names": vars["declarations"].as_object().map(|d| d.keys().cloned().collect::<Vec<_>>())}))
                .data(vars)
        }
        "get_project_var" => {
            let project = project_id(b, a).await?;
            let name = segment("variable", "name")?;
            let var = b
                .call(HttpCall::get(format!("/v1/projects/{project}/vars/{name}")))
                .await?
                .body;
            Outcome::new(json!({"name": name})).data(var)
        }
        "set_project_var" | "delete_project_var" => {
            let project = project_id(b, a).await?;
            let var = segment("variable", "name")?;
            let (vars, etag) = project_vars_etag(b, &project).await?;
            let path = format!("/v1/projects/{project}/vars/{var}");
            let call = if name == "delete_project_var" {
                delete(path)
            } else {
                let value = a.value("value");
                let declaration = match a.0.get("declaration") {
                    Some(d) => d.clone(),
                    None => match vars["declarations"].get(&var) {
                        Some(existing) => existing.clone(),
                        None => declaration_for(&value)?,
                    },
                };
                let mut call = HttpCall::get(path);
                call.method = "PUT";
                call.body = Some(json!({"declaration": declaration, "value": value}));
                call
            };
            done(b.call(call.if_match(etag)).await?.body)
        }
        "get_project_slack" => {
            let project = segment("project", "project")?;
            Outcome::new(
                b.call(HttpCall::get(format!("/v1/projects/{project}/slack")))
                    .await?
                    .body,
            )
        }
        "update_project_slack" => {
            let project = segment("project", "project")?;
            let mut body = serde_json::Map::new();
            if let Some(channel) = a.opt("channel") {
                body.insert("channel".into(), json!(channel));
            }
            if let Some(notify) = a.0.get("notify_run_started") {
                body.insert("notify_run_started".into(), notify.clone());
            }
            if body.is_empty() {
                return Err(BackendError::Usage(
                    "pass channel or notify_run_started".into(),
                ));
            }
            let mut call = HttpCall::get(format!("/v1/projects/{project}/slack"));
            call.method = "PUT";
            call.body = Some(Value::Object(body));
            Outcome::new(b.call(call).await?.body)
        }
        "remove_project_slack" => {
            let project = segment("project", "project")?;
            b.call(delete(format!("/v1/projects/{project}/slack")))
                .await?;
            Outcome::new(json!({"ok": true}))
        }
        "list_webhooks" => {
            let project = segment("project", "project")?;
            let root = if function_webhook_capability(b).await {
                "webhook-targets"
            } else {
                "webhooks"
            };
            let page = b
                .call(HttpCall::get(format!("/v1/projects/{project}/{root}")))
                .await?
                .body;
            listed(page["items"].as_array().cloned().unwrap_or_default())
        }
        "get_webhook"
        | "update_webhook"
        | "delete_webhook"
        | "test_webhook"
        | "list_webhook_deliveries"
        | "redeliver_webhook" => {
            let project = segment("project", "project")?;
            let id = segment("webhook", "webhook_id")?;
            let root = format!("/v1/projects/{project}/webhook-targets/{id}");
            let capability = function_webhook_capability(b).await;
            if capability && !matches!(name, "get_webhook" | "list_webhook_deliveries") {
                let target = b.call(HttpCall::get(root.clone())).await?;
                if target.body["kind"] == "function" {
                    let disable = name == "update_webhook"
                        && a.0.get("enabled") == Some(&json!(false))
                        && ["name", "url", "events", "statuses", "runbooks", "tags"]
                            .iter()
                            .all(|field| a.0.get(*field).is_none());
                    if disable || name == "delete_webhook" {
                        let mut call = HttpCall::get(root);
                        call.if_match = target.etag;
                        call.method = if disable { "PATCH" } else { "DELETE" };
                        if disable {
                            call.body = Some(json!({"enabled":false}));
                            return Ok(done(b.call(call).await?.body));
                        }
                        b.call(call).await?;
                        return Ok(Outcome::new(json!({"ok":true})));
                    }
                    return Err(BackendError::problem(
                        403,
                        "webhooks.protected_operation_required",
                        "Manage function webhook targets in the Runbook browser.",
                    ));
                }
            }
            let base = if capability && matches!(name, "get_webhook" | "list_webhook_deliveries") {
                root
            } else {
                format!("/v1/projects/{project}/webhooks/{id}")
            };
            match name {
                "get_webhook" => done(b.call(HttpCall::get(base)).await?.body),
                "update_webhook" => {
                    let mut body = serde_json::Map::new();
                    for key in [
                        "name", "url", "events", "statuses", "runbooks", "tags", "enabled",
                    ] {
                        if let Some(value) = a.0.get(key) {
                            body.insert(key.into(), value.clone());
                        }
                    }
                    let mut call = HttpCall::get(base);
                    call.method = "PATCH";
                    call.body = Some(Value::Object(body));
                    done(b.call(call).await?.body)
                }
                "delete_webhook" => {
                    b.call(delete(base)).await?;
                    Outcome::new(json!({"ok": true}))
                }
                "test_webhook" => done(
                    b.call(HttpCall::post(
                        format!("{base}/test"),
                        json!({}),
                        key.clone(),
                    ))
                    .await?
                    .body,
                ),
                "list_webhook_deliveries" => {
                    listed(crate::catalog::walk(b, &format!("{base}/deliveries")).await?)
                }
                _ => {
                    let delivery = segment("delivery", "delivery_id")?;
                    done(
                        b.call(HttpCall::post(
                            format!("{base}/deliveries/{delivery}/redeliver"),
                            json!({}),
                            key.clone(),
                        ))
                        .await?
                        .body,
                    )
                }
            }
        }
        "list_function_invocations" | "get_function_invocation" => {
            let project = segment("project", "project")?;
            let base = format!("/v1/projects/{project}/function-invocations");
            if name == "list_function_invocations" {
                listed(crate::catalog::walk(b, &base).await?)
            } else {
                let id = segment("invocation", "invocation_id")?;
                done(b.call(HttpCall::get(format!("{base}/{id}"))).await?.body)
            }
        }
        "list_skills" => {
            let project = segment("project", "project")?;
            listed(crate::catalog::walk(b, &format!("/v1/projects/{project}/skills")).await?)
        }
        "get_skill" => {
            let project = segment("project", "project")?;
            let hash = segment("skill hash", "hash")?;
            let mut request = HttpCall::get(format!("/v1/projects/{project}/skills/{hash}"));
            if a.value("files") == true {
                request = request.query("files", "true");
            }
            let view = b.call(request).await?.body;
            Outcome::new(
                json!({"name": view["name"], "hash": view["hash"], "latest": view["latest"]}),
            )
            .data(view)
        }
        "list_functions" | "get_function" | "list_function_versions" | "push_function" => {
            let project = segment("project", "project")?;
            let base = format!("/v1/projects/{project}/functions");
            match name {
                "list_functions" => listed(crate::catalog::walk(b, &base).await?),
                "push_function" => {
                    let source = a.str("source");
                    if source.len() > MAX_FUNCTION_SOURCE_BYTES {
                        return Err(BackendError::Usage(
                            "function source exceeds the byte limit".into(),
                        ));
                    }
                    let mut request = HttpCall::post(
                        base,
                        json!({"path": a.str("path"), "name": a.opt("name"), "source": source, "origin": "mcp"}),
                        key,
                    );
                    if let Some(etag) = a.opt("etag") {
                        request = request.if_match(etag);
                    }
                    let body = b.call(request).await?.body;
                    // Uploads deduplicate by source digest. If the caller
                    // changed only the path, the old version is returned.
                    let path = a.str("path");
                    if let Some(reference) = body["entry"].get("reference")
                        && reference != path.strip_prefix("./").unwrap_or(path)
                    {
                        return Err(BackendError::problem(
                            409,
                            "function.path_unchanged",
                            "The library kept the existing version because the source is unchanged. The path was not renamed.",
                        ));
                    }
                    Outcome::new(json!({"version": body["entry"]["version"]})).data(body)
                }
                "get_function" | "list_function_versions" => {
                    let function = a.str("name");
                    if matches!(function, "." | "..") {
                        return Err(BackendError::Usage("invalid function name".into()));
                    }
                    let path = format!("{base}/{function}");
                    if name == "get_function" {
                        let path = a.u64("version").map_or_else(
                            || path.clone(),
                            |number| format!("{path}/versions/{number}"),
                        );
                        let reply = b.call(HttpCall::get(path)).await?;
                        Outcome::new(
                            json!({"etag": reply.etag, "version": reply.body["entry"]["version"]}),
                        )
                        .data(reply.body)
                    } else {
                        let mut request = HttpCall::get(format!("{path}/versions"));
                        for field in ["before", "limit"] {
                            if let Some(value) = a.u64(field) {
                                request = request.query(field, value.to_string());
                            }
                        }
                        let body = b.call(request).await?.body;
                        Outcome::new(json!({"next_before": body["next_before"]})).data(body)
                    }
                }
                _ => unreachable!(),
            }
        }
        "list_runbook_versions" => {
            let rb = ops::resolve_runbook(b, a.str("runbook"), a.opt("project")).await?;
            let items = ops::list_versions(b, &rb).await?;
            Outcome::new(json!({"runbook_id": rb, "count": items.len()}))
                .data(json!({ "items": items }))
        }
        "get_runbook_version" => {
            let rb = ops::resolve_runbook(b, a.str("runbook"), a.opt("project")).await?;
            let view = ops::get_version(b, &rb, a.str("version")).await?;
            Outcome::new(json!({
                "runbook_id": rb,
                "runbook_version_id": view["runbook_version_id"],
                "runbook_version": view["runbook_version"],
            }))
            .data(json!({"source": view["source"]}))
        }
        "list_runbook_archives" => {
            let rb = ops::resolve_runbook(b, a.str("runbook"), a.opt("project")).await?;
            let mut call = HttpCall::get(format!("/v1/runbooks/{rb}/archives"));
            for key in ["from", "to"] {
                if let Some(day) = a.opt(key) {
                    call = call.query(key, day);
                }
            }
            Outcome::new(json!({"runbook_id": rb})).data(b.call(call).await?.body)
        }
        "get_execution_report" | "list_execution_evidence" => {
            let exe = segment("execution", "execution_id")?;
            let tail = if name == "get_execution_report" {
                "report"
            } else {
                "evidence"
            };
            let reply = b
                .call(HttpCall::get(format!("/v1/executions/{exe}/{tail}")))
                .await?
                .body;
            Outcome::new(json!({"execution_id": exe})).data(reply)
        }
        "get_step_logs" => {
            let sr = segment("step run", "step_run_id")?;
            let mut lines = vec![];
            let mut cursor = "0".to_owned();
            for _ in 0..200 {
                let page = b
                    .call(
                        HttpCall::get(format!("/v1/step-runs/{sr}/logs"))
                            .query("cursor", cursor.clone())
                            .query("limit", "1000"),
                    )
                    .await?
                    .body;
                let batch = page["lines"].as_array().cloned().unwrap_or_default();
                let next = page["next_cursor"].as_str().unwrap_or_default().to_owned();
                let more = page["has_more"] == true && !batch.is_empty() && next != cursor;
                lines.extend(batch);
                if !more {
                    break;
                }
                cursor = next;
            }
            Outcome::new(json!({"step_run_id": sr, "count": lines.len()}))
                .data(json!({ "lines": lines }))
        }
        "cancel_execution" | "pause_execution" | "resume_execution" => {
            let exe = segment("execution", "execution_id")?;
            let action = name.trim_end_matches("_execution");
            let reply = b
                .call(HttpCall::write(
                    "PATCH",
                    format!("/v1/executions/{exe}"),
                    json!({ "action": action }),
                    key.clone(),
                ))
                .await?
                .body;
            Outcome::new(json!({"execution_id": exe, "status": reply["status"]}))
        }
        "rerun_execution" => {
            let exe = segment("execution", "execution_id")?;
            let mut body = json!({});
            if let Some(version) = a.0.get("version") {
                body["version"] = version.clone();
            }
            let reply = b
                .call(HttpCall::post(
                    format!("/v1/executions/{exe}/rerun"),
                    body,
                    key.clone(),
                ))
                .await?
                .body;
            Outcome::new(json!({
                "execution_id": reply["id"],
                "runbook_version_id": reply["runbook_version_id"],
                "runbook_version": reply["runbook_version"],
            }))
            .next(
                Value::Null,
                "Use get_execution for the new execution's status and resume brief.",
            )
        }
        "send_execution_signal" => {
            let exe = segment("execution", "execution_id")?;
            let signal = segment("signal", "name")?;
            let mut body = json!({});
            if let Some(payload) = a.0.get("payload") {
                body["payload"] = payload.clone();
            }
            done(
                b.call(HttpCall::post(
                    format!("/v1/executions/{exe}/signals/{signal}"),
                    body,
                    key.clone(),
                ))
                .await?
                .body,
            )
        }
        "list_my_tasks" => {
            let path = match a.opt("kind") {
                Some(kind) => format!("/v1/me/tasks?kind={kind}"),
                None => "/v1/me/tasks".to_owned(),
            };
            listed(walk_with_query(b, &path).await?)
        }
        "summarize" => {
            let org = org_id(b, a).await?;
            let refresh = a.0["refresh"] == true;
            done(
                b.call(ops::summarize_call(&org, a.object("subject"), refresh))
                    .await?
                    .body,
            )
        }
        _ => return Err(BackendError::Usage(format!("unknown tool {name}"))),
    })
}

/// [`crate::catalog::walk`] for a path that carries its own query.
async fn walk_with_query<B: AsyncBackend + ?Sized>(b: &mut B, path: &str) -> Res<Vec<Value>> {
    let (path, query) = path.split_once('?').unwrap_or((path, ""));
    let mut items = vec![];
    let mut cursor: Option<String> = None;
    for _ in 0..50 {
        let mut call = HttpCall::get(path).query("limit", "100");
        for (k, v) in query.split('&').filter_map(|kv| kv.split_once('=')) {
            call = call.query(k, v);
        }
        if let Some(c) = &cursor {
            call = call.query("cursor", c.clone());
        }
        let page = b.call(call).await?.body;
        items.extend(page["items"].as_array().cloned().unwrap_or_default());
        match page["next_cursor"].as_str() {
            // A repeated cursor would only fetch the same page again.
            Some(next) if !next.is_empty() && cursor.as_deref() != Some(next) => {
                cursor = Some(next.to_owned())
            }
            _ => break,
        }
    }
    Ok(items)
}

async fn function_webhook_capability(b: &mut (impl AsyncBackend + ?Sized)) -> bool {
    b.call(HttpCall::get("/v1/meta"))
        .await
        .ok()
        .is_some_and(|response| response.body["capabilities"]["function_webhook_targets"] == true)
}
