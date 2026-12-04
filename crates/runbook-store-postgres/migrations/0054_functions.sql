-- Native function catalog and private content-addressed source storage.
CREATE TABLE runbook.function_policy (
    org_id text NOT NULL,
    project_id text NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (org_id, project_id)
);
CREATE TABLE runbook.function_blob (
    org_id text NOT NULL,
    project_id text NOT NULL,
    digest text NOT NULL,
    source bytea NOT NULL CHECK (octet_length(source) BETWEEN 1 AND 131072),
    created_at_ms bigint NOT NULL,
    PRIMARY KEY (org_id, project_id, digest)
);
CREATE TABLE runbook.function_head (
    org_id text NOT NULL,
    project_id text NOT NULL,
    name text NOT NULL,
    function_id text NOT NULL,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    PRIMARY KEY (org_id, project_id, name),
    UNIQUE (org_id, project_id, function_id)
);
CREATE TABLE runbook.function_version (
    org_id text NOT NULL,
    project_id text NOT NULL,
    function_id text NOT NULL,
    ordinal bigint NOT NULL CHECK (ordinal > 0),
    digest text NOT NULL,
    created_at_ms bigint NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (org_id, project_id, function_id, ordinal),
    FOREIGN KEY (org_id, project_id, function_id)
        REFERENCES runbook.function_head (org_id, project_id, function_id),
    FOREIGN KEY (org_id, project_id, digest)
        REFERENCES runbook.function_blob (org_id, project_id, digest)
);
CREATE TABLE runbook.function_replay (
    org_id text NOT NULL,
    project_id text NOT NULL,
    replay_key text NOT NULL,
    fingerprint bytea NOT NULL,
    function_id text NOT NULL,
    ordinal bigint NOT NULL,
    expires_at_ms bigint NOT NULL,
    PRIMARY KEY (org_id, project_id, replay_key),
    FOREIGN KEY (org_id, project_id, function_id, ordinal)
        REFERENCES runbook.function_version (org_id, project_id, function_id, ordinal)
);
CREATE INDEX function_replay_expiry ON runbook.function_replay (org_id, project_id, expires_at_ms);
CREATE TABLE runbook.function_pin (
    org_id text NOT NULL,
    project_id text NOT NULL,
    version_id text NOT NULL REFERENCES runbook.runbook_version (version_id) ON DELETE CASCADE,
    runbook_id text NOT NULL,
    node_id text NOT NULL,
    function_id text NOT NULL,
    ordinal bigint NOT NULL,
    PRIMARY KEY (org_id, project_id, version_id, node_id),
    FOREIGN KEY (org_id, project_id, function_id, ordinal)
        REFERENCES runbook.function_version (org_id, project_id, function_id, ordinal)
);
CREATE INDEX function_pin_usage ON runbook.function_pin (org_id, project_id, function_id, ordinal);
