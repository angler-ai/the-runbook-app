-- Deliberately independent of live tables. Definitions retain the latest
-- title and options per series. Pending rows survive older analytics workers.
-- One indexed owner check per organization replaces a foreign key on organization.
CREATE TABLE runbook.run_metric (
    role text NOT NULL CHECK (role IN ('value','definition','pending','owner')),
    org_id text COLLATE "C" NOT NULL,
    project_id text COLLATE "C",
    runbook_id text COLLATE "C",
    execution_id text COLLATE "C",
    step_run_id text COLLATE "C",
    step_id text COLLATE "C",
    output text COLLATE "C",
    series text COLLATE "C",
    kind text CHECK (kind IN ('number','integer','duration','boolean','enum')),
    unit text,
    title text,
    options text[],
    version bigint,
    status text,
    at_ms bigint NOT NULL DEFAULT 0,
    value jsonb,
    CHECK (role <> 'value' OR (value IS NOT NULL AND step_run_id IS NOT NULL
        AND version IS NOT NULL AND status IS NOT NULL AND execution_id IS NOT NULL))
);
CREATE UNIQUE INDEX metric_owner ON runbook.run_metric(org_id) WHERE role='owner';
CREATE INDEX metric_check ON runbook.run_metric(role,at_ms,org_id) WHERE role IN ('owner','pending');
CREATE INDEX metric_org ON runbook.run_metric(org_id);
CREATE UNIQUE INDEX metric_pending ON runbook.run_metric(org_id,execution_id) WHERE role='pending';
CREATE UNIQUE INDEX metric_definition ON runbook.run_metric(org_id,project_id,runbook_id,series)
    WHERE role='definition';
CREATE UNIQUE INDEX metric_replace ON runbook.run_metric(org_id,execution_id,step_run_id,series)
    WHERE role='value';
CREATE INDEX metric_range ON runbook.run_metric(org_id,project_id,runbook_id,at_ms)
    WHERE role='value';
CREATE INDEX metric_drill ON runbook.run_metric(org_id,project_id,runbook_id,series,at_ms DESC,execution_id DESC,step_run_id DESC)
    WHERE role='value';
