CREATE TABLE runbook.cli_signin_grant (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    grant_id text NOT NULL UNIQUE,
    token_hash bytea NOT NULL UNIQUE CHECK (octet_length(token_hash) = 32),
    org_id text NOT NULL,
    user_id text NOT NULL,
    email text NOT NULL,
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    consumed_at timestamptz
);

CREATE TABLE runbook.cli_signin_audit (
    grant_id text NOT NULL,
    org_id text NOT NULL,
    user_id text NOT NULL,
    action text NOT NULL,
    source text NOT NULL,
    occurred_at timestamptz NOT NULL,
    PRIMARY KEY (grant_id, action)
);
