#!/usr/bin/env bash
# The full local check set for the native pilot (Gate D).
#
#   scripts/check.sh                       # everything except the Postgres suite
#   DATABASE_URL=postgres://... scripts/check.sh   # plus the Postgres suite
#
# Steps, in order (the first failure stops the run):
#   1. shell syntax: `bash -n` on this script and every pilot/smoke script
#      and the UPD1 update and release scripts, plus shellcheck on those
#      (deploy/update.sh, its smoke test, scripts/release/binaries.sh) when
#      shellcheck is installed;
#   1b. migration safety (UPD1): `node scripts/check-migrations.mjs`, the
#      expand/contract rule for new PostgreSQL
#      migrations (a DROP, RENAME, type change, new NOT NULL or constraint
#      needs a `-- contract(unused-since X.Y.Z): ...` annotation naming an
#      older release; see CONTRIBUTING.md), and its tests and the release
#      scripts' (scripts/tests/);
#   Sandbox helper: Go vet for both release architectures and tests on Linux.
#   2. cargo fmt --all -- --check;
#   3. cargo clippy --workspace --all-targets --locked -- -D warnings;
#   4. cargo test --workspace --locked (Postgres tests are #[ignore]d);
#   5. when DATABASE_URL is set: cargo test --workspace --locked -- --ignored
#      (only the #[ignore]d Postgres tests; step 4 ran the rest), after
#      building auth/dist, which the real sign-in test runs (AUTH5);
#   6. Build the browser compiler and runner redactor for WebAssembly.
#   7. Test and check formatting for the maintained CEL fork.
#
# Postgres suite (step 5): tests use OWNED databases only. Each test creates
# its own `rb_test_*` database with CREATE DATABASE, works only there and
# drops it afterwards, so DATABASE_URL must name a role that may create
# databases on a server you own (a local or CI Postgres 14+). Never point it
# at a shared or production server. Each fixture's stores and server share
# one pool of 4 connections (tests/support/database.rs in the store crate),
# plus maintenance and admin connections, so a fixture stays near six
# backends and Postgres's default 100 covers a full run. If you still see
# `too many clients` or spurious 503s (a busy shared server, or another
# suite running at the same time), raise `max_connections` or set
# CHECK_PG_TEST_THREADS (for example 4) to pass `--test-threads` to step 5.
#
# Needs the toolchain from rust-toolchain.toml (it includes the wasm target);
# the native/Wasm parity tests also use `node` when it is installed.
set -euo pipefail

cd "$(dirname "$0")/.."

step() {
  echo
  echo "==> $*"
}

step "Shell syntax (bash -n)"
for script in scripts/*.sh scripts/release/*.sh examples/pilot/*.sh deploy/smoke/*.sh deploy/*.sh; do
  [ -e "$script" ] || continue
  bash -n "$script"
  echo "    $script"
done
if command -v shellcheck >/dev/null 2>&1; then
  shellcheck -x deploy/update.sh deploy/smoke/update.sh scripts/release/binaries.sh
  echo "    shellcheck: deploy/update.sh deploy/smoke/update.sh scripts/release/binaries.sh"
else
  echo "    shellcheck not installed: skipped"
fi

step "Sandbox helper (Go vet and tests)"
helper="$PWD/runner/packages/sandbox-ctl/helper"
helper_checks='GOOS=linux GOARCH=amd64 go vet ./... &&
               GOOS=linux GOARCH=arm64 go vet ./... &&
               go test ./...'
if [ "$(uname -s)" = Linux ] && command -v go >/dev/null 2>&1; then
  (cd "$helper" && sh -ec "$helper_checks")
elif command -v docker >/dev/null 2>&1 && docker info >/dev/null 2>&1; then
  docker run --rm -v "$helper:/src:ro" -w /src golang:1.23-bookworm \
    sh -ec "$helper_checks"
else
  echo "    Sandbox helper checks skipped: need Go on Linux or a running Docker engine"
fi

step "Migration safety (expand/contract, UPD1)"
node scripts/check-migrations.mjs
node --test scripts/tests/

step "Formatting"
cargo fmt --all -- --check

step "Clippy (strict)"
cargo clippy --workspace --all-targets --locked -- -D warnings

step "Workspace tests"
# shellcheck source=scripts/function-test-env.sh
source scripts/function-test-env.sh
cargo test --workspace --locked

if [ -n "${DATABASE_URL:-}" ]; then
  # AUTH5: tests/auth_service.rs signs in through the real auth service.
  step "Auth service bundle for the Postgres suite (auth/dist)"
  (cd auth && npm ci --ignore-scripts --no-audit --no-fund && npm run build)
  step "Postgres suite (owned databases only)"
  if [ -n "${CHECK_PG_TEST_THREADS:-}" ]; then
    cargo test --workspace --locked -- --ignored --test-threads "$CHECK_PG_TEST_THREADS"
  else
    cargo test --workspace --locked -- --ignored
  fi
else
  step "Postgres suite skipped: DATABASE_URL is not set"
fi

step "WebAssembly: browser compiler and runner redactor"
cargo build -p runbook-web-wasm -p runbook-redact-wasm --lib --locked --target wasm32-unknown-unknown

step "Maintained CEL fork"
cargo test --manifest-path vendor/cel-core/Cargo.toml --locked
cargo fmt --manifest-path vendor/cel-core/Cargo.toml -- --check

step "All checks passed"
