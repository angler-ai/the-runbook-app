import type pg from 'pg';
import { HttpError } from '@runbook/runner-shared/http';

/** The evidence only applies to the profile and provider revisions used for the call. */
export async function verifyModelProfile(pool: pg.Pool, id: string, revision: string): Promise<void> {
  const changed = await pool.query(
    `UPDATE profiles p SET verified_at = clock_timestamp() FROM providers v
     WHERE p.id = $1 AND v.id = p.provider_id
       AND concat(p.updated_at::text, '|', v.updated_at::text) = $2`,
    [id, revision],
  );
  if (!changed.rowCount) throw new HttpError(409, 'model.profile_changed', 'model profile changed during verification');
}
