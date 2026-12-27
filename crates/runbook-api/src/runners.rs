//! The runner's core routes (runner design §12): the signing keys' JWKS,
//! and the runner registry. People manage their org's runner under
//! `/v1/orgs/{org}/runner` with `runner:read` / `runner:admin`; the runner
//! itself calls `/v1/runner-installs/*` with its own tokens, which only
//! [`crate::runner_access`] answers.
use crate::{Request, backends::Backends, problem::Response};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use runbook_core::{
    credentials::{AuthError, CredentialRecord, Scope},
    directory::{DirectorySnapshot, DirectoryStore, OrgRole},
    directory_operations::DirectoryOperations,
    runners::{
        GroupProjects, JOIN_TOKEN_TTL_MS, NewInstall, NewRunner, RunnerError, RunnerPrincipal,
        RunnerSecretKind, RunnerStore, authorize_person, encode_runner_secret,
        join_token_hash_text, token_hash, validate_url,
    },
    signing::GroupProjectsApproval,
};
use runbook_model::*;
use serde::de::DeserializeOwned;
use serde_json::{Value, json};

/// R0-1: the published Ed25519 keys.
pub const JWKS_PATH: &str = "/.well-known/jwks.json";

pub(crate) const CONFIG_POLICY: &str = "/v1/orgs/{org}/runner/config-policy";
pub(crate) const GROUP_PROJECTS: &str = "/v1/orgs/{org}/runner/groups/{g}/projects";
pub type Error = (u16, &'static str);

pub fn recognizes(path: &str) -> bool {
    path == JWKS_PATH
        || path.starts_with("/v1/runner-installs/")
        || path.starts_with("/v1/runner/decisions/")
        || path.starts_with("/v1/function-invocations/")
        || org_runner_path(path)
        || crate::grants::recognizes(path)
        || crate::runner_proxy::recognizes(path)
        || crate::runner_oauth::credential_id(path).is_some()
}
fn org_runner_path(path: &str) -> bool {
    let mut parts = path.split('/');
    matches!(
        (
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next(),
            parts.next()
        ),
        (Some(""), Some("v1"), Some("orgs"), Some(_), Some("runner"))
    )
}

pub(crate) fn storage<E>(_: E) -> Error {
    (503, "storage.unavailable")
}
pub(crate) fn runner_error(e: RunnerError) -> Error {
    e.status()
}
pub(crate) fn decode<T: DeserializeOwned>(r: &Request) -> Result<T, Error> {
    serde_json::from_value(r.body.clone()).map_err(|_| (422, "request.invalid"))
}
pub(crate) fn secret<B: Backends>(backends: &B, kind: RunnerSecretKind) -> Result<String, Error> {
    let mut bytes = [0u8; 32];
    backends
        .fill_random(&mut bytes)
        .map_err(|_| (503, "server.entropy"))?;
    Ok(encode_runner_secret(kind, bytes))
}
pub(crate) fn id<B: Backends, T: std::str::FromStr>(
    backends: &B,
    prefix: &str,
) -> Result<T, Error> {
    crate::backends::new_id(backends, prefix, backends.wall_clock_ms())
        .map_err(|_| (503, "server.entropy"))?
        .parse()
        .map_err(|_| (503, "server.entropy"))
}
fn ok(status: u16, body: Value, r: &Request) -> Response {
    Response::json(status, body, &r.request_id)
}

pub async fn handle<B: Backends>(backends: &B, r: Request) -> Response {
    if r.path == JWKS_PATH {
        if r.method != "GET" {
            return Response::error(405, "request.method_not_allowed", &r.request_id);
        }
        return match backends.jwks().await {
            Ok(jwks) => ok(200, serde_json::to_value(jwks).unwrap_or_default(), &r),
            Err(e) => Response::error(503, e.code(), &r.request_id),
        };
    }
    if crate::runner_proxy::recognizes(&r.path) {
        return crate::runner_proxy::handle(backends, r).await;
    }
    if let Some(params) = crate::directory::match_path(CONFIG_POLICY, &r.path) {
        return config_policy(backends, &r, &params["org"])
            .await
            .unwrap_or_else(|(status, code)| Response::error(status, code, &r.request_id));
    }
    let result = if org_runner_path(&r.path) {
        person(backends, &r).await
    } else if r.credential.is_none() {
        Err((401, "auth.required"))
    } else {
        // `/v1/runner-installs/*` and the grant routes take runner tokens
        // only; a person's credential never reaches them.
        Err((403, "auth.forbidden"))
    };
    match result {
        Ok((status, body)) => ok(status, body, &r),
        Err((status, code)) => Response::error(status, code, &r.request_id),
    }
}

fn config_etag(org: &OrganizationId, revision: i64) -> String {
    format!("\"runner-config-{org}-{revision}\"")
}

async fn config_policy<B: Backends>(
    backends: &B,
    r: &Request,
    org: &str,
) -> Result<Response, Error> {
    let scope = match r.method.as_str() {
        "GET" => Scope::RunnerRead,
        "PUT" => Scope::RunnerAdmin,
        _ => return Err((405, "request.method_not_allowed")),
    };
    let org: OrganizationId = org.parse().map_err(|_| (404, "resource.not_found"))?;
    let caller = r
        .credential_record(&backends.credentials())
        .await
        .map_err(|e| e.status())?;
    if caller.org_id != org {
        return Err((404, "resource.not_found"));
    }
    if !caller.scopes.contains(&scope) {
        return Err((403, "auth.scope_missing"));
    }
    if scope == Scope::RunnerAdmin
        && !matches!(&r.credential, Some(crate::Credential::Session(s)) if s.scopes.is_none())
    {
        let mut response = Response::error(403, "auth.browser_session_required", &r.request_id);
        response.body["review_url"] = json!(format!(
            "{}/runner/policy",
            backends.origin().trim_end_matches('/')
        ));
        return Ok(response);
    }
    let directory = backends.directory();
    let now = directory.current_time_ms().await.map_err(storage)?;
    let snapshot = directory.snapshot(&org).await.map_err(storage)?;
    let actor = authorize_person(&caller, &snapshot, now, scope).map_err(|e| match e {
        AuthError::Forbidden => (403, "auth.forbidden"),
        _ => (401, "auth.invalid_credential"),
    })?;
    if !matches!(actor.org_role, OrgRole::Admin | OrgRole::Owner) || caller.projects.is_some() {
        return Err((403, "auth.forbidden"));
    }
    let store = backends.runners();
    let mut policy = store.config_policy(&org).await.map_err(runner_error)?;
    if scope == Scope::RunnerAdmin {
        if !crate::mfa::fresh_at_issue(r, snapshot.security, now) {
            return Ok(crate::mfa::step_up(&r.request_id, snapshot.security));
        }
        let update: SetRunnerConfigPolicy = decode(r)?;
        let tag = r
            .if_match
            .as_ref()
            .ok_or((428, "runner.precondition_required"))?;
        let stale = (412, "runner.config_policy_changed");
        if tag != &config_etag(&org, policy.revision) {
            return Err(stale);
        }
        policy = store
            .set_config_policy(
                &org,
                policy.revision,
                update.agent_config,
                &actor.user_id,
                now,
            )
            .await
            .map_err(runner_error)?
            .ok_or(stale)?;
    }
    let mut response = ok(200, json!(policy), r);
    response.etag = Some(config_etag(&org, policy.revision));
    Ok(response)
}

fn vault_identity_key(value: String) -> Result<String, Error> {
    if value.len() != 43
        || !URL_SAFE_NO_PAD
            .decode(&value)
            .is_ok_and(|raw| raw.len() == 32)
    {
        return Err((422, "runner.vault_identity_invalid"));
    }
    Ok(value)
}

/// `/v1/orgs/{org}/runner…`: a person's credential.
async fn person<B: Backends>(backends: &B, r: &Request) -> Result<(u16, Value), Error> {
    let routes: [(&str, &str, Scope); 5] = [
        ("GET", "/v1/orgs/{org}/runner", Scope::RunnerRead),
        (
            "POST",
            "/v1/orgs/{org}/runner/join-tokens",
            Scope::RunnerAdmin,
        ),
        (
            "POST",
            "/v1/orgs/{org}/runner/bootstrap-tokens",
            Scope::RunnerAdmin,
        ),
        ("PUT", GROUP_PROJECTS, Scope::RunnerAdmin),
        (
            "PUT",
            "/v1/orgs/{org}/runner/vault-identity",
            Scope::RunnerAdmin,
        ),
    ];
    let mut recognized = false;
    let mut matched = None;
    for (method, path, scope) in routes {
        if let Some(params) = crate::directory::match_path(path, &r.path) {
            recognized = true;
            if method == r.method {
                matched = Some((path, params, scope));
            }
        }
    }
    let (path, params, scope) = matched.ok_or(if recognized {
        (405, "request.method_not_allowed")
    } else {
        (404, "resource.not_found")
    })?;
    let caller = r
        .credential_record(&backends.credentials())
        .await
        .map_err(|e| e.status())?;
    let org: OrganizationId = params["org"]
        .parse()
        .map_err(|_| (404, "resource.not_found"))?;
    if caller.org_id != org {
        return Err((404, "resource.not_found"));
    }
    if !caller.scopes.contains(&scope) {
        return Err((403, "auth.scope_missing"));
    }
    let directory = backends.directory();
    let now = directory.current_time_ms().await.map_err(storage)?;
    let snapshot = directory.snapshot(&org).await.map_err(storage)?;
    let actor = authorize_person(&caller, &snapshot, now, scope).map_err(|e| match e {
        AuthError::Forbidden => (403, "auth.forbidden"),
        _ => (401, "auth.invalid_credential"),
    })?;
    let store = backends.runners();
    let wall = backends.wall_clock_ms();
    match path {
        "/v1/orgs/{org}/runner" => {
            let mut status = store.status(&org, wall).await.map_err(runner_error)?;
            for runner in &mut status.runners {
                if let Some(capability) = &mut runner.functions {
                    capability.bindings.clear();
                }
            }
            Ok((200, serde_json::to_value(status).map_err(storage)?))
        }
        "/v1/orgs/{org}/runner/bootstrap-tokens" => {
            let request: RunnerBootstrapRequest = decode(r)?;
            validate_url(&request.url, backends.runner_private_networks())
                .map_err(|code| (422, code))?;
            if store
                .install_of(&org)
                .await
                .map_err(runner_error)?
                .is_some()
            {
                return Err((409, "runner.already_registered"));
            }
            let token = secret(backends, RunnerSecretKind::Bootstrap)?;
            store
                .create_bootstrap(&org, &request.url, &token_hash(&token), wall)
                .await
                .map_err(runner_error)?;
            let view = RunnerBootstrapView {
                token,
                expires_at: wall + runbook_core::runners::BOOTSTRAP_TTL_MS,
            };
            Ok((201, serde_json::to_value(view).map_err(storage)?))
        }
        "/v1/orgs/{org}/runner/join-tokens" => {
            if actor.org_role != OrgRole::Owner {
                return Err((403, "auth.forbidden"));
            }
            let install = store
                .install_of(&org)
                .await
                .map_err(runner_error)?
                .ok_or_else(|| runner_error(RunnerError::NotFound))?;
            let join_token = secret(backends, RunnerSecretKind::Join)?;
            let expires_at_ms = wall + JOIN_TOKEN_TTL_MS;
            store
                .issue_join_token(
                    &install.id,
                    &join_token_hash_text(&token_hash(&join_token)),
                    actor.user_id.as_str(),
                    expires_at_ms,
                )
                .await
                .map_err(runner_error)?;
            let view = RunnerJoinTokenView {
                join_token,
                expires_at: runbook_core::webhooks::rfc3339(expires_at_ms),
            };
            Ok((201, serde_json::to_value(view).map_err(storage)?))
        }
        "/v1/orgs/{org}/runner/vault-identity" => {
            if actor.org_role != OrgRole::Owner {
                return Err((403, "auth.forbidden"));
            }
            let request: RunnerVaultIdentityRequest = decode(r)?;
            let key = vault_identity_key(request.public_key)?;
            store
                .set_vault_identity(&org, &actor.user_id, &key, wall)
                .await
                .map_err(runner_error)?;
            Ok((204, Value::Null))
        }
        _ => {
            let group: RunnerGroupId = params["g"]
                .parse()
                .map_err(|_| (404, "resource.not_found"))?;
            let request: RunnerGroupProjectsRequest = decode(r)?;
            let projects = group_projects(request, &snapshot)?;
            store
                .set_group_projects(&org, &group, &projects, actor.user_id.as_str(), wall, None)
                .await
                .map_err(runner_error)?;
            Ok((204, Value::Null))
        }
    }
}

fn group_projects(
    request: RunnerGroupProjectsRequest,
    snapshot: &DirectorySnapshot,
) -> Result<GroupProjects, Error> {
    let projects = match (request.all, request.project_ids) {
        (true, None) => GroupProjects::All,
        (false, Some(projects)) => GroupProjects::Only(projects),
        _ => return Err((422, "request.invalid")),
    };
    if projects
        .listed()
        .iter()
        .any(|p| !snapshot.projects.contains_key(p))
    {
        return Err((422, "runner.project_unknown"));
    }
    Ok(projects)
}

pub(crate) async fn propose_group_projects<B: Backends>(
    backends: &B,
    r: &Request,
    caller: &CredentialRecord,
    params: &std::collections::BTreeMap<String, String>,
) -> Result<Response, Error> {
    let org: OrganizationId = params["org"]
        .parse()
        .map_err(|_| (404, "resource.not_found"))?;
    if caller.org_id != org {
        return Err((404, "resource.not_found"));
    }
    if !caller.scopes.contains(&Scope::RunnerAdmin) {
        return Err((403, "auth.scope_missing"));
    }
    let directory = backends.directory();
    let snapshot = directory.snapshot(&org).await.map_err(storage)?;
    let actor = runbook_core::runners::authorize_proxy(
        caller,
        &snapshot,
        directory.current_time_ms().await.map_err(storage)?,
    )
    .map_err(|_| (403, "auth.forbidden"))?;
    if caller.projects.is_some() || !matches!(actor.org_role, OrgRole::Owner | OrgRole::Admin) {
        return Err((403, "auth.forbidden"));
    }
    let group: RunnerGroupId = params["g"]
        .parse()
        .map_err(|_| (404, "resource.not_found"))?;
    let change: RunnerGroupProjectsRequest = decode(r)?;
    group_projects(change.clone(), &snapshot)?;
    let store = backends.runners();
    let status = store
        .status(&org, backends.wall_clock_ms())
        .await
        .map_err(runner_error)?;
    let install = status
        .install_id
        .filter(|_| status.groups.iter().any(|item| item.id == group))
        .ok_or((404, "resource.not_found"))?;
    let intent = GroupProjectsApproval { group, change };
    let response = crate::runner_proxy::propose(
        backends,
        r,
        crate::runner_proxy::ProposalTarget::GroupProjects(&install, &intent),
    )
    .await?;
    if response.status == 202 {
        let bad_response = (502, "runner.bad_response");
        let raw = response.proxied.as_ref().ok_or(bad_response)?;
        let view: Value = serde_json::from_slice(&raw.bytes).map_err(|_| bad_response)?;
        let proposal = view["id"]
            .as_str()
            .filter(|id| id.len() <= 128 && crate::runner_proxy::plain_segment(id))
            .ok_or(bad_response)?;
        store
            .record_group_projects_proposal(&install, proposal, &intent, backends.wall_clock_ms())
            .await
            .map_err(runner_error)?;
    }
    Ok(response)
}

pub(crate) async fn apply_group_projects<B: Backends>(
    backends: &B,
    r: &Request,
    principal: &RunnerPrincipal,
    proposal: &str,
) -> Result<(u16, Value), Error> {
    use runbook_core::signing::{USER_TYP, UserAssertionClaims, verify};

    let denied = (403, "auth.forbidden");
    let request: RunnerGroupProjectsApprovalRequest = decode(r)?;
    let wall = backends.wall_clock_ms();
    let claims: UserAssertionClaims = verify(
        &backends.jwks().await.map_err(|e| (503, e.code()))?,
        &request.assertion,
        USER_TYP,
        wall / 1_000,
    )
    .map_err(|_| denied)?;
    let signed = claims.group_projects_approval.ok_or(denied)?;
    if claims.iss != backends.origin()
        || claims.aud != format!("runner:{}", principal.install_id)
        || claims.org_id != principal.org_id.as_str()
        || claims.htm != "POST"
        || claims.htu != format!("/runner/v1/proposals/{proposal}/approve")
        || claims.principal != "human"
        || claims.session_hash.is_none()
        || !claims.scopes.iter().any(|scope| scope == "runner:admin")
        || !matches!(claims.org_role.as_str(), "owner" | "admin")
    {
        return Err(denied);
    }
    let snapshot = backends
        .directory()
        .snapshot(&principal.org_id)
        .await
        .map_err(storage)?;
    let user: UserId = claims.user_id.parse().map_err(|_| denied)?;
    if !snapshot
        .users
        .get(&user)
        .is_some_and(|user| user.active && matches!(user.role, OrgRole::Owner | OrgRole::Admin))
    {
        return Err(denied);
    }
    let store = backends.runners();
    let approval = store
        .group_projects_proposal(&principal.install_id, proposal, wall)
        .await
        .map_err(runner_error)?
        .filter(|approval| *approval == signed)
        .ok_or(denied)?;
    if store
        .group_projects_applied(&principal.org_id, proposal)
        .await
        .map_err(runner_error)?
    {
        return Ok((204, Value::Null));
    }
    let projects = group_projects(approval.change, &snapshot)?;
    store
        .set_group_projects(
            &principal.org_id,
            &approval.group,
            &projects,
            user.as_str(),
            wall,
            Some(proposal),
        )
        .await
        .map_err(runner_error)?;
    Ok((204, Value::Null))
}

/// `POST /v1/runner-installs/register` (bootstrap token).
pub(crate) async fn register<B: Backends>(
    backends: &B,
    r: &Request,
    bootstrap: &str,
) -> Result<(u16, Value), Error> {
    let request: RunnerRegisterRequest = decode(r)?;
    if !RUNNER_CONTRACT_VERSIONS.contains(&request.contract_version) {
        return Err((422, "runner.contract_unsupported"));
    }
    validate_url(&request.url, backends.runner_private_networks()).map_err(|code| (422, code))?;
    let directory_token = secret(backends, RunnerSecretKind::Directory)?;
    let release_token = secret(backends, RunnerSecretKind::Release)?;
    let join_token = secret(backends, RunnerSecretKind::Join)?;
    let install = backends
        .runners()
        .register(
            &token_hash(bootstrap),
            NewInstall {
                id: id(backends, "ri_")?,
                url: request.url,
                version: request.version,
                contract_version: request.contract_version,
                vault_identity_key: request
                    .vault_identity_key
                    .map(vault_identity_key)
                    .transpose()?,
                directory: token_hash(&directory_token),
                release: token_hash(&release_token),
                join: token_hash(&join_token),
            },
            backends.wall_clock_ms(),
        )
        .await
        .map_err(runner_error)?;
    let view = RunnerRegisteredView {
        install_id: install.id,
        directory_token,
        release_token,
        join_token,
    };
    Ok((201, serde_json::to_value(view).map_err(storage)?))
}

/// `POST /v1/runner-installs/{ri}/runners` (join token).
pub(crate) async fn join<B: Backends>(
    backends: &B,
    r: &Request,
    install: &RunnerInstallId,
    join: &str,
) -> Result<(u16, Value), Error> {
    let request: RunnerJoinRequest = decode(r)?;
    if request.name.trim().is_empty() || request.name.len() > 128 || request.group_name.len() > 128
    {
        return Err((422, "request.invalid"));
    }
    let claim_token = secret(backends, RunnerSecretKind::Claim)?;
    let runner_id = backends
        .runners()
        .join(
            install,
            &token_hash(join),
            NewRunner {
                kind: request.kind.unwrap_or_default(),
                id: id(backends, "rn_")?,
                name: request.name,
                group_id: request.group_id,
                group_name: request.group_name,
                version: request.version,
                claim: token_hash(&claim_token),
            },
            backends.wall_clock_ms(),
        )
        .await
        .map_err(runner_error)?;
    let view = RunnerJoinedView {
        runner_id,
        claim_token,
    };
    Ok((201, serde_json::to_value(view).map_err(storage)?))
}

/// `PUT|DELETE /v1/runner-installs/{ri}/agents/{agent_id}` (directory
/// token): sync one agent's current version into the directory.
pub(crate) async fn agent<B: Backends>(
    backends: &B,
    r: &Request,
    principal: &RunnerPrincipal,
    agent_id: &str,
) -> Result<(u16, Value), Error> {
    use runbook_core::agent_directory::{AgentDirectory, validate_entry};
    let store = backends.runners();
    if r.method == "DELETE" {
        store
            .remove_agent(&principal.install_id, agent_id)
            .await
            .map_err(runner_error)?;
        return Ok((204, Value::Null));
    }
    let entry: AgentDirectoryEntry = decode(r)?;
    validate_entry(agent_id, &entry).map_err(runner_error)?;
    store
        .upsert_agent(&principal.install_id, &entry, backends.wall_clock_ms())
        .await
        .map_err(runner_error)?;
    Ok((204, Value::Null))
}

/// A release name as a runner reports it: 1 to 64 of `A-Z a-z 0-9 _ . + -`.
fn release_name(version: &str) -> bool {
    (1..=64).contains(&version.len())
        && version
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'.' | b'+' | b'-'))
}

/// `POST /v1/runner-installs/{ri}/heartbeat` (directory token).
pub(crate) async fn heartbeat<B: Backends>(
    backends: &B,
    r: &Request,
    principal: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    let request: RunnerHeartbeatRequest = decode(r)?;
    if request.runners.iter().any(|runner| {
        runner.function_restrictions.as_ref().is_some_and(|limits| {
            runner.functions.is_some()
                || limits
                    .environments
                    .as_ref()
                    .is_some_and(|pins| pins.len() > 128)
                || limits.bindings.as_ref().is_some_and(|projects| {
                    projects.len() > 100 || projects.values().any(|list| list.len() > 100)
                })
                || serde_json::to_vec(limits).map_or(true, |body| body.len() > 256 * 1024)
        }) || runner.functions.as_ref().is_some_and(|c| {
            c.catalog.len() > 128
                || c.environments.len() > 128
                || c.bindings.len() > 100
                || c.bindings.values().any(|list| list.len() > 100)
                || serde_json::to_vec(c).map_or(true, |body| body.len() > 256 * 1024)
        })
    }) {
        return Err((422, "runner.function_capability_limit"));
    }
    // The install's and each runner's release replace the recorded ones (upgrades): a release name only.
    let versions = std::iter::once(&request.version)
        .chain(request.runners.iter().map(|runner| &runner.version));
    if versions.flatten().any(|version| !release_name(version)) {
        return Err((422, "request.invalid"));
    }
    backends
        .runners()
        .heartbeat(&principal.install_id, &request, backends.wall_clock_ms())
        .await
        .map_err(runner_error)?;
    Ok((204, json!(null)))
}
