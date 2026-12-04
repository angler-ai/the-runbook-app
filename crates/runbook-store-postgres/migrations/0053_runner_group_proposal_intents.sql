CREATE TABLE runbook.runner_group_proposal_intents (
    install_id TEXT NOT NULL REFERENCES runbook.runner_installs (id) ON DELETE CASCADE,
    proposal_id TEXT NOT NULL,
    change TEXT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    PRIMARY KEY (install_id, proposal_id)
);
