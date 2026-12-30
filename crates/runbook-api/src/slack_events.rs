//! Public Slack callbacks. Resolve only the owning organization before
//! switching to the ordinary tenant-scoped store. Never log payloads.
use crate::{Request, backends::Backends, problem::Response, webhooks::WebhookHost};
use runbook_core::{slack::verify_signature, slack_apps::*, webhooks::SecretSealer};
use runbook_model::SlackInteractionEnvelope;
pub const EVENTS: &str = "/v1/slack/apps/{id}/events";
pub const INTERACTIONS: &str = "/v1/slack/apps/{id}/interactions";
pub fn recognizes(path: &str) -> bool {
    crate::directory::match_path(INTERACTIONS, path).is_some()
        || crate::directory::match_path(EVENTS, path).is_some()
}

fn signed(envelope: &SlackInteractionEnvelope, secret: &str, now: i64) -> bool {
    matches!((&envelope.timestamp,&envelope.signature),(Some(ts),Some(sig))
        if ts.parse::<i64>().is_ok_and(|t| t.abs_diff(now/1000)<300)
        && verify_signature(secret,ts,&envelope.raw,sig,now/1000))
}

pub async fn handle(b: &impl Backends, r: Request) -> Response {
    match dispatch(b, &r).await {
        Ok(response) => response,
        Err(status) => Response::error(
            status,
            if status == 401 {
                "slack.invalid_signature"
            } else {
                "slack.unavailable"
            },
            &r.request_id,
        ),
    }
}

async fn dispatch(b: &impl Backends, r: &Request) -> Result<Response, u16> {
    if r.method != "POST" {
        return Err(405);
    }
    let events = crate::directory::match_path(EVENTS, &r.path);
    let params = events
        .clone()
        .or_else(|| crate::directory::match_path(INTERACTIONS, &r.path))
        .ok_or(401u16)?;
    let id = &params["id"];
    let now = b.wall_clock_ms();
    let envelope: SlackInteractionEnvelope =
        serde_json::from_value(r.body.clone()).map_err(|_| 401u16)?;
    let org = b.slack_org(id).await.map_err(|_| 503u16)?.ok_or(401u16)?;
    let store = b.slack_apps(&org);
    let app = store
        .get(id)
        .await
        .map_err(|_| 503u16)?
        .filter(|a| !a.disabled || (events.is_some() && a.bot_user_id.is_empty()))
        .ok_or(401u16)?;
    let secrets = store.sealed_secrets(id).await.map_err(|_| 503u16)?;
    let host = b.webhook_host();
    let sealer = host.sealer().ok_or(503u16)?;
    let key = sealer
        .open(&signing_context(id), &secrets.signing)
        .map_err(|_| 503u16)?;
    if !signed(&envelope, &key, now) {
        return Err(401);
    }
    if events.is_some() {
        let payload: serde_json::Value = serde_json::from_str(&envelope.raw).map_err(|_| 401u16)?;
        if payload["type"] == "url_verification" {
            // Slack sends only challenge, type and a legacy verification token here.
            if payload.get("team_id").is_some_and(|t| t != &app.team_id)
                || payload
                    .get("api_app_id")
                    .is_some_and(|a| a != &app.api_app_id)
            {
                return Err(401);
            }
            let challenge = payload["challenge"].as_str().ok_or(401u16)?;
            return Ok(Response::json(
                200,
                serde_json::json!({"challenge":challenge}),
                &r.request_id,
            ));
        }
        if app.disabled
            || app.bot_user_id.is_empty()
            || payload["team_id"] != app.team_id
            || payload["api_app_id"] != app.api_app_id
        {
            return Err(401);
        }
        if payload["type"] == "event_callback"
            && matches!(
                payload["event"]["type"].as_str(),
                Some("link_shared" | "entity_details_requested")
            )
            && let Ok(token) = sealer.open(&token_context(id), &secrets.token)
        {
            b.slack_card(&app, token, &payload["event"]);
        }
        if let Some(event) = runbook_core::slack_events::parse(&app, &payload)
            && store.accept(&app, event).await.map_err(|_| 503u16)?
        {
            b.wake_slack();
        }
        return Ok(Response::json(200, serde_json::Value::Null, &r.request_id));
    }
    if app.bot_user_id.is_empty() {
        return Err(401);
    }
    let payload = crate::slack_app::parse(&envelope).ok_or(401u16)?;
    if payload["team"]["id"] != app.team_id || payload["api_app_id"] != app.api_app_id {
        return Err(401);
    }
    let action = &payload["actions"][0];
    let name = action["action_id"].as_str().unwrap_or_default();
    let feedback = matches!(name, "runbook.slack.up" | "runbook.slack.down");
    if payload["type"] == "block_actions" {
        let vote = if feedback {
            if payload["user"]["team_id"] != app.team_id {
                return Err(401);
            }
            Some(Feedback {
                user: payload["user"]["id"]
                    .as_str()
                    .filter(|s| {
                        !s.is_empty()
                            && s.len() <= 64
                            && s.bytes().all(|b| b.is_ascii_alphanumeric())
                    })
                    .ok_or(401u16)?,
                channel: payload["channel"]["id"].as_str().ok_or(401u16)?,
                execution: action["value"]
                    .as_str()
                    .and_then(|s| s.parse().ok())
                    .ok_or(401u16)?,
                positive: name == "runbook.slack.up",
            })
        } else {
            None
        };
        if !store.interaction(id, vote).await.map_err(|_| 503u16)? {
            return Err(401);
        }
    }
    let token = if name.starts_with("runbook.slack.decide.") {
        let button = action["value"]
            .as_str()
            .and_then(|s| serde_json::from_str::<runbook_core::slack::DecisionButton>(s).ok())
            .ok_or(401u16)?;
        if button.org != org.as_str()
            || !store.owns_step(id, &button.sr).await.map_err(|_| 503u16)?
        {
            return Err(401);
        }
        sealer
            .open(&token_context(id), &secrets.token)
            .map_err(|_| 503u16)?
    } else if name.starts_with("runbook.decide.") {
        // Never let a tenant-provided key attest to a server-wide vote.
        let server = b.slack_app().ok_or(401u16)?;
        if !signed(&envelope, &server.signing_secret, now) {
            return Err(401);
        }
        let identity = crate::slack_apps::verify(b, &server.bot_token, &app.api_app_id)
            .await
            .map_err(|_| 401u16)?;
        if identity.team != app.team_id || identity.user != app.bot_user_id {
            return Err(401);
        }
        server.bot_token
    } else {
        return Ok(Response::json(200, serde_json::Value::Null, &r.request_id));
    };
    Ok(crate::slack_app::handle_verified(b, r, &token, &payload, now).await)
}
