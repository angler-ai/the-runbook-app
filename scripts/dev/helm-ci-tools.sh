#!/usr/bin/env bash
# Pinned Linux amd64 tools for the smoke workflow.
set -euo pipefail
tmp=$(mktemp -d)
trap 'rm -rf "$tmp"' EXIT
bin="${RUNNER_TEMP:?}/runbook-tools"
mkdir -p "$bin"
cd "$tmp"

download() { curl -fLsS --retry 3 "$1" -o "$2"; }

helm=helm-v3.19.0-linux-amd64.tar.gz
download "https://get.helm.sh/$helm" "$helm"
download "https://get.helm.sh/$helm.sha256sum" "$helm.sha256sum"
sha256sum -c "$helm.sha256sum"
tar -xzf "$helm" --strip-components=1 -C "$bin" linux-amd64/helm

download "https://kind.sigs.k8s.io/dl/v0.30.0/kind-linux-amd64" kind
download "https://github.com/kubernetes-sigs/kind/releases/download/v0.30.0/kind-linux-amd64.sha256sum" kind.sha256sum
sed 's/kind-linux-amd64$/kind/' kind.sha256sum | sha256sum -c -

download "https://dl.k8s.io/release/v1.32.8/bin/linux/amd64/kubectl" kubectl
download "https://dl.k8s.io/release/v1.32.8/bin/linux/amd64/kubectl.sha256" kubectl.sha256
printf '%s  kubectl\n' "$(cat kubectl.sha256)" | sha256sum -c -

download "https://github.com/mikefarah/yq/releases/download/v4.48.1/yq_linux_amd64" yq_linux_amd64
echo '99df6047f5b577a9d25f969f7c3823ada3488de2e2115b30a0abb10d9324fd9f  yq_linux_amd64' | sha256sum -c -

install -m 0755 kind kubectl "$bin"
install -m 0755 yq_linux_amd64 "$bin/yq"
echo "$bin" >> "${GITHUB_PATH:?}"
