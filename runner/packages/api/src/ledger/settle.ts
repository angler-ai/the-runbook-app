import type pg from 'pg';
import type { SettleRequest } from '@runbook/runner-shared/contracts/internal';
import { withTransaction } from '@runbook/runner-shared/db';
import { HttpError } from '@runbook/runner-shared/http';
import { crossedThresholds, enqueueBudgetAlerts, type BudgetAlert } from './alerts.ts';
import { dollars, lockBuckets, micros } from './buckets.ts';

interface Reservation {
  id: string;
  step_run_id: string;
  runner_id: string;
  group_id: string;
  bucket_ids: string[];
  capability_hash: Buffer | null;
  kind: 'model' | 'compute' | 'admission';
  amount_usd: string;
  actual_usd: string | null;
  status: 'reserved' | 'settled' | 'released';
  usage_pending: boolean;
  /** Settled provisionally before migration 0049: its buckets' pending_usd never included it. */
  pending_uncounted?: boolean;
  overrun_usd: string;
  function_vcpu_seconds: number | null;
  function_gib_seconds: number | null;
  slot_id: string | null;
  decision_lease_id: string | null;
}

const COUNTERS = ['input_tokens', 'output_tokens', 'cached_tokens', 'cache_write_tokens'] as const;
const COMPUTE = ['vcpu_seconds', 'gib_seconds'] as const;

function usageCounters(request: SettleRequest): number[] {
  return COUNTERS.map((key) => {
    const count = request.usage[key] ?? 0;
    if (!Number.isSafeInteger(count) || count < 0) throw new HttpError(400, 'ledger.invalid_usage', 'invalid usage');
    return count;
  });
}

// A shared (agent or environment) cap closes for the rest of its period only
// on final spend. $3/$6 add to spent/overrun and $7 is the provisional part of
// the bucket afterwards; every reference to a column reads its old value.
const closeOnFinalSpend = `closed_cap_usd = CASE WHEN level IN ('agent','environment')
    AND spent_usd + overrun_usd + $3 + $6 - $7 >= cap_usd THEN LEAST(closed_cap_usd, cap_usd) ELSE closed_cap_usd END`;

export async function settle(pool: pg.Pool, request: SettleRequest, kind?: 'model' | 'compute', capabilityHash?: Buffer | null): Promise<BudgetAlert[]> {
  return withTransaction(pool, (client) => settleInTransaction(client, request, kind, capabilityHash));
}

/**
 * Settles a reservation. `capabilityHash` is undefined for the runner's own
 * settlements (slot close and release) and set (or null, for rows that
 * predate hashes) for the caller that made the reservation.
 */
export async function settleInTransaction(client: pg.PoolClient, request: SettleRequest, kind?: 'model' | 'compute', capabilityHash?: Buffer | null): Promise<BudgetAlert[]> {
  const actual = micros(request.actual_usd, 'ceil');
  const counters = usageCounters(request);
  await lockReservationSlot(client, request.reservation_id);
  const { rows: [reservation] } = await client.query<Reservation>(
    'SELECT * FROM ledger_reservations WHERE id = $1 FOR UPDATE', [request.reservation_id],
  );
  if (!reservation || (kind && reservation.kind !== kind)) throw new HttpError(404, 'ledger.not_found', 'reservation unavailable');
  // Slotless assistant calls can only settle through their call-bound route.
  if (capabilityHash !== undefined && reservation.step_run_id.startsWith('assistant:'))
    throw new HttpError(403, 'ledger.reservation_denied', 'reservation unavailable');
  // Migration 0019 left old rows without a hash. Only the authenticated
  // caller for their reservation kind can use the legacy settlement.
  if (capabilityHash === null && reservation.capability_hash) {
    throw new HttpError(400, 'ledger.invalid_request', 'settlement capability is required');
  }
  if (capabilityHash && reservation.capability_hash && !reservation.capability_hash.equals(capabilityHash)) {
    throw new HttpError(403, 'ledger.reservation_denied', 'reservation unavailable');
  }
  const functionHold = reservation.function_vcpu_seconds === null ? undefined : {
    vcpu_seconds: reservation.function_vcpu_seconds, gib_seconds: reservation.function_gib_seconds ?? 0,
  };
  const usage: Record<string, number> = functionHold && capabilityHash === undefined ? functionHold : request.usage;
  if (functionHold && (counters.some(Boolean) || Object.entries(functionHold).some(([key, limit]) => (usage[key] ?? 0) > limit))) {
    throw new HttpError(400, 'ledger.invalid_usage', 'invalid function compute usage');
  }
  if (reservation.kind === 'admission' && actual !== 0) {
    throw new HttpError(400, 'ledger.invalid_amount', 'invalid admission settlement');
  }
  const compute = reservation.kind === 'admission' ? [0, 0] : COMPUTE.map((key) => {
    const seconds = usage[key] ?? 0;
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > 1e9 || (seconds && reservation.kind !== 'compute')) {
      throw new HttpError(400, 'ledger.invalid_usage', 'invalid compute usage');
    }
    return seconds;
  });
  const pending = reservation.kind === 'model' && request.usage_pending === true;
  const unused = request.unused === true;
  if (unused && (reservation.kind !== 'compute' || capabilityHash === undefined || actual !== 0 || compute.some(Boolean))) {
    throw new HttpError(400, 'ledger.invalid_usage', 'only an unused compute hold can be released');
  }
  if (reservation.status !== 'reserved') {
    // A replay must repeat the whole settlement, not just its dollar amount
    //: token counts can differ at the same microdollar total.
    const { rows: [stored] } = await client.query<{ counts: string[]; compute: number[] }>(
      `SELECT ARRAY[input_tokens,output_tokens,cached_tokens,cache_write_tokens]::text[] AS counts,
         ARRAY[coalesce(vcpu_seconds,0),coalesce(gib_seconds,0)]::double precision[] AS compute
       FROM usage_events WHERE reservation_id = $1`, [reservation.id]);
    const same = reservation.actual_usd === dollars(actual) && reservation.usage_pending === pending &&
      (stored ? !unused && counters.every((value, i) => String(value) === stored.counts[i]) && compute.every((value, i) => value === stored.compute[i])
        : reservation.kind === 'admission' || reservation.status === 'released');
    if (same) return [];
    // The slot closed (or was released) while the call was in flight and
    // booked its hold provisionally. The call's own settlement then replaces
    // that charge: final if measured, still provisional if an estimate.
    if (reservation.status === 'settled' && reservation.usage_pending && reservation.kind === 'model' && capabilityHash !== undefined) {
      return adjustPendingInTransaction(client, reservation, { actual, counters, pending, origin: pending ? 'estimated' : 'measured' });
    }
    throw new HttpError(409, 'ledger.already_settled', 'reservation already settled with a different settlement');
  }
  const charged = Math.min(actual, micros(reservation.amount_usd));
  const overrun = actual - charged;
  const buckets = await lockBuckets(client, reservation.bucket_ids);
  if (buckets.length !== reservation.bucket_ids.length) throw new Error('reservation bucket missing');
  if (unused) {
    // The sandbox never started: return the hold without a charge or a usage
    // event, so it is neither a function start nor the claim's one hold.
    await client.query('UPDATE ledger_buckets SET reserved_usd = reserved_usd - $2 WHERE id = ANY($1::text[])',
      [reservation.bucket_ids, reservation.amount_usd]);
    await client.query("UPDATE ledger_reservations SET status = 'released', settled_at = now(), actual_usd = 0 WHERE id = $1",
      [reservation.id]);
    return [];
  }
  const alerts: BudgetAlert[] = [];
  for (const bucket of buckets) {
    const crossed = crossedThresholds(bucket, actual);
    alerts.push(...crossed);
    await client.query(
      `UPDATE ledger_buckets SET reserved_usd = reserved_usd - $2, spent_usd = spent_usd + $3,
       alerts_sent = $4, configured_alert_sent = configured_alert_sent OR $5, overrun_usd = overrun_usd + $6,
       pending_usd = $7, ${closeOnFinalSpend} WHERE id = $1`,
      [bucket.id, reservation.amount_usd, dollars(charged),
        JSON.stringify([...bucket.alerts_sent, ...crossed.map(({ threshold }) => threshold)]), bucket.alert_threshold_percent != null && crossed.length > 0, dollars(overrun),
        dollars(micros(bucket.pending_usd ?? '0') + (pending ? actual : 0))],
    );
  }
  await client.query(
    "UPDATE ledger_reservations SET actual_usd = $2, status = 'settled', settled_at = now(), usage_pending = $3, overrun_usd = $4 WHERE id = $1",
    [request.reservation_id, dollars(actual), pending, dollars(overrun)],
  );
  if (reservation.kind !== 'admission') {
    const assistant = buckets.some(b => b.level === 'assistant');
    const project = assistant ? '' : buckets.find(({ level }) => level === 'project')?.key;
    const agent = assistant ? '' : buckets.find(({ level }) => level === 'agent')?.key;
    await client.query(
      `INSERT INTO usage_events(step_run_id, group_id, runner_id, project_id, agent_id, kind,
        input_tokens, output_tokens, cached_tokens, cache_write_tokens, cost_usd, vcpu_seconds, gib_seconds, reservation_id)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [reservation.step_run_id, reservation.group_id, reservation.runner_id, project,
        agent, reservation.kind, ...counters, dollars(actual), ...compute, request.reservation_id],
    );
  }
  await enqueueBudgetAlerts(client, alerts, reservation.group_id, reservation.runner_id,
    buckets.find(({ level }) => level === 'project')?.key, reservation.step_run_id);
  return alerts;
}

/**
 * Locks the slot a reservation belongs to, before the reservation itself:
 * the order slot close (step cost, release) uses. A settlement that changes
 * a charge then either commits before the close sums the slot's cost, or
 * waits for the close and sees the slot closed, so it queues a cost
 * adjustment. Without the lock the close could sum the old charge while the
 * settlement still saw the slot open, and the correction would be lost.
 */
async function lockReservationSlot(client: pg.PoolClient, reservationId: string) {
  const { rows: [owner] } = await client.query<{ slot_id: string | null; decision_lease_id: string | null;
    step_run_id: string; runner_id: string }>(
    'SELECT slot_id, decision_lease_id, step_run_id, runner_id FROM ledger_reservations WHERE id = $1', [reservationId]);
  if (owner?.slot_id) {
    await client.query('SELECT 1 FROM slots WHERE id = $1 FOR UPDATE', [owner.slot_id]);
  } else if (owner?.decision_lease_id) {
    await client.query('SELECT 1 FROM slots WHERE claim_id = $1 AND step_run_id = $2 AND runner_id = $3 ORDER BY id FOR UPDATE',
      [owner.decision_lease_id, owner.step_run_id, owner.runner_id]);
  }
}

type Origin = 'operator' | 'measured' | 'estimated' | 'expired';

/**
 * Replaces a provisional model charge: in every bucket it moves spend and
 * overrun by the difference and the bucket's provisional part from the old
 * charge to the new one (none once final). A final charge that exhausts a
 * shared cap closes it; one that lowers spend below a closed cap reopens it
 *. When the step's claim already reported its cost to the core,
 * the corrected total follows as a versioned adjustment.
 */
async function adjustPendingInTransaction(client: pg.PoolClient, reservation: Reservation, change: {
  actual: number; counters: number[]; pending: boolean; origin: Origin; overrideHold?: boolean;
}): Promise<BudgetAlert[]> {
  const { actual, counters, pending, origin } = change;
  const buckets = await lockBuckets(client, reservation.bucket_ids);
  if (buckets.length !== reservation.bucket_ids.length) throw new Error('reservation bucket missing');
  const previous = micros(reservation.actual_usd!);
  const charged = Math.min(actual, micros(reservation.amount_usd));
  const delta = charged - (previous - micros(reservation.overrun_usd));
  const overrun = actual - charged;
  const overrunDelta = overrun - micros(reservation.overrun_usd);
  const alerts: BudgetAlert[] = [];
  for (const bucket of buckets) {
    const measuredDelta = delta + overrunDelta;
    const crossed = measuredDelta > 0 ? crossedThresholds(bucket, measuredDelta) : [];
    alerts.push(...crossed);
    // Charges settled before migration 0049 never added their provisional part.
    const counted = reservation.pending_uncounted ? 0 : previous;
    const provisional = Math.max(0, micros(bucket.pending_usd ?? '0') - counted) + (pending ? actual : 0);
    await client.query(`UPDATE ledger_buckets SET spent_usd = spent_usd + $3, alerts_sent = $4,
      configured_alert_sent = configured_alert_sent OR $5, overrun_usd = overrun_usd + $6, pending_usd = $7,
      closed_cap_usd = CASE
        WHEN level IN ('agent','environment') AND spent_usd + overrun_usd + $3 + $6 - $7 >= cap_usd
          THEN LEAST(closed_cap_usd, cap_usd)
        WHEN $2 AND spent_usd + overrun_usd + $3 + $6 - $7 < closed_cap_usd THEN NULL
        ELSE closed_cap_usd END WHERE id = $1`,
      [bucket.id, measuredDelta < 0, dollars(delta), JSON.stringify([...bucket.alerts_sent, ...crossed.map(({ threshold }) => threshold)]),
        bucket.alert_threshold_percent != null && crossed.length > 0, dollars(overrunDelta), dollars(provisional)]);
  }
  const { rows: [updated] } = origin === 'operator'
    ? await client.query<{ updated: boolean }>('SELECT reconcile_pending_usage($1,$2,$3,$4,$5,$6,$7) AS updated',
      [reservation.id, dollars(actual), ...counters, change.overrideHold === true])
    : await client.query<{ updated: boolean }>('SELECT adjust_pending_usage($1,$2,$3,$4,$5,$6,$7) AS updated',
      [reservation.id, dollars(actual), ...counters, origin]);
  if (!updated?.updated) throw new HttpError(409, 'ledger.not_pending', 'reservation is not pending reconciliation');
  await client.query(`UPDATE ledger_reservations SET actual_usd = $2, usage_pending = $3, overrun_usd = $4,
    pending_uncounted = false WHERE id = $1`, [reservation.id, dollars(actual), pending, dollars(overrun)]);
  if (actual !== previous) await enqueueCostAdjustment(client, reservation, actual - previous);
  await enqueueBudgetAlerts(client, alerts, reservation.group_id, reservation.runner_id,
    buckets.find(({ level }) => level === 'project')?.key, reservation.step_run_id);
  return alerts;
}

/**
 * The core learns a claim's runner cost once, when its slot closes. A later
 * change to one of its charges goes to the core as an adjustment carrying the
 * claim's corrected total and a version that increases with each correction,
 * so the core can apply it idempotently and in any order. See
 * docs/architecture/runner-cost-adjustments.md.
 */
async function enqueueCostAdjustment(client: pg.PoolClient, reservation: Reservation, delta: number) {
  const { rows: [slot] } = await client.query<{ id: string; claim_id: string; step_run_id: string; group_id: string;
    runner_id: string; cost_version: number; decision: boolean }>(
    `UPDATE slots s SET cost_version = s.cost_version + 1
     WHERE s.claim_id IS NOT NULL AND (s.metering_closed_at IS NOT NULL OR s.released_at IS NOT NULL) AND (s.id = $1 OR (
       $1::text IS NULL AND s.claim_id = $2 AND s.step_run_id = $3 AND s.runner_id = $4))
     RETURNING s.id, s.claim_id, s.step_run_id, s.group_id, s.runner_id, s.cost_version, $2::text IS NOT NULL AS decision`,
    [reservation.slot_id, reservation.decision_lease_id, reservation.step_run_id, reservation.runner_id]);
  // Still open: the claim's own cost report will carry the corrected amount.
  if (!slot) return;
  const { rows: [total] } = await client.query<{ total_usd: string }>(
    `SELECT coalesce(sum(u.cost_usd), 0)::numeric(14,6)::text AS total_usd
     FROM usage_events u JOIN ledger_reservations r ON r.id = u.reservation_id
     WHERE r.slot_id = $1 OR (r.slot_id IS NULL AND r.decision_lease_id = $2 AND r.step_run_id = $3 AND r.runner_id = $4)`,
    [slot.id, slot.claim_id, slot.step_run_id, slot.runner_id]);
  await client.query(
    `INSERT INTO budget_event_outbox(id, group_id, runner_id, kind, data) VALUES ($1,$2,$3,'runner.cost_adjustment',$4)
     ON CONFLICT (id) DO NOTHING`,
    [`cost-adjustment-${slot.claim_id}-${slot.cost_version}`, slot.group_id, slot.runner_id, JSON.stringify({
      step_run_id: slot.step_run_id, runner_id: slot.runner_id, claim_kind: slot.decision ? 'decision' : 'task',
      claim_id: slot.claim_id, reservation_id: reservation.id, delta_usd: dollars(delta),
      total_usd: total!.total_usd, version: slot.cost_version,
    })]);
}

export async function reconcile(pool: pg.Pool, request: SettleRequest,
  authorization: { stepId: string; runnerId: string; overrideHold?: boolean }): Promise<BudgetAlert[]> {
  const actual = micros(request.actual_usd, 'ceil');
  const counters = usageCounters(request);
  return withTransaction(pool, async (client) => {
    await lockReservationSlot(client, request.reservation_id);
    const { rows: [reservation] } = await client.query<Reservation>(
      "SELECT * FROM ledger_reservations WHERE id = $1 AND kind = 'model' FOR UPDATE", [request.reservation_id]);
    const matches = reservation && reservation.step_run_id === authorization.stepId &&
      reservation.runner_id === authorization.runnerId;
    if (!matches) throw new HttpError(403, 'ledger.reservation_denied', 'reservation unavailable');
    if (reservation.status !== 'settled' || reservation.actual_usd === null) {
      throw new HttpError(409, 'ledger.not_pending', 'reservation is not pending reconciliation');
    }
    const { rows: [event] } = await client.query<{ counts: string[] }>(
      `SELECT ARRAY[input_tokens,output_tokens,cached_tokens,cache_write_tokens]::text[] AS counts
       FROM usage_events WHERE reservation_id = $1`, [request.reservation_id]);
    if (!event) throw new HttpError(409, 'ledger.usage_unlinked', 'reservation has no linked usage event');
    if (!reservation.usage_pending) {
      if (reservation.actual_usd === dollars(actual) && counters.every((value, index) => String(value) === event.counts[index])) return [];
      throw new HttpError(409, 'ledger.not_pending', 'reservation is not pending reconciliation');
    }
    if (actual > micros(reservation.amount_usd) && authorization.overrideHold !== true) {
      throw new HttpError(409, 'ledger.above_hold', 'actual charge exceeds the original hold; use --override-hold to apply it');
    }
    return adjustPendingInTransaction(client, reservation, { actual, counters, pending: false, origin: 'operator',
      overrideHold: authorization.overrideHold });
  });
}

/** How long a provisional model charge waits for its call's own settlement or a reconciliation. */
export const PENDING_FINALIZE_AFTER_MS = 30 * 60_000;

/**
 * Finalizes provisional model charges that nothing reconciled within the
 * grace period, at their provisional amount: a call cut off after dispatch
 * was charged what it was measured to use, and a call the provider reported
 * nothing for keeps its hold. Once final, a charge can close a shared cap,
 * the core gets any correction, and retention can archive the step.
 */
export async function finalizePendingUsage(pool: pg.Pool, now = new Date(), afterMs = PENDING_FINALIZE_AFTER_MS, limit = 100): Promise<number> {
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM ledger_reservations WHERE kind = 'model' AND status = 'settled' AND usage_pending
       AND settled_at < $1 ORDER BY settled_at, id LIMIT $2`, [new Date(now.getTime() - afterMs), limit]);
  let finalized = 0;
  for (const { id } of rows) {
    finalized += await withTransaction(pool, async (client) => {
      await lockReservationSlot(client, id);
      const { rows: [reservation] } = await client.query<Reservation>(
        `SELECT * FROM ledger_reservations WHERE id = $1 AND kind = 'model' AND status = 'settled' AND usage_pending
         FOR UPDATE SKIP LOCKED`, [id]);
      if (!reservation) return 0;
      const { rows: [event] } = await client.query<{ counts: string[] }>(
        `SELECT ARRAY[input_tokens,output_tokens,cached_tokens,cache_write_tokens]::text[] AS counts
         FROM usage_events WHERE reservation_id = $1`, [id]);
      if (!event) return 0;
      await adjustPendingInTransaction(client, reservation, { actual: micros(reservation.actual_usd!),
        counters: event.counts.map(Number), pending: false, origin: 'expired' });
      return 1;
    });
  }
  return finalized;
}
