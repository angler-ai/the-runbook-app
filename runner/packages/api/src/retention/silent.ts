import type pg from 'pg';
import { withTransaction } from '@runbook/runner-shared/db';
import { HttpError } from '@runbook/runner-shared/http';
import type { PublicRequest } from '../server.ts';
import { retentionLeaderLock, snapshot } from './job.ts';

export const silentPath = '/runner/v1/internal/slack-silent/v2';

export async function silentRequest(pool: pg.Pool, org: string, liveDays: number | null, request: PublicRequest) {
  const { claims, method, target } = request;
  if (!request.assertion || method !== 'POST' || target !== silentPath ||
      claims.org_id !== org || claims.user_id !== 'system:slack-retention' || claims.principal !== 'agent' ||
      claims.scopes.length !== 0) {
    throw new HttpError(403, 'auth.denied', 'A core retention assertion is required.');
  }
  const body = request.body as { project_id: string; execution_id: string };
  if (typeof body?.project_id !== 'string' || !body.project_id ||
      typeof body.execution_id !== 'string' || !body.execution_id) {
    throw new HttpError(400, 'request.invalid', 'A project and execution are required.');
  }
  return { body: { result: await purgeSilent(pool, body.project_id, body.execution_id, liveDays) } };
}

export async function purgeSilent(pool: pg.Pool, project: string, execution: string, liveDays: number | null) {
  return withTransaction(pool, async db => {
    await db.query("SET LOCAL lock_timeout = '2s'");
    const { rows: [leader] } = await db.query('SELECT pg_try_advisory_xact_lock($1) AS locked', [retentionLeaderLock]);
    if (leader.locked) await db.query('SELECT lock_runner_archive_detail()');
    const { rows } = await db.query<{ step_run_id: string; busy: boolean; write_risk: boolean | null }>(`
      SELECT step_run_id, write_risk, project_id <> $2 OR released_at IS NULL OR
        (sandbox_started_at IS NOT NULL AND sandbox_stopped_at IS NULL) AS busy
      FROM slots WHERE execution_id=$1`, [execution, project]);
    if (rows.some(row => row.busy)) return 'busy';
    if (rows.some(row => row.write_risk !== false)) return 'kept';
    const steps = rows.map(row => row.step_run_id);
    if ((await db.query(`SELECT FROM tool_calls t WHERE step_run_id=ANY($1)
      AND NOT EXISTS (SELECT FROM read_tool_calls r WHERE r.id=t.id) LIMIT 1`, [steps])).rowCount) return 'kept';
    if ((await db.query(`SELECT FROM ledger_reservations WHERE step_run_id=ANY($1) AND (status='reserved' OR usage_pending)
      UNION ALL SELECT FROM pending_step_costs WHERE step_run_id=ANY($1)
      UNION ALL SELECT FROM releases WHERE step_run_id=ANY($1) AND status='live' AND expires_at>=now()`, [steps])).rowCount) return 'busy';
    if ((await db.query('SELECT FROM runner_archive_steps WHERE step_run_id=ANY($1)', [steps])).rowCount) return 'archived';

    // A crashed upload can leave a pending day after releasing its lock.
    // Use the archiver's actual eligibility rules, including the frozen cutoff.
    const pending = await db.query('SELECT day::text FROM runner_archive_days WHERE archived_at IS NULL');
    if (pending.rowCount) {
      if (liveDays === null) return 'busy';
      const cutoff = new Date(Date.parse(pending.rows[0].day) - liveDays * 86_400_000);
      if ((await db.query(`SELECT FROM (${snapshot}) candidate LIMIT 1`, [cutoff, steps])).rowCount) return 'archived';
    }
    if (!leader.locked) return 'busy';
    await db.query('INSERT INTO silent_slack_steps SELECT unnest($1::text[]) ON CONFLICT DO NOTHING', [steps]);
    for (const table of ['transcripts', 'tool_calls', 'releases']) {
      await db.query(`DELETE FROM ${table} WHERE step_run_id=ANY($1)`, [steps]);
    }
    return 'purged';
  });
}
