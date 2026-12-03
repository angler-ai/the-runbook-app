-- The vault verifies the environment and its current key binding before it
-- releases an environment-scoped key to the sandbox worker.
GRANT SELECT (id, org_id, is_default, deleted_at) ON environments TO rb_vault;
GRANT SELECT (environment_id, version, config) ON environment_versions TO rb_vault;
