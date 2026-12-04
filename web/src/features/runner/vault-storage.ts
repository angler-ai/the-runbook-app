// Anthropic vault storage (design §6.6), the shapes and rules the web app
// shares: runner-api's `GET /anthropic/vaults` items, vault names, and the
// credential types a vault can hold.
import type { Credential } from './Credentials';

/** Managed Agents allows 20 active credentials per vault. */
export const VAULT_LIMIT = 20;
export const DEFAULT_VAULT = 'default';

/** A Console vault credential's metadata: never a value. */
export interface VaultCredentialMetadata {
  id: string;
  display_name?: string | null;
  type?: string;
  mcp_server_url?: string;
  secret_name?: string;
  client_id?: string;
}

/** One vault of a provider, as the vault process lists it (metadata only). */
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
  keys?: { type: string; value: string }[];
}

/** The Runbook credential types a Managed Agents vault can hold. */
export const VAULT_STORAGE_TYPES = ['mcp-bearer', 'mcp-oauth', 'secret', 'api-key'] as const;

export function vaultStorable(type: string | undefined) {
  return (VAULT_STORAGE_TYPES as readonly string[]).includes(type ?? '');
}

/** `secret` and `api-key` become environment variables, which self-hosted sandboxes can't use. */
export function environmentVariableType(type: string | undefined) {
  return type === 'secret' || type === 'api-key';
}

/**
 * Why a vault name can't be used, or undefined. A runbook's `vaults` list
 * names vaults with 1 to 40 lowercase letters, digits or `-`; `default` is
 * each project's own vault.
 */
export function vaultNameProblem(name: string, kind: 'owned' | 'linked') {
  if (!/^[a-z0-9][a-z0-9-]{0,39}$/.test(name))
    return 'Use 1 to 40 lowercase letters, digits or -, starting with a letter or digit.';
  if (name === DEFAULT_VAULT)
    return kind === 'linked'
      ? 'default is reserved for each project’s own vault. Choose another name.'
      : 'Every project already has a default vault, created on first use.';
  return undefined;
}

/** What a vault credential row in runner-api carries besides the Runbook fields. */
export interface VaultFields {
  storage?: 'runbook' | 'anthropic_vault';
  provider_id?: string | null;
  anthropic_vault_name?: string | null;
  anthropic_vault_id?: string | null;
  anthropic_credential_id?: string | null;
  anthropic_secret_name?: string | null;
  anthropic_inject_body?: boolean;
  anthropic_tools_status?: 'discovered' | 'unknown' | null;
  anthropic_tools?: { name: string }[] | null;
}

export function inAnthropicVault(credential: Pick<Credential, 'storage'> | undefined) {
  return credential?.storage === 'anthropic_vault';
}

/** Vault errors with what to do next (the server's own messages are terse). */
export const VAULT_ERROR_MESSAGES: Record<string, string> = {
  'anthropic.vault_full':
    'This vault already holds 20 credentials, the most Anthropic allows. Choose another vault, or create one under Vaults.',
  'credential.anthropic_vault_duplicate':
    'This vault already holds a credential for the same MCP server URL or secret name. Use that credential, or choose another vault.',
  'anthropic.vault_outcome_unknown':
    'Anthropic didn’t confirm whether the secret was stored. Enter the secret again under Rotate and save to retry: Runbook finds any copy it made instead of adding a second one. Or revoke the credential, which clears any copy.',
  'catalog.anthropic_vault_credential':
    'An MCP server stored in an Anthropic vault needs a credential there for its URL: one stored in a project’s vault, or one in a linked Console vault shared with the project. Link the Console vault that holds it under Vaults, or store its credential in an Anthropic vault. A server stored in Runbook can’t use a vault credential.',
  'credential.anthropic_vault_cleanup_pending':
    'A copy of the secret may still be in the Anthropic vault, so the credential isn’t revoked yet. Choose Retry revoke: the revoke clears that copy once Anthropic answers.',
  'credential.anthropic_vault_missing':
    'The credential is gone from its Anthropic vault, perhaps archived in the Claude Console. Revoke it and create it again.',
  'credential.anthropic_vault_immutable':
    'The project, URL, secret name and hosts are fixed once the secret is in an Anthropic vault. Revoke and re-create to change them.',
  'credential.anthropic_vault_write_pending':
    'A write to the Anthropic vault may have left a copy, so the project, URL and hosts stay as they are for now. Enter the secret again under Rotate and save, or revoke the credential, which clears any copy.',
  'credential.anthropic_unrestricted_ack_required':
    'Acknowledge that the agent can send the secret value anywhere the sandbox can reach.',
  'credential.anthropic_unrestricted_forbidden':
    'Only an admin of the vault’s project can enable unrestricted networking in a Runbook browser session.',
  'credential.anthropic_vault_sharing':
    'A credential in an Anthropic vault is shared with exactly one project: the one whose vault holds it.',
  'credential.anthropic_vault_provider':
    'Anthropic vault storage needs a Claude API or Claude on Google Cloud provider. Add one under Models.',
  'credential.anthropic_vault_invalid':
    'Anthropic vaults support OAuth clients that use none, client_secret_basic or client_secret_post.',
  'anthropic.vault_unavailable':
    'The Anthropic vault is unavailable or refused the request. Nothing was stored. Try again later.',
  'anthropic.vault_not_found':
    'The project has no vault with that name. Create it under Vaults, or choose another vault.',
  'anthropic.vault_name_taken':
    'A vault with that name is already available to this project. Choose another name.',
  'anthropic.vault_not_empty': 'Revoke the vault’s credentials before archiving it.',
  'anthropic.vault_default': 'The default vault keeps its name.',
  'anthropic.vault_owned': 'That vault is already one of Runbook’s project vaults.',
  'anthropic.vault_conflict': 'Another change to this vault happened at the same time. Try again.',
  'provider.anthropic_default_workspace':
    'The provider must name its own Anthropic workspace (wrkspc_…), never the default workspace. Set its workspace ID under Models. Nothing was stored.',
  'provider.anthropic_vault_in_use':
    'This provider holds Anthropic vaults or vault credentials, so its type, workspace, endpoint and project stay as they are and it can’t be deleted. Revoke its vault credentials and archive or unlink its vaults first. You can still replace its Claude API key with another key from the same workspace.',
  'provider.anthropic_workspace_mismatch':
    'The provider’s Claude API key belongs to another workspace. Use a key from the provider’s workspace, or correct its workspace ID under Models. Nothing was stored.',
  'provider.anthropic_workspace_unverified':
    'Anthropic didn’t say which workspace the provider’s key belongs to, so nothing was stored. Check the provider’s endpoint under Models.',
  'catalog.tools_unknown':
    'This server’s tools are unknown: they couldn’t be listed when the secret was written. Reconnect, or replace the token, to discover them again.',
};

/** The vault's revoke couldn't clear a possible copy yet: retrying the revoke finishes it. */
export const CLEANUP_PENDING = 'credential.anthropic_vault_cleanup_pending';

/** At most 16 bare host names for an environment-variable vault credential (Managed Agents). */
export function vaultHostsProblem(hosts: unknown) {
  if (!Array.isArray(hosts)) return undefined;
  if (hosts.some((host) => String(host).includes(':')))
    return 'Enter each host without a port: Anthropic vaults allow host names only.';
  if (hosts.length > 16) return 'An Anthropic vault credential can reach at most 16 hosts.';
  return undefined;
}
