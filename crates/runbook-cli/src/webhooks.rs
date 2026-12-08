//! C2 `runbook webhook …` (PRD §9 Webhooks, §10) against the C1 routes
//! under `/v1/projects/{p}/webhooks` (`webhooks:manage`). Every command
//! takes `--project` (ID or slug). POSTs carry an `Idempotency-Key`.
//!
//! The signing secret is printed exactly once, on stdout of `create` and
//! `rotate-secret` only; a replay of either is `409
//! webhooks.secret_already_issued` and prints nothing secret.
use crate::agent::Env;
use crate::api::{ApiClient, ApiError, Request};
use crate::cliutil::{
    Exit, OK, api_failed, client, idempotency_key, parse_id, print_json, text, usage,
};
use clap::{Args, Subcommand};
use runbook_model::{DeliveryId, RunbookId, WebhookId};
use serde_json::{Map, Value, json};

/// The API's subscription name limit (characters).
const NAME_MAX: usize = 100;

#[derive(Subcommand, Debug)]
pub enum WebhookCommands {
    #[command(about = "List a project's webhook subscriptions")]
    List(ListArgs),
    #[command(about = "Show one subscription (never its secret)")]
    Get(TargetArgs),
    #[command(
        about = "Create a URL subscription or request function review",
        disable_version_flag = true
    )]
    Create(CreateArgs),
    #[command(about = "Update a subscription; omitted options are unchanged")]
    Update(UpdateArgs),
    #[command(about = "Delete a subscription and its delivery log")]
    Delete(TargetArgs),
    #[command(about = "Send a webhook.test event to a subscription")]
    Test(PostTargetArgs),
    #[command(about = "Show a subscription's delivery log")]
    Deliveries(DeliveriesArgs),
    #[command(about = "Send a delivery's event again under a new delivery ID")]
    Redeliver(RedeliverArgs),
    #[command(
        name = "rotate-secret",
        about = "Rotate the signing secret (prints the new secret once)"
    )]
    RotateSecret(PostTargetArgs),
}

#[derive(Args, Debug)]
pub struct ProjectArg {
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
}

#[derive(Args, Debug)]
pub struct ListArgs {
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct CreateArgs {
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(
        long,
        required_unless_present = "function",
        conflicts_with = "function",
        help = "HTTPS endpoint"
    )]
    pub url: Option<String>,
    #[arg(
        long,
        required_unless_present = "url",
        help = "Project function to review"
    )]
    pub function: Option<String>,
    #[arg(long = "version", requires = "function", value_parser = clap::value_parser!(u32).range(1..))]
    pub function_version: Option<u32>,
    #[arg(long, requires = "function")]
    pub runtime: Option<String>,
    #[arg(long, requires = "function")]
    pub environment: Option<String>,
    #[arg(
        long,
        requires = "function",
        help = "Allow the function to read the source execution"
    )]
    pub read_source_execution: bool,
    #[arg(
        long,
        requires = "function",
        help = "Print the review URL without opening a browser"
    )]
    pub no_browser: bool,
    #[arg(
        long = "event",
        required = true,
        help = "Event type, or * for all (repeat for each)"
    )]
    pub events: Vec<String>,
    #[arg(long = "status", help = "Match these source event statuses (repeat)")]
    pub statuses: Vec<String>,
    #[arg(long, help = "Subscription name (default: the URL)")]
    pub name: Option<String>,
    #[arg(long = "runbook", help = "Only events of this runbook (rb_…; repeat)")]
    pub runbooks: Vec<String>,
    #[arg(long = "tag", help = "Only executions with this tag (repeat)")]
    pub tags: Vec<String>,
    #[arg(long, help = "Create the subscription disabled")]
    pub disabled: bool,
    #[arg(long = "idempotency-key", help = "Idempotency key")]
    pub idempotency_key: Option<String>,
    #[arg(long, help = "Output the response (with the secret) as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct UpdateArgs {
    #[arg(help = "Webhook ID (whk_…)")]
    pub id: String,
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(long, help = "New name")]
    pub name: Option<String>,
    #[arg(long, help = "New HTTPS endpoint")]
    pub url: Option<String>,
    #[arg(long = "event", help = "Replace the event types (repeat)")]
    pub events: Vec<String>,
    #[arg(long = "status", help = "Replace the source status filter (repeat)")]
    pub statuses: Vec<String>,
    #[arg(
        long,
        conflicts_with = "statuses",
        help = "Remove the source status filter"
    )]
    pub clear_status: bool,
    #[arg(long = "runbook", help = "Replace the runbook filter (rb_…; repeat)")]
    pub runbooks: Vec<String>,
    #[arg(
        long = "clear-runbooks",
        conflicts_with = "runbooks",
        help = "Remove the runbook filter"
    )]
    pub clear_runbooks: bool,
    #[arg(long = "tag", help = "Replace the tag filter (repeat)")]
    pub tags: Vec<String>,
    #[arg(
        long = "clear-tags",
        conflicts_with = "tags",
        help = "Remove the tag filter"
    )]
    pub clear_tags: bool,
    #[arg(
        long,
        conflicts_with = "disable",
        help = "Enable (and reset delivery health)"
    )]
    pub enable: bool,
    #[arg(long, help = "Disable")]
    pub disable: bool,
    #[arg(long, help = "Review the latest version of the pinned function")]
    pub update_available: bool,
    #[arg(
        long,
        conflicts_with = "deny_source_execution",
        help = "Allow source execution reads"
    )]
    pub read_source_execution: bool,
    #[arg(long, help = "Remove permission to read the source execution")]
    pub deny_source_execution: bool,
    #[arg(long, help = "Print the review URL without opening a browser")]
    pub no_browser: bool,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct TargetArgs {
    #[arg(help = "Webhook ID (whk_…)")]
    pub id: String,
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct PostTargetArgs {
    #[arg(help = "Webhook ID (whk_…)")]
    pub id: String,
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(long = "idempotency-key", help = "Idempotency key")]
    pub idempotency_key: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct DeliveriesArgs {
    #[arg(help = "Webhook ID (whk_…)")]
    pub id: String,
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(
        long,
        help = "Page limit (1-100)",
        value_parser = clap::value_parser!(u32).range(1..=100)
    )]
    pub limit: Option<u32>,
    #[arg(long, help = "Pagination cursor")]
    pub cursor: Option<String>,
    #[arg(
        long,
        conflicts_with_all = ["limit", "cursor"],
        help = "Read every page (--json prints the combined items)"
    )]
    pub all: bool,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct RedeliverArgs {
    #[arg(help = "Delivery ID (whd_…)")]
    pub delivery: String,
    #[arg(long, help = "Webhook ID the delivery belongs to (whk_…)")]
    pub webhook: String,
    #[command(flatten)]
    pub project: ProjectArg,
    #[arg(long = "idempotency-key", help = "Idempotency key")]
    pub idempotency_key: Option<String>,
    #[arg(long, help = "Print the review URL without opening a browser")]
    pub no_browser: bool,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

pub fn handle_webhook(env: &Env, command: WebhookCommands) -> i32 {
    let result = match command {
        WebhookCommands::List(a) => list(env, a),
        WebhookCommands::Get(a) => get(env, a),
        WebhookCommands::Create(a) => create(env, a),
        WebhookCommands::Update(a) => update(env, a),
        WebhookCommands::Delete(a) => delete(env, a),
        WebhookCommands::Test(a) => test(env, a),
        WebhookCommands::Deliveries(a) => deliveries(env, a),
        WebhookCommands::Redeliver(a) => redeliver(env, a),
        WebhookCommands::RotateSecret(a) => rotate(env, a),
    };
    result.unwrap_or_else(|code| code)
}

fn base(project: &ProjectArg) -> Exit<String> {
    crate::selector::validate_project_ref(&project.project).map_err(usage)?;
    Ok(format!("/v1/projects/{}/webhooks", project.project))
}

pub(crate) fn function_webhook_capability(client: &ApiClient) -> Exit<bool> {
    match client.get_json("/v1/meta") {
        Ok(meta) => Ok(meta["capabilities"]["function_webhook_targets"] == true),
        Err(ApiError::Problem {
            status: 404 | 405 | 501,
            ..
        }) => Ok(false),
        Err(error) => Err(api_failed(error)),
    }
}

fn read_base(client: &ApiClient, project: &ProjectArg) -> Exit<String> {
    let path = base(project)?;
    if function_webhook_capability(client)? {
        Ok(format!("/v1/projects/{}/webhook-targets", project.project))
    } else {
        Ok(path)
    }
}

fn function_target(
    client: &ApiClient,
    project: &ProjectArg,
    id: &str,
) -> Exit<Option<(String, Value, String)>> {
    let root = read_base(client, project)?;
    if !root.ends_with("/webhook-targets") {
        return Ok(None);
    }
    let path = format!("{root}/{id}");
    let target = client.get_json(&path).map_err(api_failed)?;
    if target["kind"] != "function" {
        return Ok(None);
    }
    let revision = target["revision"]
        .as_u64()
        .ok_or_else(|| usage("invalid webhook revision"))?;
    Ok(Some((root, target, format!("\"webhook-{revision}\""))))
}

fn conditional(
    client: &ApiClient,
    method: &str,
    path: &str,
    etag: &str,
    key: &str,
    body: Option<&Value>,
) -> Exit<Value> {
    Ok(client
        .send(&Request {
            method,
            path,
            body,
            if_match: Some(etag),
            idempotency_key: Some(key),
            ..Default::default()
        })
        .map_err(api_failed)?
        .body)
}

fn runbook_ids(given: &[String]) -> Exit<Vec<String>> {
    given
        .iter()
        .map(|r| parse_id::<RunbookId>(r, "runbook"))
        .collect()
}

/// `{webhook, secret}`: print the view summary and the secret, once.
fn print_secret_view(json_out: bool, verb: &str, created: &Value) -> Exit<i32> {
    if json_out {
        print_json(created);
        return Ok(OK);
    }
    let view = created.get("webhook").unwrap_or(&Value::Null);
    let Some(secret) = created.get("secret").and_then(Value::as_str) else {
        eprintln!("error: the response carried no secret");
        return Ok(1);
    };
    println!("{verb} webhook {} {}", text(view, "id"), text(view, "name"));
    println!("{secret}");
    eprintln!("Store this signing secret now; it is shown only once.");
    Ok(OK)
}

fn print_view(json_out: bool, verb: &str, view: &Value) -> Exit<i32> {
    if json_out {
        print_json(view);
    } else {
        println!("{verb} webhook {} {}", text(view, "id"), text(view, "name"));
    }
    Ok(OK)
}

fn print_delivery(json_out: bool, verb: &str, delivery: &Value) -> Exit<i32> {
    if json_out {
        print_json(delivery);
    } else {
        println!(
            "{verb} delivery {} ({})",
            text(delivery, "id"),
            text(delivery, "state")
        );
    }
    Ok(OK)
}

fn list(env: &Env, a: ListArgs) -> Exit<i32> {
    let client = client(env)?;
    let path = read_base(&client, &a.project)?;
    let page = client.get_json(&path).map_err(api_failed)?;
    if a.json {
        print_json(&page);
        return Ok(OK);
    }
    for w in page["items"].as_array().into_iter().flatten() {
        let events: Vec<&str> = w["events"]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect();
        let state = if w["enabled"].as_bool() == Some(true) {
            "enabled"
        } else {
            "disabled"
        };
        println!(
            "{}  {state}  {}  {}  {}",
            text(w, "id"),
            text(w, "name"),
            w["url"]
                .as_str()
                .or_else(|| w["function_name"].as_str())
                .unwrap_or(""),
            events.join(",")
        );
    }
    Ok(OK)
}

fn get(env: &Env, a: TargetArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let client = client(env)?;
    let path = format!("{}/{id}", read_base(&client, &a.project)?);
    let view = client.get_json(&path).map_err(api_failed)?;
    if a.json {
        print_json(&view);
        return Ok(OK);
    }
    let events: Vec<&str> = view["events"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        .collect();
    let state = if view["enabled"].as_bool() == Some(true) {
        "enabled"
    } else {
        "disabled"
    };
    println!(
        "{}  {state}  {}  {}  {}",
        text(&view, "id"),
        text(&view, "name"),
        view["url"]
            .as_str()
            .or_else(|| view["function_name"].as_str())
            .unwrap_or(""),
        events.join(",")
    );
    Ok(OK)
}

fn create(env: &Env, a: CreateArgs) -> Exit<i32> {
    let path = base(&a.project)?;
    let runbooks = runbook_ids(&a.runbooks)?;
    let label = a
        .url
        .as_ref()
        .or(a.function.as_ref())
        .ok_or_else(|| usage("select a webhook target"))?;
    let name = a
        .name
        .unwrap_or_else(|| label.chars().take(NAME_MAX).collect());
    let mut body = json!({
        "name": name, "events": a.events, "runbooks": runbooks, "tags": a.tags, "enabled": !a.disabled,
    });
    if !a.statuses.is_empty() {
        body["statuses"] = json!(a.statuses);
    }
    let client = client(env)?;
    let key = idempotency_key(&a.idempotency_key)?;
    if let Some(function) = a.function {
        if !function_webhook_capability(&client)? {
            return Err(usage(
                "This server does not support function webhook targets",
            ));
        }
        body["function_name"] = json!(function);
        body["version"] = json!(a.function_version);
        body["runtime"] = json!(a.runtime);
        body["environment"] = json!(a.environment);
        body["read_source_execution"] = json!(a.read_source_execution);
        let path = format!(
            "/v1/projects/{}/webhook-targets/function-review",
            a.project.project
        );
        let prepared = client.post_json(&path, &key, &body).map_err(api_failed)?;
        let applied = wait_for_review(&client, &path, &prepared, a.no_browser)?;
        return print_view(a.json, "created", &applied);
    }
    body["url"] = json!(a.url);
    let created = client.post_json(&path, &key, &body).map_err(api_failed)?;
    print_secret_view(a.json, "created", &created)
}

fn wait_for_review(
    client: &ApiClient,
    path: &str,
    prepared: &Value,
    no_browser: bool,
) -> Exit<Value> {
    let id = prepared["id"]
        .as_str()
        .filter(|id| {
            id.starts_with("whrev_")
                && id.len() == 32
                && id.bytes().all(|c| c.is_ascii_alphanumeric() || c == b'_')
        })
        .ok_or_else(|| usage("invalid function review ID"))?;
    let verification = prepared["verification_path"]
        .as_str()
        .filter(|path| path.starts_with("/p/") && !path.contains('\\'))
        .ok_or_else(|| usage("invalid function review URL"))?;
    let url = format!("{}{}", client.host.trim_end_matches('/'), verification);
    let url = crate::auth::browser_target_url(&client.host, &url, &url)
        .ok_or_else(|| usage("invalid function review URL"))?;
    eprintln!("Review the webhook target in your browser: {url}");
    if !no_browser {
        crate::auth::try_open_browser(url);
    }
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(15 * 60);
    while std::time::Instant::now() < deadline {
        let state = client
            .get_json(&format!("{path}/{id}"))
            .map_err(api_failed)?;
        if !state["applied"].is_null() {
            return Ok(state["applied"].clone());
        }
        std::thread::sleep(std::time::Duration::from_secs(2));
    }
    Err(usage("The review expired before confirmation"))
}

fn update(env: &Env, a: UpdateArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let path = format!("{}/{id}", base(&a.project)?);
    let mut body = Map::new();
    if let Some(name) = &a.name {
        body.insert("name".into(), json!(name));
    }
    if let Some(url) = &a.url {
        body.insert("url".into(), json!(url));
    }
    if !a.events.is_empty() {
        body.insert("events".into(), json!(a.events));
    }
    if !a.statuses.is_empty() || a.clear_status {
        body.insert("statuses".into(), json!(a.statuses));
    }
    if !a.runbooks.is_empty() || a.clear_runbooks {
        body.insert("runbooks".into(), json!(runbook_ids(&a.runbooks)?));
    }
    if !a.tags.is_empty() || a.clear_tags {
        body.insert("tags".into(), json!(a.tags));
    }
    if a.enable || a.disable {
        body.insert("enabled".into(), json!(a.enable));
    }
    let client = client(env)?;
    let key = crate::session::random_hex().map_err(usage)?;
    let change_authority = a.update_available || a.read_source_execution || a.deny_source_execution;
    if body.is_empty() && !change_authority {
        return Err(usage("nothing to update"));
    }
    if let Some((root, target, etag)) = function_target(&client, &a.project, &id)? {
        if a.url.is_some() {
            return Err(usage("A function webhook cannot be changed to a URL"));
        }
        if !a.enable
            && !change_authority
            && body
                .keys()
                .all(|key| matches!(key.as_str(), "name" | "enabled"))
        {
            let view = conditional(
                &client,
                "PATCH",
                &format!("{root}/{id}"),
                &etag,
                &key,
                Some(&Value::Object(body)),
            )?;
            return print_view(a.json, "updated", &view);
        }
        let mut request = json!({
            "subscription_id": id,
            "name": target["name"],
            "function_name": target["function_name"],
            "version": if a.update_available { Value::Null } else { target["version"]["version"].clone() },
            "runtime": target["execution"]["environment"]["profile"],
            "environment": target["execution"]["environment_name"],
            "events": target["events"],
            "statuses": target["statuses"],
            "runbooks": target["runbooks"],
            "tags": target["tags"],
            "read_source_execution": if a.read_source_execution || a.deny_source_execution {
                a.read_source_execution
            } else { target["read_source_execution"] == true },
            "enabled": target["enabled"],
        });
        request
            .as_object_mut()
            .expect("review request is a JSON object")
            .extend(body);
        let path = format!("{root}/function-review");
        let prepared = conditional(&client, "POST", &path, &etag, &key, Some(&request))?;
        let view = wait_for_review(&client, &path, &prepared, a.no_browser)?;
        return print_view(a.json, "updated", &view);
    }
    if change_authority {
        return Err(usage("These options require a function webhook target"));
    }
    let view = client
        .patch_json(&path, &key, &Value::Object(body))
        .map_err(api_failed)?;
    print_view(a.json, "updated", &view)
}

fn delete(env: &Env, a: TargetArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let path = format!("{}/{id}", base(&a.project)?);
    let client = client(env)?;
    if let Some((root, _, etag)) = function_target(&client, &a.project, &id)? {
        let key = crate::session::random_hex().map_err(usage)?;
        conditional(
            &client,
            "DELETE",
            &format!("{root}/{id}"),
            &etag,
            &key,
            None,
        )?;
    } else {
        client.delete(&path).map_err(api_failed)?;
    }
    if a.json {
        print_json(&json!({"deleted": true, "id": id}));
    } else {
        println!("deleted {id}");
    }
    Ok(OK)
}

fn post_empty(client: &ApiClient, path: &str, given_key: &Option<String>) -> Exit<Value> {
    let key = idempotency_key(given_key)?;
    client.post_json(path, &key, &json!({})).map_err(api_failed)
}

fn test(env: &Env, a: PostTargetArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let path = format!("{}/{id}/test", base(&a.project)?);
    let delivery = post_empty(&client(env)?, &path, &a.idempotency_key)?;
    print_delivery(a.json, "queued test", &delivery)
}

fn deliveries(env: &Env, a: DeliveriesArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let client = client(env)?;
    let path = format!("{}/{id}/deliveries", read_base(&client, &a.project)?);
    let limit = a.limit.map(|l| l.to_string());
    let mut query: Vec<(&str, &str)> = vec![];
    if let Some(limit) = &limit {
        query.push(("limit", limit));
    }
    if let Some(cursor) = &a.cursor {
        query.push(("cursor", cursor));
    }
    let page = if a.all {
        json!({ "items": crate::cliutil::list_all_query(&client, &path, &[("limit", "100")])? })
    } else {
        client.get_json_query(&path, &query).map_err(api_failed)?
    };
    if a.json {
        print_json(&page);
        return Ok(OK);
    }
    for d in page["items"].as_array().into_iter().flatten() {
        let attempts = d["attempts"].as_array().map_or(0, Vec::len);
        let failure = d["failure"].as_str().unwrap_or("");
        println!(
            "{}  {}  {}  attempts={attempts}  {failure}",
            text(d, "id"),
            text(d, "state"),
            text(d, "event_type"),
        );
    }
    if let Some(next) = page["next_cursor"].as_str().filter(|c| !c.is_empty()) {
        println!("next: {next}");
    }
    Ok(OK)
}

fn redeliver(env: &Env, a: RedeliverArgs) -> Exit<i32> {
    let delivery = parse_id::<DeliveryId>(&a.delivery, "delivery")?;
    let webhook = parse_id::<WebhookId>(&a.webhook, "webhook")?;
    let path = format!(
        "{}/{webhook}/deliveries/{delivery}/redeliver",
        base(&a.project)?
    );
    let client = client(env)?;
    if let Some((root, _, etag)) = function_target(&client, &a.project, &webhook)? {
        let key = idempotency_key(&a.idempotency_key)?;
        let path = format!("{root}/{webhook}/deliveries/{delivery}/redeliver");
        let prepared = conditional(&client, "POST", &path, &etag, &key, None)?;
        let queued = wait_for_review(
            &client,
            &format!("{root}/function-review"),
            &prepared,
            a.no_browser,
        )?;
        return print_delivery(a.json, "queued", &queued);
    }
    let queued = post_empty(&client, &path, &a.idempotency_key)?;
    print_delivery(a.json, "queued", &queued)
}

fn rotate(env: &Env, a: PostTargetArgs) -> Exit<i32> {
    let id = parse_id::<WebhookId>(&a.id, "webhook")?;
    let path = format!("{}/{id}/rotate-secret", base(&a.project)?);
    let rotated = post_empty(&client(env)?, &path, &a.idempotency_key)?;
    print_secret_view(a.json, "rotated", &rotated)
}
