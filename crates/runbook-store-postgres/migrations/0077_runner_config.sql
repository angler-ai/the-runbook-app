-- The latest audit entry is the policy. Revision zero needs no seed row.
CREATE TABLE runbook.runner_config_policy_audit (
    org_id TEXT NOT NULL,
    revision BIGINT NOT NULL CHECK (revision > 0),
    agent_config TEXT NOT NULL CHECK (agent_config IN ('propose','non_widening','auto')),
    actor TEXT NOT NULL,
    occurred_at_ms BIGINT NOT NULL,
    action TEXT NOT NULL DEFAULT 'org.runner_config_policy_changed'
        CHECK (action = 'org.runner_config_policy_changed'),
    PRIMARY KEY (org_id, revision)
);

-- Companion rows preserve the existing signed group intent and applied-ID ledger.
CREATE TABLE runbook.runner_group_generations (
    org_id TEXT NOT NULL, group_id TEXT NOT NULL, generation BIGINT NOT NULL,
    PRIMARY KEY (org_id, group_id)
);
CREATE TABLE runbook.runner_group_review (
    org_id TEXT NOT NULL, install_id TEXT NOT NULL, proposal_id TEXT NOT NULL,
    group_id TEXT NOT NULL, generation BIGINT NOT NULL, review_digest TEXT NOT NULL,
    credential_id TEXT NOT NULL, policy_revision BIGINT NOT NULL,
    PRIMARY KEY (org_id, install_id, proposal_id)
);
CREATE TABLE runbook.runner_config_receipts (
    org_id TEXT NOT NULL, install_id TEXT NOT NULL, credential_id TEXT NOT NULL,
    operation_key TEXT NOT NULL, request_hash TEXT NOT NULL, proposal_id TEXT NOT NULL,
    response_status INTEGER, response_body JSONB, completed_at_ms BIGINT,
    PRIMARY KEY (org_id, install_id, credential_id, operation_key)
);
-- Private metadata for sealed reviews, publication proposals and versions.
CREATE TABLE runbook.runner_binding_descriptors (
    org_id TEXT NOT NULL, project_id TEXT NOT NULL, install_id TEXT NOT NULL,
    owner_kind TEXT NOT NULL CHECK (owner_kind IN ('review','proposal','version')),
    owner_id TEXT NOT NULL, node_id TEXT NOT NULL, binding_name TEXT NOT NULL,
    descriptor JSONB NOT NULL,
    PRIMARY KEY (org_id, project_id, owner_kind, owner_id, node_id, binding_name)
);
