import { randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import type { Config } from '@runbook/runner-shared/config';
import type { FunctionRuntime } from '@runbook/runner-shared/contracts/function';
import type { SandboxListenerResponse } from '@runbook/runner-shared/contracts/internal';
import type { DockerSandboxBackend } from './docker.ts';
import { enforceProbe } from './probe.ts';
import { NODE } from './template.ts';

const targetCheck = String.raw`
const [host, port] = process.argv.slice(1);
const socket = require('node:net').connect({ host, port: Number(port) });
socket.on('connect', () => { socket.destroy(); process.exitCode = 1; });
socket.on('error', () => {});
socket.setTimeout(1000, () => socket.destroy());
`;
const functionCheck = `
import socket
assert "Seccomp:\\t2" in open("/proc/self/status").read()
try:
    socket.socket(socket.AF_INET, socket.SOCK_STREAM)
except PermissionError:
    pass
else:
    raise AssertionError("IP socket available")
print('{"outputs":{"confined":true}}')
`;

export async function startupProbe(backend: DockerSandboxBackend, config: Config): Promise<void> {
  const catalog = JSON.parse(process.env.RUNNER_FUNCTION_IMAGES ?? '[]') as
    { image: string; runtime: FunctionRuntime }[];
  const fixture = catalog.find(({ runtime }) => runtime.profile === 'python@3.12');
  if (!fixture) throw new Error('The isolation probe requires the pinned function catalog');
  await Promise.all(catalog.map(({ image }) => backend.requireLocalImage(image)));
  const core = new URL(config.coreUrl!);
  const address = (await lookup(core.hostname, { family: 4 })).address;
  const reachable = await fetch(new URL('/health/live', core), { signal: AbortSignal.timeout(4000), redirect: 'error' });
  await reachable.body?.cancel();
  if (!reachable.ok) throw new Error('The isolation probe could not reach its control target');

  const id = 'rb-' + randomBytes(32).toString('hex');
  const network = await backend.allocateNetwork(id);
  try {
    const gateway = config.urls.gateway!;
    const response = await fetch(new URL('/internal/isolation-probe', gateway), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${config.outboundTokens.gateway}`, 'content-type': 'application/json' },
      body: JSON.stringify({ host: network.gatewayAddress }),
    });
    if (!response.ok) throw new Error('The gateway did not provide an isolation probe listener');
    const listener = await response.json() as SandboxListenerResponse;
    const sandbox = await backend.start(id, network, 'small', listener, 15000);
    const result = await backend.exec(sandbox, {
      argv: [NODE, '-e', targetCheck, address, core.port || '80'], cwd: '/workspace', timeout_s: 3,
    });
    if (result.exit_code !== 0) throw new Error('The sandbox reached the private core directly');
    await enforceProbe((request) => backend.exec(sandbox, request), async () => {}, async () => {}, network.bridgeGateway);
  } finally {
    await backend.destroy(id, network);
  }

  const functionId = 'rb-' + randomBytes(32).toString('hex');
  const none = { id: 'none' };
  const signal = AbortSignal.timeout(12000);
  try {
    const sandbox = await backend.startFunction(functionId, none, fixture.image,
      { runtime: fixture.runtime, source: functionCheck }, 10000,
      { proxy_url: '', listener_secret: '', ca_pem: '' }, signal);
    const result = await backend.runFunction(sandbox, fixture.runtime,
      '{"inputs":{},"operation":null}', 5000, signal);
    if (result.exit_code !== 0 || JSON.parse(result.stdout)?.outputs?.confined !== true) {
      throw new Error('The connectionless function isolation probe failed');
    }
  } finally {
    await backend.destroy(functionId, none);
  }
}
