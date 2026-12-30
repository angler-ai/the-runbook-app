-- One person's saved page summaries. A row exists from the first request, so
-- its lease lets simultaneous requests share one model call.
CREATE TABLE runbook.summary (
 org_id text NOT NULL, user_id text NOT NULL,
 subject text NOT NULL, key text NOT NULL,
 project_id text REFERENCES runbook.project ON DELETE CASCADE,
 runbook_id text REFERENCES runbook.runbook ON DELETE CASCADE,
 execution_id text REFERENCES runbook.execution_owner ON DELETE CASCADE,
 profile text, view jsonb, problem jsonb,
 expires_at timestamptz NOT NULL DEFAULT now(),
 lease text, deadline timestamptz,
 PRIMARY KEY(org_id,user_id,subject,key),
 FOREIGN KEY(org_id,user_id) REFERENCES runbook.org_user ON DELETE CASCADE
);
CREATE INDEX summary_retention ON runbook.summary(expires_at);
CREATE INDEX summary_project ON runbook.summary(project_id);
CREATE INDEX summary_runbook ON runbook.summary(runbook_id);
CREATE INDEX summary_execution ON runbook.summary(execution_id);
-- An older server settles these calls as the assistant's own.
ALTER TABLE runbook.assistant_call ADD COLUMN source text NOT NULL DEFAULT 'assistant';
