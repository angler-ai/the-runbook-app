-- Only new tables. No DDL or references on the live execution tables.
CREATE TABLE runbook.slack_thread (
    app_id text NOT NULL,
    channel text NOT NULL,
    thread_ts text NOT NULL,
    active_execution text,
    followed_until bigint NOT NULL DEFAULT 0,
    followed_version text,
    lease_until bigint NOT NULL DEFAULT 0,
    claim_id text,
    claim_count integer,
    touched bigint NOT NULL,
    PRIMARY KEY (app_id,channel,thread_ts)
);
CREATE UNIQUE INDEX slack_thread_claim ON runbook.slack_thread (claim_id) WHERE claim_id IS NOT NULL;
CREATE TABLE runbook.slack_message (
    seq bigserial PRIMARY KEY,
    org_id text NOT NULL,
    project_id text NOT NULL,
    runbook_id text NOT NULL,
    version_id text NOT NULL,
    app_id text NOT NULL,
    event_id text NOT NULL,
    channel text NOT NULL,
    channel_kind text NOT NULL,
    thread_ts text NOT NULL,
    ts text NOT NULL,
    sender text NOT NULL,
    body text,
    mentioned boolean NOT NULL,
    follow_ups boolean NOT NULL,
    stop_execution text,
    received bigint NOT NULL,
    retries int NOT NULL DEFAULT 0,
    first_attempt bigint,
    not_before bigint NOT NULL,
    claim_id text,
    state text NOT NULL DEFAULT 'waiting' CHECK (state IN ('waiting','started','dropped')),
    execution_id text,
    started_at bigint,
    UNIQUE(app_id,event_id),
    UNIQUE(app_id,channel,ts)
);
CREATE INDEX slack_waiting ON runbook.slack_message(app_id,channel,thread_ts,seq) WHERE state='waiting';
CREATE INDEX slack_due ON runbook.slack_message(not_before) WHERE state='waiting';
CREATE INDEX slack_message_claim ON runbook.slack_message(claim_id) WHERE claim_id IS NOT NULL;
CREATE INDEX slack_sender ON runbook.slack_message(app_id,sender,started_at) WHERE started_at IS NOT NULL;
CREATE INDEX slack_followed ON runbook.slack_message(app_id,channel,thread_ts,started_at) WHERE started_at IS NOT NULL;
CREATE INDEX slack_retention ON runbook.slack_message(received);
CREATE UNIQUE INDEX slack_execution ON runbook.slack_message(execution_id) WHERE execution_id IS NOT NULL;
