# Contributing

## Building the documentation bundle

Building the server, Worker, or API crate requires Node.js 22 or newer on
`PATH`. Cargo uses the same converter as the docs site to generate an
embedded bundle from `site/src/content/docs`. The converter uses Node's
standard library, and the running server needs only its compiled bundle.

## Licensing and the contributor agreement

The Runbook is owned by Angler AI, Inc. and licensed in two parts
([LICENSING.md](LICENSING.md)): AGPL-3.0-only for the server and apps,
Apache-2.0 for the language, API definitions and agent integrations.
Before a first pull request is merged, its author signs Angler AI's
contributor license agreement, which lets Angler AI license contributions
under both and relicense them later. The pull request's check links to it.

The full local check set is `scripts/check.sh` (see its header for what each
step runs and needs). This file holds the rules a change must follow that
the code alone does not show.

## Migrations: expand/contract

An update can be undone by running the previous release's code again
(`deploy/update.sh` restarts the previous image). The schema is **not** rolled back: the database
stays as the new release migrated it. That is only safe if every migration
keeps the previous release's code working. So:

1. **Expand freely.** A migration may add tables, columns (nullable, or
   `NOT NULL` with a `DEFAULT`), indexes, and triggers, and backfill data.
   The previous release ignores what it does not know.
2. **Contract in a later release.** Removing or reshaping something the code
   used takes two releases:
   - release R ships code that no longer reads or writes the old shape (it
     may still write both shapes while reading the new one);
   - a later release ships the migration that drops, renames or tightens it,
     annotated with R:

   ```sql
   -- contract(unused-since 0.3.0): 0.3.0 stopped reading run.legacy_note
   ALTER TABLE runbook.run DROP COLUMN legacy_note;
   ```

   The annotation sits on the comment line(s) right above the statement
   and names a release older than the one being built (the workspace
   version in `Cargo.toml`).

`scripts/check-migrations.mjs` (step "Migration safety" of `scripts/check.sh`)
enforces this for new files under
`crates/runbook-store-postgres/migrations/` and `auth/drizzle/pg/`. It
lexes PostgreSQL, splits statements outside quotes and dollar quoting,
and allows only what it can prove additive: creating tables (not TEMP, not `IF NOT EXISTS`, which may name an
existing one), indexes, views, schemas, sequences and types; `ADD COLUMN`
without inline constraints (nullable, or `NOT NULL` with a `DEFAULT`);
`INSERT`/`SELECT` calling only plain functions (`lower`, `coalesce`,
`now`...). Everything else is flagged:

- **contract** (needs `contract(unused-since X.Y.Z)`): every `DROP` (each
  name of a list), `RENAME`, every other `ALTER` (tables, indexes, schemas,
  types, sequences, views...), `CREATE OR REPLACE`, `REVOKE`, `DELETE`,
  `TRUNCATE`, `INSERT OR REPLACE` / `REPLACE INTO`, `UPDATE ... = NULL`,
  dynamic SQL (`DO`, `EXECUTE`, `CALL`), a call to any other function, and
  a new constraint or unique index on an existing table, except for the
  narrowly checked PostgreSQL additions below.
- **unprovable** (needs a contract annotation, or `-- expand-only: <why the
  previous release keeps working>`, which a reviewer then checks): creating
  a function, `WITH`, an `UPDATE` backfill, an upsert, a new enum value (see
  "New values"), any trigger on an existing table, DDL named inside a
  string, and any statement the check does not know. `expand-only` never
  covers a statement whose text (strings and bodies too) names `DROP`,
  `DELETE`, `TRUNCATE`, `ALTER` or `RENAME`, with two PostgreSQL exceptions
  for a single additive `ALTER TABLE` action. A new text column's literal
  default must appear in its own `CHECK (column IN (...))` list, or a new
  `UNIQUE` column list must include the unchanged primary key established by
  the original table definition. Both require an `expand-only` reason.

Tables (and views and indexes) created earlier in the same file are new,
matched by kind and by qualified name with its quoting and case
(`scratch.run` is not `runbook.run`, `"Run"` is not `run`), so changing or
dropping them is free (a SQLite table rebuild's new table). A dropped index
or trigger counts as replaced only when the file creates it again as the
same kind on the same table with the same uniqueness and columns (index) or
timing and event (trigger) as in the earlier migration that defined it.
Every trigger body is read, a new table's too: a body that changes the
schema, calls a non-plain function or writes a table the file did not
create is flagged.

The check guards against honest mistakes and cheap tricks; review and CI,
not this script, stand between the database and a determined author. It
does not flag statements that are safe but slow: `VACUUM FULL`, `REINDEX`
or a plain `CREATE INDEX` on a large table lock it while the update runs
(prefer `CREATE INDEX CONCURRENTLY` in Postgres).

**One annotation grammar**, at the start of the line, exactly:
`-- contract(unused-since X.Y.Z): <reason>` and `-- expand-only: <reason>`.
The check rejects anything that looks like one but is not (another case,
indentation, missing spaces or reason); every parser of the rollback floor
(the check and the server's build script)
reads only this form, and `scripts/tests/fixtures/floor-annotations.sql`
keeps them in agreement.
Once releases are tagged, `unused-since` must name one that exists. The
files that existed when the rule arrived are listed in the script's
`BASELINE` and are not checked; never add a file to it.

**The rollback floor** is the newest `unused-since` across the server and
sign-in migrations. An older installation needs `deploy/update.sh
--restore-backup` to update. For a change the migrations do not show, set
`[workspace.metadata.runbook] rollback-floor = "X.Y.Z"` in `Cargo.toml`.
`runbook-server --version` and the image label
`ai.angler.runbook.rollback-floor` report it.

Never edit an applied migration. The server checks the recorded SHA-256 and
reports `postgres.migration_history_mismatch` if a file changed. Add a new
numbered file. The server reports the schema in `/v1/meta` and refuses to
serve a newer schema unless `RUNBOOK_ALLOW_NEWER_SCHEMA=true` for rollback.

## New values

A store reads a closed set of values for a status, a kind or a role and
refuses one it does not know. After a rollback the previous release reads rows the newer
one wrote, including during its health check, so:

- a new value is **read-tolerant one release before it is written**: release
  R reads (or safely ignores) it, release R+1 may write it;
- if a value must be written in the release that introduces it, set
  `rollback-floor` to that release (above): older code is then refused a
  rollback onto it;
- a migration adding an enum value (`ALTER TYPE ... ADD VALUE`) is
  `expand-only` only when the previous release already reads it.

Every release's notes repeat this as a checklist item.

## Internal contract with the sign-in service

The api (Worker or native server) and the sign-in service call each other
(`POST /internal/session`, `POST /internal/can-register`). During an update
or a rollback they run adjacent releases for a moment, so these shapes only
grow: fields may be added, none removed, renamed or retyped.
`api/internal/` records each version, and tests on both sides read every
file there (see its README).

## Releases

One version number covers every binary: `[workspace.package]
version` in `Cargo.toml`. `runbook-server --version` (with the schema and
rollback floor), `runbook --version` (and `runbook version`, which also asks
the server) and `/v1/meta` report it.

To release: run `node scripts/release/release.mjs sync-versions X.Y.Z`
(then `cargo update -w`), rename `## Unreleased` in `docs/release-notes.md`
(operator notes, newest first) to `## X.Y.Z`, merge to main, and push the tag
`vX.Y.Z`; the release notes include that section.
`.github/workflows/release.yml` then runs two jobs. `build` (read-only)
refuses a tag that does not match `Cargo.toml` or whose commit is not on
`main`, builds the image for amd64 and arm64 into an OCI archive, the CLI and
server binaries, the notes (schema, rollback floor, new
migrations per store, contract migrations, the new-values checklist,
changes) and `SHA256SUMS`, and pushes nothing. `publish` pushes the image
to `ghcr.io/angler-ai/runbook:X.Y.Z` by digest, attests the image and
every asset (`actions/attest-build-provenance`), creates the GitHub
Release, and only then moves `X.Y` and `latest` (when newest). The update
scripts verify those attestations (`gh attestation verify`), which GitHub
offers for public repositories: the repository goes public before the
first public release. They pin the signer workflow
(`angler-ai/the-runbook-app/.github/workflows/release.yml`) and the source ref
(`refs/tags/vX.Y.Z`), so another workflow, or `release.yml` run for a tag on
another commit, cannot vouch for a release. Turn on in the repository's
settings: a tag ruleset for `v*` (only maintainers create release tags;
none is moved or deleted) and a `publish` environment that only `v*` tags
may use, with required reviewers. `publish` holds the write tokens: on a
persistent self-hosted runner it shares a machine with `build`, so give it
an ephemeral or separate runner, or GitHub's runners once the repository is
public. While it is private the workflow runs on the default
self-hosted runner (it needs docker with buildx, skopeo, gh and git). Every
step is a script you can run locally: `node scripts/release/release.mjs
sync-versions|check-tag|image-tags|floor|notes|oci-digest|checksums`
and `scripts/release/binaries.sh`. The workflow refuses a release whose
package versions disagree or whose exact release-notes section is missing.

`deploy/update.sh` installs these releases
(or build a tag from a checkout with `--source git` / `--source checkout`).

### Single-server CLI compatibility

Every single-server CLI release must keep `runbook server __interfaces --json`.
It returns an object with `update` and `bundle` arrays of supported positive
integer interface versions. Callers ignore additional keys and select the
highest common version of each interface. Keep supporting the previous
release's interface versions and document any required intermediate upgrade.

- Update v1 uses `server __update-v1 --data-dir PATH --to X.Y.Z` to prepare
  the target and adds `--backup ID` to activate it. The caller owns the
  installation lock and passes the shared descriptor as
  `RUNBOOK_UPDATE_LOCK_FD`. Preparation leaves the running release alone.
  Activation requires the recorded verified backup and a quiesced serving
  stack. It sets the recovery marker before migration and commits the new
  version after readiness. Keep the v1 database service names `postgres`
  and `runner-postgres` and their PostgreSQL custom dump formats.
- Bundle v1 uses `server __bundle`. Its JSON has integer `version: 1`,
  the `images` object with its own release version, and the string fields
  `compose`, `caddy_service`, `caddyfile`, and `init_role`. Readers ignore
  additional fields. Later bundle interfaces use `server __bundle-vN`.
- Keep the meaning and types of the v1 `install.json` fields. The strings
  `id` and `project` identify the install and Compose project, `version`
  identifies the active release in `releases/<version>/`, `origin` is the
  public base URL and `owner_email` is the enrolled owner's email. The
  `networks` object records subnet octets and the boolean `secrets_staged`
  records whether initial secrets were staged. The nullable strings
  `last_verified_backup` and `recovery_backup` identify the last verified
  backup and the backup required for recovery, respectively. A null or
  absent recovery field permits normal operation. Preserve unknown fields
  when writing lifecycle state. The optional integer `port` is the published
  loopback port. A missing field defaults to 8080 for loopback installs.

- Public lifecycle commands use the cached executable at
  `releases/<version>/runbook` when invoked with a different CLI version.
  Preserve the command-line arguments and transfer the held lock through
  `RUNBOOK_SERVER_LOCK_FD` on exec. The cached worker commands
  `__restore-v1 --data-dir PATH --backup ID [--confirm-install ID]` and
  `__restart-v1 --data-dir PATH` use `RUNBOOK_UPDATE_LOCK_FD`. Restore
  runs in the backup release and restart runs in the installed release.
