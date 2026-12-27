import type pg from 'pg';

// One installation per database. A catalog administrator still needs a
// project role to see an agent's name. Suppress names before returning rows.
export async function usedBy(db: pg.Pool | pg.PoolClient, resource: string, id: string, projects: string[], admin: boolean) {
  const { rows } = await db.query<{ name: string | null }>(`
    SELECT CASE WHEN a.project_id=ANY($3::text[]) THEN a.name END AS name
    FROM agents a JOIN agent_versions v ON v.id=a.current_version_id AND v.agent_id=a.id
    WHERE a.status <> 'archived' AND CASE $1::text
      WHEN 'profiles' THEN v.config->'profiles' ? $2
      WHEN 'environments' THEN v.config->>'environment_id'=$2
      WHEN 'credentials' THEN v.config->'credentials' @> jsonb_build_array(jsonb_build_object('credential_id',$2::text))
      WHEN 'mcp-servers' THEN v.config->'mcp' @> jsonb_build_array(jsonb_build_object('server_id',$2::text))
    END
    UNION ALL
    SELECT CASE WHEN $4 OR sharing->>'projects'='all' OR sharing->'projects' ?| $3 THEN name END
      FROM profiles WHERE $1='providers' AND provider_id=$2
    UNION ALL
    SELECT CASE WHEN $4 OR sharing->>'projects'='all' OR sharing->'projects' ?| $3 THEN name END
      FROM providers WHERE $1='credentials' AND credential_id=$2
    UNION ALL
    SELECT CASE WHEN $4 OR sharing->>'projects'='all' OR sharing->'projects' ?| $3 THEN name END
      FROM mcp_servers WHERE $1='credentials' AND credential_id=$2 AND deleted_at IS NULL
    UNION ALL
    SELECT CASE WHEN $4 THEN e.name END FROM environments e JOIN LATERAL
      (SELECT config FROM environment_versions WHERE environment_id=e.id ORDER BY version DESC LIMIT 1) v ON true
      WHERE $1='credentials' AND e.deleted_at IS NULL AND EXISTS (
        SELECT FROM jsonb_each(v.config->'credential_env') item
        WHERE item.value=to_jsonb($2::text) OR item.value->>'credential_id'=$2)
    ORDER BY name`, [resource,id,projects,admin]);
  const names = rows.flatMap(row => row.name === null ? [] : [row.name]);
  return { names, hidden: rows.length - names.length };
}
