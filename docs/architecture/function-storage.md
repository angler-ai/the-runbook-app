# Native function storage

The function catalog and operation receipts are scoped to the organization and
project. The PostgreSQL adapters and the in-memory conformance adapters implement
the same ports. Validate and authorize requests before entering these ports.

## Authoring and publication

Use `runbook_core::function_store::FunctionStore` on the scoped execution or
authoring store. `function_heads` returns immutable contract projections,
`function_versions` pages history by ordinal and `function_source` reads bytes
by exact ID, ordinal and digest. `function_usage` returns numbered runbook
version and node links. Filter links by runbook read access and deduplicate
runbook IDs when presenting a used-by count.

Validate uploads with the phase 0 syntax validator. Pass the validated
`FunctionLibraryEntry`, source and expected current pin as a `FunctionUpload`.
An absent expected pin expects a new name. Use `prepare_function_version` to
predict the version during review, then call `put_function` with a
principal-scoped `FunctionReplay`. Hash the stable request for the replay
fingerprint. Generate a stable function ID on creation and preserve it on
subsequent versions. An identical current head returns its existing version.
Upload replay records protect their versions for 24 hours.

Pass the reviewed `function_policy_revision` with a `PreparedPublication`.
The publication transaction compares the draft and policy revisions and checks
the snapshot's library pins against current heads. The compiler puts exact
runtime, Environment and binding pins in the snapshot. Authoring and admission
must recheck live runner and binding authorization before publication.

## Git push review

Call `GitSyncStore::commit_git_dependencies` for an upgraded submission.
`GitDependencies` keys functions and skill directories by their canonical
project-relative paths. Each candidate supplies the head expected at approval,
or expected absence. Use those exact candidates for compilation. Functions
include the project function policy revision. The store incorporates dependency
paths and digests into the Git position and request replay checks.

Pending candidates and deduplicated bodies remain private to the review.
`git_review_dependencies` reads that review's bytes for an authorized caller.
Use the original `Decide` operation for approval. Promotion rechecks catalog and
dependency heads and commits the dependency metadata, numbered runbooks, audit
and replay together. Function-bearing submissions require a pending human review
under either Git approval policy. Terminal candidate bodies follow the Git
review retention window.

## Operation receipts

Use `runbook_core::operation_receipts::OperationReceiptStore` on the scoped
execution store. The trusted caller generates the initial random project secret,
evaluates the key and computes the canonical operation fingerprint. Storage
keeps the HMAC and fingerprint. The owner carries the execution, step run,
claim ID, generation and actor.

- Use `reserve_operation_with_claim` to commit a new claim and its receipt
  together. `reserve_operation` operates with an existing active claim.
  Waiting, replay and unknown-outcome decisions leave new claims uncommitted.
- The gateway must receive a successful `advance_operation(Send)` before
  forwarding. Retrying a send request cannot grant a second authorization.
  Confirm the matching observed exchange with `advance_operation(Confirm)`.
- Use `complete_operation` with the normal execution commit and validated
  outputs. The same transaction records success and the receipt outputs.
  An exact authenticated report retry returns the committed sequence.
- Use `get_operation`, `list_operations` and `resolve_operation` for authorized
  status and operator resolution. The caller verifies operator privileges
  and provider evidence. No-effect resolution additionally requires an
  inactive old claim in storage.

A completed receipt that has aged out retains its deduplication key. Expired
leases with an unconfirmed send move to `outcome_unknown`. Confirmed claims can
recover with read-only access, subject to current admission authorization.

## Backup and retention

Native public archives include the function library and derive usage links from
compiled snapshots on restore. Ordinary portable imports disable functions. Keyed steps or omitted receipt
history trigger a write block pending reconciliation.

Native project exports use `export_project_with_receipts` to write
`receipts.protected.json` when the project has receipt state or keyed steps.
Native import checks that file against the archive manifest and passes it to
`import_project_with_receipts`. Keep the archive and its sidecar together on
encrypted, access-controlled storage. The sidecar contains the deduplication
secret and receipts. Restore clears lease owners, converts `sending` to
`outcome_unknown`, preserves an earlier reconciliation block and leaves the
function beta disabled.

When restoring a portable copy without the sidecar, a project admin can clear
the write block from project settings with **Reconcile imported receipts** after
verifying the prior provider operations. The action records the admin's reason
and time. Function beta opt-in and runner group selection use the policy form.

The native retention job sweeps expired receipt details, draft test payloads
and results, upload replay records and eligible function history. It preserves
head versions, versions pinned by snapshots and receipt deduplication records.
The draft-test table retains the current UTC day's accounting rows after their
payloads expire.

Migration `0061` builds the unique index and scans the table to validate
the new `target_kind` check while holding an `ACCESS EXCLUSIVE` lock on
`webhook_delivery`. PostgreSQL holds that lock until the migration
transaction commits, blocking reads and writes. The time grows with the
number of rows and the size of the data and indexes.

In two local PostgreSQL 16 Docker runs with one million synthetic
deliveries (558 MB of table data and 244 MB of existing indexes), the
unique index build took 1.38 to 1.47 seconds and the check scan took 0.14
seconds. The full locked portion of the migration took about 1.6 to 1.7
seconds per million rows in this fixture, with no competing traffic and
`fsync` off. Measure on a copy of the production table and its indexes to
size the maintenance window. Drain webhook writers before applying the
migration on a large delivery log. The migration runner applies each
schema batch transactionally, so it cannot build this index concurrently.

## Function capacity

Both limits are unset by default. Upgrade every server before enabling
limits. Existing claims made without admission tracking finish normally
and do not count toward a newly enabled limit. Organization owners and
admins can set a positive whole number in Project settings under
Concurrent functions. Clear the field to remove the project limit.

Use the server's database configuration to show, set or clear the shared
installation ceiling.

```sh
runbook-server function-limit
runbook-server function-limit 20
runbook-server function-limit clear
```

All replicas read
the same settings. At claim time a transaction lock serializes admissions
and lease extensions. The queue orders requests by first claim attempt and
skips projects at capacity. A waiting ticket expires after eight seconds
without another poll. The next poll removes released or expired holders.
A queued step has no claim and its task deadline resumes at claim time.
The run deadline and the webhook delivery lifetime still apply. Existing
per-subscription and project webhook guards also apply. Upgrade all servers
before enabling this feature so older workers cannot bypass admission or
replay a capacity wait with old deadline semantics.
