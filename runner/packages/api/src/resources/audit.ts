import type pg from 'pg';
import { HttpError } from '@runbook/runner-shared/http';
import { chainHash, verifyAuditChain } from '@runbook/runner-shared/audit';

export async function exportAudit(pool: pg.Pool, after = '0') {
  const { rows } = await pool.query(
    `SELECT seq::text, id, at, actor, action, resource_type, resource_id, group_id, runner_id, detail,
       db_role, encode(prev_hash,'hex') AS prev_hash, encode(hash,'hex') AS hash
     FROM audit_log WHERE seq > $1 ORDER BY audit_log.seq LIMIT 1000`, [after],
  );
  const chain = await verifyAuditChain(pool);
  return { chain, items: rows };
}

export async function agentAudit(pool: pg.Pool, project: string, agent: string, after: string) {
  const { rows } = await pool.query(
    `SELECT l.seq::text, l.id, l.at, l.actor, l.action, l.resource_type, l.resource_id, l.detail
     FROM audit_log l JOIN agents a ON a.id = l.resource_id
     WHERE a.project_id = $1 AND a.id = $2 AND l.resource_type = 'agent' AND l.action <> 'access.blocked' AND l.seq > $3
     ORDER BY l.seq LIMIT 1000`, [project, agent, after],
  );
  return { items: rows };
}

function cursor(value: string | null) {
  if (!value || !/^\d{1,19}$/.test(value) || BigInt(value) > 9223372036854775807n)
    throw new HttpError(400, 'audit.invalid_cursor', 'invalid audit cursor');
  return value;
}

export async function browseAudit(pool: pg.Pool, params: URLSearchParams) {
  const dates = ['from', 'until'].map((key) => {
    const date = params.get(key);
    if (!date) return null;
    const value = new Date(date);
    if (!Number.isFinite(value.getTime())) throw new HttpError(400, 'audit.invalid_date', 'invalid audit date');
    return value;
  });
  // A single OR can make PostgreSQL walk the entire primary key for
  // absent resources. Bound each ordered scan before merging the pages.
  const resource = params.get('resource');
  const page = (match: string) => `SELECT seq, id, at, actor, action, resource_type, resource_id, group_id, runner_id, detail, db_role
     FROM audit_log WHERE ($1::bigint IS NULL OR seq < $1)
       AND ($2::text IS NULL OR actor->>'id' = $2)
       AND ${match}
       AND ($4::timestamptz IS NULL OR at >= $4) AND ($5::timestamptz IS NULL OR at < $5)
     ORDER BY seq DESC LIMIT 101`;
  const { rows } = await pool.query(resource
    ? `(${page('resource_id = $3')}) UNION ALL (${page('resource_type = $3 AND resource_id IS DISTINCT FROM $3')})
       ORDER BY seq DESC LIMIT 101`
    : page('$3::text IS NULL'),
    [params.has('before') ? cursor(params.get('before')) : null, params.get('actor') || null, params.get('resource') || null, ...dates]);
  return { items: rows.slice(0, 100), next: rows.length > 100 ? rows[99].seq as string : null };
}

export async function verifyPage(pool: pg.Pool, params: URLSearchParams) {
  const after = cursor(params.get('after') ?? '0');
  const end = params.has('end') ? cursor(params.get('end')) :
    String((await pool.query('SELECT coalesce(max(seq),0) AS last FROM audit_log')).rows[0].last);
  const hash = params.get('hash') ?? '';
  if (after !== '0' && !/^[a-f0-9]{64}$/.test(hash))
    throw new HttpError(400, 'audit.invalid_cursor', 'invalid audit hash');
  let prev: Buffer = after === '0' ? Buffer.alloc(32) : Buffer.from(hash, 'hex');
  const { rows } = await pool.query(
    `SELECT seq, id, prev_hash, hash, audit_canonical(a) AS canonical FROM audit_log a
     WHERE seq > $1 AND seq <= $2 ORDER BY seq LIMIT 1000`, [after, end]);
  for (const row of rows) {
    if (!row.prev_hash.equals(prev) || !chainHash(prev, row.canonical).equals(row.hash))
      return { ok: false, broken_at: row.id };
    prev = row.hash;
  }
  const last = String(rows.at(-1)?.seq ?? after);
  if (last === end) return { ok: true };
  if (!rows.length) return { ok: false };
  return { next: { after: last, end, hash: prev.toString('hex') } };
}
