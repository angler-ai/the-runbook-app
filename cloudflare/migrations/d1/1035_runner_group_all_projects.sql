-- Task 16c (twin of Postgres 0050): a runner group serves every project in
-- its organization (all_projects) or only those in runner_group_projects.
ALTER TABLE runner_groups ADD COLUMN all_projects INTEGER NOT NULL DEFAULT 0;

CREATE TABLE runner_group_access_audit (
    id INTEGER PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES runner_groups(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    all_projects INTEGER NOT NULL,
    project_ids TEXT NOT NULL,
    occurred_at_ms INTEGER NOT NULL
);

CREATE INDEX runner_group_access_audit_group ON runner_group_access_audit (group_id);
