//! Runner reads and the few writes a token may make outside the catalog:
//! credentials, proposals, sandbox environments, budgets, usage and the
//! audit log. Every list reads all pages; `--json` prints the combined
//! `items`, otherwise one compact line per item.
//!
//! Approving a proposal and every environment write need an interactive
//! browser session (the core proxy refuses tokens with `auth.forbidden`),
//! so the CLI only lists, shows and rejects proposals and reads
//! environments.
use super::{proxy, segment};
use crate::api::ApiClient;
use crate::cliutil::{Exit, print_json, usage};
use clap::{Subcommand, ValueEnum};
use serde_json::{Value, json};

#[derive(Subcommand, Debug)]
pub(super) enum ProposalCommand {
    /// List proposals you can review (agent proposals of your projects; credential and catalog proposals for org admins).
    List,
    /// Show one proposal and its diff.
    Get { proposal: String },
    /// Reject an open proposal. Approving needs the web app.
    Reject { proposal: String },
    /// Withdraw a configuration proposal with the credential that filed it.
    Withdraw { proposal: String },
}

#[derive(Subcommand, Debug)]
pub(super) enum EnvironmentCommand {
    /// List sandbox environments. Creating and changing them needs the web app.
    List,
    /// Show one sandbox environment.
    Get { environment: String },
    /// List the image registries sandbox environments may use.
    Registries,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(super) enum BudgetScope {
    Org,
    Group,
    Environment,
    Project,
    Agent,
    Run,
    Step,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(super) enum UsageLevel {
    Org,
    Group,
    Runner,
    Project,
    Agent,
    Step,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(super) enum UsagePeriod {
    Day,
    Month,
}

fn name<T: ValueEnum>(value: T) -> String {
    value
        .to_possible_value()
        .map(|v| v.get_name().to_owned())
        .unwrap_or_default()
}

/// One cell of a compact line: strings as they are, null as `-`.
fn cell(value: &Value) -> String {
    match value {
        Value::Null => "-".into(),
        Value::String(s) => s.clone(),
        other => other.to_string(),
    }
}

/// `items` as JSON, or one line per item of the given fields.
pub(super) fn print_items(items: Vec<Value>, fields: &[&str], as_json: bool) {
    if as_json {
        print_json(&json!({ "items": items }));
        return;
    }
    for item in &items {
        let line: Vec<String> = fields.iter().map(|f| cell(&item[*f])).collect();
        println!("{}", line.join("  "));
    }
}

fn items(page: &Value) -> Vec<Value> {
    page["items"].as_array().cloned().unwrap_or_default()
}

/// Every page of a list the runner pages with `cursor`/`next_cursor`.
pub(super) fn cursor_pages(api: &ApiClient, install: &str, path: &str) -> Exit<Vec<Value>> {
    let mut all = vec![];
    let mut cursor: Option<String> = None;
    let sep = if path.contains('?') { '&' } else { '?' };
    for _ in 0..1000 {
        let suffix = match &cursor {
            Some(c) => format!("{path}{sep}limit=100&cursor={c}"),
            None => format!("{path}{sep}limit=100"),
        };
        let page = proxy(api, install, "GET", &suffix, None)?;
        all.extend(items(&page));
        match page["next_cursor"].as_str() {
            Some(next)
                if !next.is_empty()
                    && next
                        .bytes()
                        .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
                    && cursor.as_deref() != Some(next) =>
            {
                cursor = Some(next.to_owned())
            }
            _ => break,
        }
    }
    Ok(all)
}

/// Every page of an audit log the runner pages by sequence (`after`).
pub(super) fn audit_pages(api: &ApiClient, install: &str, path: &str) -> Exit<(Vec<Value>, Value)> {
    let mut all = vec![];
    let mut chain = Value::Null;
    let mut after = "0".to_owned();
    for _ in 0..10_000 {
        let page = proxy(api, install, "GET", &format!("{path}?after={after}"), None)?;
        if chain.is_null() {
            chain = page["chain"].clone();
        }
        let batch = items(&page);
        let last = batch
            .last()
            .and_then(|e| e["seq"].as_str())
            .filter(|s| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit()))
            .map(str::to_owned);
        all.extend(batch);
        // Page until a page adds nothing, whatever the server's page size.
        match last {
            Some(seq) if seq != after => after = seq,
            _ => break,
        }
    }
    Ok((all, chain))
}

pub(super) fn credentials(api: &ApiClient, install: &str, as_json: bool) -> Exit<()> {
    let page = proxy(api, install, "GET", "credentials", None)?;
    print_items(
        items(&page),
        &["id", "name", "type", "label", "status"],
        as_json,
    );
    Ok(())
}

pub(super) fn proposals(
    api: &ApiClient,
    install: &str,
    command: ProposalCommand,
    as_json: bool,
) -> Exit<()> {
    match command {
        ProposalCommand::List => {
            let page = proxy(api, install, "GET", "proposals", None)?;
            print_items(
                items(&page),
                &["id", "kind", "status", "target_id", "expires_at"],
                as_json,
            );
        }
        ProposalCommand::Get { proposal } => {
            let view = proxy(
                api,
                install,
                "GET",
                &format!("proposals/{}", segment(&proposal)?),
                None,
            )?;
            print_json(&view);
        }
        ProposalCommand::Withdraw { proposal } => {
            let id = segment(&proposal)?;
            let path = format!("proposals/{id}");
            let view = proxy(api, install, "GET", &path, None)?;
            proxy(
                api,
                install,
                "PATCH",
                &path,
                Some(&json!({"action":"withdraw","review_digest":view["review_digest"]})),
            )?;
            print_json(&json!({"withdrawn":true,"id":id}));
        }
        ProposalCommand::Reject { proposal } => {
            let id = segment(&proposal)?;
            let body = if id.starts_with("cfg_") {
                let view = proxy(api, install, "GET", &format!("proposals/{id}"), None)?;
                json!({"review_digest":view["review_digest"]})
            } else {
                json!({})
            };
            proxy(
                api,
                install,
                "POST",
                &format!("proposals/{id}/reject"),
                Some(&body),
            )?;
            if as_json {
                print_json(&json!({"rejected": true, "id": id}));
            } else {
                println!("rejected {id}");
            }
        }
    }
    Ok(())
}

pub(super) fn environments(
    api: &ApiClient,
    install: &str,
    command: EnvironmentCommand,
    as_json: bool,
) -> Exit<()> {
    match command {
        EnvironmentCommand::List => {
            let page = proxy(api, install, "GET", "environments", None)?;
            print_items(
                items(&page),
                &["id", "name", "image", "image_digest", "image_approved"],
                as_json,
            );
        }
        EnvironmentCommand::Get { environment } => {
            let view = proxy(
                api,
                install,
                "GET",
                &format!("environments/{}", segment(&environment)?),
                None,
            )?;
            print_json(&view);
        }
        EnvironmentCommand::Registries => {
            let page = proxy(api, install, "GET", "environment-registries", None)?;
            if as_json {
                print_json(&page);
            } else {
                for host in items(&page) {
                    println!("{}", cell(&host));
                }
            }
        }
    }
    Ok(())
}

pub(super) fn budgets(
    api: &ApiClient,
    install: &str,
    scope: Option<BudgetScope>,
    blocked: bool,
    as_json: bool,
) -> Exit<()> {
    let mut query = vec![];
    if let Some(scope) = scope {
        query.push(format!("scope={}", name(scope)));
    }
    if blocked {
        query.push("blocked=1".into());
    }
    let path = if query.is_empty() {
        "budgets".to_owned()
    } else {
        format!("budgets?{}", query.join("&"))
    };
    let all = cursor_pages(api, install, &path)?;
    print_items(
        all,
        &[
            "scope",
            "id",
            "name",
            "period",
            "spend",
            "cap",
            "percentage",
        ],
        as_json,
    );
    Ok(())
}

pub(super) fn usage_report(
    api: &ApiClient,
    install: &str,
    level: UsageLevel,
    period: UsagePeriod,
    date: Option<&str>,
    as_json: bool,
) -> Exit<()> {
    let mut path = format!("usage?level={}&period={}", name(level), name(period));
    if let Some(date) = date {
        let valid = date.len() == 10
            && date.bytes().enumerate().all(|(i, b)| {
                if i == 4 || i == 7 {
                    b == b'-'
                } else {
                    b.is_ascii_digit()
                }
            });
        if !valid {
            return Err(usage("--date takes YYYY-MM-DD"));
        }
        path.push_str(&format!("&date={date}"));
    }
    let page = proxy(api, install, "GET", &path, None)?;
    print_items(
        items(&page),
        &[
            "resource_id",
            "kind",
            "cost_usd",
            "input_tokens",
            "output_tokens",
            "cached_tokens",
        ],
        as_json,
    );
    Ok(())
}

pub(super) fn audit(api: &ApiClient, install: &str, as_json: bool) -> Exit<()> {
    let (all, chain) = audit_pages(api, install, "audit")?;
    if as_json {
        print_json(&json!({ "chain": chain, "items": all }));
        return Ok(());
    }
    if !chain.is_null() {
        eprintln!("chain: {chain}");
    }
    print_items(
        all,
        &["seq", "at", "action", "resource_type", "resource_id"],
        false,
    );
    Ok(())
}
