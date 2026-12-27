import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { GrantClaims } from './contracts/core.ts';

type SecurityKind = 'runner.release_denied' | 'runner.binding_mismatch' | 'runner.secret_in_response';

// The conflict update locks one key. Exactly the writer resetting held to
// zero enqueues, in the same statement. Unknown worker-supplied IDs collapse
// to one anonymous key and can never be echoed into the delivery.
export async function securityEvent(pool: pg.Pool,
  claim: Pick<GrantClaims, 'project_id'|'agent_id'|'group_id'|'runner_id'>,
  kind: SecurityKind, credential: string) {
  await pool.query(`
    WITH hit AS (
      INSERT INTO security_windows AS w(project_id,agent_id,connection_id,kind,sent_at)
      VALUES ($1,$2,coalesce((SELECT id FROM credentials WHERE id=$3),''),$4,statement_timestamp())
      ON CONFLICT (project_id,agent_id,connection_id,kind) DO UPDATE SET
        held = CASE WHEN excluded.sent_at >= w.sent_at + interval '15 minutes' THEN 0 ELSE w.held+1 END,
        reported = w.held,
        sent_at = CASE WHEN excluded.sent_at >= w.sent_at + interval '15 minutes' THEN excluded.sent_at ELSE w.sent_at END
      RETURNING *
    )
    INSERT INTO budget_event_outbox(id,group_id,runner_id,kind,data)
    SELECT $5,$6,$7,kind,jsonb_build_object('event_id',$5::text,'agent_id',agent_id,
      'project_id',project_id,'connection_id',nullif(connection_id,''),'suppressed',reported,
      'occurred_at_ms',floor(extract(epoch from sent_at)*1000)::bigint)
    FROM hit WHERE held=0`,
  [claim.project_id, claim.agent_id, credential, kind, randomUUID(), claim.group_id, claim.runner_id]);
}
