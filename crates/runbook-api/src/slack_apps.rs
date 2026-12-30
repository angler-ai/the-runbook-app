//! Organization Slack configuration. Never store a request for replay or
//! pass credentials or Slack's error text into a problem response.
use crate::{
    Request,
    backends::{Backends, new_id},
    problem::Response,
    webhooks::WebhookHost,
};
use runbook_core::{
    StoreError, credentials::authorize_organization, directory::DirectoryStore,
    directory_operations::DirectoryOperations, identity::OrgAction, slack_apps::*,
    webhooks::SecretSealer,
};
use runbook_model::slack_apps_api::*;
use serde_json::{Value, json};

const BASE: &str = "/v1/orgs/{org}/slack-apps";
const ITEM: &str = "/v1/orgs/{org}/slack-apps/{id}";
const MANIFEST: &str = "/v1/orgs/{org}/slack-apps/{id}/manifest";
const TEST: &str = "/v1/orgs/{org}/slack-apps/{id}/test";
const PREVIEW: &str = "/v1/orgs/{org}/slack-apps/manifest";
const PATHS: [&str; 5] = [BASE, PREVIEW, ITEM, MANIFEST, TEST];
pub fn recognizes(path: &str) -> bool {
    PATHS
        .iter()
        .any(|p| crate::directory::match_path(p, path).is_some())
}
type Failure = (u16, &'static str);
const INVALID: Failure = (422, "slack_app.invalid");
const MISSING: Failure = (404, "resource.not_found");
const UNAVAILABLE: Failure = (503, "storage.unavailable");
const SEAL: Failure = (503, "slack_app.sealing_unavailable");
const AUTH: Failure = (422, "slack_app.invalid_token");

fn store_error(e: StoreError) -> Failure {
    match e {
        StoreError::NotFound => MISSING,
        StoreError::InvalidBatch(code) => (409, code),
        _ => UNAVAILABLE,
    }
}
fn name_ok(name: &str) -> bool {
    !name.trim().is_empty() && name.chars().count() <= 35 && !name.chars().any(char::is_control)
}
fn slack_id(id: &str, prefix: char) -> bool {
    id.starts_with(prefix)
        && id.len() > 1
        && id.len() <= 64
        && id
            .bytes()
            .all(|b| b.is_ascii_uppercase() || b.is_ascii_digit())
}

pub(crate) struct Bot {
    pub team: String,
    pub user: String,
    missing_scopes: Vec<String>,
}
pub(crate) async fn verify(b: &impl Backends, token: &str, app_id: &str) -> Result<Bot, Failure> {
    if !token.starts_with("xoxb-") || token.len() > 4096 || token.chars().any(char::is_whitespace) {
        return Err(AUTH);
    }
    let auth = b
        .slack_api(token, "auth.test", &[], None)
        .await
        .map_err(|_| AUTH)?;
    let field = |key: &str, prefix| {
        auth[key]
            .as_str()
            .filter(|v| slack_id(v, prefix))
            .ok_or(AUTH)
    };
    let team = field("team_id", 'T')?.to_owned();
    let user = field("user_id", 'U')?.to_owned();
    let bot = field("bot_id", 'B')?;
    // auth.test gives a bot ID, not an API app ID. Prevent a valid token
    // for another app being attached to this app's signing secret.
    let info = b
        .slack_api(token, "bots.info", &[("bot", bot)], None)
        .await
        .map_err(|_| AUTH)?;
    if info["bot"]["app_id"] != app_id {
        return Err((422, "slack_app.identity_mismatch"));
    }
    let scopes = auth["granted_scopes"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default();
    let missing_scopes = SCOPES
        .iter()
        .filter(|s| !scopes.iter().any(|v| v.as_str() == Some(**s)))
        .map(|s| s.to_string())
        .collect();
    Ok(Bot {
        team,
        user,
        missing_scopes,
    })
}

/// Whether this caller may read the names, slugs and projects of the
/// organization's Slack apps.
pub(crate) fn may_list(
    caller: &runbook_core::credentials::CredentialRecord,
    snapshot: &runbook_core::directory::DirectorySnapshot,
    now: i64,
) -> bool {
    use runbook_core::{
        credentials::{Principal, Scope, authorize_directory_read},
        identity::org_action_allowed,
    };
    let Ok(Principal::Human { user_id }) = authorize_directory_read(caller, snapshot, now) else {
        return false;
    };
    caller.projects.is_none()
        && caller
            .scopes
            .iter()
            .any(|s| matches!(s, Scope::RunbooksRead | Scope::ProjectAdmin))
        && snapshot
            .users
            .get(&user_id)
            .is_some_and(|u| org_action_allowed(u.role, OrgAction::ManageSlackApps))
}

pub async fn handle(b: &impl Backends, r: Request) -> Response {
    dispatch(b, &r)
        .await
        .unwrap_or_else(|(status, code)| Response::error(status, code, &r.request_id))
}
async fn dispatch(b: &impl Backends, r: &Request) -> Result<Response, Failure> {
    let (path, params) = PATHS
        .iter()
        .find_map(|p| crate::directory::match_path(p, &r.path).map(|m| (*p, m)))
        .ok_or(MISSING)?;
    let caller = r
        .credential_record(&b.credentials())
        .await
        .map_err(|e| e.status())?;
    if params["org"] != caller.org_id.as_str() {
        return Err(MISSING);
    }
    let directory = b.directory();
    let snapshot = directory
        .snapshot(&caller.org_id)
        .await
        .map_err(|_| UNAVAILABLE)?;
    let now = directory.current_time_ms().await.map_err(|_| UNAVAILABLE)?;
    // Device logins request runbooks:read by default. Do not grant
    // project administration or expose installation details to that scope.
    if path == BASE && r.method == "GET" && !r.is_browser_session() {
        if !may_list(&caller, &snapshot, now) {
            return Err((403, "auth.forbidden"));
        }
        let apps = b
            .slack_apps(&caller.org_id)
            .list()
            .await
            .map_err(store_error)?;
        let items = apps
            .into_iter()
            .map(|app| SlackAppSummary {
                id: app.id.to_string(),
                name: app.name,
                slug: app.slug,
                projects: app.projects,
                enabled: !app.disabled,
            })
            .collect();
        return Ok(Response::json(
            200,
            json!(SlackAppSummaries { items }),
            &r.request_id,
        ));
    }
    let runbook_core::credentials::Principal::Human { user_id } =
        authorize_organization(&caller, &snapshot, now, OrgAction::ManageSlackApps)
            .map_err(|_| (403, "auth.forbidden"))?
    else {
        return Err((403, "auth.forbidden"));
    };
    if !r.is_browser_session()
        && matches!(
            (r.method.as_str(), path),
            ("POST", BASE | TEST) | ("PUT" | "DELETE", ITEM)
        )
    {
        return Err((403, "auth.browser_session_required"));
    }
    let actor = SlackAppActor {
        user: &user_id,
        session: r.is_session(),
    };
    let store = b.slack_apps(&caller.org_id);
    let reply = |status, body| Ok(Response::json(status, body, &r.request_id));
    let generate = || new_id(b, "sla_", now).map_err(|_| (503, "server.entropy"));
    let old = if let Some(id) = params.get("id") {
        Some(store.get(id).await.map_err(store_error)?.ok_or(MISSING)?)
    } else {
        None
    };
    let host = b.webhook_host();
    match (r.method.as_str(), path, old.as_ref()) {
        ("GET", BASE, _) => reply(
            200,
            json!(SlackAppList {
                items: store.list().await.map_err(store_error)?
            }),
        ),
        ("POST", PREVIEW, _) => {
            let input: SlackManifestRequest =
                serde_json::from_value(r.body.clone()).map_err(|_| INVALID)?;
            if !name_ok(&input.name) {
                return Err(INVALID);
            }
            let id = generate()?;
            // Slack checks request URLs immediately. It has not issued the
            // signing secret yet, so configure callbacks only after saving.
            let mut manifest = manifest_for(&id, &input.name, input.follow_ups, &b.origin());
            manifest.as_object_mut().unwrap().remove("settings");
            reply(200, json!(SlackManifestPreview { id, manifest }))
        }
        ("GET", ITEM, Some(app)) => reply(200, json!(app)),
        ("GET", MANIFEST, Some(app)) => reply(200, slack_manifest(app, &b.origin())),
        ("POST", TEST, Some(app)) => {
            if app.bot_user_id.is_empty() {
                return Err((422, "slack_app.credentials_required"));
            }
            let secrets = store.sealed_secrets(&app.id).await.map_err(store_error)?;
            let token = host
                .sealer()
                .ok_or(SEAL)?
                .open(&token_context(&app.id), &secrets.token)
                .map_err(|_| SEAL)?;
            let bot = verify(b, &token, &app.api_app_id).await?;
            if bot.team != app.team_id || bot.user != app.bot_user_id {
                return Err(AUTH);
            }
            reply(
                200,
                json!(SlackConnectionTest {
                    events_received: app.last_event_at_ms.is_some(),
                    missing_scopes: bot.missing_scopes
                }),
            )
        }
        ("DELETE", ITEM, Some(app)) => {
            let users = store.delete(actor, &app.id).await.map_err(store_error)?;
            if users.is_empty() {
                return reply(204, Value::Null);
            }
            let mut response = Response::error(409, "slack_app.in_use", &r.request_id);
            let names = crate::authoring::readable_runbooks(users, &caller, &snapshot, now);
            if !names.is_empty() {
                response.body["detail"] = json!(format!("Used by {}.", names.join(", ")));
                response.body["runbooks"] = json!(names);
            }
            Ok(response)
        }
        ("POST", BASE, None) | ("PUT", ITEM, Some(_)) => {
            let input: SlackAppRequest =
                serde_json::from_value(r.body.clone()).map_err(|_| INVALID)?;
            if !name_ok(&input.name)
                || !runbook_spec::valid_slack_slug(&input.slug)
                || !slack_id(&input.api_app_id, 'A')
                || input
                    .projects
                    .as_ref()
                    .is_some_and(|ids| ids.iter().any(|id| !snapshot.projects.contains_key(id)))
            {
                return Err(INVALID);
            }
            let id = match (&old, input.id) {
                (Some(a), provided) => {
                    if a.slug != input.slug
                        || a.api_app_id != input.api_app_id
                        || provided.is_some_and(|v| v != a.id)
                    {
                        return Err(INVALID);
                    }
                    a.id.clone()
                }
                (None, None) => generate()?,
                (None, Some(id))
                    if id.len() == 30
                        && id.starts_with("sla_")
                        && id[4..].bytes().all(|c| c.is_ascii_alphanumeric()) =>
                {
                    id
                }
                _ => return Err(INVALID),
            };
            let sealer = host.sealer().ok_or(SEAL)?;
            let token = input.bot_token.filter(|v| !v.is_empty());
            let signing = input.signing_secret.filter(|v| !v.is_empty());
            if old.is_none() && signing.is_none() {
                return Err((422, "slack_app.credentials_required"));
            }
            if signing
                .as_ref()
                .is_some_and(|s| s.len() > 4096 || s.chars().any(char::is_whitespace))
            {
                return Err(INVALID);
            }
            let (team_id, bot_user_id, sealed_token) = if let Some(token) = token {
                let bot = verify(b, &token, &input.api_app_id).await?;
                if old
                    .as_ref()
                    .filter(|a| !a.bot_user_id.is_empty())
                    .is_some_and(|a| a.team_id != bot.team || a.bot_user_id != bot.user)
                {
                    return Err((422, "slack_app.identity_mismatch"));
                }
                (
                    bot.team,
                    bot.user,
                    Some(sealer.seal(&token_context(&id), &token).map_err(|_| SEAL)?),
                )
            } else if let Some(app) = &old {
                (app.team_id.clone(), app.bot_user_id.clone(), None)
            } else {
                (String::new(), String::new(), None)
            };
            let sealed_signing = signing
                .map(|s| sealer.seal(&signing_context(&id), &s))
                .transpose()
                .map_err(|_| SEAL)?;
            let app = SlackAppRecord {
                id,
                org_id: caller.org_id,
                slug: input.slug,
                name: input.name,
                team_id,
                api_app_id: input.api_app_id,
                // An uninstalled app has no verified identity. Keep it
                // disabled for publication and starts, including on older hosts.
                disabled: input.disabled || bot_user_id.is_empty(),
                bot_user_id,
                projects: input.projects,
                redact_contacts: input.redact_contacts.unwrap_or(true),
                follow_ups: input.follow_ups,
                last_event_at_ms: None,
                last_error: None,
            };
            let saved = store
                .save(actor, &app, old.is_none(), sealed_token, sealed_signing)
                .await
                .map_err(store_error)?;
            reply(if old.is_none() { 201 } else { 200 }, json!(saved))
        }
        _ => Err((405, "request.method_not_allowed")),
    }
}
