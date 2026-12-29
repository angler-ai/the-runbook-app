//! R0-5: the proxy from the web app (and people's agents) to the org's
//! runner (runner design §11.4). `ANY /v1/runners/{ri}/proxy/{*path}`
//! forwards to the runner's own API at `{runner url}/{path}` only when
//! `{path}` is one of the runner's public routes
//! ([`runner_routes.json`](./runner_routes.json)), the caller holds a
//! runner scope and sent `X-Runbook-CSRF: 1`. The core authenticates the
//! caller, never forwards cookies or its own credentials, and adds a
//! request-bound user assertion (`Runbook-Assertion`, `typ: rb-user+jwt`,
//! 60 seconds, single use, method, path and body hash bound). The runner
//! decides what the person may do. Responses must be JSON (an event stream
//! only on the transcript route) and are served with `nosniff` and
//! `Content-Security-Policy: sandbox`, without cookies.
#[path = "runner_proxy_review.rs"]
mod review;
use crate::{Request, backends::Backends, problem::Response};
use runbook_core::{
    credentials::{ActorKind, AuthError, CredentialPrincipal, Scope},
    directory::DirectoryStore,
    directory_operations::DirectoryOperations,
    runners::RunnerStore,
    signing::{
        GroupProjectsApproval, JwtSigner, KeyPurpose, USER_ASSERTION_TTL_S, USER_TYP,
        UserAssertionClaims, body_hash,
    },
};
use runbook_model::{RunnerInstallId, RunnerInstallStatus};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use std::{collections::BTreeMap, sync::OnceLock};

/// The CSRF header every proxied request carries, whatever its credential.
pub const CSRF_HEADER: &str = "x-runbook-csrf";
/// The header carrying the user assertion to the runner.
pub const ASSERTION_HEADER: &str = "runbook-assertion";
/// The most a proxied response may hold.
pub const MAX_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
/// How long the core waits for the runner.
pub const TIMEOUT_MS: u64 = 20_000;

/// `/v1/runners/{ri}/proxy/{*path}`.
pub fn recognizes(path: &str) -> bool {
    parse(path).is_some()
}
pub(crate) fn proxied_path(path: &str) -> Option<String> {
    parse(path).map(|(_, target)| format!("/{target}"))
}
fn parse(path: &str) -> Option<(&str, &str)> {
    let rest = path.strip_prefix("/v1/runners/")?;
    let (install, rest) = rest.split_once('/')?;
    let target = rest.strip_prefix("proxy/")?;
    (!install.is_empty() && !target.is_empty()).then_some((install, target))
}

/// One of the runner's public routes.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerRoute {
    pub method: String,
    pub path: String,
    /// The runner scope a caller must hold for this route (`runner:read`
    /// or `runner:admin`); scopes never imply each other.
    pub scope: Scope,
    pub sensitive: bool,
    pub mfa_reason: String,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub mfa_proposal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_review: Option<ConfigReview>,
    /// The route may answer with an event stream.
    #[serde(default, rename = "sse", skip_serializing_if = "std::ops::Not::not")]
    pub stream: bool,
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub core_only: bool,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub enum ConfigReview {
    #[serde(rename = "conditional")]
    Conditional,
}
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct RunnerRoutes {
    /// The runner's route-list format version.
    pub version: u32,
    pub prefix: String,
    pub routes: Vec<RunnerRoute>,
}
/// The checked-in allow-list (the runner's public route list).
pub const ROUTES_JSON: &str = include_str!("runner_routes.json");
pub fn routes() -> &'static RunnerRoutes {
    static ROUTES: OnceLock<RunnerRoutes> = OnceLock::new();
    ROUTES.get_or_init(|| serde_json::from_str(ROUTES_JSON).expect("runner_routes.json"))
}
/// The allowed route a request names, if any. Every path parameter must be
/// one plain segment as sent: `[A-Za-z0-9_.:-]+`, not `.` or `..`, and
/// never percent-encoded (so no encoded `/`, `\` or dots reach the runner).
pub fn route_for(method: &str, path: &str) -> Option<&'static RunnerRoute> {
    if path.contains("/../") || path.contains("//") || path.ends_with("/..") {
        return None;
    }
    routes()
        .routes
        .iter()
        .find(|r| r.method == method && plain_match(&r.path, path))
}
fn plain_match(template: &str, path: &str) -> bool {
    let a: Vec<_> = template.split('/').collect();
    let b: Vec<_> = path.split('/').collect();
    a.len() == b.len()
        && a.iter().zip(&b).all(|(a, b)| {
            if a.starts_with('{') && a.ends_with('}') {
                plain_segment(b)
            } else {
                a == b
            }
        })
}
pub(crate) fn plain_segment(segment: &str) -> bool {
    !segment.is_empty()
        && segment != "."
        && segment != ".."
        && segment
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b':' | b'-'))
}

/// What the host's request decoding keeps for the proxy: whether the CSRF
/// header was `1`, the raw query, and the JSON body.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct ProxyEnvelope {
    pub csrf: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub if_match: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub idempotency_key: Option<String>,
    pub query: Option<String>,
    pub body: Value,
}

/// One request to the runner.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunnerHttpRequest {
    pub url: String,
    pub method: String,
    pub headers: Vec<(String, String)>,
    pub body: Vec<u8>,
}
/// The runner's answer (the host reads at most [`MAX_RESPONSE_BYTES`] and
/// waits at most [`TIMEOUT_MS`]; it never follows redirects).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RunnerHttpResponse {
    pub status: u16,
    pub etag: Option<String>,
    pub content_type: Option<String>,
    pub body: Vec<u8>,
}

fn error(status: u16, code: &str, r: &Request) -> Response {
    Response::error(status, code, &r.request_id)
}

pub async fn handle<B: Backends>(backends: &B, r: Request) -> Response {
    match proxy(backends, &r, false).await {
        Ok(response) => response,
        Err((status, code)) => error(status, code, &r),
    }
}

const PROPOSAL_REQUEST: &str = "/runner/v1/proposal-requests";

pub(crate) enum ProposalTarget<'a> {
    Proxied,
    GroupProjects(&'a RunnerInstallId, &'a GroupProjectsApproval),
}

/// An internal route is required so older runners fail closed on these writes.
pub(crate) async fn propose<B: Backends>(
    backends: &B,
    r: &Request,
    target: ProposalTarget<'_>,
) -> Result<Response, Error> {
    proxy_request(backends, r, false, Some(target)).await
}

type Error = (u16, &'static str);

// Agent proposals are authorized without applying their changes. The approval
// route and direct environment writes always require an interactive session.
fn runner_browser_write(method: &str, path: &str, body: &Value, agent: bool) -> bool {
    if method == "GET" {
        return false;
    }
    if path.starts_with("/runner/v1/environments")
        || path == "/runner/v1/environment-registries"
        || path == "/runner/v1/proposals/{proposal_id}/approve"
    {
        return true;
    }
    if agent {
        return false;
    }
    (path == "/runner/v1/policy"
        && [
            "org_concurrency",
            "org_cost_per_day_usd",
            "org_cost_per_month_usd",
            "agent_concurrency",
            "agent_max_cost_usd",
            "project_limits",
            "run_max_cost_usd",
            "time_zone",
            "alert_threshold_percent",
            "function_limits",
        ]
        .iter()
        .any(|field| body.get(field).is_some()))
        || (path.starts_with("/runner/v1/groups")
            && (method == "DELETE"
                || [
                    "concurrency",
                    "cost_per_day_usd",
                    "cost_per_month_usd",
                    "alert_threshold_percent",
                    "compute_rate",
                    "function_limits",
                ]
                .iter()
                .any(|field| body.get(field).is_some())))
        || (path.starts_with("/runner/v1/projects/{project_id}/agents")
            && (path == "/runner/v1/projects/{project_id}/agents" && method == "POST"
                || method == "PATCH"
                    && ["limits", "environment_id"]
                        .iter()
                        .any(|field| body.get(field).is_some())))
}

// Families that have switched to reviewed dispatch. Others retain their existing handler.
fn review_route(route: &RunnerRoute) -> bool {
    ![
        "/runner/v1/credentials",
        "/runner/v1/environment",
        "/runner/v1/anthropic",
        "/runner/v1/proposal-requests",
    ]
    .iter()
    .any(|prefix| route.path.starts_with(prefix))
}

pub(crate) async fn proxy<B: Backends>(
    backends: &B,
    r: &Request,
    oauth_callback: bool,
) -> Result<Response, Error> {
    proxy_request(backends, r, oauth_callback, None).await
}

async fn proxy_request<B: Backends>(
    backends: &B,
    r: &Request,
    oauth_callback: bool,
    proposal: Option<ProposalTarget<'_>>,
) -> Result<Response, Error> {
    let group = match proposal {
        Some(ProposalTarget::GroupProjects(install, intent)) => Some((install, intent)),
        _ => None,
    };
    let (install, runner_path) = if let Some((install, intent)) = group {
        (
            install.as_str(),
            format!("/runner/v1/groups/{}/projects", intent.group),
        )
    } else {
        let (install, target) = parse(&r.path).ok_or((404, "resource.not_found"))?;
        (install, format!("/{target}"))
    };
    if runner_path.starts_with("/runner/v1/assistant/") {
        return Err((404, "runner.route_unknown"));
    }
    let install: RunnerInstallId = install.parse().map_err(|_| (404, "resource.not_found"))?;
    let envelope: ProxyEnvelope = if let Some((_, intent)) = group {
        ProxyEnvelope {
            csrf: true,
            if_match: None,
            idempotency_key: None,
            query: None,
            body: serde_json::to_value(&intent.change).map_err(|_| (422, "request.invalid"))?,
        }
    } else {
        serde_json::from_value(r.body.clone()).unwrap_or_default()
    };
    let caller = r
        .credential_record(&backends.credentials())
        .await
        .map_err(|e| e.status())?;
    if !envelope.csrf {
        return Err((403, "auth.csrf"));
    }
    let route = if group.is_some() {
        // The original core route already checked scope, role and group ownership.
        route_for("POST", PROPOSAL_REQUEST)
    } else {
        route_for(&r.method, &runner_path)
    }
    .ok_or((404, "runner.route_unknown"))?;
    if group.is_none() && route.core_only != oauth_callback {
        return Err((404, "runner.route_unknown"));
    }
    let oauth_start =
        r.method == "POST" && route.path == "/runner/v1/credentials/{credential_id}/connect";
    let oauth_account_confirmation = r.method == "POST"
        && route.path == "/runner/v1/credentials/{credential_id}/oauth-confirm"
        && envelope.body.get("confirm_account").is_some();
    // The route's own scope is required here (scopes never imply each
    // other); the runner still decides per action and per project.
    if !Scope::RUNNER.contains(&route.scope) || !caller.scopes.contains(&route.scope) {
        return Err((403, "auth.scope_missing"));
    }
    let directory = backends.directory();
    let now = directory
        .current_time_ms()
        .await
        .map_err(|_| (503, "storage.unavailable"))?;
    let snapshot = directory
        .snapshot(&caller.org_id)
        .await
        .map_err(|_| (503, "storage.unavailable"))?;
    let actor =
        runbook_core::runners::authorize_proxy(&caller, &snapshot, now).map_err(|e| match e {
            AuthError::Forbidden => (403, "auth.forbidden"),
            _ => (401, "auth.invalid_credential"),
        })?;
    let agent = actor.actor == ActorKind::Agent;
    let store = backends.runners();
    let record = store
        .install_of(&caller.org_id)
        .await
        .map_err(|e| e.status())?
        .filter(|i| i.id == install)
        .ok_or((404, "resource.not_found"))?;
    let enabled = record.config_review_v1 && group.is_none() && !oauth_callback;
    let withdraw = runner_path.starts_with("/runner/v1/proposals/cfg_") && r.method == "PATCH";
    let decision =
        withdraw || (runner_path.starts_with("/runner/v1/proposals/cfg_") && r.method == "POST");
    let local_metadata = r.method == "PATCH"
        && route.path == "/runner/v1/credentials/{credential_id}"
        && caller.projects.is_none()
        && matches!(
            actor.org_role,
            runbook_core::directory::OrgRole::Owner | runbook_core::directory::OrgRole::Admin
        );
    let delegated = enabled
        && agent
        && route.config_review.is_some()
        && (review_route(route) || local_metadata);
    let human_only = r.method == "DELETE"
        || route.path.ends_with("/resolve-digest")
        || route.path.ends_with("/discover")
        || route.path.ends_with("/test")
        || route.path.contains("/secrets/")
        || route.path.ends_with("/connect")
        || route.path.ends_with("/disconnect")
        || route.path.ends_with("/oauth-confirm")
        || route.path.ends_with("/oauth-discover");
    if agent
        && (route.path.ends_with("/discover")
            || (enabled && human_only)
            || (enabled && !withdraw && r.method != "GET" && !delegated && review_route(route)))
    {
        return Ok(review::browser(backends, r, &route.path));
    }
    if decision && !enabled {
        return Err((409, "runner.config_review_upgrade_required"));
    }
    if decision && route.path.ends_with("/approve") && !r.is_browser_session() {
        return Ok(review::browser(backends, r, &route.path));
    }
    let protected_write = !delegated
        && runner_browser_write(
            &r.method,
            &route.path,
            &envelope.body,
            actor.actor == ActorKind::Agent,
        );
    let browser_session = match &r.credential {
        Some(crate::Credential::Session(session))
            if session.scopes.is_none() && actor.actor == ActorKind::Human =>
        {
            Some(body_hash(session.session_id.as_bytes()))
        }
        _ => None,
    };
    // These routes require a person for direct writes. Other eligible writes retain the runner's direct permissions.
    let proposal = if delegated {
        None
    } else {
        proposal.or_else(|| {
            (actor.actor == ActorKind::Agent
                && route.mfa_proposal
                && (protected_write
                    || (enabled && route.path.ends_with("/revoke"))
                    || route.path.starts_with("/runner/v1/anthropic/vaults")))
            .then_some(ProposalTarget::Proxied)
        })
    };
    if proposal.is_some()
        && (actor.actor != ActorKind::Agent
            || (group.is_none() && !route.mfa_proposal)
            || envelope.query.is_some())
    {
        return Err((403, "auth.forbidden"));
    }
    if proposal.is_none() && protected_write && browser_session.is_none() {
        return Err((403, "auth.forbidden"));
    }
    let oauth_session = if oauth_start || oauth_callback || oauth_account_confirmation {
        let Some(crate::Credential::Session(session)) = &r.credential else {
            return Err((403, "auth.forbidden"));
        };
        let role = snapshot
            .users
            .get(&actor.user_id)
            .filter(|user| user.active)
            .map(|user| user.role);
        if session.scopes.is_some()
            || !matches!(
                role,
                Some(
                    runbook_core::directory::OrgRole::Owner
                        | runbook_core::directory::OrgRole::Admin
                )
            )
        {
            return Err((403, "auth.forbidden"));
        }
        let role = role.ok_or((403, "auth.forbidden"))?;
        if crate::mfa::partial(session, snapshot.security, role, now) {
            return Ok(crate::mfa::step_up(&r.request_id, snapshot.security));
        }
        let fresh = crate::mfa::fresh(session, snapshot.security, now);
        if oauth_start && !fresh {
            return Ok(crate::mfa::step_up(&r.request_id, snapshot.security));
        }
        if envelope.query.is_some() {
            return Err((400, "request.invalid_query"));
        }
        if oauth_start
            && let Some(user) = envelope.body.get("initiating_user")
            && user.as_str() != Some(&actor.user_id.to_string())
        {
            return Err((403, "auth.forbidden"));
        }
        Some((body_hash(session.session_id.as_bytes()), fresh))
    } else {
        None
    };
    let status = store
        .status(&caller.org_id, backends.wall_clock_ms())
        .await
        .map_err(|e| e.status())?;
    if status.status != RunnerInstallStatus::Online {
        return Err((503, "runner.offline"));
    }
    let approval_path = (!decision
        && r.method == "POST"
        && route.path == "/runner/v1/proposals/{proposal_id}/approve")
        .then(|| runner_path.strip_suffix("/approve"))
        .flatten();
    // A group project change can only be authorized from the core's filing
    // record. Check the runner's view before issuing the approval assertion.
    let mut group_projects_approval = None;
    if let Some(path) = approval_path
        && let Some(crate::Credential::Session(session)) = &r.credential
        && caller.projects.is_none()
        && caller.scopes.contains(&Scope::RunnerRead)
        && matches!(
            actor.org_role,
            runbook_core::directory::OrgRole::Owner | runbook_core::directory::OrgRole::Admin
        )
    {
        let read = Request {
            method: "GET".into(),
            path: format!("/v1/runners/{install}/proxy{path}"),
            body: json!({"csrf": true, "body": null}),
            credential: Some(crate::Credential::Session(session.clone())),
            request_id: r.request_id.clone(),
            new_id: r.new_id.clone(),
            query: BTreeMap::new(),
            idempotency_key: None,
            if_match: None,
            client_ip: r.client_ip.clone(),
        };
        let proposal_id = path.rsplit('/').next().ok_or((404, "resource.not_found"))?;
        let intent = store
            .group_projects_proposal(&install, proposal_id, backends.wall_clock_ms())
            .await
            .map_err(|e| e.status())?;
        if let Ok(response) = Box::pin(proxy_request(backends, &read, false, None)).await
            && response.status == 200
            && let Some(raw) = response.proxied
            && let Ok(view) = serde_json::from_slice::<Value>(&raw.bytes)
        {
            if view["status"] == "open" && (intent.is_some() || view["kind"] == "group.projects") {
                let intent = intent.ok_or((409, "runner.proposal_unbound"))?;
                if view["id"] != proposal_id
                    || view["kind"] != "group.projects"
                    || view["target_id"] != intent.group.as_str()
                    || view["diff"] != json!(intent.change)
                    || (enabled
                        && (!view["review_digest"].is_string()
                            || view["review_digest"] != envelope.body["review_digest"]))
                {
                    return Err((409, "runner.proposal_mismatch"));
                }
                group_projects_approval = Some(intent);
            }
        } else if intent.is_some() {
            return Err((409, "runner.proposal_mismatch"));
        }
    }
    let (method, htu, body) = if proposal.is_some() {
        let body = json!({"method": r.method, "path": runner_path, "body": envelope.body});
        (
            "POST".to_owned(),
            PROPOSAL_REQUEST.to_owned(),
            serde_json::to_vec(&body).map_err(|_| (422, "request.invalid"))?,
        )
    } else {
        let body = if envelope.body.is_null() {
            vec![]
        } else {
            serde_json::to_vec(&envelope.body).map_err(|_| (422, "request.invalid"))?
        };
        let htu = match envelope.query.as_deref().filter(|q| !q.is_empty()) {
            Some(query) => format!("{runner_path}?{query}"),
            None => runner_path.clone(),
        };
        (r.method.clone(), htu, body)
    };
    let mut jti = [0u8; 16];
    backends
        .fill_random(&mut jti)
        .map_err(|_| (503, "server.entropy"))?;
    let at = backends.wall_clock_ms() / 1000;
    // A project-restricted credential asserts only its projects and the
    // org role `member`.
    let (org_role, roles) = runbook_core::runners::asserted_roles(&caller, &snapshot, &actor);
    let project_roles: BTreeMap<String, String> = roles
        .into_iter()
        .filter_map(|(project, role)| {
            let name = serde_json::to_value(role).ok()?.as_str()?.to_owned();
            Some((project.to_string(), name))
        })
        .collect();
    let org_role = serde_json::to_value(org_role)
        .ok()
        .and_then(|v| v.as_str().map(str::to_owned))
        .unwrap_or_else(|| "member".into());
    let (principal, sponsor) = match (&caller.principal, actor.actor) {
        (CredentialPrincipal::User { user_id, .. }, ActorKind::Agent) => {
            ("agent", Some(user_id.to_string()))
        }
        _ => ("human", None),
    };
    let claims = UserAssertionClaims {
        config_review: None,
        session_hash: if protected_write
            || (enabled && r.method == "GET" && route.path.starts_with("/runner/v1/proposals"))
        {
            browser_session
        } else if let Some((hash, _)) = &oauth_session {
            Some(hash.clone())
        } else if matches!(
            (r.method.as_str(), route.path.as_str()),
            (
                "POST" | "PATCH",
                "/runner/v1/credentials"
                    | "/runner/v1/credentials/{credential_id}"
                    | "/runner/v1/credentials/{credential_id}/secrets/{field}"
            ) | ("DELETE", "/runner/v1/credentials/{credential_id}")
                | ("POST", "/runner/v1/credentials/{credential_id}/revoke")
        ) {
            // Credential policy can depend on the saved metadata, which only
            // the vault knows. Forward proof of an interactive session.
            browser_session
        } else {
            None
        },
        fresh_mfa: oauth_session.as_ref().map(|(_, fresh)| *fresh),
        group_projects_approval,
        iss: backends.origin(),
        aud: format!("runner:{install}"),
        jti: jti.iter().map(|b| format!("{b:02x}")).collect(),
        iat: at,
        exp: at + USER_ASSERTION_TTL_S,
        org_id: caller.org_id.to_string(),
        user_id: actor.user_id.to_string(),
        principal: principal.into(),
        sponsor_id: sponsor,
        org_role,
        project_roles,
        scopes: actor
            .scopes
            .iter()
            .filter_map(|s| serde_json::to_value(s).ok()?.as_str().map(str::to_owned))
            .collect(),
        htm: method.clone(),
        htu: htu.clone(),
        bh: body_hash(&body),
    };
    if delegated || decision {
        return review::dispatch(
            backends,
            r,
            &caller,
            &snapshot,
            claims,
            &record.url,
            route,
            &envelope,
            now,
        )
        .await;
    }
    let assertion = sign_user(backends, &claims).await?;
    let mut headers = vec![
        ("accept".to_owned(), "application/json".to_owned()),
        (ASSERTION_HEADER.to_owned(), assertion),
        ("x-request-id".to_owned(), r.request_id.clone()),
    ];
    if !body.is_empty() {
        headers.push(("content-type".into(), "application/json".into()));
    }
    let answer = backends
        .runner_fetch(RunnerHttpRequest {
            url: format!("{}{htu}", record.url.trim_end_matches('/')),
            method,
            headers,
            body,
        })
        .await
        .map_err(|code| match code {
            "runner.timeout" => (504, "runner.timeout"),
            "runner.bad_response" => (502, "runner.bad_response"),
            "runner.unsupported" => (501, "runner.unsupported"),
            "runner.url_forbidden" => (502, "runner.url_forbidden"),
            _ => (502, "runner.unreachable"),
        })?;
    if oauth_start && (200..300).contains(&answer.status) {
        let id = runner_path
            .split('/')
            .nth(4)
            .ok_or((502, "runner.bad_response"))?;
        return crate::runner_oauth::start_response(
            answer,
            id,
            &record,
            &claims,
            &envelope.body,
            backends.wall_clock_ms(),
            &r.request_id,
        );
    }
    if agent
        && answer.status == 403
        && serde_json::from_slice::<Value>(&answer.body)
            .is_ok_and(|v| v["error"]["code"] == "auth.browser_session_required")
    {
        return Ok(review::browser(backends, r, &route.path));
    }
    response_with_tag(answer, route, &r.request_id, enabled && r.method == "GET")
}

pub async fn sign_user<B: Backends>(
    backends: &B,
    claims: &UserAssertionClaims,
) -> Result<String, (u16, &'static str)> {
    backends
        .signing_keys()
        .await
        .map_err(|e| (503, e.code()))?
        .sign(KeyPurpose::UserAssertion, USER_TYP, claims)
        .map_err(|_| (503, "signing.unavailable"))
}

fn response_with_tag(
    answer: RunnerHttpResponse,
    route: &RunnerRoute,
    request_id: &str,
    enabled: bool,
) -> Result<Response, Error> {
    let tag = answer.etag.clone().filter(|v| {
        enabled
            && v.len() == 66
            && v.starts_with('"')
            && v.ends_with('"')
            && v.as_bytes()[1..65].iter().all(u8::is_ascii_hexdigit)
    });
    let mut response = runner_response(answer, route, request_id)?;
    response.etag = tag;
    Ok(response)
}

fn runner_response(
    answer: RunnerHttpResponse,
    route: &RunnerRoute,
    request_id: &str,
) -> Result<Response, (u16, &'static str)> {
    if answer.body.len() > MAX_RESPONSE_BYTES {
        return Err((502, "runner.bad_response"));
    }
    let media = answer
        .content_type
        .as_deref()
        .and_then(|t| t.split(';').next())
        .map(|t| t.trim().to_ascii_lowercase());
    let content_type = match media.as_deref() {
        Some("application/json") => "application/json",
        Some("application/problem+json") => "application/problem+json",
        Some("text/event-stream") if route.stream => "text/event-stream",
        None if answer.body.is_empty() => "application/json",
        _ => return Err((502, "runner.bad_response")),
    };
    // Browser MFA prompts belong to the core, including its gate on runner routes.
    if answer.status == 403
        && content_type != "text/event-stream"
        && let Ok(body) = serde_json::from_slice::<Value>(&answer.body)
        && matches!(
            body["code"].as_str(),
            Some("auth.mfa_step_up" | "auth.mfa_required")
        )
    {
        return Ok(Response::error(403, "runner.forbidden", request_id));
    }
    Ok(Response::proxied(
        answer.status,
        content_type,
        answer.body,
        request_id,
    ))
}

/// The proxy body as the host's request decoding builds it.
pub fn envelope(csrf: Option<&str>, query: Option<&str>, body: Value) -> Value {
    serde_json::to_value(ProxyEnvelope {
        if_match: None,
        idempotency_key: None,
        csrf: csrf.is_some_and(|v| v.trim() == "1"),
        query: query.map(str::to_owned),
        body,
    })
    .unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn browser_write_gate_covers_environments_and_budget_mutations() {
        let cases = [
            ("POST", "/runner/v1/environments", Value::Null),
            ("PUT", "/runner/v1/environment-registries", Value::Null),
            (
                "PUT",
                "/runner/v1/policy",
                serde_json::json!({"project_limits": {}}),
            ),
            (
                "PATCH",
                "/runner/v1/groups/{group_id}",
                serde_json::json!({"cost_per_day_usd": 0}),
            ),
            (
                "PUT",
                "/runner/v1/policy",
                serde_json::json!({"function_limits": {"starts_per_day": 2000}}),
            ),
            (
                "PATCH",
                "/runner/v1/groups/{group_id}",
                serde_json::json!({"function_limits": {}}),
            ),
            (
                "PATCH",
                "/runner/v1/projects/{project_id}/agents/{agent_id}",
                serde_json::json!({"limits": {}}),
            ),
            (
                "POST",
                "/runner/v1/proposals/{proposal_id}/approve",
                Value::Null,
            ),
        ];
        for (method, path, body) in cases {
            assert!(
                routes()
                    .routes
                    .iter()
                    .any(|route| route.method == method && route.path == path && route.sensitive)
            );
            assert!(runner_browser_write(method, path, &body, false));
            assert!(!runner_browser_write("GET", path, &body, false));
        }
        assert!(!runner_browser_write(
            "PUT",
            "/runner/v1/policy",
            &Value::Null,
            true
        ));
        assert!(runner_browser_write(
            "POST",
            "/runner/v1/proposals/{proposal_id}/approve",
            &Value::Null,
            true
        ));
    }

    #[test]
    fn runner_refusals_cannot_request_core_mfa() {
        let route = route_for("POST", "/runner/v1/groups").expect("runner group route");
        for code in ["auth.mfa_step_up", "auth.mfa_required"] {
            let response = runner_response(
                RunnerHttpResponse {
                    etag: None,
                    status: 403,
                    content_type: Some("application/problem+json".into()),
                    body: serde_json::to_vec(&serde_json::json!({"status": 403, "code": code}))
                        .unwrap(),
                },
                route,
                "request",
            )
            .unwrap();
            assert_eq!(response.status, 403);
            assert_eq!(response.body["code"], "runner.forbidden");
        }
    }
}
