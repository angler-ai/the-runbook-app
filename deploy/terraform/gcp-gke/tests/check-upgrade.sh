#!/usr/bin/env bash
# Run after terraform init, with Terraform 1.14+ for shared test state.
# Pass the pre-upgrade Git revision as the first argument.
set -euo pipefail
cd "$(dirname "$0")/.."
root=$(git rev-parse --show-toplevel)
fixture=$(mktemp -d)
trap 'rm -rf "$fixture"' EXIT
mkdir "$fixture/old" "$fixture/tests"
git -C "$root" archive "${1:-a175726c}:deploy/terraform/gcp-gke" | tar -xf - -C "$fixture/old"
cp ./*.tf .terraform.lock.hcl "$fixture/"
# Use the same mocked providers and enrolled runner as the migration tests.
sed '/^run "/,$d' tests/migrations.tftest.hcl > "$fixture/tests/upgrade.tftest.hcl"
cat >> "$fixture/tests/upgrade.tftest.hcl" <<'HCL'
run "baseline" {
  command   = apply
  state_key = "installation"
  module {
    source = "./old"
  }
  variables {
    sql_deletion_protection = true
  }
}

run "upgrade" {
  command   = plan
  state_key = "installation"
  variables {
    sql_deletion_protection = true
  }
}
HCL
terraform -chdir="$fixture" init -backend=false -lockfile=readonly -plugin-dir="$PWD/.terraform/providers"
terraform -chdir="$fixture" test -json -verbose > "$fixture/result" || {
  grep '"type":"diagnostic"' "$fixture/result" >&2
  exit 1
}
python3 - "$fixture/result" <<'PY'
import json
import sys

events = [json.loads(line) for line in open(sys.argv[1])]
plan, = [event["test_plan"] for event in events if event["type"] == "test_plan"]
resources = {r["address"]: r["change"] for r in plan["resource_changes"] if r["mode"] == "managed"}
checks = {"terraform_data.core_migration", "terraform_data.runner_migration[0]"}
if {a for a,c in resources.items() if c["actions"] == ["create"]} != checks:
    sys.exit("Only the two local migration checks should be new")
for address, change in resources.items():
    if address in checks:
        continue
    if change["actions"] not in (["no-op"], ["update"]):
        sys.exit(f'Unexpected {change["actions"]} for {address}')
for job in ("kubernetes_manifest.migration_job", "kubernetes_manifest.runner_database_migration[0]"):
    change = resources[job]
    if change["before"]["manifest"] != change["after"]["manifest"]:
        sys.exit(f"Job manifest changed for {job}")
print(f"{len(resources)} managed resources, only 2 local checks added, no destroys, both Job manifests unchanged.")
PY
