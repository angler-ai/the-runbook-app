import type pg from 'pg';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { authorize } from '../authorize.ts';

/**
 * One small row per visible agent, without loading configurations or activity
 * pages in the browser. Slots survive detail archival. The activity index on
 * (project_id, agent_id, reported_at) lets us stop at the latest success.
 */
export async function setupProgress(pool: pg.Pool, claims: UserAssertionClaims, query: URLSearchParams) {
  const projects = Object.keys(claims.project_roles).filter((projectId) =>
    authorize(claims, 'read', { kind: 'agent', projectId }) === 'allow');
  const { rows } = await pool.query(
    `SELECT a.project_id, a.group_id, a.id AS agent_id, a.name AS agent_name, a.status = 'archived' AS archived,
       CASE WHEN EXISTS (SELECT FROM groups g WHERE g.group_id=a.group_id AND g.kind='anthropic')
         AND NOT coalesce(jsonb_typeof(v.config#>'{limits,max_cost_usd}')='number' AND
           (v.config#>'{limits,max_cost_usd}') >= '0'::jsonb,false)
         THEN true END AS missing_cost_limit,
       EXISTS (
         SELECT FROM jsonb_array_elements(v.config->'mcp') binding
         JOIN mcp_servers m ON m.id = binding->>'server_id'
         JOIN mcp_tool_snapshots pin ON pin.id = m.pinned_snapshot_id AND pin.server_id = m.id
         WHERE m.deleted_at IS NULL AND ($2::text IS NULL OR m.id = $2)
           AND (m.sharing->>'projects' = 'all' OR m.sharing->'projects' ? a.project_id)
           AND pin.tools @> jsonb_build_array(jsonb_build_object('name', binding->>'tool'))
           AND NOT (m.never_allowed ? (binding->>'tool'))
           AND (m.credential_id IS NULL OR EXISTS (
             SELECT FROM credentials c WHERE c.id = m.credential_id AND c.org_id = $3 AND c.status = 'active'
               AND c.deleted_at IS NULL AND (c.sharing->>'projects' = 'all' OR c.sharing->'projects' ? a.project_id)
               AND v.config->'credentials' @> jsonb_build_array(jsonb_build_object('credential_id', c.id, 'delivery', 'mcp'))
           ))
       ) AS has_tool,
       (SELECT s.execution_id FROM slots s
        WHERE s.project_id = a.project_id AND s.agent_id = a.id AND s.group_id = a.group_id
          AND s.outcome = 'succeeded' AND s.execution_id IS NOT NULL
          AND ($2::text IS NULL OR EXISTS (
            SELECT FROM tool_calls t WHERE t.step_run_id = s.step_run_id AND t.project_id = s.project_id
              AND t.agent_id = s.agent_id AND t.server_id = $2 AND t.error IS NULL
              AND v.config->'mcp' @> jsonb_build_array(jsonb_build_object('server_id', t.server_id, 'tool', t.tool))
          ))
        ORDER BY s.reported_at DESC LIMIT 1) AS execution_id
     FROM agents a LEFT JOIN agent_versions v ON v.id = a.current_version_id
     WHERE a.project_id = ANY($1::text[]) AND ($4::text IS NULL OR a.id = $4)
     ORDER BY a.project_id, a.name`, [projects, query.get('connection'), claims.org_id, query.get('agent')],
  );
  return { items: rows.map(({ missing_cost_limit, agent_name, ...row }) => missing_cost_limit ? { ...row, agent_name, missing_cost_limit:true } : row) };
}
