import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from '@runbook/runner-shared/db';
import { micros, type BucketRow } from './buckets.ts';

export interface BudgetAlert {
  level: string;
  period: string;
  key: string;
  threshold: number;
}

export function crossedThresholds(bucket: BucketRow, actual: number): BudgetAlert[] {
  // The core accepts only step budget levels. Assistant alerts use runner
  // notices, and per-person usage stays private.
  if (bucket.level === 'assistant' || bucket.level === 'assistant_user') return [];
  if (bucket.cap_usd === null) return [];
  const cap = micros(bucket.cap_usd);
  const spent = micros(bucket.spent_usd) + micros(bucket.overrun_usd ?? '0') + actual;
  if (bucket.alert_threshold_percent != null) {
    const threshold = bucket.alert_threshold_percent;
    return !bucket.configured_alert_sent && cap > 0 && spent >= Math.ceil(cap * threshold / 100)
      ? [{ level: bucket.level, period: bucket.period, key: bucket.key, threshold }] : [];
  }
  return [50, 80, 100]
    .filter((threshold) => !bucket.alerts_sent.includes(threshold) && cap > 0 && spent >= Math.ceil(cap * threshold / 100))
    .map((threshold) => ({ level: bucket.level, period: bucket.period, key: bucket.key, threshold }));
}


export async function enqueueBudgetAlerts(client: pg.PoolClient, alerts: BudgetAlert[], groupId: string, runnerId: string, projectId?: string, stepRunId?: string): Promise<void> {
  for (const alert of alerts) {
    const id = randomUUID();
    await client.query('INSERT INTO budget_event_outbox(id, group_id, runner_id, data) VALUES ($1,$2,$3,$4)',
      [id, groupId, runnerId, JSON.stringify({
        ...alert, event_id: id, group_id: groupId, runner_id: runnerId,
        ...(['project', 'agent', 'run', 'step'].includes(alert.level) && { project_id: projectId }),
        ...(stepRunId?.startsWith('inv_') && { step_run_id: stepRunId }),
      })]);
  }
}

/**
 * A cost adjustment the core keeps refusing is dropped after this many tries:
 * about four days at the outbox's one-hour retry ceiling.
 */
export const COST_ADJUSTMENT_MAX_ATTEMPTS = 100;

/** 404 codes only a core with the endpoint sends: the claim is gone for good. */
const FINAL_NOT_FOUND = new Set(['claim.not_found', 'execution.not_found', 'step.not_found']);

async function errorCode(response: Response): Promise<string | undefined> {
  const body = await response.json().catch(() => null) as { error?: { code?: unknown } } | null;
  const code = body?.error?.code;
  return typeof code === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(code) ? code : undefined;
}

export async function deliverBudgetAlerts(pool: pg.Pool, options: {
  coreUrl: string; installId: string; token: string; fetch?: typeof fetch;
  noticeRouting?: (eventId: string) => Promise<unknown>;
  log?: { warn(message: string, fields?: Record<string, unknown>): void };
}, now = new Date()): Promise<void> {
  await pool.query(`DELETE FROM model_exposure WHERE (bucket_id,reservation_id) IN (
    SELECT e.bucket_id,e.reservation_id FROM model_exposure e LEFT JOIN ledger_reservations r ON r.id=e.reservation_id
    WHERE r.id IS NULL OR (r.status <> 'reserved' AND NOT r.usage_pending) LIMIT 2000)`);
  for (let i = 0; i < 25; i++) {
    const found = await withTransaction(pool, async (client) => {
      const { rows: [event] } = await client.query<{ id: string; data: Record<string, unknown>; attempts: number; group_id: string; runner_id: string; kind: string; occurred_at_ms: string }>(
        `SELECT id, data, attempts, group_id, runner_id, kind, occurred_at_ms FROM budget_event_outbox WHERE next_attempt_at <= $1
         ORDER BY next_attempt_at, id LIMIT 1 FOR UPDATE SKIP LOCKED`, [now],
      );
      if (!event) return false;
      let delivered = false;
      const { step_run_id, execution_id } = event.data;
      const invocationOrigin = [step_run_id, execution_id].some((id) => typeof id === 'string' && id.startsWith('inv_'));
      const data = {
        ...event.data,
        ...(invocationOrigin && { runner_id: event.runner_id }),
        ...(event.kind === 'runner.budget_threshold' && { event_id: event.id, occurred_at_ms: Number(event.occurred_at_ms) }),
      };
      const adjustment = event.kind === 'runner.cost_adjustment';
      let dropped: { reason: string; status?: number; code?: string } | undefined;
      try {
        if (event.kind === 'runner.notice') {
          Object.assign(data, { routing: await options.noticeRouting?.(event.id) ?? {} });
        }
        const response = await (options.fetch ?? fetch)(
          `${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}/${adjustment ? 'cost-adjustments' : 'events'}`, {
            method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
            redirect: 'error', signal: AbortSignal.timeout(10_000),
            body: JSON.stringify(adjustment ? data : { kind: event.kind, data }),
          });
        // A conflict means the core already holds this or a later version.
        delivered = response.ok || (adjustment && response.status === 409);
        if (adjustment && !delivered) {
          const code = response.status === 404 ? await errorCode(response) : undefined;
          // The core no longer has the claim or its run (retention deleted
          // it, or the runner left the install): the correction can never apply.
          if (response.status === 410 || (code !== undefined && FINAL_NOT_FOUND.has(code))) {
            dropped = { reason: 'claim_gone', status: response.status, ...(code && { code }) };
          } else if ([404, 405, 501].includes(response.status)) {
            // A core without the endpoint answers 404 resource.not_found too.
            options.log?.warn('core refused the cost adjustment endpoint (not implemented yet, or the step run is gone); will retry',
              { reservation_id: String(event.data.reservation_id), status: response.status, ...(code && { code }) });
          }
        }
      } catch {
        // A later pass can deliver the durable event.
      }
      if (adjustment && !delivered && !dropped && event.attempts + 1 >= COST_ADJUSTMENT_MAX_ATTEMPTS) {
        dropped = { reason: 'attempts_exhausted' };
      }
      if (dropped) {
        options.log?.warn('dropped a cost adjustment the core will not take', {
          reservation_id: String(event.data.reservation_id), claim_id: String(event.data.claim_id), attempts: event.attempts + 1, ...dropped,
        });
        await client.query(`INSERT INTO audit_log(id, actor, action, resource_type, resource_id, group_id, runner_id, detail)
          VALUES ($1, '{"kind":"system","id":"ledger-reconciler"}', 'runner.cost_adjustment_dropped', 'reservation', $2, $3, $4, $5)`,
        [randomUUID(), String(event.data.reservation_id), event.group_id, event.runner_id, JSON.stringify({
          ...dropped, attempts: event.attempts + 1, claim_id: event.data.claim_id, step_run_id: event.data.step_run_id,
          version: event.data.version, total_usd: event.data.total_usd,
        })]);
      }
      if (delivered || dropped) await client.query('DELETE FROM budget_event_outbox WHERE id = $1', [event.id]);
      else {
        const retryAt = new Date(now.getTime() + Math.min(3_600_000, 30_000 * 2 ** Math.min(7, event.attempts)));
        await client.query('UPDATE budget_event_outbox SET attempts = attempts + 1, next_attempt_at = $2 WHERE id = $1',
          [event.id, retryAt]);
      }
      return true;
    });
    if (!found) return;
  }
}
