-- Resolve old and new executions from immutable library pins. Build indexes
-- before taking the short exclusive locks for nullable, default-free columns.
-- Unlike the partial index in 0083, this one reads every start, so new runs
-- wait while it builds. Input can contain escaped NULs. PostgreSQL JSON extraction
-- must accept every previously valid start, including on old server writes.
-- expand-only: New index helper leaves old reads and writes unchanged and returns NULL for unreadable records.
-- Not PARALLEL SAFE: PostgreSQL 14 to 16 refuse an exception block in a
-- parallel index build, which starts once this table passes 8 MB.
CREATE FUNCTION runbook.function_run_version(record_body text) RETURNS text
    LANGUAGE plpgsql IMMUTABLE STRICT AS $$
BEGIN
    RETURN replace(record_body, '\u0000', '\ufffd')::json->>'version_id';
EXCEPTION WHEN data_exception THEN
    RETURN NULL;
END;
$$;
CREATE INDEX execution_start_function_version
    ON runbook.execution_start (org_id, project_id, runbook.function_run_version(body));
CREATE INDEX function_test_actor_time
    ON runbook.function_draft_test (org_id, project_id, actor_id, requested_at_ms DESC);
ALTER TABLE runbook.execution_event ADD COLUMN function_exit_code smallint;
ALTER TABLE runbook.function_invocation_attempt ADD COLUMN exit_code smallint;
ALTER TABLE runbook.function_draft_test ADD COLUMN function_name text;
ALTER TABLE runbook.draft_test ADD COLUMN function_pins text;
