# Core side of runner cost adjustments

A runner reports each claim's cost once, when the claim's slot closes
(`runner.task_cost` or `runner.decision_cost` on
`POST /v1/runner-installs/{ri}/events`). Some model charges are still
provisional then, and the runner's ledger corrects them later. The runner
side and the wire format are in `runner-cost-adjustments.md`. This
page covers what the core does with a correction.

## Endpoint

`POST /v1/runner-installs/{ri}/cost-adjustments` takes a directory token, the
same as the events endpoint. The body is the adjustment itself, with no
`kind`/`data` envelope:

```json
{
  "step_run_id": "sr_…",
  "runner_id": "rn_…",
  "claim_kind": "task",
  "claim_id": "clm_…",
  "reservation_id": "4f1c…",
  "delta_usd": "-0.300000",
  "total_usd": "0.200000",
  "version": 1
}
```

- `claim_kind` is `task` (a step claim) or `decision` (an approval's
  decision lease; `claim_id` is then the lease ID).
- `total_usd` is the claim's corrected model-plus-compute total. The core
  applies it and ignores `delta_usd` except to check its format.
- Dollar strings have at most 13 integer digits and 6 places. The core
  parses them exactly into micro-dollars, with no floating point.
- `version` starts at 1. Version 0 is the claim's original report.

The request schema is `RunnerCostAdjustmentRequest` in
`api/openapi.draft.json`.

## What the core records

The core finds the claim in the run's record:

- a `task` claim is the `StepClaimed` or `FunctionRecoveryClaimed` event with
  that claim ID;
- a `decision` claim is the `DecisionLeaseClaimed` event with that lease ID.

That event's actor must be the reporting runner (`runner:<runner_id>`), and
the runner must belong to the calling install. The core then appends
`StepCostAdjusted { step_run_id, claim_id, reservation_id, version,
total_micro_usd }` under the claim's actor.

The engine keeps each claim's dollars in `RunnerStepState.claim_costs` as
`{version, micro_usd}`, where `micro_usd` comes from the highest version
recorded:

- `StepCostReported` with a claim ID records version 0.
- `StepCostAdjusted` replaces the claim's dollars with its total. The
  difference moves the step's model cost. A decrease larger than the model
  cost takes the rest from compute. So the step's total, and the run's
  `cost`, is the sum of each claim's latest total.
- A correction can arrive before the claim's own report, for example while
  that report is still being retried. The late report then adds only its
  token counts, not its dollars, so the correction wins.
- Since engine 9, a decision cost report names its lease as the claim
  (`claim_id`), so decision leases can be corrected too.

The adjustment is idempotent per `(step_run_id, claim_id)` and does not depend
on arrival order. A version at or below the recorded one is refused. Totals
over a trillion dollars are refused, the same bound that reports have.

## Responses

| Status | Code | Meaning | Runner |
|---|---|---|---|
| 204 | | Recorded. | Deletes the event. |
| 409 | `cost.version_stale` | The core already holds this version or a later one. | Deletes the event. |
| 409 | `cost.adjustment_unsupported` | The run was recorded by an engine before 9, or the step run is a native function invocation (`inv_…`), whose cost lives on the invocation. The core will never take this correction. | Deletes the event. |
| 404 | `claim.not_found` | No such claim by this runner, or the runner is not in this install. | Keeps the event and retries. |
| 422 | `request.invalid` | Malformed body, version 0, or a bad dollar string. | Keeps the event and retries. |
| 503 | `cost.conflict` | Another write to the run won the race. | Keeps the event and retries. |

Both 409s are final, so the runner drops a correction that can never apply
instead of retrying it forever.

## Compatibility

`StepCostAdjusted` exists only from engine version 9. Older binaries refuse
to load v9 runs (`execution.unsupported_engine_version`), so they never see
the event. The reducer refuses the event on runs recorded under engine 8 or
earlier, and the core does not append it there.
