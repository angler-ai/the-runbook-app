-- The shared proposal lifecycle uses rejected for closed, unapplied changes.
-- Keep the exact disposition separately without changing existing constraints.
CREATE TABLE config_withdrawals (
  proposal_id text PRIMARY KEY REFERENCES config_proposal_details,
  actor_id text NOT NULL, withdrawn_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT ON config_withdrawals TO rb_api;
