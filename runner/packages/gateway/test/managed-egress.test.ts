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

async function fixture(options: { function?: 'published' | 'draft_test'; effect?: Label; label?: Label;
  fence?: ReceiptFence; send?: Parameters<typeof sandboxListener>[0]['send']; generation?: number; google?: boolean } = {}) {
  const { effect = 'read', label = effect, function: purpose, google = false, generation = 1 } = options;
  const binding = {
    hosts: [host], header_name: 'authorization', header_format: 'Bearer {}', ...(google && { type: 'google-identity' }),
    request_policy: { version: 1, max_requests: 4, routes: [
      { id: 'query', method: 'POST', path: '/projects/billing/queries', effect,
        parameters: { group: { type: 'string', max_length: 30 } },
        body: { query: 'SELECT count(*) WHERE group_key = @group', group: { $parameter: 'group' }, maximumBytesBilled: '1024' },
        ceilings: { '/maximumBytesBilled': '1024' }, remember: { job: '/jobReference/jobId' } },
      { id: 'poll', method: 'GET', path: '/projects/billing/queries/{job}', effect: 'read',
        parameters: { job: { type: 'string', max_length: 32 } }, require_observed: ['job'] },
    ] },
  };
  const type = google ? 'google-identity' : 'api-key';
  const fingerprint = bindingHash(type, binding).toString('hex');
  const expires = Date.now() + 30_000;
  const claims = {
    kind: 'capability', runner_id: 'r', group_id: 'g', project_id: 'project', sub: 'step', claim_id: 'claim',
    generation, exp: Math.floor(expires / 1000), step_deadline_ms: expires, destructive: label === 'destructive', connections: [credentialId],
    network: [host],
    ...(purpose === 'published' && effect !== 'read' && { operation: { reference: 'operation' } }),
    ...(purpose && { function: { protocol_version: 1, purpose: { kind: purpose }, project_id: 'project',
      claim_id: 'claim', generation, deadline_ms: expires, execution: { group_id: 'g', connections: {
        query: { connection_id: credentialId, fingerprint, privilege: label, permits_mutation: effect !== 'read' },
      } } } }),
  } as unknown as GrantClaims;
  const store = new MaterialStore();
  store.put({
    release_id: 'release', step_run_id: claims.sub, runner_id: claims.runner_id, claim_id: claims.claim_id,
    generation: claims.generation, credential_id: credentialId, expires_at: new Date(expires).toISOString(),
    delivery: 'proxy', credential_type: type, binding, material: { fields: google ? {} : { key: 'test-api-key-value' } },
  });
  const send = vi.fn(options.send ?? (async () => upstream('{"jobReference":{"jobId":"job_a"}}')));
  const mint = vi.fn(async () => ({ token: auth, expiresAt: expires }));
  const rules = { [host]: effect === 'read' ? 'read' : 'write' } as const;
  const layers = [rules, rules, rules];
  const listener = await sandboxListener({
    claims, store, layers, policy: async () => ({
      credentialLabels: { [credentialId]: label }, bindingHashes: { [credentialId]: fingerprint },
      destructive: claims.destructive, layers,
    }),
    receiptFence: options.fence, live: async () => {}, googleToken: mint,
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
  return { sdk, query, proxy, send, mint, store, close: () => { listener.close(); store.clear(); } };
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
