//! Administrative notices have no execution, assignee or step. Keep them
//! separate from execution intents and escape display labels for each transport.
use crate::{
    backends::Backends,
    runners::{Error, storage},
};
use runbook_core::{
    catalog::TenantScope,
    directory::{DirectoryStore, OrgRole},
    notify::{EmailPreference, EmailRecord, EmailState, NotifyStore},
    runners::{RunnerPrincipal, RunnerStore},
    slack::SlackTarget,
    webhooks::{EventRecord, WebhookStore, derived_id},
};
use serde_json::{Value, json};

fn message(condition: &str) -> Option<(&'static str, &'static str)> {
    match condition {
        "budget_80" => Some(("budget reached 80%.", "/runner/budgets")),
        "budget_100" => Some(("budget reached 100%.", "/runner/budgets")),
        "expiry" => Some(("credential expires within 14 days.", "/runner/credentials")),
        "offline" => Some((
            "runner has been offline for ten minutes.",
            "/runner/overview#runner-heartbeat",
        )),
        _ => None,
    }
}

fn label(raw: &str) -> String {
    raw.chars()
        .filter(|c| {
            !c.is_control() && !matches!(*c,'\u{2028}'..='\u{202e}'|'\u{2066}'..='\u{2069}')
        })
        .take(96)
        .collect()
}

fn escaped(raw: &str) -> String {
    raw.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
}

fn includes(list: &Value, id: &str) -> bool {
    list.as_array()
        .is_some_and(|items| items.iter().any(|item| item.as_str() == Some(id)))
}

// The core's current group directory is authoritative even when the
// installation queued this event before an administrator narrowed access.
fn eligible(data: &Value, project: &str, group: &str, native: bool) -> bool {
    let routing = &data["routing"];
    let groups = &routing["groups"];
    match data["subject"]["scope"].as_str() {
        Some("project") => data["project_id"] == project,
        Some("agent") => data["project_id"] == project && includes(groups, group),
        Some("group") => data["subject"]["id"] == group,
        Some("runner") => includes(groups, group),
        Some("credential") => {
            (groups == "all" && native || includes(groups, group))
                && (routing["projects"] == "all" || includes(&routing["projects"], project))
        }
        Some("environment") => routing["bindings"].as_array().is_some_and(|pairs| {
            pairs
                .iter()
                .any(|pair| pair[0] == group && pair[1] == project)
        }),
        _ => false,
    }
}

pub(crate) async fn handle<B: Backends>(
    b: &B,
    runner: &RunnerPrincipal,
    data: &Value,
) -> Result<(u16, Value), Error> {
    let invalid = (422, "request.invalid");
    let (description, path) = data["condition"]
        .as_str()
        .and_then(message)
        .ok_or(invalid)?;
    let key = data["event_id"]
        .as_str()
        .filter(|s| s.len() == 36 && s.bytes().all(|c| c.is_ascii_hexdigit() || c == b'-'))
        .ok_or(invalid)?;
    let org = &runner.org_id;
    let directory = b.directory();
    let snapshot = directory.snapshot(org).await.map_err(storage)?;
    let project = if data["project_id"].is_null() {
        None
    } else {
        let id = data["project_id"].as_str().ok_or(invalid)?;
        let Some(project) = snapshot.projects.keys().find(|p| p.as_str() == id) else {
            return Ok((204, Value::Null));
        };
        Some(project)
    };
    let notify = b.notify();
    let now = notify.notify_time_ms().await.map_err(storage)?;
    let status = b.runners().status(org, now).await.map_err(storage)?;
    if status.install_id.as_ref() != Some(&runner.install_id) {
        return Ok((204, Value::Null));
    }
    let subject = &data["subject"];
    let scope = subject["scope"].as_str().unwrap_or_default();
    let id = subject["id"].as_str().unwrap_or_default();
    let worker = status.runners.iter().find(|r| r.id.as_str() == id);
    let name = match scope {
        "runner" => worker.map(|r| r.name.as_str()),
        "group" => status
            .groups
            .iter()
            .find(|g| g.id.as_str() == id)
            .map(|g| g.name.as_str()),
        "project" => project
            .and_then(|p| snapshot.projects.get(p))
            .map(|p| p.title.as_str()),
        _ => None,
    }
    .or_else(|| data["label"].as_str())
    .unwrap_or("Runner");
    let period = match subject["period"].as_str() {
        Some("day") => " daily",
        Some("month") => " monthly",
        _ => "",
    };
    let text = format!("{}{} {}", label(name), period, description);
    let group = match scope {
        "runner" => worker.map(|r| &r.group_id),
        "group" => status
            .groups
            .iter()
            .find(|g| g.id.as_str() == id)
            .map(|g| &g.id),
        _ => None,
    };
    let path = group.map_or_else(
        || path.to_owned(),
        |g| {
            let key = percent_encoding::utf8_percent_encode(
                g.as_str(),
                percent_encoding::NON_ALPHANUMERIC,
            );
            path.replacen("/runner/", &format!("/runner/{key}/"), 1)
        },
    );
    let url = format!("{}{}", b.origin().trim_end_matches('/'), path);
    let html = format!(
        "<p>{}</p><a href=\"{}\">Review settings</a>",
        escaped(&text),
        escaped(&url).replace('"', "&quot;")
    );
    let slack = json!({
        "text": format!("{} {}", escaped(&text), url),
        "mrkdwn": false,
        "blocks": [
            {"type":"section","text":{"type":"plain_text","text":escaped(&text),"emoji":false}},
            {"type":"section","text":{"type":"mrkdwn","text":format!("<{url}|Review settings>")}}
        ]
    });
    let event = derived_id(
        "evt_",
        0,
        &[runner.install_id.as_str(), key, "runner.notice"],
    );
    let emails = directory.verified_emails(org).await.map_err(storage)?;
    let mut records = vec![];
    for user in snapshot
        .users
        .values()
        .filter(|u| u.active && matches!(u.role, OrgRole::Owner | OrgRole::Admin))
    {
        let Some(address) = emails.get(&user.id) else {
            continue;
        };
        let (preference, _) = notify
            .email_preference(&user.id)
            .await
            .map_err(storage)?
            .unwrap_or_default();
        let state = match preference {
            EmailPreference::All => EmailState::Pending,
            EmailPreference::DailySummary => EmailState::Digest,
            _ => continue,
        };
        records.push(EmailRecord {
            digest: None,
            read_projects: vec![],
            id: derived_id("eml_", 0, &[&event, user.id.as_str()]),
            org_id: org.clone(),
            user_id: Some(user.id.clone()),
            email: address.clone(),
            kind: "runner.notice".into(),
            execution_id: None,
            event_id: event.clone(),
            // A daily summary shows only this line, so it must say what happened.
            subject: if state == EmailState::Digest {
                format!("{text} {url}")
            } else {
                "Runner needs attention".into()
            },
            text: format!("{text}\n{url}"),
            html: html.clone(),
            state,
            attempts: 0,
            next_attempt_at_ms: now,
            created_at_ms: now,
            sent_at_ms: None,
            failure: None,
        });
    }
    notify.record_emails(records).await.map_err(storage)?;
    // Only the first delivery to each configured destination may post.
    let mut destinations = std::collections::BTreeSet::new();
    for id in snapshot
        .projects
        .keys()
        .filter(|p| project.is_none_or(|target| target == *p))
    {
        if !status.groups.iter().any(|g| {
            (g.all_projects || g.projects.contains(id))
                && (scope != "runner" || worker.is_some_and(|r| r.group_id == g.id))
                && eligible(
                    data,
                    id.as_str(),
                    g.id.as_str(),
                    g.kind.as_str() == "native",
                )
        }) {
            continue;
        }
        let scope = TenantScope {
            org_id: org.clone(),
            project_id: id.clone(),
        };
        let Some(settings) = notify.slack_settings(&scope).await.map_err(storage)? else {
            continue;
        };
        if !destinations.insert(settings.target.clone()) {
            continue;
        }
        let record = EventRecord {
            invocation_origin: None,
            function_event: None,
            event_id: derived_id("evt_", 0, &[&event, id.as_str()]),
            event_type: "runner.notice".into(),
            execution_id: None,
            step_run_id: None,
            human: false,
            created_at_ms: now,
            body: slack.to_string(),
        };
        if !b
            .webhooks()
            .record_event(&scope, record, vec![], None)
            .await
            .map_err(storage)?
        {
            continue;
        }
        match SlackTarget::parse(&settings.target) {
            SlackTarget::Webhook(url) if url.starts_with("https://hooks.slack.com/") => {
                let _ = b.slack_respond(&url, &slack).await;
            }
            SlackTarget::Channel(channel) => {
                if let Some(app) = b.slack_app() {
                    let mut payload = slack.clone();
                    payload["channel"] = json!(channel);
                    let _ = b
                        .slack_api(&app.bot_token, "chat.postMessage", &[], Some(&payload))
                        .await;
                }
            }
            _ => {}
        }
    }
    Ok((204, Value::Null))
}

#[test]
fn only_fixed_notices() {
    assert!(message("budget_80").is_some());
    assert!(message("offline: private").is_none());
}

#[test]
fn labels_cannot_inject_markup_or_mentions() {
    assert_eq!(escaped(&label("a\n<&>\u{202e}")), "a&lt;&amp;&gt;");
    assert_eq!(label(&"é".repeat(200)).chars().count(), 96);
}

#[test]
fn slack_requires_group_and_sharing() {
    let mut data =
        json!({"subject":{"scope":"credential"},"routing":{"groups":["g"],"projects":["p"]}});
    assert!(eligible(&data, "p", "g", true));
    assert!(!eligible(&data, "q", "g", true));
    assert!(!eligible(&data, "p", "h", true));
    data["subject"]["scope"] = json!("runner");
    assert!(eligible(&data, "p", "g", true));
    assert!(!eligible(&data, "p", "h", true));
    data["subject"]["scope"] = json!("org");
    assert!(!eligible(&data, "p", "g", true));
}
