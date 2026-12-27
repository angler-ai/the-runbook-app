import { usedBy } from './used-by.ts';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import { oauthUrl } from '@runbook/runner-shared/oauth-binding';
import { groupActivity } from './activity.ts';
import { createHash, randomUUID } from 'node:crypto';
import type { WriteReview } from './agent-routes.ts';
import type pg from 'pg';
import { canonicalJson } from '@runbook/runner-shared/binding';
import type { Config } from '@runbook/runner-shared/config';
import { LABELS, type UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { CREDENTIAL_TYPES } from '@runbook/runner-shared/credential-types';
import { withTransaction } from '@runbook/runner-shared/db';
import { validFunctionLimits } from '@runbook/runner-shared/contracts/function';
import { HttpError } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import { ATTACHED_VERTEX_PREFIX, isVertexEndpoint, vertexBinding, type VertexBinding } from '@runbook/runner-shared/vertex-binding';
import { authorize } from '../authorize.ts';
import type { PublicRequest } from '../server.ts';
import { createProposal } from './proposals.ts';
import { budgetThreshold, SHARED_WITH_NO_PROJECT } from './environments.ts';
import { sharedWith, validateEgress } from './agents.ts';
import { pinnedTools, toolDrift, toolSummaries } from './catalog-tools.ts';
import { vaultUrlKey } from './anthropic-vaults.ts';

const catalogs = {
  groups: { table: 'groups', id: 'group_id', fields: ['name', 'projects', 'concurrency', 'cost_per_day_usd', 'cost_per_month_usd', 'alert_threshold_percent', 'sandbox', 'compute_rate', 'function_limits'] },
  providers: { table: 'providers', id: 'id', fields: ['name', 'type', 'auth', 'credential_id', 'endpoint', 'region', 'project_id', 'workspace_id', 'confirm_binding', 'models', 'sharing'] },
  profiles: { table: 'profiles', id: 'id', fields: ['name', 'provider_id', 'model', 'options', 'sharing'] },
  'mcp-servers': { table: 'mcp_servers', id: 'id', fields: ['name', 'url', 'transport', 'credential_id', 'tool_labels', 'never_allowed', 'sharing', 'storage'] },
  policy: { table: 'policy', id: 'id', fields: ['org_concurrency', 'org_cost_per_day_usd', 'org_cost_per_month_usd', 'agent_concurrency',
    'agent_max_cost_usd', 'default_egress', 'credential_max_age_days', 'time_zone', 'project_limits', 'run_max_cost_usd', 'alert_threshold_percent',
    'anthropic_web_tools', 'anthropic_cloud_unrestricted_network', 'function_limits'] },
} as const;

const jsonColumns = new Set(['projects', 'function_limits', 'sandbox', 'compute_rate', 'models', 'sharing', 'options', 'tool_labels', 'never_allowed',
  'default_egress', 'project_limits']);
const mcpPresets = [
  { name: 'linear-readonly', url: 'https://mcp.linear.app/mcp/readonly', transport: 'streamable-http',
    credential: { type: 'mcp-bearer', config: { url: 'https://mcp.linear.app/mcp/readonly' } } },
  { name: 'github-readonly', url: 'https://api.githubcopilot.com/mcp/readonly', transport: 'streamable-http',
    credential: { type: 'mcp-bearer', config: { url: 'https://api.githubcopilot.com/mcp/readonly' } } },
];

type Catalog = keyof typeof catalogs;
type Row = Record<string, unknown>;
type McpSource = { url: string; transport: 'streamable-http' | 'sse'; credential_id?: string };

export function isCatalog(value: string | undefined): value is Catalog {
  return !!value && Object.hasOwn(catalogs, value);
}

export function catalogPresets(resource: 'credentials' | 'mcp-servers', claims: UserAssertionClaims) {
  if (authorize(claims, 'read', { kind: 'org' }) !== 'allow') denied();
  return { body: { items: resource === 'credentials' ? Object.values(CREDENTIAL_TYPES) : mcpPresets } };
}

function invalid(): never { throw new HttpError(422, 'catalog.invalid', 'invalid runner catalog configuration'); }
function anthropicVaultCredential(): never {
  throw new HttpError(422, 'catalog.anthropic_vault_credential',
    'an MCP server stored in an Anthropic vault needs a credential stored there for its URL (a Runbook server, a Runbook credential)');
}
function denied(): never { throw new HttpError(403, 'auth.denied', 'runner resource unavailable'); }
function absent(): never { throw new HttpError(404, 'catalog.not_found', 'runner catalog entry unavailable'); }

function record(value: unknown): Row {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  return value as Row;
}
function identifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_.:-]{1,128}$/.test(value);
}
function name(value: unknown): boolean {
  return typeof value === 'string' && value.length <= 128 && value.trim().length > 0;
}
function identifiers(value: unknown): boolean {
  return Array.isArray(value) && value.length <= 1000 && value.every(identifier);
}
function cost(value: unknown): boolean {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value < 100_000_000;
}
function count(value: unknown): boolean {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
}
function url(value: unknown, http = false): string {
  if (typeof value !== 'string' || value.length > 2048) invalid();
  try {
    const parsed = new URL(value);
    if (parsed.username || parsed.password || parsed.search || parsed.hash ||
        (parsed.protocol !== 'https:' && !(http && parsed.protocol === 'http:'))) invalid();
    return parsed.origin + parsed.pathname.replace(/\/+$/, '');
  } catch {
    return invalid();
  }
}
function sharing(value: unknown): void {
  const share = record(value);
  if (Object.keys(share).some((key) => key !== 'projects') ||
      (share.projects !== 'none' && share.projects !== 'all' && !identifiers(share.projects))) invalid();
}

function mcpSource(row: Row): McpSource {
  if (typeof row.url !== 'string' || (row.transport !== 'streamable-http' && row.transport !== 'sse')) invalid();
  return { url: row.url, transport: row.transport, ...(identifier(row.credential_id) && { credential_id: row.credential_id }) };
}
function hash(value: unknown): Buffer {
  return createHash('sha256').update(canonicalJson(value)).digest();
}

function validateToolAccess(change: Row) {
  if ('tool_labels' in change && Object.entries(record(change.tool_labels))
    .some(([tool, label]) => !name(tool) || !LABELS.some((candidate) => candidate === label))) invalid();
  if ('never_allowed' in change && (!Array.isArray(change.never_allowed) || !change.never_allowed.every(name))) invalid();
}

function attachedAuditBinding(row?: Row) {
  const binding = row?.auth === 'attached' && vertexBinding(row.type, row.project_id, row.region);
  return binding && row?.attached_binding_id ? {
    id: row.attached_binding_id, project_id: binding.project_id, region: binding.region, publisher: binding.publisher,
  } : null;
}

async function validateVertexTarget(config: Config, binding: VertexBinding) {
  const unavailable = () => new HttpError(502, 'catalog.vault_unavailable', 'vault Vertex validation unavailable');
  if (!config.urls.vault || !config.outboundTokens.vault) throw unavailable();
  let response: Response;
  try {
    response = await fetchWithTrace(config.urls.vault + '/internal/vertex/validate', {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(5000),
      headers: { authorization: `Bearer ${config.outboundTokens.vault}`, 'content-type': 'application/json' },
      body: JSON.stringify({ type: binding.provider, project_id: binding.project_id, region: binding.region }),
    });
    await response.body?.cancel();
  } catch {
    throw unavailable();
  }
  if (response.status === 403) {
    throw new HttpError(422, 'catalog.attached_identity_disabled', 'the vault does not allow attached Vertex for this project and location');
  }
  if (response.status !== 204) throw unavailable();
}

const WORKSPACE_ID = /^wrkspc_[A-Za-z0-9]+$/;
const GCP_PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
/** Managed Agents runs Claude models only. */
const CLAUDE_MODEL = /^claude-[a-z0-9-]+$/;

/**
 * The default Anthropic workspace is never used (owner's rule, 2026-12-03): an
 * Anthropic provider names its `wrkspc_…` workspace. Missing, blank or
 * `default` (the Console's name for the Default Workspace) is refused. The
 * Default Workspace's own `wrkspc_…` ID can't be told apart without an
 * organization admin key; the coordinator confirms before each session that
 * a Claude API key belongs to the named workspace.
 */
function anthropicWorkspace(row: Row): void {
  const value = row.workspace_id;
  if (typeof value !== 'string' || value.trim() === '' || value.trim().toLowerCase() === 'default') {
    throw new HttpError(422, 'provider.anthropic_default_workspace',
      'an Anthropic provider must name its workspace (wrkspc_…); the default workspace is never used');
  }
  if (!WORKSPACE_ID.test(value)) invalid();
}

/**
 * The Anthropic Runner's providers (design §5.3, §6.4): `anthropic-api` (the
 * Claude API with an `api-key` credential, optionally another endpoint) and
 * `anthropic-google-cloud` (Claude on Google Cloud through the attached
 * identity: project, location `global`); both in a named `wrkspc_…` workspace.
 */
async function validateAnthropicProvider(client: pg.PoolClient, change: Row, row: Row, orgId: string, preview=false) {
  delete change.confirm_binding;
  anthropicWorkspace(row);
  // A Vertex destination binding doesn't carry over to another provider type.
  if (row.attached_binding_id != null) change.attached_binding_id = null;
  if (!Array.isArray(row.models) || row.models.length === 0) invalid();
  const models = row.models.map(record);
  if (new Set(models.map((model) => model.id)).size !== models.length ||
      models.some((model) => typeof model.id !== 'string' || !CLAUDE_MODEL.test(model.id) ||
        !cost(model.input_usd_per_million) || !cost(model.output_usd_per_million) ||
        ('cached_usd_per_million' in model && !cost(model.cached_usd_per_million)) ||
        ('cache_write_usd_per_million' in model && !cost(model.cache_write_usd_per_million)) ||
        Object.keys(model).some((key) => !['id', 'input_usd_per_million', 'output_usd_per_million', 'cached_usd_per_million',
          'cache_write_usd_per_million'].includes(key)))) invalid();
  if (row.type === 'anthropic-api') {
    if (row.auth !== 'stored' || !identifier(row.credential_id) || row.project_id != null || row.region != null) invalid();
    if ('endpoint' in change) change.endpoint = change.endpoint == null ? null : url(change.endpoint);
    const { rows: [key] } = await client.query<{ unshared: boolean; environment_key: boolean }>(
      `SELECT ${SHARED_WITH_NO_PROJECT} AS unshared, EXISTS (SELECT 1 FROM environment_versions ek
         WHERE ek.config->>'environment_key_credential_id' = c.id) AS environment_key
       FROM credentials c WHERE c.id = $1 AND c.org_id = $2 AND c.type = 'api-key' AND c.status <> 'revoked'`,
      [row.credential_id, orgId]);
    if (!key || key.environment_key) invalid();
    // Only the Anthropic coordinator reads the key (the vault's provider-key route): shared with a project, an
    // agent there could use it as a proxy or MCP credential.
    if (!key.unshared) {
      throw new HttpError(422, 'catalog.provider_key_shared', 'a Claude API key must be shared with no project');
    }
    // The Claude API key is a model-delivery credential (design §5.3). The vault
    // releases it only as this provider's key, in an Anthropic group, to the coordinator.
    if (!preview) await client.query(
      `UPDATE credentials SET delivery = delivery || '["model"]'::jsonb, updated_at = now()
       WHERE id = $1 AND NOT delivery ? 'model'`, [row.credential_id]);
    return;
  }
  if (row.auth !== 'attached' || row.credential_id != null || row.endpoint != null || row.region !== 'global' ||
      typeof row.project_id !== 'string' || !GCP_PROJECT_ID.test(row.project_id)) invalid();
}

/** The provider fields that say which Anthropic workspace (and so which vaults) its calls reach. */
const VAULT_BOUND_FIELDS = ['type', 'workspace_id', 'endpoint', 'project_id'] as const;

/** An `anthropic-api` provider with no endpoint calls the Claude API here (the coordinator's and vault's default). */
const CLAUDE_API = 'https://api.anthropic.com';

function sameEndpoint(before: unknown, after: unknown): boolean {
  const normal = (value: unknown) => {
    if (value == null || value === '') return CLAUDE_API;
    if (typeof value !== 'string') return value;
    try {
      return url(value);
    } catch {
      return value;
    }
  };
  return normal(before) === normal(after);
}

/**
 * Design §6.6: a provider's vault credentials are archived and swept through
 * it. While it has a vault Runbook knows (not archived), a vault credential not
 * revoked, or a write that may have landed (`pending`), the fields that pick
 * its Anthropic workspace are fixed and it can't be deleted: elsewhere, the
 * vaults would answer 404 and a revoke would report live secrets gone. Its key
 * may still rotate within the workspace.
 */
async function assertProviderVaultsReleased(client: pg.PoolClient, current: Row, change?: Row): Promise<void> {
  if (change && !VAULT_BOUND_FIELDS.some((key) => key in change &&
      (key === 'endpoint' ? !sameEndpoint(current[key], change[key]) : (change[key] ?? null) !== (current[key] ?? null)))) return;
  const { rows: [held] } = await client.query<{ held: boolean }>(
    `SELECT EXISTS (SELECT 1 FROM anthropic_vaults WHERE provider_id = $1 AND archived_at_ms IS NULL)
       OR EXISTS (SELECT 1 FROM credentials WHERE provider_id = $1 AND storage = 'anthropic_vault' AND status <> 'revoked'
         AND deleted_at IS NULL)
       OR EXISTS (SELECT 1 FROM anthropic_credential_writes w JOIN credentials c ON c.id = w.credential_id
         WHERE c.provider_id = $1 AND w.state = 'pending') AS held`, [current.id]);
  if (held?.held) {
    throw new HttpError(409, 'provider.anthropic_vault_in_use',
      'the provider has Anthropic vaults or vault credentials: its type, workspace, endpoint and project stay as they are, ' +
      'and it stays, until its vault credentials are revoked and its vaults archived or unlinked');
  }
}

async function validate(client: pg.PoolClient, catalog: Catalog, change: Row, current: Row, orgId: string, config: Config, review?:WriteReview, human = false) {
  const row = { ...current, ...change };
  if (catalog !== 'policy' && !name(row.name)) invalid();
  if ('sharing' in change) sharing(change.sharing);
  for (const [key, value] of Object.entries(change)) {
    if (['concurrency', 'org_concurrency', 'agent_concurrency', 'credential_max_age_days'].includes(key) &&
        !count(value) && !(value === null && (['concurrency', 'org_concurrency', 'credential_max_age_days'].includes(key)))) invalid();
    if (key === 'alert_threshold_percent' && value !== null && !budgetThreshold(value)) invalid();
    if (key.endsWith('_usd') && !cost(value) &&
        !(value === null && key !== 'agent_max_cost_usd')) invalid();
    if (key === 'function_limits' && !validFunctionLimits(value)) invalid();
  }
  if (catalog === 'groups') {
    if ('projects' in change && !identifiers(change.projects)) invalid();
    for (const key of ['sandbox', 'compute_rate']) if (key in change) record(change[key]);
  } else if (catalog === 'policy') {
    for (const key of ['anthropic_web_tools', 'anthropic_cloud_unrestricted_network']) {
      if (key in change && typeof change[key] !== 'boolean') invalid();
    }
    if ('default_egress' in change) change.default_egress = validateEgress(change.default_egress as Parameters<typeof validateEgress>[0]);
    if ('time_zone' in change) {
      if (typeof change.time_zone !== 'string') invalid();
      try { new Intl.DateTimeFormat('en', { timeZone: change.time_zone }); } catch { invalid(); }
    }
    if ('project_limits' in change) {
      for (const [project, limits] of Object.entries(record(change.project_limits))) {
        if (!identifier(project)) invalid();
        for (const [key, value] of Object.entries(record(limits))) {
          if (key === 'concurrency' ? value !== null && !count(value)
            : key === 'alert_threshold_percent' ? value !== null && !budgetThreshold(value)
              : !['cost_per_day_usd', 'cost_per_month_usd'].includes(key) || (value !== null && !cost(value))) invalid();
        }
      }
    }
  } else if (catalog === 'providers') {
    if (row.type === 'anthropic-api' || row.type === 'anthropic-google-cloud') {
      await validateAnthropicProvider(client, change, row, orgId, !!review && review.stage!=='apply');
      return;
    }
    if (row.workspace_id != null) invalid();
    if (row.type === 'bedrock') {
      throw new HttpError(422, 'catalog.attached_identity_disabled', 'attached model identity is unavailable until the vault supports it');
    }
    if (!Array.isArray(row.models) || row.models.length === 0) invalid();
    const attached = row.auth === 'attached';
    const binding = attached ? vertexBinding(row.type, row.project_id, row.region) : undefined;
    const confirmation = change.confirm_binding;
    delete change.confirm_binding;
    if (attached) {
      if (!binding || row.credential_id != null ||
          ('endpoint' in change && change.endpoint !== binding.endpoint)) invalid();
      const rebound = current.auth !== 'attached' || current.endpoint !== binding.endpoint || !current.attached_binding_id;
      if (current.id && rebound && confirmation !== binding.endpoint) {
        throw new HttpError(409, 'catalog.binding_confirmation_required', 'confirm the new Vertex endpoint before saving');
      }
      if (rebound) {
        change.attached_binding_id = ATTACHED_VERTEX_PREFIX + (review?.id ?? randomUUID());
        change.endpoint = binding.endpoint;
      }
    } else {
      if (!['anthropic', 'openai-compatible', 'vertex-gemini'].includes(String(row.type)) || row.auth !== 'stored' ||
          !identifier(row.credential_id) || ('project_id' in change && change.project_id != null) ||
          (row.region != null && !identifier(row.region))) invalid();
      if (current.auth === 'attached') {
        change.attached_binding_id = null;
        change.project_id = null;
      }
    }
    const models = row.models.map(record);
    if (new Set(models.map((model) => model.id)).size !== models.length ||
        models.some((model) => (model.cache_write_usd_per_million !== undefined && !cost(model.cache_write_usd_per_million)) || !name(model.id) || !cost(model.input_usd_per_million) || !cost(model.output_usd_per_million) ||
          ('cached_usd_per_million' in model && !cost(model.cached_usd_per_million)) ||
          Object.keys(model).some((key) => !['id', 'input_usd_per_million', 'output_usd_per_million', 'cached_usd_per_million', 'cache_write_usd_per_million'].includes(key)))) invalid();
    if (binding) {
      const modelId = binding.provider === 'vertex' ? /^claude-[\w-]+(?:@\d{8})?$/ : /^gemini-[\w-]+$/;
      if (models.some(({ id }) => typeof id !== 'string' || !modelId.test(id))) invalid();
      if (human && (!review || review.stage === 'resolve')) await validateVertexTarget(config, binding);
      return;
    }
    const endpoint = url(row.endpoint, row.type === 'openai-compatible' && process.env.RUNNER_ALLOW_HTTP_MODEL_ENDPOINTS === 'true');
    if ('endpoint' in change) change.endpoint = endpoint;
    const found = await client.query(
      `SELECT id FROM credentials WHERE id = $1 AND org_id = $2 AND type = 'model-provider' AND status <> 'revoked'
       AND binding->>'provider' = $3 AND binding->>'endpoint' = $4`, [row.credential_id, orgId, row.type, endpoint],
    );
    if (!found.rowCount) invalid();
  } else if (catalog === 'profiles') {
    if (!identifier(row.provider_id) || !name(row.model)) invalid();
    if ('options' in change) {
      const options = record(change.options);
      if ('effort' in options && options.effort !== 'low' && options.effort !== 'medium' && options.effort !== 'high') invalid();
      if ('max_response_bytes' in options && (!count(options.max_response_bytes) || options.max_response_bytes === 0)) invalid();
      if ('max_output_tokens' in options && (!count(options.max_output_tokens) || options.max_output_tokens === 0)) invalid();
    }
    const found = await client.query(
      `SELECT 1 FROM providers WHERE id = $1 AND models @> jsonb_build_array(jsonb_build_object('id', $2::text))`,
      [row.provider_id, row.model],
    );
    if (!found.rowCount) invalid();
  } else {
    let endpoint: string;
    const storage = row.storage ?? 'runbook';
    if (storage !== 'runbook' && storage !== 'anthropic_vault') invalid();
    if (row.credential_id == null) {
      endpoint = url(row.url);
      // Design §6.6: without a Runbook credential, an Anthropic vault server needs a linked vault holding one for its URL.
      if (storage === 'anthropic_vault') {
        const { rows: vaults } = await client.query<{ credentials: { mcp_server_url?: unknown }[] }>(
          `SELECT credentials FROM anthropic_vaults WHERE kind = 'linked' AND archived_at_ms IS NULL`);
        const key = vaultUrlKey(endpoint);
        if (!vaults.some(({ credentials }) => Array.isArray(credentials) &&
            credentials.some((credential) => vaultUrlKey(credential?.mcp_server_url) === key))) anthropicVaultCredential();
      }
    } else {
      if (!identifier(row.credential_id)) invalid();
      const { rows: [credential] } = await client.query<{ type: string; bound_url: string; storage: string }>(
        `SELECT type, binding->>'url' AS bound_url, storage FROM credentials WHERE id = $1 AND org_id = $2
          AND (type IN ('mcp-bearer', 'mcp-oauth') OR (type = 'google-identity' AND delivery ? 'mcp')) AND status <> 'revoked'`, [row.credential_id, orgId],
      );
      if (!credential) invalid();
      // A server and its credential are stored in the same place: Runbook's vault, or an Anthropic vault.
      if (credential.storage !== storage) anthropicVaultCredential();
      try {
        endpoint = credential.type === 'mcp-oauth' ? oauthUrl(row.url, 'MCP URL') : url(row.url);
      } catch {
        invalid();
      }
      if (credential.bound_url !== endpoint || (credential.type === 'google-identity' && row.transport !== 'streamable-http')) invalid();
    }
    if ('url' in change) change.url = endpoint;
    if (row.transport !== 'streamable-http' && row.transport !== 'sse') invalid();
    validateToolAccess(change);
  }
}

const MAX_MCP_TOOLS = 500;
// Accommodate large provider schemas while leaving room under core's 4 MiB response limit.
const MAX_MCP_SNAPSHOT_BYTES = 1024 * 1024;
const log = createLogger('api');

function isObject(value: unknown): value is Row {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validateToolList(payload: unknown, serverId: string) {
  function reject(reason: string): never {
    // Indexes identify offending tools without echoing untrusted names or schemas.
    log.warn('MCP discovery validation failed', { server_id: serverId, reason });
    throw new HttpError(422, 'catalog.invalid_tool_list', reason);
  }

  if (!isObject(payload) || !Array.isArray(payload.tools)) reject('MCP discovery response must contain a tools array');
  const tools: unknown[] = payload.tools;
  if (tools.length > MAX_MCP_TOOLS) reject(`MCP tool list exceeds the ${MAX_MCP_TOOLS}-tool limit (${tools.length})`);
  const json = JSON.stringify(tools);
  const bytes = Buffer.byteLength(json);
  if (bytes > MAX_MCP_SNAPSHOT_BYTES) reject(`MCP tool list exceeds the ${MAX_MCP_SNAPSHOT_BYTES}-byte limit (${bytes} bytes)`);

  const names = new Map<string, number>();
  for (const [index, tool] of tools.entries()) {
    const position = index + 1;
    if (!isObject(tool)) reject(`MCP tool #${position} must be an object`);
    if (typeof tool.name !== 'string' || !name(tool.name)) reject(`MCP tool #${position} name must be nonblank and at most 128 characters`);
    const previous = names.get(tool.name);
    if (previous !== undefined) reject(`MCP tool #${position} duplicates the name of tool #${previous}`);
    names.set(tool.name, position);
    if (!isObject(tool.inputSchema) || tool.inputSchema.type !== 'object') {
      reject(`MCP tool #${position} inputSchema must be a JSON Schema object with type "object"`);
    }
  }
  return { tools, json };
}

/** Tools entered by hand: 1 to 500, each a unique name, an optional description and a classification. */
function manualTools(value: unknown): { name: string; description?: string; label: string }[] {
  if (!Array.isArray(value) || value.length === 0 || value.length > MAX_MCP_TOOLS) invalid();
  const tools = value.map((item) => {
    const tool = record(item);
    if (Object.keys(tool).some((key) => !['name', 'description', 'label'].includes(key)) || !name(tool.name) ||
        (tool.description !== undefined && (typeof tool.description !== 'string' || tool.description.length > 1024)) ||
        !LABELS.some((label) => label === tool.label)) invalid();
    return tool as { name: string; description?: string; label: string };
  });
  if (new Set(tools.map((tool) => tool.name)).size !== tools.length ||
      findSecretShapedValues(tools).length) invalid();
  return tools;
}

/**
 * Design §6.6: the tools the vault process listed with an Anthropic vault
 * credential's secret (`credentials.anthropic_tools`) become an unpinned
 * snapshot of each Anthropic vault server bound to it, for review and pinning as
 * after a discovery. Returns the snapshots made; none while the tools are unknown.
 */
export async function snapshotVaultTools(pool: pg.Pool, credentialId: string, userId: string): Promise<string[]> {
  const { rows: [credential] } = await pool.query<{ anthropic_tools: unknown; anthropic_tools_status: string | null }>(
    `SELECT anthropic_tools, anthropic_tools_status FROM credentials WHERE id = $1 AND storage = 'anthropic_vault'`, [credentialId]);
  if (credential?.anthropic_tools_status !== 'discovered') return [];
  const { rows: servers } = await pool.query<Row>(
    `SELECT * FROM mcp_servers WHERE credential_id = $1 AND storage = 'anthropic_vault' AND deleted_at IS NULL`, [credentialId]);
  const made: string[] = [];
  for (const server of servers) {
    const { tools, json } = validateToolList({ tools: credential.anthropic_tools }, String(server.id));
    const snapshotId = randomUUID();
    await pool.query(`INSERT INTO mcp_tool_snapshots(id, server_id, hash, tools, pinned_by, source_hash) VALUES ($1,$2,$3,$4,$5,$6)`,
      [snapshotId, server.id, hash(tools), json, userId, hash(mcpSource(server))]);
    made.push(snapshotId);
  }
  return made;
}

export function catalogResources(pool: pg.Pool, config: Config, sync: () => Promise<void>) {
  async function discover(source: McpSource, serverId: string, assertion: PublicRequest['assertion']) {
    // An Anthropic vault server's secret is only at Anthropic: its tools are the ones the vault process listed with it.
    const { rows: [vaulted] } = source.credential_id ? await pool.query<{ anthropic_tools: unknown; anthropic_tools_status: string | null }>(
      `SELECT c.anthropic_tools, c.anthropic_tools_status FROM credentials c JOIN mcp_servers m ON m.credential_id = c.id
       WHERE c.id = $1 AND m.id = $2 AND c.storage = 'anthropic_vault' AND m.storage = 'anthropic_vault'`,
      [source.credential_id, serverId]) : { rows: [] };
    if (vaulted) {
      if (vaulted.anthropic_tools_status !== 'discovered') {
        throw new HttpError(409, 'catalog.tools_unknown',
          'the tools of this server are unknown: rotate or reconnect its credential to list them again');
      }
      return validateToolList({ tools: vaulted.anthropic_tools }, serverId);
    }
    const oauth = source.credential_id && (await pool.query(
      "SELECT id FROM credentials WHERE type IN ('mcp-oauth', 'google-identity') AND id = $1", [source.credential_id],
    )).rowCount;
    if (oauth && !assertion) denied();
    const path = oauth ? `/internal/mcp/${serverId}/oauth-discover` : '/internal/mcp/discover';
    let payload: unknown;
    try {
      const response = await fetchWithTrace(config.urls.vault + path, {
        method: 'POST', headers: { authorization: `Bearer ${config.outboundTokens.vault}`, 'content-type': 'application/json',
          ...(oauth && { 'runbook-assertion': assertion!.token }) },
        body: oauth ? new Uint8Array(assertion!.rawBody) : JSON.stringify(source),
        redirect: 'error', signal: AbortSignal.timeout(25_000),
      });
      if (!response.ok) throw new Error();
      payload = await response.json();
    } catch {
      throw new HttpError(502, 'catalog.discovery_unavailable', 'MCP tool discovery unavailable');
    }
    return validateToolList(payload, serverId);
  }
  return async (request: PublicRequest, catalog: Catalog, id?: string, operation?: string, transaction?: pg.PoolClient, review?: WriteReview) => {
    const preview = review && review.stage !== 'apply';
    const { method, claims, body } = request;
    const authorization = authorize(claims, method === 'GET' ? 'read' : 'widen', { kind: 'org' });
    if (authorization === 'deny') denied();
    const schema = catalogs[catalog];
    const active = catalog === 'mcp-servers' ? ' AND deleted_at IS NULL' : '';
    const fields: readonly string[] = schema.fields;
    function readChange() {
      const input = record(body);
      const checked = catalog === 'providers' ? Object.fromEntries(Object.entries(input).filter(([key, value]) =>
        !(['endpoint', 'confirm_binding'].includes(key) && isVertexEndpoint(value)))) : input;
      if (Object.keys(input).some((key) => !fields.includes(key) && !(catalog === 'groups' && !id && key === 'group_id')) ||
          findSecretShapedValues(checked).length) invalid();
      return input;
    }
    if (authorization === 'proposal' && !preview) {
      if (operation || (method !== 'POST' && method !== 'PATCH' && !(catalog === 'policy' && method === 'PUT'))) denied();
      return { status: 202, body: await createProposal(pool, claims, {
        kind: 'catalog.change', targetType: catalog, targetId: id ?? null, diff: { resource: catalog, change: readChange() },
      }) };
    }
    const byId = `${schema.id} = $1${active}`;
    const orgAdmin = claims.org_role === 'owner' || claims.org_role === 'admin';
    const projects = Object.keys(claims.project_roles);

    const select = `SELECT * FROM ${schema.table}`;
    if (method === 'GET') {
      if (catalog === 'policy') {
        if (!orgAdmin) denied();
        return { body: (await pool.query(select)).rows[0] };
      }
      const read = catalog === 'profiles'
        ? `SELECT profiles.*, CASE WHEN profiles.verified_at >= profiles.updated_at
             AND profiles.verified_at >= providers.updated_at
             AND (providers.attached_binding_id IS NOT NULL OR providers.type = 'anthropic-google-cloud' OR profile_credential.status = 'active')
             THEN profiles.verified_at END AS verified_at
           FROM profiles JOIN providers ON providers.id = profiles.provider_id
           LEFT JOIN credentials profile_credential ON profile_credential.id = providers.credential_id`
        : select;
      const alias = catalog === 'profiles' ? 'profiles.' : '';
      const visibility = orgAdmin ? '' : catalog === 'groups'
        ? ' AND (all_projects OR projects ?| $2::text[])'
        : ` AND (${alias}sharing->>'projects' = 'all' OR (${alias}sharing->'projects') ?| $2::text[])`;
      const { rows } = await pool.query<Row>(
        `${read} WHERE ($1::text IS NULL OR ${alias}${schema.id} = $1)${active}${visibility} ORDER BY ${alias}name LIMIT 1000`,
        orgAdmin ? [id ?? null] : [id ?? null, projects],
      );
      if (catalog === 'groups' && orgAdmin && rows.length > 0) {
        const metrics = await groupActivity(pool, rows.map((row) => String(row.group_id)));
        for (const row of rows) Object.assign(row, metrics.get(String(row.group_id)) ??
          { busy_ms: 0, idle_ms: 0, idle_stops: 0 });
      }
      const visible = orgAdmin ? rows : rows.flatMap<Row>((row) => {
        if (catalog === 'groups') {
          return [{ ...row, projects: row.all_projects ? projects
            : (row.projects as string[]).filter((project) => projects.includes(project)) }];
        }
        const shared = projects.filter((project) => sharedWith(row.sharing, project));
        return shared.length ? [{ ...row, sharing: { projects: shared } }] : [];
      });
      if (catalog === 'mcp-servers') {
        if (id && operation) {
          const row = visible[0];
          if (!row) absent();
          if (operation === 'tools') return { body: await pinnedTools(pool, id, row.pinned_snapshot_id) };
          if (operation === 'drift') return { body: await toolDrift(pool, id, row.pinned_snapshot_id, hash(mcpSource(row))) };
        }
        if (visible.length > 0) {
          const summaries = await toolSummaries(pool, visible.map((row) => ({
            id: String(row.id), sourceHash: hash(mcpSource(row)),
          })));
          for (const row of visible) Object.assign(row, summaries.get(String(row.id)));
        }
      }
      return id ? { status: visible.length ? 200 : 404, body: visible[0] } : { body: { items: visible } };
    }

    const audit = async (db: pg.PoolClient, action: string, resourceId: string, detail: Row = {}) => {
      await db.query(
        'INSERT INTO audit_log(id, actor, action, resource_type, resource_id, detail) VALUES ($1,$2,$3,$4,$5,$6)',
        [randomUUID(), JSON.stringify({ kind: 'user', id: claims.user_id }), `catalog.${action}`, catalog, resourceId, JSON.stringify(detail)],
      );
    };
    if (id && operation === 'discover') {
      const { rows: [row] } = await pool.query<Row>(`${select} WHERE ${byId}`, [id]);
      if (!row) absent();
      const source = mcpSource(row);
      const { tools, json } = await discover(source, id, request.assertion);
      const toolHash = hash(tools);
      const snapshotId = randomUUID();
      await withTransaction(pool, async (client) => {
        const { rows: [current] } = await client.query<Row>(`${select} WHERE ${byId} FOR UPDATE`, [id]);
        if (!current || !hash(mcpSource(current)).equals(hash(source))) {
          throw new HttpError(409, 'catalog.changed', 'MCP server changed during discovery');
        }
        await client.query(
          `INSERT INTO mcp_tool_snapshots(id, server_id, hash, tools, pinned_by, source_hash) VALUES ($1,$2,$3,$4,$5,$6)`,
          [snapshotId, id, toolHash, json, claims.user_id, hash(source)],
        );
        await audit(client, 'discovered', id);
      });
      return { body: { snapshot_id: snapshotId, hash: toolHash.toString('hex'), tools, manual: false } };
    }

    /**
     * Design §6.6: a server whose credential is in a linked Console vault has no secret Runbook could list its tools
     * with. When listing them needs a sign-in, an org admin (the same gate as pinning and labels) enters them by hand
     * (name, optional description, classification): they're pinned as a snapshot marked `manual`, and allowed unless
     * `never_allowed` names them.
     */
    const enterTools = async (client: pg.PoolClient, serverId: string, input: Row) => {
      if (Object.keys(input).some((key) => key !== 'manual_tools' && key !== 'never_allowed')) invalid();
      validateToolAccess(input);
      if (findSecretShapedValues({ never_allowed: input.never_allowed }).length) invalid();
      const entered = manualTools(input.manual_tools);
      const { rows: [current] } = await client.query<Row>(`${select} WHERE ${byId} FOR UPDATE`, [serverId]);
      if (!current) absent();
      if (current.storage !== 'anthropic_vault' || current.credential_id != null) {
        throw new HttpError(409, 'catalog.manual_tools_unavailable',
          'tools are entered by hand only for an MCP server whose credential is in a linked Console vault; discover them instead');
      }
      const tools = entered.map(({ name: tool, description }) => ({ name: tool, ...(description !== undefined && { description }),
        inputSchema: { type: 'object' } }));
      const { json } = validateToolList({ tools }, serverId);
      const snapshotId = review?.id ?? randomUUID();
      const labels = Object.fromEntries(entered.map(({ name: tool, label }) => [tool, label]));
      const result={pinned_snapshot_id:snapshotId,tools,tool_labels:labels,never_allowed:input.never_allowed??[]};
      if(preview) return {body:result};
      review?.check?.(result);
      await client.query(
        `INSERT INTO mcp_tool_snapshots(id, server_id, hash, tools, pinned_by, source_hash, manual) VALUES ($1,$2,$3,$4,$5,$6,true)`,
        [snapshotId, serverId, hash(tools), json, claims.user_id, hash(mcpSource(current))]);
      const { rows: [pinned] } = await client.query<Row>(
        `UPDATE mcp_servers SET pinned_snapshot_id = $2, tool_labels = $3::jsonb, never_allowed = $4::jsonb, updated_at = now()
         WHERE id = $1 RETURNING *`, [serverId, snapshotId, JSON.stringify(labels), JSON.stringify(input.never_allowed ?? [])]);
      await audit(client, 'tools_entered', serverId, { snapshot_id: snapshotId, tools: tools.length });
      return { body: pinned };
    };

    const write = async (client: pg.PoolClient) => {
      if (id && operation === 'pin' && isObject(body) && 'manual_tools' in body) {
        return enterTools(client, id, record(body));
      }
      if (id && operation === 'pin') {
        if (review) invalid();
        const input = record(body);
        const snapshotId = input.snapshot_id;
        validateToolAccess(input);
        if (!identifier(snapshotId) || findSecretShapedValues({
          tool_labels: input.tool_labels, never_allowed: input.never_allowed,
        }).length) invalid();
        const { rows: [current] } = await client.query<Row>(`${select} WHERE ${byId} FOR UPDATE`, [id]);
        if (!current) absent();
        const pinned = await client.query(
          `UPDATE mcp_servers SET pinned_snapshot_id = $2, updated_at = now(),
             tool_labels = coalesce($4::jsonb, tool_labels), never_allowed = coalesce($5::jsonb, never_allowed)
           WHERE id = $1 AND EXISTS (
             SELECT 1 FROM mcp_tool_snapshots WHERE id = $2 AND server_id = $1 AND source_hash = $3
               AND (NOT mcp_tool_snapshots.manual
                 OR (mcp_servers.storage = 'anthropic_vault' AND mcp_servers.credential_id IS NULL)))
           RETURNING *`, [id, snapshotId, hash(mcpSource(current)),
             JSON.stringify(input.tool_labels) ?? null, JSON.stringify(input.never_allowed) ?? null],
        );
        if (!pinned.rowCount) throw new HttpError(409, 'catalog.invalid_snapshot', 'snapshot unavailable for this server');
        await audit(client, 'pinned', id);
        return { body: pinned.rows[0] };
      }
      if (id && method === 'DELETE') {
        if (catalog === 'providers') {
          const { rows: [current] } = await client.query<Row>(`${select} WHERE ${byId} FOR UPDATE`, [id]);
          if (current) await assertProviderVaultsReleased(client, current);
        }
        if (catalog === 'providers' || catalog === 'profiles') {
          if (catalog === 'profiles') await client.query('SELECT id FROM profiles WHERE id=$1 FOR UPDATE', [id]);
          const refs = await usedBy(client, catalog, id, projects, orgAdmin);
          if (refs.hidden || refs.names.length)
            throw new HttpError(409, 'catalog.in_use', 'Remove current references before deleting this item.');
        }
        const deletion = await client.query(catalog === 'mcp-servers'
          ? `UPDATE mcp_servers SET deleted_at = now(), pinned_snapshot_id = NULL WHERE ${byId}`
          : `DELETE FROM ${schema.table} WHERE ${byId}${catalog === 'providers' ? ' RETURNING *' : ''}`, [id]);
        if (!deletion.rowCount) absent();
        const oldBinding = catalog === 'providers' ? attachedAuditBinding(deletion.rows[0]) : null;
        await audit(client, 'deleted', id, oldBinding ? { old_binding: oldBinding, new_binding: null } : undefined);
        return { status: 204 };
      }
      const input = readChange();
      const policy = catalog === 'policy';
      const resourceId = policy ? 1 : id ?? (catalog === 'groups' ? input.group_id : review?.id ?? randomUUID());
      if ((!policy && !identifier(resourceId)) || operation) invalid();
      const change = Object.fromEntries(Object.entries(input).filter(([key]) => key !== 'group_id'));
      const { rows: [current] } = id || policy ? await client.query<Row>(`${select} WHERE ${byId} FOR UPDATE`, [resourceId]) : { rows: [] };
      if ((id || policy) && !current) absent();
      if (current && catalog === 'providers') await assertProviderVaultsReleased(client, current, change);
      await validate(client, catalog, change, current ?? {}, claims.org_id, config, review, claims.principal === 'human');
      // Older clients also send this field to the runner. Only the core's
      // registry snapshot can change the mirrored assignments.
      if (catalog === 'groups') delete change.projects;
      // A changed source unpins the server; so does a changed storage for a server without a credential, whose
      // tools may have been entered by hand for its linked Console vault.
      if (current && catalog === 'mcp-servers' &&
          (!hash(mcpSource(current)).equals(hash(mcpSource({ ...current, ...change }))) ||
            (current.credential_id == null && 'storage' in change && change.storage !== current.storage))) {
        change.pinned_snapshot_id = null;
      }

      if(preview) return {body:change};
      review?.check?.(change);
      const keys = Object.keys(change);
      if (current && !keys.length) return { body: current };
      const values = [resourceId, ...keys.map((key) => jsonColumns.has(key) ? JSON.stringify(change[key]) : change[key])];
      const saved = await client.query(current
        ? `UPDATE ${schema.table} SET ${keys.map((key, index) => `${key} = $${index + 2}`).join(', ')},
           updated_at = now() WHERE ${byId} RETURNING *`
        : `INSERT INTO ${schema.table}(${schema.id}, ${keys.join(', ')}) VALUES (${values.map((_, i) => `$${i + 1}`).join(', ')}) RETURNING *`,
      values);
      const oldBinding = catalog === 'providers' ? attachedAuditBinding(current) : null;
      const newBinding = catalog === 'providers' ? attachedAuditBinding(saved.rows[0]) : null;
      const bindingChange = oldBinding?.id !== newBinding?.id ? { old_binding: oldBinding, new_binding: newBinding } : undefined;
      await audit(client, current ? 'updated' : 'created', String(resourceId), bindingChange);
      return { status: current ? 200 : 201, body: saved.rows[0] };
    };
    const result = await (transaction ? write(transaction) : withTransaction(pool, write)).catch((error: unknown) => {
      if (['23503', '23505'].includes((error as { code?: string }).code ?? '')) {
        throw new HttpError(409, 'catalog.conflict', 'runner catalog entry conflicts with existing configuration');
      }
      throw error;
    });
    if (!transaction) await sync();
    return result;
  };
}

// Shared validation for the local-only review planner. The caller restricts
// the field set before validation, so it cannot reach attached identity I/O.
export { catalogs, hash, mcpSource, validate as validateCatalog, validateToolAccess };
