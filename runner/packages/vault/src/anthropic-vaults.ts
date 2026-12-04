// Anthropic vault storage (design §6.6), the vault process's side. A
// credential whose owner chose `anthropic_vault` storage is sealed to the
// vault process as any other; the vault process writes it to a Managed
// Agents vault and keeps no copy: the plaintext lives only in this process's
// memory for the duration of the write (and of the MCP tool discovery made
// with it). runner-api's database records only metadata, the Anthropic IDs
// and the tool list.
//
// Named vaults: a project has Runbook-owned vaults with names (`default`,
// created on first use, and any an owner adds), created at Anthropic as
// `runbook-<project>-<name>`. Each holds up to 20 active credentials; a full
// vault refuses another (no rollover). Linked vaults (made in the Claude
// Console) are named and shared with projects by an org owner, recorded with
// metadata only, and never edited, archived or deleted at Anthropic.
import { randomBytes } from 'node:crypto';
import Anthropic from '@anthropic-ai/sdk';
import type pg from 'pg';
import { withTransaction } from '@runbook/runner-shared/db';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import type { Logger } from '@runbook/runner-shared/log';
import { audit } from './audit.ts';
import {
  anthropicVaults, type AnthropicVaultPlatform, type AnthropicVaults, type VaultCredentialAuth, type VaultCredentialMetadata,
  type VaultCredentialUpdate,
} from './anthropic-vault-client.ts';
import { VaultError } from './errors.ts';
import type { GatewayClient } from './gateway.ts';
import { sharedWithNoProject } from './policy.ts';
import type { CredentialRow, SecretStore } from './secrets.ts';
import { record } from './types/common.ts';

/** Managed Agents allows 20 active credentials per vault. */
export const VAULT_CREDENTIAL_LIMIT = 20;
export const DEFAULT_VAULT = 'default';
/** A vault's name in its project (or a linked vault's name): lower-case letters, digits and dashes. */
export const VAULT_NAME = /^[a-z0-9][a-z0-9-]{0,39}$/;
const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const OAUTH_METHODS = ['none', 'client_secret_basic', 'client_secret_post'];
/** How long discovery material may live at the gateway. */
const DISCOVERY_SECONDS = 30;
/** The whole tool listing's deadline. */
export const DISCOVERY_TIMEOUT_MS = 8_000;

type Queryable = pg.Pool | pg.PoolClient;

interface ProviderRow {
  id: string;
  type: string;
  credential_id: string | null;
  endpoint: string | null;
  project_id: string | null;
  workspace_id: string | null;
}

interface VaultRow {
  id: string;
  provider_id: string;
  project_id: string | null;
  kind: 'owned' | 'linked';
  name: string;
  display_name: string;
  projects: string[];
  credential_count: number;
  credentials: VaultCredentialMetadata[];
}

/** A credential's key in a vault: its MCP server URL, or its secret name. Two credentials in one vault can't share it. */
export interface VaultKey { type: 'mcp_server_url' | 'secret_name'; value: string }

/** What `/internal/anthropic/vaults` lists, metadata only. */
export interface ListedVault {
  id: string;
  name: string | null;
  display_name: string;
  kind: 'owned' | 'linked' | 'linkable';
  linked: boolean;
  project_id: string | null;
  projects: string[];
  credential_count: number;
  credentials: VaultCredentialMetadata[];
  keys: VaultKey[];
}

/** The tokens and client authentication of a confirmed `mcp-oauth` connection, written to Anthropic once. */
export interface OAuthTokens {
  access: string;
  refresh?: string;
  expiresAt: Date;
  clientSecret?: string;
}

/** What the write found out about the server's tools (design §6.6, tool discovery). */
export type ToolDiscovery = { status: 'discovered'; tools: unknown[] } | { status: 'unknown' };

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

/** The key of a Runbook credential stored in a vault (null for a type without one). */
export function credentialKey(type: string, config: unknown, secretName: string | null | undefined): VaultKey | null {
  if (type === 'mcp-bearer' || type === 'mcp-oauth') {
    const url = vaultUrlKey(record(config).url);
    return url ? { type: 'mcp_server_url', value: url } : null;
  }
  return secretName ? { type: 'secret_name', value: secretName } : null;
}

function metadataKey(credential: VaultCredentialMetadata): VaultKey | null {
  const url = vaultUrlKey(credential.mcp_server_url);
  if (url) return { type: 'mcp_server_url', value: url };
  return credential.secret_name ? { type: 'secret_name', value: credential.secret_name } : null;
}

/** The one project an Anthropic vault credential is shared with. */
export function soleProject(sharing: unknown): string | undefined {
  const projects = (sharing as { projects?: unknown } | null)?.projects;
  return Array.isArray(projects) && projects.length === 1 && typeof projects[0] === 'string' ? projects[0] : undefined;
}

const unavailable = (message = 'the Anthropic vault is unavailable') =>
  new VaultError(502, 'anthropic.vault_unavailable', message);
const status = (error: unknown) => {
  const value = (error as { status?: unknown } | null)?.status;
  return typeof value === 'number' ? value : undefined;
};

const networkCodes = new Set([
  'EAI_AGAIN', 'ECONNREFUSED', 'ECONNRESET', 'EHOSTUNREACH', 'ENETUNREACH', 'ENOTFOUND', 'ETIMEDOUT',
  'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'UND_ERR_SOCKET',
]);

function transportFields(error: unknown) {
  if (!(error instanceof Error)) return { error_class: 'non-error' };
  if (error instanceof Anthropic.APIConnectionTimeoutError) {
    return { error_class: 'APIConnectionTimeoutError', reason: 'timeout' };
  }
  // The SDK can wrap Node fetch's TypeError, which in turn wraps the network error.
  const errorClass = error.constructor.name;
  let cause: unknown = error;
  for (let depth = 0; depth < 3 && cause instanceof Error; depth += 1) {
    const code = (cause as { code?: unknown }).code;
    if (typeof code === 'string' && networkCodes.has(code)) return { error_class: errorClass, reason: code };
    cause = cause.cause;
  }
  return { error_class: errorClass };
}

export interface AnthropicVaultServiceOptions {
  pool: pg.Pool;
  secrets: SecretStore;
  orgId: string;
  now: () => Date;
  log: Logger;
  platform?: AnthropicVaultPlatform;
  /** For MCP tool discovery with the in-memory secret (the gateway's egress); none in tests that don't discover. */
  gateway?: GatewayClient;
}

/** A create's failure, saying whether a copy of ours may be in the vault (then the write marker stays `pending`). */
type CreateFailure = VaultError & { mayHaveLanded: boolean };

const outcomeUnknown = (): CreateFailure => Object.assign(new VaultError(502, 'anthropic.vault_outcome_unknown',
  'the outcome of the Anthropic vault write is unknown: retry it, or revoke the credential to clear any copy'),
{ mayHaveLanded: true });

/** Where a write goes: an existing Anthropic credential, or (remoteId null) a checked target vault. */
interface Target { client: AnthropicVaults; providerId: string; vaultId: string; remoteId: string | null }

/** A create body's key in its vault. */
function authKey(auth: VaultCredentialAuth): VaultKey {
  return auth.type === 'environment_variable' ? { type: 'secret_name', value: auth.secret_name }
    : { type: 'mcp_server_url', value: vaultUrlKey(auth.mcp_server_url) ?? auth.mcp_server_url };
}

/** Anthropic vaults support OAuth clients using none, client_secret_basic or client_secret_post. */
export function assertOAuthMethod(config: Record<string, unknown>): void {
  const method = config.token_endpoint_auth_method ?? 'none';
  if (typeof method !== 'string' || !OAUTH_METHODS.includes(method)) {
    throw new VaultError(422, 'credential.anthropic_vault_invalid',
      'Anthropic vaults support OAuth clients using none, client_secret_basic or client_secret_post');
  }
}

export class AnthropicVaultService {
  /** Transport settings (tests point them at a fake). */
  readonly platform: AnthropicVaultPlatform;
  /** The tool listing's deadline, well inside runner-api's 27 s relay with the Anthropic calls after it. */
  discoveryTimeoutMs = DISCOVERY_TIMEOUT_MS;
  private readonly d: AnthropicVaultServiceOptions;

  constructor(options: AnthropicVaultServiceOptions) {
    this.d = options;
    this.platform = { ...options.platform };
  }

  /** A failed Anthropic call: log its status or transport diagnostics and return a fixed error. */
  private failed(operation: string): (error: unknown) => never {
    return (error) => {
      if (error instanceof VaultError) throw error;
      const code = status(error);
      const requestId = (error as { requestID?: unknown } | null)?.requestID;
      this.d.log.warn('anthropic vault call failed', { operation, ...(code === undefined ? transportFields(error) : { status: code }),
        ...(typeof requestId === 'string' && { request_id: requestId }) });
      throw unavailable(code !== undefined ? `the Anthropic vault refused the request (${code})` : undefined);
    };
  }

  /**
   * A client for a provider. A Claude API provider's key is opened here and
   * stays in this process; a Claude on Google Cloud provider uses the pod's
   * Google identity (ADC).
   */
  async client(providerId: string, db: Queryable = this.d.pool): Promise<AnthropicVaults> {
    const { rows: [provider] } = await db.query<ProviderRow>(
      'SELECT id, type, credential_id, endpoint, project_id, workspace_id FROM providers WHERE id = $1', [providerId]);
    if (provider?.type === 'anthropic-google-cloud') {
      if (!provider.project_id || !provider.workspace_id) throw unavailable('the Google Cloud provider has no project or workspace');
      return anthropicVaults({ kind: 'google', project: provider.project_id, workspaceId: provider.workspace_id }, this.platform);
    }
    if (provider?.type !== 'anthropic-api' || !provider.credential_id) {
      throw new VaultError(422, 'credential.anthropic_vault_provider', 'not a Claude API or Claude on Google Cloud provider');
    }
    const key = await this.d.secrets.credential(provider.credential_id, db).catch(() => undefined);
    if (!key || key.type !== 'api-key' || key.status !== 'active' || !sharedWithNoProject(key.sharing)) {
      throw unavailable('the provider has no usable Claude API key');
    }
    const opened = await this.d.secrets.openForRelease({ credentialId: key.id, field: 'key' });
    try {
      return anthropicVaults({ kind: 'api-key', apiKey: opened.value.toString('utf8'), endpoint: provider.endpoint,
        workspaceId: provider.workspace_id }, this.platform);
    } finally {
      opened.value.fill(0);
    }
  }

  /** The advisory lock every write to, and every change of, one named owned vault takes. */
  private static async lockVault(db: Queryable, providerId: string, projectId: string, name: string): Promise<void> {
    await db.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7419021))', [`${providerId}|${projectId}|${name}`]);
  }

  /**
   * The owned vault a credential goes to, checked before anything leaves this
   * process: its named vault (`default` is created on first use), with room
   * (409 anthropic.vault_full) and no other credential with its key.
   */
  private async targetVault(db: Queryable, client: AnthropicVaults, credential: CredentialRow, projectId: string): Promise<string> {
    const providerId = credential.provider_id!;
    const name = credential.anthropic_vault_name ?? DEFAULT_VAULT;
    await AnthropicVaultService.lockVault(db, providerId, projectId, name);
    let { rows: [vault] } = await db.query<{ id: string; credential_count: number }>(
      `SELECT id, credential_count FROM anthropic_vaults WHERE kind = 'owned' AND provider_id = $1 AND project_id = $2 AND name = $3
         AND archived_at_ms IS NULL`, [providerId, projectId, name]);
    if (!vault) {
      if (name !== DEFAULT_VAULT) throw new VaultError(404, 'anthropic.vault_not_found', `the project has no vault named ${name}`);
      vault = { id: await this.createOwned(client, providerId, projectId, name), credential_count: 0 };
    }
    if (vault.credential_count >= VAULT_CREDENTIAL_LIMIT) {
      throw new VaultError(409, 'anthropic.vault_full',
        `the vault ${name} holds ${VAULT_CREDENTIAL_LIMIT} credentials; choose or create another vault`);
    }
    await this.assertNoDuplicate(db, credential, vault.id);
    return vault.id;
  }

  /** Two credentials in one vault can't share a key (Anthropic would refuse the second with a 409). */
  private async assertNoDuplicate(db: Queryable, credential: CredentialRow, vaultId: string): Promise<void> {
    const key = credentialKey(credential.type, credential.config, credential.anthropic_secret_name);
    const { rows } = await db.query<{ type: string; config: unknown; anthropic_secret_name: string | null }>(
      `SELECT type, config, anthropic_secret_name FROM credentials
       WHERE anthropic_vault_id = $1 AND id <> $2 AND status <> 'revoked' AND deleted_at IS NULL`, [vaultId, credential.id]);
    if (key && rows.some((row) => {
      const other = credentialKey(row.type, row.config, row.anthropic_secret_name);
      return other?.type === key.type && other.value === key.value;
    })) {
      throw new VaultError(409, 'credential.anthropic_vault_duplicate',
        `the vault already holds a credential for this ${key.type === 'secret_name' ? 'secret name' : 'MCP server URL'}`);
    }
  }

  /**
   * Creates (or finds again) a named owned vault and records it at once, on its
   * own connection: a write that fails afterwards rolls back, but the vault it
   * made stays tracked. A vault Anthropic already has for this org, project and
   * name (a create whose answer was lost) is adopted, never made twice.
   */
  private async createOwned(client: AnthropicVaults, providerId: string, projectId: string, name: string): Promise<string> {
    const displayName = `runbook-${projectId}-${name}`.slice(0, 255);
    const metadata = { runbook_managed: 'true', runbook_org_id: this.d.orgId, runbook_provider_id: providerId,
      runbook_project_id: projectId, runbook_vault_name: name };
    // Two providers may reach one Anthropic workspace: the provider is part of what identifies the vault.
    // A vault Runbook already tracks (under any name, archived or not) is never adopted for this one.
    const existing = async () => {
      const remote = await client.listVaults().catch(this.failed('vault.list'));
      const { rows: tracked } = await this.d.pool.query<{ id: string }>('SELECT id FROM anthropic_vaults WHERE id = ANY($1::text[])',
        [remote.map(({ id }) => id)]);
      return remote.find((vault) => !tracked.some(({ id }) => id === vault.id) &&
        vault.metadata.runbook_org_id === this.d.orgId && vault.metadata.runbook_provider_id === providerId &&
        vault.metadata.runbook_project_id === projectId && vault.metadata.runbook_vault_name === name);
    };
    let vault = await existing();
    let fresh = false;
    if (!vault) {
      try {
        vault = await client.createVault(displayName, metadata);
        fresh = true;
      } catch (error) {
        const code = status(error);
        if (code !== undefined && code !== 408 && code < 500) return this.failed('vault.create')(error);
        vault = await existing().catch(() => undefined);
        if (!vault) return this.failed('vault.create')(error);
      }
    }
    const conflict = () => new VaultError(409, 'anthropic.vault_conflict',
      'another vault took this name meanwhile, or the Anthropic vault found is already Runbook\'s under another');
    try {
      await this.d.pool.query(`INSERT INTO anthropic_vaults (id, provider_id, project_id, kind, name, display_name, created_at_ms)
        VALUES ($1, $2, $3, 'owned', $4, $5, $6) ON CONFLICT (id) DO NOTHING`,
      [vault.id, providerId, projectId, name, displayName, this.d.now().getTime()]);
    } catch (error) {
      if ((error as { code?: unknown }).code !== '23505') throw error;
      // Lost the name (the unique index) to a concurrent create: the empty vault made here goes.
      if (fresh) await client.archiveVault(vault.id).catch(() => this.d.log.warn('could not archive a vault that lost its name',
        { vault_id: vault.id }));
      throw conflict();
    }
    const { rowCount: recorded } = await this.d.pool.query(`SELECT 1 FROM anthropic_vaults WHERE id = $1 AND kind = 'owned'
      AND provider_id = $2 AND project_id = $3 AND name = $4 AND archived_at_ms IS NULL`, [vault.id, providerId, projectId, name]);
    if (!recorded) throw conflict();
    this.d.log.info('anthropic vault created', { vault_id: vault.id, provider_id: providerId });
    return vault.id;
  }

  /**
   * Lists the server's tools with the secret held in memory, through the
   * gateway's egress (a short test release, removed at once), before the write.
   * Bounded by `discoveryTimeoutMs`; a failure or timeout means "tools unknown",
   * never a failed write.
   */
  private async discoverTools(db: Queryable, credential: CredentialRow, url: string, version: number,
    material: { fields: Record<string, string>; mcp_oauth?: { access_token: string; token_version: number; generation: number } },
    binding: Record<string, unknown>): Promise<ToolDiscovery> {
    const gateway = this.d.gateway;
    if (!gateway) return { status: 'unknown' };
    const { rows: [server] } = await db.query<{ transport: 'streamable-http' | 'sse' }>(
      `SELECT transport FROM mcp_servers WHERE credential_id = $1 AND deleted_at IS NULL ORDER BY id LIMIT 1`, [credential.id]);
    const releaseId = `rel_test_${randomBytes(12).toString('hex')}`;
    const expires = new Date(this.d.now().getTime() + DISCOVERY_SECONDS * 1000);
    let timer: NodeJS.Timeout | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('discovery deadline')), this.discoveryTimeoutMs);
    });
    try {
      await db.query(`INSERT INTO releases (id, step_run_id, credential_id, field, credential_version, delivery, status, expires_at,
          created_at) VALUES ($1, $2, $3, $4, $5, 'mcp', 'test', $6, $7)`,
      [releaseId, `test:${releaseId}`, credential.id, material.mcp_oauth ? 'access_token' : 'token', version, expires, this.d.now()]);
      const { tools } = await Promise.race([(async () => {
        await gateway.push({ release_id: releaseId, step_run_id: `test:${releaseId}`, credential_id: credential.id, delivery: 'mcp',
          binding, material, expires_at: expires.toISOString() });
        return gateway.discover({ url, transport: server?.transport ?? 'streamable-http', release_id: releaseId });
      })(), deadline]);
      return { status: 'discovered', tools };
    } catch {
      this.d.log.warn('anthropic vault tool discovery failed', { credential_id: credential.id });
      return { status: 'unknown' };
    } finally {
      clearTimeout(timer);
      await gateway.remove(releaseId).catch(() => this.d.log.error('could not delete discovery material at the gateway',
        { release_id: releaseId }));
      await db.query('UPDATE releases SET ended_at = COALESCE(ended_at, $2) WHERE id = $1', [releaseId, this.d.now()]).catch(() => undefined);
    }
  }

  private async recordTools(db: Queryable, credentialId: string, discovery: ToolDiscovery): Promise<void> {
    await db.query('UPDATE credentials SET anthropic_tools = $2, anthropic_tools_status = $3 WHERE id = $1',
      [credentialId, discovery.status === 'discovered' ? JSON.stringify(discovery.tools) : null, discovery.status]);
  }

  /**
   * Where a write goes, settled before the secret leaves this process (no
   * discovery for a write that would be refused): the existing Anthropic
   * credential, or a checked target vault.
   */
  private async prepare(db: Queryable, credential: CredentialRow): Promise<Target> {
    const providerId = credential.provider_id;
    if (credential.storage !== 'anthropic_vault' || !providerId) throw new VaultError(409, 'credential.anthropic_vault_invalid', 'not an Anthropic vault credential');
    const projectId = soleProject(credential.sharing);
    if (!projectId) throw new VaultError(422, 'credential.anthropic_vault_sharing', 'shared with exactly one project');
    const client = await this.client(providerId, db);
    if (credential.anthropic_vault_id && credential.anthropic_credential_id) {
      return { client, providerId, vaultId: credential.anthropic_vault_id, remoteId: credential.anthropic_credential_id };
    }
    return { client, providerId, vaultId: await this.targetVault(db, client, credential, projectId), remoteId: null };
  }

  /**
   * Writes a sealed secret to Anthropic (create, or update on rotation) and
   * records the IDs. Called inside the seal transaction, under the
   * credential's lock; `value` is never stored.
   */
  async writeSecret(db: Queryable, credential: CredentialRow, field: string, value: Buffer, binding: Record<string, unknown>,
    actor: string, version: number): Promise<ToolDiscovery | undefined> {
    const secret = value.toString('utf8');
    let create: VaultCredentialAuth;
    let update: VaultCredentialUpdate;
    const mcp = credential.type === 'mcp-bearer' && field === 'token';
    if (mcp) {
      create = { type: 'static_bearer', mcp_server_url: String(binding.url), token: secret };
      update = { type: 'static_bearer', token: secret };
    } else if ((credential.type === 'secret' && field === 'value') || (credential.type === 'api-key' && field === 'key')) {
      if (!credential.anthropic_secret_name) throw new VaultError(409, 'credential.anthropic_vault_invalid', 'the credential has no secret name');
      create = environmentVariable(credential, binding.hosts as string[], secret);
      update = { type: 'environment_variable', secret_value: secret };
    } else {
      throw new VaultError(400, 'credential.not_secret_field', 'not a secret field of this credential type');
    }
    const target = await this.prepare(db, credential);
    let discovery: ToolDiscovery | undefined;
    if (mcp) {
      discovery = await this.discoverTools(db, credential, String(binding.url), version, { fields: { token: secret } }, binding);
      await this.recordTools(db, credential.id, discovery);
    }
    await this.write(db, credential, field, create, update, actor, target);
    return discovery;
  }

  /** Writes a confirmed `mcp-oauth` connection to Anthropic, with the refresh block so Anthropic refreshes it. */
  async writeOAuth(db: Queryable, credential: CredentialRow, tokens: OAuthTokens, actor: string,
    discovery: { binding: Record<string, unknown>; generation: number }): Promise<ToolDiscovery> {
    const config = record(credential.config);
    assertOAuthMethod(config);
    const method = (config.token_endpoint_auth_method ?? 'none') as string;
    const confidential = method !== 'none';
    if (confidential && !tokens.clientSecret && !credential.anthropic_credential_id) {
      throw new VaultError(409, 'oauth.client_secret_required', 'the OAuth client secret is needed to write this connection');
    }
    const tokenEndpointAuth = confidential
      ? (tokens.clientSecret ? { type: method as 'client_secret_basic' | 'client_secret_post', client_secret: tokens.clientSecret } : undefined)
      : { type: 'none' as const };
    const scopes = Array.isArray(config.scopes) && config.scopes.length ? (config.scopes as string[]).join(' ') : undefined;
    const refresh = tokens.refresh && tokenEndpointAuth ? {
      refresh_token: tokens.refresh, client_id: String(config.client_id), token_endpoint: String(config.token_endpoint),
      token_endpoint_auth: tokenEndpointAuth,
      ...(scopes && { scope: scopes }),
      ...(typeof config.resource === 'string' && { resource: config.resource }),
    } : undefined;
    const create: VaultCredentialAuth = { type: 'mcp_oauth', mcp_server_url: String(config.url), access_token: tokens.access,
      expires_at: tokens.expiresAt.toISOString(), ...(refresh && { refresh }) };
    // An update sends the client secret only when this process holds one; otherwise Anthropic keeps its own.
    const update: VaultCredentialUpdate = { type: 'mcp_oauth', access_token: tokens.access, expires_at: tokens.expiresAt.toISOString(),
      ...(tokens.refresh && { refresh: { refresh_token: tokens.refresh,
        ...(tokenEndpointAuth && tokenEndpointAuth.type !== 'none' && { token_endpoint_auth: tokenEndpointAuth }) } }) };
    const target = await this.prepare(db, credential);
    const found = await this.discoverTools(db, credential, String(config.url), discovery.generation,
      { fields: {}, mcp_oauth: { access_token: tokens.access, token_version: discovery.generation, generation: discovery.generation } },
      discovery.binding);
    await this.recordTools(db, credential.id, found);
    await this.write(db, credential, 'access_token', create, update, actor, target, String(config.client_id));
    return found;
  }

  private async write(db: Queryable, credential: CredentialRow, field: string, create: VaultCredentialAuth,
    update: VaultCredentialUpdate, actor: string, target: Target, clientId?: string): Promise<void> {
    const { client, providerId, vaultId } = target;
    let remoteId = target.remoteId;
    let operation: 'create' | 'update' | 'replace';
    const body = { display_name: credential.name.slice(0, 255), auth: create, metadata: { runbook_credential_id: credential.id } };
    if (remoteId) {
      operation = 'update';
      if (clientId !== undefined) {
        // OAuth: a credential archived meanwhile (in the Console) is gone, and a re-registered client (`client_id` is
        // immutable at Anthropic) replaces it. Either way the new one is created like any other create.
        const current = await client.retrieveCredential(vaultId, remoteId).catch(this.failed('credential.retrieve'));
        const gone = !current || current.archived;
        if (gone || (current.client_id !== undefined && current.client_id !== clientId)) {
          if (!gone) await client.archiveCredential(vaultId, remoteId).catch(this.failed('credential.archive'));
          remoteId = await this.markedCreate(db, client, vaultId, credential.id, body, update);
          operation = 'replace';
        }
      }
      if (operation === 'update') await this.update(client, vaultId, remoteId, update);
      if (operation === 'replace') {
        await db.query('UPDATE credentials SET anthropic_credential_id = $2 WHERE id = $1', [credential.id, remoteId]);
      }
    } else {
      operation = 'create';
      remoteId = await this.markedCreate(db, client, vaultId, credential.id, body, update);
      await db.query('UPDATE anthropic_vaults SET credential_count = credential_count + 1 WHERE id = $1', [vaultId]);
      await db.query('UPDATE credentials SET anthropic_vault_id = $2, anthropic_credential_id = $3 WHERE id = $1',
        [credential.id, vaultId, remoteId]);
    }
    await audit(db, {
      actor: { kind: 'user', id: actor }, action: 'credential.anthropic_vault_written', resource_type: 'credential',
      resource_id: credential.id, group_id: null, runner_id: null,
      detail: { field, operation, provider_id: providerId, anthropic_vault_id: vaultId, anthropic_credential_id: remoteId },
    });
    this.d.log.info('anthropic vault credential written', { credential_id: credential.id, operation, vault_id: vaultId });
  }

  /** An update; a credential gone or archived at Anthropic (in the Console) is `credential.anthropic_vault_missing`. */
  private async update(client: AnthropicVaults, vaultId: string, remoteId: string, update: VaultCredentialUpdate): Promise<void> {
    const missing = () => new VaultError(409, 'credential.anthropic_vault_missing',
      'the credential is gone from its Anthropic vault; revoke it and create it again');
    try {
      await client.updateCredential(vaultId, remoteId, update);
    } catch (error) {
      const code = status(error);
      if (code === 404) throw missing();
      if (code === 400 || code === 409) {
        const current = await client.retrieveCredential(vaultId, remoteId).catch(() => undefined);
        if (current === null || current?.archived) throw missing();
      }
      this.failed('credential.update')(error);
    }
  }

  /**
   * A create behind a write marker for (credential, vault): committed on its
   * own connection before Anthropic is asked (`pending`: a copy may exist in
   * that vault), set to `written` with the recorded ID (in the caller's
   * transaction), or `none` only when the create says nothing can have landed
   * (`mayHaveLanded: false`). An earlier `pending` stays; markers for other
   * vaults (an earlier target) are left as they are.
   */
  private async markedCreate(db: Queryable, client: AnthropicVaults, vaultId: string, credentialId: string,
    body: Parameters<AnthropicVaults['createCredential']>[1], update: VaultCredentialUpdate): Promise<string> {
    const { rows: [prior] } = await this.d.pool.query<{ state: string }>(
      'SELECT state FROM anthropic_credential_writes WHERE credential_id = $1 AND vault_id = $2', [credentialId, vaultId]);
    await this.d.pool.query(`INSERT INTO anthropic_credential_writes (credential_id, vault_id, state, updated_at_ms)
      VALUES ($1, $2, 'pending', $3)
      ON CONFLICT (credential_id, vault_id) DO UPDATE SET state = 'pending', updated_at_ms = $3`,
    [credentialId, vaultId, this.d.now().getTime()]);
    let remoteId: string;
    try {
      remoteId = await this.create(client, vaultId, credentialId, body, update);
    } catch (error) {
      if ((error as Partial<CreateFailure>).mayHaveLanded === false && prior?.state !== 'pending') {
        await this.d.pool.query(`UPDATE anthropic_credential_writes SET state = 'none', updated_at_ms = $3
          WHERE credential_id = $1 AND vault_id = $2`, [credentialId, vaultId, this.d.now().getTime()]);
      }
      throw error;
    }
    await db.query(`UPDATE anthropic_credential_writes SET state = 'written', updated_at_ms = $3
      WHERE credential_id = $1 AND vault_id = $2`, [credentialId, vaultId, this.d.now().getTime()]);
    return remoteId;
  }

  /**
   * Create, never retried blindly. Every failure says whether a copy of ours
   * may be in the vault (`mayHaveLanded`): false only when Anthropic clearly
   * refused the create (a 4xx other than 409, a 409 for someone else's key, or a
   * full vault, found by listing it on a 400/409/422 with Runbook's count
   * corrected). A lost answer is never a refusal, even when the listing shows
   * nothing of ours yet.
   * When the answer is lost (timeout, dropped connection, 5xx) or the key exists
   * (409) and a copy of ours is there, ours (by `runbook_credential_id`, type,
   * key and, for OAuth, client) is adopted with an update and every other copy
   * carrying our ID archived; a stale copy that held the key lets the create
   * run once more. Any failure from then on (lookup, archive, update) is
   * `anthropic.vault_outcome_unknown` with `mayHaveLanded: true`.
   */
  private async create(client: AnthropicVaults, vaultId: string, credentialId: string,
    body: Parameters<AnthropicVaults['createCredential']>[1], update: VaultCredentialUpdate, retried = false): Promise<string> {
    let error: unknown;
    try {
      return (await client.createCredential(vaultId, body)).id;
    } catch (caught) {
      error = caught;
    }
    const code = status(error);
    const refusal = code === 400 || code === 409 || code === 422;
    const lost = code === undefined || code === 408 || code >= 500;
    const refused = (failure: () => never): never => {
      try {
        return failure();
      } catch (thrown) {
        throw Object.assign(thrown as object, { mayHaveLanded: false });
      }
    };
    const duplicate = (): never => {
      throw new VaultError(409, 'credential.anthropic_vault_duplicate', 'the vault already holds a credential with this key');
    };
    if (!refusal && !lost) return refused(() => this.failed('credential.create')(error));
    let listed: VaultCredentialMetadata[];
    try {
      listed = await client.listCredentials(vaultId);
    } catch (lookup) {
      if (!lost && code !== 409) return refused(() => this.failed('credential.create')(error));
      this.d.log.warn('anthropic vault create outcome unknown', { vault_id: vaultId, ...(status(lookup) !== undefined &&
        { status: status(lookup) }) });
      throw outcomeUnknown();
    }
    if (refusal && listed.length >= VAULT_CREDENTIAL_LIMIT) {
      await this.d.pool.query('UPDATE anthropic_vaults SET credential_count = $2 WHERE id = $1', [vaultId, listed.length]);
      return refused(() => {
        throw new VaultError(409, 'anthropic.vault_full', `the vault holds ${VAULT_CREDENTIAL_LIMIT} credentials; choose or create another vault`);
      });
    }
    if (!lost && code !== 409) return refused(() => this.failed('credential.create')(error));
    const key = authKey(body.auth);
    const ours = listed.filter((credential) => credential.metadata?.runbook_credential_id === credentialId);
    if (code === 409 && !ours.length) {
      // The key is someone else's: nothing of ours was made.
      return refused(duplicate);
    }
    if (lost) this.d.log.warn('anthropic vault create answer lost', { vault_id: vaultId });
    // OAuth: `client_id` is immutable at Anthropic, so a copy for another client (or with none, for an access-only
    // connection, and vice versa) is never ours to adopt.
    const oauth = body.auth.type === 'mcp_oauth';
    const clientId = body.auth.type === 'mcp_oauth' ? body.auth.refresh?.client_id : undefined;
    const sameKey = (credential: VaultCredentialMetadata) => {
      const other = metadataKey(credential);
      return credential.type === body.auth.type && other?.type === key.type && other.value === key.value;
    };
    const adopted = ours.find((credential) => sameKey(credential) && (!oauth || credential.client_id === clientId));
    try {
      for (const copy of ours) if (copy !== adopted) await client.archiveCredential(vaultId, copy.id);
      if (!adopted && code === 409 && ours.some(sameKey) && !retried) {
        // The key was held by a stale copy of ours, archived just now: create again, once, with the same handling.
        return await this.create(client, vaultId, credentialId, body, update, true);
      }
      if (!adopted) {
        // A 409 whose copies of ours were all archived: the key is someone else's, and this create made nothing.
        if (code === 409) return refused(duplicate);
        // A lost answer with nothing of ours listed yet: Anthropic may still be making it. Unknown, not refused.
        this.d.log.warn('anthropic vault create outcome unknown', { vault_id: vaultId, ...(code !== undefined && { status: code }) });
        throw outcomeUnknown();
      }
      await client.updateCredential(vaultId, adopted.id, update);
    } catch (failure) {
      if ((failure as Partial<CreateFailure>).mayHaveLanded !== undefined) throw failure;
      this.d.log.warn('anthropic vault create outcome unknown', { vault_id: vaultId, ...(status(failure) !== undefined &&
        { status: status(failure) }) });
      throw outcomeUnknown();
    }
    this.d.log.info('anthropic vault credential adopted after a lost create', { credential_id: credentialId,
      archived: ours.length - 1 });
    return adopted.id;
  }

  /**
   * Revoke: archive the credential at Anthropic (already gone counts as
   * archived) and free its place in the vault. Its target vault is also swept
   * for copies carrying its Runbook ID (a write whose outcome was unknown).
   */
  async archive(db: Queryable, credential: CredentialRow, actor: { kind: 'user' | 'agent'; id: string }): Promise<void> {
    const { anthropic_vault_id: vaultId, anthropic_credential_id: remoteId, provider_id: providerId } = credential;
    if (credential.storage !== 'anthropic_vault' || !providerId) return;
    // The write markers name every vault a create targeted (by ID: a rename doesn't move them). With nothing recorded
    // and no marker, nothing was ever sent to Anthropic and no client is built.
    const { rows: markers } = await db.query<{ vault_id: string; state: string }>(
      'SELECT vault_id, state FROM anthropic_credential_writes WHERE credential_id = $1 ORDER BY vault_id', [credential.id]);
    const targets = new Map<string, boolean>();
    for (const marker of markers) targets.set(marker.vault_id, (targets.get(marker.vault_id) ?? false) || marker.state === 'pending');
    if (vaultId && !targets.has(vaultId)) targets.set(vaultId, false);
    if (!remoteId && !targets.size) return;
    let client: AnthropicVaults | undefined;
    if (vaultId && remoteId) {
      // A recorded credential must be archived (gone counts as archived): the revoke waits for it.
      client = await this.client(providerId, db);
      await client.archiveCredential(vaultId, remoteId).catch((error: unknown) => {
        if (status(error) !== 404) this.failed('credential.archive')(error);
      });
      await db.query('UPDATE anthropic_vaults SET credential_count = GREATEST(credential_count - 1, 0) WHERE id = $1', [vaultId]);
      await audit(db, {
        actor, action: 'credential.anthropic_vault_archived', resource_type: 'credential', resource_id: credential.id,
        group_id: null, runner_id: null, detail: { provider_id: providerId, anthropic_vault_id: vaultId, anthropic_credential_id: remoteId },
      });
    }
    // Each vault is swept for copies carrying the credential's ID. A `pending` vault (a write that may have landed)
    // must be swept, as a recorded credential must be archived: any failure refuses the revoke. Otherwise the sweep is
    // best effort: a vault gone at Anthropic has nothing in it, and an unreachable one is logged and audited.
    for (const [target, mandatory] of targets) {
      try {
        client ??= await this.client(providerId, db);
        const sweeper = client;
        const copies = (await sweeper.listCredentials(target).catch((error: unknown) => {
          if (status(error) === 404) return [];
          throw error;
        })).filter((copy) => copy.metadata?.runbook_credential_id === credential.id && copy.id !== remoteId);
        for (const copy of copies) {
          await sweeper.archiveCredential(target, copy.id).catch((error: unknown) => {
            if (status(error) !== 404) throw error;
          });
        }
        if (copies.length) {
          await audit(db, {
            actor, action: 'credential.anthropic_vault_swept', resource_type: 'credential', resource_id: credential.id,
            group_id: null, runner_id: null,
            detail: { provider_id: providerId, anthropic_vault_id: target, anthropic_credential_ids: copies.map(({ id }) => id) },
          });
        }
        await db.query(`UPDATE anthropic_credential_writes SET state = 'none', updated_at_ms = $3
          WHERE credential_id = $1 AND vault_id = $2`, [credential.id, target, this.d.now().getTime()]);
      } catch (error) {
        const code = status(error);
        if (mandatory) {
          this.d.log.warn('anthropic vault cleanup pending', { credential_id: credential.id, vault_id: target,
            ...(code !== undefined && { status: code }) });
          throw new VaultError(409, 'credential.anthropic_vault_cleanup_pending',
            'a write to the Anthropic vault may have left a copy that could not be cleared yet; try the revoke again');
        }
        this.d.log.warn('anthropic vault sweep skipped', { credential_id: credential.id, vault_id: target,
          ...(code !== undefined && { status: code }) });
        await audit(db, {
          actor, action: 'credential.anthropic_vault_sweep_skipped', resource_type: 'credential', resource_id: credential.id,
          group_id: null, runner_id: null, detail: { provider_id: providerId, anthropic_vault_id: target },
        });
      }
    }
  }

  /**
   * Disconnect of a vault-stored `mcp-oauth` connection: Anthropic holds and
   * refreshes its tokens, so its Anthropic credential is archived (which
   * deletes them) under the revoke's rules (a `pending` write must be swept, or
   * the disconnect is refused), and its Anthropic IDs are cleared: connecting
   * again writes a new one. Says whether an Anthropic credential was archived.
   */
  async disconnect(db: Queryable, credential: CredentialRow, actor: { kind: 'user' | 'agent'; id: string }): Promise<boolean> {
    if (credential.storage !== 'anthropic_vault') return false;
    await this.archive(db, credential, actor);
    await db.query('UPDATE credentials SET anthropic_vault_id = NULL, anthropic_credential_id = NULL WHERE id = $1', [credential.id]);
    return Boolean(credential.anthropic_vault_id && credential.anthropic_credential_id);
  }

  /** The keys of the credentials in Runbook's vaults (from its own rows), by vault. */
  private async ownedKeys(vaultIds: string[]): Promise<Map<string, VaultKey[]>> {
    const { rows } = await this.d.pool.query<{ anthropic_vault_id: string; type: string; config: unknown; anthropic_secret_name: string | null }>(
      `SELECT anthropic_vault_id, type, config, anthropic_secret_name FROM credentials
       WHERE anthropic_vault_id = ANY($1::text[]) AND status <> 'revoked' AND deleted_at IS NULL`, [vaultIds]);
    const keys = new Map<string, VaultKey[]>();
    for (const row of rows) {
      const key = credentialKey(row.type, row.config, row.anthropic_secret_name);
      if (key) keys.set(row.anthropic_vault_id, [...keys.get(row.anthropic_vault_id) ?? [], key]);
    }
    return keys;
  }

  /** The provider's vaults: Runbook's (owned or linked) and those it could link, metadata and keys only. */
  async list(providerId: unknown): Promise<{ items: ListedVault[] }> {
    if (typeof providerId !== 'string' || !ID.test(providerId)) throw new VaultError(400, 'anthropic.invalid', 'invalid provider_id');
    const client = await this.client(providerId);
    const remote = await client.listVaults().catch(this.failed('vault.list'));
    const { rows: known } = await this.d.pool.query<VaultRow>(
      `SELECT id, provider_id, project_id, kind, name, display_name, projects, credential_count, credentials FROM anthropic_vaults
       WHERE provider_id = $1 AND archived_at_ms IS NULL ORDER BY kind, project_id, name`, [providerId]);
    const owned = await this.ownedKeys(known.filter((row) => row.kind === 'owned').map((row) => row.id));
    const items: ListedVault[] = [];
    for (const vault of remote) {
      const mine = known.find((row) => row.id === vault.id);
      const credentials = (await client.listCredentials(vault.id).catch(this.failed('credential.list')))
        .map(({ metadata: _metadata, ...credential }) => credential);
      items.push({ id: vault.id, name: mine?.name ?? null, display_name: vault.display_name, kind: mine?.kind ?? 'linkable',
        linked: Boolean(mine), project_id: mine?.project_id ?? null, projects: mine?.kind === 'linked' ? mine.projects : [],
        credential_count: credentials.length, credentials,
        keys: mine?.kind === 'owned' ? owned.get(vault.id) ?? []
          : credentials.map(metadataKey).filter((key): key is VaultKey => key !== null) });
    }
    return { items };
  }

  private async nameTaken(providerId: string, name: string, projects: string[], except?: string): Promise<boolean> {
    const { rowCount } = await this.d.pool.query(
      `SELECT 1 FROM anthropic_vaults WHERE provider_id = $1 AND name = $2 AND archived_at_ms IS NULL AND id IS DISTINCT FROM $4
         AND ((kind = 'owned' AND project_id = ANY($3::text[])) OR (kind = 'linked' AND projects ?| $3::text[])) LIMIT 1`,
      [providerId, name, projects, except ?? null]);
    return Boolean(rowCount);
  }

  /** An owner adds a named vault to a project (`POST /anthropic/vaults`). */
  async createNamed(body: unknown, claims: UserAssertionClaims): Promise<ListedVault> {
    const { provider_id: providerId, project_id: projectId, name } = (body ?? {}) as Record<string, unknown>;
    if (typeof providerId !== 'string' || !ID.test(providerId) || typeof projectId !== 'string' || !ID.test(projectId) ||
        typeof name !== 'string' || !VAULT_NAME.test(name)) throw new VaultError(400, 'anthropic.invalid', 'invalid vault');
    if (await this.nameTaken(providerId, name, [projectId]) ||
        (await this.d.pool.query(`SELECT 1 FROM anthropic_vaults WHERE kind = 'linked' AND provider_id = $1 AND name = $2
          AND archived_at_ms IS NULL`, [providerId, name])).rowCount) {
      throw new VaultError(409, 'anthropic.vault_name_taken', `the project already has a vault named ${name}`);
    }
    const client = await this.client(providerId);
    const id = await withTransaction(this.d.pool, async (db) => {
      await AnthropicVaultService.lockVault(db, providerId, projectId, name);
      return this.createOwned(client, providerId, projectId, name);
    });
    await audit(this.d.pool, { actor: { kind: 'user', id: claims.user_id }, action: 'anthropic.vault_created',
      resource_type: 'anthropic_vault', resource_id: id, group_id: null, runner_id: null,
      detail: { provider_id: providerId, project_id: projectId, name } });
    return { id, name, display_name: `runbook-${projectId}-${name}`, kind: 'owned', linked: true, project_id: projectId,
      projects: [], credential_count: 0, credentials: [], keys: [] };
  }

  private static projects(value: unknown): string[] {
    if (!Array.isArray(value) || !value.length || value.length > 100 ||
        value.some((project) => typeof project !== 'string' || !ID.test(project)) || new Set(value).size !== value.length) {
      throw new VaultError(400, 'anthropic.invalid', 'projects must list the projects that may use the vault');
    }
    return value as string[];
  }

  private static requireOwner(claims: UserAssertionClaims) {
    if (claims.org_role !== 'owner') throw new VaultError(403, 'auth.denied', 'only an org owner links, renames or shares a linked vault');
  }

  /** An org owner links a vault made in the Claude Console, names it and shares it with projects. */
  async link(body: unknown, claims: UserAssertionClaims): Promise<ListedVault> {
    AnthropicVaultService.requireOwner(claims);
    const { provider_id: providerId, vault_id: vaultId, name } = (body ?? {}) as Record<string, unknown>;
    if (typeof providerId !== 'string' || !ID.test(providerId) || typeof vaultId !== 'string' || !ID.test(vaultId) ||
        typeof name !== 'string' || !VAULT_NAME.test(name) || name === DEFAULT_VAULT) {
      throw new VaultError(400, 'anthropic.invalid', 'invalid vault link (`default` is reserved for each project\'s own vault)');
    }
    const projects = AnthropicVaultService.projects((body as Record<string, unknown>).projects);
    const { rows: [existing] } = await this.d.pool.query<{ kind: string }>('SELECT kind FROM anthropic_vaults WHERE id = $1', [vaultId]);
    if (existing?.kind === 'owned') throw new VaultError(409, 'anthropic.vault_owned', 'the vault is already Runbook\'s');
    if (await this.nameTaken(providerId, name, projects, vaultId) ||
        (await this.d.pool.query(`SELECT 1 FROM anthropic_vaults WHERE kind = 'linked' AND provider_id = $1 AND name = $2
          AND archived_at_ms IS NULL AND id <> $3`, [providerId, name, vaultId])).rowCount) {
      throw new VaultError(409, 'anthropic.vault_name_taken', `a vault named ${name} is already available to one of those projects`);
    }
    const client = await this.client(providerId);
    const vault = (await client.listVaults().catch(this.failed('vault.list'))).find((item) => item.id === vaultId);
    if (!vault || vault.metadata.runbook_managed === 'true') {
      throw new VaultError(404, 'anthropic.vault_not_found', 'no such Console vault for this provider');
    }
    const credentials = (await client.listCredentials(vaultId).catch(this.failed('credential.list')))
      .map(({ metadata: _metadata, ...credential }) => credential);
    await this.d.pool.query(`INSERT INTO anthropic_vaults (id, provider_id, project_id, kind, name, display_name, projects,
        credential_count, credentials, created_at_ms) VALUES ($1, $2, NULL, 'linked', $3, $4, $5, $6, $7, $8)
      ON CONFLICT (id) DO UPDATE SET provider_id = EXCLUDED.provider_id, name = EXCLUDED.name, display_name = EXCLUDED.display_name,
        projects = EXCLUDED.projects, credential_count = EXCLUDED.credential_count, credentials = EXCLUDED.credentials,
        archived_at_ms = NULL
      WHERE anthropic_vaults.kind = 'linked'`,
    [vaultId, providerId, name, vault.display_name, JSON.stringify(projects), credentials.length, JSON.stringify(credentials),
      this.d.now().getTime()]);
    await audit(this.d.pool, {
      actor: { kind: 'user', id: claims.user_id }, action: 'anthropic.vault_linked', resource_type: 'anthropic_vault',
      resource_id: vaultId, group_id: null, runner_id: null,
      detail: { provider_id: providerId, name, projects, credential_count: credentials.length },
    });
    return { id: vaultId, name, display_name: vault.display_name, kind: 'linked', linked: true, project_id: null, projects,
      credential_count: credentials.length, credentials,
      keys: credentials.map(metadataKey).filter((key): key is VaultKey => key !== null) };
  }

  /** Rename an owned vault, or rename / reshare a linked one (`PATCH /anthropic/vaults/{vault_id}`). */
  async updateVault(vaultId: string, body: unknown, claims: UserAssertionClaims): Promise<void> {
    const input = (body ?? {}) as Record<string, unknown>;
    await withTransaction(this.d.pool, async (db) => {
      const { rows: [found] } = await db.query<VaultRow>('SELECT * FROM anthropic_vaults WHERE id = $1 AND archived_at_ms IS NULL', [vaultId]);
      if (!found) throw new VaultError(404, 'anthropic.vault_not_found', 'no such vault');
      if (Object.keys(input).some((key) => key !== 'name' && key !== 'projects') ||
          (input.name !== undefined && (typeof input.name !== 'string' || !VAULT_NAME.test(input.name))) ||
          (found.kind === 'owned' && input.projects !== undefined) ||
          (found.kind === 'linked' && input.name === DEFAULT_VAULT)) {
        throw new VaultError(400, 'anthropic.invalid', 'invalid vault change (`default` is reserved for each project\'s own vault)');
      }
      const name = (input.name as string | undefined) ?? found.name;
      if (found.kind === 'owned') {
        // Writes to this vault (and to a vault of the new name) wait, and so does this rename for them.
        for (const lockName of [...new Set([found.name, name])].sort()) {
          await AnthropicVaultService.lockVault(db, found.provider_id, found.project_id!, lockName);
        }
      }
      const { rows: [vault] } = await db.query<VaultRow>('SELECT * FROM anthropic_vaults WHERE id = $1 AND archived_at_ms IS NULL', [vaultId]);
      if (!vault) throw new VaultError(404, 'anthropic.vault_not_found', 'no such vault');
      // A linked vault is the org owner's to rename or reshare, as the Vaults page offers it.
      if (vault.kind === 'linked') AnthropicVaultService.requireOwner(claims);
      const projects = input.projects === undefined ? (vault.kind === 'owned' ? [vault.project_id!] : vault.projects)
        : AnthropicVaultService.projects(input.projects);
      if (await this.nameTaken(vault.provider_id, name, projects, vault.id) || (vault.kind === 'linked' &&
          (await db.query(`SELECT 1 FROM anthropic_vaults WHERE kind = 'linked' AND provider_id = $1 AND name = $2
            AND archived_at_ms IS NULL AND id <> $3`, [vault.provider_id, name, vault.id])).rowCount)) {
        throw new VaultError(409, 'anthropic.vault_name_taken', `a vault named ${name} is already available to that project`);
      }
      if (vault.kind === 'owned' && name !== vault.name) {
        if (vault.name === DEFAULT_VAULT) throw new VaultError(409, 'anthropic.vault_default', 'the default vault keeps its name');
        const client = await this.client(vault.provider_id, db);
        // Anthropic's copy of the name follows, so a lost create of a new vault with the old name never finds this one.
        await client.renameVault(vault.id, `runbook-${vault.project_id}-${name}`.slice(0, 255), { runbook_vault_name: name })
          .catch(this.failed('vault.update'));
      }
      await db.query(`UPDATE anthropic_vaults SET name = $2, projects = $3,
          display_name = CASE WHEN kind = 'owned' THEN $4 ELSE display_name END WHERE id = $1`,
      [vault.id, name, JSON.stringify(vault.kind === 'linked' ? projects : []), `runbook-${vault.project_id}-${name}`.slice(0, 255)]);
      await audit(db, { actor: { kind: 'user', id: claims.user_id }, action: 'anthropic.vault_updated',
        resource_type: 'anthropic_vault', resource_id: vault.id, group_id: null, runner_id: null,
        detail: { name, ...(vault.kind === 'linked' && { projects }) } });
    });
  }

  /**
   * Archive an owned vault (only when empty; archived at Anthropic too) or
   * unlink a linked one (Runbook forgets it; nothing is sent to Anthropic).
   */
  async removeVault(vaultId: string, claims: UserAssertionClaims): Promise<void> {
    await withTransaction(this.d.pool, async (db) => {
      const { rows: [found] } = await db.query<VaultRow>('SELECT * FROM anthropic_vaults WHERE id = $1 AND archived_at_ms IS NULL', [vaultId]);
      if (!found) throw new VaultError(404, 'anthropic.vault_not_found', 'no such vault');
      // An owned vault's writes hold its lock: archiving waits for them, and they wait for it.
      if (found.kind === 'owned') await AnthropicVaultService.lockVault(db, found.provider_id, found.project_id!, found.name);
      const { rows: [row] } = await db.query<VaultRow>('SELECT * FROM anthropic_vaults WHERE id = $1 AND archived_at_ms IS NULL', [vaultId]);
      if (!row) throw new VaultError(404, 'anthropic.vault_not_found', 'no such vault');
      if (row.kind === 'owned') {
        const { rowCount } = await db.query(
          `SELECT 1 FROM credentials WHERE anthropic_vault_id = $1 AND status <> 'revoked' AND deleted_at IS NULL LIMIT 1`, [vaultId]);
        if (rowCount || row.credential_count > 0) {
          throw new VaultError(409, 'anthropic.vault_not_empty', 'revoke the vault\'s credentials before archiving it');
        }
        const client = await this.client(row.provider_id, db);
        await client.archiveVault(vaultId).catch((error: unknown) => {
          if (status(error) !== 404) this.failed('vault.archive')(error);
        });
      } else {
        AnthropicVaultService.requireOwner(claims);
      }
      await db.query('UPDATE anthropic_vaults SET archived_at_ms = $2 WHERE id = $1', [vaultId, this.d.now().getTime()]);
      await audit(db, {
        actor: { kind: 'user', id: claims.user_id }, action: row.kind === 'owned' ? 'anthropic.vault_archived' : 'anthropic.vault_unlinked',
        resource_type: 'anthropic_vault', resource_id: vaultId, group_id: null, runner_id: null, detail: {},
      });
    });
  }
}

/** `secret` / `api-key` → `environment_variable`: limited to any listed hosts, header-only unless the owner chose body too. */
export function environmentVariable(credential: Pick<CredentialRow, 'anthropic_secret_name' | 'anthropic_inject_body'>,
  hosts: string[], value: string): VaultCredentialAuth {
  return { type: 'environment_variable', secret_name: String(credential.anthropic_secret_name), secret_value: value,
    networking: hosts.length ? { type: 'limited', allowed_hosts: [...hosts] } : { type: 'unrestricted' },
    injection_location: { header: true, body: credential.anthropic_inject_body === true } };
}
