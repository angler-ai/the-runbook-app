// Invoked by the PostgreSQL runner_claims test. Core grants and receipt
// transitions are real. The provider and runner-local credential storage are
// fixture data. With the Docker test images, run the exact pinned artifact.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { randomUUID } from 'node:crypto';
import { createLogger } from '@runbook/runner-shared/log';
import { bindingHash } from '@runbook/runner-shared/binding';
import { coreJson } from '@runbook/runner-shared/core-client';
import { gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import type { FunctionArtifact, FunctionRuntime } from '@runbook/runner-shared/contracts/function';
import { CoreGrants } from '../../../vault/src/core.ts';
import { ReleaseService, type ReleaseDeps } from '../../../vault/src/releases.ts';
import { DockerSandboxBackend } from '../../../sandbox-ctl/src/docker.ts';
import Docker from 'dockerode';
import { sandboxListener } from '../../src/egress/listener.ts';
import { MaterialStore } from '../../src/material.ts';

const input = JSON.parse(readFileSync(0, 'utf8')) as {
  baseUrl: string; issuer: string; releaseToken: string; claimToken: string;
  runner: string; group: string; step: string; claim: { id: string; generation: number };
  binding: { hosts: string[] }; mode: 'before-send' | 'lost-response' | 'confirmed' | 'recovery' | 'draft';
};
const now = () => new Date();
const core = new CoreGrants(input, now);
const releases = new ReleaseService({
  core, now, log: createLogger('vault'),
  pool: { query: async () => ({ rows: [{ group_id: input.group }] }) },
} as unknown as ReleaseDeps);
const { capability } = await releases.capability({
  step_run_id: input.step, runner_id: input.runner, claim_id: input.claim.id, generation: input.claim.generation,
}, input.runner);
const claims = await core.verify(capability, { kind: 'capability' });
if (input.mode === 'draft') {
  assert.equal(gatewayClaim(claims).readOnly, true);
  await releases.checkDispatch(capability);
  await assert.rejects(releases.exchange('send', {
    capability, connection: 'inspect', route: 'read', request_fingerprint: 'a'.repeat(64),
  }));
  process.stdout.write(JSON.stringify({ sent: 0, draft: true }) + "\n");
  process.exit(0);
}

const host = input.binding.hosts[0]!;
const pin = claims.function!.execution.connections.mutate!;
const fingerprint = bindingHash('api-key', input.binding).toString('hex');
assert.equal(pin.fingerprint, fingerprint);
const env = claims.function!.execution.environment;
const operation = claims.operation!;
const store = new MaterialStore();
store.put({
  release_id: 'fixture-release', step_run_id: claims.sub, runner_id: claims.runner_id, claim_id: claims.claim_id,
  generation: claims.generation, credential_id: pin.connection_id, expires_at: new Date(claims.exp * 1000).toISOString(),
  delivery: 'proxy', credential_type: 'api-key', binding: input.binding, material: { fields: { key: 'fake-provider-secret' } },
});
const layers = [{ [host]: 'write' }, { [host]: 'write' }, { [host]: 'write' }] as const;
let sent = 0;
let outputs: Record<string, unknown> | undefined;
const trusted = process.env.RUNNER_TEST_FUNCTION_TRUSTED_IMAGE;
const image = process.env.RUNNER_TEST_FUNCTION_NODE_IMAGE;
const dockerRun = trusted && image && ['confirmed', 'recovery'].includes(input.mode);
const listener = await sandboxListener({
  claims, store, layers: layers.map((layer) => ({ ...layer })),
  policy: async () => ({ layers: layers.map((layer) => ({ ...layer })), destructive: claims.destructive,
    credentialLabels: { [pin.connection_id]: 'destructive' }, bindingHashes: { [pin.connection_id]: fingerprint } }),
  live: async () => { await releases.checkDispatch(capability); },
  receiptFence: {
    async begin(args) {
      const reply = await releases.exchange('send', { ...args, capability });
      assert(reply?.exchange_id);
      return reply.exchange_id;
    },
    async confirm(exchange_id, provider_ref) {
      await releases.exchange('confirm', { capability, exchange_id, provider_ref });
    },
  },
  listenHost: dockerRun ? '0.0.0.0' : '127.0.0.1', publicHost: '127.0.0.1',
  resolve: async () => ({ address: '8.8.8.8', family: 4 }),
  async send(_target, _route, _method, _address, headers, body) {
    assert.equal(headers.get('authorization'), 'Bearer fake-provider-secret');
    assert.deepEqual(JSON.parse(body.toString()), {
      channel: 'incident-channel', thread_ts: '1234.5', text: 'checked', reply_broadcast: false,
    });
    sent++;
    if (input.mode === 'lost-response') throw new Error('provider applied the write, then lost the response');
    return Object.assign(Readable.from([Buffer.from('{"ok":true,"ts":"1234.6"}')]),
      { statusCode: 200, headers: {} }) as unknown as IncomingMessage;
  },
});
const sdk = (path: string, body: unknown) => fetch(listener.proxy_url + path, {
  method: 'POST',
  headers: { 'proxy-authorization': `Basic ${Buffer.from(`runbook:${listener.listener_secret}`).toString('base64')}`,
    'content-type': 'application/json' },
  body: JSON.stringify(body),
});
const write = (text: string) => sdk('/v1/request', {
  connection: 'mutate', method: 'POST', url: `https://${host}/api/chat.postMessage`,
  headers: { 'content-type': ['application/json'] }, body_base64: Buffer.from(JSON.stringify({
    text,
  })).toString('base64'),
});

try {
  if (input.mode === 'before-send') {
    assert.equal((await write('x'.repeat(2000))).status, 403);
    assert.equal(sent, 0);
  } else if (input.mode === 'lost-response') {
    assert.equal((await write('checked')).status, 502);
    assert.equal((await write('checked')).status, 403);
  } else if (dockerRun) {
    assert.equal(image.split('@').at(-1), env.image_digest);
    const artifact = await coreJson<FunctionArtifact>({ baseUrl: input.baseUrl, token: input.claimToken },
      'GET', `/v1/step-runs/${input.step}/function-artifact?claim_id=${claims.claim_id}&generation=${claims.generation}`);
    const docker = new Docker({ socketPath: process.env.RUNNER_TEST_DOCKER_SOCKET ??
      process.env.DOCKER_HOST?.replace(/^unix:\/\//, '') ?? '/var/run/docker.sock' });
    // Forward only this fixture's SDK HTTP listener over the isolated bridge.
    const bridge = await docker.createContainer({
      Image: trusted, Entrypoint: ['/usr/local/bin/node', '-e'],
      Cmd: [`
const http = require('node:http');
http.createServer((req, res) => {
  const out = http.request({
    host: 'host.docker.internal', port: ${new URL(listener.proxy_url).port}, path: req.url, method: req.method,
    headers: req.headers
  }, reply => { res.writeHead(reply.statusCode, reply.headers); reply.pipe(res); });
  out.on('error', () => res.writeHead(502).end());
  req.pipe(out);
}).listen(8888);`],
      HostConfig: { ExtraHosts: ['host.docker.internal:host-gateway'] },
    });
    const backend = new DockerSandboxBackend(docker, trusted, bridge.id);
    const id = 'rb-' + randomUUID().replaceAll('-', '').repeat(2);
    try {
      await bridge.start();
      const network = await backend.allocateNetwork(id);
      try {
        const runtime: FunctionRuntime = { profile: env.profile, release: env.release, interpreter_path: '/usr/local/bin/node' };
        const signal = AbortSignal.timeout(15_000);
        const sandbox = await backend.startFunction(id, network, image, { runtime, source: artifact.source }, 12_000,
          { proxy_url: `http://${network.gatewayAddress}:8888/`, listener_secret: listener.listener_secret, ca_pem: '' }, signal);
        const result = await backend.runFunction(sandbox, runtime,
          JSON.stringify({ inputs: artifact.inputs, operation: artifact.operation }), 5000, signal);
        assert.equal(result.exit_code, 0, result.stderr);
        outputs = JSON.parse(result.stdout).outputs;
      } finally {
        await backend.destroy(id, network);
      }
    } finally {
      await bridge.remove({ force: true });
    }
  } else if (input.mode === 'recovery') {
    assert(operation.provider_ref);
    outputs = { message_ref: operation.provider_ref };
  } else {
    const reply = await write('checked');
    assert.equal(reply.status, 200, await reply.clone().text());
    const { exchange_id } = await reply.json() as { exchange_id: string };
    const receipt = { exchange_id, provider_ref: 'incident-channel:1234.6' };
    assert.equal((await sdk('/v1/record_receipt', receipt)).status, 204);
    outputs = { message_ref: receipt.provider_ref };
  }
  if (input.mode === 'recovery') {
    assert.equal((await write('checked')).status, 403);
    assert.equal(sent, 0);
  }
  process.stdout.write(JSON.stringify({ sent, outputs, docker: Boolean(dockerRun) }) + "\n");
} finally {
  listener.close();
  store.clear();
}
