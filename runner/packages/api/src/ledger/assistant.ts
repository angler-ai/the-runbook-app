import { createHash } from 'node:crypto';
import type pg from 'pg';
import type { AssistantCall, AssistantRequest } from '@runbook/runner-shared/contracts/assistant';
import type { SettleRequest } from '@runbook/runner-shared/contracts/internal';
import { modelLimits } from '@runbook/runner-shared/model-pricing';
import { withTransaction } from '@runbook/runner-shared/db';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { lockBudgetSettings, type BudgetPolicy } from './limits.ts';
import { CapExceeded, tryReserve } from './reserve.ts';
import { settleInTransaction } from './settle.ts';
import { micros } from './buckets.ts';

function duplicate(): never {
  throw new HttpError(409, 'assistant.busy', 'This call ID has already been used.');
}

export async function beginCall(
  pool: pg.Pool,
  input: Pick<AssistantRequest, 'call_id' | 'group_id' | 'caps'>,
  userId: string,
) {
  const { caps } = input;
  for (const value of [caps?.org_day_usd, caps?.org_month_usd, caps?.user_day_usd]) {
    if (typeof value !== 'number' || !micros(value, 'floor'))
      throw new HttpError(400, 'assistant.budget_reached', 'Set positive assistant budgets.');
  }
  const userKey = createHash('sha256').update(userId).digest('hex');
  const { org_day_usd, org_month_usd, user_day_usd } = caps;
  await withTransaction(pool, async (client) => {
    const result = await client.query(
      `INSERT INTO assistant_calls(call_id,group_id,user_key,caps)
      VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [input.call_id, input.group_id, userKey, { org_day_usd, org_month_usd, user_day_usd }],
    );
    // Check in a fresh snapshot after the insert. If retention just removed
    // the previous row, its permanent receipt is now visible.
    if (
      !result.rowCount ||
      (await client.query('SELECT FROM assistant_call_receipts WHERE call_id=$1', [input.call_id])).rowCount
    )
      duplicate();
  });
}

interface AssistantHold {
  minimum_usd?: number;
  concurrent_upper_usd?: number;
  max_output_tokens?: number;
}

export async function reserveCall(
  pool: pg.Pool,
  orgId: string,
  id: string,
  amount: number,
  provider: string,
  model: string,
  effort?: AssistantCall['effort'],
  hold: AssistantHold = {},
) {
  if (typeof amount !== 'number' || !Number.isFinite(amount) || amount < 0 || !provider || !model)
    throw new HttpError(400, 'assistant.model_failed', 'Invalid model reservation.');
  return withTransaction(pool, async (client) => {
    await lockBudgetSettings(client);
    const {
      rows: [row],
    } = await client.query<
      BudgetPolicy & {
        caps: AssistantRequest['caps'];
        time_zone: string;
        user_key: string;
        group_id: string;
        runner_id: string;
      }
    >(
      `SELECT c.caps,c.user_key,c.group_id,p.time_zone,p.org_cost_per_day_usd,p.org_cost_per_month_usd,
         p.alert_threshold_percent AS org_alert_threshold,g.alert_threshold_percent AS group_alert_threshold,
         g.cost_per_day_usd,g.cost_per_month_usd,r.runner_id
       FROM assistant_calls c JOIN groups g USING(group_id) JOIN runners r USING(group_id) CROSS JOIN policy p
       WHERE c.call_id=$1 AND NOT c.closed AND c.reservation_id IS NULL AND g.all_projects AND g.kind='native'
         AND c.created_at > now()-interval '10 minutes'
       ORDER BY r.runner_id LIMIT 1 FOR UPDATE OF c`,
      [id],
    );
    if (!row) duplicate();
    const result = await tryReserve(
      client,
      {
        userId: row.user_key,
        stepId: 'assistant:' + id,
        orgId,
        groupId: row.group_id,
        runnerId: row.runner_id,
        timeZone: row.time_zone,
        alerts: { org: row.org_alert_threshold, group: row.group_alert_threshold },
        caps: {
          'assistant:day': row.caps.org_day_usd,
          'assistant:month': row.caps.org_month_usd,
          'assistant_user:day': row.caps.user_day_usd,
          'org:day': row.org_cost_per_day_usd == null ? undefined : Number(row.org_cost_per_day_usd),
          'org:month': row.org_cost_per_month_usd == null ? undefined : Number(row.org_cost_per_month_usd),
          'group:day': row.cost_per_day_usd == null ? undefined : Number(row.cost_per_day_usd),
          'group:month': row.cost_per_month_usd == null ? undefined : Number(row.cost_per_month_usd),
        },
      },
      amount,
      'model',
      new Date(),
      hold.minimum_usd,
      0,
      hold.concurrent_upper_usd ?? amount,
    );
    const refused = result instanceof CapExceeded;
    await client.query(
      'UPDATE assistant_calls SET closed=true,provider=$2,model=$3,reservation_id=$4,effort=$5,max_output_tokens=$6 WHERE call_id=$1',
      [id, provider, model, refused ? null : result.reservation_id, effort, hold.max_output_tokens],
    );
    return refused
      ? { level: result.level, period: result.period }
      : { ...result, amount_usd: result.amount_usd ?? micros(amount, 'ceil') / 1e6 };
  });
}

export async function lookupCall(pool: pg.Pool, id: string): Promise<AssistantCall> {
  const {
    rows: [call],
  } = await pool.query<AssistantCall>(
    `SELECT c.call_id,c.provider,c.model,c.effort,c.max_output_tokens::float8,
      coalesce(r.status,CASE WHEN a.step_run_id IS NOT NULL THEN 'settled' WHEN c.closed OR c.created_at <= now()-interval '10 minutes' THEN 'released' ELSE 'reserved' END) AS status,
      coalesce(r.actual_usd,a.cost_usd,0)::float8 AS cost_usd,
      coalesce(u.input_tokens,a.input_tokens,0)::float8 AS input_tokens,coalesce(u.output_tokens,a.output_tokens,0)::float8 AS output_tokens,
      coalesce(u.cached_tokens,a.cached_tokens,0)::float8 AS cached_tokens,
      coalesce(r.status <> 'reserved' AND NOT r.usage_pending,c.closed OR c.created_at <= now()-interval '10 minutes') AS final
    FROM (
      SELECT call_id,provider,model,effort,max_output_tokens,reservation_id,closed,created_at FROM assistant_calls WHERE call_id=$1
      UNION ALL
      SELECT call_id,provider,model,effort,max_output_tokens,reservation_id,true,NULL FROM assistant_call_receipts WHERE call_id=$1
    ) c LEFT JOIN ledger_reservations r ON r.id=c.reservation_id
    LEFT JOIN usage_events u ON u.reservation_id=r.id
    LEFT JOIN runner_archive_daily_usage a ON r.id IS NULL AND a.step_run_id LIKE 'assistant:%'
      AND a.step_run_id='assistant:'||c.call_id::text WHERE c.call_id=$1`,
    [id],
  );
  if (!call) throw new HttpError(404, 'assistant.model_failed', 'Call not found.');
  if (call.effort == null) delete call.effort;
  const { max_output_tokens, ...details } = call;
  return { ...details, ...modelLimits(call.provider, call.model, max_output_tokens) };
}

export async function settleCall(pool: pg.Pool, id: string, charge: SettleRequest & { served_model?: string }) {
  await withTransaction(pool, async (client) => {
    const match = await client.query('SELECT 1 FROM assistant_calls WHERE call_id=$1 AND reservation_id=$2 FOR UPDATE', [
      id,
      charge.reservation_id,
    ]);
    if (!match.rowCount) {
      // Archival only moves final calls. A lost reply may be retried but
      // must never create a second charge or change the recorded usage.
      const {
        rows: [receipt],
      } = await client.query(
        `
        SELECT c.model,c.cache_write_tokens,u.cost_usd,u.input_tokens,u.output_tokens,u.cached_tokens
        FROM assistant_call_receipts c JOIN runner_archive_daily_usage u
          ON u.step_run_id LIKE 'assistant:%' AND u.step_run_id='assistant:'||c.call_id::text
        WHERE c.call_id=$1 AND c.reservation_id=$2`,
        [id, charge.reservation_id],
      );
      if (!receipt) throw new HttpError(403, 'ledger.reservation_denied', 'Reservation unavailable.');
      const counters = ['input_tokens', 'output_tokens', 'cached_tokens', 'cache_write_tokens'] as const;
      if (
        charge.usage_pending ||
        (charge.served_model && charge.served_model !== receipt.model) ||
        micros(charge.actual_usd, 'ceil') !== micros(receipt.cost_usd) ||
        counters.some((key) => (charge.usage[key] ?? 0) !== Number(receipt[key]))
      )
        throw new HttpError(409, 'ledger.already_settled', 'Reservation already settled with a different settlement.');
      return;
    }
    await settleInTransaction(client, charge, 'model');
    if (charge.served_model)
      await client.query('UPDATE assistant_calls SET model=$2 WHERE call_id=$1', [id, charge.served_model]);
  });
  const { status: _status, ...done } = await lookupCall(pool, id);
  return done;
}

// No slot reaper owns these calls. If a process dies after reserving, book
// the hold provisionally after the maximum release lifetime plus grace.
export async function recoverCalls(pool: pg.Pool) {
  const { rows } = await pool.query<{ id: string; amount_usd: string }>(`SELECT r.id,r.amount_usd
    FROM ledger_reservations r JOIN assistant_calls c ON c.reservation_id=r.id
    WHERE r.status='reserved' AND r.created_at < now()-interval '12 minutes' LIMIT 100`);
  for (const row of rows) {
    await withTransaction(pool, async (client) => {
      const locked = await client.query("SELECT id FROM ledger_reservations WHERE id=$1 AND status='reserved' FOR UPDATE", [
        row.id,
      ]);
      if (locked.rowCount)
        await settleInTransaction(
          client,
          { reservation_id: row.id, usage: {}, actual_usd: Number(row.amount_usd), usage_pending: true },
          'model',
        );
    });
  }
}

export function assistantLedger(pool: pg.Pool, orgId: string, wake: () => void): Route[] {
  return [
    {
      method: 'POST',
      path: '/internal/assistant/reserve',
      callers: ['gateway'],
      async handle({ body }) {
        const input = body as AssistantHold & {
          call_id: string;
          amount_usd: number;
          provider: string;
          model: string;
          effort?: AssistantCall['effort'];
        };
        const result = await reserveCall(
          pool,
          orgId,
          input.call_id,
          input.amount_usd,
          input.provider,
          input.model,
          input.effort,
          input,
        );
        return { status: 'level' in result ? 402 : 200, body: result };
      },
    },
    {
      method: 'POST',
      path: '/internal/assistant/settle',
      callers: ['gateway'],
      async handle({ body }) {
        const charge = body as SettleRequest & { call_id: string; served_model?: string };
        const done = await settleCall(pool, charge.call_id, charge);
        wake();
        return { body: done };
      },
    },
  ];
}
