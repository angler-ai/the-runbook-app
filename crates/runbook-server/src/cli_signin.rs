//! Native local owner enrollment into a normal browser session.
use crate::{Error, backends::PostgresBackends, config::ServerConfig};
use axum::body::Body;
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use runbook_api::{Request, backends::Backends, problem::Response};
use runbook_core::{
    auth_links::{AuthLinkStore, LinkRequest},
    credentials::secret_hash,
    directory::email_key,
    directory_operations::DirectoryOperations,
};
use runbook_store_postgres::PostgresStore;
use serde_json::json;

pub(crate) const REDEEM: &str = "/internal/cli-link/redeem";
pub(crate) const LINK: &str = "/internal/cli-link/link";
pub(crate) const PAGE: &str = "/sign-in/cli";

pub async fn issue(config: &ServerConfig, address: &str) -> Result<String, Error> {
    let auth = config
        .auth
        .as_ref()
        .filter(|auth| auth.cli_links)
        .ok_or(Error("signin_link.disabled"))?;
    let email = email_key(address).map_err(|_| Error("signin_link.owner_required"))?;
    if !auth.domain_allowed(&email) {
        return Err(Error("signin_link.owner_required"));
    }
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| Error("signin_link.entropy"))?;
    let token = URL_SAFE_NO_PAD.encode(bytes);
    let mut grant_bytes = [0u8; 16];
    getrandom::fill(&mut grant_bytes).map_err(|_| Error("signin_link.entropy"))?;
    let grant = format!("sl_{}", URL_SAFE_NO_PAD.encode(grant_bytes));
    let store = PostgresStore::connect(&config.database)
        .await
        .map_err(|e| Error(e.0))?;
    if !store
        .issue_cli_signin(&grant, &secret_hash(&token), &email)
        .await
        .map_err(|e| Error(e.0))?
    {
        return Err(Error("signin_link.owner_required"));
    }
    Ok(format!("{}{}#token={token}", config.origin, PAGE))
}

pub(crate) fn page(method: &http::Method) -> http::Response<Body> {
    let script = include_str!("cli_signin.js");
    let script_hash = STANDARD.encode(secret_hash(script).as_bytes());
    let html = format!(
        r#"<!doctype html><html lang="en"><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>Sign in · The Runbook</title><script>{script}</script>
<main><h1>Sign in to The Runbook</h1><p>Use the one-time link issued on your server.</p>
<button id="sign-in" type="button" disabled>Sign in</button><p id="status" role="status"></p>
</main></html>"#
    );
    let (status, body) = match *method {
        http::Method::GET => (200, Body::from(html)),
        http::Method::HEAD => (200, Body::empty()),
        _ => (405, Body::empty()),
    };
    http::Response::builder().status(status)
        .header(http::header::CONTENT_TYPE, "text/html; charset=utf-8")
        .header(http::header::CACHE_CONTROL, "no-store")
        .header("referrer-policy", "no-referrer")
        .header("x-content-type-options", "nosniff")
        .header("content-security-policy", format!("default-src 'none'; script-src 'sha256-{script_hash}'; connect-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"))
        .body(body).expect("fixed response")
}

pub(crate) async fn internal(backends: &PostgresBackends, request: Request) -> Response {
    let id = &request.request_id;
    let hidden = || Response::error(404, "resource.not_found", id);
    let reject = || Response::error(401, "auth.cli_link_invalid", id);
    let unavailable = || Response::error(503, "auth.unavailable", id);
    let Some(auth) = backends.auth.as_ref().filter(|auth| auth.config.cli_links) else {
        return hidden();
    };
    if request.method != "POST" {
        return hidden();
    }
    let Ok(store) = PostgresStore::connect(&backends.config).await else {
        return unavailable();
    };
    if request.path == REDEEM {
        let Some(token) = request
            .body
            .get("token")
            .and_then(|value| value.as_str())
            .filter(|token| {
                token.len() == 43
                    && URL_SAFE_NO_PAD
                        .decode(token)
                        .is_ok_and(|bytes| bytes.len() == 32)
            })
        else {
            return reject();
        };
        return match store.redeem_cli_signin(&secret_hash(token)).await {
            Ok(Some(owner)) if auth.config.domain_allowed(&owner.email) => {
                Response::json(200, json!(owner), id)
            }
            Ok(_) => reject(),
            Err(_) => unavailable(),
        };
    }
    let Some(grant) = request
        .body
        .get("grant_id")
        .and_then(|v| v.as_str())
        .filter(|text| text.len() == 25 && text.starts_with("sl_"))
    else {
        return reject();
    };
    let Some(auth_user_id) = request
        .body
        .get("auth_user_id")
        .and_then(|v| v.as_str())
        .filter(|text| !text.is_empty() && text.len() <= 128)
    else {
        return reject();
    };
    let owner = match store.consumed_cli_signin(grant).await {
        Ok(Some(owner)) => owner,
        Ok(None) => {
            return reject();
        }
        Err(_) => return unavailable(),
    };
    if request.body.get("email").and_then(|v| v.as_str()) != Some(owner.email.as_str())
        || !auth.config.domain_allowed(&owner.email)
    {
        return reject();
    }
    let directory = backends.directory();
    let found = match directory.auth_link(auth_user_id).await {
        Ok(Some(link)) => Ok(link),
        Ok(None) => {
            let Ok(now_ms) = directory.current_time_ms().await else {
                return unavailable();
            };
            directory
                .link_identity(
                    &owner.org_id,
                    LinkRequest {
                        auth_user_id: auth_user_id.into(),
                        verified_email: owner.email.clone(),
                        user_id: owner.user_id.clone(),
                        invitation: None,
                        name: String::new(),
                        now_ms,
                    },
                )
                .await
        }
        Err(_) => return unavailable(),
    };
    match found {
        Ok(link) if link.org_id == owner.org_id && link.user_id == owner.user_id => {
            Response::json(200, json!({"linked": true}), id)
        }
        _ => reject(),
    }
}
