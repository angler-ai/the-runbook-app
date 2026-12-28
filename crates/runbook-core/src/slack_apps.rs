//! Organization Slack apps. Store instances are scoped to one organization.
use crate::{StoreError, webhooks::SealedSecret};
use runbook_model::ProjectId;
pub use runbook_model::slack_apps_api::{SlackAppError, SlackAppRecord};
use serde_json::{Value, json};

pub struct SlackSecrets {
    pub token: SealedSecret,
    pub signing: SealedSecret,
}
pub fn token_context(id: &str) -> String {
    format!("slack_app:{id}:token")
}
pub fn signing_context(id: &str) -> String {
    format!("slack_app:{id}:signing")
}

pub struct Feedback<'a> {
    pub user: &'a str,
    pub channel: &'a str,
    pub execution: runbook_model::ExecutionId,
    pub positive: bool,
}
#[derive(Clone, Copy)]
pub struct SlackAppActor<'a> {
    pub user: &'a runbook_model::UserId,
    pub session: bool,
}

pub trait SlackAppStore {
    fn accept(
        &self,
        app: &SlackAppRecord,
        event: crate::slack_events::Incoming,
    ) -> impl Future<Output = Result<bool, StoreError>>;
    fn interaction(
        &self,
        id: &str,
        vote: Option<Feedback<'_>>,
    ) -> impl Future<Output = Result<bool, StoreError>>;
    fn owns_step(&self, _id: &str, _step: &str) -> impl Future<Output = Result<bool, StoreError>> {
        std::future::ready(Ok(false))
    }
    fn get(&self, id: &str) -> impl Future<Output = Result<Option<SlackAppRecord>, StoreError>>;
    fn by_slug(
        &self,
        slug: &str,
    ) -> impl Future<Output = Result<Option<SlackAppRecord>, StoreError>>;
    fn list(&self) -> impl Future<Output = Result<Vec<SlackAppRecord>, StoreError>>;
    fn save(
        &self,
        actor: SlackAppActor<'_>,
        app: &SlackAppRecord,
        create: bool,
        token: Option<SealedSecret>,
        signing: Option<SealedSecret>,
    ) -> impl Future<Output = Result<SlackAppRecord, StoreError>>;
    /// Nonempty means deletion was refused. Filter these names by current read access.
    fn delete(
        &self,
        actor: SlackAppActor<'_>,
        id: &str,
    ) -> impl Future<Output = Result<Vec<(ProjectId, String)>, StoreError>>;
    fn sealed_secrets(&self, id: &str) -> impl Future<Output = Result<SlackSecrets, StoreError>>;
    fn note_event(&self, id: &str, at_ms: i64) -> impl Future<Output = Result<(), StoreError>>;
    fn note_error(
        &self,
        id: &str,
        error: Option<SlackAppError>,
    ) -> impl Future<Output = Result<(), StoreError>>;
}

pub const SCOPES: &[&str] = &[
    "app_mentions:read",
    "chat:write",
    "im:history",
    "channels:history",
    "groups:history",
    "channels:read",
    "groups:read",
    "users:read",
    "reactions:write",
    "usergroups:read",
];

pub fn slack_manifest(app: &SlackAppRecord, origin: &str) -> Value {
    manifest_for(&app.id, &app.name, app.follow_ups, origin)
}
pub fn manifest_for(id: &str, name: &str, follow_ups: bool, origin: &str) -> Value {
    let base = format!("{}/v1/slack/apps/{id}", origin.trim_end_matches('/'));
    let mut events = vec!["app_mention", "message.im", "agent_session_stopped"];
    if follow_ups {
        events.extend(["message.channels", "message.groups"]);
    }
    json!({
        "display_information": { "name": name },
        "features": {
            "bot_user": { "display_name": name, "always_online": false },
            "agent_view": {
                "agent_description": "Ask a question and get a runbook answer in this thread."
            }
        },
        "oauth_config": { "scopes": { "bot": SCOPES } },
        "settings": {
            "event_subscriptions": {
                "request_url": format!("{base}/events"),
                "bot_events": events
            },
            "interactivity": {
                "is_enabled": true,
                "request_url": format!("{base}/interactions")
            }
        }
    })
}
