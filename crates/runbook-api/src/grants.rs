//! R0-4: what runner tokens do to runs. The claim token claims and works
//! its group's agents' steps (claim, heartbeat, logs, report, release, the
//! claimed step read); the release token asks for grants bound to a live
//! claim and records revocations; the directory token reports waiting
//! reasons, runner events (org webhooks) and lists ready work.
use crate::{
    Request,
    actor_requests::{ActorRequest, decode, post_identity, validate_declaration},
    actor_store::{Identity, actor_error},
    actors::ActorTarget,
    backends::{Backends, org_store},
    executions::ExecutionApiError as ApiError,
    runners::{Error, runner_error},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use runbook_core::{
    actor::{ActorWork, Replay, begin_actor},
    agent_directory::AgentDirectory,
    catalog::TenantScope,
    directory::DirectoryStore,
    grants::{GrantContext, runner_key},
    runners::{HEARTBEAT_STALE_MS, RunnerPrincipal, RunnerStore},
    step_lookup::StepRunLookup,
};
use runbook_model::*;
use serde_json::{Value, json};
use std::collections::BTreeMap;

/// `/v1/step-runs/{sr}/grants*`.
pub fn recognizes(path: &str) -> bool {
    path.starts_with("/v1/step-runs/")
        && (path.ends_with("/grants")
            || path.ends_with("/grants/revoked")
            || path.contains("/context/"))
}

fn api(e: ApiError) -> Error {
    (e.status, e.code)
}

/// The run a step belongs to, in the runner's org.
pub(crate) async fn step_scope<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    sr: &str,
) -> Result<(StepRunId, TenantScope, ExecutionId), Error> {
    let sr: StepRunId = sr.parse().map_err(|_| (404, "resource.not_found"))?;
    let (execution, project) = org_store(backends, &runner.org_id)
        .step_run_execution(&runner.org_id, &sr)
        .await
        .map_err(crate::runners::storage)?
        .ok_or((404, "resource.not_found"))?;
    let scope = TenantScope {
        org_id: runner.org_id.clone(),
        project_id: project,
    };
    backends.label_execution_trace(&scope, &execution, &sr);
    Ok((sr, scope, execution))
}

pub(crate) async fn work<B: Backends>(
    backends: &B,
    scope: &TenantScope,
    execution: &ExecutionId,
) -> Result<(B::Execution, ActorWork<B::Execution>), Error> {
    let store = backends.execution(scope.clone());
    let work = begin_actor(&store, &backends.directory(), scope.clone(), execution)
        .await
        .map_err(|e| api(actor_error(e)))?;
    Ok((store, work))
}

/// The directory entry of the agent a step targets, if it is one of this
/// install's.
async fn entry_of<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    agent: Option<String>,
) -> Result<Option<AgentDirectoryEntry>, Error> {
    let Some(agent) = agent else { return Ok(None) };
    Ok(backends
        .runners()
        .agent_by_id(&runner.org_id, &agent)
        .await
        .map_err(runner_error)?
        .filter(|(install, _)| *install == runner.install_id)
        .map(|(_, entry)| entry))
}

/// Anthropic runner §6.6: the vaults a claimed step's sessions get, when
/// the step's agent is, by the grant's own test (`claimed_entry`), this
/// runner's Anthropic agent. Only an Anthropic runner's agent step looks its
/// agent up, and a failed lookup leaves the field out (logged) rather than failing the read.
async fn step_vaults<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    work: &ActorWork<B::Execution>,
    sr: &StepRunId,
) -> Option<Vec<String>> {
    // Only an Anthropic runner's steps get vaults: a native runner's read
    // never looks its agent up.
    if runner.kind != RunnerKind::Anthropic {
        return None;
    }
    let agent = runbook_core::grants::target_agent(work, sr)
        .ok()
        .flatten()?;
    let group = runner.group_id.as_ref()?;
    let entry = match entry_of(backends, runner, Some(agent.clone())).await {
        Ok(entry) => entry,
        Err((_, code)) => {
            backends.warn(
                "runner",
                &format!(
                    "step {sr}: agent lookup for its vaults failed ({code}); read without them"
                ),
            );
            return None;
        }
    };
    let entry = runbook_core::grants::claimed_entry(
        entry.as_ref(),
        &agent,
        group,
        runner.kind,
        &work.runtime.scope.project_id,
    )?;
    runbook_core::grants::anthropic_vaults(work.runtime.state.compiled().ir(), Some(entry))
}

/// Claim-token step operations: the claim with the runner checks, then the
/// usual actor flow under the runner's own principal key.
pub(crate) async fn step_operation<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    params: &BTreeMap<String, String>,
    op: &'static str,
) -> Result<(u16, Value), Error> {
    if crate::function_runner::is_draft_step(&params["sr"]) {
        return crate::function_runner::draft_operation(backends, r, runner, &params["sr"], op)
            .await;
    }
    let runner_id = runner.runner_id.clone().ok_or((403, "auth.forbidden"))?;
    let (sr, scope, execution) = step_scope(backends, runner, &params["sr"]).await?;
    let (store, work) = work(backends, &scope, &execution).await?;
    let identity = Identity {
        service_attribution: None,
        key: runner_key(&runner_id),
        human: None,
        credential_ref: runner_key(&runner_id),
    };
    if matches!(op, "step" | "skill") {
        if runbook_core::grants::function_target(&work, &sr).is_some() {
            return Err((403, "auth.forbidden"));
        }
        let claim = work
            .snapshot
            .claims
            .get(&sr)
            .ok_or((403, "auth.forbidden"))?;
        if claim.released
            || claim.session.principal != identity.key
            || claim
                .lease_deadline_at_ms
                .is_some_and(|t| t <= work.at_ms())
        {
            return Err((403, "auth.forbidden"));
        }
        // Anthropic runner §6.6: which vaults the step's sessions get.
        let vaults = if op == "step" {
            step_vaults(backends, runner, &work, &sr).await
        } else {
            None
        };
        let mut body = crate::execution_access::claimed_read::<B>(&store, work, &sr, op, r)
            .await
            .map_err(api)?;
        if let Some(vaults) = vaults {
            body["anthropic_vaults"] = serde_json::json!(vaults);
        }
        return Ok((200, body));
    }
    let replay = post_identity(r, &identity.key).map_err(api)?;
    let target = ActorTarget {
        operation: op,
        scope: scope.clone(),
        execution_id: execution,
        step_run_id: Some(sr.clone()),
        signal_name: None,
    };
    let operation = crate::actor_store::operation(&target, &replay).map_err(api)?;
    let replay = Replay {
        key: replay.key,
        principal: replay.principal,
        request_hash: replay.request_hash,
    };
    if let Some(saved) = work
        .replayed::<Value>(
            &crate::actor_store::control_principal(&identity),
            Some(&replay),
            &operation,
        )
        .await
        .map_err(|e| api(actor_error(e)))?
    {
        return Ok((200, saved));
    }
    let target_function = runbook_core::grants::function_target(&work, &sr).is_some();
    let request = decode(op, sr.as_str(), r.body.clone(), &[]).map_err(api)?;
    if target_function {
        // An image disappearing after claim must not prevent the owner
        // reporting that very failure. report() still fences the live
        // claim, generation, worker, deadline and operation receipt.
        let retired_report = matches!(&request, ActorRequest::Report(report)
            if report.status == ReportStatus::Failed && r.body["function"]["failure"] == "environment_retired");
        if let Err(problem) =
            crate::function_runner::admission(backends, runner, &runner_id, &work, &sr).await
        {
            match problem {
                (409, "spec.function_image_retired")
                    if matches!(request, ActorRequest::Claim(_))
                        && r.body["function_protocol_version"].as_u64() == Some(1) =>
                {
                    runbook_core::grants::fail_retired_function(work, &sr)
                        .await
                        .map_err(crate::function_runner::function_actor_error)?;
                    return Err(problem);
                }
                (409, "spec.function_image_retired" | "spec.function_runner_unavailable")
                    if retired_report && runner.kind == RunnerKind::Native => {}
                _ => return Err(problem),
            }
        }
    }
    match request {
        ActorRequest::Claim(claim) => {
            validate_declaration(
                ActorKind::Agent,
                Some(&claim.session_id),
                claim.actor.as_ref(),
                true,
            )
            .map_err(api)?;
            let agent =
                runbook_core::grants::target_agent(&work, &sr).map_err(|e| api(actor_error(e)))?;
            let entry = entry_of(backends, runner, agent).await?;
            let actor = crate::actor_store::declared_principal(
                &identity,
                Some(&claim.session_id),
                claim.actor.as_ref(),
            )
            .map_err(api)?;
            let id: ClaimId = format!("clm_{}", r.new_id)
                .parse()
                .map_err(|_| (422, "request.invalid"))?;
            if target_function {
                if r.body["function_protocol_version"].as_u64() != Some(1) {
                    return Err((403, "claim.function_protocol_required"));
                }
                let receipts = backends.operation_receipts(&target.scope);
                let mut dedup_secret = [0; 32];
                backends
                    .fill_random(&mut dedup_secret)
                    .map_err(|_| (503, "server.entropy"))?;
                let revision = work.snapshot.revision;
                let claimed = match runbook_core::grants::claim_function(
                    work,
                    runner,
                    &actor,
                    &sr,
                    &claim,
                    id.clone(),
                    Some(&replay),
                    backends.trace_id(),
                    receipts.as_ref(),
                    dedup_secret,
                    backends.receipt_detail_retention_ms(&target.scope.project_id),
                )
                .await
                .map_err(crate::function_runner::function_actor_error)
                {
                    Ok(claimed) => claimed,
                    Err(problem @ (_, "function.capacity")) => {
                        let (_, work) =
                            self::work(backends, &target.scope, &target.execution_id).await?;
                        if work.snapshot.revision == revision {
                            runbook_core::grants::waiting(
                                work,
                                &sr,
                                "function.capacity",
                                Some("the function concurrency limit has been reached"),
                            )
                            .await
                            .map_err(crate::function_runner::function_actor_error)?;
                        }
                        return Err(problem);
                    }
                    Err(problem) => {
                        let Some(summary) = runbook_core::grants::refusal_summary(problem.1) else {
                            return Err(problem);
                        };
                        // The proposed claim was discarded. Never fail a later
                        // attempt or a claim that raced the refusal.
                        let (_, work) =
                            self::work(backends, &target.scope, &target.execution_id).await?;
                        if work.snapshot.revision == revision {
                            match runbook_core::grants::fail_ready_function(work, &sr, summary)
                                .await
                                .map_err(crate::function_runner::function_actor_error)
                            {
                                Ok(()) | Err((_, "step.not_claimable" | "claim.conflict")) => {}
                                Err(other) => return Err(other),
                            }
                        }
                        return Err(problem);
                    }
                };
                match claimed {
                    runbook_core::grants::FunctionClaimResult::Claimed(binding) => {
                        return Ok((
                            200,
                            serde_json::to_value(binding).map_err(crate::runners::storage)?,
                        ));
                    }
                    runbook_core::grants::FunctionClaimResult::SavedOutputs(outputs) => {
                        let (_, work) =
                            self::work(backends, &target.scope, &target.execution_id).await?;
                        crate::function_runner::admission(backends, runner, &runner_id, &work, &sr)
                            .await?;
                        runbook_core::grants::replay_function_result(
                            work, &actor, &sr, id, outputs,
                        )
                        .await
                        .map_err(|e| api(actor_error(e)))?;
                        return Err((409, "receipt.replayed"));
                    }
                }
            }
            let decision_supported = backends
                .runners()
                .runner_supports_decisions(
                    &runner.install_id,
                    &runner_id,
                    backends.wall_clock_ms() - HEARTBEAT_STALE_MS,
                )
                .await
                .map_err(runner_error)?;
            let claimed = runbook_core::grants::runner_claim(
                work,
                runner,
                decision_supported,
                entry.as_ref(),
                &actor,
                &sr,
                &claim,
                id,
                Some(&replay),
                backends.trace_id(),
            )
            .await
            .map_err(|e| api(actor_error(e)))?;
            Ok((
                200,
                serde_json::to_value(claimed).map_err(crate::runners::storage)?,
            ))
        }
        ActorRequest::Report(report) if target_function => {
            let actor = crate::actor_store::claim_principal(&work, &identity, &sr).map_err(api)?;
            crate::function_runner::report(
                backends, r, work, &sr, &runner_id, &actor, report, &replay,
            )
            .await
        }
        request => {
            let value = crate::actor_store::execute_ready::<B>(
                &store,
                work,
                identity,
                target,
                request,
                r.new_id.clone(),
                Some(replay),
            )
            .await
            .map_err(api)?;
            Ok((200, value))
        }
    }
}

/// `POST /v1/step-runs/{sr}/grants` (release token).
pub(crate) async fn issue<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    params: &BTreeMap<String, String>,
) -> Result<(u16, Value), Error> {
    // Reload the execution and revalidate the owner, policy and binding
    // on every retry. Never return the token signed for a losing commit.
    retry_release(
        || issue_once(backends, r, runner, params),
        || {
            let mut byte = [0];
            backends
                .fill_random(&mut byte)
                .map_err(|_| (503, "server.entropy"))?;
            Ok(byte[0])
        },
    )
    .await
}

async fn retry_release<T, F: Future<Output = Result<T, Error>>>(
    mut attempt: impl FnMut() -> F,
    mut jitter: impl FnMut() -> Result<u8, Error>,
) -> Result<T, Error> {
    // Spread competing releases across the next few revisions. Leave room
    // within the vault HTTP timeout even when every attempt conflicts.
    for retry in 0..11 {
        match attempt().await {
            Err((503, "grant.release_conflict")) => {
                let base = 8_u64 << retry.min(4);
                let millis = base + u64::from(jitter()?) * base / 256;
                tokio::time::sleep(std::time::Duration::from_millis(millis)).await;
            }
            result => return result,
        }
    }
    attempt().await
}

#[cfg(all(test, unix))]
#[test]
fn retry_parallel_release_but_preserve_claim_fences_and_bound_contention() {
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_time()
        .build()
        .unwrap();
    let conflict = Err((503, "grant.release_conflict"));
    let moved = Err((409, "grant.claim_moved"));
    for (results, expected, count) in [
        (vec![conflict, conflict, conflict, Ok(2)], Ok(2), 4),
        (vec![conflict, moved], moved, 2),
        (vec![conflict; 12], conflict, 12),
    ] {
        let mut calls = 0;
        let result = rt.block_on(retry_release(
            || {
                calls += 1;
                std::future::ready(results[calls - 1])
            },
            || Ok(0),
        ));
        assert_eq!((result, calls), (expected, count));
    }
}

async fn issue_once<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    params: &BTreeMap<String, String>,
) -> Result<(u16, Value), Error> {
    let request: GrantRequest = crate::runners::decode(r)?;
    if crate::function_runner::is_draft_step(&params["sr"]) {
        return crate::function_runner::draft_grant(backends, runner, &params["sr"], &request)
            .await;
    }

    let (sr, scope, execution) = step_scope(backends, runner, &params["sr"]).await?;
    let store = backends.runners();
    let runner_assignment = store
        .runner_assignment(&runner.install_id, &request.runner_id)
        .await
        .map_err(runner_error)?;
    let decision_supported = store
        .runner_supports_decisions(
            &runner.install_id,
            &request.runner_id,
            backends.wall_clock_ms() - HEARTBEAT_STALE_MS,
        )
        .await
        .map_err(runner_error)?;
    let keys = backends.signing_keys().await.map_err(|e| (503, e.code()))?;
    let (_, work) = work(backends, &scope, &execution).await?;
    let agent = runbook_core::grants::target_agent(&work, &sr).map_err(|e| api(actor_error(e)))?;
    let entry = entry_of(backends, runner, agent).await?;
    let mut jti = [0u8; 16];
    backends
        .fill_random(&mut jti)
        .map_err(|_| (503, "server.entropy"))?;
    let issuer = backends.origin();
    if runbook_core::grants::function_target(&work, &sr).is_some() {
        return crate::function_runner::grant(
            backends,
            runner,
            work,
            &sr,
            &request,
            &keys,
            jti.iter().map(|b| format!("{b:02x}")).collect(),
        )
        .await;
    }
    let signed = runbook_core::grants::issue(
        work,
        GrantContext {
            runner,
            runner_assignment,
            decision_supported,
            entry: entry.as_ref(),
            keys: &keys,
            issuer: &issuer,
            jti: jti.iter().map(|b| format!("{b:02x}")).collect(),
        },
        &sr,
        &request,
    )
    .await
    .map_err(|e| api(actor_error(e)))?;
    let view = GrantView {
        grant: signed.grant,
        expires_at: signed.expires_at_ms,
    };
    Ok((
        200,
        serde_json::to_value(view).map_err(crate::runners::storage)?,
    ))
}

/// `POST /v1/step-runs/{sr}/grants/revoked` (release token).
pub(crate) async fn revoked<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    params: &BTreeMap<String, String>,
) -> Result<(u16, Value), Error> {
    let request: GrantRevokedRequest = crate::runners::decode(r)?;
    if !reason_code(&request.reason) || request.credential_id.len() > 128 {
        return Err((422, "request.invalid"));
    }
    let (sr, scope, execution) = step_scope(backends, runner, &params["sr"]).await?;
    let (_, work) = work(backends, &scope, &execution).await?;
    let agent = runbook_core::grants::target_agent(&work, &sr).map_err(|e| api(actor_error(e)))?;
    if entry_of(backends, runner, agent).await?.is_none()
        && !released_to_install(backends, runner, &work, &sr, &request.credential_id).await?
    {
        return Err((403, "grant.not_allowed"));
    }
    runbook_core::grants::revoked(work, &sr, &request.credential_id, &request.reason)
        .await
        .map_err(|e| api(actor_error(e)))?;
    Ok((204, Value::Null))
}

/// A revocation reason is a code (`^[a-z][a-z0-9_.]{0,63}$`, e.g.
/// `grant.claim_moved`), never free text.
fn reason_code(reason: &str) -> bool {
    let bytes = reason.as_bytes();
    (1..=64).contains(&bytes.len())
        && bytes[0].is_ascii_lowercase()
        && bytes[1..]
            .iter()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || matches!(b, b'_' | b'.'))
}

/// Whether the step holds a live release of `credential` to one of this
/// install's runners: ending it is recorded even once the agent stopped
/// resolving (its project removed from the group, review M3).
async fn released_to_install<B: Backends>(
    backends: &B,
    runner: &RunnerPrincipal,
    work: &ActorWork<B::Execution>,
    sr: &StepRunId,
    credential: &str,
) -> Result<bool, Error> {
    let index = work.step_index(sr).map_err(|e| api(actor_error(e)))?;
    let runners: Vec<RunnerId> = work.runtime.state.steps[index]
        .runner
        .releases
        .iter()
        .filter(|r| r.credential_id == credential && r.revoked.is_none())
        .filter_map(|r| r.runner_id.parse().ok())
        .collect();
    for id in runners {
        if backends
            .runners()
            .runner_group(&runner.install_id, &id)
            .await
            .map_err(runner_error)?
            .is_some()
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// The waiting reasons the runner's scheduler may report.
fn valid_reason(reason: &str) -> bool {
    matches!(
        reason,
        "agent_paused" | "agent_outside_ceiling" | "runner_offline"
    ) || reason.strip_prefix("limit:").is_some_and(|level| {
        !level.is_empty()
            && level.len() <= 64
            && level
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
    })
}

/// `POST /v1/runner-installs/{ri}/waiting` (directory token).
pub(crate) async fn waiting<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    let request: RunnerWaitingRequest = crate::runners::decode(r)?;
    if request.items.len() > 100
        || request.items.iter().any(|i| {
            !valid_reason(&i.reason)
                || i.detail.as_ref().is_some_and(|d| {
                    d.trim().is_empty()
                        || d.chars().count() > 200
                        || d.chars().any(char::is_control)
                })
        })
    {
        return Err((422, "request.invalid"));
    }
    for item in &request.items {
        let (sr, scope, execution) =
            step_scope(backends, runner, item.step_run_id.as_str()).await?;
        let (_, work) = work(backends, &scope, &execution).await?;
        let agent =
            runbook_core::grants::target_agent(&work, &sr).map_err(|e| api(actor_error(e)))?;
        // Only steps aimed at this install's agents.
        if entry_of(backends, runner, agent).await?.is_none() {
            continue;
        }
        runbook_core::grants::waiting(work, &sr, &item.reason, item.detail.as_deref())
            .await
            .map_err(|e| api(actor_error(e)))?;
    }
    Ok((204, Value::Null))
}

/// A decimal dollar string (at most 13 integer digits and 6 places) as
/// whole micro-dollars; `None` when malformed. Exact: no float on the way.
fn micro_usd(text: &str) -> Option<i64> {
    let (negative, digits) = match text.strip_prefix('-') {
        Some(rest) => (true, rest),
        None => (false, text),
    };
    let (whole, fraction) = digits.split_once('.').unwrap_or((digits, ""));
    if whole.is_empty()
        || whole.len() > 13
        || fraction.len() > 6
        || (digits.contains('.') && fraction.is_empty())
        || !whole
            .bytes()
            .chain(fraction.bytes())
            .all(|b| b.is_ascii_digit())
    {
        return None;
    }
    let micros = whole
        .parse::<i64>()
        .ok()?
        .checked_mul(1_000_000)?
        .checked_add(format!("{fraction:0<6}").parse::<i64>().ok()?)?;
    Some(if negative { -micros } else { micros })
}

/// `POST /v1/runner-installs/{ri}/cost-adjustments` (directory token): a
/// versioned correction of one claim's runner cost (B8), as
/// docs/architecture/runner-cost-adjustments.md describes. 409 tells the
/// runner the correction is settled (held already, or never applicable).
pub(crate) async fn cost_adjustments<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    let request: RunnerCostAdjustmentRequest = crate::runners::decode(r)?;
    let total = micro_usd(&request.total_usd)
        .and_then(|total| u64::try_from(total).ok())
        .filter(|total| *total <= runbook_engine::MAX_COST_MICRO_USD);
    let valid = request.version > 0
        && micro_usd(&request.delta_usd).is_some()
        && !request.reservation_id.is_empty()
        && request.reservation_id.len() <= 128
        && !request.reservation_id.chars().any(char::is_control);
    let (Some(total), true) = (total, valid) else {
        return Err((422, "request.invalid"));
    };
    if backends
        .runners()
        .runner_group(&runner.install_id, &request.runner_id)
        .await
        .map_err(runner_error)?
        .is_none()
    {
        return Err((404, "claim.not_found"));
    }
    // A native function invocation keeps its cost on the invocation, not
    // on a run: its corrections are not recorded yet.
    if request.step_run_id.starts_with("inv_") {
        return Err((409, "cost.adjustment_unsupported"));
    }
    let (sr, scope, execution) = step_scope(backends, runner, &request.step_run_id).await?;
    let (_, work) = work(backends, &scope, &execution).await?;
    runbook_core::claims::record_cost_adjustment(
        work,
        &sr,
        &request.runner_id,
        &runbook_core::claims::CostAdjustment {
            kind: match request.claim_kind {
                RunnerCostClaimKind::Task => runbook_core::claims::CostClaimKind::Task,
                RunnerCostClaimKind::Decision => runbook_core::claims::CostClaimKind::Decision,
            },
            claim_id: request.claim_id.clone(),
            reservation_id: request.reservation_id.clone(),
            total_micro_usd: total,
            version: request.version,
        },
    )
    .await
    .map_err(|e| api(actor_error(e)))?;
    Ok((204, Value::Null))
}

#[cfg(test)]
mod cost_adjustment_tests {
    use super::micro_usd;

    #[test]
    fn dollar_strings_parse_exactly_to_micro_dollars() {
        assert_eq!(micro_usd("0.200000"), Some(200_000));
        assert_eq!(micro_usd("-0.300000"), Some(-300_000));
        assert_eq!(micro_usd("12"), Some(12_000_000));
        assert_eq!(micro_usd("1.5"), Some(1_500_000));
        assert_eq!(micro_usd("1000000000000"), Some(1_000_000_000_000_000_000));
        // Past what micro-dollars hold: refused, never wrapped.
        assert_eq!(micro_usd("9999999999999.999999"), None);
        for bad in [
            "",
            "-",
            ".5",
            "1.",
            "1.0000001",
            "1e3",
            "+1",
            "0x1",
            "1 ",
            "12345678901234",
        ] {
            assert_eq!(micro_usd(bad), None, "{bad}");
        }
    }
}

/// `POST /v1/runner-installs/{ri}/events` (directory token): one org
/// webhook event, fanned out to every project's subscribers of its type.
pub(crate) async fn events<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    use runbook_core::webhooks::{ProjectEvent, WebhookStore, derived_id, plan_project_fan_out};
    let request: RunnerEventRequest = crate::runners::decode(r)?;
    if request.kind == "runner.audit" {
        use runbook_core::directory_operations::DirectoryOperations;
        let batch = (!request.data.is_null()).then_some(request.data);
        let cursor = backends
            .directory()
            .audit_import(Some(&runner.install_id), batch)
            .await
            .map_err(|_| (503, "audit.unavailable"))?;
        return Ok((200, json!({"cursor":cursor})));
    }
    if request.kind == "runner.notice" {
        return crate::runner_notice::handle(backends, runner, &request.data).await;
    }
    if request.kind == "runner.decision_cost" {
        let data: RunnerDecisionCost =
            serde_json::from_value(request.data).map_err(|_| (422, "request.invalid"))?;
        let (sr, scope, execution) =
            step_scope(backends, runner, data.step_run_id.as_str()).await?;
        let (_, work) = work(backends, &scope, &execution).await?;
        runbook_core::decisions::record_decision_cost(work, &sr, &data.lease_id, &data.cost)
            .await
            .map_err(|e| api(actor_error(e)))?;
        return Ok((204, Value::Null));
    }
    let native_origin = request.data["step_run_id"]
        .as_str()
        .or_else(|| request.data["execution_id"].as_str())
        .filter(|id| id.starts_with("inv_"));
    let originating_invocation = if let Some(id) = native_origin {
        let Some(invocation) = backends
            .find_invocation(&runner.org_id, id)
            .await
            .map_err(crate::runners::storage)?
        else {
            return Err((422, "function.invocation_origin_invalid"));
        };
        let worker: RunnerId = serde_json::from_value(request.data["runner_id"].clone())
            .map_err(|_| (422, "function.invocation_origin_invalid"))?;
        let group = backends
            .runners()
            .runner_group(&runner.install_id, &worker)
            .await
            .map_err(runner_error)?
            .ok_or((422, "function.invocation_origin_invalid"))?;
        if group.as_str() != invocation.target.execution.group_id {
            return Err((422, "function.invocation_origin_invalid"));
        }
        Some(invocation)
    } else {
        None
    };
    if request.kind == "runner.task_cost"
        && let Some(job) = &originating_invocation
    {
        let claim: ClaimId = serde_json::from_value(request.data["claim_id"].clone())
            .map_err(|_| (422, "request.invalid"))?;
        let worker: RunnerId = serde_json::from_value(request.data["runner_id"].clone())
            .map_err(|_| (422, "request.invalid"))?;
        let cost: StepCost = serde_json::from_value(request.data["cost"].clone())
            .map_err(|_| (422, "request.invalid"))?;
        backends
            .record_invocation_cost(job, &claim, &worker, &cost)
            .await
            .map_err(crate::runners::storage)?;
        return Ok((204, Value::Null));
    }
    if request.kind == "runner.task_cost" {
        let data: RunnerTaskCost =
            serde_json::from_value(request.data).map_err(|_| (422, "request.invalid"))?;
        if backends
            .runners()
            .runner_group(&runner.install_id, &data.runner_id)
            .await
            .map_err(runner_error)?
            .is_none()
        {
            return Err((404, "claim.not_found"));
        }
        let (sr, scope, execution) =
            step_scope(backends, runner, data.step_run_id.as_str()).await?;
        let (_, work) = work(backends, &scope, &execution).await?;
        runbook_core::claims::record_task_cost(
            work,
            &sr,
            &data.claim_id,
            &data.runner_id,
            &data.cost,
        )
        .await
        .map_err(|e| api(actor_error(e)))?;
        return Ok((204, Value::Null));
    }
    if !RUNNER_EVENT_KINDS.contains(&request.kind.as_str())
        || !request.data.is_object()
        || request.data.to_string().len() > 16 * 1024
    {
        return Err((422, "request.invalid"));
    }
    let oauth = matches!(
        request.kind.as_str(),
        "credential.reconnect_required"
            | "credential.oauth_expiring"
            | "credential.oauth_refresh_failing"
    );
    let webhooks = backends.webhooks();
    let mut at_ms = webhooks
        .webhook_time_ms()
        .await
        .map_err(crate::runners::storage)?;
    let snapshot = backends
        .directory()
        .snapshot(&runner.org_id)
        .await
        .map_err(crate::runners::storage)?;
    let mut data = request.data.clone();
    if originating_invocation.is_some() {
        let object = data.as_object_mut().ok_or((422, "request.invalid"))?;
        for field in ["step_run_id", "execution_id"] {
            if object.get(field).and_then(Value::as_str) == native_origin {
                object.remove(field);
            }
        }
    }
    let mut event_key = r.new_id.as_str();
    if oauth {
        let invalid = (422, "request.invalid");
        let event_id = request.data["event_id"]
            .as_str()
            .filter(|id| id.len() == 36 && id.bytes().all(|b| b.is_ascii_hexdigit() || b == b'-'))
            .ok_or(invalid)?;
        let credential = request.data["credential_id"]
            .as_str()
            .filter(|id| id.len() <= 128 && crate::runner_proxy::plain_segment(id))
            .ok_or(invalid)?;
        at_ms = request.data["occurred_at_ms"]
            .as_i64()
            .filter(|ms| *ms > 0 && *ms <= at_ms + 300_000)
            .ok_or(invalid)?;
        event_key = event_id;
        data = json!({"credential_id": credential});
        if request.kind == "credential.reconnect_required" {
            let reason = request.data["reason"]
                .as_str()
                .filter(|reason| {
                    matches!(
                        *reason,
                        "expiry_or_interrupted_refresh"
                            | "access_only_rejected"
                            | "invalid_binding"
                            | "client_authentication_unavailable"
                            | "invalid_grant"
                            | "invalid_client"
                            | "unauthorized_client"
                            | "refresh_failure_timeout"
                            | "ambiguous_refresh"
                            | "binding_changed"
                    )
                })
                .ok_or(invalid)?;
            data["reason"] = json!(reason);
        } else if request.kind == "credential.oauth_refresh_failing" {
            let since = request.data["since_ms"]
                .as_i64()
                .filter(|ms| *ms > 0 && *ms <= at_ms)
                .ok_or(invalid)?;
            data["since_ms"] = json!(since);
        } else {
            let expiry = request.data["expires_at_ms"]
                .as_i64()
                .filter(|ms| *ms > at_ms)
                .ok_or(invalid)?;
            data["expires_at_ms"] = json!(expiry);
        }
    }
    let budget = request.kind == "runner.budget_threshold";
    let security = matches!(
        request.kind.as_str(),
        "runner.release_denied" | "runner.binding_mismatch" | "runner.secret_in_response"
    );
    let budget_project = if budget || security {
        let invalid = (422, "request.invalid");
        event_key = request.data["event_id"]
            .as_str()
            .filter(|id| {
                id.len() == 36
                    && id.split('-').map(str::len).eq([8, 4, 4, 4, 12])
                    && id
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b) || b == b'-')
            })
            .ok_or(invalid)?;
        at_ms = request.data["occurred_at_ms"]
            .as_i64()
            .filter(|ms| *ms > 0 && *ms <= at_ms + 300_000)
            .ok_or(invalid)?;
        if security {
            data = security_payload(&request.data).ok_or(invalid)?;
            Some(request.data["project_id"].as_str().ok_or(invalid)?)
        } else {
            match budget_event_project(&request.data) {
                Some(project) => project,
                // Older scoped outbox rows did not identify a project. Drop
                // those rows rather than sending them to unrelated subscribers.
                None => return Ok((204, Value::Null)),
            }
        }
    } else {
        None
    };
    data["install_id"] = json!(runner.install_id);
    for project in snapshot
        .projects
        .keys()
        .filter(|p| budget_project.is_none_or(|id| p.as_str() == id))
    {
        let scope = TenantScope {
            org_id: runner.org_id.clone(),
            project_id: project.clone(),
        };
        let event = ProjectEvent {
            invocation_origin: originating_invocation.as_ref().map(|job| job.id.clone()),
            event_id: if budget || security {
                derived_id(
                    "evt_",
                    0, // The outbox identity is independent of the reported occurrence time.
                    &[
                        &request.kind,
                        runner.install_id.as_str(),
                        event_key,
                        project.as_str(),
                    ],
                )
            } else {
                derived_id("evt_", at_ms, &[&request.kind, event_key, project.as_str()])
            },
            event_type: request.kind.clone(),
            at_ms,
            runbook_id: None,
            data: data.clone(),
        };
        let subscriptions = webhooks
            .list_subscriptions(&scope)
            .await
            .map_err(crate::runners::storage)?;
        let (record, deliveries) = plan_project_fan_out(&scope, &event, &subscriptions)
            .map_err(crate::runners::storage)?;
        if deliveries.is_empty() && !oauth && !budget {
            continue;
        }
        webhooks
            .record_event(&scope, record, deliveries, None)
            .await
            .map_err(crate::runners::storage)?;
    }
    Ok((204, Value::Null))
}

// Never forward arbitrary gateway diagnostics, even from an authenticated install.
fn security_payload(data: &Value) -> Option<Value> {
    let id = |key: &str| {
        data[key]
            .as_str()
            .filter(|s| s.len() <= 128 && crate::runner_proxy::plain_segment(s))
    };
    let connection = if data["connection_id"].is_null() {
        None
    } else {
        Some(id("connection_id")?)
    };
    Some(json!({
        "project_id": id("project_id")?, "agent_id": id("agent_id")?,
        "connection_id": connection, "suppressed": data["suppressed"].as_u64()?,
    }))
}

fn budget_event_project(data: &Value) -> Option<Option<&str>> {
    match data["level"].as_str()? {
        "project" => {
            let key = data["key"].as_str()?;
            (data["project_id"].is_null() || data["project_id"].as_str() == Some(key))
                .then_some(Some(key))
        }
        "agent" | "run" | "step" => Some(Some(data["project_id"].as_str()?)),
        "org" | "group" | "environment" => Some(None),
        _ => None,
    }
}

/// `GET /v1/runner-installs/{ri}/ready?group={g}&limit={n}` (directory token).
pub(crate) async fn ready<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
) -> Result<(u16, Value), Error> {
    let group: RunnerGroupId = r
        .query
        .get("group")
        .and_then(|g| g.parse().ok())
        .ok_or((422, "request.invalid"))?;
    let limit = match r.query.get("limit") {
        None => 50,
        Some(n) => n
            .parse::<u64>()
            .ok()
            .filter(|n| (1..=100).contains(n))
            .ok_or((422, "request.invalid"))?,
    };
    let invalid = || (422, "request.invalid");
    let project = r
        .query
        .get("project")
        .map(|project| project.parse::<ProjectId>())
        .transpose()
        .map_err(|_| invalid())?;
    let cursor = r
        .query
        .get("cursor")
        .map(|cursor| {
            if cursor.len() > 512 {
                return Err(invalid());
            }
            let bytes = URL_SAFE_NO_PAD.decode(cursor).map_err(|_| invalid())?;
            let (install, cursor_group, cursor_project, at, id): (
                RunnerInstallId,
                RunnerGroupId,
                Option<ProjectId>,
                i64,
                StepRunId,
            ) = serde_json::from_slice(&bytes).map_err(|_| invalid())?;
            if install != runner.install_id || cursor_group != group || cursor_project != project {
                return Err(invalid());
            }
            Ok((at, id))
        })
        .transpose()?;
    let mut items = backends
        .runners()
        .ready_steps(
            &runner.install_id,
            &group,
            project.as_ref(),
            cursor.as_ref().map(|(at, id)| (*at, id)),
            limit + 1,
            runbook_core::runners::ReadyProtocols {
                decision_since: (r.query.get("decision_contract").is_some_and(|version| {
                    version.parse::<u32>().ok() == Some(RUNNER_DECISION_CONTRACT)
                }))
                .then(|| backends.wall_clock_ms() - HEARTBEAT_STALE_MS),
                function_since: (r
                    .query
                    .get("function_protocol_version")
                    .is_some_and(|v| v == "1"))
                .then(|| backends.wall_clock_ms() - HEARTBEAT_STALE_MS),
            },
        )
        .await
        .map_err(runner_error)?;
    let next_cursor = if items.len() > limit as usize {
        items.truncate(limit as usize);
        let last = &items[limit as usize - 1];
        let body = serde_json::to_vec(&(
            &runner.install_id,
            &group,
            &project,
            last.ready_at,
            &last.step_run_id,
        ))
        .map_err(crate::runners::storage)?;
        Some(URL_SAFE_NO_PAD.encode(body))
    } else {
        None
    };
    Ok((
        200,
        serde_json::to_value(ReadyStepPage { items, next_cursor })
            .map_err(crate::runners::storage)?,
    ))
}

/// The step ID locates the execution. The lease ID and runner principal
/// still have to match the execution's claim row before a write.
pub(crate) async fn finish_decision<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    lease: &str,
    decide: bool,
) -> Result<(u16, Value), Error> {
    use runbook_core::decisions::{DecisionOutcome, finish_decision};
    let runner_id = runner.runner_id.as_ref().ok_or((403, "auth.forbidden"))?;
    let lease = lease.parse().map_err(|_| (404, "claim.not_found"))?;
    let step = r.query.get("step_run_id").ok_or((422, "request.invalid"))?;
    let (sr, scope, execution) = step_scope(backends, runner, step).await?;
    let (store, work) = work(backends, &scope, &execution).await?;
    let post = post_identity(r, &runner_key(runner_id)).map_err(api)?;
    let replay = Replay {
        key: post.key,
        principal: post.principal,
        request_hash: post.request_hash,
    };
    let outcome = if decide {
        DecisionOutcome::Decide(crate::runners::decode(r)?)
    } else {
        DecisionOutcome::Abstain(crate::runners::decode(r)?)
    };
    finish_decision(&store, work, runner_id, &sr, &lease, outcome, &replay)
        .await
        .map(|value| (200, value))
        .map_err(|e| api(actor_error(e)))
}

#[cfg(test)]
mod budget_event_tests {
    use super::*;

    #[test]
    fn security_payload_is_closed_and_scoped() {
        let mut input = json!({"project_id":"p","agent_id":"a","suppressed":3,"matched":"private"});
        assert_eq!(
            security_payload(&input),
            Some(json!({"project_id":"p","agent_id":"a","connection_id":null,"suppressed":3}))
        );
        input["project_id"] = Value::Null;
        assert!(security_payload(&input).is_none());
    }

    #[test]
    fn scoped_budget_events_require_the_owning_project() {
        assert_eq!(
            budget_event_project(&json!({"level":"project","key":"project-a"})),
            Some(Some("project-a"))
        );
        assert_eq!(
            budget_event_project(
                &json!({"level":"project","key":"project-a","project_id":"project-b"})
            ),
            None
        );
        assert_eq!(
            budget_event_project(&json!({"level":"agent","key":"agent-a"})),
            None
        );
        assert_eq!(
            budget_event_project(
                &json!({"level":"agent","key":"agent-a","project_id":"project-b"})
            ),
            Some(Some("project-b"))
        );
        assert_eq!(budget_event_project(&json!({"level":"org"})), Some(None));
    }
}
