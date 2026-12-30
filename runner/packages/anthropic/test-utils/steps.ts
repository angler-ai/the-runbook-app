// Builders for AnthropicStep views in tests (the shape runner-api's
// POST /internal/anthropic/step returns).
import type { AnthropicProfile, AnthropicStep } from '../src/types.ts';

export interface StepOptions {
  agentId?: string;
  versionId?: string;
  name?: string;
  instructions?: string;
  defaultProfile?: AnthropicProfile;
  /** The profile this step runs with; defaults to the agent's default profile. */
  profile?: AnthropicProfile;
  hosts?: { host: string; label: 'read' | 'write' }[];
  agentConfigHash?: string | null;
  environmentId?: string;
  environmentVersionId?: string;
  sandbox?: 'cloud' | 'self_hosted';
  image?: string | null;
  setup?: string | null;
  environmentConfigHash?: string | null;
  mapping?: AnthropicStep['mapping'];
  webTools?: boolean;
  unrestricted?: boolean;
  /** The hosts the step's grant narrows its network to (runner-api applies it to the cloud sandbox). */
  narrowed?: string[];
  vaultIds?: string[];
  mcpVaultServers?: AnthropicStep['mcp_vault_servers'];
  /** The agent's vault-server ceiling (default: the step's servers). */
  agentVaultServers?: AnthropicStep['agent_vault_servers'];
  vaultEnvCredentials?: string[];
  unsignedAwsCredentials?: string[];
  /** The provider's workspace (`wrkspc_test`, the fake's, by default; null leaves it out). */
  workspaceId?: string | null;
}

export const DEFAULT_PROFILE: AnthropicProfile = { name: 'standard', model: 'claude-sonnet-5-5', effort: 'medium' };

export function makeStep(opts: StepOptions = {}): AnthropicStep {
  const defaultProfile = opts.defaultProfile ?? DEFAULT_PROFILE;
  const profile = opts.profile ?? defaultProfile;
  const hosts = opts.hosts ?? [{ host: 'api.github.com', label: 'read' as const }];
  const narrowed = opts.narrowed;
  return {
    step: {
      profile: profile.name, provider: 'anthropic-api', model: profile.model,
      ...(profile.effort && { effort: profile.effort }),
      max_output_tokens: 32_000, credentials: [], instructions: 'Do the step.',
      limits: { max_tokens: 100_000, timeout_s: 600, max_cost_usd: 1 }, size: 'small', has_mcp: false,
    },
    agent: {
      agent_id: opts.agentId ?? 'ag_1', version_id: opts.versionId ?? 'agv_1', name: opts.name ?? 'Triage agent',
      config: {
        instructions: opts.instructions ?? 'You triage incidents.',
        default_profile: defaultProfile,
        hosts,
      },
      config_hash: opts.agentConfigHash ?? null,
    },
    environment: {
      id: opts.environmentId ?? 'env_rb_1', version_id: opts.environmentVersionId ?? 'envv_1',
      sandbox: opts.sandbox ?? 'cloud',
      config: {
        image: opts.image ?? null, setup: opts.setup ?? null, setup_timeout_s: 120, env: {}, credential_env: {},
        size: 'small', timeout_s: 600, egress: null, budgets: {}, sandbox: opts.sandbox ?? 'cloud',
      },
      config_hash: opts.environmentConfigHash ?? null,
      network: narrowed
        ? { unrestricted: false, hosts: hosts.filter(({ host }) => narrowed.includes(host)) }
        : { unrestricted: opts.unrestricted ?? false, hosts },
    },
    provider: { id: 'prov_1', type: 'anthropic-api', credential_id: 'cred_1',
      ...(opts.workspaceId !== null && { workspace_id: opts.workspaceId ?? 'wrkspc_test' }) },
    mapping: opts.mapping ?? {},
    policy: { web_tools: opts.webTools ?? false, cloud_unrestricted_network: opts.unrestricted ?? false },
    vault_ids: opts.vaultIds ?? [],
    mcp_vault_servers: opts.mcpVaultServers ?? [],
    agent_vault_servers: opts.agentVaultServers ?? (opts.mcpVaultServers ?? []).map(({ name, url, tools }) => ({ name, url, tools })),
    vault_env_credentials: opts.vaultEnvCredentials ?? [],
    ...(opts.unsignedAwsCredentials && { unsigned_aws_credentials: opts.unsignedAwsCredentials }),
  };
}
