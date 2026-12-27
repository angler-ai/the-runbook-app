import {createHmac} from 'node:crypto';
import {bindingHash,canonicalJson} from '@runbook/runner-shared/binding';
import { recordDenial } from './denials.ts';
import { securityEvent } from '@runbook/runner-shared/security-event';
import { verifyModelProfile } from './profile-verification.ts';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import type { ReviewedConnection } from '@runbook/runner-shared/gateway-claim';
import { gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import type pg from 'pg';
import type { CapabilityVerifier } from '@runbook/runner-shared/capability';
import type { Delivery, GrantClaims, Label } from '@runbook/runner-shared/contracts/core';
import { validConnectionLimits, MAX_TRANSCRIPT_BYTES, TRANSCRIPT_ROLES, type TranscriptRole, type EgressPolicy, type ToolCallRecord } from '@runbook/runner-shared/contracts/internal';
import { claudeSettings, type ClaudeEffort } from '@runbook/runner-shared/claude-settings';
import { vertexBinding } from '@runbook/runner-shared/vertex-binding';
import { modelCachePricing } from '@runbook/runner-shared/model-pricing';
import { functionLimits } from '@runbook/runner-shared/contracts/function';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { environmentCredentialId, isCredentialFile } from '@runbook/runner-shared/credential-source';
import type { SandboxCredentialVariable, SandboxEnvironment } from '@runbook/runner-shared/contracts/environments';
import { appendAudit } from '@runbook/runner-shared/audit';
import { CREDENTIAL_TYPES, type CredentialType } from '@runbook/runner-shared/credential-types';
import { approvedImage, clusterApproved, environmentPin, registryList, seedEnvironment } from './environments.ts';
import { sharedWith, validateEgress, type AgentConfig } from './agents.ts';

interface ProfileRow {
  id: string;
  name: string;
  model: string;
  options: { max_output_tokens?: unknown; max_response_bytes?: number; effort?: ClaudeEffort };
  sharing: unknown;
  provider_sharing: unknown;
  type: string;
  endpoint: string;
  verification: string;
  credential_id: string | null;
  attached_binding_id: string | null;
  auth: string;
  project_id: string | null;
  region: string | null;
  models: { id?: unknown; input_usd_per_million?: unknown; output_usd_per_million?: unknown; cached_usd_per_million?: number; cache_write_usd_per_million?: number }[];
}

function denied(): never {
  throw new HttpError(403, 'gateway.resource_unavailable', 'gateway resource unavailable');
}

/**
 * The credentials a step may use with a delivery, by label: listed on the
 * pinned agent version (or the profile's model credential), shared with the
 * project, active, and allowed in the step's group. A credential for "all"
 * groups is not allowed in a group of kind `anthropic`: only an explicit
 * group list naming it counts there (design §5.3). An environment key, a
 * Claude API provider's key and a credential stored in an Anthropic vault
 * (§6.6) are never a step's credential.
 */
export async function credentialLabels(pool: pg.Pool | pg.PoolClient, orgId: string,
  claims: Pick<GrantClaims, 'connections' | 'reach' | 'project_id' | 'group_id'>, config: AgentConfig, delivery: Delivery,
  modelCredential?: string) {
  const allowed = modelCredential ? [modelCredential] : config.credentials
    .filter((item) => item.delivery === delivery &&
      (claims.connections === null || claims.connections.includes(item.credential_id)))
    .map(({ credential_id }) => credential_id);
  const bound = claims.reach === 'read' ? allowed.filter((id) => claims.connections?.includes(id)) : allowed;
  const { rows } = await pool.query<{ id: string; label: Label }>(
    `SELECT id, label FROM credentials WHERE id = ANY($1::text[]) AND org_id = $2
     AND (status = 'active' OR ($4 = 'mcp' AND type = 'mcp-oauth' AND status <> 'revoked'))
     AND (sharing->>'projects' = 'all' OR (sharing->'projects') ? $3)
     AND delivery ? $4 AND storage = 'runbook' AND NOT EXISTS (SELECT 1 FROM environment_versions ek WHERE ek.config->>'environment_key_credential_id' = credentials.id)
     AND NOT EXISTS (SELECT 1 FROM providers ap WHERE ap.type = 'anthropic-api' AND ap.credential_id = credentials.id)
     AND (type <> 'google-identity' OR EXISTS (SELECT 1 FROM groups g WHERE g.group_id = $5 AND g.kind = 'native'
       AND (g.all_projects OR g.projects ? $3)))
     AND (groups ? $5 OR (groups = '"all"'::jsonb
       AND NOT EXISTS (SELECT 1 FROM groups g WHERE g.group_id = $5 AND g.kind = 'anthropic')))`,
    [bound, orgId, claims.project_id, delivery, claims.group_id],
  );
  return Object.fromEntries(rows.filter(({ label }) => claims.reach !== 'read' || label === 'read').map(({ id, label }) => [id, label])) as Record<string, Label>;
}

export function allowsCredential(labels: Record<string, Label>, id: string, destructive: boolean) {
  if (!Object.hasOwn(labels, id)) return false;
  return destructive || labels[id] === 'read' || labels[id] === 'write';
}

export class FunctionBindingLimit extends Error {
  readonly code: 'projects_100' | 'bindings_100' | 'capability_256_kib';
  constructor(code: FunctionBindingLimit['code']) {
    super(code);
    this.code = code;
  }
}

/** Server-side publish/heartbeat projection. Runtime always rechecks live rows. */
export async function functionBindingsForProject(pool: pg.Pool | pg.PoolClient, orgId: string, groupId: string, projectId: string, bodyAuth = false, heartbeat = false, comparisonKey?:string) {
  const { rows } = await pool.query<{ id: string; name: string; type:string; label: Label; fingerprint: string; binding: Record<string, unknown> }>(
    `SELECT c.id, c.name, c.type, c.label, encode(c.binding_hash, 'hex') AS fingerprint, c.binding
     FROM groups g
     JOIN credentials c ON c.org_id = $3
     WHERE g.group_id = $1 AND g.kind = 'native' AND (g.all_projects OR g.projects ? $2)
       AND c.status = 'active' AND c.storage = 'runbook' AND c.delivery ? 'proxy'
       AND c.binding ? 'request_policy' AND ($4 OR NOT (c.binding ? 'auth_placement')) AND c.binding_hash IS NOT NULL
       AND (c.sharing->>'projects' = 'all' OR c.sharing->'projects' ? $2)
       AND (c.groups = '"all"'::jsonb OR c.groups ? g.group_id)
       AND NOT EXISTS (SELECT 1 FROM environment_versions ev WHERE ev.config->>'environment_key_credential_id' = c.id)
       AND NOT EXISTS (SELECT 1 FROM providers ap WHERE ap.type = 'anthropic-api' AND ap.credential_id = c.id)
     ORDER BY c.name, c.id LIMIT 257`, [groupId, projectId, orgId, bodyAuth]);
  if (heartbeat && rows.length > 256) throw new FunctionBindingLimit('bindings_100');
  if (rows.length > 256) denied();
  const bindings = new Map<string, { pin: ReviewedConnection; rules: Record<string, unknown> }>();
  const seen = new Set<string>();
  for (const { id, name, type:credentialType, label, fingerprint, binding } of rows) {
    if (seen.has(name)) { bindings.delete(name); continue; }
    seen.add(name);
    // A policy this release cannot read (one a newer runner wrote before a
    // rollback) leaves only that connection unpublished, not the whole group.
    let routes;
    try { ({ routes } = parseRequestPolicy(binding.request_policy)); } catch { continue; }
    // Do not publish Secret Manager references or secret metadata.
    const { hosts, request_policy, type, mode, service_account, audience, scopes, header_name, header_format, auth_placement } = binding;
    const {hosts:_hosts,request_policy:_policy,...remaining}=binding;
    const comparison=heartbeat && comparisonKey && credentialType && bindingHash(credentialType,binding).toString('hex')===fingerprint
      ? {version:1,connection_id:id,fingerprint,remaining:createHmac('sha256',comparisonKey).update(canonicalJson(['runbook.binding.v1',orgId,id,credentialType,remaining])).digest('hex')}
      : undefined;
    bindings.set(name, {
      pin: { connection_id: id, fingerprint, privilege: label, permits_mutation: routes.some(({ effect }) => effect !== 'read') },
      rules: { ...(comparison&&{_comparison:comparison}), hosts, request_policy, ...(auth_placement !== undefined && { auth_placement }), ...(typeof header_name === 'string' && { header_name, header_format }),
        ...(type === 'google-identity' && { type, mode, service_account, ...(typeof audience === 'string' && { audience }), ...(Array.isArray(scopes) && { scopes }) }) },
    });
  }
  const result = Object.fromEntries(bindings);
  let size = Buffer.byteLength(JSON.stringify(result));
  if(heartbeat && size>256*1024){
    for(const binding of Object.values(result))delete binding.rules._comparison;
    size=Buffer.byteLength(JSON.stringify(result));
  }
  if (heartbeat && size > 256 * 1024) throw new FunctionBindingLimit('capability_256_kib');
  if (size > 1024 * 1024) denied();
  return result;
}

function checkConnectionSupport(body: unknown, config: AgentConfig) {
  if (config.connection_limits === undefined) return;
  if ((body as { connection_limits_version?: unknown }).connection_limits_version !== 1 ||
      !validConnectionLimits(config.connection_limits))
    throw new HttpError(409, 'agent.connection_limits_unsupported', 'Upgrade the worker and gateway for agent connection limits');
}

export function gatewayResources(pool: pg.Pool, verifier: Pick<CapabilityVerifier, 'verifyCapability'>, orgId = ''): Route[] {
  async function capabilityClaims(body: unknown) {
    const capability = (body as { capability?: unknown } | null)?.capability;
    if (typeof capability !== 'string') denied();
    return verifier.verifyCapability(capability);
  }

  async function pinned(body: unknown) {
    const claims = await capabilityClaims(body);
    if (gatewayClaim(claims).function) denied();
    const { rows: [version] } = await pool.query<{ config: AgentConfig }>(
      `SELECT v.config FROM agent_versions v JOIN agents a ON a.id = v.agent_id
       WHERE v.id = $1 AND a.id = $2 AND a.project_id = $3 AND a.group_id = $4 AND a.status = 'active'`,
      [claims.agent_version, claims.agent_id, claims.project_id, claims.group_id],
    );
    if (!version) denied();
    return { claims, config: version.config };
  }

  const labels = (claims: GrantClaims, config: AgentConfig, delivery: Delivery, modelCredential?: string) =>
    credentialLabels(pool, orgId, claims, config, delivery, modelCredential);

  async function credentialTypes(ids: string[]) {
    if (!ids.length) return {};
    const { rows } = await pool.query<{ id: string; type: CredentialType }>(
      'SELECT id, type FROM credentials WHERE id = ANY($1::text[]) AND org_id = $2', [ids, orgId]);
    return Object.fromEntries(rows.map(({ id, type }) => [id, type])) as Record<string, CredentialType>;
  }

  /**
   * The credentials whose real value may go into the sandbox environment: a
   * type that supports it, `env_value` on the agent version's proxy binding
   * (only a project admin can set it), and allowed for this step. Decision
   * steps never get one.
   */
  async function envValues(claims: GrantClaims, config: AgentConfig, allowed?: Record<string, Label>) {
    if (claims.reach === 'read') return [];
    const requested = [...new Set(config.credentials
      .filter((item) => item.delivery === 'proxy' && item.env_value === true).map(({ credential_id }) => credential_id))];
    if (!requested.length) return [];
    const labelled = allowed ?? await labels(claims, config, 'proxy');
    const types = await credentialTypes(requested.filter((id) => allowsCredential(labelled, id, claims.destructive)));
    const eligible = Object.keys(types).filter((id) => CREDENTIAL_TYPES[types[id]!]?.envValue === true);
    if (!eligible.length) return [];
    const { rows } = await pool.query<{ id: string }>(
      `SELECT id FROM credentials WHERE id = ANY($1::text[]) AND NOT (binding ? 'request_policy')`, [eligible]);
    return rows.map(({ id }) => id);
  }

  async function sandboxEnvironment(claims: GrantClaims, config: AgentConfig, groupSize: SandboxEnvironment['size']) {
    const pinnedEnvironment = await environmentPin(pool, orgId, config.environment_id,
      config.environment_version_id, !config.environment_version_id);
    if (!pinnedEnvironment) {
      if (config.environment_version_id) denied();
      return undefined;
    }
    const { config: environment, image_digest } = pinnedEnvironment;
    const entries = Object.entries(environment.credential_env);
    const allowed = entries.length ? await labels(claims, config, 'proxy') : {};
    const permitted = entries.filter(([, entry]) => allowsCredential(allowed, environmentCredentialId(entry), claims.destructive));
    const ids = [...new Set(permitted.map(([, entry]) => environmentCredentialId(entry)))];
    const { rows } = ids.length ? await pool.query<{ id: string; type: CredentialType; hostless: boolean }>(
      `SELECT id, type, type = 'secret' AND COALESCE(config->'hosts', '[]'::jsonb) = '[]'::jsonb AS hostless
       FROM credentials WHERE id = ANY($1::text[]) AND org_id = $2`, [ids, orgId]) : { rows: [] };
    const credentials = new Map(rows.map((row) => [row.id, row]));
    const real = permitted.length ? await envValues(claims, config, allowed) : [];
    const variables = permitted.flatMap(([name, entry]): SandboxCredentialVariable[] => {
      const credential_id = environmentCredentialId(entry);
      const credential = credentials.get(credential_id);
      if (!credential) return [];
      const file = typeof entry === 'string' ? undefined : { file: entry.file, mode: entry.mode };
      const value = real.includes(credential_id);
      if ((file || credential.hostless) && !value) return [];
      return [{ name, credential_id, value, substitute: CREDENTIAL_TYPES[credential.type]?.placeholder === 'substitute',
        ...((file || credential.hostless) && { placeholder: false as const }), ...(file && { file }) }];
    });
    return {
      image: image_digest, custom: environment.image !== null,
      size: config.sandbox?.size ?? (config.environment_version_id ? environment.size : groupSize),
      env: environment.env,
      credential_names: variables.filter(({ placeholder }) => placeholder !== false).map(({ name }) => name),
      credential_variables: variables,
      setup: environment.setup, setup_timeout_s: environment.setup_timeout_s,
    } satisfies SandboxEnvironment;
  }

  async function modelProfile(claims: GrantClaims, config: AgentConfig, profile: string | undefined) {
    if (!Array.isArray(config.profiles) ||
        (claims.step_deadline_ms != null && claims.step_deadline_ms <= Date.now()) ||
        (claims.model_profile != null && profile !== undefined && profile !== claims.model_profile)) denied();
    const { rows: [row] } = await pool.query<ProfileRow>(
      `SELECT p.id, p.name, p.model, p.options, p.sharing, v.sharing AS provider_sharing, v.type, v.endpoint,
         v.credential_id, v.attached_binding_id, v.auth, v.project_id, v.region, v.models, concat(p.updated_at::text, '|', v.updated_at::text) AS verification
       FROM profiles p JOIN providers v ON v.id = p.provider_id
       WHERE ($1::text IS NULL OR p.name = $1) AND p.id = ANY($2::text[])
       ORDER BY array_position($2::text[], p.id) LIMIT 1`, [claims.model_profile ?? profile ?? null, config.profiles],
    );
    if (!row || (claims.reach === 'read' && claims.model_id !== row.model) || !sharedWith(row.sharing, claims.project_id) || !sharedWith(row.provider_sharing, claims.project_id) ||
        !['anthropic', 'openai-compatible', 'vertex', 'vertex-gemini', 'bedrock'].includes(row.type) || !row.endpoint) denied();
    const attached = row.auth === 'attached';
    const credentialId = attached ? row.attached_binding_id : row.credential_id;
    const binding = attached ? vertexBinding(row.type, row.project_id, row.region) : undefined;
    if (!credentialId || (attached ? binding?.endpoint !== row.endpoint ||
        (claims.reach === 'read' && !claims.connections?.includes(credentialId)) :
      !allowsCredential(await labels(claims, config, 'model', credentialId), credentialId, claims.destructive))) denied();
    const multiplier = binding && binding.region !== 'global' ? 1.1 : 1;
    const prices = (item: ProfileRow['models'][number]) => {
      const input = Number(item.input_usd_per_million) * multiplier;
      return { inputUsdPerMillion: input, outputUsdPerMillion: Number(item.output_usd_per_million) * multiplier,
        ...modelCachePricing(row.type, String(item.id), input,
          item.cached_usd_per_million === undefined ? undefined : item.cached_usd_per_million * multiplier,
          item.cache_write_usd_per_million === undefined ? undefined : item.cache_write_usd_per_million * multiplier) };
    };
    const model = Array.isArray(row.models) ? row.models.find((item) => item.id === row.model) : undefined;
    const limit = row.options.max_output_tokens ?? config.limits?.max_tokens;
    if (!model || typeof model.input_usd_per_million !== 'number' ||
        typeof model.output_usd_per_million !== 'number' ||
        !Number.isFinite(model.input_usd_per_million) || model.input_usd_per_million < 0 ||
        !Number.isFinite(model.output_usd_per_million) || model.output_usd_per_million < 0 ||
        typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit <= 0 ||
        !Number.isSafeInteger(config.limits?.max_tokens) || config.limits.max_tokens <= 0) denied();
    return { id: row.id, verification: row.verification, name: row.name, effort: row.options.effort, credentialId,
      provider: row.type, model: row.model, endpoint: row.endpoint, ...(binding && { vertexBinding: binding }),
      ...prices(model),
      servedPrices: row.models.filter((item) => typeof item.id === 'string' &&
        typeof item.input_usd_per_million === 'number' && typeof item.output_usd_per_million === 'number').map((item) => ({
        model: item.id, ...prices(item),
      })),
      ...(Number.isSafeInteger(row.options.max_response_bytes) && row.options.max_response_bytes! > 0 &&
        { maxResponseBytes: row.options.max_response_bytes }),
      maxOutputTokens: Math.min(limit, config.limits.max_tokens, claims.max_tokens ?? Infinity) };
  }

  return [{
    method: 'POST', path: '/internal/model/profile', callers: ['gateway'],
    async handle({ body }) {
      const { claims, config } = await pinned(body);
      const profile = (body as { profile?: unknown })?.profile;
      if (typeof profile !== 'string') denied();
      return { body: await modelProfile(claims, config, profile) };
    },
  }, {
    method: 'POST', path: '/internal/model/verified', callers: ['gateway'],
    async handle({ body }) {
      const { claims, config } = await pinned(body);
      const { profile, verification } = body as { profile?: unknown; verification?: unknown };
      if (typeof profile !== 'string' || typeof verification !== 'string') denied();
      const selected = await modelProfile(claims, config, profile);
      await verifyModelProfile(pool, selected.id, verification);
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/worker/step', callers: ['worker'],
    async handle({ body, runnerId }) {
      const { claims, config } = await pinned(body);
      checkConnectionSupport(body, config);
      const profile = (body as { profile?: unknown })?.profile;
      if (claims.runner_id !== runnerId || (profile !== undefined && typeof profile !== 'string')) denied();
      const selected = await modelProfile(claims, config, profile);
      const { rows: [group] } = await pool.query<{ sandbox: { size?: SandboxEnvironment['size'] } }>(
        'SELECT sandbox FROM groups WHERE group_id = $1', [claims.group_id],
      );
      if (!group) denied();
      const environment = await sandboxEnvironment(claims, config, group.sandbox.size ?? 'small');
      const credentials: { credential_id: string; delivery: Delivery }[] = [
        { credential_id: selected.credentialId, delivery: 'model' },
      ];
      for (const delivery of ['proxy', 'mcp'] as const) {
        const allowed = await labels(claims, config, delivery);
        for (const id of Object.keys(allowed)) {
          if (allowsCredential(allowed, id, claims.destructive)) credentials.push({ credential_id: id, delivery });
        }
      }
      const settings = claudeSettings(selected.provider, selected.model, selected.name, selected.effort);
      return { body: {
        profile: selected.name, provider: selected.provider, model: selected.model, effort: selected.effort,
        ...(settings.anthropic && { task_budget: settings.taskBudget, mid_conversation_system: settings.midConversationSystem }),
        max_output_tokens: selected.maxOutputTokens, credentials,
        instructions: config.instructions ?? '', skill_pins: config.skill_pins ?? [], limits: { ...config.limits,
          timeout_s: Math.min(config.limits.timeout_s, (claims.timeout_ms ?? Infinity) / 1000),
          max_tokens: Math.min(config.limits.max_tokens, claims.max_tokens ?? Infinity),
        }, has_mcp: Boolean(config.mcp?.length),
        size: environment?.size ?? config.sandbox?.size ?? group.sandbox.size ?? 'small',
        environment: environment && { image: environment.image, has_setup: Boolean(environment.setup) },
      } };
    },
  }, {
    method: 'POST', path: '/internal/environment/default', callers: ['sandbox-ctl'],
    async handle({ body }) {
      const image = (body as { image?: unknown } | null)?.image;
      if (typeof image !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(image)) denied();
      await seedEnvironment(pool, orgId, image);
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/environment/sandbox', callers: ['sandbox-ctl'],
    async handle({ body }) {
      const { claims, config } = await pinned(body);
      const { rows: [group] } = await pool.query<{ sandbox: { size?: SandboxEnvironment['size'] } }>(
        'SELECT sandbox FROM groups WHERE group_id = $1', [claims.group_id]);
      if (!group) denied();
      const environment = await sandboxEnvironment(claims, config, group.sandbox.size ?? 'small');
      if (environment?.custom && (!environment.image || !approvedImage(environment.image, await registryList(pool, orgId)))) {
        throw new HttpError(403, 'sandbox.image_not_approved', 'sandbox image is outside the approved list');
      }
      if (environment && !clusterApproved(environment.image ?? '')) {
        throw new HttpError(403, 'sandbox.image_not_approved', 'sandbox image is outside the approved list');
      }
      return environment ? { body: environment } : { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/function-bindings', callers: ['worker'],
    async handle({ body, runnerId }) {
      const project = (body as { project_id?: unknown } | null)?.project_id;
      if (!runnerId || typeof project !== 'string' || project.length > 128 || !project) denied();
      const { rows: [runner] } = await pool.query<{ group_id: string }>('SELECT group_id FROM runners WHERE runner_id = $1', [runnerId]);
      if (!runner) denied();
      return { body: { bindings: await functionBindingsForProject(pool, orgId, runner.group_id, project) } };
    },
  }, {
    method: 'POST', path: '/internal/egress/charge', callers: ['gateway'],
    async handle({ body }) {
      const { claims, config } = await pinned(body);
      const limits = config.connection_limits;
      if (!validConnectionLimits(limits)) denied();
      const { connection, max_requests, response_bytes } = body as Record<string, unknown>;
      const call = connection !== undefined;
      if (call ? (typeof connection !== 'string' || !connection || connection.length > 128 ||
          typeof max_requests !== 'number' || !Number.isSafeInteger(max_requests) || max_requests < 1 || max_requests > 200 ||
          response_bytes !== undefined) :
        (typeof response_bytes !== 'number' || !Number.isSafeInteger(response_bytes) || response_bytes < 0 ||
          response_bytes > 1048576)) denied();
      // The verified grant selects the slot. Upsert serializes concurrent charges
      // across listeners, including a replacement claim for the same step run.
      const { rows: [result] } = await pool.query<{ live: boolean; admitted: boolean }>(
        `WITH live AS (
           SELECT project_id, agent_id, step_run_id FROM slots
           WHERE project_id=$1 AND agent_id=$2 AND step_run_id=$3 AND group_id=$4 AND runner_id=$5
             AND agent_version_id=$6 AND claim_id=$7 AND claim_generation=$8
             AND released_at IS NULL AND expires_at > now()
         ), charged AS (
           INSERT INTO agent_connection_usage AS u (project_id,agent_id,step_run_id,requests,response_bytes,per_connection)
           SELECT project_id,agent_id,step_run_id,$9,$10,
             CASE WHEN $11::text IS NULL THEN '{}'::jsonb ELSE jsonb_build_object($11::text,1) END
           FROM live WHERE $10::int <= $13
           ON CONFLICT (project_id,agent_id,step_run_id) DO UPDATE
             SET updated_at=now(), requests=u.requests+$9, response_bytes=u.response_bytes+$10,
                 per_connection=CASE WHEN $11::text IS NULL THEN u.per_connection ELSE
                   jsonb_set(u.per_connection,ARRAY[$11::text],to_jsonb(coalesce((u.per_connection->>$11::text)::int,0)+1)) END
             WHERE u.requests+$9 <= $12 AND u.response_bytes+$10 <= $13
               AND ($11::text IS NULL OR (u.response_bytes < $13 AND coalesce((u.per_connection->>$11::text)::int,0) < $14))
           RETURNING 1
         ) SELECT EXISTS(SELECT FROM live) AS live, EXISTS(SELECT FROM charged) AS admitted`,
        [claims.project_id, claims.agent_id, claims.sub, claims.group_id, claims.runner_id, claims.agent_version,
          claims.claim_id, claims.generation, call ? 1 : 0, response_bytes ?? 0, connection ?? null,
          limits.requests, limits.response_bytes, max_requests ?? 0]);
      if (!result?.live) denied();
      if (!result.admitted) throw new HttpError(413, 'egress.limit', 'Connection limit exceeded');
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/egress/policy', callers: ['gateway'],
    async handle({ body }) {
      const claims = await capabilityClaims(body);
      const context = gatewayClaim(claims);
      const { rows: [policy] } = await pool.query<{ default_egress: NonNullable<AgentConfig['egress']>; function_limits: unknown }>(
        'SELECT default_egress, function_limits FROM policy',
      );
      if (!policy) denied();
      if (context.function) {
        const { rows: [group] } = await pool.query<{ sandbox: { egress?: AgentConfig['egress'] }; function_limits: unknown }>(
          `SELECT sandbox, function_limits FROM groups WHERE group_id = $1 AND kind = 'native' AND (all_projects OR projects ? $2)`,
          [claims.group_id, claims.project_id]);
        if (!group) denied();
        const pins = Object.values(context.function.execution.connections);
        const config = { credentials: pins.map((pin) => ({ credential_id: pin.connection_id, delivery: 'proxy' })) } as AgentConfig;
        const eligible = await labels({ ...claims, connections: pins.map((pin) => pin.connection_id) }, config, 'proxy');
        const { rows } = await pool.query<{ id: string; fingerprint: string; binding: { hosts?: string[]; request_policy?: unknown } }>(
          `SELECT id, encode(binding_hash, 'hex') AS fingerprint, binding FROM credentials WHERE id = ANY($1::text[])`,
          [Object.keys(eligible)]);
        const declared: Record<string, 'read' | 'write'> = {};
        const credentialLabels: Record<string, Label> = {};
        const bindingHashes: Record<string, string> = {};
        for (const row of rows) {
          const pin = pins.find((pin) => pin.connection_id === row.id && pin.fingerprint === row.fingerprint);
          if (!pin || !row.binding.request_policy || pin.privilege !== eligible[row.id] ||
              (context.readOnly && pin.privilege !== 'read') || (pin.privilege === 'destructive' && !claims.destructive)) continue;
          credentialLabels[row.id] = pin.privilege;
          bindingHashes[row.id] = row.fingerprint;
          for (const host of row.binding.hosts ?? []) {
            if (claims.network && !claims.network.includes(host)) continue;
            declared[host] = !context.readOnly && pin.permits_mutation || declared[host] === 'write' ? 'write' : 'read';
          }
        }
        const rules = (items: AgentConfig['egress']) => Object.fromEntries(validateEgress(items)
          .filter(({ label }) => label === 'read' || label === 'write').map(({ host, label }) => [host, label])) as EgressPolicy['layers'][number];
        return { body: { destructive: claims.destructive && !context.readOnly, credentialLabels, bindingHashes,
          functionLimits: functionLimits(policy.function_limits, group.function_limits),
          layers: [rules(policy.default_egress), group.sandbox.egress ? rules(group.sandbox.egress) : rules(policy.default_egress), declared] } satisfies EgressPolicy };
      }
      const { config } = await pinned(body);
      checkConnectionSupport(body, config);
      const hosts = validateEgress(config.egress);
      const narrowing = claims.network?.map((host) => host.toLowerCase());
      const rules = (entries: typeof hosts) => Object.fromEntries(entries
        .filter(({ label }) => claims.reach !== 'read' || label === 'read')
        .map(({ host, label }) => [host, label])) as EgressPolicy['layers'][number];
      const credentialLabels = await labels(claims, config, 'proxy');
      const real = context.keyed ? [] : await envValues(claims, config, credentialLabels);
      const { rows: bindings } = Object.keys(credentialLabels).length ? await pool.query<{ id: string; hash: string; name: string }>(
        `SELECT id, encode(binding_hash, 'hex') AS hash, name FROM credentials WHERE id = ANY($1::text[]) AND binding ? 'request_policy'`,
        [Object.keys(credentialLabels)]) : { rows: [] };
      const reply: EgressPolicy = {
        ...(config.connection_limits && { connectionLimits: config.connection_limits }),
        destructive: claims.destructive,
        credentialLabels,
        bindingHashes: Object.fromEntries(bindings.map(({ id, hash }) => [id, hash])),
        connectionNames: Object.fromEntries(bindings.map(({ id, name }) => [id, name])),
        ...(real.length && { envValues: real }),
        layers: [rules(validateEgress(policy.default_egress)), rules(hosts),
          rules(hosts.filter(({ host }) => !narrowing || narrowing.includes(host)))],
      };
      return { body: reply };
    },
  }, {
    method: 'POST', path: '/internal/egress/audit', callers: ['gateway'],
    async handle({ body }) {
      // The gateway reports what it did with a credential variable: a real
      // value handed to a sandbox, or a request blocked because it carried a
      // placeholder to a host the credential does not declare. Never values.
      const input = body as { action?: unknown; credential_id?: unknown; detail?: unknown } | null;
      const detail = input?.detail as Record<string, unknown> | undefined;
      const host = typeof detail?.host === 'string' && /^[a-z0-9.-]{1,253}$/.test(detail.host);
      if (input?.action === 'access.blocked') {
        const { claims,config } = await pinned(body);
        // Accept only a configured destination, never a worker's URL, path,
        // query, tool argument, or an arbitrary DNS label from the sandbox.
        const destination = config.egress?.find(entry => entry.host === detail?.host);
        const layer = detail?.layer;
        if (typeof layer !== 'string' || !['organization','agent','step','environment','connection'].includes(layer)) denied();
        await recordDenial(pool, claims, destination?.host ?? 'Unlisted host', layer);
        return { status:204 };
      }
      const valid = input?.action === 'runner.secret_in_response' ? !!detail && !Object.keys(detail).length
        : input?.action === 'credential.env_injected'
        ? typeof detail?.variable === 'string' && /^[A-Z_][A-Z0-9_]{0,127}$/.test(detail.variable) &&
          (Object.keys(detail).length === 1 || (Object.keys(detail).length === 2 && isCredentialFile(detail)))
        : input?.action === 'credential.placeholder_blocked' ? host && Object.keys(detail!).length === 1
          : input?.action === 'credential.request_admitted' && host && Object.keys(detail!).length === 5 &&
            typeof detail?.route === 'string' && /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/.test(detail.route) &&
            typeof detail.method === 'string' && /^[A-Z]{3,7}$/.test(detail.method) &&
            ['read', 'write', 'destructive'].includes(String(detail.effect)) &&
            typeof detail.fingerprint === 'string' && /^[0-9a-f]{64}$/.test(detail.fingerprint);
      if (!valid || typeof input?.credential_id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(input.credential_id)) {
        throw new HttpError(400, 'egress.invalid_audit', 'invalid egress audit record');
      }
      const claims = await capabilityClaims(body);
      if (input.action === 'runner.secret_in_response') {
        await securityEvent(pool, claims, input.action, input.credential_id);
        return { status: 204 };
      }
      if (input.action === 'credential.env_injected') {
        const { config } = await pinned(body);
        if (!(await envValues(claims, config)).includes(input.credential_id)) denied();
        if (detail?.file) {
          const environment = await sandboxEnvironment(claims, config, 'small');
          if (!environment?.credential_variables?.some((entry) => entry.value && entry.name === detail.variable &&
              entry.credential_id === input.credential_id && entry.file?.file === detail.file)) denied();
        }
      }
      await appendAudit(pool, {
        actor: { kind: 'process', id: 'gateway' }, action: input.action as string, resource_type: 'credential',
        resource_id: input.credential_id, group_id: claims.group_id, runner_id: claims.runner_id,
        detail: { ...detail, step_run_id: claims.sub, agent_id: claims.agent_id, agent_version: claims.agent_version },
      });
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/mcp/snapshot', callers: ['gateway'],
    async handle({ body }) {
      const { claims, config } = await pinned(body);
      const destructive = claims.destructive;
      const { rows } = await pool.query<{
        id: string; url: string; transport: string; credential_id: string | null; credential_type: string | null; credential_name: string | null; sharing: unknown;
        tool_labels: Record<string, Label>; never_allowed: string[]; tools: { name: string }[];
      }>(
        `SELECT m.id, m.url, m.transport, m.credential_id, m.sharing, m.tool_labels, m.never_allowed, s.tools, c.type AS credential_type, c.name AS credential_name
         FROM mcp_servers m JOIN mcp_tool_snapshots s ON s.server_id = m.id AND s.id = m.pinned_snapshot_id
         LEFT JOIN credentials c ON c.id = m.credential_id
         WHERE m.id = ANY($1::text[]) AND m.storage = 'runbook'`,
        [(config.mcp ?? []).map(({ server_id }) => server_id)],
      );
      const credentialLabels = await labels(claims, config, 'mcp');
      const servers = rows.flatMap((row) => {
        if (!sharedWith(row.sharing, claims.project_id) || (row.credential_id &&
            !allowsCredential(credentialLabels, row.credential_id, destructive))) return [];
        const tools = row.tools.flatMap((tool) => {
          const label = Object.hasOwn(row.tool_labels, tool.name) ? row.tool_labels[tool.name] : 'destructive';
          if ((row.credential_id && credentialLabels[row.credential_id] === 'read' && label !== 'read') ||
              (row.credential_id && label === 'destructive' && credentialLabels[row.credential_id] !== 'destructive') ||
              (claims.reach === 'read' && label !== 'read') || (!destructive && label !== 'read' && label !== 'write') || row.never_allowed.includes(tool.name) ||
              !config.mcp?.some((entry) => entry.server_id === row.id && entry.tool === tool.name)) return [];
          return [{ tool, label }];
        });
        return tools.length ? [{ id: row.id, url: row.url, transport: row.transport,
          ...(row.credential_id && { credential_id: row.credential_id }),
          ...(row.credential_name && { credential_name: row.credential_name }),
          ...(row.credential_type === 'mcp-oauth' && { oauth: true }), tools }] : [];
      });
      const requested = (body as { requested?:unknown }).requested;
      if (typeof requested === 'string' && !servers.some(server =>
          server.tools.some(entry => server.id+'__'+entry.tool.name === requested))) {
        const tool = config.mcp?.find(entry => entry.server_id+'__'+entry.tool === requested);
        const server = rows.find(row => row.id === tool?.server_id);
        const layer = !tool ? 'agent' : !server || server.never_allowed.includes(tool.tool) ||
          !sharedWith(server.sharing,claims.project_id) ? 'connection' :
          claims.reach === 'read' || (!destructive && (server.tool_labels[tool.tool] ?? 'destructive') === 'destructive') ? 'step' : 'connection';
        await recordDenial(pool, claims, tool?.tool ?? 'Unlisted tool', layer);
      }
      return { body: { destructive, credentialLabels, servers } };
    },
  }, {
    method: 'POST', path: '/internal/transcripts', callers: ['gateway'], maxBodyBytes: MAX_TRANSCRIPT_BYTES + 8192,
    async handle({ body }) {
      const record = body as { capability?: unknown; role?: TranscriptRole; value?: unknown } | null;
      if (typeof record?.capability !== 'string' || !record.role || !TRANSCRIPT_ROLES.includes(record.role) ||
          !Object.hasOwn(record, 'value')) {
        throw new HttpError(400, 'transcript.invalid_record', 'invalid transcript record');
      }
      const entry = JSON.stringify({ role: record.role, value: record.value });
      if (Buffer.byteLength(entry) > MAX_TRANSCRIPT_BYTES) {
        throw new HttpError(413, 'transcript.chunk_too_large', 'transcript chunk is too large');
      }
      const claims = await verifier.verifyCapability(record.capability);
      await pool.query(
        `INSERT INTO transcripts(step_run_id, group_id, runner_id, project_id, agent_id, claim_id, generation, entry)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [claims.sub, claims.group_id, claims.runner_id, claims.project_id, claims.agent_id, claims.claim_id, claims.generation, entry],
      );
      return { status: 204 };
    },
  }, {
    method: 'POST', path: '/internal/mcp/tool-calls', callers: ['gateway'],
    async handle({ body }) {
      const row = body as Partial<ToolCallRecord> | undefined;
      const size = (value: unknown) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= 2_147_483_647;
      if (!row || typeof row.capability !== 'string' || typeof row.server_id !== 'string' || !row.server_id ||
          typeof row.tool !== 'string' || !row.tool || !row.args_redacted || typeof row.args_redacted !== 'object' ||
          Array.isArray(row.args_redacted) || !size(row.args_bytes) || !size(row.result_bytes) || !size(row.duration_ms) ||
          (row.error !== undefined && row.error !== 'tool_failed' && row.error !== 'tool_unavailable')) {
        throw new HttpError(400, 'mcp.invalid_record', 'invalid tool call record');
      }
      const claims = await verifier.verifyCapability(row.capability);
      await pool.query(
        `INSERT INTO tool_calls(step_run_id, group_id, runner_id, project_id, agent_id, server_id, tool,
           args_redacted, args_bytes, result_bytes, duration_ms, error) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)`,
        [claims.sub, claims.group_id, claims.runner_id, claims.project_id, claims.agent_id,
          row.server_id, row.tool, JSON.stringify(row.args_redacted), row.args_bytes, row.result_bytes, row.duration_ms, row.error ?? null],
      );
      return { status: 204 };
    },
  }];
}
