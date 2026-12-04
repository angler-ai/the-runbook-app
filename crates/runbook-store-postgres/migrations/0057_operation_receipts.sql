CREATE TABLE runbook.operation_dedup_secret (
    org_id text NOT NULL,
    project_id text NOT NULL,
    secret bytea NOT NULL CHECK (octet_length(secret) = 32),
    PRIMARY KEY (org_id, project_id)
);
CREATE TABLE runbook.operation_receipt (
    org_id text NOT NULL,
    project_id text NOT NULL,
    runbook_id text NOT NULL,
    node_id text NOT NULL,
    key_hmac bytea NOT NULL CHECK (octet_length(key_hmac) = 32),
    state text NOT NULL,
    expires_at_ms bigint,
    body text NOT NULL,
    PRIMARY KEY (org_id, project_id, runbook_id, node_id, key_hmac),
    FOREIGN KEY (org_id, project_id)
        REFERENCES runbook.operation_dedup_secret (org_id, project_id)
);
CREATE INDEX operation_receipt_attention ON runbook.operation_receipt (org_id, project_id, state)
    WHERE state IN ('sending', 'outcome_unknown');
CREATE INDEX operation_receipt_expiry ON runbook.operation_receipt (org_id, project_id, expires_at_ms)
    WHERE expires_at_ms IS NOT NULL;
