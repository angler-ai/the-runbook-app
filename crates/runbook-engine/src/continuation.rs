//! Recovery planning consumes a trusted, complete source log and verified host
//! observations. No source reads, directory calls or clocks during replay.
use crate::{
    EngineError, Event, EventEnvelope, ExecutionState, InitialData, IterationRef, StartContext,
    StepState,
};
use runbook_model::{
    ChecklistTick, Data, EvidenceFileRef, EvidenceId, ExecutionId, ExecutionStatus, StepRunId,
    StepStatus, Verdict,
};
use runbook_spec::ir::{FailurePolicy, NodeKind};
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeMap, BTreeSet},
    rc::Rc,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum WriteOutcome {
    Unknown,
    Applied,
    NoEffect,
}
/// The host checks every attempt and descendant under its receipt fence.
/// Applied dominates NoEffect and Unknown dominates both.
#[derive(Default)]
pub struct ContinuationFacts {
    pub writes: BTreeMap<StepRunId, WriteOutcome>,
    pub files: BTreeMap<EvidenceId, EvidenceFileRef>,
    pub checked_children: BTreeSet<ExecutionId>,
    pub caller_destructive: bool,
    pub destination_ids: BTreeMap<StepRunId, StepRunId>,
    pub write_capable: BTreeSet<StepRunId>,
    pub read_only: BTreeSet<StepRunId>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct CopySource {
    pub execution_id: ExecutionId,
    pub step_run_id: StepRunId,
    pub revision: u64,
    pub child: Option<ExecutionId>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct ResultCopy {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    destination: Option<StepRunId>,
    source: CopySource,
    path: String,
    node: String,
    scope: Vec<IterationRef>,
    status: StepStatus,
    verdict: Option<Verdict>,
    #[serde(with = "runbook_spec::stored_data")]
    outputs: Data,
    summary: Option<String>,
    checklist: Vec<ChecklistTick>,
    evidence: Vec<String>,
    files: Vec<EvidenceFileRef>,
    contributors: crate::approval::Contributors,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct ContinuationPlan {
    pub source: ExecutionId,
    pub sequence: u64,
    pub failure: String,
    pub repeat_approvals: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repeat_completed: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub repeat_writes: Vec<String>,
    hash: [u8; 32],
    copies: Vec<ResultCopy>,
    guards: BTreeMap<String, bool>,
    guard_reads: BTreeMap<String, Vec<runbook_expr::ReadRef>>,
    branches: BTreeMap<String, crate::BranchChoice>,
    loop_checks: BTreeMap<String, Vec<bool>>,
    assignments: BTreeMap<String, crate::DataChanged>,
    patches: BTreeMap<String, Vec<MetadataPatch>>,
    // Match repeated instances by path and item, even if a key occurs again.
    iterations: BTreeMap<String, crate::ForeachSnapshot>,
}
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
struct MetadataPatch {
    title: Option<String>,
    tags: Option<Vec<String>>,
    #[serde(with = "runbook_spec::stored_data")]
    fields: Data,
}

#[derive(Debug, Default, PartialEq)]
pub(crate) struct Index {
    paths: BTreeMap<String, usize>,
    ids: BTreeSet<StepRunId>,
}

// The same compiled node can occur in many distinct parallel instances.
// Only compare children of the same materialized ancestor.
fn siblings(state: &ExecutionState, failure: &StepState) -> BTreeSet<String> {
    let mut names = BTreeSet::new();
    for parent in &state.steps {
        if !failure.scope.starts_with(&parent.scope) {
            continue;
        }
        let Some(node) = state.node(&parent.step_id) else {
            continue;
        };
        match &node.kind {
            NodeKind::Parallel { children, .. } => {
                let Some(branch) = children.iter().position(|n| {
                    crate::tree::find(std::slice::from_ref(n), &failure.node_id).is_some()
                }) else {
                    continue;
                };
                for (i, other) in children.iter().enumerate() {
                    if i == branch {
                        continue;
                    }
                    let mut nodes = vec![];
                    crate::tree::collect(std::slice::from_ref(other), &mut nodes);
                    let ids: BTreeSet<_> = nodes.iter().map(|n| &n.id).collect();
                    names.extend(
                        state
                            .steps
                            .iter()
                            .filter(|s| {
                                s.scope.starts_with(&parent.scope) && ids.contains(&s.node_id)
                            })
                            .map(|s| s.step_id.clone()),
                    );
                }
            }
            NodeKind::Foreach(_) => {
                if let Some(item) = failure.scope.iter().find(|r| r.parent == parent.step_id) {
                    names.extend(
                        state
                            .steps
                            .iter()
                            .filter(|s| {
                                s.scope
                                    .iter()
                                    .any(|r| r.parent == item.parent && r.index != item.index)
                            })
                            .map(|s| s.step_id.clone()),
                    );
                }
            }
            _ => {}
        }
    }
    names
}

impl ContinuationPlan {
    pub fn destination(&self, index: u32) -> Option<&StepRunId> {
        self.copies.get(index as usize)?.destination.as_ref()
    }
    pub fn copied_steps(&self) -> impl Iterator<Item = (&str, &CopySource)> {
        self.copies.iter().map(|c| (c.path.as_str(), &c.source))
    }
}
fn invalid() -> EngineError {
    EngineError::new("continuation.invalid_copy")
}
fn missing() -> EngineError {
    EngineError::new("continuation.result_missing")
}
fn changed() -> EngineError {
    EngineError::new("continuation.prefix_changed")
}
fn unknown() -> EngineError {
    EngineError::new("receipt.outcome_unknown")
}

fn at(error: EngineError, path: &str) -> EngineError {
    let code = error.code();
    EngineError::Rejected {
        code,
        errors: vec![runbook_model::FieldError {
            path: path.to_owned(),
            code: code.into(),
            message: format!("Review step {path}."),
        }],
    }
}

fn candidate(state: &ExecutionState, step: &StepState) -> bool {
    if !crate::tree::failed(step.status) || step.id.is_none() {
        return false;
    }
    let Some(node) = state.node(&step.step_id) else {
        return false;
    };
    if !crate::tree::children(node).is_empty() || node.on_failure == FailurePolicy::Continue {
        return false;
    }
    !state.steps.iter().any(|parent| {
        if !step.scope.starts_with(&parent.scope) || parent.node_id == step.node_id {
            return false;
        }
        let Some(n) = state.node(&parent.step_id) else {return false};
        let contains = |body: &[runbook_spec::ir::Node]| crate::tree::find(body, &step.node_id).is_some();
        let handled = n.on_failure == FailurePolicy::Continue || parent.status == StepStatus::Succeeded;
        let caught = matches!(&n.kind, NodeKind::Group(g) if parent.catch_source.is_some() && contains(&g.children));
        caught || (handled && crate::tree::children(n).into_iter().any(contains))
    })
}

/// The destination supplies the sealed definition, fresh ID and current
/// admission limits. Its caller cannot override source inputs or fields.
pub fn prepare_continuation(
    target: &ExecutionState,
    events: &[EventEnvelope],
    facts: &ContinuationFacts,
    mut context: StartContext,
    now: i64,
) -> Result<Event, EngineError> {
    let first = events.first().ok_or_else(missing)?;
    let Event::ExecutionStarted { data, .. } = &first.event else {
        return Err(missing());
    };
    if first.execution_id == target.id {
        return Err(invalid());
    }
    let mut source = target.fresh();
    source.id = first.execution_id.clone();
    let mut finished = BTreeMap::new();
    let mut sends = BTreeSet::new();
    let mut pending = BTreeSet::new();
    let mut confirmed = BTreeSet::new();
    let mut parallel_edits = BTreeSet::new();
    for e in events {
        if matches!(e.event, Event::ExecutionMetadataUpdated { .. })
            && source.steps.iter().any(|step| {
                if step.id.is_none() || crate::tree::terminal(step.status) {
                    return false;
                }
                match source.node(&step.step_id).map(|n| &n.kind) {
                    Some(NodeKind::Parallel { children, .. }) => children.len() > 1,
                    Some(NodeKind::Foreach(spec)) => {
                        spec.concurrency > 1
                            && step.foreach.as_ref().is_some_and(|s| s.keys.len() > 1)
                    }
                    _ => false,
                }
            })
        {
            parallel_edits.insert(e.seq);
        }
        let next = crate::apply(&source, e)?;
        for (i, s) in next.steps.iter().enumerate() {
            if crate::tree::terminal(s.status)
                && source.steps.get(i).is_none_or(|old| old.status != s.status)
            {
                finished.insert(s.step_id.clone(), e.seq);
            }
        }
        match &e.event {
            Event::FunctionSendStarted { step_run_id }
            | Event::FunctionOutcomeUnknown { step_run_id } => {
                sends.insert(step_run_id.clone());
                pending.insert(step_run_id.clone());
            }
            Event::FunctionSendConfirmed { step_run_id } => {
                pending.remove(step_run_id);
                confirmed.insert(step_run_id.clone());
            }
            Event::FunctionReceiptResolved { step_run_id } => {
                pending.remove(step_run_id);
            }
            _ => {}
        }
        source = next;
    }
    if let Some(step) = source.steps.iter().find(|s| {
        s.id.as_ref().is_some_and(|id| {
            pending.contains(id) || facts.writes.get(id) == Some(&WriteOutcome::Unknown)
        })
    }) {
        return Err(at(unknown(), &step.step_id));
    }
    let failure = source
        .steps
        .iter()
        .filter(|s| candidate(&source, s))
        .min_by_key(|s| finished.get(&s.step_id).copied().unwrap_or(u64::MAX))
        .filter(|_| source.status == ExecutionStatus::Failed)
        .ok_or_else(|| EngineError::new("continuation.no_failed_step"))?;
    let cut = *finished.get(&failure.step_id).ok_or_else(missing)?;
    let siblings = siblings(&source, failure);
    let mut safe: BTreeSet<_> = source
        .steps
        .iter()
        .filter(|s| siblings.contains(&s.step_id) && s.status == StepStatus::Succeeded)
        .map(|s| s.step_id.clone())
        .collect();
    let refs: BTreeMap<_, _> = source
        .steps
        .iter()
        .filter_map(|s| Some((s.id.as_ref()?.as_str(), s)))
        .collect();
    // Remove transitive dependencies on a failed or reopened result.
    loop {
        let rejected: Vec<_> = source
            .steps
            .iter()
            .filter(|s| {
                safe.contains(&s.step_id)
                    && s.reads.iter().any(|read| {
                        let identity = &read.origin.record;
                        if identity.revision < cut {
                            return false;
                        }
                        identity
                            .step_run_id
                            .as_deref()
                            .and_then(|id| refs.get(id))
                            .is_none_or(|dep| !safe.contains(&dep.step_id))
                    })
            })
            .map(|s| s.step_id.clone())
            .collect();
        if rejected.is_empty() {
            break;
        }
        for path in rejected {
            safe.remove(&path);
        }
    }
    let mut plan = ContinuationPlan {
        source: source.id.clone(),
        sequence: source.sequence,
        failure: failure.step_id.clone(),
        hash: *target.compiled().hash(),
        copies: vec![],
        guards: Default::default(),
        guard_reads: Default::default(),
        branches: Default::default(),
        loop_checks: Default::default(),
        assignments: Default::default(),
        patches: Default::default(),
        repeat_approvals: vec![],
        repeat_completed: vec![],
        repeat_writes: vec![],
        iterations: BTreeMap::new(),
    };
    // Pin control decisions, not source run IDs or old timer deadlines.
    // The empty path denotes the start event, before any guard is evaluated.
    let mut anchor = String::new();
    if let Some(initial) = data.continuation.as_ref().and_then(|p| p.patches.get("")) {
        plan.patches.insert(String::new(), initial.clone());
    }
    for e in events {
        let path = |id| -> Result<String, EngineError> {
            Ok(source.steps[source.step_index(id)?].step_id.clone())
        };
        if e.seq >= cut {
            let related = match &e.event {
                Event::StepReady { step_id, .. }
                | Event::StepSkipped { step_id, .. }
                | Event::StepResultCopied { step_id, .. }
                | Event::ForeachStarted { step_id, .. } => siblings.contains(step_id),
                Event::LoopChecked { step_run_id, .. } => siblings.contains(&path(step_run_id)?),
                Event::BranchSelected { selection } => {
                    siblings.contains(&path(&selection.step_run_id)?)
                }
                Event::DataChanged { change } => siblings.contains(&path(&change.step_run_id)?),
                Event::ExecutionMetadataUpdated { .. }
                    if parallel_edits.contains(&e.seq)
                        && siblings
                            .iter()
                            .any(|key| finished.get(key).is_some_and(|seq| *seq > e.seq)) =>
                {
                    return Err(EngineError::new("continuation.parallel_edit"));
                }
                _ => false,
            };
            if !related {
                continue;
            }
        }
        match &e.event {
            Event::ExecutionMetadataUpdated {
                title,
                tags,
                fields,
            } => {
                if parallel_edits.contains(&e.seq) {
                    return Err(EngineError::new("continuation.parallel_edit"));
                }
                let key = anchor.clone();
                plan.patches.entry(key).or_default().push(MetadataPatch {
                    title: title.clone(),
                    tags: tags.clone(),
                    fields: fields.clone(),
                });
            }
            Event::StepSkipped { step_id, reads, .. } => {
                plan.guard_reads.insert(step_id.clone(), reads.clone());
                plan.guards.insert(step_id.clone(), false);
            }
            Event::StepReady { step_id, reads, .. }
            | Event::StepResultCopied { step_id, reads, .. } => {
                plan.guard_reads.insert(step_id.clone(), reads.clone());
                if let Some(patches) = source
                    .continuation
                    .as_ref()
                    .and_then(|p| p.patches.get(step_id))
                {
                    plan.patches.insert(step_id.clone(), patches.clone());
                }
                anchor = step_id.clone();
                plan.guards.insert(step_id.clone(), true);
            }
            Event::LoopChecked { step_run_id, check } => {
                plan.loop_checks
                    .entry(path(step_run_id)?)
                    .or_default()
                    .push(check.satisfied);
            }
            Event::BranchSelected { selection } => {
                plan.branches
                    .insert(path(&selection.step_run_id)?, selection.choice);
            }
            Event::DataChanged { change } => {
                plan.assignments
                    .insert(path(&change.step_run_id)?, change.clone());
            }
            Event::ForeachStarted {
                step_id, snapshot, ..
            } => {
                plan.iterations.insert(step_id.clone(), *snapshot.clone());
            }
            _ => {}
        }
    }
    for step in &source.steps {
        let Some(id) = &step.id else { continue };
        let node = source
            .node(&step.step_id)
            .ok_or_else(|| at(missing(), &step.step_id))?;
        let outcome = facts.writes.get(id);
        if confirmed.contains(id) && outcome != Some(&WriteOutcome::Applied) {
            return Err(at(unknown(), &step.step_id));
        }
        if (sends.contains(id)
            || step.runner.released_never_reported
            || step.function_send_deadline_at_ms.is_some()
            || step.runner.waiting_reason.as_deref() == Some("receipt.outcome_unknown"))
            && outcome.is_none()
        {
            return Err(at(unknown(), &step.step_id));
        }
        if let Some(child) = &step.call
            && child.started
            && !facts.checked_children.contains(&child.child_execution_id)
        {
            return Err(at(unknown(), &step.step_id));
        }
        let before = finished.get(&step.step_id).is_some_and(|seq| *seq < cut);
        if (!before && !safe.contains(&step.step_id)) || step.status == StepStatus::Cancelled {
            let potential = facts.write_capable.contains(id)
                || sends.contains(id)
                || matches!(&node.kind,NodeKind::Task(t) if t.destructive || (!facts.read_only.contains(id) && t.actor!=runbook_spec::ir::Actor::Human));
            if step.status == StepStatus::Succeeded && crate::tree::children(node).is_empty() {
                if siblings.contains(&step.step_id) && potential {
                    return Err(at(
                        EngineError::new("continuation.dependent_write"),
                        &step.step_id,
                    ));
                }
                plan.repeat_completed.push(step.step_id.clone());
            }
            if potential
                && (!step.attempt_history.is_empty()
                    || step.runner.released_never_reported
                    || sends.contains(id))
            {
                plan.repeat_writes.push(step.step_id.clone());
            }
            if outcome == Some(&WriteOutcome::Applied) {
                return Err(at(
                    EngineError::new("continuation.write_already_applied"),
                    &step.step_id,
                ));
            }
            continue;
        }
        if step.stale {
            return Err(at(changed(), &step.step_id));
        }
        // Control structures, guards, set expressions and skips are evaluated under
        // the pinned definition. Never install a child link, approval or live wait.
        if step.skip_reason.is_some()
            || !matches!(
                node.kind,
                NodeKind::Task(_) | NodeKind::Wait(_) | NodeKind::Call(_) | NodeKind::Approval(_)
            )
        {
            continue;
        }
        if matches!(node.kind, NodeKind::Approval(_))
            && (facts.caller_destructive
                || runbook_spec::approval_reaches_destructive(
                    source.compiled().ir(),
                    &step.node_id,
                ))
        {
            plan.repeat_approvals.push(step.step_id.clone());
            continue;
        }
        if step.status == StepStatus::TimedOut
            && step.copied_from.is_none()
            && (!step.amended || step.outputs.is_empty())
        {
            return Err(at(missing(), &step.step_id));
        }
        if matches!(node.kind, NodeKind::Task(_))
            && step.attempt_history.is_empty()
            && step.copied_from.is_none()
        {
            return Err(at(missing(), &step.step_id));
        }
        let files = step
            .files
            .iter()
            .map(|f| {
                facts
                    .files
                    .get(&f.id)
                    .filter(|new| new.id != f.id && new.content_type == f.content_type)
                    .cloned()
                    .ok_or_else(|| at(missing(), &step.step_id))
            })
            .collect::<Result<_, _>>()?;
        plan.copies.push(ResultCopy {
            destination: facts.destination_ids.get(id).cloned(),
            source: CopySource {
                execution_id: source.id.clone(),
                step_run_id: id.clone(),
                revision: step.revision,
                child: step
                    .call
                    .as_ref()
                    .map(|c| c.child_execution_id.clone())
                    .or_else(|| step.copied_from.as_ref()?.child.clone()),
            },
            path: step.step_id.clone(),
            node: step.node_id.clone(),
            scope: step.scope.clone(),
            status: step.status,
            verdict: step.verdict,
            outputs: step.outputs.clone(),
            summary: step.summary.clone(),
            checklist: step.checklist.clone(),
            files,
            evidence: step
                .evidence
                .iter()
                .map(|text| {
                    step.files
                        .iter()
                        .find(|file| file.id.as_str() == text)
                        .and_then(|f| facts.files.get(&f.id))
                        .map_or_else(|| text.clone(), |new| new.id.to_string())
                })
                .collect(),
            contributors: (*step.contributors).clone(),
        });
    }
    context.inputs = data.context.inputs.clone();
    context.fields = data.context.fields.clone();
    context.project_vars = data.context.project_vars.clone();
    context.title = data.context.title.clone();
    context.tags = data.context.tags.clone();
    context.parent = None;
    let mut event = crate::prepare_start(target, &context, now)?;
    if let Event::ExecutionStarted {
        data,
        engine_version,
    } = &mut event
    {
        *engine_version = crate::RECOVERY_VERSION;
        data.continuation = Some(plan);
    }
    validate_prefix(target, &event, now)?;
    Ok(event)
}

pub(crate) fn install(state: &mut ExecutionState, data: &InitialData) -> Result<(), EngineError> {
    let Some(plan) = &data.continuation else {
        return Ok(());
    };
    if state.engine_version < crate::RECOVERY_VERSION {
        return Err(EngineError::new("execution.unsupported_engine_version"));
    }
    if plan
        .patches
        .keys()
        .any(|key| !key.is_empty() && plan.guards.get(key) != Some(&true))
    {
        return Err(invalid());
    }
    if serde_json::to_vec(plan).map_err(|_| invalid())?.len() > 1_934_464 {
        return Err(EngineError::new("continuation.plan_too_large"));
    }
    if plan.source == state.id
        || plan.hash != *state.compiled().hash()
        || plan.sequence == 0
        || data.context.parent.is_some()
    {
        return Err(invalid());
    }
    let mut index = Index::default();
    for (position, c) in plan.copies.iter().enumerate() {
        if index.paths.insert(c.path.clone(), position).is_some()
            || !index.ids.insert(c.source.step_run_id.clone())
            || c.path == plan.failure
            || c.source.execution_id != plan.source
            || c.source.revision > plan.sequence
            || c.source.revision == 0
            || !crate::tree::terminal(c.status)
            || c.status == StepStatus::Cancelled
        {
            return Err(invalid());
        }
        crate::data::guard_copy(&c.outputs)?;
        match &state.node(&c.node).ok_or_else(invalid)?.kind {
            NodeKind::Task(t) => {
                if c.contributors == crate::approval::Contributors::default() {
                    return Err(EngineError::new("continuation.incompatible_history"));
                }
                if !crate::report::output_errors(
                    &t.outputs,
                    &c.outputs,
                    c.status == StepStatus::Succeeded,
                )?
                .is_empty()
                    || t.check && c.status == StepStatus::Succeeded && c.verdict.is_none()
                {
                    return Err(invalid());
                }
            }
            NodeKind::Approval(_)
                if !runbook_spec::approval_reaches_destructive(state.compiled().ir(), &c.node) => {}
            NodeKind::Call(_) | NodeKind::Wait(_) => {}
            _ => return Err(invalid()),
        }
    }
    state.copy_index = Rc::new(index);
    state.continuation = Some(Rc::new(plan.clone()));
    Ok(())
}

pub(crate) fn copy_index(
    state: &ExecutionState,
    step: &StepState,
) -> Result<Option<u32>, EngineError> {
    let Some(plan) = &state.continuation else {
        return Ok(None);
    };
    let Some(&index) = state.copy_index.paths.get(&step.step_id) else {
        return Ok(None);
    };
    let c = &plan.copies[index];
    if c.node != step.node_id || c.scope != step.scope {
        return Err(at(changed(), &step.step_id));
    }
    for item in &step.scope {
        if let Some(expected) = plan.iterations.get(&item.parent) {
            let live = state
                .steps
                .iter()
                .find(|s| s.step_id == item.parent)
                .and_then(|s| s.foreach.as_ref())
                .ok_or_else(|| at(changed(), &step.step_id))?;
            if live.items != expected.items || live.keys != expected.keys {
                return Err(at(changed(), &step.step_id));
            }
        }
    }
    Ok(Some(index.try_into().map_err(|_| invalid())?))
}
pub(crate) fn materialize(
    state: &ExecutionState,
    step: &mut StepState,
    event: &Event,
) -> Result<(), EngineError> {
    let expected = copy_index(state, step)?;
    let Event::StepResultCopied {
        index, step_run_id, ..
    } = event
    else {
        return if expected.is_some() {
            Err(invalid())
        } else {
            Ok(())
        };
    };
    if state.engine_version < crate::RECOVERY_VERSION {
        return Err(EngineError::new("execution.unsupported_engine_version"));
    }
    if expected != Some(*index)
        || state
            .continuation
            .as_ref()
            .and_then(|p| p.destination(*index))
            .is_some_and(|id| id != step_run_id)
    {
        return Err(invalid());
    }
    let plan = state.continuation.as_ref().ok_or_else(invalid)?;
    let c = &plan.copies[*index as usize];
    if state.copy_index.ids.contains(step_run_id) {
        return Err(invalid());
    }
    step.copied_from = Some(c.source.clone());
    step.status = c.status;
    step.outputs = c.outputs.clone();
    step.verdict = c.verdict;
    step.summary = c.summary.clone();
    step.evidence = c.evidence.clone();
    step.files = c.files.clone();
    step.checklist = c.checklist.clone();
    step.contributors = Rc::new(c.contributors.clone());
    step.attempt = 0;
    Ok(())
}

/// Compare recorded facts during replay. Expressions are only evaluated by
/// the normal decider. In particular a changed branch must not start work.
pub(crate) fn check_prefix(state: &ExecutionState, event: &Event) -> Result<(), EngineError> {
    let Some(plan) = &state.continuation else {
        return Ok(());
    };
    let path =
        |id| -> Result<&str, EngineError> { Ok(&state.steps[state.step_index(id)?].step_id) };
    // Execution IDs and revisions change. Check read paths, kinds and
    // iteration identities, then retain the fresh references from the decider.
    if let Event::StepReady { step_id, reads, .. }
    | Event::StepResultCopied { step_id, reads, .. }
    | Event::StepSkipped { step_id, reads, .. } = event
        && let Some(old) = plan.guard_reads.get(step_id)
        && (old.len() != reads.len()
            || old.iter().zip(reads).any(|(a, b)| {
                a.kind != b.kind
                    || a.origin.path != b.origin.path
                    || a.origin.record.iteration_path != b.origin.record.iteration_path
            }))
    {
        return Err(at(changed(), step_id));
    }
    let mismatch = match event {
        Event::StepReady { step_id, .. }
        | Event::StepSkipped { step_id, .. }
        | Event::StepResultCopied { step_id, .. } => plan
            .guards
            .get(step_id)
            .is_some_and(|passes| *passes == matches!(event, Event::StepSkipped { .. })),
        Event::ForeachStarted {
            step_id, snapshot, ..
        } => plan
            .iterations
            .get(step_id)
            .is_some_and(|old| old.keys != snapshot.keys || old.items != snapshot.items),
        Event::LoopChecked { step_run_id, check } => plan
            .loop_result(path(step_run_id)?, check.iteration)
            .is_some_and(|expected| expected != check.satisfied),
        Event::BranchSelected { selection } => plan
            .branches
            .get(path(&selection.step_run_id)?)
            .is_some_and(|old| *old != selection.choice),
        Event::DataChanged { change } => plan
            .assignments
            .get(path(&change.step_run_id)?)
            .is_some_and(|old| old.vars != change.vars || old.fields != change.fields),
        Event::ExecutionCompleted {
            status: ExecutionStatus::Succeeded,
            ..
        } => plan.copies.iter().any(|c| {
            !state
                .steps
                .iter()
                .any(|s| s.copied_from.as_ref() == Some(&c.source))
        }),
        _ => false,
    };
    if mismatch {
        let affected = match event {
            Event::StepReady { step_id, .. }
            | Event::StepSkipped { step_id, .. }
            | Event::StepResultCopied { step_id, .. }
            | Event::ForeachStarted { step_id, .. } => step_id.as_str(),
            Event::LoopChecked { step_run_id, .. } => path(step_run_id)?,
            Event::BranchSelected { selection } => path(&selection.step_run_id)?,
            Event::DataChanged { change } => path(&change.step_run_id)?,
            _ => plan
                .copies
                .iter()
                .find(|c| {
                    !state
                        .steps
                        .iter()
                        .any(|s| s.copied_from.as_ref() == Some(&c.source))
                })
                .map_or(plan.failure.as_str(), |c| c.path.as_str()),
        };
        return Err(at(changed(), affected));
    }
    Ok(())
}
impl ContinuationPlan {
    pub(crate) fn loop_result(&self, path: &str, iteration: u32) -> Option<bool> {
        self.loop_checks
            .get(path)?
            .get(iteration.checked_sub(1)? as usize)
            .copied()
    }
}

pub(crate) fn apply_patches(
    state: &mut ExecutionState,
    event: &EventEnvelope,
) -> Result<(), EngineError> {
    let step_id = match &event.event {
        Event::ExecutionStarted { .. } => "",
        Event::StepResultCopied { step_id, .. } | Event::StepReady { step_id, .. } => {
            step_id.as_str()
        }
        _ => return Ok(()),
    };
    let Some(plan) = state.continuation.clone() else {
        return Ok(());
    };
    if let Some(patches) = plan.patches.get(step_id) {
        for patch in patches {
            crate::data::apply_metadata(
                state,
                &patch.title,
                &patch.tags,
                &patch.fields,
                event.seq,
            )?;
        }
    }
    Ok(())
}

// Exercise the current decider and fold up to the first fresh work frontier.
// Synthetic IDs never escape this function. No host resolution or dispatch.
fn validate_prefix(target: &ExecutionState, start: &Event, now: i64) -> Result<(), EngineError> {
    use crate::{Command, Event as E};
    let mut state = target.fresh();
    let apply = |s: &ExecutionState, event| {
        crate::apply(
            s,
            &EventEnvelope {
                seq: s.sequence + 1,
                at_ms: now,
                actor: runbook_model::ActorRef::System,
                execution_id: s.id.clone(),
                event,
            },
        )
    };
    state = apply(&state, start.clone())?;
    // Match core Runtime::settle_rounds.
    for _ in 0..1000 {
        let commands = crate::decide(&state)?;
        if commands.is_empty() {
            return Err(at(
                changed(),
                &state.continuation.as_ref().ok_or_else(invalid)?.failure,
            ));
        }
        let mut fresh = false;
        for command in commands {
            let id: StepRunId = format!("sr_7{:025}", state.sequence)
                .parse()
                .map_err(|_| invalid())?;
            let event = match command {
                Command::SelectEnd { selection } => E::EndSelected { selection },
                Command::BeginGroupFinally {
                    group_run_id,
                    outcome,
                } => E::GroupFinallyStarted {
                    group_run_id,
                    outcome,
                },
                Command::BeginCleanup { cause, reason } => E::CleanupStarted { cause, reason },
                Command::CompleteCleanupRoot { root } => E::CleanupRootCompleted { root },
                Command::ActivateCatch { selection } => E::CatchActivated { selection },
                Command::StartLoopIteration { loop_run_id, index } => {
                    E::LoopIterationStarted { loop_run_id, index }
                }
                Command::RecordLoopCheck { step_run_id, check } => {
                    E::LoopChecked { step_run_id, check }
                }
                Command::StartForeach { step_id, snapshot } => E::ForeachStarted {
                    step_id,
                    snapshot,
                    step_run_id: id.clone(),
                },
                Command::AdmitIteration {
                    foreach_run_id,
                    index,
                } => E::IterationAdmitted {
                    foreach_run_id,
                    index,
                },
                Command::SelectBranch { selection } => E::BranchSelected { selection },
                Command::CancelSiblings {
                    parallel_run_id,
                    step_run_ids,
                } => E::SiblingsCancelled {
                    parallel_run_id,
                    step_run_ids,
                },
                Command::CompleteStep {
                    step_run_id,
                    status,
                    verdict,
                } => E::StepCompleted {
                    step_run_id,
                    status,
                    verdict,
                },
                Command::ApplyData { change } => E::DataChanged { change },
                Command::SkipStep {
                    step_id,
                    reason,
                    reads,
                } => E::StepSkipped {
                    step_id,
                    step_run_id: id.clone(),
                    reason,
                    reads,
                },
                Command::CopyStepResult {
                    step_id,
                    index,
                    reads,
                } => E::StepResultCopied {
                    step_id,
                    index,
                    reads,
                    step_run_id: state
                        .continuation
                        .as_ref()
                        .and_then(|p| p.destination(index))
                        .cloned()
                        .unwrap_or_else(|| id.clone()),
                },
                Command::MakeStepReady { step_id, reads } => {
                    if matches!(
                        state.node(&step_id).map(|n| &n.kind),
                        Some(
                            NodeKind::Task(_)
                                | NodeKind::Wait(_)
                                | NodeKind::Call(_)
                                | NodeKind::Approval(_)
                        )
                    ) {
                        fresh = true;
                    }
                    E::StepReady {
                        step_id,
                        reads,
                        step_run_id: id,
                    }
                }
                _ => return Err(EngineError::new("continuation.incompatible_history")),
            };
            state = apply(&state, event)?;
        }
        if fresh {
            return Ok(());
        }
    }
    Err(EngineError::new("continuation.incompatible_history"))
}
