-- Self-hosted environment key flow (Task 9b). The coordinator creates a
-- self-hosted environment's Managed Agents queue as soon as an active agent of
-- its group runs in it, so the owner can generate the queue's key in the
-- Claude Console and bind it in the web UI before any step runs there.

-- Who uses a self-hosted environment on a Claude API provider: the active
-- agent's pinned version (version 1 for a legacy agent without a pin) and its
-- first usable profile's provider. Shared by queue releases, the
-- coordinator's pending list and the environment state the web UI shows.
CREATE VIEW anthropic_self_hosted_environment_uses AS
SELECT DISTINCT e.org_id, e.id AS environment_id, pinned.id AS environment_version_id, r.runner_id, g.group_id,
  a.project_id, provider.id AS provider_id
FROM agents a
JOIN agent_versions av ON av.id = a.current_version_id AND av.agent_id = a.id
JOIN groups g ON g.group_id = a.group_id AND g.kind = 'anthropic'
JOIN runners r ON r.group_id = g.group_id
JOIN environments e ON e.deleted_at IS NULL
  AND (e.id = av.config->>'environment_id' OR (av.config->>'environment_id' IS NULL
    AND (e.is_default OR av.config->>'environment_version_id' IS NOT NULL)))
JOIN environment_versions pinned ON pinned.environment_id = e.id
  AND CASE WHEN av.config->>'environment_version_id' IS NULL THEN pinned.version = 1
    ELSE pinned.id = av.config->>'environment_version_id' END
  AND pinned.config->>'sandbox' = 'self_hosted'
JOIN LATERAL (
  SELECT v.id, v.type
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(av.config->'profiles') = 'array'
    THEN av.config->'profiles' ELSE '[]'::jsonb END) WITH ORDINALITY AS configured(id, position)
  JOIN profiles p ON p.id = configured.id
  JOIN providers v ON v.id = p.provider_id
  WHERE (p.sharing->>'projects' = 'all' OR (p.sharing->'projects') ? a.project_id)
    AND (v.sharing->>'projects' = 'all' OR (v.sharing->'projects') ? a.project_id)
  ORDER BY configured.position LIMIT 1
) provider ON provider.type = 'anthropic-api'
WHERE a.status = 'active';

-- The queue each use resolves to (null before the coordinator recorded one):
-- the pinned version's mapping first, else the latest synced self-hosted one.
-- Releases, the coordinator's pending list and the web UI's state all use it.
CREATE VIEW anthropic_self_hosted_environment_queues AS
SELECT u.org_id, u.environment_id, u.environment_version_id, u.runner_id, u.group_id, u.project_id, u.provider_id,
  queue.ma_environment_id
FROM anthropic_self_hosted_environment_uses u
LEFT JOIN LATERAL (
  SELECT m.ma_environment_id
  FROM anthropic_environments m
  JOIN environment_versions v ON v.id = m.environment_version_id
  WHERE v.environment_id = u.environment_id AND m.provider_id = u.provider_id AND v.config->>'sandbox' = 'self_hosted'
  ORDER BY (v.id = u.environment_version_id) DESC, m.synced_at_ms DESC, v.version DESC, m.ma_environment_id LIMIT 1
) queue ON true;

-- The environment's current key binding: the latest self-hosted version's
-- key fields, or the latest version's when it switched to cloud but still
-- binds a key for older self-hosted pins.
CREATE VIEW anthropic_environment_key_bindings AS
SELECT e.id AS environment_id, binding.config->>'environment_key_credential_id' AS credential_id,
  binding.config->>'environment_key_ma_environment_id' AS ma_environment_id
FROM environments e
JOIN LATERAL (
  SELECT config FROM environment_versions
  WHERE environment_id = e.id AND (config->>'sandbox' = 'self_hosted' OR
    (config ? 'environment_key_ma_environment_id' AND version = (
      SELECT max(latest.version) FROM environment_versions latest WHERE latest.environment_id = e.id
    )))
  ORDER BY version DESC LIMIT 1
) binding ON true;

-- Every queue needs a key bound to its exact ID: the legacy branch for queues
-- provisioned before 0041 (a credential without a queue ID) is gone. The
-- feature was never released, so no binding needs a backfill. An environment
-- key is shared with no project (so no agent can use it as a proxy
-- credential): the explicit Anthropic group and the exact queue binding gate
-- its release, not project sharing.
CREATE OR REPLACE VIEW anthropic_self_hosted_queue_releases AS
SELECT DISTINCT q.org_id, q.environment_id, q.runner_id, q.group_id, q.project_id, q.provider_id,
  q.ma_environment_id, key.id AS credential_id
FROM anthropic_self_hosted_environment_queues q
JOIN anthropic_environment_key_bindings binding ON binding.environment_id = q.environment_id
  AND binding.ma_environment_id = q.ma_environment_id
JOIN credentials key ON key.id = binding.credential_id AND key.org_id = q.org_id
  AND key.type IN ('api-key', 'secret') AND key.status = 'active'
  AND jsonb_typeof(key.groups) = 'array' AND key.groups ? q.group_id;

-- One replica creates a queue: a claim per Runbook environment and provider,
-- taken only while the recorded queue is the one the replica means to
-- replace (none, for a first queue), cleared when the queue is recorded or
-- the creation fails (by its `claim_id`), and taken over once stale (a
-- replica that died while creating).
CREATE TABLE anthropic_environment_creations (
  environment_id text NOT NULL,
  provider_id text NOT NULL,
  claim_id text NOT NULL,
  claimed_at_ms bigint NOT NULL,
  PRIMARY KEY (environment_id, provider_id)
);

GRANT SELECT ON anthropic_self_hosted_environment_uses, anthropic_self_hosted_environment_queues,
  anthropic_environment_key_bindings TO rb_api;
GRANT SELECT, INSERT, UPDATE, DELETE ON anthropic_environment_creations TO rb_api;
