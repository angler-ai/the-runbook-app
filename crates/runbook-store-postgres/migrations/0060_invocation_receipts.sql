CREATE TABLE runbook.invocation_receipt (
    org_id text NOT NULL,
    project_id text NOT NULL,
    subscription_id text NOT NULL,
    key_hmac bytea NOT NULL CHECK (octet_length(key_hmac) = 32),
    body text NOT NULL,
    expires_at_ms bigint,
    PRIMARY KEY (org_id, project_id, subscription_id, key_hmac),
    FOREIGN KEY (org_id, project_id)
        REFERENCES runbook.operation_dedup_secret (org_id, project_id)
);

CREATE INDEX invocation_receipt_expiry
    ON runbook.invocation_receipt(org_id, project_id, expires_at_ms)
    WHERE expires_at_ms IS NOT NULL;
