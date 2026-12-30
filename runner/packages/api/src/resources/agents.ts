import type { ConnectionLimits } from '@runbook/runner-shared/contracts/internal';
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { components } from '@runbook/runner-shared/core-client';
import { type AgentCeiling, type Delivery, type Label } from '@runbook/runner-shared/contracts/core';
import { withTransaction } from '@runbook/runner-shared/db';
import type { AgentLimits } from '../ledger/limits.ts';
import { HttpError } from '@runbook/runner-shared/http';

type Credential = { id: string; name: string; sharing: unknown; label?: Label; delivery: Delivery[]; status?: string };

export interface AgentConfig {
  connection_limits?: ConnectionLimits;
  profiles: string[];
  environment_id?: string;
  environment_version_id?: string;
  environment_overrides?: { size?: NonNullable<AgentConfig['sandbox']>['size']; timeout_s?: number;
    egress?: AgentCeiling['hosts']; max_cost_usd?: number; max_run_cost_usd?: number };
  instructions?: string;
  skills?: string[];
  skill_pins?: components['schemas']['RunnerSkillPin'][];
  sandbox?: { size: 'small' | 'medium' | 'large' };
  /** `env_value` puts a `secret` credential's real value into the sandbox environment (project admins only). */
  credentials: { credential_id: string; delivery: Delivery; env_value?: true }[];
  limits: Pick<AgentCeiling, 'max_cost_usd' | 'max_tokens' | 'timeout_s'> & AgentLimits & {
    max_turns?: number; idle_timeout_s?: number; tool_timeout_s?: number; stream_stall_s?: number;
  };
  egress?: AgentCeiling['hosts'];
  mcp?: { server_id: string; tool: string }[];
}

interface Catalog {
  profiles: { id: string; name: string; model?: string; sharing?: unknown }[];
  credentials: Credential[];
  tools?: AgentCeiling['tools'];
}

export function sharedWith(sharing: unknown, projectId: string): boolean {
  const projects = (sharing as { projects?: unknown } | null)?.projects;
  return projects === 'all' || (Array.isArray(projects) && projects.includes(projectId));
}

export function credentialAllowed(credential: Credential, projectId: string, delivery: Delivery): boolean {
  return credential.status !== 'revoked' && sharedWith(credential.sharing, projectId) && credential.delivery.includes(delivery);
}

export function validateEgress(entries: AgentCeiling['hosts'] = []): AgentCeiling['hosts'] {
  if (!Array.isArray(entries) || entries.some((entry) => !entry || typeof entry.host !== 'string' ||
      entry.host.length > 253 || !entry.host.split('.').every((part) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(part)) ||
      (entry.label !== 'read' && entry.label !== 'write'))) {
    throw new HttpError(422, 'agent.invalid_egress', 'invalid agent egress');
  }
  return entries.map(({ host, label }) => ({ host: host.toLowerCase(), label }));
}

export function computeCeiling(config: AgentConfig, catalog: Catalog, projectId: string): AgentCeiling {
  const configuredProfiles = [...new Set(config.profiles)].map((id) => {
    const profile = catalog.profiles.find((item) => item.id === id);
    if (!profile || (profile.sharing !== undefined && !sharedWith(profile.sharing, projectId))) {
      throw new HttpError(422, 'agent.profile_unavailable', 'profile unavailable');
    }
    return profile;
  });
  const credentials = new Map<string, AgentCeiling['credentials'][number]>();
  for (const item of config.credentials) {
    const credential = catalog.credentials.find(({ id }) => id === item.credential_id);
    if (!credential || !credentialAllowed(credential, projectId, item.delivery)) {
      throw new HttpError(422, 'agent.credential_unavailable', 'credential unavailable');
    }
    const existing = credentials.get(credential.id);
    if (existing) {
      if (!existing.delivery.includes(item.delivery)) existing.delivery.push(item.delivery);
    } else {
      credentials.set(credential.id, { id: credential.id, name: credential.name,
        label: credential.label ?? 'destructive', delivery: [item.delivery] });
    }
  }
  const tools = (config.mcp ?? []).map(({ server_id: server, tool }) => {
    const entry = catalog.tools?.find(({ server_id, name }) => server_id === server && name === tool);
    if (!entry) throw new HttpError(422, 'agent.tool_unavailable', 'tool unavailable');
    return entry;
  });
  const { max_cost_usd, max_tokens, timeout_s, concurrency, cost_per_day_usd } = config.limits;
  const { cost_per_month_usd, max_run_cost_usd, alert_threshold_percent } = config.limits;
  const { max_turns, idle_timeout_s, tool_timeout_s, stream_stall_s } = config.limits;
  const bound = (value: number | undefined, max: number) => value !== undefined &&
    (!Number.isSafeInteger(value) || value < 1 || value > max);
  if (!Number.isFinite(max_cost_usd) || max_cost_usd < 0 || max_cost_usd > 99_999_999.999999 || !Number.isSafeInteger(max_tokens) || max_tokens < 1 ||
      !Number.isSafeInteger(timeout_s) || timeout_s < 1 || timeout_s > 86400 ||
      bound(max_turns, 1000) || bound(idle_timeout_s, 86400) || bound(tool_timeout_s, 300) || bound(stream_stall_s, 3600) ||
      (concurrency != null && (!Number.isSafeInteger(concurrency) || concurrency < 0 || concurrency > 2_147_483_647)) ||
      [cost_per_day_usd, cost_per_month_usd, max_run_cost_usd].some((value) =>
        value != null && (!Number.isFinite(value) || value < 0 || value > 99_999_999.999999)) ||
      (alert_threshold_percent != null && bound(alert_threshold_percent, 100))) {
    throw new HttpError(422, 'agent.invalid_limits', 'invalid agent limits');
  }
  const profiles = configuredProfiles.map(({ name }) => name);
  const profile_models = Object.fromEntries(configuredProfiles.flatMap(({ name, model }) => model ? [[name, model]] : []));
  return { profiles, ...(Object.keys(profile_models).length > 0 && { profile_models }), credentials: [...credentials.values()], tools, hosts: validateEgress(config.egress),
    max_cost_usd, max_tokens, timeout_s };
}

export async function loadCeiling(db: pg.Pool | pg.PoolClient, config: AgentConfig, projectId: string, orgId: string,
  omitUnavailable = false): Promise<AgentCeiling> {
  const [profiles, credentials, servers] = await Promise.all([
    db.query<{ id: string; name: string; model: string; sharing: unknown; provider_sharing: unknown;
      credential_id: string | null; attached_binding_id: string | null; provider_name: string; provider_type: string }>(
      `SELECT p.id, p.name, p.model, p.sharing, v.sharing AS provider_sharing, v.credential_id, v.attached_binding_id,
         v.name AS provider_name, v.type AS provider_type
       FROM profiles p JOIN providers v ON v.id = p.provider_id WHERE p.id = ANY($1)`, [config.profiles]),

    db.query<Credential>(
      // An environment key (design §6.3) and a Claude API provider's key (§6.4) are never agent credentials: they
      // are left out, so they are unavailable.
      `SELECT id, name, sharing, label, delivery, status FROM credentials
       WHERE org_id = $2 AND NOT EXISTS (SELECT 1 FROM environment_versions ek WHERE ek.config->>'environment_key_credential_id' = credentials.id)
         AND NOT EXISTS (SELECT 1 FROM providers ap WHERE ap.type = 'anthropic-api' AND ap.credential_id = credentials.id)
         AND (id = ANY($1) OR id IN (
         SELECT v.credential_id FROM profiles p JOIN providers v ON v.id = p.provider_id WHERE p.id = ANY($3)
       ))`,
      [config.credentials.map(({ credential_id }) => credential_id), orgId, config.profiles],
    ),
    db.query<{ id: string; sharing: unknown; tools: { name: string }[]; tool_labels: Record<string, AgentCeiling['tools'][number]['label']>;
      never_allowed: string[] }>(
      `SELECT m.id, m.sharing, m.tool_labels, m.never_allowed, s.tools FROM mcp_servers m
       JOIN mcp_tool_snapshots s ON s.id = m.pinned_snapshot_id AND s.server_id = m.id
       WHERE m.id = ANY($1)`, [(config.mcp ?? []).map(({ server_id }) => server_id)],
    ),
  ]);
  const tools = servers.rows.filter((server) => sharedWith(server.sharing, projectId)).flatMap((server) =>
    server.tools.filter((tool) => !server.never_allowed.includes(tool.name)).map(({ name }) => ({
      server_id: server.id, name, label: server.tool_labels[name] ?? 'destructive' as const,
    })));
  // A Claude API provider's key is the Anthropic coordinator's (read through the vault's provider-key route), not
  // the step's: it is shared with no project, so its profiles don't depend on its sharing, and it isn't in the ceiling.
  const claudeApi = (profile: { provider_type: string }) => profile.provider_type === 'anthropic-api';
  const availableProfiles = profiles.rows.filter((profile) => sharedWith(profile.sharing, projectId) &&
    sharedWith(profile.provider_sharing, projectId) &&
    (!profile.credential_id || claudeApi(profile) || credentials.rows.some((credential) =>
      credential.id === profile.credential_id && credentialAllowed(credential, projectId, 'model'))));
  const catalog = { profiles: availableProfiles, credentials: credentials.rows, tools };
  config = { ...config, credentials: [...config.credentials, ...availableProfiles.flatMap((profile) =>
    profile.credential_id && !claudeApi(profile) ? [{ credential_id: profile.credential_id, delivery: 'model' as const }] : [])] };
  if (omitUnavailable) {
    config = {
      ...config,
      profiles: config.profiles.filter((id) => catalog.profiles.some((profile) => profile.id === id && sharedWith(profile.sharing, projectId))),
      credentials: config.credentials.filter(({ credential_id, delivery }) =>
        catalog.credentials.some((credential) => credential.id === credential_id && credentialAllowed(credential, projectId, delivery))),
      mcp: config.mcp?.filter(({ server_id, tool }) =>
        tools.some(({ server_id: server, name }) => server === server_id && name === tool)),
    };
  }
  const ceiling = computeCeiling(config, catalog, projectId);
  for (const profile of availableProfiles) {
    const id = profile.attached_binding_id;
    if (id && !ceiling.credentials.some((credential) => credential.id === id)) {
      ceiling.credentials.push({ id, name: profile.provider_name, label: 'read', delivery: ['model'] });
    }
  }
  return ceiling;
}

const ANTHROPIC_PROVIDERS = ['anthropic-api', 'anthropic-google-cloud'];

/**
 * An agent's profiles must suit its group's runner (design §5.3): only the
 * Anthropic providers back an `anthropic` group, and the native runner can't
 * use them.
 */
export async function checkProviderKind(db: pg.Pool | pg.PoolClient, groupId: string, profileIds: string[]): Promise<void> {
  const [{ rows: [group] }, { rows: providers }] = await Promise.all([
    db.query<{ kind: string }>('SELECT kind FROM groups WHERE group_id = $1', [groupId]),
    db.query<{ type: string }>(
      'SELECT DISTINCT v.type FROM profiles p JOIN providers v ON v.id = p.provider_id WHERE p.id = ANY($1::text[])', [profileIds]),
  ]);
  const anthropic = group?.kind === 'anthropic';
  if (providers.some(({ type }) => ANTHROPIC_PROVIDERS.includes(type) !== anthropic)) {
    throw new HttpError(422, 'agent.provider_kind', anthropic
      ? 'an agent on the Anthropic runner needs Claude API or Claude on Google Cloud profiles'
      : 'Claude API and Claude on Google Cloud profiles run only on the Anthropic runner');
  }
}

/** Those of `ids` that are `aws-keys` credentials: only the Runbook gateway can sign for them. */
export async function awsCredentials(db: pg.Pool | pg.PoolClient, orgId: string, ids: string[]): Promise<string[]> {
  if (!ids.length) return [];
  const { rows } = await db.query<{ id: string }>(
    `SELECT id FROM credentials WHERE id = ANY($1::text[]) AND org_id = $2 AND type = 'aws-keys' ORDER BY id`, [ids, orgId]);
  return rows.map(({ id }) => id);
}

/** Refuses AWS keys on an agent in Anthropic's cloud sandbox, whose requests never pass the gateway. */
export async function checkAwsSandbox(db: pg.Pool | pg.PoolClient, orgId: string, groupId: string, config: AgentConfig): Promise<void> {
  const ids = await awsCredentials(db, orgId, config.credentials.map(({ credential_id }) => credential_id));
  if (!ids.length) return;
  const { rowCount } = await db.query(
    `SELECT 1 FROM groups WHERE group_id = $1 AND kind = 'anthropic' AND NOT EXISTS (
       SELECT 1 FROM environment_versions WHERE id = $2 AND config->>'sandbox' = 'self_hosted')`,
    [groupId, config.environment_version_id ?? null]);
  if (rowCount) {
    throw new HttpError(422, 'agent.aws_keys_unsupported_cloud',
      "Anthropic's cloud sandbox can't use AWS keys, because its requests don't pass the Runbook gateway. Choose a self-hosted environment.");
  }
}

interface AgentVersionInput {
  agentId: string; projectId: string; actorId: string; config: AgentConfig; ceiling: AgentCeiling;
}

export async function saveAgentVersion(pool: pg.Pool, input: AgentVersionInput) {
  return withTransaction(pool, (client) => saveAgentVersionInTransaction(client, input));
}

export async function saveAgentVersionInTransaction(client: pg.PoolClient, input: AgentVersionInput) {
  const locked = await client.query('SELECT id FROM agents WHERE id = $1 AND project_id = $2 FOR UPDATE', [
    input.agentId, input.projectId,
  ]);
  if (!locked.rowCount) throw new HttpError(404, 'agent.not_found', 'agent unavailable');
  const id = randomUUID();
  const result = await client.query<{ version: number }>(
    `INSERT INTO agent_versions(id, agent_id, version, config, ceiling, created_by)
     SELECT $1, $2, COALESCE(MAX(version), 0) + 1, $3, $4, $5 FROM agent_versions WHERE agent_id = $2
     RETURNING version`,
    [id, input.agentId, JSON.stringify(input.config), JSON.stringify(input.ceiling), input.actorId],
  );
  await client.query('UPDATE agents SET current_version_id = $1, updated_at = now() WHERE id = $2', [id, input.agentId]);
  await client.query(
    `INSERT INTO audit_log(id, actor, action, resource_type, resource_id, group_id, detail)
     SELECT $1, $2, 'agent.version_saved', 'agent', id, group_id, $3 FROM agents WHERE id = $4`,
    [randomUUID(), JSON.stringify({ id: input.actorId }), JSON.stringify({ version_id: id }), input.agentId],
  );
  return { id, version: result.rows[0]!.version };
}
