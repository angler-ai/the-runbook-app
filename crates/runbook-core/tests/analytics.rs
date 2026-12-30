#[path = "../../runbook-engine/tests/support/mod.rs"]
mod support;
use runbook_core::execution_document::build_document;
use runbook_engine::ExecutionState;
use runbook_model::ExecutionView;
use std::num::NonZeroU32;

const SOURCE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: order, title: Order}\n\
    spec:\n  inputs: {regions: {type: list, items: {type: string}, default: [us-east, eu-west]}}\n  \
    steps:\n    \
    - id: both\n      parallel:\n        \
    - id: regions\n          foreach: {items: '${{ inputs.regions }}', as: region, concurrency: 2, max_items: 2, \
    steps: [{id: error_rate, title: 'Error rate in ${{ region }}', actor: human, assignee: user:alice}]}\n        \
    - id: settle\n          loop: {until: '${{ false }}', max_iterations: 2, \
    steps: [{id: recheck, title: Recheck, actor: human, assignee: user:alice}]}\n        \
    - id: signoff\n          \
    approval: {prompt: 'Ship?', options: [yes], approvers: {users: [alice]}}\n        \
    - id: last\n          title: Last\n          actor: human\n          assignee: user:alice\n";

fn state() -> ExecutionState {
    let mut directory = runbook_spec::CompileContext::default();
    directory.users.insert(
        "alice".into(),
        "usr_00000000000000000000000001".parse().unwrap(),
    );
    let trace = support::run_document(SOURCE, &[], directory);
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    trace.state
}

fn header(state: &ExecutionState) -> ExecutionView {
    ExecutionView {
        slack_question_url: None,
        slack_reply_url: None,
        test_root_id: None,
        expires_at_ms: None,
        overdue_steps: vec![],
        attention_steps: vec![],
        url: String::new(),
        web_url: String::new(),
        schema_revision: NonZeroU32::MIN,
        id: state.id.clone(),
        runbook_id: None,
        runbook_slug: None,
        project_id: None,
        created_at_ms: None,
        created_by: None,
        started_at_ms: state.started_at_ms,
        completed_at_ms: None,
        runbook_version_id: "rbv_00000000000000000000000001".parse().unwrap(),
        runbook_version: Some(1),
        title: state.title.clone(),
        status: state.status,
        phase: runbook_model::ExecutionPhase::Ordinary,
        admission: None,
        execution_deadline_at_ms: state.execution_deadline_at_ms,
        result: None,
        pending_terminal_status: None,
        terminal_reason: None,
        inputs: state.inputs.clone(),
        fields: state.fields.clone(),
        tags: state.tags.clone(),
        steps: vec![],
        amended: false,
        amendments: vec![],
        stale_step_ids: vec![],
        rerun_of: None,
        continued_from: None,
        resume_brief: None,
        notifications_not_delivered: vec![],
        superseded_by: None,
        parent: None,
        unstarted_steps: vec![],
        progress: None,
        cost: None,
    }
}

use runbook_core::analytics::{FactScope, run_facts};
use runbook_engine::{Event, RecordedCost};
use runbook_model::{ActorRef, ClaimId, ExecutionStatus};
fn scope() -> FactScope {
    FactScope {
        tenant: runbook_core::catalog::TenantScope {
            org_id: "org_00000000000000000000000001".parse().unwrap(),
            project_id: "prj_00000000000000000000000001".parse().unwrap(),
        },
        runbook_id: "rb_00000000000000000000000001".parse().unwrap(),
        version: Some(1),
        created_at_ms: 0,
    }
}
fn claim(n: u32) -> ClaimId {
    format!("clm_{n:026}").parse().unwrap()
}
fn actor() -> ActorRef {
    ActorRef::Agent {
        principal_id: "runner:rn_00000000000000000000000001".into(),
        session_id: claim(1).to_string(),
        name: "private".into(),
        model: None,
        service_attribution: None,
    }
}
#[test]
fn analytics_matches_document_after_every_cost_event() {
    for version in [8, 9] {
        let mut t = support::run_case_at_version(
            "spec: {steps: [{id: work, title: Work}]}",
            &[support::succeeded("work")],
            version,
        );
        let sr = t.step("work").id.clone().unwrap();
        let report = |id| Event::StepCostReported {
            step_run_id: sr.clone(),
            claim_id: id,
            cost: RecordedCost {
                model_micro_usd: 5,
                compute_micro_usd: 7,
                input_tokens: 11,
                ..Default::default()
            },
        };
        let adjust = |n| Event::StepCostAdjusted {
            step_run_id: sr.clone(),
            claim_id: claim(n),
            reservation_id: "r".into(),
            version: 1,
            total_micro_usd: 2,
        };
        let mut events = vec![report(Some(claim(1))), report(Some(claim(2))), report(None)];
        if version >= 9 {
            events.extend([adjust(1), adjust(3), report(Some(claim(3))), adjust(4)])
        }
        for (i, e) in events.into_iter().enumerate() {
            t.append(e, actor(), 100 + i as i64);
            assert!(t.error_codes.is_empty(), "{:?}", t.error_codes);
            let state = t.replay();
            let facts = run_facts(scope(), &state, &t.events).unwrap();
            let mut sum = RecordedCost::default();
            for c in &facts.costs {
                sum.add(&c.cost)
            }
            assert_eq!(
                Some(sum.to_cost()),
                build_document(&state, header(&state), |_| String::new())
                    .header
                    .cost
            );
            assert_eq!(facts.costs[0].at_ms, 100);
            assert!(facts.run.completed_at_ms.unwrap() < 100);
            if i == 6 {
                assert_eq!(
                    facts.costs.iter().map(|c| c.at_ms).collect::<Vec<_>>(),
                    [100, 101, 102, 105, 106]
                );
            }
        }
    }
}
#[test]
fn analytics_start_kind() {
    let mut s = state();
    for (prefix, kind) in [
        ("human", "person"),
        ("user", "person"),
        ("agent", "agent"),
        ("service", "token"),
        ("git-sync", "token"),
        ("schedule", "schedule"),
        ("webhook", "webhook"),
        ("unknown", "other"),
    ] {
        s.created_by = format!("{prefix}:private");
        assert_eq!(run_facts(scope(), &s, &[]).unwrap().run.start_kind, kind);
    }
    s.parent = Some(runbook_engine::ParentLink {
        execution_id: s.id.clone(),
        step_run_id: s.steps[0].id.clone().unwrap(),
        step_id: "child".into(),
        depth: 1,
    });
    assert_eq!(run_facts(scope(), &s, &[]).unwrap().run.start_kind, "call");
}
#[test]
fn analytics_foreach_retries_approval_and_decision_lease() {
    let mut s = state();
    assert!(run_facts(scope(), &s, &[]).unwrap().steps.is_empty());
    s.status = ExecutionStatus::Cancelled;
    s.at_ms = 99;
    let gate = s.steps.iter_mut().find(|x| x.node_id == "signoff").unwrap();
    gate.opened_at_ms = Some(10);
    gate.finished_at_ms = Some(90);
    let sr = gate.id.clone().unwrap();
    let cost = RecordedCost {
        model_micro_usd: 10,
        ..Default::default()
    };
    gate.runner.cost = Some(cost);
    s.steps
        .iter_mut()
        .find(|x| x.node_id == "error_rate")
        .unwrap()
        .attempt = 3;
    let events = [
        Event::DecisionLeaseClaimed {
            step_run_id: sr.clone(),
            lease: runbook_model::DecisionLeaseView {
                lease_id: claim(1),
                agent_name: "private".into(),
            },
            agent_version_id: "agv_1".into(),
        },
        Event::StepCostReported {
            step_run_id: sr,
            claim_id: Some(claim(1)),
            cost,
        },
    ];
    let events = events
        .into_iter()
        .enumerate()
        .map(|(i, event)| runbook_engine::EventEnvelope {
            execution_id: s.id.clone(),
            seq: i as u64 + 1,
            at_ms: 20,
            actor: if i == 0 { actor() } else { ActorRef::System },
            event,
        })
        .collect::<Vec<_>>();
    let facts = run_facts(scope(), &s, &events).unwrap();
    assert_eq!(
        facts
            .steps
            .iter()
            .filter(|x| x.step_id == "error_rate")
            .count(),
        2
    );
    assert!(facts.steps.iter().any(|x| x.attempts == 3));
    assert_eq!(
        facts
            .steps
            .iter()
            .filter_map(|x| x.approval_wait_ms)
            .collect::<Vec<_>>(),
        [80]
    );
    assert_eq!(
        facts.costs[0].runner_id.as_deref(),
        Some("rn_00000000000000000000000001")
    );
    assert_eq!(facts.costs[0].agent_version_id.as_deref(), Some("agv_1"));
}

#[test]
fn analytics_keeps_one_step_after_retries() {
    let mut failed = support::succeeded("a");
    if let support::Input::Report { status, .. } = &mut failed {
        *status = runbook_model::ReportStatus::Failed;
    }
    let trace = support::run_case(
        "spec: {steps: [{id: a, title: A, retry: {max_attempts: 3}}]}",
        &[failed.clone(), failed, support::succeeded("a")],
    );
    let facts = run_facts(scope(), &trace.replay(), &trace.events).unwrap();
    assert_eq!(facts.steps.len(), 1);
    assert_eq!(facts.steps[0].attempts, 3);
}

#[test]
fn zero_cost_report_keeps_runner_membership() {
    let mut trace = support::run_case(
        "spec: {steps: [{id: work, title: Work}]}",
        &[support::succeeded("work")],
    );
    trace.append(
        Event::StepCostReported {
            step_run_id: trace.step("work").id.clone().unwrap(),
            claim_id: Some(claim(1)),
            cost: RecordedCost::default(),
        },
        actor(),
        100,
    );
    let facts = run_facts(scope(), &trace.replay(), &trace.events).unwrap();
    assert_eq!(facts.costs.len(), 1);
    assert_eq!(
        facts.costs[0].runner_id.as_deref(),
        Some("rn_00000000000000000000000001")
    );
    assert_eq!(facts.costs[0].cost, RecordedCost::default());
}

#[test]
fn copied_results_are_annotations_and_never_work_or_cost() {
    let mut trace = support::run_case(
        "spec: {steps: [{id: before}, {id: after}]}",
        &[support::succeeded("before"), support::succeeded("after")],
    );
    let before = &mut trace.state.steps[0];
    before.copied_from = Some(runbook_engine::CopySource {
        execution_id: support::CHILD.parse().unwrap(),
        step_run_id: "sr_00000000000000000000000077".parse().unwrap(),
        revision: 3,
        child: None,
    });
    before.attempt = 0;
    before.attempt_history.clear();
    before.actor = None;
    let facts = run_facts(scope(), &trace.state, &trace.events).unwrap();
    assert_eq!(facts.run.execution_id, trace.state.id);
    assert_eq!(facts.steps.len(), 1);
    assert_eq!(facts.steps[0].step_id, "after");
    assert!(facts.costs.is_empty());
    let doc = build_document(&trace.state, header(&trace.state), |_| String::new());
    let xml = runbook_core::report_junit::render_junit(&doc);
    assert_eq!(xml.matches("<skipped/>").count(), 1);
    assert!(xml.contains(&format!("From run {}", support::CHILD)));
    let md = runbook_core::execution_document::render_markdown(&trace.state, &doc);
    assert!(md.contains(&format!("From run {}", support::CHILD)));
}

#[test]
fn metrics_are_accepted_values_of_finished_production_runs() {
    let mut failed = support::succeeded("a");
    if let support::Input::Report { status, .. } = &mut failed {
        *status = runbook_model::ReportStatus::Failed;
    }
    let mut done = support::succeeded("a");
    if let support::Input::Report { outputs, .. } = &mut done {
        *outputs=serde_json::from_value(serde_json::json!({"ms":"2s","size":-7,"big":9007199254740993_u64,"flag":false,"untracked":4,"choice":"b"})).unwrap();
    }
    let trace = support::run_case(
        "spec: {steps: [{id: a, title: A, retry: {max_attempts: 3}, outputs: {ms: {type: duration, metric: true}, size: {type: integer, metric: true}, big: {type: integer, metric: true}, flag: {type: boolean, metric: true}, choice: {type: enum, options: [a,b], metric: true}, untracked: {type: integer}, missing: {type: number, metric: true}}}]}",
        &[failed, done],
    );
    let mut s = trace.replay();
    let collect = |s: &ExecutionState| run_facts(scope(), s, &trace.events).unwrap().metrics;
    let metrics = collect(&s);
    assert_eq!(metrics.len(), 4);
    assert_eq!(
        metrics
            .iter()
            .find(|m| m.definition.output == "ms")
            .unwrap()
            .value,
        2000
    );
    assert_eq!(
        metrics
            .iter()
            .find(|m| m.definition.output == "size")
            .unwrap()
            .value,
        -7
    );
    let mut draft = scope();
    draft.version = None;
    assert!(run_facts(draft, &s, &[]).unwrap().metrics.is_empty());
    s.status = ExecutionStatus::Running;
    assert!(collect(&s).is_empty());
    s.status = ExecutionStatus::Failed;
    s.steps[0].status = runbook_model::StepStatus::Failed;
    assert!(collect(&s).is_empty());
    s.steps[0].status = runbook_model::StepStatus::Succeeded;
    s.steps[0].copied_from = Some(runbook_engine::CopySource {
        execution_id: s.id.clone(),
        step_run_id: s.steps[0].id.clone().unwrap(),
        revision: 1,
        child: None,
    });
    assert!(collect(&s).is_empty());
}

#[test]
fn foreach_metrics_keep_distinct_step_runs() {
    let mut directory = runbook_spec::CompileContext::default();
    directory.users.insert(
        "alice".into(),
        "usr_00000000000000000000000001".parse().unwrap(),
    );
    let source = SOURCE.replace(
        "title: 'Error rate",
        "outputs: {sample: {type: number, metric: true}}, title: 'Error rate",
    );
    let mut s = support::run_document(&source, &[], directory).state;
    s.status = ExecutionStatus::Cancelled;
    for step in s.steps.iter_mut().filter(|s| s.node_id == "error_rate") {
        step.status = runbook_model::StepStatus::Succeeded;
        step.finished_at_ms = Some(1);
        step.outputs.insert("sample".into(), 1.into());
    }
    let metrics = run_facts(scope(), &s, &[]).unwrap().metrics;
    assert_eq!(metrics.len(), 2);
    assert_ne!(metrics[0].step_run_id, metrics[1].step_run_id);
}
