-- Bounded diagnostic code from the latest installation heartbeat.
-- Repeated offline reports do not prove the worker itself was seen again.
ALTER TABLE runbook.runner_runners
    ADD COLUMN function_error text,
    ADD COLUMN function_inactive_since_ms bigint;
