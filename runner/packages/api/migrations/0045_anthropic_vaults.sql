-- Anthropic vault storage (design §6.6). A credential or an MCP server used by
-- Anthropic agents may be stored in a Managed Agents vault instead of
-- Runbook's vault. Such a credential keeps no secret version here: the vault
-- process writes the secret to Anthropic with the provider's key and records
-- only the Anthropic IDs. `anthropic_secret_name` and `anthropic_inject_body`
-- shape an `environment_variable` credential (`secret` / `api-key`).
ALTER TABLE credentials
  ADD COLUMN storage text NOT NULL DEFAULT 'runbook' CHECK (storage IN ('runbook', 'anthropic_vault')),
  ADD COLUMN provider_id text,
  ADD COLUMN anthropic_vault_id text,
  ADD COLUMN anthropic_credential_id text,
  ADD COLUMN anthropic_secret_name text,
  ADD COLUMN anthropic_inject_body boolean NOT NULL DEFAULT false,
  ADD CONSTRAINT credentials_anthropic_vault_provider CHECK (storage = 'runbook' OR provider_id IS NOT NULL);

ALTER TABLE mcp_servers
  ADD COLUMN storage text NOT NULL DEFAULT 'runbook' CHECK (storage IN ('runbook', 'anthropic_vault'));

-- Managed Agents vaults Runbook knows about (design §6.6). `owned` vaults
-- belong to one project and have a name in it (`default` is created on first
-- use; owners add more); the vault process creates them at Anthropic as
-- `runbook-<project>-<name>` and refuses a 21st credential (no rollover).
-- `linked` vaults were made in the Claude Console; the org owner names them
-- and chooses the projects that may use them (`projects`). Linked vaults keep
-- metadata only (`credentials`: display name, type, MCP server URL or secret
-- name). A runbook selects vaults by name; a step resolves the names on its
-- provider to the project's owned vaults and the linked vaults shared with it.
CREATE TABLE anthropic_vaults (
  id text PRIMARY KEY,
  provider_id text NOT NULL,
  project_id text,
  kind text NOT NULL CHECK (kind IN ('owned', 'linked')),
  name text NOT NULL CHECK (name ~ '^[a-z0-9][a-z0-9-]{0,39}$'),
  display_name text NOT NULL,
  projects jsonb NOT NULL DEFAULT '[]',
  credential_count integer NOT NULL DEFAULT 0 CHECK (credential_count >= 0),
  credentials jsonb NOT NULL DEFAULT '[]',
  created_at_ms bigint NOT NULL,
  archived_at_ms bigint,
  CHECK ((kind = 'owned') = (project_id IS NOT NULL))
);
CREATE UNIQUE INDEX anthropic_vaults_owned_name ON anthropic_vaults (provider_id, project_id, name)
  WHERE kind = 'owned' AND archived_at_ms IS NULL;
CREATE UNIQUE INDEX anthropic_vaults_linked_name ON anthropic_vaults (provider_id, name)
  WHERE kind = 'linked' AND archived_at_ms IS NULL;

-- The owned vault an Anthropic vault credential is written to (by name), and the
-- tools the vault process listed with its secret (`anthropic_tools` NULL with
-- status `unknown` when discovery failed; no snapshot is pinned automatically).
ALTER TABLE credentials
  ADD COLUMN anthropic_vault_name text,
  ADD COLUMN anthropic_tools jsonb,
  ADD COLUMN anthropic_tools_status text CHECK (anthropic_tools_status IN ('discovered', 'unknown'));

-- Write markers, one per Anthropic vault credential and vault a create targeted,
-- committed by the vault process before it asks Anthropic: whether a copy may
-- exist there untracked (`pending`, until the credential's ID is recorded:
-- `written`; `none` only when Anthropic clearly refused). A revoke must sweep
-- every `pending` vault before it succeeds. (A table of its own: the
-- credential row is locked by the write in progress.)
CREATE TABLE anthropic_credential_writes (
  credential_id text NOT NULL,
  vault_id text NOT NULL,
  state text NOT NULL CHECK (state IN ('none', 'pending', 'written')),
  updated_at_ms bigint NOT NULL,
  PRIMARY KEY (credential_id, vault_id)
);

-- Tools an owner entered by hand (design §6.6): a server whose credential is in a
-- linked Console vault has no secret Runbook could list its tools with, so
-- when listing needs a sign-in, its snapshot is entered and marked as such.
ALTER TABLE mcp_tool_snapshots ADD COLUMN manual boolean NOT NULL DEFAULT false;

GRANT SELECT, INSERT, UPDATE ON anthropic_credential_writes TO rb_vault;
-- runner-api reads the markers to keep a provider with pending writes on its workspace.
GRANT SELECT ON anthropic_credential_writes TO rb_api;
GRANT SELECT, INSERT, UPDATE ON anthropic_vaults TO rb_vault;
GRANT SELECT ON anthropic_vaults TO rb_api;
GRANT INSERT (storage, provider_id, anthropic_secret_name, anthropic_inject_body, anthropic_vault_name) ON credentials TO rb_vault;
GRANT UPDATE (anthropic_vault_id, anthropic_credential_id, anthropic_tools, anthropic_tools_status) ON credentials TO rb_vault;
GRANT SELECT (workspace_id, endpoint) ON providers TO rb_vault;
