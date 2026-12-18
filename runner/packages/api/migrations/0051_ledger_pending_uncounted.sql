-- Provisional model charges settled before 0049_ledger_provisional never
-- added their amount to their buckets' pending_usd. Mark them, so that
-- replacing one does not subtract a provisional part the buckets never held,
-- which would take away another reservation's.
ALTER TABLE ledger_reservations ADD COLUMN pending_uncounted boolean NOT NULL DEFAULT false;
UPDATE ledger_reservations SET pending_uncounted = true
WHERE kind = 'model' AND status = 'settled' AND usage_pending
  AND settled_at < (SELECT applied_at FROM runner_schema_migrations WHERE version = '0049_ledger_provisional');
