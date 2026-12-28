-- One record per explicit request or accepted implicit run. Never persist
-- rendered text. The pinned execution can reconstruct every part after restart.
CREATE TABLE runbook.slack_reply (
    seq bigint PRIMARY KEY REFERENCES runbook.slack_message(seq) ON DELETE CASCADE,
    due bigint NOT NULL DEFAULT 0,
    generation bigint NOT NULL DEFAULT 0,
    done boolean NOT NULL DEFAULT false,
    refresh boolean NOT NULL DEFAULT false,
    failed boolean NOT NULL DEFAULT false,
    part integer NOT NULL DEFAULT 0,
    uncertain boolean NOT NULL DEFAULT false,
    progress text,
    cleanup_token text
);
CREATE INDEX slack_reply_due ON runbook.slack_reply(due,seq) WHERE NOT done;

CREATE TABLE runbook.slack_interactions (
    app_id text PRIMARY KEY,
    org_id text NOT NULL
);
CREATE TABLE runbook.slack_feedback (
    org_id text NOT NULL,
    execution_id text NOT NULL,
    slack_user text NOT NULL,
    positive boolean NOT NULL,
    PRIMARY KEY(org_id,execution_id,slack_user)
);
