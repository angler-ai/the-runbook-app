#!/usr/bin/env bash
# Retry first writes to a GHCR package. A new package can briefly reject
# writes as permission_denied, which skopeo treats as a permanent error.
set -euo pipefail

delay=2
for attempt in 1 2 3 4 5 6; do
  if skopeo copy --all --preserve-digests "$@"; then
    exit 0
  else
    status=$?
  fi
  if [ "$attempt" -eq 6 ]; then
    exit "$status"
  fi
  echo "Image upload attempt $attempt failed; retrying in ${delay}s." >&2
  sleep "$delay"
  delay=$((delay * 2))
done
