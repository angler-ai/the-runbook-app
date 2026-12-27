import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { reviewDigest } from '@runbook/runner-shared/config-review';
export { reviewDigest } from '@runbook/runner-shared/config-review';
import { HttpError } from '@runbook/runner-shared/http';
import { authorize } from '../authorize.ts';
import type { PublicRequest } from '../server.ts';
import type { Proposal } from './proposals.ts';

export const external = (p: Proposal) =>
  p.kind === 'group.projects' ||
  (p.kind === 'catalog.change' && p.diff.resource === 'anthropic-vaults' && p.diff.method !== 'DELETE') ||
  (p.kind === 'credential.change' && p.diff.operation === 'revoke');
const conflict = () =>
  new HttpError(409, 'proposal.pending', 'Refresh the proposal. A decision is already in progress.');

// Session lock spans both commits, never a transaction around the network call.
// Discard the connection even on cancellation so no session lock can escape.
export async function externalApproval(
  pool: pg.Pool,
  request: PublicRequest,
  id: string,
  apply?: (request: PublicRequest, proposal: Proposal, client: pg.PoolClient) => Promise<unknown>,
) {
  const { claims } = request;
  if (claims.principal !== 'human' || !claims.session_hash)
    throw new HttpError(403, 'auth.browser_session_required', 'Approve in the browser.');
  const db = await pool.connect();
  try {
    if (!(await db.query('SELECT pg_try_advisory_lock(hashtextextended($1,7419024)) AS locked', [id])).rows[0].locked)
      throw conflict();
    await db.query('BEGIN');
    const p = (await db.query<Proposal>('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (!p || !external(p) || p.status !== 'open') throw new HttpError(409, 'proposal.closed', 'Refresh the proposal.');
    if (
      authorize(claims, 'approve', p.project_id ? { kind: 'agent', projectId: p.project_id } : { kind: 'org' }) !==
      'allow'
    )
      throw new HttpError(403, 'auth.denied', 'A resource administrator must approve.');
    const previous = (await db.query('SELECT * FROM pending_approvals WHERE proposal_id=$1', [id])).rows[0];
    if (!previous && p.expires_at.getTime() <= Date.now())
      throw new HttpError(410, 'proposal.expired', 'Submit another proposal.');
    const body = request.body as { review_digest?: string; retry_attempt?: string } | undefined;
    const digest = reviewDigest(p);
    if (body?.review_digest !== digest || (previous && previous.review_digest !== digest))
      throw new HttpError(409, 'runner.proposal_stale', 'Review the latest proposal before deciding.');
    if (previous?.attempt !== body?.retry_attempt || (!apply && !previous)) throw conflict();
    if (previous) await db.query('DELETE FROM pending_approvals WHERE proposal_id=$1', [id]);
    if (!apply) {
      await db.query("UPDATE proposals SET status='rejected',decided_at=now(),decided_by=$2 WHERE id=$1", [
        id,
        claims.user_id,
      ]);
      await db.query(
        "INSERT INTO audit_log(id,actor,action,resource_type,resource_id) VALUES ($1,$2,'proposal.closed_unconfirmed','proposal',$3)",
        [randomUUID(), { kind: 'user', id: claims.user_id }, id],
      );
      await db.query('COMMIT');
      return;
    }
    const attempt = randomUUID();
    await db.query('INSERT INTO pending_approvals(proposal_id,attempt,reviewer,review_digest) VALUES ($1,$2,$3,$4)', [
      id,
      attempt,
      claims.user_id,
      digest,
    ]);
    await db.query('COMMIT');
    await apply(request, p, db);
    await db.query('BEGIN');
    const current = (await db.query<Proposal>('SELECT * FROM proposals WHERE id=$1 FOR UPDATE', [id])).rows[0];
    if (
      !current ||
      current.status !== 'open' ||
      reviewDigest(current) !== digest ||
      !(await db.query('DELETE FROM pending_approvals WHERE proposal_id=$1 AND attempt=$2', [id, attempt])).rowCount
    )
      throw conflict();
    await db.query("UPDATE proposals SET status='approved',decided_at=now(),decided_by=$2 WHERE id=$1", [
      id,
      claims.user_id,
    ]);
    await db.query(
      "INSERT INTO audit_log(id,actor,action,resource_type,resource_id) VALUES ($1,$2,'proposal.approved','proposal',$3)",
      [randomUUID(), { kind: 'user', id: claims.user_id }, id],
    );
    await db.query('COMMIT');
  } finally {
    db.release(true);
  }
}
