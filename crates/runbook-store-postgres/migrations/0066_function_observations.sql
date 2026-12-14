-- A directory heartbeat need not include a successful function probe.
ALTER TABLE runbook.runner_runners
    ADD COLUMN function_seen_at_ms bigint,
    ADD COLUMN function_catalog_since_ms bigint;
