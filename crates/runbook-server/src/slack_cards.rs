//! Optional Slack Work Objects. No queue, retry or logging of event data.
use crate::{backends::PostgresBackends, slack_http::SlackHttp, slack_starts::AccessCache};
use runbook_api::backends::Backends;
use runbook_core::{slack::SlackTransport, slack_apps::SlackAppRecord};
use runbook_model::ExecutionId;
use runbook_store_postgres::PostgresExecutionStore;
use serde_json::{Value, json};
use std::time::Duration;
use tokio::sync::Semaphore;

pub(crate) fn enqueue(b: &PostgresBackends, app: &SlackAppRecord, token: String, event: &Value) {
    static SLOTS: Semaphore = Semaphore::const_new(8);
    let Ok(slot) = SLOTS.try_acquire() else {
        return;
    };
    let cache = b.slack_access.clone();
    let store = b.slack_apps(&app.org_id);
    let (app, origin, event) = (app.clone(), b.origin(), event.clone());
    tokio::task::spawn_local(async move {
        let _slot = slot;
        let _ = tokio::time::timeout(
            Duration::from_secs(10),
            present(&cache, &store, &SlackHttp, &app, &token, &origin, &event),
        )
        .await;
    });
}

fn identifier(value: &Value) -> Option<&str> {
    value
        .as_str()
        .filter(|s| !s.is_empty() && s.len() <= 64 && s.bytes().all(|b| b.is_ascii_alphanumeric()))
}

pub async fn present(
    cache: &AccessCache,
    store: &PostgresExecutionStore,
    http: &impl SlackTransport,
    app: &SlackAppRecord,
    token: &str,
    origin: &str,
    e: &Value,
) {
    let (Some(channel), Some(user)) = (identifier(&e["channel"]), identifier(&e["user"])) else {
        return;
    };
    if app.disabled
        || !channel.starts_with(['C', 'G'])
        || channel == "COMPOSER"
        || e["source"] == "composer"
    {
        return;
    }
    let prefix = format!("{}/x/", origin.trim_end_matches('/'));
    let run = |v: &Value| -> Option<ExecutionId> {
        let raw = v.as_str()?.strip_prefix(&prefix)?;
        let id: ExecutionId = raw.parse().ok()?;
        (id.as_str() == raw).then_some(id)
    };
    let (method, mut body, ids) = match e["type"].as_str() {
        Some("link_shared") => {
            let Some(ts) = e["message_ts"].as_str().filter(|s| {
                s.len() <= 32
                    && s.split_once('.').is_some_and(|(a, b)| {
                        !a.is_empty()
                            && !b.is_empty()
                            && a.bytes().chain(b.bytes()).all(|c| c.is_ascii_digit())
                    })
            }) else {
                return;
            };
            let Some(links) = e["links"].as_array() else {
                return;
            };
            let ids = links
                .iter()
                .take(5)
                .filter_map(|l| run(&l["url"]))
                .collect::<Vec<_>>();
            ("chat.unfurl", json!({"channel":channel,"ts":ts}), ids)
        }
        Some("entity_details_requested") => {
            let Some(id) = run(&e["entity_url"]) else {
                return;
            };
            let Some(trigger) = e["trigger_id"].as_str().filter(|t| !t.is_empty()) else {
                return;
            };
            if e["external_ref"]["id"] != id.as_str()
                || e.get("app_unfurl_url")
                    .is_some_and(|v| v != &e["entity_url"])
            {
                return;
            }
            (
                "entity.presentDetails",
                json!({"trigger_id":trigger}),
                vec![id],
            )
        }
        _ => return,
    };
    if ids.is_empty()
        || !cache
            .for_app(app)
            .await
            .permits_card(http, token, &app.team_id, user, channel)
            .await
            .unwrap_or(false)
    {
        return;
    }
    let mut entities = vec![];
    for id in ids {
        let Ok(Some(card)) = store.slack_run_card(&app.id, &id).await else {
            continue;
        };
        let url = format!("{prefix}{id}");
        let started = card
            .started
            .map(crate::log::rfc3339)
            .unwrap_or_else(|| "Pending".into());
        let duration = card
            .duration
            .map(|ms| format!("{}.{:03} s", ms / 1000, ms % 1000))
            .unwrap_or_else(|| "Pending".into());
        let mut entity = json!({
            "entity_type":"slack#/entities/item","external_ref":{"id":id},"url":url,
            "entity_payload":{"attributes":{"title":{"text":card.runbook}},
                "custom_fields":[
                    {"key":"status","label":"Status","type":"string","value":card.status},
                    {"key":"project","label":"Project","type":"string","value":card.project},
                    {"key":"started","label":"Started","type":"string","value":started},
                    {"key":"duration","label":"Duration","type":"string","value":duration}
                ]}
        });
        if method == "chat.unfurl" {
            entity["app_unfurl_url"] = json!(url);
        }
        entities.push(entity);
    }
    if entities.is_empty() {
        return;
    }
    body["metadata"] = if method == "chat.unfurl" {
        json!({"entities":entities})
    } else {
        entities.remove(0)
    };
    let _ = http.slack_api(token, method, &[], Some(&body)).await;
}
