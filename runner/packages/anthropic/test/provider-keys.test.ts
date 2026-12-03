// The coordinator's Claude API key (vault `POST /internal/anthropic/provider-key`):
// held at most five minutes per provider, read again at once after a 401
// (a refresh), and never cached when the lookup fails.
import { expect, it } from 'vitest';
import { PROVIDER_KEY_TTL_MS, providerPlatforms } from '@runbook/runner-anthropic/provider-keys';
import type { InternalRequest } from '@runbook/runner-anthropic/types';

function vault(keys: string[]) {
  const asked: unknown[] = [];
  let next = 0;
  const request = (async (process: string, route: string, options?: { body?: unknown }) => {
    asked.push({ process, route, body: options?.body });
    const key = keys[next++];
    if (!key) throw Object.assign(new Error('vault unavailable'), { status: 503 });
    return { api_key: key, endpoint: 'https://claude.example' };
  }) as InternalRequest;
  return { request, asked };
}

it('provider_keys_are_held_for_the_ttl_and_refreshed_on_request', async () => {
  let now = 1_000_000;
  const { request, asked } = vault(['key-1', 'key-2', 'key-3']);
  const platforms = providerPlatforms(request, { now: () => now });
  const first = await platforms({ id: 'prov_1', type: 'anthropic-api' });
  expect(await platforms({ id: 'prov_1' })).toBe(first);
  expect(asked).toEqual([{ process: 'vault', route: '/internal/anthropic/provider-key', body: { provider_id: 'prov_1' } }]);
  // A refresh right after a lookup shares it (concurrent 401s); a later one reads the key again.
  expect(await platforms({ id: 'prov_1' }, { refresh: true })).toBe(first);
  now += 5_000;
  const refreshed = await platforms({ id: 'prov_1' }, { refresh: true });
  expect(refreshed).not.toBe(first);
  expect(asked).toHaveLength(2);
  // Past the TTL the key is read again without being asked.
  now += PROVIDER_KEY_TTL_MS + 1;
  expect(await platforms({ id: 'prov_1' })).not.toBe(refreshed);
  expect(asked).toHaveLength(3);
});

it('provider_key_failures_are_not_cached_and_google_cloud_skips_the_vault', async () => {
  const { request, asked } = vault([]);
  const platforms = providerPlatforms(request);
  await expect(platforms({ id: 'prov_1' })).rejects.toMatchObject({ status: 503 });
  await expect(platforms({ id: 'prov_1' })).rejects.toMatchObject({ status: 503 });
  expect(asked).toHaveLength(2);
  // A Google Cloud provider has no key: the vault is never asked.
  const google = await platforms({ id: 'prov_g', type: 'anthropic-google-cloud', project_id: 'p', workspace_id: 'wrkspc_1' },
    { refresh: true });
  expect(google.kind).toBe('google-cloud');
  expect(asked).toHaveLength(2);
});
