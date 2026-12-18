//! Runner cost corrections (B8): `StepCostAdjusted` replaces a claim's
//! reported dollars with a later version's total, folds the same on
//! replay, and is refused by runs recorded before engine 9.
mod support;
use runbook_engine::{ClaimCost, Event, RecordedCost};
use runbook_model::{ActorRef, ClaimId, StepRunId};
use support::{Trace, run_case, run_case_at_version};

const SPEC: &str = "spec: {steps: [{id: work, title: Work}]}";

fn claim(n: u8) -> ClaimId {
    format!("clm_{n:026}").parse().unwrap()
}
fn runner() -> ActorRef {
    ActorRef::Agent {
        principal_id: "runner:rn_00000000000000000000000001".into(),
        session_id: "s1".into(),
        name: "checker".into(),
        model: None,
        service_attribution: None,
    }
}
fn id(trace: &Trace) -> StepRunId {
    trace.step("work").id.clone().unwrap()
}
fn report(trace: &mut Trace, claim_id: ClaimId, model: u64, compute: u64) {
    let step_run_id = id(trace);
    trace.append(
        Event::StepCostReported {
            step_run_id,
            claim_id: Some(claim_id),
            cost: RecordedCost {
                model_micro_usd: model,
                compute_micro_usd: compute,
                input_tokens: 7,
                ..Default::default()
            },
        },
        runner(),
        1,
    );
}
fn adjust(trace: &mut Trace, claim_id: ClaimId, version: u32, total: u64) {
    let step_run_id = id(trace);
    trace.append(
        Event::StepCostAdjusted {
            step_run_id,
            claim_id,
            reservation_id: "res-1".into(),
            version,
            total_micro_usd: total,
        },
        runner(),
        2,
    );
}
fn dollars(trace: &Trace) -> (u64, u64) {
    let cost = trace.step("work").runner.cost.unwrap();
    (cost.model_micro_usd, cost.compute_micro_usd)
}

#[test]
fn a_correction_moves_the_steps_total_to_the_claims_new_total() {
    let mut trace = run_case(SPEC, &[]);
    report(&mut trace, claim(1), 500_000, 100_000);
    report(&mut trace, claim(2), 1_000_000, 0);
    assert_eq!(dollars(&trace), (1_500_000, 100_000));

    // Claim 1 goes up to $0.90: the step's model cost absorbs the change.
    adjust(&mut trace, claim(1), 1, 900_000);
    assert_eq!(dollars(&trace), (1_800_000, 100_000));
    // Then down to $0.05, below claim 1's model part: model goes first,
    // the rest comes off compute, and the step totals claim 1 + claim 2.
    adjust(&mut trace, claim(1), 2, 50_000);
    let (model, compute) = dollars(&trace);
    assert_eq!(model + compute, 1_050_000);
    assert_eq!(
        trace.step("work").runner.claim_costs.get(&claim(1)),
        Some(&ClaimCost {
            version: 2,
            micro_usd: 50_000
        })
    );
    assert_eq!(trace.step("work").runner.cost.unwrap().input_tokens, 14);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn stale_versions_and_bad_corrections_are_refused() {
    let mut trace = run_case(SPEC, &[]);
    report(&mut trace, claim(1), 500_000, 0);
    adjust(&mut trace, claim(1), 2, 100_000);
    adjust(&mut trace, claim(1), 2, 300_000);
    adjust(&mut trace, claim(1), 1, 300_000);
    adjust(&mut trace, claim(1), 0, 300_000);
    adjust(
        &mut trace,
        claim(1),
        3,
        runbook_engine::MAX_COST_MICRO_USD + 1,
    );
    assert_eq!(
        trace.error_codes,
        [
            "cost.version_stale",
            "cost.version_stale",
            "cost.invalid_adjustment",
            "cost.invalid_adjustment"
        ]
    );
    assert_eq!(dollars(&trace), (100_000, 0));
}

#[test]
fn a_correction_first_leaves_the_late_report_only_its_tokens() {
    let mut trace = run_case(SPEC, &[]);
    adjust(&mut trace, claim(1), 1, 250_000);
    report(&mut trace, claim(1), 900_000, 100_000);
    assert_eq!(dollars(&trace), (250_000, 0));
    assert_eq!(trace.step("work").runner.cost.unwrap().input_tokens, 7);
    assert_eq!(trace.state, trace.replay());
}

#[test]
fn runs_before_engine_9_refuse_corrections() {
    let mut trace = run_case_at_version(SPEC, &[], 8);
    report(&mut trace, claim(1), 500_000, 0);
    adjust(&mut trace, claim(1), 1, 100_000);
    assert_eq!(trace.error_codes, ["cost.adjustment_unsupported"]);
    assert_eq!(dollars(&trace), (500_000, 0));
}
