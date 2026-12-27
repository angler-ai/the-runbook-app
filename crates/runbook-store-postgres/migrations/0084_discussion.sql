CREATE TABLE runbook.discussion (
    execution_id text PRIMARY KEY REFERENCES runbook.execution ON DELETE CASCADE,
    revision bigint NOT NULL CHECK (revision > 0)
);
CREATE TABLE runbook.run_comment (
    id text PRIMARY KEY,
    execution_id text NOT NULL REFERENCES runbook.discussion ON DELETE CASCADE,
    step_run_id text,
    created_at_ms bigint NOT NULL,
    body text NOT NULL
);
CREATE INDEX run_comment_page ON runbook.run_comment(execution_id,created_at_ms,id);
CREATE INDEX step_comment_page ON runbook.run_comment(execution_id,step_run_id,created_at_ms,id);
CREATE TABLE runbook.comment_request (
    execution_id text NOT NULL REFERENCES runbook.discussion ON DELETE CASCADE,
    request_key text NOT NULL,
    request_hash bytea NOT NULL,
    comment_id text NOT NULL,
    PRIMARY KEY (execution_id,request_key)
);
CREATE TABLE runbook.comment_mention (
    event_id text PRIMARY KEY,
    comment_id text NOT NULL REFERENCES runbook.run_comment ON DELETE CASCADE,
    user_id text NOT NULL,
    retry_at timestamptz,
    delivered boolean NOT NULL DEFAULT false,
    UNIQUE(comment_id,user_id)
);
CREATE INDEX comment_mention_due ON runbook.comment_mention(comment_id) WHERE NOT delivered;
