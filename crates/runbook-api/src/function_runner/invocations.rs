use super::*;
use crate::executions::ExecutionBackend;
use runbook_core::{
    directory::DirectoryStore,
    function_source_read::{
        MAX_CURSOR_BYTES, ReadAction, ReadClaim, ReadGrant, ReadSnapshot, cursor_key,
    },
    operation_receipts::invocation::InvocationOwner,
    webhooks::{FunctionInvocation, InvocationClaim, InvocationOutcome},
};

const INVOCATION_PROTOCOL: u64 = 1;

pub(crate) async fn ready<B: Backends>(
    backends: &B,
    r: &Request,
    principal: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    if r.query.get("protocol").map(String::as_str) != Some("1")
        || principal.kind != RunnerKind::Native
    {
        return Err(FORBIDDEN);
    }
    let group = r.query.get("group").ok_or((422, "request.invalid"))?;
    if principal
        .group_id
        .as_ref()
        .is_none_or(|authorized| authorized.as_str() != group)
    {
        return Err(FORBIDDEN);
    }
    let directory = backends
        .directory()
        .snapshot(&principal.org_id)
        .await
        .map_err(storage)?;
    let now = backends.wall_clock_ms();
    let registry = backends
        .runners()
        .status(&principal.org_id, now)
        .await
        .map_err(runner_error)?;
    if registry.install_id.as_ref() != Some(&principal.install_id)
        || !registry.runners.iter().any(|runner| {
            Some(&runner.id) == principal.runner_id.as_ref()
                && runner
                    .functions
                    .as_ref()
                    .and_then(|f| f.invocation_protocol_version)
                    == Some(INVOCATION_PROTOCOL as u32)
        })
    {
        return Err(FORBIDDEN);
    }
    let projects: Vec<_> = directory
        .projects
        .keys()
        .filter(|project| {
            r.query.get("project").is_none_or(|p| p == project.as_str())
                && !directory.archived_projects.contains(*project)
                && function_admission::group_allows(&registry, project, group)
        })
        .map(|p| p.to_string())
        .collect();
    let items = backends
        .due_invocations(&principal.org_id, &projects, group)
        .await
        .map_err(storage)?
        .into_iter()
        .map(|(invocation, ready_at)| {
            json!({
                "invocation_id": invocation.id,
                "execution_id": invocation.execution_id,
                "project_id": invocation.scope.project_id,
                "ready_at": ready_at,
                "function": invocation.target.execution,
            })
        })
        .collect::<Vec<_>>();
    Ok((200, json!({"items": items})))
}

async fn eligible<B: Backends>(
    backends: &B,
    principal: &RunnerPrincipal,
    invocation: &FunctionInvocation,
    worker: &RunnerId,
    live: Option<&InvocationClaim>,
) -> Result<(), Error> {
    if principal
        .runner_id
        .as_ref()
        .is_some_and(|runner| runner != worker)
    {
        return Err(FORBIDDEN);
    }
    let scope = &invocation.scope;
    let now = backends.wall_clock_ms();
    let mut registry = backends
        .runners()
        .status(&scope.org_id, now)
        .await
        .map_err(runner_error)?;
    if registry.install_id.as_ref() != Some(&principal.install_id) {
        return Err(FORBIDDEN);
    }
    if !registry.runners.iter().any(|runner| {
        &runner.id == worker
            && runner.kind == RunnerKind::Native
            && runner
                .functions
                .as_ref()
                .and_then(|f| f.invocation_protocol_version)
                == Some(1)
    }) {
        return Err((409, "function.invocation_worker_unsupported"));
    }
    if let Some(claim) = live.filter(|c| &c.worker == worker && c.lease_until_ms > now) {
        // A lease capped by the attempt deadline gives a conservative lower bound.
        let observed = claim
            .lease_until_ms
            .saturating_sub(runbook_core::webhooks::INVOCATION_LEASE_MS);
        function_admission::count_claim_heartbeat(&mut registry, worker, observed, now);
    }
    let pin = &invocation.target.execution;
    function_admission::check_worker(&registry, &scope.project_id, worker, pin, now)
        .map_err(|e| (409, e.code()))?;
    let directory = backends
        .directory()
        .snapshot(&scope.org_id)
        .await
        .map_err(storage)?;
    let runbook = source_runbook(invocation)?;
    if !runbook_core::function_source_read::reviewed_source_allowed(
        &directory,
        scope,
        &invocation.target.sponsor,
        invocation.target.reviewed_runbooks.as_ref(),
        &runbook,
    ) {
        return Err((403, "function.source_access_revoked"));
    }
    let store = backends.authoring().scoped(scope.clone());
    let policy = store
        .functions()
        .ok_or(FORBIDDEN)?
        .function_policy()
        .await
        .map_err(storage)?;
    if !policy.enabled
        || policy.group_id.as_deref() != Some(pin.group_id.as_str())
        || (policy.writes_blocked && pin.connections.values().any(|p| p.permits_mutation))
    {
        return Err((409, "function.policy_changed"));
    }
    if !pin.connections.is_empty() {
        let live =
            function_admission::group_bindings(&registry, &scope.project_id, &pin.group_id, now);
        if !function_admission::check_bindings(pin, &live)
            || pin.connections.keys().any(|name| {
                !live
                    .get(name)
                    .is_some_and(function_admission::webhook_binding_allowed)
            })
        {
            return Err((409, "function.binding_changed"));
        }
    }
    Ok(())
}

async fn artifact<B: Backends>(
    backends: &B,
    invocation: &FunctionInvocation,
) -> Result<(String, runbook_spec::functions::FunctionContract), Error> {
    let store = backends.authoring().scoped(invocation.scope.clone());
    let functions = store.functions().ok_or(FORBIDDEN)?;
    let pin = &invocation.target.version;
    let mut versions = functions
        .function_versions(
            &invocation.target.function_name,
            pin.version.checked_add(1),
            1,
        )
        .await
        .map_err(storage)?;
    let version = versions
        .pop()
        .filter(|v| v.entry.version == *pin)
        .ok_or((404, "resource.not_found"))?;
    let source = functions
        .function_source(pin)
        .await
        .map_err(storage)?
        .ok_or((404, "resource.not_found"))?;
    Ok((source, version.entry.contract))
}

#[derive(serde::Deserialize)]
struct InvocationFunctionReport {
    protocol_version: u32,
    failure: Option<String>,
}
#[derive(serde::Deserialize)]
struct RunnerReport {
    claim: ClaimRef,
    status: ReportStatus,
    #[serde(default)]
    outputs: Data,
    #[serde(default)]
    logs: Vec<String>,
    function: InvocationFunctionReport,
    cost: Option<StepCost>,
}

pub(crate) async fn handle<B: Backends>(
    backends: &B,
    r: &Request,
    principal: &RunnerPrincipal,
    id: &str,
    route: &str,
) -> Result<(u16, Value), Error> {
    let job = backends
        .find_invocation(&principal.org_id, id)
        .await
        .map_err(storage)?
        .ok_or((404, "resource.not_found"))?;
    let action = route.rsplit('/').next().ok_or(FORBIDDEN)?;
    let worker = if action == "grants" {
        crate::runners::decode::<GrantRequest>(r)?.runner_id
    } else if matches!(
        action,
        "source-execution" | "receipt-send" | "receipt-confirm"
    ) {
        r.body["runner_id"]
            .as_str()
            .and_then(|id| id.parse().ok())
            .ok_or(FORBIDDEN)?
    } else {
        principal.runner_id.clone().ok_or(FORBIDDEN)?
    };
    if action == "claim" {
        if principal
            .group_id
            .as_ref()
            .is_none_or(|group| group.as_str() != job.target.execution.group_id)
        {
            return Err(FORBIDDEN);
        }
        if r.body["invocation_protocol_version"].as_u64() != Some(INVOCATION_PROTOCOL) {
            return Err(FORBIDDEN);
        }
        if let Err(error @ (_, reason)) = eligible(backends, principal, &job, &worker, None).await {
            if matches!(
                reason,
                "function.policy_changed"
                    | "function.binding_changed"
                    | "function.source_access_revoked"
                    | "spec.function_image_retired"
            ) {
                backends
                    .deny_invocation_admission(&job, reason)
                    .await
                    .map_err(storage)?;
            }
            return Err(error);
        }
        let claim_id = crate::runners::id(backends, "clm_")?;
        let digest = r
            .idempotency_key
            .as_ref()
            .map(|key| {
                let bytes =
                    serde_json::to_vec(&(key, &r.body)).map_err(|_| (422, "request.invalid"))?;
                Ok::<_, Error>(runbook_core::authoring::hex(
                    &runbook_core::portable::sha256(&bytes),
                ))
            })
            .transpose()?;
        let claim = backends
            .claim_invocation(&job, &worker, &claim_id, digest.as_deref())
            .await
            .map_err(invocation_error)?;
        return Ok((
            200,
            json!({"id":claim.claim_id,"generation":claim.generation,"lease_deadline_at":claim.lease_until_ms}),
        ));
    }
    let binding = match action {
        "function-artifact" => claim_query(r)?,
        "grants" => {
            let request: GrantRequest = crate::runners::decode(r)?;
            ClaimRef {
                id: request.claim_id,
                generation: request.generation.try_into().map_err(|_| FORBIDDEN)?,
            }
        }
        _ => {
            serde_json::from_value(r.body["claim"].clone()).map_err(|_| (422, "request.invalid"))?
        }
    };
    if action == "report"
        && backends
            .invocation_report_replayed(
                &job,
                &worker,
                &binding.id,
                binding.generation.get(),
                &report_digest(r)?,
            )
            .await
            .map_err(invocation_error)?
    {
        eligible(backends, principal, &job, &worker, None).await?;
        return Ok((200, json!({})));
    }
    let claim = backends
        .live_invocation(&job, &worker, &binding.id, binding.generation.get())
        .await
        .map_err(invocation_error)?;
    eligible(backends, principal, &job, &worker, Some(&claim)).await?;
    let body = match action {
        "heartbeat" => {
            json!({"lease_deadline_at": backends.heartbeat_invocation(&claim).await.map_err(invocation_error)?})
        }
        "function-artifact" => invocation_artifact(backends, &claim).await?,
        "grants" => return grant(backends, &claim, &crate::runners::decode(r)?).await,
        "source-execution" => return source_execution(backends, r, &claim).await,
        "receipt-send" | "receipt-confirm" => {
            return receipt_action(backends, r, &claim, action).await;
        }
        "report" => {
            let report: RunnerReport = crate::runners::decode(r)?;
            if report.claim != binding
                || report.function.protocol_version != FUNCTION_PROTOCOL_VERSION
                || report.logs.iter().map(String::len).sum::<usize>() > MAX_FUNCTION_STDERR_BYTES
                || report.cost.as_ref().is_some_and(|c| {
                    !c.valid()
                        || c.model_usd != 0.0
                        || c.input_tokens != 0
                        || c.output_tokens != 0
                        || c.cached_tokens != 0
                })
            {
                return Err((422, "request.invalid"));
            }
            let outputs = if report.status == ReportStatus::Succeeded {
                let (_, contract) = artifact(backends, &job).await?;
                runbook_spec::resolve_data(&contract.outputs, &scrub_value(json!(report.outputs)))
                    .ok()
            } else {
                None
            };
            let outputs: Option<Data> = outputs
                .map(serde_json::from_value)
                .transpose()
                .map_err(|_| (422, "function.invalid_output"))?;
            let failure = outputs.is_none().then(|| {
                if report.status == ReportStatus::Succeeded {
                    "invalid_output".into()
                } else {
                    report
                        .function
                        .failure
                        .as_ref()
                        .filter(|failure| {
                            failure.len() <= 64
                                && failure.bytes().all(|b| b.is_ascii_lowercase() || b == b'_')
                        })
                        .cloned()
                        .unwrap_or_else(|| "process_exit".into())
                }
            });
            let retryable = failure.as_deref().is_some_and(|f| {
                matches!(
                    f,
                    "timeout"
                        | "process_exit"
                        | "transient"
                        | "quota_exhausted"
                        | "sandbox_unavailable"
                        // A platform outage outlasted the worker's retries,
                        // or the sandbox was lost mid-run (keyed writes stay
                        // fenced by their receipt).
                        | "artifact_unavailable"
                        | "vault_unavailable"
                        | "sandbox_lost"
                )
            });
            backends
                .report_invocation(
                    &claim,
                    InvocationOutcome {
                        exit_code: r.body["function"]["exit_code"]
                            .as_u64()
                            .and_then(|v| u8::try_from(v).ok()),
                        outputs,
                        failure,
                        retryable,
                        logs: runbook_core::redact::redact_lines(report.logs),
                        compute: report.cost,
                        report_digest: Some(report_digest(r)?),
                    },
                )
                .await
                .map_err(invocation_error)?;
            json!({})
        }
        "release" => {
            backends
                .report_invocation(
                    &claim,
                    InvocationOutcome {
                        exit_code: None,
                        outputs: None,
                        failure: Some("claim_released".into()),
                        retryable: true,
                        logs: Vec::new(),
                        compute: None,
                        report_digest: None,
                    },
                )
                .await
                .map_err(invocation_error)?;
            json!({})
        }
        _ => return Err(FORBIDDEN),
    };
    Ok((200, body))
}

async fn invocation_artifact<B: Backends>(
    backends: &B,
    claim: &InvocationClaim,
) -> Result<Value, Error> {
    let result = async {
        let (source, contract) = artifact(backends, &claim.invocation).await?;
        let inputs = json!({"event": claim.invocation.event});
        runbook_spec::resolve_data(&contract.inputs, &inputs)
            .map_err(|_| (422, "function.invalid_input"))?;
        let operation = backends.invocation_operation(claim).await.map_err(invocation_error)?;
        Ok(json!({"source":source,"inputs":inputs,"input_schema":runbook_spec::schema_json(&contract.inputs),
            "output_schema":runbook_spec::schema_json(&contract.outputs),"operation":operation}))
    }.await;
    if let Err((_, reason)) = &result
        && matches!(
            *reason,
            "function.invalid_input"
                | "receipt.quota"
                | "receipt.waiting"
                | "receipt.fingerprint_conflict"
        )
    {
        backends
            .report_invocation(
                claim,
                InvocationOutcome {
                    exit_code: None,
                    outputs: None,
                    failure: Some((*reason).into()),
                    retryable: false,
                    logs: Vec::new(),
                    compute: None,
                    report_digest: None,
                },
            )
            .await
            .map_err(invocation_error)?;
    }
    result
}

async fn grant<B: Backends>(
    backends: &B,
    claim: &InvocationClaim,
    request: &GrantRequest,
) -> Result<(u16, Value), Error> {
    let invocation = &claim.invocation;
    let pin = &invocation.target.execution;
    let operation = backends
        .invocation_operation(claim)
        .await
        .map_err(invocation_error)?;
    credential_grant(
        request,
        pin,
        operation.as_ref().is_some_and(|o| o.provider_ref.is_some()),
    )?;
    let now = backends.wall_clock_ms();
    let mut jti = [0; 16];
    backends
        .fill_random(&mut jti)
        .map_err(|_| (503, "server.entropy"))?;
    let grant = GrantClaims {
        iss: backends.origin(),
        aud: format!("runner:{}", claim.worker),
        sub: invocation.id.clone(),
        kind: request.kind,
        claim_id: claim.claim_id.to_string(),
        generation: claim.generation,
        runner_id: claim.worker.to_string(),
        group_id: pin.group_id.clone(),
        agent_id: "function".into(),
        agent_version: "function".into(),
        function: Some(FunctionClaimCapability {
            protocol_version: FUNCTION_PROTOCOL_VERSION,
            project_id: invocation.scope.project_id.to_string(),
            purpose: FunctionClaimPurpose::Invocation {
                invocation_id: invocation.id.clone(),
            },
            claim_id: claim.claim_id.to_string(),
            generation: claim.generation,
            code_digest: invocation.target.version.digest.clone(),
            execution: pin.clone(),
            deadline_ms: claim.attempt_deadline_ms,
        }),
        operation,
        project_id: invocation.scope.project_id.to_string(),
        destructive: false,
        reach: None,
        network: None,
        connections: Some(
            pin.connections
                .values()
                .map(|c| c.connection_id.clone())
                .collect(),
        ),
        model_profile: None,
        model_id: None,
        max_tokens: None,
        timeout_ms: Some(30_000),
        step_deadline_ms: Some(claim.attempt_deadline_ms),
        credential_id: request.credential_id.clone(),
        credential_version: request.credential_version,
        delivery: request.delivery,
        anthropic_vaults: None,
        iat: now / 1000,
        exp: claim.lease_until_ms / 1000,
        jti: runbook_core::authoring::hex(&jti),
    };
    let keys = backends.signing_keys().await.map_err(|e| (503, e.code()))?;
    let token = keys
        .sign(KeyPurpose::Grant, GRANT_TYP, &grant)
        .map_err(|e| (503, e.code()))?;
    Ok((
        200,
        json!(GrantView {
            grant: token,
            expires_at: claim.lease_until_ms
        }),
    ))
}

async fn source_execution<B: Backends>(
    backends: &B,
    r: &Request,
    claim: &InvocationClaim,
) -> Result<(u16, Value), Error> {
    if r.body.as_object().is_none_or(|fields| {
        fields.keys().any(|name| {
            !matches!(
                name.as_str(),
                "runner_id" | "claim" | "action" | "continuation"
            )
        })
    }) {
        return Err(FORBIDDEN);
    }
    let action: ReadAction =
        serde_json::from_value(r.body["action"].clone()).map_err(|_| (422, "request.invalid"))?;
    let result = read_source_page(backends, r, claim, action).await;
    let bytes = result
        .as_ref()
        .ok()
        .map(|page| page.data_base64.trim_end_matches('=').len() * 3 / 4);
    backends
        .audit_invocation_read(claim, action, bytes)
        .await
        .map_err(invocation_error)?;
    Ok((200, json!(result?)))
}

fn source_runbook(invocation: &FunctionInvocation) -> Result<runbook_model::RunbookId, Error> {
    invocation.event["runbook_id"]
        .as_str()
        .and_then(|id| id.parse().ok())
        .ok_or(FORBIDDEN)
}

async fn read_source_page<B: Backends>(
    backends: &B,
    r: &Request,
    claim: &InvocationClaim,
    action: ReadAction,
) -> Result<runbook_core::function_source_read::ReadPage, Error> {
    let job = &claim.invocation;
    let directory = backends
        .directory()
        .snapshot(&job.scope.org_id)
        .await
        .map_err(storage)?;
    let claim_context = ReadClaim {
        scope: job.scope.clone(),
        source: job.execution_id.clone(),
        runbook: source_runbook(job)?,
        owner: InvocationOwner {
            invocation_id: job.id.clone(),
            claim_id: claim.claim_id.clone(),
            generation: claim.generation,
            runner_id: claim.worker.to_string(),
        },
        authorization_generation: job.target.authorization_generation,
        lease_end_ms: claim.lease_until_ms,
        deadline_ms: claim.attempt_deadline_ms,
    };
    let reviewed = ReadGrant::approve(
        &claim_context,
        job.target.sponsor.clone(),
        job.target.reviewed_runbooks.clone(),
        job.target.read_source_execution,
        &directory,
    )
    .map_err(|_| FORBIDDEN)?;
    let now = backends.wall_clock_ms();
    let source = reviewed
        .authorize(&claim_context, &directory, now)
        .map_err(|_| FORBIDDEN)?;
    let source = source.clone();
    let cursor = match &r.body["continuation"] {
        Value::Null => None,
        Value::String(value) if value.len() == MAX_CURSOR_BYTES => Some(value.as_str()),
        _ => return Err(FORBIDDEN),
    };
    let executions = backends.executions();
    let mut view = match action {
        ReadAction::Detail => json!(
            executions
                .read(&job.scope, &source)
                .await
                .map_err(|e| (e.status, e.code))?
        ),
        ReadAction::Report => json!(
            executions
                .report(&job.scope, &source)
                .await
                .map_err(|e| (e.status, e.code))?
        ),
    };
    view.sort_all_objects();
    let ring = backends.signing_keys().await.map_err(|e| (503, e.code()))?;
    let key = ring
        .current(KeyPurpose::Grant)
        .ok_or((503, "signing.unavailable"))?;
    let keys = std::iter::once(cursor_key(&key.seed())).chain(
        ring.keys()
            .iter()
            .filter(|key| key.purpose == KeyPurpose::Grant && key.retired_at.is_some())
            .map(|key| cursor_key(&key.seed())),
    );
    let snapshot = ReadSnapshot::new(&reviewed, action, &view, keys).map_err(invocation_error)?;
    let live = backends
        .live_invocation(job, &claim.worker, &claim.claim_id, claim.generation)
        .await
        .map_err(invocation_error)?;
    let directory = backends
        .directory()
        .snapshot(&job.scope.org_id)
        .await
        .map_err(storage)?;
    let current = ReadClaim {
        lease_end_ms: live.lease_until_ms,
        ..claim_context
    };
    snapshot
        .page(
            &reviewed,
            &current,
            &directory,
            action,
            cursor,
            backends.wall_clock_ms(),
        )
        .map_err(|error| match error {
            StoreError::InvalidBatch("function.source_read_changed") => {
                (409, "function.source_read_changed")
            }
            _ => FORBIDDEN,
        })
}

async fn receipt_action<B: Backends>(
    backends: &B,
    r: &Request,
    claim: &InvocationClaim,
    action: &str,
) -> Result<(u16, Value), Error> {
    let get = |key: &str| r.body[key].as_str().ok_or((422, "request.invalid"));
    let action = if action == "receipt-send" {
        let fingerprint = super::receipt_routes::decode_digest(get("request_fingerprint")?)
            .ok_or((422, "request.invalid"))?;
        let id = crate::backends::new_id(backends, "exch_", backends.wall_clock_ms())
            .map_err(storage)?;
        runbook_core::operation_receipts::ReceiptAction::Send {
            exchange_id: id,
            connection_id: get("connection")?.into(),
            request_fingerprint: fingerprint,
        }
    } else {
        runbook_core::operation_receipts::ReceiptAction::Confirm {
            exchange_id: get("exchange_id")?.into(),
            provider_ref: runbook_core::redact::redact_lines(vec![get("provider_ref")?.into()])
                .join(" "),
        }
    };
    let receipt = backends
        .invocation_receipt_action(claim, action)
        .await
        .map_err(invocation_error)?;
    Ok((200, json!({"exchange_id":receipt})))
}

fn invocation_error(error: StoreError) -> Error {
    match error {
        StoreError::InvalidBatch(code) => (409, code),
        StoreError::NotFound => (404, "resource.not_found"),
        _ => storage(error),
    }
}

fn report_digest(r: &Request) -> Result<String, Error> {
    let bytes = serde_json::to_vec(&r.body).map_err(|_| (422, "request.invalid"))?;
    Ok(runbook_core::authoring::hex(
        &runbook_core::portable::sha256(&bytes),
    ))
}
