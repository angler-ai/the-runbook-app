import { execFile } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import http from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { connect } from 'node:net';
import { connect as tls } from 'node:tls';
import { Readable } from 'node:stream';
import type { IncomingMessage } from 'node:http';
import { expect, test, vi } from 'vitest';
import { HttpError } from '@runbook/runner-shared/http';
import { bindingHash } from '@runbook/runner-shared/binding';
import type { GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import { FUNCTION_LIMIT_DEFAULTS, type FunctionLimits } from '@runbook/runner-shared/contracts/function';
import type { GatewayTestResponse } from '@runbook/runner-shared/contracts/internal';
import { reviewDigest } from '@runbook/runner-shared/config-review';
import { classifyTest } from '../../vault/src/releases.ts';
import { credentialBinding, typeImpl } from '../../vault/src/types/index.ts';
import { testConnectionRoute } from '../src/egress/test-connection.ts';
import { MaterialStore } from '../src/material.ts';
import { sandboxListener } from '../src/egress/listener.ts';
import { describeEgressFailure, upstreamFailure } from '../src/egress/failure.ts';
import { pinnedAddress } from '../src/egress/rules.ts';
import type { ReceiptFence } from '../src/egress/receipts.ts';
import { bigQueryQueryPolicy, slackThreadReplyPolicy } from '@runbook/runner-shared/request-policy-presets';

const host = 'bigquery.googleapis.com';
const credentialId = 'managed-credential';
const auth = 'test-google-access-value';

function upstream(body: string, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200, headers }) as unknown as IncomingMessage;
}

async function fixture(options: { connectionLimits?: { requests: number; response_bytes: number }; maxRequests?: number;
  charge?: (cost: object) => Promise<void>; function?: 'published' | 'draft_test' | 'invocation'; effect?: Label; label?: Label;
  provider?: 'pagerduty' | 'slack'; providerBinding?: Record<string, unknown>; controlPlaneHosts?: ReadonlySet<string>; fence?: ReceiptFence; send?: Parameters<typeof sandboxListener>[0]['send']; generation?: number; google?: boolean; groupMaxLength?: number; bodyAuth?: boolean; bodyKey?: string; sourceRead?: Parameters<typeof sandboxListener>[0]['sourceRead']; connectionName?: string; resolve?: Parameters<typeof sandboxListener>[0]['resolve']; functionLimits?: Partial<FunctionLimits>; layers?: ('read' | 'write' | undefined)[] } = {}) {
  const { effect = 'read', label = effect, function: purpose, google = false, generation = 1 } = options;
  const headerBinding = {
    hosts: [host], header_name: 'authorization', header_format: 'Bearer {}', ...(google && { type: 'google-identity' }),
    request_policy: { version: 1, max_requests: options.maxRequests ?? 4, routes: [
      { id: 'query', method: 'POST', path: '/projects/billing/queries', effect,
        parameters: { group: { type: 'string', max_length: options.groupMaxLength ?? 30 } },
        body: { query: 'SELECT count(*) WHERE group_key = @group', group: { $parameter: 'group' }, maximumBytesBilled: '1024' },
        ceilings: { '/maximumBytesBilled': '1024' }, remember: { job: '/jobReference/jobId' } },
      { id: 'poll', method: 'GET', path: '/projects/billing/queries/{job}', effect: 'read',
        parameters: { job: { type: 'string', max_length: 32 } }, require_observed: ['job'] },
    ] },
  };
  const provider = options.provider;
  const destination = provider === 'pagerduty' ? 'events.pagerduty.com' : provider === 'slack' ? 'slack.com' : host;
  const connection = options.connectionName ?? (provider === 'pagerduty' ? 'pagerduty-events' : provider === 'slack' ? 'slack-run-alerts' : 'query');
  const binding = options.providerBinding ?? (options.bodyAuth ? {
    hosts: [host],
    auth_placement: { kind: 'json_body', origin: `https://${host}`, method: 'POST', path: '/projects/billing/queries',
      pointer: '/auth/key', response_fields: { '/ok': { type: 'boolean' } } },
    request_policy: { version: 1, max_requests: 4, routes: [{
      id: 'query', method: 'POST', path: '/projects/billing/queries', effect,
      parameters: { group: { type: 'string', max_length: 30 } },
      body: { auth: { key: { $credential: true } }, group: { $parameter: 'group' } },
    }] },
  } : headerBinding);
  const type = google ? 'google-identity' : 'api-key';
  const fingerprint = bindingHash(type, binding).toString('hex');
  const expires = Date.now() + 30_000;
  const claims = {
    kind: 'capability', runner_id: 'r', group_id: 'g', project_id: 'project', sub: purpose === 'invocation' ? 'inv_test' : 'step', claim_id: 'claim',
    generation, exp: Math.floor(expires / 1000), step_deadline_ms: expires, destructive: label === 'destructive', connections: [credentialId],
    network: [destination],
    ...((purpose === 'published' || purpose === 'invocation') && effect !== 'read' && { operation: { reference: 'operation' } }),
    ...(purpose && { function: { protocol_version: 1, purpose: { kind: purpose, ...(purpose === 'invocation' && { invocation_id: 'inv_test' }) }, project_id: 'project',
      claim_id: 'claim', generation, deadline_ms: expires, execution: { group_id: 'g', connections: {
        [connection]: { connection_id: credentialId, fingerprint, privilege: label, permits_mutation: effect !== 'read' },
      } } } }),
  } as unknown as GrantClaims;
  const store = new MaterialStore();
  store.put({
    release_id: 'release', step_run_id: claims.sub, runner_id: claims.runner_id, claim_id: claims.claim_id,
    generation: claims.generation, credential_id: credentialId, expires_at: new Date(expires).toISOString(),
    delivery: 'proxy', credential_type: type, binding, material: { fields: google ? {} : { key: options.bodyKey ?? 'test-api-key-value' } },
  });
  const send = vi.fn(options.send ?? (async () => upstream('{"jobReference":{"jobId":"job_a"}}')));
  const mint = vi.fn(async () => ({ token: auth, expiresAt: expires }));
  const rules = { [destination]: effect === 'read' ? 'read' : 'write' } as const;
  const layers = options.layers?.map((access): Record<string, 'read' | 'write'> => access ? { [destination]: access } : {}) ?? [rules, rules, rules];
  const listener = await sandboxListener({
    claims, store, layers, charge: options.charge, policy: async () => ({
      connectionLimits: options.connectionLimits,
      credentialLabels: { [credentialId]: label }, bindingHashes: { [credentialId]: fingerprint },
      destructive: claims.destructive, layers,
      ...(options.functionLimits && { functionLimits: { ...FUNCTION_LIMIT_DEFAULTS, ...options.functionLimits } }),
    }),
    receiptFence: options.fence, live: async () => {}, googleToken: mint, sourceRead: options.sourceRead, controlPlaneHosts: options.controlPlaneHosts,
    listenHost: '127.0.0.1', publicHost: '127.0.0.1', resolve: options.resolve ?? (async () => ({ address: '8.8.8.8', family: 4 })), send,
  });
  const authorization = `Basic ${Buffer.from(`runbook:${listener.listener_secret}`).toString('base64')}`;
  const sdk = (path: string, input: unknown) => fetch(listener.proxy_url + path, {
    method: 'POST', headers: { 'proxy-authorization': authorization, 'content-type': 'application/json' }, body: JSON.stringify(input),
  });
  const query = (body = '{"group":"sales"}') => sdk('/v1/request', {
    connection: 'query', method: 'POST', url: `https://${host}/projects/billing/queries`,
    headers: { 'content-type': ['application/json'] }, body_base64: Buffer.from(body).toString('base64'),
  });

  async function proxy(path: string, body?: string) {
    const address = new URL(listener.proxy_url);
    const socket = connect(Number(address.port), address.hostname, () => {
      socket.write(`CONNECT ${host}:443 HTTP/1.1\r\nHost: ${host}:443\r\nProxy-Authorization: ${authorization}\r\n\r\n`);
    });
    const connected = await new Promise<string>((resolve, reject) => {
      socket.once('error', reject).once('data', (chunk) => resolve(chunk.toString()));
    });
    if (!connected.startsWith('HTTP/1.1 200')) { socket.destroy(); return connected; }
    const secured = tls({ socket, servername: host, ca: listener.ca_pem });
    const payload = body === undefined ? '' : `Content-Type: application/json\r\nContent-Length: ${Buffer.byteLength(body)}\r\n`;
    secured.write(`${body === undefined ? 'GET' : 'POST'} ${path} HTTP/1.1\r\nHost: ${host}\r\n${payload}Connection: close\r\n\r\n${body ?? ''}`);
    return new Promise<string>((resolve, reject) => {
      let result = '';
      secured.on('data', (chunk) => { result += chunk.toString(); });
      secured.once('error', reject).once('end', () => resolve(result));
    });
  }
  return { claims, sdk, query, proxy, send, mint, store, renew: (next: GrantClaims) => listener.renew(next),
    close: () => { listener.close(); store.clear(); } };
}

function sdkRelay(attempt: () => Awaited<ReturnType<typeof fixture>>) {
  return http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    const payload: unknown = JSON.parse(Buffer.concat(chunks).toString());
    const result = await attempt().sdk(req.url ?? '', payload);
    res.writeHead(result.status, { 'content-type': 'application/json' }).end(await result.text());
  });
}

test('native agent CONNECT enforces the reviewed query, polling, and live revocation', async () => {
  const attempt = await fixture({ google: true });
  try {
    expect(await attempt.proxy('/projects/billing/queries/job_a')).toMatch(/^HTTP\/1.1 403/);
    expect(await attempt.proxy('/projects/billing/jobs', '{"group":"sales"}')).toMatch(/^HTTP\/1.1 403/);
    expect(await attempt.proxy('/projects/billing/queries', '{"group":"sales","query":"DELETE FROM t"}')).toMatch(/^HTTP\/1.1 403/);
    expect(attempt.mint).not.toHaveBeenCalled();
    expect(await attempt.proxy('/projects/billing/queries', '{"group":"sales"}')).toMatch(/^HTTP\/1.1 200/);
    expect(attempt.send.mock.calls[0]?.[4].get('authorization')).toBe(`Bearer ${auth}`);
    expect(JSON.parse(attempt.send.mock.calls[0]![5].toString())).toEqual({
      query: 'SELECT count(*) WHERE group_key = @group', maximumBytesBilled: '1024', group: 'sales',
    });
    expect(await attempt.proxy('/projects/billing/queries/job_other')).toMatch(/^HTTP\/1.1 403/);
    expect(await attempt.proxy('/projects/billing/queries/job_a')).toMatch(/^HTTP\/1.1 200/);
    attempt.store.revokeCredential(credentialId);
    expect(await attempt.proxy('/projects/billing/queries/job_a')).toMatch(/^HTTP\/1.1 403/);
    expect(attempt.send).toHaveBeenCalledTimes(2);
  } finally { attempt.close(); }
});

test('function SDK uses the same fixed SQL and byte cap as the agent proxy', async () => {
  const attempt = await fixture({ function: 'published', google: true });
  try {
    expect((await attempt.query('{"group":"sales","maximumBytesBilled":"65536"}')).status).toBe(403);
    expect((await attempt.query('{"group":"sales","query":"SELECT * FROM unreviewed"}')).status).toBe(403);
    expect(attempt.send).not.toHaveBeenCalled();
    expect((await attempt.query()).status).toBe(200);
    expect(JSON.parse(attempt.send.mock.calls[0]![5].toString())).toEqual({
      query: 'SELECT count(*) WHERE group_key = @group', maximumBytesBilled: '1024', group: 'sales',
    });
  } finally { attempt.close(); }
});

test('applies the request count and response size limits configured for a function step', async () => {
  const counted = await fixture({ function: 'published', google: true, functionLimits: { egress_requests: 1 } });
  try {
    expect((await counted.query()).status).toBe(200);
    expect((await counted.query()).status).toBe(413);
  } finally { counted.close(); }
  const small = await fixture({ function: 'published', google: true, functionLimits: { egress_response_bytes: 16 } });
  try {
    expect((await small.query()).status).toBe(413);
  } finally { small.close(); }
  const defaults = await fixture({ function: 'published', google: true });
  try {
    expect((await defaults.query()).status).toBe(200);
    expect((await defaults.query()).status).toBe(200);
  } finally { defaults.close(); }
});

test('function request policy renders a full 64 KiB UTF-8 parameter', async () => {
  const attempt = await fixture({ function: 'published', google: true, groupMaxLength: 65_536 });
  const group = 'é'.repeat(32_768);
  const scratch = await mkdtemp(join(tmpdir(), 'rb-query-'));
  const socketPath = join(scratch, 'sdk.sock');
  const relay = sdkRelay(() => attempt);
  try {
    await new Promise<void>((resolve, reject) => relay.once('error', reject).listen(socketPath, resolve));
    const { stdout } = await promisify(execFile)('python3', ['-B', '-c', [
      'from runbook_http import request',
      `result = request("query", "POST", "https://${host}/projects/billing/queries", {"json": {"group": "é" * 32768}})`,
      'print(result.status)',
    ].join('\n')], { env: { ...process.env, RUNBOOK_FUNCTION_SOCKET: socketPath,
      PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)) } });
    expect(stdout.trim()).toBe('200');
    expect(JSON.parse(attempt.send.mock.calls[0]![5].toString()).group).toBe(group);
    expect((await attempt.query(JSON.stringify({ group: group + 'a' }))).status).toBe(403);
    expect(attempt.send).toHaveBeenCalledTimes(1);
  } finally {
    attempt.close();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
});

test('rejects reflected Google bearer material before returning a function response', async () => {
  const attempt = await fixture({ google: true, function: 'published', send: async () => upstream(auth) });
  try {
    const result = await attempt.query();
    expect(result.status).toBe(403);
    expect(await result.text()).not.toContain(auth);
  } finally { attempt.close(); }
});

test('draft tests cannot send classified writes or destructive routes', async () => {
  for (const effect of ['write', 'destructive'] as const) {
    const attempt = await fixture({ function: 'draft_test', effect, google: true });
    try {
      expect((await attempt.query()).status).toBe(403);
      expect(attempt.send).not.toHaveBeenCalled();
      expect(attempt.mint).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  }
});

test('only a response observed on this attempt can be confirmed', async () => {
  const confirm = vi.fn(async () => {});
  const attempt = await fixture({ function: 'published', effect: 'write', fence: { begin: async () => 'send-id', confirm } });
  try {
    const record = (exchange_id: string, provider_ref: string) => attempt.sdk('/v1/record_receipt', { exchange_id, provider_ref });
    expect((await record('send-id', 'job:1')).status).toBe(403);
    const response = await attempt.query();
    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ status: 200, exchange_id: 'send-id' });
    expect((await record('made-up', 'job:1')).status).toBe(403);
    expect((await record('send-id', 'test-api-key-value')).status).toBe(403);
    expect((await record('send-id', 'job:1')).status).toBe(204);
    expect(confirm).toHaveBeenCalledExactlyOnceWith('send-id', 'job:1');
  } finally { attempt.close(); }
});

test('a renewal that confirms the keyed write makes the listener read-only', async () => {
  const attempt = await fixture({ function: 'published', effect: 'write', fence: { begin: async () => 'send-id', confirm: async () => {} } });
  try {
    const confirmed = { ...attempt.claims, operation: { reference: 'operation', provider_ref: 'job:1' } } as GrantClaims;
    const fn = (attempt.claims as unknown as { function: { execution: { connections: Record<string, { privilege: string }> } } }).function;
    const repinned = { ...confirmed, function: { ...fn, execution: { ...fn.execution, connections: Object.fromEntries(
      Object.entries(fn.execution.connections).map(([k, pin]) => [k, { ...pin, privilege: 'destructive' }])) } } } as unknown as GrantClaims;
    // Confirmation may not ride along with any other change.
    expect(attempt.renew(repinned)).toBe(false);
    expect(attempt.renew({ ...attempt.claims, operation: { reference: 'other', provider_ref: 'job:1' } } as GrantClaims)).toBe(false);
    expect(attempt.renew(confirmed)).toBe(true);
    expect((await attempt.query()).status).toBe(403);
    expect(attempt.send).not.toHaveBeenCalled();
    expect((await attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'job:2' })).status).toBe(403);
    // And it cannot be undone.
    expect(attempt.renew(attempt.claims)).toBe(false);
  } finally { attempt.close(); }
});

test('an ambiguous send fences replay even after replacing the listener and claim', async () => {
  let sent = false;
  const fence = {
    async begin() {
      if (sent) throw new Error('core reports outcome unknown');
      sent = true;
      return 'send-id';
    },
    async confirm() { throw new Error('confirmation unexpected'); },
  };
  const send = vi.fn(async () => { throw new Error('upstream socket reset after write'); });
  const first = await fixture({ function: 'published', effect: 'write', fence, send });
  try {
    expect((await first.query()).status).toBe(502);
    expect((await first.query()).status).toBe(403);
  } finally { first.close(); }
  const next = await fixture({ function: 'published', effect: 'write', fence, generation: 2, send });
  try {
    expect((await next.query()).status).toBe(502);
    expect(send).toHaveBeenCalledTimes(1);
  } finally { next.close(); }
});

test('managed JSON body auth renders exactly the reviewed slot and returns only reviewed fields', async () => {
  const attempt = await fixture({ function: 'published', bodyAuth: true, effect: 'write',
    fence: { begin: async () => 'exchange', confirm: async () => {} },
    send: async () => upstream('{"ok":true,"unreviewed":"discard"}', { 'x-unreviewed': 'discard' }),
  });
  try {
    expect((await attempt.query('{"group":"sales","auth":{"key":"override"}}')).status).toBe(403);
    expect(attempt.send).not.toHaveBeenCalled();
    const placement = await attempt.sdk('/v1/credential_placeholder', { connection: 'query' });
    expect(placement.status).toBe(200);
    const { placeholder } = await placement.json() as { placeholder: string };
    expect(placeholder).not.toBe('test-api-key-value');
    for (const auth of [{ key: placeholder }, 'caller-supplied']) {
      expect((await attempt.query(JSON.stringify({ group: 'sales', auth }))).status).toBe(403);
    }
    expect(attempt.send).not.toHaveBeenCalled();
    const request = { connection: 'query', method: 'POST', url: `https://${host}/projects/billing/queries`,
      headers: { 'content-type': ['application/json'] }, body_base64: Buffer.from('{"group":"sales"}').toString('base64') };
    for (const input of [{ ...request, auth_placeholder: 'foreign' }, { ...request, method: 'PUT' }, { ...request, url: request.url + '?x=1' }]) {
      expect((await attempt.sdk('/v1/request', input)).status).toBe(403);
    }
    const response = await attempt.sdk('/v1/request', { ...request, auth_placeholder: placeholder });
    expect(response.status).toBe(200);
    const wire = await response.json() as { headers: unknown; body_base64: string };
    expect(wire.headers).toEqual({});
    expect(JSON.parse(Buffer.from(wire.body_base64, 'base64').toString())).toEqual({ ok: true });
    expect(attempt.send.mock.calls[0]?.[4].has('authorization')).toBe(false);
    expect(JSON.parse(attempt.send.mock.calls[0]![5].toString())).toEqual({
      auth: { key: 'test-api-key-value' }, group: 'sales',
    });
  } finally { attempt.close(); }
});

test('body auth denies an escaped reflection and a redirect', async () => {
  for (const response of [
    () => upstream(String.raw`{"ok":true,"discard":"test-api-key-\u0076alue"}`),
    () => Object.assign(upstream('{"ok":true}'), { statusCode: 302 }),
  ]) {
    const attempt = await fixture({ function: 'published', bodyAuth: true, send: async () => response() });
    try {
      const result = await attempt.query();
      expect(result.status).toBe(403);
      expect(await result.text()).not.toContain('test-api-key-value');
      expect(attempt.send).toHaveBeenCalledTimes(1);
    } finally { attempt.close(); }
  }
});

test('an oversized rendered body leaves the receipt before its send fence', async () => {
  const begin = vi.fn(async () => 'exchange');
  const attempt = await fixture({ function: 'published', effect: 'write', bodyAuth: true,
    bodyKey: 'x'.repeat(256 * 1024), fence: { begin, confirm: async () => {} },
  });
  try {
    expect((await attempt.query()).status).toBe(413);
    expect(begin).not.toHaveBeenCalled();
    expect(attempt.send).not.toHaveBeenCalled();
  } finally { attempt.close(); }
});

test('source reads are restricted to a trusted invocation and closed SDK actions', async () => {
  const sourceRead = vi.fn(async () => ({ data_base64: Buffer.from('{"status":"failed"}').toString('base64') }));
  for (const purpose of ['published', 'draft_test', 'invocation'] as const) {
    const attempt = await fixture({ function: purpose, sourceRead });
    try {
      expect((await attempt.sdk('/v1/source_execution', { action: 'detail', execution_id: 'other' })).status).toBe(403);
      expect((await attempt.sdk('/v1/source_execution', { action: 'rerun' })).status).toBe(403);
      const response = await attempt.sdk('/v1/source_execution', { action: 'report' });
      expect(response.status).toBe(purpose === 'invocation' ? 200 : 403);
      expect(attempt.send).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  }
  expect(sourceRead).toHaveBeenCalledTimes(1);
  expect(sourceRead).toHaveBeenCalledWith(expect.objectContaining({ claim_id: 'claim', generation: 1 }), 'report', undefined);
});


test('an internal issuer cannot start an invocation without the public origin', async () => {
  const attempt = await fixture({ function: 'invocation' });
  try {
    const { sandboxRoute } = await import('../src/egress/route.ts');
    const { sandboxIdForClaim } = await import('@runbook/runner-shared/capability');
    const claims = { ...attempt.claims, iss: 'https://internal.example' };
    const gateway = sandboxRoute({ coreUrl: claims.iss } as Parameters<typeof sandboxRoute>[0],
      { verifyCapability: async () => claims }, new MaterialStore(), '127.0.0.1');
    await expect(gateway.routes[0]!.handle({
      caller: 'sandbox-ctl', params: {}, body: { capability: 'verified', sandbox_id: sandboxIdForClaim(claims) },
    })).rejects.toMatchObject({ code: 'egress.public_core_required' });
  } finally { attempt.close(); }
});

test('the invocation gateway denies both the internal core and public control plane', async () => {
  const attempt = await fixture({ function: 'invocation', controlPlaneHosts: new Set(['core.internal', host]) });
  try {
    expect((await attempt.query()).status).toBe(403);
    expect(attempt.send).not.toHaveBeenCalled();
  } finally { attempt.close(); }
});

test.each([
  ['pagerduty', true], ['slack', true], ['slack', false],
] as const)('the documented %s webhook honors provider acceptance %s and the receipt gate', async (provider, accepted) => {
  const bytes = await readFile(new URL('../../../../site/src/content/docs/webhooks/page-on-call.mdx', import.meta.url), 'utf8');
  const scripts = [...bytes.matchAll(/```python\n([\s\S]*?)```/g)].map((match) => match[1]!);
  const source = scripts[provider === 'pagerduty' ? 0 : 1]!;
  const requests: Array<{ body: Record<string, unknown>; authorization?: string }> = [];
  const manifests = [...bytes.matchAll(/```json\n([\s\S]*?)```/g)]
    .map((match) => JSON.parse(match[1]!) as { config?: Record<string, unknown>; name?: string });
  const config = manifests.find((item) => item.name === (provider === 'pagerduty' ? 'pagerduty-events' : 'slack-run-alerts'))?.config;
  if (!config) throw new Error('missing provider credential config');
  let ok = accepted;
  const fake = http.createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Buffer));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    requests.push({ body, authorization: req.headers.authorization });
    res.writeHead(provider === 'pagerduty' ? 202 : 200, { 'content-type': 'application/json' }).end(JSON.stringify(
      provider === 'pagerduty' ? { status: 'success', dedup_key: body.dedup_key } : { ok, channel: 'C0123456789', ts: '123.456' },
    ));
  });
  await new Promise<void>((resolve) => fake.listen(0, '127.0.0.1', resolve));
  const address = fake.address();
  if (!address || typeof address === 'string') throw new Error('missing fake endpoint');
  let crossed = false;
  let applied: string | undefined;
  const begin = vi.fn(async () => {
    if (crossed) throw new Error('outcome unknown');
    crossed = true;
    return 'exchange';
  });
  const confirm = vi.fn(async (_exchange: string, ref: string) => { applied = ref; });
  const listen = (generation: number) => fixture({ function: 'invocation', provider, providerBinding: config, effect: 'write', generation, fence: { begin, confirm },
    send: async (_ip, _host, method, path, headers, body) => new Promise((resolve, reject) => {
      const upstream = http.request({ hostname: '127.0.0.1', port: address.port, path, method, headers: Object.fromEntries(headers) }, resolve);
      upstream.on('error', reject);
      upstream.end(body);
    }),
  });
  let attempt = await listen(1);
  const scratch = await mkdtemp(join(tmpdir(), 'rb-oncall-'));
  const socketPath = join(scratch, 'sdk.sock');
  const relay = sdkRelay(() => attempt);
  await new Promise<void>((resolve) => relay.listen(socketPath, resolve));
  const invoke = (status: string, provider_ref?: string) => promisify(execFile)('python3', ['-B', '-c', [
    'import io, os, sys',
    'sys.stdin = io.StringIO(os.environ["TEST_EVENT_INPUT"])',
    source,
  ].join('\n')], { env: { ...process.env,
    RUNBOOK_FUNCTION_SOCKET: socketPath,
    PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)),
    TEST_EVENT_INPUT: JSON.stringify({ inputs: { event: { type: 'execution.completed', execution_id: 'exe_source', status } },
      operation: { reference: 'event-receipt', provider_ref } }),
  } });
  try {
    expect(JSON.parse((await invoke('succeeded')).stdout).outputs).toEqual({ action: 'skipped' });
    expect(begin).not.toHaveBeenCalled();
    expect(requests).toHaveLength(0);
    if (provider === 'pagerduty') {
      const output = JSON.parse((await invoke('failed')).stdout).outputs;
      expect(requests).toHaveLength(1);
      expect(requests[0]?.authorization).toBeUndefined();
      expect(requests[0]?.body).toMatchObject({
        routing_key: 'test-api-key-value', event_action: 'trigger', dedup_key: output.provider_ref,
        payload: { summary: 'Runbook execution exe_source failed' },
      });
      expect(output.action).toBe('accepted');
      expect(applied).toBe(output.provider_ref);
      expect(JSON.parse((await invoke('failed', applied)).stdout).outputs).toEqual(output);
    } else if (accepted) {
      const output = JSON.parse((await invoke('failed')).stdout).outputs;
      expect(output).toEqual({ action: 'posted', provider_ref: 'C0123456789:123.456' });
      expect(applied).toBe(output.provider_ref);
      expect(JSON.parse((await invoke('failed', applied)).stdout).outputs).toEqual(output);
    } else {
      await expect(invoke('failed')).rejects.toMatchObject({ stderr: expect.stringContaining('Slack message confirmation was invalid') });
      expect(requests[0]).toMatchObject({ authorization: 'Bearer test-api-key-value',
        body: { channel: 'C0123456789', text: 'Runbook execution exe_source failed' } });
      expect(confirm).not.toHaveBeenCalled();
      ok = true;
      attempt.close();
      attempt = await listen(2);
      await expect(invoke('failed')).rejects.toMatchObject({ stderr: expect.stringContaining('GatewayError') });
    }
    expect(requests).toHaveLength(1);
  } finally {
    attempt.close();
    await Promise.all([new Promise<void>((resolve) => relay.close(() => resolve())), new Promise<void>((resolve) => fake.close(() => resolve()))]);
    await rm(scratch, { recursive: true, force: true });
  }
}, 15_000);

const slackReply = {
  hosts: ['slack.com'], header_name: 'authorization', header_format: 'Bearer {}',
  request_policy: { version: 2, max_requests: 2, routes: [{
    id: 'reply', method: 'POST', path: '/api/chat.postMessage', effect: 'write',
    parameters: { channel: { type: 'string', max_length: 64 }, thread_ts: { type: 'string', max_length: 32 },
      text: { type: 'string', max_length: 400 } },
    body: { channel: { $parameter: 'channel' }, thread_ts: { $parameter: 'thread_ts' }, text: { $parameter: 'text' } },
    receipt: { provider_ref: ['/channel', '/ts'], require: { '/ok': true } },
  }] },
};

async function keyedWriteFixture(reply: string, confirm: ReceiptFence['confirm']) {
  const attempt = await fixture({ function: 'published', provider: 'slack', providerBinding: slackReply, effect: 'write',
    fence: { begin: async () => 'send-id', confirm }, send: async () => upstream(reply) });
  const scratch = await mkdtemp(join(tmpdir(), 'rb-keyed-'));
  const socketPath = join(scratch, 'sdk.sock');
  const relay = sdkRelay(() => attempt);
  await new Promise<void>((resolve) => relay.listen(socketPath, resolve));
  const env = { ...process.env, RUNBOOK_FUNCTION_SOCKET: socketPath,
    PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)) };
  const python = (operation: unknown) => promisify(execFile)('python3', ['-B', '-c', [
    'import json, sys, runbook_http',
    `operation = json.loads(${JSON.stringify(JSON.stringify(operation))})`,
    'try:',
    '    r = runbook_http.keyed_write(operation, "slack-run-alerts", "POST", "https://slack.com/api/chat.postMessage",',
    '        {"json": {"channel": "C1", "thread_ts": "1.1", "text": "hello"}})',
    '    print(json.dumps({"ref": r.provider_ref, "rows": r.affected_rows, "replayed": r.replayed}))',
    'except runbook_http.ReceiptError as error:',
    '    print(json.dumps({"error": str(error)}))',
  ].join('\n')], { env });
  const node = (operation: unknown) => promisify(execFile)(process.execPath, ['--input-type=module', '-e', [
    `import { keyedWrite, ReceiptError } from ${JSON.stringify(new URL('../../../bin/function/runbook-http.mjs', import.meta.url).href)};`,
    'try {',
    `  const r = await keyedWrite(${JSON.stringify(operation)}, "slack-run-alerts", "POST", "https://slack.com/api/chat.postMessage",`,
    '    { json: { channel: "C1", thread_ts: "1.1", text: "hello" } });',
    '  console.log(JSON.stringify({ ref: r.provider_ref, rows: r.affected_rows ?? null, replayed: r.replayed }));',
    '} catch (error) {',
    '  if (!(error instanceof ReceiptError)) throw error;',
    '  console.log(JSON.stringify({ error: error.message }));',
    '}',
  ].join('\n')], { env });
  return { attempt, python, node, async close() {
    attempt.close();
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  } };
}

test('a declared receipt rule lets the gateway confirm a function write from the response it returns', async () => {
  const confirm = vi.fn(async () => {});
  const keyed = await keyedWriteFixture('{"ok":true,"channel":"C1","ts":"1700000000.000200"}', confirm);
  try {
    const { stdout, stderr } = await keyed.python({ reference: 'operation' });
    expect(JSON.parse(stdout)).toEqual({ ref: 'C1:1700000000.000200', rows: null, replayed: false });
    expect(stderr).toContain('runbook: receipt recorded for slack-run-alerts: C1:1700000000.000200');
    expect(confirm).toHaveBeenCalledExactlyOnceWith('send-id', 'C1:1700000000.000200');
    expect(keyed.attempt.send).toHaveBeenCalledTimes(1);
    // The helper's own retry of the same reference is idempotent; another reference is refused.
    expect((await keyed.attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'C1:1700000000.000200' })).status).toBe(204);
    expect((await keyed.attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'C1:other' })).status).toBe(403);
    expect(confirm).toHaveBeenCalledTimes(1);
  } finally { await keyed.close(); }
});

test('keyed write helpers replay a recorded receipt without sending', async () => {
  const keyed = await keyedWriteFixture('{"ok":true,"channel":"C1","ts":"1"}', vi.fn(async () => {}));
  try {
    const operation = { reference: 'operation', provider_ref: 'C1:recorded' };
    expect(JSON.parse((await keyed.python(operation)).stdout)).toEqual({ ref: 'C1:recorded', rows: null, replayed: true });
    expect(JSON.parse((await keyed.node(operation)).stdout)).toEqual({ ref: 'C1:recorded', rows: null, replayed: true });
    expect(JSON.parse((await keyed.python(null)).stdout).error).toMatch(/idempotency_key/);
    expect(keyed.attempt.send).not.toHaveBeenCalled();
  } finally { await keyed.close(); }
});

test('a response that misses the receipt rule is not confirmed and the helper reports an unknown outcome', async () => {
  const confirm = vi.fn(async () => {});
  const keyed = await keyedWriteFixture('{"ok":false,"error":"channel_not_found"}', confirm);
  try {
    const result = JSON.parse((await keyed.node({ reference: 'operation' })).stdout) as { error: string };
    expect(result.error).toMatch(/does not match the request policy's receipt rule; the write's outcome is unknown/);
    expect(confirm).not.toHaveBeenCalled();
    expect(keyed.attempt.send).toHaveBeenCalledTimes(1);
  } finally { await keyed.close(); }
});

test('a failed gateway confirmation returns the reference and the helper confirms it', async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error('core unavailable')).mockResolvedValue(undefined);
  const keyed = await keyedWriteFixture('{"ok":true,"channel":"C1","ts":"9"}', confirm);
  try {
    const raw = await keyed.attempt.sdk('/v1/request', { connection: 'slack-run-alerts', method: 'POST',
      url: 'https://slack.com/api/chat.postMessage', headers: { 'content-type': ['application/json'] },
      body_base64: Buffer.from('{"channel":"C1","thread_ts":"1.1","text":"hi"}').toString('base64') });
    await expect(raw.json()).resolves.toMatchObject({ exchange_id: 'send-id', receipt: { confirmed: false, provider_ref: 'C1:9' } });
    expect((await keyed.attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'C1:9' })).status).toBe(204);
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally { await keyed.close(); }
});

test('the Python helper retries a confirmation the gateway could not record', async () => {
  const confirm = vi.fn().mockRejectedValueOnce(new Error('core unavailable')).mockResolvedValue(undefined);
  const keyed = await keyedWriteFixture('{"ok":true,"channel":"C1","ts":"9"}', confirm);
  try {
    expect(JSON.parse((await keyed.python({ reference: 'operation' })).stdout)).toEqual({ ref: 'C1:9', rows: null, replayed: false });
    expect(confirm).toHaveBeenCalledTimes(2);
  } finally { await keyed.close(); }
});

test('without a receipt rule the helper needs provider_ref, and records what it returns', async () => {
  const run = async (callback: string) => {
    const confirm = vi.fn(async () => {});
    const attempt = await fixture({ function: 'published', effect: 'write', fence: { begin: async () => 'send-id', confirm } });
    const scratch = await mkdtemp(join(tmpdir(), 'rb-keyed-'));
    const socketPath = join(scratch, 'sdk.sock');
    const relay = sdkRelay(() => attempt);
    await new Promise<void>((resolve) => relay.listen(socketPath, resolve));
    try {
      const { stdout } = await promisify(execFile)('python3', ['-B', '-c', [
        'import json, runbook_http',
        'try:',
        `    r = runbook_http.keyed_write({"reference": "operation"}, "query", "POST", "https://${host}/projects/billing/queries",`,
        `        {"json": {"group": "sales"}}${callback})`,
        '    print(json.dumps({"ref": r.provider_ref}))',
        'except runbook_http.ReceiptError as error:',
        '    print(json.dumps({"error": str(error)}))',
      ].join('\n')], { env: { ...process.env, RUNBOOK_FUNCTION_SOCKET: socketPath,
        PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)) } });
      return { result: JSON.parse(stdout) as Record<string, string>, confirm };
    } finally {
      attempt.close();
      await new Promise<void>((resolve) => relay.close(() => resolve()));
      await rm(scratch, { recursive: true, force: true });
    }
  };
  const missing = await run('');
  expect(missing.result.error).toMatch(/declares no receipt rule for this route: pass provider_ref/);
  expect(missing.confirm).not.toHaveBeenCalled();
  const supplied = await run(', provider_ref=lambda response: "job:" + response.json()["jobReference"]["jobId"]');
  expect(supplied.result).toEqual({ ref: 'job:job_a' });
  expect(supplied.confirm).toHaveBeenCalledExactlyOnceWith('send-id', 'job:job_a');
});

async function runFunction(attempt: Awaited<ReturnType<typeof fixture>>, source: string, stdin: unknown) {
  const scratch = await mkdtemp(join(tmpdir(), 'rb-docs-'));
  const socketPath = join(scratch, 'sdk.sock');
  const relay = sdkRelay(() => attempt);
  await new Promise<void>((resolve) => relay.listen(socketPath, resolve));
  try {
    const child = execFile('python3', ['-B', '-c', source], { env: { ...process.env, RUNBOOK_FUNCTION_SOCKET: socketPath,
      PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)) } });
    child.stdin!.end(JSON.stringify(stdin));
    let stdout = '';
    let stderr = '';
    child.stdout!.on('data', (chunk: Buffer) => { stdout += chunk.toString(); });
    child.stderr!.on('data', (chunk: Buffer) => { stderr += chunk.toString(); });
    const code = await new Promise<number | null>((resolve) => child.once('close', resolve));
    return { code, stdout, stderr };
  } finally {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    await rm(scratch, { recursive: true, force: true });
  }
}

test('the documented Slack thread reply function sends one reply through the preset and replays it on retry', async () => {
  const page = await readFile(new URL('../../../../site/src/content/docs/language/functions.mdx', import.meta.url), 'utf8');
  const source = /## Worked example: a Slack thread reply[\s\S]*?```python\n([\s\S]*?)\n```/.exec(page)![1]!;
  const binding = { hosts: ['slack.com'], header_name: 'authorization', header_format: 'Bearer {}',
    request_policy: slackThreadReplyPolicy({ max_blocks: 4 }) };
  const confirm = vi.fn(async () => {});
  const attempt = await fixture({ function: 'published', provider: 'slack', providerBinding: binding, effect: 'write',
    connectionName: 'slack-bot', fence: { begin: async () => 'send-id', confirm },
    send: async () => upstream('{"ok":true,"channel":"C0OPS","ts":"1700000000.000300"}') });
  const summary = ['*Summary* volume dropped', '*What the data shows* 40% fewer rows', '*Likely cause* upstream lag',
    '*Suggested next step* check the loader'].join('\n');
  const inputs = { ops_channel: 'C0OPS', ops_ts: '1700000000.000100', summary };
  try {
    const first = await runFunction(attempt, source, { inputs, operation: { reference: 'operation' } });
    expect(first.stderr).toContain('runbook: receipt recorded for slack-bot: C0OPS:1700000000.000300');
    expect(first.code).toBe(0);
    expect(JSON.parse(first.stdout)).toEqual({ outputs: { message_ref: 'C0OPS:1700000000.000300' } });
    expect(confirm).toHaveBeenCalledExactlyOnceWith('send-id', 'C0OPS:1700000000.000300');
    const sent = JSON.parse(attempt.send.mock.calls[0]![5].toString()) as { blocks: unknown[]; thread_ts: string };
    expect(sent.thread_ts).toBe('1700000000.000100');
    expect(sent.blocks).toEqual([
      { type: 'section', text: { type: 'mrkdwn', text: '<!channel> :mag: *Automated analysis* (Claude)' } },
      { type: 'divider' },
      { type: 'section', text: { type: 'mrkdwn', text: summary } },
      { type: 'context', elements: [{ type: 'mrkdwn', text: ':robot_face: auto-generated first pass. Verify before acting.' }] },
    ]);
    const retry = await runFunction(attempt, source, { inputs, operation: { reference: 'operation', provider_ref: 'C0OPS:1700000000.000300' } });
    expect(JSON.parse(retry.stdout)).toEqual({ outputs: { message_ref: 'C0OPS:1700000000.000300' } });
    expect(attempt.send).toHaveBeenCalledTimes(1);
  } finally { attempt.close(); }
});

test('a BigQuery write preset surfaces a confirmed zero-row update through the helper', async () => {
  const binding = { hosts: [host], header_name: 'authorization', header_format: 'Bearer {}', type: 'google-identity',
    request_policy: bigQueryQueryPolicy({ project: 'billing', location: 'US', max_bytes_billed: '1024', effect: 'write',
      query: 'UPDATE d.digest SET seen = TRUE WHERE group_key = @group_key' }) };
  const confirm = vi.fn(async () => {});
  const attempt = await fixture({ function: 'published', google: true, providerBinding: binding, effect: 'write',
    connectionName: 'digest-write', fence: { begin: async () => 'send-id', confirm },
    send: async () => upstream(JSON.stringify({ jobReference: { projectId: 'billing', location: 'US', jobId: 'job_7' },
      jobComplete: true, numDmlAffectedRows: '0' })) });
  try {
    const result = await runFunction(attempt, [
      'import json, sys, runbook_http',
      'request = json.load(sys.stdin)',
      'receipt = runbook_http.keyed_write(request["operation"], "digest-write", "POST",',
      `    "https://${host}/bigquery/v2/projects/billing/queries",`,
      '    {"json": {"query_parameters": [{"name": "group_key", "type": "STRING", "value": "g1"}]}})',
      'print(json.dumps({"outputs": {"job_ref": receipt.provider_ref, "rows": receipt.affected_rows}}))',
    ].join('\n'), { inputs: {}, operation: { reference: 'operation' } });
    expect(result.code).toBe(0);
    expect(JSON.parse(result.stdout)).toEqual({ outputs: { job_ref: 'billing:US:job_7', rows: 0 } });
    expect(result.stderr).toContain('runbook: receipt recorded for digest-write: billing:US:job_7, 0 affected rows');
    expect(confirm).toHaveBeenCalledExactlyOnceWith('send-id', 'billing:US:job_7');
    expect(JSON.parse(attempt.send.mock.calls[0]![5].toString()).query).toBe('UPDATE d.digest SET seen = TRUE WHERE group_key = @group_key');
  } finally { attempt.close(); }
});

test('repeating a confirmed receipt still succeeds after the renewal that confirmed it', async () => {
  const confirm = vi.fn(async () => {});
  const keyed = await keyedWriteFixture('{"ok":true,"channel":"C1","ts":"5"}', confirm);
  try {
    expect(JSON.parse((await keyed.python({ reference: 'operation' })).stdout)).toEqual({ ref: 'C1:5', rows: null, replayed: false });
    expect(keyed.attempt.renew({ ...keyed.attempt.claims, operation: { reference: 'operation', provider_ref: 'C1:5' } } as GrantClaims)).toBe(true);
    expect((await keyed.attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'C1:5' })).status).toBe(204);
    expect((await keyed.attempt.sdk('/v1/record_receipt', { exchange_id: 'send-id', provider_ref: 'C1:6' })).status).toBe(403);
    expect(confirm).toHaveBeenCalledTimes(1);
  } finally { await keyed.close(); }
});

test('egress failures tell a policy denial, DNS failure, unreachable upstream and oversized response apart', async () => {
  const unresolvable = async (name: string) => pinnedAddress(name, async () => { throw new Error('getaddrinfo ENOTFOUND'); });
  // The agent's proxy: a CONNECT to a host that does not resolve, and one the policy refuses.
  const dns = await fixture({ google: true, resolve: unresolvable });
  try {
    const answer = await dns.proxy('/projects/billing/queries/job_a');
    expect(answer).toMatch(/^HTTP\/1.1 502 Bad Gateway\r\n/);
    expect(answer).toContain('runbook-egress-error: dns_failure');
    expect(answer).toContain('the destination host name could not be resolved (dns_failure)');
  } finally { dns.close(); }
  const agent = await fixture({ google: true });
  try {
    const denied = await agent.proxy('/projects/billing/jobs', '{"group":"sales"}');
    expect(denied).toMatch(/^HTTP\/1.1 403 Forbidden\r\n/);
    expect(denied).toContain('runbook-egress-error: policy_denied');
  } finally { agent.close(); }

  // A function's SDK reply keeps the codes older SDKs read, with the specific reason beside them.
  const refused = Object.assign(new Error('connect ECONNREFUSED 8.8.8.8:443 test-api-key-value'), { code: 'ECONNREFUSED' });
  const unreachable = await fixture({ function: 'published', send: async () => { throw refused; } });
  try {
    const result = await unreachable.query();
    expect(result.status).toBe(502);
    const body = await result.text();
    expect(JSON.parse(body)).toEqual({ code: 'transport', reason: 'upstream_unreachable',
      message: 'Runbook egress failed: could not connect to the destination (connection refused or reset, or TLS failed)' });
    expect(body).not.toContain('test-api-key-value');
  } finally { unreachable.close(); }
  const large = await fixture({ function: 'published', send: async () => upstream('x'.repeat(1024 * 1024 + 1)) });
  try {
    const result = await large.query();
    expect(result.status).toBe(413);
    expect(await result.json()).toMatchObject({ code: 'limit_exceeded', reason: 'response_too_large' });
  } finally { large.close(); }
  const policy = await fixture({ function: 'published' });
  try {
    const result = await policy.query('{"group":"sales","query":"DELETE FROM t"}');
    expect(result.status).toBe(403);
    expect(await result.json()).toMatchObject({ code: 'policy_denied', reason: 'policy_denied' });
  } finally { policy.close(); }
});

test('a blocked host names the layer that blocked it and the setting to change', async () => {
  const status = (answer: string) => answer.split('\r\n')[0];
  for (const [layers, by, setting] of [
    [[undefined, 'write', 'write'], 'organization', "the runner policy's Default egress. An organization admin can change it on the runner Policy page"],
    [['write', undefined, undefined], 'agent', "the agent's egress allow-list. A project admin can change it in the agent's configuration"],
    [['write', 'write', undefined], 'step', "the step's agent.network. Change it in the runbook and publish again"],
  ] as const) {
    const attempt = await fixture({ google: true, layers: [...layers] });
    try {
      const answer = await attempt.proxy('/projects/billing/queries/job_a');
      expect(status(answer)).toBe(`HTTP/1.1 403 Blocked by the ${by}`);
      expect(answer).toContain('runbook-egress-error: policy_denied');
      expect(answer).toContain(`Runbook egress denied by the ${by}: this host isn't in ${setting} (policy_denied)`);
      // Fixed text: the host is the request's own, and other settings are nobody's business here.
      expect(answer).not.toContain(host);
      expect(attempt.send).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  }
  // A function's second layer is its runner group, and its third the connections it declares.
  for (const [layers, message] of [
    [[undefined, undefined, 'read'], "denied by the organization: this host isn't in the runner policy's Default egress"],
    [['read', undefined, 'read'], "denied by the runner group: this host isn't in the runner group's sandbox egress"],
    [['read', 'read', undefined], "denied by the connection: the step's connection doesn't allow this"],
  ] as const) {
    const attempt = await fixture({ function: 'published', layers: [...layers] });
    try {
      const result = await attempt.query();
      expect(result.status).toBe(403);
      expect(await result.json()).toEqual({ code: 'policy_denied', reason: 'policy_denied', message: expect.stringContaining(message) });
    } finally { attempt.close(); }
  }
});

test('a write to a host allowed only for reads names the layer that says so', async () => {
  for (const [layers, by] of [[['read', 'write', 'write'], 'organization'], [['write', 'read', 'read'], 'agent']] as const) {
    const attempt = await fixture({ google: true, effect: 'write', layers: [...layers] });
    try {
      const answer = await attempt.proxy('/projects/billing/queries', '{"group":"sales"}');
      expect(answer).toMatch(/^HTTP\/1.1 403 Forbidden\r\n/);
      expect(answer).toContain(`Runbook egress denied by the ${by}: `);
      expect(answer).toContain('allows only reads from this host');
      expect(attempt.send).not.toHaveBeenCalled();
    } finally { attempt.close(); }
  }
});

test('an upstream failure is a timeout only when the request deadline fired', async () => {
  const timedOut = AbortSignal.timeout(1);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(describeEgressFailure(upstreamFailure(new Error('aborted'), timedOut))).toMatchObject({
    reason: 'upstream_timeout', status: 504, code: 'transport' });
  const ended = new AbortController();
  ended.abort();
  expect(describeEgressFailure(upstreamFailure(new Error('aborted'), ended.signal))).toMatchObject({
    reason: 'access_ended', status: 403, code: 'policy_denied' });
  expect(describeEgressFailure(upstreamFailure(new Error('socket hang up'), new AbortController().signal))).toMatchObject({
    reason: 'upstream_unreachable', status: 502 });
  expect(describeEgressFailure(new SyntaxError('bad JSON'))).toMatchObject({ reason: 'policy_denied' });
  expect(describeEgressFailure(new Error('unexpected'))).toMatchObject({ reason: 'gateway_error', code: 'transport' });
});

test.each([32, 200])('connection limits admit exactly %i managed agent requests across renewals', async (requests) => {
  const charge = vi.fn(async () => {});
  const attempt = await fixture({ maxRequests: 200, charge,
    ...(requests === 200 && { connectionLimits: { requests, response_bytes: 33554432 } }) });
  const call = () => attempt.proxy('/projects/billing/queries', '{"group":"sales"}');
  try {
    for (let i = 0; i < requests; i++) {
      if (i === 10) expect(attempt.renew({ ...attempt.claims, exp: attempt.claims.exp + 1 })).toBe(true);
      expect(await call()).toMatch(/^HTTP\/1.1 200/);
    }
    const refused = await call();
    expect(refused).toMatch(/^HTTP\/1.1 413/);
    if (requests === 200) expect(refused).toContain('200 requests');
    expect(attempt.send).toHaveBeenCalledTimes(requests);
    expect(charge).toHaveBeenCalledTimes(requests === 200 ? 400 : 0);
  } finally { attempt.close(); }
});

test('connection limits charge raw response bytes only and leave function limits independent', async () => {
  const attempt = await fixture({ connectionLimits: { requests: 5, response_bytes: 3 },
    charge: async () => {}, send: async () => upstream('abc') });
  try {
    const call = () => attempt.proxy('/projects/billing/queries', '{"group":"sales"}');
    expect(await call()).toMatch(/^HTTP\/1.1 200/);
    expect(await call()).toContain('3 response bytes');
    expect(attempt.send).toHaveBeenCalledTimes(1);
  } finally { attempt.close(); }
  const fn = await fixture({ function: 'published', maxRequests: 200, functionLimits: { egress_requests: 40 } });
  try {
    for (let i = 0; i < 32; i++) expect((await fn.query()).status).toBe(200);
    expect((await fn.query()).status).toBe(403);
  } finally { fn.close(); }
});

test.each(['pagerduty_trigger', 'pagerduty_resolve', 'run_failed_page'])('maintained %s sends only approved Events fields and recovers receipts', async (name) => {
  const { pagerDutyConnection } = await import('@runbook/runner-shared/connection-presets');
  const config = pagerDutyConnection().config;
  const source = await readFile(new URL(`../../../../web/src/features/functions/templates/${name}.py`, import.meta.url), 'utf8');
  const key = name === 'run_failed_page' ? 'runbook:p:rb' : 'a'.repeat(255);
  const secret = 'private-routing-value';
  const deliveries: unknown[] = [];
  const receipts: string[] = [];
  const attempt = await fixture({ function: name === 'run_failed_page' ? 'invocation' : 'published',
    provider: 'pagerduty', providerBinding: config, bodyKey: secret, effect: 'write',
    fence: { begin: async () => 'exchange', confirm: async (_, ref) => { receipts.push(ref); } },
    send: async (_, destination, method, path, headers, bytes) => {
      deliveries.push([destination, method, path, headers.get('authorization'), JSON.parse(bytes.toString())]);
      return Object.assign(upstream(JSON.stringify({ status: 'success', dedup_key: key, ignored: 'provider error' })), { statusCode: 202 });
    } });
  const scratch = await mkdtemp(join(tmpdir(), 'rb-pd-'));
  const socket = join(scratch, 'sdk.sock');
  const relay = sdkRelay(() => attempt);
  await new Promise<void>((resolve) => relay.listen(socket, resolve));
  const link = 'https://example.org/x/exe';
  const details = [{ name: 'team', value: 'ops' }];
  const event = { type: 'execution.completed', status: 'failed', project: 'p', runbook_id: 'rb', execution_id: 'exe',
    failed_step_path: 'fallback', failed_step_title: 'x' + '界'.repeat(200), terminal_error_code: 'E'.repeat(600),
    runbook_slug: '界'.repeat(500), run_web_url: link, run_title: 'private', terminal_error_message: 'provider error', inputs: { private: true }, outputs: 'raw' };
  const inputs = name === 'run_failed_page' ? { event } : name === 'pagerduty_trigger' ?
    { key, summary: 'Health', source: 'monitor', severity: 'error', link, details } : { key };
  const invoke = (data: object, operation: object | null = { reference: 'test' }) => promisify(execFile)('python3', ['-B', '-c',
    'import io, os, sys\nsys.stdin = io.StringIO(os.environ["TEST_INPUT"])\n' + source], { env: {
      PATH: process.env.PATH, RUNBOOK_FUNCTION_SOCKET: socket, PYTHONPATH: fileURLToPath(new URL('../../../bin/function', import.meta.url)),
      TEST_INPUT: JSON.stringify({ inputs: data, operation }),
    } });
  try {
    expect(JSON.parse((await invoke(inputs, null)).stdout).outputs.action).toBe('skipped');
    if (name === 'run_failed_page') {
      for (const extra of [{ status: 'succeeded' }, { type: 'webhook.test' }])
        expect(JSON.parse((await invoke({ event: { ...event, ...extra } })).stdout).outputs.action).toBe('skipped');
    } else {
      await expect(invoke({ ...inputs, key: 'é'.repeat(128) })).rejects.toMatchObject({ stderr: expect.stringContaining('255') });
      if (name === 'pagerduty_trigger') await expect(invoke({ ...inputs, details: Array(9).fill(details[0]) })).rejects.toThrow();
    }
    expect(deliveries).toHaveLength(0);
    const result = await invoke(inputs);
    expect(result.stdout + result.stderr).not.toContain(secret);
    expect(receipts).toEqual([key]);
    expect((await invoke(inputs, { reference: 'test', provider_ref: key })).stdout).toBe(result.stdout);
    const payload = name === 'run_failed_page' ?
      { source: 'Runbook', severity: 'warning', summary: 'Runbook failed: ' + '界'.repeat(336),
        custom_details: { fields: [{ name: 'Runbook', value: 'rb' }, { name: 'Execution', value: 'exe' },
          { name: 'Failed step', value: 'x' + '界'.repeat(170) }, { name: 'Error code', value: 'E'.repeat(512) }] } } :
      { source: 'monitor', severity: 'error', summary: 'Health', custom_details: { fields: details } };
    expect(deliveries).toEqual([['events.pagerduty.com', 'POST', '/v2/enqueue', null, {
      routing_key: secret, dedup_key: key, ...(name === 'pagerduty_resolve' ? { event_action: 'resolve' } :
        { event_action: 'trigger', payload, links: [{ href: link }] }),
    }]]);
  } finally {
    relay.close();
    attempt.close();
    await rm(scratch, { recursive: true, force: true });
  }
});

test('an upstream error cannot supply connection limit text', () => {
  const failure = upstreamFailure(new HttpError(413, 'egress.connection_limit', 'private'), new AbortController().signal);
  expect(describeEgressFailure(failure).message).not.toContain('private');
});

const slackConfig = {
  hosts: ['slack.com'], header_name: 'authorization', header_format: 'Bearer {}',
  secret_source: { type: 'gcp-secret-manager', resource: 'projects/example/secrets/slack-bot', version: 'latest' },
  test: { method: 'GET', path: '/api/auth.test' },
  request_policy: { version: 2, max_requests: 1, routes: [
    { id: 'post', method: 'POST', effect: 'write', path: '/api/chat.postMessage',
      parameters: { channel: { type: 'string', max_length: 11, enum: ['C0EXAMPLE'] }, text: { type: 'string', max_length: 4000 } },
      body: { channel: { $parameter: 'channel' }, text: { $parameter: 'text' }, mrkdwn: true, unfurl_links: false, unfurl_media: false },
      receipt: { provider_ref: ['/channel', '/ts'], require: { '/ok': true } } },
  ] },
};

test('the pipeline-slack test is bound to the secret and to the reviewed proposal', () => {
  const binding = (config: object) => bindingHash('api-key', credentialBinding('api-key', config, 'all'));
  const review = (config: object) => reviewDigest({ id: 'proposal', kind: 'credential.change', target_id: credentialId,
    expires_at: new Date(1000), diff: { type: 'api-key', label: 'write', config } });
  for (const test of [{ method: 'HEAD', path: '/api/auth.test' }, { method: 'GET', path: '/api/other' }]) {
    const changed = { ...slackConfig, test };
    expect(binding(changed)).not.toEqual(binding(slackConfig));
    expect(review(changed)).not.toEqual(review(slackConfig));
  }
});

test.each([
  [200, { ok: true }],
  [401, { ok: false, error_class: 'unauthorized' }],
  [0, { ok: false, error_class: 'unreachable' }],
] as const)('pipeline-slack tests its reviewed read outside the write-only policy (%i)', async (status, expected) => {
  const binding = credentialBinding('api-key', slackConfig, 'all');
  const store = new MaterialStore();
  store.put({ release_id: 'probe', step_run_id: 'test:probe', credential_id: credentialId, delivery: 'proxy',
    binding, material: { fields: { key: 'fixture-token' } }, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const sent: Request[] = [];
  const route = testConnectionRoute(store, async (url, init) => {
    sent.push(new Request(url, init));
    if (!status) throw new Error('network failure');
    return new Response('private upstream body', { status });
  });
  try {
    const request = typeImpl('api-key').testRequest(binding, slackConfig);
    const result = await route.handle({ caller: 'vault', params: {}, body: { release_id: 'probe', request } });
    expect(classifyTest(result.body as GatewayTestResponse)).toEqual(expected);
    expect(sent).toHaveLength(1);
    expect(sent[0]).toMatchObject({ url: 'https://slack.com/api/auth.test', method: 'GET', body: null, redirect: 'error' });
    expect(Object.fromEntries(sent[0]!.headers)).toEqual({ authorization: 'Bearer fixture-token' });
  } finally { store.clear(); }
});

test('pipeline-slack refuses the test path in a real function request', async () => {
  const attempt = await fixture({ function: 'published', provider: 'slack', effect: 'write', connectionName: 'pipeline-slack',
    providerBinding: credentialBinding('api-key', slackConfig, 'all') });
  try {
    const result = await attempt.sdk('/v1/request', { connection: 'pipeline-slack', method: 'GET',
      url: 'https://slack.com/api/auth.test', headers: {}, body_base64: '' });
    expect(result.status).toBe(403);
    expect(attempt.send).not.toHaveBeenCalled();
  } finally { attempt.close(); }
});

test('a managed probe accepts only its exact, bodyless read with no caller headers', async () => {
  const store = new MaterialStore();
  const send = vi.fn(async () => new Response());
  const binding = credentialBinding('api-key', { ...slackConfig, hosts: ['slack.com', 'z.example'],
    test: { method: 'HEAD', path: '/check?fixed=1' } }, 'all');
  store.put({ release_id: 'probe', step_run_id: 'test:probe', credential_id: credentialId, delivery: 'proxy',
    binding, material: { fields: { key: 'fixture-token' } }, expires_at: new Date(Date.now() + 60_000).toISOString() });
  const probe = (overrides: object) => testConnectionRoute(store, send).handle({ caller: 'vault', params: {},
    body: { release_id: 'probe', request: { method: 'HEAD', url: 'https://slack.com/check?fixed=1', ...overrides } } });
  try {
    for (const change of [{ method: 'GET' }, { method: 'POST' }, { body: 'payload' }, { headers: { accept: 'other' } },
      { url: 'https://z.example/check?fixed=1' }, { url: 'https://slack.com/check?fixed=2' }, { url: 'https://slack.com/api/chat.postMessage' }]) {
      await probe(change);
    }
    expect(send).not.toHaveBeenCalled();
    await probe({});
    expect(send).toHaveBeenCalledTimes(1);
  } finally { store.clear(); }
});
