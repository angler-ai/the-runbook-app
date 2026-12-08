CREATE TABLE runbook.function_webhook_audit (
    org_id text NOT NULL,
    project_id text NOT NULL,
    reference text NOT NULL,
    actor text NOT NULL,
    action text NOT NULL,
    time_ms bigint NOT NULL
);

CREATE INDEX function_webhook_audit_project
    ON runbook.function_webhook_audit(org_id, project_id, time_ms);
