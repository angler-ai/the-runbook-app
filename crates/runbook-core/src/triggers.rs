//! LANG9b: the triggers of each runbook's latest published version. A
//! store lists those versions in one query ([`PublishedVersion`]); the
//! triggers come from the version's snapshot, cached by its digest, so a
//! scheduler pass that finds nothing new reads no snapshots.
use crate::{StoreError, blob::BlobKey, blob::BlobStore, catalog::TenantScope};
use runbook_model::{RunbookId, VersionId};
use runbook_spec::ir::Triggers;
use std::{cell::RefCell, collections::BTreeMap, num::NonZeroU32, rc::Rc};

/// One runbook's latest published version (archived runbooks left out).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PublishedVersion {
    pub scope: TenantScope,
    pub runbook_id: RunbookId,
    pub version_id: VersionId,
    pub number: NonZeroU32,
    pub snapshot_digest: [u8; 32],
}

/// Versions never change, so their triggers are cached by snapshot digest.
const CACHE_LIMIT: usize = 1024;
thread_local! {
    static CACHE: RefCell<BTreeMap<[u8; 32], Rc<Triggers>>> = const { RefCell::new(BTreeMap::new()) };
}

/// The triggers of the version whose snapshot is `digest`.
pub async fn triggers_of(
    blobs: &impl BlobStore,
    digest: [u8; 32],
) -> Result<Rc<Triggers>, StoreError> {
    if let Some(found) = CACHE.with(|cache| cache.borrow().get(&digest).cloned()) {
        return Ok(found);
    }
    let bytes = blobs.get(&BlobKey::Shared { hash: digest }).await?;
    let compiled = runbook_spec::restore(&bytes)
        .map_err(|_| StoreError::Backend("trigger.snapshot_invalid"))?;
    let triggers = Rc::new(compiled.ir().triggers.clone());
    CACHE.with(|cache| {
        let mut cache = cache.borrow_mut();
        if cache.len() >= CACHE_LIMIT {
            cache.clear();
        }
        cache.insert(digest, triggers.clone());
    });
    Ok(triggers)
}

/// The latest published version of `runbook_id` and its triggers, if it has
/// one.
pub async fn published_triggers(
    catalog: &(impl crate::catalog::CatalogStore + BlobStore),
    scope: &TenantScope,
    runbook_id: &RunbookId,
) -> Result<Option<(PublishedVersion, Rc<Triggers>)>, StoreError> {
    if catalog
        .read_runbook(runbook_id)
        .await?
        .is_none_or(|r| r.archived)
    {
        return Ok(None);
    }
    let resolved = match catalog.resolve_version(runbook_id, None).await {
        Ok(resolved) => resolved,
        Err(StoreError::NotFound) => return Ok(None),
        Err(error) => return Err(error),
    };
    let Some(record) = catalog
        .version_record(runbook_id, &resolved.runbook_version_id)
        .await?
    else {
        return Ok(None);
    };
    let Some(number) = record.number else {
        return Ok(None);
    };
    let triggers = triggers_of(catalog, record.snapshot_digest).await?;
    Ok(Some((
        PublishedVersion {
            scope: scope.clone(),
            runbook_id: runbook_id.clone(),
            version_id: record.version_id,
            number,
            snapshot_digest: record.snapshot_digest,
        },
        triggers,
    )))
}

/// The idempotency key of a trigger's start: one run per (runbook,
/// trigger, occasion), whoever or whatever delivers it.
pub fn start_key(kind: &str, runbook_id: &RunbookId, trigger: &str, occasion: &str) -> String {
    use sha2::{Digest, Sha256};
    let framed = serde_json::to_vec(&serde_json::json!([
        "trigger.start",
        kind,
        runbook_id.as_str(),
        trigger,
        occasion
    ]))
    .unwrap_or_default();
    crate::authoring::hex(&Sha256::digest(framed))
}

use runbook_model::TriggerAttempt;
#[derive(Default, Clone, serde::Serialize, serde::Deserialize)]
pub struct TriggerState {
    pub paused: bool,
    pub changed_by: Option<String>,
    pub changed_at_ms: Option<i64>,
    pub history: Vec<TriggerAttempt>,
    alerted: std::collections::BTreeSet<String>,
}
pub enum TriggerChange {
    Pause {
        paused: bool,
        actor: String,
        at_ms: i64,
    },
    Attempt(TriggerAttempt),
}
/// The start fence reads only pause metadata. A malformed history must
/// neither suppress a start nor be overwritten with an empty history.
#[derive(Default, serde::Deserialize)]
pub struct PauseState {
    paused: bool,
    changed_at_ms: Option<i64>,
}
impl PauseState {
    pub fn after_restore(mut self, restored: Option<i64>) -> Self {
        self.changed_at_ms = self.changed_at_ms.max(restored);
        self
    }
    pub fn allows(&self, tick: i64) -> bool {
        !self.paused && self.changed_at_ms.is_none_or(|resume| tick > resume)
    }
}
impl TriggerState {
    pub fn pause_state(&self) -> PauseState {
        PauseState {
            paused: self.paused,
            changed_at_ms: self.changed_at_ms,
        }
    }
    /// Called under the per-trigger row lock. True grants this writer the alert.
    pub fn apply(&mut self, change: TriggerChange) -> bool {
        match change {
            TriggerChange::Pause {
                paused,
                actor,
                at_ms,
            } => {
                if self.paused != paused {
                    self.paused = paused;
                    self.changed_by = Some(actor);
                    self.changed_at_ms = Some(at_ms);
                }
                false
            }
            TriggerChange::Attempt(mut attempt) => {
                if let Some(tick) = attempt.tick_ms
                    && let Some(index) = self.history.iter().position(|a| a.tick_ms == Some(tick))
                {
                    let previous = &self.history[index];
                    // The scheduler runs once a minute. Ignore other replicas' copies
                    // of that pass, and never let a lagging failure undo success.
                    if previous.execution_id.is_some()
                        || (previous.code == attempt.code
                            && previous.at_ms.div_euclid(60_000)
                                >= attempt.at_ms.div_euclid(60_000))
                    {
                        return false;
                    }
                    attempt.retry_count = previous.retry_count.saturating_add(1);
                    self.history.remove(index);
                }
                if attempt.execution_id.is_some()
                    && self
                        .history
                        .iter()
                        .any(|a| a.execution_id == attempt.execution_id)
                {
                    return false;
                }
                let alert = if let Some(code) = &attempt.code {
                    self.alerted.insert(code.clone())
                } else {
                    self.alerted.clear();
                    false
                };
                self.history.insert(0, attempt);
                self.history.truncate(20);
                alert
            }
        }
    }
}

#[cfg(test)]
mod state_tests {
    use super::*;
    #[test]
    fn failures_rearm_after_success_and_resume_skips_old_ticks() {
        let mut state = TriggerState::default();
        let failure = |code: &str| {
            TriggerChange::Attempt(TriggerAttempt {
                at_ms: 10,
                code: Some(code.into()),
                execution_id: None,
                ..Default::default()
            })
        };
        assert!(state.apply(failure("a")));
        assert!(state.apply(failure("b")));
        assert!(!state.apply(failure("a")));
        state.apply(TriggerChange::Attempt(TriggerAttempt {
            at_ms: 11,
            code: None,
            execution_id: Some("run".into()),
            ..Default::default()
        }));
        assert!(state.apply(failure("a")));
        for paused in [true, false] {
            state.apply(TriggerChange::Pause {
                paused,
                actor: "Ada".into(),
                at_ms: 20,
            });
            assert!(!state.pause_state().allows(19));
            assert_eq!(state.pause_state().allows(21), !paused);
        }
    }
}

#[cfg(test)]
mod retry_tests {
    use super::*;
    #[test]
    fn thirty_passes_leave_other_ticks_and_alert_once() {
        let mut state = TriggerState::default();
        let attempt = |tick, minute, code: Option<&str>| {
            TriggerChange::Attempt(TriggerAttempt {
                tick_ms: Some(tick),
                at_ms: minute * 60_000_i64,
                code: code.map(str::to_owned),
                execution_id: code.is_none().then(|| format!("run-{tick}")),
                ..Default::default()
            })
        };
        for i in 0..19 {
            state.apply(attempt(i, i, None));
        }
        for i in 20..50 {
            assert_eq!(state.apply(attempt(20, i, Some("start.invalid"))), i == 20);
        }
        assert_eq!(state.history.len(), 20);
        assert_eq!(state.history[19].tick_ms, Some(0));
        assert_eq!(state.history[0].retry_count, 29);
        state.apply(attempt(20, 50, None));
        assert_eq!(state.history[0].retry_count, 30);
        assert_eq!(state.history[0].execution_id.as_deref(), Some("run-20"));
        assert!(!state.apply(attempt(20, 51, Some("start.invalid"))));
        assert!(state.history[0].code.is_none());
    }
}
