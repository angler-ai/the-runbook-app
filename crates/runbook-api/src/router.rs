//! The API router translates an owned [`Request`] to a [`Response`].
//! Transport limits, auth proxying, event streams, and the user-content
//! origin are handled by the server.
use crate::{
    Credential, Request,
    authoring::{AuthoringLimits, AuthoringService},
    backends::Backends,
    discovery::DiscoveryConfig,
    evidence::UploadSettings,
    problem::Response,
};
use runbook_model::UploadLimits;
use serde_json::{Value, json};
use std::{future::Future, pin::Pin};

/// True when the presented bearer secret is a Git sync (`trb_gsy_`) token.
fn git_sync_token(credential: &Option<Credential>) -> bool {
    let secret = match credential {
        Some(Credential::Bearer(secret)) => secret.as_str(),
        Some(Credential::ResolvedBearer(secret, _)) => secret.as_str(),
        _ => return false,
    };
    runbook_core::credentials::parse_secret(secret)
        .is_ok_and(|(kind, _)| kind == runbook_core::credentials::TokenKind::GitSync)
}

/// The route families a Git sync token may call: mirror pull reads, the
/// organization project list, identity, capability probe, and sync dry runs.
fn git_sync_allowed(method: &str, path: &str, body: &Value) -> bool {
    let get = method == "GET";
    (get && path == "/v1/meta")
        || (get && path == "/v1/me")
        || (get && crate::directory::match_path("/v1/orgs/{org}/projects", path).is_some())
        || (get && crate::directory::match_path("/v1/projects/{p}/runbooks", path).is_some())
        || (get
            && crate::directory::match_path("/v1/runbooks/{rb}/versions/{version}", path).is_some())
        || (get
            && crate::directory::match_path(
                "/v1/projects/{p}/functions/{name}/versions/{number}",
                path,
            )
            .is_some())
        || (get && crate::directory::match_path("/v1/projects/{p}/skills/{hash}", path).is_some())
        || (method == "POST"
            && crate::directory::match_path("/v1/projects/{p}/sync", path).is_some()
            && body.get("dry_run").and_then(Value::as_bool) == Some(true))
}

/// AUTH2: sign-in is configured (device login, the registration hook and
/// discovery's sign-in methods exist).
#[derive(Clone, Debug, Default)]
pub struct SignIn {
    /// D45 registration domains; empty allows any.
    pub allowed_domains: Vec<String>,
}

/// What the router needs from the host's configuration.
#[derive(Clone)]
pub struct RouterConfig {
    pub discovery: DiscoveryConfig,
    pub authoring: AuthoringLimits,
    pub uploads: UploadSettings,
    /// The upload limits `/v1/meta` advertises (the pipeline's caps
    /// included, so clients shrink first).
    pub upload_limits: UploadLimits,
    pub sign_in: Option<SignIn>,
}

pub struct Router<B> {
    pub backends: B,
    pub config: RouterConfig,
}

impl<B: Backends> Router<B> {
    pub fn new(backends: B, config: RouterConfig) -> Self {
        Self { backends, config }
    }

    /// AUTH2 `POST /internal/can-register`, for a host that has already
    /// established the caller is its auth service (natively loopback plus
    /// the per-boot secret). Without sign-in
    /// it does not exist.
    pub async fn can_register(&self, request: Request) -> Response {
        match &self.config.sign_in {
            Some(sign_in) if request.path == crate::session::CAN_REGISTER => {
                crate::session::can_register(&self.backends, &sign_in.allowed_domains, request)
                    .await
            }
            Some(_) if request.path == crate::mfa::INTERNAL_POLICY && request.method == "POST" => {
                crate::mfa::internal_policy(&self.backends, request).await
            }
            _ => Response::error(404, "resource.not_found", &request.request_id),
        }
    }

    /// Answer one API request.
    pub async fn handle(&self, mut request: Request) -> Response {
        // Git sync mirror tokens reach only the pull and dry-run routes.
        // The secret prefix identifies the kind without a store lookup;
        // handlers still authenticate the record on allowed routes.
        if git_sync_token(&request.credential)
            && !git_sync_allowed(&request.method, &request.path, &request.body)
        {
            return Response::error(403, "auth.forbidden", &request.request_id);
        }
        // `/internal/*` is the host's own services' only, through their own
        // entry points ([`Router::can_register`]); a host that forwards
        // every path still exposes none of it.
        if request.path.starts_with("/internal/") {
            return Response::error(404, "resource.not_found", &request.request_id);
        }
        // Later-plans rule 5: a planned operation answers 501 before any
        // authentication. The native host also checks before reading the
        // body; this keeps every host's answer the same.
        if crate::planned::recognizes(&request.method, &request.path) {
            let (status, code) = crate::planned::NOT_IMPLEMENTED;
            return Response::error(status, code, &request.request_id);
        }
        // F45: a body from a caller with no credential is refused before
        // any route (except the refresh route and the device grant, whose
        // bodies are the credential). The native host decides it from the
        // headers before reading the body; a host without that check gets
        // the same answer here.
        if request.credential.is_none()
            && !request.body.is_null()
            && crate::runner_oauth::credential_id(&request.path).is_none()
            && crate::http::anonymous_body_refused(&request.method, &request.path)
        {
            return Response::error(401, "auth.required", &request.request_id);
        }
        let is_meta = request.method == "GET" && request.path == "/v1/meta";
        let is_discovery = request.method == "GET" && request.path == "/.well-known/runbook";
        // D45/D46: link a session on first use and build its principal.
        if let Some(Credential::Session(session)) = request.credential.as_mut()
            && let Err((status, code)) =
                Box::pin(crate::session::link(&self.backends, session)).await
        {
            return Response::error(status, code, &request.request_id);
        }
        if let Some(id) = crate::runner_oauth::credential_id(&request.path)
            && request.method == "GET"
        {
            return Box::pin(crate::runner_oauth::callback(&self.backends, &request, id)).await;
        }
        // Keep the pending denial inside the boxed MFA future. Otherwise
        // the router holds a full response alongside the session across await.
        if let Some(response) = Box::pin(async {
            let denied = crate::mfa::gate(&self.backends, &mut request).await;
            crate::mfa::runner_proposal(&self.backends, &request, denied.as_ref())
                .await
                .or(denied)
        })
        .await
        {
            return response;
        }
        let mut response = self.dispatch(request).await;
        if response.status == 200 {
            if is_discovery {
                self.enrich_discovery(&mut response.body);
            }
            if is_meta {
                self.enrich_meta(&mut response.body);
            }
        }
        response
    }

    /// Each area's future is boxed: their state machines differ in size by
    /// tens of kilobytes, and an unboxed `match` would make every request's
    /// future as large as the largest (CF0 review 3: the worker's stack, and
    /// wasm's, are small).
    fn dispatch(&self, r: Request) -> Pin<Box<dyn Future<Output = Response> + '_>> {
        let b = &self.backends;
        let v07_formats = self.config.authoring.v07_formats;
        // R0-2: a runner token reaches only its allow-list.
        if crate::runner_access::is_runner(&r) {
            return Box::pin(crate::runner_access::handle(b, r));
        }
        let execution = crate::execution_access::is_execution(&r);
        match area(&r.method, &r.path, execution) {
            // Only [`Router::can_register`] answers it; `handle` never gets here.
            Area::CanRegister => Box::pin(std::future::ready(Response::error(
                404,
                "resource.not_found",
                &r.request_id,
            ))),
            Area::Assistant => Box::pin(b.assistant(self.config.clone(), r)),
            Area::Device => match &self.config.sign_in {
                Some(_) => Box::pin(crate::device::handle(b, &self.config.discovery.origin, r)),
                None => Box::pin(std::future::ready(Response::error(
                    404,
                    "resource.not_found",
                    &r.request_id,
                ))),
            },
            Area::Invitations => Box::pin(crate::invitations::handle(b, r)),
            Area::Runners => Box::pin(crate::runners::handle(b, r)),
            Area::Docs => Box::pin(crate::docs::handle(b, r)),
            Area::Memory => Box::pin(crate::memory::handle(b, r)),
            Area::Archives => Box::pin(async move {
                crate::archives::ArchiveService {
                    directory: b.directory(),
                    credentials: b.credentials(),
                    backend: b.archives(),
                }
                .handle(r)
                .await
            }),
            Area::Evidence => Box::pin(crate::evidence::handle(b, &self.config.uploads, r)),
            Area::ExecutionCredentials => Box::pin(crate::execution_credentials::handle(b, r)),
            Area::ExecutionAccess => Box::pin(crate::execution_access::handle(b, r)),
            Area::Tokens => Box::pin(crate::tokens::handle(b, r)),
            Area::UniversalSearch => Box::pin(crate::universal::handle(b, r)),
            Area::Schedules => Box::pin(crate::schedules::handle(b, r)),
            Area::SlackApps => Box::pin(crate::slack_apps::handle(b, r)),
            Area::Slack => Box::pin(crate::slack::handle(b, r)),
            Area::SlackEvents => Box::pin(crate::slack_events::handle(b, r)),
            Area::SlackInteractions => Box::pin(crate::slack_app::handle(b, r)),
            Area::Pictures => Box::pin(crate::pictures::handle(b, r)),
            Area::Analytics => Box::pin(crate::analytics::handle(b, r)),
            Area::OrgSecurity => Box::pin(async move {
                if r.method == "POST" {
                    crate::mfa::owner_reset(b, &r).await
                } else {
                    crate::mfa::org_security(b, &r, v07_formats).await
                }
            }),
            Area::Me => Box::pin(crate::me::handle(b, r, v07_formats)),
            Area::MeTasks => Box::pin(crate::me_tasks::handle(b, r)),
            Area::StepReads => Box::pin(crate::step_reads::handle(b, r)),
            Area::Webhooks => Box::pin(async move {
                let service = crate::webhooks::WebhookService {
                    directory: b.directory(),
                    credentials: b.credentials(),
                    store: b.webhooks(),
                    host: b.webhook_host(),
                };
                if crate::webhooks::recognizes_triggers(&r.path) {
                    service.handle_triggers(b, r).await
                } else if crate::webhooks::recognizes_function_targets(&r.path) {
                    service.handle_function_targets(b, r).await
                } else {
                    service.handle(r).await
                }
            }),
            Area::Actors => Box::pin(async move {
                crate::actors::ActorService {
                    v07_formats,
                    directory: b.directory(),
                    credentials: b.credentials(),
                    backend: crate::actor_store::StoreActorBackend {
                        backends: b.clone(),
                    },
                    evidence_schemes: vec![],
                }
                .handle(r)
                .await
            }),
            Area::TriggerCalls => Box::pin(crate::trigger_calls::handle(
                b,
                &self.config.discovery.origin,
                r,
            )),
            Area::Executions => Box::pin(async move {
                crate::executions::ExecutionService {
                    v07_formats,
                    directory: b.directory(),
                    credentials: b.credentials(),
                    backend: b.executions(),
                    origin: self.config.discovery.origin.clone(),
                }
                .handle(r)
                .await
            }),
            Area::Authoring => Box::pin(async move {
                if crate::authoring::handles_git(&r) {
                    return b
                        .git_authoring(&r, &self.config.authoring)
                        .await
                        .unwrap_or_else(|| {
                            Response::error(
                                503,
                                runbook_model::git_error::UNAVAILABLE,
                                &r.request_id,
                            )
                        });
                }
                let service = AuthoringService::new(
                    b.directory(),
                    b.credentials(),
                    b.authoring(),
                    self.config.authoring.clone(),
                );
                if crate::authoring::functions::recognizes(&r.path) {
                    return Box::pin(service.handle_function(b, &r, &self.config.discovery.origin))
                        .await;
                }
                service.handle(r).await
            }),
            Area::Directory if crate::org_audit::recognizes(&r.path) => {
                Box::pin(crate::org_audit::handle(b, r))
            }
            Area::Directory => Box::pin(async move {
                let mut service = crate::Service::new(
                    b.directory(),
                    b.credentials(),
                    self.config.discovery.clone(),
                );
                service.v07_formats = v07_formats;
                service.handle(r).await
            }),
        }
    }

    /// AUTH2/AUTH3: the sign-in methods and the device endpoint.
    fn enrich_discovery(&self, body: &mut Value) {
        if self.config.sign_in.is_some() {
            body["auth"]["methods"] = json!(self.backends.auth_methods());
            body["auth"]["device_authorization_endpoint"] = json!(format!(
                "{}{}",
                self.config.discovery.origin,
                crate::device::CODE
            ));
        }
    }

    /// What this deployment serves and its limits.
    fn enrich_meta(&self, body: &mut Value) {
        let limits = &self.config.authoring;
        body["capabilities"]["executions"] = json!(true);
        body["capabilities"]["authoring"] = json!(true);
        body["capabilities"]["recovery"] = json!(self.backends.v06_formats_enabled());
        body["capabilities"]["v07_formats"] = json!(limits.v07_formats);
        body["capabilities"]["functions"] = json!(true);
        body["capabilities"]["function_webhook_targets"] = json!(true);
        body["capabilities"]["webhook_status_filters"] = json!(true);
        body["capabilities"]["skills"] = json!(true);
        body["capabilities"]["mcp"] = json!(true);
        body["limits"]["source_bytes"] = json!(limits.source_bytes);
        body["limits"]["skill_bundle_bytes"] = if limits.skill_bytes == u64::MAX {
            Value::Null
        } else {
            json!(limits.skill_bytes)
        };
        body["capabilities"]["uploads"] = json!(self.config.uploads.enabled);
        body["limits"]["uploads"] =
            serde_json::to_value(&self.config.upload_limits).unwrap_or_default();
    }
}

/// Which part of the API answers a request. Decided from the method, the
/// path and whether the bearer is an execution credential (D32: those never
/// reach the person-facing handlers of a path they share), in this order.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash)]
pub enum Area {
    /// Auth-service internal routes gated by the host.
    CanRegister,
    Device,
    /// The runner's core routes (registry, directory, grants, JWKS).
    Runners,
    Invitations,
    Memory,
    Docs,
    Archives,
    Evidence,
    ExecutionCredentials,
    /// D32: an execution credential's step-at-a-time allow-list.
    ExecutionAccess,
    Tokens,
    Analytics,
    Assistant,
    OrgSecurity,
    Me,
    Schedules,
    Slack,
    /// SLACK1 stage 2: Slack's signed button clicks.
    SlackApps,
    SlackEvents,
    SlackInteractions,
    Pictures,
    UniversalSearch,
    MeTasks,
    StepReads,
    Webhooks,
    Actors,
    /// LANG9b: a call to a webhook trigger, which signs or brings a token.
    TriggerCalls,
    Executions,
    Authoring,
    /// The directory service: discovery, meta, orgs, projects, variables,
    /// validation, and the 404 of every unknown path.
    Directory,
}

pub fn area(method: &str, path: &str, execution_bearer: bool) -> Area {
    if matches!(
        path,
        crate::session::CAN_REGISTER | crate::mfa::INTERNAL_POLICY
    ) {
        Area::CanRegister
    } else if crate::device::recognizes(method, path) {
        Area::Device
    } else if crate::runners::recognizes(path) || crate::runner_access::is_function_route(path) {
        Area::Runners
    } else if crate::invitations::recognizes(path) {
        Area::Invitations
    } else if crate::memory::recognizes(path) {
        Area::Memory
    } else if crate::archives::recognizes(path) {
        Area::Archives
    } else if crate::evidence::recognizes(path) {
        Area::Evidence
    } else if crate::execution_credentials::recognizes(path) {
        Area::ExecutionCredentials
    } else if execution_bearer {
        Area::ExecutionAccess
    } else if crate::docs::recognizes(method, path) {
        Area::Docs
    } else if crate::tokens::recognizes(path) {
        Area::Tokens
    } else if crate::universal::recognizes(path) {
        Area::UniversalSearch
    } else if crate::slack_apps::recognizes(path) {
        Area::SlackApps
    } else if crate::slack_events::recognizes(path) {
        Area::SlackEvents
    } else if crate::slack_app::recognizes(path) {
        Area::SlackInteractions
    } else if crate::directory::match_path(crate::schedules::PATH, path).is_some() {
        Area::Schedules
    } else if crate::slack::recognizes(path) {
        Area::Slack
    } else if crate::pictures::recognizes(path) {
        Area::Pictures
    } else if (matches!(method, "GET" | "PUT")
        && [crate::mfa::ORG_SECURITY, crate::mfa::AGENT_ACTIONS]
            .iter()
            .any(|pattern| crate::directory::match_path(pattern, path).is_some()))
        || (method == "POST"
            && crate::directory::match_path(crate::mfa::OWNER_RESET, path).is_some())
    {
        Area::OrgSecurity
    } else if runbook_model::assistant_api::ROUTES.iter().any(|route| {
        route.method == method && crate::directory::match_path(route.path, path).is_some()
    }) {
        Area::Assistant
    } else if crate::analytics::recognizes(path) {
        Area::Analytics
    } else if crate::me::recognizes(path) {
        Area::Me
    } else if path == crate::me_tasks::PATH {
        Area::MeTasks
    } else if crate::step_reads::recognizes(path)
        || crate::step_reads::recognizes_logs(method, path)
    {
        Area::StepReads
    } else if crate::trigger_calls::recognizes(method, path) {
        Area::TriggerCalls
    } else if crate::webhooks::recognizes(path) || crate::webhooks::recognizes_triggers(path) {
        Area::Webhooks
    } else if crate::actors::recognizes(method, path) {
        Area::Actors
    } else if crate::executions::recognizes(path) {
        Area::Executions
    } else if crate::authoring::recognizes(path) || crate::authoring::functions::recognizes(path) {
        Area::Authoring
    } else {
        Area::Directory
    }
}

#[cfg(test)]
mod git_sync_allowlist_tests {
    use super::{git_sync_allowed, git_sync_token};
    use crate::Credential;
    use runbook_core::credentials::{TokenKind, encode_secret};
    use serde_json::json;

    #[test]
    fn prefix_identifies_git_sync_tokens() {
        let secret = encode_secret(TokenKind::GitSync, [7; 32]);
        assert!(git_sync_token(&Some(Credential::Bearer(secret))));
        let pat = encode_secret(TokenKind::Personal, [7; 32]);
        assert!(!git_sync_token(&Some(Credential::Bearer(pat))));
        assert!(!git_sync_token(&None));
    }

    #[test]
    fn allowlist_covers_pull_and_dry_run_only() {
        for (method, path) in [
            ("GET", "/v1/meta"),
            ("GET", "/v1/me"),
            ("GET", "/v1/orgs/org_1/projects"),
            ("GET", "/v1/projects/ops/runbooks"),
            ("GET", "/v1/runbooks/rb_1/versions/3"),
            ("GET", "/v1/projects/ops/functions/work/versions/2"),
            ("GET", "/v1/projects/ops/skills/abc123"),
        ] {
            assert!(
                git_sync_allowed(method, path, &json!(null)),
                "{method} {path}"
            );
        }
        assert!(git_sync_allowed(
            "POST",
            "/v1/projects/ops/sync",
            &json!({"dry_run": true})
        ));
        for (method, path, body) in [
            ("POST", "/v1/projects/ops/sync", json!({"dry_run": false})),
            ("POST", "/v1/projects/ops/sync", json!({})),
            ("POST", "/v1/projects/ops/git/reviews/b/decision", json!({})),
            ("GET", "/v1/projects/ops/git/proposals", json!(null)),
            ("POST", "/v1/projects/ops/git/proposals/p/report", json!({})),
            ("GET", "/v1/projects/ops/git/status", json!(null)),
            ("GET", "/v1/executions/exe_1", json!(null)),
            ("POST", "/v1/executions", json!({})),
            ("GET", "/v1/tokens", json!(null)),
            ("POST", "/v1/tokens", json!({"kind": "git_sync"})),
            ("POST", "/v1/projects/ops/skills", json!({})),
            ("POST", "/v1/projects/ops/functions", json!({})),
            ("GET", "/v1/runbooks/rb_1/draft", json!(null)),
            ("GET", "/v1/orgs/org_1/git-publish-policy", json!(null)),
        ] {
            assert!(!git_sync_allowed(method, path, &body), "{method} {path}");
        }
    }
}
