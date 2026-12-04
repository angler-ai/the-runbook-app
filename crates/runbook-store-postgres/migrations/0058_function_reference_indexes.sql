-- expand-only: index referencing columns without changing any catalog row.
CREATE INDEX function_pin_version ON runbook.function_pin (version_id);
-- expand-only: index referencing columns without changing any catalog row.
CREATE INDEX function_replay_version
    ON runbook.function_replay (org_id, project_id, function_id, ordinal);
-- expand-only: index referencing columns without changing any catalog row.
CREATE INDEX function_version_blob
    ON runbook.function_version (org_id, project_id, digest);
