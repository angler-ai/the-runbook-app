import { readFileSync } from 'node:fs';
import { createServer, type IncomingMessage } from 'node:http';
import { WebSocketServer } from 'ws';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { sandboxStart } from '@runbook/runner-shared/sandbox-start';
import { KubernetesApi } from '../src/kubernetes-api.ts';
import { KubernetesSandboxBackend } from '../src/kubernetes.ts';
import { explained, sandboxScheduling } from '../src/main.ts';
import { strandedSandboxes } from '../src/reconcile.ts';

import { podTemplate, sandboxIsolation } from '../src/kubernetes-template.ts';

const claims = { sub: 'sr_test', claim_id: 'claim', generation: 2 };

describe('Kubernetes sandbox template', () => {
  it('disables service-account tokens and bounds a gVisor pod by digest and step deadline', () => {
    const image = 'registry.example/sandbox@sha256:' + 'a'.repeat(64);
    const pod = podTemplate('pod', 'rb-test', claims, image, 'small', 4300);
    expect(pod.spec).toMatchObject({
      runtimeClassName: 'gvisor',
      automountServiceAccountToken: false,
      activeDeadlineSeconds: 5,
      securityContext: { runAsUser: 10001, fsGroup: 10001, seccompProfile: { type: 'RuntimeDefault' } },
      containers: [{ image, resources: { requests: { cpu: '500m', memory: '2Gi', 'ephemeral-storage': '1Gi' } } }],
    });
    expect(pod.spec.volumes).toContainEqual({ name: 'secrets', emptyDir: { medium: 'Memory', sizeLimit: '2Mi' } });
    expect(pod.spec.containers[0]!.volumeMounts).toContainEqual({ name: 'secrets', mountPath: '/run/secrets' });
    expect(pod.spec.containers[0]!.resources.requests).toEqual(pod.spec.containers[0]!.resources.limits);
    expect(pod.metadata.annotations['runbook.dev/claim-id']).toBe('claim');
  });
  it('matches the volumes the GKE admission policy allows', () => {
    const source = readFileSync(new URL('../../../../deploy/terraform/gcp-gke/runner-sandboxes.tf', import.meta.url), 'utf8');
    const line = /sandbox_mounts\s*=\s*\{(.*?)\}/s.exec(source)![1]!;
    const allowed = [...line.matchAll(/(\w+)\s*=\s*\["([^"]+)",\s*"([^"]+)"\]/g)].map(([, name, path, size]) => ({ name, path, size }));
    const pod = podTemplate('pod', 'rb-test', claims, 'registry.example/sandbox@sha256:' + 'a'.repeat(64), 'small', 4300);
    const mounts = pod.spec.containers[0]!.volumeMounts;
    const created = pod.spec.volumes.map(({ name, emptyDir }) => ({
      name, path: mounts.find((mount) => mount.name === name)!.mountPath, size: emptyDir.sizeLimit,
    }));
    const byName = (a: { name?: string }, b: { name?: string }) => a.name!.localeCompare(b.name!);
    expect(created.sort(byName)).toEqual(allowed.sort(byName));
    expect(source).toContain(`? ${created.length} : ${created.length + 1})`);
  });
  it('uses an explicitly configured RuntimeClass', () => {
    expect(podTemplate('probe', id, claims, image, 'small', 4300,
      { runtimeClassName: 'runsc-isolated' }).spec.runtimeClassName).toBe('runsc-isolated');
  });
  it.each(['', ' gvisor ', 'GVisor', 'gvisor-', 'gvisor..test', 'gvisor/test'])('rejects invalid RuntimeClass %j', (runtimeClassName) => {
    expect(() => podTemplate('probe', id, claims, image, 'small', 4300, { runtimeClassName })).toThrow('RUNNER_SANDBOX_RUNTIME_CLASS');
  });
  it('uses gVisor when unset and refuses anything but the two exact modes', () => {
    expect(sandboxIsolation()).toBe('gvisor');
    expect(sandboxIsolation('gvisor')).toBe('gvisor');
    expect(sandboxIsolation('standard')).toBe('standard');
    for (const value of ['', 'Standard', ' standard', 'none', 'runc', 'false', 'null']) {
      expect(() => sandboxIsolation(value)).toThrow('runner.sandbox.isolation');
    }
  });
  it.each(['agent', 'custom', 'function'])('drops only the RuntimeClass from a standard %s pod', (kind) => {
    const trustedImage = 'registry.example/installation@sha256:' + 'a'.repeat(64);
    const used = kind === 'agent' ? trustedImage : 'registry.example/custom@sha256:' + 'b'.repeat(64);
    const fn = kind === 'function' ? { source: 'print(1)', runtime: { profile: 'python@3.12' as const, release: '3.12.16',
      interpreter_path: '/usr/local/bin/python3' } } : undefined;
    const pod = (options: object) => podTemplate('pod', 'rb-test', claims, used, 'small', 4300, { trustedImage, ...options }, fn);
    const { runtimeClassName, ...gvisor } = pod({}).spec;
    expect(runtimeClassName).toBe('gvisor');
    expect(pod({ isolation: 'standard' }).spec).toEqual(gvisor);
    expect(pod({ isolation: 'standard', nodeSelector: { pool: 'sandboxes' }, tolerations: [{ key: 'sandbox', value: 'yes' }] }).spec)
      .toEqual({ ...gvisor, nodeSelector: { pool: 'sandboxes' },
        tolerations: [{ key: 'sandbox', operator: 'Equal', value: 'yes', effect: 'NoSchedule' }] });
  });
  it('reads standard scheduling strictly', () => {
    expect(sandboxScheduling()).toEqual({});
    expect(sandboxScheduling('{"pool":"sandboxes"}', '[{"key":"sandbox","value":"yes"}]'))
      .toEqual({ nodeSelector: { pool: 'sandboxes' }, tolerations: [{ key: 'sandbox', value: 'yes' }] });
    expect(() => sandboxScheduling('{"pool":1}')).toThrow('RUNNER_SANDBOX_NODE_SELECTOR');
    expect(() => sandboxScheduling(undefined, '[{"key":"sandbox"}]')).toThrow('RUNNER_SANDBOX_TOLERATIONS');
  });
  it('keeps credential files on a memory volume under /run/secrets and out of the pod spec', () => {
    const image = 'registry.example/sandbox@sha256:' + 'a'.repeat(64);
    const pod = podTemplate('pod', 'rb-test', claims, image, 'small', 4300);
    // tmpfs: the value lives only in pod memory, never on a disk-backed volume.
    expect(pod.spec.volumes).toContainEqual({ name: 'secrets', emptyDir: { medium: 'Memory', sizeLimit: '2Mi' } });
    expect(pod.spec.containers[0]!.volumeMounts).toContainEqual({ name: 'secrets', mountPath: '/run/secrets' });
    // The template never receives a value: nothing secret-shaped can leak into the spec (or API-server logs of it).
    expect(pod.spec.containers[0]).not.toHaveProperty('env');
    expect(JSON.stringify(pod)).not.toContain('fixture-secret-value');
  });
  it('mounts the trusted installation helper read-only before custom image code starts', () => {
    const trustedImage = 'registry.example/installation@sha256:' + 'a'.repeat(64);
    const customImage = 'registry.example/custom@sha256:' + 'b'.repeat(64);
    const options = { trustedImage };
    const pod = podTemplate('pod', 'rb-test', claims, customImage, 'small', 4300, options);
    expect(pod.spec).toMatchObject({
      initContainers: [{ image: trustedImage, volumeMounts: [{ name: 'trusted', mountPath: '/copy' }] }],
      containers: [{ image: customImage, command: ['/runbook-trusted/helper', 'idle'],
        volumeMounts: expect.arrayContaining([{ name: 'trusted', mountPath: '/runbook-trusted', readOnly: true }]) }],
    });
  });

  it.each(['python@3.12', 'node@26'] as const)('stages %s in a trusted init container with bounded read-only mounts', (profile) => {
    const trusted = 'registry.example/installation@sha256:' + 'a'.repeat(64);
    const custom = 'registry.example/runtime@sha256:' + 'b'.repeat(64);
    const runtime = { profile, release: profile.startsWith('python') ? '3.12.16' : '26.8.1',
      interpreter_path: '/usr/local/bin/interpreter' };
    const pod = podTemplate('pod', 'rb-test', claims, custom, 'small', 4300, { trustedImage: trusted },
      { source: 'test source', runtime });
    expect(pod.metadata.labels).toMatchObject({ 'runbook.dev/function': 'true' });
    expect(pod.spec).toMatchObject({
      initContainers: [{ name: 'function-stage', image: trusted, command: ['/runbook-trusted/helper'],
        args: ['function-stage', 'kube', profile.split('@')[0], Buffer.from('test source').toString('base64')] }],
      containers: [{ image: custom, command: ['/runbook-trusted/helper', 'function-idle', '7300'],
        resources: { limits: { cpu: '500m', memory: '512Mi' } },
        volumeMounts: [
          { name: 'scratch', mountPath: '/workspace' },
          { name: 'scratch', mountPath: '/dev/shm' },
          { name: 'trusted', mountPath: '/runbook-trusted', readOnly: true },
          { name: 'source', mountPath: '/runbook-source', readOnly: true },
        ] }],
    });
    expect(pod.spec.volumes).toContainEqual({ name: 'scratch', emptyDir: { medium: 'Memory', sizeLimit: '32Mi' } });
    expect(pod.spec.containers[0]).not.toHaveProperty('env');
  });

});

const image = 'registry.example/sandbox@sha256:' + 'a'.repeat(64);
const id = 'rb-' + 'b'.repeat(64);
const grant = { ...claims } as GrantClaims;
const listener = { proxy_url: 'http://10.0.0.2:20000', listener_secret: 'opaque-credential', ca_pem: 'test-ca' };

async function body(req: IncomingMessage) {
  const chunks = [];
  for await (const chunk of req) chunks.push(chunk);
  return JSON.parse(Buffer.concat(chunks).toString());
}

describe('Kubernetes sandbox against the API', () => {
  const accepted = () => ({ phase: 'Running', containerStatuses: [{ name: 'sandbox', state: { running: {} } }] });
  let pod: (ReturnType<typeof podTemplate> & { metadata: { uid: string } }) | undefined;
  let phase: Record<string, unknown>;
  let admitted: ReturnType<typeof podTemplate> | undefined;
  let upgradeCount: number;
  let execCommands: string[][];
  let deleteCount: number;
  let stallExec: boolean;
  let attest: boolean;
  let standardExit: number;
  let initialization: Pick<typeof listener, 'ca_pem'> | undefined;
  let secretWrites: { command: string[]; stdin: unknown; query: string }[];
  let secretExit: number;
  let workspace: Record<string, string>;
  let backend: KubernetesSandboxBackend;
  let client: KubernetesApi;
  let policyDenial: string | undefined;
  let admittedClass: string | undefined;
  let close: () => Promise<void>;

  beforeEach(async () => {
    pod = admitted = undefined;
    policyDenial = admittedClass = undefined;
    initialization = undefined;
    upgradeCount = deleteCount = 0;
    execCommands = [];
    stallExec = false;
    attest = true;
    standardExit = 0;
    secretWrites = [];
    secretExit = 0;
    workspace = {};
    phase = accepted();
    const api = createServer(async (req, res) => {
      const path = new URL(req.url!, 'http://localhost');
      let answer;
      if (req.method === 'POST') {
        admitted = await body(req);
        if (policyDenial || path.searchParams.get('dryRun') === 'All') {
          res.statusCode = policyDenial ? 422 : 201;
          res.end(JSON.stringify({ kind: 'Status', message: policyDenial }));
          return;
        }
        pod = { ...admitted!, metadata: { ...admitted!.metadata, uid: 'owned-uid' } };
        pod.spec.containers[0]!.resources = {
          requests: { cpu: '750m', memory: '2Gi', 'ephemeral-storage': '1Gi' },
          limits: { cpu: '750m', memory: '2Gi', 'ephemeral-storage': '1Gi' },
        };
        answer = pod;
      } else if (req.method === 'DELETE') {
        expect((await body(req)).preconditions).toEqual({ uid: 'owned-uid' });
        deleteCount++;
        pod = undefined;
        answer = {};
      } else if (path.searchParams.get('labelSelector') === 'runbook.dev/sandbox=true') {
        answer = { items: pod ? [pod] : [] };
      } else if (pod && path.pathname.endsWith('/' + pod.metadata.name)) {
        answer = { ...pod, spec: { ...pod.spec, runtimeClassName: admittedClass ?? pod.spec.runtimeClassName }, status: phase };
      } else {
        res.statusCode = 404;
        answer = {};
      }
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify(answer));
    });
    const exec = new WebSocketServer({ noServer: true });
    api.on('upgrade', (req, socket, head) => {
      upgradeCount++;
      const url = new URL(req.url!, 'http://localhost');
      const argv = url.searchParams.getAll('command');
      execCommands.push(argv);
      expect(url.searchParams.get('tty')).toBe('false');
      expect(url.searchParams.get('stdin')).toBe('true');
      expect(url.searchParams.get('container')).toBe('sandbox');
      expect(url.search).not.toContain(listener.listener_secret);
      exec.handleUpgrade(req, socket, head, (ws) => {
        ws.once('message', (raw: Buffer) => {
          const payload = JSON.parse(raw.subarray(5).toString());
          expect(raw.readUInt32BE(1)).toBe(raw.length - 5);
          let output = '';
          let code = 0;
          if (payload.argv) {
            expect(payload.proxy_url).toBe(listener.proxy_url);
            expect(payload.listener_secret).toBe(listener.listener_secret);
          }
          if (argv.includes('attest-standard')) code = standardExit;
          else if (argv.includes('attest') || argv.some((part) => part.includes('Starting gVisor'))) code = attest ? 0 : 1;
          else if (argv.includes('secret-file-kube')) {
            secretWrites.push({ command: argv, stdin: payload.stdin, query: url.search });
            code = secretExit;
          }
          else if (argv.includes('init')) initialization = payload;
          else if (argv.includes('probe-kube')) code = 0;
          else if (stallExec) return;
          else if (argv.includes('function')) {
            const inputs = JSON.parse(payload.stdin) as { inputs: { count: number } };
            expect(argv.at(-1)).toBe(pod!.spec.runtimeClassName ? 'kube' : 'kube-standard');
            expect(payload.argv).toEqual(['node', '/usr/local/bin/node', '26.8.1']);
            expect(payload).not.toHaveProperty('env');
            output = JSON.stringify({ outputs: { count: inputs.inputs.count + 1 } });
            ws.send(Buffer.concat([Buffer.from([2]), Buffer.from('fixture log')]));
          }
          else if (payload.argv[3] === 'write') workspace[payload.argv[4]] = payload.stdin;
          else if (payload.argv[3] === 'read') output = workspace[payload.argv[4]] ?? '';
          else if (payload.argv[0] === 'timeout') code = 124;
          else if (payload.argv[0] === 'verbose') output = 'x'.repeat(350_000);
          else { output = 'stdout'; code = 7; }
          if (output) ws.send(Buffer.concat([Buffer.from([1]), Buffer.from(output)]));
          const status = code ? { status: 'Failure', reason: 'NonZeroExitCode', details: { causes: [
            { reason: 'ExitCode', message: String(code) },
          ] } } : { status: 'Success' };
          ws.send(Buffer.concat([Buffer.from([3]), Buffer.from(JSON.stringify(status))]));
        });
      });
    });
    await new Promise<void>((resolve) => api.listen(0, '127.0.0.1', resolve));
    const address = api.address();
    if (!address || typeof address === 'string') throw new Error('expected fake API address');
    client = new KubernetesApi(`http://127.0.0.1:${address.port}`, 'sandbox');
    backend = new KubernetesSandboxBackend(client, image, 500, {
      priorityClassName: 'test-sandbox', namePrefix: 'runbook-test2-', serviceAccountName: 'runbook-test2-sandbox',
      labels: { 'runbook-test': 'true', 'runbook.dev/sandbox': 'false' },
    });
    close = async () => {
      for (const client of exec.clients) client.terminate();
      exec.close();
      await new Promise<void>((resolve) => { api.close(() => resolve()); api.closeAllConnections(); });
    };
  });

  afterEach(async () => close());

  async function start() {
    return backend.start(id, await backend.allocateNetwork(id), 'small', async () => listener, 90_000, grant);
  }
  const command = (argv: string[]) => ({ argv, cwd: '/workspace', timeout_s: 1 });

  it('passes typed stdin to the trusted function launcher without agent setup', async () => {
    const runtime = { profile: 'node@26', release: '26.8.1', interpreter_path: '/usr/local/bin/node' } as const;
    const network = await backend.allocateNetwork(id);
    const sandbox = await backend.start(id, network, 'small', async () => listener, 30_000, grant, undefined, undefined,
      'registry.example/node@sha256:' + 'b'.repeat(64), { source: 'console.log(1 as number)', runtime });
    const result = await backend.runFunction(sandbox, runtime, '{"inputs":{"count":41},"operation":null}', 2000,
      AbortSignal.timeout(2000));
    expect(result).toEqual({ exit_code: 0, stdout: '{"outputs":{"count":42}}', stderr: 'fixture log' });
    expect(execCommands).toEqual([['/runbook-trusted/helper', 'attest'], ['/runbook-trusted/helper', 'function', 'kube']]);
    await backend.destroy(id, network);
    expect(deleteCount).toBe(1);
  });

  it('submits the install-specific pod name, service account and labels', async () => {
    await start();
    expect(admitted?.metadata.name).toMatch(/^runbook-test2-rb-[0-9a-f-]{36}$/);
    expect(admitted?.metadata.labels).toEqual({ 'runbook-test': 'true', 'runbook.dev/sandbox': 'true' });
    expect(admitted?.spec.priorityClassName).toBe('test-sandbox');
    expect(admitted?.spec.serviceAccountName).toBe('runbook-test2-sandbox');
  });

  it('does not attest or provision when the admitted class differs from the configured class', async () => {
    backend = new KubernetesSandboxBackend(client, image, undefined, { runtimeClassName: 'runsc-isolated' });
    admittedClass = 'gvisor';
    const network = await backend.allocateNetwork(id);
    await expect(backend.start(id, network, 'small', async () => { throw new Error('unexpected listener'); },
      90_000, grant)).rejects.toMatchObject({ code: 'sandbox.unavailable' });
    expect(admitted?.spec.runtimeClassName).toBe('runsc-isolated');
    expect(execCommands).toEqual([]);
    expect(deleteCount).toBe(1);
  });

  it('requires a negative dry run denied by the configured policy and binding', async () => {
    await expect(backend.requireAdmission('expected')).rejects.toThrow('admission probe');
    policyDenial = "ValidatingAdmissionPolicy 'other' with binding 'expected' denied request: Sandbox image is outside the approved digest set.";
    await expect(backend.requireAdmission('expected')).rejects.toThrow('admission probe');
    policyDenial = "ValidatingAdmissionPolicy 'expected' with binding 'expected' denied request: Sandbox image is outside the approved digest set.";
    await expect(backend.requireAdmission('expected')).resolves.toBeUndefined();
    expect(admitted?.spec.containers[0]?.image).not.toBe(image);
    expect(admitted?.spec.runtimeClassName).toBe('gvisor');
  });

  it('attests gVisor before provisioning the listener or sending its credentials', async () => {
    attest = false;
    let provisioned = false;
    const network = await backend.allocateNetwork(id);
    await expect(backend.start(id, network, 'small', async () => {
      provisioned = true;
      return listener;
    }, 90_000, grant)).rejects.toMatchObject({ code: 'sandbox.runtime_attestation_failed' });
    expect(provisioned).toBe(false);
    expect(initialization).toBeUndefined();
  });

  describe('without gVisor', () => {
    const policy = 'expected';
    beforeEach(() => {
      phase = { ...accepted(), hostIP: '192.0.2.7' };
      backend = new KubernetesSandboxBackend(client, image, 500, { isolation: 'standard' });
    });

    it('checks the pod before the listener, the credentials and an agent command', async () => {
      const sandbox = await start();
      expect(admitted?.spec).not.toHaveProperty('runtimeClassName');
      expect(execCommands[0]).toEqual(['/runbook-trusted/helper', 'attest-standard', '192.0.2.7']);
      await backend.exec(sandbox, command(['test']));
      expect(execCommands).toHaveLength(3);
    });

    it('checks a function sandbox and runs it without the per-user process limit', async () => {
      const runtime = { profile: 'node@26', release: '26.8.1', interpreter_path: '/usr/local/bin/node' } as const;
      const sandbox = await backend.start(id, await backend.allocateNetwork(id), 'small', async () => listener, 30_000, grant,
        undefined, undefined, 'registry.example/node@sha256:' + 'b'.repeat(64), { source: 'test', runtime });
      await backend.runFunction(sandbox, runtime, '{"inputs":{"count":41},"operation":null}', 2000, AbortSignal.timeout(2000));
      expect(execCommands).toEqual([['/runbook-trusted/helper', 'attest-standard', '192.0.2.7'],
        ['/runbook-trusted/helper', 'function', 'kube-standard']]);
    });

    it.each([[20, sandboxStart.network], [1, sandboxStart.hardening], [125, sandboxStart.hardening]])(
      'refuses work when the check exits %i', async (code, message) => {
        standardExit = code;
        const network = await backend.allocateNetwork(id);
        await expect(backend.start(id, network, 'small', async () => { throw new Error('unexpected listener'); }, 90_000, grant))
          .rejects.toMatchObject({ code: 'sandbox.runtime_attestation_failed', message });
        expect(deleteCount).toBe(1);
      });

    it('refuses a pod that was given a RuntimeClass, and a class in its own options', async () => {
      admittedClass = 'gvisor';
      await expect(start()).rejects.toMatchObject({ code: 'sandbox.unavailable' });
      expect(execCommands).toEqual([]);
      expect(() => new KubernetesSandboxBackend(client, image, 500, { isolation: 'standard', runtimeClassName: 'kata' }))
        .toThrow('RUNNER_SANDBOX_RUNTIME_CLASS');
    });

    it('will not start against a gVisor install\'s admission policy', async () => {
      policyDenial = `ValidatingAdmissionPolicy '${policy}' with binding '${policy}' denied request: Pod must use the configured runtime, tokenless identity and bounded lifetime.`;
      await expect(backend.requireAdmission(policy)).rejects.toThrow('admission probe');
      expect(admitted?.spec).not.toHaveProperty('runtimeClassName');
    });
  });

  it('names the isolation setting when the cluster has no gVisor', async () => {
    attest = false;
    await expect(start()).rejects.toMatchObject({ code: 'sandbox.runtime_attestation_failed', message: sandboxStart.gvisor });
    policyDenial = 'pods "rb" is forbidden: pod rejected: RuntimeClass "gvisor" not found';
    await expect(start()).rejects.toMatchObject({ code: 'sandbox.unavailable', message: sandboxStart.gvisor });
    await expect(backend.requireAdmission('expected')).rejects.toThrow('runner.sandbox.isolation');
    expect(sandboxStart.gvisor).toContain('runner.sandbox.isolation');
  });

  it('logs why setup was refused, and no other error message', async () => {
    const error = vi.fn();
    policyDenial = 'pods "rb" is forbidden: pod rejected: RuntimeClass "gvisor" not found';
    await expect(explained({ error }, () => backend.requireAdmission('expected'))).rejects.toThrow();
    await expect(explained({ error }, () => sandboxIsolation('none'))).rejects.toThrow();
    expect(error.mock.calls).toEqual([[expect.stringContaining('review runner.sandbox.isolation')], [expect.stringContaining('must be gvisor or standard')]]);
    await expect(explained({ error }, () => { throw new Error('private'); })).rejects.toThrow('private');
    expect(error).toHaveBeenCalledTimes(2);
  });

  it('ignores malformed generation annotations and continues reaping', async () => {
    await start();
    pod!.metadata.annotations['runbook.dev/generation'] = '02';
    await expect(backend.removeOrphans()).resolves.toEqual([]);
    expect(deleteCount).toBe(0);
  });

  it('attests the running custom sandbox with the read-only helper', async () => {
    const customImage = 'registry.example/custom@sha256:' + 'b'.repeat(64);
    const network = await backend.allocateNetwork(id);
    const sandbox = await backend.start(id, network, 'small', async () => listener, 4800, grant,
      undefined, undefined, customImage);
    try {
      expect(await backend.customProbe(sandbox)).toMatchObject({ exit_code: 0 });
      expect(execCommands).toEqual([
        ['/runbook-trusted/helper', 'attest'], ['/runbook-trusted/helper', 'init'],
        ['/runbook-trusted/helper', 'probe-kube'],
      ]);
    } finally {
      await backend.destroy(id, network);
    }
  });

  it('creates by digest, transfers credentials only over stdin, and reads admitted metering values', async () => {
    const sandbox = await start();
    expect(sandbox.resources).toEqual({ vcpu: 0.75, gib: 2 });
    expect(admitted!.spec.runtimeClassName).toBe('gvisor');
    expect(JSON.stringify(admitted)).not.toContain(listener.listener_secret);
    expect(initialization).toEqual({ ca_pem: listener.ca_pem });
  });

  it('delivers a credential file on helper stdin with its mode, never in the pod spec or exec request line', async () => {
    const sandbox = await start();
    const value = 'fixture first line\nfixture second line\n';
    const signal = AbortSignal.timeout(5_000);
    await backend.writeCredentialFile(sandbox, { file: '/run/secrets/deploy_key', mode: '0600' }, value, signal);
    await backend.writeCredentialFile(sandbox, { file: '/run/secrets/token' }, value, signal);
    expect(secretWrites).toEqual([
      { command: ['/runbook-trusted/helper', 'secret-file-kube', '/run/secrets/deploy_key', '0600'],
        stdin: value, query: expect.any(String) },
      { command: ['/runbook-trusted/helper', 'secret-file-kube', '/run/secrets/token', '0400'],
        stdin: value, query: expect.any(String) },
    ]);
    // The value rides the exec stdin channel only: not argv, not the request
    // URL (which API servers log), and not the admitted pod spec.
    for (const write of secretWrites) {
      expect(write.command.join(' ')).not.toContain('fixture');
      expect(write.query).not.toContain('fixture');
      expect(decodeURIComponent(write.query)).not.toContain('fixture');
    }
    expect(JSON.stringify(admitted)).not.toContain('fixture');
    secretExit = 1;
    await expect(backend.writeCredentialFile(sandbox, { file: '/run/secrets/again' }, value, signal))
      .rejects.toMatchObject({ code: 'sandbox.unavailable' });
  });

  it('reports exit status and caps output', async () => {
    const sandbox = await start();
    expect(await backend.exec(sandbox, command(['test']))).toMatchObject({ exit_code: 7, stdout: 'stdout' });
    const output = await backend.exec(sandbox, command(['verbose']));
    expect(output.truncated).toBe(true);
    expect(Buffer.byteLength(output.stdout) + Buffer.byteLength(output.stderr)).toBeLessThanOrEqual(256 * 1024);
  });

  it('uses the workspace file helper over exec and rejects traversal', async () => {
    const sandbox = await start();
    await backend.write(sandbox, 'work/one', 'sample');
    expect(await backend.read(sandbox, 'work/one')).toEqual({ content: 'sample', redacted: false });
    await expect(backend.read(sandbox, '../one')).rejects.toMatchObject({ code: 'sandbox.invalid_file' });
  });

  it('reports child timeout and terminates the pod when the caller cancels exec', async () => {
    const sandbox = await start();
    await expect(backend.exec(sandbox, command(['timeout']))).rejects.toMatchObject({ code: 'sandbox.exec_timeout' });
    expect(await backend.exec(sandbox, { ...command(['timeout']), return_partial: true }))
      .toMatchObject({ exit_code: 124, timed_out: true });
    stallExec = true;
    const abort = new AbortController();
    const running = backend.exec(sandbox, command(['test']), abort.signal);
    setTimeout(() => abort.abort(), 20);
    await expect(running).rejects.toMatchObject({ code: 'sandbox.gone' });
    expect(deleteCount).toBe(1);
  });

  it('removes an admitted pending pod when the worker disconnects during provisioning', async () => {
    phase = { phase: 'Pending' };
    const stop = new AbortController();
    const network = await backend.allocateNetwork(id);
    const starting = backend.start(id, network, 'small', async () => listener, 90_000, grant, stop.signal);
    await expect.poll(() => Boolean(pod), { interval: 5 }).toBe(true);
    stop.abort();
    await expect(starting).rejects.toMatchObject({ code: 'sandbox.unavailable' });
    expect(deleteCount).toBe(1);
    expect(await backend.inventory()).toEqual(new Set());
  });

  it('reports admission refusal without returning the Kubernetes response', async () => {
    policyDenial = 'ValidatingAdmissionPolicy denied request: private-token';
    await expect(start()).rejects.toMatchObject({ code: 'sandbox.unavailable', message: 'The cluster refused the sandbox by policy.' });
    expect(deleteCount).toBe(0);
  });

  it.each([
    [{}, 'Timed out waiting for the sandbox to start.'],
    [{ conditions: [{ type: 'PodScheduled', status: 'False', reason: 'Unschedulable', message: 'Insufficient cpu: private' }] },
      'The cluster has no capacity for the sandbox.'],
    [{ containerStatuses: [{ name: 'sandbox', state: { waiting: { reason: 'ImagePullBackOff', message: 'private' } } }] },
      'The cluster could not pull the sandbox image.'],
    [{ conditions: [{ type: 'PodScheduled', status: 'True' }, { type: 'PodReadyToStartContainers', status: 'False' }] },
      sandboxStart.gvisor],
  ] as const)('explains a pending pod at the deadline and removes it (%s)', async (status, message) => {
    phase = { phase: 'Pending', ...status };
    await expect(start()).rejects.toMatchObject({ code: 'sandbox.unavailable', message });
    expect(deleteCount).toBe(1);
  });

  it('fails an evicted attempt before opening a new exec connection', async () => {
    const sandbox = await start();
    phase = { phase: 'Failed', reason: 'Evicted' };
    await expect(backend.exec(sandbox, command(['test']))).rejects.toMatchObject({ code: 'sandbox.gone' });
    expect(upgradeCount).toBe(2);
  });

  it('refuses exec and deletion against a different UID or claim', async () => {
    const sandbox = await start();
    const network = sandbox.network;
    pod!.metadata.uid = 'replacement';
    await expect(backend.exec(sandbox, command(['test']))).rejects.toMatchObject({ code: 'sandbox.identity_mismatch' });
    await expect(backend.destroy(id, network)).rejects.toMatchObject({ code: 'sandbox.identity_mismatch' });
    pod!.metadata.uid = 'owned-uid';
    pod!.metadata.annotations['runbook.dev/claim-id'] = 'different-claim';
    await expect(backend.destroy(id, network)).rejects.toMatchObject({ code: 'sandbox.identity_mismatch' });
    expect(upgradeCount).toBe(2);
    expect(deleteCount).toBe(0);
  });

  it('reaps a duplicate sandbox ID without releasing the live UID’s slot', async () => {
    await start();
    expect(await backend.removeOrphans((candidate, uid) => candidate === id && uid !== 'owned-uid')).toEqual([]);
    expect(deleteCount).toBe(1);
  });

  it('finds a sandbox whose pod vanished before the controller recorded its stop', async () => {
    await start();
    expect(await backend.inventory()).toEqual(new Set([id]));
    // The pod is deleted and the controller restarts before recording the stop:
    // orphan cleanup has nothing to remove, so only reconciliation frees the slot.
    pod = undefined;
    expect(await backend.removeOrphans()).toEqual([]);
    expect(await backend.inventory()).toEqual(new Set());
    await expect(strandedSandboxes(async () => [id], () => backend.inventory(), () => false)).resolves.toEqual([id]);
  });

  it('reaps annotated orphan pods and leaves currently owned pods alone', async () => {
    await start();
    expect(await backend.removeOrphans((candidate) => candidate === id)).toEqual([]);
    expect(await backend.removeOrphans()).toEqual([id]);
    expect(deleteCount).toBe(1);
  });
});
