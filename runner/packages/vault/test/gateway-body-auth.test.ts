import { expect, test, vi } from 'vitest';
import type { MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { GatewayClient } from '../src/gateway.ts';
import { ReleaseService } from '../src/releases.ts';

test('a failed gateway probe cannot withdraw body-auth bindings', async () => {
  const fetcher = vi.fn<typeof fetch>()
    .mockRejectedValueOnce(new Error('unreachable'))
    .mockResolvedValueOnce(new Response(null, { status: 503 }))
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  const gateway = new GatewayClient({ baseUrl: 'https://gateway.example', token: 'test-token', fetch: fetcher });
  const service = new ReleaseService({ gateway } as ConstructorParameters<typeof ReleaseService>[0]);
  await expect(service.bodyAuthAvailable()).rejects.toMatchObject({ code: 'release.gateway_unavailable' });
  await expect(service.bodyAuthAvailable()).rejects.toMatchObject({ code: 'release.gateway_unavailable' });
  await expect(service.bodyAuthAvailable()).resolves.toBe(false);
  await expect(service.bodyAuthAvailable()).resolves.toBe(false);
});

const material = {
  release_id: 'release', step_run_id: 'inv_1', claim_id: 'claim', generation: 1, runner_id: 'runner',
  credential_id: 'credential', delivery: 'proxy', credential_type: 'api-key',
  binding: { auth_placement: { kind: 'json_body' } },
  material: { fields: { key: 'body-auth-test-key' } }, expires_at: new Date(10_000).toISOString(),
} satisfies MaterialPush;

test('body releases never post material to a gateway without the explicit probe', async () => {
  const fetcher = vi.fn<typeof fetch>().mockResolvedValue(new Response(null, { status: 204 }));
  const client = new GatewayClient({ baseUrl: 'https://gateway.example', token: 'test-token', fetch: fetcher });
  await expect(client.push(material)).rejects.toMatchObject({ code: 'release.gateway_unsupported' });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(fetcher.mock.calls[0]?.[1]?.body).toBeNull();
});

test('body releases use a versioned route and header releases retain the legacy route', async () => {
  const fetcher = vi.fn<typeof fetch>().mockImplementation(async () => new Response(null, { status: 204, headers: {
    'runbook-gateway-epoch': 'epoch', 'runbook-gateway-auth-placement': 'json-body-v1',
  } }));
  const client = new GatewayClient({ baseUrl: 'https://gateway.example', token: 'test-token', fetch: fetcher });
  await expect(client.push(material)).resolves.toBe('epoch');
  await expect(client.push({ ...material, binding: {} })).resolves.toBe('epoch');
  expect(fetcher.mock.calls.map(([url]) => url)).toEqual([
    'https://gateway.example/internal/material/epoch',
    'https://gateway.example/internal/material/json-body-v1',
    'https://gateway.example/internal/material',
  ]);
});
