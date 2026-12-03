// The vault's routes for Anthropic vaults (design §6.6), called by runner-api
// only: list a provider's vaults (metadata and keys only), add a named vault
// to a project, link a vault made in the Claude Console (named and shared
// with projects), rename or reshare a vault, and archive an empty owned vault
// or unlink a linked one (nothing is sent to Anthropic for an unlink). Every
// change carries the administrator's assertion, bound to the public route.
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import type { Route, RouteContext } from '@runbook/runner-shared/http';
import type { Vault } from '../vault.ts';

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;

export function anthropicVaultRoutes(vault: Vault,
  operator: (ctx: RouteContext, target: string, method?: string) => Promise<UserAssertionClaims>): Route[] {
  const item = (operation: string, publicMethod: string, act: (id: string, ctx: RouteContext, claims: UserAssertionClaims) =>
    Promise<void>): Route => ({
    method: 'POST', path: `/internal/anthropic/vaults/{vault_id}/${operation}`, callers: ['api'], maxBodyBytes: 8192,
    async handle(ctx) {
      const id = ctx.params.vault_id!;
      if (!ID.test(id)) return { status: 404 };
      await act(id, ctx, await operator(ctx, `/runner/v1/anthropic/vaults/${id}`, publicMethod));
      return { status: 204 };
    },
  });
  return [
    {
      method: 'GET', path: '/internal/anthropic/vaults', callers: ['api'],
      handle: async ({ query }) => ({ body: await vault.anthropicVaults.list(query?.provider_id) }),
    },
    {
      method: 'POST', path: '/internal/anthropic/vaults', callers: ['api'], maxBodyBytes: 4096,
      async handle(ctx) {
        const claims = await operator(ctx, '/runner/v1/anthropic/vaults');
        return { status: 201, body: await vault.anthropicVaults.createNamed(ctx.body, claims) };
      },
    },
    {
      method: 'POST', path: '/internal/anthropic/vaults/link', callers: ['api'], maxBodyBytes: 8192,
      async handle(ctx) {
        const claims = await operator(ctx, '/runner/v1/anthropic/vaults/link');
        return { body: await vault.anthropicVaults.link(ctx.body, claims) };
      },
    },
    item('update', 'PATCH', (id, ctx, claims) => vault.anthropicVaults.updateVault(id, ctx.body, claims)),
    item('remove', 'DELETE', (id, _ctx, claims) => vault.anthropicVaults.removeVault(id, claims)),
  ];
}
