# Release notes

Changes an operator should read before upgrading, newest first.

## 0.8.2

Released 2026-12-30.

Agents can run AWS commands without seeing the keys, function steps that follow
each other start sooner, agents keep working after an upgrade, and the
Kubernetes runner can run on clusters without gVisor.

### AWS

- **AWS CLI.** Agents can run `aws` commands. The sandbox image includes the
  AWS CLI, which adds about 68 MB to its first download. You can also
  [add other command-line tools](/runner/environments/#add-a-cli-to-the-sandbox-image).
- **AWS keys connection.** Choose the regions and services an agent can reach.
  The keys stay in the vault, and the gateway signs each request. Function
  steps can use the same connection. See
  [AWS keys](/runner/credentials/#use-the-aws-cli).
- A connection labelled `read` allows only known lookup actions. Your AWS policy
  is still the real limit, so use a dedicated IAM user with a narrow policy.
- S3, temporary session keys and roles aren't supported yet. AWS keys don't
  work in Anthropic's cloud sandbox. Use a self-hosted sandbox.

### Runner

- **Shorter gap between function steps.** A successful step is reported before
  its sandbox finishes closing. Runners need a capacity of 2 or more to get the
  full benefit. The Docker and Helm default is 1.
- **Agents keep working after an upgrade.** An agent on an Environment without
  a custom image uses the sandbox image of the installed release. You no longer
  need to publish it again. Custom images stay pinned.
- **Clusters without gVisor.** Set `runner.sandbox.isolation: standard` in the
  Helm chart. Code in a sandbox then shares the node's kernel, so run sandboxes
  on separate nodes. The runner refuses work if the cluster doesn't block
  sandbox network access. gVisor stays the default, and the runner never turns
  it off by itself. The runner status shows the mode. See
  [Clusters without gVisor](/runner/kubernetes/#clusters-without-gvisor).
- **Clearer blocked requests.** When the gateway blocks a sandbox request, the
  error says what blocked it and which setting to change. Saving an agent or a
  connection warns about hosts your organization doesn't allow.
- Self-hosted Anthropic sandboxes accept custom images saved by tag.

### Runbooks and runs

- **Test draft** lists the steps a test would block before you start it. Also
  available as `runbook run test-check` and the `check_runbook_draft_test` tool.
- A skill path that leaves the project folder, such as `../other/skills/x`, is
  refused when you validate, save or publish. So are absolute paths, a trailing
  slash, and any of `\ : ? # %`. `skill://` references still work. Published
  versions keep running. If one stops Git sync for a project, publish the
  runbook with a valid path.
- A run shows the same step count everywhere. A loop or group counts as one
  step.

### Web app

- **Create with agent** opens the steps to connect MCP, install the skill and
  start with a prompt.
- Pages line up better on phones, tablets and wide screens.
- Links to app pages in summaries, assistant replies and run results open
  without reloading the page.
- A settings link to a tab you can't see opens **Members**.

### Slack

- Emails and phone numbers written with backslash escapes are now redacted.
- Publishing tells people who manage Slack apps whether an app doesn't exist or
  doesn't allow the project.

### Upgrading to 0.8.2

- Apply the core and runner database migrations before the new version serves
  traffic, as usual. Back up both databases first.

### Rolling back to 0.8.1

- Leave the migrations in place. 0.8.1 starts on the newer database only with
  `RUNBOOK_ALLOW_NEWER_SCHEMA=true` (`core.allowNewerSchema: true` in Helm).
  The Docker update script sets it for you.
- Agents published on 0.8.2 use an image that 0.8.1 doesn't approve. Publish
  them again after you roll back.
- Roll back every runner process together.
- 0.8.1 refuses AWS keys connections. They work again after you upgrade.
- 0.8.1 needs gVisor on Kubernetes. Remove `runner.sandbox.isolation` first.

## 0.8.1

Released 2026-12-30.

Adds AI summaries of pages, and Slack agents that can mention the person who
asked. Summaries are off until an organization administrator turns them on.

### Slack agents

- Save the app ID and signing secret first. Then copy the saved app's
  event URL into Slack. Add the bot token after installation to enable runs.
- Set `mention_sender: true` to notify the people who asked in a channel.
  Run details link to the Slack question and the first reply.
- After costs settle for a successful, silent, read-only thread follow-up,
  cleanup removes the run, inputs, outputs, live transcript and tool records.
  Analytics keeps usage and cost totals. Mentions, direct messages, posted
  replies, failures, cancellations, approvals, human steps, decisions,
  comments, child runs, writes and calls with unknown effects keep the run.
  Follow-ups on the Anthropic Runner are always kept, because it can write
  without passing The Runbook's gateway.
  A runner archive already in progress or complete follows normal retention.
  Older runners and retries that reach 23 hours keep the run. Rolling back
  to 0.8.0 pauses queued cleanup.

### Page summaries

- **Summarize a page.** Get a short summary of a run, a runbook, a project,
  Home or Analytics. A model writes it from what you can see on the page.
  Each summary is private to the person who asked.
- **Off until you turn it on.** An administrator enables summaries under
  **Organization settings → Assistant** and picks a model profile. The
  assistant can stay off. We recommend Claude Haiku 5.5 at low effort.
- **Same spending limits.** Summaries count toward the assistant's limits. A
  saved summary costs nothing to open again. **Analytics** shows summary cost
  on its own line and includes it in the total.
- **CLI, MCP and API.** Use `runbook summary`, the `summarize` tool or
  `POST /v1/orgs/{org}/summaries`. See
  [Page summaries](/agents/assistant/#page-summaries).
- When a spending limit stops an assistant reply or a summary, the API error
  names the limit in `budget`.

### Upgrading to 0.8.1

- Apply the core and runner database migrations before the new version serves
  traffic, as usual. Back up both databases first.

### Rolling back to 0.8.0

- Remove `mention_sender: true`, `message.user_name` and `message.link` from
  runbooks and publish them first. 0.8.0 cannot open runs that use them.
- Leave the migrations in place. 0.8.0 runs with them. Saved summaries stay
  unused in the database.
- 0.8.0 counts past summary cost as model cost. Totals stay the same.
- Saving assistant settings on 0.8.0 turns summaries off. Turn them on again
  after you upgrade.

## 0.8.0

Released 2026-12-29.

Adds an assistant to the web app and shows runbook graphs in chat apps that
support MCP Apps. The assistant is off until an organization administrator
turns it on.

### Assistant

- **Ask and act.** Open **Assistant** from the top bar, or ask from Home.
  It answers questions about runbooks and runs, finds out why a run failed,
  and drafts changes to runbooks, functions, skills and agents. Choose the
  item to work on in the message box. An item's page selects it for you.
- **Your permissions.** The assistant reads and changes only what you can.
  Every change waits on a card that shows the exact edit until you choose
  **Confirm**. It cannot decide an approval. The approval card asks you.
- **Private conversations.** Only you can read yours. They expire after 90
  days without activity, and you can delete them at any time.
- **Spending limits.** The defaults are $20 a day and $200 a month for the
  organization and $5 a day for each person. **Analytics** shows assistant
  cost separately.
- **CLI, MCP and API.** Manage settings, usage and your own conversations
  with `runbook org assistant`. See [In-app assistant](/agents/assistant/).

### Runbook graphs in chat apps

- Reading, checking, comparing or saving a runbook through MCP can show its
  graph with added, changed and removed steps. Apps without MCP Apps support
  get the same text as before.

### Agents and functions

- If the sandbox controller restarts while a step is starting, the runner
  retries for up to a minute. Before, the step failed with
  `sandbox_unavailable`.

### Upgrading to 0.8.0

- Apply the core and runner database migrations before the new version
  serves traffic, as usual. Back up both databases first.
- GKE users must apply the updated Terraform module. The runner API now
  calls the gateway and vault for the assistant, and the network policies
  must allow it. Helm users get the same change with the chart.
- To turn the assistant on, create a model profile shared with every
  project, then open **Organization settings → Assistant**. We recommend
  Claude Opus 5.6 at low effort.
- As after any upgrade, check that native agents still start. Publish a new
  version of an agent that reports `environment_image_not_approved`.

### Rolling the runner back to 0.7.3

- Leave migrations 0062 through 0068 in place. The 0.7.3 migration check
  accepts them. Automatic sandbox start retries require both the 0.8.0
  controller and runner API.
- Turn off the assistant and let current calls finish before you roll back.
  Run this check on the runner database and wait for zero reserved calls.
  Keep the 0.8.0 runner API running while you wait. It recovers abandoned
  reservations after 12 minutes. The 0.7.3 runner leaves them reserved,
  which can block other work under organization and group budgets.

  ```sql
  SELECT count(*) FROM assistant_calls c
  JOIN ledger_reservations r ON r.id = c.reservation_id
  WHERE r.status = 'reserved';
  ```

- The 0.7.3 budget overview omits assistant limits. Owners and administrators
  may see budget notices labeled with opaque IDs for organization and
  per-person assistant limits until the current budget period ends.

## 0.7.3

Released 2026-12-29.

- **Slack replies.** Agents can send headings, tables and charts in a
  thread. A robot reaction on the thread's main message shows that the
  agent picked up the question.
- **Run links.** Admins can enable Slack Work Object previews for run
  links. See [optional run cards](/agents/slack/#optional-run-cards).
- **Follow-ups.** Publishing a new version keeps open threads and queued
  questions on the same runbook if its trigger still allows follow-ups.
- **Runner.** Claude Sonnet 5.6 supports adaptive thinking, effort and
  progress updates. The runner retries failed schema enforcement.

### Upgrading to 0.7.3

- There is no schema change. Upgrade when no Slack answers are being
  posted. While 0.7.2 and 0.7.3 run side by side, or after a rollback, a
  long answer in progress can repeat or lose text.
- As after any upgrade, check that native agents still start. Publish a new
  version of an agent that reports `environment_image_not_approved`.
- Run link previews are optional and need extra Slack permissions.

## 0.7.2

Released 2026-12-29.

Replaces 0.7.1, which was tagged but never published: its images failed to
upload.

Keeps agents running when a sandbox drops its connection, starts agents
faster and shows every run of a function. If you run agents on 0.7.0,
upgrade soon. GKE users must also apply the updated Terraform module.

### Fixes to read first

- **Gateway.** A sandbox that drops its connection while the gateway checks
  a host no longer stops the gateway. Before, one dropped connection failed
  every agent step running at that moment with `redaction_failed`.
- **GKE on 0.7.0.** The Terraform module's admission policy refused agent
  sandboxes because it omitted the new secrets volume. Update and apply
  the module.

### Faster agents

- Native agents can answer without waiting for a sandbox. Workspace tools
  start one on demand. Setup scripts, large input files and keyed writes
  still need one up front. Sandbox failures now explain cluster refusals,
  capacity shortages, image pull problems and timeouts.
- For faster starts when nodes are full, set Terraform `spare_sandboxes`
  or Helm `runner.sandbox.spareSlots`. Both default to zero. Each idle
  slot reserves 500m CPU, 2 GiB memory and 1 GiB ephemeral storage and
  can increase your bill.

### Functions, runs and metrics

- **Function runs.** Open a project function to compare runs, failure
  rates, median and slowest durations and exit codes by version. Filter the
  history by time, status, version or runbook and open an attempt for its
  input, output and logs. The CLI and MCP expose the same history subject to
  your permissions. Old runs and runners that omit the exit code show
  **Not recorded**.
- **Metrics → Last 24 hours** plots individual values at their recorded
  times. The newest 500 values per metric fit in one chart. Use
  `--bucket run` in the CLI or `bucket: run` in MCP and the API.
- The run page distinguishes skipped steps from work that is still pending.
  Skipped steps no longer count toward progress. Checklist includes nested
  parallel steps, and steps a failed or cancelled run never reached say
  **Not run**. Reports, the CLI and MCP use the same rule. The API lists
  steps without a step-run ID in `unstarted_steps` in runbook order.

### Setup and publishing

- Publish review identifies the step and missing connection. Slack trigger
  errors distinguish disabled apps and disabled follow-ups while keeping
  inaccessible apps private.
- Private draft runs reopen even when the saved agent settings include
  decimal cost limits. The Runs tab shows an empty history until a public
  run starts. Draft tests now identify write-labelled agent hosts before
  starting.
- **Test connection** can now use a reviewed GET or HEAD probe even if
  the connection allows only writes during runs. For example, a Slack
  connection can test `/api/auth.test` without granting agents access to
  it. If no read probe is available, the runner explains how to add one.
  For generic secrets without request rules, `{}` in the path or query
  sends the encoded value. Without a marker, the probe checks reachability
  only.
- When creating a service token, choose a published runbook and one of its
  webhook triggers. The service token table shows each token’s restriction.
- Signed-in organization admins can list Slack apps with
  `runbook org slack-app list` or MCP `list_slack_apps`. Create, edit, test
  and delete apps in the browser. Personal tokens can no longer make those
  changes. The empty Slack apps page links to the setup guide.
- `runbook list` and MCP `list_runbooks` hide archived rows by default.
  Use `--include-archived` or `include_archived: true` to include them.
  The HTTP catalog still includes archived runbooks.

### Upgrading to 0.7.2

- Migration 0091 adds indexes and nullable function metadata. It indexes
  every stored run and new runs wait while it does. Expect about a second
  per 100,000 runs, longer if inputs are large. Run data keeps its existing
  retention and access rules.
- JUnit reports now count steps a run never reached as skipped.
- Release builds use native ARM64 and AMD64 Linux runners. The published
  multi-platform image tags stay the same.

## 0.7.0

Released 2026-12-28.

Answer questions in Slack, chart results across runs and give sponsored
agents permission to handle everyday work. Read the
[upgrade steps](#upgrading-to-070) before enabling the new formats.

### Slack agents

- **Connect a Slack app.** Organization admins can add apps in
  **Organization settings → Slack apps** and choose which projects can
  use them. Existing server-wide Slack notifications and approvals keep
  their settings. The audit log records who changed each app.
- **Answer questions in a thread.** Choose **New runbook → From a template
  → Slack agent** to route questions to read-only project agents. The
  template records triage and verification as metrics. You can also add
  a Slack trigger in the builder or under `spec.triggers.slack`.
- **Follow-ups** start off. When enabled, a thread can start up to 60
  follow-up runs per day. A batch of messages counts as one run. Mentions
  and direct messages get a notice after ten minutes waiting behind a run.
  An unmentioned follow-up with an empty answer stays silent.
- Archiving a runbook releases its Slack routes. Restoring it checks that
  those routes are still available.

### Run metrics

- Choose **Track as metric** in the builder or set `metric: true` on a step
  output and publish a new version. Only subsequent runs of marked
  versions contribute values.
- Open **Metrics** on the runbook to chart results by day or month, inspect
  the contributing runs and export CSV. Run permissions apply. Marked
  values remain available after run details expire. The CLI provides
  `runbook metrics summary` and `runbook metrics values`. MCP provides
  `get_runbook_metrics`.

### Agents, CLI and MCP

- **Everyday actions for agents** start off. An organization owner with
  fresh MFA can allow sponsored agents to comment, reassign non-approval
  steps, test drafts without functions and create projects and teams.
  Sponsor permissions and token limits apply. Check the effective setting
  with `runbook org agent-actions` or `get_agent_actions`.
- **CLI and MCP** now cover run continuation, comments, reassignment,
  late results, draft tests, organization analytics, Slack apps, schedules,
  Git reviews, function receipts and more runner settings. OAuth and agent
  tokens see a smaller catalog. A personal login also shows tools for
  people. Browser approvals, vault key changes, trigger security changes,
  Git detachment and secret issuance stay with people.

### Runners and paging

- **Connection limits.** Native agents can use up to 200 managed requests
  and 32 MiB of responses per step.
- **PagerDuty** is available in **Add connection** on native runners.
  In **Webhooks → Page on failed runs**, review the function, choose
  runbooks, tags and severity, and confirm the webhook. Turning paging off
  leaves the function in the library. **Functions → From template** also
  offers trigger, resolve and failed-run drafts.

### Upgrading to 0.7.0

1. **Plan the rollout.** No downtime is expected. The core and runner
   migrations add only new tables and their indexes. Back up both databases.
   On busy installations, roll out the idle notification queue fix to every
   replica before migrating. A lock timeout reports the blocking relation,
   application name and transaction age.
2. **Prepare GKE.** Install Python 3.8+ and `gke-gcloud-auth-plugin` where
   Terraform runs. Configure Application Default Credentials. Terraform
   prints a log command if a migration fails. Set
   `alert_notification_channels` to enable app and runner outage alerts.
3. **Upgrade the core.** Apply migrations 0086 through 0090 for Slack apps,
   messages, replies, metrics and `agent_everyday_actions`. Keep
   `RUNBOOK_ENABLE_V07_FORMATS` off until every server runs 0.7.0 and
   you no longer need to roll back to 0.6.0. Then set
   `RUNBOOK_ENABLE_V07_FORMATS=1` on every server: in `.env` with Docker
   Compose, `core.enableV07Formats: true` with Helm or
   `enable_v07_formats = true` in the GKE module. The 0.6.0 switch has the
   same settings with `06`. Earlier versions of these files did not pass
   either switch to the server. The builder checks
   `capabilities.v07_formats` in `/v1/meta`. Version 0.6.0 cannot read
   versions with Slack triggers or metrics. Once an agent reassigns a
   step, 0.6.0 cannot load that run, even if you turn everyday actions off.
4. **Upgrade the runner.** Apply migration 0061 and upgrade the API,
   workers, gateway and vault before raising limits or creating PagerDuty
   bindings. Older runners reject the PagerDuty request policy. Older
   workers and gateways cannot start versions with custom limits against
   the upgraded API. Before rolling back, clear those fields and restore
   policies to at most 32 requests.
5. **Configure Slack.** Set `RUNBOOK_WEBHOOK_SECRET_KEY` to seal each bot
   token and signing secret. Save the credentials before verifying callback
   URLs. For existing apps, add settings individually to keep other features.
   Review contact redaction and add `users:read.email` for approval decisions.
6. **Refresh MCP tool lists** after upgrading and after changing everyday
   actions. Review grants for destructive operations, including invitations
   and membership changes.

## 0.6.0

Released 2026-12-27.

Recover failed runs without starting over, test drafts before publishing,
review agent changes to runner settings, and see who changed what across the
organization. It has core, sign-in and runner migrations. Read
[Before you upgrade](#before-you-upgrade) first.

Five features stay off until you set `RUNBOOK_ENABLE_V06_FORMATS=1`:
continuing a failed run, reassigning steps, changing comments, testing drafts
and highlighting an approval option. Version 0.5.2 cannot read what they
write, so leave the setting off while you might still roll back.

### Runs

- **Continue a failed run.** Start a new run that keeps the completed results
  of a failed one. Review copied results, approvals, earlier continuations and
  writes that could repeat before you continue. Needs the new setting.
- **Edit inputs and rerun.** Review inputs before starting a new run. Enter
  credentials again. The original run and its initial fields stay unchanged.
- **Comments.** Discuss a run or a step, and mention people who can read the
  project. Needs the new setting.
- **Reassign steps.** Project editors, and people who can act on an open step,
  can reassign it from the run. Admins can also reassign a member's open steps
  together in **Organization → Members**. Release active claims first. Needs
  the new setting.
- **Supply a timed-out result.** Project admins can record verified outputs
  with a reason. The timeout stays in the record and the run stays closed.
- **Resolve uncertain writes from a run.** Open the step under **Needs
  attention** and record the provider's verified outcome on its receipt.
- **Find runs.** Runs adds URL filters for person, trigger, UTC dates and text.

### Authoring

- **Test draft.** Editors can test a draft before publishing. Tests block
  steps requiring write access, have no report downloads and expire after 7
  days. **Test again** uses the current draft. Needs the new setting.
- **Review and restore.** Review draft changes before publishing. Versions
  records publisher and time for new publications. Restore an older version as
  a draft without changing running executions.
- **Publication reviews.** Home and My tasks list the reviews you can decide.
  Withdraw open proposals from the browser session that submitted them.
- **Archive and duplicate.** Archive stops new starts, schedules and incoming
  webhooks while existing runs continue. Restore skips missed ticks and keeps
  manual pauses. Duplicate creates a draft without schedules or webhooks.
- **Schedules.** Open Schedules in the project sidebar to see next runs and
  the last 20 scheduled times. Retries update the same entry. Editors can
  pause and resume a schedule across publications. Missed runs stay skipped.
- **Approvals.** Highlight one approval option with `primary: true` on the web
  and Slack. Needs the new setting. After use, 0.5.2 cannot read affected
  versions, even if you remove the key in a later version.
- **Editor and project tools.** Save in Graph with Cmd+S or Ctrl+S. Step
  renames update expression references. Manage typed project variables in
  settings, compare skill files and filter memory by scope across pages.
  Search and the command palette include project pages.

### Notifications

- Failed-run email now includes the starter, runbook owners and organization
  owners. Automated starts use the human sponsor when recorded and the runbook
  owners, with organization owners as fallback. Failure messages link to the
  failed step when identifiable and explain the error code.
- A failed webhook or schedule start appears in trigger history. Each failure
  code alerts once until the next successful start.
- In Project settings, choose Slack events and send a test message to the
  saved destination.

### Organization and reporting

- **Members.** In **Organization → Members**, choose **Manage** to change a
  role, review remaining work, remove team and project memberships or prepare
  a successor draft. Only owners can change owners. Keep at least one active
  owner. Deactivation revokes personal credentials, sessions and outstanding
  invitations. Already signed work can continue until lease expiry.
- **Audit log.** Organization admins can filter by person, action, project and
  UTC day, inspect details and export up to 10,000 rows or 5 MiB of CSV.
  Existing audit records are imported in batches after the upgrade. Check the
  last import time for auth and runner sources. Entries older than 400 days
  are removed.
- **Analytics.** Rows and chart bars open the matching runs. A totals row and
  previous-period changes show how activity and spend changed.
- **Cost reports.** Organization admins can schedule Slack cost reports and
  set daily spend alerts. Configure the server Slack app and select a channel
  to enable them.
- **Function limits.** Set project limits in Project settings and the
  installation ceiling with `runbook-server function-limit`. Existing
  untracked claims finish without counting toward a new limit. See the
  function storage guide.
- **Metrics.** Core can expose Prometheus metrics on a separate private
  socket. Leave `RUNBOOK_METRICS_LISTEN` unset to disable it. Helm requires
  both collector selectors when enabling `core.metrics`.
- **Project restore.** Restoring a project now rebuilds analytics for the
  imported live runs even when retained history had a higher or equal
  sequence. Allow time for replay before checking reports.
- **Guarded claim release.** In the CLI, pass
  `--expected-claim <claim_id>:<generation>` with `--reason`. The web app sends
  the observed reference. After a conflict, inspect the current holder again.
  Older API clients can omit the reference, and 0.5.2 servers ignore it. MCP
  only releases its own claims.

### Runners

- **Reviewed changes.** Agents can propose runner configuration changes, and
  administrators approve or reject them in **Proposals**. See
  [Changes to agent permissions](#changes-to-agent-permissions).
- **Transcripts.** Turns are grouped and tool results folded, with a raw view
  and a return link. New native tool results include elapsed time.
- **Agent versions.** Restore agent configurations from Versions. Reload after
  a conflicting save.
- **Blocked access.** Check it in agent Activity, where repeats count toward
  one entry per 15 minutes. Runner diagnostics shows doctor findings. Removal
  confirmations show current dependencies.
- **Runner audit.** It opens newest first with filters, details and separate
  chain verification.
- **Notices.** Subscribe to release denials, binding mismatches and secrets in
  responses in each affected project. Repeats share a 15-minute window. Review
  email preferences and Slack destinations for budget, OAuth expiry and
  offline runner notices. Active notices appear in My tasks. Organization
  budgets skip Slack.
- **Environments.** Restarting a Docker runner with a digest-pinned sandbox
  image no longer adds Environment versions.

### Before you upgrade

Upgrade every server and worker before relying on the new features. During a
rolling upgrade, older workers can still start archived runbooks and ignore
schedule pauses, function limits, session cutoffs, Slack deduplication and
delivery-time access checks. Older gateways do not supply the concurrent model
cost bound.

1. Schedule a maintenance window outside backups and long transactions. Writes pause while indexes build, and large databases take longer. Allow 30 minutes for the runner migration Job, including concurrent audit indexes. Use `--timeout 35m` or longer with Helm and extend any shorter deployment or CI deadline. If migration 0052 exhausts its lock retries, let the blocking transaction finish and rerun the migration.
2. Apply the auth migrations and upgrade sign-in. Keep `RUNBOOK_ENABLE_V06_FORMATS` unset. Run `runbook-server migrate` and upgrade every core replica and worker. Pause agent clients and runner configuration writes, then wait at least 90 seconds after the last assertion was issued (60 seconds of validity plus 30 seconds of clock tolerance).
3. Apply runner migrations 0052 through 0060. Upgrade all runner API replicas, then the vault, gateways and remaining workers. Keep writes and proposal decisions paused throughout. Credential review needs the new vault endpoints. Check that Runner settings shows an online installation at 0.6.0 or later before resuming. Set `RUNBOOK_ENABLE_V06_FORMATS=1` only after every reader is upgraded and older workers have drained.

Organization owners and admins can read the saved preference at `GET /v1/orgs/{org}/runner/config-policy`. It defaults to `propose`. PUT requires an unscoped browser session, fresh MFA, CSRF proof and the current ETag in `If-Match`. Saving a preference records an audit revision. In Runner settings → Policy, choose whether agents always ask, apply only changes that cannot widen access, or apply eligible changes automatically. Creates and full agent edits always need review. In Proposals, a target administrator can read the full change in the browser and approve or reject it. The proposing credential or its sponsor can withdraw it. Existing human CLI access is unchanged.

#### Before rolling back

Ordinary starts and edited reruns keep engine version 9, which 0.5.2 can
resume. A continuation, a draft test or its descendants, and a run after its
first reassignment use version 10, which it cannot. This applies even when a
continuation copies no results. A comment change, reassignment or continuation
also needs portable v3 and daily v2 archive readers. Other exports keep their
previous formats, and draft tests stay out of archives.

Turning the setting off prevents new use only. Keep compatible workers until
version 10 runs finish and tests expire, and keep a compatible archive reader
and writer while affected records remain.

Remove function limits first, because 0.5.2 keeps the deadline running while a
function step waits. Keep suspended users inactive, because it does not check
session cutoffs. Saved pauses and Slack settings stay stored but stop being
enforced.

1. Unset `RUNBOOK_ENABLE_V06_FORMATS` and restart core with that setting. In Runner settings, open Policy and choose **Review every change**. Verify `propose` with `runbook runner config-policy get`. This still allows submissions. Stop agent clients and block their access to core during maintenance.
2. Run `runbook runner proposal list` as an organization admin and as an admin of each affected project. In Proposals, reject open changes or have the submitter withdraw them. For pending confirmations, check the provider before choosing Retry or Close without retrying. Closing cannot undo an external change.
3. Stop incoming core traffic, including MCP, and drain in-flight requests. Wait at least 90 seconds after the last assertion. With the runner API still running, check the runner database directly because the proposal list is scoped and limited to 1,000 rows. All three counts must be zero. If any remain, restore access for administrators only, resolve the outstanding work or restore directory sync, then drain and check again.

```sql
SELECT (SELECT count(*) FROM proposals WHERE status='open' AND expires_at > now()) AS open_proposals,
       (SELECT count(*) FROM pending_approvals) AS unconfirmed,
       (SELECT count(*) FROM config_sync WHERE delivered_at IS NULL) AS unsent;
```

4. Keep traffic blocked while restoring the previous runner processes, then core and sign-in. Retain migrations, receipts and audit rows. Use `RUNBOOK_ALLOW_NEWER_SCHEMA=true` for the older core against the newer schema. After a core rollback, function webhooks with connections may report stale bindings until a heartbeat omits comparison data. Confirm the installation is online before reopening access. Keep agents paused if you depend on 0.6.0 review controls.

#### Changes to agent permissions

Agent credentials can no longer archive agents or delete runner resources on upgraded installations. Ask a person to check dependencies in Runner settings. Secret entry, credential tests and OAuth consent require a person. Live environment digest resolution needs a person because a network fetch can activate another image version. Supply a digest-pinned image in a proposal. Removing vault links, credentials and environments requires a person because live references and remote cleanup cannot be checked atomically.

Agent revocations always need browser approval, including local credentials. Disconnect active managed OAuth first. After a failed or uncertain call, check the provider and choose **Retry** or **Close without retrying** in Proposals. Closing does not undo a change the provider may have made. The runner never automatically repeats the external call. Finish pending approvals before rollback. Credential creation, remote metadata, group assignment, registry changes and Anthropic vault creation, linking and sharing require review.

Check delegation with `runbook runner config-policy get`. An agent can withdraw its own reviewed change. The CLI and MCP can update credential request policy without replacing sibling settings. Changing the binding requires a new seal. Function publication recognizes proven subsets of reviewed bindings. Old or incomparable descriptors retain the exact pin check.

Agent credentials still cannot discover live MCP tools. A refusal now returns `403 auth.browser_session_required` and an absolute link to Connections. Discover tools there before asking for a pin.

Core and runner maintenance clear configuration response payloads after 30 days. Replay identifiers and request hashes remain so a late retry cannot repeat a change. The runner deletes delivered sync entries after one day. It retains undelivered entries until successful delivery. Private proposal details, decisions and group review records follow the existing proposal history, which has no automatic deletion.

## 0.5.2

Released 2026-12-26.

A new look for the web app, clearer runner pages, and a fix for run inputs
shown in summaries. It has no core or runner migrations.

- **Secret-named inputs in summaries.** The short input summaries on Home,
  Inbox, Search and the run breadcrumb now hide values whose name looks
  like a credential. Earlier versions could show them to people who can read the
  run.
- **New look.** Every page shares one layout, with grouped navigation,
  framed sections and matching light and dark themes. On phones, tables
  become stacked rows with their labels.
- **Runner pages.** The runner menu is grouped into **This runner**,
  **Resources** and **Shared settings**. Agent, connection and environment
  pages use their own name as the title. Links and permissions are
  unchanged.
- **Policy.** Limits for all runners are separate from settings for the
  open runner. **Save limits**, **Save runner budgets** and **Save agent
  access** each save only their own section.
- **Runner access.** In **Organization settings → Runners**, turning off
  **Available to all projects** keeps every current project selected. Clear
  the projects that should lose access.
- **Home.** Shows runs, success rate and, for people who can read
  analytics, model spend for the last 7 days.
- **Function receipts.** An operation that is still waiting for its
  outputs no longer appears as succeeded.

As in 0.5.1, Environments that follow the installation image move to the
new sandbox image when the runner starts. Published agent versions keep
their original image, so keep its digest approved until you publish them
again.

To roll back to 0.5.1, deploy the 0.5.1 images. No migration setting is
needed. Environments that moved to the 0.5.2 sandbox image stay on it, so
keep that digest approved after a rollback.

## 0.5.1

Released 2026-12-25.

Fixes across runs, analytics, functions and runner environments. It adds
core migration 0070. The runner has no migrations.

- **Analytics.** Runs that cost $0 now count toward the runner groups,
  agents and models they used. People-only runs show **No runner**.
  Spending and cost per paying run stay the same. Core migration 0070
  lets the analytics worker rebuild older reports in batches while run
  detail is still available. Archived detail is not restored.
- **Operation keys.** A function that reuses a key for different work
  fails immediately with `receipt.fingerprint_conflict`. The step summary
  and log explain how to proceed. An expired result or an unknown prior
  outcome also stops a new claimant. Check the original operation before
  retrying. A matching request still waits for an active owner.
- **Sandbox images.** On startup the runner creates a new version of each
  Environment that follows the installation image and has an outdated
  digest. Custom images stay pinned. **Update to latest** and the cluster
  approval warning now also appear for installation images. Existing
  agent versions and in-flight steps keep their original pins. Keep the
  old digest available and approved until those steps finish and you
  have published new agent versions using the updated Environment.
  A new sandbox using a withdrawn digest still fails the approval check.
- **Rerun asks first.** **Rerun** opens a dialog that shows the original
  inputs. If a newer version is published you can choose it or the
  original one, and the newer one is selected. Input values whose name
  looks like a credential are masked.
- **Release someone else's claim.** A project admin can release a step or
  approval another person is holding. The reason is required and
  recorded.
- **Typed work is kept.** Report notes and approval comments survive a
  switch between Steps, Graph and Document. They are held in memory for
  that run, person and claim, and are gone after a page reload.
- **Runs.** A failed run shows its reason at the top. Evidence works on a
  phone, and uploaded files can be downloaded from **Steps**. Links from
  the Inbox and Home open the step that needs attention. Approval choices
  no longer suggest one answer over another.
- **Links to the wrong project** now show that the project is missing or
  out of reach instead of opening another project.
- **Confirmation and unsaved work.** Removing a project member and changing
  organization settings that affect other people ask for confirmation.
  Runner forms, including Environments, warn before you leave with
  unsaved changes.
- **Accessibility.** The names screen readers and voice control use for the
  project, account and tag buttons now match the text on them, and problem
  paths in the builder are easier to read.

To roll back to 0.5.0, leave migration 0070 in place and set
`RUNBOOK_ALLOW_NEWER_SCHEMA=true`. The update script sets it during rollback.
The runner needs no database migration. Environments that moved to the
0.5.1 sandbox image stay on it, so keep that digest approved after a
rollback.

## 0.5.0

Released 2026-12-25.

Reports on runs and spending. It adds core migration 0069. The runner has
no migrations and no other changes.

- **Analytics.** Organization owners and admins have a new page at
  **Organization settings → Analytics**. It covers every project: run
  counts, success rates, durations, spending and the steps that fail or
  wait most. Compare a period with the one before it, filter by project,
  runbook, runner group, agent, model, status and start kind, and export
  any table to CSV.
- **Costs for each runner.** **Monitoring → Costs** on a runner shows that
  runner group's spend by day or month, and by runbook, agent or model.
- **Reports outlive run detail.** The numbers are stored separately, so
  retention no longer removes them. After the upgrade a background worker
  adds every run that still has live detail. Runs that were already
  archived may be missing.
- **Compute costs need a rate.** Compute shows as zero until you set the
  runner group's compute rate. Model costs need no setup.
- The API adds `summary`, `series` and `breakdown` under
  `/v1/orgs/{org}/analytics/`. See
  [Analytics and runner costs](https://docs.therunbook.app/operating/analytics/).
- **Run updates pause during the migration.** Migration 0069 holds back
  starts and step reports while it lists existing runs, roughly 3 to 6
  seconds for each 150,000 live runs. Reads continue.
- **During a rolling upgrade**, retention on a replica still running 0.4.2
  can delete an expiring run before analytics has read it. Pause retention
  on the older replicas if you need those runs in the reports.
- A rollback to 0.4.2 has no extra steps. The new tables stay unused, and
  the reports catch up after you upgrade again, except for runs that
  retention removed in between.

## 0.4.2

Released 2026-12-23.

Git sync tokens can be created again, and can be set to never expire. It
adds no migrations.

- Organization owners and admins can create a Git sync token from the web
  app. Before, every expiry the form offered was longer than a browser
  sign-in lasts, and the server refused it with "You do not have
  permission". Git sync tokens can now outlive the sign-in that created
  them. Personal tokens still cannot.
- Choose **Never expires**, or pass `--never-expires` to `runbook token
  create --kind git-sync`, to keep a Git sync token valid until it is
  revoked. The default is still 180 days.
- When the server refuses a token for its scopes or lifetime, or wants a
  second-factor check, organization settings now say so.
- **Before a rollback to 0.4.1 or older**, switch CI to a Git sync token
  with an expiry date. Older servers cannot validate one without it.

## 0.4.1

Released 2026-12-18.

A fix for 0.4.0, in the runner only. It adds no migrations, and a
rollback to 0.4.0 has no extra steps.

- Functions with an integer input or output field run again. In 0.4.0 they
  failed before starting, with "The function's input or output schema could
  not be compiled." 0.4.0 began reading 64-bit integers exactly, and that
  also changed the 64-bit bounds every integer field's schema carries into
  a form the schema checker refused. Functions without integer fields were
  not affected.

## 0.4.0

Released 2026-12-18.

### Before you upgrade

- Upgrade the core and every runner process together. Core migration 0068
  and runner migrations 0048 to 0051 run first.
- Set `RUNBOOK_WEBHOOK_SECRET_KEY` on the core if it isn't set already.
  Signing secrets for webhook triggers are sealed with it, as outgoing
  webhooks are.
- Runner drain now defaults to 60 seconds, and runner pods get 150 seconds
  to stop. See *Runner restarts drain instead of failing running steps*.
- A rollback to 0.3.2 has extra steps: runs started on 0.4.0 (engine
  version 9) can't be loaded, runbooks that use `??` must be republished
  without it, and pending runner cost adjustments must be deleted. See
  *Rolling back* at the end of this section.

### Runner restarts and sandboxes

- **Runner restarts drain instead of failing running steps.** On SIGTERM the
  worker stops claiming and lets running steps finish for
  `RUNNER_DRAIN_GRACE_SECONDS` (default 60, at most 3600). Steps still
  running after that are released back to the queue with a
  `runner.shutdown` step log and run again on the next runner. A release
  doesn't use the step's retry budget. The sandbox controller and gateway
  keep serving until their sandboxes and listeners finish, then tear down
  what is left. Set the grace with Helm `runner.drainGraceSeconds` or
  Terraform `runner_drain_grace_seconds`. The worker, sandbox-ctl and
  gateway pods get `terminationGracePeriodSeconds` of the grace plus 90
  seconds, and the sandbox-ctl and gateway Services publish not-ready
  addresses so a draining pod stays reachable. The single-replica runner
  Deployments keep `Recreate`, so no step is claimed until the old pods
  stop. A function step must be claimed and get its sandbox within 5
  minutes of becoming ready, on top of its `timeout`, so keep the grace
  plus 90 seconds well under that. During an upgrade, old runner pods can
  serve their running steps for up to the grace plus 90 seconds (150
  seconds by default) against the upgraded runner API, vault and core. Set
  the grace to 0 to release running steps at once. On Compose,
  `RUNNER_STOP_GRACE_PERIOD` (default `150s`) sets `stop_grace_period` for
  the same three services; keep it at least 90 seconds longer than
  `RUNNER_DRAIN_GRACE_SECONDS`. The single-server install gives them 150
  seconds too, and `runbook server update` now lets them drain instead of
  stopping them after 30 seconds. `helm upgrade --reuse-values` from chart
  0.3.2, which has no stored `drainGraceSeconds`, uses the 60-second
  default.
- **A sandbox controller crash no longer blocks a project's slots.** A slot
  whose sandbox started but whose stop was never recorded was never
  expired, so a crash between removing a sandbox and recording its stop
  held the project's capacity for good. At startup and every minute the
  sandbox controller now compares the API's open sandbox slots (new
  internal route `GET /internal/slots/sandboxes`) with the pods or
  containers that exist, and releases slots whose sandbox is gone. This
  assumes one sandbox controller per runner API database, as the Helm
  chart, Terraform module and Compose file deploy it.
- **A brief runner API outage no longer kills running functions.** The
  sandbox controller tore down a function sandbox when its environment
  check failed for any reason, including a timeout or 503. It now stops a
  sandbox only for a retired environment or a Docker image that is missing
  or declares volumes. Otherwise the sandbox runs until its lease ends.
- **Sandbox provisioning has its own time limit.** The runner no longer
  counts the wait for a function sandbox (a cold GKE node can take minutes)
  against the step's `timeout`. The timeout now starts when the sandbox
  starts on a node, the same moment metering starts. The wait for the
  sandbox is capped at 5 minutes and fails with `sandbox.provision_timeout`.
  The core's signed step deadline still caps the total; see the next item.
- **A function step's deadline allows for a slow sandbox start.** The core
  now gives each function attempt a deadline of its `timeout` plus 5
  minutes (the runner's sandbox provisioning limit) from when the attempt
  becomes ready, and signs that deadline for the runner. A step with
  `timeout: 1m` can wait for a cold node and still get its full minute of
  run time, so timeouts raised to cover slow starts can come back down. The
  run's `execution.timeout` still caps every step, and agent and human
  steps are unchanged. This is engine version 9: runs started on an earlier
  release keep a deadline of exactly `timeout`. Webhook function
  invocations get the same allowance on each 30-second attempt. Draft test
  runs from the editor are unchanged: 30 seconds from their claim, within
  the test's 2-minute window.
- **Steps starting together after an idle hour no longer fail.** When a
  runner had been idle for more than an hour, two function steps starting
  at the same moment could fail with `sandbox_unavailable`. One step
  refreshed the core's signing keys while the other checked its valid step
  token against the old, expired keys and rejected it. Every runner
  service now waits for a refresh that is already under way. Once the keys
  are older than `RUNNER_JWKS_MAX_AGE_SECONDS` (default an hour), a runner
  also tries to fetch them again before it rejects a token, even if the
  last try failed moments ago.

### Keyed writes and request policies

- **Keyed writes in one call.** The function SDKs add `keyed_write`
  (Python) and `keyedWrite` (TypeScript). One call sends a keyed step's
  write, confirms its receipt, and on a retry after confirmation returns the
  recorded receipt without sending. It raises `ReceiptError` when the write
  cannot be confirmed. `request` and `record_receipt` keep working, and
  repeating `record_receipt` with the same reference is now safe even while
  the first confirmation is in flight.
- **Request policy version 2.** A policy with `"version": 2` can declare
  bounded array parameters (up to 100 items of one scalar type or of closed
  objects), string `enum` values, `{"$each"}` templates that render one block
  per item (for example BigQuery named parameters or Slack blocks), and a
  `receipt` rule on a write route. With a receipt rule the gateway reads the
  provider reference (and an optional affected-row count) from a matching
  2xx response and records the receipt itself, so a function needs no
  receipt code. Version 1 policies are unchanged, including their
  fingerprints.
- **Request policy presets.** Maintained presets for BigQuery `jobs.query`
  (read, or a fixed DML statement with its affected-row count), Slack
  `chat.postMessage` to a channel or in a thread, and GitHub issue comments.
  Generate one with `npm run --silent request-policy-preset -- NAME
  'OPTIONS'` in `runner/`, review it, and bind it as the connection's
  `request_policy`. See *Request policy presets* in the runner docs.
- **Confirmed but unchanged writes are visible.** When a receipt rule names
  `affected_rows`, `keyed_write` returns the count and writes
  `runbook: receipt recorded for CONNECTION: REF, N affected rows` to the
  step log, so an `UPDATE` that matched nothing shows `0 affected rows`.
- **Rollout: update every runner before binding a v2 policy.** Earlier
  runners refuse v2 policies, and their heartbeat then stops publishing
  function connections for the whole runner group. Remove v2 policies
  before rolling a runner back below this release. From this release on, a
  runner leaves out only a connection whose policy it cannot read.

### Credentials and egress

- **Credential releases are recorded before delivery.** The vault records a
  release as pending before it pushes material to the gateway. If the push's
  answer is lost, the vault withdraws the release by id, and the gateway
  refuses a later push for a withdrawn release. A pending row the vault finds
  at startup is withdrawn and audited as `credential.release_failed` with
  reason `delivery_uncertain`. Runner migration
  `0048_release_lifecycle.sql` adds nullable `delivery_state`,
  `removal_state`, `removal_requested_at` and `removal_settled_at` columns to
  `releases`. Existing rows read as delivered, and older vaults ignore the
  columns, so a rollback needs no schema change.
- **Revocation retries until the gateway confirms it.** When a release ends,
  the vault records a pending removal first. It then retries the gateway
  delete until the gateway acknowledges it, or until the material has
  certainly expired there (10 min 45 s). The audit log shows
  `credential.revoked` (acknowledged at once) or
  `credential.revocation_requested`, followed by
  `credential.removal_acknowledged` or `credential.removal_expired`. If the
  vault can't write the end of a release, it keeps tracking the release and
  tries again on the next pass. Revoking a credential ends its releases even
  when the gateway's credential fence call fails.
- **A restart keeps live releases through transient lookup errors.** A failed
  credential lookup at startup no longer drops a live release; renewal
  retries it. The vault logs `live releases picked up` with `loaded`,
  `skipped`, `failed` and `withdrawn` counts, as a warning when `failed` is
  not zero.
- **Streamed model output is checked for retired credential values.**
  Streaming model calls now block a credential value that was retired during
  the step, as non-streaming calls already did.
- **Project admins can revoke a project-scoped MCP OAuth connection.** A
  project admin may now disconnect an `mcp-oauth` credential scoped to their
  own project. The permission check runs before the provider is contacted.
  Org-wide credentials still need an org owner or admin.
- **Egress errors say what went wrong.** Instead of a blanket 403, the egress
  proxy now answers with a reason in the `runbook-egress-error` header and
  the reply body: `policy_denied`, `access_ended` (403), `dns_failure`,
  `upstream_unreachable`, `gateway_error` (502), `upstream_timeout` (504),
  `response_too_large` (502) or `limit_exceeded` (413). Function SDK errors
  keep their existing codes (`policy_denied`, `transport`, `limit_exceeded`).
  Each reason now has its own fixed message, and the reply carries a
  `reason` field. Messages never include a secret or upstream detail. See the sandbox egress table in the agents guide.
- **Vault denials log a reason code.** Every `release.not_allowed` refusal
  now carries a fixed, non-secret reason (for example `agent_inactive`,
  `group_not_allowed`, `vertex_endpoint_changed`) in the vault log. Release,
  provider-key and renewal audit entries also record it (`reason` or
  `denial_reason`). HTTP responses are unchanged.

### Budgets and model costs

- **Archiving no longer stalls runner budgets.** Runner retention used the
  same PostgreSQL advisory lock key (7419004) as budget transactions and held
  it across compression and the archive upload, so a slow archive store stalled
  every admission and model or compute hold. Retention now has its own key
  (7419005). During a rolling update an old and a new replica can both run a
  retention pass; archive keys are content-addressed and the final write
  barrier revalidates, so this is safe.

- **Each attempt of a step gets its own step budget.** The runner's step cap
  (default $1) was one bucket shared by every attempt and re-claim, so a retry
  after a timeout started with whatever the failed attempt left. The step
  bucket is now keyed by the admission slot, one per claim. Run, agent,
  project, environment, group and org caps still accumulate across attempts.
  Spend booked before the upgrade stays in the old per-step bucket, so a step
  that is running during the upgrade can spend at most one extra step cap.

- **Budget refusals name the cap that stopped the step.** A refusal from an
  environment budget reached the step as `limit:unknown`, and daily and
  monthly caps lost their period. The ledger now returns the cap's level and
  period, and agent steps fail with `limit:step`, `limit:run` or
  `limit:<level>:<day|month>` (for example `limit:environment:day`).

- **Model reservations are realistic.** The gateway counted request bytes as
  tokens, priced them all at the cache-write rate, and kept room for a final
  turn of 96K tokens on top, so a Sonnet agent under the default $1 step cap
  was refused `limit:step` after a few cents of real spend. It now estimates
  about three ASCII characters a token (one token per byte of other text). It
  prices a request's cached prefix at the cache-read rate and only the new
  suffix at the write rate. It sizes the final-turn room from the next turn's
  real need: this prompt re-read from cache, plus this turn's output and one
  batch of tool results (96 KiB, about 32K tokens) written. The ledger still
  holds the worst case (a cold cache and full output) when the budget has room
  for it. A call needs only its estimated input and a few output tokens, and
  the hold caps its output.

- **Cut-off model calls are charged what they used.** A call interrupted after
  dispatch (a step timeout, a disconnect, a response cut at its size limit)
  was charged its whole hold. It is now charged the input the provider
  reported plus the output the gateway received, provisionally; only a call
  the provider reported nothing for keeps its hold. A finished call whose
  usage report lacks its input or output count is no longer charged as
  complete. The missing side is filled in conservatively and the charge is
  provisional.

- **Provisional charges no longer close shared budgets, and they are
  reconciled automatically.** A provisional model charge is one booked at its
  hold because a slot closed with the call in flight, or one for a call whose
  usage the provider never reported. Such a charge used to close an agent's or
  environment's budget for the rest of its period, even after a
  reconciliation lowered it. Only final spend closes a period now. A
  reconciliation that lowers final spend below a closed cap reopens it, and a
  period that final spend exhausted stays closed. The call's own late
  settlement now replaces the provisional charge, where it used to be refused
  as `ledger.already_settled`. The API process finalizes any provisional
  charge still pending after 30 minutes, which unblocks retention of that
  step. Migration 0049 adds `ledger_buckets.pending_usd`,
  `slots.cost_version` and the `adjust_pending_usage` function. Provisional
  charges booked before the upgrade count as final until they are reconciled
  or finalized.

- **A replayed settlement must match.** A repeated settlement with the same
  dollar total but different token counts, compute seconds or provisional
  flag was accepted as a replay. It is now refused with 409
  `ledger.already_settled`.

- **The core is told about cost corrections.** When a step's model cost
  changes after its claim reported cost, the runner sends a versioned
  correction to `POST /v1/runner-installs/{install}/cost-adjustments`. Until
  the core serves that endpoint, the runner logs a warning and retries with
  backoff. The shape is in `docs/architecture/runner-cost-adjustments.md`.

- **A retried function start no longer fails as over quota.** When the
  sandbox controller retried a function's compute hold after a crash or a
  lost response, the ledger refused the retry as `function_quota`, so the
  function reported a daily quota that was not exhausted. The same capability
  now gets its existing hold back. A claim whose hold was already settled, or
  a different capability for that claim, gets 409 `ledger.compute_hold_used`.

- **A failed function sandbox can be retried.** When a function's sandbox
  failed before it started (for example a failed image pull), the worker's
  retry was refused because the claim had used its one compute hold.
  sandbox-ctl now releases a hold whose sandbox never started, so the retry
  gets a fresh one, and the released hold doesn't count toward the daily
  function starts quota. A claim whose hold was already used gets
  `sandbox.compute_hold_used`, which the worker does not retry.
- **Step budgets show on the budgets page.** Step budgets are kept per
  attempt, and the budgets overview couldn't find them, so step rows were
  missing. Each step row now shows its latest attempt's cap and spend.
- **A late model settlement can no longer lose a cost correction.** A model
  call's settlement that arrived while its step was closing could leave the
  core with the step's old cost. Settlement now waits for the step close, or
  the close waits for it.
- **Model calls with a cold prompt cache are capped by their hold.** A
  claim's first call, and any call more than five minutes after the
  previous one, is sized from the cold-cache input cost, so its output fits
  the hold. Calls within five minutes keep warm-cache sizing.
- **Provisional charges from before the upgrade no longer shrink other
  holds.** Replacing a provisional charge booked before migration 0049
  subtracted an amount the budgets never held, which made a shared cap look
  emptier than it was. Migration 0051 adds
  `ledger_reservations.pending_uncounted` to mark those charges. An older
  runner ignores the column.
- **Cost adjustments the core can't take are dropped.** A cost adjustment
  for a claim the core no longer has (404 `claim.not_found`,
  `execution.not_found` or `step.not_found`, or 410) is deleted with a
  warning and a `runner.cost_adjustment_dropped` audit record. Any
  adjustment still refused after 100 tries, about four days, is dropped the
  same way.
- **Function quotas and egress limits are runner settings.** The daily
  function quotas (1,000 starts and 5,000 vCPU-seconds per project) and the
  function egress limits on managed connections (32 requests, 15 seconds per
  request, 1 MiB per response, 4 MiB per attempt) were fixed. They are now the
  defaults of a new `function_limits` object on the runner policy and on runner
  groups; a group overrides the policy. Each value has a ceiling, and changing
  one from the app requires an interactive session. Migration 0050 adds the
  `function_limits` columns. The gateway reads a function step's limits from
  the API's egress policy. An older gateway ignores them and keeps the
  defaults until it is upgraded.

### Function retries and outputs

- **Function retries keep their deadline.** A function step retried after a
  `backoff` lost its step deadline, so the retry ran without its `timeout`,
  and in a run with no run timeout it was refused its capability and never
  started. Each attempt now gets the step's full `timeout` from when it
  becomes ready, and the backoff no longer has to end inside the failed
  attempt's deadline. This applies to runs started on this release (engine
  version 9); runs already in progress keep the earlier rule.
- **A lost function claim is offered again.** A function step whose claim was
  released or expired before it reported (a restarted worker, a lost sandbox,
  a missed lease) was refused every later claim with
  `function.attempt_limit` and failed only at its deadline, as a timeout.
  Claims are now counted per attempt: the step is offered again, and after
  three claims in one attempt it fails at once with `function.claim_limit`
  and a summary saying why. A keyed write that was dispatched is still
  recovered through its receipt, never re-sent.
- **Platform failures are retried by the platform.** The worker retries a
  core, vault or sandbox controller failure before the function's code
  starts (up to three tries within the step deadline) without using the
  step's `retry` budget. A failure that outlasts them reports
  `artifact_unavailable`, `vault_unavailable` or `sandbox_unavailable`; a
  sandbox lost while the code ran reports `sandbox_lost`. These replace the
  `transient` the worker used to report for a vault outage or artifact
  error, which a run step never retried. `transient` now comes only from the
  function's own exit 75. Webhook invocations retry the new codes.
- **Function outputs.** An output that redaction changed (it contained a
  credential released to the step) now fails the step with
  `output_redacted`, as agent steps do, instead of succeeding with
  `[REDACTED]` text. Integers past 2^53 keep every digit through the runner,
  in inputs and outputs.
- **Function outputs redacted by sandbox-ctl fail the step.** A function
  whose output held a value matching a credential pattern succeeded, with
  redaction text in its output for later steps. It now fails with
  `output_redacted`, as it already did for released credentials.
- **Exit 128.** The launcher reports 128 only when the gateway refused an
  SDK request (`policy_denied`). A function that exits 124 to 128 itself is
  reported as exit 1 (`process_exit`). This takes effect with the new
  sandbox helper in the runner image.
- **Upgrade.** Upgrade the core and runner together. An older core reads the
  new failure codes as unknown and does not retry them for webhook
  invocations. Compute holds should be idempotent for the worker's sandbox
  retry (see the ledger change in this release).

### Runs, approvals and stuck work

- **Engine version 9. A rollback can't load new runs.** Runs started on this
  release record engine version 9. An older release refuses to load them
  (`execution.unsupported_engine_version`), so roll back only when no v9 run
  is open. Runs recorded under older versions replay unchanged.
- **A step's report survives a later expression fault.** If an
  expression a node consumes can't be evaluated, the run no longer refuses
  the commit with a 422 and loses a valid report that was already accepted.
  This covers a guard, switch, `set`, `end`, wait target, call input, loop
  condition or the run's outputs. The report is kept and the node fails with
  `ExecutionFaulted`, naming the expression's path and a short server-written
  diagnostic. `catch` and `on_failure` apply as for any failure. A
  run-output fault fails the run with the expression's code as its
  `terminal_reason`. Retryable storage errors stay retryable.
- **An approval past its final deadline can't be decided by a late
  vote.** For an `on_expired: fail` gate, votes at or after the final
  deadline are refused with `approval.deadline_exceeded`. The final
  deadline is `timeout`, plus `escalation_timeout` when it escalates. The
  gate stays expired whichever commits first, the vote or the timer. A
  gate that pauses on expiry still takes a late decision.
- **Stuck runs are flagged.** A step whose keyed write has
  an unknown outcome is marked as needing attention. So is a step routed to
  an agent or runner that stays ready and unclaimed for 30 minutes. Either
  sends the new `step.needs_attention` event to the runbook's owners and the
  step's people. The event is a **People** event: webhooks, email and Slack
  carry it. Subscribe to it on existing webhooks if you filter by type. The
  run view lists these steps in `attention_steps`, and the run page shows
  them under **Needs attention**.
- **Trigger-started runs time out after 24 hours by default.** A run started
  by a webhook trigger or a schedule, of a runbook with no
  `execution.timeout`, now times out after 24 hours. Set `execution.timeout`
  on a runbook that needs longer. Runs started by people, and reruns, are
  unchanged.
- **The core takes runner cost corrections.** It now serves
  `POST /v1/runner-installs/{ri}/cost-adjustments`. A runner's versioned
  correction replaces a claim's reported cost, idempotently and in any
  order, and the step's and run's cost totals follow. A correction that can
  never apply (an older run, a function invocation) answers 409, so the
  runner stops retrying it. See `docs/architecture/core-cost-adjustments.md`.

### Authoring and publishing

- **Optional run outputs and a `??` default.** A run output may be written
  `{ value: "${{ … }}", required: false }`; it is null when it reads the
  outputs of a step that didn't run, and a parent's `call` sees it as
  absent. Required outputs keep the old rule. Expressions gain `a ?? b`,
  which is `b` when `a` is missing or null. An expression now fails with
  `expression.missing_value` only when its result depends on the missing
  value, whatever the order of its parts (`steps.x.outputs.ok && false` is
  `false`). Runbooks that use either form can't be read by 0.3.2, so publish
  them only after upgrading and don't roll back past this release while they
  are published.
- **Publish warnings.** Publishing and `runbook sync push` (including
  `--dry-run`, which now prints them) warn, without blocking, when a step
  input or a required run output reads a step that may be skipped with no
  `??` default or matching guard (`spec.skippable_output_read`), and when
  an agent step declares an output named `summary`
  (`spec.output_named_summary`).
- **`payload: inputs` for webhook triggers.** A trigger can take the
  runbook's inputs as its payload schema instead of repeating it; inputs it
  doesn't map read the payload field of the same name. It compiles to the
  written-out form, so versions and hashes are unchanged. Webhook payload
  errors now name the field as `payload.<field>`.
- **Publish review no longer flags runner upgrades.** A runner release that
  moves a built-in function Environment to a new version is now the
  non-widening reason `function.environment_updated` instead of a widening
  `function.execution_changed`, so republishing unchanged functions after an
  upgrade doesn't need approval under `non_widening`. Project Environments
  are unchanged. The reach classifier is now version 2: an open publication
  proposal prepared before the upgrade goes stale at approval
  (`publish.classifier_changed`); submit it again.
- **Stale proposals say why.** Approving a proposal whose review no longer
  matches returns a `reason_code` naming what changed (`publish.base_changed`,
  `function.head_changed`, `function.environment_changed`,
  `function.binding_changed`, `publish.reach_changed`,
  `publish.snapshot_changed`), and the review page groups code and runtime,
  connection privilege and connection policy changes apart from the source
  diff.

### Webhook triggers and access

- **Signed webhook trigger calls.** A project admin can give
  each webhook trigger of a published runbook a `whsec_` signing secret
  (runbook page → **Triggers**, or `runbook trigger rotate-secret`). The
  sender signs like The Runbook's own webhooks: `Runbook-Timestamp` and
  `Runbook-Signature: v1=<hex HMAC-SHA256 of "{timestamp}.{body}">`,
  within 5 minutes, with the project ID (not its slug) in the URL. A
  rotation keeps the old secret valid for 24 hours. A signed call replayed
  within its window returns the run the first call started. Bearer tokens
  keep working. New errors: `401 trigger.invalid_signature`,
  `401 trigger.signature_expired`. See the docs page *Securing webhook
  triggers*.
- **Tokens in trigger URLs are off for new projects.** `?token=` is
  refused with `403 trigger.url_token_refused` unless the project allows
  it (`runbook trigger policy --url-tokens on`, or the runbook page's
  **Triggers**). The migration turns it on for every existing project, so
  current senders keep working; the app warns while it is on and shows
  when a trigger last accepted one, and each use is logged as a warning.
  Move senders to a signature or an `Authorization` header, then turn it
  off.
- **Service tokens for one trigger.** `runbook token create --kind service
  --scope executions:start --trigger RUNBOOK/TRIGGER` (or **Only start one
  webhook trigger** in the app) makes a token that can start that trigger
  and nothing else. A trigger the published version lacks is
  `422 tokens.trigger_not_found`.
- **Slack approvals follow an organization setting.**
  **Organization settings › Security › Deciding approvals in Slack**:
  **Never**, **Except destructive approvals** (the default, as before) or
  **All approvals**. Even with **All**, a destructive approval goes to the
  web for anyone who would need a second-factor check there. Each human
  vote now records how it was cast (`auth_method`: `web`, `slack`, `oauth`
  or `token`; absent on older votes), and the run shows Slack votes as
  such. `PUT /v1/orgs/{org}/security` accepts `slack_decisions`; leaving
  it out keeps the current value.
- **Independent publish review.** With **Require an independent
  reviewer** on (`independent_review` in `PUT
  /v1/projects/{p}/publish-policy`; omitted keeps the current value), a
  queued publication beyond approved reach can't be approved by its
  proposer, the sponsor of the agent that proposed it, or the person who
  made the proposing token: `403 publish.independent_review_required`.
- **A signed call can't be replayed by changing a header.** Signed calls
  ignore the `Idempotency-Key` header, which the signature doesn't cover.
  Without a trigger `dedupe`, a signed call is keyed by its signed timestamp
  and body, so a replay within 5 minutes returns the first run. To make a
  re-signed retry return the same run, give the trigger a `dedupe` that
  reads an ID from the body.
- **Signed calls don't reveal which IDs exist.** Until a signature
  verifies, a signed call to an unknown project, runbook or trigger (or a
  project named by slug) gets 401 `trigger.invalid_signature` (or
  `trigger.signature_expired`) instead of 404. After it verifies, an
  archived project or a trigger removed from the latest version is still
  404.
- **Rotating a signing secret is atomic.** Two rotations at the same time no
  longer drop the first one's new secret from the 24-hour overlap.
- **API and CLI.** New routes: `GET|PUT /v1/projects/{p}/trigger-policy`,
  `GET /v1/projects/{p}/runbooks/{rb}/triggers` and `POST|DELETE
  /v1/projects/{p}/runbooks/{rb}/triggers/{trigger}/signing-secret` (under
  `webhooks:manage` and the project admin role). New commands: `runbook
  trigger list|policy|rotate-secret|remove-secret` and `runbook token
  create --trigger`.

### Runner archive storage

- **The GKE runner archive bucket keeps versions for a short window.**
  Compliance scanners require GCS buckets to have object versioning or a
  retention policy. A retention policy would block the deletes that erase
  step detail, so the runner archive bucket now turns versioning on and adds
  a lifecycle rule that deletes noncurrent versions after
  `runner_archive_noncurrent_version_days` (default 7, from 1 to 365). An
  object that the archive window or runner-api deletes stays recoverable
  for at most that many days, then is gone. Soft delete stays off. On apply,
  Terraform updates the existing bucket in place to turn versioning on and
  add the rule. No data moves.

### Upgrade and rollback

**Upgrade.** Migration `0068_trigger_security` only adds:
`project_trigger_policy` (filled with URL tokens allowed for existing
projects), `webhook_trigger_signing`, `organization.slack_decisions`
(default `non_destructive`) and `project_publish_policy.independent_review`
(default false). Trigger signing secrets are sealed with the webhook secret
key: issuing one needs `RUNBOOK_WEBHOOK_SECRET_KEY`, as outgoing webhooks
do (`503 webhooks.not_configured` without it).

**Rolling back** to 0.3.2 ignores the new tables and columns, with three
exceptions. Runs started on engine version 9 can't be loaded (see above).
A runbook version published with `??` can't be read: before rolling back,
publish a version of each such runbook without `??` and let runs of the
older version finish. And delete the runner outbox rows of kind
`runner.cost_adjustment` (`DELETE FROM budget_event_outbox WHERE kind =
'runner.cost_adjustment'`), which a 0.3.2 runner API would otherwise post to
the core's events endpoint without end.
While rolled back, signed trigger calls fail (send a bearer token
instead), URL tokens are accepted in every project again, Slack decides
non-destructive approvals whatever the setting, the independent reviewer
rule is not applied, and trigger-bound service tokens are refused
everywhere (they carry no project access an older server understands).

## 0.3.2

Released 2026-12-13.

- **Webhook delivery works again.** The core's webhook and email delivery
  thread panicked at startup when the server binary had more than one rustls
  crypto provider, so outbound webhooks were never delivered. The server and
  CLI now select `ring` at startup. If a drain or delivery worker panics, the
  server restarts it with backoff (capped at 60 seconds). Readiness stays up
  and reports `background_workers: degraded` until it recovers. A webhook
  delivery whose lease expires unacknowledged five times in a row fails with
  `lease_expired`; read its attempt log before redelivering.
- **Function steps survive slow sandbox starts.** On GKE Autopilot a cold
  sandbox node can take minutes, and a scale-up can preempt the runner's API
  pod. A function step could then be refused its credentials (`policy_denied`)
  even though its claim was live. Admission now counts the live claim's own
  heartbeat for up to ten minutes. A failed probe keeps the runner's last good
  capability and bindings for 90 seconds instead of erasing them, while a
  removal the runner actually observed still applies at once. A worker is
  marked offline only after 60 seconds without a successful probe across all
  runner-api replicas. Standalone invocations, draft tests and keyed-write
  receipts get the same handling.
- **Scheduling priority on GKE and Helm.** The core and runner control plane
  run at a new PriorityClass (default 10000) so ordinary workloads can't evict
  them, and function sandboxes run at priority 0. The default
  `preemptionPolicy` is `Never`: control-plane pods wait for capacity and
  never evict other pods. On a dedicated cluster you can set
  `control_plane_preemption_policy` (Helm
  `global.controlPlanePreemptionPolicy`) to `PreemptLowerPriority`. System
  pods can still preempt the control plane. Before upgrading, check
  `kubectl get priorityclass` for a global default at or above 10000, which
  removes the advantage. To opt out, set `control_plane_priority` (Helm
  `global.controlPlanePriority`) to 0; on a cluster with a global default,
  also set `sandbox_priority_class` (`global.sandboxPriorityClass`) to an
  existing class. Upgrading rolls every core and runner Deployment.
- **Retired function environments fail fast.** A step pinned to a built-in
  Environment version no runner offers now fails at once, naming the
  environment and version, instead of waiting for its timeout. Removal is
  inferred only after a minute of consistent reports from the group's runners.
  Keep earlier releases' function images installed (deprecated) so published
  functions pinned to them keep running; see `runner_function_images`.
- **Credential cleanup.** Credentials released to published function steps
  are now recorded, so the vault can record their revocation when the step
  ends. Concurrent function steps in one run retry the record with backoff
  instead of failing.
- **Diagnostics.** Worker errors name the failing service, status and code.
  The vault logs why it denied a function request. Runner status and the
  Instances page show when a group exceeds the function limits (100 projects
  with bindings, 100 bindings per project, 256 KiB per capability).
- **Terraform.** `runner_function_images` accepts entries with different keys
  (for example retained, deprecated versions) and checks each entry's image,
  pin and runtime at plan time.
- **Upgrade and rollback.** Migrations 0066 and 0067 run before the 0.3.2
  core starts on GKE, Helm and single-server installations. They only add
  nullable columns. Upgrade the core and runner together. A 0.3.1 runner with
  the 0.3.2 core still treats a failed binding lookup as a revocation until it
  upgrades. A 0.3.2 runner with a 0.3.1 core fails closed: on a
  restrictions-only heartbeat the older core stores a null capability and
  `unobserved` status. Roll back the core and runner together. The 0.3.1 core
  ignores the nullable columns these migrations add; set
  `RUNBOOK_ALLOW_NEWER_SCHEMA=true` during rollback.

## 0.3.1

Released 2026-12-13.

- **Function sandboxes survive a confirmed write.** When a function's keyed
  write was confirmed, the runner could tear down the function's sandbox
  before the step's output was redacted. The step then failed with
  `redaction_failed` after its side effect had happened. The sandbox now stays
  available, read-only, until the step ends. Output redaction also covers
  credential values whose release ended while the step was still running.
- **Clearer function failures.** A connection the vault refuses to release now
  fails with `connection_unavailable`, naming the connection and the vault's
  error code, instead of `sandbox_unavailable`. A vault outage or network
  error reports `transient`. The vault's `credential.release_denied` audit
  event and log now say which check failed. For Google identity, the log also
  includes the requested host, service account and scopes.
- **Model expressions.** The static model check narrows an `enum` input under
  `==` and `!=` guards, so
  `inputs.model != 'auto' ? inputs.model : 'Haiku'` passes when `auto` is not
  an allowed model.
- **GKE PodSecurity.** Runner and core pods set `runAsNonRoot`, `runAsUser` and
  `runAsGroup` at pod level. The Anthropic retention CronJob no longer fails
  the `restricted` PodSecurity standard. Applying the module rolls the core and
  runner Deployments and replaces the runner migration Job.

## 0.3.0

Released 2026-12-10.

- **Self-hosted PostgreSQL.** The Runbook ships as a Docker image backed by
  PostgreSQL. The Cloudflare Workers edition and its D1, R2 and Durable Object
  stores have been removed. Docker Compose and the GKE Terraform module
  remain supported, along with the Runbook and Anthropic runners.
- **Kubernetes Helm chart.** Deploy core against external PostgreSQL with
  migration hooks and HTTPS through Ingress or Gateway API. The chart also
  includes gVisor runner workloads and can enroll a new stack in one install
  using locally generated, role-specific Secrets.
- `install.sh --all` installs the app and both runners on a dedicated Linux
  Docker host. It supports loopback access and public HTTPS through Caddy.
- The sandbox controller checks confined Docker isolation before runners accept work.
- Single-server updates back up both databases before migration. Operators can
  restore a verified backup or uninstall while keeping data and backups.
- Local enrollment creates the first owner, default project, Runbook Runner
  and Anthropic Runner in one database transaction. Both runner groups start
  with access to the default project.
- Native deployments can enable one-time sign-in links for the first owner
  without configuring SMTP. Links expire after 15 minutes and follow the
  organization's existing MFA policy.
- New Compose runner setups configure the gateway-to-vault credential for
  live function fences and identity issuance.
- **Headless function publishing.** The CLI, MCP and API can review and
  confirm a function-bearing runbook publish without a browser. The project
  setting `agent_publish` defaults to `non_widening`, which sends changes
  that widen function reach for approval. Use `auto` to allow classifiable
  changes or `propose` to require approval for every change. A project admin
  reviews proposals in the web app with fresh MFA. Configured project Slack
  channels receive a review link. Submitters can withdraw open proposals.
  Open proposals expire after 24 hours. Review contents are pruned 30 days
  after resolution or expiry.
- **Run details.** Step summaries render a safe subset of Markdown. Step
  outputs start collapsed.
- **Request policies.** String parameters can be up to 64 KiB. Editing a
  vault credential in the app preserves its request policy. The CLI and app
  use the same rules to match vault credentials to destinations.
- CLI sign-in no longer stalls with the bundled sign-in service.
- **Agent model selection.** `agent.model` accepts a `${{ }}` expression.
  Inputs declared with `type: enum` and `options: [...]` let publish check
  every possible model against the agent's allowed profiles. The resolved
  profile is recorded on the step.
- `runbook run start --input` preserves literal values for inputs declared
  as strings when the CLI can read the input schema. Use `--input-json` to
  pass explicit JSON.
- The `connections:` diagnostic identifies the agent and credential and
  explains that the credential must appear in the agent's credential
  ceiling, even when an MCP server authenticates through a vault.

**Upgrade.** Back up PostgreSQL and update the core and sign-in service
before updating the runners. The GKE Terraform module requires no variable
changes when upgrading from 0.2.6.

**Schema and rollback.** PostgreSQL migrations 0063 to 0065 and the sign-in
service migration 0007 are additive. The rollback floor is 0.3.0 because
older binaries cannot replay the new model-selection event. When upgrading
from an earlier release, `deploy/update.sh` requires `--restore-backup` or
`--no-rollback`. Rolling back below 0.3.0 requires restoring the backup taken
before the upgrade.

## 0.2.6

Released 2026-12-07.

- **Function webhooks.** A webhook subscription can run a reviewed project
  function on the native Runner instead of posting to a URL. Creating or
  changing one, and sending a delivery again, goes through a browser review
  with MFA by a project function publisher. The function's version, runtime
  and connections are pinned at review. Each delivery links to an invocation
  record with its attempts, logs, compute and operation receipt, and a write
  happens at most once per subscription and event. See **Page on-call when a
  run fails** for complete PagerDuty and Slack setups.
- **Status filters.** Webhook subscriptions, URL and function alike, can match
  only some run outcomes, for example `execution.completed` with status
  `failed`. Events that don't match create no delivery.
- **Source run reads.** A function webhook can opt in, at review, to read the
  details and report of the run that triggered it through the function SDK.
  It can't read any other run.
- **JSON body authentication.** A managed API key connection can place its
  secret in a reviewed JSON body field instead of a header, for providers such
  as PagerDuty. The function never receives the secret.
- **Git sync tokens.** A new read-only token kind (`trb_gsy_`) covers an
  explicit project list or every project in the organization, for mirroring
  runbooks to Git. Create one in **Organization Settings → Tokens** or with
  `runbook token create --kind git-sync`. Its scopes are fixed
  (`runbooks:read`, `skills:read`), it can only call the mirror pull and
  dry-run routes, and it always expires: 180 days by default, at most one
  year. Only organization owners and admins create one, with the usual MFA
  step-up for credential issuance.
- **Complete mirror pull.** `runbook sync pull` now writes each published
  runbook's pinned function files and skill folders beside its YAML, so the
  mirror is a tree `runbook sync push` accepts unchanged. Output is
  deterministic. A path two runbooks pin differently fails with both runbooks
  named. New `--prune` deletes mirror files the catalog no longer writes. See
  **Mirror the app to Git** in the Git sync docs.
- **Function links.** A function step links to its code: a run opens the exact
  version it ran, and the editor opens the pinned or latest version.
- The function editor highlights multi-line Python f-strings correctly.
- Existing service tokens, URL webhooks, `sync push`, proposals and two-way
  Git sync are unchanged. On the Cloudflare edition, function webhooks, status
  filters and Git sync tokens return 501 `edition.unsupported`.

**Upgrade.** Finish upgrading every core replica before creating a function
webhook or the first Git sync token: an older binary cannot read the new
target or credential kinds. Native Runners that run function webhooks need
`RUNNER_CORE_PUBLIC_URL` set.

**Schema and rollback.** This release adds PostgreSQL migrations 0060 to 0062.
They are additive: 0.2.5 keeps reading and writing URL webhooks on the new
schema. Adding a unique key and check to `webhook_delivery` holds an exclusive
lock on that table for about 1.7 seconds per million delivery rows, measured
locally on synthetic rows with `fsync` off. Expect longer on a production
database under load (see the function storage notes). The rollback floor is
0.2.6: 0.2.5 would ignore status filters, read function targets as URL
subscriptions, and fail to list tokens once a Git sync token exists, so `deploy/update.sh`
asks for `--restore-backup` or `--no-rollback` when upgrading, and a rollback to
0.2.5 means restoring the backup taken before the upgrade.

## 0.2.5

- The core container includes the four built-in Python and Node versions.
  Function library uploads, validation, draft saves and publishing can use
  these syntax validators on Docker and GKE without interpreter setup.
  Bundling the four validators adds about 266 MB to the core image, from
  roughly 300 MB to 567 MB.
- Run steps link to receipts using the project slug. The receipt filter
  distinguishes confirmed writes with pending outputs from completed receipts.
- Published functions use runner capacity, sandbox pod limits and policy
  limits. The 2-per-project and 8-per-organization concurrency limits apply
  to queued draft tests.
- Release image uploads retry transient registry failures with backoff.

**Upgrade.** GKE installs on 0.2.4 already have the required gateway
environment order. For an install on 0.2.3 or earlier with a runner gateway,
insert `VAULT_URL` immediately before `GATEWAY_SANDBOX_HOST` on the live
Deployment before running a fresh Terraform plan and apply. Use the
[one-time gateway patch](https://docs.therunbook.app/getting-started/gke/#upgrade-from-023-or-earlier)
to preserve the Downward API field reference during the upgrade. Core-only
GKE and Docker installs use their usual upgrade path.

**Schema and rollback.** There are no database migrations in this release.
PostgreSQL remains at migration `0059`, and the Cloudflare schemas are
unchanged. There is no schema-imposed rollback floor. You can roll back from
0.2.5 to 0.2.4 without restoring the database.

## 0.2.4

**Upgrade.** This release adds PostgreSQL migrations `0054_functions`,
`0055_function_admission`, `0056_git_dependencies`,
`0057_operation_receipts`, `0058_function_reference_indexes` and
`0059_receipt_import_reconciliation`. All six are additive. Function steps,
the project function library, draft test runs, the Google identity connection,
step idempotency keys and operation receipts are available only on the
self-hosted PostgreSQL edition. On the Cloudflare edition, function routes
return HTTP 501 with code `edition.unsupported`, and publishing source that
contains a function step or a step idempotency key is rejected with the same
code. Other Cloudflare behavior is unchanged in this release. Removal of the
Cloudflare edition is planned for 0.3.0.

On GKE, the Terraform module changes what `terraform plan` shows for runner
installs. When `runner_anthropic.platform` is `google-cloud`, the vault gets
`roles/claude.user`. The module adds private VIP egress and a
`claude.googleapis.com` hostAlias for the vault, adds the vault to the
`api.anthropic.com` FQDN policy for `claude-api`, and adds runner function
runtime images. Review the plan output before applying.

Export and import now carry operation receipts. The export now includes a
protected receipts sidecar. After importing a project that contains keyed
work, a project admin must run **Reconcile imported receipts** before
write-enabled function or agent steps in that project can run again. Until
then, those steps stay blocked. Imports of projects with no keyed work are
not blocked.

- **Function steps.** A step can run Python or TypeScript with typed inputs
  and outputs. Use inline `run.script` for a small transformation, or reuse a
  file from the project function library with `run.function`. The library is
  versioned. Publishing pins the exact function version, runtime and image
  digest, so a later library edit does not change a published runbook.
- **Function library in the app and CLI.** Project admins enable functions
  under **Project settings, Functions** and choose who can publish them.
  Writers edit library files in the app with Monaco, with syntax and contract
  checks, version history, diffs and **Used by** links. From the CLI, use
  `runbook function push`, `runbook function list`, `runbook function get`,
  `runbook function versions` and `runbook function usage`. Git sync carries
  `.py` and `.ts` files with the runbooks that reference them, and proposals
  include function edits.
- **Runtimes and packages.** Built-in runtimes are `python@3.12`,
  `python@3.13`, `node@24` and `node@26`. The defaults are Python 3.12 and
  Node 26. A runtime scheduled for retirement shows a notice 90 days before
  it stops accepting new runs. Built-in images include the standard library
  only. For
  other packages, build a custom image in your own CI, push it to your
  registry, approve its digest, and select it through a runner Environment.
  Lockfile-based builds and `runbook function serve` are planned for 0.2.5.
- **Google identity connection.** A project admin can create a Google
  identity connection that issues access tokens with approved scopes or ID
  tokens with a fixed audience, minted from Workload Identity at request
  time. No service account keys are stored or uploaded. Function and agent
  steps receive no token. The gateway adds the token at the final hop.
- **Request policy v1.** An administrator can bind a versioned request
  policy to an HTTPS connection used by a function or a native agent. The
  gateway checks the method, path and fields against the policy before it
  mints credentials or forwards the request. Requests outside the policy are
  denied.
- **Step idempotency keys and operation receipts.** A step can declare an
  idempotency key so one external operation is recorded once per key. Each
  keyed operation writes a receipt with its state and provider reference.
  When the outcome of a write is unclear, an operator resolves it inside the
  same run as **Applied** or **No effect verified**. While an operator
  resolves an unclear write, the step waits and its timeout is paused. The
  receipts page lists receipts filtered by run, step and state, newest first,
  and each run step links to its receipts.
- **Publish review.** **Review and publish** shows code and contract diffs,
  the exact function version, runtime release and digest, environment
  version, and added, removed or changed connections. If the library head,
  runtime, environment, policy or binding changes after the review opens, the
  review goes stale and needs a refresh before publishing.
- **Test runs from the browser.** **Test run** executes the current draft,
  including unsaved changes, in a real sandbox with sample inputs. Writes are
  always blocked in test runs, including for publishers. The result shows
  outputs, logs and any blocked write with the receipt it would require. A
  test run creates no production receipt.
- **No-runner behavior.** Without an eligible native runner, authors can
  still create, edit, validate and review functions and runbooks. Test runs
  are disabled with a recovery action, and publishing a runnable
  function-bearing version stays blocked until a compatible runner is
  attached. Already published versions stay visible.
- **Runner mode navigation.** Choosing a runner switches the sidebar to
  that runner's pages, with **Back to workspace** at the top and a runner
  switcher. Runner pages follow the project selected in the workspace
  switcher; org owners and admins can turn on an **All projects** filter.
  The runner page's instance list is now titled **Instances**.
- **Shared tables.** Long lists (runs, runbooks, functions, receipts,
  agents, credentials, connections, proposals, audit, memory, instances) use
  one table with search, filters, sortable columns and pagination, and
  remember your filters per user.
- **Budgets, profile and setup.** Budgets shared across runners are labeled
  **Organization-wide (all runners)** or **Project (all runners)** and show
  this runner's share; runner-only budgets are grouped separately. Model
  profiles are now marked verified after their first successful model call
  on both runners, and the Anthropic Runner setup checklist detects the
  verified profile and the first succeeded step. Naming is consistent across
  runner and workspace pages. A new **How it fits together** docs page
  explains how the workspace, projects, runners and connections relate.
- **Anthropic Runner on GKE with Claude on Google Cloud.** The vault now
  receives the identity, egress and `claude.googleapis.com` hostAlias it
  needs, so Anthropic Runner vault pages load on GKE. When the runner can't
  reach Anthropic's vault service, the page says so instead of showing a
  generic error, and the vault logs the reason.
- **MFA step-up on new sensitive actions.** Changing a project's function
  policy, confirming a publish review, resolving an operation receipt and
  reconciling imported receipts require the same MFA step-up as other
  protected writes.

## 0.2.3

**Upgrade.** Publishing from Git now requires approval by default for every
organization, including existing ones. CI pushes wait for review while the
current published versions keep running. A project Editor or Admin can approve
the batch from **Project Settings → Git status**. Organization owners can turn
**Publishing from Git needs approval** off in **Organization Settings → Security**
and re-run CI for any commit still awaiting review to publish under the new
policy. Upgrade the CLI to see
whether a push was published or accepted for review.

This release adds new migrations: core Postgres `0051_git_sync`,
`0052_runner_group_proposals` and `0053_runner_group_proposal_intents`,
Cloudflare D1 `1036_git_sync`, `1037_runner_group_proposals` and
`1038_runner_group_proposal_intents`, and runner Postgres
`0046_anthropic_unrestricted`. Open runner group-project proposals filed
before this upgrade cannot be approved after it, so file them again after
upgrading. Building the server from source now needs
Node.js, which bundles the documentation into the server. The Docker image
includes Node.js, so Docker installs need no change. The `detach` endpoint
keeps accepting requests without an `Idempotency-Key`, so existing clients
keep working.

- **Git sync.** Review a folder's changes and publish or reject the whole batch
  in Runbook. The editor can propose changes to Git-managed runbooks, add saved
  drafts to a repository and propose published versions of detached runbooks.
  GitHub Actions delivers proposals as pull requests. Project settings show
  pushes, pending reviews, open proposals and detached runbooks.
- **Secrets without hosts.** A `secret` credential can leave out `hosts`. It
  has no placeholder delivery through the gateway, so an agent can use it only
  when a project admin turns on real-value delivery for that agent. Each
  handoff is audited, decision steps never get the real value, and revoking
  the credential stops new sandboxes from receiving it.
- **Multi-line secret values and file delivery.** Secret values can span
  multiple lines, up to 16 KiB, for PEM keys and JSON service account keys.
  Enter one with `runbook runner credential set --file`, or map the credential
  to a file directly under `/run/secrets/` in the sandbox, with mode `0400`
  by default, under the same project-admin and audit rules as real-value
  delivery.
- **Unrestricted Anthropic vault secrets.** Leaving **Hosts** empty on an
  Anthropic-vault `secret` lets Anthropic substitute the secret into
  requests to any destination the sandbox can reach, so the agent can send
  it anywhere. Treat the value as exposed to the agent. Only an admin of
  the vault's project can turn this on, in a Runbook browser session, after
  acknowledging the exposure. An agent can propose it for that admin to
  review and acknowledge, and that project admin can also revoke the
  credential.
- **Docs agents can read.** The docs site publishes `llms.txt`,
  `llms-full.txt` and a Markdown copy of every page. The server bundles the
  docs for its own release, so MCP `search_docs` and `read_doc` and
  `runbook docs search` and `runbook docs read` answer with the version you
  run, without internet access.
- **Runner setup guide.** A new
  [Runner setup guide](https://docs.therunbook.app/runner/setup-guide/) page
  walks the whole runner setup in order and says who does each step. The
  `therunbook` skill adds the same order as a checklist in
  `references/runner-setup.md`, with the tool for each step.
- **CLI for runner setup.** `runbook login --runner` adds `runner:read` and
  `runner:admin` to the sign-in scopes. A missing-scope error names the scope
  and the login flag that adds it. On macOS, the CLI prints a waiting line
  before it reads the Keychain, so a piped command no longer looks hung.
  `runbook runner secrets plan` lists the process secret keys an install
  needs, without values, and `runbook runner secrets generate` writes fresh
  token pairs to one file per process. `runbook runner doctor` checks an
  install end to end and says what to fix and who can fix it.
- **Signed macOS CLI.** When the release Apple secrets are configured, the
  macOS CLI is signed with a Developer ID and notarized, so upgrades stop
  asking for Keychain access again. Without them, it keeps the ad-hoc
  signature as before.
- **Agent proposals for runner changes.** An agent credential can file a
  proposal for an eligible runner change whether or not a fresh MFA check
  is required, and a person approves it in the browser. A write an agent
  could already make directly still applies directly. Secret values and
  join tokens stay person-only. When a person approves a runner
  group-project proposal, the core applies the change it stored when the
  proposal was filed. Runner status and `runbook runner doctor` report
  each runner's `decision_contract`, so you can see whether agent approval
  decisions are supported.
- **Web.** The native runner is named **Runbook Runner** in the app and the
  runner docs. Runner settings sub-navigation uses clearer section headings,
  and native select controls show an inset chevron.

## 0.2.2

- **Claude on Google Cloud egress on GKE.** The Anthropic Runner now reaches
  `claude.googleapis.com` on the private Google API VIP (`199.36.153.8/30`)
  using standard Kubernetes NetworkPolicy. This works with both VPC DNS
  and pod host aliases, including shared Autopilot clusters without GKE
  FQDN network policy. Ensure your node subnet can reach the private VIP
  through Private Google Access. The `claude-api` platform still requires
  GKE FQDN network policy for `api.anthropic.com`. The new Terraform variable
  `enable_fqdn_network_policy` configures the feature on module-managed clusters.
- **Runner overview.** A completed setup checklist collapses to one line,
  and the pending-review card counts only the selected runner's proposals.

### Fixes

- **Docker Compose startup.** The server starts with email disabled when the SMTP settings are blank.

### Upgrade order

Update the core and sign-in service first, then roll all runner processes to
the new release together. On GKE, apply the updated Terraform module.

If `create_cluster = true` and FQDN network policy is already enabled (for
example, via `gcloud` as shown in the v0.2.1 guide), set
`enable_fqdn_network_policy = true` before planning, including with
`google-cloud`. GKE cannot disable the feature in place. Omitting the setting
or setting it to `false` makes Terraform plan a cluster replacement, which
`deletion_protection` blocks by default.

For existing `google-cloud` installs, Terraform deletes the old
`FQDNNetworkPolicy` and switches to the private VIP. Claude calls can fail
briefly until the Anthropic pods finish rolling out.

## 0.2.1

- **Approval decisions on the Anthropic Runner.** Runbooks can opt in to
  agent decisions for routine approvals. Review sessions use read-only
  Runbook context and cite successful tool calls when choosing an option.
  Set a cost cap on the approval or its agent. Reviews that fail or need
  external MCP tools abstain, leaving the approval open for a person.
  Approval of destructive steps still requires a person.
- **Native approval decisions on GKE and in mixed installations.**
  Runner-api now advertises decision support for the Runbook runner when
  the worker, gateway and vault all support the contract. GKE installs,
  including those with only the Runbook runner, did not advertise it
  before, so approvals that opt in to agent decisions start being decided
  by agents after this update. On GKE, runner-api can now reach the
  gateway's control port for the health check.

### Upgrade order

Update the core and sign-in service first, then update all runner processes
together. On GKE, apply the updated Terraform module so `runner-api` can
reach the gateway control port for the decision health check. On Compose
with both runners, use this release's Compose file and set `worker_url`
to `http://runner-worker:8094` on the native entry in `RUNNER_RUNNERS`.

## 0.2.0

### Highlights

- **The Anthropic Runner.** A second kind of runner runs agent steps on
  Claude Managed Agents, on the Claude API or on Claude on Google Cloud.
  A step runs in an Anthropic cloud sandbox or in a self-hosted sandbox
  on your own infrastructure. You define agents in Runbook as before, and
  the runner syncs each agent version to Managed Agents. Runbook budgets,
  transcripts and the audit log cover these steps as they do the first
  runner's, and a restarted coordinator reattaches to the sessions it
  was running. See
  [Anthropic Runner](https://docs.therunbook.app/runner/anthropic/).
- **Anthropic vault storage.** Credentials for the Anthropic Runner can
  live in Anthropic vaults instead of Runbook's. Each project has named
  vaults (`default` to start), and each runbook chooses the vaults its
  sessions get with `vaults` in its spec or in the runbook editor's
  settings. An organization owner can link a vault made in the Claude
  Console and choose the projects that may use it. Agents reach MCP
  servers whose credentials are in a vault through Anthropic's MCP proxy,
  and Runbook still allows or denies each write and destructive tool call
  by the step's permissions. See
  [Anthropic vault](https://docs.therunbook.app/runner/anthropic/#anthropic-vault).
- **Settings for each runner.** Each runner has its own settings pages
  (**Runbook runner**, and **Anthropic (Claude API)** or
  **Anthropic (Google Cloud)**), each showing the agents, credentials,
  connections and models that runner uses. Items both runners can use are
  marked **Shared with** the other runner. The side nav lists each runner
  with a dot for online or offline, the steps running now and the pending
  proposals.
- **Profile.** The sidebar's separate Settings entry is gone. Open
  **Profile** from the account menu for your account, tokens and
  security. Its address is still `/settings`.
- **Choose which projects can use each runner.** Organization owners and
  admins turn a runner on or off per project in
  **Organization settings › Runners**, or with
  `runbook runner group projects`. A new runner is available to every
  project, including projects created later. Runners that existed before
  this release keep their current project list.
- **Runner kinds and join tokens.** A runner joins as the Runbook runner
  (`native`) or the Anthropic Runner (`anthropic`), and a group holds
  runners of one kind. An organization owner issues a single-use join
  token, valid for an hour, with `runbook runner join-token --org "$ORG_ID"`.

### Behavior changes

- **Connection presets are configuration.** The Add connection form lists
  the public presets (Notion, Meta Ads, GitHub and Linear), then any MCP
  servers your install adds, then Custom. The built-in preset for a
  company-internal MCP server was removed. If you used it, add your server
  with `RUNNER_CONNECTION_PRESETS` on `runner-api` (Compose: in
  `deploy/runner-config/api.env`) or the Terraform variable
  `runner_connection_presets` on GKE. Existing connections keep working.
  See
  [Your own MCP servers](https://docs.therunbook.app/runner/credentials/#your-own-mcp-servers).
- **Claude API providers need a workspace ID.** An `anthropic-api`
  provider must set `workspace_id` to a dedicated Claude Console workspace
  (it starts with `wrkspc_`). Runbook refuses a provider with no workspace
  ID, or one that names the Default Workspace, with
  `provider.anthropic_default_workspace`, both when you save it and when a
  step runs.
- **The runner's version follows upgrades.** The core recorded a runner's
  version only when it joined, so an upgraded runner kept showing its
  first release. A 0.2.0 runner sends its release with every heartbeat,
  and a 0.2.0 core records it for the install and for each runner. A
  runner older than 0.2.0 keeps showing the version it joined with.

### Upgrade order

New migrations:

- Core Postgres: `0049_runner_kind`, `0050_runner_group_all_projects`.
- Cloudflare D1: `1034_runner_kind`, `1035_runner_group_all_projects`.
- Runner Postgres: `0038` to `0045` (the Anthropic Runner, Anthropic
  vaults and per-project runner access).

1. Back up, then upgrade the core and the sign-in service. The core keeps
   working with 0.1.x runners.
2. Upgrade the runner, all of its processes together. Its migrations run
   first (the Compose `runner-migrate` service or the GKE migration job).
3. If you have Claude API providers, set each one's workspace ID before
   its next Anthropic step: add `"workspace_id": "wrkspc_..."` to the
   provider's JSON and run `runbook runner provider update <ID> --file
   provider.json`, or edit the provider under **Models**.
4. Expect each Anthropic agent to be updated once in Managed Agents, on
   its first step after the deploy, because the agent definition Runbook
   syncs changed. During a rolling deploy, old and new coordinators can
   both sync an agent; each update names the agent version it read, so
   neither overwrites the other unseen.
5. On GKE, the Anthropic Runner stays off until you set
   `runner_anthropic.enabled = true` (the default is `false`). Before you
   turn it on, enable GKE FQDN network policy on the cluster: the module
   allows each Anthropic process to reach its upstream with an
   `FQDNNetworkPolicy`. On Autopilot this is a cluster update and may
   restart nodes. See
   [Run the Anthropic Runner on GKE](https://docs.therunbook.app/runner/gke/#run-the-anthropic-runner-on-gke).

## 0.1.3

### Highlights

- **Generic secrets for agents.** A new runner credential type, `secret`,
  holds one value (a token, password or connection string) for the hosts
  you declare. By default the sandbox gets a random placeholder in an
  environment variable, and the gateway puts the real value in its place
  in HTTPS requests to those hosts: in headers, HTTP Basic credentials,
  the path and query, and JSON, form or text bodies. A placeholder sent
  to any other host blocks the request and is audited. For tools that
  don't speak HTTP, such as database drivers, a project admin can let an
  agent receive the real value in its sandbox environment. Each such
  handoff is audited, and revoking the credential stops new sandboxes from
  receiving it. See
  [Use a secret in a sandbox](https://docs.therunbook.app/runner/credentials/).
- **The CLI and MCP cover the API.** New CLI commands and MCP tools for
  organizations, teams and members, invitations, project settings and
  variables, project rename and archive, webhooks, skills, runbook
  versions, step logs, run evidence and run controls, and the runner's
  credentials, proposals, environments, budgets, usage and audit log.
  Changes that need a signed-in browser (approving proposals,
  environment writes, organization security) stay in the web app, and
  MCP leaves out access changes and anything that would show a secret.

- **Agents live in the Runner section.** **Runner › Agents** lists the
  agents of every allowed project; choose a project to create agents, edit
  them and decide their proposals. The project sidebar's separate Agents
  entry is gone, and old `/p/<project>/agents` links redirect. The audit
  log and proposals show people by name, and the runner pages share one
  layout for tables, actions and forms.

### Fixes

- Model prices show cents ($0.10, not $0.1), and the provider table shows
  cache read and write rates. A provider with Claude Haiku 5.5 notes that
  prompts over 100K input tokens cost 5x, which the runner already
  charges. The Claude Sonnet 5.5 preset's cache read rate is now $0.10.
- The GKE Terraform module no longer shows Kubernetes-filled LimitRange
  defaults or GKE Autopilot's arch toleration as changes in every plan.

### Changed output

- `runbook user list --json`, `runbook team list --json` and
  `runbook project member list --json` read every page and return
  `{"items": [...]}` without `next_cursor`.
- `runbook agents list` without `--json` prints one line per agent instead
  of raw JSON.

### Upgrade order

No migrations. Upgrade the core and the runner in either order. Upgrade
all runner processes together; sandbox-ctl still works with a 0.1.2
gateway but gives secret placeholders without substitution until the
gateway is upgraded.

## 0.1.2

### Fixes

- **Claude can connect to remote MCP.** Client registration now accepts
  `client_secret_post`, which Claude uses. The sign-in service's metadata
  lists exactly the client authentication methods that registration
  accepts (`none`, `client_secret_basic` and `client_secret_post`), and no
  longer lists `private_key_jwt`.

### Upgrade order

No migrations. Upgrade the core in place.

## 0.1.1

The optional runner executes agent steps on your infrastructure. Both
editions also gain multi-factor sign-in.

### Highlights

- **Run agents from a runbook.** Organization owners and admins configure
  model providers and profiles, MCP servers, credentials, runner groups,
  policy and budgets. Projects define agents and select them by name on
  steps. The runner leases work, starts a sandbox when a step needs code
  execution, and records evidence, transcripts and usage. The new harness
  streams supported models, validates structured results and tracks
  model and sandbox usage against limits. See the
  [runner guide](https://docs.therunbook.app/runner/).
- **Let agents decide routine approvals.** An approval with
  `allow_agents: true` can name a project runner agent with
  `agent: { name: release-reviewer, after: 15m }`. People can decide at any
  time. The first decision wins, and a runner decision lease ends when
  the approval closes or the run is paused or ends. Decision runs get
  read-labeled tools, credentials and hosts, with no sandbox or memory
  proposals. The agent selects a listed option and gives a reason with
  tool-call references, or abstains. Review it on the approval card,
  in the agent's activity, with `runbook run get` or `runbook run report`,
  or through MCP's `get_execution`. `lease.revoked` is a new webhook
  event. Agent decisions cannot lead to destructive steps.
- **Multi-factor sign-in.** Add passkeys or an authenticator app with
  backup codes in **Settings › Manage security**. A passkey can also
  sign you in directly. Owners can require MFA for owners and admins or
  for everyone, choose allowed factors and set the freshness window
  (5 to 60 minutes, default 10). Sensitive changes prompt for a fresh
  check. Owners can reset factors for eligible members. The operator
  handles recovery for the last owner and accounts shared across
  organizations. See [recovery commands for both editions](https://docs.therunbook.app/security/multi-factor/#if-you-lose-your-factors).
- **MCP research tools.** ChatGPT's research modes can use read-only
  `search` and `fetch` to find and read runbooks, runs and active memory
  within the caller's access.

### Behavior changes

- Use the CLI to configure runner providers, profiles, MCP servers, groups,
  budgets and credential access. Sign in with `runner:read` and
  `runner:admin` scopes to manage the organization runner.

- New publications that gate a destructive runner step must name the
  authorizing options with `approves: [ship]`, unless the task's guard
  already requires the approval's decision to equal a specific option.
  The core requires a human decision from the run and checks that it is
  one of the allowed options. Existing published versions keep their
  behavior. Add explicit options when you republish, and use a guard to
  skip the task on a negative decision. Put the gate inside a loop if you
  need a new approval each iteration.
- New model provider credentials default to `read`. Existing labels
  carry over. Other built-in credential types still default to
  `destructive`. Review credential and tool labels before allowing an
  agent to decide approvals.
- MFA starts **off**. Enrolled accounts still need fresh browser checks
  on sensitive routes. When policy requires MFA, a personal or service
  token issued without a fresh check keeps its ordinary access and is
  refused on covered sensitive actions with
  `auth.mfa_token_replacement_required`. Reissue it through the web app
  or replace your CLI login by approving a new `runbook login` in the
  browser. MCP OAuth grants cannot perform sensitive actions that need
  a browser check.
- The GKE module enables Cloud SQL deletion protection and connector
  enforcement, hardens pods and network policy, and pins the Cloud SQL
  Auth Proxy. It supports external Kubernetes Secrets and IAM database
  authentication. Before applying to an existing installation, review
  the plan and the
  [module's migration instructions](https://github.com/angler-ai/the-runbook-app/blob/main/deploy/terraform/gcp-gke/README.md#cloud-sql-and-network-upgrades).

### Security and reliability

- The browser and CLI seal runner credentials to an ingest key
  authenticated by the registered vault identity. The vault stores
  destination-bound, envelope-encrypted values and releases them to the
  gateway under live claims. The gateway authenticates upstream requests
  outside the agent sandbox. See
  [what each component is trusted with](https://docs.therunbook.app/runner/security/).
- Hardened credential entry and policy changes, grant expiry and
  revocation, MCP request authorization, sandbox egress, redaction and
  transcript attribution. Abandoned claims and sandboxes are reaped.
  The model ledger accounts for interrupted calls and records unresolved
  usage for operator reconciliation.
- Hardened MFA enrollment, recovery, verification attempt limits and
  session invalidation. Factor changes and resets record an audit event
  and queue a security email. Sensitive browser actions fail closed
  when enrollment cannot be determined.
- HTTPS-configured app and file hosts send HSTS on both editions. Fixed
  runner handoffs, output-schema validation, runner error reporting in the
  CLI and MCP, and the task inbox for members without project grants.

### Upgrade order

1. **Back up and update the core and sign-in service.**
   - **Containers:** Run `deploy/update.sh` for Compose, or roll out the
     new image on your platform. Core PostgreSQL migrations run before
     traffic (or via `runbook-server migrate` if configured separately).
     The sign-in service applies its own PostgreSQL migrations
     (`0002`–`0006` for MFA) in the `auth` schema before logging
     `auth service ready`. Finish replacing old replicas before testing
     sensitive actions.
   - **Cloudflare:** From `cloudflare/`, run `npm run update -- --to 0.1.1`.
     The updater bookmarks D1, applies API and sign-in migrations, then
     deploys the sign-in Worker before the API Worker. For a manual
     update, apply both sets before traffic. The sign-in Worker needs
     `npx wrangler d1 migrations apply DB --remote -c wrangler.auth.prod.jsonc`
     (use your own auth config if different). Keep its
     `"triggers": { "crons": ["* * * * *"] }` so it sends security emails.
   - Check that `GET /v1/meta` reports the new release and
     `runner_contract_version` of at least **4**.
2. **Update the runner if you have one.** Stop old runner API instances
   and let active writes finish before running the runner database
   migrations. Migration `0018` removes the old credential writer's
   permissions. Runner migration `0027_task_claim_ledger.sql` links
   reservations to claims so settled task costs can reach the core even
   when a claim ends without a report. Refresh generated Compose settings with
   `node deploy/runner-install/setup.mjs --upgrade` and your install's
   arguments. Update the runner components together. Have an organization
   owner register the vault identity before entering credentials from
   the updated browser or CLI. See
   [runner setup](https://docs.therunbook.app/runner/setup/).
3. **Enable MFA.** Check sign-in first. An owner enrolls a factor,
   previews policy lockouts and then enables the desired requirement.
   Members it covers enroll or verify a factor at their next sign-in.
   A first enrollment under required MFA starts with a passkey. Prepare
   members before switching to an authenticator-only policy.

## 0.1.0

The first release of The Runbook: the server and web UI (one container
image), the Cloudflare edition, the CLI for Linux and macOS, and the
deployment modules for Docker, Cloud Run-style platforms, GKE and
Cloudflare. Install the CLI with
`curl -fsSL https://github.com/angler-ai/the-runbook-app/releases/latest/download/install.sh | sh`;
start a server from `site/` (Getting started) or `docs/install.md`.

A new install needs nothing below. The rest is for anyone running a build
from before this release.

### Strict assignment and take-over (LANG7)

- A task may set `assignment: strict`: only its assignee may claim it
  (agents too, unless the task is `actor: agent`). A person may take over
  a ready agent step (`runbook step claim --take-over`, or Take over in the
  web).
- **Update every server instance (or the api Worker) before anyone
  publishes a strict runbook or takes a step over, and do not roll back
  past this release once they have:** older releases cannot read the new
  run events (`StepAssigneeResolved`, `StepTakenOver`), so such runs fail
  to load there until you update again. Nothing is lost. See
  `docs/install.md` §11 and `cloudflare/README.md` §0a.

### Updating and releases (UPD1)

- **One command updates an install.** Docker: `deploy/update.sh` (backup
  read back in full, health check, rollback; `docs/install.md` §11).
  Cloudflare: `npm run update` in `cloudflare/` (README §0a). Both install
  attested releases (`gh attestation verify`, pinned to the release
  workflow and tag) or build a tag from a checkout.
- `/v1/meta` reports `version` and `schema`; `runbook-server --version`
  prints the release, the Postgres schema and the rollback floor;
  `runbook version` shows the CLI's and the server's.
- **A server now refuses a database a newer release migrated**
  (`postgres.schema_newer_than_code`) unless
  `RUNBOOK_ALLOW_NEWER_SCHEMA=true`, which the update's rollback sets.
  Releases before this one cannot be rolled back to after a newer
  release's migrations without restoring a backup.

### Container edition on any platform (HOST1)

- **`sslmode` now has libpq's meaning, in the server and the sign-in
  service.** `require` encrypts the connection but no longer checks the
  database's certificate; `verify-full` checks the certificate and the host
  name, `verify-ca` the certificate only. **If your `DATABASE_URL` (or
  `DATABASE_URL_DIRECT`) says `sslmode=require` and you want the certificate
  checked, change it to `sslmode=verify-full`**, adding
  `sslrootcert=<CA file>` when your provider's CA is not a public one. The
  server warns at start about each URL that is encrypted but unverified.
- One port is enough: without `RUNBOOK_USERCONTENT_LISTEN_ADDR`, user
  content is served on the main port to requests for the user-content host.
  That host must differ from the app's by host name, not only by port.
- The image follows the platform's `PORT` (it sets
  `RUNBOOK_LISTEN_PORT_FROM_ENV=1`); it no longer sets `RUNBOOK_LISTEN_ADDR`.
- New: `/health/live` and `/health/ready`, graceful shutdown on SIGTERM
  (`RUNBOOK_SHUTDOWN_TIMEOUT_SECS`, default 8), `RUNBOOK_LOG_FORMAT=json`,
  `RUNBOOK_AUTH_DATABASE_POOL_SIZE`, Cloud SQL Unix sockets.
- Migration `0031` adds `runbook.rate_window`: rate limits are shared by
  every instance on the database.

See `deploy/platforms.md`.
