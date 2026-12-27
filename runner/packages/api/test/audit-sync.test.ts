import { expect, it, vi } from 'vitest';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { syncAudit } from '../src/ledger/audit-sync.ts';

it.skipIf(!hasTestDatabase)('reads the authenticated cursor and exports only bounded safe ledger fields', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await pool.query(`INSERT INTO audit_log(id,actor,action,resource_type,resource_id,detail)
      SELECT 'a'||i,'{"id":"secret-actor","kind":"person"}','edit','agent','secret-resource',
             '{"input":"secret-input"}' FROM generate_series(1,202) i`);
    const requests: string[] = [];
    vi.stubGlobal('fetch', async (_url: string, request: RequestInit) => {
      requests.push(String(request.body));
      return Response.json({ cursor: JSON.parse(String(request.body)).data?.next ?? '1' });
    });
    await syncAudit(pool, 'https://core.test', 'installation', 'secret-token');
    expect(JSON.parse(requests[0]!)).toEqual({ kind: 'runner.audit', data: null });
    const { data } = JSON.parse(requests[1]!);
    expect(data.after).toBe('1');
    expect(data.items).toHaveLength(200);
    expect(data.items[0].id).toBe('2');
    expect(data.next).toBe('201');
    expect(requests).toHaveLength(3);
    expect(JSON.parse(requests[2]!).data).toMatchObject({ after: '201', next: '202' });
    expect(requests.join('')).not.toContain('secret-');
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it('bounds a full backlog to 25 pages and stops on a failed delivery', async () => {
  const query = vi.fn(async (_sql: string, [after]: [string]) => ({
    rows: Array.from({ length: 200 }, (_, i) => ({ id: String(Number(after) + i + 1) })),
  }));
  const pool = { query } as unknown as Parameters<typeof syncAudit>[0];
  const send = vi.fn(async (_url: string, request: RequestInit) =>
    Response.json({ cursor: JSON.parse(String(request.body)).data?.next ?? '' }));
  vi.stubGlobal('fetch', send);
  try {
    await syncAudit(pool, 'https://core.test', 'installation', 'token');
    expect(query).toHaveBeenCalledTimes(25);
    expect(query.mock.lastCall?.[1]).toEqual(['4800']);
    query.mockClear();
    send.mockResolvedValueOnce(Response.json({ cursor: '5000' })).mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(syncAudit(pool, 'https://core.test', 'installation', 'token')).rejects.toThrow('audit unavailable');
    expect(query).toHaveBeenCalledTimes(1);
  } finally {
    vi.unstubAllGlobals();
  }
});
