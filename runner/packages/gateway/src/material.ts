import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { ClaimFence, MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { CREDENTIAL_TYPES } from '@runbook/runner-shared/credential-types';

export function materialValues(material: MaterialPush['material'] | undefined): string[] {
  if (!material) return [];
  return material.mcp_oauth ? [material.mcp_oauth.access_token] : Object.values(material.fields);
}

/**
 * The values of a release's secret fields (those of the credential types its
 * delivery serves, and OAuth access tokens), not identifiers such as a
 * username. Streamed model output is blocked on these.
 */
export function secretFieldValues(release: Pick<MaterialPush, 'delivery' | 'material'>): string[] {
  const { fields, mcp_oauth: oauth } = release.material;
  return [
    ...Object.values(CREDENTIAL_TYPES).filter((type) => type.deliveries.includes(release.delivery))
      .flatMap((type) => type.secretFields.map(({ name }) => fields[name] ?? '')),
    ...(release.delivery === 'model' && fields.access_token ? [fields.access_token] : []),
    // The vault splits an `aws-keys` pair into its halves.
    ...(release.delivery === 'proxy' ? [fields.access_key_id ?? '', fields.secret_access_key ?? ''] : []),
    ...(oauth ? [oauth.access_token] : []),
  ].filter((value) => value.length > 0);
}

/** How long retired values outlive the latest known expiry of their claim. */
const RETIRED_GRACE_MS = 630_000;
/** The longest a pushed release may live (`put` refuses a later expiry). */
const MAX_RELEASE_TTL_MS = 630_000;

interface Retired {
  // Bound to the same gateway instance and lifetime as exact-value redaction.
  session?: { id: string; attached: boolean };
  values: Set<string>;
  /** The subset that are secret fields (`secretFieldValues`). */
  secrets: Set<string>;
  until: number;
  timer?: NodeJS.Timeout;
}

export class MaterialStore {
  private readonly entries = new Map<string, { release: MaterialPush; timer: NodeJS.Timeout; abort: AbortController }>();
  private readonly oauthGenerations = new Map<string, { generation: number; timer: NodeJS.Timeout }>();
  private readonly oauthUses = new Map<string, { generation: number; version: number; at: number; timer: NodeJS.Timeout }>();
  private readonly revocations = new Map<string, NodeJS.Timeout>();
  private readonly ended = new Map<string, NodeJS.Timeout>();
  /**
   * Release IDs the vault deleted. A push of one of them that arrives later
   * (sent before the delete, delivered after it) is refused. Any such push
   * expires within MAX_RELEASE_TTL_MS of the delete, so the fence can too.
   */
  private readonly cancelled = new Map<string, NodeJS.Timeout>();
  private readonly steps = new Map<string, Set<string>>();
  /**
   * Values of releases removed while their claim lives on (e.g. the vault ended a
   * write release once its keyed write was confirmed). Kept per claim for output
   * redaction and response guards only, never for egress, so redaction cannot fail
   * open. Dropped when the claim ends, or RETIRED_GRACE_MS after the latest known
   * expiry of the claim (its capabilities seen here) or of its retired releases.
   */
  private readonly retired = new Map<string, Retired>();

  private readonly now: () => number;

  constructor(now: () => number = Date.now) {
    this.now = now;
  }

  get size(): number {
    return this.entries.size;
  }

  put(release: MaterialPush): void {
    if (release.claim_id !== undefined && release.generation !== undefined && release.runner_id !== undefined &&
        this.ended.has(sandboxIdForClaim({ sub: release.step_run_id, claim_id: release.claim_id,
          generation: release.generation, runner_id: release.runner_id }))) throw new RangeError('claim ended');
    if (this.revocations.has(release.credential_id)) throw new RangeError('credential revoked');
    if (this.cancelled.has(release.release_id)) throw new RangeError('release cancelled');
    const minimum = this.oauthGenerations.get(release.credential_id);
    if (minimum && (release.material.mcp_oauth?.generation ?? -1) < minimum.generation) {
      throw new RangeError('OAuth connection ended');
    }
    const ttl = Date.parse(release.expires_at) - this.now();
    if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_RELEASE_TTL_MS) throw new RangeError('invalid release expiry');
    const previous = this.get(release.release_id);
    let abort = new AbortController();
    if (previous && Date.parse(release.expires_at) >= Date.parse(previous.expires_at) &&
        isDeepStrictEqual({ ...previous, expires_at: release.expires_at }, release)) {
      const entry = this.entries.get(release.release_id)!;
      clearTimeout(entry.timer);
      abort = entry.abort;
    } else {
      this.delete(release.release_id);
    }
    const timer = setTimeout(() => this.delete(release.release_id), ttl).unref();
    this.entries.set(release.release_id, { release, timer, abort });
    const ids = this.steps.get(release.step_run_id) ?? new Set<string>();
    ids.add(release.release_id);
    this.steps.set(release.step_run_id, ids);
  }

  get(id: string): MaterialPush | undefined {
    const release = this.entries.get(id)?.release;
    if (release && Date.parse(release.expires_at) <= this.now()) {
      this.delete(id);
      return undefined;
    }
    return release;
  }

  signal(release: MaterialPush): AbortSignal {
    const stored = this.get(release.release_id);
    if (stored !== release) throw new RangeError('release unavailable');
    return this.entries.get(release.release_id)!.abort.signal;
  }

  active(claims: GrantClaims): boolean {
    return claims.kind === 'capability' && claims.exp * 1000 > this.now() && !this.ended.has(sandboxIdForClaim(claims));
  }

  endClaim(claims: ClaimFence): void {
    const id = sandboxIdForClaim(claims);
    for (const releaseId of this.steps.get(claims.sub) ?? []) {
      const release = this.get(releaseId);
      if (release?.claim_id === claims.claim_id && release.generation === claims.generation &&
          release.runner_id === claims.runner_id) this.delete(releaseId);
    }
    clearTimeout(this.ended.get(id));
    this.ended.set(id, setTimeout(() => this.ended.delete(id), 630_000).unref());
    clearTimeout(this.retired.get(id)?.timer);
    this.retired.delete(id);
  }

  prepareRedaction(claims: GrantClaims, releases: unknown): string | undefined {
    const live = this.forStep(claims);
    if (!Array.isArray(releases) || !live.some((r) => r.delivery === 'model') ||
        releases.length !== live.length || !live.every((r) => releases.includes(r.release_id))) return;
    const id = sandboxIdForClaim(claims);
    let entry = this.retired.get(id);
    if (entry?.session) return;
    if (!entry) this.retired.set(id, entry = { values: new Set(), secrets: new Set(), until: 0 });
    entry.session = { id: randomUUID(), attached: false };
    this.retain(id, entry, claims.exp * 1000);
    return entry.session.id;
  }

  attachSandbox(id: string) {
    const session = this.retired.get(id)?.session;
    if (session) session.attached = true;
  }

  canRedact(claims: GrantClaims, session: unknown, listener: boolean): boolean {
    if (session === undefined) return listener; // functions and older workers
    const registered = this.retiredEntry(claims)?.session;
    return Boolean(registered && registered.id === session && (registered.attached ? listener :
      this.forStep(claims).some((r) => r.delivery === 'model')));
  }

  /** Every value output from this claim must be redacted against: live and retired releases. */
  redactionValues(claims: GrantClaims): string[] {
    if (!this.active(claims)) return [];
    const live = this.forStep(claims).flatMap(({ material }) => materialValues(material));
    return [...live, ...this.retiredValues(claims)];
  }

  /** Values of this claim's retired releases (see `retired`). A read with a later capability extends retention. */
  retiredValues(claims: GrantClaims): string[] {
    return [...this.retiredEntry(claims)?.values ?? []];
  }

  /** Only the secret-field values of this claim's retired releases (see `secretFieldValues`). */
  retiredSecrets(claims: GrantClaims): string[] {
    return [...this.retiredEntry(claims)?.secrets ?? []];
  }

  private retiredEntry(claims: GrantClaims): Retired | undefined {
    if (!this.active(claims)) return undefined;
    const id = sandboxIdForClaim(claims);
    const entry = this.retired.get(id);
    if (entry) this.retain(id, entry, claims.exp * 1000);
    return entry;
  }

  private retain(id: string, entry: Retired, until: number): void {
    if (entry.timer && until <= entry.until) return;
    entry.until = Math.max(entry.until, until);
    clearTimeout(entry.timer);
    entry.timer = setTimeout(() => {
      if (this.retired.get(id) === entry) this.retired.delete(id);
    }, Math.max(0, entry.until + RETIRED_GRACE_MS - this.now())).unref();
  }

  forStep(claims: GrantClaims): MaterialPush[] {
    const releases: MaterialPush[] = [];
    if (!this.active(claims)) return releases;
    for (const id of this.steps.get(claims.sub) ?? []) {
      const release = this.get(id);
      if (release && !release.assistant && release.claim_id === claims.claim_id && release.generation === claims.generation &&
          release.runner_id === claims.runner_id) releases.push(release);
    }
    return releases;
  }

  /** The vault withdrew this release: drop it and refuse any later push of the same ID. */
  cancel(id: string): boolean {
    clearTimeout(this.cancelled.get(id));
    this.cancelled.set(id, setTimeout(() => this.cancelled.delete(id), MAX_RELEASE_TTL_MS).unref());
    return this.delete(id);
  }

  delete(id: string): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    clearTimeout(entry.timer);
    const step = entry.release.step_run_id;
    const ids = this.steps.get(step);
    ids?.delete(id);
    if (ids?.size === 0) this.steps.delete(step);
    this.entries.delete(id);
    entry.abort.abort();
    this.retire(entry.release);
    return true;
  }

  private retire(release: MaterialPush): void {
    if (release.claim_id === undefined || release.generation === undefined || release.runner_id === undefined) return;
    const claim = sandboxIdForClaim({ sub: release.step_run_id, claim_id: release.claim_id,
      generation: release.generation, runner_id: release.runner_id });
    if (this.ended.has(claim)) return;
    const values = materialValues(release.material);
    if (!values.length) return;
    let entry = this.retired.get(claim);
    if (!entry) this.retired.set(claim, entry = { values: new Set(), secrets: new Set(), until: 0 });
    for (const value of values) entry.values.add(value);
    for (const value of secretFieldValues(release)) entry.secrets.add(value);
    const expiry = Date.parse(release.expires_at);
    this.retain(claim, entry, Math.max(this.now(), Number.isFinite(expiry) ? expiry : 0));
  }

  noteOAuthUse(release: MaterialPush): void {
    const oauth = release.material.mcp_oauth;
    if (!oauth || this.get(release.release_id) !== release) return;
    const key = release.credential_id;
    const previous = this.oauthUses.get(key);
    if (previous && (previous.generation > oauth.generation ||
        (previous.generation === oauth.generation && previous.version > oauth.token_version))) return;
    clearTimeout(previous?.timer);
    this.oauthUses.set(key, { generation: oauth.generation, version: oauth.token_version, at: this.now(),
      timer: setTimeout(() => this.oauthUses.delete(key), 300_000).unref() });
  }

  lastOAuthUse(id: string, generation: number, version: number): number | null {
    const use = this.oauthUses.get(id);
    return use?.generation === generation && use.version === version ? use.at : null;
  }

  revokeCredential(id: string): void {
    clearTimeout(this.oauthUses.get(id)?.timer);
    this.oauthUses.delete(id);
    clearTimeout(this.revocations.get(id));
    // Fence any live grant that could have been issued before revocation.
    this.revocations.set(id, setTimeout(() => this.revocations.delete(id), 630_000).unref());
    for (const { release } of this.entries.values()) {
      if (release.credential_id === id) this.delete(release.release_id);
    }
  }

  fenceOAuth(id: string, generation: number): void {
    const previous = this.oauthGenerations.get(id);
    if (previous && previous.generation > generation) return;
    clearTimeout(previous?.timer);
    const timer = setTimeout(() => this.oauthGenerations.delete(id), 630_000).unref();
    this.oauthGenerations.set(id, { generation, timer });
    const use = this.oauthUses.get(id);
    if (use && use.generation < generation) {
      clearTimeout(use.timer);
      this.oauthUses.delete(id);
    }
    for (const { release } of this.entries.values()) {
      if (release.credential_id === id && (release.material.mcp_oauth?.generation ?? -1) < generation) {
        this.delete(release.release_id);
      }
    }
  }

  clear(): void {
    for (const { timer } of this.oauthGenerations.values()) clearTimeout(timer);
    this.oauthGenerations.clear();
    for (const { timer } of this.oauthUses.values()) clearTimeout(timer);
    this.oauthUses.clear();
    for (const timer of this.revocations.values()) clearTimeout(timer);
    this.revocations.clear();
    for (const timer of this.ended.values()) clearTimeout(timer);
    this.ended.clear();
    for (const timer of this.cancelled.values()) clearTimeout(timer);
    this.cancelled.clear();
    for (const id of this.entries.keys()) this.delete(id);
    for (const { timer } of this.retired.values()) clearTimeout(timer);
    this.retired.clear();
  }
}
