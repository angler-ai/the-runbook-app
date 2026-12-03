// The Managed Agents environment config for an Anthropic Runner step (design
// §5.3, §6.3), shared by the coordinator (which creates the environment) and
// runner-api (which looks the recorded environment up by its config hash, so
// agents with different ceiling hosts on one environment version get separate
// Managed Agents environments).
//
// Cloud sandboxes get `limited` networking to the agent ceiling's hosts, with
// package managers off and `allow_mcp_servers` off (MCP through our gateway is
// custom tools); `unrestricted` only when the org policy allows it. Self-hosted
// sandboxes are bare: our sandbox-ctl and egress gateway apply the environment.
//
// MCP servers reached through Anthropic's MCP proxy (design §6.6, vault
// storage) are the exception: Managed Agents refuses to create a session whose
// MCP servers' hosts its `limited` environment doesn't allow (400 "MCP server
// host(s) blocked by environment network policy", seen live in Task 19). So
// the hosts of the step's vault MCP servers, and only those, join the allowed
// hosts, rather than `allow_mcp_servers`, which would allow every MCP server
// the agent declares.
import { createHash } from 'node:crypto';
import { canonicalJson } from './binding.ts';

export type AnthropicEnvironmentParams =
  | { type: 'self_hosted' }
  | { type: 'cloud'; networking: { type: 'unrestricted' } | {
    type: 'limited'; allowed_hosts: string[]; allow_mcp_servers: false; allow_package_managers: false;
  } };

export interface AnthropicEnvironmentInput {
  sandbox: 'cloud' | 'self_hosted';
  image: string | null;
  setup: string | null;
  /** The org policy `anthropic_cloud_unrestricted_network`. */
  unrestricted: boolean;
  /** The agent ceiling's hosts. */
  hosts: readonly { host: string }[];
  /** The step's vault MCP servers (reached through Anthropic's MCP proxy): their hosts are allowed too. */
  mcpServers?: readonly { url: string }[];
}

/** An MCP server URL's host as an allowed host (lower case, no port), or null for a URL that doesn't parse. */
function mcpHost(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase() || null;
  } catch {
    return null;
  }
}

/**
 * The environment config, or null when the environment can't run on a cloud
 * sandbox (a custom image or setup script isn't mapped in v0.2.0).
 */
export function anthropicEnvironmentParams(input: AnthropicEnvironmentInput): AnthropicEnvironmentParams | null {
  if (input.sandbox === 'self_hosted') return { type: 'self_hosted' };
  if (input.image !== null || input.setup) return null;
  if (input.unrestricted) return { type: 'cloud', networking: { type: 'unrestricted' } };
  const mcp = (input.mcpServers ?? []).map(({ url }) => mcpHost(url)).filter((host): host is string => host !== null);
  const hosts = [...new Set([...input.hosts.map(({ host }) => host.toLowerCase()), ...mcp])].sort();
  return { type: 'cloud', networking: {
    type: 'limited', allowed_hosts: hosts, allow_mcp_servers: false, allow_package_managers: false,
  } };
}

/** SHA-256 (hex) of the config's canonical JSON (RFC 8785). */
export function anthropicEnvironmentHash(config: AnthropicEnvironmentParams): string {
  return createHash('sha256').update(canonicalJson(config), 'utf8').digest('hex');
}
