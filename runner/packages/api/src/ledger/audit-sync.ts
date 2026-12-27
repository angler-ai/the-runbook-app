import type pg from 'pg';

// The chain is the queue. A lost response is harmless because core stores
// its per-installation cursor and rows in one transaction.
export async function syncAudit(db: pg.Pool, core: string, install: string, token: string) {
  const send = async (data: unknown) => {
    const response = await fetch(`${core}/v1/runner-installs/${encodeURIComponent(install)}/events`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      redirect: 'error',
      signal: AbortSignal.timeout(10000),
      body: JSON.stringify({ kind: 'runner.audit', data }),
    });
    if (response.status !== 200) throw Error('audit unavailable');
    return ((await response.json()) as { cursor: string }).cursor;
  };
  let after = await send(null);
  for (let page = 0; page < 25; page++) {
    if (!/^[0-9]{0,19}$/.test(after)) throw Error('invalid cursor');
    const { rows } = await db.query(
      `SELECT seq::text AS id, floor(extract(epoch FROM at)*1000)::double precision AS at_ms,
    actor->>'kind' AS kind, CASE WHEN actor->>'id' ~ '^usr_[[:alnum:]]{26}$' THEN actor->>'id' END AS actor,
    action FROM audit_log WHERE seq>$1 ORDER BY seq LIMIT 200`,
      [after || '0'],
    );
    const next = rows.at(-1)?.id ?? after;
    after = await send({ after, next, items: rows });
    if (rows.length < 200 || after !== next) return;
  }
}
