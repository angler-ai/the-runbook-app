-- A project's webhook trigger policy. A token in a trigger URL
-- (`?token=`) is accepted only when `url_tokens` is on; a project without a
-- row refuses it. Projects that exist now keep accepting it (their callers
-- may rely on it); projects created later start with it off.
CREATE TABLE runbook.project_trigger_policy (
    org_id text NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES runbook.project ON DELETE CASCADE,
    url_tokens boolean NOT NULL,
    changed_by text,
    changed_at_ms bigint,
    url_token_used_at_ms bigint,
    PRIMARY KEY (org_id, project_id)
);
CREATE INDEX project_trigger_policy_project ON runbook.project_trigger_policy (project_id);
INSERT INTO runbook.project_trigger_policy (org_id, project_id, url_tokens)
    SELECT org_id, project_id, true FROM runbook.project;

-- One signing secret per webhook trigger, sealed like outgoing
-- webhook secrets, with the previous secret during a rotation's overlap.
CREATE TABLE runbook.webhook_trigger_signing (
    org_id text NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES runbook.project ON DELETE CASCADE,
    runbook_id text NOT NULL REFERENCES runbook.runbook ON DELETE CASCADE,
    trigger_id text NOT NULL,
    secret text NOT NULL,
    previous_secret text,
    previous_expires_at_ms bigint,
    rotated_at_ms bigint NOT NULL,
    rotated_by text NOT NULL,
    PRIMARY KEY (org_id, project_id, runbook_id, trigger_id)
);
CREATE INDEX webhook_trigger_signing_runbook ON runbook.webhook_trigger_signing (runbook_id);
CREATE INDEX webhook_trigger_signing_project ON runbook.webhook_trigger_signing (project_id);

-- Which approvals may be decided from Slack. Kept out of the
-- `security` JSON, which the previous release reads with unknown fields
-- refused. The default is the previous release's behavior.
-- expand-only: the previous release never reads or writes this column
ALTER TABLE runbook.organization ADD COLUMN slack_decisions text NOT NULL DEFAULT 'non_destructive'
    CHECK (slack_decisions IN ('none', 'non_destructive', 'all'));

-- A widening publish proposal needs a reviewer other than its
-- proposer and the proposing agent's sponsor. Off unless a project admin
-- turns it on.
ALTER TABLE runbook.project_publish_policy ADD COLUMN independent_review boolean NOT NULL DEFAULT false;
