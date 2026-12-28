use super::*;
use runbook_model::function::{MAX_FUNCTION_CONNECTIONS, MAX_FUNCTION_STDIN_BYTES, RuntimeFamily};
use runbook_spec::functions::{
    FunctionContract, RuntimeSelector, SyntaxValidator, source_digest, valid_connections,
};

#[cfg(unix)]
pub(in crate::authoring) async fn run<T: Send + 'static>(
    r: &Request,
    action: impl FnOnce(&dyn SyntaxValidator) -> T + Send + 'static,
) -> Result<T, Error> {
    use runbook_model::function::RuntimeProfile;
    use runbook_spec::functions::LocalSyntaxValidator;
    static VALIDATOR: std::sync::OnceLock<LocalSyntaxValidator> = std::sync::OnceLock::new();
    static SLOTS: std::sync::LazyLock<tokio::sync::Semaphore> =
        std::sync::LazyLock::new(|| tokio::sync::Semaphore::new(2));
    // The permit remains held through process cleanup even if the request is dropped.
    let permit = SLOTS
        .try_acquire()
        .map_err(|_| error(r, 503, "function.validator_busy"))?;
    tokio::task::spawn_blocking(move || {
        let _permit = permit;
        let validator = VALIDATOR.get_or_init(|| {
            LocalSyntaxValidator::new(
                [
                    (RuntimeProfile::Python312, "RUNBOOK_FUNCTION_PYTHON312"),
                    (RuntimeProfile::Python313, "RUNBOOK_FUNCTION_PYTHON313"),
                    (RuntimeProfile::Node24, "RUNBOOK_FUNCTION_NODE24"),
                    (RuntimeProfile::Node26, "RUNBOOK_FUNCTION_NODE26"),
                ]
                .into_iter()
                .filter_map(|(profile, var)| {
                    std::env::var_os(var).map(|path| (profile, path.into()))
                })
                .collect(),
            )
        });
        action(validator)
    })
    .await
    .map_err(|_| error(r, 503, "function.validator_unavailable"))
}

#[cfg(not(unix))]
pub(in crate::authoring) async fn run<T: Send + 'static>(
    r: &Request,
    _action: impl FnOnce(&dyn SyntaxValidator) -> T + Send + 'static,
) -> Result<T, Error> {
    Err(error(r, 503, "function.validator_unavailable"))
}

pub(super) async fn library(
    r: &Request,
    source: &str,
    store: Option<&impl AuthoringStore>,
) -> Result<(Vec<FunctionLibraryEntry>, BTreeMap<String, String>), Error> {
    let Some(functions) = store.and_then(AuthoringStore::functions) else {
        return Ok(Default::default());
    };
    let spec = runbook_spec::parse(source)
        .map_err(|e| diagnostics_error(r, runbook_spec::authoring::wire_diagnostics(e)))?;
    let heads: Vec<_> = functions
        .function_heads()
        .await
        .map_err(|e| function_error(r, e))?
        .into_iter()
        .map(|v| v.entry)
        .collect();
    let mut sources = BTreeMap::new();
    for reference in spec
        .function_references()
        .into_iter()
        .flat_map(|refs| refs.values())
        .filter_map(Value::as_str)
    {
        if let Ok(entry) = runbook_spec::functions::resolve_function_reference(&heads, reference)
            && !sources.contains_key(&entry.version.digest)
        {
            let source = functions
                .function_source(&entry.version)
                .await
                .map_err(|e| function_error(r, e))?
                .ok_or_else(|| error(r, 503, "function.source_unavailable"))?;
            sources.insert(entry.version.digest.clone(), source);
        }
    }
    Ok((heads, sources))
}

pub(super) async fn validate_draft(
    r: &Request,
    source: &str,
    context: runbook_spec::CompileContext,
    store: Option<&impl AuthoringStore>,
) -> Result<ValidateResponse, Error> {
    let (library, sources) = library(r, source, store).await?;
    let source = source.to_owned();
    run(r, move |validator| {
        runbook_spec::authoring::validate_source_with_functions(
            &source,
            &context,
            &FunctionCompileOptions {
                library: &library,
                library_sources: Some(&sources),
                validator: Some(validator),
                defaults: function_admission::runtime_defaults(),
                ..Default::default()
            },
        )
    })
    .await
}

fn unavailable(r: &Request, reason: function_admission::Unavailable) -> Error {
    let mut response = error(r, 422, reason.code());
    response.body["detail"] = json!(reason.message());
    response.body["next_action"] = json!(reason.action());
    response
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestRequest {
    source: String,
    path: Option<String>,
    runtime: String,
    environment: Option<String>,
    contract: Option<TestContract>,
    inputs: Value,
    connections: BTreeMap<String, String>,
    #[serde(default)]
    preview: bool,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct TestContract {
    inputs: Value,
    outputs: Value,
    connections: Vec<String>,
}

impl TestContract {
    fn compile(self) -> Result<FunctionContract, Vec<runbook_spec::Diagnostic>> {
        if !valid_connections(&self.connections) {
            return Err(vec![runbook_spec::Diagnostic {
                code: "spec.function_connections".into(),
                path: "/contract/connections".into(),
                message: Some("Use a list of distinct connection names.".into()),
                line: 0,
                column: 0,
            }]);
        }
        Ok(FunctionContract {
            inputs: runbook_spec::parse_declarations(&self.inputs)?,
            outputs: runbook_spec::parse_declarations(&self.outputs)?,
            connections: self.connections,
        })
    }
}

pub(super) async fn test<B: Backends>(
    backends: &B,
    r: &Request,
    scope: &TenantScope,
    policy: &FunctionPolicy,
    principal: &Principal,
    test: Option<&String>,
    now: i64,
) -> Result<StoredResponse, Error> {
    let (Principal::Human { user_id }, Some(Credential::Session(session))) =
        (principal, &r.credential)
    else {
        return Err(error(r, 403, "auth.browser_session_required"));
    };
    if let Some(test) = test {
        let body = backends
            .function_test_result(scope, user_id, test)
            .await
            .map_err(|e| function_error(r, e))?;
        return Ok(response(200, body));
    }
    if !policy.enabled {
        return Err(error(r, 409, "function.beta_disabled"));
    }
    let key = r
        .idempotency_key
        .as_deref()
        .filter(|key| !key.trim().is_empty() && key.len() <= 256)
        .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?;
    let request: TestRequest = parse(r, &r.body)?;
    let profile = RuntimeSelector::parse(&request.runtime)
        .and_then(|s| s.select(function_admission::runtime_defaults()))
        .ok_or_else(|| error(r, 422, "spec.function_runtime"))?;
    let file_family = request
        .path
        .as_deref()
        .map(|path| {
            runbook_spec::functions::function_path(path)
                .map(|(_, _, family)| family)
                .ok_or_else(|| error(r, 422, "spec.function_path"))
        })
        .transpose()?;
    if file_family.is_some_and(|family| family != profile.family()) {
        return Err(error(r, 422, "spec.function_runtime_family"));
    }
    let max = if file_family.is_some() {
        runbook_model::function::MAX_LIBRARY_SOURCE_BYTES
    } else {
        runbook_model::function::MAX_INLINE_SOURCE_BYTES
    };
    if request.source.len() > max
        || request.inputs.to_string().len() > MAX_FUNCTION_STDIN_BYTES
        || request.connections.len() > MAX_FUNCTION_CONNECTIONS
    {
        return Err(error(r, 413, "function.test_limit"));
    }
    let registry = backends
        .runners()
        .status(&scope.org_id, now)
        .await
        .map_err(|_| error(r, 503, "storage.unavailable"))?;
    let env = function_admission::resolve_environment(
        &registry,
        &scope.project_id,
        policy.group_id.as_deref(),
        profile,
        request.environment.as_deref(),
        now,
    )
    .map_err(|why| unavailable(r, why))?;
    let group = policy
        .group_id
        .clone()
        .ok_or_else(|| unavailable(r, function_admission::Unavailable::AttachGroup))?;
    let source = request.source.clone();
    let inline = request.contract;
    let exact_release = env.pin.release.clone();
    let contract = run(r, move |validator| {
        let extract = file_family == Some(RuntimeFamily::Python);
        validator
            .check(profile, Some(&exact_release), &source, extract)
            .map_err(|e| vec![e.diagnostic("/source")])?;
        if let Some(family) = file_family {
            let (contract, _) =
                runbook_spec::functions::validate_library(family, &source, validator)?;
            Ok(contract)
        } else {
            inline
                .ok_or_else(|| {
                    vec![runbook_spec::Diagnostic {
                        code: "spec.function_contract".into(),
                        path: "/contract".into(),
                        message: Some(
                            "Declare inputs, outputs and connections for the inline draft.".into(),
                        ),
                        line: 0,
                        column: 0,
                    }]
                })?
                .compile()
        }
    })
    .await?
    .map_err(|d| diagnostics_error(r, runbook_spec::authoring::wire_diagnostics(d)))?;
    if !matches!(contract.inputs.kind, runbook_spec::DataType::Object { .. })
        || !matches!(contract.outputs.kind, runbook_spec::DataType::Object { .. })
    {
        return Err(error(r, 422, "spec.invalid_schema"));
    }
    let inputs = runbook_spec::resolve_data(&contract.inputs, &request.inputs)
        .map_err(|d| diagnostics_error(r, runbook_spec::authoring::wire_diagnostics(d)))?;
    if inputs.to_string().len() > MAX_FUNCTION_STDIN_BYTES {
        return Err(error(r, 413, "function.test_limit"));
    }
    let current = if request.connections.is_empty() {
        BTreeMap::new()
    } else {
        backends
            .function_bindings(scope, &group)
            .await
            .map_err(|e| function_error(r, e))?
    };
    let mut connections = BTreeMap::new();
    let mut excluded_connections = Vec::new();
    for (name, fingerprint) in request.connections {
        let binding = current
            .get(&name)
            .filter(|live| {
                live.pin.fingerprint == fingerprint && contract.connections.contains(&name)
            })
            .ok_or_else(|| error(r, 409, "function.binding_changed"))?;
        if function_admission::test_binding(binding) {
            connections.insert(name, binding.pin.clone());
        } else {
            excluded_connections.push(name);
        }
    }
    if request.preview {
        return Ok(response(
            200,
            json!({
                "status":"validated","excluded_connections":excluded_connections,
                "eligible_connections":connections.keys().collect::<Vec<_>>(),
                "environment":env.pin,
            }),
        ));
    }
    let execution = FunctionExecutionPin {
        group_id: group,
        environment_name: request.environment,
        environment: env.pin,
        connections,
    };
    let draft_digest = super::hex(&super::fingerprint(&json!([
        request.source,
        contract,
        inputs,
        execution
    ])));
    let id_hash = super::fingerprint(&json!([
        "function-test",
        scope.org_id,
        scope.project_id,
        user_id,
        key
    ]));
    let id = crate::backends::encode_id(
        "sr_",
        0,
        id_hash[..10].try_into().expect("exact slice length"),
    )
    .expect("zero is a valid timestamp");
    let expires_at_ms = now.saturating_add(120_000).min(session.expires_at_ms);
    let draft = function_admission::DraftFunctionTest {
        function_name: request
            .path
            .as_deref()
            .and_then(runbook_spec::functions::function_path)
            .map(|(_, name, _)| name.to_owned()),
        id,
        actor: user_id.clone(),
        session_id: session.session_id.clone(),
        auth_user_id: session.auth_user_id.clone(),
        request_fingerprint: super::hex(&super::fingerprint(&r.body)),
        code_digest: source_digest(&request.source),
        draft_digest,
        source: request.source,
        inputs,
        contract,
        execution,
        policy_revision: policy.revision,
        created_at_ms: now,
        expires_at_ms,
        allocation_ms: 30_000,
        excluded_connections,
    };
    let result = backends
        .queue_function_test(scope, draft)
        .await
        .map_err(|e| function_error(r, e))?;
    Ok(response(202, result))
}
