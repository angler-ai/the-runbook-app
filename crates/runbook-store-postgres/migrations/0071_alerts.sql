CREATE TABLE runbook.slack_claim (
    created_at timestamptz NOT NULL DEFAULT now(),
    org_id text NOT NULL, project_id text NOT NULL, event_id text NOT NULL,
    PRIMARY KEY (org_id, project_id, event_id)
);

CREATE INDEX slack_claim_age ON runbook.slack_claim(created_at);

CREATE TABLE runbook.trigger_state (
    org_id text NOT NULL, project_id text NOT NULL, runbook_id text NOT NULL,
    trigger_key text NOT NULL, body text NOT NULL,
    PRIMARY KEY (org_id, project_id, runbook_id, trigger_key)
);

CREATE TABLE runbook.schedule_audit (
    org_id text NOT NULL, project_id text NOT NULL, runbook_id text NOT NULL,
    trigger_key text NOT NULL, actor text NOT NULL, paused boolean NOT NULL,
    at_ms bigint NOT NULL
);
-- Column additions deferred to 0085, after indexes on existing tables.
