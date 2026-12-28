//! Public Slack settings. Secret input deliberately has no Debug or Serialize.
use crate::{OrganizationId, ProjectId};
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SlackAppError {
    TokenRevoked,
    ChannelNotFound,
    NotInChannel,
    MissingScope,
    DeliveryFailed,
    InvalidAuth,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct SlackAppRecord {
    pub id: String,
    pub org_id: OrganizationId,
    pub slug: String,
    pub name: String,
    pub team_id: String,
    pub api_app_id: String,
    pub bot_user_id: String,
    pub projects: Option<Vec<ProjectId>>,
    pub redact_contacts: bool,
    pub follow_ups: bool,
    pub disabled: bool,
    pub last_event_at_ms: Option<i64>,
    pub last_error: Option<SlackAppError>,
}

#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SlackAppRequest {
    pub id: Option<String>,
    pub slug: String,
    pub name: String,
    pub api_app_id: String,
    pub projects: Option<Vec<ProjectId>>,
    pub redact_contacts: Option<bool>,
    #[serde(default)]
    pub follow_ups: bool,
    #[serde(default)]
    pub disabled: bool,
    #[schemars(extend("writeOnly"=true))]
    pub bot_token: Option<String>,
    #[schemars(extend("writeOnly"=true))]
    pub signing_secret: Option<String>,
}
#[derive(Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SlackManifestRequest {
    pub name: String,
    pub follow_ups: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct SlackManifestPreview {
    pub id: String,
    pub manifest: serde_json::Value,
}
#[derive(Serialize, JsonSchema)]
pub struct SlackAppList {
    pub items: Vec<SlackAppRecord>,
}
#[derive(Serialize, JsonSchema)]
pub struct SlackConnectionTest {
    pub events_received: bool,
    pub missing_scopes: Vec<String>,
}

#[derive(Serialize, JsonSchema)]
pub struct SlackAppSummary {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub projects: Option<Vec<ProjectId>>,
    pub enabled: bool,
}
#[derive(Serialize, JsonSchema)]
pub struct SlackAppSummaries {
    pub items: Vec<SlackAppSummary>,
}
