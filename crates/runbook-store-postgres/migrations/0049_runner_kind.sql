ALTER TABLE runbook.runner_runners ADD COLUMN kind TEXT NOT NULL DEFAULT 'native';
ALTER TABLE runbook.runner_groups ADD COLUMN kind TEXT NOT NULL DEFAULT 'native';

CREATE TABLE runbook.runner_join_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL,
    install_id TEXT NOT NULL REFERENCES runbook.runner_installs(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at_ms BIGINT NOT NULL,
    expires_at_ms BIGINT NOT NULL,
    used_at_ms BIGINT
);

CREATE TABLE runbook.runner_join_token_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    install_id TEXT NOT NULL REFERENCES runbook.runner_installs(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    occurred_at_ms BIGINT NOT NULL
);

CREATE INDEX runner_join_tokens_install ON runbook.runner_join_tokens (install_id);

CREATE INDEX runner_join_token_audit_install ON runbook.runner_join_token_audit (install_id);
