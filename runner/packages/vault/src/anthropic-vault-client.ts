// The vault process's Managed Agents vault client (design §6.6). It reaches
// Anthropic as the coordinator does (`@runbook/runner-anthropic/platform`):
// the Claude API with the provider's key, which the vault opens itself and
// never hands out, or Claude on Google Cloud with the pod's Google identity
// (Application Default Credentials). Only the vault process calls it; it
// returns IDs and metadata, never a secret.
//
// The default Anthropic workspace is never used: a Claude API client names
// the provider's workspace on every request, and before its first call for a
// key and workspace the client confirms the key belongs to it (the
// coordinator's `verifyWorkspace`). A missing or default workspace, or a key
// from another one, is refused (422 `provider.anthropic_*`) before anything
// reaches a vault.
import { createHash } from 'node:crypto';
import type Anthropic from '@anthropic-ai/sdk';
import {
  CLAUDE_API_BASE_URL, claudeApiPlatform, cloneClient, googleCloudPlatform, verifyWorkspace, WORKSPACE_ID, type MaPlatform,
} from '@runbook/runner-anthropic/platform';
import { AnthropicRunnerError } from '@runbook/runner-anthropic/types';
import { VaultError } from './errors.ts';

/**
 * Each SDK call's deadline: below runner-api's 27 s relay timeout, with room
 * for the lookup after a lost create and the MCP tool discovery.
 */
export const VAULT_SDK_TIMEOUT_MS = 8_000;
const silent = { debug() {}, info() {}, warn() {}, error() {} };

/** How the vault reaches a provider's Managed Agents API. */
export type AnthropicVaultAuth =
  | { kind: 'api-key'; apiKey: string; endpoint?: string | null; workspaceId?: string | null }
  | { kind: 'google'; project: string; workspaceId: string };

/** Transport settings for tests (never read from the process environment). */
export interface AnthropicVaultPlatform {
  /** Claude on Google Cloud only: the full invoke base URL. */
  googleBaseURL?: string;
  /** A Google access token; defaults to Application Default Credentials. */
  tokenProvider?: () => Promise<string>;
  fetch?: typeof fetch;
}

/** The `auth` block of a vault credential create (secret fields included; built only inside the vault process). */
export type VaultCredentialAuth =
  | { type: 'static_bearer'; mcp_server_url: string; token: string }
  | { type: 'mcp_oauth'; mcp_server_url: string; access_token: string; expires_at?: string;
    refresh?: { refresh_token: string; client_id: string; token_endpoint: string; scope?: string; resource?: string;
      token_endpoint_auth: { type: 'none' } | { type: 'client_secret_basic' | 'client_secret_post'; client_secret: string } } }
  | { type: 'environment_variable'; secret_name: string; secret_value: string;
    networking: { type: 'limited'; allowed_hosts: string[] } | { type: 'unrestricted' }; injection_location: { header: boolean; body: boolean } };

/** The `auth` block of a vault credential update: the new secret only (keys are immutable). */
export type VaultCredentialUpdate =
  | { type: 'static_bearer'; token: string }
  | { type: 'mcp_oauth'; access_token: string; expires_at?: string;
    refresh?: { refresh_token?: string; scope?: string;
      token_endpoint_auth?: { type: 'client_secret_basic' | 'client_secret_post'; client_secret: string } } }
  | { type: 'environment_variable'; secret_value: string };

/** A vault credential's metadata: what Runbook may show of a linked vault. */
export interface VaultCredentialMetadata {
  id: string;
  display_name: string | null;
  type: string;
  mcp_server_url?: string;
  secret_name?: string;
  /** The credential's own metadata (Runbook's: `runbook_credential_id`). Not shown for linked vaults. */
  metadata?: Record<string, string>;
  /** OAuth only: the client the refresh block names (immutable at Anthropic). */
  client_id?: string;
  /** Archived at Anthropic (for instance in the Console). */
  archived?: boolean;
}

export interface VaultMetadata {
  id: string;
  display_name: string;
  metadata: Record<string, string>;
}

export interface AnthropicVaults {
  createVault(displayName: string, metadata: Record<string, string>): Promise<VaultMetadata>;
  /** Renames a vault: its display name and Runbook's name in its metadata. */
  renameVault(vaultId: string, displayName: string, metadata?: Record<string, string>): Promise<void>;
  archiveVault(vaultId: string): Promise<void>;
  createCredential(vaultId: string, body: { display_name: string; auth: VaultCredentialAuth; metadata?: Record<string, string> }): Promise<{ id: string }>;
  updateCredential(vaultId: string, credentialId: string, auth: VaultCredentialUpdate): Promise<{ id: string }>;
  archiveCredential(vaultId: string, credentialId: string): Promise<void>;
  /** A credential's metadata, or null when Anthropic has no such credential (404). */
  retrieveCredential(vaultId: string, credentialId: string): Promise<VaultCredentialMetadata | null>;
  listVaults(): Promise<VaultMetadata[]>;
  /** Active credentials' metadata only: the API never returns secrets. */
  listCredentials(vaultId: string): Promise<VaultCredentialMetadata[]>;
}

/**
 * The SDK client the vault process uses: the platform's client with logging
 * and OpenTelemetry tracing off whatever the environment says
 * (`ANTHROPIC_LOG`, `ANTHROPIC_OPEN_TELEMETRY*`), no automatic retries (a
 * create is never repeated blindly: see `AnthropicVaultService`), and a
 * short deadline.
 */
export function vaultSdkClient(auth: AnthropicVaultAuth, platform: AnthropicVaultPlatform = {}): Anthropic {
  const base: Anthropic = auth.kind === 'api-key'
    ? claudeApiPlatform({ apiKey: auth.apiKey, baseURL: auth.endpoint ?? CLAUDE_API_BASE_URL,
      ...(auth.workspaceId && WORKSPACE_ID.test(auth.workspaceId) && { workspaceId: auth.workspaceId }),
      ...(platform.fetch && { fetch: platform.fetch }) }).client()
    : googleCloudPlatform({ project: auth.project, workspaceId: auth.workspaceId,
      ...(platform.tokenProvider && { tokenProvider: platform.tokenProvider }),
      ...(platform.googleBaseURL && { baseURL: platform.googleBaseURL }),
      ...(platform.fetch && { fetch: platform.fetch }) }).client();
  return cloneClient(base, { logLevel: 'off', logger: silent, openTelemetry: { traces: false, propagation: false },
    maxRetries: 0, timeout: VAULT_SDK_TIMEOUT_MS });
}

/** Keys (by hash) whose workspace was confirmed, until when: a key is checked again after five minutes. */
const confirmed = new Map<string, number>();
const CONFIRMED_MS = 5 * 60_000;

/** Refuses a provider whose workspace is missing, the default one, or not its key's (once per key and workspace). */
async function confirmWorkspace(auth: AnthropicVaultAuth, client: Anthropic): Promise<void> {
  const workspace = auth.workspaceId ?? undefined;
  const provider = auth.kind === 'google'
    ? { type: 'anthropic-google-cloud' as const, ...(workspace && { workspace_id: workspace }) }
    : { type: 'anthropic-api' as const, ...(workspace && { workspace_id: workspace }) };
  const reach: MaPlatform = { kind: auth.kind === 'google' ? 'google-cloud' : 'claude-api', client: () => client,
    workAuth: () => { throw new Error('not a work client'); } };
  const id = auth.kind === 'api-key'
    ? createHash('sha256').update(`${auth.apiKey}\0${auth.endpoint ?? ''}\0${workspace ?? ''}`).digest('hex') : undefined;
  const now = Date.now();
  if (id && (confirmed.get(id) ?? 0) > now) return;
  try {
    await verifyWorkspace(reach, provider);
  } catch (error) {
    if (error instanceof AnthropicRunnerError && error.code.startsWith('provider.anthropic_')) {
      throw new VaultError(422, error.code, error.message);
    }
    throw error;
  }
  if (!id) return;
  for (const [key, until] of confirmed) if (until <= now) confirmed.delete(key);
  confirmed.set(id, now + CONFIRMED_MS);
}

export function anthropicVaults(auth: AnthropicVaultAuth, platform: AnthropicVaultPlatform = {}): AnthropicVaults {
  const client = vaultSdkClient(auth, platform);
  let ready: Promise<void> | undefined;
  /** Before the first call: the provider's workspace is named, not the default, and its key's. */
  const ensure = () => (ready ??= confirmWorkspace(auth, client));
  const vaults = client.beta.vaults;
  return {
    async createVault(displayName, metadata) {
      await ensure();
      const vault = await vaults.create({ display_name: displayName, metadata });
      return { id: vault.id, display_name: vault.display_name, metadata: vault.metadata };
    },
    async renameVault(vaultId, displayName, metadata) {
      await ensure();
      await vaults.update(vaultId, { display_name: displayName, ...(metadata && { metadata }) });
    },
    async archiveVault(vaultId) {
      await ensure();
      await vaults.archive(vaultId);
    },
    async createCredential(vaultId, body) {
      await ensure();
      const created = await vaults.credentials.create(vaultId, body);
      return { id: created.id };
    },
    async updateCredential(vaultId, credentialId, update) {
      await ensure();
      const updated = await vaults.credentials.update(credentialId, { vault_id: vaultId, auth: update });
      return { id: updated.id };
    },
    async archiveCredential(vaultId, credentialId) {
      await ensure();
      await vaults.credentials.archive(credentialId, { vault_id: vaultId });
    },
    async retrieveCredential(vaultId, credentialId) {
      await ensure();
      try {
        return metadataOf(await vaults.credentials.retrieve(credentialId, { vault_id: vaultId }));
      } catch (error) {
        if ((error as { status?: unknown }).status === 404) return null;
        throw error;
      }
    },
    async listVaults() {
      await ensure();
      const out: VaultMetadata[] = [];
      for await (const vault of vaults.list()) {
        if (!vault.archived_at) out.push({ id: vault.id, display_name: vault.display_name, metadata: vault.metadata });
      }
      return out;
    },
    async listCredentials(vaultId) {
      await ensure();
      const out: VaultCredentialMetadata[] = [];
      for await (const credential of vaults.credentials.list(vaultId)) {
        if (!credential.archived_at) out.push(metadataOf(credential));
      }
      return out;
    },
  };
}

function metadataOf(credential: Awaited<ReturnType<Anthropic['beta']['vaults']['credentials']['retrieve']>>): VaultCredentialMetadata {
  const { auth: a } = credential;
  return { id: credential.id, display_name: credential.display_name ?? null, type: a.type,
    ...('mcp_server_url' in a && { mcp_server_url: a.mcp_server_url }),
    ...('secret_name' in a && { secret_name: a.secret_name }),
    ...(a.type === 'mcp_oauth' && a.refresh && { client_id: a.refresh.client_id }),
    metadata: credential.metadata ?? {}, ...(credential.archived_at && { archived: true }) };
}
