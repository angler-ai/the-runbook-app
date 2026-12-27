// Each column must be classified. Operational state (notably OAuth refresh
// metadata and verification timestamps) must not invalidate an open review.
export const columns = {
  groups: [
    'group_id name projects concurrency cost_per_day_usd cost_per_month_usd sandbox compute_rate alert_threshold_percent kind all_projects function_limits',
    'created_at updated_at',
  ],
  agents: ['id project_id group_id name description status current_version_id', 'created_at updated_at'],
  agent_versions: ['id agent_id version config ceiling', 'created_at created_by'],
  providers: [
    'id name type auth credential_id endpoint region models sharing project_id attached_binding_id workspace_id',
    'created_at updated_at',
  ],
  profiles: ['id name provider_id model options sharing', 'created_at updated_at verified_at'],
  mcp_servers: [
    'id name url transport credential_id tool_labels never_allowed pinned_snapshot_id sharing storage',
    'created_at updated_at deleted_at',
  ],
  mcp_tool_snapshots: ['id server_id hash tools source_hash manual', 'pinned_at pinned_by'],
  credentials: [
    'id org_id scope project_id name type config binding binding_hash label sharing groups delivery storage provider_id anthropic_vault_id anthropic_credential_id anthropic_secret_name anthropic_inject_body anthropic_vault_name anthropic_tools anthropic_unrestricted_project',
    'secret_meta status created_at created_by updated_at revoked_at deleted_at label_initialized oauth_status anthropic_tools_status',
  ],
  policy: [
    'id org_concurrency org_cost_per_day_usd org_cost_per_month_usd agent_concurrency agent_max_cost_usd default_egress credential_max_age_days time_zone project_limits run_max_cost_usd alert_threshold_percent anthropic_web_tools anthropic_cloud_unrestricted_network function_limits',
    'updated_at',
  ],
  environments: ['id org_id name description is_default', 'created_at updated_at deleted_at'],
  environment_versions: ['id environment_id version config image_digest', ''],
  anthropic_vaults: [
    'id provider_id project_id kind name display_name projects credentials',
    'credential_count created_at_ms archived_at_ms',
  ],
} as const;
export type Table = keyof typeof columns;
export const semantic = (table: Table) => columns[table][0].split(' ').join(',');
