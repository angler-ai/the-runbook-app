-- Separate migration transaction releases 0062's exclusive lock before the scan.
ALTER TABLE ledger_buckets VALIDATE CONSTRAINT ledger_buckets_all_levels;
