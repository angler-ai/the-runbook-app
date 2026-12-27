-- Side tables only. No foreign key or trigger takes a lock on a live
-- proposal, credential or audit table while 0.5.x is writing.
CREATE TABLE config_generations (
  org_id text NOT NULL, install_id text NOT NULL, project_id text NOT NULL DEFAULT '',
  resource_type text NOT NULL, resource_id text NOT NULL,
  generation bigint NOT NULL CHECK (generation > 0),
  PRIMARY KEY (org_id, install_id, project_id, resource_type, resource_id)
);

CREATE TABLE config_receipts (
  org_id text NOT NULL, install_id text NOT NULL, credential_id text NOT NULL,
  operation_key text NOT NULL, request_hash text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  response_status integer, response_body jsonb, response_etag text, completed_at timestamptz,
  PRIMARY KEY (org_id, install_id, credential_id, operation_key)
);

-- The proposals row keeps the existing lifecycle. Its diff is public-safe.
CREATE TABLE config_proposal_details (
  proposal_id text PRIMARY KEY, org_id text NOT NULL, install_id text NOT NULL,
  project_ids text[] NOT NULL, credential_id text NOT NULL, proposer_id text NOT NULL,
  sponsor_id text NOT NULL, method text NOT NULL, target text NOT NULL,
  intent jsonb NOT NULL, before_state jsonb NOT NULL, after_state jsonb NOT NULL,
  dependencies jsonb NOT NULL, base_etag text, classifier_version integer NOT NULL,
  classification text NOT NULL CHECK (classification IN ('narrowing','widening','proposal_only')),
  reasons jsonb NOT NULL, policy_revision bigint NOT NULL, expires_at timestamptz NOT NULL,
  review_digest text NOT NULL
);
CREATE INDEX config_proposal_scope ON config_proposal_details (org_id, install_id, credential_id, expires_at);

CREATE TABLE config_decisions (
  proposal_id text PRIMARY KEY REFERENCES config_proposal_details,
  reviewer_id text NOT NULL, operation_key text NOT NULL, review_digest text NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('pending','approved','rejected','stale','expired')),
  decided_at timestamptz
);

CREATE TABLE config_sync (
  org_id text NOT NULL, install_id text NOT NULL, project_id text NOT NULL,
  resource_type text NOT NULL, resource_id text NOT NULL, generation bigint NOT NULL,
  queued_at timestamptz NOT NULL DEFAULT now(), delivered_at timestamptz,
  PRIMARY KEY (org_id, install_id, project_id, resource_type, resource_id, generation)
);

-- expand-only: Advance only the new resource counters. No legacy privileges change.
GRANT SELECT, INSERT, UPDATE (generation) ON config_generations TO rb_api, rb_vault;
-- expand-only: Store results only in new receipts. No legacy privileges change.
GRANT SELECT, INSERT, UPDATE (response_status, response_body, response_etag, completed_at)
  ON config_receipts TO rb_api, rb_vault;
GRANT SELECT, INSERT ON config_proposal_details TO rb_api, rb_vault;
-- expand-only: Finalize only new decisions. No legacy privileges change.
GRANT SELECT, INSERT, UPDATE (outcome, decided_at) ON config_decisions TO rb_api, rb_vault;
-- expand-only: Consume only the new API sync queue. No legacy privileges change.
GRANT SELECT, INSERT, UPDATE (delivered_at) ON config_sync TO rb_api;
