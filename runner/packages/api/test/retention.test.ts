import { purgeSilent, silentPath, silentRequest } from '../src/retention/silent.ts';
import { randomUUID } from 'node:crypto';
import { beginCall, reserveCall, settleCall, lookupCall } from '../src/ledger/assistant.ts';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import type { Pool } from 'pg';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Config } from '@runbook/runner-shared/config';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { archiveKey, retentionLeaderLock, runRetention, sha256 } from '../src/retention/job.ts';
import { retentionConfig } from '../src/retention/config.ts';
import { archiveStore, type ArchiveStore } from '../src/retention/storage.ts';
import { publicResources } from '../src/resources/public.ts';
import { loadUsageMetrics, readUsage, usageWindow } from '../src/resources/usage.ts';
import { budgetsOverview } from '../src/ledger/overview.ts';
import { reserve, reserveInTransaction } from '../src/ledger/reserve.ts';
import { lockBudgetSettings } from '../src/ledger/limits.ts';
import { withTransaction } from '@runbook/runner-shared/db';
import { settle } from '../src/ledger/settle.ts';

const org = 'org';
const now = new Date('2026-11-23T00:00:00Z');
const old = new Date('2026-10-23T00:00:00Z');
const tomorrow = new Date(+now + 86_400_000);
const config = retentionConfig({});
const user: UserAssertionClaims = {
  iss: 'core', aud: 'runner:install', jti: 'test', iat: 0, exp: 60, user_id: 'reader',
  org_id: org, org_role: 'owner', principal: 'human', scopes: ['runner:read'], project_roles: { project: 'viewer' },
  htm: 'GET', htu: '/runner/v1/budgets', bh: '',
};
const transcript = '/runner/v1/transcripts/step';
const tools = '/runner/v1/projects/project/agents/agent/tool-calls?step_run_id=step';

async function waitForRetentionLeaderToExit(pool: Pool) {
  // A failed pass discards its connection before Postgres releases the session lock.
  // This statement waits for that release and drops its own lock at statement end.
  await pool.query('SELECT pg_advisory_xact_lock($1)', [retentionLeaderLock]);
}

it('defaults to 30 live days and keeps archives indefinitely', () => {
  expect(config).toMatchObject({ liveDays: 30, archiveDays: null });
  expect(retentionConfig({ RUNNER_RETENTION_LIVE_DAYS: 'off' })).toMatchObject({ liveDays: null, archiveDays: null });
  expect(retentionConfig({ RUNNER_RETENTION_ARCHIVE_DAYS: '30' }).archiveDays).toBe(30);
});

it.each([
  ['30', '29', /RUNNER_RETENTION_ARCHIVE_DAYS must be off or at least/],
  ['off', '30', /RUNNER_RETENTION_ARCHIVE_DAYS must be off or at least/],
  ['0', 'off', /RUNNER_RETENTION_LIVE_DAYS must be a whole number/],
  ['1.5', 'off', /RUNNER_RETENTION_LIVE_DAYS must be a whole number/],
  ['30', '36501', /RUNNER_RETENTION_ARCHIVE_DAYS must be a whole number/],
] as const)('rejects live %s and archive %s', (live, archive, error) => {
  expect(() => retentionConfig({ RUNNER_RETENTION_LIVE_DAYS: live, RUNNER_RETENTION_ARCHIVE_DAYS: archive })).toThrow(error);
});

describe.skipIf(!hasTestDatabase)('runner retention (Postgres)', () => {
  let db: TestDatabase;
  let dir: string;
  let store: ArchiveStore;
  beforeEach(async () => {
    db = await createTestDatabase();
    dir = await mkdtemp(join(tmpdir(), 'runner-retention-'));
    store = archiveStore(dir);
  });
  afterEach(async () => {
    await db?.drop();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  it('archives assistant detail, preserves pending calls and accepts only exact retries after archival', async () => {
    const ledger = db.pool('scheduler');
    const api = db.pool('api');
    const admin = db.admin();
    await admin.query(`INSERT INTO groups(group_id,name,all_projects) VALUES ('g','group',true);
      INSERT INTO runners(runner_id,group_id,name) VALUES ('r','g','runner')`);
    const call = () => ({ group_id: 'g', call_id: randomUUID(),
      caps: { org_day_usd: 20, org_month_usd: 20, user_day_usd: 20 } });
    const [done, pending, unused] = [call(), call(), call()] as const;
    for (const input of [done, pending, unused]) await beginCall(ledger, input, 'member');
    const hold = async (id: string) => {
      const result = await reserveCall(ledger, org, id, 1, 'anthropic', 'claude-opus-5-6', 'low', { max_output_tokens: 512 });
      if (!('reservation_id' in result)) throw Error('expected reservation');
      return result.reservation_id;
    };
    const charge = { reservation_id: await hold(done.call_id), actual_usd: 0.25,
      usage: { input_tokens: 500, cached_tokens: 100, output_tokens: 50, cache_write_tokens: 200 } };
    const reply = await settleCall(ledger, done.call_id, charge);
    await settleCall(ledger, pending.call_id, { ...charge, reservation_id: await hold(pending.call_id), usage_pending: true });
    await admin.query(`UPDATE assistant_calls SET created_at='2026-10-01';
      UPDATE ledger_reservations SET created_at='2026-10-01',settled_at='2026-10-01';
      UPDATE usage_events SET created_at='2026-10-01'`);
    const totals = async () => (await api.query('SELECT sum(spent_usd) FROM ledger_buckets')).rows;
    const before = await totals();
    expect(await runRetention(api, store, org, config, now)).toBe(2);
    expect((await ledger.query('SELECT call_id FROM assistant_calls')).rows).toEqual([{ call_id: pending.call_id }]);
    expect(await lookupCall(ledger, pending.call_id)).toMatchObject({ final: false });
    expect(await lookupCall(ledger, unused.call_id)).toMatchObject({ status: 'released', final: true });
    for (const input of [done, unused]) await expect(beginCall(ledger, input, 'member')).rejects.toMatchObject({ status: 409 });
    expect(await lookupCall(ledger, done.call_id)).toEqual({ ...reply, status: 'settled' });
    expect(await settleCall(ledger, done.call_id, charge)).toEqual(reply);
    await expect(settleCall(ledger, done.call_id, { ...charge, actual_usd: 0.11 })).rejects.toMatchObject({ status: 409 });
    await expect(settleCall(ledger, done.call_id, { ...charge, usage: {} })).rejects.toMatchObject({ status: 409 });
    await expect(settleCall(ledger, done.call_id, { ...charge, reservation_id: randomUUID() })).rejects.toMatchObject({ status: 403 });
    expect(await totals()).toEqual(before);
    expect((await api.query('SELECT count(*) FROM runner_archive_daily_usage')).rows[0].count).toBe('1');
    expect(await runRetention(api, store, org, config, tomorrow)).toBe(0);
  });

  async function addTranscript(step = 'step', at = old, project = 'project') {
    await db.admin().query(`
      INSERT INTO transcripts (step_run_id, group_id, runner_id, project_id, agent_id, entry, claim_id, generation, created_at)
      VALUES ($1, 'group', 'runner', $2, 'agent', '{"message":"redacted entry"}', 'claim', 2, $3)
    `, [step, project, at]);
  }

  async function addTool() {
    await db.admin().query(`
      INSERT INTO tool_calls (step_run_id, group_id, runner_id, project_id, agent_id, server_id, tool, created_at)
      VALUES ('step', 'group', 'runner', 'project', 'agent', 'server', 'search', $1)
    `, [old]);
  }

  function routes(readerStore = store) {
    const handle = publicResources(db.pool('api'), {} as Config, async () => {}, undefined,
      { store: readerStore, orgId: org, archiveDays: null });
    return (target: string, claims = user) => handle({ method: 'GET', target, claims, body: undefined });
  }

  async function silentSlot() {
    await db.admin().query(`
      INSERT INTO slots(id, step_run_id, execution_id, group_id, runner_id, project_id, agent_id, created_at, released_at, write_risk)
      VALUES ('id','step','exe','group','runner','project','agent',$1,$1,false)`, [old]);
  }
  const purge = () => purgeSilent(db.pool('api'), 'project', 'exe', config.liveDays);

  it('requires an internal assertion for this installation and project', async () => {
    await silentSlot();
    await addTranscript();
    const api = db.pool('api');
    const claims: UserAssertionClaims = { ...user, user_id: 'system:slack-retention', principal: 'agent', scopes: [],
      htm: 'POST', htu: silentPath };
    const request = { method: 'POST', target: silentPath, body: { project_id: 'project', execution_id: 'exe' },
      assertion: { token: 'verified', rawBody: Buffer.alloc(0) }, claims };
    for (const invalid of [{ ...request, claims: user }, { ...request, claims: { ...claims, org_id: 'other' } },
      { ...request, claims: { ...claims, user_id: 'agent' } }]) {
      await expect(silentRequest(api, org, 30, invalid)).rejects.toMatchObject({ status: 403 });
    }
    expect(await purgeSilent(api, 'other', 'exe', 30)).toBe('busy');
    expect((await api.query('SELECT 1 FROM transcripts')).rowCount).toBe(1);
    expect(await silentRequest(api, org, 30, request)).toEqual({ body: { result: 'purged' } });
  });

  it('keeps the archiver out when a purge wins the lock first', async () => {
    await silentSlot();
    await addTranscript();
    const blocker = await db.admin().connect();
    await blocker.query('BEGIN');
    await blocker.query('LOCK TABLE transcripts IN ROW EXCLUSIVE MODE');
    const removing = purge();
    try {
      await vi.waitFor(async () => {
        const lock = await db.admin().query(`SELECT FROM pg_locks WHERE locktype='advisory' AND objid=$1
          AND database=(SELECT oid FROM pg_database WHERE datname=current_database()) AND granted`, [retentionLeaderLock]);
        expect(lock.rowCount).toBe(1);
      });
      expect(await runRetention(db.pool('api'), store, org, config, now)).toBe(0);
      expect((await db.admin().query('SELECT FROM runner_archive_days')).rowCount).toBe(0);
    } finally {
      await blocker.query('ROLLBACK');
      blocker.release();
    }
    expect(await removing).toBe('purged');
  });

  it('keeps slots admitted by a version without write tracking', async () => {
    await db.admin().query(`
      INSERT INTO slots(id, step_run_id, execution_id, group_id, runner_id, project_id, agent_id, released_at)
      VALUES ('id','step','exe','group','runner','project','agent',$1)`, [old]);
    await addTranscript();
    expect(await purge()).toBe('kept');
  });

  it('keeps a dispatched write even when the gateway lost the result', async () => {
    await silentSlot();
    await addTranscript();
    await db.pool('api').query("SELECT mark_step_write_risk('step')");
    expect(await purge()).toBe('kept');
    expect((await db.admin().query('SELECT FROM transcripts')).rowCount).toBe(1);
  });

  it('keeps unlabelled calls without losing their transcript', async () => {
    await silentSlot();
    await addTranscript();
    await addTool();
    expect(await purge()).toBe('kept');
    expect((await db.admin().query('SELECT FROM transcripts')).rowCount).toBe(1);
  });

  it('does not mistake a release or local shell for a write', async () => {
    await silentSlot();
    await addTranscript();
    await db.admin().query(`INSERT INTO releases (id,step_run_id,credential_id,field,credential_version,delivery,status,expires_at)
      VALUES ('id','step','conn','token',1,'proxy','expired',$1)`, [old]);
    expect(await purge()).toBe('purged');
  });

  it('purges live silent detail once, rejects late text, and archives the settled usage unchanged', async () => {
    await silentSlot();
    await addTranscript();
    await addTool();
    const admin = db.admin();
    await admin.query('INSERT INTO read_tool_calls SELECT id FROM tool_calls');
    await admin.query(`INSERT INTO ledger_reservations
      (id, step_run_id, group_id, runner_id, bucket_ids, kind, amount_usd, status, settled_at, created_at, usage_pending)
      VALUES ('hold','step','group','runner','[]','model','1','settled',$1,$1,true)`, [old]);
    await admin.query(`INSERT INTO usage_events (step_run_id, group_id, runner_id, project_id, agent_id, kind, reservation_id, created_at)
      VALUES ('step','group','runner','project','agent','model','hold',$1)`, [old]);
    expect(await purge()).toBe('busy');
    await admin.query("UPDATE ledger_reservations SET usage_pending=false");
    await admin.query(`INSERT INTO budget_event_outbox(id,group_id,runner_id,kind,data)
      VALUES ('adjustment','group','runner','runner.cost_adjustment','{"step_run_id":"step"}')`);
    expect(await purge()).toBe('busy');
    await admin.query('DELETE FROM budget_event_outbox');
    expect(await purge()).toBe('purged');
    expect(await purge()).toBe('purged');
    await addTranscript();
    await addTool();
    for (const table of ['transcripts','tool_calls']) expect((await admin.query('SELECT * FROM '+table)).rows).toEqual([]);
    for (const { name } of (await admin.query("SELECT quote_ident(tablename) AS name FROM pg_tables WHERE schemaname='public'")).rows) {
      const detail = await admin.query(`SELECT FROM ${name} t WHERE to_jsonb(t)::text LIKE '%redacted entry%'`);
      expect(detail.rowCount, name).toBe(0);
    }
    expect((await admin.query('SELECT amount_usd::float AS cost FROM ledger_reservations')).rows).toEqual([{ cost: 1 }]);
    expect(await runRetention(db.pool('api'), store, org, config, now)).toBe(1);
    expect(await purge()).toBe('archived');
  });

  it('archives all five detail tables into one verified daily file, then deletes hot rows and preserves audit', async () => {
    const admin = db.admin();
    await addTranscript();
    await addTranscript('recent', new Date('2026-11-01T00:00:00Z'));
    await addTool();
    await admin.query(`
      INSERT INTO releases (id, step_run_id, credential_id, field, credential_version, delivery, status, expires_at, created_at)
      VALUES ('release', 'step', 'credential', 'token', 1, 'proxy', 'expired', $1, $1)
    `, [old]);
    await admin.query(`
      INSERT INTO ledger_reservations (id, step_run_id, group_id, runner_id, bucket_ids, kind, amount_usd, status, settled_at, created_at)
      VALUES ('hold', 'step', 'group', 'runner', '[]', 'model', '1', 'settled', $1, $1)
    `, [old]);
    await admin.query(`
      INSERT INTO usage_events (step_run_id, group_id, runner_id, project_id, agent_id, kind, reservation_id, created_at)
      VALUES ('step', 'group', 'runner', 'project', 'agent', 'model', 'hold', $1)
    `, [old]);
    await admin.query("INSERT INTO audit_log (id, actor, action, resource_type) VALUES ('audit', '{}', 'test', 'step')");
    const audit = (await admin.query('SELECT seq, hash FROM audit_log')).rows;
    expect(await runRetention(db.pool('api'), store, org, config, now)).toBe(1);
    const { rows: [index] } = await admin.query<{ day: string; sha256: string }>('SELECT day::text, sha256 FROM runner_archive_days');
    const bytes = await readFile(join(dir, archiveKey(org, index!.day, index!.sha256)));
    expect(sha256(bytes)).toBe(index!.sha256);
    const [manifest, detail] = gunzipSync(bytes).toString().trim().split('\n').map((line) => JSON.parse(line));
    expect(manifest).toEqual({ format: 1, org_id: org, day: '2026-11-23', step_count: 1 });
    for (const table of ['transcripts', 'tool_calls', 'releases', 'usage_events', 'ledger_reservations']) {
      expect(detail[table]).toHaveLength(1);
      expect((await admin.query(`SELECT 1 FROM ${table} WHERE step_run_id = 'step'`)).rowCount).toBe(0);
    }
    expect((await admin.query("SELECT 1 FROM transcripts WHERE step_run_id='recent'")).rowCount).toBe(1);
    expect((await admin.query('SELECT seq, hash FROM audit_log')).rows).toEqual(audit);
  });

  it('keeps admitting and holding budget while an archive upload stalls, and archives while the ledger is busy', async () => {
    await addTranscript();
    await silentSlot();
    let unstall!: () => void;
    let uploading!: () => void;
    const started = new Promise<void>((resolve) => { uploading = resolve; });
    const resume = new Promise<void>((resolve) => { unstall = resolve; });
    const stalled: ArchiveStore = { ...store, async put(key, data) {
      uploading();
      await resume;
      await store.put(key, data);
    } };
    const archival = runRetention(db.pool('api'), stalled, org, config, now);
    await started;
    try { expect(await purge()).toBe('archived'); } catch (error) { unstall(); await archival; throw error; }
    const scheduler = db.pool('scheduler');
    // A second connection: the retention leader holds its session lock throughout the upload.
    expect((await scheduler.query('SELECT pg_try_advisory_xact_lock($1) AS free', [retentionLeaderLock])).rows)
      .toEqual([{ free: false }]);
    await expect(withTransaction(scheduler, async (client) => {
      await client.query("SET LOCAL lock_timeout = '2s'");
      await lockBudgetSettings(client);
      return reserveInTransaction(client, { orgId: org, groupId: 'group', projectId: 'project', agentId: 'agent',
        runnerId: 'runner', runId: 'run', stepId: 'stalled-archive', timeZone: 'UTC', caps: { step: 1 } }, 0.25, 'model', new Date());
    })).resolves.toHaveProperty('reservation_id');
    unstall();
    expect(await archival).toBe(1);

    // Conversely, a ledger transaction in progress does not make retention skip its pass.
    await addTranscript('second');
    const busy = await scheduler.connect();
    try {
      await busy.query('BEGIN');
      await lockBudgetSettings(busy);
      expect(await runRetention(db.pool('api'), store, org, config, tomorrow)).toBe(1);
    } finally {
      await busy.query('ROLLBACK');
      busy.release();
    }
  });

  it('retries a crash after publish across midnight without losing or duplicating detail', async () => {
    await addTranscript();
    await silentSlot();
    const crash = { ...store, get: async () => { throw new Error('lost connection after publish'); } };
    const pool = db.pool('api');
    await expect(runRetention(pool, crash, org, config, now)).rejects.toThrow('lost connection after publish');
    const admin = db.admin();
    expect((await admin.query('SELECT 1 FROM transcripts')).rowCount).toBe(1);
    expect((await admin.query('SELECT 1 FROM runner_archive_steps')).rowCount).toBe(0);
    await waitForRetentionLeaderToExit(pool);
    expect(await purge()).toBe('archived');
    expect((await admin.query('SELECT 1 FROM transcripts')).rowCount).toBe(1);
    expect(await runRetention(pool, store, org, config, tomorrow)).toBe(1);
    expect(await purge()).toBe('archived');
    expect(await runRetention(pool, store, org, config, tomorrow)).toBe(0);
    const files = await readdir(join(dir, sha256(org)));
    expect(files).toHaveLength(1);
    expect(files[0]).toMatch(/^2026-11-23-/);
    expect((await admin.query('SELECT 1 FROM transcripts')).rowCount).toBe(0);
    expect((await admin.query('SELECT 1 FROM runner_archive_steps')).rowCount).toBe(1);
  });

  it('keeps unsettled and reconciliation-pending holds and live slots in Postgres', async () => {
    const admin = db.admin();
    for (const step of ['reserved', 'pending', 'running']) await addTranscript(step);
    await admin.query(`
      INSERT INTO ledger_reservations (id, step_run_id, group_id, runner_id, bucket_ids, kind,
        amount_usd, status, usage_pending, created_at)
      VALUES ('hold', 'reserved', 'group', 'runner', '[]', 'model', '1', 'reserved', false, $1),
        ('pending', 'pending', 'group', 'runner', '[]', 'model', '1', 'settled', true, $1)
    `, [old]);
    await admin.query(`
      INSERT INTO slots(id, step_run_id, group_id, runner_id, project_id, agent_id, created_at)
      VALUES ('active', 'running', 'group', 'runner', 'project', 'agent', $1)
    `, [old]);
    expect(await runRetention(db.pool('api'), store, org, config, now)).toBe(0);
    expect((await admin.query('SELECT 1 FROM transcripts')).rowCount).toBe(3);
    expect((await admin.query('SELECT 1 FROM ledger_reservations')).rowCount).toBe(2);
  });

  it('preserves daily sparklines, usage totals, metrics and enforcement of the current month cap', async () => {
    const admin = db.admin();
    const scheduler = db.pool('scheduler');
    const api = db.pool('api');
    const ctx = { orgId: org, groupId: 'group', projectId: 'project', agentId: 'agent', runnerId: 'runner',
      runId: 'run', stepId: 'step', timeZone: 'UTC', caps: { 'org:month': 1, step: 1, run: 1 } };
    await admin.query('UPDATE policy SET org_cost_per_month_usd = 1');
    const charge = await reserve(scheduler, ctx, 0.75, 'model');
    const admission = await reserve(scheduler, ctx, 0.1, 'admission');
    if (!('reservation_id' in charge) || !('reservation_id' in admission)) throw new Error('fixture reservation refused');
    await admin.query(`
      INSERT INTO slots(id, step_run_id, execution_id, group_id, runner_id, project_id, agent_id, released_at, admission_reservation_id)
      VALUES ('slot', 'step', 'run', 'group', 'runner', 'project', 'agent', now(), $1)
    `, [admission.reservation_id]);
    await admin.query("UPDATE ledger_reservations SET slot_id='slot' WHERE id=$1", [charge.reservation_id]);
    await settle(scheduler, { reservation_id: charge.reservation_id, actual_usd: 0.75, usage: { input_tokens: 123 } });
    await settle(scheduler, { reservation_id: admission.reservation_id, actual_usd: 0, usage: {} });
    const window = usageWindow('project', 'month', new Date().toISOString().slice(0, 10));
    const budgets = await budgetsOverview(api, user);
    const usage = await readUsage(api, window, ['project']);
    expect(usage).not.toHaveLength(0);
    expect(await readUsage(api, window, ['project'], 'group')).toEqual(usage);
    expect(await readUsage(api, window, ['project'], 'other-group')).toEqual([]);
    expect(await readUsage(api, window, ['other-project'], 'group')).toEqual([]);
    const metrics = await loadUsageMetrics(api);
    expect(budgets.items).toEqual(expect.arrayContaining(['org', 'run', 'step'].map((scope) =>
      expect.objectContaining({ scope, spend: 0.75, daily_spend: expect.arrayContaining([expect.objectContaining({ spend_usd: 0.75 })]) }),
    )));
    expect(await runRetention(api, store, org, config, new Date(Date.now() + 32 * 86_400_000))).toBe(1);
    expect(await budgetsOverview(api, user)).toEqual(budgets);
    expect(await readUsage(api, window, ['project'])).toEqual(usage);
    expect(await readUsage(api, window, ['project'], 'group')).toEqual(usage);
    expect(await readUsage(api, window, ['project'], 'other-group')).toEqual([]);
    expect(await loadUsageMetrics(api)).toBe(metrics);
    expect((await admin.query("SELECT admission_reservation_id FROM slots WHERE id='slot'")).rows).toEqual([{ admission_reservation_id: null }]);
    expect(await reserve(scheduler, { ...ctx, stepId: 'later', runId: 'later-run' }, 0.26, 'model')).toEqual({ level: 'org' });
  });

  it('serves the same transcript and tool fields with archive metadata and honors transcript filters', async () => {
    await addTranscript();
    await addTool();
    const get = routes();
    const hotTranscript = (await get(transcript)).body as { items: Record<string, unknown>[] };
    const hotTools = (await get(tools)).body as { items: Record<string, unknown>[] };
    await runRetention(db.pool('api'), store, org, config, now);
    const metadata = { archived: true, archived_at: '2026-11-23' };
    expect((await get(transcript)).body).toEqual({ ...metadata, items: hotTranscript.items.map((row) => ({
      ...row, created_at: (row.created_at as Date).toISOString(), ...metadata,
    })) });
    expect((await get(tools)).body).toEqual({ ...metadata, items: hotTools.items.map((row) => ({
      ...row, created_at: (row.created_at as Date).toISOString(), ...metadata,
    })) });
    expect((await get(transcript + '?claim_id=other')).body).toEqual({ items: [] });
    expect((await get(transcript + '?after=1')).body).toEqual({ items: [] });
  });

  it('does not fetch archived detail for callers without runner:read or project access', async () => {
    await addTranscript();
    await addTool();
    await runRetention(db.pool('api'), store, org, config, now);
    const watch = vi.fn(store.get);
    const get = routes({ ...store, get: watch });
    for (const endpoint of [transcript, tools]) {
      await expect(get(endpoint, { ...user, scopes: [] })).rejects.toMatchObject({ status: 403 });
    }
    await expect(get(tools, { ...user, project_roles: {} })).rejects.toMatchObject({ status: 403 });
    expect((await get(transcript, { ...user, project_roles: {} })).body).toEqual({ items: [] });
    expect((await get(transcript, { ...user, project_roles: { other: 'viewer' } })).body).toEqual({ items: [] });
    expect(watch).not.toHaveBeenCalled();
  });

  it('revalidates live writes before removal and lets another leader skip the in-progress job', async () => {
    await addTranscript();
    const pool = db.pool('api');
    const concurrent = { ...store, put: async (key: string, bytes: Buffer) => {
      expect(await runRetention(pool, store, org, config, now)).toBe(0);
      await store.put(key, bytes);
      await addTranscript('step', now);
    } };
    await expect(runRetention(pool, concurrent, org, config, now)).rejects.toThrow('detail changed');
    await waitForRetentionLeaderToExit(pool);
    expect(await runRetention(pool, store, org, config, now)).toBe(0);
    const admin = db.admin();
    expect((await admin.query('SELECT archived_at, sha256 FROM runner_archive_days')).rows)
      .toEqual([{ archived_at: now, sha256: null }]);
    expect((await admin.query('SELECT 1 FROM transcripts')).rowCount).toBe(2);
    expect(await readdir(join(dir, sha256(org)))).toHaveLength(0);
  });

  it('expires archive objects and their read index after the archive window', async () => {
    await addTranscript();
    const pool = db.pool('api');
    const config = retentionConfig({ RUNNER_RETENTION_ARCHIVE_DAYS: '30' });
    await runRetention(pool, store, org, config, now);
    await runRetention(pool, store, org, config, new Date(+now + 30 * 86_400_000));
    expect(await readdir(join(dir, sha256(org)))).toHaveLength(0);
    expect((await routes()(transcript)).body).toEqual({ items: [] });
  });
});
