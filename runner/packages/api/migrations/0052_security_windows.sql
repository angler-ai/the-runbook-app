CREATE TABLE security_windows (
  project_id text NOT NULL, agent_id text NOT NULL, connection_id text NOT NULL, kind text NOT NULL,
  sent_at timestamptz NOT NULL, held bigint NOT NULL DEFAULT 0, reported bigint NOT NULL DEFAULT 0,
  PRIMARY KEY (project_id, agent_id, connection_id, kind)
);
GRANT SELECT, INSERT, UPDATE ON security_windows TO rb_api, rb_vault;
GRANT INSERT (id, group_id, runner_id, kind, data) ON budget_event_outbox TO rb_api;

-- Fail quickly if a writer holds the table. The migrator retries this transaction.
SET LOCAL lock_timeout = '500ms';
ALTER TABLE budget_event_outbox DROP CONSTRAINT budget_event_outbox_kind_check,
  ADD CONSTRAINT budget_event_outbox_kind_check CHECK (kind IN (
    'runner.budget_threshold', 'runner.probe_succeeded', 'runner.decision_cost', 'runner.task_cost',
    'runner.cost_adjustment', 'credential.reconnect_required', 'credential.oauth_expiring',
    'credential.oauth_refresh_failing', 'runner.release_denied', 'runner.binding_mismatch',
    'runner.secret_in_response', 'runner.notice')) NOT VALID;
