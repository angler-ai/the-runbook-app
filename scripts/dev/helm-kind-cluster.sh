#!/usr/bin/env bash
# Provision a disposable kind cluster with Calico and a pinned gVisor handler.
# SANDBOX_ISOLATION=standard leaves gVisor out.
set -euo pipefail
: "${KUBECONFIG:?set a dedicated kubeconfig path}"
cluster=${KIND_CLUSTER_NAME:-runbook-helm}
isolation=${SANDBOX_ISOLATION:-gvisor}
case "$isolation" in gvisor|standard) ;; *) echo 'SANDBOX_ISOLATION must be gvisor or standard' >&2; exit 1 ;; esac
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT

cat > "$tmp/kind.yaml" <<'YAML'
apiVersion: kind.x-k8s.io/v1alpha4
kind: Cluster
networking:
  disableDefaultCNI: true
  podSubnet: 10.244.0.0/16
YAML
if [[ "$isolation" == gvisor ]]; then
  cat >> "$tmp/kind.yaml" <<'YAML'
containerdConfigPatches:
  - |
    [plugins."io.containerd.cri.v1.runtime".containerd.runtimes.runsc]
      runtime_type = "io.containerd.runsc.v1"
YAML
fi
kind create cluster --name "$cluster" --kubeconfig "$KUBECONFIG" \
  --image kindest/node:v1.32.8@sha256:abd489f042d2b644e2d033f5c2d900bc707798d075e8186cb65e3f1367a9d5a1 \
  --config "$tmp/kind.yaml"

nodes=
if [[ "$isolation" == gvisor ]]; then nodes=$(kind get nodes --name "$cluster"); fi
for node in $nodes; do
  arch=$(docker exec "$node" uname -m)
  case "$arch" in x86_64|aarch64) ;; *) echo 'unsupported gVisor architecture' >&2; exit 1 ;; esac
  root=https://storage.googleapis.com/gvisor/releases/release/20260420.0/$arch
  for binary in runsc containerd-shim-runsc-v1; do
    curl --fail --silent --show-error --retry 3 "$root/$binary" -o "$tmp/$binary"
    curl --fail --silent --show-error --retry 3 "$root/$binary.sha512" -o "$tmp/$binary.sha512"
    (cd "$tmp" && shasum -a 512 -c "$binary.sha512")
    docker cp "$tmp/$binary" "$node:/usr/local/bin/$binary"
    docker exec "$node" chmod 0755 "/usr/local/bin/$binary"
  done
  docker exec "$node" systemctl restart containerd
done

curl --fail --silent --show-error --retry 3 \
  https://raw.githubusercontent.com/projectcalico/calico/v3.30.3/manifests/calico.yaml -o "$tmp/calico.yaml"
(cd "$tmp" && echo '9382d2b27a76f40c170454b408653e6d71e2205ef0aef069e942bb690e7381d0  calico.yaml' | shasum -a 256 -c)
kubectl apply -f "$tmp/calico.yaml"
kubectl -n kube-system rollout status daemonset/calico-node --timeout=180s
kubectl wait --for=condition=Ready nodes --all --timeout=90s
kubectl -n kube-system rollout status deployment/coredns --timeout=90s
