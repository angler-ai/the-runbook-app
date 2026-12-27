import type pg from 'pg';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { withTransaction } from '@runbook/runner-shared/db';
import { appendAuditInTransaction } from '@runbook/runner-shared/audit';

interface Denial { target: string; layer: string; execution_id?: string }
export function denialView(row: Denial, admin: boolean) {
  return { target: row.target, ...(admin && { layer: row.layer, ...(row.execution_id && { execution_id:row.execution_id }) }) };
}

export async function recordDenial(pool: pg.Pool, claims: Pick<GrantClaims,'agent_id'|'project_id'|'sub'|'group_id'|'runner_id'>, target: string, layer: string) {
  await withTransaction(pool, async client => {
    const { rows:[window] } = await client.query(`
      INSERT INTO denial_windows AS w(project_id,agent_id,step_run_id,target,layer,sent_at)
      VALUES ($1,$2,$3,$4,$5,statement_timestamp())
      ON CONFLICT (project_id,agent_id,step_run_id,target,layer) DO UPDATE SET
        held = CASE WHEN excluded.sent_at >= w.sent_at + interval '15 minutes' THEN 0 ELSE w.held+1 END,
        reported = w.held,
        sent_at = CASE WHEN excluded.sent_at >= w.sent_at + interval '15 minutes' THEN excluded.sent_at ELSE w.sent_at END
      RETURNING held,reported`, [claims.project_id,claims.agent_id,claims.sub,target,layer]);
    if (Number(window.held)) return;
    await appendAuditInTransaction(client, {
      actor: { kind:'process', id:'gateway' }, action:'access.blocked', resource_type:'agent',
      resource_id:claims.agent_id, group_id:claims.group_id, runner_id:claims.runner_id,
      detail:{ project_id:claims.project_id, step_run_id:claims.sub, target, layer, suppressed:Number(window.reported) },
    });
  });
}

export async function denials(pool: pg.Pool, project: string, agent: string, admin: boolean) {
  const { rows } = await pool.query<Denial>(`
    SELECT detail->>'target' AS target, detail->>'layer' AS layer,
      (SELECT s.execution_id FROM slots s WHERE s.step_run_id=detail->>'step_run_id'
        AND s.project_id=$2 AND s.agent_id=$1 ORDER BY s.created_at DESC LIMIT 1) AS execution_id
    FROM audit_log
    WHERE action='access.blocked' AND resource_type='agent' AND resource_id=$1
      AND detail->>'project_id'=$2 AND at >= now()-interval '7 days'
    ORDER BY seq DESC LIMIT 20`, [agent,project]);
  return rows.map(row => denialView(row,admin));
}
