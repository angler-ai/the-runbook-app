// Drive the controller's real Kubernetes driver against the smoke cluster:
// one agent sandbox and one sandbox per function runtime, or one refusal.
//   helm-sandbox-start.mjs API_URL GATEWAY_IP [refused gvisor|network]
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { sandboxStart } from '../../runner/packages/shared/src/sandbox-start.ts';
import { KubernetesApi } from '../../runner/packages/sandbox-ctl/src/kubernetes-api.ts';
import { enforceKubernetesProbe } from '../../runner/packages/sandbox-ctl/src/kubernetes-probe.ts';
import { KubernetesSandboxBackend } from '../../runner/packages/sandbox-ctl/src/kubernetes.ts';

const [endpoint, gateway, expectation, reason] = process.argv.slice(2);
const { SANDBOX_IMAGE, FUNCTION_IMAGE, NODE_FUNCTION_IMAGE, SANDBOX_RUNTIME_CLASS, SANDBOX_PRIORITY_CLASS, SANDBOX_ISOLATION } = process.env;
const isolation = reason === 'gvisor' ? undefined : SANDBOX_ISOLATION;
const backend = new KubernetesSandboxBackend(new KubernetesApi(endpoint, 'isolated'), SANDBOX_IMAGE, 90_000, {
  isolation, ...(isolation !== 'standard' && { runtimeClassName: SANDBOX_RUNTIME_CLASS }),
  priorityClassName: SANDBOX_PRIORITY_CLASS, serviceAccountName: 'pilot-runbook-sandbox',
  labels: { 'app.kubernetes.io/instance': 'pilot' },
});
const listener = { proxy_url: `http://${gateway}:20000`, listener_secret: randomBytes(16).toString('hex'), ca_pem: 'fixture' };
const claims = { sub: 'smoke', claim_id: 'smoke', generation: 1 };

async function sandbox(use, image, fn) {
  const id = 'rb-' + randomBytes(32).toString('hex');
  const network = await backend.allocateNetwork(id);
  let provisioned = false;
  const provision = async () => { provisioned = true; return listener; };
  try {
    const running = await backend.start(id, network, 'small', provision, 120_000, claims, undefined, undefined, image, fn);
    return await use(running);
  } catch (error) {
    error.provisioned = provisioned;
    throw error;
  } finally {
    await backend.destroy(id, network);
  }
}

if (expectation === 'refused') {
  const error = await sandbox(() => assert.fail('the sandbox started')).catch((failure) => failure);
  assert.equal(error.message, sandboxStart[reason]);
  assert.equal(error.provisioned, false, 'no listener or credential before the refusal');
  console.log(`Refused: ${error.message}`);
  process.exit();
}

await sandbox(async (running) => {
  // Log what each attempt saw: a failed probe only says that it did not complete.
  const probe = async (command) => {
    const started = Date.now();
    const seen = await backend.exec(running, { ...command, argv: [...command.argv.slice(0, -1), command.argv.at(-1).replace('if (dnsReached',
      'console.log(JSON.stringify({ unauthenticated, directResults, proxyResults, dnsReached }));\n  if (dnsReached')] })
      .catch((error) => ({ error: error.message }));
    console.log(`Network probe after ${Date.now() - started} ms:`, JSON.stringify(seen));
    if (seen.error) throw new Error(seen.error);
    return seen;
  };
  await enforceKubernetesProbe(probe, async () => assert.fail('the network probe reached a target'));
  await backend.write(running, 'note.txt', 'agent');
  const result = await backend.exec(running, { argv: ['/bin/bash', '-c', 'id -u; cat note.txt'], cwd: '/workspace', timeout_s: 10 });
  assert.equal(result.stdout, '10001\nagent');
});
console.log('Agent sandbox started, passed the network probe and ran a command.');

const blocked = '169.254.169.254';
const functions = [[FUNCTION_IMAGE, { profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3' }, `
import json, socket, subprocess, sys
inputs = json.load(sys.stdin)["inputs"]
try:
    socket.create_connection(("${blocked}", 80), 1)
    raise SystemExit("reached the network")
except OSError:
    pass
subprocess.run(["/bin/true"], check=True)
print(json.dumps({"outputs": {"answer": inputs["value"] * 2}}))
`], [NODE_FUNCTION_IMAGE, { profile: 'node@26', release: '26.8.1', interpreter_path: '/usr/local/bin/node' }, `
import { readFileSync } from 'node:fs';
import { connect } from 'node:net';
const { inputs }: { inputs: { value: number } } = JSON.parse(readFileSync(0, 'utf8'));
const reached = await new Promise<boolean>((resolve) => {
  const socket = connect({ host: '${blocked}', port: 80 });
  socket.once('connect', () => resolve(true));
  socket.once('error', () => resolve(false));
});
if (reached) throw new Error('reached the network');
console.log(JSON.stringify({ outputs: { answer: inputs.value * 2 } }));
`]];
for (const [image, runtime, source] of functions) {
  if (!image || image.startsWith('example.invalid/function@')) continue;
  const result = await sandbox((running) => backend.runFunction(running, runtime, '{"inputs":{"value":21},"operation":null}', 20_000,
    AbortSignal.timeout(25_000)), image, { source, runtime });
  assert.equal(result.exit_code, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), { outputs: { answer: 42 } });
  console.log(`${runtime.profile} function returned 42 and could not open a connection.`);
}
