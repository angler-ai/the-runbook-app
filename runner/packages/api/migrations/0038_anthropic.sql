-- The Anthropic Runner (design §5.3): a group's runner kind (mirrored from the
-- core, fixed when its runner joined), the Managed Agents providers, the org
-- policy switches, and the coordinator's records of Managed Agents agents,
-- environments and sessions. Only runner-api reads and writes these tables;
-- the coordinator reaches them through runner-api's internal routes.

ALTER TABLE groups ADD COLUMN kind text NOT NULL DEFAULT 'native' CHECK (kind IN ('native', 'anthropic'));

ALTER TABLE providers DROP CONSTRAINT providers_type_check;
ALTER TABLE providers ADD CONSTRAINT providers_type_check
  CHECK (type IN ('anthropic', 'openai', 'google', 'vertex', 'vertex-gemini', 'bedrock', 'azure-openai', 'openai-compatible',
    'anthropic-api', 'anthropic-google-cloud'));
-- The Claude on Google Cloud workspace (`wrkspc_…`).
ALTER TABLE providers ADD COLUMN workspace_id text;

ALTER TABLE policy
  ADD COLUMN anthropic_web_tools boolean NOT NULL DEFAULT false,
  ADD COLUMN anthropic_cloud_unrestricted_network boolean NOT NULL DEFAULT false;

-- One Managed Agents version per Runbook agent version (one agent per Runbook agent).
CREATE TABLE anthropic_agents (
  agent_version_id text PRIMARY KEY,
  provider_id text NOT NULL,
  ma_agent_id text NOT NULL,
  ma_version integer NOT NULL CHECK (ma_version > 0),
  config_hash text NOT NULL,
  synced_at_ms bigint NOT NULL
);
CREATE INDEX anthropic_agents_ma_agent ON anthropic_agents (ma_agent_id);

-- Keyed by the config hash as well: agents with different ceiling hosts on one
-- environment version get separate Managed Agents environments.
CREATE TABLE anthropic_environments (
  environment_version_id text NOT NULL,
  provider_id text NOT NULL,
  config_hash text NOT NULL,
  ma_environment_id text NOT NULL,
  synced_at_ms bigint NOT NULL,
  PRIMARY KEY (environment_version_id, provider_id, config_hash)
);

-- One session per step run. `owner` is the coordinator replica (host:port)
-- that follows it; `owner_seen_at_ms` is its last write, for reattach, and a
-- new owner takes a row over only through a conditional update.
-- `reservation_id` lets another replica settle the session's ledger hold and
-- `claim_generation` ask for the claim's capability. `deleted_at_ms` marks a
-- session the retention job deleted at Anthropic.
CREATE TABLE anthropic_sessions (
  step_run_id text PRIMARY KEY,
  claim_id text NOT NULL,
  claim_generation bigint NOT NULL CHECK (claim_generation > 0),
  session_id text NOT NULL UNIQUE,
  group_id text NOT NULL,
  runner_id text NOT NULL,
  provider_id text NOT NULL,
  ma_agent_id text NOT NULL,
  ma_version integer NOT NULL,
  ma_environment_id text NOT NULL,
  owner text NOT NULL,
  status text NOT NULL CHECK (status IN ('starting', 'running', 'ended', 'orphaned')),
  last_event_id text,
  budget_cents bigint NOT NULL CHECK (budget_cents >= 0),
  list_cost_cents bigint CHECK (list_cost_cents >= 0),
  sandbox_id text,
  reservation_id text,
  created_at_ms bigint NOT NULL,
  ended_at_ms bigint,
  owner_seen_at_ms bigint NOT NULL,
  deleted_at_ms bigint
);
CREATE INDEX anthropic_sessions_live ON anthropic_sessions (owner_seen_at_ms) WHERE status IN ('starting', 'running');
CREATE INDEX anthropic_sessions_ended ON anthropic_sessions (ended_at_ms)
  WHERE status IN ('ended', 'orphaned') AND deleted_at_ms IS NULL;

GRANT SELECT, INSERT, UPDATE ON anthropic_agents, anthropic_environments, anthropic_sessions TO rb_api;
