ALTER TABLE runbook.runner_group_access_audit ADD COLUMN proposal_id TEXT;
CREATE INDEX runner_group_access_audit_proposal
    ON runbook.runner_group_access_audit (org_id, proposal_id) WHERE proposal_id IS NOT NULL;
