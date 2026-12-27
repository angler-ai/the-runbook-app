//! Host validation outside the start transaction. The adapter compares the
//! observations again under the same locks used by deletion and resolution.
use super::*;
use runbook_core::{
    operation_receipts::ReceiptState,
    start::{EvidenceCopy, RecoveryFence, StartCommit},
    uploads::{self, EvidenceState, UploadStore},
};
use runbook_engine::{ContinuationFacts, Event, ExecutionState, WriteOutcome};
use std::{collections::BTreeMap, rc::Rc};

fn changed() -> Error {
    Error::new(409, "continuation.source_changed")
}
fn missing() -> Error {
    Error::new(422, "continuation.result_missing")
}
fn unknown() -> Error {
    Error::new(409, "receipt.outcome_unknown")
}

fn affected(
    mut error: Error,
    state: &ExecutionState,
    id: &StepRunId,
    receipt: Option<&runbook_core::operation_receipts::OperationReceipt>,
) -> Error {
    use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
    if let Some(step) = state.steps.iter().find(|s| s.id.as_ref() == Some(id)) {
        let receipt_id = receipt
            .and_then(|r| serde_json::to_vec(&r.id).ok())
            .map(|b| URL_SAFE_NO_PAD.encode(b));
        error.recovery_target = Some(serde_json::json!({
            "execution_id":state.id, "step_run_id":id, "path":step.step_id, "receipt_id":receipt_id
        }));
    }
    error
}

fn fresh<T: std::str::FromStr>(prefix: &str, now: i64) -> Result<T, Error> {
    crate::bootstrap::id(prefix, now)
        .ok()
        .and_then(|s| s.parse().ok())
        .ok_or_else(|| Error::new(503, "server.invalid_id"))
}

async fn observe(
    store: &PostgresExecutionStore,
    source: &ExecutionState,
) -> Result<(ContinuationFacts, RecoveryFence), Error> {
    let mut fence = RecoveryFence::default();
    let mut facts = ContinuationFacts {
        caller_destructive: runbook_core::calls::caller_reaches_destructive(store, source)
            .await
            .map_err(|_| missing())?,
        ..Default::default()
    };
    let mut children = vec![];
    let mut runs = vec![(None, source.clone())];
    fence.revisions.insert(source.id.clone(), source.sequence);
    let mut i = 0;
    while i < runs.len() {
        let (root, state) = &runs[i];
        for step in &state.steps {
            let Some(id) = &step.id else { continue };
            fence.step_ids.push(id.to_string());
            let owner = root.as_ref().unwrap_or(id).clone();
            if step.runner.released_never_reported
                || (!step.runner.releases.is_empty() && !step.runner.reported)
            {
                return Err(affected(unknown(), state, id, None));
            }
            if let Some(call) = &step.call
                && call.started
            {
                children.push((owner, call.child_execution_id.clone()));
            }
        }
        while let Some((root, id)) = children.pop() {
            let unavailable = || affected(unknown(), source, &root, None);
            if !facts.checked_children.insert(id.clone()) {
                return Err(unavailable());
            }
            let run = store.load(&id).await.map_err(|_| unavailable())?;
            let record = store
                .start_record(&id)
                .await
                .map_err(store_error)?
                .ok_or_else(unavailable)?;
            let child = restore_state(store, &record, &run).await?;
            if !matches!(
                child.status,
                ExecutionStatus::Succeeded | ExecutionStatus::Failed | ExecutionStatus::Cancelled
            ) {
                return Err(unavailable());
            }
            fence.revisions.insert(id, child.sequence);
            runs.push((Some(root), child));
        }
        i += 1;
    }
    let ids = fence
        .revisions
        .keys()
        .map(ToString::to_string)
        .collect::<Vec<_>>();
    fence.receipts = store
        .continuation_receipts(&ids, &fence.step_ids)
        .await
        .map_err(store_error)?;
    for (root, state) in runs {
        let mut writes = BTreeMap::new();
        for r in &fence.receipts {
            let Some(owner) = r.owner.as_ref().or(r.last_owner.as_ref()) else {
                return Err(unknown());
            };
            if owner.execution_id != state.id {
                continue;
            }
            if !state
                .steps
                .iter()
                .any(|s| s.id.as_ref() == Some(&owner.step_run_id) && s.node_id == r.id.node_id)
            {
                return Err(unknown());
            }
            let outcome = match r.state {
                ReceiptState::Sending | ReceiptState::OutcomeUnknown => {
                    return Err(affected(unknown(), &state, &owner.step_run_id, Some(r)));
                }
                ReceiptState::Confirmed | ReceiptState::Completed => WriteOutcome::Applied,
                ReceiptState::Reserved | ReceiptState::ResolvedNoEffect => WriteOutcome::NoEffect,
            };
            let value = writes.entry(owner.step_run_id.clone()).or_insert(outcome);
            if outcome == WriteOutcome::Applied {
                *value = outcome;
            }
        }
        if let Some(parent) = root {
            let run = store.load(&state.id).await.map_err(store_error)?;
            for e in &run.events {
                if let Event::FunctionSendStarted { step_run_id }
                | Event::FunctionOutcomeUnknown { step_run_id }
                | Event::FunctionSendConfirmed { step_run_id } = &e.event
                    && !writes.contains_key(step_run_id)
                {
                    return Err(affected(unknown(), &state, step_run_id, None));
                }
            }
            if writes.values().any(|w| *w == WriteOutcome::Applied) {
                facts.writes.insert(parent, WriteOutcome::Applied);
            }
        } else {
            facts.writes = writes;
        }
    }
    Ok((facts, fence))
}

impl PostgresExecutionBackend {
    pub(super) async fn prepare_recovery(
        &self,
        scope: &TenantScope,
        id: &ExecutionId,
        dest: ExecutionId,
        url: String,
        request: Option<(StartIdentity, u64)>,
    ) -> Result<(ContinuationView, StartCommit), Error> {
        let store = self.store(scope.clone());
        let run = store.load(id).await.map_err(|e| {
            if e == StoreError::NotFound {
                Error::new(410, "execution.history_expired")
            } else {
                store_error(e)
            }
        })?;
        if request.as_ref().is_some_and(|(_, s)| *s != run.revision) {
            return Err(changed());
        }
        let (original, version, compiled) = self.rerun_source(scope, id, None).await?;
        if original.version_id != version || run.projection.version_id != version {
            return Err(changed());
        }
        let state = restore_state(&store, &original, &run).await?;
        let (mut facts, mut fence) = observe(&store, &state).await?;
        fence.quota = self.upload_quota.clone();
        use runbook_core::agent_directory::AgentDirectory;
        let directory = runbook_store_postgres::PostgresRunners::new(self.config.clone());
        let mut agents = None;
        for step in &state.steps {
            let Some(id) = &step.id else { continue };
            let Some(runbook_spec::ir::NodeKind::Task(task)) =
                state.node(&step.step_id).map(|n| &n.kind)
            else {
                continue;
            };
            let entry = if let (
                Some(runbook_spec::ir::AgentTarget::Runner {
                    agent_id, group_id, ..
                }),
                Some(version),
            ) = (&task.agent_target, &step.runner.agent_version_id)
            {
                if agents.is_none() {
                    agents = Some(
                        directory
                            .project_agents(&scope.org_id, &scope.project_id)
                            .await
                            .unwrap_or_default(),
                    );
                }
                agents.as_ref().and_then(|list| {
                    list.iter().find(|a| {
                        a.agent_id == *agent_id
                            && a.group_id.as_str() == group_id
                            && a.version_id == *version
                    })
                })
            } else {
                None
            };
            if runbook_core::grants::read_only_task(task, entry) {
                facts.read_only.insert(id.clone());
            }
        }
        let now = store.upload_time_ms().await.map_err(store_error)?;
        for step in &state.steps {
            if step.files.is_empty() {
                continue;
            }
            let sr = step.id.clone().ok_or_else(missing)?;
            facts.destination_ids.insert(sr, fresh("sr_", now)?);
            for file in &step.files {
                facts.files.insert(
                    file.id.clone(),
                    EvidenceFileRef {
                        id: fresh("evd_", now)?,
                        content_type: file.content_type.clone(),
                    },
                );
            }
        }
        let starting = request.is_some();
        let identity = request.map(|x| x.0).unwrap_or_else(|| StartIdentity {
            key: "preview".into(),
            principal: "preview".into(),
            request_hash: [0; 32],
        });
        let cmd = StartCommand {
            execution_id: dest.clone(),
            runbook_id: original.runbook_id,
            version: Some(VersionSelector::Id(version)),
            inputs: original.context.inputs,
            fields: original.context.fields,
            project_vars: original.context.project_vars,
            title: original.context.title,
            tags: original.request_tags,
            url,
            created_by: identity.principal.clone(),
            limits: runbook_engine::ExecutionLimits {
                max_step_runs: self.config.step_cap(),
                ..Default::default()
            },
            idempotency_key: identity.key,
            principal: identity.principal,
            request_hash: identity.request_hash,
        };
        let mut commit = prepare_start_commit(&store, &store, &cmd)
            .await
            .map_err(start_error)?;
        if commit.record.semantic_hash != original.semantic_hash
            || commit.record.snapshot_digest != original.snapshot_digest
        {
            return Err(changed());
        }
        let target = ExecutionState::new(dest.clone(), Rc::new(compiled));
        let event = runbook_engine::prepare_continuation(
            &target,
            &run.events,
            &facts,
            commit.record.context.clone(),
            now,
        )
        .map_err(|e| {
            let error = Error::new(
                if matches!(
                    e.code(),
                    "receipt.outcome_unknown" | "continuation.write_already_applied"
                ) {
                    409
                } else {
                    422
                },
                e.code(),
            );
            let Some(id) = e.errors().first().and_then(|diagnostic| {
                state
                    .steps
                    .iter()
                    .find(|step| step.step_id == diagnostic.path)?
                    .id
                    .as_ref()
            }) else {
                return error;
            };
            let receipt = fence.receipts.iter().find(|r| {
                r.owner
                    .as_ref()
                    .or(r.last_owner.as_ref())
                    .is_some_and(|o| o.execution_id == state.id && o.step_run_id == *id)
            });
            affected(error, &state, id, receipt)
        })?;
        let fits = |bytes: Result<Vec<u8>, _>| {
            bytes.is_ok_and(|b| b.len() <= runbook_core::start::MAX_START_ROW_BYTES)
        };
        if !fits(serde_json::to_vec(&event)) {
            return Err(Error::new(422, "continuation.plan_too_large"));
        }
        let Event::ExecutionStarted { data, .. } = event else {
            return Err(missing());
        };
        let plan = data.continuation.ok_or_else(missing)?;
        let view = ContinuationView {
            continuations: store.continuations_of(id).await.map_err(store_error)?,
            source_sequence: plan.sequence,
            failure: plan.failure.clone(),
            copied: plan.copied_steps().map(|(p, _)| p.to_owned()).collect(),
            repeat_completed: plan.repeat_completed.clone(),
            repeat_writes: plan.repeat_writes.clone(),
            repeat_approvals: plan.repeat_approvals.clone(),
            approval_reason: "A fresh decision is required before destructive work.".into(),
        };
        let mut total = 0_u64;
        for (_, copy) in plan.copied_steps() {
            let absent = || affected(missing(), &state, &copy.step_run_id, None);
            let step = state
                .steps
                .iter()
                .find(|s| s.id.as_ref() == Some(&copy.step_run_id))
                .ok_or_else(absent)?;
            for file in &step.files {
                let old = store
                    .get_evidence(scope, &file.id)
                    .await
                    .map_err(store_error)?
                    .ok_or_else(absent)?;
                let v = old.verified.as_ref().ok_or_else(absent)?;
                if old.execution_id != *id
                    || old.step_run_id != copy.step_run_id
                    || old.state != EvidenceState::Finalized
                    || v.content_type != file.content_type
                {
                    return Err(absent());
                }
                total = total.saturating_add(old.counted_bytes());
                if total > 64 * 1024 * 1024 {
                    return Err(Error::new(422, "continuation.evidence_too_large"));
                }
                let mut new = old.clone();
                new.id = facts.files[&file.id].id.clone();
                new.execution_id = dest.clone();
                new.step_run_id = facts.destination_ids[&copy.step_run_id].clone();
                new.created_at_ms = now;
                new.finalized_at_ms = Some(now);
                new.url_expires_at_ms = now;
                let bytes = store
                    .get(&uploads::stored_key(&old))
                    .await
                    .map_err(|_| absent())?;
                let thumbnail = if v.thumbnail {
                    Some(
                        store
                            .get(&uploads::thumbnail_key(&old))
                            .await
                            .map_err(|_| absent())?,
                    )
                } else {
                    None
                };
                if bytes.len() as u64 != v.size
                    || thumbnail.as_ref().map_or(0, |b| b.len() as u64) != v.thumbnail_bytes
                {
                    return Err(absent());
                }
                if starting {
                    fence.evidence.push(EvidenceCopy {
                        original: old,
                        copy: new,
                        bytes,
                        thumbnail,
                    });
                }
            }
        }
        commit.record.context = data.context;
        commit.record.continuation = Some(plan);
        commit.projection.engine_version = runbook_engine::RECOVERY_VERSION;
        commit.recovery = Some(Rc::new(fence));
        if !fits(serde_json::to_vec(&commit.record)) {
            return Err(Error::new(422, "continuation.plan_too_large"));
        }
        Ok((view, commit))
    }
}
