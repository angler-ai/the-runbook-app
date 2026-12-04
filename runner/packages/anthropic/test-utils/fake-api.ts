// An in-memory AnthropicApi for tests: what the runner-api internal routes
// (Task 3) would store, kept in maps so tests can assert on it.
import type {
  AnthropicApi, AnthropicAuditEvent, AnthropicSessionRow, AnthropicStep, ClaimedSession, ClaimEnvironmentBody, ClaimOwnerBody,
  ExpiredSession, PendingEnvironment, RecordAgentBody, RecordEnvironmentBody, RunnerState, SessionLookup, SettleSessionBody,
  SupersedeBody,
} from '../src/types.ts';
import { environmentHash } from '../src/environments.ts';

const SELF_HOSTED_HASH = environmentHash({ type: 'self_hosted' });
const conflict = (code: string) => Object.assign(new Error(code), { status: 409, code });
const rowKey = (row: Pick<AnthropicSessionRow, 'step_run_id' | 'claim_id'>) => `${row.step_run_id}/${row.claim_id}`;

/**
 * Session rows by `step_run_id/claim_id`, as runner-api keys them (one session
 * per claim). A bare step run ID stands for that step's newest row, so tests
 * that run one claim per step can read and seed rows by step.
 */
export class SessionRows extends Map<string, AnthropicSessionRow> {
  private readonly newest = new Map<string, string>();
  resolve(key: string): string {
    return key.includes('/') ? key : this.newest.get(key) ?? `${key}/`;
  }
  override get(key: string) { return super.get(this.resolve(key)); }
  override has(key: string) { return super.has(this.resolve(key)); }
  override delete(key: string) { return super.delete(this.resolve(key)); }
  /** Stores the row under its own step and claim, whatever the key says. */
  override set(_key: string, row: AnthropicSessionRow) {
    const key = rowKey(row);
    if (!super.has(key)) this.newest.set(row.step_run_id, key);
    return super.set(key, row);
  }
  /** Every row of one step run, oldest claim first. */
  ofStep(stepRunId: string): AnthropicSessionRow[] {
    return [...this.values()].filter((row) => row.step_run_id === stepRunId);
  }
}

/** A map keyed like the session rows (a bare step run ID is its newest row). */
class ByRow<V> extends Map<string, V> {
  private readonly rows: SessionRows;
  constructor(rows: SessionRows) {
    super();
    this.rows = rows;
  }
  override get(key: string) { return super.get(this.rows.resolve(key)); }
  override has(key: string) { return super.has(this.rows.resolve(key)); }
  override set(key: string, value: V) { return super.set(this.rows.resolve(key), value); }
}

export class FakeAnthropicApi implements AnthropicApi {
  readonly steps = new Map<string, AnthropicStep>();
  readonly agents = new Map<string, RecordAgentBody>();
  readonly environments = new Map<string, RecordEnvironmentBody>();
  readonly sessions = new SessionRows();
  readonly audits: AnthropicAuditEvent[] = [];
  readonly states: { runnerId: string; state: RunnerState }[] = [];
  readonly calls: string[] = [];

  /** What each step view request carried besides the step and claim. */
  readonly stepRequests: { capability: string; profile?: string }[] = [];

  async step(stepRunId: string, claimId: string, capability: string, profile?: string): Promise<AnthropicStep> {
    this.calls.push(`step ${stepRunId}`);
    this.stepRequests.push({ capability, ...(profile && { profile }) });
    const step = this.steps.get(`${stepRunId}/${claimId}`);
    if (!step) throw new Error(`no step ${stepRunId}`);
    return structuredClone(step);
  }

  readonly verifiedModels: { stepRunId: string; claimId: string; capability: string; profile: string; verification: string }[] = [];

  async verifyModel(stepRunId: string, claimId: string, capability: string, profile: string, verification: string): Promise<void> {
    this.verifiedModels.push({ stepRunId, claimId, capability, profile, verification });
  }

  async recordAgent(versionId: string, body: RecordAgentBody): Promise<void> {
    this.calls.push(`recordAgent ${versionId}`);
    this.agents.set(versionId, { ...body });
  }

  async recordEnvironment(versionId: string, body: RecordEnvironmentBody): Promise<void> {
    this.calls.push(`recordEnvironment ${versionId}`);
    this.environments.set(`${versionId}/${body.provider_id}`, { ...body });
    this.creations.delete(body.provider_id);
  }

  /** Environments in use whose queue is missing or unbound (`ma_environment_id` filled in from what was recorded). */
  readonly pending: PendingEnvironment[] = [];
  /** Queue IDs whose key is bound (they leave the pending list). */
  readonly bound = new Set<string>();
  /** Creation claims held, by provider. */
  readonly creations = new Map<string, string>();

  async pendingEnvironments(): Promise<PendingEnvironment[]> {
    this.calls.push('pendingEnvironments');
    return this.pending.map((row) => ({ ...row,
      ma_environment_id: this.environments.get(`${row.environment_version_id}/${row.provider_id}`)?.ma_environment_id ??
        row.ma_environment_id }))
      .filter((row) => !row.ma_environment_id || !this.bound.has(row.ma_environment_id));
  }

  /**
   * Mirrors the route for the one Runbook environment tests use: one holder at
   * a time per provider, and only while the queue last recorded (if any) is
   * still the one to replace.
   */
  async claimEnvironment(versionId: string, body: ClaimEnvironmentBody): Promise<string | null> {
    this.calls.push(`claimEnvironment ${versionId}`);
    const recorded = [...this.environments.values()]
      .filter((row) => row.provider_id === body.provider_id && row.config_hash === SELF_HOSTED_HASH).at(-1);
    if (this.creations.has(body.provider_id) ||
        (recorded && recorded.ma_environment_id !== body.expected_ma_environment_id)) return null;
    const claimId = `claim_${++this.claimCount}`;
    this.creations.set(body.provider_id, claimId);
    return claimId;
  }

  private claimCount = 0;

  async releaseEnvironmentClaim(versionId: string, providerId: string, claimId: string): Promise<void> {
    this.calls.push(`releaseEnvironmentClaim ${versionId}`);
    if (this.creations.get(providerId) === claimId) this.creations.delete(providerId);
  }

  /** The clock the session routes use (owner freshness). */
  now: () => number = () => Date.now();
  /** When each row's owner last wrote it, as runner-api stamps `owner_seen_at_ms`. */
  readonly ownerSeen = new ByRow<number>(this.sessions);

  /** Mirrors the route's guards: only the owner writes, a finished row stays finished, generations don't go back. */
  async putSession(row: AnthropicSessionRow): Promise<void> {
    this.calls.push(`putSession ${row.step_run_id}`);
    const current = this.sessions.get(rowKey(row));
    if ([...this.sessions.values()].some((other) => other.session_id === row.session_id && rowKey(other) !== rowKey(row))) {
      throw conflict('anthropic.session_conflict');
    }
    if (current) {
      if (current.session_id !== row.session_id) throw conflict('anthropic.session_conflict');
      if (current.owner !== row.owner) throw conflict('anthropic.not_owner');
      if (current.generation > row.generation) throw conflict('anthropic.stale_generation');
      if (current.status !== 'starting' && current.status !== 'running' && current.status !== row.status) {
        throw conflict('anthropic.session_ended');
      }
      if (current.reservation_id && row.reservation_id && current.reservation_id !== row.reservation_id) {
        throw conflict('anthropic.reservation_conflict');
      }
    }
    this.sessions.set(rowKey(row), { ...row, reservation_id: current?.reservation_id ?? row.reservation_id });
    this.ownerSeen.set(rowKey(row), this.now());
  }

  /** The claim's live slot, as `claim-owner` names it (by step run, or `step/claim`). */
  readonly slots = new ByRow<string | null>(this.sessions);

  /** Mirrors the route: from the expected owner once it is stale (or by the owner itself), floor 30 s. */
  async claimOwner(stepRunId: string, body: ClaimOwnerBody): Promise<ClaimedSession> {
    this.calls.push(`claimOwner ${stepRunId}`);
    if (body.stale_after_ms < 30_000) {
      throw Object.assign(new Error('stale window too short'), { status: 422, code: 'anthropic.stale_window_too_short' });
    }
    const key = `${stepRunId}/${body.claim_id}`;
    const row = this.sessions.get(key);
    if (!row) throw Object.assign(new Error('session not found'), { status: 404, code: 'anthropic.session_not_found' });
    const at = this.now();
    const stale = (this.ownerSeen.get(key) ?? 0) < at - body.stale_after_ms;
    if ((row.status !== 'starting' && row.status !== 'running') || this.deleted.has(key) ||
        row.owner !== body.expected_owner || !(stale || row.owner === body.owner)) {
      throw conflict('anthropic.owner_conflict');
    }
    row.owner = body.owner;
    this.ownerSeen.set(key, at);
    return { ...row, slot_id: this.slots.get(key) ?? null };
  }

  /** Mirrors the route: the step's older claims' live rows, taken over at once by the new claim's replica. */
  async supersedeSessions(stepRunId: string, body: SupersedeBody): Promise<ClaimedSession[]> {
    this.calls.push(`supersedeSessions ${stepRunId}`);
    const taken: ClaimedSession[] = [];
    for (const row of this.sessions.ofStep(stepRunId)) {
      const key = rowKey(row);
      if (row.claim_id === body.claim_id || (row.status !== 'starting' && row.status !== 'running') ||
          this.deleted.has(key)) continue;
      row.owner = body.owner;
      this.ownerSeen.set(key, this.now());
      taken.push({ ...row, slot_id: this.slots.get(key) ?? null });
    }
    return taken;
  }

  /** Rows (`step_run_id/claim_id`) marked deleted at Anthropic. */
  readonly deleted = new Set<string>();

  async markDeleted(stepRunId: string, claimId: string): Promise<void> {
    this.calls.push(`markDeleted ${stepRunId}`);
    this.deleted.add(`${stepRunId}/${claimId}`);
  }

  async staleSessions(_olderThanMs: number): Promise<AnthropicSessionRow[]> {
    return [...this.sessions.values()].filter((row) => row.status === 'starting' || row.status === 'running');
  }

  async sessionBySession(sessionId: string): Promise<SessionLookup | null> {
    const row = [...this.sessions.values()].find((item) => item.session_id === sessionId);
    if (!row) return null;
    return { step_run_id: row.step_run_id, owner: row.owner, status: row.status,
      ...(row.sandbox_id && { sandbox_id: row.sandbox_id }) };
  }

  /** Step runs with a transcript copy (live or archived). */
  readonly transcripts = new Set<string>();

  /** Rows per page of the expired list (runner-api: 500). */
  pageSize = 500;

  async expiredSessions(olderThanMs: number, afterSessionId = ''): Promise<ExpiredSession[]> {
    const cutoff = this.now() - olderThanMs;
    return [...this.sessions.values()].filter((row) => (row.status === 'ended' || row.status === 'orphaned') &&
      row.ended_at_ms !== null && row.ended_at_ms < cutoff && !this.deleted.has(rowKey(row)) &&
      row.session_id > afterSessionId)
      .sort((a, b) => (a.session_id < b.session_id ? -1 : 1)).slice(0, this.pageSize)
      .map((row) => ({ ...row, transcript_copy: this.transcripts.has(row.step_run_id) }));
  }

  /** Settlements through a session's row (`POST …/sessions/{step_run_id}/settle`). */
  readonly settlements: ({ stepRunId: string } & SettleSessionBody)[] = [];

  async settleSession(stepRunId: string, body: SettleSessionBody): Promise<void> {
    this.calls.push(`settleSession ${stepRunId}`);
    if (!this.sessions.get(`${stepRunId}/${body.claim_id}`)?.reservation_id) {
      throw Object.assign(new Error('no hold'), { status: 404, code: 'anthropic.reservation_not_found' });
    }
    const earlier = this.settlements.find((settled) => settled.stepRunId === stepRunId && settled.claim_id === body.claim_id);
    if (earlier) {
      // The ledger accepts the same amount again and refuses another one.
      if (earlier.actual_usd === body.actual_usd) return;
      throw Object.assign(new Error('already settled'), { status: 409, code: 'ledger.already_settled' });
    }
    this.settlements.push({ stepRunId, ...structuredClone(body) });
  }

  async reportState(runnerId: string, state: RunnerState): Promise<void> {
    this.states.push({ runnerId, state });
  }

  async audit(event: AnthropicAuditEvent): Promise<void> {
    this.audits.push(structuredClone(event));
  }
}
