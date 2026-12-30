-- Committed with the last reply checkpoint. Never copy questions into this queue.
CREATE TABLE runbook.slack_silent (
    execution_id text PRIMARY KEY REFERENCES runbook.execution ON DELETE CASCADE,
    install_id text,
    expires_at bigint NOT NULL DEFAULT (floor(extract(epoch FROM clock_timestamp())*1000)::bigint + 23*3600000),
    due bigint NOT NULL DEFAULT 0,
    attempts integer NOT NULL DEFAULT 0
);
CREATE INDEX slack_silent_due ON runbook.slack_silent(due);

-- Cover the interval between the terminal event and the delivery decision too.
CREATE VIEW runbook.slack_undecided AS
    SELECT p.execution_id FROM runbook.slack_silent p
    WHERE p.expires_at > extract(epoch FROM transaction_timestamp())*1000
      AND NOT EXISTS (SELECT FROM runbook.archive_run a WHERE a.execution_id=p.execution_id)
    UNION ALL
    SELECT m.execution_id FROM runbook.slack_message m JOIN runbook.slack_reply r USING(seq)
    WHERE m.execution_id IS NOT NULL AND NOT r.done AND m.follow_ups
      AND NOT m.mentioned AND m.channel_kind <> 'im' AND m.channel NOT LIKE 'D%';

-- Removing the sender must not reset the per-person hourly start limit.
ALTER TABLE runbook.slack_message ADD COLUMN rate_key bytea;
