#!/usr/bin/env bash
# Exercise the native authoring API on the image's bundled validators.
# An optional release OCI archive selects the native Docker engine platform.
if [ "$#" -eq 1 ]; then
  RUNBOOK_SMOKE_IMAGE="runbook-function-validation:$$"
  RUNBOOK_SMOKE_SKIP_BUILD=1
fi
source "$(dirname "$0")/lib.sh"

if [ "$#" -eq 1 ]; then
  remove_smoke_image() { docker image rm "$RUNBOOK_IMAGE"; }
  SMOKE_EXTRA_CLEANUP=remove_smoke_image
  arch=$(docker version --format '{{.Server.Arch}}')
  skopeo --override-os linux --override-arch "$arch" copy \
    "oci-archive:$1" "docker-daemon:$RUNBOOK_IMAGE"
fi

ensure_image
up
bootstrap_owner
port=$(compose port server 8080 | sed 's/.*://')
python3 -I - "$port" <<'PY'
import json
import os
import sys
import urllib.request

url = f"http://127.0.0.1:{sys.argv[1]}/v1/validate"

def validate(profile, script):
    source = f"""apiVersion: therunbook.app/v1
kind: Runbook
metadata: {{id: validator-smoke, title: Validator smoke}}
spec:
  steps:
    - id: check
      timeout: 10s
      run:
        runtime: {profile}
        script: |
          {script}
"""
    request = urllib.request.Request(
        url,
        data=json.dumps({"source": source}).encode(),
        headers={
            "Authorization": "Bearer " + os.environ["RUNBOOK_TOKEN"],
            "Content-Type": "application/json",
        },
    )
    with urllib.request.urlopen(request, timeout=10) as response:
        return json.load(response)["diagnostics"]

for profile in ("python@3.12", "python@3.13", "node@24", "node@26"):
    # Each samples syntax that preceded the selected release and would
    # raise an exception at runtime. Validation must only compile or parse.
    script = (
        "raise RuntimeError('validation must never execute this')"
        if profile.startswith("python")
        else "throw new Error('validation must never execute this' as string);"
    )
    diagnostics = validate(profile, script)
    assert not diagnostics, (profile, diagnostics)
    diagnostics = validate(profile, "const =" if profile.startswith("node") else "def :")
    assert [d["code"] for d in diagnostics] == ["spec.function_syntax"], (profile, diagnostics)
    print(f"{profile}: valid source accepted and malformed source rejected")
PY
