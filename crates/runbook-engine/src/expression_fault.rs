//! Engine version 9: an expression that a node consumes
//! and that cannot be evaluated is a fault of that node, not of the commit
//! that made the node current. A valid report that unblocks a guard which
//! then divides by zero is kept; the guarded node fails with an
//! `ExecutionFaulted` naming the expression, and ordinary failure handling
//! (`on_failure`, a group's `catch`, the run failing) takes over. A run
//! output that cannot be evaluated fails the run the same way: a succeeded
//! run must still produce every declared output.
//!
//! Only `expression.*` evaluation errors become faults. Invariants and
//! definition errors still refuse the commit, and so do runs recorded under
//! earlier engine versions, which replay unchanged.
use crate::{
    Command, EngineError, ExecutionState, ExpressionFault, MAX_FAULT_TEXT_BYTES, RuntimeFault,
    StepState,
};
use runbook_model::{ExecutionStatus, StepStatus};

fn applies(state: &ExecutionState) -> bool {
    state.engine_version >= crate::version::EXPRESSION_FAULTS
}

fn is_expression(error: &EngineError) -> bool {
    matches!(error, EngineError::Rejected { code, .. } if code.starts_with("expression."))
}

/// Whether a fault can fail `step` where it stands: a pending node (it has
/// started nothing), or a ready one with no open work below it, so failing
/// it strands nothing.
fn faultable(state: &ExecutionState, step: &StepState) -> Result<bool, EngineError> {
    Ok(match step.status {
        StepStatus::Pending => true,
        StepStatus::Ready => {
            let frontier = crate::tree::frontier_step(state, step)?;
            frontier.len() == 1 && std::ptr::eq(frontier[0], step)
        }
        _ => false,
    })
}

/// Text cut to [`MAX_FAULT_TEXT_BYTES`] on a character boundary.
fn bounded(mut text: String) -> String {
    if text.len() > MAX_FAULT_TEXT_BYTES {
        let mut at = MAX_FAULT_TEXT_BYTES;
        while !text.is_char_boundary(at) {
            at -= 1;
        }
        text.truncate(at);
    }
    text
}

fn describe(error: &EngineError, fallback_path: &str) -> ExpressionFault {
    let first = error.errors().first();
    let path = first
        .map(|e| e.path.as_str())
        .filter(|path| !path.is_empty())
        .unwrap_or(fallback_path);
    let detail = first.map_or_else(
        || "the expression could not be evaluated".to_owned(),
        |e| e.message.clone(),
    );
    ExpressionFault {
        path: bounded(path.to_owned()),
        detail: bounded(detail),
    }
}

/// The fault to record instead of `error`, raised while advancing `step`,
/// or `None` when `error` must still refuse the commit.
pub(crate) fn for_node(
    state: &ExecutionState,
    step: &StepState,
    error: &EngineError,
) -> Result<Option<Command>, EngineError> {
    if !applies(state)
        || state.status != ExecutionStatus::Running
        || !is_expression(error)
        || !faultable(state, step)?
    {
        return Ok(None);
    }
    let node = state
        .node(&step.step_id)
        .ok_or(EngineError::new("step.not_found"))?;
    Ok(Some(Command::RecordExpressionFault {
        fault: RuntimeFault {
            step_id: step.step_id.clone(),
            code: error.code().into(),
            step_run_id: step.id.clone(),
            expression: Some(describe(error, &node.source_path)),
        },
    }))
}

/// The fault to record instead of `error`, raised while evaluating the
/// outputs of a run that would succeed, or `None`.
pub(crate) fn for_outputs(state: &ExecutionState, error: &EngineError) -> Option<Command> {
    (applies(state) && state.status == ExecutionStatus::Running && is_expression(error)).then(
        || Command::RecordExpressionFault {
            fault: RuntimeFault {
                step_id: String::new(),
                code: error.code().into(),
                step_run_id: None,
                expression: Some(describe(error, "/spec/outputs")),
            },
        },
    )
}

/// Fold a recorded expression fault: the node fails (a pending one takes
/// the step run ID the host gave it), or, for the run's outputs, the run
/// fails.
pub(crate) fn apply(
    state: &ExecutionState,
    next: &mut ExecutionState,
    fault: &RuntimeFault,
    at_ms: i64,
    seq: u64,
) -> Result<(), EngineError> {
    let invalid = || EngineError::new("execution.invalid_fault");
    let expression = fault.expression.as_ref().ok_or_else(invalid)?;
    if !applies(state)
        || state.status != ExecutionStatus::Running
        || !fault.code.starts_with("expression.")
        || fault.code.len() > 128
        || expression.path.is_empty()
        || expression.path.len() > MAX_FAULT_TEXT_BYTES
        || expression.detail.len() > MAX_FAULT_TEXT_BYTES
    {
        return Err(invalid());
    }
    if fault.step_id.is_empty() {
        if fault.step_run_id.is_some() || !crate::tree::frontier(state)?.is_empty() {
            return Err(invalid());
        }
        next.runtime_errors.push(fault.clone());
        if state.phase == crate::ExecutionPhase::Cleanup {
            // Cleanup is done and the run would have succeeded.
            if crate::cleanup::active_root(state)?.is_some()
                || state.pending_terminal_cause != Some(crate::TerminalCause::Succeeded)
            {
                return Err(invalid());
            }
            next.pending_terminal_cause = Some(crate::TerminalCause::Failed);
            next.terminal_reason = Some(fault.code.clone());
        } else {
            crate::cleanup::enter(
                next,
                crate::TerminalCause::Failed,
                Some(fault.code.clone()),
                at_ms,
                seq,
            )?;
        }
        return Ok(());
    }
    let index = state
        .steps
        .iter()
        .position(|s| s.step_id == fault.step_id)
        .ok_or(EngineError::new("step.not_found"))?;
    let record = &state.steps[index];
    let step_run_id = fault.step_run_id.as_ref().ok_or_else(invalid)?;
    if !crate::tree::is_frontier(state, &record.step_id)? || !faultable(state, record)? {
        return Err(EngineError::new("step.not_ready"));
    }
    if record.status == StepStatus::Pending {
        if state
            .steps
            .iter()
            .any(|s| s.id.as_ref() == Some(step_run_id))
        {
            return Err(EngineError::new("step.duplicate_run_id"));
        }
        let node = state
            .node(&record.step_id)
            .ok_or(EngineError::invariant("faulted node is absent"))?;
        if crate::cleanup::counted(node) {
            if crate::cleanup::at_cap(state) {
                return Err(EngineError::new("limit.step_runs_exceeded"));
            }
            next.materialized_steps = next
                .materialized_steps
                .checked_add(1)
                .ok_or(EngineError::invariant("step count overflow"))?;
        }
        next.steps[index].id = Some(step_run_id.clone());
    } else if record.id.as_ref() != Some(step_run_id) {
        return Err(invalid());
    }
    next.runtime_errors.push(fault.clone());
    let step = &mut next.steps[index];
    step.status = StepStatus::Failed;
    step.finished_at_ms = Some(at_ms);
    step.deadline_at_ms = None;
    crate::data::note_step_revision(next, index, seq);
    Ok(())
}
