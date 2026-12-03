// The default Anthropic workspace is never used (owner's rule, 2026-12-03), by
// the vault process too: its Managed Agents vault client names the provider's
// workspace on every request and, before its first write for a provider key,
// confirms the key belongs to it. A missing or default workspace, or a key
// from another workspace, is refused before anything reaches a vault.
import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { anthropicVaults } from '../src/anthropic-vault-client.ts';

const KEY = 'vault-workspace-test-key-0001';
const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function fake() {
  const ma = new FakeManagedAgents();
  fakes.push(ma);
  return { ma, endpoint: await ma.start() };
}

const vaultWrites = (ma: FakeManagedAgents) => ma.requests.filter((r) => r.path.startsWith('/v1/vaults'));

it('vault_writes_refuse_default_or_mismatched_workspace', async () => {
  const { ma, endpoint } = await fake();
  // No workspace, or the default one: refused before any call.
  for (const workspaceId of [undefined, null, '', 'default', 'Default']) {
    await expect(anthropicVaults({ kind: 'api-key', apiKey: KEY, endpoint, workspaceId }).createVault('runbook-p-default', {}),
      String(workspaceId)).rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
  }
  await expect(anthropicVaults({ kind: 'google', project: 'gcp-proj', workspaceId: 'default' }).createVault('x', {}))
    .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
  expect(ma.requests).toEqual([]);

  // A key from another workspace: refused after the free check, before any vault write.
  ma.keyWorkspaces.set(KEY, 'wrkspc_other');
  await expect(anthropicVaults({ kind: 'api-key', apiKey: KEY, endpoint, workspaceId: 'wrkspc_test' }).createVault('x', {}))
    .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_workspace_mismatch' });
  expect(vaultWrites(ma)).toEqual([]);

  // The key's own workspace: confirmed once per key and workspace, and named on every request.
  ma.keyWorkspaces.delete(KEY);
  const checks = () => ma.requests.filter((r) => r.path.startsWith('/v1/models')).length;
  const before = checks();
  const vaults = () => anthropicVaults({ kind: 'api-key', apiKey: KEY, endpoint, workspaceId: 'wrkspc_test' });
  const created = await vaults().createVault('runbook-p-default', { runbook_managed: 'true' });
  await vaults().renameVault(created.id, 'runbook-p-renamed');
  expect(checks() - before).toBe(1);
  expect(vaultWrites(ma).every((r) => r.headers['anthropic-workspace-id'] === 'wrkspc_test')).toBe(true);
  expect(vaultWrites(ma)).toHaveLength(2);
});
