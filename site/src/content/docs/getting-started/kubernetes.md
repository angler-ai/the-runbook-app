---
title: Install on Kubernetes
description: Install The Runbook with Helm, external PostgreSQL and operator-managed TLS.
sidebar:
  order: 4
---

The Helm chart deploys the core API and web UI against external PostgreSQL.
It supports an existing Ingress controller or HTTPS Gateway. The chart can also enroll and deploy the runner in the same Helm release.
See [Kubernetes runner](/runner/kubernetes/) for the required cluster and
Secret setup.

## Prepare the cluster

- Use Kubernetes 1.30 or later and a CNI that enforces NetworkPolicy. Create
  a release namespace, such as `runbook`, and enforce the restricted Pod
  Security standard there.
- Create a PostgreSQL database and login the core can use to create and migrate
  its schemas. Use `sslmode=verify-full` for a remote database, with the
  provider CA in `sslrootcert` when necessary. If using a transaction pooler,
  supply a direct URL for migrations and the core's LISTEN connection.
- Make a Secret with the database URL. Create a separate core key Secret
  with `RUNBOOK_AUTH_SECRET` and `RUNBOOK_WEBHOOK_SECRET_KEY`. Use
  `openssl rand -hex 32` for the auth secret and `openssl rand -base64 32` for
  the webhook key. Set `RUNBOOK_UPLOAD_SIGNING_KEY` to a separate 32-byte
  base64 key if enabling evidence uploads. Keep these keys stable across
  upgrades and store backups privately.
- If using External Secrets Operator, wait for the actual Secrets and their
  expected keys to exist before installation. Helm values take references
  to those Secrets.
- Choose the canonical HTTPS origin and obtain the matching release image
  digest. Use the exact same origin in browser URLs, authentication
  redirects and, when enabled, the runner configuration.

## Install core

Save the following as `core.yaml` and fill in your release digest, host and
network peers. The database IP is an example. Use your actual database and
DNS endpoints, including translated addresses if your CNI evaluates policy
after Service translation.

```yaml
global:
  images:
    core: ghcr.io/angler-ai/runbook@sha256:<release-digest>
core:
  origin: https://runbook.example.com
  database:
    url: {name: core-database, key: url}
  keysSecret: core-keys
network:
  dns:
    - namespaceSelector:
        matchLabels: {kubernetes.io/metadata.name: kube-system}
      podSelector:
        matchLabels: {k8s-app: kube-dns}
  database:
    - ipBlock: {cidr: 192.0.2.10/32}
```

With a custom database CA, set `core.database.ca` to a `{name, key}` Secret
reference and include `sslrootcert=/runbook/db-ca/ca.crt` in the URL.
Set `core.database.directUrl` to the direct Secret key reference if needed.

From a checkout of the matching release:

```sh
helm lint deploy/helm/runbook -f core.yaml
helm upgrade --install pilot deploy/helm/runbook --namespace runbook \
  -f core.yaml --wait --timeout 10m
kubectl -n runbook port-forward svc/pilot-runbook-core 8080:8080
curl --fail http://localhost:8080/health/ready
```

The migration hook runs before the core Deployment is installed or rolled.
If the namespace has other policies, permit the migration pods to reach DNS
and PostgreSQL. The chart's restriction for the hook uses
`runbook.dev/process: core-migrate`, the release instance label and the
`runbook` application label. After uninstalling the release, remove its
remaining `*-core-migrate`, `*-runner-migrate` and `*-core-bootstrap` hook NetworkPolicies, if present.

For an isolated evaluation with no edge exposure, use an HTTP origin only
when explicitly setting `core.developmentHTTP: true`. Keep the HTTPS
origin for a deployment others can access.

### Expose HTTPS

Choose `exposure.mode: ingress` with `exposure.ingress.className` and
`exposure.ingress.tlsSecret`, or `exposure.mode: gateway` with
`exposure.gateway.name`, `namespace` and `sectionName`. In Gateway mode
the cluster must already have Gateway API CRDs and the Gateway's HTTPS
listener must allow the release namespace. Add the ingress controller or
Gateway data plane to `network.edge`. Configure `core.trustedProxies` for
the proxy addresses that actually forward the client IP. Preserve Host
and disable buffering for streaming routes where the controller requires it.

For evidence, use a separate hostname in `core.userContentOrigin` and supply
its TLS certificate. For Ingress, set `exposure.ingress.userContentTlsSecret`.
The chart routes evidence to core's separate listener on port 8081.

### First sign-in

To initialize an owner on install, set `core.bootstrap.ownerEmail`. If core
is already serving and needs an owner, run bootstrap from its pod. Enable
`core.auth.cliLinks: true` to issue one-time sign-in links without SMTP:

```sh
kubectl -n runbook exec deploy/pilot-runbook-core -c core -- \
  runbook-server bootstrap --owner-email owner@example.com
kubectl -n runbook exec deploy/pilot-runbook-core -c core -- \
  runbook-server signin-link --owner-email owner@example.com
```

Run the bootstrap command only if you did not set the owner in the install
hook. Open the link in your browser. It expires after 15 minutes, can be
redeemed once and follows the organization's MFA policy.
For SMTP, set `core.auth.smtp.url` to its Secret key and
`core.auth.smtp.from` to the sender. Scope SMTP egress in
`network.coreEgress`. Keep pod exec limited to trusted operators and handle
sign-in links as single-use credentials.

## Evaluate in a disposable cluster

The repository's `deploy/helm/runbook/fixtures/postgres.yaml` provisions
temporary PostgreSQL 16. `scripts/dev/helm-core-smoke.sh` prepares the
fixture, creates throwaway Secrets, installs the chart, serves a TLS test
origin and checks that a failed migration hook leaves the old core serving.
Set `KUBECONFIG` to a fresh kind cluster and `CORE_IMAGE` to the image
reference by digest. The test database uses temporary storage and isolated
unencrypted PostgreSQL. Delete the cluster after the trial.

## Upgrade and restore

Drain writers, confirm the target release's schema rollback floor and back
up the database and matching keys before upgrading. Account for startup,
migrations, surge and maintenance when sizing database connections.
Check release notes for schema compatibility. A failed hook leaves the prior
Deployment in place, but earlier migrations may have committed. Correct the
cause and roll forward with the same Secret set. Inspect the failed hook
Job before retrying.

Only allow the prior image to reopen a newer schema
(`core.allowNewerSchema: true`) where the rollback floor confirms
compatibility. Reset the flag on the new release. For an unverified or
below-floor rollback, stop writers and restore the pre-upgrade database and
matching keys before starting the previous image. Helm does not restore DB
contents.
