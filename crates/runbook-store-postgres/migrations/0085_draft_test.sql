-- Private roots own their compiled bytes. Children use existing pinned versions.
CREATE TABLE runbook.draft_test (
    execution_id text PRIMARY KEY REFERENCES runbook.execution ON DELETE CASCADE,
    org_id text NOT NULL,
    project_id text NOT NULL,
    root_id text NOT NULL,
    expires_at_ms bigint NOT NULL,
    version_id text NOT NULL,
    snapshot_digest bytea NOT NULL,
    snapshot bytea,
    source text,
    pins text,
    retry_at timestamptz,
    cost_sequence bigint NOT NULL DEFAULT -1
);
CREATE INDEX draft_test_due ON runbook.draft_test(org_id,project_id,expires_at_ms);
CREATE INDEX draft_test_snapshot ON runbook.draft_test(org_id,project_id,snapshot_digest) WHERE snapshot IS NOT NULL;
CREATE INDEX draft_test_root ON runbook.draft_test(root_id);

-- Take exclusive locks only after the index builds finish.
ALTER TABLE runbook.email_delivery ADD COLUMN read_projects text[];
ALTER TABLE runbook.project_slack ADD COLUMN muted_events text[];
ALTER TABLE runbook.execution_start ADD COLUMN webhook_sponsor text;
ALTER TABLE runbook.runbook_version ADD COLUMN trigger_index text;
ALTER TABLE runbook.email_delivery ADD COLUMN digest_content text;
ALTER TABLE runbook.function_invocation ADD COLUMN claim_request_digest text;
ALTER TABLE runbook.runbook ADD COLUMN restored_at_ms bigint;
ALTER TABLE runbook.runbook_version
    ADD COLUMN published_by TEXT,
    ADD COLUMN published_at_ms BIGINT;
