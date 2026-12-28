// Test that deploy/terraform/gcp-gke formatting and syntax validate cleanly.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const tfDir = fileURLToPath(new URL('../../deploy/terraform/gcp-gke', import.meta.url));

function assertNonRootPod(pod) {
  const [security] = pod.security_context;
  assert.equal(security.run_as_non_root, true);
  assert.equal(security.run_as_user, '10001');
  assert.equal(security.run_as_group, '10001');
}

function findTerraform() {
  if (existsSync('/opt/homebrew/bin/terraform')) return '/opt/homebrew/bin/terraform';
  const probe = spawnSync('which', ['terraform'], { encoding: 'utf8' });
  if (probe.status === 0 && probe.stdout.trim()) return probe.stdout.trim();
  return null;
}

test('terraform fmt and validate for deploy/terraform/gcp-gke', (t) => {
  const terraform = findTerraform();
  if (!terraform) {
    t.skip('terraform binary not found');
    return;
  }

  // Check formatting
  const fmt = spawnSync(terraform, ['fmt', '-check', '-recursive'], {
    cwd: tfDir,
    encoding: 'utf8',
  });
  assert.equal(fmt.status, 0, `terraform fmt -check failed:\n${fmt.stdout}\n${fmt.stderr}`);

  // Validate configuration
  const init = spawnSync(terraform, ['init', '-backend=false'], {
    cwd: tfDir,
    encoding: 'utf8',
  });
  assert.equal(init.status, 0, `terraform init -backend=false failed:\n${init.stdout}\n${init.stderr}`);

  const val = spawnSync(terraform, ['validate'], {
    cwd: tfDir,
    encoding: 'utf8',
  });
  assert.equal(val.status, 0, `terraform validate failed:\n${val.stdout}\n${val.stderr}`);
});

test('Google sign-in: the ID goes to the ConfigMap, the secret only to the Secret', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (name) => readFileSync(`${tfDir}/${name}`, 'utf8');
  const variables = read('variables.tf');
  assert.match(variables, /variable "google_client_secret" \{[^}]*sensitive\s*=\s*true/s);
  assert.match(read('workload.tf'), /RUNBOOK_GOOGLE_CLIENT_ID\s*=\s*var\.google_client_id/);
  assert.doesNotMatch(read('workload.tf'), /google_client_secret/);
  assert.match(read('secrets.tf'), /RUNBOOK_GOOGLE_CLIENT_SECRET\s*=\s*var\.google_client_secret/);
  assert.match(read('ingress.tf'), /sslPolicy\s*=\s*var\.ssl_policy/);
});

test('migration Job: its proxy reaches a private-IP instance and the kubelet can probe it', async () => {
  const { readFileSync } = await import('node:fs');
  const migration = readFileSync(`${tfDir}/migration.tf`, 'utf8');
  // Like the Deployment's proxy: private IP, health server on the pod IP.
  assert.match(migration, /"--private-ip"/);
  assert.match(migration, /"--http-address=0\.0\.0\.0"/);
  // Postgres listens on 127.0.0.1 only, so a tcpSocket probe on 5432 never passes.
  assert.doesNotMatch(migration, /tcpSocket/);
  assert.match(migration, /httpGet\s*=\s*\{\s*path\s*=\s*"\/startup"\s*port\s*=\s*9801/);
  // The Service and PDB select app.kubernetes.io/name = runbook; the Job's pod must not match.
  const podLabels = migration.match(/template = \{\s*#[^\n]*\n[^\n]*\n\s*metadata = \{\s*labels = merge\(var\.labels, \{([^}]*)\}/s);
  assert.ok(podLabels, 'pod template labels found');
  assert.doesNotMatch(podLabels[1], /"app\.kubernetes\.io\/name"\s*=\s*"runbook"\s*$/m);
});

test('every container sets ephemeral-storage, so Autopilot does not change the applied manifest', async () => {
  const { readFileSync } = await import('node:fs');
  const migration = readFileSync(`${tfDir}/migration.tf`, 'utf8');
  const workload = readFileSync(`${tfDir}/workload.tf`, 'utf8');
  // Two containers each: requests and limits.
  assert.equal((migration.match(/"ephemeral-storage"\s*=\s*"1Gi"/g) || []).length, 4);
  assert.equal((workload.match(/"ephemeral-storage"\s*=\s*"1Gi"/g) || []).length, 4);
});

test('the load balancer is a trusted proxy, and config or secret changes roll the pods', async () => {
  const { readFileSync } = await import('node:fs');
  const workload = readFileSync(`${tfDir}/workload.tf`, 'utf8');
  assert.match(
    workload,
    /RUNBOOK_TRUSTED_PROXIES\s*=\s*"35\.191\.0\.0\/16,130\.211\.0\.0\/16,\$\{google_compute_global_address\.ingress_ip\[0\]\.address\}"/,
  );
  assert.match(workload, /"runbook\.dev\/config-sha256"\s*=\s*sha256\(jsonencode\(kubernetes_config_map\.runbook_config\.data\)\)/);
  // The managed Secret is optional (manage_secret_values); when the module manages it, its hash rolls the pods.
  assert.match(workload, /var\.manage_secret_values \? \{\s*"runbook\.dev\/secret-sha256"\s*=\s*nonsensitive\(sha256\(jsonencode\(kubernetes_secret\.runbook_secrets\[0\]\.data\)\)\)/);
});

test('the app container runs as the image user by number, and the image names it by number', async () => {
  const { readFileSync } = await import('node:fs');
  const workload = readFileSync(`${tfDir}/workload.tf`, 'utf8');
  assert.match(workload, /run_as_non_root\s*=\s*true\s*run_as_user\s*=\s*10001\s*run_as_group\s*=\s*10001/);
  const dockerfile = readFileSync(new URL('../../Dockerfile', import.meta.url), 'utf8');
  assert.match(dockerfile, /^USER 10001:10001$/m);
  assert.match(dockerfile, /useradd --system --uid 10001/);
});

test('the Service ignores the NEG status annotation GKE writes onto it', async () => {
  const { readFileSync } = await import('node:fs');
  const workload = readFileSync(`${tfDir}/workload.tf`, 'utf8');
  assert.match(workload, /ignore_changes\s*=\s*\[metadata\[0\]\.annotations\["cloud\.google\.com\/neg-status"\]\]/);
});

test('the runner switch selects five process KSAs and only the database identities', (t) => {
  const terraform = findTerraform();
  if (!terraform || !existsSync(`${tfDir}/.terraform`)) {
    t.skip('Terraform providers are unavailable');
    return;
  }
  const state = mkdtempSync(join(tmpdir(), 'runbook-runner-terraform-'));
  t.after(() => rmSync(state, { recursive: true, force: true }));
  const names = (enabled) => {
    const result = spawnSync(terraform, ['console', '-no-color', `-state=${join(state, 'terraform.tfstate')}`, '-var', `runner_enabled=${enabled}`,
      '-var', `runner_image=ghcr.io/angler-ai/runbook-runner@sha256:${'a'.repeat(64)}`,
      '-var', `runner_sandbox_image=ghcr.io/angler-ai/runbook-sandbox@sha256:${'b'.repeat(64)}`,
    ], {
      cwd: tfDir, encoding: 'utf8', input: 'jsonencode([sort(tolist(local.runner_processes)), sort(tolist(local.runner_google_identities))])\n',
    });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(JSON.parse(result.stdout));
  };
  assert.deepEqual(names(false), [[], []]);
  assert.deepEqual(names(true), [['api', 'gateway', 'sandbox-ctl', 'vault', 'worker'], ['api', 'bootstrap', 'vault']]);
});

test('sandbox permissions, admission, and gateway listener range are restricted', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (name) => readFileSync(`${tfDir}/${name}`, 'utf8');
  const sandbox = read('runner-sandboxes.tf');
  assert.match(sandbox, /resources\s*=\s*\["pods\/exec"\]\s*verbs\s*=\s*\["get", "create"\]/);
  assert.match(sandbox, /failurePolicy\s*=\s*"Fail"/);
  assert.match(sandbox, /paramKind\s*=\s*\{ apiVersion = "v1", kind = "ConfigMap" \}/);
  assert.match(sandbox, /parameterNotFoundAction\s*=\s*"Deny"/);
  assert.match(sandbox, /params\.data\.exists\(k, params\.data\[k\] == c\.image\)/);
  assert.match(sandbox, /validationActions\s*=\s*\["Deny"\]/);
  assert.match(sandbox, /resource "kubernetes_resource_quota_v1"/);
  assert.match(sandbox, /resource "kubernetes_limit_range_v1"/);
  assert.match(sandbox, /object\.spec\.runtimeClassName == 'gvisor'/);
  const network = read('runner-network.tf');
  assert.equal([...network.matchAll(/port\s*=\s*"20000"\s+end_port\s*=\s*29999/g)].length, 2);
  assert.match(network, /"199\.36\.153\.4\/30"\s*=\s*443/);
  assert.match(network, /"169\.254\.0\.0\/16"/);
});

test('runner workloads mount CSI references and the bootstrap job uses private-IP IAM authentication', async () => {
  const { readFileSync } = await import('node:fs');
  const read = (name) => readFileSync(`${tfDir}/${name}`, 'utf8');
  const workloads = read('runner-workloads.tf');
  assert.match(workloads, /driver\s*=\s*"secrets-store-gke\.csi\.k8s\.io"/);
  assert.doesNotMatch(workloads, /secret_data|kubernetes_secret"/);
  assert.match(workloads, /"--private-ip", "--auto-iam-authn"/);
  assert.match(workloads, /strategy\s*=\s*\{ type = "Recreate" \}/);
  assert.match(read('runner-database.tf'), /merge\(local\.runner_proxy, \{ restartPolicy = "Always" \}\)/);
  assert.match(read('runner-database.tf'),
    /"runner_database_migration" \{[\s\S]*?computed_fields\s*=\s*\[[^\]]*"spec.template.metadata.labels"/,
    'the Kubernetes Job controller adds labels to the submitted pod template');
  assert.match(read('workload.tf'), /RUNBOOK_RUNNER_PRIVATE_URL\s*=\s*local\.runner_api_url/);
});

test('OAuth callback backend disables access logging', async () => {
  const { readFileSync } = await import('node:fs');
  assert.match(readFileSync(`${tfDir}/ingress.tf`, 'utf8'), /logging\s*=\s*\{\s*enable\s*=\s*false/);
});

test('sandbox policy permits only the authenticated gateway listener range', async () => {
  const { readFileSync } = await import('node:fs');
  const policy = readFileSync(`${tfDir}/runner-network.tf`, 'utf8').split('"sandboxes" {')[1].split('\nresource ')[0];
  assert.equal([...policy.matchAll(/\begress \{/g)].length, 1);
  assert.match(policy, /end_port = 29999/);
});

test('enabling the runner asserts existing cluster capabilities and denies unlabeled pods by default', async () => {
  const { readFileSync } = await import('node:fs');
  const setup = readFileSync(`${tfDir}/runner-setup.tf`, 'utf8');
  for (const check of [/precondition/, /enable_autopilot/, /ADVANCED_DATAPATH/, /secret_manager_config\[0\]\.enabled/, /runner_supports_end_port/, /gvisor/]) {
    assert.match(setup, check);
  }
  assert.match(readFileSync(`${tfDir}/runner-network.tf`, 'utf8'),
    /"runner_default_deny" \{[\s\S]*?pod_selector \{\}\s+policy_types = \["Ingress", "Egress"\]/);
});

test('infrastructure-only stage has no secret IAM instances for absent references', async () => {
  const { readFileSync } = await import('node:fs');
  const workloads = readFileSync(`${tfDir}/runner-workloads.tf`, 'utf8');
  assert.match(workloads, /"google_secret_manager_secret_iam_member" "runner" \{\s*for_each\s*= var.runner_enabled \? var.runner_secret_versions : \{\}\s*secret_id\s*= split\("\/versions\/", each.value\)\[0\]/);
});

test('sandbox IAM setup rejects conditional project, ancestor and resource grants', (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'runbook-sandbox-iam-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return import('node:fs').then(({ writeFileSync }) => {
    writeFileSync(join(dir, 'gcloud'), `#!/bin/sh
case "$1 $2" in
  "projects get-ancestors") echo '[{"type":"project","id":"123"},{"type":"folder","id":"456"},{"type":"organization","id":"789"}]' ;;
  "projects get-iam-policy"|"resource-manager folders"|"organizations get-iam-policy")
    if [ "$1" = "$RB_SCOPE" ]; then printf '%s' "$RB_POLICY"; else echo '{"bindings":[]}'; fi ;;
  "asset search-all-iam-policies")
    [ "$3" = "--scope=organizations/789" ] || exit 3
    [ "$4" = '--query=policy:"example.svc.id.goog" OR policy:allAuthenticatedUsers' ] || exit 4
    if [ "$1" = "$RB_SCOPE" ]; then printf '[{"policy":%s}]' "$RB_POLICY"; else echo '[]'; fi ;;
  *) exit 2 ;;
esac
`, { mode: 0o700 });
    const pool = 'iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/example.svc.id.goog';
    const run = (scope, member) => spawnSync('python3', [join(tfDir, 'check-sandbox-iam.py')], {
      input: JSON.stringify({ project: 'example', project_number: '123', cluster_name: 'example', location: 'us-east1', sandbox_uid: 'sandbox-uid',
        sandbox_namespace: 'runbook-test2-runbook-sandboxes', sandbox_account: 'runbook-test2-sandbox' }),
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, RB_SCOPE: scope,
        RB_POLICY: JSON.stringify({ bindings: [{ role: 'roles/viewer', members: [member],
          condition: { expression: 'true' } }] }) },
      encoding: 'utf8',
    });
    const allowed = run('asset', `principal://${pool}/subject/ns/runbook-runner/sa/vault`);
    assert.equal(allowed.status, 0, allowed.stderr);
    for (const [scope, member] of [
      ['projects', 'allAuthenticatedUsers'],
      ['asset', 'allAuthenticatedUsers'],
      ['projects', `principalSet://${pool}/*`],
      ['resource-manager', `principalSet://${pool}/namespace/runbook-test2-runbook-sandboxes`],
      ['organizations', 'serviceAccount:example.svc.id.goog[runbook-test2-runbook-sandboxes/runbook-test2-sandbox]'],
      ['asset', `principal://${pool}/subject/ns/runbook-test2-runbook-sandboxes/sa/runbook-test2-sandbox`],
      ['asset', `principal://${pool}/kubernetes.serviceaccount.uid/sandbox-uid`],
      ['asset', `principalSet://${pool}/kubernetes.cluster/https://container.googleapis.com/v1/projects/example/locations/us-east1/clusters/example`],
    ]) {
      const denied = run(scope, member);
      assert.notEqual(denied.status, 0);
      assert.match(denied.stderr, /grants access to the sandbox/);
    }
  });
});

const planInputs = `
variables {
  project_id = "runbook-plan-fixture"
  region = "us-central1"
  network = "projects/runbook-plan-fixture/global/networks/fixture"
  subnetwork = "projects/runbook-plan-fixture/regions/us-central1/subnetworks/fixture"
  create_cluster = true
  app_domain = "runbook.example"
  image = "example.com/runbook@sha256:${'a'.repeat(64)}"
  runner_image = "ghcr.io/angler-ai/runbook-runner@sha256:${'b'.repeat(64)}"
  runner_sandbox_image = "ghcr.io/angler-ai/runbook-sandbox@sha256:${'c'.repeat(64)}"
  cloud_sql_private_cidr = "10.42.0.0/24"
  blob_store = "gcs"
}

mock_provider "google" {}
override_resource {
  target = google_container_cluster.autopilot[0]
  values = {
    endpoint = "192.0.2.1"
    master_auth = [{ cluster_ca_certificate = "Y2E=" }]
    master_version = "1.35.0-gke.1"
  }
}
mock_provider "google-beta" {}
mock_provider "kubernetes" {}
mock_provider "random" {}
mock_provider "external" {}
override_data {
  target = data.google_project.runner[0]
  values = { number = "123456789" }
}
override_data {
  target = data.external.runner_sandbox_iam[0]
  values = { result = { safe = "true" } }
}
`;

function planFixture(t, terraform, config, baseline) {
  const dir = mkdtempSync(join(tmpdir(), 'runbook-gke-plan-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const run = (args, options) => {
    const result = spawnSync(args[0], args.slice(1), {
      cwd: dir, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, ...options,
    });
    assert.equal(result.status, 0, `${args.join(' ')} failed:\n${result.stderr}\n${result.stdout.slice(-8000)}`);
    return result.stdout;
  };
  const configFiles = (name) => name.endsWith('.tf') || name === '.terraform.lock.hcl';
  const files = baseline
    ? run(['git', '-C', tfDir, 'ls-tree', '--name-only', '--full-tree', `${baseline}:deploy/terraform/gcp-gke`]).trim().split('\n').filter(configFiles)
    : readdirSync(tfDir).filter(configFiles);
  for (const name of files) {
    const content = baseline
      ? run(['git', '-C', tfDir, 'show', `${baseline}:deploy/terraform/gcp-gke/${name}`])
      : readFileSync(join(tfDir, name), 'utf8');
    // The Kubernetes mock does not use transport settings. Terraform 1.9
    // otherwise tries to index the mock cluster's unpopulated CA list.
    writeFileSync(join(dir, name), name === 'main.tf'
      ? content.replace(/^  cluster_ca_cert\s*=.*$/m, '  cluster_ca_cert = ""')
      : content);
  }
  const init = [terraform, 'init', '-backend=false', '-input=false', '-no-color'];
  // Let registry init verify the baseline's ZIP checksums and record the
  // unpacked checksums Terraform needs for test in the temporary lock file.
  if (!baseline) {
    init.push('-lockfile=readonly');
    const providers = join(tfDir, '.terraform', 'providers');
    if (existsSync(providers)) init.push(`-plugin-dir=${providers}`);
  }
  run(init);
  mkdirSync(join(dir, 'tests'));
  writeFileSync(join(dir, 'tests', 'deployment.tftest.hcl'), planInputs + config);
  const result = run([terraform, 'test', '-json', '-verbose']);
  return result.trim().split('\n').map((line) => JSON.parse(line))
    .filter((entry) => entry.type === 'test_plan')
    .map((entry) => entry.test_plan);
}

const enrolledRunnerInputs = `
    runner_database_bootstrap_ready = true
    runner_install = {
      id = "fixture"
      org_id = "fixture"
      group_id = "fixture"
      runner_id = "fixture"
      role_prefix = "fixture"
    }
    runner_secret_versions = {
${['api', 'gateway', 'sandbox-ctl', 'vault', 'worker'].map((role) =>
    `      ${role} = "projects/runbook-plan-fixture/secrets/runbook-test-${role}/versions/1"`).join('\n')}
    }
`;

test('default GKE plans retain the resource arguments from v0.2.4', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');
  const baseline = 'refs/tags/v0.2.4';
  const tag = spawnSync('git', ['show-ref', '--verify', '--quiet', baseline], {
    cwd: tfDir, encoding: 'utf8',
  });
  if (tag.status === 1) return t.skip('GKE plan baseline tag v0.2.4 is unavailable');
  assert.equal(tag.status, 0, tag.stderr || tag.error?.message);

  const runs = `
run "core" {
  command = plan
}
run "runner" {
  command = plan
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
  }
}
`;
  const before = planFixture(t, terraform, runs, baseline);
  const after = planFixture(t, terraform, runs);
  assert.equal(before.length, 2);
  // 0.2.6 deliberately appends RUNNER_CORE_PUBLIC_URL to each runner
  // process's env, 0.3.2 appends RUNNER_SANDBOX_PRIORITY_CLASS to
  // sandbox-ctl's and 0.4.0 appends RUNNER_DRAIN_GRACE_SECONDS to the
  // draining processes'; the append-only workload test checks their positions.
  const addedSince = new Set(['RUNNER_CORE_PUBLIC_URL', 'RUNNER_SANDBOX_PRIORITY_CLASS', 'RUNNER_DRAIN_GRACE_SECONDS']);
  const withoutAdded = (value) => Array.isArray(value)
    ? value.filter((entry) => !addedSince.has(entry?.name)).map(withoutAdded)
    : value && typeof value === 'object'
      ? Object.fromEntries(Object.entries(value).map(([key, inner]) => [key, withoutAdded(inner)]))
      : value;
  const managedArguments = (plans) => plans.map((plan) => Object.fromEntries(plan.resource_changes
    .filter(({ mode }) => mode === 'managed')
    .map(({ address, change }) => [address, withoutAdded(change.after)])));
  // Apply only the intentional pod identity changes to the release baseline.
  // The runner migration gets a new name because Job templates are immutable.
  const expected = managedArguments(before);
  const actual = managedArguments(after);
  // 0.3.2 gives control plane Deployments a non-preempting priority and
  // sandboxes an explicit priority-0 class.
  const control = 'runbook-control-10000-never';
  const classes = {
    'kubernetes_priority_class_v1.control_plane[0]': { name: control, value: 10000, preemption_policy: 'Never' },
    'kubernetes_priority_class_v1.sandbox[0]': { name: 'runbook-sandbox', value: 0, preemption_policy: 'PreemptLowerPriority' },
  };
  const sandboxCheck = "(has(object.spec.priorityClassName) && object.spec.priorityClassName == 'runbook-sandbox') || " +
    "(request.operation == 'UPDATE' && !has(object.spec.priorityClassName) && !has(oldObject.spec.priorityClassName))";
  for (const [index, resources] of expected.entries()) {
    for (const [address, { name, value, preemption_policy }] of Object.entries(classes)) {
      const added = actual[index][address];
      if (!added) {
        assert.ok(address.includes('sandbox') && !resources['kubernetes_manifest.sandbox_policy[0]'], `${address} is missing`);
        continue;
      }
      assert.equal(resources[address], undefined);
      assert.equal(added.metadata[0].name, name);
      assert.equal(added.value, value);
      assert.equal(added.preemption_policy, preemption_policy);
      assert.equal(added.global_default, false);
      resources[address] = added;
    }
    const policy = resources['kubernetes_manifest.sandbox_policy[0]'];
    if (policy) {
      const validations = policy.manifest.spec.validations;
      const position = validations.findIndex(({ expression }) => expression.endsWith(' && !has(object.spec.priorityClassName)'));
      assert.notEqual(position, -1);
      const { message } = validations[position];
      validations.splice(position, 1,
        { ...validations[position], expression: validations[position].expression.replace(/ && !has\(object\.spec\.priorityClassName\)$/, '') },
        { expression: sandboxCheck, message });
      // 0.7.0 mounts an in-memory secrets volume in every sandbox. The policy
      // admits exactly that volume and keeps the others on disk.
      const secrets = validations.findIndex(({ expression }) => expression.includes("v.name == 'tmp' && quantity("));
      assert.notEqual(secrets, -1);
      validations.splice(secrets, 0, { ...validations[secrets], expression: validations[secrets].expression
        .replaceAll("'tmp'", "'secrets'").replace("'/tmp'", "'/run/secrets'").replace("'256Mi'", "'2Mi'") });
      const onDisk = "(!has(v.emptyDir.medium) || v.emptyDir.medium == '')";
      let resized = 0;
      for (const validation of validations) {
        const { expression } = validation;
        if (!/\(size\(object\.spec\.volumes\) == |size\(c\.volumeMounts\) == (?:3 |\(c\.image)/.test(expression)) continue;
        if (expression.startsWith('!')) continue;
        validation.expression = expression
          .replace(/(size\((?:object\.spec\.volumes|c\.volumeMounts)\) == )3 /, '$14 ')
          .replace('? 3 : 4)', '? 4 : 5)')
          .replace(onDisk, `(v.name == 'secrets' ? has(v.emptyDir.medium) && v.emptyDir.medium == 'Memory' : ${onDisk})`);
        assert.notEqual(validation.expression, expression);
        resized++;
      }
      assert.equal(resized, 2);
    }
    // New local checks have no cluster resources of their own.
    delete actual[index]['terraform_data.core_migration'];
    delete actual[index]['terraform_data.runner_migration[0]'];
    // The migration checks now read both terminal conditions outside the manifest.
    resources['kubernetes_manifest.migration_job'].wait = [];
    const core = resources['kubernetes_deployment.runbook'].spec[0].template[0].spec[0];
    core.priority_class_name = control;
    Object.assign(core.security_context[0], { run_as_non_root: true, run_as_user: '10001', run_as_group: '10001' });
    const proxy = core.container.find(({ name }) => name === 'cloud-sql-proxy');
    Object.assign(proxy.security_context[0], { run_as_user: '65532', run_as_group: '65532' });
    for (const [address, { manifest }] of Object.entries(resources)) {
      const migration = address === 'kubernetes_manifest.runner_database_migration[0]';
      if (!migration && !address.startsWith('kubernetes_manifest.runner[')) continue;
      if (migration) {
        const name = actual[index][address].manifest.metadata.name;
        assert.match(name, /^runner-migration-[a-f0-9]{16}$/);
        assert.notEqual(name, manifest.metadata.name);
        manifest.metadata.name = name;
        // 0.6.0 builds audit indexes concurrently, so the Job gets 30 minutes
        // and Terraform waits slightly longer.
        manifest.spec.activeDeadlineSeconds = 1800;
        resources[address].timeouts = [{ create: '35m', delete: null, update: '35m' }];
        resources[address].wait = [];
      }
      const pod = manifest.spec.template.spec;
      if (!migration) pod.priorityClassName = control;
      Object.assign(pod.securityContext, { runAsNonRoot: true, runAsUser: 10001, runAsGroup: 10001 });
      for (const container of [...(pod.initContainers ?? []), ...pod.containers]) {
        if (container.name === 'cloud-sql-proxy') {
          Object.assign(container.securityContext, { runAsUser: 65532, runAsGroup: 65532 });
        }
      }
    }
    // 0.4.0 drains the worker, sandbox controller and gateway on SIGTERM:
    // their pods get the default 60-second grace plus 90 seconds to stop, and
    // every runner Service states whether it publishes not-ready addresses
    // (only the sandbox controller and gateway do, so a draining pod stays
    // reachable).
    for (const [address, resource] of Object.entries(resources)) {
      const role = /^kubernetes_(?:manifest|service_v1)\.runner\["([^"]+)"\]$/.exec(address)?.[1];
      if (!role) continue;
      if (address.startsWith('kubernetes_service_v1.')) {
        resource.spec[0].publish_not_ready_addresses = ['sandbox-ctl', 'gateway'].includes(role);
      } else if (['worker', 'sandbox-ctl', 'gateway'].includes(role)) {
        resource.manifest.spec.template.spec.terminationGracePeriodSeconds = 150;
      }
    }
    // 0.4.0 versions the runner archive bucket and removes noncurrent
    // versions after runner_archive_noncurrent_version_days (default 7), so
    // erased step detail is gone within that window. Soft delete stays off.
    const archive = 'google_storage_bucket.runner_archives[0]';
    if (resources[archive]) {
      const rules = actual[index][archive].lifecycle_rule;
      assert.deepEqual(resources[archive].lifecycle_rule, []);
      assert.equal(rules.length, 1);
      assert.equal(rules[0].action[0].type, 'Delete');
      assert.equal(rules[0].condition[0].days_since_noncurrent_time, 7);
      assert.equal(rules[0].condition[0].age, null);
      resources[archive].versioning[0].enabled = true;
      resources[archive].lifecycle_rule = rules;
    }
  }
  assert.deepEqual(actual, expected);
});

test('a prefixed, labeled runner plans without public ingress', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  const [plan] = planFixture(t, terraform, `
run "temporary" {
  command = plan
  expect_failures = [check.runner_oauth_https]
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
    name_prefix = "runbook-test-"
    labels = { runbook-test = "true" }
    release_channel = "RAPID"
    deletion_protection = false
    replicas = 1
    sql_tier = "db-f1-micro"
    sql_final_backup = false
    sql_retain_backups_on_delete = false
    sql_deletion_protection = false
    sql_api_deletion_protection = false
    kms_prevent_destroy = false
    ingress_enabled = false
    runner_image = "us-central1-docker.pkg.dev/runbook-plan-fixture/runbook-test-images/runbook-test-runbook-runner@sha256:${'b'.repeat(64)}"
    runner_sandbox_image = "us-central1-docker.pkg.dev/runbook-plan-fixture/runbook-test-images/runbook-test-runbook-sandbox@sha256:${'c'.repeat(64)}"
    runner_sandbox_images = ["ghcr.io/example/sandbox@sha256:${'d'.repeat(64)}"]
    runner_registry_https_cidrs = ["192.0.2.1/32"]
    runner_retention_archive_days = "90"
    retention_live_days = "30"
    trace_export_enabled = true
    trace_sample_ratio = 0.1
  }
}
`);
  const resources = Object.fromEntries(plan.resource_changes
    .filter(({ mode }) => mode === 'managed')
    .map(({ address, change }) => [address, change.after]));
  const cluster = resources['google_container_cluster.autopilot[0]'];
  assert.equal(cluster.name, 'runbook-test-runbook-cluster');
  assert.equal(cluster.resource_labels['runbook-test'], 'true');
  assert.equal(cluster.release_channel[0].channel, 'RAPID');
  assert.equal(cluster.deletion_protection, false);
  const policy = resources['kubernetes_manifest.sandbox_policy[0]'].manifest;
  // Exact post-mutation scheduler observed on the admitted gVisor pod.
  const trustedRules = policy.spec.validations.map(({ expression }) => expression).filter((rule) => rule.includes('trusted-helper'));
  assert.equal(trustedRules.length, 1);
  assert.match(trustedRules[0], /us-central1-docker\.pkg\.dev\/runbook-plan-fixture\/runbook-test-images\/runbook-test-runbook-sandbox@sha256:/);
  assert.ok(policy.spec.validations.some(({ expression }) => expression.includes("m.mountPath == '/runbook-trusted' && m.readOnly")));
  const schedulerRule = policy.spec.validations.find(({ expression }) => expression.includes('schedulerName')).expression;
  assert.match(schedulerRule, /schedulerName in \['default-scheduler', 'gke[.]io\/optimize-utilization-scheduler'\]/);
  for (const [address, resource] of Object.entries(resources)) {
    if (/^google_sql_(database|user)\./.test(address)) {
      assert.equal(resource.deletion_policy, 'ABANDON', address);
    }
  }
  const env = (address) => Object.fromEntries(resources[address].manifest.spec.template.spec.containers[0].env
    .map(({ name, value }) => [name, value]));
  const approved = Object.values(resources['kubernetes_config_map_v1.sandbox_images[0]'].data);
  assert.deepEqual(new Set(approved), new Set([
    `us-central1-docker.pkg.dev/runbook-plan-fixture/runbook-test-images/runbook-test-runbook-sandbox@sha256:${'c'.repeat(64)}`,
    `ghcr.io/example/sandbox@sha256:${'d'.repeat(64)}`,
  ]));
  assert.equal(resources['kubernetes_manifest.sandbox_policy_binding[0]'].manifest.spec.paramRef.name, 'runbook-test-sandbox-images');
  assert.deepEqual(new Set(env('kubernetes_manifest.runner["api"]').RUNNER_SANDBOX_APPROVED_IMAGES.split(',')), new Set(approved));
  const archive = resources['google_storage_bucket.runner_archives[0]'];
  assert.equal(archive.uniform_bucket_level_access, true);
  assert.equal(archive.public_access_prevention, 'enforced');
  assert.equal(archive.versioning[0].enabled, true);
  assert.equal(archive.soft_delete_policy[0].retention_duration_seconds, 0);
  assert.deepEqual(archive.retention_policy, []);
  assert.equal(archive.lifecycle_rule.length, 2);
  assert.equal(archive.lifecycle_rule[0].action[0].type, 'Delete');
  assert.equal(archive.lifecycle_rule[0].condition[0].age, 90);
  assert.equal(archive.lifecycle_rule[1].action[0].type, 'Delete');
  assert.equal(archive.lifecycle_rule[1].condition[0].days_since_noncurrent_time, 7);
  const archiveGrants = Object.entries(resources).filter(([, resource]) => resource.bucket === archive.name);
  assert.deepEqual(archiveGrants.map(([address]) => address), ['google_storage_bucket_iam_member.runner_archive_api[0]']);
  assert.equal(archiveGrants[0][1].role, 'roles/storage.objectUser');
  const archiveAccount = resources['google_service_account.runner["api"]'];
  assert.equal(archiveGrants[0][1].member,
    `serviceAccount:${archiveAccount.account_id}@${archiveAccount.project}.iam.gserviceaccount.com`);
  const api = env('kubernetes_manifest.runner["api"]');
  assert.equal(api.RUNNER_RETENTION_LIVE_DAYS, '30');
  assert.equal(api.RUNNER_RETENTION_ARCHIVE_DAYS, '90');
  assert.equal(api.RUNNER_RETENTION_ARCHIVE_STORE, `gs://${archive.name}`);
  for (const role of ['vault', 'worker', 'sandbox-ctl', 'gateway']) {
    assert.ok(Object.keys(env(`kubernetes_manifest.runner["${role}"]`)).every((key) => !key.startsWith('RUNNER_RETENTION_')));
  }
  assert.equal(resources['kubernetes_config_map.runbook_config'].data.RUNBOOK_RETENTION_LIVE_DAYS, '30');
  // Trace sampling and export reach the core and every runner process.
  const core = resources['kubernetes_config_map.runbook_config'].data;
  assert.ok(core.GOOGLE_CLOUD_PROJECT);
  for (const settings of [core, ...['api', 'vault', 'worker', 'sandbox-ctl']
    .map((role) => env(`kubernetes_manifest.runner["${role}"]`))]) {
    assert.equal(settings.RUNBOOK_TRACE_SAMPLE_RATIO, '0.1');
    assert.equal(settings.GOOGLE_CLOUD_PROJECT, core.GOOGLE_CLOUD_PROJECT);
    assert.match(settings.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, /^https:\/\/telemetry\.googleapis\.com/);
  }
  // The gateway handles untrusted sandbox traffic: it samples and propagates,
  // but holds no Google identity, export endpoint or metadata-server route.
  const gatewayEnv = env('kubernetes_manifest.runner["gateway"]');
  assert.equal(gatewayEnv.RUNBOOK_TRACE_SAMPLE_RATIO, '0.1');
  assert.equal(gatewayEnv.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT, undefined);
  assert.equal(gatewayEnv.GOOGLE_CLOUD_PROJECT, undefined);
  assert.equal(resources['google_project_iam_member.runner_trace["gateway"]'], undefined);
  for (const [address, resource] of Object.entries(resources)) {
    if (address.startsWith('google_project_iam_member.runner_trace[')) assert.equal(resource.role, 'roles/cloudtrace.agent', address);
  }
  const traceEgress = resources['kubernetes_network_policy_v1.runner_trace_egress[0]'].spec[0];
  assert.deepEqual(traceEgress.pod_selector[0].match_expressions[0].values, ['sandbox-ctl', 'worker']);
  const registryNetwork = resources['kubernetes_network_policy_v1.runner_registry_resolution[0]'].spec[0];
  assert.deepEqual(registryNetwork.pod_selector[0].match_labels, { 'runbook.dev/process': 'api' });
  assert.deepEqual(registryNetwork.egress[0].to[0].ip_block[0].cidr, '192.0.2.1/32');
  assert.deepEqual(registryNetwork.egress[0].ports[0].port, '443');
  const sandboxEnv = env('kubernetes_manifest.runner["sandbox-ctl"]');
  assert.equal(sandboxEnv.RUNNER_SANDBOX_NAME_PREFIX, 'runbook-test-');
  assert.equal(sandboxEnv.RUNNER_SANDBOX_SERVICE_ACCOUNT, 'runbook-test-sandbox');
  assert.deepEqual(JSON.parse(sandboxEnv.RUNNER_SANDBOX_LABELS), { 'runbook-test': 'true' });
  const corePod = resources['kubernetes_deployment.runbook'].spec[0].template[0].spec[0];
  assertNonRootPod(corePod);
  for (const { manifest } of Object.values(resources)) {
    if (!['Deployment', 'Job'].includes(manifest?.kind)) continue;
    const pod = manifest.spec.template.spec;
    const uid = manifest.metadata.name.includes('runbook-migrate-') ? 65532 : 10001;
    assert.equal(pod.securityContext.runAsNonRoot, true, manifest.metadata.name);
    assert.equal(pod.securityContext.runAsUser, uid, manifest.metadata.name);
    assert.equal(pod.securityContext.runAsGroup, uid, manifest.metadata.name);
  }
  const migrationEnv = env('kubernetes_manifest.runner_database_migration[0]');
  assert.equal(migrationEnv.RUNNER_DB_CORE_NAME, 'runbook-test-runbook');
  assert.equal(migrationEnv.RUNNER_DB_NAME, 'runbook-test-runbook_runner');
  assert.equal(migrationEnv.RUNNER_DB_CORE_CONNECTIONS, '16');
  assert.deepEqual(JSON.parse(migrationEnv.RUNNER_DB_CONNECTION_LIMITS), { api: 3, vault: 1, bootstrap: 2 });
  assert.equal(env('kubernetes_manifest.runner["api"]').RUNNER_DB_POOL_SIZE, '1');
  assert.equal(env('kubernetes_manifest.runner["vault"]').RUNNER_DB_POOL_SIZE, '1');
  const sql = resources['google_sql_database_instance.postgres'].settings[0];
  assert.equal(sql.final_backup_config[0].enabled, false);
  assert.equal(sql.retain_backups_on_delete, false);
  assert.equal(sql.user_labels['runbook-test'], 'true');
  for (const [address, resource] of Object.entries(resources)) {
    assert.doesNotMatch(address, /ingress_ip|runbook_ingress|backend_config|frontend_config|managed_certificate/);
    if (/^google_dns_record_set\./.test(address)) continue;
    const name = resource.account_id ?? resource.metadata?.[0]?.name ?? resource.manifest?.metadata?.name ?? resource.name;
    if (name) assert.match(name, /^runbook-test-/, address);
    if (address.startsWith('google_service_account.')) assert.ok(name.length <= 30, address);
    for (const labels of [resource.labels, resource.metadata?.[0]?.labels, resource.manifest?.metadata?.labels]) {
      if (labels) assert.equal(labels['runbook-test'], 'true', address);
    }
  }
  assert.equal(resources['google_kms_crypto_key.runner_vault_temporary[0]'].name, 'runbook-test-vault');
  assert.equal(resources['google_kms_crypto_key.runner_vault[0]'], undefined);
});

test('runner enrollment fails if the IAM probe returns unsafe', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  planFixture(t, terraform, `
run "unsafe_iam" {
  command = apply
  plan_options {
    target = [terraform_data.runner_setup]
  }
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
  }
  override_data {
    target = data.external.runner_sandbox_iam[0]
    values = { result = { safe = "false" } }
  }
  expect_failures = [terraform_data.runner_setup]
}
`);
});

test('opt-in Vertex access grants prediction to a dedicated identity in each allowed project', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  const runs = ['false', 'true'].map((enabled) => `
run "vertex_${enabled}" {
  command = plan
  variables {
    runner_enabled = true
    runner_vault_vertex_enabled = ${enabled}
    runner_vertex_targets = { runbook-plan-fixture = ["global"], other-model-project = ["us-east5"] }
    database_auth = "iam"
    ${enrolledRunnerInputs}
  }
}
`).join('\n');
  const [disabled, enabled] = planFixture(t, terraform, runs);
  const resources = Object.fromEntries(enabled.resource_changes.map(({ address, change }) => [address, change.after]));
  assert.equal(disabled.resource_changes.some(({ address }) => address.startsWith('google_service_account.runner_vertex')), false);
  assert.equal(Object.values(resources).some((resource) => resource?.role === 'roles/aiplatform.user'), false);
  assert.equal(resources['google_service_account.runner_vertex[0]'].account_id, 'runbook-vertex');
  for (const project of ['runbook-plan-fixture', 'other-model-project']) {
    assert.deepEqual(resources[`google_project_iam_custom_role.runner_vertex["${project}"]`].permissions, ['aiplatform.endpoints.predict']);
    assert.equal(resources[`google_project_iam_member.runner_vertex["${project}"]`].project, project);
  }
  assert.equal(resources['google_service_account_iam_member.runner_vertex_minter[0]'].role, 'roles/iam.serviceAccountTokenCreator');
  const iam = readFileSync(join(tfDir, 'runner.tf'), 'utf8');
  const minter = iam.split('resource "google_service_account_iam_member" "runner_vertex_minter"')[1]
    .split('resource "google_project_iam_custom_role"')[0];
  assert.match(minter, /service_account_id\s*=\s*google_service_account\.runner_vertex\[0\]\.name/);
  assert.match(minter, /member\s*=\s*"serviceAccount:\$\{google_service_account\.runner\["vault"\]\.email\}"/);
  assert.match(iam, /resource "google_project_iam_member" "runner_vertex" \{[^}]+member\s*=\s*"serviceAccount:\$\{google_service_account\.runner_vertex\[0\]\.email\}"/);
  assert.match(readFileSync(join(tfDir, 'runner-workloads.tf'), 'utf8'), /RUNNER_VERTEX_TARGETS\s*=\s*jsonencode\(local\.runner_vertex_targets\)/);
  const vip = resources['google_dns_record_set.runner_googleapis_vip[0]'];
  assert.equal(vip.name, 'restricted.googleapis.com.');
  assert.deepEqual(vip.rrdatas, ['199.36.153.4', '199.36.153.5', '199.36.153.6', '199.36.153.7']);
  const alias = resources['google_dns_record_set.runner_googleapis_alias[0]'];
  assert.equal(alias.name, '*.googleapis.com.');
  assert.deepEqual(alias.rrdatas, [vip.name]);
  assert.equal(resources['google_dns_managed_zone.runner_googleapis[0]'].visibility, 'private');
  const network = readFileSync(join(tfDir, 'runner-network.tf'), 'utf8');
  assert.match(network, /"199\.36\.153\.4\/30"\s*=\s*443/);
  assert.match(network, /for_each\s*=\s*merge\(\s*contains\(local\.runner_google_identities, each\.key\) \? merge\(local\.runner_google_cidrs/);
  assert.match(iam, /runner_google_identities\s*=.*toset\(\["api", "vault", "bootstrap"\]\)/);
});

test('a runner on a shared VPC maps Google APIs in its own pods and runs mirrored images', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  const mirror = 'us-central1-docker.pkg.dev/runbook-plan-fixture/mirror';
  const [plan] = planFixture(t, terraform, `
run "shared_vpc" {
  command = plan
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
    runner_google_api_dns = "pods"
    runner_vertex_targets = { runbook-plan-fixture = ["global"], other-model-project = ["us-east5"] }
    runner_image = "${mirror}/runbook-runner@sha256:${'b'.repeat(64)}"
    runner_sandbox_image = "${mirror}/runbook-sandbox@sha256:${'c'.repeat(64)}"
  }
}
`);
  const resources = Object.fromEntries(plan.resource_changes
    .filter(({ mode }) => mode === 'managed')
    .map(({ address, change }) => [address, change.after]));
  // Nothing changes name resolution for the rest of the VPC.
  assert.equal(Object.keys(resources).some((address) => address.startsWith('google_dns_')), false);
  const pods = [
    ...['api', 'vault', 'worker', 'sandbox-ctl', 'gateway'].map((role) => `kubernetes_manifest.runner["${role}"]`),
    'kubernetes_manifest.runner_database_migration[0]',
  ];
  for (const address of pods) {
    const spec = resources[address].manifest.spec.template.spec;
    assert.deepEqual(spec.hostAliases.map(({ ip }) => ip), ['199.36.153.4', '199.36.153.5', '199.36.153.6', '199.36.153.7'], address);
    const hosts = spec.hostAliases[0].hostnames;
    for (const host of ['cloudkms.googleapis.com', 'iamcredentials.googleapis.com', 'secretmanager.googleapis.com',
      'sqladmin.googleapis.com', 'storage.googleapis.com', 'telemetry.googleapis.com', 'aiplatform.googleapis.com',
      'us-east5-aiplatform.googleapis.com']) {
      assert.ok(hosts.includes(host), `${address} ${host}`);
    }
    assert.equal(hosts.some((host) => host.startsWith('global')), false, address);
    // The restricted VIP does not serve regional (REP) endpoints.
    assert.equal(hosts.some((host) => host.endsWith('.rep.googleapis.com')), false, address);
    assert.equal(spec.containers[0].image, `${mirror}/runbook-runner@sha256:${'b'.repeat(64)}`, address);
  }
  // Sandbox pods never get host aliases (the admission policy rejects them).
  const policy = resources['kubernetes_manifest.sandbox_policy[0]'].manifest;
  assert.ok(policy.spec.validations.some(({ expression }) => expression.includes('!has(object.spec.hostAliases)')));
});

test('runner image references, DNS mode changes and trace egress without network_policies', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  const runner = (name, extra = '') => `
run "${name}" {
  command = plan
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
    ${extra}
  }
}
`;
  const plans = planFixture(t, terraform, [
    runner('vpc'),
    runner('pods', 'runner_google_api_dns = "pods"'),
    // A prefixed installation may run the release images under their own names.
    runner('prefixed_release_images', `name_prefix = "prod-"
    runner_image = "ghcr.io/angler-ai/runbook-runner@sha256:${'b'.repeat(64)}"
    runner_sandbox_image = "ghcr.io/angler-ai/runbook-sandbox@sha256:${'c'.repeat(64)}"`),
    runner('trace_without_network_policies', `network_policies = false
    trace_export_enabled = true`),
  ].join('') + `
run "quoted_image" {
  command = plan
  expect_failures = [var.runner_image]
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrolledRunnerInputs}
    runner_image = "ghcr.io/x'/runbook-runner@sha256:${'b'.repeat(64)}"
  }
}
`);
  const byAddress = (plan) => Object.fromEntries(plan.resource_changes
    .filter(({ mode }) => mode === 'managed')
    .map(({ address, change }) => [address, change.after]));
  const [vpc, pods, prefixed, traced] = plans.map(byAddress);
  // The Job template is immutable: a DNS mode change must name a new Job.
  const job = (resources) => resources['kubernetes_manifest.runner_database_migration[0]'].manifest.metadata.name;
  assert.notEqual(job(vpc), job(pods));
  assert.match(job(prefixed), /^prod-runner-migration-/);
  assert.ok(traced['kubernetes_network_policy_v1.runner_trace_egress[0]']);
});

test('Anthropic self-hosted GKE plans isolate the coordinator and keep both processes off the database', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');

  const runnerPlan = (selfHosted, platform = 'claude-api', dns = 'vpc', fqdnEnabled = platform === 'claude-api') => `
run "anthropic_${selfHosted}_${platform.replace('-', '_')}_${dns}_${fqdnEnabled}" {
  command = plan
  ${platform === 'claude-api' && !fqdnEnabled ? 'expect_failures = [kubernetes_manifest.runner_anthropic_egress[0]]' : ''}
  variables {
    runner_enabled = true
    database_auth = "iam"
    runner_google_api_dns = "${dns}"
    ${platform === 'claude-api' ? `enable_fqdn_network_policy = ${fqdnEnabled}` : ''}
    ${dns === 'pods' ? 'create_cluster = false' : ''}
    ${enrolledRunnerInputs.replace('runner_secret_versions = {', `runner_secret_versions = {
      anthropic = "projects/runbook-plan-fixture/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/runbook-plan-fixture/secrets/anthropic-sandbox/versions/1"`)}
    runner_anthropic = {
      enabled = true
      platform = "${platform}"
      ${platform === 'google-cloud' ? 'project = "claude-plan-fixture"\n      workspace_id = "wrkspc_fixture"' : ''}
      self_hosted = ${selfHosted}
      runner_id = "anthropic-id"
      group_id = "anthropic-group"
    }
  }
  ${dns === 'pods' ? `
  override_data {
    target = data.google_container_cluster.existing[0]
    values = {
      enable_autopilot = true
      datapath_provider = "ADVANCED_DATAPATH"
      master_version = "1.35.0-gke.1"
      enable_fqdn_network_policy = false
      secret_manager_config = [{ enabled = true }]
    }
  }
  override_data {
    target = data.kubernetes_resources.runner_runtime_classes[0]
    values = { objects = [{ metadata = { name = "gvisor" } }] }
  }` : ''}
}
`;
  const [selfHosted, managed, google, googlePods, googlePodsSelfHosted] = planFixture(t, terraform,
    runnerPlan(true) + runnerPlan(false) + runnerPlan(true, 'google-cloud') +
    runnerPlan(false, 'google-cloud', 'pods') + runnerPlan(true, 'google-cloud', 'pods') +
    runnerPlan(false, 'claude-api', 'vpc', false));
  const byAddress = (plan) => Object.fromEntries(plan.resource_changes
    .filter(({ mode }) => mode === 'managed')
    .map(({ address, change }) => [address, change.after]));
  const resources = byAddress(selfHosted);
  const managedResources = byAddress(managed);
  assert.ok(managedResources['kubernetes_manifest.runner["anthropic"]']);
  assert.equal(managedResources['kubernetes_manifest.runner["anthropic-sandbox"]'], undefined);
  assert.ok(managedResources['kubernetes_manifest.runner_secrets["anthropic-sandbox"]']);
  const deployment = (role) => resources[`kubernetes_manifest.runner["${role}"]`].manifest.spec;
  const env = (container) => Object.fromEntries(container.env
    .map(({ name, value, valueFrom }) => [name, value ?? valueFrom]));
  for (const role of ['anthropic', 'anthropic-sandbox']) {
    const spec = deployment(role);
    assert.equal(spec.replicas, 2);
    assert.equal(spec.template.spec.containers.length, 1);
    const [container] = spec.template.spec.containers;
    assert.deepEqual(container.args, [role]);
    assert.ok(Object.keys(env(container)).every((key) => !key.includes('DATABASE')));
  }
  // The deployed platform: both processes refuse providers of the other one.
  const googleResources = byAddress(google);
  const googlePodResources = byAddress(googlePods);
  const googlePodSelfHostedResources = byAddress(googlePodsSelfHosted);
  for (const planned of [googleResources, googlePodResources, googlePodSelfHostedResources]) {
    assert.equal(planned['kubernetes_manifest.runner_anthropic_egress[0]'], undefined);
    for (const role of ['anthropic', 'anthropic-sandbox']) {
      const policy = planned[`kubernetes_network_policy_v1.runner["${role}"]`];
      if (!policy) continue;
      // The core ingress address is allocated at apply time.
      const ipRules = Object.fromEntries(policy.spec[0].egress.flatMap(({ to, ports }) =>
        to.flatMap(({ ip_block }) => ip_block.filter(({ cidr }) => cidr)
          .map(({ cidr }) => [cidr, ports.map(({ protocol, port }) => `${protocol}/${port}`)]))));
      assert.deepEqual(ipRules, {
        '169.254.20.10/32': ['UDP/53', 'TCP/53'],
        '169.254.169.254/32': ['TCP/80'],
        '169.254.169.252/32': ['TCP/988'],
        '199.36.153.8/30': ['TCP/443'],
      });
    }
  }
  assert.equal(googlePodResources['kubernetes_manifest.runner["anthropic-sandbox"]'], undefined);
  const privateIps = ['199.36.153.8', '199.36.153.9', '199.36.153.10', '199.36.153.11'];
  const claudeAliases = privateIps.map((ip) => ({ ip, hostnames: ['claude.googleapis.com'] }));
  const claudeRecord = googleResources['google_dns_record_set.runner_claude_googleapis[0]'];
  assert.equal(claudeRecord.name, 'claude.googleapis.com.');
  assert.equal(claudeRecord.type, 'A');
  assert.deepEqual(claudeRecord.rrdatas, privateIps);
  assert.deepEqual(googleResources['google_dns_record_set.runner_googleapis_alias[0]'].rrdatas, ['restricted.googleapis.com.']);
  assert.equal(resources['google_dns_record_set.runner_claude_googleapis[0]'], undefined);
  for (const planned of [googlePodResources, googlePodSelfHostedResources]) {
    assert.equal(Object.keys(planned).some((address) => address.startsWith('google_dns_')), false);
    for (const role of ['api', 'anthropic', 'anthropic-sandbox']) {
      const deploy = planned[`kubernetes_manifest.runner["${role}"]`];
      if (!deploy) continue;
      const aliases = deploy.manifest.spec.template.spec.hostAliases
        .filter(({ hostnames }) => hostnames.includes('claude.googleapis.com'));
      assert.deepEqual(aliases, role === 'api' ? [] : claudeAliases);
    }
    const retention = planned['kubernetes_cron_job_v1.runner_anthropic_retention[0]'].spec[0];
    const retentionPod = retention.job_template[0].spec[0].template[0].spec[0];
    assert.deepEqual(retentionPod.host_aliases, claudeAliases);
  }
  for (const role of ['anthropic', 'anthropic-sandbox']) {
    const claudeSettings = env(deployment(role).template.spec.containers[0]);
    assert.equal(claudeSettings.RUNNER_ANTHROPIC_PLATFORM, 'claude-api');
    assert.ok(!Object.hasOwn(claudeSettings, 'RUNNER_ANTHROPIC_GOOGLE_PROJECT'));
    const googleSettings = env(googleResources[`kubernetes_manifest.runner["${role}"]`].manifest.spec.template.spec.containers[0]);
    assert.equal(googleSettings.RUNNER_ANTHROPIC_PLATFORM, 'google-cloud');
    assert.equal(googleSettings.RUNNER_ANTHROPIC_GOOGLE_PROJECT, 'claude-plan-fixture');
  }
  const owner = env(deployment('anthropic').template.spec.containers[0]);
  assert.deepEqual(owner.RUNNER_ANTHROPIC_POD_IP, { fieldRef: { fieldPath: 'status.podIP' } });
  assert.equal(owner.RUNNER_ANTHROPIC_OWNER, '$(RUNNER_ANTHROPIC_POD_IP):8095');
  const service = resources['kubernetes_service_v1.runner["anthropic"]'].spec[0];
  assert.equal(service.port[0].port, 8095);
  assert.deepEqual(service.selector, deployment('anthropic').selector.matchLabels);
  assert.equal(service.selector['runbook.dev/anthropic-component'], 'coordinator');
  const policy = (role) => resources[`kubernetes_network_policy_v1.runner["${role}"]`].spec[0];
  const peer = (rule, direction) => rule[direction][0].pod_selector?.[0]?.match_labels?.['runbook.dev/process'];
  assert.deepEqual(policy('anthropic').ingress.map((rule) => peer(rule, 'from')), ['anthropic-sandbox']);
  // The sandbox worker calls runner-api, the coordinator and the vault (environment key), never the gateway.
  assert.deepEqual(policy('anthropic-sandbox').egress.map((rule) => peer(rule, 'to')).filter(Boolean).sort(),
    ['anthropic', 'api', 'vault']);
  for (const role of ['api', 'gateway', 'sandbox-ctl', 'vault']) {
    const settings = env(deployment(role).template.spec.containers[0]);
    assert.ok(!Object.hasOwn(settings, 'RUNNER_ALLOWED_RUNNER_IDS'));
    assert.ok(!Object.hasOwn(settings, 'RUNNER_GKE_WORKER_URL'));
    assert.deepEqual(JSON.parse(settings.RUNNER_RUNNERS), [
      { id: 'fixture', group_id: 'fixture', kind: 'native', worker_url: 'http://runner-worker.runbook-runner.svc.cluster.local:8094', capacity: 1 },
      { id: 'anthropic-id', group_id: 'anthropic-group', kind: 'anthropic', capacity: 20 },
    ]);
  }
  const upstream = resources['kubernetes_manifest.runner_anthropic_egress[0]'].manifest.spec;
  assert.deepEqual(upstream.egress, [{ matches: [{ name: 'api.anthropic.com' }], ports: [{ protocol: 'TCP', port: 443 }] }]);
  const cron = resources['kubernetes_cron_job_v1.runner_anthropic_retention[0]'].spec[0];
  assert.equal(cron.concurrency_policy, 'Forbid');
  const template = cron.job_template[0].spec[0].template[0];
  assert.equal(template.metadata[0].labels['runbook.dev/anthropic-component'], undefined);
  const job = template.spec[0];
  assertNonRootPod(job);
  assert.equal(job.restart_policy, 'Never');
  assert.deepEqual(job.container[0].args, ['anthropic-retention']);
  assert.equal(env(job.container[0]).RUNNER_RETENTION_LIVE_DAYS, '30');
});


test('GKE manifest workload lists only grow at the end of the released sequence', (t) => {
  const terraform = findTerraform();
  if (!terraform) return t.skip('terraform binary not found');
  // Exclude tags on HEAD so release CI compares with the preceding release.
  const tags = spawnSync('git', ['tag', '--merged', 'HEAD', '--no-contains', 'HEAD', '--sort=-version:refname'], {
    cwd: tfDir, encoding: 'utf8',
  });
  assert.equal(tags.status, 0, tags.stderr || tags.error?.message);
  const previous = tags.stdout.split('\n').find((tag) => /^v\d+\.\d+\.\d+$/.test(tag));
  if (!previous) return t.skip('no preceding release tag is available for the GKE workload baseline');
  const baseline = `refs/tags/${previous}`;
  const runnerPlan = (name, extra = '', enrollment = enrolledRunnerInputs) => `
run "${name}" {
  command = plan
  variables {
    runner_enabled = true
    database_auth = "iam"
    ${enrollment}
    ${extra}
  }
}
`;
  const plans = `
run "core" {
  command = plan
}
` + runnerPlan('native') + runnerPlan('trace_and_identities', `
    trace_export_enabled = true
    runner_vault_vertex_enabled = true
    runner_vertex_targets = { runbook-plan-fixture = ["global"] }
    runner_google_identity_targets = {
      writer = {
        mode = "access_token"
        bindings = [{ project_id = "fixture", group_id = "fixture", host = "api.example.com", scopes = ["scope"] }]
      }
    }
  `) + runnerPlan('anthropic', `
    runner_anthropic = {
      enabled = true
      platform = "google-cloud"
      project = "claude-plan-fixture"
      workspace_id = "wrkspc_fixture"
      self_hosted = true
      runner_id = "anthropic-id"
      group_id = "anthropic-group"
    }
  `, enrolledRunnerInputs.replace('runner_secret_versions = {', `runner_secret_versions = {
      anthropic = "projects/runbook-plan-fixture/secrets/anthropic/versions/1"
      anthropic-sandbox = "projects/runbook-plan-fixture/secrets/anthropic-sandbox/versions/1"`));

  function podSpecs(plan) {
    const pods = {};
    for (const { address, type, change } of plan.resource_changes) {
      if (type !== 'kubernetes_manifest') continue;
      const manifest = change.after.manifest;
      const spec = manifest.spec;
      const pod = manifest.kind === 'Pod' ? spec :
        spec?.template?.spec ?? spec?.jobTemplate?.spec?.template?.spec;
      if (pod) pods[address] = pod;
    }
    return pods;
  }

  function prefix(oldEntries = [], newEntries = [], label, identify = (entry) => entry) {
    assert.deepEqual(newEntries.slice(0, oldEntries.length).map(identify), oldEntries.map(identify),
      `${label}: append entries after the released sequence`);
  }

  const before = planFixture(t, terraform, plans, baseline).map(podSpecs);
  const after = planFixture(t, terraform, plans).map(podSpecs);
  assert.equal(before.length, 4);
  assert.equal(after.length, before.length);
  for (const [index, pods] of before.entries()) {
    assert.ok(pods['kubernetes_manifest.migration_job']);
    if (index > 0) {
      assert.ok(pods['kubernetes_manifest.runner["gateway"]']);
      assert.ok(pods['kubernetes_manifest.runner_database_migration[0]']);
    }
    for (const [address, prior] of Object.entries(pods)) {
      const current = after[index][address];
      assert.ok(current, `${address} was removed`);
      prefix(prior.volumes, current.volumes, `${address} volumes`, ({ name }) => name);
      for (const field of ['initContainers', 'containers']) {
        prefix(prior[field], current[field], `${address} ${field}`, ({ name }) => name);
        for (const [position, oldContainer] of (prior[field] ?? []).entries()) {
          const newContainer = current[field][position];
          const label = `${address} ${oldContainer.name}`;
          prefix(oldContainer.env, newContainer.env, `${label} env`,
            ({ name, valueFrom }) => [name, Object.keys(valueFrom ?? {}).sort()]);
          prefix(oldContainer.volumeMounts, newContainer.volumeMounts, `${label} mounts`,
            ({ name, mountPath }) => [name, mountPath]);
          prefix(oldContainer.args, newContainer.args, `${label} args`);
        }
      }
    }
  }
});
