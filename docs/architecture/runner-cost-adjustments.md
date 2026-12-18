# Runner cost adjustments

A runner reports each claim's cost to the core once, when the claim's slot
closes. It sends a `runner.task_cost` (or `runner.decision_cost`) event with
the model and compute totals from its ledger. Some model charges are still
provisional at that point. For example, the slot closed while a call was in
flight, so the ledger booked the call's hold. Or the provider never reported
usage for an interrupted call. The ledger replaces a provisional charge later
in one of four ways:

- **measured:** the gateway's own settlement for the call arrives;
- **estimated:** a better provisional value arrives;
- **operator:** an operator runs `runner ledger-reconcile apply`;
- **expired:** the charge has waited 30 minutes, so the runner's API process
  finalizes it unchanged.

Each replacement that changes a closed claim's total produces a cost
adjustment for the core.

## Wire format

The runner sends `POST {core}/v1/runner-installs/{install_id}/cost-adjustments`,
authenticated like the events endpoint (`Authorization: Bearer <install token>`):

```json
{
  "step_run_id": "stp_…",
  "runner_id": "runner-1",
  "claim_kind": "task",
  "claim_id": "clm_…",
  "reservation_id": "4f1c…",
  "delta_usd": "-0.300000",
  "total_usd": "0.200000",
  "version": 1
}
```

| Field | Meaning |
|---|---|
| `claim_kind` | `task` for a step claim, or `decision` for a decision lease. For a decision, `claim_id` is the lease ID. |
| `reservation_id` | The ledger reservation whose charge changed. |
| `delta_usd` | How much this change moved the claim's total. It is a signed decimal string with six places. |
| `total_usd` | The claim's corrected runner cost after this change: model plus compute, the same sum as `model_usd + compute_usd` in the original report. |
| `version` | It increases by one with each adjustment to the claim. Version 0 is the original `task_cost` or `decision_cost` report. |

## Core behavior (expected)

The core keeps the total from the highest version it has seen for each
`(runner_id, claim_id)`. It ignores a version at or below the stored one, so
delivery is idempotent and order-independent. Apply `total_usd` rather than
summing `delta_usd`, which is informational. A claim's adjustment can arrive
before its original cost report if that report is still being retried. The
core should keep the adjustment and let the report (version 0) lose to it.

Responses:

- `2xx`: accepted. The runner deletes the event.
- `409`: the core already holds this version or a later one
  (`cost.version_stale`), or will never take a correction for this step run
  (`cost.adjustment_unsupported`: an engine 8 run or a native function
  invocation). The runner deletes the event.
- `404` with `claim.not_found`, `execution.not_found` or `step.not_found`,
  or `410`: the core no longer has the claim, for example because retention
  deleted its run. The correction can never
  apply. The runner logs a warning, writes a `runner.cost_adjustment_dropped`
  audit record and deletes the event.
- Any other `404`, or `405` or `501`: the core may not implement the endpoint
  yet (an older core answers an unknown route with `404 resource.not_found`,
  which a current core also uses for a step run it no longer has). The runner
  logs a warning and keeps the event.
- Anything else, or a network error: the runner keeps the event.

The runner retries a kept event with the outbox's backoff: 30 seconds,
doubling to at most one hour. After 100 tries, about four days, it stops: it
logs a warning, writes a `runner.cost_adjustment_dropped` audit record with
reason `attempts_exhausted` and deletes the event. Events wait in
`budget_event_outbox` under kind `runner.cost_adjustment`, with ID
`cost-adjustment-<claim_id>-<version>`.

## Runner side

`slots.cost_version` holds the last version issued for a slot's claim. The
ledger increments it in the transaction that changes the charge, and it reads
the new total in that transaction. A claim whose slot is still open gets no
adjustment, because its own cost report will include the corrected charge.
