-- Older replicas may still be writing. A commit locks its summary row and then
-- updates it. Wait for those commits here, before this migration holds
-- anything they need. Otherwise the backfill's foreign key check deadlocks
-- with them. Reads continue. Writes wait until the migration commits.
LOCK TABLE runbook.run_summary, runbook.function_invocation_compute IN EXCLUSIVE MODE;

-- IDs, statuses and model keys compare bytewise, independent of the server locale.
-- Facts belong to the org. Neither runs nor catalog entries own them.
CREATE TABLE runbook.analytics_run (
    execution_id text COLLATE "C" NOT NULL,
    PRIMARY KEY(org_id, execution_id),
    org_id text COLLATE "C" NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text COLLATE "C" NOT NULL,
    runbook_id text COLLATE "C" NOT NULL,
    version bigint,
    sequence bigint NOT NULL,
    status text COLLATE "C" NOT NULL,
    start_kind text COLLATE "C" NOT NULL,
    created_at_ms bigint NOT NULL,
    started_at_ms bigint,
    completed_at_ms bigint,
    duration_ms bigint,
    refreshed_ms bigint NOT NULL DEFAULT floor(extract(epoch FROM statement_timestamp())*1000)
);
CREATE INDEX analytics_run_time ON runbook.analytics_run (org_id,created_at_ms);

CREATE TABLE runbook.analytics_step (
    org_id text COLLATE "C" NOT NULL,
    execution_id text COLLATE "C" NOT NULL,
    step_run_id text COLLATE "C" NOT NULL,
    step_id text COLLATE "C" NOT NULL,
    kind text COLLATE "C" NOT NULL,
    status text COLLATE "C" NOT NULL,
    attempts bigint NOT NULL,
    opened_at_ms bigint,
    finished_at_ms bigint,
    approval_wait_ms bigint,
    PRIMARY KEY(org_id,execution_id,step_run_id),
    FOREIGN KEY(org_id,execution_id) REFERENCES runbook.analytics_run ON DELETE CASCADE
);

CREATE TABLE runbook.analytics_cost (
    source_key text COLLATE "C" NOT NULL,
    org_id text COLLATE "C" NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text COLLATE "C" NOT NULL,
    runbook_id text COLLATE "C",
    execution_id text COLLATE "C",
    PRIMARY KEY(org_id,source_key),
    FOREIGN KEY(org_id,execution_id) REFERENCES runbook.analytics_run ON DELETE CASCADE,
    step_run_id text COLLATE "C",
    step_id text COLLATE "C",
    runner_id text COLLATE "C",
    runner_group_id text COLLATE "C",
    agent_id text COLLATE "C",
    agent_version_id text COLLATE "C",
    model text COLLATE "C",
    at_ms bigint NOT NULL,
    model_micro_usd bigint NOT NULL DEFAULT 0,
    -- Cap the analytics copy of invocation costs at the engine's
    -- per-report maximum (one trillion dollars). Original reports survive.
    compute_micro_usd bigint NOT NULL DEFAULT 0,
    input_tokens numeric(20,0) NOT NULL DEFAULT 0,
    output_tokens numeric(20,0) NOT NULL DEFAULT 0,
    cached_tokens numeric(20,0) NOT NULL DEFAULT 0,
    source text COLLATE "C" NOT NULL
);
CREATE INDEX analytics_cost_time ON runbook.analytics_cost (org_id,at_ms);
CREATE INDEX analytics_cost_execution ON runbook.analytics_cost (org_id,execution_id);

-- Only pending work belongs to the live execution. One indexed schedule
-- across all organizations, including retries and short worker leases.
CREATE TABLE runbook.analytics_due (
    execution_id text PRIMARY KEY REFERENCES runbook.run_summary ON DELETE CASCADE,
    org_id text NOT NULL,
    project_id text NOT NULL,
    sequence bigint NOT NULL,
    due_ms bigint NOT NULL,
    failures integer NOT NULL DEFAULT 0
);
CREATE INDEX analytics_due_time ON runbook.analytics_due (due_ms, execution_id);

-- expand-only: writes only to the new queue. Ownership already exists
-- when a summary arrives, including during imports before execution_start.
CREATE FUNCTION runbook.queue_analytics() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    due bigint := floor(extract(epoch FROM statement_timestamp())*1000);
BEGIN
    IF TG_OP = 'UPDATE' THEN
        IF OLD.sequence = NEW.sequence THEN RETURN NEW; END IF;
        IF NEW.completed_at_ms IS NULL THEN due := due + 60000; END IF;
    END IF;
    INSERT INTO runbook.analytics_due AS d (execution_id,org_id,project_id,sequence,due_ms)
    SELECT NEW.execution_id,o.org_id,o.project_id,NEW.sequence,due
    FROM runbook.execution_owner o WHERE o.execution_id=NEW.execution_id
    ON CONFLICT(execution_id) DO UPDATE SET
        sequence=greatest(d.sequence,excluded.sequence),
        due_ms=CASE WHEN d.failures>0 THEN d.due_ms ELSE least(d.due_ms,excluded.due_ms) END;
    RETURN NEW;
END
$$;
-- expand-only: existing writers keep the same statement and return count.
CREATE TRIGGER analytics_summary AFTER INSERT OR UPDATE OF sequence ON runbook.run_summary
    FOR EACH ROW EXECUTE FUNCTION runbook.queue_analytics();

-- expand-only: backfill live summaries without rewriting the source.
INSERT INTO runbook.analytics_due (execution_id,org_id,project_id,sequence,due_ms)
SELECT s.execution_id,o.org_id,o.project_id,s.sequence,0
FROM runbook.run_summary s JOIN runbook.execution_owner o USING(execution_id)
ON CONFLICT DO NOTHING;

-- expand-only: mirrors new invocation charges into a new table only, including during a rolling upgrade.
CREATE FUNCTION runbook.capture_invocation_cost() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
    INSERT INTO runbook.analytics_cost
        (source_key,org_id,project_id,runner_id,runner_group_id,at_ms,compute_micro_usd,source)
    SELECT 'invocation:'||i.invocation_id||':'||NEW.claim_id,i.org_id,i.project_id,NEW.runner_id,
           i.group_id,floor(extract(epoch FROM statement_timestamp())*1000),
           round(least((NEW.body::jsonb->>'compute_usd')::numeric,1000000000000)*1000000),'invocation'
    FROM runbook.function_invocation i JOIN runbook.organization USING(org_id)
    WHERE i.invocation_id=NEW.invocation_id AND (NEW.body::jsonb->>'compute_usd')::numeric>=0.0000005
    ON CONFLICT DO NOTHING;
    RETURN NEW;
END
$$;
-- expand-only: AFTER INSERT leaves the old statement, return count and retry semantics intact.
CREATE TRIGGER analytics_invocation AFTER INSERT ON runbook.function_invocation_compute
    FOR EACH ROW EXECUTE FUNCTION runbook.capture_invocation_cost();

-- No report clock was stored before this migration. Use the invocation start.
-- expand-only: copies existing costs into the new table without changing source rows.
INSERT INTO runbook.analytics_cost
    (source_key,org_id,project_id,runner_id,runner_group_id,at_ms,compute_micro_usd,source)
SELECT 'invocation:'||i.invocation_id||':'||c.claim_id,i.org_id,i.project_id,c.runner_id,
       i.group_id,coalesce(i.started_at_ms,i.deadline_at_ms),
       round(least((c.body::jsonb->>'compute_usd')::numeric,1000000000000)*1000000),'invocation'
FROM runbook.function_invocation_compute c JOIN runbook.function_invocation i USING(invocation_id,org_id,project_id)
JOIN runbook.organization USING(org_id)
WHERE (c.body::jsonb->>'compute_usd')::numeric>=0.0000005
ON CONFLICT DO NOTHING;
