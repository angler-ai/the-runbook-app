//! Project-scoped function authoring, validation and review.
use super::*;
use crate::{Credential, backends::Backends};
use runbook_core::{
    function_admission::{self, ReviewedBinding},
    function_store::{
        FunctionOrigin, FunctionPolicy, FunctionReplay, FunctionStore, FunctionUpload,
        FunctionVersion,
    },
    runners::RunnerStore,
};
use runbook_model::function::{FunctionExecutionPin, FunctionVersionPin};
use runbook_spec::functions::{FunctionCompileOptions, FunctionLibraryEntry};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

mod runs;
pub(crate) fn recognizes(path: &str) -> bool {
    path.starts_with("/v1/function-invocations/")
        || crate::directory::match_path("/v1/projects/{p}/function-invocations", path).is_some()
        || path.split('/').nth(4) == Some("function-invocations")
            && path.starts_with("/v1/projects/")
        || crate::directory::match_path("/v1/projects/{p}/webhook-targets", path).is_some()
        || path.split('/').nth(4) == Some("webhook-targets") && path.starts_with("/v1/projects/")
        || crate::directory::match_path("/v1/runner-installs/{ri}/function-invocations", path)
            .is_some()
        || runbook_model::FUNCTION_ROUTES
            .iter()
            .any(|route| crate::directory::match_path(route.path, path).is_some())
}

pub(crate) fn source_uses_functions(source: &str) -> bool {
    runbook_spec::parse(source).is_ok_and(|spec| spec.function_feature_path().is_some())
}

pub fn sync_uses_functions(body: &Value) -> bool {
    body.get("dependencies").is_some_and(|deps| match deps {
        Value::Null => false,
        Value::Array(values) => !values.is_empty(),
        Value::Object(entries) => !entries.is_empty(),
        _ => true,
    }) || body
        .get("files")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .any(|file| {
            file.get("path")
                .and_then(Value::as_str)
                .is_some_and(|p| p.ends_with(".py") || p.ends_with(".ts"))
                || file
                    .get("source")
                    .and_then(Value::as_str)
                    .is_some_and(source_uses_functions)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_draft_returns_function_diagnostics_without_changing_publication_review() {
        let mut request = Request {
            method: "POST".into(),
            path: "/v1/runbooks/r/test-runs".into(),
            query: Default::default(),
            body: Value::Null,
            credential: None,
            idempotency_key: None,
            request_id: "test".into(),
            new_id: String::new(),
            if_match: None,
            client_ip: None,
        };
        let diagnostics = json!([{"code":"spec.invalid_schema","path":"/spec/inputs"}]);
        let blocked = response(200, json!({"diagnostics":diagnostics}));
        let refusal = review::blocked_review(&request, &blocked);
        assert_eq!(refusal.body["code"], "test.invalid_draft");
        assert_eq!(refusal.body["errors"], diagnostics);
        request.path = "/v1/runbooks/r/versions".into();
        assert_eq!(
            review::blocked_review(&request, &blocked).body["code"],
            "function.review_stale"
        );
    }

    #[test]
    fn recognizes_function_routes() {
        for path in [
            "/v1/runner-installs/install/function-invocations",
            "/v1/function-invocations/inv_id/claim",
            "/v1/function-invocations/inv_id/source-execution",
            "/v1/projects/project/function-invocations/inv_id",
            "/v1/projects/project/webhook-targets/id/deliveries",
        ] {
            assert!(recognizes(path), "{path}");
        }
        assert!(!recognizes("/v1/projects/project/webhooks"));
    }

    #[test]
    fn sync_detects_nested_functions_and_preserves_yaml_only_requests() {
        let yaml = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: fixture}\nspec:\n  steps: [{id: ok, kind: instruction, instructions: ok}]\n  finally:\n    - id: cleanup\n      run: {runtime: python, script: pass}\n";
        assert!(sync_uses_functions(
            &json!({"files": [{"path": "book.yaml", "source": yaml}]})
        ));
        assert!(sync_uses_functions(
            &json!({"files": [{"path": "reply.ts"}]})
        ));
        assert!(sync_uses_functions(
            &json!({"dependencies": [{"kind": "skill"}]})
        ));
        assert!(!sync_uses_functions(
            &json!({"dependencies": [], "files": []})
        ));
    }
}

mod proposals;
mod receipts;
mod review;
pub(super) mod validation;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Upload {
    path: String,
    name: Option<String>,
    source: String,
    origin: Option<FunctionOrigin>,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct PolicyUpdate {
    enabled: bool,
    editors_can_publish: bool,
    group_id: Option<String>,
}

impl<D: DirectoryOperations, C: CredentialStore, F: AuthoringFactory> AuthoringService<D, C, F> {
    pub(crate) async fn handle_function<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        origin: &str,
    ) -> Response {
        render(r, self.dispatch_function(backends, r, origin).await)
    }

    async fn dispatch_function<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        origin: &str,
    ) -> Result<StoredResponse, Error> {
        let (route, params) = FUNCTION_ROUTES
            .iter()
            .find_map(|route| {
                if route.method != r.method {
                    return None;
                }
                crate::directory::match_path(route.path, &r.path).map(|p| (route, p))
            })
            .ok_or_else(|| error(r, 405, "request.method_not_allowed"))?;
        if route.path.starts_with("/v1/step-runs/") {
            return Err(error(r, 403, "auth.forbidden"));
        }
        if route.path == "/v1/me/publication-reviews" {
            return Box::pin(self.waiting_reviews(backends, r)).await;
        }
        if route.path.contains("/publish-policy") || route.path.contains("/publish-proposals") {
            return Box::pin(self.publication_routes(backends, r, &params)).await;
        }
        let reconcile = route.path.ends_with("/reconcile-receipts");
        let policy_route = route.path.ends_with("/function-policy") || reconcile;
        let review_route = route.path.contains("/publish-review");
        let test_route = route.path.contains("/function-tests");
        let resolution = route.path.ends_with("/resolve");
        if (policy_route && r.method != "GET" || test_route || resolution)
            && !r.is_browser_session()
        {
            return Err(error(r, 403, "auth.browser_session_required"));
        }
        let (credential, directory, now) = self.authenticate(r).await?;
        let (runbook, project) = self.tenant(r, &directory, &params).await?;
        let project = project.ok_or_else(|| error(r, 404, "resource.not_found"))?;
        let scope = if policy_route {
            Scope::ProjectAdmin
        } else if review_route || resolution {
            Scope::RunbooksPublish
        } else if test_route || r.method == "POST" || route.path.ends_with("/test-runs") {
            Scope::RunbooksWrite
        } else if route.path.ends_with("/function-receipts") {
            Scope::ExecutionsRead
        } else {
            Scope::RunbooksRead
        };
        let principal = authorize_scope(r, &credential, &directory, now, &project, scope)?;
        self.credentials
            .touch_last_used(&directory.org_id, &credential.id, now)
            .await
            .map_err(|_| error(r, 503, "storage.unavailable"))?;
        let tenant = TenantScope {
            org_id: directory.org_id.clone(),
            project_id: project.clone(),
        };
        let store = self.factory.scoped(tenant.clone());
        let functions = store
            .functions()
            .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?;
        if route.path.ends_with("/runs") || route.path.ends_with("/runs/{run}") {
            authorize_scope(
                r,
                &credential,
                &directory,
                now,
                &project,
                Scope::ExecutionsRead,
            )?;
            let webhooks = authorize(
                &credential,
                &directory,
                now,
                &project,
                Scope::WebhooksManage,
            )
            .is_ok();
            let draft_actor = match &principal {
                Principal::Human { user_id }
                    if r.is_browser_session()
                        && authorize(
                            &credential,
                            &directory,
                            now,
                            &project,
                            Scope::RunbooksWrite,
                        )
                        .is_ok() =>
                {
                    Some(user_id.clone())
                }
                _ => None,
            };
            let current = head(r, functions, &params["name"]).await?;
            return Box::pin(runs::read(
                backends,
                r,
                &tenant,
                now,
                runbook_model::function_runs::FunctionRunQuery {
                    function_id: current.entry.version.function_id,
                    name: params["name"].clone(),
                    webhooks,
                    draft_actor,
                    since: 0,
                    version: None,
                    runbook: None,
                    status: None,
                    id: params.get("run").cloned(),
                },
            ))
            .await;
        }
        let policy = functions
            .function_policy()
            .await
            .map_err(|e| function_error(r, e))?;
        if route.path.ends_with("/test-runs") {
            use crate::executions::{DraftInvocation, ExecutionBackend};
            if runbook_core::credentials::everyday_actor(
                &credential,
                &directory,
                self.limits.v07_formats,
            )
            .is_none()
            {
                return Err(error(r, 403, "auth.forbidden"));
            }
            if !backends.v06_formats_enabled() {
                return Err(error(r, 409, "test.disabled"));
            }
            let rb = runbook.ok_or_else(|| error(r, 404, "resource.not_found"))?;
            let map = |e: crate::executions::ExecutionApiError| {
                let mut problem = error(r, e.status, e.code);
                if !e.diagnostics.is_empty() {
                    if e.code == "test.write_connection" {
                        problem.body["detail"] = json!(e.diagnostics[0].message);
                    }
                    problem.body["errors"] = json!(e.diagnostics);
                }
                problem
            };
            let executions = backends.executions();
            // GET names the steps a test would block. It starts nothing.
            let token = if r.method == "GET" {
                None
            } else {
                let mut token =
                    crate::executions::identity(r, &principal, &["test.start", rb.as_str()])
                        .map_err(map)?;
                token.request_hash = fingerprint(&json!([r.if_match, r.body]));
                if let Some(saved) = executions.find_replay(&tenant, &token).await.map_err(map)? {
                    return Ok(response(201, json!(saved)));
                }
                Some(token)
            };
            let catalog = store.catalog();
            let book = catalog
                .read_runbook(&rb)
                .await
                .map_err(|e| store_error(r, e))?
                .ok_or_else(|| error(r, 404, "resource.not_found"))?;
            let draft = catalog
                .get_draft(&rb)
                .await
                .map_err(|e| store_error(r, e))?
                .ok_or_else(|| error(r, 404, "resource.not_found"))?;
            if token.is_some() {
                require_match(r, &draft_etag(&draft), "draft.revision_changed")?;
            }
            #[derive(Default, Deserialize)]
            #[serde(deny_unknown_fields)]
            struct Values {
                #[serde(default)]
                inputs: Data,
                #[serde(default)]
                fields: Data,
            }
            let input: Values = if token.is_some() {
                parse(r, &r.body)?
            } else {
                Values::default()
            };
            crate::field_caps::json(
                "",
                &(&input.inputs, &input.fields),
                crate::field_caps::DATA_BYTES,
            )
            .map_err(|e| map(e.into()))?;
            let publication = if source_uses_functions(&draft.source) {
                // Unpublished code runs only for a signed-in person, as in the function tester.
                if !r.is_browser_session() {
                    return Err(error(r, 403, "auth.browser_session_required"));
                }
                let submitter = proposals::credential(r, &credential)?;
                let reviewed = Box::pin(self.prepare_publication(
                    backends,
                    r,
                    &directory,
                    &tenant,
                    &store,
                    &rb,
                    &policy,
                    &credential,
                    submitter,
                    now,
                    None,
                    None,
                ))
                .await?;
                let prepared = reviewed
                    .map_err(|blocked| review::blocked_review(r, &blocked))?
                    .publication;
                if prepared.source != draft.source {
                    return Err(error(r, 412, "draft.revision_changed"));
                }
                prepared
            } else {
                let context = self
                    .compile_context(r, &directory, &project, &store, &draft.source)
                    .await?;
                runbook_core::publish::prepare(
                    &book.slug,
                    &draft.source,
                    &context,
                    parse_id(r, &format!("rbv_{}", r.new_id))?,
                )
                .map_err(|errors| {
                    let mut problem = diagnostics_error(r, errors);
                    problem.body["code"] = json!("test.invalid_draft");
                    problem
                })?
            };
            let Some(token) = token else {
                let blocked = executions
                    .check_test(&tenant, &publication.snapshot)
                    .await
                    .map_err(map)?;
                return Ok(response(
                    200,
                    json!({"revision": draft.revision.get(), "blocked_steps": blocked}),
                ));
            };
            let vars = self
                .directory
                .project_variables(&tenant.org_id, &tenant.project_id)
                .await
                .map_err(|_| error(r, 503, "storage.unavailable"))?;
            let id = parse_id(r, &format!("exe_{}", r.new_id))?;
            let request = DraftInvocation {
                url: execution_api_url(origin, &id),
                id,
                runbook: rb,
                revision: draft.revision.get(),
                publication,
                identity: token,
                inputs: input.inputs,
                fields: input.fields,
                project_vars: vars.variables.values,
            };
            return Ok(response(
                201,
                json!(executions.start_test(&tenant, request).await.map_err(map)?),
            ));
        }
        if policy_route {
            let Principal::Human { user_id } = principal else {
                return Err(error(r, 403, "auth.forbidden"));
            };
            if directory.project_role(&project, &user_id) != Some(ProjectRole::Admin) {
                return Err(error(r, 403, "auth.forbidden"));
            }
            if r.method == "GET" {
                return Ok(policy_response(policy));
            }
            require_match(r, &policy_etag(&policy), "function.policy_changed")?;
            if reconcile {
                #[derive(Deserialize)]
                #[serde(deny_unknown_fields)]
                struct Reconcile {
                    reason: String,
                }
                let change: Reconcile = parse(r, &r.body)?;
                let reason = change.reason.trim();
                if reason.is_empty() || reason.len() > 2048 {
                    return Err(error(r, 422, "receipt.resolution_reason_required"));
                }
                let reason = runbook_core::redact::redact_lines(vec![reason.into()]).join("\n");
                return functions
                    .reconcile_imported_receipts(policy.revision, user_id, &reason)
                    .await
                    .map(policy_response)
                    .map_err(|e| function_error(r, e));
            }
            let change: PolicyUpdate = parse(r, &r.body)?;
            if let Some(group) = &change.group_id {
                let runners = backends
                    .runners()
                    .status(&tenant.org_id, now)
                    .await
                    .map_err(|_| error(r, 503, "storage.unavailable"))?;
                if !function_admission::group_allows(&runners, &project, group) {
                    return Err(error(r, 422, "function.invalid_native_group"));
                }
            }
            return functions
                .set_function_policy(
                    policy.revision,
                    FunctionPolicy {
                        enabled: change.enabled,
                        editors_can_publish: change.editors_can_publish,
                        group_id: change.group_id,
                        changed_by: Some(user_id),
                        changed_at_ms: Some(now),
                        ..policy
                    },
                )
                .await
                .map(policy_response)
                .map_err(|e| function_error(r, e));
        }
        if review_route {
            let runbook = runbook.ok_or_else(|| error(r, 404, "resource.not_found"))?;
            return self
                .publish_review(
                    backends,
                    r,
                    &directory,
                    &tenant,
                    &store,
                    &runbook,
                    &policy,
                    &credential,
                    now,
                    origin,
                )
                .await;
        }
        if test_route {
            return validation::test(
                backends,
                r,
                &tenant,
                &policy,
                &principal,
                params.get("test"),
                now,
            )
            .await;
        }
        if route.path.contains("/function-receipts") {
            return receipts::handle(
                backends,
                r,
                &tenant,
                &principal,
                params.get("receipt").map(String::as_str),
            )
            .await;
        }
        if r.method == "POST" {
            if !policy.enabled {
                return Err(error(r, 409, "function.beta_disabled"));
            }
            return upload(r, functions, &principal, &credential).await;
        }
        read_library(r, functions, &params).await
    }

    pub(super) async fn draft_validation(
        &self,
        r: &Request,
        source: &str,
        context: runbook_spec::CompileContext,
        store: Option<&F::Store>,
    ) -> Result<ValidateResponse, Error> {
        if source_uses_functions(source) {
            return validation::validate_draft(r, source, context, store).await;
        }
        Ok(validate(source, &context))
    }

    pub(super) async fn draft_diagnostics(
        &self,
        r: &Request,
        source: &str,
        context: runbook_spec::CompileContext,
        store: &F::Store,
    ) -> Result<Vec<Diagnostic>, Error> {
        let found = if source_uses_functions(source) {
            self.draft_validation(r, source, context, Some(store))
                .await?
                .diagnostics
        } else {
            runbook_core::publish::draft_diagnostics(source, &context)
        };
        // Other problems are saved with the draft and stop only publishing.
        let (refused, found): (Vec<_>, Vec<_>) = found
            .into_iter()
            .partition(|d| d.code == runbook_spec::SKILL_PATH);
        if refused.is_empty() {
            Ok(found)
        } else {
            Err(diagnostics_error(r, refused))
        }
    }
}

fn fingerprint(body: &Value) -> [u8; 32] {
    Sha256::digest(body.to_string()).into()
}

fn policy_etag(policy: &FunctionPolicy) -> String {
    format!("\"function-policy-{}\"", policy.revision)
}
fn policy_response(policy: FunctionPolicy) -> StoredResponse {
    StoredResponse {
        status: 200,
        etag: Some(policy_etag(&policy)),
        body: json!(policy),
    }
}
fn head_etag(pin: &FunctionVersionPin) -> String {
    format!("\"{}-{}-{}\"", pin.function_id, pin.version, pin.digest)
}
fn require_match(r: &Request, current: &str, code: &str) -> Result<(), Error> {
    match r.if_match.as_deref() {
        None => Err(error(r, 428, "request.if_match_required")),
        Some(tag) if tag == current => Ok(()),
        Some(_) => Err(error(r, 412, code)),
    }
}

fn function_error(r: &Request, e: StoreError) -> Error {
    match e {
        StoreError::InvalidBatch("function.head_changed" | "function.policy_changed") => {
            let StoreError::InvalidBatch(code) = e else {
                unreachable!()
            };
            error(r, 412, code)
        }
        StoreError::InvalidBatch("function.test_quota") => error(r, 429, "function.test_quota"),
        _ => store_error(r, e),
    }
}

async fn head(
    r: &Request,
    functions: &impl FunctionStore,
    name: &str,
) -> Result<FunctionVersion, Error> {
    functions
        .function_versions(name, None, 1)
        .await
        .map_err(|e| function_error(r, e))?
        .into_iter()
        .next()
        .ok_or_else(|| error(r, 404, "resource.not_found"))
}
fn metadata(version: &FunctionVersion) -> StoredResponse {
    StoredResponse {
        status: 200,
        etag: Some(head_etag(&version.entry.version)),
        body: json!(version),
    }
}

async fn read_library(
    r: &Request,
    functions: &impl FunctionStore,
    params: &BTreeMap<String, String>,
) -> Result<StoredResponse, Error> {
    let Some(name) = params.get("name") else {
        let versions = functions
            .function_heads()
            .await
            .map_err(|e| function_error(r, e))?;
        let mut items = Vec::with_capacity(versions.len());
        for version in versions {
            let count = functions
                .function_usage(&version.entry.version.function_id)
                .await
                .map_err(|e| function_error(r, e))?
                .into_iter()
                .map(|u| u.runbook_id)
                .collect::<BTreeSet<_>>()
                .len();
            let mut item = json!(version);
            item["used_by_count"] = json!(count);
            items.push(item);
        }
        return Ok(response(200, json!({"items":items})));
    };
    let current = head(r, functions, name).await?;
    if r.path.ends_with("/usage") {
        let items = functions
            .function_usage(&current.entry.version.function_id)
            .await
            .map_err(|e| function_error(r, e))?;
        return Ok(response(200, json!({"items":items})));
    }
    if r.path.ends_with("/versions") {
        let parse_query = |key| {
            r.query
                .get(key)
                .map(|v| v.parse::<u32>())
                .transpose()
                .map_err(|_| error(r, 400, "request.invalid_query"))
        };
        let before = parse_query("before")?;
        let limit = parse_query("limit")?.unwrap_or(50);
        if !(1..=100).contains(&limit) || before == Some(0) {
            return Err(error(r, 400, "request.invalid_query"));
        }
        let mut items = functions
            .function_versions(name, before, limit + 1)
            .await
            .map_err(|e| function_error(r, e))?;
        let more = items.len() > limit as usize;
        items.truncate(limit as usize);
        let next = more
            .then(|| items.last().map(|v| v.entry.version.version))
            .flatten();
        return Ok(response(200, json!({"items":items, "next_before":next})));
    }
    let version = if let Some(number) = params.get("number") {
        let number: u32 = parse_id(r, number)?;
        functions
            .function_versions(name, number.checked_add(1), 1)
            .await
            .map_err(|e| function_error(r, e))?
            .into_iter()
            .find(|v| v.entry.version.version == number)
            .ok_or_else(|| error(r, 404, "resource.not_found"))?
    } else {
        current
    };
    let source = functions
        .function_source(&version.entry.version)
        .await
        .map_err(|e| function_error(r, e))?
        .ok_or_else(|| error(r, 404, "resource.not_found"))?;
    let mut response = metadata(&version);
    response.body["source"] = json!(source);
    Ok(response)
}

async fn upload(
    r: &Request,
    functions: &impl FunctionStore,
    principal: &Principal,
    credential: &CredentialRecord,
) -> Result<StoredResponse, Error> {
    let upload: Upload = parse(r, &r.body)?;
    if upload.source.len() > runbook_model::function::MAX_LIBRARY_SOURCE_BYTES {
        return Err(error(r, 413, "function.source_limit"));
    }
    let (path, stem, family) = runbook_spec::functions::function_path(&upload.path)
        .ok_or_else(|| error(r, 422, "spec.function_path"))?;
    let name = upload.name.as_deref().unwrap_or(stem);
    if !runbook_core::function_store::valid_identity(name) {
        return Err(error(r, 422, "function.invalid_name"));
    }
    let key = r
        .idempotency_key
        .as_deref()
        .filter(|k| !k.trim().is_empty() && k.len() <= 256 && !k.chars().any(char::is_control))
        .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?;
    let replay = FunctionReplay {
        key: format!("{}:{key}", principal_key(principal.clone())),
        fingerprint: fingerprint(&json!({"body":r.body,"if_match":r.if_match})),
    };
    // Replay precedes current-head and validator checks.
    if let Some(saved) = functions
        .function_upload_replay(&replay)
        .await
        .map_err(|e| function_error(r, e))?
    {
        let mut response = metadata(&saved);
        response.status = 201;
        return Ok(response);
    }
    let current = functions
        .function_versions(name, None, 1)
        .await
        .map_err(|e| function_error(r, e))?
        .into_iter()
        .next();
    let expected = current.as_ref().map(|v| v.entry.version.clone());
    let digest = runbook_spec::functions::source_digest(&upload.source);
    if let Some(pin) = &expected {
        if pin.digest != digest || r.if_match.is_some() {
            require_match(r, &head_etag(pin), "function.head_changed")?;
        }
    } else if r.if_match.is_some() {
        return Err(error(r, 412, "function.head_changed"));
    }
    let source = upload.source.clone();
    let (contract, profiles) = validation::run(r, move |validator| {
        runbook_spec::functions::validate_library(family, &source, validator)
    })
    .await?
    .map_err(|e| diagnostics_error(r, runbook_spec::authoring::wire_diagnostics(e)))?;
    let origin = upload.origin.unwrap_or(if r.is_browser_session() {
        FunctionOrigin::App
    } else {
        FunctionOrigin::Cli
    });
    if matches!(origin, FunctionOrigin::Git { .. }) {
        return Err(error(r, 422, "request.invalid"));
    }
    let author = match principal {
        Principal::Human { user_id } => ActorRef::Human {
            user_id: user_id.clone(),
        },
        _ => ActorRef::Agent {
            principal_id: principal_key(principal.clone()),
            session_id: credential.id.to_string(),
            name: "Function uploader".into(),
            model: None,
            service_attribution: None,
        },
    };
    let version = functions
        .put_function(
            FunctionUpload {
                entry: FunctionLibraryEntry {
                    name: name.into(),
                    reference: Some(path.into()),
                    family,
                    contract,
                    profiles,
                    version: FunctionVersionPin {
                        function_id: expected
                            .as_ref()
                            .map(|p| p.function_id.clone())
                            .unwrap_or_else(|| format!("fn_{}", r.new_id)),
                        version: expected.as_ref().map_or(1, |p| p.version.saturating_add(1)),
                        digest,
                    },
                },
                expected_head: expected,
                source: upload.source,
                author,
                origin,
            },
            &replay,
        )
        .await
        .map_err(|e| function_error(r, e))?;
    let mut response = metadata(&version);
    response.status = 201;
    Ok(response)
}
