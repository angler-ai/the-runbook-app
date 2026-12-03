-- Self-hosted queues on Claude on Google Cloud providers (phase 2). The
-- sandbox worker serves them with its Google identity (Workload Identity, IAM
-- `roles/claude.user`): there is no environment key, so no key binding, no
-- vault release and no proactive creation for the owner to paste a key into.
-- A queue is discovered once a step's sync has recorded it, for as long as an
-- active agent of the runner's group runs in the environment with a Google
-- Cloud provider as its first usable profile's provider. Resolved as
-- `anthropic_self_hosted_environment_uses` resolves Claude API providers; that
-- view and the release view stay Claude API only.
CREATE VIEW anthropic_self_hosted_google_queues AS
SELECT DISTINCT e.org_id, e.id AS environment_id, r.runner_id, g.group_id, a.project_id,
  provider.id AS provider_id, provider.project_id AS google_project_id, provider.workspace_id, queue.ma_environment_id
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
  SELECT v.id, v.type, v.project_id, v.workspace_id
  FROM jsonb_array_elements_text(CASE WHEN jsonb_typeof(av.config->'profiles') = 'array'
    THEN av.config->'profiles' ELSE '[]'::jsonb END) WITH ORDINALITY AS configured(id, position)
  JOIN profiles p ON p.id = configured.id
  JOIN providers v ON v.id = p.provider_id
  WHERE (p.sharing->>'projects' = 'all' OR (p.sharing->'projects') ? a.project_id)
    AND (v.sharing->>'projects' = 'all' OR (v.sharing->'projects') ? a.project_id)
  ORDER BY configured.position LIMIT 1
) provider ON provider.type = 'anthropic-google-cloud'
  AND provider.project_id IS NOT NULL AND provider.workspace_id IS NOT NULL
JOIN LATERAL (
  SELECT m.ma_environment_id
  FROM anthropic_environments m
  JOIN environment_versions v ON v.id = m.environment_version_id
  WHERE v.environment_id = e.id AND m.provider_id = provider.id AND v.config->>'sandbox' = 'self_hosted'
  ORDER BY (v.id = pinned.id) DESC, m.synced_at_ms DESC, v.version DESC, m.ma_environment_id LIMIT 1
) queue ON true
WHERE a.status = 'active';

GRANT SELECT ON anthropic_self_hosted_google_queues TO rb_api;
