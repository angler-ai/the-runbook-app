import { expect, it, vi } from 'vitest';
import type { Config } from '@runbook/runner-shared/config';
import { functionEnvironmentLive, gatewayListenerAlive, reapSandboxes } from '../src/reaper.ts';
import { computeClient } from '../src/meter.ts';
import type { RunningSandbox } from '../src/server.ts';

it('reaper_destroys_sandbox_without_grant', async () => {
  const moved = { claims: { exp: 20 }, sandbox: { id: 'moved' } } as RunningSandbox;
  const running = { claims: { exp: 20 }, sandbox: { id: 'live' } } as RunningSandbox;
  const expired = { claims: { exp: 10 }, sandbox: { id: 'expired' } } as RunningSandbox;
  const verify = vi.fn(async (entry: RunningSandbox) => entry === running);
  const destroy = vi.fn(async () => undefined);
  await reapSandboxes([moved, running, expired], verify, destroy, 10_000);
  expect(verify.mock.calls).toEqual([[moved], [running]]);
  expect(destroy.mock.calls).toEqual(expect.arrayContaining([[moved], [expired]]));
  expect(destroy).toHaveBeenCalledTimes(2);
});

it('preserves a still-signed lease when the vault check is transiently unavailable', async () => {
  const running = { claims: { exp: 20 }, sandbox: { id: 'live' } } as RunningSandbox;
  const verify = vi.fn(async () => { throw new Error('vault temporarily unavailable'); });
  const destroy = vi.fn(async () => undefined);
  await reapSandboxes([running], verify, destroy, 19_000);
  expect(destroy).not.toHaveBeenCalled();
  await reapSandboxes([running], verify, destroy, 20_000);
  expect(destroy).toHaveBeenCalledExactlyOnceWith(running);
});

it('reaps a still-leased sandbox when its restarted gateway has no listener', async () => {
  const running = { capability: 'current-capability', claims: { exp: 20 }, sandbox: { id: 'rb-sandbox' } } as RunningSandbox;
  const config = { urls: { gateway: 'http://gateway' }, outboundTokens: { gateway: 'controller-token' } } as Config;
  const destroy = vi.fn(async () => undefined);
  const fetcher = vi.fn<typeof fetch>().mockRejectedValueOnce(new Error('restart')).mockResolvedValueOnce(new Response(null, { status: 410 }));
  const verify = (entry: RunningSandbox) => gatewayListenerAlive(config, entry, fetcher);
  await reapSandboxes([running], verify, destroy, 10_000);
  expect(destroy).not.toHaveBeenCalled();
  await reapSandboxes([running], verify, destroy, 15_000);
  expect(destroy).toHaveBeenCalledExactlyOnceWith(running);
  expect(fetcher).toHaveBeenLastCalledWith('http://gateway/internal/sandboxes/rb-sandbox/check',
    expect.objectContaining({ method: 'POST', body: JSON.stringify({ capability: running.capability }) }));
});

it('keeps a leased function sandbox through a runner API outage and stops it only on retirement', async () => {
  const running = { capability: 'current-capability', function: {}, claims: { exp: 20 }, sandbox: { id: 'rb-fn' } } as RunningSandbox;
  const config = { urls: { api: 'http://api' }, outboundTokens: { api: 'controller-token' } } as Config;
  const compute = computeClient(config);
  const destroy = vi.fn(async () => undefined);
  const verify = (entry: RunningSandbox) => functionEnvironmentLive(() => compute.functionEnvironment(entry.capability));
  const replies = [
    () => new Response(null, { status: 503 }),
    () => { throw new TypeError('fetch failed'); },
    () => Response.json({ image: 'example.com/python@sha256:' + 'a'.repeat(64) }),
    () => new Response(null, { status: 403 }),
  ];
  vi.stubGlobal('fetch', vi.fn(async () => replies.shift()!()));
  try {
    for (let pass = 0; pass < 3; pass++) await reapSandboxes([running], verify, destroy, 10_000);
    expect(destroy).not.toHaveBeenCalled();
    await reapSandboxes([running], verify, destroy, 10_000);
    expect(destroy).toHaveBeenCalledExactlyOnceWith(running);
  } finally {
    vi.unstubAllGlobals();
  }
});

it('stops a Docker function sandbox only when its approved image is definitely gone', async () => {
  const environment = async () => ({ image: 'example.com/python@sha256:' + 'a'.repeat(64) });
  const failing = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };
  await expect(functionEnvironmentLive(environment, failing('sandbox.unavailable'))).rejects.toThrow();
  await expect(functionEnvironmentLive(environment, failing('sandbox.image_missing'))).resolves.toBe(false);
  await expect(functionEnvironmentLive(environment, async () => 'sha256:local')).resolves.toBe(true);
});
