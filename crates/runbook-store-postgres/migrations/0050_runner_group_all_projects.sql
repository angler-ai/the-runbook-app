-- Task 16c: a runner group serves every project in its organization
-- (all_projects) or only those in runner_group_projects. Groups that exist
-- keep their list (false); a group created when its first runner joins
-- starts with every project. Each change an org admin makes is audited.
ALTER TABLE runbook.runner_groups ADD COLUMN all_projects BOOLEAN NOT NULL DEFAULT false;

CREATE TABLE runbook.runner_group_access_audit (
    id BIGINT GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    group_id TEXT NOT NULL REFERENCES runbook.runner_groups(id) ON DELETE CASCADE,
    org_id TEXT NOT NULL,
    actor TEXT NOT NULL,
    all_projects BOOLEAN NOT NULL,
    project_ids TEXT NOT NULL,
    occurred_at_ms BIGINT NOT NULL
);

CREATE INDEX runner_group_access_audit_group ON runbook.runner_group_access_audit (group_id);
