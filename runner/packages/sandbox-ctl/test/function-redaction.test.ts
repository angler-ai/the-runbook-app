import { expect, it, vi } from 'vitest';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { Config } from '@runbook/runner-shared/config';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { SandboxListenerResponse } from '@runbook/runner-shared/contracts/internal';
import { loadRedaction, RELEASED_MARKER } from '@runbook/runner-shared/redact';
import { sandboxRoute } from '../../gateway/src/egress/route.ts';
import { MaterialStore } from '../../gateway/src/material.ts';
import { stepRedactionRoute } from '../../gateway/src/redact-route.ts';
import { continuesOperation, liveGrant, reapSandboxes, refreshedGrant } from '../src/reaper.ts';
import { confirmsKeyedWrite, gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import { sandboxService } from '../src/server.ts';

const runtime = { profile: 'python@3.12', release: '3.12.16', interpreter_path: '/usr/local/bin/python3' } as const;
const config: Config = { role: 'sandbox-ctl', listen: { host: '127.0.0.1', port: 0 }, inboundTokens: {}, outboundTokens: {},
  urls: { vault: 'http://vault', gateway: 'http://gateway', api: 'http://api' } };

it.each(['reaper', 'heartbeat'])('keeps a confirmed write registered for output redaction across a %s tick', async (tick) => {
  const deadline = Date.now() + 60_000;
  const claims = {
    kind: 'capability', sub: 'step', runner_id: 'runner', group_id: 'group', project_id: 'project', claim_id: 'claim',
    generation: 1, exp: Math.floor(deadline / 1000), step_deadline_ms: deadline, operation: { reference: 'operation' },
    function: { protocol_version: 1, project_id: 'project', claim_id: 'claim', generation: 1, deadline_ms: deadline,
      purpose: { kind: 'published', version_id: 'version' }, code_digest: 'a'.repeat(64),
      execution: { group_id: 'group', connections: { bot: { connection_id: 'bot', privilege: 'write',
        fingerprint: 'b'.repeat(64), permits_mutation: true } } } },
  } as unknown as GrantClaims;
  const confirmed = { ...claims, operation: { reference: 'operation', provider_ref: 'message-id' } };
  const verifier = { verifyCapability: async (token: string) => token === 'confirmed' ? confirmed : claims };
  const id = sandboxIdForClaim(claims);
  const store = new MaterialStore();
  const secret = 'synthetic released value';
  store.put({ release_id: 'release', step_run_id: claims.sub, claim_id: claims.claim_id, generation: 1,
    runner_id: claims.runner_id, credential_id: 'bot', delivery: 'proxy', binding: {}, material: { fields: { value: secret } },
    expires_at: new Date(claims.exp * 1000).toISOString() });
  const gateway = sandboxRoute(config, verifier, store, '127.0.0.1');
  const redact = stepRedactionRoute(verifier, store, await loadRedaction(), undefined, Date.now, gateway.hasSandbox);
  const backend = { destroy: vi.fn(async () => {}), runFunction: async () => ({
    exit_code: 0, stdout: `{"outputs":{"result":${JSON.stringify(secret)},"id":1234567890123456789}}`, stderr: secret,
  }) };
  const service = sandboxService(backend as unknown as Parameters<typeof sandboxService>[0], config, verifier);
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    if (url === 'http://vault/internal/capability') return Response.json({ capability: 'confirmed' });
    if (url === 'http://api/internal/egress/policy') return Response.json({ layers: [{}, {}, {}], destructive: false, credentialLabels: {} });
    if (url.startsWith('http://gateway/')) {
      const route = gateway.routes.find((r) => r.method === init.method && r.path.replace('{sandbox_id}', id) === new URL(url).pathname)!;
      const reply = await route.handle({ caller: 'sandbox-ctl', params: { sandbox_id: id }, body: JSON.parse(String(init.body)) });
      return new Response(JSON.stringify(reply.body), { status: reply.status ?? 200 });
    }
    return new Response(null, { status: 204 });
  });
  const call = (path: string, capability: string) => {
    const route = service.routes.find((r) => r.path === '/internal/sandboxes/{id}' + path)!;
    return route.handle({ caller: 'worker', params: { id }, body: {}, request: { method: route.method, headers: { 'x-runbook-capability': capability } } });
  };
  const clean = (value: unknown, runnerId = 'runner') => redact.handle({ caller: 'worker', runnerId, params: {},
    body: { capability: tick === 'heartbeat' ? 'confirmed' : 'original', step_run_id: 'step', role: 'tool', value } });
  try {
    const created = await gateway.routes[0]!.handle({ caller: 'sandbox-ctl', params: {}, body: { capability: 'original', sandbox_id: id } });
    const entry = { sandbox: { id, network: { id }, containerId: 'pod', listener: created.body as SandboxListenerResponse },
      claims, capability: 'original', started: 0, timer: setTimeout(() => {}, 60_000).unref(),
      meter: { timeoutMs: 60_000, settle: async () => {}, release: async () => {} },
      function: { runtime, stdin: '{}', deadline, signal: AbortSignal.timeout(60_000) } };
    service.live.set(id, entry);
    const { body } = await call('/function', 'original');
    const { stdout, stderr } = body as { stdout: string; stderr: string };
    // Redacting the listener secret rewrites stdout without rounding 64-bit integers.
    expect(stdout).toContain('"id":1234567890123456789}');
    if (tick === 'heartbeat') await call('/renew', 'confirmed');
    await reapSandboxes(service.live.values(), liveGrant(config, verifier), service.destroy);
    await expect(clean(stderr)).resolves.toEqual({ body: { value: RELEASED_MARKER } });
    await expect(clean(JSON.parse(stdout).outputs)).resolves.toEqual({ body: { value: { result: RELEASED_MARKER, id: expect.any(Number) } } });
    await expect(clean(secret, 'other')).rejects.toMatchObject({ status: 403 });
    expect(backend.destroy).not.toHaveBeenCalled();
    await call('', 'confirmed');
    expect(backend.destroy).toHaveBeenCalledOnce();
    expect(store.size).toBe(0);
    await expect(clean(secret)).rejects.toMatchObject({ status: 403 });
    // Provisioning must still use the exact operation that was supplied on stdin.
    expect(await refreshedGrant(config, verifier, claims)).toBeUndefined();
  } finally {
    for (const entry of service.live.values()) clearTimeout(entry.timer);
    gateway.close();
    store.clear();
    vi.unstubAllGlobals();
  }
});

it('continues an operation only when its keyed write is confirmed', () => {
  const op = { reference: 'operation' };
  expect(continuesOperation(op, { reference: 'operation' })).toBe(true);
  expect(continuesOperation(undefined, undefined)).toBe(true);
  expect(continuesOperation(op, { reference: 'operation', provider_ref: 'message-id' })).toBe(true);
  // A different operation, a changed or removed receipt, or a new operation is not a continuation.
  expect(continuesOperation(op, { reference: 'other', provider_ref: 'message-id' })).toBe(false);
  expect(continuesOperation({ reference: 'operation', provider_ref: 'a' }, { reference: 'operation', provider_ref: 'b' })).toBe(false);
  expect(continuesOperation({ reference: 'operation', provider_ref: 'a' }, op)).toBe(false);
  expect(continuesOperation(undefined, { reference: 'operation', provider_ref: 'message-id' })).toBe(false);
  expect(continuesOperation(op, undefined)).toBe(false);
  expect(continuesOperation(op, { reference: 'operation', provider_ref: 'id', extra: 1 } as never)).toBe(false);
});

it('lets a gateway renewal confirm a keyed write only as a read-only narrowing', () => {
  const base = { project_id: 'p', group_id: 'g', reach: 'write' as const };
  const keyed = gatewayClaim({ ...base, operation: { reference: 'operation' } } as never);
  const confirmed = gatewayClaim({ ...base, operation: { reference: 'operation', provider_ref: 'id' } } as never);
  expect(keyed.readOnly).toBe(false);
  expect(confirmed.readOnly).toBe(true);
  expect(confirmsKeyedWrite(keyed, confirmed)).toBe(true);
  expect(confirmsKeyedWrite(confirmed, keyed)).toBe(false);
  expect(confirmsKeyedWrite(keyed, gatewayClaim({ ...base, operation: { reference: 'other', provider_ref: 'id' } } as never))).toBe(false);
  expect(confirmsKeyedWrite(gatewayClaim(base as never), confirmed)).toBe(false);
});

it('reports that it redacted a credential pattern from a function\'s stdout', async () => {
  const deadline = Date.now() + 60_000;
  const claims = {
    kind: 'capability', sub: 'step', runner_id: 'runner', group_id: 'group', project_id: 'project', claim_id: 'claim',
    generation: 1, exp: Math.floor(deadline / 1000), step_deadline_ms: deadline,
    function: { protocol_version: 1, project_id: 'project', claim_id: 'claim', generation: 1, deadline_ms: deadline,
      purpose: { kind: 'published', version_id: 'version' }, code_digest: 'a'.repeat(64), execution: { group_id: 'group', connections: {} } },
  } as unknown as GrantClaims;
  const id = sandboxIdForClaim(claims);
  let stdout = '';
  const backend = { destroy: vi.fn(async () => {}), runFunction: async () => ({ exit_code: 0, stdout, stderr: '' }) };
  const service = sandboxService(backend as unknown as Parameters<typeof sandboxService>[0], config, { verifyCapability: async () => claims });
  const run = async (output: string) => {
    stdout = output;
    service.live.set(id, { sandbox: { id, network: { id }, containerId: 'pod',
      listener: { proxy_url: 'http://10.0.0.1:20000/', listener_secret: 'transport-secret-fixture', ca_pem: '' } },
    claims, capability: 'grant', started: 0, timer: setTimeout(() => {}, 60_000).unref(),
    meter: { timeoutMs: 60_000, settle: async () => {}, release: async () => {} },
    function: { runtime, stdin: '{}', deadline, signal: AbortSignal.timeout(60_000) } });
    const route = service.routes.find((r) => r.path === '/internal/sandboxes/{id}/function')!;
    const { body } = await route.handle({ caller: 'worker', params: { id }, body: {},
      request: { method: route.method, headers: { 'x-runbook-capability': 'grant' } } });
    return body as { stdout: string; stdout_redacted?: boolean };
  };
  try {
    const token = 'ghp_' + 'FAKEfakeFAKEfakeFAKEfakeFAKEfake1234';
    const redacted = await run(`{"outputs":{"token":${JSON.stringify(token)},"id":1234567890123456789}}`);
    expect(redacted.stdout_redacted).toBe(true);
    expect(redacted.stdout).not.toContain(token);
    expect(redacted.stdout).toContain('"id":1234567890123456789}');
    const clean = await run('{"outputs":{"count":2,"id":1234567890123456789}}');
    expect(clean).not.toHaveProperty('stdout_redacted');
    expect(clean.stdout).toBe('{"outputs":{"count":2,"id":1234567890123456789}}');
  } finally {
    for (const entry of service.live.values()) clearTimeout(entry.timer);
  }
});
