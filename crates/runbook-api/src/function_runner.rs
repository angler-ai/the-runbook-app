//! Runner-token operations for pinned function work.
use crate::{
    Request,
    backends::Backends,
    grants,
    runners::{Error, runner_error, storage},
};
use runbook_core::{
    StoreError,
    actor::ActorWork,
    authoring::{AuthoringFactory, AuthoringStore},
    function_admission,
    function_store::FunctionStore,
    grants::{function_allowed, function_target, runner_key},
    operation_receipts::{OperationReceipt, OperationReceiptStore, ReceiptState},
    runners::{RunnerPrincipal, RunnerStore},
    signing::{GRANT_TYP, GrantClaims, JwtSigner, KeyPurpose, KeyRing},
};
use runbook_model::{function::*, *};
use runbook_spec::functions::FunctionSource;
use serde_json::{Value, json};

mod drafts;
pub(crate) mod invocations;
mod receipt_routes;
pub(crate) use drafts::{draft_grant, draft_operation, is_draft_step};
pub(crate) use receipt_routes::receipt;

const FORBIDDEN: Error = (403, "auth.forbidden");

pub(crate) async fn admission<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    worker_id: &RunnerId,
    work: &ActorWork<B::Execution>,
    sr: &StepRunId,
) -> Result<std::collections::BTreeMap<String, function_admission::ReviewedBinding>, Error> {
    if work.record.version.is_none() && work.record.draft_test.is_none() {
        return Err(FORBIDDEN);
    }
    let scope = &work.runtime.scope;
    let store = backends.authoring().scoped(scope.clone());
    let policy = store
        .functions()
        .ok_or((503, "function.storage_unavailable"))?
        .function_policy()
        .await
        .map_err(storage)?;
    let pin = function_target(work, sr)
        .and_then(|(_, _, step)| step.execution.as_ref())
        .ok_or(FORBIDDEN)?;
    let mut registry = backends
        .runners()
        .status(&scope.org_id, work.at_ms())
        .await
        .map_err(runner_error)?;
    if registry.install_id.as_ref() != Some(&runner.install_id)
        || runner.runner_id.as_ref().is_some_and(|id| id != worker_id)
    {
        return Err(FORBIDDEN);
    }
    let group_id: RunnerGroupId = pin.group_id.parse().map_err(|_| FORBIDDEN)?;
    function_allowed(work, sr, &policy, &group_id).map_err(|e| {
        let e = crate::actor_store::actor_error(e);
        (e.status, e.code)
    })?;
    if !function_admission::group_allows(&registry, &scope.project_id, &pin.group_id)
        || !registry.runners.iter().any(|worker| {
            &worker.id == worker_id
                && worker.kind == RunnerKind::Native
                && worker.group_id.as_str() == pin.group_id
        })
    {
        return Err(FORBIDDEN);
    }
    if function_admission::builtin_removed(&registry, pin, work.at_ms()) {
        return Err((409, "spec.function_image_retired"));
    }
    // The directory heartbeat schedules new work. This claim also has
    // direct evidence of liveness from the authenticated worker, renewed
    // independently while Kubernetes provisions its pod. Count it only
    // in this snapshot, for this owner. Never change the advertised
    // status, protocol, image, bindings, or eligibility for a new claim.
    if let Some(claim) = work.snapshot.claims.get(sr)
        && !claim.released
        && claim.session.principal == runner_key(worker_id)
        && let Some(deadline) = claim.lease_deadline_at_ms
        && deadline > work.at_ms()
    {
        function_admission::count_claim_heartbeat(
            &mut registry,
            worker_id,
            deadline.saturating_sub(runbook_core::claims::AGENT_LEASE_MS),
            work.at_ms(),
        );
    }
    function_admission::check_worker(&registry, &scope.project_id, worker_id, pin, work.at_ms())
        .map_err(|reason| (409, reason.code()))?;
    if !pin.connections.is_empty() {
        // Use the same registry snapshot for eligibility and binding consensus.
        let bindings = function_admission::group_bindings(
            &registry,
            &scope.project_id,
            &pin.group_id,
            work.at_ms(),
        );
        if !function_admission::check_bindings(pin, &bindings) {
            return Err((409, "function.binding_changed"));
        }
        return Ok(bindings);
    }
    Ok(Default::default())
}

fn live_claim<'a, B: Backends>(
    work: &'a ActorWork<B::Execution>,
    sr: &StepRunId,
    worker: &RunnerId,
    claim: &ClaimRef,
) -> Result<&'a runbook_core::ClaimWrite, Error> {
    let key = runner_key(worker);
    let current = work
        .snapshot
        .claims
        .get(sr)
        .filter(|current| {
            !current.released
                && current.session.principal == key
                && current.claim_id == claim.id
                && current.generation == claim.generation.get()
                && current
                    .lease_deadline_at_ms
                    .is_some_and(|at| at > work.at_ms())
        })
        .ok_or(FORBIDDEN)?;
    let state = &work.runtime.state;
    let step = &state.steps[work.step_index(sr).map_err(|_| FORBIDDEN)?];
    if step.status != StepStatus::Claimed {
        return Err(FORBIDDEN);
    }
    Ok(current)
}

fn code_digest(source: &FunctionSource) -> Result<&str, Error> {
    match source {
        FunctionSource::Inline { digest, .. } => Ok(digest),
        FunctionSource::Library { version, .. } => {
            version.as_ref().map(|v| v.digest.as_str()).ok_or(FORBIDDEN)
        }
    }
}

pub(crate) async fn artifact<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    sr: &str,
) -> Result<(u16, Value), Error> {
    if is_draft_step(sr) {
        return draft_operation(backends, r, runner, sr, "artifact").await;
    }
    let worker_id = runner.runner_id.as_ref().ok_or(FORBIDDEN)?;
    let (sr, scope, execution) = grants::step_scope(backends, runner, sr).await?;
    let (_, work) = grants::work(backends, &scope, &execution).await?;
    let claim = claim_query(r)?;
    let live = live_claim::<B>(&work, &sr, worker_id, &claim)?;
    admission(backends, runner, worker_id, &work, &sr).await?;
    let (node, task, function) = function_target(&work, &sr).ok_or(FORBIDDEN)?;
    let step = &work.runtime.state.steps[work.step_index(&sr).map_err(|_| FORBIDDEN)?];
    let (inputs, _) = runbook_engine::function_arguments(&work.runtime.state, step, node, task)
        .map_err(|e| (422, e.code()))?;
    let operation = current_receipt(backends, &work, &sr, live)
        .await?
        .as_ref()
        .map(operation_view)
        .transpose()?;
    let source = match &function.source {
        FunctionSource::Inline { script, .. } => script.clone(),
        FunctionSource::Library { version, .. } => {
            let catalog = backends.authoring().scoped(scope);
            catalog
                .functions()
                .ok_or((503, "function.storage_unavailable"))?
                .function_source(version.as_ref().ok_or(FORBIDDEN)?)
                .await
                .map_err(storage)?
                .ok_or((404, "resource.not_found"))?
        }
    };
    if runbook_spec::functions::source_digest(&source) != code_digest(&function.source)? {
        return Err((503, "function.source_mismatch"));
    }
    Ok((
        200,
        json!({
            "source":source, "inputs":inputs,
            "input_schema":runbook_spec::schema_json(function.inputs.as_ref().ok_or(FORBIDDEN)?),
            "output_schema":runbook_spec::schema_json(&task.outputs),
            "operation":operation,
        }),
    ))
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn grant<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    work: ActorWork<B::Execution>,
    sr: &StepRunId,
    request: &GrantRequest,
    keys: &KeyRing,
    jti: String,
) -> Result<(u16, Value), Error> {
    let claim = ClaimRef {
        id: request.claim_id.clone(),
        generation: request.generation.try_into().map_err(|_| FORBIDDEN)?,
    };
    let live = live_claim::<B>(&work, sr, &request.runner_id, &claim)?;
    admission(backends, runner, &request.runner_id, &work, sr).await?;
    let (node, task, target) = function_target(&work, sr).ok_or(FORBIDDEN)?;
    let operation = current_receipt(backends, &work, sr, live)
        .await?
        .as_ref()
        .map(operation_view)
        .transpose()?;
    let pin = target.execution.as_ref().ok_or(FORBIDDEN)?;
    let step = &work.runtime.state.steps[work.step_index(sr).map_err(|_| FORBIDDEN)?];
    let deadline = runbook_engine::function_deadline(&work.runtime.state, step).ok_or(FORBIDDEN)?;
    let deadline = work
        .record
        .draft_test
        .as_ref()
        .map_or(deadline, |t| deadline.min(t.expires_at_ms));
    let expires_at = deadline.min(live.lease_deadline_at_ms.ok_or(FORBIDDEN)?);
    if expires_at <= work.at_ms() {
        return Err(FORBIDDEN);
    }
    let capability = FunctionClaimCapability {
        protocol_version: FUNCTION_PROTOCOL_VERSION,
        project_id: work.runtime.scope.project_id.to_string(),
        purpose: FunctionClaimPurpose::Published {
            version_id: work.record.version_id.to_string(),
        },
        claim_id: claim.id.to_string(),
        generation: claim.generation.get(),
        code_digest: code_digest(&target.source)?.into(),
        execution: pin.clone(),
        deadline_ms: deadline,
    };
    credential_grant(
        request,
        pin,
        work.record.draft_test.is_some()
            || operation
                .as_ref()
                .is_some_and(|op| op.provider_ref.is_some()),
    )?;
    let grant = GrantClaims {
        iss: backends.origin(),
        aud: format!("runner:{}", request.runner_id),
        sub: sr.to_string(),
        kind: request.kind,
        claim_id: claim.id.to_string(),
        generation: request.generation,
        runner_id: request.runner_id.to_string(),
        group_id: pin.group_id.clone(),
        agent_id: "function".into(),
        agent_version: "function".into(),
        function: Some(capability),
        operation,
        project_id: work.runtime.scope.project_id.to_string(),
        destructive: task.destructive,
        reach: None,
        network: None,
        connections: Some(
            pin.connections
                .values()
                .map(|v| v.connection_id.clone())
                .collect(),
        ),
        model_profile: None,
        model_id: None,
        max_tokens: None,
        timeout_ms: node.timeout.map(|d| d.millis),
        step_deadline_ms: Some(deadline),
        credential_id: request.credential_id.clone(),
        credential_version: request.credential_version,
        delivery: request.delivery,
        anthropic_vaults: None,
        iat: work.at_ms() / 1000,
        exp: expires_at / 1000,
        jti,
    };
    let grant = keys
        .sign(KeyPurpose::Grant, GRANT_TYP, &grant)
        .map_err(|e| (503, e.code()))?;
    runbook_core::grants::record_release(work, sr, request)
        .await
        .map_err(function_actor_error)?;
    Ok((200, json!(GrantView { grant, expires_at })))
}

fn claim_query(r: &Request) -> Result<ClaimRef, Error> {
    Ok(ClaimRef {
        id: r
            .query
            .get("claim_id")
            .and_then(|id| id.parse().ok())
            .ok_or(FORBIDDEN)?,
        generation: r
            .query
            .get("generation")
            .and_then(|g| g.parse().ok())
            .ok_or(FORBIDDEN)?,
    })
}

fn credential_grant(
    request: &GrantRequest,
    pin: &FunctionExecutionPin,
    read_only: bool,
) -> Result<(), Error> {
    match request.kind {
        GrantKind::Capability
            if request.credential_id.is_none()
                && request.credential_version.is_none()
                && request.delivery.is_none() =>
        {
            Ok(())
        }
        GrantKind::Credential
            if request.delivery == Some(Delivery::Proxy)
                && request.credential_version.is_some_and(|n| n > 0)
                && pin.connections.values().any(|binding| {
                    request.credential_id.as_deref() == Some(&binding.connection_id)
                        && (!read_only || binding.privilege == FunctionConnectionPrivilege::Read)
                }) =>
        {
            Ok(())
        }
        _ => Err(FORBIDDEN),
    }
}

async fn current_receipt<B: Backends>(
    backends: &B,
    work: &ActorWork<B::Execution>,
    sr: &StepRunId,
    claim: &runbook_core::ClaimWrite,
) -> Result<Option<OperationReceipt>, Error> {
    let Some(reservation) = runbook_core::grants::function_reservation(work, sr, claim, [0; 32])
        .map_err(function_actor_error)?
    else {
        return Ok(None);
    };
    let receipt = backends
        .operation_receipts(&work.runtime.scope)
        .ok_or((503, "function.receipts_unavailable"))?
        .find_operation(&reservation)
        .await
        .map_err(receipt_error)?
        .ok_or((409, "function.receipt_required"))?;
    if receipt.owner.as_ref() != Some(&reservation.owner)
        || receipt.fingerprint != reservation.fingerprint
    {
        return Err((409, "receipt.stale_claim"));
    }
    Ok(Some(receipt))
}

fn operation_view(receipt: &OperationReceipt) -> Result<FunctionOperation, Error> {
    if !matches!(
        receipt.state,
        ReceiptState::Reserved | ReceiptState::Sending | ReceiptState::Confirmed
    ) {
        return Err((409, "receipt.outcome_unknown"));
    }
    Ok(FunctionOperation {
        reference: runbook_core::authoring::hex(&receipt.id.key_hmac),
        provider_ref: receipt.provider_ref.clone(),
    })
}

pub(crate) fn scrub_value(value: Value) -> Value {
    match value {
        Value::String(s) => Value::String(runbook_core::redact::redact_lines(vec![s]).join("\n")),
        Value::Array(items) => Value::Array(items.into_iter().map(scrub_value).collect()),
        Value::Object(fields) => Value::Object(
            fields
                .into_iter()
                .map(|(k, v)| (k, scrub_value(v)))
                .collect(),
        ),
        v => v,
    }
}

#[allow(clippy::too_many_arguments)]
pub(crate) async fn report<B: Backends>(
    backends: &B,
    r: &Request,
    work: ActorWork<B::Execution>,
    sr: &StepRunId,
    worker: &RunnerId,
    actor: &runbook_core::actor::ActorPrincipal,
    mut report: ReportRequest,
    replay: &runbook_core::actor::Replay,
) -> Result<(u16, Value), Error> {
    if r.body["function"]["protocol_version"].as_u64() != Some(1) || !report.evidence.is_empty() {
        return Err((422, "request.invalid"));
    }
    if work
        .replayed::<()>(actor, Some(replay), &format!("report_step:{sr}"))
        .await
        .map_err(function_actor_error)?
        .is_some()
    {
        return Ok((200, Value::Null));
    }
    let current = live_claim::<B>(&work, sr, worker, &report.claim)?;
    if report.status == ReportStatus::Failed
        && r.body["function"]["failure"] == "environment_retired"
    {
        report.summary =
            Some(runbook_core::grants::retired_summary(&work, sr).map_err(function_actor_error)?);
    }
    let receipt = current_receipt(backends, &work, sr, current).await?;
    let scope = work.runtime.scope.clone();
    let receipts = backends.operation_receipts(&scope);
    let receipt = match (receipt, &receipts) {
        (Some(receipt), Some(store)) => Some((store, receipt)),
        (None, _) => None,
        _ => return Err((503, "function.receipts_unavailable")),
    };
    if report.status == ReportStatus::Succeeded {
        if !r.body["function"]["exit_code"].is_null()
            && r.body["function"]["exit_code"].as_i64() != Some(0)
        {
            return Err((422, "step.invalid_function_exit"));
        }
        let (_, task, _) = function_target(&work, sr).ok_or(FORBIDDEN)?;
        let value = scrub_value(json!(report.outputs));
        if value.to_string().len() > MAX_FUNCTION_STDOUT_BYTES {
            return Err((422, "step.outputs_too_large"));
        }
        let resolved = runbook_spec::resolve_data(&task.outputs, &value)
            .map_err(|_| (422, "step.invalid_outputs"))?;
        report.outputs =
            serde_json::from_value(resolved).map_err(|_| (422, "step.invalid_outputs"))?;
    } else {
        report.outputs.clear();
    }
    if report.logs.iter().map(|log| log.len()).sum::<usize>() > MAX_FUNCTION_STDERR_BYTES {
        return Err((422, "step.logs_too_large"));
    }
    report.logs = runbook_core::redact::redact_lines(report.logs);
    report.summary = report
        .summary
        .map(|summary| runbook_core::redact::redact_lines(vec![summary]).join("\n"));
    let transient = report.status == ReportStatus::Failed
        && r.body["function"]["exit_code"].as_i64() == Some(i64::from(FUNCTION_TRANSIENT_EXIT))
        && r.body["function"]["failure"] == "transient"
        && receipt.as_ref().is_none_or(|(_, receipt)| {
            matches!(
                receipt.state,
                ReceiptState::Reserved | ReceiptState::Confirmed
            )
        });
    let code = r.body["function"]["exit_code"]
        .as_u64()
        .and_then(|n| u8::try_from(n).ok());
    runbook_core::grants::report_function(
        work,
        actor,
        &report,
        Some(replay),
        transient,
        code,
        receipt,
    )
    .await
    .map_err(function_actor_error)?;
    Ok((200, Value::Null))
}

fn receipt_error(error: StoreError) -> Error {
    match error {
        StoreError::NotFound => (404, "resource.not_found"),
        StoreError::InvalidBatch("receipt.quota") => (429, "receipt.quota"),
        StoreError::InvalidBatch(code) => (409, code),
        _ => storage(error),
    }
}

pub(crate) fn function_actor_error(error: runbook_core::actor::ActorError) -> Error {
    if let runbook_core::actor::ActorError::Store(error) = error {
        return receipt_error(error);
    }
    let error = crate::actor_store::actor_error(error);
    (error.status, error.code)
}
