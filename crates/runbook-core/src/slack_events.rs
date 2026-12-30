//! Validated parts of Slack events. No raw payloads, token or Debug.
use crate::slack_apps::SlackAppRecord;
use runbook_engine::SlackMessage;
use serde_json::Value;
pub enum Incoming {
    Delete {
        channel: String,
        ts: String,
    },
    Message {
        event_id: String,
        message: Box<SlackMessage>,
        stop: bool,
    },
}
fn id(v: &Value) -> Option<String> {
    v.as_str()
        .filter(|v| !v.is_empty() && v.len() <= 64 && v.bytes().all(|c| c.is_ascii_alphanumeric()))
        .map(str::to_owned)
}
fn ts(v: &Value) -> Option<String> {
    let t = v.as_str()?;
    let (s, f) = t.split_once('.')?;
    (!s.is_empty()
        && !f.is_empty()
        && s.len() <= 14
        && f.len() <= 6
        && s.bytes().chain(f.bytes()).all(|b| b.is_ascii_digit()))
    .then(|| t.to_owned())
}

pub fn parse(app: &SlackAppRecord, p: &Value) -> Option<Incoming> {
    if p["type"] != "event_callback" {
        return None;
    }
    let e = &p["event"];
    let channel = id(&e["channel"])?;
    let kind = e["type"].as_str()?;
    let stop = kind == "agent_session_stopped";
    if !matches!(kind, "app_mention" | "message" | "agent_session_stopped") {
        return None;
    }
    if e["subtype"] == "message_deleted" {
        return Some(Incoming::Delete {
            channel,
            ts: ts(&e["deleted_ts"])?,
        });
    }
    if !e["bot_id"].is_null()
        || !matches!(
            e["subtype"].as_str(),
            None | Some("file_share" | "thread_broadcast")
        )
    {
        return None;
    }
    let user = id(&e["user"])?;
    if user == app.bot_user_id {
        return None;
    }
    let time = ts(if stop { &e["event_ts"] } else { &e["ts"] })?;
    let direct = channel.starts_with('D') && (stop || e["channel_type"] == "im");
    let text = e["text"].as_str().unwrap_or_default();
    let marker = format!("<@{}>", app.bot_user_id);
    let mentioned = kind == "app_mention" || text.contains(&marker);
    if !direct
        && !stop
        && !mentioned
        && (!app.follow_ups || e["thread_ts"].is_null() || text.contains("<@"))
    {
        return None;
    }
    let thread_ts = if e["thread_ts"].is_null() && !stop {
        time.clone()
    } else {
        ts(&e["thread_ts"])?
    };
    Some(Incoming::Message {
        event_id: id(&p["event_id"])?,
        stop,
        message: Box::new(SlackMessage {
            text: text.replace(&marker, "").trim().to_owned(),
            user,
            channel,
            channel_kind: if direct {
                "im"
            } else if e["channel_type"] == "group" {
                "group"
            } else {
                "channel"
            }
            .into(),
            thread_ts,
            ts: time,
            mentioned,
            ..Default::default()
        }),
    })
}
