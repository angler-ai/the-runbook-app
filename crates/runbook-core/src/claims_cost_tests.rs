//! Runner cost corrections (B8) on the memory store: a versioned
//! correction replaces a claim's reported dollars, at most once per
//! version, in any order, and even before the claim's own report.
use super::{CostAdjustment, CostClaimKind, record_cost_adjustment, record_task_cost};
use crate::{
    actor::{ActorWork, begin_actor},
    catalog::{CatalogStore, RunbookOrigin, RunbookRecord, TenantScope},
    directory::{
        DirectoryCommit, DirectoryMutation, DirectoryStore, ProjectRecord, memory::MemoryDirectory,
    },
    memory::MemoryExecutionStore,
    publish::{prepare, publish_draft},
    start::{StartCommand, StartStore, activate, prepare_start_commit},
    work_queue::WorkQueue,
};
use runbook_engine::Event;
use runbook_model::{
    ActorRef, ClaimId, Data, ExecutionId, RunbookId, RunnerId, StepCost, StepRunId,
};
use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

fn ready<T>(f: impl Future<Output = T>) -> T {
    match pin!(f).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(v) => v,
        Poll::Pending => panic!("memory store must be synchronous"),
    }
}
fn scope() -> TenantScope {
    TenantScope {
        org_id: "org_00000000000000000000000001".parse().unwrap(),
        project_id: "prj_00000000000000000000000001".parse().unwrap(),
    }
}
fn exe() -> ExecutionId {
    "exe_00000000000000000000000001".parse().unwrap()
}
fn runner(n: u8) -> RunnerId {
    format!("rn_{n:026}").parse().unwrap()
}
fn claim(n: u8) -> ClaimId {
    format!("clm_{n:026}").parse().unwrap()
}
fn runner_actor() -> ActorRef {
    ActorRef::Agent {
        principal_id: crate::grants::runner_key(&runner(1)),
        session_id: "s1".into(),
        name: "checker".into(),
        model: None,
        service_attribution: None,
    }
}
const SPEC: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: costed, title: Costed}\n\
    spec: {steps: [{id: work, title: Work}]}\n";

fn setup() -> (MemoryExecutionStore, MemoryDirectory) {
    let projection = crate::ExecutionProjection {
        execution_id: "exe_00000000000000000000000090".parse().unwrap(),
        runbook_id: "rb_00000000000000000000000001".parse().unwrap(),
        version_id: "rbv_00000000000000000000000090".parse().unwrap(),
        compiled_hash: [0; 32],
        engine_version: runbook_engine::ENGINE_VERSION,
        sequence: 0,
        status: runbook_model::ExecutionStatus::Queued,
        phase: runbook_engine::ExecutionPhase::Ordinary,
        completed_at_ms: None,
        result: serde_json::Value::Null,
        outputs: Default::default(),
        steps: vec![],
    };
    let store = MemoryExecutionStore::new(scope(), projection, 1_000);
    let directory = MemoryDirectory::default();
    ready(directory.commit(DirectoryCommit {
        org_id: scope().org_id,
        expected_revision: 0,
        mutations: vec![
            DirectoryMutation::CreateOrganization {
                title: "Org".into(),
            },
            DirectoryMutation::CreateProject(ProjectRecord {
                id: scope().project_id,
                org_id: scope().org_id,
                slug: "api".into(),
                title: "API".into(),
            }),
        ],
    }))
    .unwrap();
    let rb: RunbookId = "rb_00000000000000000000000001".parse().unwrap();
    ready(store.create_runbook(
        RunbookRecord {
            runbook_id: rb.clone(),
            slug: "costed".into(),
            origin: RunbookOrigin::Ui,
            archived: false,
        },
        SPEC.into(),
    ))
    .unwrap();
    let prepared = prepare(
        "costed",
        SPEC,
        &runbook_spec::CompileContext::default(),
        "rbv_00000000000000000000000001".parse().unwrap(),
    )
    .unwrap();
    ready(publish_draft(&store, &store, &rb, 1, prepared)).unwrap();
    let command = StartCommand {
        execution_id: exe(),
        runbook_id: rb,
        version: None,
        inputs: Data::new(),
        fields: Data::new(),
        project_vars: Data::new(),
        title: None,
        tags: vec![],
        url: String::new(),
        created_by: "alice".into(),
        limits: Default::default(),
        idempotency_key: "k1".into(),
        principal: "user:alice".into(),
        request_hash: [1; 32],
    };
    let commit = ready(prepare_start_commit(&store, &store, &command)).unwrap();
    ready(store.commit_start(commit)).unwrap();
    let due = ready(store.claim_due(1, 60_000)).unwrap().remove(0);
    ready(activate(&store, &directory, scope(), &due)).unwrap();
    (store, directory)
}

fn work(
    store: &MemoryExecutionStore,
    directory: &MemoryDirectory,
) -> ActorWork<MemoryExecutionStore> {
    ready(begin_actor(store, directory, scope(), &exe())).unwrap()
}

fn step_run_id(store: &MemoryExecutionStore, directory: &MemoryDirectory) -> StepRunId {
    work(store, directory).runtime.state.steps[0]
        .id
        .clone()
        .unwrap()
}

/// A runner claims the step (the claim row is the grant path's business;
/// the record's event is what costs are checked against), then lets go.
fn claim_and_release(store: &MemoryExecutionStore, directory: &MemoryDirectory, id: ClaimId) {
    let sr = step_run_id(store, directory);
    let mut w = work(store, directory);
    w.append(
        Event::StepClaimed {
            step_run_id: sr.clone(),
            agent_version_id: Some("agv_1".into()),
            claim_id: Some(id),
        },
        runner_actor(),
    )
    .unwrap();
    w.append(
        Event::StepClaimReleased {
            step_run_id: sr,
            reason: None,
        },
        runner_actor(),
    )
    .unwrap();
    assert!(matches!(
        ready(w.commit(vec![])).unwrap(),
        crate::CommitResult::Committed(_)
    ));
}

fn cost(store: &MemoryExecutionStore, directory: &MemoryDirectory) -> runbook_engine::RecordedCost {
    work(store, directory).runtime.state.steps[0]
        .runner
        .cost
        .unwrap()
}

fn adjust(
    store: &MemoryExecutionStore,
    directory: &MemoryDirectory,
    by: u8,
    id: ClaimId,
    version: u32,
    total_micro_usd: u64,
) -> Result<(), &'static str> {
    let sr = step_run_id(store, directory);
    ready(record_cost_adjustment(
        work(store, directory),
        &sr,
        &runner(by),
        &CostAdjustment {
            kind: CostClaimKind::Task,
            claim_id: id,
            reservation_id: "res-1".into(),
            total_micro_usd,
            version,
        },
    ))
    .map_err(|e| e.code())
}

fn report(store: &MemoryExecutionStore, directory: &MemoryDirectory, id: ClaimId, usd: f64) {
    let sr = step_run_id(store, directory);
    ready(record_task_cost(
        work(store, directory),
        &sr,
        &id,
        &runner(1),
        &StepCost {
            model_usd: usd,
            compute_usd: 0.1,
            input_tokens: 10,
            output_tokens: 5,
            cached_tokens: 0,
        },
    ))
    .unwrap();
}

#[test]
fn a_correction_replaces_the_claims_dollars_once_per_version() {
    let (store, directory) = setup();
    claim_and_release(&store, &directory, claim(1));
    report(&store, &directory, claim(1), 0.5);
    let reported = cost(&store, &directory);
    assert_eq!(
        reported.model_micro_usd + reported.compute_micro_usd,
        600_000
    );

    // Version 1 lowers the claim's total to $0.20: the run's total follows.
    adjust(&store, &directory, 1, claim(1), 1, 200_000).unwrap();
    let corrected = cost(&store, &directory);
    assert_eq!(
        corrected.model_micro_usd + corrected.compute_micro_usd,
        200_000
    );
    assert_eq!(corrected.input_tokens, 10);
    // Delivered again: refused, nothing changes.
    assert_eq!(
        adjust(&store, &directory, 1, claim(1), 1, 200_000),
        Err("cost.version_stale")
    );
    // Out of order: version 3 wins, a late version 2 is refused.
    adjust(&store, &directory, 1, claim(1), 3, 700_000).unwrap();
    assert_eq!(
        adjust(&store, &directory, 1, claim(1), 2, 50_000),
        Err("cost.version_stale")
    );
    let latest = cost(&store, &directory);
    assert_eq!(latest.model_micro_usd + latest.compute_micro_usd, 700_000);
    // Another install's runner can't correct this claim.
    assert_eq!(
        adjust(&store, &directory, 2, claim(1), 4, 0),
        Err("claim.not_found")
    );
    assert_eq!(
        adjust(&store, &directory, 1, claim(9), 1, 0),
        Err("claim.not_found")
    );
    let events = &work(&store, &directory).snapshot.events;
    assert_eq!(
        events
            .iter()
            .filter(|e| e.event.name() == "StepCostAdjusted")
            .count(),
        2
    );
}

#[test]
fn a_correction_before_the_report_wins_over_it() {
    let (store, directory) = setup();
    claim_and_release(&store, &directory, claim(1));
    adjust(&store, &directory, 1, claim(1), 1, 300_000).unwrap();
    // The report (version 0) arrives late: it adds its tokens, not dollars.
    report(&store, &directory, claim(1), 1.0);
    let total = cost(&store, &directory);
    assert_eq!(total.model_micro_usd + total.compute_micro_usd, 300_000);
    assert_eq!(total.input_tokens, 10);
}
