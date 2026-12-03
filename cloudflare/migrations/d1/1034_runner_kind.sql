ALTER TABLE runner_runners ADD COLUMN kind TEXT NOT NULL DEFAULT 'native';
ALTER TABLE runner_groups ADD COLUMN kind TEXT NOT NULL DEFAULT 'native';

CREATE TABLE runner_join_tokens (
    token_hash TEXT PRIMARY KEY NOT NULL,
    install_id TEXT NOT NULL REFERENCES runner_installs(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    created_by TEXT NOT NULL,
    created_at_ms INTEGER NOT NULL,
    expires_at_ms INTEGER NOT NULL,
    used_at_ms INTEGER
);

CREATE TABLE runner_join_token_audit (
    id INTEGER PRIMARY KEY,
    install_id TEXT NOT NULL REFERENCES runner_installs(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    action TEXT NOT NULL,
    actor TEXT NOT NULL,
    occurred_at_ms INTEGER NOT NULL
);

CREATE INDEX runner_join_tokens_install ON runner_join_tokens (install_id);

CREATE INDEX runner_join_token_audit_install ON runner_join_token_audit (install_id);
