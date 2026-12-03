-- Queues provisioned after this migration must have an explicit key binding.
-- The requirement follows the remote ID even when its mapping is reused.
CREATE TABLE anthropic_queue_key_requirements (ma_environment_id text PRIMARY KEY);
GRANT SELECT, INSERT ON anthropic_queue_key_requirements TO rb_api;

-- Share queue eligibility across discovery, admission, and vault release.
-- Resolve the active agent's pin, or version 1 for legacy agents.
CREATE VIEW anthropic_self_hosted_queue_releases AS
SELECT DISTINCT e.org_id, e.id AS environment_id, r.runner_id, g.group_id, a.project_id,
  provider.id AS provider_id, queue.ma_environment_id, key.id AS credential_id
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
JOIN LATERAL (
  SELECT m.ma_environment_id
  FROM anthropic_environments m
  JOIN environment_versions v ON v.id = m.environment_version_id
  WHERE v.environment_id = e.id AND m.provider_id = provider.id AND v.config->>'sandbox' = 'self_hosted'
  ORDER BY (v.id = pinned.id) DESC, m.synced_at_ms DESC, v.version DESC, m.ma_environment_id LIMIT 1
) queue ON true
JOIN LATERAL (
  SELECT config FROM environment_versions
  WHERE environment_id = e.id AND (config->>'sandbox' = 'self_hosted' OR
    (config ? 'environment_key_ma_environment_id' AND version = (
      SELECT max(latest.version) FROM environment_versions latest WHERE latest.environment_id = e.id
    )))
  ORDER BY version DESC LIMIT 1
) binding ON true
LEFT JOIN anthropic_queue_key_requirements requirement ON requirement.ma_environment_id = queue.ma_environment_id
JOIN credentials key ON key.id = binding.config->>'environment_key_credential_id' AND key.org_id = e.org_id
  AND key.type IN ('api-key', 'secret') AND key.status = 'active'
  AND jsonb_typeof(key.groups) = 'array' AND key.groups ? g.group_id
  AND (key.sharing->>'projects' = 'all' OR (key.sharing->'projects') ? a.project_id)
WHERE a.status = 'active'
  AND (binding.config->>'environment_key_ma_environment_id' = queue.ma_environment_id
    OR (binding.config->>'environment_key_ma_environment_id' IS NULL AND requirement.ma_environment_id IS NULL));

GRANT SELECT ON anthropic_self_hosted_queue_releases TO rb_api, rb_vault;
