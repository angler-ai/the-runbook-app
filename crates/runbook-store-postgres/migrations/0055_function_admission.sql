ALTER TABLE runbook.runner_runners ADD COLUMN function_capability text;
ALTER TABLE runbook.runner_ready_steps ADD COLUMN function_target text;
CREATE TABLE runbook.function_draft_test (
    org_id text NOT NULL,
    project_id text NOT NULL,
    id text NOT NULL,
    actor_id text NOT NULL,
    policy_revision bigint NOT NULL,
    group_id text NOT NULL,
    requested_at_ms bigint NOT NULL,
    expires_at_ms bigint NOT NULL,
    allocation_ms bigint NOT NULL,
    payload text,
    result text,
    PRIMARY KEY (org_id, project_id, id)
);
CREATE INDEX function_draft_test_expiry ON runbook.function_draft_test (expires_at_ms);
CREATE INDEX function_draft_test_quota ON runbook.function_draft_test (org_id, project_id, requested_at_ms);
