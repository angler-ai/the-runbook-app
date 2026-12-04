CREATE TABLE IF NOT EXISTS runbook.receipt_import_reconciliation (
    org_id text NOT NULL,
    project_id text NOT NULL,
    policy_revision bigint NOT NULL,
    actor_id text NOT NULL,
    reason text NOT NULL,
    occurred_at_ms bigint NOT NULL,
    PRIMARY KEY (org_id, project_id, policy_revision)
);
CREATE INDEX IF NOT EXISTS operation_receipt_updated
    ON runbook.operation_receipt (org_id, project_id, ((body::jsonb->>'updated_at_ms')::bigint) DESC,
                                  runbook_id DESC, node_id DESC, key_hmac DESC);
CREATE INDEX IF NOT EXISTS operation_receipt_execution_step
    ON runbook.operation_receipt (org_id, project_id, (coalesce(body::jsonb->'owner'->>'step_run_id',body::jsonb->'last_owner'->>'step_run_id')),
                                  (coalesce(body::jsonb->'owner'->>'execution_id',body::jsonb->'last_owner'->>'execution_id')));
