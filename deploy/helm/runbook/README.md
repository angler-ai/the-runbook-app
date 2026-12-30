# The Runbook Helm chart

Install The Runbook against operator-managed PostgreSQL. Generate new runner
enrollment using `runbook runner secrets generate --target kubernetes`. Supply a canonical origin,
release image digests, scoped network peers and existing Secret references in a
values file. The default values need these inputs before installation.

See [Kubernetes installation](https://therunbookapp.com/getting-started/kubernetes/)
and [Kubernetes runner](https://therunbookapp.com/runner/kubernetes/).

The chart needs Kubernetes 1.30 or later. The runner also needs an enforcing
CNI, a separate restricted sandbox namespace, and a gVisor RuntimeClass unless
you choose [standard isolation](#clusters-without-gvisor).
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
migration hooks before rolling workloads. Allow 30 minutes for the runner migration
Job. Use `--timeout 35m` or longer on install and upgrade, and check the deployment
pipeline timeout. Avoid backups and long transactions during the upgrade.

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

## Clusters without gVisor

`runner.sandbox.isolation` is `gvisor` by default. Set it to `standard` only if
your nodes can't run gVisor. Agents run code written by a model, and in
`standard` mode that code shares the node's kernel: a kernel bug could let it
reach everything else on the node.

- Run sandboxes on separate nodes. Set `runner.sandbox.nodeSelector` and
  `runner.sandbox.tolerations`; in this mode the runner adds them to each
  sandbox pod. Set the kubelet's `podPidsLimit` on those nodes.
- The cluster still needs a CNI that enforces NetworkPolicy with `endPort`, and
  the restricted sandbox namespace. Each sandbox tests the network before any
  agent or function code runs, and the runner refuses work if it is open.
- The runner never falls back to `standard`. Without gVisor, the default mode
  refuses work and names this setting.
- `runner.sandbox.runtimeClass` applies only to `gvisor`.

See [Clusters without gVisor](https://therunbookapp.com/runner/kubernetes/#clusters-without-gvisor)
for the full list.

## Runner restarts

On SIGTERM the runner worker stops claiming and running steps finish for
`runner.drainGraceSeconds` (default 60). Steps still running are then
released to run again on the next runner, without using their retry budget.
The worker, sandbox-ctl and gateway pods get `terminationGracePeriodSeconds`
of that value plus 90, and the runner Deployments use `Recreate`, so no step
is claimed until the old pods stop and the new ones start (up to 150 seconds
plus pod start time by default). A function step must be claimed and get its
sandbox within 5 minutes of becoming ready, on top of its `timeout`; a grace
near or above 200 seconds can make steps that become ready during a rollout
time out unclaimed. Set it to 0 to release running steps at once.
A release installed from chart 0.3.2 or earlier has no stored value, so
`helm upgrade --reuse-values` uses 60.

### Core Prometheus metrics

The core listener is off by default. Outside Kubernetes set
`RUNBOOK_METRICS_LISTEN=127.0.0.1:9090` and scrape `GET /metrics` on that
socket. An invalid address or a port already in use stops startup. The endpoint
is unauthenticated. Keep it private and separate from HTTP ingress.

For a cluster enforcing NetworkPolicy, set both selectors to the labels of
your monitoring namespace and collector pods. Check the actual labels before
using this example. The chart adds a ClusterIP port and permits both selectors
together on that port. Review any additional ingress policies on core pods
because their allowances combine.

```yaml
core:
  metrics:
    enabled: true
    port: 9090
    namespaceSelector:
      matchLabels:
        kubernetes.io/metadata.name: gmp-system
    podSelector:
      matchLabels:
        app: collector
```

For GKE managed collection, create this PodMonitoring in the release namespace
and replace `pilot` with the Helm release name.

```yaml
apiVersion: monitoring.googleapis.com/v1
kind: PodMonitoring
metadata:
  name: runbook-core
spec:
  selector:
    matchLabels:
      app.kubernetes.io/instance: pilot
      runbook.dev/process: core
  endpoints:
    - port: metrics
      path: /metrics
      interval: 30s
```

Each replica reports its build version, process start, requests by method and
status class, requests in flight and time to response headers. Queue gauges
cover ready runner steps, due URL webhooks, email and analytics work. Take the
maximum across replicas for these database-wide values. Counts saturate at
100,000. The oldest age is in seconds. Scrapes cache the queue sample for
15 seconds and omit unavailable gauges on query failure or timeout.

## Optional capacity for faster sandbox starts

Set `runner.sandbox.spareSlots=2` to reserve space for two small sandboxes.
The default is zero. Each idle pod requests 500m CPU, 2 GiB memory and
1 GiB ephemeral storage continuously. Autopilot charges for admitted
resources (including any upward adjustments). On node-based clusters,
spares can keep extra nodes running. Set the count back to zero to stop.

These sleeping pods use the pinned sandbox image and runtime in the runner
namespace, outside sandbox admission and quota. They have no credentials,
service account token, process role or network grants. Enforce NetworkPolicy
and avoid overlapping allow rules. Priority −10 and zero termination grace
let real sandboxes preempt them. A custom sandbox priority class must allow
preemption and have a value above −10. Replacement pods can trigger scale-up
in the background. This does not increase runner concurrency or guarantee
placement for larger requests.
