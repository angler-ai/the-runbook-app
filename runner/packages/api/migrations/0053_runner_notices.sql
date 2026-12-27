-- Allow one full offline window for runners first observed after upgrade.
UPDATE runners SET last_heartbeat_at = now() WHERE last_heartbeat_at IS NULL;

CREATE TABLE runner_notices (
  condition text NOT NULL, resource text NOT NULL, project_id text,
  event_id text NOT NULL DEFAULT gen_random_uuid()::text,
  started_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY(condition,resource)
);
GRANT SELECT, INSERT, DELETE ON runner_notices TO rb_api;
