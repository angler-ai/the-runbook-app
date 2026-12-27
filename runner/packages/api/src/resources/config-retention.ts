import type pg from 'pg';

export async function sweepConfig(db: pg.Pool) {
  await db.query(`UPDATE config_receipts SET response_body=NULL,response_etag=NULL WHERE ctid IN (
    SELECT ctid FROM config_receipts WHERE completed_at < now() - interval '30 days'
      AND (response_body IS NOT NULL OR response_etag IS NOT NULL)
    ORDER BY completed_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
  await db.query(`DELETE FROM config_sync WHERE ctid IN (
    SELECT ctid FROM config_sync WHERE delivered_at < now() - interval '1 day'
    ORDER BY delivered_at LIMIT 100 FOR UPDATE SKIP LOCKED)`);
}
