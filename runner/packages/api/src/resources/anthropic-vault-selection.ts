// A runbook's Anthropic vault selection (design §6.6), runner-api's side:
//
// - The directory the core checks `spec.vaults` against at publish: every
//   Anthropic agent's ceiling carries its project's vaults (owned, and linked
//   ones shared with the project) with their credential keys (MCP server URLs
//   and secret names), `anthropic_vaults: [{name, keys}]`.
// - The same checks at claim, for versions published before the directory
//   existed or since changed: a selected vault that no longer resolves
//   (`anthropic.vault_unknown`) or two selected vaults holding the same key
//   (`anthropic.vault_key_clash`) fail the step before any reservation or session.
// - The agent's environment-variable vault credentials, which a self-hosted
//   sandbox can't use (the coordinator fails such a step).
// - The agent's vault-server ceiling (`agent_vault_servers`): what the synced
//   Managed Agents agent declares, independent of any step's grant.
import type pg from 'pg';
import type { AnthropicVaultEntry } from '@runbook/runner-shared/contracts/core';
import { HttpError } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { sharedWith, type AgentConfig } from './agents.ts';
import { resolveVaults, vaultConflicts, vaultUrlKey } from './anthropic-vaults.ts';

const DEFAULT_VAULT = 'default';
const log = createLogger('api', { component: 'anthropic-vaults' });
/** Credential types an Anthropic vault holds as `environment_variable`. */
const ENV_TYPES = ['secret', 'api-key'];

/** A credential's key in its vault, typed: its MCP server URL (as Anthropic matches it) or its secret name. */
function credentialKey(type: string, config: unknown, secretName: string | null): string | null {
  if (type === 'mcp-bearer' || type === 'mcp-oauth') {
    const url = vaultUrlKey((config as { url?: unknown } | null)?.url);
    return url && `mcp_server_url:${url}`;
  }
  return secretName ? `secret_name:${secretName}` : null;
}

/** The core's limits on an agent's vault directory: an entry past them is refused whole. */
const MAX_VAULTS = 64;
const MAX_KEYS = 100;
const MAX_KEY_BYTES = 2048;
/** The names a runbook can select (`spec.vaults`); others can't be named, so they aren't listed. */
const SELECTABLE_NAME = /^[a-z0-9-]{1,40}$/;

/**
 * The vaults a project's runbooks may select, by name, with the keys their
 * credentials hold, for the core's publish check. A key is
 * `<provider>:<type>:<value>`, so two vaults clash only on the same provider,
 * as at claim (`checkVaultSelection`). Within the core's limits (64 vaults,
 * 100 keys each, keys up to 2048 bytes); what's cut is logged, and the claim
 * check still refuses it.
 */
export async function projectVaultDirectory(pool: pg.Pool, projectId: string): Promise<AnthropicVaultEntry[]> {
  const { rows: vaults } = await pool.query<{ id: string; name: string; kind: string; provider_id: string; credentials: unknown }>(
    `SELECT id, name, kind, provider_id, credentials FROM anthropic_vaults
     WHERE archived_at_ms IS NULL AND ((kind = 'owned' AND project_id = $1) OR (kind = 'linked' AND projects ? $1))`, [projectId]);
  const owned = vaults.filter(({ kind }) => kind === 'owned').map(({ id }) => id);
  const { rows: credentials } = owned.length ? await pool.query<{
    anthropic_vault_id: string; type: string; config: unknown; anthropic_secret_name: string | null;
  }>(
    `SELECT anthropic_vault_id, type, config, anthropic_secret_name FROM credentials
     WHERE anthropic_vault_id = ANY($1::text[]) AND status <> 'revoked' AND deleted_at IS NULL`, [owned]) : { rows: [] };
  const byName = new Map<string, Set<string>>();
  let cut = 0;
  for (const vault of vaults) {
    if (!SELECTABLE_NAME.test(vault.name)) { cut++; continue; }
    const keys = byName.get(vault.name) ?? new Set<string>();
    byName.set(vault.name, keys);
    const held = vault.kind === 'owned'
      ? credentials.filter(({ anthropic_vault_id: id }) => id === vault.id)
        .map((row) => credentialKey(row.type, row.config, row.anthropic_secret_name))
      : (Array.isArray(vault.credentials) ? vault.credentials as { mcp_server_url?: unknown; secret_name?: unknown }[] : [])
        .map((item) => {
          const url = vaultUrlKey(item?.mcp_server_url);
          return url ? `mcp_server_url:${url}` : typeof item?.secret_name === 'string' ? `secret_name:${item.secret_name}` : null;
        });
    for (const key of held) {
      const typed = key && `${vault.provider_id}:${key}`;
      if (!typed) continue;
      if (Buffer.byteLength(typed) > MAX_KEY_BYTES) { cut++; continue; }
      keys.add(typed);
    }
  }
  const entries = [...byName].sort(([a], [b]) => a.localeCompare(b)).map(([name, keys]) => {
    const sorted = [...keys].sort();
    if (sorted.length > MAX_KEYS) cut += sorted.length - MAX_KEYS;
    return { name, keys: sorted.slice(0, MAX_KEYS) };
  });
  if (entries.length > MAX_VAULTS) cut += entries.length - MAX_VAULTS;
  if (cut) log.warn('anthropic vault directory cut to the core limits', { project_id: projectId, cut });
  return entries.slice(0, MAX_VAULTS);
}

/**
 * The runbook's selected vaults (the grant's `anthropic_vaults`, else
 * `default`) must all resolve on the step's provider, and no two may hold the
 * same key. `default` may be missing: it is created on first use.
 */
export async function checkVaultSelection(pool: pg.Pool, providerId: string, projectId: string,
  selected: readonly string[] | undefined): Promise<void> {
  const names = selected?.length ? [...new Set(selected)] : [DEFAULT_VAULT];
  const resolved = await resolveVaults(pool, providerId, projectId, names);
  const unknown = names.filter((name) => name !== DEFAULT_VAULT && !resolved.some((vault) => vault.name === name));
  if (unknown.length) {
    throw new HttpError(409, 'anthropic.vault_unknown',
      `the runbook selects Anthropic vaults this project doesn't have: ${unknown.join(', ')}`);
  }
  const clash = (await vaultConflicts(pool, projectId, names)).conflicts.find(({ provider_id: id }) => id === providerId);
  if (clash) {
    const [first, second] = clash.vaults;
    throw new HttpError(409, 'anthropic.vault_key_clash',
      `Vaults '${first}' and '${second}' both hold a credential for '${clash.value}'; a runbook can select only one of them.`);
  }
}

/** The agent's environment-variable credentials stored in the step's vaults (IDs only). */
export async function vaultEnvCredentials(pool: pg.Pool, orgId: string, config: AgentConfig, vaultIds: string[]): Promise<string[]> {
  const ids = (config.credentials ?? []).map(({ credential_id: id }) => id);
  if (!ids.length || !vaultIds.length) return [];
  const { rows } = await pool.query<{ id: string }>(
    `SELECT id FROM credentials WHERE id = ANY($1::text[]) AND org_id = $2 AND storage = 'anthropic_vault'
       AND type = ANY($3::text[]) AND status = 'active' AND deleted_at IS NULL AND anthropic_vault_id = ANY($4::text[])
     ORDER BY id`, [ids, orgId, ENV_TYPES, vaultIds]);
  return rows.map(({ id }) => id);
}

/** A vault MCP server as the agent declares it: every tool its config allows, at its label's policy. */
export interface AgentVaultServer {
  name: string;
  url: string;
  tools: { name: string; permission: 'always_allow' | 'always_ask' }[];
}

/**
 * The agent's vault-server ceiling on a provider: `stepVaults` without the
 * step's filters (no grant reach, destructive flag or connections, no
 * runbook vault selection), so the agent's config hash is one per Runbook
 * agent version and provider. Servers shared with the project, with a pinned
 * snapshot, whose Runbook credential (if any) is an active Anthropic-vault
 * credential of this org on this provider; tools the agent allows and that
 * aren't never-allowed; read-labelled ones `always_allow`, others (write,
 * destructive, unlabelled) `always_ask`. Each session is narrowed to its step's.
 */
export async function agentVaultServers(pool: pg.Pool, orgId: string, projectId: string, config: AgentConfig,
  providerId: string): Promise<AgentVaultServer[]> {
  const wanted = [...new Set((config.mcp ?? []).map(({ server_id: id }) => id))];
  if (!wanted.length) return [];
  const { rows } = await pool.query<{
    id: string; name: string; url: string; sharing: unknown; tool_labels: Record<string, string>; never_allowed: string[];
    tools: { name: string }[]; credential_id: string | null; credential_org: string | null; credential_storage: string | null;
    credential_status: string | null; credential_provider: string | null;
  }>(
    `SELECT m.id, m.name, m.url, m.sharing, m.tool_labels, m.never_allowed, s.tools, m.credential_id,
       c.org_id AS credential_org, c.storage AS credential_storage, c.status AS credential_status,
       c.provider_id AS credential_provider
     FROM mcp_servers m JOIN mcp_tool_snapshots s ON s.server_id = m.id AND s.id = m.pinned_snapshot_id
     LEFT JOIN credentials c ON c.id = m.credential_id
     WHERE m.id = ANY($1::text[]) AND m.storage = 'anthropic_vault' AND m.deleted_at IS NULL`, [wanted]);
  return wanted.flatMap((serverId) => {
    const row = rows.find(({ id }) => id === serverId);
    if (!row || !sharedWith(row.sharing, projectId)) return [];
    if (row.credential_id && (row.credential_org !== orgId || row.credential_storage !== 'anthropic_vault' ||
        row.credential_status !== 'active' || row.credential_provider !== providerId)) return [];
    const tools = row.tools.flatMap((tool) => {
      if (row.never_allowed.includes(tool.name) ||
          !config.mcp?.some((entry) => entry.server_id === row.id && entry.tool === tool.name)) return [];
      const label = Object.hasOwn(row.tool_labels, tool.name) ? row.tool_labels[tool.name] : 'destructive';
      return [{ name: tool.name, permission: label === 'read' ? 'always_allow' as const : 'always_ask' as const }];
    });
    return tools.length ? [{ name: row.name, url: row.url, tools }] : [];
  });
}
