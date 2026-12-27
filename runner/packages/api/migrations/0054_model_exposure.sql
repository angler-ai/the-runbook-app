-- No foreign keys or triggers on the live ledger. Readers ignore finalized
-- and archived holds. Stale exposure rows can be removed independently.
CREATE TABLE model_exposure (
  bucket_id text NOT NULL, reservation_id text NOT NULL,
  upper_usd numeric NOT NULL, PRIMARY KEY(bucket_id,reservation_id)
);
GRANT SELECT, INSERT, DELETE ON model_exposure TO rb_scheduler;
