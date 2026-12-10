# The Runbook Helm chart

Install The Runbook against operator-managed PostgreSQL. Generate new runner
enrollment using `runbook runner secrets generate --target kubernetes`. Supply a canonical origin,
release image digests, scoped network peers and existing Secret references in a
values file. The default values need these inputs before installation.

See [Kubernetes installation](https://therunbookapp.com/getting-started/kubernetes/)
and [Kubernetes runner](https://therunbookapp.com/runner/kubernetes/).

The chart needs Kubernetes 1.30 or later. The runner also needs an enforcing
CNI, a gVisor RuntimeClass, and a separate restricted sandbox namespace.
Supply the application image pins and existing Secret references before
rendering:

```sh
helm lint deploy/helm/runbook -f values.local.yaml
helm template pilot deploy/helm/runbook -n runbook -f values.local.yaml
```

Use separate core and runner databases, with distinct core, migration, API and vault logins.
The runner migration verifier checks both database names and the shared
connection budget on the same PostgreSQL 16 server. The disposable PostgreSQL
fixture is in `fixtures/postgres.yaml`. Install and upgrade wait for
migration hooks before rolling workloads.
