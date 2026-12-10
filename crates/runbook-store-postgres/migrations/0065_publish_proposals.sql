CREATE TABLE runbook.project_publish_policy (
    org_id text NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES runbook.project ON DELETE CASCADE,
    agent_publish text NOT NULL CHECK (agent_publish IN ('auto', 'non_widening', 'propose')),
    revision bigint NOT NULL,
    changed_by text NOT NULL,
    changed_at_ms bigint NOT NULL,
    PRIMARY KEY (org_id, project_id)
);
CREATE INDEX project_publish_policy_project ON runbook.project_publish_policy (project_id);

CREATE TABLE runbook.publish_proposal (
    org_id text NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
    project_id text NOT NULL REFERENCES runbook.project ON DELETE CASCADE,
    proposal_id text NOT NULL,
    runbook_id text NOT NULL REFERENCES runbook.runbook ON DELETE CASCADE,
    draft_revision bigint NOT NULL,
    credential_key text NOT NULL,
    review_digest text NOT NULL,
    status text NOT NULL CHECK (status IN ('open', 'approved', 'rejected', 'withdrawn', 'stale', 'expired')),
    created_at_ms bigint NOT NULL,
    expires_at_ms bigint NOT NULL,
    decided_at_ms bigint,
    approver text,
    result_version_id text REFERENCES runbook.runbook_version ON DELETE SET NULL,
    intent jsonb NOT NULL,
    review text NOT NULL,
    review_url text NOT NULL,
    slack_notification_failed boolean NOT NULL DEFAULT false,
    review_pruned boolean NOT NULL DEFAULT false,
    PRIMARY KEY (org_id, project_id, proposal_id)
);
CREATE INDEX publish_proposal_inbox ON runbook.publish_proposal
    (project_id, org_id, created_at_ms DESC, proposal_id DESC);
CREATE INDEX publish_proposal_status ON runbook.publish_proposal
    (org_id, project_id, status, created_at_ms DESC, proposal_id DESC);
CREATE INDEX publish_proposal_draft ON runbook.publish_proposal
    (runbook_id, draft_revision);
CREATE INDEX publish_proposal_result ON runbook.publish_proposal
    (result_version_id) WHERE result_version_id IS NOT NULL;
CREATE UNIQUE INDEX publish_proposal_open_intent ON runbook.publish_proposal
    (org_id, project_id, credential_key, runbook_id, draft_revision, review_digest)
    WHERE status = 'open';
CREATE INDEX publish_proposal_open_credential ON runbook.publish_proposal
    (org_id, credential_key) WHERE status = 'open';

CREATE INDEX publish_proposal_retention ON runbook.publish_proposal
    (project_id, org_id, COALESCE(decided_at_ms, expires_at_ms)) WHERE NOT review_pruned;

CREATE TABLE runbook.publish_slack_intent (
    org_id text NOT NULL,
    project_id text NOT NULL,
    proposal_id text NOT NULL,
    body jsonb NOT NULL,
    attempts integer NOT NULL DEFAULT 0,
    next_attempt_at_ms bigint NOT NULL DEFAULT 0,
    PRIMARY KEY (org_id, project_id, proposal_id),
    FOREIGN KEY (org_id, project_id, proposal_id)
        REFERENCES runbook.publish_proposal ON DELETE CASCADE
);
