//! Management tools. Keep methods and paths fixed, including on retries.
//! Authorization belongs to the same API handlers used by the CLI.
use super::{Args, Keys, Res, admin, tool};
use crate::{
    backend::{AsyncBackend, BackendError},
    control::{EXTRA, ROUTES, Route},
    render::Outcome,
};
use serde_json::{Value, json};
use std::collections::BTreeSet;

// These operations must never reach the backend through MCP.
const HANDOFFS: &[(&str, &str, &str)] = &[
    (
        "set_runner_vault_identity",
        "runner vault-identity --public-key <verified-key>",
        "/settings/organization/runner",
    ),
    (
        "set_trigger_policy",
        "trigger policy --project <project> --url-tokens <on-or-off>",
        "/settings/organization",
    ),
    (
        "remove_trigger_secret",
        "trigger remove-secret <trigger> --project <project> --runbook <runbook>",
        "/settings/organization",
    ),
    ("detach_runbook", "runbook detach <runbook> --yes", "/home"),
    ("create_token", "token create", "/settings"),
    ("create_webhook", "webhook create", "/settings/organization"),
    (
        "rotate_webhook_secret",
        "webhook rotate-secret",
        "/settings/organization",
    ),
    (
        "rotate_trigger_secret",
        "trigger rotate-secret",
        "/settings/organization",
    ),
    (
        "create_slack_app",
        "org slack-app list",
        "/settings/organization?tab=slack-apps",
    ),
    ("create_execution_credential", "run token", "/settings"),
    ("create_runner_bootstrap", "runner bootstrap", "/runner"),
    ("create_runner_join", "runner join-token", "/runner"),
];
pub(crate) fn is_handoff(name: &str) -> bool {
    HANDOFFS.iter().any(|h| h.0 == name)
        || ROUTES.iter().any(|r| r.tool == name && r.method.is_empty())
}
fn routes() -> impl Iterator<Item = &'static Route> {
    ROUTES.iter().chain(EXTRA).filter(|r| !r.tool.is_empty())
}
pub(crate) fn handles(name: &str) -> bool {
    routes().any(|r| r.tool == name) || HANDOFFS.iter().any(|h| h.0 == name)
}
fn public_field(k: &'static str) -> &'static str {
    match k {
        "org" => "org_id",
        "file" => "change",
        _ => k,
    }
}
fn field(k: &str) -> Value {
    match k {
        "revision" | "source_sequence" | "after" | "limit" => json!({"type":"integer","minimum":0}),
        "active" | "follow_ups" | "archived" | "csv" => {
            json!({"type":"boolean"})
        }
        "mentions" => json!({"type":"array","items":{"type":"string"}}),
        "projects" | "files" => json!({"type":"array","items":{"type":"object"}}),
        "inputs" | "outputs" | "fields" | "declarations" | "values" | "change" => {
            json!({"type":"object"})
        }
        "idempotency_key" => json!({"type":"string","minLength":1,"maxLength":200}),
        _ => json!({"type":"string","minLength":1}),
    }
}
fn selector(name: &str) -> &'static str {
    if name == "org_analytics" {
        "report"
    } else {
        "action"
    }
}
fn action(r: &Route) -> &'static str {
    r.command.rsplit(' ').next().unwrap()
}
pub(super) fn definitions() -> Vec<Value> {
    let mut tools = vec![];
    let mut seen = BTreeSet::new();
    for route in routes() {
        let name = route.tool;
        if !seen.insert(name) {
            continue;
        }
        let variants: Vec<_> = routes().filter(|r| r.tool == name).collect();
        let mut props = json!({});
        let mut required = vec![];
        if variants.len() > 1 {
            props[selector(name)] =
                json!({"enum":variants.iter().map(|r|action(r)).collect::<Vec<_>>()});
            required.push(selector(name));
        }
        for r in &variants {
            for (key, _) in r.fields() {
                let public = public_field(key);
                props[public] = match (name, public) {
                    ("get_runbook_metrics", "bucket") => json!({"enum":["day","month","run"]}),
                    ("get_runbook_metrics", "version") => {
                        json!({"type":"array","items":{"type":"integer","minimum":1,"maximum":u32::MAX}})
                    }
                    ("get_runbook_metrics", "status") => {
                        json!({"type":"array","items":{"enum":["succeeded","failed","cancelled"]}})
                    }
                    _ => field(public),
                };
                if key != "org"
                    && !required.contains(&public)
                    && variants
                        .iter()
                        .all(|v| v.fields().any(|f| f == (key, true)))
                {
                    required.push(public);
                }
            }
        }
        let help = match name {
            "get_runbook_metrics" => {
                "Summarize marked outputs for a runbook slug or ID. Summary bucket run returns the latest 500 observations per metric over the last 24 hours in point.run, omit from/to. Day and month require inclusive from/to dates (YYYY-MM-DD, default tz UTC). For values, pass the summary key and point date. Pass next as before with the same filters."
            }
            "org_analytics" => {
                "Organization usage by date. Series needs bucket, breakdown needs by. Pass next_cursor as before for runs."
            }
            "change_run_comment" => {
                "Add or edit with body. Edit/delete need comment_id and revision. With everyday actions enabled, agents can change only comments by the same sponsor’s agents."
            }
            "change_schedule" => "Pause or resume a published schedule by runbook and trigger IDs.",
            "get_execution_evidence" => {
                required.push("evidence_id");
                route.help
            }
            _ => route.help,
        };
        let mut def = tool(
            name,
            help,
            route.method == "GET" || (route.method.is_empty() && name != "test_function"),
            props,
            &required,
        );
        def["annotations"]["destructiveHint"] = json!(route.writes());
        tools.push(def);
    }
    for (name, _, _) in HANDOFFS {
        let mut def = tool(
            name,
            match *name {
                "create_slack_app" => "Ask an organization admin to add the app in the browser.",
                "detach_runbook" => {
                    "Ask a project admin to check Git review requirements before detaching in the CLI."
                }
                "set_runner_vault_identity" => {
                    "Ask the organization owner to verify and replace the vault public key privately in the CLI."
                }
                "set_trigger_policy" | "remove_trigger_secret" => {
                    "Ask a project admin to review trigger authentication privately in the CLI."
                }
                _ => "Give a person the CLI command and page for private setup.",
            },
            false,
            json!({}),
            &[],
        );
        if matches!(
            *name,
            "remove_trigger_secret"
                | "set_trigger_policy"
                | "set_runner_vault_identity"
                | "detach_runbook"
        ) {
            def["annotations"]["destructiveHint"] = json!(true);
        }
        tools.push(def);
    }
    tools
}
fn handoff(b: &(impl AsyncBackend + ?Sized), cli: &str, path: &str, why: &str) -> Outcome {
    let page = format!("{}{path}", b.web_origin().unwrap_or_default());
    Outcome::new(json!({"cli":format!("runbook {cli}"),"page":page}))
        .next(json!("request_human"), why)
}
pub(super) async fn call<B: AsyncBackend + ?Sized>(
    b: &mut B,
    name: &str,
    a: &Args<'_>,
    keys: &mut Keys,
) -> Res<Outcome> {
    if let Some((_, cli, path)) = HANDOFFS.iter().find(|h| h.0 == name) {
        return Ok(handoff(
            b,
            cli,
            path,
            if name == "create_slack_app" {
                "Ask an organization admin to add the app in the browser. Never paste credentials here."
            } else if name == "detach_runbook" {
                "Ask a project admin to review Git publication requirements before detaching."
            } else {
                "A person must handle credentials privately. Never paste them here."
            },
        ));
    }
    let selected = a.opt(selector(name));
    let route = routes()
        .find(|r| r.tool == name && selected.is_none_or(|s| action(r) == s))
        .ok_or_else(|| BackendError::Usage("unknown action".into()))?;
    let mut args = a.0.clone();
    if route.slack_browser_only() {
        if a.0.get("change").is_some() {
            return Err(BackendError::Usage(
                "Edit Slack apps only in the browser.".into(),
            ));
        }
        return Ok(handoff(
            b,
            "org slack-app list",
            "/settings/organization?tab=slack-apps",
            route.help,
        ));
    }
    if route.method.is_empty() {
        return Ok(handoff(b, route.command, &route.expand(&args)?, route.help));
    }
    if route.segments().any(|s| s == "org") {
        args["org"] = json!(admin::org_id(b, a).await?);
    }
    if route.segments().any(|s| s == "team") {
        args["team"] =
            json!(admin::team_id(b, args["org"].as_str().unwrap(), a.str("team")).await?);
    }
    if matches!(
        name,
        "add_project_member"
            | "remove_project_member"
            | "clear_project_vars"
            | "replace_project_vars"
    ) {
        args["project"] = json!(admin::project_id(b, a).await?);
    }
    if route.required.contains(&"file") {
        let change = a.object("change");
        args["file"] = change;
    }
    let key = if route.writes() {
        Some(keys.get(b)?)
    } else {
        None
    };
    let mut request = route.request(&args, key)?;
    match name {
        "get_runbook_metrics" if b.uses_query_map() => {
            // Match runbook_api::analytics::decode_filters. Route::request
            // emits repeated items together. Their schemas exclude NULs.
            request.query.dedup_by(|(key, value), (prev_key, prev)| {
                if key != prev_key {
                    return false;
                }
                prev.push('\0');
                prev.push_str(value);
                true
            });
        }
        "sync_runbooks" => request.body = Some(a.object("change")),
        "get_execution_evidence" => request.query.clear(),
        "delete_runner_credential" => request.body = None,
        _ => {}
    }
    let reply = b.call(request).await.map_err(|err| {
        if let BackendError::Problem { status, code, .. } = &err {
            if matches!(
                code.as_str(),
                "test.write_connection" | "function.binding_unavailable" | "slack_app.unavailable"
            ) {
                return err;
            }
            let msg = route
                .failure(*status, code, &args, &b.web_origin().unwrap_or_default())
                .unwrap_or_else(|| match *status {
                    409 | 412 => "Conflict. Read the current revision before trying again.".into(),
                    _ => format!("API refused {name} ({code})."),
                });
            return BackendError::problem(*status, code, msg);
        }
        err
    })?;
    let mut result = reply.body;
    if name == "get_execution_evidence" {
        result = result["items"]
            .as_array()
            .and_then(|items| items.iter().find(|v| v["id"] == args["evidence_id"]))
            .cloned()
            .ok_or_else(|| {
                BackendError::problem(404, "evidence.not_found", "Evidence record not found.")
            })?;
    }
    if name == "get_runner_transcript"
        && let Some(items) = result["items"].as_array()
        && items.len() == 1000
    {
        result["next_after"] = items.last().unwrap()["seq"].clone();
    }
    if let Some(tag) = reply.etag
        && result.is_object()
    {
        result["etag"] = json!(tag);
    }
    Ok(Outcome::new(json!({"ok":true})).data(result))
}

pub(crate) fn restricted(name: &str) -> bool {
    handles(name) || matches!(name, "create_runner_group" | "delete_runner_group")
}

// Strip credential-bearing fields before either the control or the data
// block is rendered. Signed evidence URLs can also occur inside a document.
fn strip(value: &mut Value, private_links: bool) {
    match value {
        Value::Object(obj) => {
            let private_links = private_links
                || obj.contains_key("thumbnail_url")
                || obj
                    .get("id")
                    .and_then(Value::as_str)
                    .is_some_and(|id| id.starts_with("evd_"));
            obj.retain(|key, _| {
                !matches!(
                    key.as_str(),
                    "secret"
                        | "access_token"
                        | "refresh_token"
                        | "bot_token"
                        | "signing_secret"
                        | "review_token"
                        | "webhook_url"
                        | "thumbnail_url"
                        | "download_url"
                        | "signed_url"
                        | "invite_url"
                        | "invitation_url"
                        | "invitation_link"
                        | "invite_link"
                        | "verification_url"
                        | "verification_path"
                ) && !(private_links
                    && (key == "accept"
                        || key == "url"
                        || key == "link"
                        || key == "token"
                        || key.ends_with("_url")
                        || key.ends_with("_link")))
            });
            for (key, v) in obj {
                strip(v, private_links || key == "evidence");
            }
        }
        Value::Array(items) => {
            for item in items {
                strip(item, private_links)
            }
        }
        _ => {}
    }
}

// These endpoints return metadata. A newly introduced response field
// must be reviewed before it can reach a model, especially on creation.
fn metadata(name: &str, value: &mut Value) {
    let fields = match name {
        "list_slack_apps" => "name slug projects enabled",
        "create_invitation" | "list_invitations" | "revoke_invitation" => {
            "id email role projects project state invited_by created_at_ms expires_at_ms name"
        }
        "list_tokens" | "revoke_token" => {
            "fresh_mfa_at_issue id kind name scopes projects user_id actor_kind project_id role all_projects created_by created_at_ms expires_at_ms last_used_at_ms trigger runbook_id"
        }
        "list_execution_evidence" | "get_execution_evidence" => {
            "id step_run_id name type size state width height created_at_ms finalized_at_ms"
        }
        _ => return,
    };
    match value {
        Value::Object(obj) => obj.retain(|key, v| {
            let allowed = matches!(key.as_str(), "items" | "next_cursor")
                || fields.split_whitespace().any(|f| f == key);
            if allowed {
                metadata(name, v);
            }
            allowed
        }),
        Value::Array(items) => {
            for item in items {
                metadata(name, item);
            }
        }
        _ => {}
    }
}

pub(super) fn protect(name: &str, mut result: Outcome) -> Outcome {
    let private_links = [
        "evidence",
        "webhook",
        "invitation",
        "slack",
        "trigger",
        "token",
    ]
    .iter()
    .any(|kind| name.contains(kind));
    if !private_links
        && !restricted(name)
        && !matches!(
            name,
            "get_execution" | "get_execution_report" | "get_step" | "get_next_steps"
        )
    {
        return result;
    }
    if let Some(data) = result.data.as_mut() {
        metadata(name, data);
        strip(data, private_links);
    }
    let mut control = Value::Object(std::mem::take(&mut result.control));
    strip(&mut control, private_links);
    if let Value::Object(obj) = control {
        result.control = obj;
    }
    if restricted(name)
        && result
            .data
            .as_ref()
            .is_some_and(|v| v.to_string().len() > crate::render::RESULT_JSON_BYTES)
    {
        return Outcome {
            is_error: true,
            ..Outcome::new(
                json!({"error":{"code":"result.too_large","message":"Narrow the request or read this result with the CLI."}}),
            )
        };
    }
    result
}
