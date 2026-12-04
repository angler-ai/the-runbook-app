-- Private review data follows the existing batch body retention.
CREATE TABLE runbook.git_sync_dependencies (
    org_id text NOT NULL,
    project_id text NOT NULL,
    batch_id text NOT NULL,
    body text NOT NULL,
    PRIMARY KEY (org_id, project_id, batch_id),
    FOREIGN KEY (org_id, project_id, batch_id)
        REFERENCES runbook.git_sync_batch (org_id, project_id, batch_id) ON DELETE CASCADE
);

CREATE TABLE runbook.git_sync_dependency_blob (
    org_id text NOT NULL,
    project_id text NOT NULL,
    batch_id text NOT NULL,
    digest text NOT NULL,
    source bytea NOT NULL,
    PRIMARY KEY (org_id, project_id, batch_id, digest),
    FOREIGN KEY (org_id, project_id, batch_id)
        REFERENCES runbook.git_sync_dependencies (org_id, project_id, batch_id) ON DELETE CASCADE
);
