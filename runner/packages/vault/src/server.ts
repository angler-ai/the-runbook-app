import { ASSISTANT_CHECK, ASSISTANT_STREAM, ASSISTANT_MAX_BYTES } from '@runbook/runner-shared/contracts/assistant';
import { assistantRelease, endAssistant } from './assistant.ts';
// The vault's internal HTTP API (plan "Runner internal routes"): reached
// only from runner-api (seal, ingest key, test) and runner-worker
// (capability, release) on the internal network, each with its own token.
import {credentialReview} from './config-review.ts';
import type http from 'node:http';
import type { RunnerProcess } from '@runbook/runner-shared/contracts/internal';
import { createJsonServer, HttpError, type Route, type RouteContext } from '@runbook/runner-shared/http';
import { VaultError } from './errors.ts';
import { ReleaseDenied } from './policy.ts';
import { approveCredentialProposal, canAdministerGoogle, credentialAdmin, writeCredentialMetadata } from './credential-metadata.ts';
import { handleSeal } from './routes/seal.ts';
import { anthropicEnvironmentKey } from './routes/anthropic-environment-key.ts';
import { anthropicVaultRoutes } from './routes/anthropic-vaults.ts';
import type { Vault } from './vault.ts';

export interface VaultServerOptions {
  inboundTokens: Partial<Record<RunnerProcess, string>>;
  workerTokens?: Record<string, string>;
  /** The runner the Anthropic coordinator's token acts for. */
  callerRunners?: Partial<Record<RunnerProcess, string>>;
  soleRunner?: string;
  /** Extra routes (capability, release, test) from the release service. */
  routes?: Route[];
}

export function vaultRoutes(vault: Vault, soleRunner?: string): Route[] {
  function workerRunner(ctx: RouteContext): string {
    // The sole-runner fallback is the native worker's; the coordinator always acts for its own runner.
    const runner = ctx.runnerId ?? (ctx.caller === 'worker' ? soleRunner : undefined);
    if (!runner) throw new HttpError(403, 'release.runner_denied', 'worker is not assigned to a runner');
    return runner;
  }
  async function asserted(ctx: RouteContext, target: string, method = 'POST') {
    const token = ctx.request?.headers['runbook-assertion'];
    if (!vault.assertions || typeof token !== 'string' || !ctx.rawBody) {
      throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
    }
    return vault.assertions.verifyAssertion({ token, method, target, body: ctx.rawBody });
  }
  async function adminClaims(ctx: RouteContext, target: string, method = 'POST') {
    const claims = await asserted(ctx, target, method);
    if (claims.principal !== 'human' || !claims.scopes.includes('runner:admin') ||
        (claims.org_role !== 'admin' && claims.org_role !== 'owner')) {
      throw new HttpError(403, 'auth.denied', 'credential operation refused');
    }
    return claims;
  }
  async function credentialOperator(ctx: RouteContext, target: string) {
    const claims = await adminClaims(ctx, target);
    return { kind: 'user' as const, id: claims.user_id };
  }
  const releases = vault.releases;
  const releaseRoutes: Route[] = releases
    ? [
        ...[false,true].map((stream): Route => ({
          method:'POST', path:stream ? '/internal/assistant/stream' : '/internal/assistant/check', callers:['api'],
          maxBodyBytes:stream ? ASSISTANT_MAX_BYTES : undefined,
          async handle(ctx) {
            const claims = await asserted(ctx,stream ? ASSISTANT_STREAM : ASSISTANT_CHECK);
            if (claims.principal !== 'human') throw new HttpError(403,'auth.denied','A user assertion is required.');
            return { body:await assistantRelease(releases,claims,ctx.body,stream,ctx.request?.signal) };
          },
        })),
        {
          method:'DELETE', path:'/internal/assistant/{id}', callers:['api'],
          async handle({params}) {
            await endAssistant(releases,params.id!);
            return {status:204};
          },
        },
        {
          method: 'POST',
          path: '/internal/capability',
          callers: ['worker', 'sandbox-ctl', 'anthropic'],
          handle: async (ctx) => ({ body: await releases.capability(ctx.body as never,
            ctx.caller === 'sandbox-ctl' ? undefined : workerRunner(ctx)) }),
        },
        {
          method: 'POST',
          path: '/internal/release',
          callers: ['worker', 'anthropic'],
          handle: async (ctx) => ({ body: await releases.release(ctx.body as never, workerRunner(ctx)) }),
        },
        {
          method: 'POST', path: '/internal/egress/check', callers: ['gateway'],
          async handle({ body }) {
            await releases.checkDispatch((body as { capability?: unknown } | null)?.capability);
            return { status: 204 };
          },
        },
        {
          method: 'POST', path: '/internal/egress/google-token', callers: ['gateway'],
          async handle({ body }) { return { body: await releases.googleToken(body as never) }; },
        },
        {
          method: 'GET', path: '/internal/functions/capabilities', callers: ['worker'],
          async handle() { return { body: { json_body_auth: await releases.bodyAuthAvailable() } }; },
        },
        {
          method: 'POST', path: '/internal/egress/source-execution', callers: ['gateway'],
          async handle({ body }) { return { body: await releases.sourceExecution(body as never) }; },
        },
        ...(['send', 'confirm'] as const).map((action): Route => ({
          method: 'POST', path: `/internal/egress/receipt/${action}`, callers: ['gateway'],
          async handle({ body }) {
            const result = await releases.exchange(action, body as never);
            return result === undefined ? { status: 204 } : { body: result };
          },
        })),
        {
          method: 'POST',
          path: '/internal/anthropic/provider-key',
          callers: ['anthropic'],
          handle: async (ctx) => ({ body: await releases.providerKey(ctx.body as never, workerRunner(ctx)) }),
        },
        {
          method: 'POST', path: '/internal/oauth/rejected', callers: ['worker', 'anthropic'],
          async handle(ctx) {
            await releases.oauthRejected(ctx.body, workerRunner(ctx));
            return { status: 204 };
          },
        },
        {
          method: 'POST',
          path: '/internal/end-claim',
          callers: ['worker', 'anthropic'],
          async handle(ctx) {
            await releases.endClaim(ctx.body as never, workerRunner(ctx));
            return { status: 204 };
          },
        },
        {
          method: 'POST',
          path: '/internal/credentials/{credential_id}/revoke',
          callers: ['api'],
          async handle(ctx) {
            const id = ctx.params.credential_id!;
            const claims = await asserted(ctx, `/runner/v1/credentials/${id}/revoke`);
            await releases.revoke(id, false, claims);
            return { status: 204 };
          },
        },
        {
          method: 'POST',
          path: '/internal/credentials/{credential_id}/destroy',
          callers: ['api'],
          async handle(ctx) {
            const id = ctx.params.credential_id!;
            const claims = await asserted(ctx, `/runner/v1/credentials/${id}`, 'DELETE');
            await releases.revoke(id, true, claims);
            return { status: 204 };
          },
        },
        {
          method: 'POST', path: '/internal/mcp/{server_id}/oauth-discover', callers: ['api'],
          async handle(ctx) {
            const id = ctx.params.server_id!;
            await credentialOperator(ctx, `/runner/v1/mcp-servers/${id}/discover`);
            const { rows: [source] } = await vault.pool.query<{ url: string; transport: 'streamable-http' | 'sse'; credential_id?: string }>(
              'SELECT url, transport, credential_id FROM mcp_servers WHERE id = $1 AND deleted_at IS NULL', [id],
            );
            if (!source?.credential_id) throw new HttpError(404, 'mcp.discovery_denied', 'MCP OAuth server unavailable');
            return { body: await releases.discover(source, true) };
          },
        },
        {
          method: 'POST',
          path: '/internal/mcp/discover',
          callers: ['api'],
          handle: async ({ body }) => ({ body: await releases.discover(body as never) }),
        },
        {
          method: 'POST',
          path: '/internal/test/{credential_id}',
          callers: ['api'],
          async handle(ctx) {
            const credential_id = ctx.params.credential_id!;
            const claims = await asserted(ctx, `/runner/v1/credentials/${credential_id}/test`);
            if (!credentialAdmin(claims)) {
              const credential = await vault.secrets.credential(credential_id);
              if (!canAdministerGoogle(claims, credential.type, credential.sharing)) {
                throw new HttpError(403, 'auth.denied', 'credential operation refused');
              }
            }
            return { body: await releases.test({ credential_id }, { kind: 'user', id: claims.user_id }) };
          },
        },
      ]
    : [];
  const oauthRoutes: Route[] = vault.oauth
    ? ['oauth-discover', 'oauth-confirm', 'connect', 'disconnect', 'callback'].map((operation) => ({
        method: 'POST', path: `/internal/oauth/{credential_id}/${operation}`, callers: ['api'],
        async handle(ctx) {
          const id = ctx.params.credential_id!;
          const claims = await asserted(ctx, operation === 'callback'
            ? `/runner/v1/oauth/callback/${id}` : `/runner/v1/credentials/${id}/${operation}`);
          const oauth = vault.oauth!;
          switch (operation) {
            case 'oauth-discover': return { body: await oauth.discover(id, claims) };
            case 'oauth-confirm': {
              const result = await oauth.confirm(id, claims, ctx.body);
              if (!('connected' in result) || !result.connected || !releases) return { body: result };
              const test = await releases.test({ credential_id: id }, { kind: 'user', id: claims.user_id })
                .catch(() => ({ ok: false, error_class: 'unreachable' }));
              await vault.pool.query(`UPDATE credentials c SET oauth_status = oauth_status || $2::jsonb
                FROM credential_oauth o WHERE c.id = $1 AND c.id = o.credential_id AND o.generation = $3
                  AND c.oauth_status->>'connect_result' = 'connected'`, [id,
                JSON.stringify({ connect_test: test.ok ? 'passed' : test.error_class }), result.generation]);
              return { body: { ...result, test } };
            }
            case 'connect': return { body: await oauth.start(id, claims, ctx.body) };
            case 'disconnect': {
              const result = await oauth.disconnect(id, claims);
              return { status: result.pending_purge ? 202 : 200, body: result };
            }
            default: return { body: await oauth.callback(id, claims, ctx.body) };
          }
        },
      }))
    : [];
  return [
    anthropicEnvironmentKey(vault),
    ...['prepare','apply'].map((stage):Route=>({
      method:'POST',path:'/internal/config-review/v1/'+stage,callers:['api'],
      async handle(ctx){
        const path='/runner/v1/config-review/v1/'+stage;
        const claims=await asserted(ctx,path);
        return {body:await credentialReview(vault.pool,claims,path,ctx.body)};
      }
    })),
    ...anthropicVaultRoutes(vault, adminClaims),
    ...releaseRoutes,
    ...oauthRoutes,
    {
      method: 'POST', path: '/internal/credential-proposals/{proposal_id}/revoke', callers: ['api'],
      async handle(ctx) {
        if (!releases) return { status: 503 };
        const id = ctx.params.proposal_id!;
        const claims = await asserted(ctx, `/runner/v1/proposals/${id}/approve`);
        if (claims.principal !== 'human' || !claims.session_hash) return { status: 403 };
        const { rows: [proposal] } = await vault.pool.query<{ target_id: string }>(
          `SELECT target_id FROM proposals WHERE id = $1 AND kind = 'credential.change' AND diff->>'operation' = 'revoke'
            AND status = 'open' AND (expires_at > now() OR EXISTS(SELECT 1 FROM pending_approvals WHERE proposal_id=$1))`, [id]);
        if (!proposal) return { status: 404 };
        const pending=(await vault.pool.query('SELECT reviewer,review_digest FROM pending_approvals WHERE proposal_id=$1',[id])).rows[0];
        if(pending && (pending.reviewer!==claims.user_id || pending.review_digest!==(ctx.body as {review_digest?:string}|undefined)?.review_digest))return {status:409};
        const current = (await vault.pool.query("SELECT type,status,storage FROM credentials WHERE id=$1 AND org_id=$2 AND deleted_at IS NULL",[proposal.target_id,claims.org_id])).rows[0];
        if(!current) return { status:404 };
        if(current.status==='revoked') return { status:204 };
        if(current.type==='mcp-oauth' && current.storage!=='anthropic_vault') return { status:403 };
        await releases.revoke(proposal.target_id, false, claims);
        return { status: 204 };
      },
    },
    {
      method: 'POST', path: '/internal/credential-proposals/{proposal_id}/approve', callers: ['api'],
      async handle(ctx) {
        const id = ctx.params.proposal_id!;
        const claims = await asserted(ctx, `/runner/v1/proposals/${id}/approve`);
        return { status: await approveCredentialProposal(vault.pool, claims, id, ctx.body, vault.oauth) };
      },
    },
    {
      method: 'POST', path: '/internal/credential-metadata', callers: ['api'],
      async handle(ctx) {
        const claims = await asserted(ctx, '/runner/v1/credentials');
        if (!vault.installId) throw new HttpError(503, 'credential.vault_unavailable', 'vault installation unavailable');
        const saved = await writeCredentialMetadata(vault.pool, claims, ctx.body);
        return { body: { ...saved, creation_receipt: vault.identity.credentialReceipt(claims.org_id, vault.installId, saved) } };
      },
    },
    {
      method: 'POST', path: '/internal/credential-metadata/{credential_id}', callers: ['api'],
      async handle(ctx) {
        const id = ctx.params.credential_id!;
        const claims = await asserted(ctx, `/runner/v1/credentials/${id}`, 'PATCH');
        return { body: await writeCredentialMetadata(vault.pool, claims, ctx.body, id, vault.oauth) };
      },
    },
    {
      method: 'POST', path: '/internal/vertex/validate', callers: ['api'],
      async handle({ body }) {
        const target = body as { type?: unknown; project_id?: unknown; region?: unknown } | null;
        vault.vertex.assertTarget(target?.type, target?.project_id, target?.region);
        return { status: 204 };
      },
    },
    {
      method: 'GET',
      path: '/internal/ingest-key',
      callers: ['api'],
      handle: async () => ({ body: await vault.ingestKey() }),
    },
    {
      method: 'POST',
      path: '/internal/seal/{credential_id}/{field}',
      callers: ['api'],
      async handle(ctx) {
        const credentialId = ctx.params.credential_id!;
        const field = ctx.params.field!;
        const claims = await asserted(ctx, `/runner/v1/credentials/${credentialId}/secrets/${field}`);
        return { body: await handleSeal(vault, ctx.body as never, claims, { credentialId, field }) };
      },
    },
  ];
}

export function createVaultServer(vault: Vault, options: VaultServerOptions): http.Server {
  return createJsonServer({
    routes: [...vaultRoutes(vault, options.soleRunner), ...(options.routes ?? [])],
    inboundTokens: options.inboundTokens,
    workerTokens: options.workerTokens,
    callerRunners: options.callerRunners,
    log: vault.log,
    maxBodyBytes: 512 * 1024,
    decisionSupport: true,
    mapError: (e) => {
      if (!(e instanceof VaultError)) return undefined;
      // The response stays generic; the reason goes only to the log, once.
      if (e instanceof ReleaseDenied && !e.logged) vault.log.warn('request denied', { code: e.code, reason: e.reason });
      return new HttpError(e.status, e.code, e.message);
    },
  });
}
