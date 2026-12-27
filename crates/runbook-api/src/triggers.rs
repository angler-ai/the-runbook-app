//! LANG9b: the schedule pass. Each host runs it about once a minute: for
//! every runbook's latest published version, each schedule whose latest
//! tick falls inside its window starts one run. The start's idempotency key
//! is (runbook, schedule, tick), so overlapping passes, several replicas or
//! a retried pass start each tick once, without a leader.
//!
//! [`due_schedules`] finds the ticks to start; the host starts them
//! with [`start_due`].
use crate::backends::Backends;
use crate::executions::{ExecutionBackend, StartIdentity, StartInvocation};
use runbook_core::notify::NotifyStore;
use runbook_core::{StoreError, catalog::TenantScope, directory_operations::DirectoryOperations};
use runbook_model::{Data, ExecutionId, RunbookId, StartRequest, VersionSelector};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::num::NonZeroU32;

/// How late a pass may still start a tick when the schedule sets no
/// `catch_up`: a few passes' worth, for a slow or restarted host.
pub const DEFAULT_WINDOW_MS: i64 = 5 * 60_000;

/// One tick to start: everything but the new run's ID and project values.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DueStart {
    pub org_id: runbook_model::OrganizationId,
    pub project_id: runbook_model::ProjectId,
    pub runbook_id: RunbookId,
    pub number: NonZeroU32,
    pub schedule: String,
    pub tick_ms: i64,
    pub inputs: Data,
    pub key: String,
}
impl DueStart {
    pub fn scope(&self) -> TenantScope {
        TenantScope {
            org_id: self.org_id.clone(),
            project_id: self.project_id.clone(),
        }
    }
    pub fn identity(&self) -> StartIdentity {
        StartIdentity {
            request_hash: Sha256::digest(self.key.as_bytes()).into(),
            key: self.key.clone(),
            principal: format!("schedule:{}", self.schedule),
        }
    }
    /// The start of this tick as run `execution_id`.
    pub fn invocation(
        &self,
        execution_id: ExecutionId,
        origin: &str,
        project_vars: Data,
    ) -> StartInvocation {
        StartInvocation {
            schedule_tick_ms: Some(self.tick_ms),
            webhook_sponsor: None,
            url: format!(
                "{}/v1/executions/{execution_id}",
                origin.trim_end_matches('/')
            ),
            execution_id,
            request: StartRequest {
                runbook: self.runbook_id.to_string(),
                version: Some(VersionSelector::Number(self.number)),
                inputs: self.inputs.clone(),
                fields: Data::new(),
                title: None,
                tags: vec![],
            },
            identity: self.identity(),
            project_vars,
        }
    }
}

#[derive(Debug, Default, PartialEq, Eq)]
pub struct SchedulePass {
    /// Published versions with at least one schedule.
    pub scheduled: usize,
    /// Runs started this pass.
    pub started: usize,
    /// Failures, by runbook and code. A failed start is retried next pass
    /// while its tick is inside the window.
    pub failed: Vec<(String, &'static str)>,
}

/// The ticks due at `now_ms` that haven't started yet.
pub async fn due_schedules<B: Backends>(
    backends: &B,
    now_ms: i64,
    pass: &mut SchedulePass,
) -> Result<Vec<DueStart>, StoreError> {
    let executions = backends.executions();
    let mut due = vec![];
    // Archived projects' schedules are off (2026-11-18): one directory read
    // per organization per pass. A failed read skips that organization's
    // schedules this pass (fail closed); the next pass tries again.
    let directory = backends.directory();
    let mut archived: std::collections::BTreeMap<
        runbook_model::OrganizationId,
        Option<std::collections::BTreeSet<runbook_model::ProjectId>>,
    > = Default::default();
    for version in backends.published_versions().await? {
        let org = &version.scope.org_id;
        if !archived.contains_key(org) {
            let set = runbook_core::directory::DirectoryStore::snapshot(&directory, org)
                .await
                .map(|s| s.archived_projects)
                .ok();
            archived.insert(org.clone(), set);
        }
        match &archived[org] {
            None => {
                pass.failed
                    .push((version.runbook_id.to_string(), "storage.unavailable"));
                continue;
            }
            Some(set) if set.contains(&version.scope.project_id) => continue,
            Some(_) => {}
        }
        let store = backends.execution(version.scope.clone());
        let triggers =
            match runbook_core::triggers::triggers_of(&store, version.snapshot_digest).await {
                Ok(triggers) => triggers,
                Err(_) => {
                    pass.failed
                        .push((version.runbook_id.to_string(), "trigger.snapshot_invalid"));
                    continue;
                }
            };
        if triggers.schedule.is_empty() {
            continue;
        }
        pass.scheduled += 1;
        for schedule in &triggers.schedule {
            let (Some(cron), Some(tz)) = (
                runbook_spec::cron::Cron::parse(&schedule.cron),
                runbook_spec::cron::time_zone(&schedule.timezone),
            ) else {
                continue;
            };
            let window = schedule.catch_up.map_or(DEFAULT_WINDOW_MS, |d| {
                i64::try_from(d.millis)
                    .unwrap_or(i64::MAX)
                    .max(DEFAULT_WINDOW_MS)
            });
            let Some(tick_ms) = cron.last_tick(tz, now_ms, window) else {
                continue;
            };
            let key = format!("schedule:{}", schedule.id);
            match backends
                .notify()
                .pause_state(&version.scope, version.runbook_id.as_str(), &key)
                .await
            {
                Ok(state) if state.allows(tick_ms) => {}
                Ok(_) => continue,
                Err(_) => {
                    pass.failed.push((
                        format!("{}/{key}", version.runbook_id),
                        "schedule.pause_state_unavailable",
                    ));
                    continue;
                }
            }
            let start = DueStart {
                org_id: version.scope.org_id.clone(),
                project_id: version.scope.project_id.clone(),
                runbook_id: version.runbook_id.clone(),
                number: version.number,
                schedule: schedule.id.clone(),
                tick_ms,
                inputs: schedule.inputs.clone().into_iter().collect(),
                key: runbook_core::triggers::start_key(
                    "schedule",
                    &version.runbook_id,
                    &schedule.id,
                    &tick_ms.to_string(),
                ),
            };
            match executions
                .find_replay(&version.scope, &start.identity())
                .await
            {
                Ok(Some(_)) => {}
                Ok(None) => due.push(start),
                Err(error) => pass
                    .failed
                    .push((version.runbook_id.to_string(), error.code)),
            }
        }
    }
    Ok(due)
}

/// The project values a due start runs with.
pub async fn project_vars<B: Backends>(backends: &B, start: &DueStart) -> Result<Data, StoreError> {
    backends
        .directory()
        .project_variables(&start.org_id, &start.project_id)
        .await
        .map(|v| v.variables.values)
        .map_err(|_| StoreError::Backend("storage.unavailable"))
}

/// One pass where a start can run anywhere (the native server). `mint`
/// gives each new run's ID; `origin` is the public URL runs link back to.
pub async fn schedule_pass<B: Backends>(
    backends: &B,
    origin: &str,
    now_ms: i64,
    mut mint: impl FnMut() -> Option<String>,
) -> Result<SchedulePass, StoreError> {
    let mut pass = SchedulePass::default();
    let executions = backends.executions();
    for start in due_schedules(backends, now_ms, &mut pass).await? {
        let Some(execution_id) = mint().and_then(|id| format!("exe_{id}").parse().ok()) else {
            return Err(StoreError::Backend("server.entropy"));
        };
        let key = format!("schedule:{}", start.schedule);
        let result = match project_vars(backends, &start).await {
            Ok(vars) => executions
                .start(&start.scope(), start.invocation(execution_id, origin, vars))
                .await
                .map(|v| v.id)
                .map_err(|e| e.code),
            Err(_) => Err("storage.unavailable"),
        };
        match &result {
            Ok(_) => pass.started += 1,
            Err(code) if matches!(*code, "schedule.paused" | "runbook.archived") => continue,
            Err(code) => pass.failed.push((start.runbook_id.to_string(), code)),
        }
        if attempt(
            backends,
            &start.scope(),
            &start.runbook_id,
            &key,
            result.as_ref().map_err(|&code| code),
            None,
            Some(start.tick_ms),
        )
        .await
        .is_err()
        {
            pass.failed.push((
                format!("{}/{key}", start.runbook_id),
                "trigger.result_unavailable",
            ));
        }
    }
    Ok(pass)
}

pub(crate) fn failure_sentence(code: &str) -> &'static str {
    match code {
        "data.required" => "A required input is missing.",
        "execution.inputs_invalid" => "The inputs do not match the runbook.",
        "trigger.invalid_payload" => "The webhook payload does not match the trigger.",
        "trigger.evaluation_failed" => "The webhook could not evaluate its conditions or inputs.",
        "limit.executions_monthly" => "The organization reached its monthly run limit.",
        "execution.concurrency_conflict" => "Another run is already using this concurrency key.",
        "execution.concurrency_contended" | "start.preemption_stale" => {
            "Another start changed which run can proceed."
        }
        "execution.concurrency_holder_unavailable" => "An earlier run could not be cancelled.",
        "execution.concurrency_too_many_holders" => "Too many earlier runs need to be cancelled.",
        "runbook.version_not_found" => "The published version is no longer available.",
        "start.invalid" => "The runbook could not be prepared for execution.",
        "storage.unavailable" => "Storage was unavailable.",
        _ => "The start request could not be completed.",
    }
}
pub(crate) fn failure_message(key: &str, title: &str, code: &str) -> String {
    let (kind, id) = key.split_once(':').unwrap_or(("trigger", key));
    format!(
        "The {kind} “{id}” of “{title}” could not start a run. {} ({code})",
        failure_sentence(code)
    )
}

/// Only the transaction that adds a new failure code sends a notice.
pub(crate) async fn attempt<B: Backends>(
    b: &B,
    scope: &TenantScope,
    rb: &RunbookId,
    key: &str,
    outcome: Result<&ExecutionId, &'static str>,
    sponsor: Option<runbook_model::UserId>,
    tick_ms: Option<i64>,
) -> Result<(), StoreError> {
    use runbook_core::{
        blob::{BlobKey, BlobStore},
        notify::fanout::{TriggerFailure, trigger_email},
        triggers::{TriggerChange, published_triggers},
    };
    use runbook_model::RecipientRef;
    use runbook_spec::ir::Recipient;
    let notify = b.notify();
    let at_ms = notify.notify_time_ms().await?;
    let change = TriggerChange::Attempt(runbook_model::TriggerAttempt {
        at_ms,
        tick_ms,
        retry_count: 0,
        explanation: None,
        code: outcome.err().map(str::to_owned),
        execution_id: outcome.ok().map(ToString::to_string),
    });
    if !notify
        .change_trigger(scope, rb.as_str(), key, change)
        .await?
    {
        return Ok(());
    }
    let Err(code) = outcome else {
        return Ok(());
    };
    let store = b.execution(scope.clone());
    let mut title = rb.to_string();
    let mut owners: Vec<_> = sponsor.into_iter().map(RecipientRef::User).collect();
    if let Some((version, _)) = published_triggers(&store, scope, rb).await? {
        let bytes = store
            .get(&BlobKey::Shared {
                hash: version.snapshot_digest,
            })
            .await?;
        let compiled = runbook_spec::restore(&bytes)
            .map_err(|_| StoreError::Backend("trigger.snapshot_invalid"))?;
        title.clone_from(&compiled.ir().metadata.title);
        owners.extend(compiled.ir().metadata.owners.iter().filter_map(|owner| {
            match owner {
                Recipient::User(name) => {
                    compiled.users().get(name).cloned().map(RecipientRef::User)
                }
                Recipient::Team(name) => compiled
                    .teams()
                    .get(name)
                    .map(|id| RecipientRef::Team(id.to_string())),
            }
        }));
    }
    let origin = b.origin();
    let link = format!(
        "{}/p/{}/runbooks/{rb}#triggers",
        origin.trim_end_matches('/'),
        scope.project_id
    );
    let message = failure_message(key, &title, code);
    let random = || {
        let mut bytes = [0; 16];
        if b.fill_random(&mut bytes).is_ok() {
            runbook_core::authoring::hex(&bytes)
        } else {
            String::new()
        }
    };
    let failure = TriggerFailure {
        owners,
        message,
        link,
        event_id: format!("trigger:{rb}:{key}:{}", random()),
    };
    trigger_email(&notify, &b.directory(), scope, &failure, &origin, random).await?;
    if let Some(settings) = notify.slack_settings(scope).await?
        && !settings.muted_events.iter().any(|k| k == "trigger.failed")
    {
        let _ = crate::slack::post(
            b,
            &settings.target,
            &format!(
                "<{}|{}>",
                failure.link,
                runbook_core::slack::escape_mrkdwn(&failure.message).replace('|', "&#124;")
            ),
        )
        .await;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn trigger_failure_uses_only_fixed_explanations() {
        assert_eq!(
            failure_sentence("data.required"),
            "A required input is missing."
        );
        assert_eq!(
            failure_sentence("unrecognized"),
            "The start request could not be completed."
        );
        let message = failure_message("schedule:daily", "Nightly <import> & sync", "data.required");
        assert_eq!(
            message,
            "The schedule “daily” of “Nightly <import> & sync” could not start a run. A required input is missing. (data.required)"
        );
        assert!(runbook_core::slack::escape_mrkdwn(&message).contains("&lt;import&gt; &amp; sync"));
    }
}
