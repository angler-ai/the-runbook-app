// Keeps each Runbook agent mirrored as one Managed Agents agent (design
// §5.3): one Managed Agents version per Runbook agent version, built with the
// agent's default profile; a step on another profile overrides the model per
// session (`agent_with_overrides`), so no extra versions are made.
//
// Drift: every version we write carries `metadata.runbook_fingerprint`, a hash
// of the fields we control as the API echoes them back. An agent whose
// content no longer matches its own fingerprint was edited elsewhere (the
// Console keeps our metadata, since metadata updates are a patch); we write
// our config over it and audit `anthropic.agent_drift_overwritten`.
//
// MCP servers with Anthropic vault storage (design §6.6) are declared on the
// agent (`mcp_servers`, no auth: the session's vaults hold it) with one
// `mcp_toolset` each, enabling exactly the tools the agent's config allows
// (its ceiling, `agent_vault_servers`) at their label's permission policy;
// both count in the config hash and the fingerprint, which therefore don't
// depend on a step's grant. Every session is narrowed to its own step's
// servers and tools before its first message (`sessionAgentRef` with the
// step's config): `always_allow` tools run at Anthropic without asking the
// coordinator.
import { createHash } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type {
  AgentCreateParams, BetaManagedAgentsAgent, BetaManagedAgentsAgentParams,
  BetaManagedAgentsAgentToolset20260401Params, BetaManagedAgentsAgentWithOverridesParams,
  BetaManagedAgentsCustomToolInputSchema, BetaManagedAgentsMCPToolsetParams, BetaManagedAgentsModelConfigParams,
  BetaManagedAgentsURLMCPServerParams,
} from '@anthropic-ai/sdk/resources/beta';
import { canonicalJson } from '@runbook/runner-shared/binding';
import { claudeSettings } from '@runbook/runner-shared/claude-settings';
import type { MaPlatform } from './platform.ts';
import {
  AnthropicRunnerError, type AnthropicAgentVaultServer, type AnthropicApi, type AnthropicProfile, type AnthropicStep,
} from './types.ts';

export type CustomToolDef = { type: 'custom'; name: string; description: string; input_schema: object };
/** The SDK's agent create params (also what an update sends). */
export type MaAgentParams = AgentCreateParams;
export interface AgentMapping { ma_agent_id: string; ma_version: number }

export const AGENT_TOOLSET = 'agent_toolset_20260401';
const BUILTIN_TOOLS = ['bash', 'edit', 'read', 'write', 'glob', 'grep', 'web_fetch', 'web_search'] as const;
const FINGERPRINT_KEY = 'runbook_fingerprint';

/** The effort a profile runs at: its own, else the native runner's default for that model and profile. */
function profileEffort(profile: AnthropicProfile) {
  return profile.effort ?? claudeSettings('anthropic', profile.model, profile.name).modelOptions.effort;
}

function modelConfig(profile: AnthropicProfile): BetaManagedAgentsModelConfigParams {
  const effort = profileEffort(profile);
  return { id: profile.model, ...(effort && { effort }) };
}

/**
 * The Managed Agents agent for a step's agent version (pure). `servers` are the
 * vault MCP servers to declare: the agent's ceiling by default; a session's
 * narrowing passes the step's own.
 */
export function maAgentConfig(step: AnthropicStep, tools: CustomToolDef[],
  servers: readonly AnthropicAgentVaultServer[] = step.agent_vault_servers ?? []): MaAgentParams {
  const toolset: BetaManagedAgentsAgentToolset20260401Params = {
    type: AGENT_TOOLSET,
    default_config: { enabled: true, permission_policy: { type: 'always_allow' } },
    configs: [
      { name: 'web_search', enabled: step.policy.web_tools },
      { name: 'web_fetch', enabled: step.policy.web_tools },
    ],
  };
  return {
    name: step.agent.name,
    model: modelConfig(step.agent.config.default_profile),
    system: step.agent.config.instructions,
    tools: [toolset, ...tools.map((tool) => ({
      type: 'custom' as const, name: tool.name, description: tool.description,
      input_schema: { ...tool.input_schema, type: 'object' } as BetaManagedAgentsCustomToolInputSchema,
    })), ...vaultToolsets(servers)],
    ...(servers.length && { mcp_servers: vaultServers(servers) }),
    metadata: {
      runbook_managed: 'true',
      runbook_agent_id: step.agent.agent_id,
      runbook_agent_version_id: step.agent.version_id,
    },
  };
}

/** Vault MCP servers as Managed Agents declares them (design §6.6). */
function vaultServers(servers: readonly AnthropicAgentVaultServer[]): BetaManagedAgentsURLMCPServerParams[] {
  return servers.map(({ name, url }) => ({ type: 'url', name, url }));
}

/** One `mcp_toolset` per vault server: only the listed tools on, each at its policy. */
function vaultToolsets(servers: readonly AnthropicAgentVaultServer[]): BetaManagedAgentsMCPToolsetParams[] {
  return servers.map(({ name, tools }) => ({
    type: 'mcp_toolset', mcp_server_name: name,
    default_config: { enabled: false },
    configs: tools.map((tool) => ({ name: tool.name, enabled: true, permission_policy: { type: tool.permission } })),
  }));
}

/** SHA-256 (hex) of the params' canonical JSON (RFC 8785). */
export function configHash(params: MaAgentParams): string {
  return createHash('sha256').update(canonicalJson(params), 'utf8').digest('hex');
}

type Loose = Record<string, unknown>;
const loose = (value: unknown): Loose => (value !== null && typeof value === 'object' ? value as Loose : {});
const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const effortName = (value: unknown) => (typeof value === 'string' ? value : loose(value)['type'] ?? null);
const policyName = (value: unknown) => (value == null ? null : loose(value)['type'] ?? null);
/** Managed Agents' default for an `mcp_toolset`. */
const MCP_DEFAULT_POLICY = 'always_ask';

/**
 * What an `mcp_toolset` enables, the same whether we send it or the API echoes
 * it with its defaults filled in: the default (on or off, and its policy when
 * on) and each listed tool's effective setting.
 */
function mcpToolsetPrint(tool: Loose) {
  const defaults = loose(tool['default_config']);
  const enabled = defaults['enabled'] ?? true;
  const policy = policyName(defaults['permission_policy']) ?? MCP_DEFAULT_POLICY;
  return {
    server: tool['mcp_server_name'] ?? null,
    default: enabled === true ? { enabled: true, permission: policy } : { enabled: false },
    tools: list(tool['configs']).map(loose).map((config) => {
      const on = (config['enabled'] ?? enabled) === true;
      return { name: config['name'], enabled: on, ...(on && { permission: policyName(config['permission_policy']) ?? policy }) };
    }).sort((a, b) => String(a.name).localeCompare(String(b.name))),
  };
}

/**
 * The fields Runbook controls, read the same way from the params we send and
 * the agent the API returns (which fills in defaults we leave out).
 */
function fingerprint(agent: MaAgentParams | BetaManagedAgentsAgent): string {
  const model = typeof agent.model === 'string' ? { id: agent.model } : loose(agent.model);
  const modelId = String(model['id'] ?? '');
  // Models the native runner sets an effort for always get one from us; others
  // get the server's default, which we must not mistake for drift.
  const expectsEffort = claudeSettings('anthropic', modelId, '').modelOptions.effort !== undefined;
  const tools = list(agent.tools).map(loose);
  const toolsets = tools.filter((tool) => tool['type'] === 'mcp_toolset');
  const servers = list(agent.mcp_servers).map(loose);
  const toolset = tools.find((tool) => tool['type'] === AGENT_TOOLSET);
  const defaults = loose(toolset?.['default_config']);
  const builtin = toolset && Object.fromEntries(BUILTIN_TOOLS.map((name) => {
    const config = loose(list(toolset['configs']).map(loose).find((item) => item['name'] === name));
    return [name, {
      enabled: config['enabled'] ?? defaults['enabled'] ?? true,
      permission: policyName(config['permission_policy']) ?? policyName(defaults['permission_policy']),
    }];
  }));
  const metadata = Object.fromEntries(Object.entries(agent.metadata ?? {})
    .filter(([key]) => key.startsWith('runbook_') && key !== FINGERPRINT_KEY));
  return createHash('sha256').update(canonicalJson({
    name: agent.name,
    system: agent.system ?? '',
    model: { id: modelId, effort: expectsEffort ? effortName(model['effort']) : null },
    builtin: builtin ?? null,
    custom: tools.filter((tool) => tool['type'] === 'custom').map((tool) => ({
      name: tool['name'], description: tool['description'] ?? '', input_schema: tool['input_schema'] ?? null,
    })),
    other_tools: tools.filter((tool) => !['custom', AGENT_TOOLSET, 'mcp_toolset'].includes(String(tool['type']))).length,
    // An agent without MCP servers prints as it did before vault servers existed (no false drift on upgrade).
    ...(toolsets.length && { mcp_toolsets: toolsets.map(mcpToolsetPrint)
      .sort((a, b) => String(a.server).localeCompare(String(b.server))) }),
    mcp_servers: servers.length ? servers.map((server) => ({ type: server['type'] ?? null, name: server['name'] ?? null,
      url: server['url'] ?? null })).sort((a, b) => String(a.name).localeCompare(String(b.name))) : 0,
    skills: list(agent.skills).length,
    multiagent: agent.multiagent != null,
    metadata,
  }), 'utf8').digest('hex');
}

const stamped = (params: MaAgentParams): MaAgentParams => (
  { ...params, metadata: { ...params.metadata, [FINGERPRINT_KEY]: fingerprint(params) } });

const drifted = (remote: BetaManagedAgentsAgent) => remote.metadata[FINGERPRINT_KEY] !== fingerprint(remote);

/**
 * Ensures the step's agent version exists in Managed Agents and is recorded in
 * runner-api; returns the version a session for this step should pin.
 */
export async function syncAgent(platform: MaPlatform, api: AnthropicApi, step: AnthropicStep,
  tools: CustomToolDef[]): Promise<AgentMapping> {
  for (let retries = 0; ; retries++) {
    try {
      return await syncAgentOnce(platform, api, step, tools);
    } catch (error) {
      // Another replica (a concurrent step of this agent) wrote the agent between our read and our update: read
      // again, up to three times.
      if (!(error instanceof Anthropic.ConflictError) || retries >= SYNC_CONFLICT_RETRIES) throw error;
    }
  }
}

const SYNC_CONFLICT_RETRIES = 3;

async function syncAgentOnce(platform: MaPlatform, api: AnthropicApi, step: AnthropicStep,
  tools: CustomToolDef[]): Promise<AgentMapping> {
  const agents = platform.client().beta.agents;
  const params = maAgentConfig(step, tools);
  const hash = configHash(params);
  const ours = fingerprint(params);
  const { mapping } = step;
  const ids = { agent_version_id: step.agent.version_id, provider_id: step.provider.id };
  const record = async (result: AgentMapping) => {
    if (result.ma_agent_id !== mapping.ma_agent_id || result.ma_version !== mapping.ma_version ||
        step.agent.config_hash !== hash) {
      await api.recordAgent(step.agent.version_id, { provider_id: step.provider.id, ...result, config_hash: hash });
    }
    return result;
  };
  const create = async () => {
    const created = await agents.create(stamped(params));
    return { ma_agent_id: created.id, ma_version: created.version };
  };

  if (!mapping.ma_agent_id) return await record(await create());

  let remote: BetaManagedAgentsAgent | null;
  try {
    remote = await agents.retrieve(mapping.ma_agent_id);
  } catch (error) {
    if (!(error instanceof Anthropic.NotFoundError)) throw error;
    remote = null;
  }
  if (!remote || remote.archived_at !== null) {
    const created = await create();
    await api.audit({ action: 'anthropic.agent_recreated', resource_type: 'agent', resource_id: step.agent.agent_id,
      detail: { ...ids, previous_ma_agent_id: mapping.ma_agent_id, ma_agent_id: created.ma_agent_id } });
    return await record(created);
  }

  const update = async (current: BetaManagedAgentsAgent) => {
    // `version` makes a concurrent edit fail (409) rather than be overwritten unseen. Sent once: a retry of a request
    // whose answer was lost would conflict with itself; the next sync reads the agent again.
    const updated = await agents.update(current.id, { ...stamped(params), version: current.version }, { maxRetries: 0 });
    return { ma_agent_id: updated.id, ma_version: updated.version };
  };

  if (drifted(remote)) {
    const result = await update(remote);
    await api.audit({ action: 'anthropic.agent_drift_overwritten', resource_type: 'agent',
      resource_id: step.agent.agent_id,
      detail: { ...ids, ma_agent_id: remote.id, drifted_version: remote.version, ma_version: result.ma_version } });
    return await record(result);
  }
  if (fingerprint(remote) === ours) return await record({ ma_agent_id: remote.id, ma_version: remote.version });
  // The latest version is another Runbook version's (versions are immutable):
  // a step pinned to an older Runbook version keeps the version recorded for it.
  if (mapping.ma_version !== undefined && step.agent.config_hash === hash) {
    return { ma_agent_id: remote.id, ma_version: mapping.ma_version };
  }
  return await record(await update(remote));
}

/**
 * The session's `agent`: the pinned version; a step on a profile other than
 * the agent's default overrides the model for that session only. With
 * `narrow` (the step's own config: `maAgentConfig(step, tools,
 * step.mcp_vault_servers)`), the session's tools and MCP servers are replaced
 * by exactly the step's (overrides are full replacements): the agent declares
 * its whole ceiling, and a server or tool this step's grant excludes never
 * reaches the session.
 */
export function sessionAgentRef(step: AnthropicStep, mapping: AgentMapping,
  narrow?: Pick<BetaManagedAgentsAgentWithOverridesParams, 'tools' | 'mcp_servers' | 'skills' | 'system'>):
  BetaManagedAgentsAgentParams | BetaManagedAgentsAgentWithOverridesParams {
  const base = { id: mapping.ma_agent_id, version: mapping.ma_version };
  const fallback = step.agent.config.default_profile;
  const scope = narrow && {
    tools: narrow.tools ?? [], mcp_servers: narrow.mcp_servers ?? [],
    ...(narrow.system !== undefined && { system: narrow.system }),
    ...(narrow.skills !== undefined && { skills: narrow.skills }),
  };
  if (step.step.profile === fallback.name) return scope ? { type: 'agent_with_overrides', ...base, ...scope } : { type: 'agent', ...base };
  if (!step.step.model) {
    throw new AnthropicRunnerError('anthropic.profile_unresolved', 'the step profile has no model');
  }
  return { type: 'agent_with_overrides', ...base, ...scope, model: modelConfig({
    name: step.step.profile, model: step.step.model, ...(step.step.effort && { effort: step.step.effort }),
  }) };
}
