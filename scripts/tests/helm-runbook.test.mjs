import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { test } from 'node:test';

const chart = new URL('../../deploy/helm/runbook', import.meta.url).pathname;
import { core, image, native } from './fixtures/helm-values.mjs';

const available = (command) => !spawnSync(command, ['--version']).error;
const skip = available('helm') && available('yq') ? false : 'requires Helm and Mike Farah yq';

function helm(values, command = 'template') {
  return execFileSync('helm', [command, ...(command === 'template' ? ['pilot'] : []), chart,
    '--namespace', 'trusted', '--values', '-'], { input: JSON.stringify(values), encoding: 'utf8', stdio: ['pipe', 'pipe', 'pipe'] });
}
function render(values) {
  helm(values, 'lint');
  const yaml = helm(values);
  return execFileSync('yq', ['-o=json', '-I=0', '.', '-'], { input: yaml, encoding: 'utf8' })
    .trim().split('\n').map(JSON.parse).filter(Boolean);
}
function resource(docs, kind, name) {
  const result = docs.find((doc) => doc.kind === kind && doc.metadata.name === name);
  assert.ok(result, `missing ${kind} ${name}`);
  return result;
}

test('null control plane policy still disables preemption on upgrade', { skip }, () => {
  const values = structuredClone(native);
  values.global.controlPlanePriority = 10000;
  values.global.controlPlanePreemptionPolicy = null;
  const docs = render(values);
  const name = 'trusted-pilot-runbook-control-10000-never';
  assert.equal(resource(docs, 'PriorityClass', name).preemptionPolicy, 'Never');
  assert.equal(resource(docs, 'Deployment', 'pilot-runbook-core').spec.template.spec.priorityClassName, name);
});

test('only control plane Deployments get a non-default priority', { skip }, () => {
  const values = structuredClone(native);
  const docs = render(values);
  const priority = resource(docs, 'PriorityClass', 'trusted-pilot-runbook-control-10000-never');
  assert.equal(priority.value, 10000);
  assert.equal(priority.globalDefault, false);
  assert.equal(priority.preemptionPolicy, 'Never');
  const sandbox = resource(docs, 'PriorityClass', 'trusted-pilot-runbook-sandbox');
  assert.equal(sandbox.value, 0);
  assert.equal(sandbox.preemptionPolicy, 'PreemptLowerPriority');
  const env = resource(docs, 'Deployment', 'pilot-runbook-sandbox-ctl').spec.template.spec.containers[0].env;
  assert.equal(env.find((e) => e.name === 'RUNNER_SANDBOX_PRIORITY_CLASS').value, sandbox.metadata.name);
  const policy = resource(docs, 'ValidatingAdmissionPolicy', sandbox.metadata.name);
  assert.ok(JSON.stringify(policy).includes(`object.spec.priorityClassName == '${sandbox.metadata.name}'`));
  values.global.controlPlanePreemptionPolicy = 'PreemptLowerPriority';
  assert.equal(resource(render(values), 'PriorityClass', 'trusted-pilot-runbook-control-10000').preemptionPolicy, 'PreemptLowerPriority');
  values.global.controlPlanePreemptionPolicy = 'unknown';
  assert.throws(() => helm(values));
  delete values.global.controlPlanePreemptionPolicy;
  for (const doc of docs.filter((d) => d.spec?.template?.spec)) {
    assert.equal(doc.spec.template.spec.priorityClassName, doc.kind === 'Deployment' ? priority.metadata.name : undefined);
  }
  values.global.controlPlanePriority = 0;
  assert.ok(render(values).every((d) => d.kind !== 'PriorityClass' && !d.spec?.template?.spec?.priorityClassName));
  values.global.controlPlanePriority = 1000000001;
  assert.throws(() => helm(values));
});

test('core references operator secrets and migrates before rolling', { skip }, () => {
  const docs = render(core);
  const deployment = resource(docs, 'Deployment', 'pilot-runbook-core');
  const pod = deployment.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  assert.equal(pod.containers[0].readinessProbe.httpGet.path, '/health/ready');
  const env = Object.fromEntries(pod.containers[0].env.map((e) => [e.name, e.value ?? e.valueFrom]));
  assert.equal(env.RUNBOOK_MIGRATE_ON_START, 'false');
  assert.deepEqual(env.DATABASE_URL.secretKeyRef, { name: 'pg-core', key: 'url' });
  const job = resource(docs, 'Job', 'pilot-runbook-core-migrate');
  assert.equal(job.metadata.annotations['helm.sh/hook'], 'pre-install,pre-upgrade');
  assert.deepEqual(job.spec.template.spec.containers[0].args, ['migrate']);
  assert.equal(job.spec.template.spec.automountServiceAccountToken, false);
  assert.ok(docs.every((d) => d.kind !== 'Secret' && d.kind !== 'Ingress' && d.kind !== 'HTTPRoute'));
  assert.ok(docs.filter((d) => d.kind === 'Deployment').length === 1);
});

test('new-format switches reach the core only when enabled', { skip }, () => {
  const switches = (values) => resource(render(values), 'Deployment', 'pilot-runbook-core')
    .spec.template.spec.containers[0].env.filter((e) => /^RUNBOOK_ENABLE_V\d+_FORMATS$/.test(e.name));
  assert.deepEqual(switches(core), []);
  assert.deepEqual(switches({ ...core, core: { ...core.core, enableV06Formats: true, enableV07Formats: true } }), [
    { name: 'RUNBOOK_ENABLE_V06_FORMATS', value: '1' },
    { name: 'RUNBOOK_ENABLE_V07_FORMATS', value: '1' },
  ]);
});

test('Compose passes the new-format switches to the server', () => {
  const compose = readFileSync(new URL('../../deploy/docker-compose.yml', import.meta.url), 'utf8');
  for (const name of ['RUNBOOK_ENABLE_V06_FORMATS', 'RUNBOOK_ENABLE_V07_FORMATS']) {
    assert.ok(compose.includes(`${name}: \${${name}:-}`), name);
  }
});

test('core Job uses the direct database URL when a transaction pooler is configured', { skip }, () => {
  const values = structuredClone(core);
  values.core.database.directUrl = { name: 'pg-core-direct', key: 'url' };
  values.core.database.ca = { name: 'pg-ca', key: 'ca.pem' };
  const docs = render(values);
  const job = resource(docs, 'Job', 'pilot-runbook-core-migrate').spec.template.spec;
  assert.deepEqual(job.containers[0].env.find((e) => e.name === 'DATABASE_URL').valueFrom.secretKeyRef,
    values.core.database.directUrl);
  assert.ok(job.containers[0].env.every((e) => e.name !== 'RUNBOOK_AUTH_SECRET'));
  assert.ok(job.containers[0].volumeMounts.some((m) => m.name === 'db-ca' && m.readOnly));
});

test('edge routes the distinct evidence origin to the evidence listener', { skip }, () => {
  const values = structuredClone(core);
  values.core.replicas = 2;
  values.core.userContentOrigin = 'https://evidence.example.test';
  values.network.edge = [{ ipBlock: { cidr: '192.0.2.2/32' } }];
  values.exposure = { mode: 'ingress', ingress: { className: 'nginx', tlsSecret: 'site-tls', userContentTlsSecret: 'evidence-tls' } };
  const docs = render(values);
  const ingress = resource(docs, 'Ingress', 'pilot-runbook-core');
  assert.deepEqual(ingress.spec.rules.map((r) => [r.host, r.http.paths[0].backend.service.port.number]),
    [['runbook.example.test', 8080], ['evidence.example.test', 8081]]);
  resource(docs, 'PodDisruptionBudget', 'pilot-runbook-core');
  values.exposure = { mode: 'gateway', gateway: { name: 'shared', namespace: 'edge', sectionName: 'https' } };
  const gateway = render(values);
  assert.equal(resource(gateway, 'HTTPRoute', 'pilot-runbook-content').spec.rules[0].backendRefs[0].port, 8081);
  assert.equal(resource(gateway, 'HTTPRoute', 'pilot-runbook-core').spec.parentRefs[0].sectionName, 'https');
});

test('invalid values fail rendering', { skip }, () => {
  for (const [override, error] of [
    [{ origin: 'http://runbook.example.test' }, /https|pattern/],
    [{ origin: 'https://runbook.example.test/path' }, /pattern/],
    [{ userContentOrigin: core.core.origin }, /distinct/],
    [{ database: {} }, /url/],
  ]) {
    assert.throws(() => helm({ ...core, core: { ...core.core, ...override } }), (e) => error.test(e.stderr));
  }
  assert.throws(() => helm({ ...core, global: { images: { core: 'runbook:latest' } } }), /pattern/);
});

test('runner isolates secrets and database roles, with one API token and vault KEK copy', { skip }, () => {
  const docs = render(native);
  for (const role of ['api', 'worker', 'sandbox-ctl', 'vault', 'gateway']) {
    const deployment = resource(docs, 'Deployment', `pilot-runbook-${role}`);
    const pod = deployment.spec.template.spec;
    assert.equal(deployment.spec.strategy.type, 'Recreate');
    assert.equal(pod.automountServiceAccountToken, role === 'sandbox-ctl');
    assert.equal(pod.volumes.find((v) => v.name === 'process-secrets').secret.secretName, `process-${role}`);
    assert.equal(pod.containers[0].env.some((e) => e.name === 'RUNNER_DATABASE_URL'), ['api', 'vault'].includes(role));
    assert.equal(pod.containers[0].volumeMounts.some((v) => v.name === 'kek-projection'), false);
    resource(docs, 'Service', `pilot-runbook-${role}`);
  }
  const vault = resource(docs, 'Deployment', 'pilot-runbook-vault').spec.template.spec;
  assert.equal(vault.volumes.find((v) => v.name === 'kek').emptyDir.medium, 'Memory');
  assert.equal(vault.initContainers[0].volumeMounts.find((m) => m.name === 'kek-projection').readOnly, true);
  assert.match(vault.initContainers[0].args.join(' '), /LocalKek.open/);
  assert.equal(vault.containers[0].volumeMounts.find((m) => m.name === 'kek').readOnly, true);
  assert.equal(resource(docs, 'Job', 'pilot-runbook-runner-migrate').metadata.annotations['helm.sh/hook-weight'], '-10');
});

test('sandbox namespace admission and listener network both fail closed', { skip }, () => {
  const docs = render(native);
  const policy = resource(docs, 'ValidatingAdmissionPolicy', 'trusted-pilot-runbook-sandbox');
  const binding = resource(docs, 'ValidatingAdmissionPolicyBinding', policy.metadata.name);
  assert.equal(policy.spec.failurePolicy, 'Fail');
  assert.deepEqual(binding.spec.validationActions, ['Deny']);
  assert.equal(binding.spec.paramRef, undefined);
  assert.equal(policy.spec.paramKind, undefined);
  assert.ok(policy.spec.validations.some(({ expression }) => expression.includes(native.global.images.sandbox)));
  const role = resource(docs, 'Role', 'pilot-runbook-sandbox-ctl');
  assert.deepEqual(role.rules.flatMap(({ resources }) => resources), ['pods', 'pods/exec', 'pods/log']);
  assert.deepEqual(binding.spec.matchResources.namespaceSelector.matchLabels, { 'kubernetes.io/metadata.name': 'isolated' });
  assert.ok(policy.spec.validations.some(({ expression }) => expression.includes("== 'runsc-isolated'")));
  const deny = resource(docs, 'NetworkPolicy', 'pilot-runbook-sandbox-deny');
  assert.deepEqual(deny.spec, { podSelector: {}, policyTypes: ['Ingress', 'Egress'] });
  const sandbox = resource(docs, 'NetworkPolicy', 'pilot-runbook-sandbox');
  assert.deepEqual(sandbox.spec.egress[0].ports, [{ protocol: 'TCP', port: 20000, endPort: 29999 }]);
  assert.equal(sandbox.spec.egress.length, 1);
  const gateway = resource(docs, 'NetworkPolicy', 'pilot-runbook-gateway');
  assert.deepEqual(gateway.spec.ingress.at(-1).ports, sandbox.spec.egress[0].ports);
  assert.equal(gateway.spec.ingress.at(-1).from[0].namespaceSelector.matchLabels['kubernetes.io/metadata.name'], 'isolated');
});

test('runner-only and optional Anthropic, Google, retention and telemetry render', { skip }, () => {
  const values = structuredClone(native);
  values.core = { enabled: false };
  values.runner.coreOrigin = core.core.origin;
  values.runner.vaultCoreUrl = core.core.origin;
  values.network.coreIngress = values.network.coreOrigin;
  values.network.anthropic = [{ to: values.network.coreOrigin, ports: [{ port: 443 }] }];
  values.network.google = values.network.anthropic;
  values.runner.anthropic = { enabled: true, sandboxWorker: true, platform: 'google-cloud', googleProject: 'pilot-project' };
  values.runner.retention = { enabled: true, archivePVC: 'archive', liveDays: 7, archiveDays: 90, anthropicDays: 30 };
  values.integrations = { google: { enabled: true, vaultServiceAccountAnnotations: { 'example.test/identity': 'vault' },
    anthropicServiceAccountAnnotations: { 'example.test/identity': 'anthropic' } } };
  values.observability = { otlp: { endpoint: 'http://collector:4318', port: 4318, peers: values.network.coreOrigin },
    metrics: { peers: values.network.coreOrigin, token: { name: 'metrics', key: 'token' } } };
  const docs = render(values);
  assert.ok(!docs.some((d) => d.metadata.name === 'pilot-runbook-core'));
  const api = resource(docs, 'Deployment', 'pilot-runbook-api').spec.template.spec;
  const registry = JSON.parse(api.containers[0].env.find((e) => e.name === 'RUNNER_RUNNERS').value);
  assert.deepEqual(registry.map(({ kind }) => kind), ['native', 'anthropic']);
  assert.equal(api.volumes.find((v) => v.name === 'archives').persistentVolumeClaim.claimName, 'archive');
  const retention = resource(docs, 'CronJob', 'pilot-runbook-anthropic-retention').spec;
  assert.equal(retention.concurrencyPolicy, 'Forbid');
  const security = retention.jobTemplate.spec.template.spec.securityContext;
  assert.equal(security.runAsNonRoot, true);
  assert.equal(security.runAsUser, 10001);
  assert.equal(security.runAsGroup, 10001);
  resource(docs, 'ServiceMonitor', 'pilot-runbook-api');
  const migrationEnv = resource(docs, 'Job', 'pilot-runbook-runner-migrate').spec.template.spec.containers[0].env;
  assert.deepEqual(JSON.parse(migrationEnv.find((e) => e.name === 'RUNNER_DB_PLACEMENTS').value).map((p) => p.kind),
    ['native', 'anthropic']);
  for (const role of ['anthropic', 'anthropic-sandbox']) {
    assert.equal(resource(docs, 'Deployment', `pilot-runbook-${role}`).spec.template.spec.priorityClassName,
      'trusted-pilot-runbook-control-10000-never');
  }
  assert.ok(!docs.some((d) => d.kind === 'Service' && d.metadata.name === 'pilot-runbook-anthropic-sandbox'));
  values.runner.enrollment.anthropic.groupId = native.runner.enrollment.native.groupId;
  assert.throws(() => helm(values), /distinct/);
});

test('runner requires typed IDs, separate sandbox namespace, a runtime class, and pinned images', { skip }, () => {
  for (const edit of [
    (v) => { v.runner.enrollment.native.runnerId = 'fixture'; },
    (v) => { v.runner.sandbox.namespace = 'trusted'; },
    (v) => { v.runner.sandbox.runtimeClass = ''; },
    (v) => { v.global.images.sandbox = 'example.test/sandbox:latest'; },
  ]) {
    const values = structuredClone(native);
    edit(values);
    assert.throws(() => helm(values));
  }
});

const controllerEnv = (docs) => Object.fromEntries(resource(docs, 'Deployment', 'pilot-runbook-sandbox-ctl')
  .spec.template.spec.containers[0].env.map(({ name, value }) => [name, value]));
const sandboxRules = (docs) => resource(docs, 'ValidatingAdmissionPolicy', 'trusted-pilot-runbook-sandbox').spec.validations;

test('sandbox isolation stays on gVisor unless it is exactly standard', { skip }, () => {
  const explicit = structuredClone(native);
  explicit.runner.sandbox.isolation = 'gvisor';
  const expected = render(native);
  assert.deepEqual(render(explicit), expected);
  assert.equal(controllerEnv(expected).RUNNER_SANDBOX_ISOLATION, 'gvisor');
  assert.equal(controllerEnv(expected).RUNNER_SANDBOX_RUNTIME_CLASS, 'runsc-isolated');
  // helm upgrade --reuse-values from a chart without the setting has no value.
  const missing = structuredClone(native);
  missing.runner.sandbox.isolation = null;
  assert.deepEqual(render(missing), expected);
  for (const value of ['', 'Standard', 'none', 'runc', false, true]) {
    const values = structuredClone(native);
    values.runner.sandbox.isolation = value;
    assert.throws(() => helm(values), undefined, JSON.stringify(value));
  }
});

test('standard isolation changes only the runtime rule and the scheduling', { skip }, () => {
  const values = structuredClone(native);
  delete values.runner.sandbox.runtimeClass;
  const gvisor = render(values);
  values.runner.sandbox.isolation = 'standard';
  const docs = render(values);
  const env = controllerEnv(docs);
  assert.equal(env.RUNNER_SANDBOX_ISOLATION, 'standard');
  assert.equal(env.RUNNER_SANDBOX_ADMISSION_POLICY, 'trusted-pilot-runbook-sandbox');
  for (const name of ['RUNTIME_CLASS', 'NODE_SELECTOR', 'TOLERATIONS']) assert.equal(env[`RUNNER_SANDBOX_${name}`], undefined);
  const rules = sandboxRules(docs);
  const before = sandboxRules(gvisor);
  const changed = rules.filter((rule, index) => rule.expression !== before[index].expression);
  assert.equal(rules.length, before.length);
  assert.equal(changed.length, 1);
  assert.match(changed[0].expression, /^!has\(object\.spec\.runtimeClassName\) &&/);
  assert.equal(changed[0].expression.replace('!has(object.spec.runtimeClassName)', ''),
    before.find(({ message }) => message === changed[0].message).expression
      .replace("has(object.spec.runtimeClassName) && object.spec.runtimeClassName == 'gvisor'", ''));
  const others = (list) => list.filter(({ kind, metadata }) => !['ValidatingAdmissionPolicy'].includes(kind) &&
    !(kind === 'Deployment' && metadata.name === 'pilot-runbook-sandbox-ctl'));
  assert.deepEqual(others(docs), others(gvisor));

  Object.assign(values.runner.sandbox, { nodeSelector: { pool: 'sandboxes' }, tolerations: [{ key: 'sandbox', value: 'yes' }], spareSlots: 1 });
  const placed = render(values);
  assert.deepEqual(JSON.parse(controllerEnv(placed).RUNNER_SANDBOX_NODE_SELECTOR), { pool: 'sandboxes' });
  assert.deepEqual(JSON.parse(controllerEnv(placed).RUNNER_SANDBOX_TOLERATIONS), [{ key: 'sandbox', value: 'yes' }]);
  assert.ok(sandboxRules(placed).some(({ message }) => message === 'Pod must select the configured sandbox nodes.'));
  const spare = resource(placed, 'Deployment', 'pilot-runbook-spare').spec.template.spec;
  assert.equal(spare.runtimeClassName, undefined);
  assert.deepEqual(spare.nodeSelector, { pool: 'sandboxes' });
  assert.deepEqual(spare.tolerations, [{ key: 'sandbox', operator: 'Equal', value: 'yes', effect: 'NoSchedule' }]);

  values.runner.sandbox.runtimeClass = 'kata';
  assert.throws(() => helm(values), /runner\.sandbox\.runtimeClass applies only/);
});

const gke = (file) => readFileSync(new URL(`../../deploy/terraform/gcp-gke/${file}.tf`, import.meta.url), 'utf8');
const assignments = (source) => [...source.matchAll(/(?:^\s+|\{ )([A-Z][A-Z_]+)\s*=/gm)].map(([, name]) => name);
const sorted = (names) => [...new Set(names)].sort();
const roles = ['api', 'worker', 'sandbox-ctl', 'vault', 'gateway', 'anthropic', 'anthropic-sandbox'];
const registryRoles = ['api', 'vault', 'gateway', 'sandbox-ctl'];
const drainRoles = ['worker', 'sandbox-ctl', 'gateway'];

function gkePeers(anthropic) {
  const workloads = gke('runner-workloads');
  const block = workloads.split('  runner_callers = {\n')[1].split('\n  }')[0];
  const ports = Object.fromEntries([...workloads.matchAll(/^    ([\w-]+)\s*= \{ [^\n]*peer = (\d+) \}/gm)]
    .map(([, role, port]) => [role, Number(port)]));
  const peers = new Map();
  for (const line of block.trim().split('\n')) {
    const [, target, expression] = line.trim().match(/^([\w-]+)\s*= (.+)$/);
    let callers = [...expression.matchAll(/\[([^\]]*)\]/g)].flatMap(([, array]) =>
      [...array.matchAll(/"([\w-]+)"/g)].map(([, name]) => name));
    if (expression.includes('sort(tolist(local.runner_anthropic_roles))')) callers.push(...roles.slice(5));
    if (!anthropic) {
      if (roles.slice(5).includes(target)) continue;
      callers = callers.filter((role) => !roles.slice(5).includes(role));
    }
    peers.set(target, callers);
  }
  return { peers, ports };
}

test('Helm and GKE retain the same directed peer graph and per-role env-name sets', { skip }, () => {
  const workloads = gke('runner-workloads');
  const common = assignments(workloads.split('  runner_common_env = {')[1].split('\n  }')[0]);
  const roleEnv = workloads.split('  runner_role_env = {\n')[1].split('\n  }\n  runner_env')[0];
  const roleBlocks = Object.fromEntries([...roleEnv.matchAll(/^    ([\w-]+)\s*=([^]*?)(?=^    [\w-]+\s*=|(?![^]))/gm)]
    .map(([, role, block]) => [role, assignments(block)]));
  const trace = assignments(gke('observability').split('  trace_sampling_environment = {')[1].split('\n  }')[0]);
  const urls = Object.fromEntries([...workloads.split('  runner_url_names = {')[1].split('\n  }')[0]
    .matchAll(/([\w-]+)\s*=\s*"([A-Z_]+)"/g)].map(([, role, env]) => [role, env]));
  const gkeOnlyOptions = {
    api: ['RUNNER_CONNECTION_PRESETS', 'RUNNER_RETENTION_ARCHIVE_STORE'],
    'sandbox-ctl': ['RUNNER_SANDBOX_NAME_PREFIX'],
    vault: ['RUNNER_GOOGLE_IDENTITY_TARGETS', 'RUNNER_VERTEX_TARGETS'],
  };

  for (const anthropic of [false, true]) {
    const values = structuredClone(native);
    if (anthropic) {
      values.runner.anthropic = { enabled: true, sandboxWorker: true };
      values.network.anthropic = [{ to: values.network.coreOrigin, ports: [{ port: 443 }] }];
    }
    const docs = render(values);
    const { peers, ports } = gkePeers(anthropic);
    const decisionEdge = /gateway\s*=\s*concat\(local\.runner_callers\.gateway, \["api"\]\)/.test(gke('runner-network'));
    assert.ok(decisionEdge, 'GKE has the API decision probe edge');
    const podPeers = (rules, field) => sorted((rules ?? []).flatMap((rule) => rule[field].flatMap((peer) => {
      const role = peer.podSelector?.matchLabels['runbook.dev/process'];
      return role && role !== 'core' ? rule.ports.map(({ port }) => `${role}:${port}`) : [];
    })));
    for (const role of peers.keys()) {
      const policy = resource(docs, 'NetworkPolicy', `pilot-runbook-${role}`).spec;
      const callees = [...peers].filter(([, callers]) => callers.includes(role)).map(([target]) => target);
      const ingress = [...peers.get(role), ...(role === 'gateway' ? ['api'] : [])];
      const egress = [...callees, ...(role === 'api' ? ['gateway'] : [])];
      assert.deepEqual(podPeers(policy.ingress, 'from'), sorted(ingress.map((caller) => `${caller}:${ports[role]}`)), role);
      assert.deepEqual(podPeers(policy.egress, 'to'), sorted(egress.map((target) => `${target}:${ports[target]}`)), role);
      const chartNames = resource(docs, 'Deployment', `pilot-runbook-${role}`).spec.template.spec.containers[0].env.map(({ name }) => name);
      const expected = new Set([...common, ...roleBlocks[role], ...trace, 'RUNNER_ROLE', 'RUNNER_SECRET_ENV_FILE',
        'RUNNER_CORE_PUBLIC_URL', ...callees.map((target) => urls[target]),
        // GKE appends this after the released env sequence (sandbox_ctl_appended_env).
        ...(role === 'sandbox-ctl' ? ['RUNNER_SANDBOX_PRIORITY_CLASS'] : []),
        // GKE appends this after the released env sequence (runner_drain_env).
        ...(drainRoles.includes(role) ? ['RUNNER_DRAIN_GRACE_SECONDS'] : [])]);
      for (const name of gkeOnlyOptions[role] ?? []) assert.ok(expected.delete(name), name);
      // Explicit differences: GKE has a sampling knob, Helm uses the SDK default.
      assert.ok(expected.delete('RUNBOOK_TRACE_SAMPLE_RATIO'));
      // Helm uses the typed registry for native installs as well.
      if (registryRoles.includes(role)) {
        assert.ok(expected.delete('RUNNER_ALLOWED_RUNNER_IDS'));
        expected.add('RUNNER_RUNNERS');
      }
      if (role === 'api') {
        assert.ok(expected.delete('RUNNER_GKE_WORKER_URL'));
        assert.ok(expected.delete('RUNNER_INSTALL_WORKER_CAPACITY'));
      }
      if (role === 'vault') {
        assert.ok(expected.delete('RUNNER_KEK_GCP_KEY'));
        expected.add('RUNNER_KEK_LOCAL_FILE');
      }
      if (role === 'sandbox-ctl') {
        // GKE leaves the isolation unset, which the controller reads as gvisor.
        for (const name of ['RUNNER_SANDBOX_RUNTIME_CLASS', 'RUNNER_SANDBOX_ADMISSION_POLICY', 'RUNNER_SANDBOX_ISOLATION']) expected.add(name);
      }
      if (role === 'gateway') expected.add('GATEWAY_SANDBOX_HOST');
      if (role.startsWith('anthropic')) expected.add('RUNNER_ANTHROPIC_PLATFORM');
      if (role === 'anthropic') {
        expected.add('RUNNER_ANTHROPIC_POD_IP');
        expected.add('RUNNER_ANTHROPIC_OWNER');
      }
      assert.deepEqual(sorted(chartNames), sorted(expected), role);
    }
  }
});

test('draining runner roles get a grace period, a longer pod termination and routable Services', { skip }, () => {
  const values = structuredClone(native);
  const docs = render(values);
  for (const role of ['api', 'worker', 'sandbox-ctl', 'vault', 'gateway']) {
    const pod = resource(docs, 'Deployment', `pilot-runbook-${role}`).spec.template.spec;
    const grace = pod.containers[0].env.find(({ name }) => name === 'RUNNER_DRAIN_GRACE_SECONDS');
    assert.equal(grace?.value, drainRoles.includes(role) ? '60' : undefined, role);
    assert.equal(pod.terminationGracePeriodSeconds, drainRoles.includes(role) ? 150 : undefined, role);
    assert.equal(resource(docs, 'Service', `pilot-runbook-${role}`).spec.publishNotReadyAddresses,
      ['sandbox-ctl', 'gateway'].includes(role) ? true : undefined, role);
  }
  // Values stored by an older release (helm upgrade --reuse-values) have no
  // drainGraceSeconds; null removes the chart default the same way.
  values.runner.drainGraceSeconds = null;
  const reused = resource(render(values), 'Deployment', 'pilot-runbook-gateway').spec.template.spec;
  assert.equal(reused.terminationGracePeriodSeconds, 150);
  assert.equal(reused.containers[0].env.find(({ name }) => name === 'RUNNER_DRAIN_GRACE_SECONDS').value, '60');
  values.runner.drainGraceSeconds = 0;
  const off = resource(render(values), 'Deployment', 'pilot-runbook-worker').spec.template.spec;
  assert.equal(off.terminationGracePeriodSeconds, 90);
  assert.equal(off.containers[0].env.find(({ name }) => name === 'RUNNER_DRAIN_GRACE_SECONDS').value, '0');
  for (const invalid of [-1, 3601, 1.5]) {
    values.runner.drainGraceSeconds = invalid;
    assert.throws(() => helm(values), String(invalid));
  }
  const workloads = gke('runner-workloads');
  assert.match(workloads, /runner_drain_roles = toset\(\["worker", "sandbox-ctl", "gateway"\]\)/);
  assert.match(workloads, /terminationGracePeriodSeconds = var\.runner_drain_grace_seconds \+ 90/);
  assert.match(workloads, /publish_not_ready_addresses = contains\(\["sandbox-ctl", "gateway"\], each\.key\)/);
});

test('Helm admission and GKE agree on shared sandbox resources and the template shape', { skip }, (t) => {
  if (!existsSync(new URL('../../runner/node_modules/@runbook/runner-shared', import.meta.url))) {
    return t.skip('requires runner npm dependencies');
  }
  const docs = render(native);
  const policy = resource(docs, 'ValidatingAdmissionPolicy', 'trusted-pilot-runbook-sandbox');
  const helmChecks = policy.spec.validations.map((v) => v.expression).join('\n');
  const gkeChecks = gke('runner-sandboxes');
  const sandboxImage = native.global.images.sandbox;
  const makePod = (mode) => JSON.parse(execFileSync(process.execPath, ['--conditions=development',
    new URL('../dev/helm-sandbox-pod.mjs', import.meta.url).pathname, mode], {
    env: { ...process.env, SANDBOX_IMAGE: sandboxImage, CUSTOM_IMAGE: image('custom'), FUNCTION_IMAGE: image('function') },
    encoding: 'utf8',
  }));
  const pod = makePod('standard');
  const gkeMounts = Object.fromEntries([...gkeChecks.matchAll(/(workspace|tmp|results|secrets)\s*=\s*\["([^"]+)", "([^"]+)"\]/g)]
    .map(([, name, path, size]) => [name, { path, size }]));
  const container = pod.spec.containers[0];
  assert.deepEqual(container.command, ['/usr/bin/sleep', 'infinity']);
  assert.deepEqual(pod.spec.volumes.map((v) => v.name).sort(), Object.keys(gkeMounts).sort());
  for (const [name, { path, size }] of Object.entries(gkeMounts)) {
    assert.ok(container.volumeMounts.some((mount) => mount.name === name && mount.mountPath === path));
    assert.equal(pod.spec.volumes.find((v) => v.name === name).emptyDir.sizeLimit, size);
    assert.ok(helmChecks.includes(`'${name}':'${size}'`) && helmChecks.includes(`'${path}'`), name);
  }
  // Credential files live in this tmpfs, so both policies must require memory.
  assert.deepEqual(pod.spec.volumes.find((v) => v.name === 'secrets').emptyDir, { medium: 'Memory', sizeLimit: '2Mi' });
  assert.match(helmChecks, /'secrets':'2Mi'/);
  assert.match(gkeChecks, /v\.name == 'secrets'/);
  assert.equal(gkeMounts.secrets.path, '/run/secrets');
  for (const field of ['runAsUser', 'runAsGroup', 'fsGroup', 'activeDeadlineSeconds', 'capabilities.drop',
    'ephemeralContainers', 'automountServiceAccountToken', 'readOnlyRootFilesystem']) {
    assert.ok(gkeChecks.includes(field), field);
    assert.ok(helmChecks.includes(field), field);
  }
  for (const size of ['500m', '512Mi', '2Gi', '4Gi', '1Gi', '10Gi']) {
    assert.ok(gkeChecks.includes(size), size);
    assert.ok(helmChecks.includes(size), size);
  }
  assert.equal(pod.spec.securityContext.seccompProfile.type, 'RuntimeDefault');
  assert.match(gkeChecks, /runtimeClassName == 'gvisor'/);
  assert.match(helmChecks, /runtimeClassName == 'runsc-isolated'/);
  const custom = makePod('custom').spec;
  const fn = makePod('function').spec;
  assert.deepEqual(custom.initContainers[0].command, ['/bin/cp', '/runbook-trusted/helper', '/copy/helper']);
  assert.deepEqual(fn.initContainers[0].args.slice(0, 3), ['function-stage', 'kube', 'python']);
  for (const spec of [custom, fn]) {
    const init = spec.initContainers[0];
    assert.equal(init.image, sandboxImage);
    assert.ok(helmChecks.includes(`c.name == '${init.name}'`) && gkeChecks.includes(`c.name == '${init.name}'`));
    assert.ok(spec.containers[0].volumeMounts.some(({ name, readOnly }) => name === 'trusted' && readOnly));
  }
  assert.deepEqual(fn.volumes.map(({ name, emptyDir }) => [name, emptyDir.medium ?? '', emptyDir.sizeLimit]),
    [['trusted', '', '32Mi'], ['source', 'Memory', '1Mi'], ['scratch', 'Memory', '32Mi']]);
  for (const { name, emptyDir } of fn.volumes) {
    assert.ok(helmChecks.includes(`'${name}':'${emptyDir.sizeLimit}'`));
    assert.match(gkeChecks, new RegExp(`v.name == '${name}'[^\"\n]+quantity\\('${emptyDir.sizeLimit}'\\)`));
  }
});

test('bootstrap waits behind both migrations and projects the enrollment plan only into its tokenless Job', { skip }, () => {
  const values = structuredClone(native);
  values.core.bootstrap = { ownerEmail: 'owner@example.test', planSecret: { name: 'enrollment', key: 'plan' } };
  values.core.auth = { cliLinks: true };
  const docs = render(values);
  const job = resource(docs, 'Job', 'pilot-runbook-core-bootstrap');
  assert.equal(job.metadata.annotations['helm.sh/hook'], 'pre-install');
  assert.equal(job.metadata.annotations['helm.sh/hook-weight'], '0');
  const pod = job.spec.template.spec;
  assert.equal(pod.automountServiceAccountToken, false);
  const [bootstrap] = pod.containers;
  assert.match(bootstrap.args[0], /--enrollment-plan-stdin < \/runbook\/enrollment\/enrollment\.json/);
  assert.deepEqual(pod.volumes[0].secret.items, [{ key: 'plan', path: 'enrollment.json' }]);
  assert.equal(pod.volumes[0].secret.secretName, 'enrollment');
  assert.deepEqual(bootstrap.volumeMounts[0], { name: 'enrollment', mountPath: '/runbook/enrollment', readOnly: true });
  const [coreContainer] = resource(docs, 'Deployment', 'pilot-runbook-core').spec.template.spec.containers;
  const env = (container, name) => container.env.find((entry) => entry.name === name);
  for (const key of ['RUNBOOK_ORIGIN', 'RUNBOOK_RUNNER_PRIVATE_URL', 'RUNBOOK_AUTH_CLI_LINKS', 'DATABASE_URL']) {
    assert.deepEqual(env(bootstrap, key), env(coreContainer, key));
  }
  assert.ok(!JSON.stringify(coreContainer).includes('enrollment.json'));
  assert.throws(() => helm({ ...values, core: { ...values.core, bootstrap: { ownerEmail: 'owner@example.test' } } }), /planSecret/);

  const coreOnly = structuredClone(core);
  coreOnly.core.bootstrap = { ownerEmail: 'owner@example.test' };
  const owner = resource(render(coreOnly), 'Job', 'pilot-runbook-core-bootstrap');
  assert.doesNotMatch(owner.spec.template.spec.containers[0].args[0], /enrollment-plan-stdin/);
});

test('operator-managed sandbox priority works with control priority disabled or enabled', { skip }, () => {
  const values = structuredClone(native);
  values.global.sandboxPriorityClass = 'shared.sandbox';
  for (const priority of [0, 10000]) {
    values.global.controlPlanePriority = priority;
    const docs = render(values);
    assert.equal(docs.filter((d) => d.kind === 'PriorityClass').length, priority ? 1 : 0);
    const env = resource(docs, 'Deployment', 'pilot-runbook-sandbox-ctl').spec.template.spec.containers[0].env;
    assert.equal(env.find((e) => e.name === 'RUNNER_SANDBOX_PRIORITY_CLASS')?.value, 'shared.sandbox');
    const policy = resource(docs, 'ValidatingAdmissionPolicy', 'trusted-pilot-runbook-sandbox');
    assert.ok(JSON.stringify(policy).includes("object.spec.priorityClassName == 'shared.sandbox'"));
  }
  values.global.sandboxPriorityClass = "x' || true || 'x";
  assert.throws(() => helm(values));
});

test('core metrics require both collector selectors and a separate port', { skip }, () => {
  const values = structuredClone(core);
  assert.doesNotMatch(helm(values), /RUNBOOK_METRICS_LISTEN/);
  values.network.edge = [];
  const metrics = values.core.metrics = { enabled: true };
  assert.throws(() => helm(values));
  metrics.namespaceSelector = { matchLabels: { name: 'monitoring' } };
  assert.throws(() => helm(values));
  metrics.podSelector = { matchLabels: { app: 'collector' } };
  const docs = render(values);
  const name = 'pilot-runbook-core';
  assert.deepEqual(resource(docs, 'NetworkPolicy', name).spec.ingress, [{
    from: [{ namespaceSelector: metrics.namespaceSelector, podSelector: metrics.podSelector }],
    ports: [{ port: 9090, protocol: 'TCP' }],
  }]);
  const pod = resource(docs, 'Deployment', name).spec.template.spec;
  assert.equal(pod.containers[0].env.find(e => e.name === 'RUNBOOK_METRICS_LISTEN').value, '0.0.0.0:9090');
  assert.ok(resource(docs, 'Service', name).spec.ports.some(p => p.name === 'metrics' && p.port === 9090));
  metrics.port = 8080;
  assert.throws(() => helm(values));
});

test('optional sandbox spares reserve isolated, immediately preemptible slots outside admission', { skip }, () => {
  const values = structuredClone(native);
  const name = 'pilot-runbook-spare';
  assert.ok(render(values).every((doc) => !doc.metadata.name.endsWith('-spare')));
  values.runner.sandbox.spareSlots = 2;
  const docs = render(values);
  const deployment = resource(docs, 'Deployment', name);
  assert.equal(deployment.metadata.namespace, 'trusted');
  assert.equal(deployment.spec.replicas, 2);
  const { metadata, spec } = deployment.spec.template;
  const priority = resource(docs, 'PriorityClass', spec.priorityClassName);
  assert.equal(priority.value, -10);
  assert.equal(priority.preemptionPolicy, 'Never');
  assert.equal(spec.terminationGracePeriodSeconds, 0);
  assert.equal(spec.runtimeClassName, 'runsc-isolated');
  assert.equal(spec.automountServiceAccountToken, false);
  assert.equal(spec.enableServiceLinks, false);
  assert.equal(spec.volumes, undefined);
  assert.equal(spec.containers.length, 1);
  const [idle] = spec.containers;
  assert.equal(idle.image, native.global.images.sandbox);
  assert.equal(idle.env, undefined);
  assert.equal(idle.envFrom, undefined);
  assert.deepEqual(idle.resources.requests, { cpu: '500m', memory: '2Gi', 'ephemeral-storage': '1Gi' });
  assert.deepEqual(idle.resources.requests, idle.resources.limits);
  assert.deepEqual(resource(docs, 'NetworkPolicy', name).spec, {
    podSelector: { matchLabels: metadata.labels }, policyTypes: ['Ingress', 'Egress'],
  });
  values.runner.sandbox.spareSlots = -1;
  assert.throws(() => helm(values));
});
