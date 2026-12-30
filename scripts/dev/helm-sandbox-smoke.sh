#!/usr/bin/env bash
# Exercise the controller's real Pod templates without an enrolled runner.
set -euo pipefail
cd "$(dirname "$0")/../.."
: "${KUBECONFIG:?point KUBECONFIG at the disposable kind cluster}"
: "${SANDBOX_IMAGE:?supply a published or candidate sandbox image digest}"
: "${RUNNER_IMAGE:?supply a published or candidate runner image digest}"
tmp=$(mktemp -d)
proxy=
cleanup() {
  if [[ -n "$proxy" ]]; then
    kill "$proxy" 2>/dev/null || true
    wait "$proxy" 2>/dev/null || true
  fi
  rm -rf "$tmp"
}
trap cleanup EXIT
export SANDBOX_ISOLATION=${SANDBOX_ISOLATION:-gvisor}
export SANDBOX_IMAGE RUNNER_IMAGE
export SANDBOX_RUNTIME_CLASS=runsc-isolated
export SANDBOX_PRIORITY_CLASS=trusted-pilot-runbook-sandbox
export CUSTOM_IMAGE="example.invalid/custom@${SANDBOX_IMAGE##*@}"
candidate_function=${FUNCTION_IMAGE:-}
export FUNCTION_IMAGE=${FUNCTION_IMAGE:-"example.invalid/function@${SANDBOX_IMAGE##*@}"}
export NODE_FUNCTION_IMAGE=${NODE_FUNCTION_IMAGE:-}
export UNAPPROVED_IMAGE="example.invalid/probe@${SANDBOX_IMAGE##*@}"
controller=system:serviceaccount:trusted:pilot-runbook-sandbox-ctl

kubectl create namespace trusted
kubectl label namespace trusted pod-security.kubernetes.io/enforce=restricted
kubectl create namespace isolated
kubectl label namespace isolated pod-security.kubernetes.io/enforce=restricted
kubectl -n isolated apply -f - <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: baseline-deny}
spec:
  podSelector: {}
  policyTypes: [Ingress, Egress]
YAML

runtime_class() {
  kubectl apply -f - <<YAML
apiVersion: node.k8s.io/v1
kind: RuntimeClass
metadata: {name: "$1"}
handler: "$2"
YAML
}
if [[ "$SANDBOX_ISOLATION" == gvisor ]]; then
  runtime_class "$SANDBOX_RUNTIME_CLASS" runsc
  runtime_class wrong-class runsc
else
  runtime_class wrong-class runc
fi

node --input-type=module <<'JS' > "$tmp/values.json"
import { native } from './scripts/tests/fixtures/helm-values.mjs';
const { CORE_IMAGE, RUNNER_IMAGE, SANDBOX_IMAGE, CUSTOM_IMAGE, FUNCTION_IMAGE, NODE_FUNCTION_IMAGE, SANDBOX_ISOLATION } = process.env;
if (CORE_IMAGE) native.global.images.core = CORE_IMAGE;
Object.assign(native.global.images, { runner: RUNNER_IMAGE, sandbox: SANDBOX_IMAGE });
native.runner.sandbox.approvedImages = [CUSTOM_IMAGE, FUNCTION_IMAGE, NODE_FUNCTION_IMAGE].filter(Boolean);
if (SANDBOX_ISOLATION === 'standard') {
  native.runner.sandbox.isolation = 'standard';
  delete native.runner.sandbox.runtimeClass;
}
console.log(JSON.stringify(native));
JS
helm lint deploy/helm/runbook --namespace trusted -f "$tmp/values.json"
helm template pilot deploy/helm/runbook -n trusted -f "$tmp/values.json" > "$tmp/rendered.yaml"
kubectl apply --dry-run=server --validate=strict -f "$tmp/rendered.yaml" >/dev/null
yq 'select(.kind == "PriorityClass" or .kind == "ServiceAccount" or .kind == "Role" or .kind == "RoleBinding" or
          .kind == "LimitRange" or .kind == "ResourceQuota" or
          .kind == "ValidatingAdmissionPolicy" or .kind == "ValidatingAdmissionPolicyBinding" or
          .kind == "NetworkPolicy")' "$tmp/rendered.yaml" | kubectl apply -f -
kubectl wait --for=jsonpath='{.status.observedGeneration}'=1 \
  validatingadmissionpolicy/trusted-pilot-runbook-sandbox --timeout=45s
test "$(kubectl get validatingadmissionpolicy trusted-pilot-runbook-sandbox -o json |
  yq -p=json '.status.typeChecking.expressionWarnings | length')" = 0

dry_run() { kubectl -n isolated create --as "$controller" --dry-run=server -f "$1"; }
denied_by() {
  local pod=$1 expected=$2
  if dry_run "$pod" >"$tmp/denial" 2>&1; then
    echo "Unexpectedly admitted $pod" >&2
    exit 1
  fi
  if ! grep -F "$expected" "$tmp/denial"; then
    cat "$tmp/denial" >&2
    exit 1
  fi
}

for shape in standard custom function unapproved; do
  node --conditions=development scripts/dev/helm-sandbox-pod.mjs "$shape" >"$tmp/$shape.json"
done
# Wait for admission caches and verify that denial comes from the expected binding.
policy="ValidatingAdmissionPolicy 'trusted-pilot-runbook-sandbox' with binding 'trusted-pilot-runbook-sandbox' denied request:"
for ((attempt=1; attempt<=15; attempt++)); do
  if ! dry_run "$tmp/unapproved.json" >"$tmp/denial" 2>&1 &&
      grep -F "$policy Sandbox image is outside the approved digest set." "$tmp/denial"; then break; fi
  if [[ "$attempt" == 15 ]]; then cat "$tmp/denial" >&2; exit 1; fi
  sleep 1
done
denied_by "$tmp/unapproved.json" 'Sandbox image is outside the approved digest set.'
for shape in standard custom function; do dry_run "$tmp/$shape.json"; done
yq -o=json 'del(.spec.priorityClassName)' "$tmp/standard.json" > "$tmp/no-priority.json"
denied_by "$tmp/no-priority.json" 'Pod cannot override isolation or scheduling.'
yq -o=json '.spec.runtimeClassName = "wrong-class"' "$tmp/standard.json" > "$tmp/wrong-class.json"
denied_by "$tmp/wrong-class.json" 'Pod must use the configured runtime'
yq -o=json '.spec.runtimeClassName = "missing-class"' "$tmp/standard.json" > "$tmp/missing-class.json"
denied_by "$tmp/missing-class.json" 'missing-class'
yq -o=json '.spec.volumes[0] = {"name": "secrets", "secret": {"secretName": "fixture"}}' \
  "$tmp/standard.json" >"$tmp/secret-volume.json"
denied_by "$tmp/secret-volume.json" 'Pod may mount only approved bounded scratch volumes.'
yq -o=json '.spec.volumes[0].emptyDir.sizeLimit = "3Mi"' "$tmp/standard.json" >"$tmp/scratch.json"
denied_by "$tmp/scratch.json" 'Pod may mount only approved bounded scratch volumes.'

# A restricted stand-in listens at both range endpoints and at prohibited ports.
kubectl -n trusted apply -f - <<YAML
apiVersion: v1
kind: Pod
metadata:
  name: listener-probe
  labels: {app.kubernetes.io/name: runbook, app.kubernetes.io/instance: pilot, runbook.dev/process: gateway}
spec:
  automountServiceAccountToken: false
  securityContext: {runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001, seccompProfile: {type: RuntimeDefault}}
  containers:
    - name: listener
      image: "$RUNNER_IMAGE"
      command: [node, -e]
      args:
        - |
          for (const port of [8092, 29999, 30000]) require("node:net").createServer(s => s.end("ready")).listen(port);
          // Refuses every CONNECT as the gateway does for an unlisted host.
          require("node:http").createServer().on("connect", (req, s) =>
            s.end("HTTP/1.1 " + (req.headers["proxy-authorization"] ? 403 : 407) + " Refused\\r\\n\\r\\n")).listen(20000);
      readinessProbe: {tcpSocket: {port: 30000}}
      securityContext: {allowPrivilegeEscalation: false, readOnlyRootFilesystem: true, capabilities: {drop: [ALL]}}
YAML

create_probe() {
  kubectl -n isolated create --as "$controller" -f "$tmp/standard.json"
  kubectl -n isolated wait --for=condition=Ready pod/helm-probe-standard --timeout=90s
}
delete_probe() {
  kubectl -n isolated delete --as "$controller" pod/helm-probe-standard --wait --timeout=30s
}
create_probe
kubectl -n trusted wait --for=condition=Ready pod/listener-probe --timeout=90s
probe_script=$(node --conditions=development --input-type=module -e '
  import { KUBERNETES_RUNTIME_PROBE } from "./runner/packages/sandbox-ctl/src/kubernetes-probe.ts";
  process.stdout.write(KUBERNETES_RUNTIME_PROBE[2]);
')
node_path=/usr/local/bin/node
node_ip=$(kubectl -n isolated get pod helm-probe-standard -o jsonpath='{.status.hostIP}')
if [[ "$SANDBOX_ISOLATION" == gvisor ]]; then
  kubectl -n isolated exec --as "$controller" helm-probe-standard -- "$node_path" -e "$probe_script"
else
  kubectl -n isolated exec --as "$controller" helm-probe-standard -- /runbook-trusted/helper attest-standard "$node_ip"
fi
kubectl -n isolated exec --as "$controller" helm-probe-standard -- "$node_path" -e '
  const net = require("node:net");
  const { Resolver } = require("node:dns").promises;
  const [gateway, api, dns, db, core] = process.argv.slice(1);
  function reachable(host, port) {
    return new Promise(resolve => {
      const s = net.connect({ host, port });
      const done = value => { s.destroy(); resolve(value); };
      s.once("connect", () => done(true));
      s.once("error", () => done(false));
      s.setTimeout(1500, () => done(false));
    });
  }
  (async () => {
    for (const port of [20000, 29999]) if (!await reachable(gateway, port)) throw new Error("listener port unavailable: " + port);
    const targets = [[gateway, 8092], [gateway, 30000], [api, 443], [dns, 53], [db, 5432], [core, 8080],
      ["169.254.169.254", 80], ["1.1.1.1", 443]];
    await Promise.all(targets.map(async ([host, port]) => {
      if (await reachable(host, port)) throw new Error("prohibited direct connection: " + host + ":" + port);
    }));
    const resolver = new Resolver({ timeout: 1000, tries: 1 });
    resolver.setServers([dns]);
    const gotDns = await resolver.resolve4("kubernetes.default.svc.cluster.local").then(() => true, () => false);
    if (gotDns) throw new Error("direct DNS reached the cluster resolver");
  })().catch(err => { console.error(err.message); process.exitCode = 1; });
' "$(kubectl -n trusted get pod listener-probe -o jsonpath='{.status.podIP}')" \
  "$(kubectl -n default get svc kubernetes -o jsonpath='{.spec.clusterIP}')" \
  "$(kubectl -n kube-system get svc kube-dns -o jsonpath='{.spec.clusterIP}')" \
  "$(kubectl -n runbook-db get svc postgres -o jsonpath='{.spec.clusterIP}')" \
  "$(kubectl -n runbook get svc smoke-runbook-core -o jsonpath='{.spec.clusterIP}')"

if [[ -n "$candidate_function" ]]; then
  kubectl -n isolated create --as "$controller" -f "$tmp/function.json"
  kubectl -n isolated wait --for=condition=Ready pod/helm-probe-function --timeout=90s
  if [[ "$SANDBOX_ISOLATION" == gvisor ]]; then attest=(attest); else attest=(attest-standard "$node_ip"); fi
  kubectl -n isolated exec --as "$controller" helm-probe-function -- /runbook-trusted/helper "${attest[@]}"
  test "$(kubectl -n isolated exec --as "$controller" helm-probe-function -- \
    /usr/local/bin/python3 /runbook-source/function.py)" = runbook
  kubectl -n isolated delete --as "$controller" pod/helm-probe-function --wait --timeout=30s
fi

# The pod is otherwise restricted compliant. The VAP must still reject injection.
if kubectl -n isolated patch pod helm-probe-standard --subresource=ephemeralcontainers --type=merge \
    --dry-run=server --patch "{\"spec\":{\"ephemeralContainers\":[{\"name\":\"debug\",\"image\":\"$SANDBOX_IMAGE\",\"securityContext\":{\"allowPrivilegeEscalation\":false,\"capabilities\":{\"drop\":[\"ALL\"]}}}]}}" \
    >"$tmp/ephemeral-denial" 2>&1; then
  echo "Unexpectedly admitted ephemeral container" >&2
  exit 1
fi
grep -F "$policy Pod may run one sandbox" "$tmp/ephemeral-denial"

delete_probe

# The controller's own driver, as its own service account.
kubectl proxy --as "$controller" --port=0 --disable-filter=true >"$tmp/proxy" 2>/dev/null &
proxy=$!
for ((attempt=0; attempt<30; attempt++)); do
  api=$(sed -n 's/^Starting to serve on \(.*\)$/http:\/\/\1/p' "$tmp/proxy")
  if [[ -n "$api" ]]; then break; fi
  sleep 1
done
gateway_ip=$(kubectl -n trusted get pod listener-probe -o jsonpath='{.status.podIP}')
start() { node --conditions=development scripts/dev/helm-sandbox-start.mjs "$api" "$gateway_ip" "$@"; }
if [[ -n "$candidate_function" ]]; then start; fi

if [[ "$SANDBOX_ISOLATION" == standard ]]; then
  # The default mode refuses work here, and a pod that names a class is denied.
  start refused gvisor
  # An extra allow rule has the same effect as a CNI that enforces no policy.
  kubectl -n isolated apply -f - <<'YAML'
apiVersion: networking.k8s.io/v1
kind: NetworkPolicy
metadata: {name: open}
spec: {podSelector: {}, policyTypes: [Egress], egress: [{}]}
YAML
  start refused network
  kubectl -n isolated delete networkpolicy open
  if [[ -n "$candidate_function" ]]; then start; fi
  echo "Sandbox templates, admission, listener range and standard isolation checks verified."
  exit
fi

kubectl delete runtimeclass "$SANDBOX_RUNTIME_CLASS"
denied_by "$tmp/standard.json" "$SANDBOX_RUNTIME_CLASS"
runtime_class "$SANDBOX_RUNTIME_CLASS" runc
create_probe
kubectl -n isolated exec --as "$controller" helm-probe-standard -- "$node_path" -e 'process.exit(0)'
if kubectl -n isolated exec --as "$controller" helm-probe-standard -- "$node_path" -e "$probe_script" >"$tmp/runc-attestation" 2>&1; then
  echo "runc incorrectly passed the runtime attestation" >&2
  exit 1
fi
grep -F "command terminated with exit code 1" "$tmp/runc-attestation"
delete_probe
kubectl delete runtimeclass "$SANDBOX_RUNTIME_CLASS"
runtime_class "$SANDBOX_RUNTIME_CLASS" runsc
echo "Sandbox templates, admission, listener range and gVisor attestation verified."
