-- Only lock the facts table. No summary or queue locks, foreign key
-- checks or replay in this transaction. Older workers omit this column
-- on insert and leave it behind when advancing the sequence on update.
LOCK TABLE runbook.analytics_run IN ACCESS EXCLUSIVE MODE;
-- expand-only: nullable revision marker for the worker's bounded backfill.
ALTER TABLE runbook.analytics_run ADD COLUMN membership_sequence bigint;
CREATE INDEX analytics_membership_stale ON runbook.analytics_run (org_id,execution_id)
    WHERE membership_sequence IS DISTINCT FROM sequence;
