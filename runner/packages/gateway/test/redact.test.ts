import { loadRedaction } from '@runbook/runner-shared/redact';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { expect, it, vi } from 'vitest';
import { stepRedactionRoute } from '../src/redact-route.ts';
import { MaterialStore } from '../src/material.ts';

it('only accepts bounded transcript chunks for the authenticated worker’s live claim', async () => {
  const now = Date.now();
  const claims = { kind: 'capability', exp: Math.ceil(now / 1000) + 500,
    sub: 'step', runner_id: 'mine', claim_id: 'claim', generation: 1 } as GrantClaims;
  const store = new MaterialStore(() => now);
  try {
    const route = stepRedactionRoute({ verifyCapability: async () => claims }, store,
      await loadRedaction(), undefined, () => now);
    const chunk = { capability: 'capability', step_run_id: 'step', role: 'input', value: 'task' };
    const send = (body: unknown, runnerId = 'mine') => route.handle({ caller: 'worker', params: {}, body, runnerId });
    await expect(send(chunk, 'other')).rejects.toMatchObject({ status: 403 });
    await expect(send({ ...chunk, step_run_id: 'other' })).rejects.toMatchObject({ status: 403 });
    await expect(send({ ...chunk, role: 'guess' })).rejects.toMatchObject({ status: 422 });
    await expect(send(chunk)).resolves.toEqual({ body: { value: 'task' } });
    await expect(send(chunk)).rejects.toMatchObject({ status: 429 });
    const tool = { ...chunk, role: 'tool', value: { tool: 'read', result: 'result' } };
    for (let i = 0; i < 119; i++) await send(tool);
    await expect(send(tool)).rejects.toMatchObject({ status: 429 });
    store.endClaim(claims);
    await expect(send(tool)).rejects.toMatchObject({ status: 403 });
  } finally {
    store.clear();
  }
});

it('fences pre-sandbox transcripts by gateway, model release, worker, generation and claim lifetime', async () => {
  const { sandboxRoute } = await import('../src/egress/route.ts');
  const claims = { kind: 'capability', exp: Math.floor(Date.now() / 1000) + 300, sub: 'step',
    runner_id: 'runner', claim_id: 'held', generation: 1 } as GrantClaims;
  const store = new MaterialStore();
  const verifier = { verifyCapability: async () => claims };
  const gateway = sandboxRoute({ role: 'gateway', listen: { host: '127.0.0.1', port: 0 },
    urls: { api: 'https://api.example' }, inboundTokens: {}, outboundTokens: {} }, verifier, store, '127.0.0.1');
  const route = stepRedactionRoute(verifier, store, { stream: () => { throw new Error(); },
    redact: (text, secrets) => secrets?.includes(text) ? 'masked' : text }, undefined, Date.now, gateway.hasSandbox);
  const prepare = (runnerId = 'runner') => gateway.routes.find((r) => r.path === '/internal/claims/prepare')!.handle({
    caller: 'worker', params: {}, runnerId, body: { capability: 'capability', releases: ['model'] },
  });
  const send = (session?: string) => route.handle({ caller: 'worker', params: {}, runnerId: 'runner',
    body: { capability: 'capability', step_run_id: 'step', role: 'tool', value: 'fixture', session } });
  vi.stubGlobal('fetch', async () => Response.json({ layers: [{}, {}, {}], destructive: false, credentialLabels: {} }));
  try {
    await expect(prepare()).rejects.toMatchObject({ status: 403 });
    store.put({ release_id: 'model', step_run_id: 'step', claim_id: 'held', generation: 1,
      runner_id: 'runner', credential_id: 'key', delivery: 'model', binding: {}, material: { fields: { key: 'fixture' } },
      expires_at: new Date(claims.exp * 1000).toISOString() });
    await expect(prepare('other')).rejects.toMatchObject({ status: 403 });
    const { session } = (await prepare()).body as { session: string };
    await expect(send()).rejects.toMatchObject({ status: 403 });
    await expect(send('wrong')).rejects.toMatchObject({ status: 403 });
    await expect(send(session)).resolves.toEqual({ body: { value: 'masked' } });
    claims.generation++;
    await expect(send(session)).rejects.toMatchObject({ status: 403 });
    claims.generation--;
    store.endClaim(claims);
    await expect(send(session)).rejects.toMatchObject({ status: 403 });
  } finally { vi.unstubAllGlobals(); gateway.close(); store.clear(); }
});
