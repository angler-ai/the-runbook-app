//! SLACK1 stage 2 (2026-11-17): `POST /v1/slack/interactions`, where Slack
//! sends button clicks from approval messages.
//!
//! 1. The request must carry a valid Slack signature over its exact body,
//!    made with this server's signing secret, at most five minutes old.
//! 2. The clicker must belong to the bot token's own workspace (`auth.test`'s
//!    `team_id`, and not `is_stranger`), and is matched to a Runbook user by
//!    email (`users.info`, scope `users:read.email`), who must be an active
//!    member of the organization the message came from.
//! 3. The organization's Slack setting must allow the decision:
//!    `none` refuses every one; `non_destructive` (the default) refuses an
//!    approval that leads to a destructive step; `all` allows it unless the
//!    person would have to verify MFA to decide it in the app (the
//!    organization requires MFA of their role, or they enrolled a factor).
//!    A refusal links to the run.
//! 4. The vote is cast through the ordinary decision route, with a
//!    one-minute token of that person's own (revoked right after), so
//!    every eligibility rule applies exactly as in the app. The vote
//!    records that it was cast in Slack.
//! 5. The person gets an ephemeral reply saying what happened.
use crate::{Credential, Request, actors::ActorBackend, backends::Backends, problem::Response};
use runbook_core::{
    credentials::*,
    directory::{DirectoryStore, SlackDecisions},
    slack::{DECIDE_ACTION, DecisionButton, verify_signature},
};
use runbook_model::{
    ExecutionId, OrganizationId, SLACK_INTERACTIONS, SlackInteractionEnvelope, TokenId, UserId,
    VoteAuthMethod,
};
use serde_json::{Value, json};

pub fn recognizes(path: &str) -> bool {
    path == SLACK_INTERACTIONS
}

pub async fn handle<B: Backends>(backends: &B, r: Request) -> Response {
    if r.method != "POST" {
        return Response::error(405, "request.method_not_allowed", &r.request_id);
    }
    let Some(app) = backends.slack_app() else {
        return Response::error(404, "resource.not_found", &r.request_id);
    };
    let Ok(envelope) = serde_json::from_value::<SlackInteractionEnvelope>(r.body.clone()) else {
        return Response::error(400, "slack.invalid_request", &r.request_id);
    };
    let now_ms = backends.wall_clock_ms();
    let signed = match (&envelope.timestamp, &envelope.signature) {
        (Some(ts), Some(sig)) => {
            verify_signature(&app.signing_secret, ts, &envelope.raw, sig, now_ms / 1000)
        }
        _ => false,
    };
    if !signed {
        return Response::error(401, "slack.invalid_signature", &r.request_id);
    }
    let payload = parse(&envelope);
    let Some(payload) = payload else {
        return Response::error(400, "slack.invalid_request", &r.request_id);
    };
    if payload["actions"][0]["action_id"]
        .as_str()
        .is_some_and(|s| s.starts_with("runbook.slack."))
    {
        return Response::json(200, Value::Null, &r.request_id);
    }
    handle_verified(backends, &r, &app.bot_token, &payload, now_ms).await
}
pub(crate) fn parse(envelope: &SlackInteractionEnvelope) -> Option<Value> {
    serde_urlencoded::from_str::<Vec<(String, String)>>(&envelope.raw)
        .ok()
        .and_then(|fields| {
            fields
                .into_iter()
                .find(|(k, _)| k == "payload")
                .and_then(|(_, v)| serde_json::from_str(&v).ok())
        })
}
pub(crate) async fn handle_verified(
    backends: &impl Backends,
    r: &Request,
    token: &str,
    payload: &Value,
    now_ms: i64,
) -> Response {
    // Only our buttons; anything else is acknowledged and ignored.
    let action = &payload["actions"][0];
    let is_decision = payload["type"] == "block_actions"
        && action["action_id"].as_str().is_some_and(|id| {
            id.starts_with(DECIDE_ACTION) || id.starts_with("runbook.slack.decide.")
        });
    if !is_decision {
        return Response::json(200, Value::Null, &r.request_id);
    }
    let text = match decide(backends, token, payload, action, r, now_ms).await {
        Ok(text) | Err(text) => text,
    };
    if let Some(url) = payload["response_url"]
        .as_str()
        .filter(|u| u.starts_with("https://hooks.slack.com/"))
    {
        let _ = backends
            .slack_respond(
                url,
                &json!({"response_type": "ephemeral", "replace_original": false, "text": text}),
            )
            .await;
    }
    Response::json(200, Value::Null, &r.request_id)
}

/// Cast the clicked vote as the matching Runbook user. Both arms are the
/// sentence the person sees.
async fn decide<B: Backends>(
    backends: &B,
    token: &str,
    payload: &Value,
    action: &Value,
    r: &Request,
    now_ms: i64,
) -> Result<String, String> {
    let button: DecisionButton = action["value"]
        .as_str()
        .and_then(|v| serde_json::from_str(v).ok())
        .ok_or("This button is not one The Runbook sent.")?;
    let org: OrganizationId = button
        .org
        .parse()
        .map_err(|_| "This button is not one The Runbook sent.")?;
    let slack_user = payload["user"]["id"]
        .as_str()
        .ok_or("Slack did not say who clicked.")?;
    // Only clicks from the workspace the bot token belongs to: a shared
    // channel (Slack Connect) carries the message into other workspaces.
    const OTHER_WORKSPACE: &str =
        "This Slack workspace is not the one The Runbook is connected to.";
    let own_team = backends
        .slack_api(token, "auth.test", &[], None)
        .await
        .map_err(|_| "Could not reach Slack. Try again, or decide in The Runbook.")?;
    let own_team = own_team["team_id"]
        .as_str()
        .filter(|t| !t.is_empty())
        .ok_or("Could not reach Slack. Try again, or decide in The Runbook.")?;
    if payload["user"]["team_id"].as_str() != Some(own_team) {
        return Err(OTHER_WORKSPACE.into());
    }
    let info = backends
        .slack_api(token, "users.info", &[("user", slack_user)], None)
        .await
        .map_err(|_| "Could not look you up in Slack. Try again, or decide in The Runbook.")?;
    if info["user"]["is_stranger"].as_bool().unwrap_or(false) {
        return Err(OTHER_WORKSPACE.into());
    }
    let email = info["user"]["profile"]["email"]
        .as_str()
        .filter(|e| !e.is_empty())
        .ok_or(
            "Slack did not share your email (the app needs users:read.email). Decide in The Runbook.",
        )?;
    let directory = backends.directory();
    let user: UserId = directory
        .user_by_verified_email(email)
        .await
        .map_err(|_| "The Runbook is unavailable. Try again.")?
        .ok_or("No Runbook account signs in with your Slack email. Decide in The Runbook.")?
        .id;
    let snapshot = directory
        .snapshot(&org)
        .await
        .map_err(|_| "The Runbook is unavailable. Try again.")?;
    let Some(role) = snapshot
        .users
        .get(&user)
        .filter(|u| u.active)
        .map(|u| u.role)
    else {
        return Err("Your Runbook account is not an active member of this organization.".into());
    };

    let step = button
        .sr
        .parse()
        .map_err(|_| "This button is not one The Runbook sent.")?;
    let actor = crate::actor_store::StoreActorBackend {
        backends: backends.clone(),
    };
    const UNAVAILABLE: &str = "The Runbook is unavailable. Decide in the app.";
    let open_run =
        |execution: &ExecutionId| format!("<{}/x/{execution}|Open the run>", backends.origin());
    let setting = snapshot.security.slack_decisions;
    if setting == SlackDecisions::None {
        let link = actor
            .step_run_execution(&org, &step)
            .await
            .map_err(|_| UNAVAILABLE)?
            .map(|(execution, _)| format!(" {}.", open_run(&execution)))
            .unwrap_or_default();
        return Err(format!(
            "Your organization decides approvals in The Runbook, not in Slack.{link}"
        ));
    }
    if let Some(execution) = actor
        .destructive_approval(&org, &step)
        .await
        .map_err(|_| UNAVAILABLE)?
    {
        // In the app this decision needs a fresh MFA check when the
        // organization requires MFA of the person's role or they enrolled
        // a factor; Slack can't give one. Unknown enrollment counts as
        // enrolled.
        let needs_verification = setting != SlackDecisions::All
            || snapshot.security.require_mfa.applies_to(role)
            || mfa_enrolled(backends, &user).await != Some(false);
        if needs_verification {
            return Err(format!(
                "This approval requires verification in The Runbook. {}.",
                open_run(&execution),
            ));
        }
    }

    // A one-minute token of the person's own, used for this one call.
    let mut random = [0u8; 32];
    let mut id_random = [0u8; 10];
    if backends.fill_random(&mut random).is_err() || backends.fill_random(&mut id_random).is_err() {
        return Err("The Runbook is unavailable. Try again.".into());
    }
    let token_id: TokenId = crate::backends::encode_id("tok_", now_ms, id_random)
        .and_then(|id| id.parse().ok())
        .ok_or("The Runbook is unavailable. Try again.")?;
    let secret = encode_secret(TokenKind::Personal, random);
    let credentials = backends.credentials();
    credentials
        .insert(CredentialRecord {
            id: token_id.clone(),
            kind: TokenKind::Personal,
            hash: secret_hash(&secret),
            principal: CredentialPrincipal::User {
                user_id: user,
                actor: ActorKind::Human,
            },
            org_id: org.clone(),
            scopes: [Scope::ExecutionsRead, Scope::ExecutionsAct].into(),
            projects: None,
            expires_at: Some(now_ms + 60_000),
            revoked_at: None,
            last_used_at: None,
        })
        .await
        .map_err(|_| "The Runbook is unavailable. Try again.")?;
    let action_ts = action["action_ts"].as_str().unwrap_or_default();
    let vote = Request {
        method: "POST".into(),
        path: format!("/v1/step-runs/{}/decisions", button.sr),
        query: Default::default(),
        body: json!({"option": button.option, "comment": "Decided in Slack"}),
        credential: Some(Credential::Bearer(secret)),
        idempotency_key: Some(format!("slack:{slack_user}:{action_ts}:{}", button.sr)),
        if_match: None,
        client_ip: None,
        request_id: r.request_id.clone(),
        new_id: r.new_id.clone(),
    };
    let answer = crate::actors::ActorService {
        v07_formats: false,
        directory: backends.directory(),
        credentials: backends.credentials(),
        backend: crate::actor_store::StoreActorBackend {
            backends: backends.clone(),
        },
        evidence_schemes: vec![],
    }
    .handle_via(vote, Some(VoteAuthMethod::Slack))
    .await;
    let _ = credentials.revoke(&org, &token_id, now_ms).await;
    let option = &button.option;
    match (answer.status, answer.body["code"].as_str().unwrap_or("")) {
        (200..=299, _) => Ok(format!("Your vote ({option}) is recorded.")),
        (_, code) if code.starts_with("approval.not_open") || code == "step.not_waiting" => {
            Err("This approval is already decided.".into())
        }
        (_, "approval.excluded_completer") => {
            Err("You completed a step this approval must review independently.".into())
        }
        (_, "approval.not_eligible") | (403, _) => {
            Err("You are not an approver for this step.".into())
        }
        (_, "approval.already_voted") => Err("You already voted on this approval.".into()),
        (_, code) => Err(format!(
            "Your vote was not recorded ({code}). Decide in The Runbook."
        )),
    }
}

/// Whether any of the person's sign-in identities has an MFA factor; none
/// when the sign-in service can't say.
async fn mfa_enrolled<B: Backends>(backends: &B, user: &UserId) -> Option<bool> {
    use runbook_core::auth_links::AuthLinkStore;
    let identities = backends.directory().auth_users_of(user).await.ok()?;
    if identities.is_empty() {
        return Some(false);
    }
    backends
        .auth_internal("mfa/enrollment", json!({ "auth_user_ids": identities }))
        .await
        .ok()
        .flatten()?["enrolled"]
        .as_bool()
}
