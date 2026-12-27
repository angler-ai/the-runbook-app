-- Separate from legacy status so existing vault readers still see an open proposal.
CREATE TABLE pending_approvals (
  proposal_id text PRIMARY KEY, attempt text NOT NULL, reviewer text NOT NULL,
  review_digest text NOT NULL, started_at timestamptz NOT NULL DEFAULT now()
);
GRANT SELECT, INSERT, DELETE ON pending_approvals TO rb_api;
GRANT SELECT ON pending_approvals TO rb_vault;
-- expand-only: The vault owns reviewed local credential mutations in one transaction.
GRANT INSERT (id, kind, target_type, target_id, project_id, diff, proposed_by, sponsor_id, expires_at), UPDATE (reason) ON proposals TO rb_vault;
GRANT SELECT, INSERT ON config_withdrawals TO rb_vault;
GRANT INSERT ON config_sync TO rb_vault;
