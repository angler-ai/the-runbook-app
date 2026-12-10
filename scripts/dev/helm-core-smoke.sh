#!/usr/bin/env bash
# Run only against a fresh disposable cluster.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${KUBECONFIG:?point KUBECONFIG at the disposable kind cluster}"
: "${CORE_IMAGE:?supply the core image pinned by digest}"
chart=deploy/helm/runbook
tmp=$(mktemp -d)
forward=
cleanup() {
  if [[ -n "$forward" ]]; then
    kill "$forward" 2>/dev/null || true
    wait "$forward" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT

kubectl create namespace runbook-db
kubectl create namespace runbook-edge
kubectl create namespace runbook
kubectl label namespace runbook pod-security.kubernetes.io/enforce=restricted
password=$(openssl rand -hex 24)
kubectl -n runbook-db create secret generic postgres --from-literal=password="$password"
kubectl apply -f "$chart/fixtures/postgres.yaml"
kubectl -n runbook create secret generic core-db \
  --from-literal=url="postgresql://postgres:$password@postgres.runbook-db.svc.cluster.local:5432/runbook?sslmode=disable"
kubectl -n runbook create secret generic core-keys \
  --from-literal=RUNBOOK_AUTH_SECRET="$(openssl rand -hex 32)" \
  --from-literal=RUNBOOK_WEBHOOK_SECRET_KEY="$(openssl rand -base64 32)"
kubectl -n runbook create secret generic broken-db --from-literal=url='invalid-db-url'
kubectl -n runbook-db rollout status deployment/postgres --timeout=120s

args=("$chart" --namespace runbook -f "$chart/fixtures/core-smoke-values.yaml" --set-string "global.images.core=$CORE_IMAGE")
helm upgrade --install smoke "${args[@]}" --wait --timeout 4m

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj /CN=runbook.example.test \
  -addext subjectAltName=DNS:runbook.example.test -out "$tmp/tls.crt" -keyout "$tmp/tls.key" 2>/dev/null
kubectl -n runbook-edge create secret tls tls-origin --cert="$tmp/tls.crt" --key="$tmp/tls.key"
kubectl apply -f "$chart/fixtures/tls-origin.yaml"
kubectl -n runbook-edge rollout status deployment/tls-origin --timeout=120s
kubectl -n runbook-edge port-forward deployment/tls-origin :8443 >"$tmp/forward" 2>&1 &
forward=$!
for ((attempt=0; attempt<30; attempt++)); do
  port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) ->.*/\1/p' "$tmp/forward")
  if [[ -n "$port" ]]; then break; fi
  sleep 1
done
health() {
  curl --fail --silent --show-error --max-time 10 --cacert "$tmp/tls.crt" \
    --connect-to "runbook.example.test:443:127.0.0.1:$port" "https://runbook.example.test${1:-/health/ready}" > /dev/null
}
health
health /
before=$(kubectl -n runbook get deploy smoke-runbook-core -o jsonpath='{.metadata.generation}')
if helm upgrade smoke "${args[@]}" --set core.database.url.name=broken-db --set core.revision=failed --timeout 60s; then
  echo "migration with invalid database credentials unexpectedly succeeded" >&2
  exit 1
fi
kubectl -n runbook wait --for=condition=Failed job/smoke-runbook-core-migrate --timeout=30s
test "$before" = "$(kubectl -n runbook get deploy smoke-runbook-core -o jsonpath='{.metadata.generation}')"
health
echo "Core served HTTPS before and after the failed pre-upgrade hook."
