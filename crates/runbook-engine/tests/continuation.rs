mod support;
use runbook_engine::*;
use runbook_model::{ActorRef, ReportStatus, StepStatus};
use support::*;

fn failed(name: &str) -> Input {
    let mut input = succeeded(name);
    if let Input::Report { status, .. } = &mut input {
        *status = ReportStatus::Failed;
    }
    input
}
fn start(source: &Trace) -> Trace {
    let mut target = run_case("spec: {steps: [{id: dummy}]}", &[]);
    target.state = destination(source);
    target.initial = target.state.clone();
    target.events.clear();
    target.commands.clear();
    let event = prepare_continuation(
        &target.state,
        &source.events,
        &ContinuationFacts::default(),
        StartContext::default(),
        100,
    )
    .unwrap();
    target.append(event, ActorRef::System, 100);
    target.settle();
    target
}
#[test]
fn prefix_replays_without_source_authority() {
    for version in 1..=9 {
        let src = run_case_at_version(
            "spec: {steps: [{id: pre}, {id: bad}, {id: after}]}",
            &[succeeded("pre"), failed("bad")],
            version,
        );
        let run = start(&src);
        assert_eq!(run.state.engine_version, RECOVERY_VERSION);
        assert_eq!(run.count("StepResultCopied"), 1);
        let pre = run.step("pre");
        assert_eq!(pre.status, StepStatus::Succeeded);
        assert_eq!(pre.attempt, 0);
        assert_eq!(pre.actor, None);
        assert!(pre.attempt_history.is_empty());
        assert_eq!(pre.copied_from.as_ref().unwrap().execution_id, src.state.id);
        assert_eq!(run.step("bad").status, StepStatus::Ready);
        assert_eq!(run.step("after").status, StepStatus::Pending);
        assert_eq!(run.state, run.replay());
    }
}

fn destination(source: &Trace) -> ExecutionState {
    ExecutionState::new(
        CHILD.parse().unwrap(),
        std::rc::Rc::new(runbook_spec::restore(source.state.compiled().snapshot_bytes()).unwrap()),
    )
}
#[test]
fn cannot_substitute_copy_or_inject_it_into_legacy_log() {
    let src = run_case(
        "spec: {steps: [{id: pre}, {id: bad}]}",
        &[succeeded("pre"), failed("bad")],
    );
    let run = start(&src);
    let mut first = run.events[0].clone();
    let state = apply(&destination(&src), &first).unwrap();
    let mut copy = run.events[1].clone();
    let Event::StepResultCopied { index, .. } = &mut copy.event else {
        panic!()
    };
    *index = 5;
    assert_eq!(
        apply(&state, &copy).unwrap_err().code(),
        "continuation.invalid_copy"
    );
    copy.event = src.events[1].event.clone();
    assert_eq!(
        apply(&state, &copy).unwrap_err().code(),
        "continuation.invalid_copy"
    );
    let Event::ExecutionStarted { engine_version, .. } = &mut first.event else {
        panic!()
    };
    *engine_version = 9;
    assert_eq!(
        apply(&destination(&src), &first).unwrap_err().code(),
        "execution.unsupported_engine_version"
    );
    let legacy = apply(&src.initial, &src.events[0]).unwrap();
    copy.event = run.events[1].event.clone();
    copy.execution_id = src.state.id.clone();
    assert_eq!(
        apply(&legacy, &copy).unwrap_err().code(),
        "execution.unsupported_engine_version"
    );
}
#[test]
fn write_proofs_and_terminal_state_are_required() {
    let src = run_case("spec: {steps: [{id: bad}]}", &[failed("bad")]);
    let mut facts = ContinuationFacts::default();
    for (outcome, code) in [
        (WriteOutcome::Unknown, "receipt.outcome_unknown"),
        (WriteOutcome::Applied, "continuation.write_already_applied"),
    ] {
        facts
            .writes
            .insert(src.step("bad").id.clone().unwrap(), outcome);
        let rejected = prepare_continuation(
            &destination(&src),
            &src.events,
            &facts,
            Default::default(),
            1,
        )
        .unwrap_err();
        assert_eq!(rejected.code(), code);
        assert_eq!(rejected.errors()[0].path, "bad");
    }
    let ok = run_case("spec: {steps: [{id: done}]}", &[succeeded("done")]);
    assert_eq!(
        prepare_continuation(
            &destination(&ok),
            &ok.events,
            &ContinuationFacts::default(),
            Default::default(),
            1
        )
        .unwrap_err()
        .code(),
        "continuation.no_failed_step"
    );
}
#[test]
fn copies_completed_parallel_sibling_and_reopens_cleanup() {
    let src = run_case(
        "spec: {steps: [{id: both, parallel: [{id: pre}, {id: bad}]}], finally: [{id: clean}]}",
        &[succeeded("pre"), failed("bad"), succeeded("clean")],
    );
    let run = start(&src);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.ready, ["bad"]);
    assert!(run.step("clean").copied_from.is_none());
    assert_eq!(run.state, run.replay());
}
#[test]
fn copies_scoped_foreach_result() {
    let src = run_case(
        "spec: {inputs: {regions: {type: list, items: {type: string}, default: [east, west]}}, steps: [{id: regions, foreach: {items: '${{ inputs.regions }}', as: region, key: '${{ region }}', max_items: 2, concurrency: 2, steps: [{id: work}]}}]}",
        &[
            succeeded("regions[east].work"),
            failed("regions[west].work"),
        ],
    );
    let run = start(&src);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.ready, ["regions[west].work"]);
    assert_eq!(run.state, run.replay());
}
#[test]
fn repeats_gate_before_destructive_work() {
    let mut directory = runbook_spec::CompileContext::default();
    directory.users.insert(
        "alice".into(),
        "usr_00000000000000000000000001".parse().unwrap(),
    );
    let src = run_document(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: test, title: Test}\nspec: {steps: [{id: gate, approval: {prompt: Roll back?, options: [{id: rollback, auto: true}], approvers: {users: [alice]}, timeout: 30m, on_timeout: {decide: rollback}}}, {id: rollback, title: Rollback, destructive: true, allow_auto_decision: true}]}",
        &[Input::Tick { at_ms: 1_800_000 }, failed("rollback")],
        directory,
    );
    let run = start(&src);
    assert_eq!(run.step("gate").status, StepStatus::Waiting);
    assert_eq!(run.step("rollback").status, StepStatus::Pending);
    assert_eq!(run.count("StepResultCopied"), 0);
    assert_eq!(run.state, run.replay());
}

#[test]
fn a_capacity_wait_is_unstarted_even_when_its_sibling_fails() {
    let mut src = run_case(
        "spec: {steps: [{id: both, fail_fast: true, parallel: [{id: a, on_failure: fail}, {id: b}]}]}",
        &[],
    );
    let b = src.step("b").id.clone().unwrap();
    src.append(
        Event::StepWaiting {
            step_run_id: b,
            reason: "function.capacity".into(),
            detail: None,
        },
        ActorRef::System,
        1,
    );
    let a = src.step("a").id.clone().unwrap();
    src.append(
        Event::StepReported {
            step_run_id: a,
            report: WorkReport {
                status: ReportStatus::Failed,
                outputs: Default::default(),
                verdict: None,
                summary: None,
                appended_logs: false,
                evidence: vec![],
                files: vec![],
                logs: vec![],
            },
        },
        ActorRef::Human {
            user_id: "usr_00000000000000000000000001".parse().unwrap(),
        },
        2,
    );
    src.settle();
    assert_eq!(src.step("b").status, StepStatus::Cancelled);
    let run = start(&src);
    assert_eq!(run.ready, ["a", "b"]);
    assert_eq!(run.count("StepResultCopied"), 0);
    assert!(run.step("b").runner.waiting_reason.is_none());
}

#[test]
fn elapsed_wait_and_false_condition_never_dispatch() {
    let src = run_case(
        "spec: {steps: [{id: skip, if: '${{ false }}'}, {id: pause, wait: {for: 5m}}, {id: bad}]}",
        &[Input::Tick { at_ms: 300000 }, failed("bad")],
    );
    let run = start(&src);
    assert_eq!(run.count("StepSkipped"), 1);
    assert_eq!(run.count("WaitStarted"), 0);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.ready, ["bad"]);
    assert_eq!(run.state, run.replay());
}

#[test]
fn loop_does_not_sleep_again_between_completed_iterations() {
    let src = run_case(
        "spec: {steps: [{id: check, loop: {max_iterations: 2, delay: 1m, until: '${{ false }}', steps: [{id: work}]}}]}",
        &[
            succeeded("check#1.work"),
            Input::Tick { at_ms: 60000 },
            failed("check#2.work"),
        ],
    );
    let run = start(&src);
    assert_eq!(run.ready, ["check#2.work"]);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.state, run.replay());
}

#[test]
fn conformance_log() {
    let src = run_case(
        include_str!("../../../conformance/spec/continuation.yaml"),
        &[succeeded("inspect"), failed("repair")],
    );
    let run = start(&src);
    let output = serde_json::json!({"source":src.events,"continued":run.events,"ready":run.ready});
    let path = std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("../../conformance/execution/continuation.json");
    if std::env::var_os("RUNBOOK_UPDATE_FIXTURES").is_some() {
        std::fs::write(
            &path,
            format!("{}\n", serde_json::to_string_pretty(&output).unwrap()),
        )
        .unwrap();
    }
    let stored: serde_json::Value = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert_eq!(stored, output);
    let events: Vec<EventEnvelope> = serde_json::from_value(stored["continued"].clone()).unwrap();
    assert_eq!(
        run.state,
        replay_stored(src.state.compiled(), &run.state.id, &events)
    );
}

#[test]
fn serial_edits_are_restored_before_fresh_work() {
    let mut src = run_case(
        "spec: {steps: [{id: pre}, {id: bad}]}",
        &[succeeded("pre"), failed("bad")],
    );
    let mut edit = src.events[6].clone();
    edit.event = Event::ExecutionMetadataUpdated {
        title: Some("Investigating".into()),
        tags: None,
        fields: Default::default(),
    };
    src.events.insert(6, edit);
    for (i, e) in src.events.iter_mut().enumerate() {
        e.seq = i as u64 + 1;
    }
    let run = start(&src);
    assert_eq!(run.state.title, "Investigating");
    assert_eq!(run.state, run.replay());
}

#[test]
fn handled_failure_does_not_select_the_restart_point() {
    let src = run_case(
        "spec: {steps: [{id: optional, on_failure: continue}, {id: bad}]}",
        &[failed("optional"), failed("bad")],
    );
    let run = start(&src);
    assert_eq!(run.step("optional").status, StepStatus::Failed);
    assert_eq!(run.ready, ["bad"]);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.state, run.replay());
}

#[test]
fn wait_all_preserves_late_success() {
    let src = run_case(
        "spec: {steps: [{id: both, parallel: [{id: bad}, {id: late}]}], finally: [{id: clean}]}",
        &[failed("bad"), succeeded("late"), succeeded("clean")],
    );
    let run = start(&src);
    assert_eq!(run.ready, ["bad"]);
    assert!(run.step("late").copied_from.is_some());
    assert!(run.step("clean").copied_from.is_none());
    assert_eq!(run.state, run.replay());
}

#[test]
fn foreach_preserves_late_success() {
    let src = run_case(
        "spec: {inputs: {regions: {type: list, items: {type: string}, default: [east, west]}}, steps: [{id: regions, foreach: {items: '${{ inputs.regions }}', as: region, key: '${{ region }}', max_items: 2, concurrency: 2, steps: [{id: work}]}}]}",
        &[
            failed("regions[east].work"),
            succeeded("regions[west].work"),
        ],
    );
    let run = start(&src);
    assert_eq!(run.ready, ["regions[east].work"]);
    assert_eq!(run.count("StepResultCopied"), 1);
    assert_eq!(run.state, run.replay());
}

#[test]
fn serial_edits_before_first_guard_and_during_wait_replay() {
    for before_first in [true, false] {
        let mut src = run_case(
            "spec: {steps: [{id: pause, wait: {for: 5m}}, {id: bad, actor: human}]}",
            &[Input::Tick { at_ms: 300000 }, failed("bad")],
        );
        let pos = if before_first {
            1
        } else {
            src.events
                .iter()
                .position(|e| matches!(e.event, Event::WaitStarted { .. }))
                .unwrap()
                + 1
        };
        let mut edit = src.events[pos - 1].clone();
        edit.event = Event::ExecutionMetadataUpdated {
            title: Some("Investigating".into()),
            tags: Some(vec!["urgent".into()]),
            fields: Default::default(),
        };
        src.events.insert(pos, edit);
        for (i, e) in src.events.iter_mut().enumerate() {
            e.seq = i as u64 + 1;
            if let Event::WaitStarted { start } = &mut e.event {
                start.base_sequence = e.seq - 1;
            }
        }
        let run = start(&src);
        assert_eq!(run.state.title, "Investigating");
        assert_eq!(run.state, run.replay());
    }
}

#[test]
fn parallel_metadata_edit_is_explained() {
    let mut src = run_case(
        "spec: {steps: [{id: both, parallel: [{id: bad}, {id: late}]}]}",
        &[failed("bad"), succeeded("late")],
    );
    let i = src
        .events
        .iter()
        .position(|e| matches!(e.event, Event::StepReported { .. }))
        .unwrap();
    let mut edit = src.events[i].clone();
    edit.event = Event::ExecutionMetadataUpdated {
        title: Some("Changed".into()),
        tags: Some(vec!["tag".into()]),
        fields: Default::default(),
    };
    src.events.insert(i, edit);
    for (i, e) in src.events.iter_mut().enumerate() {
        e.seq = i as u64 + 1;
    }
    assert_eq!(
        prepare_continuation(
            &destination(&src),
            &src.events,
            &Default::default(),
            Default::default(),
            100
        )
        .unwrap_err()
        .code(),
        "continuation.parallel_edit"
    );
}

const GATED: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: gated, title: Gated}\n\
    spec: {steps: [{id: gate, approval: {prompt: Deploy?, options: [go, stop], \
    approvers: {teams: [oncall]}}}, \
    {id: deploy, title: Deploy, actor: human}]}\n";

fn gate_vote(trace: &mut support::Trace, option: &str) {
    let vote = runbook_engine::ResolvedVote {
        at_ms: trace.state.at_ms,
        base_sequence: trace.state.sequence,
        step_run_id: trace.step("gate").id.clone().unwrap(),
        actor: ActorRef::Human {
            user_id: "usr_00000000000000000000000001".parse().unwrap(),
        },
        credential_ref: "pat_1".into(),
        option: option.into(),
        comment: None,
        eligibility: runbook_engine::VoteEligibility {
            directory_revision: 1,
            eligible: true,
            matched_recipients: vec![runbook_model::RecipientRef::Team(
                "team_00000000000000000000000001".into(),
            )],
        },
    };
    for event in runbook_engine::apply_vote(&trace.state, &vote).unwrap() {
        trace.append(event, vote.actor.clone(), trace.state.at_ms);
    }
    trace.settle();
}
#[test]
fn copied_gate_carries_no_person_authority() {
    let mut directory = runbook_spec::CompileContext::default();
    directory.teams.insert(
        "oncall".into(),
        "team_00000000000000000000000001".parse().unwrap(),
    );
    let mut src = run_document(GATED, &[], directory);
    gate_vote(&mut src, "go");
    assert!(person_approved(&src.state, src.step("deploy")));
    let a = src.step("deploy").id.clone().unwrap();
    src.append(
        Event::StepReported {
            step_run_id: a,
            report: WorkReport {
                status: ReportStatus::Failed,
                outputs: Default::default(),
                verdict: None,
                summary: None,
                appended_logs: false,
                evidence: vec![],
                files: vec![],
                logs: vec![],
            },
        },
        ActorRef::Human {
            user_id: "usr_00000000000000000000000001".parse().unwrap(),
        },
        2,
    );
    src.settle();
    let run = start(&src);
    assert!(run.step("gate").copied_from.is_some());
    assert!(!person_approved(&run.state, run.step("deploy")));
}

#[test]
#[ignore = "wall-clock comparison, run in release mode"]
fn two_thousand_copies() {
    let items = (0..100)
        .map(|i| format!("i{i}"))
        .collect::<Vec<_>>()
        .join(",");
    let mut spec =
        String::from("spec:\n  inputs: {items: {type: list, items: {type: string}, default: [");
    spec.push_str(&items);
    spec.push_str("]}}\n  steps:\n    - id: all\n      foreach:\n        items: '${{ inputs.items }}'\n        as: item\n        key: '${{ item }}'\n        max_items: 100\n        concurrency: 1\n        steps:\n          - id: batch\n            parallel:\n");
    for j in 0..20 {
        spec.push_str(&format!("              - {{id: t{j}, actor: human}}\n"));
    }
    spec.push_str("    - {id: bad, actor: human}\n");
    let mut src = run_case(&spec, &[]);
    let begin = std::time::Instant::now();
    for _ in 0..101 {
        for name in src.ready.clone() {
            src.append(
                Event::StepReported {
                    step_run_id: src.step(&name).id.clone().unwrap(),
                    report: WorkReport {
                        status: if name == "bad" {
                            ReportStatus::Failed
                        } else {
                            ReportStatus::Succeeded
                        },
                        outputs: Default::default(),
                        verdict: None,
                        summary: None,
                        appended_logs: false,
                        evidence: vec![],
                        files: vec![],
                        logs: vec![],
                    },
                },
                ActorRef::Human {
                    user_id: "usr_00000000000000000000000001".parse().unwrap(),
                },
                2,
            );
        }
        src.settle();
    }
    eprintln!("ordinary {:?}", begin.elapsed());
    let mut run = run_case("spec: {steps: [{id: dummy}]}", &[]);
    run.state = destination(&src);
    run.initial = run.state.clone();
    run.events.clear();
    let begin = std::time::Instant::now();
    let event = prepare_continuation(
        &run.state,
        &src.events,
        &Default::default(),
        Default::default(),
        100,
    )
    .unwrap();
    eprintln!("plan including replay and dry run {:?}", begin.elapsed());
    let begin = std::time::Instant::now();
    run.append(event, ActorRef::System, 100);
    run.settle();
    eprintln!("continued {:?}", begin.elapsed());
    assert_eq!(run.count("StepResultCopied"), 2000);
}

#[test]
fn routing_preserves_the_open_clock_and_does_not_sign_an_approval() {
    let mut dir = runbook_spec::CompileContext::default();
    dir.teams.insert(
        "oncall".into(),
        "team_00000000000000000000000001".parse().unwrap(),
    );
    let mut src = run_document(GATED, &[], dir);
    let gate = src.step("gate");
    let opened = gate.opened_at_ms;
    let user: runbook_model::UserId = "usr_00000000000000000000000001".parse().unwrap();
    let actor = ActorRef::Human {
        user_id: user.clone(),
    };
    let change = runbook_model::Reassignment {
        agent: false,
        step_run_id: gate.id.clone().unwrap(),
        attempt: gate.attempt,
        prior_revision: gate.revision,
        revision: src.state.sequence + 1,
        directory_revision: 1,
        by: user.clone(),
        from: vec![],
        to: runbook_model::RecipientRef::User(user),
        reason: None,
        at_ms: src.state.at_ms,
    };
    src.append(
        Event::StepReassigned {
            change: Box::new(change),
        },
        actor,
        src.state.at_ms,
    );
    assert_eq!(src.step("gate").opened_at_ms, opened);
    assert!(src.step("gate").approval.as_ref().unwrap().votes.is_empty());
    assert_eq!(src.state, src.replay());
    gate_vote(&mut src, "go");
    assert!(person_approved(&src.state, src.step("deploy")));
}

#[test]
fn draft_test_cannot_replay_an_unsafe_step_as_ready() {
    let trace = run_case("spec: {steps: [{id: danger, destructive: true}]}", &[]);
    let mut event = trace.events[0].clone();
    let Event::ExecutionStarted {
        data,
        engine_version,
    } = &mut event.event
    else {
        panic!()
    };
    *engine_version = RECOVERY_VERSION;
    data.draft_test = Some(DraftTest {
        root: trace.initial.id.clone(),
        revision: 1,
        expires_at_ms: 604800000,
        agents: vec![],
    });
    let state = apply(&trace.initial, &event).unwrap();
    let mut ready = trace.events[1].clone();
    assert_eq!(
        apply(&state, &ready).unwrap_err().code(),
        "test.write_forbidden"
    );
    let Event::StepReady {
        step_id,
        step_run_id,
        reads,
    } = ready.event
    else {
        panic!()
    };
    ready.event = Event::TestStepBlocked {
        step_id,
        step_run_id,
        reads,
        code: "test.destructive_connection".into(),
    };
    let blocked = apply(&state, &ready).unwrap();
    assert_eq!(blocked.steps[0].status, StepStatus::Failed);
    assert!(
        blocked.steps[0]
            .summary
            .as_ref()
            .unwrap()
            .contains("read-only")
    );
    assert!(apply(&apply(&trace.initial, &trace.events[0]).unwrap(), &ready).is_err());
}

#[test]
fn draft_access_includes_model_credentials_and_denies_changed_pins() {
    use runbook_model::{AgentDirectoryEntry, Delivery, RunnerLabel};
    use runbook_spec::ir::{AgentTarget, NodeKind};
    let trace = run_case("spec: {steps: [{id: inspect}]}", &[]);
    let mut kind = trace.state.node("inspect").unwrap().kind.clone();
    let entry:AgentDirectoryEntry=serde_json::from_value(serde_json::json!({
        "agent_id":"reader","name":"Reader","group_id":"rg_00000000000000000000000001","project_id":"prj_00000000000000000000000001","status":"active","version_id":"first",
        "ceiling":{"profiles":[],"max_cost_usd":1,"max_tokens":100,"timeout_s":60,
            "credentials":[{"id":"secret","name":"service","label":"write","delivery":["proxy"]}]}
    })).unwrap();
    let NodeKind::Task(task) = &mut kind else {
        panic!()
    };
    task.agent_target = Some(AgentTarget::Runner {
        agent_id: entry.agent_id.clone(),
        group_id: entry.group_id.to_string(),
        name: entry.name.clone(),
    });
    task.connections = Some(vec![]);
    let mut test = DraftTest {
        root: trace.initial.id.clone(),
        revision: 1,
        expires_at_ms: 604800000,
        agents: vec![entry.clone()],
    };
    assert_eq!(test.refusal(&kind), None);
    test.agents[0].ceiling.credentials[0]
        .delivery
        .push(Delivery::Model);
    assert!(!test.pinned(&entry));
    assert_eq!(test.refusal(&kind), Some("test.write_connection"));
    test.agents[0].ceiling.credentials[0].label = RunnerLabel::Destructive;
    assert_eq!(test.refusal(&kind), Some("test.destructive_connection"));
    test.agents.clear();
    assert_eq!(test.refusal(&kind), Some("test.connection_unverified"));
}
