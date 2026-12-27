CREATE TABLE runbook.slack_app (
    id text PRIMARY KEY,
    org_id text NOT NULL,
    slug text NOT NULL,
    name text NOT NULL,
    team_id text NOT NULL,
    api_app_id text NOT NULL,
    bot_user_id text NOT NULL,
    projects text[],
    redact_contacts boolean NOT NULL DEFAULT true,
    follow_ups boolean NOT NULL DEFAULT false,
    disabled boolean NOT NULL DEFAULT false,
    sealed_token text NOT NULL,
    sealed_signing text NOT NULL,
    last_event_at_ms bigint,
    last_error text,
    UNIQUE (org_id, slug),
    UNIQUE (org_id, api_app_id)
);
