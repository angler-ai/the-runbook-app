import { securityEvent } from '@runbook/runner-shared/security-event';
import { isDeepStrictEqual } from 'node:util';
import { CoreError } from '@runbook/runner-shared/core-client';
import { SOURCE_READ_CURSOR_BYTES } from '@runbook/runner-shared/contracts/function';
import { gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import { exchangeId, providerRef } from '@runbook/runner-shared/gateway-operation';
import { hasTestPath } from './types/common.ts';
import { GOOGLE_FIELD, GOOGLE_IDENTITY } from './types/google-identity.ts';
import type { GoogleIdentity } from './google-identity.ts';
import { currentSpan, identifier, inSpan, setLabels } from '@runbook/runner-shared/telemetry';
// Capabilities, releases and connection tests (design §7.5, §7.6, §7.4).
//
// - POST /internal/capability (worker): ask the core for a capability grant
//   for a claimed step run and hand it back after verifying it.
// - POST /internal/release (worker): check runner policy first (no core
//   call for a credential the agent version doesn't list), then a credential
//   grant from the core, then unwrap against the recomputed binding and push
//   the material to the gateway. The response carries IDs and the expiry,
//   never material.
// - POST /internal/test (api): a short test release to the gateway, which
//   calls the bound destination; the answer is pass or a fixed error class.
import { randomBytes } from 'node:crypto';
import type pg from 'pg';
import { AWS_KEYS } from '@runbook/runner-shared/aws-services';
import { DELIVERIES, type Delivery, type GrantClaims, type UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import type {
  CapabilityRequest,
  CapabilityResponse,
  GatewayTestResponse,
  McpDiscoveryRequest,
  ReleaseRequest,
  ReleaseResponse,
  TestRequest,
  TestResponse,
} from '@runbook/runner-shared/contracts/internal';
import { ATTACHED_VERTEX_PREFIX, type VertexBinding } from '@runbook/runner-shared/vertex-binding';
import { canAdministerGoogle, canRevokeUnrestricted } from './credential-metadata.ts';
import { withTransaction } from '@runbook/runner-shared/db';
import { JwtError } from '@runbook/runner-shared/jwt';
import { errorFields, type Logger } from '@runbook/runner-shared/log';
import type { AnthropicVaultService } from './anthropic-vaults.ts';
import { AUDIT_UNAVAILABLE, audit } from './audit.ts';
import type { CoreGrants } from './core.ts';
import { VaultError } from './errors.ts';
import type { GatewayClient } from './gateway.ts';
import { checkRunnerPolicy, denialReason, notAllowed, ReleaseDenied, sharedWithNoProject } from './policy.ts';
import { Renewer } from './renewer.ts';
import type { OAuthAccess, OAuthAccessService } from './oauth/access.ts';
import { getConnection, unavailable } from './oauth/state.ts';
import type { CredentialRow, SecretStore } from './secrets.ts';
import { canonicalGroups, groupAllowed, material, typeImpl } from './types/index.ts';
import { ATTACHED_VERTEX_FIELD, checkVertexPolicy, type VertexIdentity } from './vertex-identity.ts';

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
/** How long a connection test's material lives at the gateway. */
const TEST_RELEASE_SECONDS = 60;

export interface ReleaseDeps {
  pool: pg.Pool;
  core: CoreGrants;
  gateway: GatewayClient;
  secrets: SecretStore;
  oauth?: OAuthAccessService;
  vertex?: VertexIdentity;
  google?: GoogleIdentity;
  anthropicVaults?: AnthropicVaultService;
  now: () => Date;
  log: Logger;
}

const id = (prefix: string) => `${prefix}_${randomBytes(12).toString('hex')}`;
const iso = (seconds: number) => new Date(seconds * 1000).toISOString();

function bad(what: string): never {
  throw new VaultError(400, 'request.invalid', `invalid request: ${what}`);
}

export function classifyTest(result: GatewayTestResponse): TestResponse {
  if (result.outcome !== 'response') return { ok: false, error_class: result.outcome };
  if (result.status >= 200 && result.status < 300) return { ok: true };
  if (result.status === 401) return { ok: false, error_class: 'unauthorized' };
  if (result.status === 403) return { ok: false, error_class: 'forbidden' };
  return { ok: false, error_class: 'unexpected-response' };
}

const DISPATCH_WARNING_LIMIT = 32;

export class ReleaseService {
  readonly renewer: Renewer;
  /** Also used to build a second renewer, as a restarted vault would. */
  readonly d: ReleaseDeps;
  private readonly dispatchWarnings = new Map<string, number>();
  private readonly testRates = new Map<string, number>();

  constructor(deps: ReleaseDeps) {
    this.d = deps;
    this.renewer = new Renewer(deps);
  }

  private async runnerGroup(runnerId: string): Promise<string> {
    const { rows } = await this.d.pool.query<{ group_id: string }>('SELECT group_id FROM runners WHERE runner_id = $1', [
      runnerId,
    ]);
    const group = rows[0]?.group_id;
    if (!group) throw new VaultError(403, 'capability.unknown_runner', 'the runner is not registered with this control plane');
    return group;
  }

  async capability(body: Partial<CapabilityRequest>, runnerId?: string): Promise<CapabilityResponse> {
    if (typeof body?.step_run_id !== 'string' || !ID.test(body.step_run_id)) bad('step_run_id');
    if (typeof body.claim_id !== 'string' || !ID.test(body.claim_id)) bad('claim_id');
    if (!Number.isSafeInteger(body.generation) || (body.generation ?? -1) < 0) bad('generation');
    if (typeof body.runner_id !== 'string' || !ID.test(body.runner_id)) bad('runner_id');
    if (runnerId && body.runner_id !== runnerId) throw new VaultError(403, 'release.runner_denied', 'runner mismatch');
    const group = await this.runnerGroup(body.runner_id);
    const { token, claims } = await this.d.core.grant(
      body.step_run_id,
      { kind: 'capability', claim_id: body.claim_id, generation: body.generation as number, runner_id: body.runner_id },
      { claim_id: body.claim_id, generation: body.generation as number, runner_id: body.runner_id, group_id: group },
    );
    this.d.log.debug('capability issued', { step_run_id: claims.sub, runner_id: claims.runner_id, expires_at: claims.exp });
    return { capability: token, expires_at: iso(claims.exp) };
  }

  private async verifyCapability(token: unknown): Promise<GrantClaims> {
    if (typeof token !== 'string' || token === '') {
      throw new VaultError(401, 'release.invalid_capability', 'a valid capability is required');
    }
    let claims: GrantClaims;
    try {
      claims = await this.d.core.verify(token, { kind: 'capability' });
    } catch (e) {
      if (e instanceof JwtError) throw new VaultError(401, 'release.invalid_capability', 'a valid capability is required');
      throw e;
    }
    if (claims.exp * 1000 <= this.d.now().getTime() || (await this.runnerGroup(claims.runner_id)) !== claims.group_id) {
      throw new VaultError(401, 'release.invalid_capability', 'a valid capability is required');
    }
    return claims;
  }

  async checkDispatch(token: unknown) {
    let step: string | undefined;
    try {
      const cap = await this.verifyCapability(token);
      step = cap.sub;
      const context = gatewayClaim(cap);
      const { claims } = await this.d.core.grant(cap.sub, {
        kind: 'capability', claim_id: cap.claim_id, generation: cap.generation, runner_id: cap.runner_id,
      }, { sub: cap.sub, claim_id: cap.claim_id, generation: cap.generation, runner_id: cap.runner_id, group_id: cap.group_id,
        project_id: cap.project_id, agent_id: cap.agent_id, agent_version: cap.agent_version });
      if (!isDeepStrictEqual(gatewayClaim(claims), context) || claims.destructive !== cap.destructive ||
          !isDeepStrictEqual(claims.connections, cap.connections) || !isDeepStrictEqual(claims.network, cap.network)) {
        throw notAllowed('grant_policy_changed');
      }
      if (Math.min(cap.exp * 1000, cap.step_deadline_ms ?? Infinity) <= this.d.now().getTime()) throw notAllowed('deadline_elapsed');
      return cap;
    } catch (error) {
      const now = this.d.now().getTime();
      const fields = errorFields(error);
      const reason = error instanceof ReleaseDenied ? error.reason : String(fields.code ?? 'unknown');
      const key = JSON.stringify([step, reason]);
      // Counted as logged even when rate limited: repeats are dropped on purpose.
      if (error instanceof ReleaseDenied) error.logged = true;
      for (const [code, until] of this.dispatchWarnings) if (until <= now) this.dispatchWarnings.delete(code);
      if (!this.dispatchWarnings.has(key) && this.dispatchWarnings.size < DISPATCH_WARNING_LIMIT) {
        this.dispatchWarnings.set(key, now + 30_000);
        this.d.log.warn('egress dispatch denied', { step_run_id: step, ...fields,
          ...(error instanceof VaultError && { status: error.status }),
          ...(error instanceof ReleaseDenied && { reason: error.reason }) });
        if (this.dispatchWarnings.size === DISPATCH_WARNING_LIMIT) {
          this.d.log.warn('egress dispatch warning limit reached', { limit: DISPATCH_WARNING_LIMIT });
        }
      }
      throw error;
    }
  }

  async bodyAuthAvailable(): Promise<boolean> {
    return this.d.gateway.supportsBodyAuth();
  }

  async sourceExecution(input: { capability?: unknown; action?: unknown; continuation?: unknown } | undefined) {
    const claim = await this.checkDispatch(input?.capability);
    if (claim.function?.purpose.kind !== 'invocation' || (input?.action !== 'detail' && input?.action !== 'report') ||
        (input.continuation !== undefined && (typeof input.continuation !== 'string' || input.continuation.length > SOURCE_READ_CURSOR_BYTES))) throw notAllowed('source_read_not_allowed');
    try {
      return await this.d.core.sourceExecution(claim, input.action, input.continuation);
    } catch (error) {
      if (error instanceof CoreError && error.code === 'function.source_read_changed') {
        throw new VaultError(409, error.code, 'Source execution changed during pagination');
      }
      throw new VaultError(403, 'function.source_read_denied', 'source execution read denied');
    }
  }

  async exchange(action: 'send' | 'confirm', input: { capability?: unknown; connection?: unknown; route?: unknown;
    request_fingerprint?: unknown; exchange_id?: unknown; provider_ref?: unknown } | undefined) {
    // Core checks the live owner and observed exchange. Confirmation can
    // acknowledge a response even after a binding is revoked or an earlier
    // confirmation moved the operation to read-only recovery.
    const cap = action === 'send'
      ? await this.checkDispatch(input?.capability)
      : await this.verifyCapability(input?.capability);
    const context = gatewayClaim(cap);
    if (!context.keyed || (context.readOnly &&
        (action === 'send' || context.operation?.provider_ref === undefined ||
         context.function?.purpose.kind === 'draft_test'))) throw notAllowed(context.keyed ? 'exchange_read_only' : 'exchange_not_keyed');
    if (action === 'confirm') {
      if (!exchangeId(input?.exchange_id) || !providerRef(input.provider_ref)) bad('receipt');
      await this.d.core.exchange(cap, action, { exchange_id: input.exchange_id, provider_ref: input.provider_ref });
      return;
    }
    if (typeof input?.connection !== 'string' || !ID.test(input.connection) || typeof input.route !== 'string' || !ID.test(input.route) ||
        typeof input.request_fingerprint !== 'string' || !/^[a-f0-9]{64}$/.test(input.request_fingerprint)) bad('receipt');
    return this.d.core.exchange(cap, action, { connection: input.connection, route: input.route, request_fingerprint: input.request_fingerprint });
  }

  async googleToken(input: { capability?: unknown; release_id?: unknown } | undefined) {
    const claims = await this.checkDispatch(input?.capability);
    const release = input?.release_id;
    if (!this.d.google) throw notAllowed('google_identity_unconfigured');
    if (typeof release !== 'string' || !ID.test(release)) throw notAllowed('release_invalid');
    const { rows: [row] } = await this.d.pool.query<{ credential_id: string; expires_at: Date; delivery: Delivery }>(
      `SELECT credential_id, expires_at, delivery FROM releases WHERE id = $1 AND step_run_id = $2
       AND claim_id = $3 AND generation = $4 AND runner_id = $5 AND status = 'live' AND field = $6 AND expires_at > now()`,
      [release, claims.sub, claims.claim_id, claims.generation, claims.runner_id, GOOGLE_FIELD]);
    if (!row) throw notAllowed('release_not_live');
    const verify = async () => {
      const credential = await this.d.secrets.credential(row.credential_id);
      if (credential.type !== GOOGLE_IDENTITY) throw notAllowed('credential_type_changed');
      await checkRunnerPolicy(this.d.pool, claims, credential, row.delivery);
      return this.d.secrets.binding(credential);
    };
    const { binding, hash } = await verify();
    const result = await this.d.google.mint(claims, binding, row.delivery,
      Math.min(claims.exp * 1000, row.expires_at.getTime(), claims.step_deadline_ms ?? Infinity));
    const current = await verify();
    if (!current.hash.equals(hash)) throw notAllowed('binding_changed');
    return { ...result, binding_fingerprint: hash.toString('hex') };
  }

  private async audit(action: string, credentialId: string, cap: GrantClaims | undefined, detail: Record<string, unknown>) {
    await audit(this.d.pool, {
      actor: { kind: 'process', id: 'vault' },
      action,
      resource_type: 'credential',
      resource_id: credentialId,
      group_id: cap?.group_id ?? null,
      runner_id: cap?.runner_id ?? null,
      detail,
    });
  }

  /** Who may revoke (or, with `destroy`, delete) this credential. Checked before any OAuth disconnect and again under the lock. */
  private revokeAllowed(credential: CredentialRow, destroy: boolean, claims: UserAssertionClaims): boolean {
    const orgAdmin = (!destroy || claims.principal === 'human') && (claims.org_role === 'owner' || claims.org_role === 'admin');
    const projectAdmin = !destroy && credential.project_id && Object.hasOwn(claims.project_roles, credential.project_id) &&
      claims.project_roles[credential.project_id] === 'admin';
    // Same browser-session project-admin checks as enabling it; the row is
    // org-scoped, so its sole shared project stands in for `project_id`.
    const unrestrictedAdmin = canRevokeUnrestricted(claims, {
      type: credential.type, storage: credential.storage ?? '', config: credential.config, sharing: credential.sharing,
    });
    return claims.scopes.includes('runner:admin') &&
      Boolean(orgAdmin || projectAdmin || unrestrictedAdmin || canAdministerGoogle(claims, credential.type, credential.sharing));
  }

  async revoke(credentialId: string, destroy: boolean, claims: UserAssertionClaims): Promise<void> {
    const current = await this.d.secrets.credential(credentialId);
    if (current.type === 'mcp-oauth' && current.status !== 'revoked' && current.storage !== 'anthropic_vault' && this.d.oauth) {
      // The disconnect revokes the provider grant: refuse a caller who may not revoke before it runs.
      if (!this.revokeAllowed(current, destroy, claims)) throw notAllowed('revoke_not_permitted');
      await this.d.oauth.disconnect(credentialId, claims);
    }
    await withTransaction(this.d.pool, async (client) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7419006))', [credentialId]);
      const credential = await this.d.secrets.credential(credentialId, client, true);
      if (!this.revokeAllowed(credential, destroy, claims)) throw notAllowed('revoke_not_permitted');
      if (credential.status !== 'revoked' && credential.storage === 'anthropic_vault') {
        // Design §6.6: archive at Anthropic first (it purges the secret); a failure leaves the credential as it was.
        if (!this.d.anthropicVaults) throw new VaultError(503, 'anthropic.vault_unavailable', 'Anthropic vault storage is unavailable');
        await this.d.anthropicVaults.archive(client, credential, claims.principal === 'human'
          ? { kind: 'user', id: claims.user_id } : { kind: 'agent', id: claims.user_id });
      }
      if (credential.storage === 'anthropic_vault') {
        // Whatever an OAuth handshake left here (a client secret, a pending exchange) goes too.
        await client.query(`UPDATE credential_secret_versions SET wrapped_dek = NULL, destroyed_at = $2
          WHERE credential_id = $1 AND destroyed_at IS NULL`, [credential.id, this.d.now()]);
      }
      const now = this.d.now();
      await client.query(
        `UPDATE credentials SET status = 'revoked', revoked_at = COALESCE(revoked_at, $2), updated_at = $2,
           deleted_at = CASE WHEN $3 THEN COALESCE(deleted_at, $2) ELSE deleted_at END,
           secret_meta = CASE WHEN $3 THEN '{}' ELSE secret_meta END WHERE id = $1`, [credential.id, now, destroy],
      );
      if (destroy) await client.query(
        `UPDATE credential_secret_versions SET wrapped_dek = NULL, destroyed_at = $2
         WHERE credential_id = $1 AND destroyed_at IS NULL`, [credential.id, now],
      );
      await client.query(`UPDATE releases SET status='revoked', ended_at=$2, removal_state='requested',
        removal_requested_at=$2, reason='credential.revoked' WHERE credential_id=$1 AND status='live'
        AND step_run_id LIKE 'assistant:%' AND claim_id IS NULL`, [credentialId, this.d.now()]);
      await audit(client, {
        actor: claims.principal === 'human' ? { kind: 'user', id: claims.user_id } :
          { kind: 'agent', id: claims.user_id, sponsor_id: claims.sponsor_id ?? undefined },
        action: destroy ? 'credential.deleted' : 'credential.revoked',
        resource_type: 'credential', resource_id: credential.id, group_id: null, runner_id: null, detail: {},
      });
    });
    // End the credential's live releases (durably, with retried removals) even if the gateway's credential fence fails.
    const fence = await this.d.gateway.revokeCredential(credentialId).then(() => undefined, (error: unknown) => error);
    await this.renewer.runDue();
    if (fence !== undefined) throw fence;
  }

  async oauthRejected(body: unknown, runnerId: string): Promise<void> {
    const input = body as { capability?: unknown; release_id?: unknown; token_version?: unknown } | undefined;
    const claim = await this.verifyCapability(input?.capability);
    if (claim.runner_id !== runnerId || typeof input?.release_id !== 'string' || !ID.test(input.release_id) ||
        typeof input.token_version !== 'number' || !Number.isSafeInteger(input.token_version) || input.token_version < 1) throw notAllowed('oauth_rejection_invalid');
    await this.renewer.oauthRejected(claim, input.release_id, input.token_version);
  }

  async endClaim(body: { capability?: unknown } | undefined, runnerId?: string): Promise<void> {
    const claims = await this.verifyCapability(body?.capability);
    if (runnerId && claims.runner_id !== runnerId) {
      throw new VaultError(403, 'release.invalid_capability', 'claim is not held by this runner');
    }
    await this.renewer.endClaim(claims, 'claim.ended');
  }

  /**
   * POST /internal/anthropic/provider-key (the Anthropic coordinator only): an
   * `anthropic-api` provider's Claude API key, for the coordinator's
   * control-plane calls (agent and environment sync, sessions, retention),
   * which a step-scoped release to the gateway doesn't fit. Only a key whose
   * groups explicitly name the coordinator's own Anthropic group, with `model`
   * delivery, shared with no project (so no agent can use it as a proxy or MCP
   * credential), and not revoked. Audited both ways, never with the value.
   */
  async providerKey(body: { provider_id?: unknown } | undefined, runnerId: string): Promise<{ api_key: string; endpoint: string | null }> {
    if (typeof body?.provider_id !== 'string' || !ID.test(body.provider_id)) bad('provider_id');
    const providerId = body.provider_id;
    const group = await this.runnerGroup(runnerId);
    const entry = (action: string, credentialId: string | null, detail: Record<string, unknown>) => audit(this.d.pool, {
      actor: { kind: 'process', id: 'vault' }, action, resource_type: 'credential', resource_id: credentialId,
      group_id: group, runner_id: runnerId, detail: { provider_id: providerId, ...detail },
    });
    let credentialId: string | null = null;
    let opened: Awaited<ReturnType<SecretStore['openForRelease']>>;
    let endpoint: string | null;
    try {
      const { rows: [provider] } = await this.d.pool.query<{ type: string; credential_id: string | null; endpoint: string | null }>(
        'SELECT type, credential_id, endpoint FROM providers WHERE id = $1', [providerId]);
      if (provider?.type !== 'anthropic-api' || !provider.credential_id) throw notAllowed('provider_not_anthropic_api');
      credentialId = provider.credential_id;
      endpoint = provider.endpoint;
      const { rows: [kind] } = await this.d.pool.query<{ kind: string }>('SELECT kind FROM groups WHERE group_id = $1', [group]);
      if (kind?.kind !== 'anthropic') throw notAllowed('group_not_anthropic');
      const credential = await this.d.secrets.credential(credentialId).catch((error: unknown) => {
        throw notAllowed(error instanceof VaultError && error.code === 'credential.not_found' ? 'credential_missing' : 'credential_lookup_failed');
      });
      const { rows: [delivery] } = await this.d.pool.query<{ delivery: unknown }>(
        'SELECT delivery FROM credentials WHERE id = $1', [credentialId]);
      if (credential.type !== 'api-key' || credential.status !== 'active' || !sharedWithNoProject(credential.sharing) ||
          !Array.isArray(delivery?.delivery) || !delivery.delivery.includes('model')) throw notAllowed('provider_key_not_eligible');
      let groups;
      try {
        groups = canonicalGroups(credential.groups);
      } catch {
        throw notAllowed('credential_groups_invalid');
      }
      // "All groups" doesn't reach an Anthropic group: only an explicit list naming it.
      if (groups === 'all' || !groupAllowed(groups, group)) throw notAllowed('group_not_allowed');
      opened = await this.d.secrets.openForRelease({ credentialId, field: typeImpl(credential.type).secretFields[0] });
    } catch (e) {
      const code = e instanceof VaultError ? e.code : 'internal';
      const reason = denialReason(e);
      if (e instanceof ReleaseDenied) e.logged = true;
      this.d.log.warn('provider key denied', { provider_id: providerId, code, reason });
      await entry('anthropic.provider_key_denied', credentialId, { code, reason });
      throw e;
    }
    let value: string;
    try {
      value = opened.value.toString('utf8');
    } finally {
      opened.value.fill(0);
    }
    await entry('anthropic.provider_key_released', credentialId, {});
    this.d.log.info('provider key released', { provider_id: providerId, credential_id: credentialId });
    return { api_key: value, endpoint };
  }

  async release(body: Partial<ReleaseRequest>, runnerId: string): Promise<ReleaseResponse> {
    return inSpan('credential.release', () => this.releaseCredential(body, runnerId));
  }

  private async releaseCredential(body: Partial<ReleaseRequest>, runnerId: string): Promise<ReleaseResponse> {
    const cap = await this.verifyCapability(body?.capability);
    setLabels({ project: cap.project_id, step_run: cap.sub });
    if (cap.runner_id !== runnerId) throw new VaultError(403, 'release.runner_denied', 'runner mismatch');
    if (typeof body?.credential_id !== 'string' || !ID.test(body.credential_id)) bad('credential_id');
    if (!DELIVERIES.includes(body.delivery as Delivery)) bad('delivery');
    const delivery = body.delivery as Delivery;
    const credentialId = body.credential_id;
    const safeId = identifier(credentialId);
    if (safeId) currentSpan()?.setAttribute('runbook.credential.id', safeId);

    // 1. Runner policy, before anything is asked of the core.
    const attached = credentialId.startsWith(ATTACHED_VERTEX_PREFIX);
    let field: string;
    let version: number;
    let credentialType: string | undefined;
    let googleRequest: { host: string; service_account: string; scopes?: string } | undefined;
    try {
      if (attached) {
        await checkVertexPolicy(this.d.vertex, this.d.pool, cap, credentialId, delivery);
        field = ATTACHED_VERTEX_FIELD;
        version = 1;
      } else {
        const credential = await this.d.secrets.credential(credentialId).catch((error: unknown) => {
          throw notAllowed(error instanceof VaultError && error.code === 'credential.not_found'
            ? 'credential_missing' : 'credential_lookup_failed');
        });
        await checkRunnerPolicy(this.d.pool, cap, credential, delivery);
        credentialType = credential.type;
        if (credential.type === GOOGLE_IDENTITY) {
          const { binding } = this.d.secrets.binding(credential);
          // Extract only validated target fields. Never log a full binding, MCP path or audience.
          // A malformed binding must still be refused (403), never crash the release (500).
          googleRequest = {
            host: (typeof binding.url === 'string' && URL.canParse(binding.url) ? new URL(binding.url).hostname :
              Array.isArray(binding.hosts) && typeof binding.hosts[0] === 'string' ? binding.hosts[0] : '') || 'unknown',
            service_account: typeof binding.service_account === 'string' ? binding.service_account : 'unknown',
            ...(Array.isArray(binding.scopes) && { scopes: binding.scopes.filter((s) => typeof s === 'string').join(' ') }),
          };
          if (!this.d.google) throw notAllowed('google_identity_unconfigured');
          this.d.google.target(cap, binding, delivery);
          field = GOOGLE_FIELD;
          version = 1;
        } else {
          const impl = typeImpl(credential.type);
          const oauth = credential.type === 'mcp-oauth';
          if (!oauth && impl.secretFields.length !== 1) throw new VaultError(400, 'release.unsupported_type', 'type not releasable in v1');
          field = oauth ? 'access_token' : impl.secretFields[0] as string;
          if (oauth && credential.status !== 'active') throw unavailable();
          const latest = oauth ? (await getConnection(this.d.pool, credentialId))?.generation :
            await this.d.secrets.latestVersion(credentialId, field);
          if (latest === undefined) throw new VaultError(409, 'secret.not_set', 'the credential has no secret yet');
          version = latest;
        }
      }
    } catch (e) {
      const code = e instanceof VaultError ? e.code : 'internal';
      const reason = e instanceof ReleaseDenied ? e.reason : code;
      if (e instanceof ReleaseDenied) e.logged = true;
      this.d.log.warn('release denied', { step_run_id: cap.sub, credential_id: credentialId, code, reason, ...googleRequest });
      await securityEvent(this.d.pool, cap, 'runner.release_denied', credentialId);
      await this.audit('credential.release_denied', credentialId, cap, { step_run_id: cap.sub, delivery, code, reason });
      throw e;
    }

    // 2. A grant from the core, verified, pinned to this version.
    const { claims } = await this.d.core.grant(
      cap.sub,
      {
        kind: 'credential',
        claim_id: cap.claim_id,
        generation: cap.generation,
        runner_id: cap.runner_id,
        credential_id: credentialId,
        credential_version: version,
        delivery,
      },
      {
        claim_id: cap.claim_id,
        generation: cap.generation,
        runner_id: cap.runner_id,
        group_id: cap.group_id,
        agent_id: cap.agent_id,
        agent_version: cap.agent_version,
        project_id: cap.project_id,
        credential_id: credentialId,
        credential_version: version,
        delivery,
      },
      Math.min(cap.exp * 1000, cap.step_deadline_ms ?? Infinity),
    );

    // 3. Unwrap against the recomputed binding, push to the gateway and
    // record the release. The core has recorded it; any failure from here is
    // reported back, and material that may have reached the gateway is
    // withdrawn by release ID (a release that can't be audited doesn't stand).
    const releaseId = id('rel');
    let recorded = false;
    // Set once a push was attempted: a failed or unanswered push may still have stored the material.
    let pushAttempted = false;
    let gatewayEpoch: string | undefined;
    let materialExpiry = claims.exp * 1000;
    let vertex: VertexBinding | undefined;
    try {
      if (gatewayClaim(cap).function && !isDeepStrictEqual(gatewayClaim(claims).function, gatewayClaim(cap).function)) throw notAllowed('function_changed');
      const deliver = async (material: OAuthAccess['material'], binding: Record<string, unknown>, expiry: number, db: pg.Pool | pg.PoolClient) => {
        if (binding.auth_placement !== undefined && (!gatewayClaim(cap).function || delivery !== 'proxy')) {
          throw notAllowed('body_auth_not_allowed');
        }
        materialExpiry = expiry;
        // The delivery intent is committed before the push, outside any
        // transaction `db` belongs to: if the push's answer is lost, or the
        // vault stops before it answers the worker, this row lets it (or its
        // successor) withdraw the material by release ID.
        await this.d.pool.query(
          `INSERT INTO releases (id, step_run_id, claim_id, generation, group_id, runner_id, project_id, agent_id,
             agent_version, credential_id, field, credential_version, delivery, grant_jti, status, expires_at, created_at,
             delivery_state)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, 'live', $15, $16, 'pending')`,
          [
            releaseId,
            claims.sub,
            claims.claim_id,
            claims.generation,
            claims.group_id,
            claims.runner_id,
            claims.project_id,
            claims.agent_id,
            claims.agent_version,
            credentialId,
            field,
            version,
            delivery,
            claims.jti,
            new Date(claims.exp * 1000),
            this.d.now(),
          ],
        );
        recorded = true;
        if (attached) {
          const current = await checkVertexPolicy(this.d.vertex, db, claims, credentialId, delivery);
          if (current.binding.endpoint !== binding.endpoint) throw notAllowed('vertex_endpoint_changed');
        } else await checkRunnerPolicy(db, claims, await this.d.secrets.credential(credentialId, db), delivery);
        pushAttempted = true;
        gatewayEpoch = await this.d.gateway.push({
          release_id: releaseId,
          step_run_id: claims.sub,
          claim_id: claims.claim_id,
          generation: claims.generation,
          runner_id: claims.runner_id,
          credential_id: credentialId,
          delivery,
          ...(credentialType && { credential_type: credentialType }),
          binding,
          material,
          expires_at: new Date(expiry).toISOString(),
        });
        await this.d.pool.query(`UPDATE releases SET delivery_state = 'acknowledged' WHERE id = $1`, [releaseId]);
      };
      if (attached) {
        if (!this.d.vertex) throw notAllowed('vertex_unconfigured');
        const { binding, serviceAccount } = await checkVertexPolicy(this.d.vertex, this.d.pool, claims, credentialId, delivery);
        const access = await this.d.vertex.access(serviceAccount, materialExpiry);
        vertex = binding;
        await deliver(access.material, { ...binding }, access.expiresAt, this.d.pool);
      } else if (field === GOOGLE_FIELD) {
        const credential = await this.d.secrets.credential(credentialId);
        await checkRunnerPolicy(this.d.pool, claims, credential, delivery);
        const { binding } = this.d.secrets.binding(credential);
        this.d.google!.target(claims, binding, delivery);
        await deliver({ fields: {} }, binding, materialExpiry, this.d.pool);
      } else if (field === 'access_token') {
        if (!this.d.oauth) throw unavailable();
        await this.d.oauth.ensureAccess(credentialId, 'release');
        await this.d.core.grant(claims.sub, {
          kind: 'capability', claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
        }, { claim_id: claims.claim_id, generation: claims.generation, runner_id: claims.runner_id,
          group_id: claims.group_id, agent_id: claims.agent_id, agent_version: claims.agent_version, project_id: claims.project_id });
        await this.d.oauth.withAccess(credentialId, materialExpiry, async (access, db) => {
          if (access.generation !== version) throw unavailable();
          await deliver(access.material, access.binding, access.expiresAt, db);
        });
      } else {
        const opened = await this.d.secrets.openForRelease({
          credentialId, field, pinnedVersion: version,
          authorize: (credential) => checkRunnerPolicy(this.d.pool, claims, credential, delivery),
        });
        try {
          if (!groupAllowed(opened.groups, claims.group_id)) throw notAllowed('group_not_allowed');
          await deliver(material(opened.credential.type, field, opened.value), opened.binding, materialExpiry, this.d.pool);
        } finally {
          opened.value.fill(0);
        }
      }
      await this.audit('credential.released', credentialId, cap, {
        release_id: releaseId,
        step_run_id: claims.sub,
        version,
        delivery,
        agent_id: claims.agent_id,
        agent_version: claims.agent_version,
        ...(vertex && { vertex: { project_id: vertex.project_id, region: vertex.region, publisher: vertex.publisher } }),
      });
    } catch (e) {
      const reason = e instanceof VaultError && e.code === 'release.gateway_unavailable' ? 'delivery_failed' : e instanceof VaultError ? e.code : 'internal';
      const denial = denialReason(e);
      if (e instanceof ReleaseDenied) e.logged = true;
      this.d.log.warn('release failed', { step_run_id: claims.sub, credential_id: credentialId, release_id: releaseId,
        reason, ...(denial !== reason && { denial_reason: denial }), withdrawn: pushAttempted });
      if (recorded) await this.renewer.withdraw(releaseId, reason, pushAttempted);
      await this.d.core.revoked(claims.sub, credentialId, reason).catch((err: unknown) =>
        this.d.log.error('could not record the revocation in the core', { step_run_id: claims.sub, ...errorFields(err) }),
      );
      if (reason === 'vault.binding_mismatch') await securityEvent(this.d.pool, cap, 'runner.binding_mismatch', credentialId);
      if (reason !== AUDIT_UNAVAILABLE) {
        await this.audit('credential.release_failed', credentialId, cap, { step_run_id: claims.sub, version, delivery, reason,
          ...(denial !== reason && { denial_reason: denial }) });
      }
      throw e;
    }

    this.renewer.track({
      releaseId,
      stepRunId: claims.sub,
      credentialId,
      credentialVersion: version,
      field,
      delivery,
      claims: {
        claim_id: claims.claim_id,
        generation: claims.generation,
        runner_id: claims.runner_id,
        group_id: claims.group_id,
        agent_id: claims.agent_id,
        agent_version: claims.agent_version,
        project_id: claims.project_id,
      },
      ...(attached && { vertexClaims: claims }),
      issuedAt: claims.iat,
      expiresAt: claims.exp,
      materialExpiry,
      gatewayEpoch,
    });
    this.d.log.info('released', { release_id: releaseId, step_run_id: claims.sub, credential_id: credentialId, version, delivery });
    return { release_id: releaseId, material_handle: releaseId, expires_at: new Date(materialExpiry).toISOString() };
  }

  async discover(body: Partial<McpDiscoveryRequest> | undefined, oauthAuthorized = false): Promise<{ tools: unknown[] }> {
    if (typeof body?.url !== 'string' || (body.transport !== 'streamable-http' && body.transport !== 'sse')) bad('endpoint');
    const { url, transport, credential_id } = body;
    if (credential_id === undefined) return this.d.gateway.discover({ url, transport });
    if (typeof credential_id !== 'string' || !ID.test(credential_id)) bad('credential_id');
    const credential = await this.d.secrets.credential(credential_id);
    if ((credential.type !== 'mcp-bearer' && !(['mcp-oauth', GOOGLE_IDENTITY].includes(credential.type) && oauthAuthorized)) ||
        (credential.type === GOOGLE_IDENTITY && transport !== 'streamable-http') || credential.status !== 'active' || this.d.secrets.binding(credential).binding.url !== url) {
      throw new VaultError(403, 'mcp.discovery_denied', 'MCP discovery credential unavailable');
    }
    return this.withTestMaterial(credential.id, async ({ releaseId, version }) => {
      const startedAt = this.d.now();
      const tools = await this.d.gateway.discover({ url, transport, release_id: releaseId });
      if (credential.type === 'mcp-oauth') {
        await this.d.oauth?.recordSuccessfulAccess(credential.id, version, startedAt);
      }
      if (credential.type === GOOGLE_IDENTITY) await this.audit('credential.google_discovered', credential.id, undefined, {});
      return tools;
    }, oauthAuthorized);
  }

  private async withTestMaterial<T>(credentialId: string, action: (input: {
    releaseId: string; binding: Record<string, unknown>; version: number;
  }) => Promise<T>, refresh = false): Promise<T> {
    const credential = await this.d.secrets.credential(credentialId);
    const oauth = credential.type === 'mcp-oauth';
    const releaseId = id('rel_test');
    const stepRunId = `test:${releaseId}`;
    const google = credential.type === GOOGLE_IDENTITY;
    const googleBinding = google ? this.d.secrets.binding(credential) : undefined;
    const delivery = googleBinding?.binding.url ? 'mcp' : typeImpl(credential.type).deliveries[0] as Delivery;
    const expires = this.d.now().getTime() + 1000 * TEST_RELEASE_SECONDS;
    const push = async (field: string, version: number, binding: Record<string, unknown>, material: OAuthAccess['material'], expiry: number) => {
      // Committed before the push even inside an OAuth transaction, so a removal that fails below stays retried.
      await this.d.pool.query(
        `INSERT INTO releases (id, step_run_id, credential_id, field, credential_version, delivery, status, expires_at, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'test', $7, $8)`,
        [releaseId, stepRunId, credentialId, field, version, delivery, new Date(expiry), this.d.now()],
      );
      await this.d.gateway.push({
        release_id: releaseId, step_run_id: stepRunId, credential_id: credentialId, delivery, binding, material,
        ...(delivery === 'proxy' && binding.request_policy !== undefined && hasTestPath(credential.config) && { explicit_test_path: true }),
        ...(google && { credential_type: GOOGLE_IDENTITY }), expires_at: new Date(expiry).toISOString(),
      });
      return { releaseId, binding, version };
    };
    try {
      if (googleBinding) {
        const { binding, hash } = googleBinding;
        if (!this.d.google) throw notAllowed('google_identity_unconfigured');
        if (credential.status !== 'active') throw notAllowed('credential_inactive');
        const at = this.d.now().getTime();
        for (const [key, until] of this.testRates) if (until <= at) this.testRates.delete(key);
        if (this.testRates.has(credentialId) || this.testRates.size >= 128) {
          throw new VaultError(429, 'credential.test_rate_limited', 'connection tests are rate limited');
        }
        this.testRates.set(credentialId, at + 10_000);
        const { rows } = await this.d.pool.query<{ project_id: string; group_id: string }>(
          `SELECT DISTINCT p.project_id, g.group_id FROM groups g
           CROSS JOIN LATERAL jsonb_array_elements_text(CASE WHEN $1::jsonb->>'projects' = 'all'
             THEN g.projects WHEN jsonb_typeof($1::jsonb->'projects') = 'array' THEN $1::jsonb->'projects' ELSE '[]' END) p(project_id)
           WHERE g.kind = 'native' AND (g.all_projects OR g.projects ? p.project_id)
             AND ($2::jsonb = '"all"'::jsonb OR $2::jsonb ? g.group_id)
           ORDER BY p.project_id, g.group_id LIMIT 256`, [JSON.stringify(credential.sharing), JSON.stringify(credential.groups)]);
        const scope = rows.find((row) => {
          try { this.d.google!.target(row, binding, delivery); return true; } catch { return false; }
        });
        if (!scope) throw notAllowed('google_target_not_shared');
        const minted = await this.d.google.mint(scope, binding, delivery, expires);
        const current = await this.d.secrets.credential(credentialId);
        if (current.status !== 'active' || !isDeepStrictEqual(current.sharing, credential.sharing) ||
            !hash.equals(this.d.secrets.binding(current).hash)) throw notAllowed('credential_changed');
        return await action(await push(GOOGLE_FIELD, 1, binding, { fields: { token: minted.token } }, minted.expiresAt));
      }
      if (oauth) {
        if (!this.d.oauth) throw unavailable();
        if (refresh) await this.d.oauth.ensureAccess(credentialId, 'test');
        const access = await this.d.oauth.withAccess(credentialId, expires, (access) =>
          push('access_token', access.version, access.binding, access.material, access.expiresAt));
        return await action(access);
      }
      const opened = await this.d.secrets.openForRelease({ credentialId });
      try {
        return await action(await push(opened.field, opened.version, opened.binding,
          material(opened.credential.type, opened.field, opened.value), expires));
      } finally {
        opened.value.fill(0);
      }
    } finally {
      const removed = await this.renewer.removeAtGateway(releaseId);
      // An unacknowledged delete stays `requested`: the renewal passes retry it.
      await this.d.pool.query(
        `UPDATE releases SET ended_at = COALESCE(ended_at, $2), removal_state = $3, removal_requested_at = $2,
           removal_settled_at = CASE WHEN $3 = 'acknowledged' THEN $2::timestamptz END WHERE id = $1`,
        [releaseId, this.d.now(), removed ? 'acknowledged' : 'requested']);
    }
  }

  async test(body: Partial<TestRequest>, actor: { kind: 'user'; id: string }): Promise<TestResponse> {
    if (typeof body?.credential_id !== 'string' || !ID.test(body.credential_id)) bad('credential_id');
    const credential = await this.d.secrets.credential(body.credential_id);
    const impl = typeImpl(credential.type);
    if (credential.type === 'api-key' || credential.type === 'secret' || credential.type === GOOGLE_IDENTITY || credential.type === AWS_KEYS) {
      impl.testRequest(this.d.secrets.binding(credential).binding, credential.config);
    }
    return this.withTestMaterial(credential.id, async ({ releaseId, binding, version }) => {
      const startedAt = this.d.now();
      const outcome = await this.d.gateway.test({ release_id: releaseId, request: impl.testRequest(binding, credential.config) });
      const result = classifyTest(outcome);
      if (result.ok && credential.type === 'mcp-oauth') {
        await this.d.oauth?.recordSuccessfulAccess(credential.id, version, startedAt);
      }
      await this.d.pool.query('UPDATE releases SET reason = $2 WHERE id = $1', [releaseId, result.ok ? 'ok' : result.error_class]);
      await audit(this.d.pool, {
        actor,
        action: 'credential.tested',
        resource_type: 'credential',
        resource_id: credential.id,
        group_id: null,
        runner_id: null,
        detail: { version, ok: result.ok, ...(result.error_class ? { error_class: result.error_class } : {}) },
      });
      this.d.log.info('credential tested', { credential_id: credential.id, ok: result.ok, error_class: result.error_class ?? null });
      return result;
    }, true);
  }
}
