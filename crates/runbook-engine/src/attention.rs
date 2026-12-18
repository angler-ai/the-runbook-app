//! Stuck runs (B6, D10): a step no one is making progress on is marked as
//! needing a person's attention, and its run's owners hear about it.
//!
//! Two causes:
//! - a keyed write's outcome is unknown (`FunctionOutcomeUnknown`): the step
//!   waits until a person resolves the receipt;
//! - a step routed to an agent or runner stayed ready, unclaimed, for longer
//!   than the run's `unclaimed_after_ms` limit (`StepUnclaimed`).
//!
//! The mark is a view fact: it changes no step status. It clears when the
//! cause does (the receipt is resolved, the step is claimed or ends).
use crate::{EngineError, ExecutionState, StepState};
use runbook_model::{ExecutionStatus, StepRunId, StepStatus};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Why a step needs a person's attention.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AttentionReason {
    /// A keyed write may or may not have happened; a person must check and
    /// resolve the receipt before the step can run again.
    OutcomeUnknown,
    /// The step is ready for an agent or runner, and none has claimed it.
    Unclaimed,
}
impl AttentionReason {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::OutcomeUnknown => "outcome_unknown",
            Self::Unclaimed => "unclaimed",
        }
    }
}

/// A step's current attention mark, and since when it applies.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct StepAttention {
    pub reason: AttentionReason,
    pub since_ms: i64,
}

/// The `waiting_reason` a step carries while its write's outcome is unknown.
pub(crate) const OUTCOME_UNKNOWN: &str = "receipt.outcome_unknown";

/// When a ready step routed to an agent or runner is flagged as unclaimed,
/// if the run sets the limit and the step isn't flagged yet. Paused runs
/// can't be claimed, so they count nothing.
pub(crate) fn unclaimed_due(
    state: &ExecutionState,
    step: &StepState,
) -> Result<Option<i64>, EngineError> {
    let Some(after) = state.limits.unclaimed_after_ms else {
        return Ok(None);
    };
    if state.status != ExecutionStatus::Running
        || step.status != StepStatus::Ready
        || step.id.is_none()
        || step.runner.target.is_none()
        || step.attention.is_some()
    {
        return Ok(None);
    }
    let Some(since) = step.ready_since_ms else {
        return Ok(None);
    };
    Ok(i64::try_from(after)
        .ok()
        .and_then(|after| since.checked_add(after)))
}

/// Record that the step stayed unclaimed until `due_at_ms`; refuses a flag
/// that isn't due.
pub(crate) fn flag_unclaimed(
    state: &mut ExecutionState,
    step_run_id: &StepRunId,
    due_at_ms: i64,
    at_ms: i64,
) -> Result<(), EngineError> {
    let index = state.step_index(step_run_id)?;
    if unclaimed_due(state, &state.steps[index])? != Some(due_at_ms) || at_ms < due_at_ms {
        return Err(EngineError::new("step.invalid_unclaimed"));
    }
    state.steps[index].attention = Some(StepAttention {
        reason: AttentionReason::Unclaimed,
        since_ms: due_at_ms,
    });
    Ok(())
}

/// Record that the step's write outcome became unknown at `at_ms`.
pub(crate) fn outcome_unknown(step: &mut StepState, at_ms: i64) {
    step.attention = Some(StepAttention {
        reason: AttentionReason::OutcomeUnknown,
        since_ms: at_ms,
    });
}

/// After every event: a step that has just become ready (or ready again for
/// a new attempt) records when; a mark whose cause has passed is cleared.
pub(crate) fn note(previous: &ExecutionState, next: &mut ExecutionState, at_ms: i64) {
    let was_ready: BTreeMap<&StepRunId, u32> = previous
        .steps
        .iter()
        .filter(|s| s.status == StepStatus::Ready)
        .filter_map(|s| s.id.as_ref().map(|id| (id, s.attempt)))
        .collect();
    for step in &mut next.steps {
        let ready = step.status == StepStatus::Ready && step.id.is_some();
        if ready {
            let continues = step
                .id
                .as_ref()
                .and_then(|id| was_ready.get(id))
                .is_some_and(|&attempt| attempt == step.attempt);
            if !continues || step.ready_since_ms.is_none() {
                step.ready_since_ms = Some(at_ms);
                if matches!(step.attention, Some(a) if a.reason == AttentionReason::Unclaimed) {
                    step.attention = None;
                }
            }
        } else {
            step.ready_since_ms = None;
        }
        let keep = match step.attention.map(|a| a.reason) {
            None => true,
            Some(AttentionReason::Unclaimed) => ready,
            Some(AttentionReason::OutcomeUnknown) => {
                step.status == StepStatus::Waiting
                    && step.runner.waiting_reason.as_deref() == Some(OUTCOME_UNKNOWN)
            }
        };
        if !keep {
            step.attention = None;
        }
    }
}
