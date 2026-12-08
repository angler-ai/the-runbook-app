-- These statements preserve the legacy URL write shape. The workspace rollback floor covers new values and filter semantics once 0.2.6 writes them.
-- expand-only: subscription_id is already the primary key, so this tenant key cannot reject an otherwise valid legacy URL subscription write.
ALTER TABLE runbook.webhook_subscription
    ADD CONSTRAINT webhook_subscription_tenant_id UNIQUE (org_id, project_id, subscription_id);

-- expand-only: delivery_id is already the primary key, so this tenant and subscription key cannot reject an otherwise valid legacy URL delivery write.
ALTER TABLE runbook.webhook_delivery
    ADD CONSTRAINT webhook_delivery_tenant_subscription_id
    UNIQUE (org_id, project_id, subscription_id, delivery_id);

-- expand-only: legacy URL delivery inserts omit target_kind and get 'url', which passes the check. This preserves the old insert shape, not rollback after function writes.
ALTER TABLE runbook.webhook_delivery
    ADD COLUMN target_kind text NOT NULL DEFAULT 'url' CHECK (target_kind IN ('url', 'function'));

ALTER TABLE runbook.webhook_subscription ADD COLUMN deleted_at_ms bigint;
CREATE INDEX webhook_subscription_tombstone
    ON runbook.webhook_subscription(org_id, project_id, deleted_at_ms)
    WHERE deleted_at_ms IS NOT NULL;

CREATE INDEX function_delivery_due
    ON runbook.webhook_delivery(org_id, project_id, next_attempt_at_ms)
    WHERE state = 'pending' AND target_kind = 'function';

-- The retained subscription FK applies only when 0.2.6 creates an invocation.
-- Every 0.2.5 URL subscription can still be hard-deleted with its deliveries.
CREATE TABLE runbook.function_invocation (
    invocation_id text PRIMARY KEY,
    org_id text NOT NULL,
    project_id text NOT NULL,
    delivery_id text NOT NULL UNIQUE,
    subscription_id text NOT NULL,
    group_id text NOT NULL,
    function_id text NOT NULL,
    ordinal bigint NOT NULL,
    authorization_generation bigint NOT NULL CHECK (authorization_generation > 0),
    claim_generation bigint NOT NULL DEFAULT 0,
    runner_id text,
    claim_id text,
    started_at_ms bigint,
    lease_until_ms bigint,
    attempt_deadline_ms bigint,
    deadline_at_ms bigint NOT NULL,
    body text NOT NULL,
    UNIQUE (org_id, project_id, invocation_id),
    FOREIGN KEY (org_id, project_id, subscription_id, delivery_id)
        REFERENCES runbook.webhook_delivery (org_id, project_id, subscription_id, delivery_id)
        ON DELETE CASCADE,
    CONSTRAINT function_invocation_subscription_retained
        FOREIGN KEY (org_id, project_id, subscription_id)
        REFERENCES runbook.webhook_subscription (org_id, project_id, subscription_id)
        ON DELETE RESTRICT
);

CREATE INDEX function_invocation_queue
    ON runbook.function_invocation(org_id, project_id, group_id);
CREATE INDEX function_invocation_subscription
    ON runbook.function_invocation(org_id, project_id, subscription_id);
CREATE INDEX function_invocation_pin
    ON runbook.function_invocation(org_id, project_id, function_id, ordinal);

CREATE INDEX function_invocation_deadline
    ON runbook.function_invocation(org_id, project_id, deadline_at_ms);
CREATE INDEX function_invocation_lease
    ON runbook.function_invocation(org_id, project_id, lease_until_ms)
    WHERE lease_until_ms IS NOT NULL;

CREATE TABLE runbook.function_invocation_attempt (
    invocation_id text NOT NULL,
    org_id text NOT NULL,
    project_id text NOT NULL,
    generation bigint NOT NULL CHECK (generation > 0),
    body text NOT NULL,
    claim_id text,
    runner_id text,
    PRIMARY KEY (invocation_id, generation),
    FOREIGN KEY (org_id, project_id, invocation_id)
        REFERENCES runbook.function_invocation (org_id, project_id, invocation_id) ON DELETE CASCADE
);

CREATE INDEX function_invocation_attempt_tenant
    ON runbook.function_invocation_attempt(org_id, project_id, invocation_id);

CREATE TABLE runbook.function_invocation_read_audit (
    invocation_id text NOT NULL,
    org_id text NOT NULL,
    project_id text NOT NULL,
    generation bigint NOT NULL,
    sponsor text NOT NULL,
    action text NOT NULL CHECK (action IN ('detail','report')),
    allowed boolean NOT NULL,
    byte_count bigint NOT NULL CHECK (byte_count >= 0),
    at_ms bigint NOT NULL,
    FOREIGN KEY (org_id, project_id, invocation_id)
        REFERENCES runbook.function_invocation (org_id, project_id, invocation_id) ON DELETE CASCADE
);
CREATE INDEX function_invocation_read_audit_owner
    ON runbook.function_invocation_read_audit(invocation_id);

CREATE INDEX function_invocation_read_audit_tenant
    ON runbook.function_invocation_read_audit(org_id, project_id, invocation_id);

CREATE TABLE runbook.function_invocation_compute (
    invocation_id text NOT NULL,
    org_id text NOT NULL,
    project_id text NOT NULL,
    claim_id text NOT NULL,
    runner_id text NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (invocation_id, claim_id),
    FOREIGN KEY (org_id, project_id, invocation_id)
        REFERENCES runbook.function_invocation (org_id, project_id, invocation_id) ON DELETE CASCADE
);

CREATE INDEX function_invocation_compute_tenant
    ON runbook.function_invocation_compute(org_id, project_id, invocation_id);
