#!/usr/bin/env bash
# Load an image archive into the disposable kind cluster under a digest
# reference, so a checkout's image can stand in for a published one.
#   helm-load-image.sh NAME ARCHIVE    prints example.invalid/NAME@sha256:...
set -euo pipefail
name=example.invalid/${1:?image name}
archive=${2:?docker or OCI archive}
cluster=${KIND_CLUSTER_NAME:-runbook-helm}
reference=
for node in $(kind get nodes --name "$cluster"); do
  # Forget an earlier build, so the printed digest is this archive's.
  docker exec "$node" ctr --namespace k8s.io images list -q | { grep "^$name@sha256:" || true; } |
    xargs -r docker exec "$node" ctr --namespace k8s.io images rm >/dev/null
  docker exec -i "$node" ctr --namespace k8s.io images import --digests --base-name "$name" - < "$archive" >/dev/null
  reference=$(docker exec "$node" ctr --namespace k8s.io images list -q | grep "^$name@sha256:" | tail -n 1)
done
[[ -n "$reference" ]] || { echo "no digest reference for $name" >&2; exit 1; }
echo "$reference"
