CREATE TABLE runbook.assistant_settings (
 org_id text PRIMARY KEY REFERENCES runbook.organization ON DELETE CASCADE,
 revision bigint NOT NULL, settings jsonb NOT NULL, model text
);
CREATE TABLE runbook.assistant_conversation (
 id text PRIMARY KEY, org_id text NOT NULL, user_id text NOT NULL,
 profile text NOT NULL, title text NOT NULL DEFAULT 'New conversation',
 created_at timestamptz NOT NULL DEFAULT now(), updated_at timestamptz NOT NULL DEFAULT now(),
 lease text, deadline timestamptz, stopped boolean NOT NULL DEFAULT false,
 context_usage jsonb, context jsonb NOT NULL DEFAULT '{}', tools jsonb NOT NULL DEFAULT '[]',
 FOREIGN KEY(org_id,user_id) REFERENCES runbook.org_user ON DELETE CASCADE
);
CREATE INDEX assistant_owner ON runbook.assistant_conversation(org_id,user_id,updated_at DESC);
CREATE INDEX assistant_retention ON runbook.assistant_conversation(updated_at);
CREATE TABLE runbook.assistant_message (
 id bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
 conversation_id text NOT NULL REFERENCES runbook.assistant_conversation ON DELETE CASCADE,
 message jsonb, prompt jsonb NOT NULL
);
CREATE INDEX assistant_history ON runbook.assistant_message(conversation_id,id);
CREATE TABLE runbook.assistant_action (
 id text PRIMARY KEY, conversation_id text NOT NULL REFERENCES runbook.assistant_conversation ON DELETE CASCADE,
 proposal jsonb NOT NULL, arguments jsonb NOT NULL, status text NOT NULL DEFAULT 'pending',
 result jsonb, created_at timestamptz NOT NULL DEFAULT now(), claimed_at timestamptz
);
CREATE INDEX assistant_pending ON runbook.assistant_action(conversation_id,status);
CREATE INDEX assistant_running ON runbook.assistant_action(claimed_at) WHERE status='running';
-- Accounting outlives a chat. No prompt, session or tool arguments here.
CREATE TABLE runbook.assistant_call (
 id text PRIMARY KEY, org_id text NOT NULL REFERENCES runbook.organization ON DELETE CASCADE,
 user_id text NOT NULL, runner_id text NOT NULL, group_id text NOT NULL, project_id text NOT NULL,
 dispatched timestamptz NOT NULL DEFAULT now(), outcome jsonb,
 retry_at timestamptz NOT NULL DEFAULT now() + interval '15 minutes'
);
CREATE INDEX assistant_usage ON runbook.assistant_call(org_id,dispatched);
CREATE INDEX assistant_open ON runbook.assistant_call(retry_at) WHERE outcome IS NULL;
CREATE INDEX assistant_call_retention ON runbook.assistant_call(dispatched);
