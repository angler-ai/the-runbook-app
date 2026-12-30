import type { GoogleIdentity } from './google-identity.ts';
import { GOOGLE_FIELD, GOOGLE_IDENTITY } from './types/google-identity.ts';
// Grant renewal (design §7.5): the vault renews each live release's grant
// at 70% of its lifetime with its own release token. When the core refuses
// (the claim moved on: taken over, cancelled, lapsed), the secret can no
// longer be opened, or the credential was revoked, the release ends: the
// gateway drops the material, the core records the revocation, and nothing
// is renewed again. Transient failures retry until the grant expires, and the
// gateway drops material at expiry on its own (fail closed).
//
// Removal is durable: the row records `removal_state = 'requested'` before
// the gateway is asked to drop the material, and every pass retries
// unacknowledged removals (also after a restart) until the gateway answers
// ('acknowledged') or the material can no longer exist there ('expired').
import type pg from 'pg';
import { retryDelay } from '@runbook/runner-shared/retry';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { ClaimFence } from '@runbook/runner-shared/contracts/internal';
import type { Delivery, GrantClaims } from '@runbook/runner-shared/contracts/core';
import { errorFields, type Logger } from '@runbook/runner-shared/log';
import { audit } from './audit.ts';
import type { CoreGrants } from './core.ts';
import { VaultError } from './errors.ts';
import type { GatewayClient } from './gateway.ts';
import { ATTACHED_VERTEX_PREFIX } from '@runbook/runner-shared/vertex-binding';
import { checkRunnerPolicy, denialReason, notAllowed, ReleaseDenied } from './policy.ts';
import type { OAuthAccessService } from './oauth/access.ts';
import { unavailable } from './oauth/state.ts';
import type { SecretStore } from './secrets.ts';
import { groupAllowed, material } from './types/index.ts';
import { ATTACHED_VERTEX_FIELD, checkVertexPolicy, type VertexIdentity } from './vertex-identity.ts';

export const RENEW_AT_FRACTION = 0.7;
/**
 * After a removal is requested, material can survive at the gateway at most
 * its longest lifetime (630 s, enforced by the gateway) plus a push still in
 * flight (the gateway client's 15 s timeout). Past that, retrying is moot.
 */
export const REMOVAL_BOUND_MS = 630_000 + 15_000;
const LOOKUP_DELAYS_MS = [100, 400];
const TRANSIENT = new Set(['core.unavailable', 'release.gateway_unavailable', 'oauth.refresh_retry', 'secret_manager.retry', 'vertex.adc_retry']);

export interface LiveRelease {
  releaseId: string;
  stepRunId: string;
  credentialId: string;
  credentialVersion: number;
  field: string;
  delivery: Delivery;
  /** The capability's claims the release was made under. */
  claims: Pick<
    GrantClaims,
    'claim_id' | 'generation' | 'runner_id' | 'group_id' | 'agent_id' | 'agent_version' | 'project_id'
  >;
  vertexClaims?: Pick<GrantClaims, 'reach' | 'model_profile' | 'model_id' | 'connections'>;
  /** Unix seconds. */
  issuedAt: number;
  expiresAt: number;
  materialExpiry?: number;
  gatewayEpoch?: string | undefined;
  retry?: { at: number; failures: number };
  /** An end whose database record failed: the next pass ends it again instead of renewing it. */
  ending?: { reason: string; status: 'revoked' | 'expired' };
}

/** What a restarted vault found among the live rows (see `loadLive`). */
export interface LoadedReleases {
  /** Tracked for renewal. */
  loaded: number;
  /** Their credential is gone: ended at once. */
  skipped: number;
  /** Tracked although the credential lookup kept failing; renewal retries it. */
  failed: number;
  /** Pushed (or about to be) when the previous vault stopped, never handed to a worker: withdrawn. */
  withdrawn: number;
}

export function renewAtMs(issuedAt: number, expiresAt: number): number {
  return (issuedAt + RENEW_AT_FRACTION * (expiresAt - issuedAt)) * 1000;
}

export interface RenewerDeps {
  pool: pg.Pool;
  core: CoreGrants;
  gateway: GatewayClient;
  secrets: SecretStore;
  oauth?: OAuthAccessService;
  vertex?: VertexIdentity;
  google?: GoogleIdentity;
  now: () => Date;
  log: Logger;
}

export class Renewer {
  private readonly live = new Map<string, LiveRelease>();
  private readonly probes = new Map<string, { next: number; delay: number }>();
  /** Releases being ended right now (`end` runs once per release at a time). */
  private readonly ending = new Set<string>();
  /** Backoff for removals the gateway has not acknowledged, by release ID. */
  private readonly removals = new Map<string, { at: number; failures: number }>();
  private readonly d: RenewerDeps;
  private running: Promise<void> | undefined;

  constructor(deps: RenewerDeps) {
    this.d = deps;
  }

  track(release: LiveRelease): void {
    this.live.set(release.releaseId, release);
  }

  get size(): number {
    return this.live.size;
  }

  /**
   * After a restart: pick up releases still live in the database and renew
   * them at once. A credential lookup that fails is retried; a release is
   * never dropped because of a transient error, only when its credential is
   * gone. Assumes one vault process (the runner deploys it with `Recreate`),
   * so a row still `pending` delivery was left by the stopped process.
   */
  async loadLive(): Promise<LoadedReleases> {
    const counts: LoadedReleases = { loaded: 0, skipped: 0, failed: 0, withdrawn: 0 };
    const { rows } = await this.d.pool.query<{
      id: string;
      step_run_id: string;
      credential_id: string;
      credential_version: number;
      delivery: Delivery;
      claim_id: string;
      generation: number;
      runner_id: string;
      group_id: string;
      agent_id: string;
      agent_version: string;
      project_id: string;
      field: string | null;
      delivery_state: 'pending' | 'acknowledged' | null;
      created_at: Date;
      expires_at: Date;
    }>(`SELECT * FROM releases WHERE status = 'live' AND expires_at > $1 AND NOT (claim_id IS NULL AND step_run_id LIKE 'assistant:%')`, [this.d.now()]);
    for (const r of rows) {
      if (r.delivery_state === 'pending') {
        await this.withdrawUndelivered(r.id, r.step_run_id, r.credential_id, r.group_id, r.runner_id);
        counts.withdrawn++;
        continue;
      }
      const release: LiveRelease = {
        releaseId: r.id,
        stepRunId: r.step_run_id,
        credentialId: r.credential_id,
        credentialVersion: r.credential_version,
        field: r.field ?? 'key',
        delivery: r.delivery,
        claims: {
          claim_id: r.claim_id,
          generation: r.generation,
          runner_id: r.runner_id,
          group_id: r.group_id,
          agent_id: r.agent_id,
          agent_version: r.agent_version,
          project_id: r.project_id,
        },
        issuedAt: 0,
        expiresAt: Math.floor(r.expires_at.getTime() / 1000),
      };
      const lookup = r.field === ATTACHED_VERTEX_FIELD && r.credential_id.startsWith(ATTACHED_VERTEX_PREFIX)
        ? 'found' : await this.lookupCredential(r.credential_id);
      this.track(release);
      if (lookup === 'missing') {
        counts.skipped++;
        await this.end(release, 'credential.not_found', 'revoked').catch((error: unknown) =>
          this.d.log.error('could not end a release whose credential is gone', { release_id: r.id, ...errorFields(error) }));
      } else if (lookup === 'failed') {
        counts.failed++;
        this.d.log.warn('credential lookup failed for a live release; renewal will retry', { release_id: r.id, credential_id: r.credential_id });
      } else counts.loaded++;
    }
    return counts;
  }

  private async lookupCredential(id: string): Promise<'found' | 'missing' | 'failed'> {
    for (let attempt = 0; ; attempt++) {
      try {
        await this.d.secrets.credential(id);
        return 'found';
      } catch (error) {
        if (error instanceof VaultError && error.code === 'credential.not_found') return 'missing';
        const delay = LOOKUP_DELAYS_MS[attempt];
        if (delay === undefined) return 'failed';
        await new Promise((resolve) => setTimeout(resolve, delay));
      }
    }
  }

  /** A row left `pending` delivery by a stopped vault: no worker got its ID, so withdraw it like a failed push. */
  private async withdrawUndelivered(id: string, stepRunId: string, credentialId: string, groupId: string | null, runnerId: string | null) {
    const reason = 'delivery_uncertain';
    try {
      await this.withdraw(id, reason, true);
      await this.d.core.revoked(stepRunId, credentialId, reason).catch((error: unknown) =>
        this.d.log.error('could not record the revocation in the core', { release_id: id, ...errorFields(error) }));
      await audit(this.d.pool, {
        actor: { kind: 'process', id: 'vault' }, action: 'credential.release_failed', resource_type: 'credential',
        resource_id: credentialId, group_id: groupId, runner_id: runnerId, detail: { release_id: id, step_run_id: stepRunId, reason },
      });
    } catch (error) {
      this.d.log.error('could not withdraw an undelivered release', { release_id: id, ...errorFields(error) });
    }
  }

  /**
   * Mark a release that never stood (its push failed, or its outcome is
   * unknown) as failed and, if material may have reached the gateway, remove
   * it there by release ID. An unacknowledged removal stays `requested` for
   * the next passes to retry.
   */
  async withdraw(releaseId: string, reason: string, remove: boolean): Promise<void> {
    const now = this.d.now();
    await this.d.pool.query(
      `UPDATE releases SET status = 'failed', ended_at = COALESCE(ended_at, $2), reason = $3,
         removal_state = CASE WHEN $4 THEN 'requested' ELSE removal_state END,
         removal_requested_at = CASE WHEN $4 THEN COALESCE(removal_requested_at, $2) ELSE removal_requested_at END
       WHERE id = $1`, [releaseId, now, reason, remove],
    ).catch((error: unknown) => this.d.log.error('could not mark the release failed', { release_id: releaseId, ...errorFields(error) }));
    if (remove && await this.removeAtGateway(releaseId)) await this.settleRemoval(releaseId, 'acknowledged');
  }

  /** Ask the gateway to drop one release. False when it did not acknowledge (logged). */
  async removeAtGateway(releaseId: string): Promise<boolean> {
    try {
      await this.d.gateway.remove(releaseId);
      return true;
    } catch (error) {
      this.d.log.error('could not delete material at the gateway', { release_id: releaseId, ...errorFields(error) });
      return false;
    }
  }

  /** Record a requested removal's outcome once. True if this call recorded it. */
  private async settleRemoval(releaseId: string, state: 'acknowledged' | 'expired'): Promise<boolean> {
    try {
      const { rowCount } = await this.d.pool.query(
        `UPDATE releases SET removal_state = $2, removal_settled_at = $3 WHERE id = $1 AND removal_state = 'requested'`,
        [releaseId, state, this.d.now()]);
      return rowCount === 1;
    } catch (error) {
      this.d.log.error('could not record the material removal', { release_id: releaseId, ...errorFields(error) });
      return false;
    }
  }

  /** Retry the removals the gateway has not acknowledged, oldest first, until acknowledged or moot. */
  private async retryRemovals(): Promise<void> {
    const { rows } = await this.d.pool.query<{
      id: string; step_run_id: string; credential_id: string; credential_version: number;
      group_id: string | null; runner_id: string | null; reason: string | null; removal_requested_at: Date;
    }>(`SELECT id, step_run_id, credential_id, credential_version, group_id, runner_id, reason, removal_requested_at
        FROM releases WHERE removal_state = 'requested' ORDER BY removal_requested_at LIMIT 100`);
    const pending = new Set(rows.map((row) => row.id));
    for (const id of this.removals.keys()) if (!pending.has(id)) this.removals.delete(id);
    for (const row of rows) {
      if (this.ending.has(row.id)) continue;
      const now = this.d.now().getTime();
      const entry = (action: string, removal: string) => audit(this.d.pool, {
        actor: { kind: 'process', id: 'vault' }, action, resource_type: 'credential', resource_id: row.credential_id,
        group_id: row.group_id, runner_id: row.runner_id,
        detail: { release_id: row.id, step_run_id: row.step_run_id, version: row.credential_version, reason: row.reason, removal },
      });
      try {
        if (now >= row.removal_requested_at.getTime() + REMOVAL_BOUND_MS) {
          this.removals.delete(row.id);
          if (await this.settleRemoval(row.id, 'expired')) {
            this.d.log.warn('material removal never acknowledged; it has expired at the gateway', { release_id: row.id });
            await entry('credential.removal_expired', 'expired');
          }
          continue;
        }
        const retry = this.removals.get(row.id);
        if (retry && retry.at > now) continue;
        if (await this.removeAtGateway(row.id)) {
          this.removals.delete(row.id);
          if (await this.settleRemoval(row.id, 'acknowledged')) {
            this.d.log.info('material removal acknowledged', { release_id: row.id });
            await entry('credential.removal_acknowledged', 'acknowledged');
          }
        } else {
          const failures = (retry?.failures ?? 0) + 1;
          this.removals.set(row.id, { failures, at: now + retryDelay(failures - 1, 5_000, 60_000) });
        }
      } catch (error) {
        this.d.log.error('could not retry a material removal', { release_id: row.id, ...errorFields(error) });
      }
    }
  }

  /** Renew what is due and end what was revoked. One pass at a time. */
  runDue(): Promise<void> {
    this.running ??= this.pass().finally(() => {
      this.running = undefined;
    });
    return this.running;
  }

  async endClaim(claim: ClaimFence, reason: string): Promise<void> {
    // The claim's releases end (durably, with retried removals) even when the gateway's claim fence fails.
    const fence = await this.d.gateway.endClaim(claim).then(() => undefined, (error: unknown) => error);
    const id = sandboxIdForClaim(claim);
    await Promise.all([...this.live.values()].filter((release) =>
      sandboxIdForClaim({ sub: release.stepRunId, ...release.claims }) === id)
      .map((release) => this.end(release, reason, 'revoked').catch((error: unknown) =>
        this.d.log.error('could not record claim release end', { release_id: release.releaseId, ...errorFields(error) }),
      )));
    if (fence !== undefined) throw fence;
  }

  async oauthRejected(claim: GrantClaims, releaseId: string, tokenVersion: number): Promise<void> {
    const release = this.live.get(releaseId);
    if (!release || release.field !== 'access_token' || release.stepRunId !== claim.sub ||
        release.claims.claim_id !== claim.claim_id || release.claims.generation !== claim.generation ||
        release.claims.runner_id !== claim.runner_id || release.expiresAt * 1000 <= this.d.now().getTime()) throw unavailable();
    await this.renew(release, tokenVersion);
  }

  private async checkClaim(claim: ClaimFence): Promise<boolean> {
    const { sub, claim_id, runner_id, generation } = claim;
    try {
      await this.d.core.grant(sub, { kind: 'capability', claim_id, runner_id, generation }, claim);
    } catch (error) {
      if (!(error instanceof VaultError) || (error.status !== 403 && error.status !== 409)) return false;
      await this.endClaim(claim, error.code);
    }
    return true;
  }

  private async pass(): Promise<void> {
    // Single-call releases have no grant to renew. The gateway also expires
    // them locally if runner-api died before it could request removal.
    await this.d.pool.query(`UPDATE releases SET status='expired',ended_at=expires_at
      WHERE status='live' AND claim_id IS NULL AND step_run_id LIKE 'assistant:%' AND expires_at <= $1`, [this.d.now()])
      .catch(() => this.d.log.error('could not expire assistant releases'));
    await this.retryRemovals().catch((error: unknown) =>
      this.d.log.error('could not read pending material removals', errorFields(error)));
    if (this.live.size === 0) {
      this.probes.clear();
      return;
    }
    // One probe per pass, independent of the number of live releases.
    // An unreachable gateway cannot use new material, so defer the grant
    // requests until it is back.
    let epoch: string | undefined;
    let gatewayAvailable = true;
    try {
      epoch = await this.d.gateway.epoch();
    } catch {
      gatewayAvailable = false;
    }
    const ids = [...new Set([...this.live.values()].map((r) => r.credentialId))];
    const { rows } = await this.d.pool.query<{ id: string }>(
      `SELECT id FROM credentials WHERE id = ANY($1) AND status IN ('revoked', 'reconnect_required')`,
      [ids],
    );
    const revoked = new Set(rows.map((r) => r.id));
    const claims = new Map<string, ClaimFence>();
    for (const item of this.live.values()) {
      const claim = { sub: item.stepRunId, ...item.claims };
      if (!revoked.has(item.credentialId)) claims.set(sandboxIdForClaim(claim), claim);
    }
    for (const id of this.probes.keys()) if (!claims.has(id)) this.probes.delete(id);
    for (const [id, claim] of claims) {
      const now = this.d.now().getTime();
      const previous = this.probes.get(id);
      if (!gatewayAvailable || (previous && previous.next > now)) continue;
      const delay = Math.min(60_000, (previous?.delay ?? 5_000) * 2);
      let checked = false;
      try {
        checked = await this.checkClaim(claim);
      } catch (error) {
        this.d.log.error('could not end a moved claim', errorFields(error));
      }
      this.probes.set(id, { next: now + (checked ? delay : retryDelay(0, delay, delay)), delay });
    }
    const now = this.d.now().getTime();
    for (const release of [...this.live.values()]) {
      // One release's failure (an audit entry that can't be written, the
      // database) never stops the others from being renewed or ended.
      try {
        if (release.ending) {
          await this.end(release, release.ending.reason, release.ending.status);
          continue;
        }
        if (release.field === ATTACHED_VERTEX_FIELD) {
          try {
            await checkVertexPolicy(this.d.vertex, this.d.pool, { ...release.claims, ...release.vertexClaims }, release.credentialId, release.delivery);
          } catch (error) {
            if (!(error instanceof VaultError) || error.code !== 'release.not_allowed') throw error;
            await this.end(release, error.code, 'revoked', denialReason(error));
            continue;
          }
        }
        if (revoked.has(release.credentialId)) await this.end(release, 'credential.revoked', 'revoked');
        else if (now >= release.expiresAt * 1000 && (!gatewayAvailable || release.retry !== undefined)) {
          await this.end(release, 'grant.expired', 'expired');
        } else if (gatewayAvailable && (!release.retry || release.retry.at <= now) &&
            ((epoch !== undefined && epoch !== release.gatewayEpoch) ||
             now >= renewAtMs(release.issuedAt, Math.min(release.expiresAt, (release.materialExpiry ?? Infinity) / 1000)))) {
          await this.renew(release);
        }
      } catch (e) {
        this.d.log.error('could not renew or end a release', { release_id: release.releaseId, ...errorFields(e) });
      }
    }
  }

  private async renew(r: LiveRelease, observedVersion?: number): Promise<void> {
    const c = r.claims;
    try {
      const { claims } = await this.d.core.grant(
        r.stepRunId,
        {
          kind: 'credential',
          claim_id: c.claim_id,
          generation: c.generation,
          runner_id: c.runner_id,
          credential_id: r.credentialId,
          credential_version: r.credentialVersion,
          delivery: r.delivery,
        },
        { ...c, credential_id: r.credentialId, credential_version: r.credentialVersion, delivery: r.delivery },
        r.expiresAt * 1000,
      );
      if (r.field === ATTACHED_VERTEX_FIELD) {
        if (!this.d.vertex) throw notAllowed('vertex_unconfigured');
        const { binding, serviceAccount } = await checkVertexPolicy(this.d.vertex, this.d.pool, claims, r.credentialId, r.delivery);
        const access = await this.d.vertex.access(serviceAccount, claims.exp * 1000);
        const current = await checkVertexPolicy(this.d.vertex, this.d.pool, claims, r.credentialId, r.delivery);
        if (current.binding.endpoint !== binding.endpoint) throw notAllowed('vertex_endpoint_changed');
        r.gatewayEpoch = await this.d.gateway.push({
          release_id: r.releaseId, step_run_id: r.stepRunId, claim_id: claims.claim_id, generation: claims.generation,
          runner_id: claims.runner_id, credential_id: r.credentialId, delivery: r.delivery, binding: { ...binding },
          material: access.material, expires_at: new Date(access.expiresAt).toISOString(),
        });
        r.materialExpiry = access.expiresAt;
        r.vertexClaims = claims;
      } else if (r.field === GOOGLE_FIELD) {
        const credential = await this.d.secrets.credential(r.credentialId);
        if (!this.d.google) throw notAllowed('google_identity_unconfigured');
        if (credential.type !== GOOGLE_IDENTITY) throw notAllowed('credential_type_changed');
        await checkRunnerPolicy(this.d.pool, claims, credential, r.delivery);
        const { binding } = this.d.secrets.binding(credential);
        this.d.google.target(claims, binding, r.delivery);
        r.gatewayEpoch = await this.d.gateway.push({
          release_id: r.releaseId, step_run_id: r.stepRunId, claim_id: claims.claim_id, generation: claims.generation,
          runner_id: claims.runner_id, credential_id: r.credentialId, delivery: r.delivery,
          credential_type: GOOGLE_IDENTITY, binding, material: { fields: {} },
          expires_at: new Date(claims.exp * 1000).toISOString(),
        });
      } else if (r.field === 'access_token') {
        if (!this.d.oauth) throw unavailable();
        await this.d.oauth.ensureAccess(r.credentialId, 'renewal', observedVersion);
        await this.d.core.grant(r.stepRunId, {
          kind: 'capability', claim_id: c.claim_id, generation: c.generation, runner_id: c.runner_id,
        }, c);
        r.materialExpiry = await this.d.oauth.withAccess(r.credentialId, claims.exp * 1000, async (access, db) => {
          if (access.generation !== r.credentialVersion) throw unavailable();
          await checkRunnerPolicy(db, claims, await this.d.secrets.credential(r.credentialId, db), r.delivery);
          r.gatewayEpoch = await this.d.gateway.push({
            release_id: r.releaseId, step_run_id: r.stepRunId, claim_id: claims.claim_id, generation: claims.generation,
            runner_id: claims.runner_id, credential_id: r.credentialId, delivery: r.delivery, binding: access.binding,
            material: access.material, expires_at: new Date(access.expiresAt).toISOString(),
          });
          return access.expiresAt;
        });
      } else {
        const opened = await this.d.secrets.openForRelease({
          credentialId: r.credentialId,
          field: r.field,
          pinnedVersion: r.credentialVersion,
          authorize: (credential) => checkRunnerPolicy(this.d.pool, claims, credential, r.delivery),
        });
        try {
          await checkRunnerPolicy(this.d.pool, claims, await this.d.secrets.credential(r.credentialId), r.delivery);
          if (!groupAllowed(opened.groups, c.group_id)) throw notAllowed('group_not_allowed');
          r.gatewayEpoch = await this.d.gateway.push({
            release_id: r.releaseId,
            step_run_id: r.stepRunId,
            claim_id: claims.claim_id,
            generation: claims.generation,
            runner_id: claims.runner_id,
            credential_id: r.credentialId,
            delivery: r.delivery,
            credential_type: opened.credential.type,
            binding: opened.binding,
            material: material(opened.credential.type, opened.field, opened.value),
            expires_at: new Date(claims.exp * 1000).toISOString(),
          });
        } finally {
          opened.value.fill(0);
        }
      }
      delete r.retry;
      r.issuedAt = claims.iat;
      r.expiresAt = claims.exp;
      await this.d.pool.query(`UPDATE releases SET expires_at = $2, renewed_at = $3, grant_jti = $4 WHERE id = $1`, [
        r.releaseId,
        new Date(claims.exp * 1000),
        this.d.now(),
        claims.jti,
      ]);
      this.d.log.debug('grant renewed', { release_id: r.releaseId, step_run_id: r.stepRunId, expires_at: claims.exp });
    } catch (e) {
      const code = e instanceof VaultError ? e.code : 'internal';
      if (TRANSIENT.has(code) || code === 'internal') {
        this.d.log.warn('grant renewal failed; will retry', { release_id: r.releaseId, ...errorFields(e) });
        const now = this.d.now().getTime();
        const failures = (r.retry?.failures ?? 0) + 1;
        r.retry = { failures, at: now + retryDelay(failures - 1, 5_000, 60_000) };
        if (now >= r.expiresAt * 1000) await this.end(r, 'grant.expired', 'expired');
        return;
      }
      await this.end(r, code, 'revoked', e instanceof ReleaseDenied ? e.reason : undefined);
    }
  }

  /**
   * End a release now: record the removal as requested, drop the material at
   * the gateway, tell the core, audit it. If the record cannot be written the
   * release stays tracked and the next pass ends it again; a removal the
   * gateway does not acknowledge is retried by later passes. The audit action
   * says which: `credential.revoked` (removal acknowledged) or
   * `credential.revocation_requested` (removal pending). Throws if it can't
   * be recorded or audited.
   */
  async end(r: LiveRelease, reason: string, status: 'revoked' | 'expired', denial?: string): Promise<void> {
    if (this.live.get(r.releaseId) !== r || this.ending.has(r.releaseId)) return;
    this.ending.add(r.releaseId);
    try {
      const now = this.d.now();
      const recorded = await this.d.pool.query(
        `UPDATE releases SET status = $2, ended_at = COALESCE(ended_at, $3), reason = $4,
           removal_state = 'requested', removal_requested_at = COALESCE(removal_requested_at, $3)
         WHERE id = $1`, [r.releaseId, status, now, reason],
      ).then(() => undefined, (error: unknown) => error ?? new Error('release update failed'));
      // Drop the material whether or not the record was written: fail closed.
      const removed = await this.removeAtGateway(r.releaseId);
      if (recorded !== undefined) {
        r.ending = { reason, status };
        throw recorded;
      }
      this.live.delete(r.releaseId);
      const acknowledged = removed && await this.settleRemoval(r.releaseId, 'acknowledged');
      await this.d.core.revoked(r.stepRunId, r.credentialId, reason).catch((e: unknown) =>
        this.d.log.error('could not record the revocation in the core', { release_id: r.releaseId, ...errorFields(e) }),
      );
      await audit(this.d.pool, {
        actor: { kind: 'process', id: 'vault' },
        action: acknowledged ? 'credential.revoked' : 'credential.revocation_requested',
        resource_type: 'credential',
        resource_id: r.credentialId,
        group_id: r.claims.group_id,
        runner_id: r.claims.runner_id,
        detail: { release_id: r.releaseId, step_run_id: r.stepRunId, version: r.credentialVersion, reason, status,
          removal: acknowledged ? 'acknowledged' : 'requested', ...(denial !== undefined && { denial_reason: denial }) },
      });
      this.d.log.info('release ended', { release_id: r.releaseId, step_run_id: r.stepRunId, reason,
        ...(denial !== undefined && { denial_reason: denial }), removal: acknowledged ? 'acknowledged' : 'requested' });
    } finally {
      this.ending.delete(r.releaseId);
    }
  }
}
