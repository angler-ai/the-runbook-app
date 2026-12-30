#!/usr/bin/env bash
# Run after helm-core-smoke.sh on the same disposable kind cluster.
set -euo pipefail
umask 077
cd "$(dirname "$0")/../.."
: "${KUBECONFIG:?set a dedicated kind kubeconfig}"
: "${CORE_IMAGE:?supply the candidate core digest}"
: "${RUNNER_IMAGE:?supply the candidate runner digest}"
: "${SANDBOX_IMAGE:?supply the candidate sandbox digest}"
: "${FUNCTION_IMAGE:?supply the candidate Python 3.12 function digest}"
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

release=enrolled
owner=owner@example.test
host=enrolled-origin.runbook-edge.svc.cluster.local
origin=https://$host:8443
isolation=${SANDBOX_ISOLATION:-gvisor}
export NODE_FUNCTION_IMAGE=${NODE_FUNCTION_IMAGE:-}
export CORE_IMAGE RUNNER_IMAGE SANDBOX_IMAGE FUNCTION_IMAGE
kubectl create namespace enrolled
kubectl label namespace enrolled pod-security.kubernetes.io/enforce=restricted
kubectl create namespace enrolled-sandboxes
kubectl label namespace enrolled-sandboxes pod-security.kubernetes.io/enforce=restricted
kubectl apply -f - <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: baseline-deny, namespace: enrolled-sandboxes}
spec: {podSelector: {}, policyTypes: [Ingress, Egress]}
YAML
if [[ "$isolation" == gvisor ]]; then
  kubectl apply -f - <<'YAML'
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: {name: gvisor}
handler: runsc
YAML
fi

if [[ -n "${RUNBOOK_BIN:-}" ]]; then
  "$RUNBOOK_BIN" runner secrets generate --target kubernetes --release "$release" --namespace enrolled \
    --owner-email "$owner" --out-dir "$tmp/bundle"
else
  docker run --rm --user "$(id -u):$(id -g)" -v "$tmp:/private" --entrypoint /usr/local/bin/runbook "$CORE_IMAGE" \
    runner secrets generate --target kubernetes --release "$release" --namespace enrolled \
    --owner-email "$owner" --out-dir /private/bundle
fi
kubectl create -f "$tmp/bundle/secrets.json"

sql() { kubectl -n runbook-db exec -i deploy/postgres -- psql -U postgres -v ON_ERROR_STOP=1 "$@"; }
core_pw=$(openssl rand -hex 24)
owner_pw=$(openssl rand -hex 24)
api_pw=$(openssl rand -hex 24)
vault_pw=$(openssl rand -hex 24)
# All databases and roles here live in the disposable fixture.
sql -d postgres >/dev/null <<SQL
CREATE ROLE enrolled_core LOGIN PASSWORD '$core_pw';
CREATE ROLE enrolled_owner LOGIN CREATEROLE CONNECTION LIMIT 3 PASSWORD '$owner_pw';
CREATE ROLE enrolled_api LOGIN CONNECTION LIMIT 12 PASSWORD '$api_pw';
CREATE ROLE enrolled_vault LOGIN CONNECTION LIMIT 8 PASSWORD '$vault_pw';
ALTER ROLE enrolled_owner SET idle_in_transaction_session_timeout='15s';
ALTER ROLE enrolled_api SET idle_in_transaction_session_timeout='15s';
ALTER ROLE enrolled_vault SET idle_in_transaction_session_timeout='15s';
CREATE DATABASE enrolled_core OWNER enrolled_core;
CREATE DATABASE enrolled_runner OWNER enrolled_owner;
REVOKE CONNECT ON DATABASE enrolled_core FROM PUBLIC;
SQL
pg=postgres.runbook-db.svc.cluster.local:5432
kubectl -n enrolled create secret generic enrolled-core-db \
  --from-literal="url=postgresql://enrolled_core:$core_pw@$pg/enrolled_core?sslmode=disable"
kubectl -n enrolled create secret generic enrolled-runner-owner \
  --from-literal="url=postgresql://enrolled_owner:$owner_pw@$pg/enrolled_runner?sslmode=disable"
kubectl -n enrolled create secret generic enrolled-runner-api \
  --from-literal="url=postgresql://enrolled_api:$api_pw@$pg/enrolled_runner?sslmode=disable"
kubectl -n enrolled create secret generic enrolled-runner-vault \
  --from-literal="url=postgresql://enrolled_vault:$vault_pw@$pg/enrolled_runner?sslmode=disable"

openssl req -x509 -newkey rsa:2048 -nodes -days 1 -subj "/CN=$host" \
  -addext "subjectAltName=DNS:$host" -out "$tmp/tls.crt" -keyout "$tmp/tls.key" 2>/dev/null
kubectl -n runbook-edge create secret tls enrolled-origin --cert="$tmp/tls.crt" --key="$tmp/tls.key"
kubectl -n enrolled create secret generic enrolled-origin-ca --from-file=ca.crt="$tmp/tls.crt"
dns_ip=$(kubectl -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}')
cat > "$tmp/nginx.conf" <<NGINX
server {
  listen 8443 ssl;
  ssl_certificate /tls/tls.crt;
  ssl_certificate_key /tls/tls.key;
  resolver $dns_ip valid=2s ipv6=off;
  location / {
    set \$upstream enrolled-runbook-core.enrolled.svc.cluster.local:8080;
    proxy_pass http://\$upstream;
    proxy_set_header Host \$http_host;
    proxy_set_header X-Forwarded-Proto https;
    proxy_http_version 1.1;
    proxy_buffering off;
  }
}
NGINX
kubectl -n runbook-edge create configmap enrolled-origin --from-file=default.conf="$tmp/nginx.conf"
kubectl apply -f - <<'YAML'
apiVersion: apps/v1
kind: Deployment
metadata: {name: enrolled-origin, namespace: runbook-edge}
spec:
  replicas: 1
  selector: {matchLabels: {app: enrolled-origin}}
  template:
    metadata: {labels: {app: enrolled-origin}}
    spec:
      containers:
        - name: nginx
          image: nginx:1.28-alpine
          ports: [{name: https, containerPort: 8443}]
          readinessProbe: {tcpSocket: {port: https}}
          volumeMounts:
            - {name: config, mountPath: /etc/nginx/conf.d, readOnly: true}
            - {name: tls, mountPath: /tls, readOnly: true}
      volumes:
        - name: config
          configMap: {name: enrolled-origin}
        - name: tls
          secret: {secretName: enrolled-origin}
---
apiVersion: v1
kind: Service
metadata: {name: enrolled-origin, namespace: runbook-edge}
spec:
  selector: {app: enrolled-origin}
  ports: [{port: 8443, targetPort: https}]
YAML
kubectl -n runbook-edge rollout status deploy/enrolled-origin --timeout=90s

export SMOKE_ORIGIN="$origin"
export SMOKE_API_IP=$(kubectl -n default get endpoints kubernetes -o jsonpath='{.subsets[0].addresses[0].ip}')
export SMOKE_API_PORT=$(kubectl -n default get endpoints kubernetes -o jsonpath='{.subsets[0].ports[0].port}')
node --input-type=module <<'JS' >"$tmp/values.json"
import { native } from './scripts/tests/fixtures/helm-values.mjs';
const e = process.env;
const value = {
  global: { images: { core: e.CORE_IMAGE, runner: e.RUNNER_IMAGE, sandbox: e.SANDBOX_IMAGE, functions: [{
    name: 'python@3.12', image: e.FUNCTION_IMAGE, status: 'available', default: true,
    pin: { environment_id: 'builtin:python@3.12', environment_version: 301, profile: 'python@3.12', release: '3.12.16', image_digest: e.FUNCTION_IMAGE.split('@')[1] },
    runtime: { profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3' },
  }, ...(e.NODE_FUNCTION_IMAGE ? [{
    name: 'node@26', image: e.NODE_FUNCTION_IMAGE, status: 'available', default: true,
    pin: { environment_id: 'builtin:node@26', environment_version: 301, profile: 'node@26', release: '26.8.1', image_digest: e.NODE_FUNCTION_IMAGE.split('@')[1] },
    runtime: { profile: 'node@26', release: '26.8.1', interpreter_path: '/usr/local/bin/node' },
  }] : [])] } },
  core: { origin: e.SMOKE_ORIGIN, database: { url: { name: 'enrolled-core-db', key: 'url' } } },
  runner: {
    coreCA: { name: 'enrolled-origin-ca', key: 'ca.crt' },
    sandbox: { namespace: 'enrolled-sandboxes' },
    database: {
      migrationUrl: { name: 'enrolled-runner-owner', key: 'url' }, apiUrl: { name: 'enrolled-runner-api', key: 'url' },
      schedulerUrl: { name: 'enrolled-runner-api', key: 'url' }, vaultUrl: { name: 'enrolled-runner-vault', key: 'url' },
      coreName: 'enrolled_core', name: 'enrolled_runner', rolePrefix: 'rb_enrolled', apiLogin: 'enrolled_api', vaultLogin: 'enrolled_vault',
      coreConnections: 36, connectionLimits: { api: 12, vault: 8, bootstrap: 3 },
    },
  },
  network: {
    dns: native.network.dns, clusterCIDRs: native.network.clusterCIDRs,
    database: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'runbook-db' } }, podSelector: { matchLabels: { app: 'postgres' } } }],
    apiServer: [{ ipBlock: { cidr: `${e.SMOKE_API_IP}/32` } }], apiServerPort: Number(e.SMOKE_API_PORT),
    edge: [{ namespaceSelector: { matchLabels: { 'kubernetes.io/metadata.name': 'runbook-edge' } }, podSelector: { matchLabels: { app: 'enrolled-origin' } } }],
  },
};
value.network.coreOrigin = value.network.edge;
console.log(JSON.stringify(value));
JS
args=(deploy/helm/runbook --namespace enrolled -f "$tmp/values.json" -f "$tmp/bundle/values.json")
if [[ "$isolation" == standard ]]; then
  # Without gVisor the default install must refuse to run and name the setting.
  helm upgrade --install "$release" "${args[@]}" --timeout 4m
  for ((attempt=1; attempt<=60; attempt++)); do
    if kubectl -n enrolled logs deploy/enrolled-runbook-sandbox-ctl --tail=20 2>/dev/null | grep -F 'runner.sandbox.isolation'; then break; fi
    if [[ "$attempt" == 60 ]]; then echo 'The default mode did not refuse a cluster without gVisor' >&2; exit 1; fi
    sleep 2
  done
  args+=(--set runner.sandbox.isolation=standard)
fi
helm upgrade --install "$release" "${args[@]}" --wait --timeout 4m
kubectl -n enrolled logs deploy/enrolled-runbook-sandbox-ctl | grep -F "sandbox isolation is $isolation"

core=(kubectl -n enrolled exec deploy/enrolled-runbook-core -c core)
"${core[@]}" -i -- runbook-server bootstrap --owner-email "$owner" --enrollment-plan-stdin \
  < "$tmp/bundle/enrollment.json" > "$tmp/replay.json"
yq -o=json '.native.claim_token = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA"' "$tmp/bundle/enrollment.json" > "$tmp/conflict.json"
if "${core[@]}" -i -- runbook-server bootstrap --owner-email "$owner" --enrollment-plan-stdin \
    < "$tmp/conflict.json" > "$tmp/conflict-output" 2>&1; then
  echo 'Conflicting enrollment unexpectedly succeeded' >&2
  exit 1
fi
grep -F 'bootstrap.enrollment_conflict' "$tmp/conflict-output"
"${core[@]}" -i -- runbook-server bootstrap --owner-email "$owner" --enrollment-plan-stdin \
  < "$tmp/bundle/enrollment.json" > "$tmp/replay-after-conflict.json"
cmp "$tmp/replay.json" "$tmp/replay-after-conflict.json"

kubectl -n runbook-edge port-forward deploy/enrolled-origin :8443 >"$tmp/forward" 2>&1 &
forward=$!
for ((attempt=0; attempt<30; attempt++)); do
  port=$(sed -n 's/^Forwarding from 127\.0\.0\.1:\([0-9]*\) ->.*/\1/p' "$tmp/forward")
  if [[ -n "$port" ]]; then break; fi
  sleep 1
done
signin=$("${core[@]}" -- runbook-server signin-link --owner-email "$owner")
[[ "$signin" == "$origin/sign-in/cli#token="* ]]
printf '{"token":"%s"}' "${signin##*#token=}" >"$tmp/signin.json"
unset signin
request=(curl --silent --show-error --max-time 20 --cacert "$tmp/tls.crt" --connect-to "$host:8443:127.0.0.1:$port")
"${request[@]}" --fail --cookie-jar "$tmp/session" -H "Origin: $origin" -H 'Content-Type: application/json' \
  --data-binary "@$tmp/signin.json" "$origin/api/auth/sign-in/cli" >"$tmp/redeemed"
"${request[@]}" --fail --cookie "$tmp/session" "$origin/api/auth/get-session" >"$tmp/session.json"
test "$(yq -r '.user.email' "$tmp/session.json")" = "$owner"
test "$("${request[@]}" -o /dev/null -w '%{http_code}' -H "Origin: $origin" -H 'Content-Type: application/json' \
  --data-binary "@$tmp/signin.json" "$origin/api/auth/sign-in/cli")" = 401

node scripts/dev/helm-enrolled-execution.mjs "$tmp" "$port"
test "$(sql -d enrolled_core -Atc "SELECT count(*) FROM runbook.function_invocation_attempt
  WHERE generation = 1 AND body::jsonb->>'failure' IS NULL AND body::jsonb->>'report_digest' IS NOT NULL")" = 1
test "$(sql -d enrolled_core -Atc "SELECT count(*) FROM runbook.function_invocation_read_audit WHERE allowed AND action = 'report'")" -ge 1

# Keep the original private plan until verification. Routine upgrades never
# read the enrollment Secret.
kubectl -n enrolled delete secret enrolled-runbook-enrollment
helm upgrade "$release" "${args[@]}" --wait --timeout 4m
echo 'Enrolled install, replay, conflict rejection, one-time owner sign-in and upgrade after Secret removal verified.'
