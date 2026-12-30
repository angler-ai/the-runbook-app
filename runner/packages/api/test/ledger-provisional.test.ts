import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import type { SettleRequest } from '@runbook/runner-shared/contracts/internal';
import type { BudgetContext } from '../src/ledger/buckets.ts';
import { reserve } from '../src/ledger/reserve.ts';
import { finalizePendingUsage, reconcile, settle, settleInTransaction } from '../src/ledger/settle.ts';
import { stepCostRoute } from '../src/ledger/step-cost.ts';
import { COST_ADJUSTMENT_MAX_ATTEMPTS, deliverBudgetAlerts } from '../src/ledger/alerts.ts';
import { admit, releaseSlot } from '../src/scheduler/admission.ts';

const context = (id: string, caps: BudgetContext['caps'] = {}): BudgetContext => ({
  orgId: id, groupId: id, projectId: id, agentId: id, runnerId: id, runId: id, stepId: id, timeZone: 'UTC', caps,
});

describe.skipIf(!hasTestDatabase)('provisional model charges (Postgres)', () => {
  let db: TestDatabase;
  beforeAll(async () => { db = await createTestDatabase(); });
  afterAll(async () => { await db?.drop(); });

  async function hold(ctx: BudgetContext, amount: number) {
    const result = await reserve(db.pool('scheduler'), ctx, amount, 'model');
    if (!('reservation_id' in result)) throw new Error(`reservation refused at ${result.level}`);
    return result.reservation_id;
  }
  const agentMonth = async (key: string) => (await db.pool('scheduler').query(
    "SELECT spent_usd, pending_usd, closed_cap_usd FROM ledger_buckets WHERE level = 'agent' AND period = 'month' AND key = $1",
    [key])).rows[0];

  it('does not close a shared cap on a provisional charge, and reopens room when reconciliation lowers it', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('provisional-open', { 'agent:month': 1 });
    const reservation_id = await hold(ctx, 1);
    await settle(pool, { reservation_id, actual_usd: 1, usage: {}, usage_pending: true });
    expect(await agentMonth(ctx.agentId)).toEqual({ spent_usd: '1.000000', pending_usd: '1.000000', closed_cap_usd: null });
    expect(await reserve(pool, ctx, 0.01, 'model')).toEqual({ level: 'agent' });
    expect(await agentMonth(ctx.agentId)).toMatchObject({ closed_cap_usd: null });

    await reconcile(pool, { reservation_id, actual_usd: 0.25, usage: { input_tokens: 10 } },
      { stepId: ctx.stepId, runnerId: ctx.runnerId });
    expect(await agentMonth(ctx.agentId)).toEqual({ spent_usd: '0.250000', pending_usd: '0.000000', closed_cap_usd: null });
    expect(await reserve(pool, { ...ctx, stepId: 'provisional-open-2' }, 0.5, 'model')).toHaveProperty('reservation_id');
  });

  it('reopens a cap a provisional charge latched before this release once reconciliation lowers final spend', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('provisional-latched', { 'agent:month': 1 });
    const reservation_id = await hold(ctx, 1);
    await settle(pool, { reservation_id, actual_usd: 1, usage: {}, usage_pending: true });
    await db.admin().query("UPDATE ledger_buckets SET closed_cap_usd = 1 WHERE level = 'agent' AND key = $1", [ctx.agentId]);
    await reconcile(pool, { reservation_id, actual_usd: 0.4, usage: { input_tokens: 10 } },
      { stepId: ctx.stepId, runnerId: ctx.runnerId });
    expect(await agentMonth(ctx.agentId)).toMatchObject({ spent_usd: '0.400000', closed_cap_usd: null });
  });

  it('keeps a period closed once a final charge exhausts it, including one finalized by the expiry job', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('provisional-final', { 'agent:month': 1 });
    const reservation_id = await hold(ctx, 1);
    await settle(pool, { reservation_id, actual_usd: 1, usage: { input_tokens: 5 }, usage_pending: true });
    expect(await finalizePendingUsage(pool, new Date())).toBe(0);
    expect(await finalizePendingUsage(pool, new Date(Date.now() + 31 * 60_000))).toBe(1);
    expect(await finalizePendingUsage(pool, new Date(Date.now() + 31 * 60_000))).toBe(0);
    expect(await agentMonth(ctx.agentId)).toEqual({ spent_usd: '1.000000', pending_usd: '0.000000', closed_cap_usd: '1.000000' });
    expect((await pool.query('SELECT usage_pending, actual_usd FROM ledger_reservations WHERE id = $1', [reservation_id])).rows)
      .toEqual([{ usage_pending: false, actual_usd: '1.000000' }]);
    expect((await db.admin().query('SELECT action, actor FROM audit_log WHERE resource_id = $1', [reservation_id])).rows)
      .toEqual([{ action: 'model.usage_finalized', actor: { kind: 'system', id: 'ledger-reconciler' } }]);
    expect(await reserve(pool, { ...ctx, caps: { 'agent:month': 2 } }, 0.01, 'model')).toEqual({ level: 'agent' });
  });

  it('rejects a replayed settlement that differs in anything but its dollar total', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('replay-compare');
    const reservation_id = await hold(ctx, 1);
    const request = { reservation_id, actual_usd: 0.25, usage: { input_tokens: 40, output_tokens: 3 } };
    await settle(pool, request, 'model', null);
    await expect(settle(pool, request, 'model', null)).resolves.toEqual([]);
    const replays: SettleRequest[] = [
      { ...request, usage: { input_tokens: 41, output_tokens: 3 } },
      { ...request, usage: { input_tokens: 40, output_tokens: 3, cached_tokens: 1 } },
      { ...request, usage_pending: true },
      { ...request, actual_usd: 0.3 },
    ];
    for (const replay of replays) {
      await expect(settle(pool, replay, 'model', null)).rejects.toMatchObject({ status: 409, code: 'ledger.already_settled' });
    }
    expect((await pool.query('SELECT input_tokens, cost_usd FROM usage_events WHERE reservation_id = $1', [reservation_id])).rows)
      .toEqual([{ input_tokens: '40', cost_usd: '0.250000' }]);
  });

  it.each([['native', false], ['anthropic', null]] as const)('starts a %s slot with write risk %s', async (kind, risk) => {
    const pool = db.pool('scheduler');
    const ctx = context('risk-' + kind);
    await db.admin().query('INSERT INTO groups(group_id, name, kind) VALUES ($1, $1, $2)', [ctx.groupId, kind]);
    const now = new Date();
    const slot = await admit(pool, {
      step_run_id: ctx.stepId, execution_id: ctx.runId, project_id: ctx.projectId,
      agent_id: ctx.agentId, ready_at: now.toISOString(), max_cost_usd: 1,
    }, ctx, { org: 20, group: null, project: null, agent: 5, runner: 1 }, new Date(now.getTime() + 600_000), now);
    if (!slot || !('slot_id' in slot)) throw new Error('admission failed');
    expect((await pool.query('SELECT write_risk FROM slots WHERE id = $1', [slot.slot_id])).rows).toEqual([{ write_risk: risk }]);
  });

  it('replaces the hold a closed slot charged with the call\'s own measured settlement and sends the core a correction', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('late-settle', { step: 1 });
    const now = new Date();
    const slot = await admit(pool, {
      step_run_id: ctx.stepId, execution_id: ctx.runId, project_id: ctx.projectId,
      agent_id: ctx.agentId, ready_at: now.toISOString(), max_cost_usd: 1,
    }, ctx, { org: 20, group: null, project: null, agent: 5, runner: 1 }, new Date(now.getTime() + 600_000), now);
    if (!slot || !('slot_id' in slot)) throw new Error('admission failed');
    await pool.query("UPDATE slots SET claim_id = 'claim-late' WHERE id = $1", [slot.slot_id]);
    const reservation_id = await hold(ctx, 0.5);
    await pool.query('UPDATE ledger_reservations SET slot_id = $1 WHERE id = $2', [slot.slot_id, reservation_id]);
    expect(await releaseSlot(pool, ctx.runnerId, slot.slot_id)).toBe(true);

    const measured = { reservation_id, actual_usd: 0.2, usage: { input_tokens: 1000, output_tokens: 20 } };
    // The runner's own replay of its provisional charge stays a no-op.
    await expect(settle(pool, { reservation_id, actual_usd: 0.5, usage: {}, usage_pending: true })).resolves.toEqual([]);
    await settle(pool, measured, 'model', null);
    await settle(pool, measured, 'model', null);
    expect((await pool.query('SELECT actual_usd, usage_pending FROM ledger_reservations WHERE id = $1', [reservation_id])).rows)
      .toEqual([{ actual_usd: '0.200000', usage_pending: false }]);
    expect((await pool.query("SELECT spent_usd, pending_usd FROM ledger_buckets WHERE level = 'step' AND key = $1", [ctx.stepId])).rows)
      .toEqual([{ spent_usd: '0.200000', pending_usd: '0.000000' }]);
    await expect(settle(pool, { ...measured, actual_usd: 0.1 }, 'model', null)).rejects.toMatchObject({ status: 409 });

    const { rows: outbox } = await pool.query("SELECT id, data FROM budget_event_outbox WHERE kind = 'runner.cost_adjustment'");
    expect(outbox).toEqual([{ id: 'cost-adjustment-claim-late-1', data: {
      step_run_id: ctx.stepId, runner_id: ctx.runnerId, claim_kind: 'task', claim_id: 'claim-late', reservation_id,
      delta_usd: '-0.300000', total_usd: '0.200000', version: 1,
    } }]);

    const calls: { url: string; body: unknown }[] = [];
    const warnings: unknown[] = [];
    const options = { coreUrl: 'https://core.example', installId: 'install', token: 'directory',
      log: { warn: (message: string) => { warnings.push(message); } },
      fetch: (async (url: string, init: RequestInit) => {
        calls.push({ url, body: JSON.parse(String(init.body)) });
        const adjustment = url.endsWith('/cost-adjustments');
        return new Response(null, { status: adjustment && calls.filter((call) => call.url === url).length === 1 ? 404 : 204 });
      }) as typeof fetch };
    const later = Date.now() + 1000;
    await deliverBudgetAlerts(pool, options, new Date(later));
    expect(warnings).toHaveLength(1);
    expect((await pool.query("SELECT attempts FROM budget_event_outbox WHERE kind = 'runner.cost_adjustment'")).rows)
      .toEqual([{ attempts: 1 }]);
    await deliverBudgetAlerts(pool, options, new Date(later + 30_001));
    const adjustments = calls.filter(({ url }) => url === 'https://core.example/v1/runner-installs/install/cost-adjustments');
    expect(adjustments).toHaveLength(2);
    expect(adjustments[1]!.body).toEqual(outbox[0].data);
    expect(calls.filter(({ url }) => url.endsWith('/events')).map(({ body }) => body))
      .toContainEqual(expect.objectContaining({ kind: 'runner.task_cost' }));
    expect((await pool.query("SELECT count(*)::int AS left FROM budget_event_outbox WHERE kind = 'runner.cost_adjustment'")).rows)
      .toEqual([{ left: 0 }]);
  });

  it('makes a step close wait for an in-flight late settlement, so the closed cost includes it', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('late-race', { step: 1 });
    const now = new Date();
    const slot = await admit(pool, {
      step_run_id: ctx.stepId, execution_id: ctx.runId, project_id: ctx.projectId,
      agent_id: ctx.agentId, ready_at: now.toISOString(), max_cost_usd: 1,
    }, ctx, { org: 20, group: null, project: null, agent: 5, runner: 1 }, new Date(now.getTime() + 600_000), now);
    if (!slot || !('slot_id' in slot)) throw new Error('admission failed');
    await pool.query("UPDATE slots SET claim_id = 'claim-race', claim_generation = 1 WHERE id = $1", [slot.slot_id]);
    const reservation_id = await hold(ctx, 0.5);
    await pool.query('UPDATE ledger_reservations SET slot_id = $1 WHERE id = $2', [slot.slot_id, reservation_id]);
    // The gateway booked an estimate while the slot was open.
    await settle(pool, { reservation_id, actual_usd: 0.5, usage: {}, usage_pending: true }, 'model', null);

    // The call's measured settlement is in flight (slot still open) when the
    // worker closes the step.
    const client = await pool.connect();
    let closed = false;
    try {
      await client.query('BEGIN');
      await settleInTransaction(client, { reservation_id, actual_usd: 0.2, usage: { input_tokens: 10 } }, 'model', null);
      const claims = { sub: ctx.stepId, runner_id: ctx.runnerId, claim_id: 'claim-race', generation: 1 };
      const close = stepCostRoute(pool, { verifyCapability: async () => claims } as never, () => {}).handle({
        caller: 'worker', runnerId: ctx.runnerId, params: { slot_id: slot.slot_id }, body: { capability: 'grant' },
      }).finally(() => { closed = true; });
      await new Promise((resolve) => setTimeout(resolve, 200));
      expect(closed).toBe(false);
      await client.query('COMMIT');
      expect((await close).body).toMatchObject({ model_usd: 0.2, input_tokens: 10 });
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  });

  it('drops a cost adjustment the core can never take, and one it keeps refusing, with an audit record', async () => {
    const pool = db.pool('scheduler');
    const adjustment = (reservation_id: string) => ({ step_run_id: `step-${reservation_id}`, runner_id: 'r', claim_kind: 'task',
      claim_id: `claim-${reservation_id}`, reservation_id, delta_usd: '0.100000', total_usd: '0.300000', version: 1 });
    for (const [id, attempts] of [['gone', 0], ['removed', 0], ['legacy', 0], ['stuck', COST_ADJUSTMENT_MAX_ATTEMPTS - 1]] as const) {
      await pool.query(`INSERT INTO budget_event_outbox(id, group_id, runner_id, kind, data, attempts)
        VALUES ($1, 'g', 'r', 'runner.cost_adjustment', $2, $3)`, [`cost-adjustment-${id}`, JSON.stringify(adjustment(id)), attempts]);
    }
    const replies: Record<string, () => Response> = {
      gone: () => Response.json({ error: { code: 'claim.not_found' } }, { status: 404 }),
      removed: () => new Response(null, { status: 410 }),
      // An older core answers an unknown route with this: keep retrying.
      legacy: () => Response.json({ error: { code: 'resource.not_found' } }, { status: 404 }),
      stuck: () => new Response(null, { status: 503 }),
    };
    const warnings: string[] = [];
    await deliverBudgetAlerts(pool, { coreUrl: 'https://core.example', installId: 'install', token: 'directory',
      log: { warn: (message: string) => { warnings.push(message); } },
      fetch: (async (url: string, init: RequestInit) => url.endsWith('/cost-adjustments')
        ? replies[(JSON.parse(String(init.body)) as { reservation_id: string }).reservation_id]!()
        : new Response(null, { status: 204 })) as typeof fetch }, new Date(Date.now() + 1000));
    expect((await pool.query("SELECT id, attempts FROM budget_event_outbox WHERE kind = 'runner.cost_adjustment'")).rows)
      .toEqual([{ id: 'cost-adjustment-legacy', attempts: 1 }]);
    const audit = await db.admin().query(`SELECT resource_id, group_id, runner_id, detail FROM audit_log
      WHERE action = 'runner.cost_adjustment_dropped' ORDER BY resource_id`);
    expect(audit.rows).toEqual([
      { resource_id: 'gone', group_id: 'g', runner_id: 'r', detail: expect.objectContaining({
        reason: 'claim_gone', status: 404, code: 'claim.not_found', claim_id: 'claim-gone', version: 1 }) },
      { resource_id: 'removed', group_id: 'g', runner_id: 'r', detail: expect.objectContaining({ reason: 'claim_gone', status: 410 }) },
      { resource_id: 'stuck', group_id: 'g', runner_id: 'r', detail: expect.objectContaining({
        reason: 'attempts_exhausted', attempts: COST_ADJUSTMENT_MAX_ATTEMPTS }) },
    ]);
    expect(warnings.filter((message) => message.startsWith('dropped'))).toHaveLength(3);
  });

  it('keeps an estimated late settlement provisional and does not let the runner itself rewrite a closed charge', async () => {
    const pool = db.pool('scheduler');
    const ctx = context('late-estimate', { 'agent:month': 1 });
    const reservation_id = await hold(ctx, 1);
    await settle(pool, { reservation_id, actual_usd: 1, usage: {}, usage_pending: true });
    await expect(settle(pool, { reservation_id, actual_usd: 0.5, usage: {}, usage_pending: true }))
      .rejects.toMatchObject({ status: 409 });
    await settle(pool, { reservation_id, actual_usd: 0.6, usage: { input_tokens: 100 }, usage_pending: true }, 'model', null);
    expect(await agentMonth(ctx.agentId)).toEqual({ spent_usd: '0.600000', pending_usd: '0.600000', closed_cap_usd: null });
    expect((await db.admin().query('SELECT action FROM audit_log WHERE resource_id = $1', [reservation_id])).rows)
      .toEqual([{ action: 'model.usage_estimated' }]);
  });
});
