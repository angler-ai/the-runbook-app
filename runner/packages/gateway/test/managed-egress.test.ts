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
import { bindingHash } from '@runbook/runner-shared/binding';
import type { GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import { MaterialStore } from '../src/material.ts';
import { sandboxListener } from '../src/egress/listener.ts';
import type { ReceiptFence } from '../src/egress/receipts.ts';

const host = 'bigquery.googleapis.com';
const credentialId = 'managed-credential';
const auth = 'test-google-access-value';

function upstream(body: string, headers: Record<string, string> = {}) {
  return Object.assign(Readable.from([Buffer.from(body)]), { statusCode: 200, headers }) as unknown as IncomingMessage;
}

async function fixture(options: { function?: 'published' | 'draft_test' | 'invocation'; effect?: Label; label?: Label;
  provider?: 'pagerduty' | 'slack'; providerBinding?: Record<string, unknown>; controlPlaneHosts?: ReadonlySet<string>; fence?: ReceiptFence; send?: Parameters<typeof sandboxListener>[0]['send']; generation?: number; google?: boolean; groupMaxLength?: number; bodyAuth?: boolean; bodyKey?: string; sourceRead?: Parameters<typeof sandboxListener>[0]['sourceRead'] } = {}) {
  const { effect = 'read', label = effect, function: purpose, google = false, generation = 1 } = options;
  const headerBinding = {
    hosts: [host], header_name: 'authorization', header_format: 'Bearer {}', ...(google && { type: 'google-identity' }),
    request_policy: { version: 1, max_requests: 4, routes: [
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
  const connection = provider === 'pagerduty' ? 'pagerduty-events' : provider === 'slack' ? 'slack-run-alerts' : 'query';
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
  const layers = [rules, rules, rules];
  const listener = await sandboxListener({
    claims, store, layers, policy: async () => ({
      credentialLabels: { [credentialId]: label }, bindingHashes: { [credentialId]: fingerprint },
      destructive: claims.destructive, layers,
    }),
    receiptFence: options.fence, live: async () => {}, googleToken: mint, sourceRead: options.sourceRead, controlPlaneHosts: options.controlPlaneHosts,
    listenHost: '127.0.0.1', publicHost: '127.0.0.1', resolve: async () => ({ address: '8.8.8.8', family: 4 }), send,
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
