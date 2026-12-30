import {reviewDigest} from '@runbook/runner-shared/config-review';
import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type pg from 'pg';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { AWS_KEYS } from '@runbook/runner-shared/aws-services';
import { bindingHash } from '@runbook/runner-shared/binding';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { CREDENTIAL_TYPES, validateCredentialConfig, type CredentialType } from '@runbook/runner-shared/credential-types';
import { withTransaction } from '@runbook/runner-shared/db';
import { HttpError } from '@runbook/runner-shared/http';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import { audit } from './audit.ts';
import { VaultError } from './errors.ts';
import { sharedWith } from './policy.ts';
import { credentialKey, DEFAULT_VAULT, soleProject, VAULT_NAME } from './anthropic-vaults.ts';
import type { OAuthAccessService } from './oauth/access.ts';
import { record } from './types/common.ts';
import { canonicalGroups, credentialBinding } from './types/index.ts';

function invalid(): never {
  throw new HttpError(400, 'credential.invalid', 'invalid credential configuration');
}

export function credentialInput(body: unknown): Record<string, unknown> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) invalid();
  const input = body as Record<string, unknown>;
  if (('request_policy' in input && ('config' in input || !input.request_policy)) || Object.keys(input).some((key) => !['name', 'type', 'config', 'request_policy', 'groups', 'sharing', 'label', 'unrestricted_ack', ...ANTHROPIC_FIELDS].includes(key)) ||
      findSecretShapedValues(input).some((finding) =>
        !(finding.path === 'config.client_id' && finding.reason === 'high-entropy'))) invalid();
  return input;
}

/** Design §6.6: where a credential's secret lives, and how an Anthropic vault credential is shaped. */
const ANTHROPIC_FIELDS = ['storage', 'provider_id', 'secret_name', 'inject_body', 'vault_name'];
/** The Runbook types a Managed Agents vault credential can hold. */
export const ANTHROPIC_VAULT_TYPES = ['mcp-bearer', 'mcp-oauth', 'secret', 'api-key'] as const;
const ENV_NAME = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
/** Managed Agents accepts at most 16 bare host names per environment-variable credential. */
const MAX_VAULT_HOSTS = 16;

interface AnthropicStorage {
  storage: 'runbook' | 'anthropic_vault';
  provider_id: string | null;
  anthropic_secret_name: string | null;
  anthropic_inject_body: boolean;
  anthropic_vault_name: string | null;
}

/**
 * The storage fields of a credential write. Set at create and fixed after it:
 * the secret's place at Anthropic (provider, vault, key) follows from them.
 */
async function anthropicStorage(client: pg.PoolClient, change: Record<string, unknown>, type: string, config: Record<string, unknown>,
  current?: AnthropicStorage & { anthropic_credential_id: string | null }): Promise<AnthropicStorage> {
  const given = ANTHROPIC_FIELDS.some((key) => change[key] !== undefined);
  if (current) {
    const same = (change.storage === undefined || change.storage === current.storage) &&
      (change.provider_id === undefined || change.provider_id === current.provider_id) &&
      (change.secret_name === undefined || change.secret_name === current.anthropic_secret_name) &&
      (change.inject_body === undefined || change.inject_body === current.anthropic_inject_body) &&
      (change.vault_name === undefined || change.vault_name === current.anthropic_vault_name);
    if (!same) {
      throw new HttpError(409, 'credential.anthropic_vault_immutable',
        'storage, provider and Anthropic vault options are fixed when the credential is created');
    }
    return current;
  }
  if (!given || change.storage === 'runbook') {
    if (given && Object.keys(change).some((key) => ANTHROPIC_FIELDS.includes(key) && key !== 'storage')) invalid();
    return { storage: 'runbook', provider_id: null, anthropic_secret_name: null, anthropic_inject_body: false, anthropic_vault_name: null };
  }
  if (type === AWS_KEYS) {
    throw new HttpError(422, 'credential.anthropic_vault_type',
      "AWS keys can't be stored in an Anthropic vault: the Runbook gateway signs the requests. Use Runbook storage.");
  }
  if (change.storage !== 'anthropic_vault' || !(ANTHROPIC_VAULT_TYPES as readonly string[]).includes(type) ||
      typeof change.provider_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(change.provider_id) ||
      config.secret_source !== undefined ||
      (change.vault_name !== undefined && (typeof change.vault_name !== 'string' || !VAULT_NAME.test(change.vault_name))) ||
      (change.inject_body !== undefined && typeof change.inject_body !== 'boolean')) invalid();
  const environment = type === 'secret' || type === 'api-key';
  if (environment) {
    const hosts = config.hosts as unknown[] | undefined;
    if (typeof change.secret_name !== 'string' || !ENV_NAME.test(change.secret_name) ||
        !Array.isArray(hosts) || hosts.length > MAX_VAULT_HOSTS ||
        hosts.some((host) => typeof host !== 'string' || host.includes(':'))) invalid();
  } else if (change.secret_name !== undefined || change.inject_body !== undefined) invalid();
  const { rowCount } = await client.query(
    `SELECT 1 FROM providers WHERE id = $1 AND type IN ('anthropic-api', 'anthropic-google-cloud')`, [change.provider_id]);
  if (!rowCount) {
    throw new HttpError(422, 'credential.anthropic_vault_provider', 'Anthropic vault storage needs a Claude API or Claude on Google Cloud provider');
  }
  return { storage: 'anthropic_vault', provider_id: change.provider_id,
    anthropic_secret_name: environment ? change.secret_name as string : null, anthropic_inject_body: change.inject_body === true,
    anthropic_vault_name: (change.vault_name as string | undefined) ?? DEFAULT_VAULT };
}

/**
 * The named vault an Anthropic vault credential goes to: it must exist in the
 * credential's project (`default` is created on first use), and hold no other
 * credential with the same key (MCP server URL or secret name).
 */
async function checkTargetVault(client: pg.PoolClient, id: string, type: string, config: unknown, storage: AnthropicStorage,
  projectId: string): Promise<void> {
  const name = storage.anthropic_vault_name ?? DEFAULT_VAULT;
  if (name !== DEFAULT_VAULT) {
    const { rowCount } = await client.query(`SELECT 1 FROM anthropic_vaults WHERE kind = 'owned' AND provider_id = $1
      AND project_id = $2 AND name = $3 AND archived_at_ms IS NULL`, [storage.provider_id, projectId, name]);
    if (!rowCount) throw new HttpError(422, 'anthropic.vault_not_found', `the project has no Anthropic vault named ${name}`);
  }
  const key = credentialKey(type, config, storage.anthropic_secret_name);
  const { rows } = await client.query<{ type: string; config: unknown; anthropic_secret_name: string | null }>(
    `SELECT type, config, anthropic_secret_name FROM credentials WHERE storage = 'anthropic_vault' AND id <> $1
       AND provider_id = $2 AND anthropic_vault_name = $3 AND sharing->'projects' = jsonb_build_array($4::text)
       AND status <> 'revoked' AND deleted_at IS NULL`, [id, storage.provider_id, name, projectId]);
  if (key && rows.some((row) => {
    const other = credentialKey(row.type, row.config, row.anthropic_secret_name);
    return other?.type === key.type && other.value === key.value;
  })) {
    throw new HttpError(409, 'credential.anthropic_vault_duplicate',
      `the vault ${name} already holds a credential for this ${key.type === 'secret_name' ? 'secret name' : 'MCP server URL'}`);
  }
}

export function credentialConfiguration(type: string, raw: unknown, groups: unknown, previous?: unknown) {
  if (!Object.hasOwn(CREDENTIAL_TYPES, type) || !raw || typeof raw !== 'object' || Array.isArray(raw)) invalid();
  const manifest = CREDENTIAL_TYPES[type as CredentialType];
  let config = record(raw);
  if (type === 'mcp-oauth') {
    const old = previous === undefined ? undefined : record(previous);
    if (old?.issuer && config !== old) {
      // The provider endpoints and client identity come from discovery and confirmation.
      for (const key of Object.keys(config)) {
        if (!['scopes', 'extra_parameters'].includes(key) && !isDeepStrictEqual(old[key], config[key])) invalid();
      }
      config = { ...old, ...config };
    } else if (!old?.issuer && Object.keys(config).some((key) => !manifest.configFields.some(({ name }) => name === key))) {
      invalid();
    }
    if (!config.issuer && config.registration_mode === 'dynamic' &&
        (config.client_id !== undefined || config.token_endpoint_auth_method !== undefined)) invalid();
  } else if (Object.keys(config).some((key) =>
    !(key === 'secret_source' && manifest.secretSources) && !manifest.configFields.some(({ name }) => name === key)) ||
      validateCredentialConfig(manifest.type, config).length) invalid();
  if (config.test && (typeof config.test !== 'object' || Array.isArray(config.test) ||
      Object.keys(config.test).some((key) => key !== 'method' && key !== 'path'))) invalid();
  try {
    const allowedGroups = canonicalGroups(groups);
    const binding = credentialBinding(type, config, allowedGroups);
    if (type === 'secret' && config.hosts === undefined) config = { ...config, hosts: [] };
    if (binding.secret_source !== undefined) config = { ...config, secret_source: binding.secret_source };
    return { manifest, config, groups: allowedGroups, binding, hash: bindingHash(type, binding) };
  } catch (error) {
    // These messages name the field, never its value.
    if (type === AWS_KEYS && error instanceof VaultError) throw new HttpError(400, 'credential.invalid', error.message);
    return invalid();
  }
}

export const exposedCredential = `id, name, type, scope, project_id, config, groups, sharing, label, label_initialized, status, delivery, secret_meta, oauth_status,
  storage, provider_id, anthropic_vault_id, anthropic_credential_id, anthropic_secret_name, anthropic_inject_body,
  anthropic_vault_name, anthropic_tools_status, anthropic_tools,
  (delivery ? 'proxy' AND type NOT IN ('google-identity', 'aws-keys') AND (type <> 'secret' OR COALESCE(config->'hosts' <> '[]'::jsonb, false))) AS placeholder_eligible,
  translate(rtrim(encode(binding_hash, 'base64'), '='), '+/', '-_') AS binding_hash`;

export function credentialProjects(sharing: unknown): 'none' | 'all' | string[] {
  const projects = (sharing as { projects?: unknown })?.projects;
  if (projects === 'none' || projects === 'all') return projects;
  if (!Array.isArray(projects) || projects.some((project) => typeof project !== 'string')) invalid();
  return projects as string[];
}

/** Classify the resulting metadata, including a PATCH that omits unchanged fields. */
export function unrestrictedAnthropicSecret(change: Record<string, unknown>, current?: CredentialDestination): boolean {
  const config = (change.config ?? current?.config) as { hosts?: unknown } | undefined;
  return (change.storage ?? current?.storage) === 'anthropic_vault' &&
    (change.type ?? current?.type) === 'secret' &&
    (config?.hosts === undefined || (Array.isArray(config.hosts) && config.hosts.length === 0));
}

export interface CredentialDestination {
  type: string;
  storage: string;
  config: unknown;
  sharing: unknown;
}

export { soleProject };

export function credentialAdmin(claims: UserAssertionClaims): boolean {
  return claims.principal === 'human' && claims.scopes.includes('runner:admin') &&
    (claims.org_role === 'owner' || claims.org_role === 'admin');
}

/** The creation checks for unrestricted networking, without throwing. */
export function isUnrestrictedProjectAdmin(claims: UserAssertionClaims, project: string | undefined): boolean {
  return Boolean(project) && claims.principal === 'human' && Boolean(claims.session_hash) &&
    claims.scopes.includes('runner:admin') && Object.hasOwn(claims.project_roles, project!) &&
    claims.project_roles[project!] === 'admin';
}

export function requireUnrestrictedProjectAdmin(claims: UserAssertionClaims, project: string | undefined) {
  if (!isUnrestrictedProjectAdmin(claims, project)) {
    throw new HttpError(403, 'credential.anthropic_unrestricted_forbidden',
      'Only a project admin in a Runbook browser session can enable unrestricted Anthropic vault networking.');
  }
}

export function canAdministerGoogle(claims: UserAssertionClaims, type: unknown, sharing: unknown): boolean {
  return type === 'google-identity' && isUnrestrictedProjectAdmin(claims, soleProject(sharing));
}

/**
 * Revoking must never be harder than enabling: the human project admin who
 * could enable an unrestricted Anthropic secret for its sole project can also
 * revoke or delete it, even though the row itself is org-scoped.
 */
export function canRevokeUnrestricted(claims: UserAssertionClaims, credential: CredentialDestination): boolean {
  return unrestrictedAnthropicSecret({ storage: credential.storage, type: credential.type, config: credential.config }) &&
    isUnrestrictedProjectAdmin(claims, soleProject(credential.sharing));
}

interface CredentialPolicyRow {
  id: string;
  name: string;
  type: string;
  config: unknown;
  groups: unknown;
  sharing: unknown;
  label: string;
  label_initialized: boolean;
  status: string;
  created_by: string | null;
  storage: 'runbook' | 'anthropic_vault';
  provider_id: string | null;
  anthropic_secret_name: string | null;
  anthropic_inject_body: boolean;
  anthropic_vault_name: string | null;
  anthropic_credential_id: string | null;
  anthropic_unrestricted_project: string | null;
}

export async function writeCredentialMetadata(pool: pg.Pool, claims: UserAssertionClaims, body: unknown, id?: string, oauth?: OAuthAccessService) {
  return withTransaction(pool, (client) => writeMetadata(client, claims, body, id, oauth));
}

export async function writeMetadata(client: pg.PoolClient, claims: UserAssertionClaims, body: unknown, id?: string, oauth?: OAuthAccessService, proposalProject?: string, reviewedLocal=false) {
  const change = credentialInput(body);
  try {
    if (!id) {
      if (typeof change.name !== 'string') invalid();
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7419011))', [change.name]);
    } else {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 7419006))', [id]);
    }
    const { rows: [current] } = await client.query<CredentialPolicyRow>(
      `SELECT * FROM credentials WHERE org_id = $1 AND scope = 'org' AND deleted_at IS NULL
       AND (${id ? 'id' : 'name'}) = $2 FOR UPDATE`, [claims.org_id, id ?? change.name]);
    if (id && !current) throw new HttpError(404, 'credential.not_found', 'credential unavailable');
    if (current?.status === 'revoked') throw new HttpError(409, 'credential.revoked', 'credential is revoked');

    if('request_policy' in change){
      if(!id||!current)invalid();
      change.config={...record(current.config),request_policy:change.request_policy};
      delete change.request_policy;
    }
    const name = change.name ?? (id ? current?.name : undefined);
    const type = change.type ?? (id ? current?.type : undefined);
    if (typeof name !== 'string' || !name || name.length > 128 || typeof type !== 'string' ||
        (id && current?.type !== type)) invalid();
    const configured = credentialConfiguration(type, change.config ?? (id ? current?.config : undefined),
      change.groups ?? (id ? current?.groups : undefined) ?? 'all', id ? current?.config : undefined);
    const label = change.label ?? (id ? current?.label : undefined) ?? configured.manifest.defaultLabel;
    if (label !== 'read' && label !== 'write' && label !== 'destructive') invalid();
    if (configured.binding.request_policy &&
        parseRequestPolicy(configured.binding.request_policy).routes.some(({ effect }) =>
          effect !== 'read' && (label === 'read' || (effect === 'destructive' && label !== 'destructive')))) invalid();
    const sharing = { projects: credentialProjects(change.sharing ?? (id ? current?.sharing : undefined) ?? { projects: 'none' }) };
    const storage = await anthropicStorage(client, change, type, configured.config, id ? current : undefined);
    const unrestricted = unrestrictedAnthropicSecret({ type, config: configured.config, storage: storage.storage });
    const project = soleProject(sharing);
    if (proposalProject && (!unrestricted || project !== proposalProject)) {
      throw new HttpError(409, 'proposal.stale', 'The proposed credential destination has changed. Request a new proposal.');
    }
    if (unrestricted) {
      if (!id && current && current.storage !== storage.storage) {
        throw new HttpError(409, 'credential.name_conflict', 'credential name already exists');
      }
      requireUnrestrictedProjectAdmin(claims, project);
      if (id && current?.storage === 'anthropic_vault') {
        requireUnrestrictedProjectAdmin(claims, soleProject(current.sharing));
      }
      if (change.unrestricted_ack !== true) {
        throw new HttpError(400, 'credential.anthropic_unrestricted_ack_required',
          'Acknowledge that the agent can send the secret value anywhere its sandbox can reach.');
      }
      if (!credentialAdmin(claims)) {
        const { rows: [provider] } = await client.query<{ sharing: unknown }>(
          'SELECT sharing FROM providers WHERE id = $1', [storage.provider_id]);
        if (!sharedWith(provider?.sharing, project!)) {
          throw new HttpError(403, 'credential.anthropic_unrestricted_forbidden',
            'The Anthropic provider must be shared with the vault’s project.');
        }
      }
    } else if (!(reviewedLocal && id && current?.storage==='runbook' && storage.storage==='runbook' &&
        type!=='google-identity' && type!=='mcp-oauth' && claims.principal==='agent' && claims.config_review &&
        claims.scopes.includes('runner:admin') && ['owner','admin'].includes(claims.org_role)) && !credentialAdmin(claims) &&
        !(canAdministerGoogle(claims, type, sharing) && (!current || soleProject(current.sharing) === project))) {
      throw new HttpError(403, 'auth.denied', 'credential operation refused');
    }
    if (storage.storage === 'anthropic_vault') {
      // The sharing picks the project whose named vault holds it (design §6.6): exactly one project.
      if (sharing.projects === 'all' || sharing.projects.length !== 1) {
        throw new HttpError(422, 'credential.anthropic_vault_sharing',
          'a credential stored in an Anthropic vault is shared with exactly one project');
      }
      // A write whose outcome is unknown (`pending`) may have left a copy in the project's vault under this key: until
      // it is written again or swept, the key and destination stay as they are, as for a recorded write.
      const pending = current && !current.anthropic_credential_id && (await client.query(
        `SELECT 1 FROM anthropic_credential_writes WHERE credential_id = $1 AND state = 'pending' LIMIT 1`, [current.id])).rowCount;
      if (current && (current.anthropic_credential_id || pending)) {
        // Once written, its project, URL, secret name and hosts are Anthropic's key and destination: fixed.
        const before = credentialConfiguration(type, current.config, current.groups ?? 'all', current.config).binding;
        if (!isDeepStrictEqual(current.sharing, sharing) || before.url !== configured.binding.url ||
            !isDeepStrictEqual(before.hosts, configured.binding.hosts)) {
          if (pending) {
            throw new HttpError(409, 'credential.anthropic_vault_write_pending',
              'a write to the Anthropic vault may have left a copy: the project, URL and hosts stay fixed until the secret ' +
              'is written again or the credential is revoked');
          }
          throw new HttpError(409, 'credential.anthropic_vault_immutable',
            'the project, URL and hosts of a credential written to an Anthropic vault are fixed; revoke it and create it again');
        }
      } else {
        await checkTargetVault(client, current?.id ?? '', type, configured.config, storage, sharing.projects[0]!);
      }
    }
    if (current && sharing.projects !== 'none' && sharing.projects.length > 0) {
      // A Claude API provider's key and an environment key stay shared with no project: shared with one, an agent
      // there could name it as a proxy or MCP credential.
      const { rowCount: anthropicKey } = await client.query(
        `SELECT 1 FROM providers WHERE type = 'anthropic-api' AND credential_id = $1
         UNION ALL SELECT 1 FROM environment_versions WHERE config->>'environment_key_credential_id' = $1 LIMIT 1`,
        [current.id]);
      if (anthropicKey) {
        throw new HttpError(422, 'credential.anthropic_key_shared',
          'a Claude API key or environment key must be shared with no project');
      }
    }
    const unchanged = current && current.name === name && current.type === type && current.label === label &&
      isDeepStrictEqual(current.config, configured.config) && isDeepStrictEqual(current.groups, configured.groups) &&
      isDeepStrictEqual(current.sharing, sharing);

    if (!id && current && !(unchanged && current.label_initialized && current.created_by === claims.user_id)) {
      throw new HttpError(409, 'credential.name_conflict', 'credential name already exists');
    }

    const credential = current?.id ?? randomUUID();
    if (!current) {
      // A credential in an Anthropic vault has no Runbook delivery: no step's gateway, proxy or sandbox ever gets it.
      const deliveries = storage.storage === 'anthropic_vault' ? [] : type === 'google-identity'
        ? [configured.binding.url ? 'mcp' : 'proxy'] : configured.manifest.deliveries;
      await client.query(
        `INSERT INTO credentials(id, org_id, name, type, config, binding, binding_hash, sharing, groups, delivery, created_by,
          label, label_initialized, storage, provider_id, anthropic_secret_name, anthropic_inject_body, anthropic_vault_name)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,true,$13,$14,$15,$16,$17)`,
        [credential, claims.org_id, name, type, JSON.stringify(configured.config), JSON.stringify(configured.binding), configured.hash,
          JSON.stringify(sharing), JSON.stringify(configured.groups), JSON.stringify(deliveries), claims.user_id, label,
          storage.storage, storage.provider_id, storage.anthropic_secret_name, storage.anthropic_inject_body,
          storage.anthropic_vault_name]);
      if (storage.storage === 'anthropic_vault') {
        await audit(client, {
          actor: { kind: 'user', id: claims.user_id }, action: 'credential.anthropic_vault_storage', resource_type: 'credential',
          resource_id: credential, group_id: null, runner_id: null,
          detail: { provider_id: storage.provider_id, vault_name: storage.anthropic_vault_name },
        });
      }
    } else if (!unchanged || (!current.label_initialized && change.label !== undefined)) {
      const oldHash = type === 'mcp-oauth' ? bindingHash(type, credentialBinding(type, current.config, canonicalGroups(current.groups))) : null;
      const bindingChanged = oldHash && !oldHash.equals(configured.hash) && oauth &&
        await oauth.changeBinding(client, credential, configured, claims.user_id);
      await client.query(
        `UPDATE credentials SET name = $2, config = $3, binding = $4, binding_hash = $5,
          sharing = $6, groups = $7, delivery = COALESCE($8, delivery), updated_at = now() WHERE id = $1`,
        [credential, name, JSON.stringify(configured.config), JSON.stringify(configured.binding), configured.hash,
          JSON.stringify(sharing), JSON.stringify(configured.groups),
          type === 'google-identity' ? JSON.stringify([configured.binding.url ? 'mcp' : 'proxy']) : null]);
      if (oldHash && !oldHash.equals(configured.hash)) {
        // Discovery confirms a particular draft binding. Don't show a stale
        // candidate after the administrator edits the draft.
        await client.query(`UPDATE credentials SET oauth_status = NULLIF(oauth_status - 'discovery_candidate', '{}'::jsonb) WHERE id = $1`,
          [credential]);
        await client.query(`UPDATE credential_oauth SET candidate = NULL, candidate_hash = NULL, registration_operation = NULL
          WHERE credential_id = $1 AND candidate_hash IS NOT NULL`, [credential]);
      }
      if (bindingChanged) {
        await client.query(`UPDATE credentials SET status = 'reconnect_required',
          oauth_status = COALESCE(oauth_status, '{}') || '{"connect_result":"reconnect_required"}'::jsonb WHERE id = $1`, [credential]);
      }
      if (change.label !== undefined && (current.label !== label || !current.label_initialized)) {
        await client.query('UPDATE credentials SET label = $2, label_initialized = true WHERE id = $1', [credential, label]);
        await audit(client, {
          actor: { kind: claims.principal==='agent'?'agent':'user', id: claims.user_id }, action: 'credential.label_changed',
          resource_type: 'credential', resource_id: credential, group_id: null, runner_id: null, detail: { label },
        });
      }
    }
    // Binding edits clear the seal state. Attached identities need no seal.
    if (type === 'google-identity') {
      await client.query("UPDATE credentials SET status = 'active' WHERE id = $1 AND status = 'needs_secret'", [credential]);
    }
    const approvedProject = unrestricted ? project! : null;
    if ((current?.anthropic_unrestricted_project ?? null) !== approvedProject) {
      await client.query('UPDATE credentials SET anthropic_unrestricted_project = $2 WHERE id = $1', [credential, approvedProject]);
      if (approvedProject) {
        await audit(client, {
          actor: { kind: 'user', id: claims.user_id }, action: 'credential.anthropic_unrestricted_enabled',
          resource_type: 'credential', resource_id: credential, group_id: null, runner_id: null,
          detail: { project_id: approvedProject },
        });
      }
    }
    const { rows: [saved] } = await client.query<{
      id: string; name: string; binding_hash: string; label: string; status: string; sharing: { projects: string | string[] };
    }>(`SELECT ${exposedCredential} FROM credentials WHERE id = $1`, [credential]);
    if (!unchanged || (!current?.label_initialized && change.label !== undefined)) {
      await audit(client, {
        actor: { kind: claims.principal==='agent'?'agent':'user', id: claims.user_id }, action: current ? 'credential.updated' : 'credential.created',
        resource_type: 'credential', resource_id: credential, group_id: null, runner_id: null, detail: { status: saved?.status },
      });
    }
    if (!saved) throw new Error('credential write did not return a row');
    return saved;
  } catch (error) {
    if ((error as { code?: string } | null)?.code === '23505') {
      throw new HttpError(409, 'credential.name_conflict', 'credential name already exists');
    }
    throw error;
  }
}

export async function approveCredentialProposal(pool: pg.Pool, claims: UserAssertionClaims, id: string, body: unknown, oauth?: OAuthAccessService): Promise<number> {
  return withTransaction(pool, async (client) => {
    const { rows: [proposal] } = await client.query<{
      status: string; expires_at: Date; target_id: string | null; diff: unknown; project_id: string | null;
    }>("SELECT status, expires_at, target_id, diff, project_id FROM proposals WHERE id = $1 AND kind = 'credential.change' FOR UPDATE", [id]);
    if (!proposal) throw new HttpError(404, 'proposal.not_found', 'proposal unavailable');
    if (proposal.project_id) requireUnrestrictedProjectAdmin(claims, proposal.project_id);
    else if (!credentialAdmin(claims)) throw new HttpError(403, 'auth.denied', 'credential operation refused');
    if (proposal.status === 'expired') return 410;
    if (proposal.status !== 'open') throw new HttpError(409, 'proposal.closed', 'proposal already decided');
    if (proposal.expires_at.getTime() <= Date.now()) {
      await client.query("UPDATE proposals SET status = 'expired' WHERE id = $1", [id]);
      return 410;
    }
    const expected=(body as {review_digest?:string}|undefined)?.review_digest;
    const change = credentialInput(proposal.diff);
    if((expected!==undefined||change.label!==undefined)&&expected!==reviewDigest({id,kind:'credential.change',...proposal}))
      throw new HttpError(409,'runner.proposal_stale','Review the latest credential proposal.');
    if (change.label !== undefined && (!claims.session_hash || !credentialAdmin(claims))) throw new HttpError(403, 'auth.denied', 'An administrator must review the label in the browser.');
    // The reviewed request supplies acknowledgment. A proposer's diff cannot supply it.
    await writeMetadata(client, claims, { ...change, unrestricted_ack: (body as { unrestricted_ack?: unknown } | undefined)?.unrestricted_ack },
      proposal.target_id ?? undefined, oauth, proposal.project_id ?? undefined);
    await client.query("UPDATE proposals SET status = 'approved', decided_at = now(), decided_by = $2 WHERE id = $1",
      [id, claims.user_id]);
    await audit(client, {
      actor: { kind: 'user', id: claims.user_id }, action: 'proposal.approved',
      resource_type: 'proposal', resource_id: id, group_id: null, runner_id: null, detail: {},
    });
    return 204;
  });
}
