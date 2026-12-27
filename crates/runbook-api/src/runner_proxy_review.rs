//! Signed, per-request negotiation. Never fall back to a legacy write.
use super::*;
use runbook_core::{
    credentials::{CredentialRecord, CredentialStore},
    directory::DirectorySnapshot,
    signing::{ConfigInteraction, ConfigReviewAssertion, ConfigReviewProtocol},
};

pub(super) fn browser<B: Backends>(b: &B, r: &Request, path: &str) -> Response {
    let page = if path.contains("/mcp-servers") {
        "connections"
    } else if path.contains("/credentials") {
        "credentials"
    } else if path.contains("/agents") {
        "agents"
    } else if path.contains("/proposals") {
        "proposals"
    } else if path.contains("/environments") {
        "environments"
    } else if path.contains("/anthropic/") {
        "vaults"
    } else if path.contains("/providers") || path.contains("/profiles") {
        "models"
    } else {
        "policy"
    };
    let mut response = error(403, "auth.browser_session_required", r);
    response.body["review_url"] = json!(format!(
        "{}/runner/{page}",
        b.origin().trim_end_matches('/')
    ));
    response
}

async fn submitter<B: Backends>(
    b: &B,
    snapshot: &DirectorySnapshot,
    id: &str,
    now: i64,
) -> Result<Value, Error> {
    let record = if let Some(raw) = id.strip_prefix("pat:") {
        b.credentials()
            .find_by_id(&raw.parse().map_err(|_| (409, "runner.proposal_stale"))?)
            .await
            .map_err(|_| (503, "storage.unavailable"))?
    } else if let Some(grant) = id.strip_prefix("oauth:") {
        let result = b
            .auth_internal("oauth/runner-submitter", json!({"grant_id":grant}))
            .await
            .map_err(|_| (503, "auth.unavailable"))?;
        let Some(mut s) = result
            .as_ref()
            .and_then(crate::session::parse_session)
            .filter(|s| {
                s.email_verified
                    && s.scopes.is_some()
                    && s.publication_session_id.as_deref() == Some(grant)
            })
        else {
            return Ok(Value::Null);
        };
        if let Err((status, code)) = crate::session::link(b, &mut s).await {
            if status == 503 {
                return Err((status, code));
            }
            return Ok(Value::Null);
        }
        s.principal.map(|p| *p)
    } else {
        None
    };
    let Some(record) = record else {
        return Ok(Value::Null);
    };
    let Ok(actor) = runbook_core::runners::authorize_proxy(&record, snapshot, now) else {
        return Ok(Value::Null);
    };
    if actor.actor != ActorKind::Agent || !record.scopes.contains(&Scope::RunnerAdmin) {
        return Ok(Value::Null);
    }
    let (org, projects) = runbook_core::runners::asserted_roles(&record, snapshot, &actor);
    Ok(json!({"credential_id":id,"user_id":actor.user_id,"org_role":org,"project_roles":projects}))
}

#[allow(clippy::too_many_arguments)]
pub(super) async fn dispatch<B: Backends>(
    b: &B,
    r: &Request,
    caller: &CredentialRecord,
    snapshot: &DirectorySnapshot,
    mut claims: UserAssertionClaims,
    url: &str,
    route: &RunnerRoute,
    envelope: &ProxyEnvelope,
    now: i64,
) -> Result<Response, Error> {
    use ConfigInteraction::*;
    let (interaction, credential_id) = match &r.credential {
        Some(crate::Credential::Session(s)) if s.scopes.is_some() => (
            Oauth,
            format!(
                "oauth:{}",
                s.publication_session_id
                    .as_ref()
                    .ok_or((401, "auth.invalid_credential"))?
            ),
        ),
        Some(crate::Credential::Session(s)) => {
            claims.session_hash = Some(body_hash(s.session_id.as_bytes()));
            claims.fresh_mfa = Some(crate::mfa::fresh(s, snapshot.security, now));
            let family = s.publication_session_id.as_ref().unwrap_or(&s.session_id);
            (
                Browser,
                format!(
                    "browser:{}",
                    body_hash(&serde_json::to_vec(&(&claims.user_id, family)).unwrap())
                ),
            )
        }
        _ => (Pat, format!("pat:{}", caller.id)),
    };
    if envelope.query.is_some() {
        return Err((400, "request.invalid_query"));
    }
    let key = envelope
        .idempotency_key
        .as_ref()
        .filter(|k| !k.is_empty() && k.len() <= 128 && k.bytes().all(|c| c.is_ascii_graphic()))
        .ok_or((400, "runner.invalid_request"))?;
    let policy = b
        .runners()
        .config_policy(&caller.org_id)
        .await
        .map_err(|e| e.status())?;
    claims.config_review = Some(ConfigReviewAssertion {
        mfa_exempt: matches!(&r.credential,Some(crate::Credential::Session(s)) if s.scopes.is_none() && s.mfa_enrolled==Some(false))
            && snapshot
                .users
                .get(&claims.user_id.parse().map_err(|_| (403, "auth.denied"))?)
                .is_some_and(|u| !snapshot.security.require_mfa.applies_to(u.role)),
        protocol: ConfigReviewProtocol::V1,
        interaction,
        credential_id,
        agent_config: policy.agent_config,
        policy_revision: policy.revision,
        method: r.method.clone(),
        target: claims.htu.clone(),
        if_match: envelope.if_match.clone(),
        idempotency_key: key.clone(),
        review_digest: envelope
            .body
            .get("review_digest")
            .and_then(Value::as_str)
            .map(str::to_owned),
    });
    let keys = b
        .signing_keys()
        .await
        .map_err(|_| (503, "signing.unavailable"))?;
    let mut payload = Value::Null;
    let upgrade = (409, "runner.config_review_upgrade_required");
    for stage in ["prepare", "apply"] {
        let path = format!("/runner/v1/config-review/v1/{stage}");
        let body = serde_json::to_vec(&payload).map_err(|_| (422, "request.invalid"))?;
        claims.htm = "POST".into();
        claims.htu = path.clone();
        claims.bh = body_hash(&body);
        claims
            .jti
            .push_str(if stage == "prepare" { "01" } else { "02" });
        let token = keys
            .sign(KeyPurpose::UserAssertion, USER_TYP, &claims)
            .map_err(|_| (503, "signing.unavailable"))?;
        let answer = b
            .runner_fetch(RunnerHttpRequest {
                method: "POST".into(),
                url: format!("{}{path}", url.trim_end_matches('/')),
                headers: vec![
                    (ASSERTION_HEADER.into(), token),
                    ("content-type".into(), "application/json".into()),
                ],
                body,
            })
            .await
            .map_err(|_| (503, "runner.unreachable"))?;
        if answer.status == 404
            && serde_json::from_slice::<Value>(&answer.body)
                .ok()
                .is_none_or(|v| v["error"]["code"] == "route.not_found")
        {
            return Err(upgrade);
        }
        if answer.status == 403
            && serde_json::from_slice::<Value>(&answer.body)
                .ok()
                .is_some_and(|v| v["error"]["code"] == "auth.browser_session_required")
        {
            return Ok(browser(b, r, &route.path));
        }
        if stage == "apply" {
            return response_with_tag(answer, route, &r.request_id, true);
        }
        if answer.status == 501 || answer.status == 404 {
            return Err(upgrade);
        }
        if answer.status != 200 {
            return runner_response(answer, route, &r.request_id);
        }
        let offer: Value = serde_json::from_slice(&answer.body).map_err(|_| upgrade)?;
        if offer["protocol"] != "config_review_v1" || offer["challenge"] != claims.jti {
            return Err(upgrade);
        }
        let proposer = if route.path.ends_with("/approve") {
            submitter(
                b,
                snapshot,
                offer["credential_id"].as_str().ok_or(upgrade)?,
                now,
            )
            .await?
        } else {
            Value::Null
        };
        payload = json!({"change":envelope.body,"submitter":proposer});
    }
    Err(upgrade)
}
