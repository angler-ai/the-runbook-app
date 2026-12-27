//! Analytics including explicitly tracked step values, derived from one consistent run revision.
use crate::{
    StoreError,
    catalog::TenantScope,
    execution_document::{runner_of, step_kind},
};
use runbook_engine::{
    AgentTargetRef, Event, EventEnvelope, ExecutionState, RecordedCost, StepState,
};
use runbook_model::{
    ActorRef, ClaimId, ExecutionId, ExecutionStatus, RunbookId, RunnerId, StepRunId, StepStatus,
};
use runbook_spec::ir::{AgentTarget, NodeKind};
use std::collections::HashMap;

pub struct FactScope {
    pub tenant: TenantScope,
    pub runbook_id: RunbookId,
    pub version: Option<u32>,
    pub created_at_ms: i64,
}
mod metrics;
pub use metrics::{MetricDefinition, MetricFact};
pub struct RunFacts {
    pub metrics: Vec<MetricFact>,
    pub has_metrics: bool,
    pub run: RunFact,
    pub steps: Vec<StepFact>,
    pub costs: Vec<CostFact>,
}
pub struct RunFact {
    pub scope: FactScope,
    pub execution_id: ExecutionId,
    pub sequence: u64,
    pub status: ExecutionStatus,
    pub start_kind: &'static str,
    pub started_at_ms: Option<i64>,
    pub completed_at_ms: Option<i64>,
    pub duration_ms: Option<i64>,
}
#[derive(serde::Serialize)]
pub struct StepFact {
    pub step_run_id: StepRunId,
    pub step_id: String,
    pub kind: &'static str,
    pub status: StepStatus,
    pub attempts: u32,
    pub opened_at_ms: Option<i64>,
    pub finished_at_ms: Option<i64>,
    pub approval_wait_ms: Option<i64>,
}
#[derive(serde::Serialize)]
pub struct CostFact {
    pub source_key: String,
    pub step_run_id: StepRunId,
    pub step_id: String,
    pub runner_id: Option<String>,
    pub runner_group_id: Option<String>,
    pub agent_id: Option<String>,
    pub agent_version_id: Option<String>,
    pub model: Option<String>,
    pub at_ms: i64,
    #[serde(flatten)]
    pub cost: RecordedCost,
}
fn start_kind(s: &ExecutionState) -> &'static str {
    if s.parent.is_some() {
        return "call";
    }
    match s.created_by.split_once(':').map(|p| p.0) {
        Some("schedule") => "schedule",
        Some("webhook") => "webhook",
        Some("human" | "user") => "person",
        Some("agent") => "agent",
        Some("service" | "git-sync" | "token") => "token",
        _ => "other",
    }
}
fn elapsed(start: Option<i64>, end: Option<i64>) -> Option<i64> {
    Some(end?.saturating_sub(start?).max(0))
}
fn group(s: &ExecutionState, step: &StepState) -> Option<String> {
    if let Some(AgentTargetRef::Function { function }) = &step.runner.target {
        return Some(function.group_id.clone());
    }
    let target = match &s.node(&step.step_id)?.kind {
        NodeKind::Task(t) => t.agent_target.as_ref(),
        NodeKind::Approval(a) => a.agent_target.as_ref(),
        _ => None,
    };
    match target {
        Some(AgentTarget::Runner { group_id, .. }) => Some(group_id.clone()),
        _ => None,
    }
}
fn runner(actor: &ActorRef) -> Option<String> {
    let ActorRef::Agent { principal_id, .. } = actor else {
        return None;
    };
    Some(
        principal_id
            .strip_prefix("runner:")?
            .parse::<RunnerId>()
            .ok()?
            .to_string(),
    )
}

#[derive(Default)]
struct Charge {
    claimed: Option<i64>,
    report: Option<i64>,
    adjustment: Option<i64>,
    cost: RecordedCost,
}
const INVALID: StoreError = StoreError::InvalidBatch("analytics.invalid_cost");

pub fn run_facts(
    scope: FactScope,
    s: &ExecutionState,
    events: &[EventEnvelope],
) -> Result<RunFacts, StoreError> {
    let finished = matches!(
        s.status,
        ExecutionStatus::Succeeded | ExecutionStatus::Failed | ExecutionStatus::Cancelled
    );
    // A later correction changes the sequence and state clock, never the duration.
    let completed_at_ms = finished.then(|| {
        events
            .iter()
            .find(|e| {
                matches!(
                    e.event,
                    Event::ExecutionCompleted { .. } | Event::ExecutionCancelledBeforeStart { .. }
                )
            })
            .map_or(s.at_ms, |e| e.at_ms)
    });
    let run = RunFact {
        scope,
        execution_id: s.id.clone(),
        sequence: s.sequence,
        status: runbook_engine::reported_status(s),
        start_kind: start_kind(s),
        started_at_ms: s.started_at_ms,
        completed_at_ms,
        duration_ms: elapsed(s.started_at_ms, completed_at_ms),
    };
    let mut steps = vec![];
    let mut metrics = vec![];
    let has_metrics = finished
        && run.scope.version.is_some()
        && s.draft_test.is_none()
        && s.compiled().ir().metric_outputs().next().is_some();
    let mut claims = HashMap::new();
    let mut legacy_claims = HashMap::new();
    let mut charges = std::collections::BTreeMap::new();
    for e in events {
        let (sr, id, version) = match &e.event {
            Event::StepClaimed {
                step_run_id,
                claim_id,
                agent_version_id,
            } => (step_run_id, claim_id.as_ref(), agent_version_id.as_ref()),
            Event::FunctionRecoveryClaimed {
                step_run_id,
                claim_id,
                agent_version_id,
            } => (step_run_id, Some(claim_id), agent_version_id.as_ref()),
            Event::DecisionLeaseClaimed {
                step_run_id,
                lease,
                agent_version_id,
            } => (step_run_id, Some(&lease.lease_id), Some(agent_version_id)),
            Event::StepCostReported {
                step_run_id,
                claim_id,
                cost,
            } => {
                // Legacy reports have no claim key. Each is its own charge.
                let key = claim_id
                    .as_ref()
                    .map_or_else(|| format!("event-{}", e.seq), ToString::to_string);
                let c: &mut Charge = charges.entry((step_run_id, key.clone())).or_default();
                c.report.get_or_insert(e.at_ms);
                let mut reported = *cost;
                if c.adjustment.is_some() {
                    reported.compute_micro_usd = 0;
                }
                c.cost.add(&reported);
                // Older tasks had no claim ID. Decision leases before
                // engine 9 put their ID in the reporting actor's session.
                if !claims.contains_key(&(step_run_id, key.clone())) {
                    let lease = match &e.actor {
                        ActorRef::Agent { session_id, .. } => {
                            claims.get(&(step_run_id, session_id.clone()))
                        }
                        _ => None,
                    };
                    let owner = lease
                        .or_else(|| {
                            legacy_claims
                                .get(step_run_id)
                                .filter(|(a, _)| *a == &e.actor)
                        })
                        .copied()
                        .unwrap_or((&e.actor, None));
                    claims.insert((step_run_id, key), owner);
                }
                continue;
            }
            Event::StepCostAdjusted {
                step_run_id,
                claim_id,
                total_micro_usd,
                ..
            } => {
                let c = charges
                    .entry((step_run_id, claim_id.to_string()))
                    .or_default();
                c.adjustment.get_or_insert(e.at_ms);
                c.cost.compute_micro_usd = c.cost.compute_micro_usd.min(*total_micro_usd);
                continue;
            }
            _ => continue,
        };
        if let Some(id) = id {
            claims.insert((sr, id.to_string()), (&e.actor, version));
            // A runner may never submit a cost (including a lost lease).
            // A report or adjustment for this claim replaces the placeholder.
            if runner(&e.actor).is_some() {
                charges.entry((sr, id.to_string())).or_default().claimed = Some(e.at_ms);
            }
        } else {
            legacy_claims.insert(sr, (&e.actor, version));
        }
    }
    let mut costs = vec![];
    for step in &s.steps {
        if step.copied_from.is_some() {
            continue;
        }
        let Some(sr) = &step.id else { continue };
        if finished {
            let kind =
                step_kind(s, step).ok_or(StoreError::InvalidBatch("analytics.unknown_step"))?;
            if has_metrics && step.status == StepStatus::Succeeded {
                metrics::collect(s, step, sr, &mut metrics);
            }
            steps.push(StepFact {
                step_run_id: sr.clone(),
                step_id: step.node_id.clone(),
                kind,
                status: step.status,
                attempts: step.attempt,
                opened_at_ms: step.opened_at_ms,
                finished_at_ms: step.finished_at_ms,
                approval_wait_ms: if kind == "approval" {
                    elapsed(step.opened_at_ms, step.finished_at_ms)
                } else {
                    None
                },
            });
        }
        let expected = step.runner.cost.unwrap_or_default();
        let target = runner_of(s, step);
        let first = costs.len();
        let mut compute = expected.compute_micro_usd;
        for ((id, key), charge) in charges
            .range((sr, String::new())..)
            .take_while(|((id, _), _)| *id == sr)
        {
            let mut cost = charge.cost;
            if let Some(corrected) = key
                .parse::<ClaimId>()
                .ok()
                .and_then(|c| step.runner.claim_costs.get(&c))
                .filter(|v| v.version > 0)
            {
                cost.model_micro_usd = corrected.micro_usd - cost.compute_micro_usd;
            }
            let owner = claims.get(&(id, key.clone()));
            let runner_id = owner.and_then(|(a, _)| runner(a));
            let runner_group_id = group(s, step);
            if cost == RecordedCost::default() && runner_id.is_none() && runner_group_id.is_none() {
                continue;
            }
            compute = compute.checked_sub(cost.compute_micro_usd).ok_or(INVALID)?;
            costs.push(CostFact {
                source_key: format!("run:{}:{sr}:{key}", s.id),
                step_run_id: sr.clone(),
                step_id: step.node_id.clone(),
                runner_id,
                runner_group_id,
                agent_id: target.as_ref().map(|a| a.agent_id.clone()),
                agent_version_id: owner.and_then(|(_, v)| v.cloned()),
                model: target.as_ref().and_then(|a| a.model.clone()),
                at_ms: charge
                    .report
                    .or(charge.adjustment)
                    .or(charge.claimed)
                    .ok_or(INVALID)?,
                cost,
            });
        }
        // The reducer takes decreases from the entire step's model balance
        // first. Preserve each claim total while matching both step balances.
        let mut sum = RecordedCost::default();
        for row in &mut costs[first..] {
            let shift = compute.min(row.cost.model_micro_usd);
            row.cost.compute_micro_usd += shift;
            row.cost.model_micro_usd -= shift;
            compute -= shift;
            sum.add(&row.cost);
        }
        if sum != expected {
            return Err(INVALID);
        }
    }
    costs.sort_by_key(|c| c.at_ms);
    Ok(RunFacts {
        run,
        steps,
        costs,
        metrics,
        has_metrics,
    })
}
