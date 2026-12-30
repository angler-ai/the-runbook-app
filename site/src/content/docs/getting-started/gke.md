---
title: Quick start on GKE with Terraform
description: Provision GKE, Cloud SQL and an HTTPS load balancer with the Terraform module.
sidebar:
  order: 3
  badge: Docker/Kubernetes
---

The module in `deploy/terraform/gcp-gke/` deploys The Runbook on
Google Cloud:

- a GKE Autopilot cluster with private nodes, or your existing cluster;
- Cloud SQL for PostgreSQL 16 on a private IP, with backups and
  point-in-time recovery, reached through the Cloud SQL Auth Proxy sidecar
  with Workload Identity;
- credentials in a Kubernetes Secret, optionally provisioned outside Terraform;
- a GKE Ingress with a reserved static IP, Google-managed certificates and
  an HTTP-to-HTTPS redirect;
- blobs in PostgreSQL (`blob_store = "postgres"`, the default) or in a
  private GCS bucket (`blob_store = "gcs"`).

You need Terraform 1.9+, Python 3.8+, `gcloud`, `gke-gcloud-auth-plugin`
and a VPC network and subnetwork. Configure Application Default Credentials
for the identity that can access the cluster. For local use, run
`gcloud auth application-default login`.

## Upgrading the GKE module

Terraform lets failed pods retry. When Kubernetes marks a core or runner
migration Job failed, Terraform stops that rollout and prints the command
to read its logs. Fix the cause, delete the failed Job and rerun the upgrade.

### Upgrade from 0.2.3 or earlier

For an existing runner gateway, patch the live Deployment before planning the
upgrade. The Kubernetes Terraform provider merges defaults by list position.
In 0.2.4 and 0.2.5, `VAULT_URL` precedes `GATEWAY_SANDBOX_HOST`; on 0.2.3
their positions differ because `VAULT_URL` is absent. A direct apply can
carry the gateway's Downward API `fieldRef` into the new literal entry and
be rejected. A 0.2.4 install with the new order needs no patch.

Run this with `kubectl` pointed at the target cluster and `jq` installed.
Set `prefix` to the module's `name_prefix` (including any trailing hyphen).
The patch checks the target entry and resource version before inserting the
URL. It rolls the gateway Deployment once.

```sh
(
  set -eu
  prefix="" # Set this to your Terraform name_prefix.
  namespace="${prefix}runbook-runner"
  deployment="${prefix}runner-gateway"
  live=$(kubectl -n "$namespace" get deployment "$deployment" -o json)
  patch=$(printf '%s' "$live" | jq -c --arg url \
    "http://${prefix}runner-vault.${namespace}.svc.cluster.local:8091" '
    .metadata.resourceVersion as $rv
    | .spec.template.spec.containers
    | to_entries[] | select(.value.name == "gateway")
    | .key as $container
    | .value.env
    | if any(.[]; .name == "VAULT_URL") then []
      else
        (to_entries[] | select(.value.name == "GATEWAY_SANDBOX_HOST") | .key) as $index
        | "/spec/template/spec/containers/\($container)/env/\($index)" as $path
        | [
            {op: "test", path: "/metadata/resourceVersion", value: $rv},
            {op: "test", path: ($path + "/name"), value: "GATEWAY_SANDBOX_HOST"},
            {op: "add", path: $path, value: {name: "VAULT_URL", value: $url}}
          ]
      end')
  test -n "$patch"
  if [ "$patch" != '[]' ]; then
    kubectl -n "$namespace" patch deployment "$deployment" --type=json -p "$patch"
  fi
  kubectl -n "$namespace" rollout status "deployment/$deployment" --timeout=180s
)
```

Discard any Terraform plan saved before the patch. Run a fresh plan against
the live cluster with refresh enabled and apply it. For installs without a
runner gateway, use the normal upgrade procedure.

## 1. Build and push the image

```sh
REGION="us-central1"
PROJECT="my-gcp-project"
IMAGE="$REGION-docker.pkg.dev/$PROJECT/runbook/server:0.8.1"
gcloud artifacts repositories create runbook --repository-format=docker \
  --location="$REGION" --project="$PROJECT"
gcloud auth configure-docker "$REGION-docker.pkg.dev"
docker build --platform linux/amd64 -t "$IMAGE" .
docker push "$IMAGE"
```

## 2. Set the variables

```sh
cd deploy/terraform/gcp-gke
cp terraform.tfvars.example terraform.tfvars
```

```hcl
project_id         = "my-gcp-project"
region             = "us-central1"
network            = "default"
subnetwork         = "default"
create_cluster     = false
cluster_name       = "my-existing-cluster"
image              = "us-central1-docker.pkg.dev/my-gcp-project/runbook/server:0.8.1"
app_domain         = "runbooks.example.com"
usercontent_domain = "files.example-usercontent.com" # "" if uploads are off
auth_methods       = "email"
smtp_from          = "The Runbook <login@example.com>"
smtp_url           = "smtps://login-user:PASSWORD@smtp.example.com:465"
```

Generated secrets such as the database password end up in the Terraform
state, so keep the state in a private, encrypted bucket:

```sh
terraform init -backend-config="bucket=my-terraform-state-bucket" \
  -backend-config="prefix=runbook/gcp-gke"
```

To keep application secrets out of new Terraform state and plans, set
`manage_secret_values = false` and provision the named Kubernetes Secret
before workloads start. To use Cloud SQL IAM database authentication,
set `database_auth = "iam"` and grant the IAM database user the
migration privileges. See the [module README](https://github.com/angler-ai/the-runbook-app/blob/main/deploy/terraform/gcp-gke/README.md)
for the staged setup and upgrade steps. The module enables SQL deletion
protection and ingress NetworkPolicies by default. It also pins the Cloud
SQL Auth Proxy image and applies pod security settings.

### Optional outage alerts

Alerts are off by default. Once your public HTTPS address works, set
`alert_notification_channels` to a list of Cloud Monitoring channel IDs
such as `["projects/PROJECT/notificationChannels/123456789"]`. Monitoring
alerts if multiple locations fail to reach `/health/ready` for five minutes
or a runner process stops reporting uptime for 15 minutes. Incidents close
on recovery.

## 3. Apply

```sh
terraform plan -out=tfplan
terraform apply tfplan
```

When the module creates the cluster (`create_cluster = true`), apply in two
stages the first time, because the ingress manifests need a reachable
cluster to plan:

```sh
terraform apply -target=google_container_cluster.autopilot
terraform apply
```

## 4. Point DNS at the ingress

```sh
terraform output ingress_ip
```

Create `A` records for `app_domain` and `usercontent_domain` pointing at that
address. The managed certificates provision once DNS resolves, usually in 10
to 30 minutes.

## 5. Create the first owner

```sh
POD=$(kubectl get pod -n runbook -l app.kubernetes.io/name=runbook -o jsonpath="{.items[0].metadata.name}")
kubectl exec -it "$POD" -n runbook -c runbook -- runbook-server bootstrap --owner-email admin@example.com
```

The owner then signs in with an email code. The module's
[README](https://github.com/angler-ai/the-runbook-app/blob/main/deploy/terraform/gcp-gke/README.md)
also shows bootstrap as a one-off Job, upgrades and backups.
