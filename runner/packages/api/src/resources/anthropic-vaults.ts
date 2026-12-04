// Anthropic vault storage in runner-api (design §6.6).
//
// - The step view's `vault_ids` and `mcp_vault_servers`: the vaults a step's
//   session attaches (the runbook's selected vault names, from the grant,
//   resolved to the project's own named vaults and the linked vaults shared
//   with it, on the step's provider) and the MCP servers it reaches through
//   Anthropic's MCP proxy, with each tool's permission policy from Runbook's
//   labels and the grant's write check (the MCP gateway's rules).
// - `/anthropic/vaults` routes: list, create, link, rename/reshare, archive or
//   unlink, relayed to the vault process (which holds the provider's key) with
//   the administrator's assertion; and the key-clash check for a runbook's
//   selection (`GET /anthropic/vaults/conflicts`).
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import type { GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import { HttpError } from '@runbook/runner-shared/http';
import { authorize } from '../authorize.ts';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import { createProposal } from './proposals.ts';
import type { PublicRequest } from '../server.ts';
import { sharedWith, type AgentConfig } from './agents.ts';

/** Managed Agents tool permission policies. */
export type VaultToolPermission = 'always_allow' | 'always_ask';

/** An MCP server a step reaches through Anthropic's MCP proxy (credentials from the session's vaults). */
export interface VaultMcpServer {
  name: string;
  url: string;
  /** The tools this step may call: read-labelled ones run unasked; write and destructive ones ask. */
  tools: { name: string; permission: VaultToolPermission }[];
  /** Whether the coordinator allows an `always_ask` call (the step may write): the MCP gateway's check. */
  write_allowed: boolean;
}

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const VAULT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const DEFAULT_VAULT = 'default';

/** An MCP server URL as Anthropic matches it: lower-case scheme and host, no default port, no trailing slash. */
export function vaultUrlKey(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  try {
    const url = new URL(value);
    return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}`;
  } catch {
    return null;
  }
}

/** The vaults and vault MCP servers of a step (`POST /internal/anthropic/step`). */
export async function stepVaults(pool: pg.Pool, orgId: string,
  claims: Pick<GrantClaims, 'project_id' | 'agent_id' | 'reach' | 'destructive' | 'connections' | 'anthropic_vaults'>,
  config: AgentConfig, providerId: string): Promise<{ vault_ids: string[]; mcp_vault_servers: VaultMcpServer[] }> {
  // The runbook's selected vaults (the grant carries them; the project's `default` when it names none).
  const names = claims.anthropic_vaults?.length ? [...new Set(claims.anthropic_vaults)] : [DEFAULT_VAULT];
  const resolved = await resolveVaults(pool, providerId, claims.project_id, names);
  const missing = names.filter((name) => name !== DEFAULT_VAULT && !resolved.some((vault) => vault.name === name));
  if (missing.length) {
    throw new HttpError(409, 'anthropic.vault_unavailable', `the runbook's vaults ${missing.join(', ')} are not available to this project`);
  }
  const owned = resolved.filter(({ kind }) => kind === 'owned');
  const linked = resolved.filter(({ kind }) => kind === 'linked');
  const ownedIds = owned.map(({ id }) => id);
  const linkedUrls = new Set(linked.flatMap(({ credentials }) => Array.isArray(credentials)
    ? credentials.map((credential) => vaultUrlKey(credential?.mcp_server_url)).filter((url): url is string => url !== null) : []));

  const wanted = [...new Set((config.mcp ?? []).map(({ server_id }) => server_id))];
  const { rows } = wanted.length ? await pool.query<{
    id: string; name: string; url: string; sharing: unknown; tool_labels: Record<string, Label>; never_allowed: string[];
    tools: { name: string }[]; credential_id: string | null; credential_org: string | null; credential_storage: string | null;
    credential_status: string | null; credential_label: Label | null; credential_provider: string | null;
    credential_vault: string | null;
  }>(
    `SELECT m.id, m.name, m.url, m.sharing, m.tool_labels, m.never_allowed, s.tools, m.credential_id,
       c.org_id AS credential_org, c.storage AS credential_storage, c.status AS credential_status, c.label AS credential_label,
       c.provider_id AS credential_provider, c.anthropic_vault_id AS credential_vault
     FROM mcp_servers m JOIN mcp_tool_snapshots s ON s.server_id = m.id AND s.id = m.pinned_snapshot_id
     LEFT JOIN credentials c ON c.id = m.credential_id
     WHERE m.id = ANY($1::text[]) AND m.storage = 'anthropic_vault' AND m.deleted_at IS NULL`, [wanted]) : { rows: [] };

  const read = claims.reach === 'read';
  const servers = wanted.flatMap((serverId) => {
    const row = rows.find(({ id }) => id === serverId);
    if (!row || !sharedWith(row.sharing, claims.project_id)) return [];
    if (row.credential_id) {
      // The server's credential: in one of this step's owned vaults, and allowed for the step as the gateway allows
      // a credential (connections, read reach, destructive label).
      const label = row.credential_label;
      if (row.credential_org !== orgId || row.credential_storage !== 'anthropic_vault' || row.credential_status !== 'active' ||
          row.credential_provider !== providerId || !row.credential_vault || !ownedIds.includes(row.credential_vault) ||
          (claims.connections !== null && !claims.connections.includes(row.credential_id)) ||
          (read && label !== 'read') || (!claims.destructive && label !== 'read' && label !== 'write')) return [];
    } else {
      // No Runbook credential: one of the selected linked vaults must hold one for the server's URL.
      const url = vaultUrlKey(row.url);
      if (!url || !linkedUrls.has(url)) return [];
    }
    const tools = row.tools.flatMap((tool) => {
      const label = Object.hasOwn(row.tool_labels, tool.name) ? row.tool_labels[tool.name] : 'destructive';
      if ((read && label !== 'read') || (!claims.destructive && label !== 'read' && label !== 'write') ||
          row.never_allowed.includes(tool.name) ||
          !config.mcp?.some((entry) => entry.server_id === row.id && entry.tool === tool.name)) return [];
      return [{ name: tool.name, permission: label === 'read' ? 'always_allow' as const : 'always_ask' as const }];
    });
    return tools.length ? [{ name: row.name, url: row.url, tools, write_allowed: !read }] : [];
  });
  return { vault_ids: resolved.map(({ id }) => id), mcp_vault_servers: servers };
}

interface ResolvedVault { id: string; name: string; kind: 'owned' | 'linked'; credentials: { mcp_server_url?: unknown; secret_name?: unknown; type?: unknown }[] }

/**
 * Vault names resolved for a project on a provider: its own named vaults and the
 * linked vaults an org owner shared with it. Ordered as the names are.
 */
export async function resolveVaults(db: pg.Pool | pg.PoolClient, providerId: string | null, projectId: string, names: string[]):
  Promise<(ResolvedVault & { provider_id: string })[]> {
  const { rows } = await db.query<ResolvedVault & { provider_id: string }>(
    `SELECT id, name, kind, credentials, provider_id FROM anthropic_vaults
     WHERE name = ANY($3::text[]) AND archived_at_ms IS NULL AND ($1::text IS NULL OR provider_id = $1)
       AND ((kind = 'owned' AND project_id = $2) OR (kind = 'linked' AND projects ? $2))
     ORDER BY array_position($3::text[], name), kind DESC, id`, [providerId, projectId, names]);
  return rows;
}

/** A credential's key in a vault (its MCP server URL or secret name), from runner-api's rows. */
function rowKey(type: string, config: unknown, secretName: string | null): { type: string; value: string } | null {
  if (type === 'mcp-bearer' || type === 'mcp-oauth') {
    const url = vaultUrlKey((config as { url?: unknown } | null)?.url);
    return url ? { type: 'mcp_server_url', value: url } : null;
  }
  return secretName ? { type: 'secret_name', value: secretName } : null;
}

/**
 * Design §6.6: two credentials with the same key can't both be in the vaults a
 * runbook selects. For the core's publish check: the keys shared by two or
 * more of the named vaults (per provider), and the names the project lacks.
 */
export async function vaultConflicts(pool: pg.Pool, projectId: string, names: string[]) {
  const resolved = await resolveVaults(pool, null, projectId, names);
  const { rows } = await pool.query<{ anthropic_vault_id: string; type: string; config: unknown; anthropic_secret_name: string | null }>(
    `SELECT anthropic_vault_id, type, config, anthropic_secret_name FROM credentials
     WHERE anthropic_vault_id = ANY($1::text[]) AND status <> 'revoked' AND deleted_at IS NULL`, [resolved.map(({ id }) => id)]);
  const keys = new Map<string, { provider_id: string; type: string; value: string; vaults: Set<string> }>();
  const add = (vault: { name: string; provider_id: string }, key: { type: string; value: string } | null) => {
    if (!key) return;
    const id = `${vault.provider_id}|${key.type}|${key.value}`;
    const entry = keys.get(id) ?? { provider_id: vault.provider_id, ...key, vaults: new Set<string>() };
    entry.vaults.add(vault.name);
    keys.set(id, entry);
  };
  for (const vault of resolved) {
    if (vault.kind === 'owned') {
      for (const row of rows.filter(({ anthropic_vault_id }) => anthropic_vault_id === vault.id)) {
        add(vault, rowKey(row.type, row.config, row.anthropic_secret_name));
      }
    } else {
      for (const credential of Array.isArray(vault.credentials) ? vault.credentials : []) {
        const url = vaultUrlKey(credential?.mcp_server_url);
        add(vault, url ? { type: 'mcp_server_url', value: url }
          : typeof credential?.secret_name === 'string' ? { type: 'secret_name', value: credential.secret_name } : null);
      }
    }
  }
  return {
    conflicts: [...keys.values()].filter(({ vaults }) => vaults.size > 1)
      .map(({ vaults, ...key }) => ({ ...key, vaults: [...vaults].sort() })),
    unknown: names.filter((name) => name !== DEFAULT_VAULT && !resolved.some((vault) => vault.name === name)),
  };
}

/**
 * A native agent can't use an MCP server or credential stored in an Anthropic
 * vault: only Anthropic's MCP proxy and egress can reach the secret.
 */
export async function checkAnthropicVaultItems(db: pg.Pool | pg.PoolClient, groupId: string, config: AgentConfig): Promise<void> {
  const { rows: [group] } = await db.query<{ kind: string }>('SELECT kind FROM groups WHERE group_id = $1', [groupId]);
  if (group?.kind === 'anthropic') return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM mcp_servers WHERE id = ANY($1::text[]) AND storage = 'anthropic_vault'
     UNION ALL SELECT 1 FROM credentials WHERE id = ANY($2::text[]) AND storage = 'anthropic_vault' LIMIT 1`,
    [(config.mcp ?? []).map(({ server_id }) => server_id), (config.credentials ?? []).map(({ credential_id }) => credential_id)]);
  if (rowCount) {
    throw new HttpError(422, 'agent.anthropic_vault_native',
      'MCP servers and credentials stored in an Anthropic vault work only for agents on the Anthropic runner');
  }
}

/** The public routes: vault listing, link and unlink (through the vault process), and an agent's linked vaults. */
export function anthropicVaultResources(pool: pg.Pool, dependencies: Config, sync: () => Promise<void> = async () => {}) {
  async function vault<T>(path: string, method: 'GET' | 'POST', assertion?: NonNullable<PublicRequest['assertion']>): Promise<T> {
    const response = await fetchWithTrace(`${dependencies.urls.vault}${path}`, {
      method,
      headers: { authorization: `Bearer ${dependencies.outboundTokens.vault}`, 'content-type': 'application/json',
        ...(assertion && { 'runbook-assertion': assertion.token }) },
      ...(assertion && method === 'POST' && { body: new Uint8Array(assertion.rawBody) }),
      redirect: 'error', signal: AbortSignal.timeout(27_000),
    });
    if (!response.ok) {
      const failure = await response.json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
      const code = failure?.error?.code;
      if (typeof code === 'string' && /^(anthropic|credential|assertion|auth|provider)\.[a-z_]+$/.test(code) &&
          [400, 401, 403, 404, 409, 422, 502, 503].includes(response.status)) {
        throw new HttpError(response.status, code, typeof failure?.error?.message === 'string'
          ? failure.error.message.slice(0, 200) : 'Anthropic vault operation refused');
      }
      throw new HttpError(502, 'anthropic.vault_unavailable', 'Anthropic vault operation refused');
    }
    return response.status === 204 ? undefined as T : await response.json() as T;
  }

  function requireOrgAdmin(request: PublicRequest) {
    const { claims } = request;
    if (claims.principal !== 'human' || (claims.org_role !== 'admin' && claims.org_role !== 'owner')) {
      throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
    }
  }

  async function vaults(request: PublicRequest, url: URL, segments: string[]) {
    const { method, assertion, claims } = request;
    if (method === 'GET' && segments.length === 6 && segments[5] === 'conflicts') {
      // Read by anyone who may read the project: keys and names only.
      const projectId = url.searchParams.get('project_id') ?? '';
      const names = (url.searchParams.get('names') ?? DEFAULT_VAULT).split(',').filter(Boolean);
      if (!ID.test(projectId) || !names.length || names.length > 32 || names.some((name) => !VAULT_NAME.test(name))) {
        throw new HttpError(400, 'anthropic.invalid', 'project_id and names (comma-separated vault names) are required');
      }
      if (authorize(claims, 'read', { kind: 'agent', projectId }) !== 'allow' &&
          claims.org_role !== 'owner' && claims.org_role !== 'admin') throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
      return { body: await vaultConflicts(pool, projectId, names) };
    }
    if (method === 'GET' && segments.length === 5) {
      const provider = url.searchParams.get('provider_id');
      if (!provider || !ID.test(provider)) throw new HttpError(400, 'anthropic.invalid', 'provider_id is required');
      const projectId = url.searchParams.get('project_id');
      if (projectId !== null) {
        if (!ID.test(projectId)) throw new HttpError(400, 'anthropic.invalid', 'invalid project_id');
        if (authorize(claims, 'operate', { kind: 'agent', projectId }) !== 'allow' || claims.principal !== 'human') {
          throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
        }
        // Credential setup only needs the project's writable vaults.
        const { rows } = await pool.query(
          `SELECT v.id, v.name, v.kind, v.project_id, v.credential_count FROM anthropic_vaults v JOIN providers p ON v.provider_id = p.id
            WHERE v.provider_id = $1 AND v.project_id = $2 AND v.kind = 'owned' AND v.archived_at_ms IS NULL
            AND (p.sharing->>'projects' = 'all' OR p.sharing->'projects' ? $2) ORDER BY v.name`, [provider, projectId]);
        return { body: { items: rows } };
      }
      requireOrgAdmin(request);
      return { body: await vault(`/internal/anthropic/vaults?provider_id=${encodeURIComponent(provider)}`, 'GET') };
    }
    requireOrgAdmin(request);
    if (!assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
    // Each change re-syncs the agent directory: Anthropic agents' ceilings carry their project's vaults and keys.
    if (method === 'POST' && segments.length === 5) {
      const created = await vault('/internal/anthropic/vaults', 'POST', assertion);
      await sync();
      return { status: 201, body: created };
    }
    if (method === 'POST' && segments[5] === 'link' && segments.length === 6) {
      const linked = await vault('/internal/anthropic/vaults/link', 'POST', assertion);
      await sync();
      return { body: linked };
    }
    const id = segments[5] ?? '';
    if ((method === 'PATCH' || method === 'DELETE') && segments.length === 6 && ID.test(id)) {
      await vault(`/internal/anthropic/vaults/${id}/${method === 'PATCH' ? 'update' : 'remove'}`, 'POST', assertion);
      await sync();
      return { status: 204 };
    }
    throw new HttpError(404, 'route.not_found', 'no such route');
  }

  async function propose(request: PublicRequest, segments: string[]) {
    const { claims, method } = request;
    if (authorize(claims, 'widen', { kind: 'org' }) === 'deny') throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
    const operation = method === 'POST' && segments[5] === 'link' ? 'link' : undefined;
    const id = method === 'POST' ? null : segments[5] ?? '';
    if (operation && claims.org_role !== 'owner') throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
    if (id !== null) {
      const { rows: [current] } = await pool.query<{ kind: string }>(
        'SELECT kind FROM anthropic_vaults WHERE id = $1 AND archived_at_ms IS NULL', [id]);
      if (!current) throw new HttpError(404, 'anthropic.vault_not_found', 'no such vault');
      if (current.kind === 'linked' && claims.org_role !== 'owner') throw new HttpError(403, 'auth.denied', 'runner resource unavailable');
    }
    const change = method === 'DELETE' ? {} : request.body as Record<string, unknown>;
    const fields = method === 'PATCH' ? ['name', 'projects']
      : operation ? ['name', 'provider_id', 'vault_id', 'projects'] : ['name', 'provider_id', 'project_id'];
    if (!change || typeof change !== 'object' || Array.isArray(change) ||
        Object.keys(change).some((key) => !fields.includes(key)) || findSecretShapedValues(change).length) {
      throw new HttpError(422, 'anthropic.invalid', 'invalid vault change');
    }
    return { status: 202, body: await createProposal(pool, claims, {
      kind: 'catalog.change', targetType: 'anthropic-vaults', targetId: id,
      diff: { resource: 'anthropic-vaults', method, operation, change },
    }) };
  }

  async function apply(request: PublicRequest, proposalId: string) {
    requireOrgAdmin(request);
    if (!request.assertion) throw new HttpError(401, 'assertion.invalid', 'invalid runner assertion');
    await vault(`/internal/anthropic/vault-proposals/${proposalId}/apply`, 'POST', request.assertion);
  }

  return { vaults, propose, apply };
}
