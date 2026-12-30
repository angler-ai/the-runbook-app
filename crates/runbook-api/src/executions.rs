//! Public execution entry points. Authorization always precedes replay and data reads.
use crate::{Request, problem::Response};
use runbook_core::{catalog::TenantScope, credentials::*, directory_operations::*};
use runbook_model::*;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::future::Future;

#[derive(Debug)]
pub struct ExecutionApiError {
    pub status: u16,
    pub code: &'static str,
    pub diagnostics: Vec<Diagnostic>,
    pub recovery_target: Option<Value>,
}
impl ExecutionApiError {
    pub fn new(status: u16, code: &'static str) -> Self {
        Self {
            status,
            code,
            diagnostics: vec![],
            recovery_target: None,
        }
    }
}
/// The durable adapter rechecks this identity inside the atomic start transaction.
#[derive(Clone, Debug)]
pub struct StartIdentity {
    pub key: String,
    pub principal: String,
    pub request_hash: [u8; 32],
}
/// Reruns preserve initial fields and may replace the input map.
pub struct RerunInvocation {
    pub original: ExecutionId,
    pub inputs: Option<Data>,
    pub execution_id: ExecutionId,
    pub version: Option<VersionSelector>,
    pub identity: StartIdentity,
    pub project_vars: Data,
    pub url: String,
}
pub struct StartInvocation {
    pub schedule_tick_ms: Option<i64>,
    pub webhook_sponsor: Option<runbook_model::UserId>,
    pub execution_id: ExecutionId,
    pub request: StartRequest,
    pub identity: StartIdentity,
    pub project_vars: Data,
    pub url: String,
}
/// Non-Send backend boundary. No HTTP-specific replay table: implementations use
/// the StartStore's atomic start/replay and its immutable initial outcome.
pub struct CommentQuery<'a> {
    pub actor: Option<(&'a UserId, runbook_core::credentials::ActorKind)>,
    pub step: Option<&'a StepRunId>,
    pub cursor: Option<&'a str>,
    pub runner: bool,
    pub mutation: Option<runbook_core::comments::Mutation>,
}
pub struct DraftInvocation {
    pub id: ExecutionId,
    pub runbook: RunbookId,
    pub revision: u64,
    pub publication: runbook_core::publish::PreparedPublication,
    pub inputs: Data,
    pub fields: Data,
    pub project_vars: Data,
    pub identity: StartIdentity,
    pub url: String,
}
pub trait ExecutionBackend {
    fn start_test(
        &self,
        _scope: &TenantScope,
        _draft: DraftInvocation,
    ) -> impl Future<Output = Result<ExecutionView, ExecutionApiError>> {
        async { Err(ExecutionApiError::new(409, "test.disabled")) }
    }
    /// The steps a test of this draft would block, without starting it.
    fn check_test(
        &self,
        _scope: &TenantScope,
        _snapshot: &[u8],
    ) -> impl Future<Output = Result<Vec<runbook_model::DraftTestBlock>, ExecutionApiError>> {
        async { Err(ExecutionApiError::new(409, "test.disabled")) }
    }

    fn comments(
        &self,
        _scope: &TenantScope,
        _id: &ExecutionId,
        _q: CommentQuery<'_>,
    ) -> impl Future<Output = Result<Value, ExecutionApiError>> {
        async { Ok(json!({"untrusted_comments":[]})) }
    }

    fn metrics(
        &self,
        _scope: &TenantScope,
        _book: &str,
        _query: run_metrics::MetricsQuery,
    ) -> impl Future<Output = Result<Value, ExecutionApiError>> {
        async { Err(ExecutionApiError::new(503, "storage.unavailable")) }
    }
    fn search(
        &self,
        scope: &TenantScope,
        query: crate::search::SearchQuery,
        origin: &str,
    ) -> impl Future<Output = Result<Value, ExecutionApiError>>;

    fn execution_project(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<Option<ProjectId>, ExecutionApiError>>;
    /// ARC2: whether a deleted run kept its summary row (retention deleted
    /// only its live detail; the run lives on in its daily archive).
    fn summary_retained(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<bool, ExecutionApiError>>;
    /// Only checked after read authorization against the tombstone.
    fn expired_test(
        &self,
        _scope: &TenantScope,
        _execution: &ExecutionId,
    ) -> impl Future<Output = Result<bool, ExecutionApiError>> {
        async { Ok(false) }
    }
    /// Org-scoped lookup retained after execution_owner is removed.
    fn tombstone_project(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<Option<ProjectId>, ExecutionApiError>>;
    fn find_replay(
        &self,
        scope: &TenantScope,
        identity: &StartIdentity,
    ) -> impl Future<Output = Result<Option<ExecutionView>, ExecutionApiError>>;
    fn start(
        &self,
        scope: &TenantScope,
        invocation: StartInvocation,
    ) -> impl Future<Output = Result<ExecutionView, ExecutionApiError>>;
    /// LANG9b: the latest published version of `runbook` (an ID or slug)
    /// and its triggers; `None` when it has no published version.
    fn published_triggers(
        &self,
        scope: &TenantScope,
        runbook: &str,
    ) -> impl Future<
        Output = Result<
            Option<(
                runbook_core::triggers::PublishedVersion,
                std::rc::Rc<runbook_spec::ir::Triggers>,
            )>,
            ExecutionApiError,
        >,
    >;
    fn read(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<ExecutionView, ExecutionApiError>>;
    fn continuation_enabled(&self) -> bool {
        false
    }
    fn preview_continuation(
        &self,
        _scope: &TenantScope,
        _source: &ExecutionId,
        _dest: ExecutionId,
        _url: String,
    ) -> impl Future<Output = Result<ContinuationView, ExecutionApiError>> {
        std::future::ready(Err(ExecutionApiError::new(404, "resource.not_found")))
    }
    fn continue_run(
        &self,
        _scope: &TenantScope,
        _source: &ExecutionId,
        _dest: ExecutionId,
        _url: String,
        _identity: StartIdentity,
        _sequence: u64,
    ) -> impl Future<Output = Result<ExecutionView, ExecutionApiError>> {
        std::future::ready(Err(ExecutionApiError::new(404, "resource.not_found")))
    }
    fn rerun_form(
        &self,
        scope: &TenantScope,
        original: &ExecutionId,
        version: Option<VersionSelector>,
    ) -> impl Future<Output = Result<RerunForm, ExecutionApiError>>;
    fn rerun(
        &self,
        scope: &TenantScope,
        invocation: RerunInvocation,
    ) -> impl Future<Output = Result<ExecutionView, ExecutionApiError>>;
    /// B8d: the live or terminal execution document from one revision.
    fn report(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<ExecutionDocumentView, ExecutionApiError>>;
    /// The Markdown export of the same document (D34).
    fn report_markdown(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<String, ExecutionApiError>>;
    /// REP2: the JUnit XML export of the same document, people named and
    /// the custom report only once terminal (D34).
    fn report_junit(
        &self,
        scope: &TenantScope,
        execution: &ExecutionId,
    ) -> impl Future<Output = Result<String, ExecutionApiError>>;
}
#[derive(Clone)]
pub struct ExecutionService<D, C, B> {
    pub v07_formats: bool,
    pub directory: D,
    pub credentials: C,
    pub backend: B,
    pub origin: String,
}
/// A report download named after its run, `exe_…-report.<extension>`. The
/// id already parsed as an execution id; the filter keeps the header safe
/// whatever the path held.
fn report_attachment(
    path: &str,
    content_type: &'static str,
    extension: &str,
    bytes: Vec<u8>,
) -> crate::problem::Attachment {
    let id: String = crate::directory::match_path("/v1/executions/{exe}/report", path)
        .and_then(|params| params.get("exe").cloned())
        .unwrap_or_default()
        .chars()
        .filter(|c| c.is_ascii_alphanumeric() || *c == '_' || *c == '-')
        .collect();
    let stem = if id.is_empty() {
        "execution".into()
    } else {
        id
    };
    crate::problem::Attachment {
        content_type,
        filename: format!("{stem}-report.{extension}"),
        bytes,
        inline: false,
    }
}
pub fn recognizes(path: &str) -> bool {
    EXECUTION_ROUTES
        .iter()
        .any(|r| crate::directory::match_path(r.path, path).is_some())
}
impl<D: DirectoryOperations, C: CredentialStore, B: ExecutionBackend> ExecutionService<D, C, B> {
    pub async fn handle(&self, r: Request) -> Response {
        let format = if r.path.ends_with("/report") {
            r.query.get("format").map(String::as_str)
        } else {
            None
        };
        match self.dispatch(&r).await {
            Ok((status, Value::String(text))) if format == Some("markdown") => {
                Response::markdown(status, text, &r.request_id)
            }
            // REP2: `junit` dispatches the XML, `pdf` the Markdown it renders.
            Ok((status, Value::String(text))) if format == Some("junit") => Response::attachment(
                status,
                report_attachment(&r.path, "application/xml", "xml", text.into_bytes()),
                &r.request_id,
            ),
            Ok((status, Value::String(text))) if format == Some("pdf") => Response::attachment(
                status,
                report_attachment(
                    &r.path,
                    "application/pdf",
                    "pdf",
                    runbook_report_pdf::render_pdf(&text),
                ),
                &r.request_id,
            ),
            Ok((status, view)) => Response::json(status, json!(view), &r.request_id),
            Err(e) => {
                let mut out = Response::error(e.status, e.code, &r.request_id);
                out.body["errors"] = json!(e.diagnostics);
                if let Some(target) = e.recovery_target {
                    out.body["detail"] = json!(format!(
                        "Review step {} before continuing.",
                        target["path"].as_str().unwrap_or_default()
                    ));
                    out.body["recovery_target"] = target;
                }
                if e.code == "continuation.disabled" {
                    out.body["detail"] = json!(
                        "Continue is disabled. Set RUNBOOK_ENABLE_V06_FORMATS=1 on the server to enable it."
                    );
                }
                out
            }
        }
    }
    pub async fn authorize_events(
        &self,
        r: &Request,
    ) -> Result<(TenantScope, ExecutionId), ExecutionApiError> {
        let params = crate::directory::match_path("/v1/executions/{exe}/events", &r.path)
            .ok_or_else(|| ExecutionApiError::new(404, "resource.not_found"))?;
        let (scope, _, _) = self
            .authorize_target(r, &params, Scope::ExecutionsRead, true)
            .await?;
        let id = params["exe"]
            .parse()
            .map_err(|_| ExecutionApiError::new(404, "resource.not_found"))?;
        Ok((scope, id))
    }
    async fn authorize_target(
        &self,
        r: &Request,
        params: &std::collections::BTreeMap<String, String>,
        scope: Scope,
        include_tombstones: bool,
    ) -> Result<(TenantScope, Principal, bool), ExecutionApiError> {
        let error = ExecutionApiError::new;
        let record = r.credential_record(&self.credentials).await.map_err(|e| {
            let (status, code) = e.status();
            error(status, code)
        })?;
        let now = self
            .directory
            .current_time_ms()
            .await
            .map_err(|_| error(503, "storage.unavailable"))?;
        if record.validate().is_err()
            || record.revoked_at.is_some()
            || record.expires_at.is_some_and(|t| t <= now)
        {
            return Err(error(401, "auth.invalid_credential"));
        }
        let snapshot = self
            .directory
            .snapshot(&record.org_id)
            .await
            .map_err(|_| error(503, "storage.unavailable"))?;
        if let Some(crate::Credential::Session(session)) = &r.credential
            && let runbook_core::credentials::CredentialPrincipal::User { user_id, .. } =
                &record.principal
            && let Some(user) = snapshot.users.get(user_id)
            && crate::mfa::partial(session, snapshot.security, user.role, now)
        {
            return Err(error(403, "auth.mfa_required"));
        }
        let execution = params
            .get("exe")
            .map(|id| {
                id.parse::<ExecutionId>()
                    .map_err(|_| error(404, "resource.not_found"))
            })
            .transpose()?;
        let mut expired = false;
        let project = if let Some(execution) = &execution {
            let lookup_scope = TenantScope {
                org_id: record.org_id.clone(),
                project_id: snapshot
                    .projects
                    .keys()
                    .next()
                    .cloned()
                    .ok_or_else(|| error(404, "resource.not_found"))?,
            };
            match self
                .backend
                .execution_project(&lookup_scope, execution)
                .await?
            {
                Some(project) => project,
                None if include_tombstones => {
                    expired = true;
                    self.backend
                        .tombstone_project(&lookup_scope, execution)
                        .await?
                        .ok_or_else(|| error(404, "resource.not_found"))?
                }
                None => return Err(error(404, "resource.not_found")),
            }
        } else {
            let name = params.get("project").unwrap_or_else(|| &params["p"]);
            snapshot
                .projects
                .values()
                .find(|p| p.id.as_str() == name || p.slug == *name)
                .map(|p| p.id.clone())
                .ok_or_else(|| error(404, "resource.not_found"))?
        };
        let principal = authorize(&record, &snapshot, now, &project, scope).map_err(|e| {
            if expired {
                return error(404, "resource.not_found");
            }
            match e {
                AuthError::Forbidden => error(
                    403,
                    if record.scopes.contains(&scope) {
                        "auth.forbidden"
                    } else {
                        "auth.scope_missing"
                    },
                ),
                _ => error(401, "auth.invalid_credential"),
            }
        })?;
        self.credentials
            .touch_last_used(&record.org_id, &record.id, now)
            .await
            .map_err(|_| error(503, "storage.unavailable"))?;
        let tenant = TenantScope {
            org_id: record.org_id.clone(),
            project_id: project,
        };
        Ok((
            tenant,
            principal,
            everyday_actor(&record, &snapshot, self.v07_formats).is_some(),
        ))
    }
    /// B9: rerun after authorization on the original's project; the replay
    /// key is namespaced to this original so it never collides with starts.
    async fn rerun(
        &self,
        r: &Request,
        tenant: TenantScope,
        principal: Principal,
        original: ExecutionId,
    ) -> Result<(u16, Value), ExecutionApiError> {
        let error = ExecutionApiError::new;
        let identity = identity(r, &principal, &["execution.rerun", original.as_str()])?;
        if let Some(view) = self.backend.find_replay(&tenant, &identity).await? {
            return Ok((201, json!(view)));
        }
        let request: RerunRequest =
            serde_json::from_value(r.body.clone()).map_err(|_| error(422, "request.invalid"))?;
        let variables = self
            .directory
            .project_variables(&tenant.org_id, &tenant.project_id)
            .await
            .map_err(|_| error(503, "storage.unavailable"))?;
        let execution_id: ExecutionId = format!("exe_{}", r.new_id)
            .parse()
            .map_err(|_| error(503, "server.invalid_id"))?;
        let invocation = RerunInvocation {
            original,
            url: execution_api_url(&self.origin, &execution_id),
            execution_id,
            version: request.version,
            inputs: request.inputs,
            identity,
            project_vars: variables.variables.values,
        };
        Ok((201, json!(self.backend.rerun(&tenant, invocation).await?)))
    }
    async fn dispatch(&self, r: &Request) -> Result<(u16, Value), ExecutionApiError> {
        let error = ExecutionApiError::new;
        let (route, params) = EXECUTION_ROUTES
            .iter()
            .find_map(|route| {
                (route.method == r.method)
                    .then(|| crate::directory::match_path(route.path, &r.path).map(|p| (route, p)))
                    .flatten()
            })
            .ok_or_else(|| {
                if recognizes(&r.path) {
                    error(405, "request.method_not_allowed")
                } else {
                    error(404, "resource.not_found")
                }
            })?;
        let recovery = matches!(
            route.path,
            "/v1/executions/{exe}/continuation" | "/v1/executions/{exe}/continue"
        );
        let comments = route.path.contains("/comments");
        let scope = if !comments && route.method == "POST" {
            Scope::ExecutionsStart
        } else {
            Scope::ExecutionsRead
        };
        // D33: report and rerun of a run past retention authorize against its
        // tombstone and answer 410; unauthorized callers still see 404.
        let tombstones = comments
            || recovery
            || matches!(
                (route.method, route.path),
                ("GET", "/v1/executions/{exe}/document")
                    | ("GET", "/v1/executions/{exe}/report")
                    | ("POST", "/v1/executions/{exe}/rerun")
            );
        // The router sends webhook trigger calls to `trigger_calls`, which
        // authenticates them its own way; never start one here.
        if route.path == TRIGGER_PATH {
            return Err(error(404, "resource.not_found"));
        }
        let (tenant, principal, everyday) =
            self.authorize_target(r, &params, scope, tombstones).await?;
        if matches!(route.path, METRICS_PATH | METRIC_VALUES_PATH) {
            let q = crate::run_metrics::parse(r)?;
            return Ok((
                200,
                self.backend.metrics(&tenant, &params["runbook"], q).await?,
            ));
        }
        let execution = params
            .get("exe")
            .map(|s| {
                s.parse::<ExecutionId>()
                    .map_err(|_| error(404, "resource.not_found"))
            })
            .transpose()?;
        if let Some(execution) = execution {
            if recovery {
                let other = if route.method == "GET" {
                    Scope::ExecutionsStart
                } else {
                    Scope::ExecutionsRead
                };
                self.authorize_target(r, &params, other, true).await?;
                if !self.backend.continuation_enabled() {
                    return Err(error(409, "continuation.disabled"));
                }
                let id: ExecutionId = format!("exe_{}", r.new_id)
                    .parse()
                    .map_err(|_| error(503, "server.invalid_id"))?;
                let url = execution_api_url(&self.origin, &id);
                if route.method == "POST" {
                    let identity =
                        identity(r, &principal, &["execution.continue", execution.as_str()])?;
                    if let Some(saved) = self.backend.find_replay(&tenant, &identity).await? {
                        return Ok((201, json!(saved)));
                    }
                    let request: ContinueRequest = serde_json::from_value(r.body.clone())
                        .map_err(|_| error(422, "request.invalid"))?;
                    return Ok((
                        201,
                        json!(
                            self.backend
                                .continue_run(
                                    &tenant,
                                    &execution,
                                    id,
                                    url,
                                    identity,
                                    request.source_sequence
                                )
                                .await?
                        ),
                    ));
                }
                return Ok((
                    200,
                    json!(
                        self.backend
                            .preview_continuation(&tenant, &execution, id, url)
                            .await?
                    ),
                ));
            }
            if tombstones
                && self
                    .backend
                    .execution_project(&tenant, &execution)
                    .await?
                    .is_none()
            {
                if self.backend.expired_test(&tenant, &execution).await? {
                    return Err(error(410, "test.expired"));
                }
                // ARC2 (PRD §14): a run reduced to its summary row by
                // retention has no inputs left to rerun.
                if !comments
                    && route.method == "POST"
                    && self.backend.summary_retained(&tenant, &execution).await?
                {
                    return Err(error(422, "execution.inputs_expired"));
                }
                return Err(error(410, "execution.history_expired"));
            }
            if comments {
                use runbook_core::comments::Mutation;
                let actor = match &principal {
                    Principal::Human { user_id } => {
                        Some((user_id, runbook_core::credentials::ActorKind::Human))
                    }
                    Principal::Agent { sponsor } if everyday => {
                        Some((sponsor, runbook_core::credentials::ActorKind::Agent))
                    }
                    _ => None,
                };
                if actor.is_none() && route.method != "GET" {
                    return Err(error(403, "auth.forbidden"));
                }
                let step = r
                    .query
                    .get("step_run_id")
                    .map(|s| {
                        s.parse::<StepRunId>()
                            .map_err(|_| error(404, "resource.not_found"))
                    })
                    .transpose()?;
                let input = || {
                    serde_json::from_value(r.body.clone())
                        .map_err(|_| error(422, "request.invalid"))
                };
                let mutation = match route.method {
                    "GET" => None,
                    "POST" => {
                        let token = identity(r, &principal, &["comment", execution.as_str()])?;
                        Some(Mutation::Create {
                            id: format!("cmt_{}", r.new_id),
                            key: token.key,
                            hash: token.request_hash,
                            input: input()?,
                        })
                    }
                    _ => {
                        let expected = r
                            .if_match
                            .as_deref()
                            .ok_or_else(|| error(428, "request.if_match_required"))?
                            .trim_matches('"')
                            .parse()
                            .map_err(|_| error(412, "comment.changed"))?;
                        let id = params["comment"].clone();
                        Some(if route.method == "PATCH" {
                            Mutation::Edit {
                                id,
                                expected,
                                input: input()?,
                            }
                        } else {
                            Mutation::Delete { id, expected }
                        })
                    }
                };
                let q = CommentQuery {
                    actor,
                    step: step.as_ref(),
                    cursor: r.query.get("cursor").map(String::as_str),
                    runner: false,
                    mutation,
                };
                return Ok((
                    route.status,
                    self.backend.comments(&tenant, &execution, q).await?,
                ));
            }
            return match (route.method, route.path) {
                ("GET", "/v1/executions/{exe}") => {
                    Ok((200, json!(self.backend.read(&tenant, &execution).await?)))
                }
                ("GET", "/v1/executions/{exe}/document") => {
                    Ok((200, json!(self.backend.report(&tenant, &execution).await?)))
                }
                ("GET", "/v1/executions/{exe}/report") => {
                    match r.query.get("format").map(String::as_str) {
                        None | Some("json") => {
                            let document = self.backend.report(&tenant, &execution).await?;
                            if document.header.test_root_id.is_some() {
                                return Err(error(409, "test.report_unavailable"));
                            }
                            Ok((200, json!(document)))
                        }
                        // `pdf` renders this same Markdown (D52) in `handle`.
                        Some("markdown" | "pdf") => Ok((
                            200,
                            Value::String(self.backend.report_markdown(&tenant, &execution).await?),
                        )),
                        Some("junit") => Ok((
                            200,
                            Value::String(self.backend.report_junit(&tenant, &execution).await?),
                        )),
                        Some(_) => Err(error(400, "request.invalid_query")),
                    }
                }
                ("GET", "/v1/executions/{exe}/rerun-form") => {
                    self.authorize_target(r, &params, Scope::ExecutionsStart, false)
                        .await?;
                    let version = r
                        .query
                        .get("version")
                        .map(|s| {
                            s.parse()
                                .map(VersionSelector::Number)
                                .or_else(|_| s.parse().map(VersionSelector::Id))
                                .map_err(|_| error(400, "request.invalid_query"))
                        })
                        .transpose()?;
                    Ok((
                        200,
                        json!(
                            self.backend
                                .rerun_form(&tenant, &execution, version)
                                .await?
                        ),
                    ))
                }
                ("POST", "/v1/executions/{exe}/rerun") => {
                    self.rerun(r, tenant, principal, execution).await
                }
                _ => Err(error(405, "request.method_not_allowed")),
            };
        }
        if route.method == "GET" {
            return Ok((
                200,
                self.backend
                    .search(&tenant, crate::search::parse_query(&r.query)?, &self.origin)
                    .await?,
            ));
        }
        let identity = identity(r, &principal, &["execution.start"])?;
        if let Some(view) = self.backend.find_replay(&tenant, &identity).await? {
            return Ok((201, json!(view)));
        }
        let request: StartRequest =
            serde_json::from_value(r.body.clone()).map_err(|_| error(422, "request.invalid"))?;
        if request.title.as_deref().is_some_and(|v| v.contains('\0')) {
            return Err(error(422, "execution.invalid_title"));
        }
        if request.tags.iter().any(|v| v.contains('\0')) {
            return Err(error(422, "execution.invalid_tag"));
        }
        // CF12b: the start record keeps this data whole, beside the
        // project's variables and the tags again.
        crate::field_caps::optional(
            "/title",
            request.title.as_deref(),
            crate::field_caps::TEXT_BYTES,
        )?;
        crate::field_caps::json(
            "",
            &(
                &request.inputs,
                &request.fields,
                &request.title,
                &request.tags,
            ),
            crate::field_caps::DATA_BYTES,
        )?;
        let variables = self
            .directory
            .project_variables(&tenant.org_id, &tenant.project_id)
            .await
            .map_err(|_| error(503, "storage.unavailable"))?;
        let execution_id: ExecutionId = format!("exe_{}", r.new_id)
            .parse()
            .map_err(|_| error(503, "server.invalid_id"))?;
        let invocation = StartInvocation {
            schedule_tick_ms: None,
            webhook_sponsor: None,
            url: execution_api_url(&self.origin, &execution_id),
            execution_id,
            request,
            identity,
            project_vars: variables.variables.values,
        };
        Ok((201, json!(self.backend.start(&tenant, invocation).await?)))
    }
}

/// D20 start/rerun identity: namespaced by operation and the verified
/// principal, never the credential secret. The StartStore already binds the
/// organization and project. JSON supplies length framing, so a raw key can
/// never collide by injecting separators.
pub(crate) fn identity(
    r: &Request,
    principal: &Principal,
    namespace: &[&str],
) -> Result<StartIdentity, ExecutionApiError> {
    let error = ExecutionApiError::new;
    let key = r
        .idempotency_key
        .as_deref()
        .filter(|k| !k.trim().is_empty() && k.len() <= 256)
        .ok_or_else(|| error(428, "request.idempotency_key_required"))?;
    let principal = match principal {
        Principal::Human { user_id } => format!("human:{user_id}"),
        Principal::Agent { sponsor } => format!("agent:{sponsor}"),
        Principal::Service { token_id, .. } => format!("service:{token_id}"),
        Principal::GitSync { token_id, .. } => format!("git-sync:{token_id}"),
    };
    // Flat framing: ["execution.start", principal, key] stays byte-identical
    // to the B5b start key; reruns add the original ID to the namespace.
    let mut framed: Vec<Value> = namespace.iter().map(|part| json!(part)).collect();
    framed.push(json!(principal));
    framed.push(json!(key));
    let key_bytes = serde_json::to_vec(&framed).map_err(|_| error(422, "request.invalid"))?;
    let key = runbook_core::authoring::hex(&Sha256::digest(key_bytes));
    let payload = serde_json::to_vec(&r.body).map_err(|_| error(422, "request.invalid"))?;
    Ok(StartIdentity {
        key,
        principal,
        request_hash: Sha256::digest(payload).into(),
    })
}

/// The execution routes' mapping of a store error.
pub fn store_error(e: runbook_core::StoreError) -> ExecutionApiError {
    use runbook_core::StoreError;
    match e {
        StoreError::InvalidBatch(code @ "test.expired") => ExecutionApiError::new(410, code),
        StoreError::InvalidBatch(code @ "draft.revision_changed") => {
            ExecutionApiError::new(412, code)
        }
        StoreError::NotFound => ExecutionApiError::new(404, "resource.not_found"),
        StoreError::InvalidBatch("runbook.archived") => {
            ExecutionApiError::new(409, "runbook.archived")
        }
        StoreError::InvalidBatch(
            code @ ("continuation.source_changed"
            | "continuation.storage_quota"
            | "continuation.file_limit"),
        ) => ExecutionApiError::new(409, code),
        StoreError::InvalidBatch("request.idempotency_key_reused") => {
            ExecutionApiError::new(409, "request.idempotency_key_reused")
        }
        // LANG3: `on_conflict: reject` refused the start (nothing written).
        StoreError::InvalidBatch(code @ runbook_core::concurrency::CONFLICT_CODE) => {
            ExecutionApiError::new(409, code)
        }
        // CF6 (PRD §17): over the organization's monthly quota.
        StoreError::InvalidBatch(code @ runbook_core::quotas::MONTHLY_CODE) => {
            ExecutionApiError::new(429, code)
        }
        // LANG4: a deletion that must wait for a call's result or cancel.
        StoreError::InvalidBatch(
            code @ (runbook_core::archives::job::RESULT_UNDELIVERED
            | runbook_core::archives::job::CHILD_CANCEL_PENDING),
        ) => ExecutionApiError::new(409, code),
        StoreError::InvalidBatch(code) => ExecutionApiError::new(422, code),
        StoreError::Backend(_) => ExecutionApiError::new(503, "storage.unavailable"),
    }
}

/// Rebuild a run's engine state from its pinned snapshot and event log,
/// checking both against the start record.
pub async fn restore_state(
    store: &impl runbook_core::blob::BlobStore,
    record: &runbook_core::start::StartRecord,
    run: &runbook_core::StoredExecution,
) -> Result<runbook_engine::ExecutionState, ExecutionApiError> {
    let bytes = store
        .get(&runbook_core::blob::BlobKey::Shared {
            hash: record.snapshot_digest,
        })
        .await
        .map_err(store_error)?;
    let compiled = runbook_spec::restore(&bytes)
        .map_err(|_| ExecutionApiError::new(503, "execution.snapshot_invalid"))?;
    if compiled.hash() != &record.semantic_hash || compiled.hash() != &run.projection.compiled_hash
    {
        return Err(ExecutionApiError::new(503, "execution.snapshot_invalid"));
    }
    let mut state = runbook_engine::ExecutionState::new(
        run.projection.execution_id.clone(),
        std::rc::Rc::new(compiled),
    );
    for event in &run.events {
        state = runbook_engine::apply(&state, event)
            .map_err(|_| ExecutionApiError::new(503, "execution.events_invalid"))?;
    }
    if state.sequence != run.revision {
        return Err(ExecutionApiError::new(503, "execution.events_invalid"));
    }
    Ok(state)
}
