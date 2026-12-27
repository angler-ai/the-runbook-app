-- Reclaims of one step run share usage, even across gateway restarts.
CREATE TABLE agent_connection_usage (
  project_id text NOT NULL,
  agent_id text NOT NULL,
  step_run_id text NOT NULL,
  requests integer NOT NULL DEFAULT 0,
  response_bytes integer NOT NULL DEFAULT 0,
  per_connection jsonb NOT NULL DEFAULT '{}',
  updated_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (project_id, agent_id, step_run_id)
);
CREATE INDEX agent_connection_usage_age ON agent_connection_usage (updated_at);
GRANT SELECT, INSERT, UPDATE ON agent_connection_usage TO rb_api;
GRANT SELECT (project_id, agent_id, step_run_id, updated_at), DELETE ON agent_connection_usage TO rb_scheduler;
