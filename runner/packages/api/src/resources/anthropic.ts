// runner-api's internal routes for the Anthropic Runner (design §5.3, §6).
// The coordinator (`anthropic` process) has no database: it reads the step it
// runs, records the Managed Agents agents, environments and sessions it made,
// settles a reattached session's hold, reports its state for the install
// heartbeat and writes audit entries here. The sandbox worker
// (`anthropic-sandbox`) discovers queues, looks up sessions and audits foreign work.
//
// The `anthropic` process token acts for the install's one Anthropic runner
// (`ctx.runnerId`), so every route checks that the step or session belongs
// to that runner.
import { randomUUID } from 'node:crypto';
import type pg from 'pg';
import type { CapabilityVerifier } from '@runbook/runner-shared/capability';
import type { RunnerStep } from '@runbook/runner-shared/agent/step';
import { anthropicEnvironmentHash, anthropicEnvironmentParams } from '@runbook/runner-shared/anthropic-environment';
import { appendAudit } from '@runbook/runner-shared/audit';
import { withTransaction } from '@runbook/runner-shared/db';
import type { ClaudeEffort } from '@runbook/runner-shared/claude-settings';
import type { Delivery, GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { SettleRequest } from '@runbook/runner-shared/contracts/internal';
import { HttpError, type Route, type RouteContext } from '@runbook/runner-shared/http';
import { findSecretShapedValues } from '@runbook/runner-shared/secret-shape';
import type { RunnerStates } from '../installation-heartbeat.ts';
import { reconcile, settle } from '../ledger/settle.ts';
import { awsCredentials, sharedWith, validateEgress, type AgentConfig } from './agents.ts';
import { environmentKeyProblem, environmentPin, sandboxImage, SHARED_WITH_NO_PROJECT } from './environments.ts';
import { allowsCredential, credentialLabels } from './gateway.ts';
import { verifyModelProfile } from './profile-verification.ts';
import { stepVaults } from './anthropic-vaults.ts';
import { agentVaultServers, checkVaultSelection, vaultEnvCredentials } from './anthropic-vault-selection.ts';

export const ANTHROPIC_PROVIDER_TYPES = ['anthropic-api', 'anthropic-google-cloud'] as const;
const SESSION_STATUSES = ['starting', 'running', 'ended', 'orphaned'] as const;
const LIST_LIMIT = 500;
/**
 * The shortest silence after which a replica may take a session over. The
 * coordinator writes its rows far more often; a shorter window would let a
 * misconfigured replica take a live owner's session.
 */
export const MIN_STALE_AFTER_MS = 30_000;
/** A queue creation claim older than this was left by a replica that died while creating: another may take it. */
export const CREATION_STALE_MS = 5 * 60_000;

/** The self-hosted queues recorded for a Runbook environment and provider (`$1`, `$2`). */
const RECORDED_QUEUES = `SELECT m.ma_environment_id FROM anthropic_environments m
  JOIN environment_versions v ON v.id = m.environment_version_id
  WHERE v.environment_id = $1 AND m.provider_id = $2 AND v.config->>'sandbox' = 'self_hosted'`;

interface Options {
  /** runner-api's own pool (rb_api). */
  pool: pg.Pool;
  /** The scheduler's pool (rb_scheduler), which owns the ledger. */
  ledger: pg.Pool;
  verifier: Pick<CapabilityVerifier, 'verifyCapability'>;
  orgId: string;
  states: RunnerStates;
  now?: () => number;
  wakeAlerts?: () => void;
}

interface ProfileRow {
  id: string;
  name: string;
  model: string;
  options: { effort?: ClaudeEffort; max_output_tokens?: unknown };
  sharing: unknown;
  provider_id: string;
  provider_type: string;
  provider_sharing: unknown;
  credential_id: string | null;
  endpoint: string | null;
  project_id: string | null;
  workspace_id: string | null;
  verification: string;
}

interface SessionRow {
  step_run_id: string;
  claim_id: string;
  /** The claim's generation, for asking the vault for the claim's capability after a reattach. */
  generation: number;
  session_id: string;
  provider_id: string;
  ma_agent_id: string;
  ma_version: number;
  ma_environment_id: string;
  owner: string;
  status: typeof SESSION_STATUSES[number];
  last_event_id: string | null;
  budget_cents: number;
  list_cost_cents: number | null;
  sandbox_id: string | null;
  reservation_id: string | null;
  created_at_ms: number;
  ended_at_ms: number | null;
}

function denied(): never {
  throw new HttpError(403, 'anthropic.denied', 'Anthropic runner resource unavailable');
}
function invalid(what: string): never {
  throw new HttpError(400, 'anthropic.invalid', `invalid ${what}`);
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const id = (value: unknown, max = 256): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= max && /^[\x21-\x7e]+$/.test(value);
const count = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

/** Reads `bigint` columns (strings from pg) back as numbers. */
function sessionView(row: Record<string, unknown>): SessionRow {
  const n = (value: unknown) => (value === null || value === undefined ? null : Number(value));
  return {
    step_run_id: String(row.step_run_id), claim_id: String(row.claim_id), generation: Number(row.claim_generation),
    session_id: String(row.session_id),
    provider_id: String(row.provider_id), ma_agent_id: String(row.ma_agent_id), ma_version: Number(row.ma_version),
    ma_environment_id: String(row.ma_environment_id), owner: String(row.owner), status: row.status as SessionRow['status'],
    last_event_id: (row.last_event_id as string | null) ?? null, budget_cents: Number(row.budget_cents),
    list_cost_cents: n(row.list_cost_cents), sandbox_id: (row.sandbox_id as string | null) ?? null,
    reservation_id: (row.reservation_id as string | null) ?? null, created_at_ms: Number(row.created_at_ms),
    ended_at_ms: n(row.ended_at_ms),
  };
}

function sessionBody(stepRunId: string, body: unknown): SessionRow {
  if (!isRecord(body) || body.step_run_id !== stepRunId) invalid('session row');
  const nullable = <T>(value: unknown, check: (item: unknown) => item is T) => value === null || check(value);
  const row = body as unknown as SessionRow;
  if (!id(row.claim_id) || !count(row.generation) || row.generation < 1 || !id(row.session_id) || !id(row.provider_id) ||
      !id(row.ma_agent_id) ||
      !count(row.ma_version) || row.ma_version < 1 || !id(row.ma_environment_id) || !id(row.owner) ||
      !SESSION_STATUSES.includes(row.status) || !nullable(row.last_event_id, id) || !count(row.budget_cents) ||
      !nullable(row.list_cost_cents, count) || !nullable(row.sandbox_id, id) ||
      (row.reservation_id !== undefined && !nullable(row.reservation_id, id)) || !count(row.created_at_ms) ||
      !nullable(row.ended_at_ms, count)) invalid('session row');
  return row;
}

function milliseconds(ctx: RouteContext, name: string): number {
  const raw = ctx.query?.[name];
  const value = raw === undefined || !/^\d{1,15}$/.test(raw) ? NaN : Number(raw);
  if (!Number.isSafeInteger(value)) invalid(name);
  return value;
}

export function anthropicResources(options: Options): Route[] {
  const { pool, ledger, verifier, orgId, states } = options;
  const now = options.now ?? Date.now;
  const callers = ['anthropic'] as const;

  function runner(ctx: RouteContext): string {
    if (!ctx.runnerId) denied();
    return ctx.runnerId;
  }

  /** The step's live slot on this runner, held by this claim. */
  async function liveSlot(claims: GrantClaims) {
    const { rows: [slot] } = await pool.query<{ max_cost_usd: string | null }>(
      `SELECT max_cost_usd FROM slots WHERE step_run_id = $1 AND runner_id = $2 AND group_id = $3 AND claim_id = $4
         AND claim_generation = $5 AND released_at IS NULL AND (expires_at IS NULL OR expires_at > now())`,
      [claims.sub, claims.runner_id, claims.group_id, claims.claim_id, claims.generation]);
    return slot;
  }

  async function stepView(ctx: RouteContext) {
    const body = isRecord(ctx.body) ? ctx.body : {};
    const { step_run_id: stepRunId, claim_id: claimId, capability, profile: requested } = body;
    if (!id(stepRunId) || !id(claimId) || typeof capability !== 'string' ||
        (requested !== undefined && typeof requested !== 'string')) invalid('step request');
    const claims = await verifier.verifyCapability(capability);
    if (claims.sub !== stepRunId || claims.claim_id !== claimId || claims.runner_id !== runner(ctx) ||
        (claims.step_deadline_ms != null && claims.step_deadline_ms <= now()) ||
        (claims.model_profile != null && requested !== undefined && requested !== claims.model_profile)) denied();
    const decision = claims.reach === 'read';
    const slot = await liveSlot(claims);
    if (!slot) denied();
    const { rows: [agent] } = await pool.query<{ name: string; config: AgentConfig }>(
      `SELECT a.name, v.config FROM agent_versions v JOIN agents a ON a.id = v.agent_id
       JOIN groups g ON g.group_id = a.group_id
       WHERE v.id = $1 AND a.id = $2 AND a.project_id = $3 AND a.group_id = $4 AND a.status = 'active'
         AND g.kind = 'anthropic'`,
      [claims.agent_version, claims.agent_id, claims.project_id, claims.group_id]);
    if (!agent) denied();
    const { config } = agent;

    // The default profile is the agent's first; the step may pick another allowed one.
    const { rows: profiles } = await pool.query<ProfileRow>(
      `SELECT p.id, p.name, p.model, p.options, p.sharing, v.id AS provider_id, v.type AS provider_type,
         v.sharing AS provider_sharing, v.credential_id, v.endpoint, v.project_id, v.workspace_id,
         concat(p.updated_at::text, '|', v.updated_at::text) AS verification
       FROM profiles p JOIN providers v ON v.id = p.provider_id
       WHERE p.id = ANY($1::text[]) ORDER BY array_position($1::text[], p.id)`, [config.profiles ?? []]);
    const usable = profiles.filter((row) => sharedWith(row.sharing, claims.project_id) &&
      sharedWith(row.provider_sharing, claims.project_id));
    const fallback = usable[0];
    const name = claims.model_profile ?? requested ?? fallback?.name;
    const selected = usable.find((row) => row.name === name);
    if (!fallback || !selected || selected.provider_id !== fallback.provider_id ||
        (decision && claims.model_id !== selected.model) ||
        !(ANTHROPIC_PROVIDER_TYPES as readonly string[]).includes(selected.provider_type)) denied();

    // The provider's API key must name this group explicitly ("all groups" doesn't count here). The provider's
    // and profile's sharing already admit the project; the key itself is shared with no project, so no agent can
    // use it as a proxy or MCP credential.
    if (selected.provider_type === 'anthropic-api') {
      const { rowCount } = await pool.query(
        `SELECT 1 FROM credentials c WHERE c.id = $1 AND c.org_id = $2 AND c.status = 'active' AND c.type = 'api-key'
           AND c.delivery ? 'model' AND ${SHARED_WITH_NO_PROJECT} AND c.groups ? $3`,
        [selected.credential_id, orgId, claims.group_id]);
      if (!rowCount) throw new HttpError(403, 'anthropic.provider_credential_unavailable',
        'the provider API key must be active, shared with no project and shared with this runner group by name');
    }

    const agentEnvironment = await environmentPin(pool, orgId, config.environment_id, config.environment_version_id,
      !config.environment_version_id);
    if (!agentEnvironment) throw new HttpError(409, 'anthropic.environment_unavailable', 'the agent has no environment');
    // A decision needs a Managed Agents environment ID but has no sandbox tools.
    // Record its cloud environment against a cloud version so self-hosted queue
    // discovery never picks it in place of a self-hosted environment.
    const pinned = decision && agentEnvironment.config.sandbox === 'self_hosted'
      ? await environmentPin(pool, orgId, undefined, undefined, true)
      : agentEnvironment;
    if (!pinned || (decision && pinned.config.sandbox === 'self_hosted')) {
      throw new HttpError(409, 'anthropic.environment_unavailable', 'the installation has no default cloud environment');
    }
    const environment = pinned.config;
    const sandbox = environment.sandbox ?? 'cloud';

    const { rows: [policy] } = await pool.query<{ web_tools: boolean; cloud_unrestricted_network: boolean }>(
      `SELECT anthropic_web_tools AS web_tools, anthropic_cloud_unrestricted_network AS cloud_unrestricted_network
       FROM policy`);
    if (!policy) denied();
    const hosts = validateEgress(config.egress ?? []);
    // A step that narrows its network (the grant's `network`) narrows its cloud sandbox too, which stays limited
    // whatever the org policy: a distinct host set has its own Managed Agents environment (by config hash).
    const narrowing = claims.network?.map((host) => host.toLowerCase()) ?? null;
    const network = decision ? { unrestricted: false, hosts: [] } : narrowing
      ? { unrestricted: false, hosts: hosts.filter(({ host }) => narrowing.includes(host)) }
      : { unrestricted: policy.cloud_unrestricted_network, hosts };
    // Design §6.6: the session's vaults and the MCP servers reached through Anthropic's MCP proxy.
    // The runbook's selected vaults must still resolve and hold no key twice (the core checked at publish, perhaps
    // against an older directory or none): refused here, before any reservation or session.
    if (!decision) await checkVaultSelection(pool, selected.provider_id, claims.project_id, claims.anthropic_vaults);
    const vaults = decision ? { vault_ids: [], mcp_vault_servers: [] }
      : await stepVaults(pool, orgId, claims, config, selected.provider_id);
    // The vault MCP servers' hosts are allowed in the step's environment (Managed Agents requires it).
    const environmentConfig = { ...environment, sandbox, ...(decision && { image: null, setup: null, env: {}, credential_env: {} }) };
    const params = anthropicEnvironmentParams({ sandbox, image: environmentConfig.image, setup: environmentConfig.setup, ...network,
      mcpServers: vaults.mcp_vault_servers });
    const environmentHash = params ? anthropicEnvironmentHash(params) : null;

    const { rows: [recorded] } = await pool.query<{ ma_agent_id: string; ma_version: number; config_hash: string }>(
      'SELECT ma_agent_id, ma_version, config_hash FROM anthropic_agents WHERE agent_version_id = $1 AND provider_id = $2',
      [claims.agent_version, selected.provider_id]);
    // One Managed Agents agent per Runbook agent: an unsynced version maps to the agent's latest synced one.
    const latest = recorded ?? (await pool.query<{ ma_agent_id: string; ma_version: number }>(
      `SELECT r.ma_agent_id, r.ma_version FROM anthropic_agents r JOIN agent_versions v ON v.id = r.agent_version_id
       WHERE v.agent_id = $1 AND r.provider_id = $2 ORDER BY r.synced_at_ms DESC LIMIT 1`,
      [claims.agent_id, selected.provider_id])).rows[0];
    const { rows: [mappedEnvironment] } = environmentHash ? await pool.query<{ ma_environment_id: string }>(
      `SELECT ma_environment_id FROM anthropic_environments
       WHERE environment_version_id = $1 AND provider_id = $2 AND config_hash = $3`,
      [pinned.version_id, selected.provider_id, environmentHash]) : { rows: [] };

    const { rows: [previousSelfHosted] } = sandbox === 'self_hosted' && !mappedEnvironment
      ? await pool.query<{ ma_environment_id: string }>(
        `SELECT m.ma_environment_id FROM anthropic_environments m
         JOIN environment_versions v ON v.id = m.environment_version_id
         WHERE v.environment_id = $1 AND m.provider_id = $2 AND m.config_hash = $3
           AND v.config->>'sandbox' = 'self_hosted'
         ORDER BY m.synced_at_ms DESC, v.version DESC, m.ma_environment_id LIMIT 1`,
        [pinned.id, selected.provider_id, environmentHash]) : { rows: [] };

    const queueId = (mappedEnvironment ?? previousSelfHosted)?.ma_environment_id;
    const keyBound = sandbox === 'self_hosted' && selected.provider_type === 'anthropic-api' && queueId
      ? Boolean((await pool.query(
        `SELECT 1 FROM anthropic_self_hosted_queue_releases
         WHERE org_id = $1 AND environment_id = $2 AND provider_id = $3 AND ma_environment_id = $4
           AND runner_id = $5 AND project_id = $6 LIMIT 1`,
        [orgId, pinned.id, selected.provider_id, queueId, claims.runner_id, claims.project_id])).rowCount)
      : undefined;
    // A key bound to this queue that the view's credential filters refuse: name the problem.
    const { rows: [boundKey] } = keyBound === false ? await pool.query<{
      type: string; status: string; groups: unknown; sharing: unknown;
    }>(
      `SELECT k.type, k.status, k.groups, k.sharing FROM anthropic_environment_key_bindings b
       JOIN credentials k ON k.id = b.credential_id AND k.org_id = $3
       WHERE b.environment_id = $1 AND b.ma_environment_id = $2`, [pinned.id, queueId, orgId]) : { rows: [] };
    const keyProblem = environmentKeyProblem(boundKey, [claims.group_id]);

    const credentials: { credential_id: string; delivery: Delivery }[] = [];
    for (const delivery of decision ? [] : ['proxy', 'mcp'] as const) {
      const allowed = await credentialLabels(pool, orgId, claims, config, delivery);
      for (const credential of Object.keys(allowed)) {
        if (allowsCredential(allowed, credential, claims.destructive)) credentials.push({ credential_id: credential, delivery });
      }
    }
    const maxTokens = Math.min(config.limits.max_tokens, claims.max_tokens ?? Infinity);
    const outputLimit = typeof selected.options.max_output_tokens === 'number' ? selected.options.max_output_tokens : maxTokens;
    const step: RunnerStep = {
      profile: selected.name, provider: selected.provider_type, model: selected.model,
      ...(selected.options.effort && { effort: selected.options.effort }),
      max_output_tokens: Math.min(outputLimit, maxTokens), credentials,
      instructions: config.instructions ?? '', skill_pins: config.skill_pins ?? [],
      limits: { ...config.limits, max_tokens: maxTokens,
        timeout_s: Math.min(config.limits.timeout_s, (claims.timeout_ms ?? Infinity) / 1000),
        // The step's cap from admission, else the agent's: the session budget is always bounded.
        max_cost_usd: slot.max_cost_usd === null ? config.limits.max_cost_usd
          : Math.min(Number(slot.max_cost_usd), config.limits.max_cost_usd ?? Infinity) },
      size: config.sandbox?.size ?? environment.size, has_mcp: !decision && Boolean(config.mcp?.length),
      environment: { image: decision ? null : await sandboxImage(pool, orgId, pinned), has_setup: !decision && Boolean(environment.setup) },
    };
    return {
      profile_verification: selected.verification,
      profile_id: selected.id,
      step,
      agent: {
        agent_id: claims.agent_id, version_id: claims.agent_version, name: agent.name,
        config: {
          instructions: config.instructions ?? '',
          default_profile: { name: fallback.name, model: fallback.model,
            ...(fallback.options.effort && { effort: fallback.options.effort }) },
          hosts,
        },
        config_hash: recorded?.config_hash ?? null,
      },
      environment: {
        id: pinned.id, version_id: pinned.version_id, sandbox, config: environmentConfig,
        config_hash: mappedEnvironment ? environmentHash : null, network,
      },
      provider: {
        id: selected.provider_id, type: selected.provider_type,
        ...(selected.project_id && { project_id: selected.project_id }),
        ...(selected.workspace_id && { workspace_id: selected.workspace_id }),
        ...(selected.credential_id && { credential_id: selected.credential_id }),
        ...(selected.endpoint && { endpoint: selected.endpoint }),
      },
      mapping: {
        ...(latest && { ma_agent_id: latest.ma_agent_id, ma_version: latest.ma_version }),
        ...(mappedEnvironment && { ma_environment_id: mappedEnvironment.ma_environment_id }),
        ...(previousSelfHosted && { previous_self_hosted_environment_id: previousSelfHosted.ma_environment_id }),
        ...(keyBound !== undefined && { environment_key_bound: keyBound }),
        ...(keyProblem && { environment_key_problem: keyProblem }),
      },
      policy: { web_tools: policy.web_tools, cloud_unrestricted_network: policy.cloud_unrestricted_network },
      vault_ids: vaults.vault_ids,
      mcp_vault_servers: vaults.mcp_vault_servers,
      // What the synced agent declares (its ceiling, the same for every step of this version); sessions narrow it.
      agent_vault_servers: await agentVaultServers(pool, orgId, claims.project_id, config, selected.provider_id),
      // Cloud sandboxes bypass the gateway, so nothing could sign for these.
      ...(sandbox !== 'self_hosted' && { unsigned_aws_credentials: await awsCredentials(pool, orgId,
        credentials.filter(({ delivery }) => delivery === 'proxy').map(({ credential_id }) => credential_id)) }),
      // A self-hosted sandbox can't use these: the coordinator fails such a step before its session.
      vault_env_credentials: decision ? [] : await vaultEnvCredentials(pool, orgId, config, vaults.vault_ids),
    };
  }

  async function anthropicProvider(providerId: unknown) {
    if (!id(providerId)) invalid('provider');
    const { rowCount } = await pool.query('SELECT 1 FROM providers WHERE id = $1 AND type = ANY($2::text[])',
      [providerId, ANTHROPIC_PROVIDER_TYPES]);
    if (!rowCount) denied();
    return providerId;
  }

  /**
   * Writes the session row. A row keeps its session, claim and runner; only
   * its owner writes it (a new owner takes it over through `claim-owner`); a
   * finished session stays finished; its ledger hold is fixed once set.
   */
  async function putSession(ctx: RouteContext) {
    const stepRunId = ctx.params.step_run_id ?? '';
    const row = sessionBody(stepRunId, ctx.body);
    const runnerId = runner(ctx);
    // Only a claim this runner held can start a row.
    const { rows: [slot] } = await pool.query<{ group_id: string }>(
      'SELECT group_id FROM slots WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3 LIMIT 1',
      [stepRunId, runnerId, row.claim_id]);
    if (!slot) denied();
    const { rows: [saved] } = await pool.query(
      `INSERT INTO anthropic_sessions(step_run_id, claim_id, claim_generation, session_id, group_id, runner_id, provider_id,
         ma_agent_id, ma_version, ma_environment_id, owner, status, last_event_id, budget_cents, list_cost_cents, sandbox_id,
         reservation_id, created_at_ms, ended_at_ms, owner_seen_at_ms)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,$19,$20)
       ON CONFLICT (step_run_id, claim_id) DO UPDATE SET claim_generation = EXCLUDED.claim_generation,
         provider_id = EXCLUDED.provider_id, ma_agent_id = EXCLUDED.ma_agent_id, ma_version = EXCLUDED.ma_version,
         ma_environment_id = EXCLUDED.ma_environment_id, status = EXCLUDED.status, last_event_id = EXCLUDED.last_event_id,
         budget_cents = EXCLUDED.budget_cents, list_cost_cents = EXCLUDED.list_cost_cents, sandbox_id = EXCLUDED.sandbox_id,
         reservation_id = COALESCE(anthropic_sessions.reservation_id, EXCLUDED.reservation_id),
         ended_at_ms = EXCLUDED.ended_at_ms, owner_seen_at_ms = EXCLUDED.owner_seen_at_ms
       WHERE anthropic_sessions.session_id = EXCLUDED.session_id AND anthropic_sessions.claim_id = EXCLUDED.claim_id
         AND anthropic_sessions.runner_id = EXCLUDED.runner_id AND anthropic_sessions.owner = EXCLUDED.owner
         AND EXCLUDED.claim_generation >= anthropic_sessions.claim_generation
         AND (anthropic_sessions.status IN ('starting', 'running') OR anthropic_sessions.status = EXCLUDED.status)
         AND (anthropic_sessions.reservation_id IS NULL OR EXCLUDED.reservation_id IS NULL
           OR anthropic_sessions.reservation_id = EXCLUDED.reservation_id)
       RETURNING step_run_id`,
      [stepRunId, row.claim_id, row.generation, row.session_id, slot.group_id, runnerId, row.provider_id, row.ma_agent_id,
        row.ma_version, row.ma_environment_id, row.owner, row.status, row.last_event_id, row.budget_cents,
        row.list_cost_cents, row.sandbox_id, row.reservation_id ?? null, row.created_at_ms, row.ended_at_ms, now()],
    ).catch((error: unknown) => {
      // Another step already holds this session ID.
      if ((error as { code?: string }).code === '23505') throw new HttpError(409, 'anthropic.session_conflict', 'session conflict');
      throw error;
    });
    if (saved) return { status: 204 };
    // Refused: say why, so the coordinator knows whether to stop following the session.
    const { rows: [current] } = await pool.query<Record<string, unknown>>(
      `SELECT session_id, claim_id, runner_id, owner, status, claim_generation FROM anthropic_sessions
       WHERE step_run_id = $1 AND claim_id = $2`, [stepRunId, row.claim_id]);
    if (!current || current.session_id !== row.session_id || current.claim_id !== row.claim_id || current.runner_id !== runnerId) {
      throw new HttpError(409, 'anthropic.session_conflict', 'the claim already has another session');
    }
    if (current.owner !== row.owner) throw new HttpError(409, 'anthropic.not_owner', 'another replica owns the session');
    if (Number(current.claim_generation) > row.generation) {
      throw new HttpError(409, 'anthropic.stale_generation', 'the session already has a newer claim generation');
    }
    if (current.status !== 'starting' && current.status !== 'running') {
      throw new HttpError(409, 'anthropic.session_ended', 'the session already ended');
    }
    throw new HttpError(409, 'anthropic.reservation_conflict', 'the session already has a ledger hold');
  }

  /** The live slot of a claim of this step on this runner (the newest one), or null once released. */
  async function claimSlot(stepRunId: string, runnerId: string, claimId: string): Promise<string | null> {
    const { rows: [slot] } = await pool.query<{ id: string }>(
      `SELECT id FROM slots WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3 AND released_at IS NULL
       ORDER BY created_at DESC LIMIT 1`, [stepRunId, runnerId, claimId]);
    return slot?.id ?? null;
  }

  /**
   * Takes a live session over for a new owner in one conditional update: only
   * from the owner the caller saw (`expected_owner`), and only once that owner
   * has been silent for `stale_after_ms` (or the caller already owns it). Of
   * replicas racing for the same row, exactly one wins. A row is one claim's
   * session (`claim_id`): the core reuses a step run's ID for its retries.
   */
  async function claimOwner(ctx: RouteContext) {
    const body = isRecord(ctx.body) ? ctx.body : {};
    if (!id(body.claim_id) || !id(body.owner) || !id(body.expected_owner) || !count(body.stale_after_ms)) {
      invalid('owner claim');
    }
    if (body.stale_after_ms < MIN_STALE_AFTER_MS) {
      throw new HttpError(422, 'anthropic.stale_window_too_short', `stale_after_ms must be at least ${MIN_STALE_AFTER_MS}`);
    }
    const stepRunId = ctx.params.step_run_id ?? '';
    const runnerId = runner(ctx);
    const at = now();
    const { rows: [row] } = await pool.query(
      `UPDATE anthropic_sessions SET owner = $3, owner_seen_at_ms = $4
       WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $7 AND status IN ('starting', 'running')
         AND deleted_at_ms IS NULL AND owner = $5 AND (owner_seen_at_ms < $6 OR owner = $3)
       RETURNING *`,
      [stepRunId, runnerId, body.owner, at, body.expected_owner, at - body.stale_after_ms, body.claim_id]);
    if (row) {
      // The claim's live slot, which the new owner heartbeats and releases (it never saw the admission).
      return { body: { ...sessionView(row), slot_id: await claimSlot(stepRunId, runnerId, String(row.claim_id)) } };
    }
    const { rowCount } = await pool.query(
      'SELECT 1 FROM anthropic_sessions WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3',
      [stepRunId, runnerId, body.claim_id]);
    if (!rowCount) throw new HttpError(404, 'anthropic.session_not_found', 'session not found');
    throw new HttpError(409, 'anthropic.owner_conflict', 'the session has another live owner');
  }

  /**
   * A new claim of a step stops the step's older claims' sessions that are
   * still live before it starts its own: it takes their rows over at once
   * (their owner, if alive, lost the claim and detaches on its next write) and
   * the caller interrupts and settles them. Only a claim with a live slot on
   * this runner, newer than every slot of the claims it supersedes, may.
   */
  async function supersede(ctx: RouteContext) {
    const body = isRecord(ctx.body) ? ctx.body : {};
    if (!id(body.claim_id) || !id(body.owner)) invalid('supersede request');
    const stepRunId = ctx.params.step_run_id ?? '';
    const runnerId = runner(ctx);
    const { rows: [slot] } = await pool.query<{ created_at: Date }>(
      `SELECT created_at FROM slots WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3 AND released_at IS NULL
         AND (expires_at IS NULL OR expires_at > now()) ORDER BY created_at DESC LIMIT 1`,
      [stepRunId, runnerId, body.claim_id]);
    if (!slot) denied();
    const { rows } = await pool.query(
      `UPDATE anthropic_sessions s SET owner = $4, owner_seen_at_ms = $5
       WHERE s.step_run_id = $1 AND s.runner_id = $2 AND s.claim_id <> $3 AND s.status IN ('starting', 'running')
         AND s.deleted_at_ms IS NULL AND NOT EXISTS (
           SELECT 1 FROM slots o WHERE o.step_run_id = s.step_run_id AND o.runner_id = s.runner_id
             AND o.claim_id = s.claim_id AND o.created_at > $6)
       RETURNING s.*`,
      [stepRunId, runnerId, body.claim_id, body.owner, now(), slot.created_at]);
    const sessions = [];
    for (const row of rows) {
      sessions.push({ ...sessionView(row), slot_id: await claimSlot(stepRunId, runnerId, String(row.claim_id)) });
    }
    return { body: { sessions } };
  }

  /** Marks a finished session as deleted at Anthropic, so retention stops listing it. */
  async function markDeleted(ctx: RouteContext) {
    const stepRunId = ctx.params.step_run_id ?? '';
    const claimId = isRecord(ctx.body) ? ctx.body.claim_id : undefined;
    if (!id(claimId)) invalid('session');
    const runnerId = runner(ctx);
    const { rowCount } = await pool.query(
      `UPDATE anthropic_sessions SET deleted_at_ms = COALESCE(deleted_at_ms, $3)
       WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $4 AND status IN ('ended', 'orphaned')`,
      [stepRunId, runnerId, now(), claimId]);
    if (rowCount) return { status: 204 };
    const { rowCount: exists } = await pool.query(
      'SELECT 1 FROM anthropic_sessions WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3',
      [stepRunId, runnerId, claimId]);
    if (!exists) throw new HttpError(404, 'anthropic.session_not_found', 'session not found');
    throw new HttpError(409, 'anthropic.session_live', 'the session has not ended');
  }

  async function listSessions(ctx: RouteContext, where: string, cutoff: number) {
    const { rows } = await pool.query(
      `SELECT * FROM anthropic_sessions WHERE runner_id = $1 AND ${where} ORDER BY step_run_id, claim_id LIMIT ${LIST_LIMIT}`,
      [runner(ctx), cutoff]);
    return { body: { sessions: rows.map(sessionView) } };
  }

  /**
   * Finished sessions past retention, each saying whether our transcript copy
   * exists (live or archived), by session ID after `after_session_id`, so a
   * page of sessions that must be kept doesn't hide the ones after it (a step
   * run has one session per claim).
   */
  async function expiredSessions(ctx: RouteContext) {
    const after = ctx.query?.after_session_id ?? '';
    if (after && !id(after)) invalid('after_session_id');
    const { rows } = await pool.query(
      `SELECT s.*, (EXISTS (SELECT 1 FROM transcripts t WHERE t.step_run_id = s.step_run_id) OR
           EXISTS (SELECT 1 FROM runner_archive_steps a WHERE a.step_run_id = s.step_run_id
             AND cardinality(a.transcript_projects) > 0)) AS transcript_copy
       FROM anthropic_sessions s
       WHERE s.runner_id = $1 AND s.status IN ('ended', 'orphaned') AND s.deleted_at_ms IS NULL AND s.ended_at_ms < $2
         AND s.session_id > $3
       ORDER BY s.session_id LIMIT ${LIST_LIMIT}`,
      [runner(ctx), now() - milliseconds(ctx, 'older_than_ms'), after]);
    return { body: { sessions: rows.map((row) => ({ ...sessionView(row), transcript_copy: row.transcript_copy === true })) } };
  }

  return [
    { method: 'POST', path: '/internal/anthropic/step', callers, handle: async (ctx) => ({ body: await stepView(ctx) }) },
    { method: 'POST', path: '/internal/anthropic/model/verified', callers,
      async handle(ctx) {
        const verification = isRecord(ctx.body) ? ctx.body.verification : undefined;
        if (typeof verification !== 'string' || verification.length > 256) invalid('profile verification');
        const { profile_id } = await stepView(ctx);
        await verifyModelProfile(pool, profile_id, verification);
        return { status: 204 };
      } },
    { method: 'PUT', path: '/internal/anthropic/agents/{agent_version_id}', callers,
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        const versionId = ctx.params.agent_version_id ?? '';
        if (!id(versionId) || !id(body.ma_agent_id) || !count(body.ma_version) || body.ma_version < 1 ||
            !id(body.config_hash, 128)) invalid('agent record');
        const providerId = await anthropicProvider(body.provider_id);
        const { rowCount } = await pool.query(
          `SELECT 1 FROM agent_versions v JOIN agents a ON a.id = v.agent_id JOIN groups g ON g.group_id = a.group_id
           WHERE v.id = $1 AND g.kind = 'anthropic'`, [versionId]);
        if (!rowCount) denied();
        await pool.query(
          `INSERT INTO anthropic_agents(agent_version_id, provider_id, ma_agent_id, ma_version, config_hash, synced_at_ms)
           VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (agent_version_id) DO UPDATE SET provider_id = EXCLUDED.provider_id,
             ma_agent_id = EXCLUDED.ma_agent_id, ma_version = EXCLUDED.ma_version, config_hash = EXCLUDED.config_hash,
             synced_at_ms = EXCLUDED.synced_at_ms`,
          [versionId, providerId, body.ma_agent_id, body.ma_version, body.config_hash, now()]);
        return { status: 204 };
      } },
    { method: 'PUT', path: '/internal/anthropic/environments/{environment_version_id}', callers,
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        const versionId = ctx.params.environment_version_id ?? '';
        if (!id(versionId) || !id(body.ma_environment_id) || !id(body.config_hash, 128) ||
            (body.requires_environment_key !== undefined && typeof body.requires_environment_key !== 'boolean') ||
            (body.replaces_ma_environment_id !== undefined &&
              (!id(body.replaces_ma_environment_id) || body.requires_environment_key !== true))) invalid('environment record');
        const providerId = await anthropicProvider(body.provider_id);
        const { rowCount } = await pool.query(
          'SELECT 1 FROM environment_versions v JOIN environments e ON e.id = v.environment_id WHERE v.id = $1 AND e.org_id = $2',
          [versionId, orgId]);
        if (!rowCount) denied();
        await withTransaction(pool, async (client) => {
          // Under the environment's lock, as a creation claim is taken: a claim can't outlive its queue's record.
          const { rows: [locked] } = await client.query<{ id: string }>(
            `SELECT e.id FROM environments e JOIN environment_versions v ON v.environment_id = e.id
             WHERE v.id = $1 FOR UPDATE OF e`, [versionId]);
          await client.query(
            `WITH replaced_aliases AS (
               UPDATE anthropic_environments m SET ma_environment_id = $4, synced_at_ms = $5
               FROM environment_versions v, environment_versions replacement
               WHERE replacement.id = $1 AND replacement.config->>'sandbox' = 'self_hosted'
                 AND v.environment_id = replacement.environment_id AND v.id <> replacement.id
                 AND v.config->>'sandbox' = 'self_hosted' AND m.environment_version_id = v.id
                 AND m.provider_id = $2 AND m.ma_environment_id = $6::text
             )
             INSERT INTO anthropic_environments(environment_version_id, provider_id, config_hash, ma_environment_id, synced_at_ms)
             VALUES ($1,$2,$3,$4,$5) ON CONFLICT (environment_version_id, provider_id, config_hash)
             DO UPDATE SET ma_environment_id = EXCLUDED.ma_environment_id, synced_at_ms = EXCLUDED.synced_at_ms`,
            [versionId, providerId, body.config_hash, body.ma_environment_id, now(),
              body.replaces_ma_environment_id ?? null]);
          await client.query('DELETE FROM anthropic_environment_creations WHERE environment_id = $1 AND provider_id = $2',
            [locked!.id, providerId]);
        });
        return { status: 204 };
      } },
    { method: 'GET', path: '/internal/anthropic/environments/pending', callers,
      // Self-hosted environments this runner's agents use on a Claude API provider whose queue is missing
      // or has no key bound yet: the coordinator creates (or replaces) them before any step runs there.
      async handle(ctx) {
        const { rows: environments } = await pool.query(`
          SELECT DISTINCT ON (q.environment_id, q.provider_id) q.environment_id, q.environment_version_id, q.provider_id,
            q.ma_environment_id
          FROM anthropic_self_hosted_environment_queues q
          WHERE q.org_id = $1 AND q.runner_id = $2 AND NOT EXISTS (
            SELECT 1 FROM anthropic_self_hosted_queue_releases r
            WHERE r.org_id = q.org_id AND r.environment_id = q.environment_id AND r.provider_id = q.provider_id
              AND r.ma_environment_id = q.ma_environment_id)
          ORDER BY q.environment_id, q.provider_id, q.environment_version_id
          LIMIT ${LIST_LIMIT}`, [orgId, runner(ctx)]);
        return { body: { environments } };
      } },
    { method: 'POST', path: '/internal/anthropic/environments/{environment_version_id}/claim', callers,
      // One replica creates a self-hosted queue: the claim is taken only while the recorded queue is the one
      // the caller means to replace (none for a first queue) and nobody holds a fresh claim.
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        const versionId = ctx.params.environment_version_id ?? '';
        const expected = body.expected_ma_environment_id;
        if (!id(versionId) || (expected !== null && !id(expected))) invalid('environment claim');
        const providerId = await anthropicProvider(body.provider_id);
        const claimed = await withTransaction(pool, async (client) => {
          const { rows: [environment] } = await client.query<{ id: string }>(
            `SELECT e.id FROM environments e JOIN environment_versions v ON v.environment_id = e.id
             WHERE v.id = $1 AND e.org_id = $2 AND e.deleted_at IS NULL FOR UPDATE OF e`, [versionId, orgId]);
          if (!environment) denied();
          const { rows: queues } = await client.query<{ ma_environment_id: string }>(RECORDED_QUEUES,
            [environment.id, providerId]);
          const current = queues.some((queue) => queue.ma_environment_id === expected);
          if (expected === null ? queues.length > 0 : !current) return false;
          const at = now();
          const claimId = randomUUID();
          const { rowCount: taken } = await client.query(
            `INSERT INTO anthropic_environment_creations(environment_id, provider_id, claim_id, claimed_at_ms)
             VALUES ($1,$2,$3,$4)
             ON CONFLICT (environment_id, provider_id) DO UPDATE SET claim_id = EXCLUDED.claim_id,
               claimed_at_ms = EXCLUDED.claimed_at_ms
             WHERE anthropic_environment_creations.claimed_at_ms < $5`,
            [environment.id, providerId, claimId, at, at - CREATION_STALE_MS]);
          return taken ? claimId : null;
        });
        if (!claimed) throw new HttpError(409, 'anthropic.environment_claimed', 'another replica is creating the queue');
        return { body: { claim_id: claimed } };
      } },
    { method: 'DELETE', path: '/internal/anthropic/environments/{environment_version_id}/claim', callers,
      // The holder gives its claim back when the creation failed, so a retry needn't wait for it to go stale.
      async handle(ctx) {
        const versionId = ctx.params.environment_version_id ?? '';
        const claimId = ctx.query?.claim_id;
        if (!id(versionId) || !id(claimId)) invalid('environment claim');
        const providerId = await anthropicProvider(ctx.query?.provider_id);
        await pool.query(
          `DELETE FROM anthropic_environment_creations c USING environment_versions v, environments e
           WHERE v.id = $1 AND e.id = v.environment_id AND e.org_id = $2 AND c.environment_id = e.id
             AND c.provider_id = $3 AND c.claim_id = $4`, [versionId, orgId, providerId, claimId]);
        return { status: 204 };
      } },
    { method: 'PUT', path: '/internal/anthropic/sessions/{step_run_id}', callers, handle: putSession },
    { method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/claim-owner', callers, handle: claimOwner },
    { method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/supersede', callers, handle: supersede },
    { method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/deleted', callers, handle: markDeleted },
    { method: 'GET', path: '/internal/anthropic/sessions/stale', callers,
      // Live sessions whose owning replica hasn't written for a while: another replica reattaches.
      handle: (ctx) => listSessions(ctx, "status IN ('starting', 'running') AND owner_seen_at_ms < $2",
        now() - milliseconds(ctx, 'owner_older_than_ms')) },
    { method: 'GET', path: '/internal/anthropic/sessions/expired', callers,
      // Finished sessions past retention: the retention job deletes them at Anthropic once our copy is confirmed.
      handle: expiredSessions },
    { method: 'GET', path: '/internal/anthropic/environments/self-hosted', callers: ['anthropic-sandbox'],
      async handle(ctx) {
        const { rows: environments } = await pool.query<Record<string, string>>(`
          SELECT DISTINCT ON (ma_environment_id) environment_id, ma_environment_id, provider_id
          FROM anthropic_self_hosted_queue_releases WHERE org_id = $1 AND runner_id = $2
          ORDER BY ma_environment_id, environment_id, provider_id`, [orgId, runner(ctx)]);
        // Claude on Google Cloud queues need no key: the worker serves them with its Google identity.
        const { rows: google } = await pool.query<Record<string, string>>(`
          SELECT DISTINCT ON (ma_environment_id) environment_id, ma_environment_id, provider_id,
            'anthropic-google-cloud' AS provider_type, google_project_id AS project_id, workspace_id
          FROM anthropic_self_hosted_google_queues WHERE org_id = $1 AND runner_id = $2
          ORDER BY ma_environment_id, environment_id, provider_id`, [orgId, runner(ctx)]);
        const listed = new Set(environments.map((row) => row.ma_environment_id));
        return { body: { environments: [...environments, ...google.filter((row) => !listed.has(row.ma_environment_id))] } };
      } },
    { method: 'GET', path: '/internal/anthropic/providers/{provider_id}', callers,
      // What the coordinator needs to pick a session's platform when it knows only the provider ID
      // (a reattach, retention): the type, a Google Cloud provider's project and the workspace. No key.
      async handle(ctx) {
        const providerId = await anthropicProvider(ctx.params.provider_id);
        const { rows: [provider] } = await pool.query<{ type: string; project_id: string | null; workspace_id: string | null }>(
          'SELECT type, project_id, workspace_id FROM providers WHERE id = $1', [providerId]);
        if (!provider) denied();
        // Both types name their workspace (never the default one): a Claude API provider's goes on every request.
        return { body: { id: providerId, type: provider.type,
          ...(provider.type === 'anthropic-google-cloud' && { project_id: provider.project_id }),
          ...(provider.workspace_id && { workspace_id: provider.workspace_id }) } };
      } },
    { method: 'GET', path: '/internal/anthropic/sessions/by-session/{session_id}', callers: ['anthropic', 'anthropic-sandbox'],
      async handle(ctx) {
        const sessionId = ctx.params.session_id ?? '';
        if (!id(sessionId)) invalid('session');
        const { rows: [row] } = await pool.query<{ step_run_id: string; owner: string; status: string; sandbox_id: string | null }>(
          'SELECT step_run_id, owner, status, sandbox_id FROM anthropic_sessions WHERE session_id = $1', [sessionId]);
        if (!row) return { status: 404, body: { error: { code: 'anthropic.session_not_found', message: 'session not found' } } };
        return { body: { step_run_id: row.step_run_id, owner: row.owner, status: row.status,
          ...(row.sandbox_id && { sandbox_id: row.sandbox_id }) } };
      } },
    { method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/settle', callers,
      // A replica that reattached settles the session's hold through its row (it never saw the capability
      // the hold was made with). A hold the ledger already closed when the slot was released is reconciled
      // to the session's real cost (the coordinator also comes here when its own settlement finds it closed).
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        if (!id(body.claim_id) || typeof body.actual_usd !== 'number' || !Number.isFinite(body.actual_usd) ||
            body.actual_usd < 0 || !isRecord(body.usage)) invalid('settlement');
        const runnerId = runner(ctx);
        const stepRunId = ctx.params.step_run_id ?? '';
        const { rows: [session] } = await pool.query<{ reservation_id: string | null }>(
          'SELECT reservation_id FROM anthropic_sessions WHERE step_run_id = $1 AND runner_id = $2 AND claim_id = $3',
          [stepRunId, runnerId, body.claim_id]);
        if (!session?.reservation_id) throw new HttpError(404, 'anthropic.reservation_not_found', 'the session has no hold');
        const request: SettleRequest = { reservation_id: session.reservation_id, actual_usd: body.actual_usd,
          usage: body.usage as Record<string, number> };
        const { rows: [hold] } = await ledger.query<{ step_run_id: string; runner_id: string; status: string; usage_pending: boolean }>(
          "SELECT step_run_id, runner_id, status, usage_pending FROM ledger_reservations WHERE id = $1 AND kind = 'model'",
          [session.reservation_id]);
        if (!hold || hold.step_run_id !== stepRunId || hold.runner_id !== runnerId) denied();
        const alerts = hold.status === 'settled' && hold.usage_pending
          ? await reconcile(ledger, request, { stepId: stepRunId, runnerId })
          : await settle(ledger, request, 'model');
        if (alerts.length) options.wakeAlerts?.();
        return { status: 204 };
      } },
    { method: 'POST', path: '/internal/runners/{runner_id}/state', callers,
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        if (ctx.params.runner_id !== runner(ctx)) denied();
        if (typeof body.status !== 'string' || !/^[a-z_]{1,32}$/.test(body.status) || !count(body.running) ||
            !count(body.capacity) || body.capacity > 10_000 ||
            (body.decision_contract !== undefined && !count(body.decision_contract))) invalid('runner state');
        states.report(runner(ctx), { status: body.status, running: body.running, capacity: body.capacity,
          ...(body.decision_contract !== undefined && { decision_contract: body.decision_contract }) }, now());
        return { status: 204 };
      } },
    { method: 'POST', path: '/internal/anthropic/audit', callers: ['anthropic', 'anthropic-sandbox'],
      async handle(ctx) {
        const body = isRecord(ctx.body) ? ctx.body : {};
        if (typeof body.action !== 'string' || !/^anthropic\.[a-z_]{1,64}$/.test(body.action) ||
            typeof body.resource_type !== 'string' || !/^[a-z_]{1,64}$/.test(body.resource_type) ||
            (body.resource_id !== null && !id(body.resource_id)) || !isRecord(body.detail) ||
            JSON.stringify(body.detail).length > 8192 || findSecretShapedValues(body.detail).length) invalid('audit entry');
        if (ctx.caller === 'anthropic-sandbox' && (body.action !== 'anthropic.foreign_work' ||
            body.resource_type !== 'session' || body.resource_id === null || Object.keys(body.detail).length !== 2 ||
            !id(body.detail.environment_id) || !id(body.detail.work_id))) denied();
        const runnerId = runner(ctx);
        const { rows: [group] } = await pool.query<{ group_id: string }>(
          'SELECT group_id FROM runners WHERE runner_id = $1', [runnerId]);
        await appendAudit(pool, { actor: { kind: 'process', id: ctx.caller }, action: body.action,
          resource_type: body.resource_type, resource_id: body.resource_id as string | null,
          group_id: group?.group_id ?? null, runner_id: runnerId, detail: body.detail });
        return { status: 204 };
      } },
  ];
}
