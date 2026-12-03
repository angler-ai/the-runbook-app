// Coordinator crash or restart (design §6.2). Sessions keep running at
// Anthropic when their coordinator replica dies. Each replica periodically
// lists live sessions whose owner has been silent past the takeover window
// and takes them over one by one: `claim-owner` with the owner it saw, which
// exactly one replica wins and never from a live owner. Then the step's core
// claim decides: still leased, the session is followed to its report under
// that same claim; lease gone (the core released the step), the session is
// interrupted, settled and recorded `orphaned`.
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import { OWNER_STALE_AFTER_MS } from './session.ts';
import type { AnthropicApi, ClaimedSession } from './types.ts';

const log = createLogger('anthropic', { component: 'reattach' });

type Claim = { id: string; generation: number };

export interface ReattachDeps {
  api: Pick<AnthropicApi, 'staleSessions' | 'claimOwner'>;
  /** This replica (host:port), the owner it writes. */
  owner: string;
  /** Silence after which a session is taken over (default 60 s; runner-api refuses less than 30 s). */
  staleAfterMs?: number;
  /** Free capacity: how many more sessions this replica may take. */
  free(): number;
  /** The core heartbeat for the session's claim: proves the lease still holds. */
  heartbeat(step: string, claim: Claim, signal: AbortSignal): Promise<void>;
  /** Follow a session this replica now owns, under its still-leased claim (resolves when it started). */
  resume(row: ClaimedSession): void;
  /** Stop a session whose claim can't be continued; `abandon` also gives the claim back to the core. */
  orphan(row: ClaimedSession, abandon: boolean): void;
  signal?: AbortSignal;
}

/** The core's answer for a claim whose lease is gone (as `runClaim` reads it). */
export function staleClaim(error: unknown): boolean {
  const { code } = (error ?? {}) as { code?: string };
  return ['claim.stale_generation', 'claim.not_found', 'grant.claim_moved', 'grant.lease_expired'].includes(code ?? '');
}

/** One pass: takes over every stale session it can; returns how many it took. */
export async function reattach(deps: ReattachDeps): Promise<number> {
  const staleAfterMs = deps.staleAfterMs ?? OWNER_STALE_AFTER_MS;
  const signal = deps.signal ?? new AbortController().signal;
  let rows;
  try {
    rows = await deps.api.staleSessions(staleAfterMs);
  } catch (error) {
    log.warn('stale session list failed', errorFields(error));
    return 0;
  }
  let taken = 0;
  for (const listed of rows) {
    if (signal.aborted || deps.free() <= 0) break;
    let row: ClaimedSession;
    try {
      row = await deps.api.claimOwner(listed.step_run_id,
        { claim_id: listed.claim_id, owner: deps.owner, expected_owner: listed.owner, stale_after_ms: staleAfterMs });
    } catch {
      // Another replica took it, its owner came back, or it ended meanwhile.
      continue;
    }
    taken++;
    log.info('session taken over', { step_run_id: row.step_run_id, session_id: row.session_id });
    try {
      await deps.heartbeat(row.step_run_id, { id: row.claim_id, generation: row.generation }, signal);
    } catch (error) {
      if (staleClaim(error)) {
        deps.orphan(row, false);
      } else {
        // Unknown: this replica owns the row now, and a later pass (it goes stale again) retries.
        log.warn('reattach heartbeat failed', { step_run_id: row.step_run_id, ...errorFields(error) });
      }
      continue;
    }
    // Without its slot the claim can't be carried on: stop the session and give the claim back.
    if (!row.slot_id) deps.orphan(row, true);
    else deps.resume(row);
  }
  return taken;
}
