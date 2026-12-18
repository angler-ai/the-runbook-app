//! An escalated `on_expired: fail` gate past its final
//! deadline cannot be passed by a late vote, whichever reaches the run
//! first: the vote or the expiry timer.
mod support;
use runbook_engine::*;
use runbook_model::{ActorRef, ExecutionStatus, RecipientRef, StepStatus};
use support::*;

const MINUTE: i64 = 60_000;
/// The gate opens at 0: it escalates at 1m and expires at 2m.
const FINAL: i64 = 2 * MINUTE;

fn gate(on_expired: &str, version: Option<u32>) -> Trace {
    let spec = format!(
        "spec: {{steps: [{{id: gate, approval: {{prompt: Go?, options: [go], approvers: {{users: [alice]}}, timeout: 1m, escalation_timeout: 1m, escalate_to: [user:alice], on_expired: {on_expired}}}}}, {{id: after, title: After}}]}}"
    );
    let source = format!(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: test, title: Test}}\n{spec}"
    );
    let mut directory = runbook_spec::CompileContext::default();
    directory.users.insert("alice".into(), alice());
    match version {
        Some(version) => run_document_at_version(&source, directory, version),
        None => run_document(&source, &[], directory),
    }
}

fn alice() -> runbook_model::UserId {
    "usr_00000000000000000000000001".parse().unwrap()
}

fn vote(trace: &Trace, at_ms: i64) -> ResolvedVote {
    ResolvedVote {
        at_ms,
        base_sequence: trace.state.sequence,
        step_run_id: trace.step("gate").id.clone().unwrap(),
        actor: ActorRef::Human { user_id: alice() },
        credential_ref: "pat".into(),
        option: "go".into(),
        comment: None,
        eligibility: VoteEligibility {
            directory_revision: 1,
            eligible: true,
            matched_recipients: vec![RecipientRef::User(alice())],
        },
    }
}

/// Submit a vote the way the core does: admit it, fold its event at the
/// vote's time, then settle (which drains due timers before deciding).
fn submit(trace: &mut Trace, at_ms: i64) {
    let vote = vote(trace, at_ms);
    match apply_vote(&trace.state, &vote) {
        Ok(events) => {
            for event in events {
                trace.append(event, vote.actor.clone(), at_ms);
            }
        }
        Err(error) => trace.error_codes.push(error.code().into()),
    }
    tick(trace, at_ms);
}

fn tick(trace: &mut Trace, at_ms: i64) {
    for _ in 0..20 {
        let commands = advance_time(&trace.state, at_ms).unwrap();
        if commands.is_empty() {
            break;
        }
        for command in commands {
            trace.commit_command(command, at_ms);
        }
    }
    trace.settle();
}

#[test]
fn a_vote_before_the_final_deadline_decides() {
    let mut trace = gate("fail", None);
    submit(&mut trace, FINAL - 1);
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    assert_eq!(trace.step("gate").status, StepStatus::Succeeded);
    assert_eq!(trace.ready, ["after"]);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_vote_at_the_final_deadline_is_refused_before_the_timer_drains() {
    let mut trace = gate("fail", None);
    submit(&mut trace, FINAL);
    assert_eq!(*trace.error_codes, ["approval.deadline_exceeded"]);
    assert_eq!(trace.count("ApprovalVoted"), 0);
    assert_eq!(trace.count("ApprovalDecided"), 0);
    assert_eq!(trace.step("gate").status, StepStatus::Expired);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn a_vote_at_the_final_deadline_is_refused_after_the_timer_drains() {
    let mut trace = gate("fail", None);
    tick(&mut trace, FINAL);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
    submit(&mut trace, FINAL);
    assert_eq!(trace.error_codes.len(), 1);
    assert_eq!(trace.count("ApprovalVoted"), 0);
    assert_eq!(trace.step("gate").status, StepStatus::Expired);
}

#[test]
fn a_paused_expiry_still_takes_a_late_decision() {
    let mut trace = gate("pause", None);
    submit(&mut trace, FINAL);
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    assert_eq!(trace.step("gate").status, StepStatus::Succeeded);
    assert_eq!(trace.ready, ["after"]);
    assert_eq!(trace.state, trace.replay());
}

/// A version 9 log cannot carry a vote past the final deadline: the fold
/// refuses it, so the expired gate is never decided (compare version 8).
#[test]
fn a_late_vote_is_refused_by_the_fold_too() {
    let mut trace = gate("fail", None);
    tick(&mut trace, MINUTE);
    // Fold the late vote directly, as an older release's admission would.
    let late = vote(&trace, FINAL);
    trace.append(
        Event::ApprovalVoted {
            vote: Box::new(late),
        },
        ActorRef::Human { user_id: alice() },
        FINAL,
    );
    assert_eq!(*trace.error_codes, ["approval.deadline_exceeded"]);
    tick(&mut trace, FINAL);
    assert_eq!(trace.step("gate").status, StepStatus::Expired);
    assert_eq!(trace.count("ApprovalDecided"), 0);
    assert_eq!(trace.state.status, ExecutionStatus::Failed);
}

/// Runs recorded under version 8 replay as they were: there the late vote
/// folds and decides the expired gate (the race this release closes).
#[test]
fn version_8_logs_keep_their_decision() {
    let mut trace = gate("fail", Some(8));
    tick(&mut trace, MINUTE);
    let late = vote(&trace, FINAL);
    trace.append(
        Event::ApprovalVoted {
            vote: Box::new(late),
        },
        ActorRef::Human { user_id: alice() },
        FINAL,
    );
    assert!(trace.error_codes.is_empty(), "{:?}", trace.error_codes);
    tick(&mut trace, FINAL);
    assert_eq!(trace.count("ApprovalDecided"), 1);
    assert_eq!(trace.step("gate").status, StepStatus::Succeeded);
    assert_eq!(trace.state, trace.replay());
}
