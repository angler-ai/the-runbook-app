import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { publicRoutesDocument } from '@runbook/runner-shared/contracts/public';
import { beginCall, reserveCall, settleCall, lookupCall, recoverCalls } from '../src/ledger/assistant.ts';
import { settle } from '../src/ledger/settle.ts';
import { refreshNotices } from '../src/ledger/notices.ts';
import { budgetsOverview } from '../src/ledger/overview.ts';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';

it('only the core can route assistant requests and only stream uses SSE', () => {
  const routes = publicRoutesDocument().routes.filter((r) => r.path.includes('/assistant/'));
  expect(routes.map((r) => [r.method, r.path, r.core_only, !!r.sse])).toEqual([
    ['POST', '/runner/v1/assistant/stream', true, true],
    ['GET', '/runner/v1/assistant/calls/{call_id}', true, false],
    ['POST', '/runner/v1/assistant/check', true, false],
  ]);
});

describe.skipIf(!hasTestDatabase)('assistant calls', () => {
  let db: TestDatabase;
  beforeAll(async () => {
    db = await createTestDatabase();
    await db.admin().query("INSERT INTO groups(group_id,name,all_projects) VALUES ('g','group',true)");
    await db.admin().query("INSERT INTO runners(runner_id,group_id,name) VALUES ('r','g','runner')");
  });
  afterAll(async () => db?.drop());
  it('serializes parallel calls, refuses replay and isolates personal spend', async () => {
    const pool = db.pool('scheduler');
    const caps = { org_day_usd: 2, org_month_usd: 3, user_day_usd: 1 };
    const start = async (user = 'u') => {
      const input = { call_id: randomUUID(), group_id: 'g', caps };
      await beginCall(pool, input, user);
      await expect(beginCall(pool, input, user)).rejects.toMatchObject({ status: 409 });
      return input.call_id;
    };
    const hold = (id: string) => reserveCall(pool, 'org', id, 0.75, 'anthropic', 'claude');
    const attempts = await Promise.all(
      Array.from({ length: 6 }, async () => {
        const id = await start();
        return { id, held: await hold(id) };
      }),
    );
    expect(attempts.filter((a) => 'reservation_id' in a.held)).toHaveLength(1);
    expect(attempts.filter((a) => 'level' in a.held && a.held.level === 'assistant_user')).toHaveLength(5);
    const { id, held } = attempts.find((a) => 'reservation_id' in a.held)!;
    if (!('reservation_id' in held)) throw new Error();
    await expect(hold(id)).rejects.toMatchObject({ status: 409 });
    const charge = {
      reservation_id: held.reservation_id,
      actual_usd: 0.6250001,
      usage: { input_tokens: 15 },
      usage_pending: true,
    };
    await expect(settle(pool, charge, 'model', null)).rejects.toMatchObject({ status: 403 });
    await expect(settleCall(pool, randomUUID(), charge)).rejects.toMatchObject({ status: 403 });
    await settleCall(pool, id, charge);
    await settleCall(pool, id, charge);
    expect(await lookupCall(pool, id)).toMatchObject({
      status: 'settled',
      final: false,
      cost_usd: 0.625001,
      input_tokens: 15,
    });
    expect((await pool.query('SELECT count(*)::int n FROM slots')).rows[0].n).toBe(0);
    expect((await pool.query('SELECT count(*)::int n FROM ledger_buckets WHERE spent_usd=0.625001')).rows[0].n).toBe(7);
    expect(await hold(await start('other'))).toHaveProperty('reservation_id');
    expect(await hold(await start('third'))).toMatchObject({ level: 'assistant', period: 'day' });
    const api = db.pool('api');
    await refreshNotices(api, []);
    const overview = await budgetsOverview(api, {
      org_role: 'admin',
      org_id: 'org',
      htu: '/runner/v1/budgets',
    } as UserAssertionClaims);
    expect(JSON.stringify(overview)).not.toContain('assistant_user');
    expect(JSON.stringify(overview)).toContain('"scope":"assistant"');
    await db.admin().query("UPDATE ledger_reservations SET created_at=now()-interval '16 minutes'");
    await recoverCalls(pool);
    expect((await pool.query("SELECT count(*)::int n FROM ledger_reservations WHERE status='reserved'")).rows[0].n).toBe(0);
  });

  it('protects the cold upper bound of an active call before clamping a later hold', async () => {
    const pool = db.pool('scheduler');
    const caps = { org_day_usd: 100, org_month_usd: 100, user_day_usd: 1 };
    const hold = async () => {
      const id = randomUUID();
      await beginCall(pool, { group_id: 'g', call_id: id, caps }, 'limited');
      const result = await reserveCall(pool, 'org', id, 0.75, 'anthropic', 'm', undefined, {
        minimum_usd: 0.1, concurrent_upper_usd: 0.95,
      });
      return { id, result };
    };
    const attempts = await Promise.all([hold(), hold()]);
    expect(attempts.filter(({ result }) => 'level' in result && result.level === 'assistant_user')).toHaveLength(1);
    const { id, result } = attempts.find(({ result }) => 'reservation_id' in result)!;
    if (!('reservation_id' in result)) throw new Error();
    expect(result.amount_usd).toBe(0.75);
    await settleCall(pool, id, { reservation_id: result.reservation_id, actual_usd: 0.72, usage: {} });
    expect((await hold()).result).toMatchObject({ amount_usd: 0.28 });
  });

  it('honors existing group and organization limits and refuses missing personal budgets', async () => {
    const pool = db.pool('scheduler');
    const caps = { org_day_usd: 100, org_month_usd: 100, user_day_usd: 100 };
    const input = { group_id: 'g', call_id: randomUUID(), caps };
    await expect(beginCall(pool, { ...input, caps: { ...caps, user_day_usd: 0 } }, 'new')).rejects.toMatchObject({
      status: 400,
    });
    const hold = async () => {
      const id = randomUUID();
      await beginCall(pool, { ...input, call_id: id }, 'new');
      return reserveCall(pool, 'org', id, 1, 'anthropic', 'm');
    };
    const admin = db.admin();
    await admin.query('UPDATE groups SET cost_per_day_usd=0.50');
    expect(await hold()).toMatchObject({ level: 'group', period: 'day' });
    await admin.query('UPDATE groups SET cost_per_day_usd=NULL; UPDATE policy SET org_cost_per_month_usd=0.50');
    expect(await hold()).toMatchObject({ level: 'org', period: 'month' });
  });
});
