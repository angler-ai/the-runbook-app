-- Missing organizations default to disabled. Directory commits serialize changes.
CREATE TABLE runbook.agent_actions (
    org_id text PRIMARY KEY,
    agent_everyday_actions boolean NOT NULL DEFAULT false
);
