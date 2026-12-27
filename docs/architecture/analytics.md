# Organization analytics

A dedicated worker projects live runs into organization-owned PostgreSQL facts. Each
read aggregates a single snapshot of those facts. The three GET routes under
`/v1/orgs/{org}/analytics/` require an active owner or admin, an unrestricted
project list and execution read access. The same rules apply to a runner's
Costs page, which sends the runner group as a filter. These organization
reports are HTTP-only. The CLI and MCP expose no analytics commands or tools.

## From the event log to facts

Migration 0069 adds three durable tables and one disposable work queue.

| Table | Unit | Recorded values |
| --- | --- | --- |
| `analytics_run` | Execution | Tenant and runbook IDs, version, sequence, status, start kind, creation, start, completion, duration and refresh times |
| `analytics_step` | Materialized step of a finished run | Execution, step run and source step IDs, kind, status, attempt count, open and finish times, approval wait |
| `analytics_cost` | Claim or legacy report | Source key, scope and work IDs, runner and group, agent and version, model profile, report time, model and compute micro-dollars, token counts |
| `analytics_due` | Pending refresh | Execution, organization and project IDs, sequence, failure count and next due time |

Durable keys include the organization ID. Importing a project into another
organization on the same server creates independent facts even if its
execution IDs are unchanged. The project archive format is unchanged.

Migration 0069 queues every live summary. The summary trigger queues inserts
and sequence changes, including imports and writes from older replicas. A new
run is eligible immediately. Updates to an unfinished run schedule a refresh
in one minute or keep an earlier deadline. Completion makes the run eligible
immediately. No revision can shorten a retry delay.

A supervised thread polls the due-time index across all tenants every five
seconds when idle. It leases up to eight rows for one minute, reads the
pinned snapshots and replays events through the selected sequences. It never
opens historical ZIPs. A conditional upsert accepts only a higher sequence.
The same transaction replaces steps and costs and removes the queue entry
only if no newer revision has arrived. Replicas can safely overlap.

A failed refresh retries after 1 minute, 5 minutes, 30 minutes, 2 hours and
6 hours. If the last retry fails, the worker logs the execution ID and error
code and parks the run. Find parked runs with
`SELECT execution_id FROM runbook.analytics_due WHERE failures >= 6`.
The worker retries daily while the run is live. It records each storage
failure against that run and stops a batch after three consecutive outage
errors. It logs the outage once. Unattempted leases expire without a penalty.

Retention checks the execution head under lock and waits for a current
archive and no pending refresh, except that parked runs can expire. Manual
deletion attempts one final refresh under the execution lock and proceeds
even if the refresh fails. Written facts survive both kinds of deletion.
Deleting the organization removes its facts.

**Rolling upgrades from 0.4.2.** An older replica's retention job can delete
an expiring run before the backfill reaches it. Its analytics may be missing.
Pause retention on older replicas during the rollout to avoid this gap.

## Cost reconciliation

The claim actor identifies the runner. A step claim, function recovery claim
or decision lease supplies the pinned agent version. The compiled target and
selected model supply the agent and profile. A missing runner registry entry
falls back to the pinned group where available. Legacy reports without claim
IDs use their event sequence for uniqueness.

The first report fixes the date. Until it arrives a correction uses the first
adjustment time. Replay supplies the winning claim total, so subsequent
corrections replace dollars and a late report adds tokens once. The reducer
applies decreases to the whole step's model balance first. The projection
preserves each claim's total and allocates any remaining step compute balance
in stable key order. It checks both money columns and all three token counts
against each step's recorded cost before writing. The document sums those
same step balances. See [Core cost adjustments](core-cost-adjustments.md).

An after-insert trigger mirrors webhook function compute charges in the
reporting transaction, including inserts from older replicas. Retrying an
identical report leaves its time and amount unchanged. Historical charges
lack a report clock, so the migration uses the invocation start time, falling
back to the deadline if the start is missing. These charges have no execution
or runbook ID. Both paths cap the analytics copy at the engine's per-report
limit of one trillion dollars. The original invocation charge is unchanged.

## Query semantics

Each report runs in a read-only transaction with a local ten-second statement
timeout. A timeout returns HTTP 503 with `analytics.query_timeout`. A time
zone unknown to PostgreSQL returns HTTP 422.

The database converts local calendar boundaries to half-open timestamp
ranges, including the equal number of preceding calendar days for comparison.
A run uses its creation clock and a charge uses its report clock. Run and
cost aggregates are joined after grouping so multiple claims cannot multiply
a duration or a run count. A runner group, agent or model filter requires
matching cost in the same period. Runbook, status and start kind filters
exclude untied charges. Each repeated parameter is an OR list, combined with
other parameters by AND.

The series ranks keys by spend across the full window, folds the remainder
into `other` and counts distinct runs within each resulting key. A run using
two groups can count in each. The step breakdown groups iterations by source
ID within the runbook. Display names come from the current directory and
catalog when available. Facts exclude titles, tags, fields, inputs, outputs,
logs, summaries, error text and starter identities.

## Report links and delivery

The runs endpoint uses the report's membership CTE, including cost filters,
local date boundaries and step deduplication. Only a drill-down looks up
owners to count deletions. It loads titles and start times only for the
requested page. The dialog shows the total, the number deleted and any
spend without a run. Shared links include dates and the report time zone. A browser session with the same organization admin checks manages
delivery through GET and PUT on the analytics delivery endpoint.

With a Slack app installed, the analytics worker checks due organizations
using SKIP LOCKED. It advances the next check by five minutes and records
each delivery key before calling Slack. An explicit refusal reopens the
same local date and message kind after 10, 20, 40 and then 80 minutes.
A crash or an uncertain response leaves the reservation closed to avoid
duplicates. The settings dialog shows the last success and any subsequent
failure. Slack receives dates, aggregate comparisons and an Analytics link
for the period. Opening it requires the usual organization permissions.

### Offline restore

Importing an older project archive can replace history even at the same
sequence. In the import transaction, each restored live run clears its retained
fact and dependent steps and costs before the new summary queues replay.
Reports may omit that run until the worker catches up. An execution ID retained
for another project in the organization aborts the import. Other historical
runs and independent invocation costs survive. Normal worker writes still
require monotonic sequences.
