use super::*;
use runbook_core::{
    catalog::TenantScope,
    directory::DirectoryStore,
    function_admission::{DraftFunctionTest, DraftTestClaim, DraftTestState, DraftTestUpdate},
};

pub(crate) fn is_draft_step(sr: &str) -> bool {
    // Draft IDs use a reserved zero ULID timestamp namespace and a digest of
    // the authorized test request. Execution step IDs have real timestamps.
    sr.starts_with("sr_0000000000")
}

async fn testing<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    worker: &RunnerId,
    sr: &str,
) -> Result<(TenantScope, DraftFunctionTest, DraftTestState), Error> {
    if !backends.supports_functions() || !is_draft_step(sr) {
        return Err(FORBIDDEN);
    }
    let (scope, draft, state) = backends
        .load_function_test(&runner.org_id, sr)
        .await
        .map_err(storage)?
        .ok_or((404, "resource.not_found"))?;
    if runner.runner_id.as_ref().is_some_and(|id| id != worker) {
        return Err(FORBIDDEN);
    }
    let now = backends.wall_clock_ms();
    let registry = backends
        .runners()
        .status(&scope.org_id, now)
        .await
        .map_err(runner_error)?;
    if registry.install_id.as_ref() != Some(&runner.install_id) {
        return Err(FORBIDDEN);
    }
    function_admission::check_worker(&registry, &scope.project_id, worker, &draft.execution, now)
        .map_err(|e| (409, e.code()))?;
    let directory = backends
        .directory()
        .snapshot(&scope.org_id)
        .await
        .map_err(storage)?;
    if !directory.users.get(&draft.actor).is_some_and(|u| u.active)
        || !matches!(
            directory.project_role(&scope.project_id, &draft.actor),
            Some(ProjectRole::Admin | ProjectRole::Editor)
        )
        || directory.archived_projects.contains(&scope.project_id)
    {
        return Err(FORBIDDEN);
    }
    let store = backends.authoring().scoped(scope.clone());
    let policy = store
        .functions()
        .ok_or(FORBIDDEN)?
        .function_policy()
        .await
        .map_err(storage)?;
    if !policy.enabled
        || policy.revision != draft.policy_revision
        || policy.group_id.as_deref() != Some(&draft.execution.group_id)
    {
        return Err((409, "function.policy_changed"));
    }
    if !draft.execution.connections.is_empty() {
        let bindings = backends
            .function_bindings(&scope, &draft.execution.group_id)
            .await
            .map_err(storage)?;
        if !function_admission::check_bindings(&draft.execution, &bindings)
            || !draft.execution.connections.keys().all(|name| {
                bindings
                    .get(name)
                    .is_some_and(function_admission::test_binding)
            })
        {
            return Err((409, "function.binding_changed"));
        }
    }
    Ok((scope, draft, state))
}

fn active_test_claim<'a>(
    state: &'a DraftTestState,
    worker: &RunnerId,
    claim: &ClaimRef,
    now: i64,
) -> Result<&'a DraftTestClaim, Error> {
    state
        .claim
        .as_ref()
        .filter(|current| {
            &current.worker == worker
                && &current.binding == claim
                && current.deadline_ms > now
                && state.outcome.is_none()
        })
        .ok_or(FORBIDDEN)
}

pub(crate) async fn draft_operation<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    sr: &str,
    operation: &str,
) -> Result<(u16, Value), Error> {
    let worker = runner.runner_id.as_ref().ok_or(FORBIDDEN)?;
    let (scope, draft, state) = testing(backends, runner, worker, sr).await?;
    let now = backends.wall_clock_ms();
    let value = match operation {
        "claim" => {
            let request: ClaimRequest = crate::runners::decode(r)?;
            if r.body["function_protocol_version"].as_u64() != Some(1)
                || request.take_over
                || request
                    .actor
                    .as_ref()
                    .is_some_and(|actor| actor.kind != ActorKind::Agent)
            {
                return Err(FORBIDDEN);
            }
            if state.claim.is_some() {
                return Err((409, "function.test_already_claimed"));
            }
            let claim = DraftTestClaim {
                worker: worker.clone(),
                binding: ClaimRef {
                    id: format!("clm_{}", r.new_id)
                        .parse()
                        .map_err(|_| (422, "request.invalid"))?,
                    generation: 1u64.try_into().expect("nonzero"),
                },
                deadline_ms: now
                    .saturating_add(draft.allocation_ms)
                    .min(draft.expires_at_ms),
            };
            backends
                .update_function_test(&scope, &draft, DraftTestUpdate::Claim(claim))
                .await
                .map_err(test_store_error)?
        }
        "artifact" => {
            active_test_claim(&state, worker, &claim_query(r)?, now)?;
            if runbook_spec::functions::source_digest(&draft.source) != draft.code_digest {
                return Err((503, "function.source_mismatch"));
            }
            json!({"source":draft.source,"inputs":draft.inputs,
                "input_schema":runbook_spec::schema_json(&draft.contract.inputs),
                "output_schema":runbook_spec::schema_json(&draft.contract.outputs),"operation":null})
        }
        "heartbeat" => {
            let request: HeartbeatRequest = crate::runners::decode(r)?;
            let current = active_test_claim(&state, worker, &request.claim, now)?;
            json!({"claim":current.binding,"lease_deadline_at":current.deadline_ms})
        }
        "report" => {
            let report: ReportRequest = crate::runners::decode(r)?;
            if report.step_run_id.as_str() != sr
                || !report.evidence.is_empty()
                || r.body["function"]["protocol_version"].as_u64() != Some(1)
            {
                return Err((422, "request.invalid"));
            }
            let claim = active_test_claim(&state, worker, &report.claim, now)?.clone();
            let success = report.status == ReportStatus::Succeeded;
            let outputs = if success {
                let raw = json!(report.outputs);
                if raw.to_string().len() > MAX_FUNCTION_STDOUT_BYTES {
                    return Err((422, "step.outputs_too_large"));
                }
                let scrubbed = scrub_value(raw);
                runbook_spec::resolve_data(&draft.contract.outputs, &scrubbed)
                    .map_err(|_| (422, "step.invalid_outputs"))?
            } else {
                json!(null)
            };
            let logs = report.logs.iter().map(|line| line.len()).sum::<usize>();
            if logs > MAX_FUNCTION_STDERR_BYTES {
                return Err((422, "step.logs_too_large"));
            }
            let failure = r.body["function"]["failure"].as_str();
            let failure = failure.filter(|f| {
                matches!(
                    *f,
                    "transient"
                        | "timeout"
                        | "invalid_output"
                        | "invalid_input"
                        | "execution_failed"
                        | "blocked"
                        | "artifact_digest_mismatch"
                        | "capability_mismatch"
                        | "policy_denied"
                        | "process_exit"
                        | "output_limit"
                        | "redaction_failed"
                        | "environment_unavailable"
                        | "environment_retired"
                        | "runtime_mismatch"
                        | "quota_exhausted"
                        | "sandbox_unavailable"
                )
            });
            if report.cost.as_ref().is_some_and(|cost| {
                !cost.valid()
                    || cost.model_usd != 0.0
                    || cost.input_tokens != 0
                    || cost.output_tokens != 0
                    || cost.cached_tokens != 0
            }) {
                return Err((422, "function.invalid_compute_usage"));
            }
            let result = json!({
                "status": if success { "succeeded" } else { "failed" },
                "outputs":outputs,"logs":runbook_core::redact::redact_lines(report.logs),
                "duration_ms":now.saturating_sub(claim.deadline_ms.saturating_sub(draft.allocation_ms)),
                "exit_code":r.body["function"]["exit_code"].as_i64().filter(|code| (0..=255).contains(code)),
                "failure":failure,"cost":report.cost,"receipt_required":false,
            });
            backends
                .update_function_test(&scope, &draft, DraftTestUpdate::Finish(claim, result))
                .await
                .map_err(test_store_error)?
        }
        "release" => {
            let request: HeartbeatRequest = crate::runners::decode(r)?;
            let claim = active_test_claim(&state, worker, &request.claim, now)?.clone();
            backends
                .update_function_test(
                    &scope,
                    &draft,
                    DraftTestUpdate::Finish(claim, json!({"status":"cancelled"})),
                )
                .await
                .map_err(test_store_error)?
        }
        _ => return Err(FORBIDDEN),
    };
    Ok((200, value))
}

pub(crate) async fn draft_grant<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    sr: &str,
    request: &GrantRequest,
) -> Result<(u16, Value), Error> {
    let (scope, draft, state) = testing(backends, runner, &request.runner_id, sr).await?;
    let now = backends.wall_clock_ms();
    let claim = ClaimRef {
        id: request.claim_id.clone(),
        generation: request.generation.try_into().map_err(|_| FORBIDDEN)?,
    };
    let live = active_test_claim(&state, &request.runner_id, &claim, now)?;
    let deadline = live.deadline_ms;
    let mut jti = [0u8; 16];
    backends
        .fill_random(&mut jti)
        .map_err(|_| (503, "server.entropy"))?;
    credential_grant(request, &draft.execution, true)?;
    let capability = FunctionClaimCapability {
        protocol_version: FUNCTION_PROTOCOL_VERSION,
        project_id: scope.project_id.to_string(),
        purpose: FunctionClaimPurpose::DraftTest {
            draft_digest: draft.draft_digest.clone(),
        },
        claim_id: claim.id.to_string(),
        generation: claim.generation.get(),
        code_digest: draft.code_digest,
        execution: draft.execution.clone(),
        deadline_ms: deadline,
    };
    let grant = GrantClaims {
        iss: backends.origin(),
        aud: format!("runner:{}", request.runner_id),
        sub: sr.into(),
        kind: request.kind,
        claim_id: claim.id.to_string(),
        generation: claim.generation.get(),
        runner_id: request.runner_id.to_string(),
        group_id: draft.execution.group_id.clone(),
        agent_id: "function".into(),
        agent_version: "function".into(),
        function: Some(capability),
        operation: None,
        project_id: scope.project_id.to_string(),
        destructive: false,
        // DraftTest purpose enforces read-only connections independently of
        // the decision-grant reach field, which is invalid on function grants.
        reach: None,
        network: None,
        connections: Some(
            draft
                .execution
                .connections
                .values()
                .map(|v| v.connection_id.clone())
                .collect(),
        ),
        model_profile: None,
        model_id: None,
        max_tokens: None,
        timeout_ms: Some(draft.allocation_ms as u64),
        step_deadline_ms: Some(deadline),
        credential_id: request.credential_id.clone(),
        credential_version: request.credential_version,
        delivery: request.delivery,
        anthropic_vaults: None,
        iat: now / 1000,
        exp: deadline / 1000,
        jti: runbook_core::authoring::hex(&jti),
    };
    let keys = backends.signing_keys().await.map_err(|e| (503, e.code()))?;
    let grant = keys
        .sign(KeyPurpose::Grant, GRANT_TYP, &grant)
        .map_err(|e| (503, e.code()))?;
    Ok((
        200,
        json!(GrantView {
            grant,
            expires_at: deadline
        }),
    ))
}
fn test_store_error(error: runbook_core::StoreError) -> Error {
    match error {
        runbook_core::StoreError::InvalidBatch(code) => (409, code),
        runbook_core::StoreError::NotFound => (404, "resource.not_found"),
        _ => storage(error),
    }
}
