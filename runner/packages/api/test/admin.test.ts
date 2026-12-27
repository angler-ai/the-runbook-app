import { expect, it } from 'vitest';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { browseAudit, verifyPage } from '../src/resources/audit.ts';
import { securityEvent } from '@runbook/runner-shared/security-event';
import { usedBy } from '../src/resources/used-by.ts';
import { noticeRouting, refreshNotices } from '../src/ledger/notices.ts';
import { deliverBudgetAlerts } from '../src/ledger/alerts.ts';
import { recordDenial, denials, denialView } from '../src/resources/denials.ts';

it.skipIf(!hasTestDatabase)('keeps numeric audit pages stable across appends and bounds verification', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const append = (n: number) => pool.query(`INSERT INTO audit_log(id,actor,action,resource_type,resource_id,detail)
      SELECT 'a'||i,'{"id":"me"}','edit','agent','a','{}' FROM generate_series(1,$1) i`, [n]);
    await append(1001);
    expect(await denials(pool,'p','a',false)).toEqual([]);
    const first = await browseAudit(pool, new URLSearchParams('actor=me&resource=a'));
    expect(first.items).toHaveLength(100);
    const check = await verifyPage(pool, new URLSearchParams());
    expect(check.next).toBeTruthy();
    await pool.query("INSERT INTO audit_log(id,actor,action,resource_type,detail) VALUES ('new','{}','edit','agent','{}')");
    const second = await browseAudit(pool, new URLSearchParams({ before: first.next! }));
    expect(second.items[0].id).toBe('a901');
    await pool.query("INSERT INTO audit_log(id,actor,action,resource_type,resource_id,detail) VALUES ('both','{}','edit','agent','agent','{}')");
    const union = await browseAudit(pool, new URLSearchParams('resource=agent'));
    expect(union.items.slice(0,3).map(r => r.id)).toEqual(['both','new','a1001']);
    expect(await verifyPage(pool, new URLSearchParams(check.next))).toEqual({ ok: true });
    expect(await verifyPage(pool, new URLSearchParams({ ...check.next, hash: '0'.repeat(64) }))).toMatchObject({ ok: false });
  } finally { await db.drop(); }
});


it.skipIf(!hasTestDatabase)('coalesces security events across processes without copying arbitrary claim fields', async () => {
  const db = await createTestDatabase();
  try {
    const claim = { project_id: 'p', agent_id: 'a', runner_id: 'r', group_id: 'g', secret: 'must never appear' };
    const send = (role: 'api'|'vault') => securityEvent(db.pool(role), claim, 'runner.release_denied', 'unknown');
    await Promise.all([send('api'),send('vault'),send('api')]);
    await db.admin().query("UPDATE security_windows SET sent_at=now()-interval '16 minutes'");
    await send('vault');
    const rows = (await db.admin().query('SELECT data FROM budget_event_outbox')).rows;
    expect(rows.map(r => r.data.suppressed).sort()).toEqual([0,2]);
    expect(JSON.stringify(rows)).not.toContain(claim.secret);
    expect(JSON.stringify(rows)).not.toContain('unknown');
  } finally { await db.drop(); }
});

it.skipIf(!hasTestDatabase)('counts inaccessible agents without returning their names or projects', async () => {
  const db = await createTestDatabase();
  try {
    await db.admin().query(`INSERT INTO agents(id,project_id,group_id,name,current_version_id)
      VALUES ('a','p','g','visible','one'),('b','q','g','invisible','two');
      INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
      SELECT current_version_id,id,1,'{"profiles":["model"]}','{}','user' FROM agents`);
    expect(await usedBy(db.pool('api'), 'profiles','model',['p'],true)).toEqual({ names:['visible'], hidden:1 });
  } finally { await db.drop(); }
});

it.skipIf(!hasTestDatabase)('sends one notice per active condition and rearms after recovery', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await db.admin().query(`INSERT INTO groups(group_id,name) VALUES ('g','group');
      INSERT INTO runners(runner_id,group_id,name,created_at) VALUES ('r','g','runner',now()-interval '11 minutes');
      INSERT INTO credentials(id,org_id,name,type,status,oauth_status)
        VALUES ('c','org',E'cred\\n'||repeat('x',100),'mcp-oauth','active',jsonb_build_object('grant_expires_at',now()+interval '13 days'));
      INSERT INTO ledger_buckets(id,level,key,period,period_start,cap_usd,spent_usd)
      VALUES ('b','project','p','day',(now() AT TIME ZONE 'UTC')::date,10,10)`);
    await Promise.all([refreshNotices(pool,['r']),refreshNotices(pool,['r'])]);
    const count = async () => (await db.admin().query("SELECT * FROM budget_event_outbox WHERE kind='runner.notice'")).rowCount;
    expect(await count()).toBe(4);
    const {rows} = await db.admin().query("SELECT data FROM budget_event_outbox WHERE kind='runner.notice'");
    expect(rows.map(row => row.data)).toEqual(expect.arrayContaining([
      expect.objectContaining({label:'cred'+'x'.repeat(92)}),
      expect.objectContaining({label:'runner'}),
      expect.objectContaining({subject:{scope:'project',id:'p',period:'day'}}),
    ]));
    const event = (condition: string) => rows.find(r => r.data.condition === condition).data.event_id;
    expect(await noticeRouting(pool,event('offline'))).toEqual({groups:['g']});
    expect(await noticeRouting(pool,event('expiry'))).toEqual({groups:'all',projects:'none'});
    await db.admin().query(`UPDATE credentials SET sharing='{"projects":["p"]}' WHERE id='c'`);
    expect(await noticeRouting(pool,event('expiry'))).toEqual({groups:'all',projects:['p']});
    await db.admin().query("UPDATE credentials SET status='revoked' WHERE id='c'");
    expect(await noticeRouting(pool,event('expiry'))).toEqual({});
    await pool.query('UPDATE runners SET last_heartbeat_at=now()');
    await refreshNotices(pool,['r']);
    await pool.query("UPDATE runners SET last_heartbeat_at=now()-interval '11 minutes'");
    await refreshNotices(pool,['r']);
    expect(await count()).toBe(5);
  } finally { await db.drop(); }
});

it('does not expose settings or a matched rule to a restricted reader', () => {
  const record = { target:'api.example.com', layer:'organization', rule:'sensitive' };
  expect(denialView(record,false)).toEqual({ target:'api.example.com' });
  expect(denialView(record,true)).toEqual({ target:'api.example.com',layer:'organization' });
});

it.skipIf(!hasTestDatabase)('coalesces concurrent denial writers and carries repeats into the next window', async () => {
  const db = await createTestDatabase();
  try {
    const pools = [db.pool('api'), db.pool('api')];
    const claim = { project_id:'p', agent_id:'a', sub:'step', runner_id:'r', group_id:'g' };
    const send = (i: number) => recordDenial(pools[i % 2]!,claim,'host','step');
    await Promise.all(Array.from({length:20},(_,i) => send(i)));
    const admin = db.admin();
    expect((await admin.query('SELECT * FROM audit_log')).rowCount).toBe(1);
    await admin.query("UPDATE denial_windows SET sent_at=now()-interval '16 minutes'");
    await Promise.all([send(1),send(2)]);
    const log = await admin.query('SELECT detail FROM audit_log ORDER BY seq');
    expect(log.rows.map(r => r.detail.suppressed)).toEqual([0,19]);
    await recordDenial(pools[0]!,claim,'host','agent');
    expect((await denials(pools[0]!,'p','a',false))).toEqual(Array(3).fill({target:'host'}));
  } finally { await db.drop(); }
});

it.skipIf(!hasTestDatabase)('backs off quietly when an older core rejects notices and still delivers budgets', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('scheduler');
    await pool.query(`INSERT INTO budget_event_outbox(id,group_id,runner_id,kind,data)
      VALUES ('a','g','r','runner.notice','{}'),('b','g','r','runner.release_denied','{}'),
        ('c','g','r','runner.budget_threshold','{}')`);
    const sent: string[] = [];
    const warnings: string[] = [];
    const now = Date.now()+1000;
    const flush = (seconds: number) => deliverBudgetAlerts(pool, {
      coreUrl:'https://core.invalid',installId:'install',token:'fake',
      log:{warn: message => warnings.push(message)},
      fetch: async (_,init) => {
        const kind = JSON.parse(String(init?.body)).kind;
        sent.push(kind);
        return new Response(null,{status:kind==='runner.budget_threshold'?204:422});
      },
    },new Date(now+seconds*1000));
    await flush(0);
    expect(sent).toEqual(['runner.notice','runner.release_denied','runner.budget_threshold']);
    await flush(20);
    expect(sent).toHaveLength(3);
    await flush(60);
    expect(sent).toHaveLength(5);
    expect((await pool.query('SELECT attempts FROM budget_event_outbox')).rows).toEqual([{attempts:2},{attempts:2}]);
    expect(warnings).toEqual([]);
  } finally { await db.drop(); }
});
