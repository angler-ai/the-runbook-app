import { external, externalApproval, reviewDigest } from './pending-approval.ts';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import { withTransaction } from '@runbook/runner-shared/db';
import { HttpError } from '@runbook/runner-shared/http';
import { authorize, type Resource } from '../authorize.ts';
import type { PublicRequest } from '../server.ts';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';

export function proposalExpiry(now: Date): Date {
  return new Date(now.getTime() + 7 * 24 * 60 * 60 * 1000);
}

export async function createProposal(pool: pg.Pool, claims: UserAssertionClaims, input: {
  kind: string; targetType: string; targetId: string | null; projectId?: string; diff: Record<string, unknown>;
}, now = new Date()) {
  const id = randomUUID();
  const expiresAt = proposalExpiry(now);
  await pool.query(
    `INSERT INTO proposals(id, kind, target_type, target_id, diff, proposed_by, sponsor_id, expires_at, project_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
    [id, input.kind, input.targetType, input.targetId, JSON.stringify(input.diff), claims.user_id, claims.sponsor_id, expiresAt, input.projectId ?? null],
  );
  return { id, expires_at: expiresAt.toISOString() };
}


export interface Proposal {
  id: string;
  kind: string;
  target_id: string | null;
  project_id?: string | null;
  diff: Record<string, unknown>;
  status: string;
  expires_at: Date;
}

type Apply = (request: PublicRequest, proposal: Proposal, client: pg.PoolClient) => Promise<unknown>;

export function proposalResources(pool: pg.Pool, apply: Apply, sync: () => Promise<void>, reviewed=false) {
  return async (request: PublicRequest, id?: string, operation?: string) => {
    const { claims, method } = request;
    const orgAdmin = claims.org_role === 'owner' || claims.org_role === 'admin';
    if (method === 'GET' && !operation) {
      const { rows } = await pool.query(
        `SELECT id,kind,target_type,target_id,diff,proposed_by,sponsor_id,project_id,reason,
           created_at,expires_at,decided_at,decided_by,
           (SELECT attempt FROM pending_approvals WHERE proposal_id=proposals.id) AS retry_attempt,
           CASE WHEN kind='config.v1' AND EXISTS (SELECT 1 FROM config_withdrawals w WHERE w.proposal_id=proposals.id) THEN 'withdrawn'
                WHEN kind='config.v1' AND EXISTS (SELECT 1 FROM config_decisions d WHERE d.proposal_id=proposals.id AND d.outcome='stale') THEN 'stale'
                WHEN status='open' AND EXISTS(SELECT 1 FROM pending_approvals WHERE proposal_id=proposals.id) THEN 'open' WHEN status = 'open' AND expires_at <= now() THEN 'expired' ELSE status END AS status
         FROM proposals WHERE ($1::text IS NULL OR id = $1) AND (
           (kind='config.v1' AND (sponsor_id=$5 OR (project_id IS NULL AND $3) OR project_id=ANY($4::text[]))
             AND EXISTS (SELECT 1 FROM config_proposal_details d WHERE d.proposal_id=proposals.id AND d.org_id=$6 AND d.install_id=$7)) OR
           (kind = 'agent.change' AND diff->>'project_id' = ANY($2::text[])) OR
           (kind = 'credential.change' AND project_id = ANY($4::text[])) OR
           (kind IN ('credential.change', 'catalog.change', 'group.projects') AND project_id IS NULL AND $3)
         ) ORDER BY created_at DESC LIMIT 1000`,
        [id ?? null, Object.keys(claims.project_roles), orgAdmin,
          Object.entries(claims.project_roles).filter(([, role]) => role === 'admin').map(([project]) => project),claims.user_id,claims.org_id,claims.aud?.slice(7)],
      );
      if(reviewed) for(const row of rows) if(row.kind!=='config.v1') row.review_digest=reviewDigest(row);
      for (const row of rows) if (row.kind === 'config.v1') {
        row.review_digest = row.diff.review_digest;
        const browser=claims.principal==='human' && !!claims.session_hash;
        row.can_withdraw=browser && row.sponsor_id===claims.user_id && claims.scopes.includes('runner:admin');
        const admin=row.project_id ? claims.project_roles[row.project_id]==='admin' : orgAdmin;
        if(id && browser && admin && claims.scopes.includes('runner:admin')){
          const {rows:[detail]}=await pool.query(
            'SELECT before_state,after_state FROM config_proposal_details WHERE proposal_id=$1 AND org_id=$2 AND install_id=$3 AND review_digest=$4',
            [id,claims.org_id,claims.aud.slice(7),row.review_digest]);
          if(detail) row.review={before:detail.before_state,after:detail.after_state};
        }
      }
      return id ? { status: rows.length ? 200 : 404, body: rows[0] } : { body: { items: rows } };
    }
    if (!id || method !== 'POST' || (operation !== 'approve' && operation !== 'reject')) {
      throw new HttpError(404, 'proposal.not_found', 'proposal unavailable');
    }
    const closePending = operation === 'reject' && (request.body as { retry_attempt?: unknown } | null)?.retry_attempt != null;
    if (reviewed && (operation === 'approve' || closePending)) {
      const p=(await pool.query<Proposal>('SELECT * FROM proposals WHERE id=$1',[id])).rows[0];
      if(p && external(p)){
        await externalApproval(pool, request, id, closePending ? undefined : apply);
        if (!closePending) await sync();
        return {status:204};
      }
    }
    const status = await withTransaction(pool, async (client) => {
      const { rows: [proposal] } = await client.query<Proposal>('SELECT * FROM proposals WHERE id = $1 FOR UPDATE', [id]);
      if (!proposal) throw new HttpError(404, 'proposal.not_found', 'proposal unavailable');
      if((await client.query('SELECT 1 FROM pending_approvals WHERE proposal_id=$1',[id])).rowCount)
        throw new HttpError(409,'proposal.pending','Refresh the proposal to retry or close without retrying.');
      let resource: Resource;
      if (proposal.kind === 'agent.change' && typeof proposal.diff.project_id === 'string') {
        resource = { kind: 'agent', projectId: proposal.diff.project_id };
      } else if (proposal.kind === 'credential.change' && proposal.project_id) {
        resource = { kind: 'agent', projectId: proposal.project_id };
      } else if (proposal.kind === 'credential.change' || proposal.kind === 'catalog.change' || proposal.kind === 'group.projects') {
        resource = { kind: 'org' };
      } else {
        throw new HttpError(422, 'proposal.invalid', 'invalid proposal');
      }
      if (authorize(claims, 'approve', resource) !== 'allow') throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      if (proposal.status === 'expired') return 410;
      if (proposal.status !== 'open') throw new HttpError(409, 'proposal.closed', 'proposal already decided');
      if (proposal.expires_at.getTime() <= Date.now()) {
        await client.query("UPDATE proposals SET status = 'expired' WHERE id = $1", [id]);
        return 410;
      }
      if(reviewed && operation==='approve' && (request.body as {review_digest?:string}|undefined)?.review_digest!==reviewDigest(proposal))
        throw new HttpError(409,'runner.proposal_stale','Review the latest proposal before approving.');
      if (operation === 'approve') await apply(request, proposal, client);
      const decision = operation === 'approve' ? 'approved' : 'rejected';
      await client.query('UPDATE proposals SET status = $2, decided_at = now(), decided_by = $3 WHERE id = $1',
        [id, decision, claims.user_id]);
      await client.query(
        `INSERT INTO audit_log(id, actor, action, resource_type, resource_id) VALUES ($1,$2,$3,'proposal',$4)`,
        [randomUUID(), JSON.stringify({ kind: 'user', id: claims.user_id }), `proposal.${decision}`, id],
      );
      return 204;
    });
    if (status === 204 && operation === 'approve') await sync();
    return { status };
  };
}
