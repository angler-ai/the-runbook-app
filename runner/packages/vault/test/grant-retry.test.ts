import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { expect, it, vi } from 'vitest';
import { CoreGrants } from '../src/core.ts';

it('retries grant server errors only within the live lease and respects a moved claim', async () => {
  const request = { kind: 'credential' as const, claim_id: 'c', generation: 1, runner_id: 'r' };
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(Response.json({ code: 'grant.claim_moved' }, { status: 409 }))
    .mockResolvedValueOnce(new Response(null, { status: 502 }));
  const core = new CoreGrants({ baseUrl: 'https://core', releaseToken: 'release', fetch }, () => new Date(0));
  await expect(core.grant('sr_1', request, {}, 5000)).rejects.toMatchObject({ code: 'grant.claim_moved' });
  expect(fetch).toHaveBeenCalledTimes(2);
  await expect(core.grant('sr_1', request, {}, 1)).rejects.toMatchObject({ code: 'core.unavailable' });
  expect(fetch).toHaveBeenCalledTimes(3);
});

it('verifies the grant returned after a transient release conflict', async () => {
  const server = await new FakeCore().start();
  try {
    const { claim_id, runner_id, generation, deadline } = server.lease('sr_1', { credentials: ['cred'] });
    const request = { kind: 'credential' as const, claim_id, generation, runner_id, credential_id: 'cred',
      credential_version: 1, delivery: 'proxy' as const };
    const fetcher = vi.fn<typeof fetch>(fetch)
      .mockResolvedValueOnce(Response.json({ code: 'grant.release_conflict' }, { status: 503 }));
    const core = new CoreGrants({ baseUrl: server.url, releaseToken: server.releaseToken, fetch: fetcher }, () => new Date());
    const { claims } = await core.grant('sr_1', request, request, deadline * 1000);
    expect(claims).toMatchObject({ sub: 'sr_1', ...request });
    expect(fetcher.mock.calls[0]?.[1]?.body).toEqual(fetcher.mock.calls[1]?.[1]?.body);
  } finally {
    await server.close();
  }
});
