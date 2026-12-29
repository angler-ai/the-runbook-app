import type pg from 'pg';
import { withTransaction } from '@runbook/runner-shared/db';

// Only active conditions occupy rows. Remove recovered conditions and
// enqueue fresh ones against one database snapshot, independently of the
// configurable webhook percentages. Only display labels and routing identifiers leave the database.
export async function refreshNotices(pool: pg.Pool, runners: string[]) {
  await withTransaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('runner_notices'))");
    await client.query(`DELETE FROM denial_windows WHERE ctid IN (
      SELECT ctid FROM denial_windows WHERE sent_at < now()-interval '7 days' LIMIT 1000)`);
    await client.query(`
      WITH active(condition,resource,project_id,label,subject) AS MATERIALIZED (
        SELECT 'offline',runner_id,NULL::text,name,jsonb_build_object('scope','runner','id',runner_id) FROM runners
          WHERE runner_id=ANY($1::text[]) AND coalesce(last_heartbeat_at,created_at)<=now()-interval '10 minutes'
        UNION ALL
        SELECT 'expiry',id,project_id,name,jsonb_build_object('scope','credential') FROM credentials
          WHERE status='active' AND deleted_at IS NULL AND
            (oauth_status->>'grant_expires_at')::timestamptz <= now()+interval '14 days'
        UNION ALL
        SELECT 'budget_'||pct,b.id,CASE WHEN b.level='project' THEN b.key ELSE a.project_id END,
          CASE b.level WHEN 'org' THEN 'Organization' WHEN 'assistant' THEN 'Assistant' WHEN 'project' THEN b.key
            WHEN 'agent' THEN a.name WHEN 'environment' THEN e.name WHEN 'group' THEN g.name END,
          jsonb_build_object('scope',b.level,'id',b.key,'period',b.period)
        FROM ledger_buckets b CROSS JOIN (VALUES (80),(100)) thresholds(pct)
        LEFT JOIN agents a ON b.level='agent' AND b.key=a.id
        LEFT JOIN environments e ON b.level='environment' AND e.id=b.key
        LEFT JOIN groups g ON b.level='group' AND g.group_id=b.key
        WHERE b.level <> 'assistant_user' AND b.period IN ('day','month') AND b.cap_usd>0
          AND b.period_start=date_trunc(b.period,now() AT TIME ZONE coalesce((SELECT time_zone FROM policy WHERE id=1),'UTC'))::date
          AND (b.spent_usd+b.overrun_usd)*100 >= b.cap_usd*pct
          AND (b.level<>'agent' OR a.id IS NOT NULL)
      ), recovered AS (
        DELETE FROM runner_notices n WHERE NOT EXISTS
          (SELECT FROM active a WHERE a.condition=n.condition AND a.resource=n.resource)
      ), fresh AS (
        INSERT INTO runner_notices(condition,resource,project_id,label,subject)
        SELECT condition,resource,project_id,left(regexp_replace(coalesce(label,resource),'[[:cntrl:]]','','g'),96),subject FROM active ON CONFLICT DO NOTHING RETURNING *
      )
      INSERT INTO budget_event_outbox(id,group_id,runner_id,kind,data)
      SELECT event_id,'','','runner.notice',jsonb_build_object('event_id',event_id,
        'condition',condition,'project_id',f.project_id,'label',f.label,'subject',f.subject)
      FROM fresh f`, [runners]);
  });
}

// Resolve sharing again on every attempt. A queue backlog or an older core
// must not preserve access that an administrator has since removed.
export async function noticeRouting(db: pg.Pool, eventId: string) {
  const { rows: [row] } = await db.query(`
    SELECT CASE subject->>'scope'
      WHEN 'runner' THEN (SELECT jsonb_build_object('groups',jsonb_build_array(group_id))
        FROM runners WHERE runner_id=n.resource)
      WHEN 'credential' THEN (SELECT jsonb_build_object('groups',groups,'projects',sharing->'projects')
        FROM credentials WHERE id=n.resource AND status='active' AND deleted_at IS NULL)
      WHEN 'agent' THEN (SELECT jsonb_build_object('groups',jsonb_build_array(group_id))
        FROM agents WHERE id=n.subject->>'id' AND project_id=n.project_id AND status<>'archived')
      WHEN 'environment' THEN (SELECT jsonb_build_object('bindings',
        jsonb_agg(DISTINCT jsonb_build_array(u.group_id,u.project_id)))
        FROM agents u JOIN agent_versions v ON v.id=u.current_version_id
        WHERE u.status<>'archived' AND v.config->>'environment_id'=n.subject->>'id')
    END AS routing FROM runner_notices n WHERE event_id=$1`, [eventId]);
  const routing = row?.routing ?? {};
  return Buffer.byteLength(JSON.stringify(routing)) < 12000 ? routing : {};
}
