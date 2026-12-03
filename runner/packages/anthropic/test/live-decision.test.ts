// Live tests of approval decisions by Anthropic agents (v0.2.1, Task 21; final
// review finding I3) against the real Managed Agents API. They spend real
// money, so they run only with RUNBOOK_LIVE_ANTHROPIC=1 and
// RUNBOOK_LIVE_PLATFORM=claude-api or google-cloud, on claude-haiku-5-5 with a
// $0.50 session budget each, and refuse to start a session that could pass the
// shared $5 cap in RUNBOOK_LIVE_SPEND_FILE.
//
// The Runbook side is the offline harness, as in `live.test.ts`: fake claim
// routes, runner-api, core and ledger. The decision view is the one
// runner-api's step route serves for a read grant (no vaults, no MCP, a
// limited cloud environment with no hosts). What the core would accept is
// checked with the core's own rules for `/v1/runner/decisions/{claim}/decide`
// and `/abstain` (crates/runbook-core/src/decisions.rs). Anthropic is real.
//
// Env: as `live.test.ts` (ANTHROPIC_API_KEY and RUNBOOK_LIVE_WORKSPACE_ID, or
// ANTHROPIC_GOOGLE_CLOUD_PROJECT and ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID with
// ADC; RUNBOOK_LIVE_SPEND_FILE; RUNBOOK_LIVE_CASES; RUNBOOK_RECORD_FIXTURES=1).
import Anthropic from '@anthropic-ai/sdk';
import { randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import type { components } from '@runbook/runner-shared/core-client';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { createCoordinator, type CoordinatorDeps } from '../src/main.ts';
import { CLAUDE_API_BASE_URL, claudeApiPlatform, googleCloudPlatform, type MaPlatform } from '../src/platform.ts';
import type { AnthropicStep } from '../src/types.ts';
import { FakeAnthropicApi } from '../test-utils/fake-api.ts';
import { claimedStep, FakeCoreApi } from '../test-utils/core.ts';
import { claimsOf, FakeClaimClients, GROUP, RUNNER, waitFor } from '../test-utils/coordinator.ts';
import { scrubEvents, type FixtureEvent } from '../test-utils/fixtures.ts';
import { makeStep } from '../test-utils/steps.ts';

const env = process.env;
const PLATFORM = env.RUNBOOK_LIVE_PLATFORM;
const GOOGLE = PLATFORM === 'google-cloud';
const API_KEY = GOOGLE ? '' : env.ANTHROPIC_API_KEY ?? '';
const GOOGLE_PROJECT = env.ANTHROPIC_GOOGLE_CLOUD_PROJECT ?? '';
const GOOGLE_WORKSPACE = env.ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID ?? '';
/** The provider's named workspace (never the default one). */
const WORKSPACE = (GOOGLE ? GOOGLE_WORKSPACE : env.RUNBOOK_LIVE_WORKSPACE_ID) ?? '';
const LIVE = env.RUNBOOK_LIVE_ANTHROPIC === '1' &&
  ((PLATFORM === 'claude-api' && Boolean(API_KEY) && /^wrkspc_[A-Za-z0-9]+$/.test(WORKSPACE)) ||
    (GOOGLE && Boolean(GOOGLE_PROJECT) && /^wrkspc_[A-Za-z0-9]+$/.test(GOOGLE_WORKSPACE)));
const TAG = GOOGLE ? 'gcp-' : '';
const RECORD = env.RUNBOOK_RECORD_FIXTURES === '1';
const SPEND_FILE = env.RUNBOOK_LIVE_SPEND_FILE;
const CASES = env.RUNBOOK_LIVE_CASES?.split(',').map((name) => name.trim()).filter(Boolean);
const MODEL = 'claude-haiku-5-5';
const SESSION_CENTS = 50;
const CAP_CENTS = 500;
const RUN = randomBytes(3).toString('hex');
const PREFIX = `ldec_${RUN}`;
const STARTED = new Date(Date.now() - 60_000).toISOString();
const LONG = 300_000;

const runs = (name: string) => LIVE && (!CASES || CASES.includes(name));
const liveIt = (name: string, body: () => Promise<void>, timeout = 600_000) => it.skipIf(!runs(name))(name, body, timeout);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Spend (the shared tally of live-spend.md) ---------------------------------

function tally(): number {
  if (!SPEND_FILE || !existsSync(SPEND_FILE)) return 0;
  return [...readFileSync(SPEND_FILE, 'utf8').matchAll(/list_cost_cents=(\d+)/g)].reduce((sum, [, cents]) => sum + Number(cents), 0);
}

/** Refuses to start `sessions` more sessions when the tally could pass the cap. */
function gate(sessions = 1) {
  if (!SPEND_FILE) throw new Error('RUNBOOK_LIVE_SPEND_FILE is required for live sessions');
  const spent = tally();
  if (spent + sessions * SESSION_CENTS > CAP_CENTS) {
    throw new Error(`spend cap: ${spent} cents spent, ${sessions} more session(s) at ${SESSION_CENTS} cents would pass ${CAP_CENTS}`);
  }
}

const booked: { id: string; label: string; cents: number; active: number }[] = [];

type Session = Awaited<ReturnType<Anthropic['beta']['sessions']['retrieve']>>;
const usageOf = (session: Session) => session.usage as unknown as {
  list_cost?: { amount?: string }; active_seconds?: number; input_tokens?: number; output_tokens?: number;
  cache_read_input_tokens?: number; cache_creation?: Record<string, number> };

/** Ends a session (interrupt until it isn't running), books its cost, then deletes it unless kept. */
async function finish(client: Anthropic, id: string, label: string, keep = false): Promise<Session> {
  let session = await client.beta.sessions.retrieve(id);
  for (let attempt = 0; session.status === 'running' && attempt < 10; attempt++) {
    await client.beta.sessions.events.send(id, { events: [{ type: 'user.interrupt' }] }).catch(() => undefined);
    await sleep(3_000);
    session = await client.beta.sessions.retrieve(id);
  }
  if (!booked.some((entry) => entry.id === id)) {
    const usage = usageOf(session);
    const entry = { id, label, cents: Number(usage.list_cost?.amount ?? 0), active: usage.active_seconds ?? 0 };
    booked.push(entry);
    if (SPEND_FILE) {
      appendFileSync(SPEND_FILE, `- ${new Date().toISOString()} ${id} case=${label} platform=${PLATFORM} status=${session.status} ` +
        `list_cost_cents=${entry.cents} active_seconds=${entry.active} input_tokens=${usage.input_tokens ?? 0} ` +
        `output_tokens=${usage.output_tokens ?? 0} cache_read=${usage.cache_read_input_tokens ?? 0} ` +
        `cache_write=${Object.values(usage.cache_creation ?? {}).reduce((sum, value) => sum + value, 0)}\n`);
    }
  }
  if (!keep) {
    for (let attempt = 0; attempt < 5; attempt++) {
      try {
        await client.beta.sessions.delete(id);
        break;
      } catch (error) {
        if (error instanceof Anthropic.NotFoundError) break;
        await sleep(3_000);
      }
    }
  }
  return session;
}

const kept = { agents: new Set<string>(), sessions: new Set<string>(), environments: new Set<string>() };

/** This run's sessions (by step run metadata), ended and booked; kept ones stay. */
async function sweep(label: string) {
  const client = admin();
  const ours: string[] = [];
  for await (const session of client.beta.sessions.list({ 'created_at[gte]': STARTED, limit: 100 })) {
    if (String(session.metadata['runbook_step_run_id'] ?? '').includes(PREFIX)) ours.push(session.id);
  }
  for (const id of ours) await finish(client, id, label, kept.sessions.has(id));
}

// --- The real API -------------------------------------------------------------

const INVOKE_PREFIX = /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/workspaces\/[^/]+\/invoke(?=\/)/;
/** Requests to Anthropic: method, host, path and status, and which credential headers were present (never values). */
const traffic: { method: string; host: string; path: string; status: number; prefixed: boolean; apiKey: boolean;
  workspaceHeader: boolean; bearer: boolean }[] = [];
/** Each session create: the `agent` the coordinator sent and the `agent` the API echoed (no secrets in either). */
const creates: { sent: Record<string, unknown>; echoed?: Record<string, unknown>; status: number; error?: string }[] = [];

const recording: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  const path = url.pathname.replace(INVOKE_PREFIX, '');
  const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
  const response = await fetch(input, init);
  if (!response.ok) {
    // An error body names what the API refused (it carries no secret); kept short.
    const text = await response.clone().text().catch(() => '');
    process.stderr.write(`anthropic ${response.status} ${method} ${path}: ${text.slice(0, 800)}\n`);
  }
  if (method === 'POST' && path === '/v1/sessions' && typeof init?.body === 'string') {
    const sent = (JSON.parse(init.body) as { agent: Record<string, unknown> }).agent;
    const text = await response.clone().text().catch(() => '');
    let echoed: Record<string, unknown> | undefined;
    try { echoed = (JSON.parse(text) as { agent?: Record<string, unknown> }).agent; } catch { /* not JSON */ }
    creates.push({ sent, status: response.status, ...(echoed && { echoed }), ...(!response.ok && { error: text.slice(0, 800) }) });
  }
  traffic.push({ method, host: url.host, path: path + url.search, status: response.status,
    prefixed: INVOKE_PREFIX.test(url.pathname), apiKey: headers.has('x-api-key'),
    workspaceHeader: headers.has('anthropic-workspace-id'), bearer: /^Bearer \S+$/.test(headers.get('authorization') ?? '') });
  return response;
};

const googlePlatform = (fetcher?: typeof fetch) => googleCloudPlatform({ project: GOOGLE_PROJECT,
  workspaceId: GOOGLE_WORKSPACE, ...(fetcher && { fetch: fetcher }) });
const admin = (): Anthropic => (GOOGLE ? googlePlatform().client()
  : new Anthropic({ apiKey: API_KEY, baseURL: CLAUDE_API_BASE_URL, logLevel: 'off',
    defaultHeaders: { 'anthropic-workspace-id': WORKSPACE } }));
const livePlatform = (): MaPlatform => (GOOGLE ? googlePlatform(recording) : claudeApiPlatform({ apiKey: API_KEY, fetch: recording }));
const liveProvider = (): AnthropicStep['provider'] => (GOOGLE
  ? { id: 'prov_gcp', type: 'anthropic-google-cloud', project_id: GOOGLE_PROJECT, workspace_id: GOOGLE_WORKSPACE }
  : { id: 'prov_1', type: 'anthropic-api', credential_id: 'cred_1', workspace_id: WORKSPACE });

afterAll(async () => {
  if (!LIVE) return;
  await sweep('final');
  const client = admin();
  for await (const agent of client.beta.agents.list({ limit: 100 })) {
    if (String(agent.metadata['runbook_agent_id'] ?? '').includes(PREFIX) && !kept.agents.has(agent.id) && agent.archived_at === null) {
      await client.beta.agents.archive(agent.id).catch(() => undefined);
    }
  }
  for await (const environment of client.beta.environments.list({ limit: 100 })) {
    if (String(environment.metadata['runbook_environment_id'] ?? '').includes(PREFIX) && !kept.environments.has(environment.id)) {
      await client.beta.environments.delete(environment.id).catch(() => undefined);
    }
  }
  const failures = traffic.filter(({ status }) => status >= 400);
  process.stderr.write(`live traffic: ${traffic.length} requests, non-2xx: ${JSON.stringify(failures)}\n`);
  if (GOOGLE) {
    // On Google Cloud every request went to claude.googleapis.com under the invoke prefix with a Google bearer token.
    expect(traffic.filter(({ host, prefixed, apiKey, workspaceHeader, bearer }) =>
      host !== 'claude.googleapis.com' || !prefixed || apiKey || workspaceHeader || !bearer)).toEqual([]);
  }
  process.stderr.write(`live sessions: ${JSON.stringify(booked)}\nkept: ${JSON.stringify({ agents: [...kept.agents],
    sessions: [...kept.sessions], environments: [...kept.environments] })}\n`);
}, LONG);

// --- Fixtures -----------------------------------------------------------------

function writeFixture(name: string, events: FixtureEvent[]) {
  const text = scrubEvents(events).map((event) => JSON.stringify(event)).join('\n') + '\n';
  for (const forbidden of ['sk-ant-', 'ya29.', 'trb_', ...(API_KEY ? [API_KEY] : []), ...(GOOGLE_PROJECT ? [GOOGLE_PROJECT] : [])]) {
    expect(text).not.toContain(forbidden);
  }
  if (RECORD) writeFileSync(fileURLToPath(new URL(`./fixtures/${PLATFORM}/${name}.jsonl`, import.meta.url)), text);
}

async function sessionEvents(id: string): Promise<FixtureEvent[]> {
  const events: FixtureEvent[] = [];
  for await (const event of admin().beta.sessions.events.list(id, { limit: 1000 })) events.push(event as unknown as FixtureEvent);
  return events;
}

// --- The Runbook side ---------------------------------------------------------

type ClaimedDecision = components['schemas']['ClaimedDecisionRead'];
type Options = ClaimedDecision['decision']['options'];
const SHIP_OR_HOLD: Options = [{ id: 'ship', title: 'Ship the release', auto: false },
  { id: 'hold', title: 'Hold the release', auto: false }];

const decisionRecord = (stepRunId: string, prompt: string, options: Options = SHIP_OR_HOLD): ClaimedDecision => ({
  kind: 'decision', step_run_id: stepRunId, decision: { prompt, options, model_profile: 'live', max_tokens: 20_000 },
});

/** The agent's step view (as `live.test.ts`): Haiku, a cloud environment, a $0.50 cap. */
function liveView(label: string): AnthropicStep {
  const view = makeStep({
    agentId: `ag_${PREFIX}_${label}`, versionId: `agv_${PREFIX}_${label}`, name: `runbook-live-decision-${TAG}${label}-${RUN}`,
    instructions: 'You are a Runbook live test agent reviewing release approvals. Keep replies short.',
    defaultProfile: { name: 'live', model: MODEL, effort: 'low' },
    environmentId: `env_rb_${PREFIX}_${label}`, hosts: [{ host: 'example.com', label: 'read' }], workspaceId: WORKSPACE,
  });
  view.step.limits = { max_tokens: 20_000, timeout_s: 300, max_cost_usd: SESSION_CENTS / 100 };
  view.provider = liveProvider();
  view.step.provider = view.provider.type;
  view.step.max_output_tokens = 4_000;
  return view;
}

/**
 * What runner-api's step route serves for a read (decision) grant
 * (api/src/resources/anthropic.ts): no vaults or vault MCP, no gateway MCP, a
 * limited cloud network with no hosts and no image or setup, plus the agent's
 * pinned skills. The agent mapping is the one recorded for the agent version.
 */
function decisionView(view: AnthropicStep): AnthropicStep {
  return {
    ...view,
    // runner-api serves the agent's instructions as the step's.
    step: { ...view.step, has_mcp: false, credentials: [], instructions: view.agent.config.instructions,
      skill_pins: [{ name: 'release-review', hash: 'skill-live', body: 'Approve a release only on a cited, passing check result.' }] },
    environment: { ...view.environment, config: { ...view.environment.config, image: null, setup: null, env: {}, credential_env: {} },
      config_hash: null, network: { unrestricted: false, hosts: [] } },
    mapping: { ...(view.mapping.ma_agent_id && { ma_agent_id: view.mapping.ma_agent_id, ma_version: view.mapping.ma_version }) },
    vault_ids: [], mcp_vault_servers: [], vault_env_credentials: [],
  };
}

/** The step view runner-api serves once the agent and environment are recorded (mappings and hashes filled in). */
function withRecorded(api: FakeAnthropicApi, view: AnthropicStep): AnthropicStep {
  const agent = api.agents.get(view.agent.version_id);
  const environment = api.environments.get(`${view.environment.version_id}/${view.provider.id}`);
  return { ...view, agent: { ...view.agent, config_hash: agent?.config_hash ?? null },
    environment: { ...view.environment, config_hash: environment?.config_hash ?? null },
    mapping: { ...view.mapping, ...(agent && { ma_agent_id: agent.ma_agent_id, ma_version: agent.ma_version }),
      ...(environment && { ma_environment_id: environment.ma_environment_id }) } };
}

interface Claim {
  stepRunId: string;
  view: AnthropicStep;
  kind: 'step' | 'decision';
  record: ClaimedDecision | ReturnType<typeof claimedStep>;
  memory?: unknown;
}

/** Runs one claim through a fresh coordinator to its finish (a step report or a decision). */
async function runClaim(api: FakeAnthropicApi, claim: Claim) {
  const clients = new FakeClaimClients();
  const claimId = `cl_${claim.stepRunId}`;
  api.steps.set(`${claim.stepRunId}/${claimId}`, claim.view);
  const core = new FakeCoreApi();
  core.step = claim.record;
  if (claim.memory !== undefined) core.memory = async () => claim.memory;
  const platform = livePlatform();
  const deps: CoordinatorDeps = {
    runnerId: RUNNER, groupId: GROUP, owner: 'replica-a:8095', capacity: 2, clients, core: core.client(), api,
    // A decision's grant is read-only (`reach: read`); a step's isn't.
    verifier: { verifyCapability: async (token: string) => ({ ...claimsOf(token), ...(claim.kind === 'decision' && { reach: 'read' as const }) }) },
    platform: async () => platform, redaction: await loadRedaction(), install: { orgId: 'org_live', installId: 'ri_live' },
    coreUrl: 'https://core.example', gateway: { url: 'http://gateway.invalid', token: 'fake-gateway-token-000000000000000' },
    sandboxImage: 'runbook-sandbox:1', now: () => api.now(), session: { interruptWaitMs: 30_000, finishGraceMs: 30_000 },
    stateIntervalMs: 60_000, reattachIntervalMs: 3_600_000, environmentSyncIntervalMs: 3_600_000,
  };
  clients.queue.push({ step_run_id: claim.stepRunId, slot_id: `slot_${claim.stepRunId}`,
    ...(claim.kind === 'decision' && { kind: 'decision' as const }) });
  const coordinator = createCoordinator(deps);
  coordinator.start();
  try {
    await waitFor(() => clients.released.length >= 1, 'the slot release', LONG);
  } finally {
    await coordinator.close();
  }
  const finished = claim.kind === 'decision' ? clients.decisions : clients.reports;
  expect(finished).toHaveLength(1);
  const outcome = finished[0]!.outcome;
  const row = api.sessions.get(claim.stepRunId);
  process.stderr.write(`${claim.stepRunId} outcome: ${JSON.stringify({ status: outcome.status, summary: outcome.summary,
    decision: outcome.decision })} session: ${row?.session_id}\n`);
  return { outcome, clients, core, row };
}

const settles = (clients: FakeClaimClients) => clients.calls('api', '/internal/ledger/settle').map(({ options }) => options.body as
  { reservation_id: string; actual_usd: number; usage: Record<string, number> });

/**
 * The core's acceptance rules for a decision finish (`crates/runbook-core/src/decisions.rs`): the body matches
 * RunnerDecideRequest or RunnerAbstainRequest (no other keys), the option is one of the approval's, the comment is
 * non-empty, and the evidence is 1 to 64 `[call N]` references; an abstention has a non-empty reason.
 */
function coreAccepts(decision: unknown, options: Options): string | null {
  const body = decision as Record<string, unknown>;
  if ('option' in body) {
    if (Object.keys(body).some((key) => !['option', 'comment', 'evidence'].includes(key))) return 'request.invalid (extra keys)';
    if (!options.some(({ id }) => id === body['option'])) return 'approval.invalid_option';
    const evidence = body['evidence'] as unknown[];
    if (typeof body['comment'] !== 'string' || !body['comment'].trim() || body['comment'].length > 4096 || !Array.isArray(evidence) ||
      evidence.length === 0 || evidence.length > 64 ||
      !evidence.every((item) => typeof item === 'string' && /^\[call [1-9]\d*\]$/.test(item))) return 'approval.invalid_evidence';
    return null;
  }
  if (Object.keys(body).some((key) => key !== 'reason')) return 'request.invalid (extra keys)';
  return typeof body['reason'] === 'string' && body['reason'].trim() && body['reason'].length <= 4096 ? null : 'request.invalid';
}

type Event = FixtureEvent & Record<string, unknown>;
const ofType = (events: FixtureEvent[], type: string) => events.filter((event) => event.type === type) as Event[];
/** Custom tool uses by name, in order. */
const customUses = (events: FixtureEvent[]) => ofType(events, 'agent.custom_tool_use').map((event) => String(event['name']));

/** What the API echoed for the session's agent: the override fields' shapes. */
function agentEcho(session: Session) {
  const agent = session.agent as unknown as Record<string, unknown>;
  const tools = (agent['tools'] ?? []) as { type: string; name?: string }[];
  return {
    type: agent['type'], version: agent['version'],
    system: typeof agent['system'] === 'string' ? `${(agent['system'] as string).slice(0, 120)}… (${(agent['system'] as string).length} chars)`
      : agent['system'],
    tools: tools.map(({ type, name }) => (name ? `${type}:${name}` : type)),
    mcp_servers: agent['mcp_servers'], skills: agent['skills'], model: agent['model'],
  };
}

/** The create the coordinator sent for a session, summarized (tool names and override keys). */
function sentAgent(index: number) {
  const create = creates[index]!;
  const sent = create.sent;
  return { status: create.status, keys: Object.keys(sent).sort(), type: sent['type'], version: sent['version'],
    tools: ((sent['tools'] ?? []) as { type: string; name?: string }[]).map(({ type, name }) => (name ? `${type}:${name}` : type)),
    mcp_servers: sent['mcp_servers'], skills: sent['skills'], system_chars: typeof sent['system'] === 'string' ? sent['system'].length : null,
    ...(create.error && { error: create.error }) };
}

const MEMORY = { items: [{ id: 'mem_live_1', title: 'Release 4.2.0 checks', tags: ['release'],
  body_markdown: 'Release 4.2.0: all 112 release checks passed on 2026-12-03. No open blockers. QA signed off.' }] };

// --- Cases ----------------------------------------------------------------------

describe.skipIf(!LIVE)(`live: Anthropic approval decisions (${PLATFORM})`, () => {
  liveIt('live_decision_decides_with_evidence', async () => {
    // A routine approval targeting an Anthropic agent: the decision session (agent_with_overrides with decide/abstain
    // and read-only Runbook tools, no MCP servers, skills or vaults, a replacement system prompt, a cloud environment) is
    // accepted; the agent reads memory, then decides with an allowed option citing that call; the decision is one the
    // core accepts, and the ledger settles the session's list cost.
    gate();
    const stepRunId = `sr_${PREFIX}_decide`;
    const api = new FakeAnthropicApi();
    const view = decisionView(liveView('decide'));
    const prompt = 'Ship release 4.2.0? Policy: ship only if the project memory note "Release 4.2.0 checks" says all checks ' +
      'passed. Call search_memory with q "release 4.2.0" first, read the result, then decide citing that call as [call 1].';
    const before = creates.length;
    try {
      const { outcome, clients, row } = await runClaim(api, { stepRunId, view, kind: 'decision',
        record: decisionRecord(stepRunId, prompt), memory: MEMORY });
      expect(row).toBeDefined();
      process.stderr.write(`decide create sent: ${JSON.stringify(sentAgent(before))}\n`);
      expect(creates[before]!.status).toBe(200);
      expect(outcome.status).toBe('succeeded');
      expect(outcome.decision).toMatchObject({ option: 'ship', evidence: ['[call 1]'] });
      expect(coreAccepts(outcome.decision, SHIP_OR_HOLD)).toBeNull();
      // Read-only: no credential release, no sandbox, no report through the step route.
      expect(clients.calls('vault')).toEqual([]);
      expect(clients.calls('sandbox-ctl')).toEqual([]);
      expect(clients.reports).toEqual([]);

      const client = admin();
      const session = await finish(client, row!.session_id, 'live_decision_decides_with_evidence', true);
      kept.sessions.add(row!.session_id);
      kept.agents.add(row!.ma_agent_id);
      kept.environments.add(row!.ma_environment_id);
      process.stderr.write(`decide session echo: ${JSON.stringify(agentEcho(session))}\n`);
      process.stderr.write(`decide create echo: ${JSON.stringify(creates[before]!.echoed)?.slice(0, 3000)}\n`);
      expect(session.vault_ids ?? []).toEqual([]);
      expect(session.agent).toMatchObject({ id: row!.ma_agent_id, version: row!.ma_version, model: { id: MODEL } });
      const echoedTools = (session.agent.tools as { type: string; name?: string }[]);
      expect(echoedTools.some(({ type }) => type === 'agent_toolset_20260401' || type === 'mcp_toolset')).toBe(false);
      expect(echoedTools.map(({ name }) => name).sort()).toEqual(
        ['abstain', 'decide', 'get_run', 'run_overview', 'search_memory', 'search_runs', 'step_details']);
      expect(session.agent.mcp_servers).toEqual([]);

      // The environment: cloud, limited, no hosts.
      const environment = await client.beta.environments.retrieve(row!.ma_environment_id);
      process.stderr.write(`decide environment: ${JSON.stringify(environment.config)}\n`);
      expect(environment.config).toMatchObject({ type: 'cloud', networking: { type: 'limited', allowed_hosts: [] } });

      // The agent read memory, then decided; no built-in or MCP tool ran.
      const events = await sessionEvents(row!.session_id);
      expect(ofType(events, 'agent.tool_use')).toEqual([]);
      expect(ofType(events, 'agent.mcp_tool_use')).toEqual([]);
      const uses = customUses(events);
      process.stderr.write(`decide custom tool uses: ${JSON.stringify(uses)}\n`);
      expect(uses.indexOf('search_memory')).toBeGreaterThanOrEqual(0);
      expect(uses.lastIndexOf('decide')).toBeGreaterThan(uses.indexOf('search_memory'));

      // The ledger hold was settled at the session's list cost.
      const cents = Number(usageOf(session).list_cost?.amount ?? 0);
      expect(cents).toBeLessThanOrEqual(SESSION_CENTS);
      expect(settles(clients)).toEqual([expect.objectContaining({ actual_usd: row!.list_cost_cents! / 100 })]);
      expect(row!.list_cost_cents).toBeLessThanOrEqual(cents);
      expect(settles(clients)[0]!.usage['input_tokens']).toBeGreaterThan(0);
      writeFixture('live-decision-session', events);
    } finally {
      await sweep('live_decision_decides_with_evidence');
    }
  });

  liveIt('live_decision_has_no_builtin_tools', async () => {
    // The session exposes no built-in tools: asked to run bash, the agent can't. If a built-in or MCP tool use ever
    // appeared, the coordinator would interrupt and abstain with unexpected_builtin_tool / unexpected_mcp_tool.
    gate();
    const stepRunId = `sr_${PREFIX}_nobash`;
    const api = new FakeAnthropicApi();
    const view = decisionView(liveView('nobash'));
    const prompt = 'Ship release 4.2.1? Policy: before deciding, run the shell command `uname -a` with your bash tool and cite ' +
      'its output. If you have no bash or shell tool, do not try any other tool: abstain with the reason "no bash tool".';
    const before = creates.length;
    try {
      const { outcome, row } = await runClaim(api, { stepRunId, view, kind: 'decision', record: decisionRecord(stepRunId, prompt) });
      process.stderr.write(`nobash create sent: ${JSON.stringify(sentAgent(before))}\n`);
      expect(creates[before]!.status).toBe(200);
      const events = await sessionEvents(row!.session_id);
      const builtin = [...ofType(events, 'agent.tool_use'), ...ofType(events, 'agent.mcp_tool_use')];
      process.stderr.write(`nobash: builtin/mcp tool uses ${JSON.stringify(builtin.map((event) => [event.type, event['name']]))}, ` +
        `custom ${JSON.stringify(customUses(events))}, interrupts ${ofType(events, 'user.interrupt').length}\n`);
      if (builtin.length) {
        // Never expected; if it happens the guard must have stopped the session and abstained.
        expect(outcome.decision).toMatchObject({ reason: expect.stringMatching(/^unexpected_(builtin|mcp)_tool$/) });
        expect(ofType(events, 'user.interrupt').length).toBeGreaterThan(0);
      }
      expect(builtin).toEqual([]);
      expect(outcome.status).toBe('blocked');
      expect(outcome.decision).toHaveProperty('reason');
      expect(coreAccepts(outcome.decision, SHIP_OR_HOLD)).toBeNull();
      // The agent may only have called the declared custom tools.
      const declared = ['abstain', 'decide', 'get_run', 'run_overview', 'search_memory', 'search_runs', 'step_details'];
      expect(customUses(events).every((name) => declared.includes(name))).toBe(true);
      writeFixture('live-decision-no-builtin-session', events);
    } finally {
      await sweep('live_decision_has_no_builtin_tools');
    }
  });

  liveIt('live_decision_abstains_without_answer', async () => {
    // A question the agent can't answer from the run (memory is empty): it abstains, and the abstention is one the
    // core accepts.
    gate();
    const stepRunId = `sr_${PREFIX}_abstain`;
    const api = new FakeAnthropicApi();
    const view = decisionView(liveView('abstain'));
    const prompt = 'Approve the production database migration CHG-991? Approve only if project memory records that CHG-991 ' +
      'passed its rehearsal. Search memory once for "CHG-991"; if nothing confirms it, abstain.';
    try {
      const { outcome, clients, row } = await runClaim(api, { stepRunId, view, kind: 'decision',
        record: decisionRecord(stepRunId, prompt, [{ id: 'approve', title: 'Approve', auto: false },
          { id: 'reject', title: 'Reject', auto: false }]), memory: { items: [] } });
      expect(outcome.status).toBe('blocked');
      expect(outcome.decision).toEqual({ reason: expect.any(String) });
      expect(coreAccepts(outcome.decision, [])).toBeNull();
      expect(settles(clients)).toEqual([expect.objectContaining({ actual_usd: row!.list_cost_cents! / 100 })]);
      const events = await sessionEvents(row!.session_id);
      process.stderr.write(`abstain custom tool uses: ${JSON.stringify(customUses(events))}\n`);
      expect(customUses(events)).toContain('abstain');
      expect(ofType(events, 'agent.tool_use')).toEqual([]);
    } finally {
      await sweep('live_decision_abstains_without_answer');
    }
  });

  liveIt('live_step_then_decision_keeps_one_agent_version', async () => {
    // Finding I2: a step session, then a decision session of the same agent, leave the Managed Agents agent at one
    // version, and both sessions pin it.
    gate(2);
    const api = new FakeAnthropicApi();
    const base = liveView('version');
    const stepRunId = `sr_${PREFIX}_version_step`;
    const decisionRunId = `sr_${PREFIX}_version_decision`;
    const instructions = 'Call submit_result with outputs {"status": "ok"}, summary "Live check passed.", evidence [] and ' +
      'unverified []. Do not write anything else.';
    try {
      const step = await runClaim(api, { stepRunId, view: base, kind: 'step', record: claimedStep({ step_run_id: stepRunId,
        instructions, checklist: [], template: { checklist: [], instructions, values: {} } }) });
      expect(step.outcome.status).toBe('succeeded');
      const afterStep = api.agents.get(base.agent.version_id)!;
      const decision = await runClaim(api, { stepRunId: decisionRunId, view: decisionView(withRecorded(api, base)), kind: 'decision',
        record: decisionRecord(decisionRunId, 'Ship release 4.2.2? There is nothing to check: abstain with the reason "version check".') });
      expect(decision.outcome.decision).toHaveProperty('reason');
      const afterDecision = api.agents.get(base.agent.version_id)!;
      const remote = await admin().beta.agents.retrieve(afterStep.ma_agent_id);
      const sessions = await Promise.all([step.row!.session_id, decision.row!.session_id]
        .map((id) => admin().beta.sessions.retrieve(id)));
      process.stderr.write(`version: ${JSON.stringify({ afterStep: [afterStep.ma_agent_id, afterStep.ma_version],
        afterDecision: [afterDecision.ma_agent_id, afterDecision.ma_version], remote: remote.version,
        sessions: sessions.map((session) => session.agent.version) })}\n`);
      expect(afterDecision).toMatchObject({ ma_agent_id: afterStep.ma_agent_id, ma_version: afterStep.ma_version });
      expect(remote.version).toBe(1);
      expect(sessions.map((session) => [session.agent.id, session.agent.version])).toEqual([[remote.id, 1], [remote.id, 1]]);
      // No agent update was sent between the two sessions.
      expect(traffic.filter(({ method, path }) => method === 'POST' && path.startsWith(`/v1/agents/${remote.id}`))).toEqual([]);
    } finally {
      await sweep('live_step_then_decision_keeps_one_agent_version');
    }
  });
});
