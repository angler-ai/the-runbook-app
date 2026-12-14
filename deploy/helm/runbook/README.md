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

## Pod scheduling

Core and runner Deployments use priority 10000 (`global.controlPlanePriority`).
The default policy `Never` lets pods wait for capacity without evicting other
workloads. On dedicated clusters, set `global.controlPlanePreemptionPolicy` to
`PreemptLowerPriority` to allow eviction. Higher priority reduces the risk
of system-critical preemption but cannot prevent it. Check `kubectl get
priorityclass` for a global default at or above the configured value, which
eliminates the advantage over default-priority workloads.

Sandbox pods use a priority-0 class with `PreemptLowerPriority` so they can
evict negative-priority spare-capacity pods. To use an existing class instead,
set `global.sandboxPriorityClass` to its name. Choose a class below
the control plane priority. Setting control plane priority to 0 skips creation
of both classes. If the cluster has a global default, specify an existing
sandbox class even with this opt-out. Admission requires the exact class
selected by sandbox-ctl and otherwise rejects any stamped class. Upgrade
sandbox-ctl and the admission policy together.
Changing priority or policy rolls Deployments. Allow downtime for singletons.
