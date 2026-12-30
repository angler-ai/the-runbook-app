//! Slack delivery has a separate scheduler so slow eligibility checks never
//! delay the indicator. Only metadata, never the rendered answer, is queued.
use crate::{Error, backends::PostgresBackends, drain::Drainer, slack_starts::SlackStats};
use runbook_api::{backends::Backends, executions::restore_state};
use runbook_core::{
    ExecutionStore, StoreError,
    slack::{DecisionButton, SlackTransport},
    slack_apps::*,
    slack_format::{Message, reply_messages, slack_messages},
    start::StartStore,
    webhooks::SecretSealer,
};
use runbook_model::{ExecutionStatus as Status, StepStatus};
use runbook_store_postgres::{
    PostgresExecutionStore,
    slack_replies::{REFRESH_MS, RETRY_MS, Reply},
};
use serde_json::{Value, json};
use std::{sync::Arc, time::Duration};

pub(crate) static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
const STORAGE: Error = Error("slack.storage_unavailable");
enum Failure {
    Store,
    Retry(u64),
    Permanent(SlackAppError),
}
impl From<StoreError> for Failure {
    fn from(error: StoreError) -> Self {
        match error {
            StoreError::Backend(_) => Self::Store,
            _ => Self::Retry(0),
        }
    }
}
fn classify(s: &str) -> Failure {
    use SlackAppError::*;
    Failure::Permanent(match s {
        "slack_token_revoked" | "slack_account_inactive" => TokenRevoked,
        "slack_invalid_auth" | "slack_token_expired" => InvalidAuth,
        "slack_channel_not_found"
        | "slack_is_archived"
        | "slack_thread_not_found"
        | "slack_message_not_found"
        | "slack_cannot_reply_to_message" => ChannelNotFound,
        "slack_not_in_channel" => NotInChannel,
        "slack_missing_scope" => MissingScope,
        _ => {
            return Failure::Retry(
                s.strip_prefix("slack_429:")
                    .and_then(|x| x.parse().ok())
                    .unwrap_or(0),
            );
        }
    })
}

// A transport failure or Slack server error may follow a successful send.
// Leave the pending format intact so the next pass reconciles before posting.
fn transient(error: &str) -> bool {
    !error.starts_with("slack_")
        || error.starts_with("slack_429:")
        || error
            .strip_prefix("slack_")
            .and_then(|s| s.parse::<u16>().ok())
            .is_some_and(|code| (500..600).contains(&code))
        || matches!(
            error,
            "slack_408"
                | "slack_429"
                | "slack_rate_limited"
                | "slack_ratelimited"
                | "slack_message_limit_exceeded"
                | "slack_unreachable"
                | "slack_join"
                | "slack_invalid_reply"
                | "slack_not_ok"
                | "slack_request_timeout"
                | "slack_timeout"
                | "slack_service_unavailable"
                | "slack_fatal_error"
                | "slack_internal_error"
                | "slack_org_login_required"
                | "slack_team_added_to_org"
        )
}

fn rejected_format(error: &str) -> bool {
    matches!(classify(error), Failure::Retry(_))
        && !transient(error)
        && !error.starts_with("slack_restricted_action")
        && !matches!(
            error,
            "slack_401"
                | "slack_403"
                | "slack_not_authed"
                | "slack_not_allowed_token_type"
                | "slack_no_permission"
                | "slack_access_denied"
                | "slack_accesslimited"
                | "slack_app_access_restricted"
                | "slack_ekm_access_denied"
                | "slack_enterprise_is_restricted"
                | "slack_posting_to_channel_denied"
                | "slack_team_access_not_granted"
                | "slack_team_not_found"
                | "slack_two_factor_setup_required"
        )
}

fn sender_tags(senders: &[String]) -> String {
    let mut distinct = Vec::new();
    for id in senders {
        if id.starts_with(['U', 'W'])
            && (2..=64).contains(&id.len())
            && id
                .bytes()
                .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
            && !distinct.contains(&id)
        {
            distinct.push(id);
            if distinct.len() == 5 {
                break;
            }
        }
    }
    distinct
        .into_iter()
        .map(|id| format!("<@{id}>"))
        .collect::<Vec<_>>()
        .join(" ")
}

struct Delivery<'a, T> {
    store: &'a PostgresExecutionStore,
    http: &'a T,
    token: &'a str,
}
impl<T: SlackTransport> Delivery<'_, T> {
    async fn status(&self, j: &mut Reply, status: &str) -> Result<(), Failure> {
        let clear = status == "active";
        // The thread's main message keeps its reaction. Only a reply marked
        // because Slack refused the working status is unmarked again.
        let legacy = j.progress.eyes;
        let unmark = legacy || (j.progress.robot && j.progress.status_refused && j.ts != j.thread);
        if clear && (j.progress.status.is_empty() || j.progress.status == "active") && !unmark {
            return Ok(());
        }
        if !clear && j.progress.status == status && j.now - j.progress.refreshed < REFRESH_MS {
            return Ok(());
        }
        let mut failure = None;
        // A refused status may still have been accepted. Clear each indicator
        // independently and remember success.
        if (clear && j.progress.status != "active")
            || (!clear && !legacy && !j.progress.status_refused)
        {
            j.progress.status = "pending".into();
            self.store.save_reply(j, false).await?;
            let body = json!({"channel_id":j.channel,"thread_ts":j.thread,"status":status});
            match self
                .http
                .slack_api(self.token, "agents.sessions.setStatus", &[], Some(&body))
                .await
            {
                Ok(_) => {
                    j.progress.attempts = 0;
                    j.progress.status = status.into();
                }
                Err(e)
                    if clear
                        && matches!(
                            e.as_str(),
                            "slack_channel_not_found" | "slack_not_in_channel"
                        ) => {}
                Err(e) if clear => failure = Some(classify(&e)),
                Err(e) => {
                    crate::log::warning("slack", &format!("{} working status refused: {e}", j.app));
                    let refused = !transient(&e);
                    if let f @ Failure::Permanent(
                        SlackAppError::TokenRevoked | SlackAppError::InvalidAuth,
                    ) = classify(&e)
                    {
                        return Err(f);
                    }
                    j.progress.status_refused = refused;
                    if refused && j.ts != j.thread {
                        // A previous refresh may already have marked the main message.
                        j.progress.robot = false;
                    }
                }
            }
        }
        if if clear {
            unmark
        } else {
            !legacy && !j.progress.robot
        } {
            // People watching the channel only see the main message.
            let ts = if legacy || j.progress.status_refused {
                &j.ts
            } else {
                &j.thread
            };
            let name = if legacy { "eyes" } else { "robot_face" };
            let reaction = json!({"channel":j.channel,"timestamp":ts,"name":name});
            // Saved before the call, so an uncertain reaction is still removed.
            j.progress.robot = !legacy;
            self.store.save_reply(j, false).await?;
            let method = if clear {
                "reactions.remove"
            } else {
                "reactions.add"
            };
            match self
                .http
                .slack_api(self.token, method, &[], Some(&reaction))
                .await
            {
                Err(e) if !clear && e == "slack_missing_scope" => j.progress.robot = false,
                Err(e) if !matches!(e.as_str(), "slack_already_reacted" | "slack_no_reaction") => {
                    if clear {
                        let err = classify(&e);
                        failure = Some(match (failure, err) {
                            (Some(Failure::Retry(a)), Failure::Retry(b)) => {
                                Failure::Retry(a.max(b))
                            }
                            (Some(previous @ Failure::Retry(_)), _) => previous,
                            (_, other) => other,
                        });
                    }
                }
                _ => {
                    j.progress.attempts = 0;
                    j.progress.eyes = false;
                    j.progress.robot = !clear;
                }
            }
        }
        if let Some(err) = failure {
            return Err(err);
        }
        j.progress.refreshed = j.now;
        j.progress.status = status.to_owned();
        j.progress.visible |= !clear;
        self.store.save_reply(j, false).await?;
        Ok(())
    }

    async fn seen(&self, j: &Reply, id: &str) -> Result<Option<Value>, Failure> {
        let mut cursor = String::new();
        for _ in 0..1000 {
            let mut args = vec![
                ("channel", j.channel.as_str()),
                ("ts", j.thread.as_str()),
                ("limit", "200"),
                ("include_all_metadata", "true"),
            ];
            if !cursor.is_empty() {
                args.push(("cursor", &cursor))
            }
            let page = self
                .http
                .slack_api(self.token, "conversations.replies", &args, None)
                .await
                .map_err(|e| classify(&e))?;
            let messages = page["messages"].as_array().ok_or(Failure::Retry(0))?;
            if let Some(found) = messages.iter().find(|m| {
                m["client_msg_id"] == id
                    || m["blocks"][0]["block_id"] == id
                    || (m["metadata"]["event_type"] == "runbook_reply"
                        && m["metadata"]["event_payload"]["id"] == id)
            }) {
                return Ok(Some(found.clone()));
            }
            cursor = page["response_metadata"]["next_cursor"]
                .as_str()
                .unwrap_or_default()
                .to_owned();
            if cursor.is_empty() {
                return if page["has_more"] == true {
                    Err(Failure::Retry(0))
                } else {
                    Ok(None)
                };
            }
        }
        Err(Failure::Retry(0))
    }
    async fn post(
        &self,
        j: &mut Reply,
        key: String,
        part: &Message,
        buttons: Vec<Value>,
        url: Option<&str>,
        tags: &str,
    ) -> Result<Option<String>, Failure> {
        let id = client_id(&j.app, &key);
        let replay = j.uncertain && j.progress.pending.as_ref().is_none_or(|k| k == &key);
        if !replay {
            j.progress.sections = false;
            j.progress.plain = false;
        }
        j.uncertain = true;
        j.progress.pending = Some(key);
        self.store.save_reply(j, false).await?;
        let seen = if replay {
            self.seen(j, &id).await?
        } else {
            None
        };
        let posted = if let Some(found) = seen {
            found
        } else {
            // Agent text was escaped before splitting. Keep trusted tags in
            // their own mrkdwn section so leading charts and tables survive.
            let prefix = if tags.is_empty() {
                String::new()
            } else {
                format!("{tags}\n")
            };
            let with_tags = |text: &str| {
                prefix
                    .chars()
                    .chain(text.chars())
                    .take(40_000)
                    .collect::<String>()
            };
            let text = with_tags(&part.text);
            let mut body = json!({"channel":j.channel,"thread_ts":j.thread,"client_msg_id":id,"text":text,
                "metadata":{"event_type":"runbook_reply","event_payload":{"id":id}},
                "parse":"none","link_names":false,"unfurl_links":false,"unfurl_media":false});
            loop {
                if j.progress.plain {
                    body.as_object_mut().unwrap().remove("blocks");
                    if let Some(url) = url {
                        body["text"] = json!(with_tags(&format!("Open run {url}")));
                    }
                    body["mrkdwn"] = json!(!tags.is_empty());
                } else {
                    let mut blocks = if j.progress.sections || part.blocks.is_empty() {
                        part.sections.iter().map(|text|json!({"type":"section","expand":true,"text":{"type":"mrkdwn","verbatim":true,"text":text}})).collect()
                    } else {
                        part.blocks.clone()
                    };
                    if !tags.is_empty() {
                        blocks.insert(0,json!({"type":"section","text":{"type":"mrkdwn","verbatim":true,"text":tags}}));
                    }
                    if let Some(first) = blocks.first_mut().filter(|b| b["type"] == "section") {
                        first["block_id"] = json!(id);
                    }
                    if !buttons.is_empty() {
                        blocks.push(json!({"type":"actions","elements":buttons}));
                    }
                    body["blocks"] = Value::Array(blocks);
                }
                self.store.save_reply(j, false).await?;
                match self
                    .http
                    .slack_api(self.token, "chat.postMessage", &[], Some(&body))
                    .await
                {
                    Ok(posted) => break posted,
                    Err(e) if !j.progress.plain && rejected_format(&e) => {
                        // Checkpoint the fallback before sending. A retry after
                        // an uncertain result must reconcile the same part ID.
                        if !part.blocks.is_empty() && !j.progress.sections {
                            j.progress.sections = true;
                        } else {
                            j.progress.plain = true;
                        }
                    }
                    Err(e)
                        if j.progress.plain
                            && matches!(
                                e.as_str(),
                                "slack_invalid_blocks"
                                    | "slack_invalid_blocks_format"
                                    | "slack_msg_too_long"
                                    | "slack_invalid_arguments"
                                    | "slack_invalid_arg_name"
                                    | "slack_no_text"
                                    | "slack_invalid_mrkdwn"
                                    | "slack_too_many_attachments"
                                    | "slack_invalid_attachments"
                                    | "slack_413"
                            ) =>
                    {
                        return Err(Failure::Permanent(SlackAppError::DeliveryFailed));
                    }
                    Err(e) => return Err(classify(&e)),
                }
            }
        };
        j.progress.plain = false;
        j.progress.sections = false;
        j.progress.pending = None;
        j.uncertain = false;
        j.progress.attempts = 0;
        Ok(posted["ts"].as_str().map(str::to_owned))
    }
    async fn process(
        &self,
        j: &mut Reply,
        app: Option<&SlackAppRecord>,
        origin: &str,
        initial_only: bool,
    ) -> Result<(), Failure> {
        if j.progress.delivered {
            self.status(j, "active").await?;
            j.done = true;
            return Ok(());
        }
        let Some(a) = app.filter(|a| {
            !j.dropped
                && !a.disabled
                && a.projects
                    .as_ref()
                    .is_none_or(|ids| ids.contains(&j.scope.project_id))
        }) else {
            self.status(j, "active").await?;
            j.done = true;
            return Ok(());
        };
        // Only mentions and DMs have a reply job before start. Unmentioned
        // messages must remain silent until their run decides to respond.
        if j.execution.is_none() && j.explicit && (j.waiting || j.progress.wait_notified) {
            if !j.progress.wait_notified {
                let key = format!("waiting/{}/{}", j.channel, j.ts);
                let url = j.earlier_link.as_ref().map(|id| format!("{origin}/x/{id}"));
                let mut text = "I’m waiting for the earlier request to finish.".to_owned();
                if let Some(link) = &url {
                    text.push_str(&format!(" <{link}|Open run>"));
                }
                self.post(j, key, &Message::legacy(text), vec![], url.as_deref(), "")
                    .await?;
                j.progress.wait_notified = true;
                self.store.save_reply(j, false).await?;
            }
            self.status(j, "active").await?;
            return Ok(());
        }
        if j.explicit && !j.progress.visible {
            self.status(j, "processing").await?;
        }
        if initial_only {
            if j.explicit {
                self.status(j, "processing").await?;
            }
            j.delay = 50;
            return Ok(());
        }
        let Some(id) = j.execution.clone() else {
            self.status(j, "processing").await?;
            return Ok(());
        };
        if j.unchanged
            && !j.uncertain
            && matches!(j.progress.status.as_str(), "processing" | "suspended")
        {
            let status = j.progress.status.clone();
            self.status(j, &status).await?;
            return Ok(());
        }
        let run = self.store.load(&id).await?;
        // Queued executions have no ExecutionStarted event to replay yet.
        if run.revision == 0 && run.projection.status == Status::Queued {
            j.progress.sequence = Some(0);
            return Ok(());
        }
        let record = self
            .store
            .start_record(&id)
            .await?
            .ok_or(Failure::Retry(0))?;
        let state = restore_state(self.store, &record, &run)
            .await
            .map_err(|_| Failure::Retry(0))?;
        let trigger = state
            .compiled()
            .ir()
            .triggers
            .slack
            .iter()
            .find(|t| {
                state.created_by.strip_prefix("slack:") == Some(t.id.as_str()) && t.app == a.slug
            })
            .ok_or(Failure::Retry(0))?;
        let url = format!("{origin}/x/{id}");
        let terminal = matches!(
            state.status,
            Status::Succeeded | Status::Failed | Status::Cancelled
        );
        if !terminal {
            // The runner reports budget and concurrency holds after
            // activation. Never forward its detail, which contains names and caps.
            if j.explicit
                && !j.progress.limit_notified
                && let Some(text) = state.steps.iter().find_map(|s| {
                    waiting_notice(
                        s.runner.waiting_reason.as_deref(),
                        s.runner.waiting_detail.as_deref(),
                    )
                })
            {
                j.progress.limit_notified = true;
                self.store.save_reply(j, false).await?;
                let body =
                    json!({"channel":j.channel,"thread_ts":j.thread,"user":j.sender,"text":text});
                if self
                    .http
                    .slack_api(self.token, "chat.postEphemeral", &[], Some(&body))
                    .await
                    .is_ok()
                {
                    j.progress.attempts = 0;
                }
            }
            let steps = state
                .steps
                .iter()
                .filter(|s| !s.outputs.is_empty())
                .map(|s| (s.step_id.clone(), json!({"outputs":s.outputs})))
                .collect();
            let visible = j.explicit
                || j.progress.visible
                || runbook_engine::slack_working(trigger, &steps).unwrap_or(false);
            let approvals: Vec<_> = state
                .steps
                .iter()
                .filter(|s| {
                    s.approval.as_ref().is_some_and(|a| {
                        a.requested.is_some() && a.decision.is_none() && !a.expired
                    }) && matches!(
                        s.status,
                        StepStatus::Waiting | StepStatus::Ready | StepStatus::Claimed
                    )
                })
                .collect();
            if visible {
                self.status(
                    j,
                    if !approvals.is_empty() || state.status == Status::Paused {
                        "suspended"
                    } else {
                        "processing"
                    },
                )
                .await?;
            }
            if !visible {
                j.progress.sequence = Some(run.revision);
                return Ok(());
            }
            for s in approvals {
                let Some(sr) = s.id.as_ref().map(ToString::to_string) else {
                    continue;
                };
                if j.progress.approvals.contains(&sr) {
                    continue;
                }
                let mut buttons = vec![];
                if j.interactive
                    && let Some(node) = state.node(&s.step_id)
                    && let runbook_spec::ir::NodeKind::Approval(gate) = &node.kind
                {
                    for opt in gate.options.iter().take(5) {
                        let value = DecisionButton {
                            org: j.scope.org_id.to_string(),
                            sr: sr.clone(),
                            option: opt.id.clone(),
                        };
                        buttons.push(button(
                            &format!("runbook.slack.decide.{}", opt.id),
                            &opt.title,
                            &json!(value).to_string(),
                        ));
                    }
                }
                self.post(
                    j,
                    format!("{id}/approval/{sr}"),
                    &Message::legacy(format!("Approval needed. <{url}|Open run>")),
                    buttons,
                    Some(&url),
                    "",
                )
                .await?;
                j.progress.approvals.push(sr);
                self.store.save_reply(j, false).await?;
            }
            j.progress.sequence = Some(run.revision);
            return Ok(());
        }
        // A retry can span the indicator's refresh time.
        if j.progress.visible && j.now - j.progress.refreshed >= REFRESH_MS {
            self.status(j, "processing").await?;
        }
        let mut silent = false;
        let answer = if state.status == Status::Succeeded {
            let rendered = runbook_engine::slack_reply(trigger, &state.outputs);
            silent = matches!(rendered, Ok(None))
                && !j.explicit
                && j.part == 0
                && !j.uncertain
                && !j.progress.visible
                && !j.progress.delivered
                && j.progress.pending.is_none()
                && j.progress.approvals.is_empty()
                && !j.progress.limit_notified
                && !j.progress.wait_notified
                && !run.events.iter().any(|entry| did_work(entry, &state));
            rendered.ok().flatten()
        } else {
            None
        };
        let feedback = answer.is_some() && j.interactive;
        let Some(text) =
            answer.or_else(|| failure_text(state.status, j.explicit, j.progress.visible, &url))
        else {
            self.status(j, "active").await?;
            j.silent = silent;
            j.done = true;
            return Ok(());
        };
        // 0.7.2 pinned redaction before its first answer checkpoint. Keep
        // its splitter for the entire answer, including an uncertain part 0.
        let rich = *j
            .progress
            .rich
            .get_or_insert(j.part == 0 && j.progress.redaction.is_none() && !j.uncertain);
        let redact = *j.progress.redaction.get_or_insert(a.redact_contacts);
        let tags = if trigger.mention_sender && (state.status == Status::Succeeded || j.explicit) {
            sender_tags(&j.channel_senders)
        } else {
            String::new()
        };
        let mut parts = if rich {
            reply_messages(&text, &url, redact, !tags.is_empty())
        } else {
            slack_messages(&text, &url, redact)
                .into_iter()
                .map(Message::legacy)
                .collect()
        };
        if !redact && a.redact_contacts {
            // A stricter policy takes effect even during a retry. Mask in
            // place so neither part boundaries nor part IDs can move.
            for part in &mut parts {
                part.mask_contacts();
            }
        }
        for (i, part) in parts.iter().enumerate().skip(j.part as usize) {
            let buttons = if feedback && i + 1 == parts.len() {
                vec![
                    button("runbook.slack.up", "👍", id.as_str()),
                    button("runbook.slack.down", "👎", id.as_str()),
                ]
            } else {
                vec![]
            };
            let ts = self
                .post(
                    j,
                    format!("{id}/answer/{i}"),
                    part,
                    buttons,
                    Some(&url),
                    if i == 0 { &tags } else { "" },
                )
                .await?;
            if i == 0 {
                j.progress.first_ts = ts;
            }
            j.part += 1;
            j.progress.delivered = i + 1 == parts.len();
            self.store.save_reply(j, false).await?;
        }
        self.status(j, "active").await?;
        j.done = true;
        Ok(())
    }
}
fn waiting_notice(reason: Option<&str>, detail: Option<&str>) -> Option<&'static str> {
    reason?.strip_prefix("limit:")?;
    Some(
        if detail.is_some_and(|s| {
            s.rsplit_once(": ")
                .is_some_and(|(_, limit)| limit.contains("budget $"))
        }) {
            "This request is waiting because the cost limit was reached."
        } else {
            "This request is waiting because the run limit was reached."
        },
    )
}

// Inspect the entire history, including previous attempts and decisions
// that were never announced in Slack. A credential grant alone is routine.
fn did_work(entry: &runbook_engine::EventEnvelope, state: &runbook_engine::ExecutionState) -> bool {
    use runbook_engine::Event;
    use runbook_spec::ir::{Actor, NodeKind};
    matches!(entry.actor, runbook_model::ActorRef::Human { .. })
        || match &entry.event {
            Event::ApprovalRequested { .. }
            | Event::ApprovalDecided { .. }
            | Event::ApprovalVoted { .. }
            | Event::ApprovalAgentAbstained { .. }
            | Event::StepHandedOff { .. }
            | Event::MemoryProposed { .. }
            | Event::DecisionApplied { .. }
            | Event::DecisionLeaseClaimed { .. }
            | Event::CallStarted { .. }
            | Event::FunctionSendStarted { .. }
            | Event::FunctionSendConfirmed { .. }
            | Event::FunctionOutcomeUnknown { .. }
            | Event::FunctionReceiptResolved { .. }
            | Event::MemorySaved { .. }
            | Event::MemoryEdited { .. }
            | Event::StepTakenOver { .. } => true,
            Event::StepReady { step_id, .. } => match state.node(step_id).map(|node| &node.kind) {
                Some(NodeKind::Task(task)) => task.function.is_none() && task.actor == Actor::Human,
                Some(NodeKind::Approval(_)) | None => true,
                _ => false,
            },
            _ => false,
        }
}

fn failure_text(status: Status, explicit: bool, visible: bool, url: &str) -> Option<String> {
    if !explicit && (!visible || status == Status::Succeeded) {
        return None;
    }
    if status == Status::Succeeded {
        return Some("I finished, but there was no answer to post.".into());
    }
    let text = if status == Status::Cancelled {
        "Stopped."
    } else {
        "I couldn't finish that."
    };
    Some(format!("{text} [Open run]({url})"))
}
fn button(action: &str, title: &str, value: &str) -> Value {
    json!({"type":"button","action_id":action,"text":{"type":"plain_text","text":title.chars().take(70).collect::<String>()},"value":value})
}
fn client_id(app: &str, key: &str) -> String {
    use ring::digest::{SHA256, digest};
    let hash = digest(&SHA256, format!("{app}/{key}").as_bytes());
    let mut bytes = [0; 16];
    bytes.copy_from_slice(&hash.as_ref()[..16]);
    bytes[6] = (bytes[6] & 15) | 0x80;
    bytes[8] = (bytes[8] & 63) | 0x80;
    let s = format!("{:032x}", u128::from_be_bytes(bytes));
    format!(
        "{}-{}-{}-{}-{}",
        &s[..8],
        &s[8..12],
        &s[12..16],
        &s[16..20],
        &s[20..]
    )
}
// The live worker hands off only after releasing the delivery lease. A
// slow or failed permalink lookup cannot hold up this thread or other jobs.
pub(crate) struct Receipt {
    scope: runbook_core::catalog::TenantScope,
    execution: runbook_model::ExecutionId,
    channel: String,
    ts: Option<String>,
    token: String,
}
impl Receipt {
    pub(crate) async fn record(self, b: &PostgresBackends, http: &impl SlackTransport) {
        let url = match self.ts {
            Some(ts) => crate::slack_http::permalink(http, &self.token, &self.channel, &ts).await,
            None => None,
        };
        let store = b.execution(self.scope.clone());
        crate::slack_http::Permalink::Reply
            .save(&store, &self.execution, url)
            .await;
    }
}

impl Drainer {
    pub async fn slack_reply_pass(&mut self) -> Result<SlackStats, Error> {
        Box::pin(self.slack_reply_pass_with(&crate::slack_http::SlackHttp)).await
    }
    pub async fn slack_reply_pass_with(
        &mut self,
        http: &impl SlackTransport,
    ) -> Result<SlackStats, Error> {
        Box::pin(self.reply_jobs(http, false)).await
    }
    pub(crate) async fn initial_indicators(&self) -> Result<SlackStats, Error> {
        Box::pin(self.reply_jobs(&crate::slack_http::SlackHttp, true)).await
    }
    async fn reply_jobs(
        &self,
        http: &impl SlackTransport,
        initial_only: bool,
    ) -> Result<SlackStats, Error> {
        let mut stats = SlackStats::default();
        let Some(sealer) = &self.sealer else {
            return Ok(stats);
        };
        let b = PostgresBackends::new(&self.config, Arc::new(tokio::sync::Semaphore::new(1)), None);
        let queue = runbook_api::backends::org_store(
            &b,
            &"org_00000000000000000000000000"
                .parse()
                .map_err(|_| STORAGE)?,
        );
        for _ in 0..self.settings.batch {
            let Some(mut j) = queue.claim_reply(initial_only).await.map_err(|_| STORAGE)? else {
                break;
            };
            let store = b.execution(j.scope.clone());
            let app = store.get(&j.app).await.map_err(|_| STORAGE)?;
            let token = j
                .token
                .take()
                .and_then(|sealed| sealer.open(&token_context(&j.app), &sealed).ok());
            let error = if let Some(token) = token.as_deref() {
                let delivery = Delivery {
                    store: &store,
                    http,
                    token,
                };
                // A waiting notice must never exhaust the eventual answer's
                // retry budget if the earlier run finishes during an outage.
                if j.execution.is_some()
                    && (j.progress.wait_notified
                        || j.progress
                            .pending
                            .as_deref()
                            .is_some_and(|key| key.starts_with("waiting/")))
                {
                    j.progress.wait_notified = false;
                    j.progress.retry_since = None;
                    j.progress.attempts = 0;
                    j.progress.pending = None;
                    j.uncertain = false;
                    j.progress.plain = false;
                }
                let remaining = j
                    .progress
                    .retry_since
                    .map_or(RETRY_MS, |start| start + RETRY_MS - j.now);
                let result = if remaining <= 0 {
                    Err(Failure::Permanent(SlackAppError::DeliveryFailed))
                } else {
                    tokio::time::timeout(
                        Duration::from_millis(remaining.min(45000) as u64),
                        Box::pin(delivery.process(&mut j, app.as_ref(), &b.origin(), initial_only)),
                    )
                    .await
                    .unwrap_or(Err(Failure::Retry(0)))
                };
                let error = match result {
                    Ok(()) => {
                        j.progress.retry_since = None;
                        j.progress.attempts = 0;
                        None
                    }
                    Err(Failure::Permanent(e))
                        if j.waiting
                            && !matches!(
                                e,
                                SlackAppError::TokenRevoked | SlackAppError::InvalidAuth
                            ) =>
                    {
                        j.progress.wait_notified = true;
                        j.progress.retry_since = None;
                        j.progress.attempts = 0;
                        let _ = delivery.status(&mut j, "active").await;
                        None
                    }
                    Err(Failure::Permanent(e)) => Some(e),
                    Err(Failure::Store) => return Err(STORAGE),
                    Err(Failure::Retry(delay)) => {
                        j.progress.attempts = j.progress.attempts.saturating_add(1);
                        let backoff = (1u64 << j.progress.attempts.min(6)).min(60);
                        // A longer Retry-After wakes only to expire the job.
                        j.delay =
                            delay.max(backoff).saturating_mul(1000).min(RETRY_MS as u64) as i64;
                        None
                    }
                };
                if error.is_some() && !j.progress.delivered {
                    let _ = delivery.status(&mut j, "active").await;
                }
                error
            } else {
                Some(SlackAppError::InvalidAuth)
            };
            if let Some(e) = error {
                store
                    .note_error(&j.app, Some(e))
                    .await
                    .map_err(|_| STORAGE)?;
                j.done = true;
                j.failed = !j.progress.delivered;
                if j.failed {
                    stats.dropped += 1;
                }
            }
            if j.done && j.progress.delivered {
                stats.delivered += 1;
            }
            queue.save_reply(&mut j, true).await.map_err(|_| STORAGE)?;
            if j.done
                && j.progress.delivered
                && let (Some(execution), Some(token)) = (j.execution, token)
            {
                let receipt = Receipt {
                    scope: j.scope,
                    execution,
                    channel: j.channel,
                    ts: j.progress.first_ts,
                    token,
                };
                if let Some(tx) = &self.slack_receipts {
                    if tx.try_send(receipt).is_err() {
                        crate::log::warning("slack", "Slack receipt queue full");
                    }
                } else {
                    Box::pin(receipt.record(&b, http)).await;
                }
            }
        }
        Ok(stats)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn a_silent_response_does_not_erase_human_steps_child_runs_or_writes() {
        use runbook_engine::{Event, EventEnvelope, ExecutionState};
        use runbook_spec::{compile, parse};
        let spec = parse("apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: work, title: Work}\nspec: {steps: [{id: review, title: Review, actor: human}]}").unwrap();
        let state = ExecutionState::new(
            "exe_00000000000000000000000001".parse().unwrap(),
            std::rc::Rc::new(compile(&spec, &Default::default()).unwrap()),
        );
        let step_run_id: runbook_model::StepRunId =
            "sr_00000000000000000000000001".parse().unwrap();
        for event in [
            Event::StepReady {
                step_id: "review".into(),
                step_run_id: step_run_id.clone(),
                reads: vec![],
            },
            Event::CallStarted {
                step_run_id: step_run_id.clone(),
                child_execution_id: "exe_00000000000000000000000002".parse().unwrap(),
            },
            Event::FunctionSendStarted { step_run_id },
        ] {
            let entry = EventEnvelope {
                execution_id: state.id.clone(),
                seq: 1,
                at_ms: 0,
                actor: runbook_model::ActorRef::System,
                event,
            };
            assert!(did_work(&entry, &state));
        }
    }

    #[test]
    fn distinct_valid_senders_in_first_message_order() {
        let senders = [
            "U2",
            "U2",
            "S1",
            "U> <!here",
            "U",
            "Uabc",
            "W3",
            "U4",
            "U5",
            "U1",
            "U6",
        ]
        .map(String::from);
        assert_eq!(sender_tags(&senders), "<@U2> <@W3> <@U4> <@U5> <@U1>");
    }
    #[test]
    fn only_definite_format_rejections_change_formats() {
        for error in [
            "slack_unreachable",
            "slack_join",
            "slack_invalid_reply",
            "slack_internal_error",
            "slack_500",
            "slack_429:10",
            "slack_ratelimited",
            "slack_not_in_channel",
            "slack_no_permission",
            "slack_invalid_auth",
            "slack_missing_scope",
            "slack_restricted_action_thread_locked",
        ] {
            assert!(!rejected_format(error), "{error}");
        }
        assert!(rejected_format("slack_msg_blocks_too_long"));
        assert!(rejected_format("slack_unknown_block_error"));
    }

    #[test]
    fn limit_notices_never_include_runner_detail() {
        assert_eq!(
            waiting_notice(
                Some("limit:project"),
                Some("project secret: daily budget $9 reached")
            ),
            Some("This request is waiting because the cost limit was reached.")
        );
        assert_eq!(
            waiting_notice(
                Some("limit:org"),
                Some("org secret: concurrency limit 2 reached")
            ),
            Some("This request is waiting because the run limit was reached.")
        );
        assert_eq!(waiting_notice(Some("runner_offline"), None), None);
    }
    #[test]
    fn blank_or_failed_followups_stay_quiet() {
        assert_eq!(
            failure_text(Status::Succeeded, true, false, "https://run").unwrap(),
            "I finished, but there was no answer to post."
        );
        for status in [Status::Succeeded, Status::Failed, Status::Cancelled] {
            assert_eq!(failure_text(status, false, false, "https://run"), None);
            assert!(failure_text(status, true, false, "https://run").is_some());
        }
        assert_eq!(
            failure_text(Status::Succeeded, false, true, "https://run"),
            None
        );
        assert_eq!(
            failure_text(Status::Failed, false, true, "https://run").unwrap(),
            "I couldn't finish that. [Open run](https://run)"
        );
    }
}
