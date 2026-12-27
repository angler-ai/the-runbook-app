CREATE TABLE denial_windows (
  project_id text NOT NULL, agent_id text NOT NULL, step_run_id text NOT NULL,
  target text NOT NULL, layer text NOT NULL, sent_at timestamptz NOT NULL,
  held bigint NOT NULL DEFAULT 0, reported bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, agent_id, step_run_id, target, layer)
);
GRANT SELECT, INSERT, UPDATE, DELETE ON denial_windows TO rb_api;
ALTER TABLE runner_notices ADD COLUMN label text;
ALTER TABLE runner_notices ADD COLUMN subject jsonb;
CREATE INDEX denial_windows_age ON denial_windows(sent_at);
