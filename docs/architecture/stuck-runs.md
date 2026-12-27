# Stuck runs

A run can stop making progress without failing. This page covers three such
cases and how the core surfaces them.

## A write whose outcome is unknown

A function's keyed write can end without the gateway knowing whether it
happened (`FunctionOutcomeUnknown`). The step then waits with
`waiting_reason: receipt.outcome_unknown` until a person resolves the
receipt (`FunctionReceiptResolved`). The engine marks the step as needing
attention (`StepState.attention`, reason `outcome_unknown`, from the event's
time). The event produces a `step.needs_attention` notification for the
runbook's owners and the step's people: approvers, assignee, claimer and
escalation targets. It goes through the usual fan-out (webhooks, email,
Slack). The mark clears when the receipt is resolved or the step ends.

## A ready step nobody claims

A step routed to an agent, a runner or an external agent (`runner.target`
set) can stay ready when no worker can take it. For example, the runner is
offline, the agent is paused, or the budget is closed. The engine counts
from when the step last became ready (`StepState.ready_since_ms`). After the
run's `unclaimed_after_ms` limit it emits `StepUnclaimed` from
`advance_time`. `next_wakeup` schedules the timer, so hosts need no new
sweep. The step is marked `unclaimed` and the same `step.needs_attention`
notification goes out. A claim clears the mark. A release or lease expiry
starts the count again. A paused run counts nothing, and human-only steps
are never flagged: they have `remind_after` and `escalate_after`.

The core records `unclaimed_after_ms` on every new run as
`runbook_core::start::DEFAULT_UNCLAIMED_AFTER_MS`, 30 minutes, unless the
host passes its own. Runs started before this change have no limit, so their
replay is unchanged.

## A trigger-started run without a timeout

A run started by a webhook trigger (`webhook:<trigger>`) or a schedule
(`schedule:<name>`) has nobody watching it. If its runbook sets no
`execution.timeout`, the core records
`ExecutionLimits.default_timeout_ms = DEFAULT_TRIGGERED_RUN_TIMEOUT_MS`
(24 hours) on its start. The reducer uses it as the run's deadline when the
spec has none. It is still clamped by any hard deadline. A run past it times
out like any other (`terminal_reason: timeout`). A runbook picks its own
bound with `execution.timeout`. A rerun does not inherit the default; its
own start decides. A `call` child inherits its parent's starter, so a
triggered parent's children get the default too.

## Where it shows

- `ExecutionView.attention_steps` lists each marked step with `path`,
  `title`, `reason`, `since_at_ms` and `step_run_id` while the run is running
  or paused. The web run header shows them under **Needs attention**.
- `step.needs_attention` is a **People** webhook event. Its data is
  `step_run_id`, `path`, `since_at_ms`, `reason` (`outcome_unknown` or
  `unclaimed`), `recipients` and `link`.

## Compatibility

`StepUnclaimed` and the new `ExecutionLimits` fields are written only on
engine 9 runs, which older binaries refuse to load. The attention mark is
derived state. It is also set by `FunctionOutcomeUnknown` on older runs, but
it changes no status and no replayed outcome.

## Inspect and pause schedules

Open **Schedules** in the project sidebar or expand **Triggers** on
a runbook. The next run is shown in your local time alongside the schedule's
time zone. History shows the latest 20 scheduled times or webhook attempts.
Retries for the same scheduled time update one entry. A later success
shows how many retries it took. Follow the run link for details. A failed
start shows a short explanation and its error code.

Project editors can pause or resume without publishing. The runbook and
schedule ID keep their setting across versions. Changing the ID creates a
different schedule. The page shows who last changed the setting and when.
Resuming starts with the next future tick, even with catch-up enabled.

When a schedule or an authenticated webhook cannot start a run, the first
occurrence of each error code alerts the owners and any known sponsor.
A successful start resets these alerts. A webhook skipped by its condition
or replayed with the same key does not count as a new start.
