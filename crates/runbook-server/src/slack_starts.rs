//! Native Slack start pass. The callback never waits for Slack Web API calls.
use crate::{Error, backends::PostgresBackends, drain::Drainer};
use runbook_api::{
    backends::Backends,
    executions::{ExecutionBackend, StartIdentity, StartInvocation},
};
use runbook_core::{
    actor::{ActorPrincipal, begin_actor},
    directory_operations::DirectoryOperations,
    slack::SlackTransport,
    slack_apps::*,
    triggers::{published_triggers, start_key},
    webhooks::SecretSealer,
};
use runbook_engine::SlackMessage;
use runbook_model::{ActorRef, Data, StartRequest, VersionSelector};
use runbook_spec::ir::SlackOn;
use runbook_store_postgres::{PostgresExecutionStore, slack_events::Job};
use serde_json::json;
use std::{
    collections::{HashMap, VecDeque},
    sync::Arc,
    time::{Duration, Instant},
};
pub(crate) static WAKE: tokio::sync::Notify = tokio::sync::Notify::const_new();
const DENIED: &str = "I can only help authorized members in channels without guests or external members. Try a direct message.";
const REMOVED: &str = "This Slack trigger is no longer available.";
const FAILED: &str = "I couldn't start this request.";
const TEXT_ONLY: &str = "I can only read text.";
const UNAVAILABLE: Error = Error("slack.storage_unavailable");

// Serialize refreshes for the same app without blocking unrelated workspaces.
#[derive(Default)]
pub struct AccessCache {
    apps: tokio::sync::Mutex<HashMap<String, Arc<tokio::sync::Mutex<Access>>>>,
}
impl AccessCache {
    pub(crate) async fn for_app(
        &self,
        app: &SlackAppRecord,
    ) -> tokio::sync::OwnedMutexGuard<Access> {
        let key = format!("{}:{}", app.org_id, app.id);
        let access = self.apps.lock().await.entry(key).or_default().clone();
        access.lock_owned().await
    }
}

#[derive(Default)]
pub struct Access {
    checked: HashMap<(String, String), Instant>,
    workspace: Option<(String, Instant, HashMap<String, Member>)>,
}
#[derive(Clone)]
enum Member {
    Human(String),
    Bot,
    Restricted,
}
type Lookup<T> = Result<T, u64>;
fn retry(error: String) -> u64 {
    error
        .strip_prefix("slack_429:")
        .and_then(|s| s.parse().ok())
        .unwrap_or(0)
}
fn member(u: &serde_json::Value, team: &str) -> Lookup<Member> {
    if u["team_id"].as_str().ok_or(0u64)? != team
        || u["deleted"] == true
        || u["is_stranger"] == true
        || u["is_restricted"] == true
        || u["is_ultra_restricted"] == true
    {
        return Ok(Member::Restricted);
    }
    if u["deleted"] != false || u["is_restricted"] != false || u["is_ultra_restricted"] != false {
        return Err(0);
    }
    Ok(if u["is_bot"].as_bool().ok_or(0u64)? {
        Member::Bot
    } else {
        let name = [
            &u["profile"]["display_name"],
            &u["profile"]["real_name"],
            &u["real_name"],
            &u["id"],
        ]
        .into_iter()
        .filter_map(|s| s.as_str())
        .map(|s| {
            s.chars()
                .filter(|c| !c.is_control())
                .take(80)
                .collect::<String>()
        })
        .find(|s| !s.trim().is_empty())
        .unwrap_or_default();
        Member::Human(name.trim().to_owned())
    })
}
fn next_cursor(page: &serde_json::Value) -> Lookup<String> {
    let next = &page["response_metadata"]["next_cursor"];
    let cursor = if next.is_null() {
        ""
    } else {
        next.as_str().ok_or(0u64)?
    };
    if cursor.is_empty() && page["has_more"] == true {
        return Err(0);
    }
    Ok(cursor.to_owned())
}
impl Access {
    fn recent(&self, team: &str, key: &str) -> bool {
        self.checked
            .get(&(team.into(), key.into()))
            .is_some_and(|t| t.elapsed() < Duration::from_secs(300))
    }
    fn remember(&mut self, team: &str, key: String) {
        if self.checked.len() >= 8192 {
            self.checked.clear()
        }
        self.checked.insert((team.into(), key), Instant::now());
    }
    async fn refresh(&mut self, http: &impl SlackTransport, token: &str, team: &str) -> Lookup<()> {
        if self
            .workspace
            .as_ref()
            .is_some_and(|(id, at, _)| id == team && at.elapsed() < Duration::from_secs(300))
        {
            return Ok(());
        }
        let mut users = HashMap::new();
        let mut cursor = String::new();
        for _ in 0..250 {
            let mut q = vec![("limit", "200")];
            if !cursor.is_empty() {
                q.push(("cursor", &cursor))
            }
            let page = http
                .slack_api(token, "users.list", &q, None)
                .await
                .map_err(retry)?;
            for u in page["members"].as_array().ok_or(0u64)? {
                if users.len() >= 50000 {
                    return Err(0);
                }
                // Incomplete entries get an individual lookup if needed.
                if let (Some(id), Ok(flags)) = (u["id"].as_str(), member(u, team)) {
                    users.insert(id.to_owned(), flags);
                }
            }
            cursor = next_cursor(&page)?;
            if cursor.is_empty() {
                self.checked.clear();
                self.workspace = Some((team.into(), Instant::now(), users));
                return Ok(());
            }
        }
        Err(0)
    }
    async fn member(
        &mut self,
        http: &impl SlackTransport,
        token: &str,
        team: &str,
        user: &str,
        allow_bot: bool,
    ) -> Lookup<bool> {
        let (_, _, users) = self.workspace.as_mut().ok_or(0u64)?;
        let flags = if let Some(flags) = users.get(user) {
            flags.clone()
        } else {
            let data = http
                .slack_api(token, "users.info", &[("user", user)], None)
                .await
                .map_err(retry)?;
            let u = &data["user"];
            if u["id"] != user {
                return Err(0);
            }
            let flags = member(u, team)?;
            if users.len() < 50000 {
                users.insert(user.to_owned(), flags.clone());
            }
            flags
        };
        Ok(match flags {
            Member::Human(_) => true,
            Member::Bot => allow_bot,
            Member::Restricted => false,
        })
    }
    pub(crate) async fn permits_card(
        &mut self,
        http: &impl SlackTransport,
        token: &str,
        team: &str,
        user: &str,
        channel: &str,
    ) -> Lookup<bool> {
        self.refresh(http, token, team).await?;
        Ok(self.member(http, token, team, user, false).await?
            && self.channel(http, token, team, channel, true).await?)
    }
    async fn channel(
        &mut self,
        http: &impl SlackTransport,
        token: &str,
        team: &str,
        id: &str,
        require_membership: bool,
    ) -> Lookup<bool> {
        let key = format!("channel:{id}");
        let recent = self.recent(team, &key);
        // A start never proves that this app is still a channel member.
        if recent && !require_membership {
            return Ok(true);
        }
        let info = http
            .slack_api(token, "conversations.info", &[("channel", id)], None)
            .await
            .map_err(retry)?;
        let c = &info["channel"];
        if c["id"] != id {
            return Err(0);
        }
        if (require_membership && c["is_member"] != true)
            || c["is_ext_shared"] == true
            || c["is_shared"] == true
            || c["is_org_shared"] == true
            || c["is_pending_ext_shared"] == true
        {
            return Ok(false);
        }
        if c["is_ext_shared"] != false || c["is_shared"] != false {
            return Err(0);
        }
        if recent {
            return Ok(true);
        }
        let mut cursor = String::new();
        for _ in 0..250 {
            let mut q = vec![("channel", id), ("limit", "200")];
            if !cursor.is_empty() {
                q.push(("cursor", &cursor))
            }
            let page = http
                .slack_api(token, "conversations.members", &q, None)
                .await
                .map_err(retry)?;
            for id in page["members"]
                .as_array()
                .filter(|v| !v.is_empty())
                .ok_or(0u64)?
            {
                if !self
                    .member(http, token, team, id.as_str().ok_or(0u64)?, true)
                    .await?
                {
                    return Ok(false);
                }
            }
            cursor = next_cursor(&page)?;
            if cursor.is_empty() {
                self.remember(team, key);
                return Ok(true);
            }
        }
        Err(0)
    }
    pub async fn permits(
        &mut self,
        http: &impl SlackTransport,
        token: &str,
        team: &str,
        m: &SlackMessage,
        groups: &[String],
    ) -> Lookup<bool> {
        self.refresh(http, token, team).await?;
        if !self.member(http, token, team, &m.user, false).await?
            || (m.channel_kind != "im"
                && !self.channel(http, token, team, &m.channel, false).await?)
        {
            return Ok(false);
        }
        if groups.is_empty() {
            return Ok(true);
        }
        for group in groups {
            let key = format!("group:{group}:{}", m.user);
            if self.recent(team, &key) {
                return Ok(true);
            }
            let data = http
                .slack_api(
                    token,
                    "usergroups.users.list",
                    &[("usergroup", group)],
                    None,
                )
                .await
                .map_err(retry)?;
            let users = data["users"].as_array().ok_or(0u64)?;
            if users.iter().any(|id| id == &m.user) {
                self.remember(team, key);
                return Ok(true);
            }
        }
        Ok(false)
    }
}
enum Refusal {
    Temporary(u64),
    Final(&'static str),
}
impl From<&'static str> for Refusal {
    fn from(s: &'static str) -> Self {
        Self::Final(s)
    }
}
impl From<u64> for Refusal {
    fn from(s: u64) -> Self {
        Self::Temporary(s)
    }
}
pub async fn conversation(
    http: &impl SlackTransport,
    token: &str,
    bot: &str,
    m: &SlackMessage,
) -> Lookup<String> {
    history(http, token, bot, m, &[]).await
}
async fn history(
    http: &impl SlackTransport,
    token: &str,
    bot: &str,
    m: &SlackMessage,
    omit: &[String],
) -> Lookup<String> {
    if m.thread_ts == m.ts {
        return Ok(String::new());
    }
    let mut lines = VecDeque::new();
    let mut cursor = String::new();
    for _ in 0..1000 {
        let mut query = vec![
            ("channel", m.channel.as_str()),
            ("ts", m.thread_ts.as_str()),
            ("limit", "100"),
        ];
        if !cursor.is_empty() {
            query.push(("cursor", &cursor))
        }
        let page = http
            .slack_api(token, "conversations.replies", &query, None)
            .await
            .map_err(retry)?;
        for msg in page["messages"].as_array().ok_or(0u64)? {
            let Some(ts) = msg["ts"].as_str() else {
                continue;
            };
            if ts == m.ts || omit.iter().any(|x| x == ts) || msg["subtype"] == "message_deleted" {
                continue;
            }
            // Later replies from the app answer earlier questions. What people
            // posted after this question is not part of it.
            if msg["user"] != bot && ts.parse::<f64>().ok() > m.ts.parse::<f64>().ok() {
                continue;
            }
            let Some(text) = msg["text"].as_str().filter(|t| !t.is_empty()) else {
                continue;
            };
            let actor = if msg["user"] == bot {
                "assistant"
            } else {
                "person"
            };
            let prefix = format!("{actor}: ");
            let end = text.floor_char_boundary((32768 - prefix.len()).min(text.len()));
            lines.push_back(prefix + &text[..end].replace(['\r', '\n'], " "));
            if lines.len() > 20 {
                lines.pop_front();
            }
        }
        cursor = page["response_metadata"]["next_cursor"]
            .as_str()
            .unwrap_or_default()
            .to_owned();
        if cursor.is_empty() {
            if page["has_more"] == true {
                return Err(0);
            }
            while lines.iter().map(String::len).sum::<usize>() + lines.len().saturating_sub(1)
                > 32768
            {
                lines.pop_front();
            }
            return Ok(lines.make_contiguous().join("\n"));
        }
    }
    Err(0)
}

#[derive(Default, Debug)]
pub struct SlackStats {
    pub delivered: usize,
    pub started: usize,
    pub dropped: usize,
    pub cancelled: usize,
}

impl Drainer {
    pub async fn slack_pass(&mut self) -> Result<SlackStats, Error> {
        Box::pin(self.slack_pass_with(&crate::slack_http::SlackHttp)).await
    }
    pub async fn slack_pass_with(
        &mut self,
        http: &impl SlackTransport,
    ) -> Result<SlackStats, Error> {
        let mut stats = SlackStats::default();
        let b = PostgresBackends::new(&self.config, Arc::new(tokio::sync::Semaphore::new(1)), None);
        let queue = runbook_api::backends::org_store(
            &b,
            &"org_00000000000000000000000000"
                .parse()
                .map_err(|_| UNAVAILABLE)?,
        );
        if self
            .last_slack_purge
            .is_none_or(|time| time.elapsed() >= Duration::from_secs(3600))
            && queue.purge_slack().await.map_err(|_| UNAVAILABLE)?
        {
            self.last_slack_purge = Some(Instant::now());
        }
        let Some(sealer) = &self.sealer else {
            return Ok(stats);
        };
        for _ in 0..self.settings.batch {
            let now = queue.backend_time_ms().await.map_err(|_| UNAVAILABLE)?;
            let claim = crate::bootstrap::id("exe_", now)?
                .parse()
                .map_err(|_| UNAVAILABLE)?;
            let Some(mut job) = queue.claim_slack(claim).await.map_err(|_| UNAVAILABLE)? else {
                break;
            };
            let store = b.execution(job.scope.clone());
            let app = store.get(&job.app_id).await.map_err(|_| UNAVAILABLE)?;
            let Some(app) = app.filter(|a| {
                !a.disabled
                    && a.projects
                        .as_ref()
                        .is_none_or(|p| p.contains(&job.scope.project_id))
            }) else {
                queue
                    .drop_slack(&job.claim)
                    .await
                    .map_err(|_| UNAVAILABLE)?;
                stats.dropped += 1;
                continue;
            };
            let sealed = store
                .sealed_secrets(&app.id)
                .await
                .map_err(|_| UNAVAILABLE)?;
            let Ok(token) = sealer.open(&token_context(&app.id), &sealed.token) else {
                store
                    .note_error(&app.id, Some(SlackAppError::InvalidAuth))
                    .await
                    .map_err(|_| UNAVAILABLE)?;
                crate::log::warning("slack", &format!("{} invalid_auth", app.id));
                if queue
                    .drop_slack(&job.claim)
                    .await
                    .map_err(|_| UNAVAILABLE)?
                {
                    stats.dropped += 1;
                }
                continue;
            };
            let result = tokio::time::timeout(
                Duration::from_millis(job.remaining_ms),
                Box::pin(start(&b, http, &app, &token, &store, &mut job)),
            )
            .await
            .unwrap_or(Err(Refusal::Temporary(0)));
            let result = match result {
                Err(Refusal::Temporary(delay)) => {
                    if queue
                        .retry_slack(&job.claim, delay)
                        .await
                        .map_err(|_| UNAVAILABLE)?
                    {
                        continue;
                    }
                    Err("Slack didn't respond in time. Please try again.")
                }
                Err(Refusal::Final(reason)) => Err(reason),
                Ok(()) => Ok(()),
            };
            if result.is_ok() && job.stop.is_none() {
                stats.started += 1;
                continue;
            }
            if !queue
                .drop_slack(&job.claim)
                .await
                .map_err(|_| UNAVAILABLE)?
            {
                continue;
            }
            match result {
                Ok(()) => stats.cancelled += 1,
                Err(reason) => {
                    stats.dropped += 1;
                    if let Some(m) = job.messages.last()
                        && (m.mentioned || m.channel_kind == "im")
                    {
                        let body = json!({"channel":m.channel,"thread_ts":m.thread_ts,"user":m.user,"text":reason});
                        let _ = http
                            .slack_api(&token, "chat.postEphemeral", &[], Some(&body))
                            .await;
                    }
                }
            }
        }
        Ok(stats)
    }
}
async fn start(
    b: &PostgresBackends,
    http: &impl SlackTransport,
    a: &SlackAppRecord,
    token: &str,
    store: &PostgresExecutionStore,
    job: &mut Job,
) -> Result<(), Refusal> {
    let (version, triggers) = published_triggers(store, &job.scope, &job.runbook)
        .await
        .map_err(|_| FAILED)?
        .ok_or(REMOVED)?;
    let m = job.messages.last().ok_or(FAILED)?;
    let event = if m.channel_kind == "im" {
        SlackOn::DirectMessage
    } else {
        SlackOn::Mention
    };
    let trigger = triggers
        .slack
        .iter()
        .find(|t| {
            t.app == a.slug
                && t.on.contains(&event)
                && t.channels.as_ref().is_none_or(|v| v.contains(&m.channel))
        })
        .ok_or(REMOVED)?;
    if job.stop.is_none() && !trigger.follow_ups && event == SlackOn::Mention {
        if !m.mentioned {
            return Err(REMOVED.into());
        }
        job.messages.drain(..job.messages.len() - 1);
    }
    let m = job.messages.last().ok_or(FAILED)?;
    let mut access = b.slack_access.for_app(a).await;
    for message in &job.messages {
        if !access
            .permits(http, token, &a.team_id, message, &trigger.user_groups)
            .await?
        {
            return Err(DENIED.into());
        }
    }
    let mut names = vec![];
    for message in &job.messages {
        let name = match access
            .workspace
            .as_ref()
            .and_then(|(_, _, users)| users.get(&message.user))
        {
            Some(Member::Human(name)) => name,
            _ => &message.user,
        };
        if !names.contains(name) {
            names.push(name.clone());
        }
    }
    drop(access);
    if let Some(id) = &job.stop {
        let work = Box::pin(begin_actor(store, &b.directory(), job.scope.clone(), id))
            .await
            .map_err(|_| FAILED)?;
        let principal = ActorPrincipal {
            actor: ActorRef::System,
            principal: format!("slack:{}", trigger.id),
            credential_ref: a.id.clone(),
        };
        return Box::pin(runbook_core::control::cancel(store, work, &principal, None))
            .await
            .map_err(|_| FAILED.into());
    }
    if m.text.is_empty() {
        return Err(TEXT_ONLY.into());
    }
    let combined = job
        .messages
        .iter()
        .map(|m| m.text.as_str())
        .collect::<Vec<_>>()
        .join("\n");
    let omit: Vec<_> = job.messages.iter().map(|m| m.ts.clone()).collect();
    let m = job.messages.last_mut().ok_or(FAILED)?;
    m.text = combined;
    m.user_name = names.join(", ");
    let (conversation, slack_question_url) = tokio::join!(
        history(http, token, &a.bot_user_id, m, &omit),
        crate::slack_http::permalink(http, token, &m.channel, &omit[0])
    );
    m.conversation = conversation?;
    m.link = slack_question_url.clone().unwrap_or_default();
    let inputs = runbook_engine::slack_start(trigger, m, job.received).map_err(|_| FAILED)?;
    let occasion = format!("{}:{}:{}", a.team_id, m.channel, m.ts);
    let key = start_key("slack", &job.runbook, &trigger.id, &occasion);
    let request_hash = ring::digest::digest(&ring::digest::SHA256, key.as_bytes())
        .as_ref()
        .try_into()
        .map_err(|_| FAILED)?;
    let project_vars = b
        .directory()
        .project_variables(&job.scope.org_id, &job.scope.project_id)
        .await
        .map_err(|_| FAILED)?
        .variables
        .values;
    let invocation = StartInvocation {
        schedule_tick_ms: Some(job.received),
        webhook_sponsor: None,
        execution_id: job.claim.clone(),
        url: format!("{}/v1/executions/{}", b.origin(), job.claim),
        request: StartRequest {
            runbook: job.runbook.to_string(),
            version: Some(VersionSelector::Number(version.number)),
            inputs,
            fields: Data::new(),
            title: Some("Slack request".into()),
            tags: vec![],
        },
        identity: StartIdentity {
            request_hash,
            key,
            principal: format!("slack:{}", trigger.id),
        },
        project_vars,
    };
    Box::pin(b.executions().start(&job.scope, invocation))
        .await
        .map_err(|e| match e.code {
            "slack.rate_limit" => "You reached the hourly question limit. Please try again later.",
            "schedule.paused" => "This Slack trigger is paused.",
            "runbook.archived" | "slack.stale" => REMOVED,
            runbook_core::quotas::MONTHLY_CODE | runbook_core::concurrency::CONFLICT_CODE => {
                "The run limit has been reached. Please try again later."
            }
            _ => FAILED,
        })?;
    crate::slack_http::Permalink::Question
        .save(store, &job.claim, slack_question_url)
        .await;
    let _ = Box::pin(runbook_api::triggers::attempt(
        b,
        &job.scope,
        &job.runbook,
        &format!("slack:{}", trigger.id),
        Ok(&job.claim),
        None,
        None,
    ))
    .await;
    Ok(())
}
