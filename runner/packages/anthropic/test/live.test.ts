// Live tests against the real Managed Agents API (Task 14). They spend real
// money, so they run only with RUNBOOK_LIVE_ANTHROPIC=1 and
// RUNBOOK_LIVE_PLATFORM=claude-api or google-cloud, on claude-haiku-5-5 with a
// $0.50 session budget each. The Runbook side is the offline harness (fake claim routes,
// runner-api, core and ledger); Anthropic is real, and a self-hosted step
// runs its tools in the local Docker sandbox backend.
//
// Env: ANTHROPIC_API_KEY (claude-api; never logged or written) and
// RUNBOOK_LIVE_WORKSPACE_ID (the named workspace the key belongs to: never the
// default one; the coordinator confirms the key's workspace before each
// session), or ANTHROPIC_GOOGLE_CLOUD_PROJECT and
// ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID (google-cloud, with Application Default
// Credentials), RUNBOOK_LIVE_SPEND_FILE
// (the running tally; a case refuses to start a session past the $5 cap),
// RUNNER_TEST_DATABASE_URL (the vault releases the Claude key from a
// credential shared with no project), RUNBOOK_LIVE_ENVIRONMENT_KEY and
// RUNBOOK_LIVE_SELF_HOSTED_ENVIRONMENT_ID (the self-hosted case; without them
// it creates the environment and stops, waiting for its Console key),
// RUNBOOK_RECORD_FIXTURES=1 (writes scrubbed fixtures), RUNBOOK_LIVE_CASES
// (comma-separated case names to run).
import Anthropic from '@anthropic-ai/sdk';
import Docker from 'dockerode';
import { randomBytes, randomUUID } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, describe, expect, it } from 'vitest';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { DockerSandboxBackend, type DockerSandbox, type SandboxNetwork } from '../../sandbox-ctl/src/docker.ts';
import { ANTHROPIC_GROUP, insertCredential, ORG, startHarness, TOKENS, type Harness as VaultHarness } from '../../vault/test/helpers.ts';
import { createCoordinator, type CoordinatorDeps } from '../src/main.ts';
import { adcToken, CLAUDE_API_BASE_URL, claudeApiPlatform, googleCloudPlatform, type MaPlatform } from '../src/platform.ts';
import { providerPlatforms } from '../src/provider-keys.ts';
import { environmentHash, maEnvironmentParams, syncEnvironment } from '../src/environments.ts';
import { coordinatorRequest, serveWork } from '../src/sandbox-worker/main.ts';
import { googleWorkSource, quietClient } from '../src/sandbox-worker/work-client.ts';
import { sdkWorkSource } from '../src/sandbox-worker/work-source.ts';
import type { AnthropicStep, InternalRequest } from '../src/types.ts';
import { FakeAnthropicApi } from '../test-utils/fake-api.ts';
import { claimedStep, FakeCoreApi, hang } from '../test-utils/core.ts';
import { claimsOf, FakeClaimClients, GROUP, RUNNER, SANDBOX_TOKEN, serve, verifier, waitFor } from '../test-utils/coordinator.ts';
import { scrubEvents, type FixtureEvent } from '../test-utils/fixtures.ts';
import { makeStep } from '../test-utils/steps.ts';

const env = process.env;
const PLATFORM = env.RUNBOOK_LIVE_PLATFORM;
const GOOGLE = PLATFORM === 'google-cloud';
const API_KEY = GOOGLE ? '' : env.ANTHROPIC_API_KEY ?? '';
const GOOGLE_PROJECT = env.ANTHROPIC_GOOGLE_CLOUD_PROJECT ?? '';
const GOOGLE_WORKSPACE = env.ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID ?? '';
/** The provider's named workspace (never the default one). */
const WORKSPACE = GOOGLE ? GOOGLE_WORKSPACE : env.RUNBOOK_LIVE_WORKSPACE_ID;
const LIVE = env.RUNBOOK_LIVE_ANTHROPIC === '1' &&
  ((PLATFORM === 'claude-api' && Boolean(API_KEY) && /^wrkspc_[A-Za-z0-9]+$/.test(WORKSPACE ?? '')) ||
    (GOOGLE && Boolean(GOOGLE_PROJECT) && Boolean(GOOGLE_WORKSPACE)));
/** Names the kept Console agent `runbook-live-gcp-…` on Google Cloud. */
const TAG = GOOGLE ? 'gcp-' : '';
const RECORD = env.RUNBOOK_RECORD_FIXTURES === '1';
const SPEND_FILE = env.RUNBOOK_LIVE_SPEND_FILE;
const ENVIRONMENT_KEY = env.RUNBOOK_LIVE_ENVIRONMENT_KEY;
const SELF_HOSTED_ENV = env.RUNBOOK_LIVE_SELF_HOSTED_ENVIRONMENT_ID;
const CASES = env.RUNBOOK_LIVE_CASES?.split(',').map((name) => name.trim()).filter(Boolean);
const MODEL = 'claude-haiku-5-5';
const SESSION_CENTS = 50;
const CAP_CENTS = 500;
const RUN = randomBytes(3).toString('hex');
const PREFIX = `live_${RUN}`;
const STARTED = new Date(Date.now() - 60_000).toISOString();
const LONG = 300_000;

const runs = (name: string) => LIVE && (!CASES || CASES.includes(name));
const liveIt = (name: string, body: () => Promise<void>, timeout = 600_000) => it.skipIf(!runs(name))(name, body, timeout);

// --- Spend ------------------------------------------------------------------

function tally(): number {
  if (!SPEND_FILE || !existsSync(SPEND_FILE)) return 0;
  return [...readFileSync(SPEND_FILE, 'utf8').matchAll(/list_cost_cents=(\d+)/g)].reduce((sum, [, cents]) => sum + Number(cents), 0);
}

/** Refuses to start `sessions` more sessions when the tally could pass the cap. */
function gate(sessions: number) {
  if (!SPEND_FILE) throw new Error('RUNBOOK_LIVE_SPEND_FILE is required for live sessions');
  const spent = tally();
  if (spent + sessions * SESSION_CENTS > CAP_CENTS) {
    throw new Error(`spend cap: ${spent} cents spent, ${sessions} more session(s) at ${SESSION_CENTS} cents would pass ${CAP_CENTS}`);
  }
}

interface Booked { id: string; label: string; cents: number; active: number; input: number; output: number;
  cacheRead: number; cacheWrite: number; status: string }
const booked: Booked[] = [];

function book(entry: Booked) {
  booked.push(entry);
  if (!SPEND_FILE) return;
  appendFileSync(SPEND_FILE, `- ${new Date().toISOString()} ${entry.id} case=${entry.label} status=${entry.status} ` +
    `list_cost_cents=${entry.cents} active_seconds=${entry.active} input_tokens=${entry.input} ` +
    `output_tokens=${entry.output} cache_read=${entry.cacheRead} cache_write=${entry.cacheWrite}\n`);
}

// --- The real API -------------------------------------------------------------

/** The Google Cloud invoke prefix, stripped so paths read like the Claude API's. */
const INVOKE_PREFIX = /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/workspaces\/[^/]+\/invoke(?=\/)/;

/**
 * Requests the live clients made: method, host, path (Google's invoke prefix stripped) with query, status, and which
 * credential headers were present. Never a header's value or a body.
 */
interface Sent { method: string; host: string; path: string; status: number; prefixed: boolean; apiKey: boolean;
  workspaceHeader: boolean; bearer: boolean }
const traffic: Sent[] = [];
function describeRequest(input: Parameters<typeof fetch>[0], init: Parameters<typeof fetch>[1]) {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  return { method: init?.method ?? (input instanceof Request ? input.method : 'GET'), host: url.host,
    path: url.pathname.replace(INVOKE_PREFIX, '') + url.search, prefixed: INVOKE_PREFIX.test(url.pathname),
    apiKey: headers.has('x-api-key'), workspaceHeader: headers.has('anthropic-workspace-id'),
    bearer: /^Bearer \S+$/.test(headers.get('authorization') ?? '') };
}
const recording: typeof fetch = async (input, init) => {
  const request = describeRequest(input, init);
  const response = await fetch(input, init);
  traffic.push({ ...request, status: response.status });
  return response;
};

const googlePlatform = (fetcher?: typeof fetch) => googleCloudPlatform({ project: GOOGLE_PROJECT,
  workspaceId: GOOGLE_WORKSPACE, ...(fetcher && { fetch: fetcher }) });
const admin = (): Anthropic => (GOOGLE ? googlePlatform().client()
  : new Anthropic({ apiKey: API_KEY, baseURL: CLAUDE_API_BASE_URL, logLevel: 'off' }));
const livePlatform = (): MaPlatform => (GOOGLE ? googlePlatform(recording) : claudeApiPlatform({ apiKey: API_KEY, fetch: recording }));
/** The step view's provider on this platform. */
const liveProvider = (): AnthropicStep['provider'] => (GOOGLE
  ? { id: 'prov_gcp', type: 'anthropic-google-cloud', project_id: GOOGLE_PROJECT, workspace_id: GOOGLE_WORKSPACE }
  : { id: 'prov_1', type: 'anthropic-api', credential_id: 'cred_1', ...(WORKSPACE && { workspace_id: WORKSPACE }) });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Session = Awaited<ReturnType<Anthropic['beta']['sessions']['retrieve']>>;
const usageOf = (session: Session) => session.usage as unknown as Record<string, unknown> & {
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
  const usage = usageOf(session);
  if (!booked.some((entry) => entry.id === id)) {
    book({ id, label, status: session.status, cents: Number(usage.list_cost?.amount ?? 0), active: usage.active_seconds ?? 0,
      input: usage.input_tokens ?? 0, output: usage.output_tokens ?? 0, cacheRead: usage.cache_read_input_tokens ?? 0,
      cacheWrite: Object.values(usage.cache_creation ?? {}).reduce((sum, value) => sum + value, 0) });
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

/** Every session this run made (by its step run metadata), ended and booked; kept ones stay. */
async function sweep(label: string, keep: ReadonlySet<string> = new Set()) {
  const client = admin();
  const ours: string[] = [];
  for await (const session of client.beta.sessions.list({ 'created_at[gte]': STARTED, limit: 100 })) {
    if (String(session.metadata['runbook_step_run_id'] ?? '').includes(PREFIX) && !keptSessions.has(session.id)) {
      ours.push(session.id);
    }
  }
  for (const id of ours) await finish(client, id, label, keep.has(id));
}

/** The first successful cloud case's agent, session and environment stay for the Console. */
const keptSessions = new Set<string>();
const keptAgents = new Set<string>();
const keptEnvironments = new Set<string>();

afterAll(async () => {
  if (!LIVE) return;
  await sweep('final');
  const client = admin();
  // Nothing of this run's may be left running (only this run's: another live run may be going on alongside).
  for await (const session of client.beta.sessions.list({ limit: 100 })) {
    if (String(session.metadata['runbook_step_run_id'] ?? '').includes(PREFIX) && session.status === 'running') {
      await finish(client, session.id, 'final', keptSessions.has(session.id));
    }
  }
  for await (const agent of client.beta.agents.list({ limit: 100 })) {
    if (String(agent.metadata['runbook_agent_id'] ?? '').includes(PREFIX) && !keptAgents.has(agent.id) && agent.archived_at === null) {
      await client.beta.agents.archive(agent.id).catch(() => undefined);
    }
  }
  for await (const environment of client.beta.environments.list({ limit: 100 })) {
    if (String(environment.metadata['runbook_environment_id'] ?? '').includes(PREFIX) && !keptEnvironments.has(environment.id)) {
      await client.beta.environments.delete(environment.id).catch(() => undefined);
    }
  }
  const failures = traffic.filter(({ status }) => status >= 400);
  process.stderr.write(`live traffic: ${traffic.length} requests, non-2xx: ${JSON.stringify(failures)}, hosts: ` +
    `${JSON.stringify([...new Set(traffic.map(({ host }) => host))])}\n`);
  if (GOOGLE) {
    // On Google Cloud: every request went to claude.googleapis.com under the workspace's invoke prefix with a Google
    // bearer token, and none carried a Claude API key or a workspace header.
    expect(traffic.length).toBeGreaterThan(0);
    expect(traffic.filter(({ host, prefixed, apiKey, workspaceHeader, bearer }) =>
      host !== 'claude.googleapis.com' || !prefixed || apiKey || workspaceHeader || !bearer)).toEqual([]);
  }
  process.stderr.write(`live sessions: ${JSON.stringify(booked)}\nkept: ${JSON.stringify({ agents: [...keptAgents],
    sessions: [...keptSessions], environments: [...keptEnvironments] })}\n`);
}, LONG);

// --- Fixtures -----------------------------------------------------------------

function writeFixture(name: string, events: FixtureEvent[]) {
  const text = scrubEvents(events).map((event) => JSON.stringify(event)).join('\n') + '\n';
  expect(text).not.toContain('sk-ant-');
  expect(text).not.toContain('trb_');
  expect(text).not.toMatch(/"(?:[a-z_]*_)?secrets?"\s*:/i);
  if (API_KEY) expect(text).not.toContain(API_KEY);
  if (ENVIRONMENT_KEY) expect(text).not.toContain(ENVIRONMENT_KEY);
  if (RECORD) writeFileSync(fileURLToPath(new URL(`./fixtures/${PLATFORM}/${name}.jsonl`, import.meta.url)), text);
}

async function sessionEvents(id: string): Promise<FixtureEvent[]> {
  const events: FixtureEvent[] = [];
  for await (const event of admin().beta.sessions.events.list(id, { limit: 1000 })) events.push(event as unknown as FixtureEvent);
  return events;
}

// --- The Runbook side ---------------------------------------------------------

const SUBMIT_OK = 'Call submit_result with outputs {"status": "ok"}, summary "Live check passed.", evidence [] and ' +
  'unverified []. Do not write anything else.';

function liveView(label: string, opts: Parameters<typeof makeStep>[0] = {}): AnthropicStep {
  const view = makeStep({
    agentId: `ag_${PREFIX}_${label}`, versionId: `agv_${PREFIX}_${label}`, name: `runbook-live-${TAG}${label}-${RUN}`,
    instructions: 'You are a Runbook live test agent. Follow the step exactly and keep replies short.',
    defaultProfile: { name: 'live', model: MODEL, effort: 'low' },
    environmentId: `env_rb_${PREFIX}_${label}`, hosts: [{ host: 'example.com', label: 'read' }], workspaceId: WORKSPACE, ...opts,
  });
  view.step.limits = { max_tokens: 20_000, timeout_s: 300, max_cost_usd: SESSION_CENTS / 100 };
  view.provider = liveProvider();
  view.step.provider = view.provider.type;
  view.step.max_output_tokens = 4_000;
  return view;
}

interface LiveHarnessOptions {
  view: AnthropicStep;
  stepRunId: string;
  instructions: string;
  owner?: string;
  api?: FakeAnthropicApi;
  platform?: CoordinatorDeps['platform'];
  clients?: FakeClaimClients;
}

async function liveHarness(opts: LiveHarnessOptions) {
  const api = opts.api ?? new FakeAnthropicApi();
  api.steps.set(`${opts.stepRunId}/cl_${opts.stepRunId}`, opts.view);
  const core = new FakeCoreApi(claimedStep({ step_run_id: opts.stepRunId, instructions: opts.instructions, checklist: [],
    template: { checklist: [], instructions: opts.instructions, values: {} } }));
  const clients = opts.clients ?? new FakeClaimClients();
  const platform = livePlatform();
  const deps: CoordinatorDeps = {
    runnerId: RUNNER, groupId: GROUP, owner: opts.owner ?? 'replica-a:8095', capacity: 2,
    clients, core: core.client(), api, verifier,
    platform: opts.platform ?? (async () => platform),
    redaction: await loadRedaction(), install: { orgId: 'org_live', installId: 'ri_live' }, coreUrl: 'https://core.example',
    gateway: { url: 'http://gateway.invalid', token: 'fake-gateway-token-000000000000000' },
    sandboxImage: 'runbook-sandbox:1', now: () => api.now(),
    session: { interruptWaitMs: 30_000, finishGraceMs: 30_000 },
    stateIntervalMs: 60_000, reattachIntervalMs: 3_600_000, environmentSyncIntervalMs: 3_600_000,
  };
  return { api, core, clients, deps, view: opts.view, stepRunId: opts.stepRunId };
}

type Live = Awaited<ReturnType<typeof liveHarness>>;

/** The step view runner-api serves once the agent and environment are recorded (mappings and hashes filled in). */
function withRecorded(api: FakeAnthropicApi, view: AnthropicStep): AnthropicStep {
  const agent = api.agents.get(view.agent.version_id);
  const environment = api.environments.get(`${view.environment.version_id}/${view.provider.id}`);
  return { ...view, agent: { ...view.agent, config_hash: agent?.config_hash ?? null },
    environment: { ...view.environment, config_hash: environment?.config_hash ?? null },
    mapping: { ...view.mapping, ...(agent && { ma_agent_id: agent.ma_agent_id, ma_version: agent.ma_version }),
      ...(environment && { ma_environment_id: environment.ma_environment_id }) } };
}

async function runToReport(h: Live, count = 1, ms = LONG) {
  h.clients.queue.push({ step_run_id: h.stepRunId, slot_id: `slot_${h.stepRunId}_${count}` });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  try {
    await waitFor(() => h.clients.reports.length >= count, 'the report', ms);
  } finally {
    await coordinator.close();
  }
  return h.clients.reports.at(-1)!.outcome;
}

const settles = (h: Live) => h.clients.calls('api', '/internal/ledger/settle').map(({ options }) => options.body as
  { reservation_id: string; actual_usd: number; usage: Record<string, number> });

// --- Cases ----------------------------------------------------------------------

describe.skipIf(!LIVE)('live: Claude API', () => {
  liveIt('live_cloud_step_submits_result', async () => {
    gate(1);
    const stepRunId = `sr_${PREFIX}_cloud`;
    // The Claude key reaches the coordinator through the vault from a credential shared with no project, when a
    // test database is available (the production path); otherwise directly.
    const vault = hasTestDatabase && !GOOGLE ? await vaultWithClaudeKey() : undefined;
    const view = liveView('cloud');
    if (vault) view.provider = { id: vault.providerId, type: 'anthropic-api', credential_id: vault.credentialId, workspace_id: WORKSPACE! };
    // On Google Cloud the coordinator's resolver builds the platform from the step's provider and ADC: no vault read.
    const noVault: InternalRequest = async () => { throw new Error('the vault must not be asked on Google Cloud'); };
    try {
      const h = await liveHarness({ view, stepRunId, instructions: SUBMIT_OK,
        ...(vault && { platform: providerPlatforms(vault.request, { fetch: recording }) }),
        ...(GOOGLE && { platform: providerPlatforms(noVault, { fetch: recording }) }) });
      const outcome = await runToReport(h);
      expect(outcome).toMatchObject({ status: 'succeeded', outputs: { status: 'ok' } });
      const row = h.api.sessions.get(stepRunId)!;
      expect(row.status).toBe('ended');
      const client = admin();
      // Kept for the Console: this agent, its one finished session (ended, booked) and its environment.
      const session = await finish(client, row.session_id, 'live_cloud_step_submits_result', true);
      keptSessions.add(row.session_id);
      keptAgents.add(row.ma_agent_id);
      keptEnvironments.add(row.ma_environment_id);
      // What the coordinator created: the pinned agent version, the step's metadata and its budget.
      expect(session.metadata).toEqual({ runbook_step_run_id: stepRunId, runbook_agent_id: view.agent.agent_id,
        runbook_org_id: 'org_live', runbook_install_id: 'ri_live' });
      expect(session.agent).toMatchObject({ id: row.ma_agent_id, version: row.ma_version, model: { id: MODEL } });
      expect(session.environment_id).toBe(row.ma_environment_id);
      expect((session as unknown as { budget?: unknown }).budget)
        .toMatchObject({ type: 'limit', max_list_cost: { amount: String(SESSION_CENTS), currency: 'USD' } });
      expect(session.status).not.toBe('running');
      const usage = usageOf(session);
      const cents = Number(usage.list_cost?.amount);
      expect(Number.isInteger(cents)).toBe(true);
      expect(cents).toBeLessThanOrEqual(SESSION_CENTS);
      // The ledger hold was settled at the session's list cost.
      expect(settles(h)).toEqual([expect.objectContaining({ actual_usd: row.list_cost_cents! / 100 })]);
      expect(row.list_cost_cents).toBeLessThanOrEqual(cents);
      expect(settles(h)[0]!.usage['input_tokens']).toBeGreaterThan(0);

      // The lookup a failed create uses: the agent and `created_at[gte]` filters find this session, and only
      // sessions created since.
      const since = new Date(Date.parse(session.created_at) - 1_000).toISOString();
      const found: string[] = [];
      for await (const item of client.beta.sessions.list({ agent_id: row.ma_agent_id, 'created_at[gte]': since, order: 'desc',
        limit: 100 })) found.push(item.id);
      expect(found).toContain(row.session_id);
      const later: string[] = [];
      for await (const item of client.beta.sessions.list({ agent_id: row.ma_agent_id,
        'created_at[gte]': new Date(Date.parse(session.created_at) + 60_000).toISOString(), limit: 100 })) later.push(item.id);
      expect(later).toEqual([]);

      const events = await sessionEvents(row.session_id);
      const types = events.map(({ type }) => type);
      expect(types).toContain('agent.custom_tool_use');
      expect(types).toContain('user.custom_tool_result');
      writeFixture('live-cloud-session', events);
    } finally {
      await vault?.close();
      await sweep('live_cloud_step_submits_result');
    }
  });

  liveIt('live_retry_on_the_same_step_run_starts_a_new_session', async () => {
    gate(2);
    const stepRunId = `sr_${PREFIX}_retry`;
    try {
      const h = await liveHarness({ view: liveView('retry'), stepRunId, instructions: SUBMIT_OK });
      expect(await runToReport(h)).toMatchObject({ status: 'succeeded' });
      // The core retries the step under the same step run ID, with a new claim.
      h.api.steps.set(`${stepRunId}/cl_${stepRunId}_2`, withRecorded(h.api, h.view));
      expect(await runToReport(h, 2)).toMatchObject({ status: 'succeeded' });
      expect(h.clients.reports.map(({ claim }) => claim.id)).toEqual([`cl_${stepRunId}`, `cl_${stepRunId}_2`]);
      const rows = h.api.sessions.ofStep(stepRunId);
      expect(rows.map(({ claim_id, status }) => [claim_id, status]))
        .toEqual([[`cl_${stepRunId}`, 'ended'], [`cl_${stepRunId}_2`, 'ended']]);
      expect(new Set(rows.map(({ session_id }) => session_id)).size).toBe(2);
      // One agent version served both sessions; both carry the step run's metadata.
      expect(new Set(rows.map(({ ma_agent_id, ma_version }) => `${ma_agent_id}@${ma_version}`)).size).toBe(1);
      for (const row of rows) {
        expect((await admin().beta.sessions.retrieve(row.session_id)).metadata['runbook_step_run_id']).toBe(stepRunId);
      }
    } finally {
      await sweep('live_retry_on_the_same_step_run_starts_a_new_session');
    }
  });

  liveIt('live_lease_expiry_reclaim_with_the_old_replica_alive', async () => {
    gate(2);
    const stepRunId = `sr_${PREFIX}_reclaim`;
    const instructions = 'First call search_memory once with q "live test". Then ' + SUBMIT_OK;
    const view = liveView('reclaim');
    const api = new FakeAnthropicApi();
    const coordinators: ReturnType<typeof createCoordinator>[] = [];
    try {
      // Replica A claims the step; its tool call never returns, and its own lease supervision never notices the lease
      // expired (the core moved the step on).
      const a = await liveHarness({ view, stepRunId, instructions, api, owner: 'replica-a:8095' });
      let toolRunning = false;
      a.core.memory = (signal) => { toolRunning = true; return hang(signal); };
      a.deps.heartbeatMs = 3_600_000;
      a.clients.queue.push({ step_run_id: stepRunId, slot_id: 'slot_a' });
      const replicaA = createCoordinator(a.deps);
      coordinators.push(replicaA);
      replicaA.start();
      await waitFor(() => toolRunning, 'replica A to wait on its tool call', LONG);
      const old = api.sessions.get(stepRunId)!;
      api.slots.set(`${stepRunId}/cl_${stepRunId}`, 'slot_a');

      // Replica B gets a new claim of the same step run while A is alive and still owns its row.
      const clientsB = new FakeClaimClients();
      clientsB.claim = async (step: string) => { clientsB.claimed.push(step); return { id: `cl_${step}_b`, generation: 2 }; };
      const viewB = withRecorded(api, view);
      const b = await liveHarness({ view: viewB, stepRunId, instructions: SUBMIT_OK, api, owner: 'replica-b:8095', clients: clientsB });
      api.steps.set(`${stepRunId}/cl_${stepRunId}_b`, viewB);
      b.clients.queue.push({ step_run_id: stepRunId, slot_id: 'slot_b' });
      const replicaB = createCoordinator(b.deps);
      coordinators.push(replicaB);
      replicaB.start();
      await waitFor(() => b.clients.reports.length === 1, 'replica B to report', LONG);
      expect(b.clients.reports[0]).toMatchObject({ claim: { id: `cl_${stepRunId}_b` }, outcome: { status: 'succeeded' } });

      // B stopped A's session first and booked its real cost through its row; A's slot was released.
      const stopped = await admin().beta.sessions.retrieve(old.session_id);
      expect(stopped.status).not.toBe('running');
      expect(api.sessions.get(`${stepRunId}/cl_${stepRunId}`)).toMatchObject({ status: 'orphaned', owner: 'replica-b:8095' });
      expect(api.settlements).toEqual([expect.objectContaining({ stepRunId, claim_id: `cl_${stepRunId}`,
        actual_usd: Number(usageOf(stopped).list_cost?.amount ?? 0) / 100 })]);
      expect(b.clients.released.map(({ slot }) => slot)).toContain('slot_a');
      const oldEvents = await sessionEvents(old.session_id);
      expect(oldEvents.filter(({ type }) => type === 'user.interrupt').length).toBeGreaterThan(0);
      // Replica A sent nothing more to the session it no longer owns.
      expect(oldEvents.filter(({ type }) => type === 'user.custom_tool_result')).toEqual([]);
      expect(api.sessions.get(`${stepRunId}/cl_${stepRunId}_b`)).toMatchObject({ status: 'ended' });
      if (RECORD) writeFixture('live-interrupt-requires-action', oldEvents);
    } finally {
      for (const coordinator of coordinators) await coordinator.close();
      await sweep('live_lease_expiry_reclaim_with_the_old_replica_alive');
    }
  });

  liveIt('live_cancel_mid_step_books_the_session_cost', async () => {
    gate(1);
    const stepRunId = `sr_${PREFIX}_cancel`;
    const instructions = 'First call search_memory once with q "live test". Then ' + SUBMIT_OK;
    try {
      const h = await liveHarness({ view: liveView('cancel'), stepRunId, instructions });
      h.deps.heartbeatMs = 500;
      // The step is cancelled while a tool runs: the core refuses the claim's heartbeat.
      h.core.memory = (signal) => {
        h.clients.heartbeatError = Object.assign(new Error('stale claim'), { status: 409, code: 'claim.stale_generation' });
        return hang(signal);
      };
      // The claim loop closes the hold when it releases the slot; the coordinator then books through the row.
      h.clients.handler = (call) => (call.process === 'api' && call.route === '/internal/ledger/settle'
        ? Promise.reject(Object.assign(new Error('already settled'), { status: 409, code: 'ledger.already_settled' }))
        : undefined);
      h.clients.queue.push({ step_run_id: stepRunId, slot_id: 'slot_1' });
      const coordinator = createCoordinator(h.deps);
      coordinator.start();
      try {
        await waitFor(() => h.api.sessions.get(stepRunId)?.status === 'orphaned', 'the stopped session', LONG);
        await waitFor(() => h.api.settlements.length === 1, 'the settlement', 60_000);
      } finally {
        await coordinator.close();
      }
      const row = h.api.sessions.get(stepRunId)!;
      const session = await admin().beta.sessions.retrieve(row.session_id);
      expect(session.status).not.toBe('running');
      const usage = usageOf(session);
      // The row's settlement carries the session's list cost and tokens as they stood when it stopped.
      expect(h.api.settlements[0]).toMatchObject({ stepRunId, claim_id: `cl_${stepRunId}`, actual_usd: row.list_cost_cents! / 100 });
      expect(row.list_cost_cents).toBeLessThanOrEqual(Number(usage.list_cost?.amount ?? 0));
      expect(h.api.settlements[0]!.usage.input_tokens).toBeGreaterThan(0);
      expect(h.api.settlements[0]!.usage.input_tokens).toBeLessThanOrEqual(usage.input_tokens ?? 0);
      expect(h.clients.reports).toEqual([]);
    } finally {
      await sweep('live_cancel_mid_step_books_the_session_cost');
    }
  });

  liveIt('live_narrowed_and_unnarrowed_cloud_steps_on_one_environment_version', async () => {
    // No session: two Managed Agents environments for one Runbook environment version.
    const hosts = [{ host: 'example.com', label: 'read' as const }, { host: 'api.github.com', label: 'read' as const }];
    const shared = { environmentId: `env_rb_${PREFIX}_narrow`, environmentVersionId: `envv_${PREFIX}_narrow`, hosts };
    const platform = livePlatform();
    const api = new FakeAnthropicApi();
    const wide = liveView('narrow', shared);
    const narrow = liveView('narrow', { ...shared, narrowed: ['example.com'] });
    const wideId = await syncEnvironment(platform, api, wide);
    const narrowId = await syncEnvironment(platform, api, narrow);
    expect(narrowId).not.toBe(wideId);
    const client = admin();
    const [wideEnv, narrowEnv] = await Promise.all([client.beta.environments.retrieve(wideId), client.beta.environments.retrieve(narrowId)]);
    process.stderr.write(`environment names: ${wideEnv.name} / ${narrowEnv.name}\n`);
    expect(wideEnv.config).toMatchObject({ type: 'cloud', networking: { type: 'limited', allowed_hosts: ['api.github.com', 'example.com'] } });
    expect(narrowEnv.config).toMatchObject({ type: 'cloud', networking: { type: 'limited', allowed_hosts: ['example.com'] } });
    // Each is reused under its own mapping.
    // (runner-api looks the recorded environment up by version, provider and config hash.)
    wide.mapping = { ma_environment_id: wideId };
    wide.environment.config_hash = environmentHash(maEnvironmentParams(wide));
    narrow.mapping = { ma_environment_id: narrowId };
    narrow.environment.config_hash = environmentHash(maEnvironmentParams(narrow));
    expect(narrow.environment.config_hash).not.toBe(wide.environment.config_hash);
    const creates = traffic.filter(({ method, path }) => method === 'POST' && path === '/v1/environments').length;
    expect(await syncEnvironment(platform, api, wide)).toBe(wideId);
    expect(await syncEnvironment(platform, api, narrow)).toBe(narrowId);
    expect(traffic.filter(({ method, path }) => method === 'POST' && path === '/v1/environments').length).toBe(creates);
    // Managed Agents doesn't require unique environment names: both carry the version's name.
    expect(narrowEnv.name).toBe(wideEnv.name);
  });

  liveIt('live_list_cost_includes_session_runtime', async () => {
    // Few tokens (well under a cent at Haiku list rates) and about seven minutes of runtime in the cloud sandbox: at
    // $0.08 per session-hour the runtime alone is about a cent, so a reported cent means list_cost counts runtime.
    gate(1);
    const stepRunId = `sr_${PREFIX}_runtime`;
    const instructions = 'Run this exact bash command once with the bash tool: sleep 200; then run it once more: sleep 200. ' +
      'Then ' + SUBMIT_OK;
    try {
      const view = liveView('runtime');
      view.step.limits.timeout_s = 900;
      const h = await liveHarness({ view, stepRunId, instructions });
      const outcome = await runToReport(h, 1, 780_000);
      process.stderr.write(`runtime case outcome: ${outcome.status} ${outcome.summary}\n`);
      const row = h.api.sessions.get(stepRunId)!;
      const session = await finish(admin(), row.session_id, 'live_list_cost_includes_session_runtime');
      const usage = usageOf(session);
      process.stderr.write(`runtime case usage: ${JSON.stringify({ list_cost: usage.list_cost, active_seconds: usage.active_seconds,
        input: usage.input_tokens, output: usage.output_tokens, cache_read: usage.cache_read_input_tokens,
        cache_creation: usage.cache_creation })}\n`);
      expect(usage.active_seconds ?? 0).toBeGreaterThan(300);
      expect(Number(usage.list_cost?.amount)).toBeGreaterThanOrEqual(1);
    } finally {
      await sweep('live_list_cost_includes_session_runtime');
    }
  }, 900_000);

  liveIt('live_self_hosted_step_runs_bash_in_our_sandbox', async () => {
    const docker = new Docker({ socketPath: env.RUNNER_TEST_DOCKER_SOCKET ?? env.DOCKER_HOST?.replace(/^unix:\/\//, '') ?? '/var/run/docker.sock' });
    const sandboxes = dockerSandboxes(docker);
    const stepRunId = `sr_${PREFIX}_selfhosted`;
    // Two bash calls: the second sees the first one's directory and exported variable (the session's shell state).
    const instructions = 'Make exactly two bash tool calls, one command each, exactly as written. First call: ' +
      'mkdir -p /workspace/rblive && cd /workspace/rblive && export RB_LIVE_VALUE=forty-two . Second call: ' +
      'echo "$(pwd) $RB_LIVE_VALUE $((6*7))" . Then call submit_result with outputs {"status": "<the second command\'s ' +
      'output, trimmed>"}, summary "Live check passed.", evidence [] and unverified []. Do not write anything else.';
    const view = liveView('selfhosted', { sandbox: 'self_hosted', environmentId: 'env_rb_live_selfhosted',
      environmentVersionId: 'envv_live_selfhosted' });
    const coordinators: ReturnType<typeof createCoordinator>[] = [];
    let server: Awaited<ReturnType<typeof serve>> | undefined;
    let vault: Awaited<ReturnType<typeof vaultWithEnvironmentKey>> | undefined;
    let googleQueue: string | undefined;
    try {
      if (GOOGLE) {
        // On Google Cloud the queue needs no environment key: the coordinator's own environment sync creates it and
        // it is usable at once; the sandbox worker polls and answers with the Google identity (ADC).
        gate(1);
        const googleView = liveView('selfhosted', { sandbox: 'self_hosted' });
        const h = await liveHarness({ view: googleView, stepRunId, instructions });
        sandboxes.attach(h.clients);
        sandboxes.secrets.push(await adcToken());
        googleQueue = await syncEnvironment(livePlatform(), h.api, googleView);
        expect(h.api.audits.map(({ action }) => action)).not.toContain('anthropic.environment_key_required');
        expect((await admin().beta.environments.retrieve(googleQueue)).config.type).toBe('self_hosted');
        h.api.steps.set(`${stepRunId}/cl_${stepRunId}`, withRecorded(h.api, googleView));
        const coordinator = createCoordinator(h.deps);
        coordinators.push(coordinator);
        server = await serve(coordinator.routes);
        const coordinatorUrl = server.url;

        // Our phase 2 work client on the Google platform: poll, ack, heartbeat, stop and the tool results all go to
        // claude.googleapis.com with the Google token.
        const workLog: RecordedWork[] = [];
        const workPlatform = googlePlatform(workRecording(workLog));
        const source = googleWorkSource({ platform: workPlatform, environmentId: googleQueue, workerId: randomUUID() });
        const client = quietClient(workPlatform);
        const execAt = coordinatorRequest(SANDBOX_TOKEN, (input, init) =>
          fetch(String(input).replace(/^http:\/\/replica-a:8095/, coordinatorUrl), init));
        const workerStop = new AbortController();
        const worker = (async () => {
          while (!workerStop.signal.aborted) {
            const item = await source.next(workerStop.signal).catch(() => null);
            if (!item) { await sleep(500); continue; }
            await serveWork(item, { api: h.api, client, execAt, source, signal: workerStop.signal });
            return item;
          }
          return null;
        })();

        h.clients.queue.push({ step_run_id: stepRunId, slot_id: 'slot_1' });
        coordinator.start();
        await waitFor(() => h.clients.reports.length === 1, 'the report', LONG);
        const outcome = h.clients.reports[0]!.outcome;
        process.stderr.write(`self-hosted outcome: ${JSON.stringify({ status: outcome.status, summary: outcome.summary,
          outputs: outcome.outputs })}\n`);
        expect(outcome).toMatchObject({ status: 'succeeded', outputs: { status: '/workspace/rblive forty-two 42' } });
        expect(sandboxes.execs.filter((argv) => argv.join(' ').includes('RB_LIVE_VALUE'))).toHaveLength(2);
        const item = await Promise.race([worker, sleep(90_000).then(() => null)]);
        workerStop.abort();
        expect(item).not.toBeNull();
        await waitFor(() => sandboxes.destroyed.length >= 1, 'the sandbox teardown', 60_000);
        expect(sandboxes.leakChecks).toEqual([{ leaked: false, checked: true }]);
        expect(JSON.stringify(sandboxes.execs)).not.toMatch(/sk-ant-|ya29\./);

        // What the real API accepted from the work client, as sent.
        process.stderr.write(`google work requests: ${JSON.stringify(workLog.map(({ method, host, path, status, apiKey,
          workspaceHeader, bearer }) => ({ method, host, path: path.replace(/env_\w+|work_\w+|sesn_\w+/g, '{id}'), status,
          apiKey, workspaceHeader, bearer })))}\n`);
        expect(workLog.filter(({ host, apiKey, workspaceHeader, bearer, prefixed }) =>
          host !== 'claude.googleapis.com' || !prefixed || apiKey || workspaceHeader || !bearer)).toEqual([]);
        expect(workLog.filter(({ status }) => (status ?? 0) >= 400)).toEqual([]);
        const traffic = workTraffic(workLog);
        process.stderr.write(`work traffic: ${JSON.stringify(traffic)}\n`);
        for (const route of ['/work/poll', '/ack', '/heartbeat', '/stop', '/v1/sessions/{session}/events']) {
          expect(traffic.some((call) => call.route.endsWith(route)), route).toBe(true);
        }
        writeFixture('work-round-trip', canonicalWork(traffic) as unknown as FixtureEvent[]);
        const row = h.api.sessions.get(stepRunId)!;
        expect(row.sandbox_id).not.toBeNull();
        writeFixture('live-self-hosted-session', await sessionEvents(row.session_id));
        return;
      }
      if (!ENVIRONMENT_KEY || !SELF_HOSTED_ENV) {
        // The coordinator's own path creates the queue, then asks for its environment key.
        const h = await liveHarness({ view, stepRunId, instructions });
        sandboxes.attach(h.clients);
        const outcome = await runToReport(h);
        process.stderr.write(`self-hosted setup outcome: ${outcome.status} ${outcome.summary}\n`);
        expect(outcome.status).toBe('failed');
        const id = /environment (env_\w+)/.exec(outcome.summary ?? '')?.[1];
        expect(id).toMatch(/^env_/);
        expect(h.api.audits.map(({ action }) => action)).toContain('anthropic.environment_key_required');
        const remote = await admin().beta.environments.retrieve(id!);
        expect(remote.config.type).toBe('self_hosted');
        process.stderr.write(`SELF-HOSTED ENVIRONMENT AWAITING KEY: ${id} (name ${remote.name}); outcome: ${outcome.summary}\n`);
        return;
      }
      gate(1);
      // The key is bound as the product binds it: an environment-key credential (shared with no project, named for the
      // Anthropic group) on the environment version, for this exact queue; the worker gets it from the vault route.
      if (!hasTestDatabase) throw new Error('the self-hosted case needs RUNNER_TEST_DATABASE_URL (the vault binds the key)');
      vault = await vaultWithEnvironmentKey(ENVIRONMENT_KEY, SELF_HOSTED_ENV);
      const environmentKey = await vault.release();
      sandboxes.secrets.push(ENVIRONMENT_KEY, API_KEY);
      view.mapping = { ma_environment_id: SELF_HOSTED_ENV, environment_key_bound: true };
      const h = await liveHarness({ view, stepRunId, instructions });
      sandboxes.attach(h.clients);
      const coordinator = createCoordinator(h.deps);
      coordinators.push(coordinator);
      server = await serve(coordinator.routes);
      const coordinatorUrl = server.url;

      // The sandbox worker: the SDK's work poller and tool runner on the environment key, our exec route behind.
      const workTrafficLog: RecordedWork[] = [];
      const workerClient = new Anthropic({ baseURL: CLAUDE_API_BASE_URL, authToken: environmentKey, logLevel: 'off',
        openTelemetry: false, fetchOptions: { redirect: 'error' }, fetch: workRecording(workTrafficLog) });
      const source = sdkWorkSource({ client: workerClient, environmentId: SELF_HOSTED_ENV, environmentKey,
        workerId: randomUUID() });
      const execAt = coordinatorRequest(SANDBOX_TOKEN, (input, init) =>
        fetch(String(input).replace(/^http:\/\/replica-a:8095/, coordinatorUrl), init));
      const workerStop = new AbortController();
      const worker = (async () => {
        while (!workerStop.signal.aborted) {
          const item = await source.next(workerStop.signal).catch(() => null);
          if (!item) { await sleep(500); continue; }
          await serveWork(item, { api: h.api, client: workerClient, environmentKey, execAt, source,
            signal: workerStop.signal });
          return item;
        }
        return null;
      })();

      h.clients.queue.push({ step_run_id: stepRunId, slot_id: 'slot_1' });
      coordinator.start();
      await waitFor(() => h.clients.reports.length === 1, 'the report', LONG);
      const outcome = h.clients.reports[0]!.outcome;
      process.stderr.write(`self-hosted outcome: ${JSON.stringify({ status: outcome.status, summary: outcome.summary,
        outputs: outcome.outputs })}\n`);
      // Both commands ran in our Docker sandbox through the coordinator's exec route, and the shell state carried over.
      expect(outcome).toMatchObject({ status: 'succeeded', outputs: { status: '/workspace/rblive forty-two 42' } });
      expect(sandboxes.execs.filter((argv) => argv.join(' ').includes('RB_LIVE_VALUE'))).toHaveLength(2);
      const item = await Promise.race([worker, sleep(90_000).then(() => null)]);
      workerStop.abort();
      expect(item).not.toBeNull();
      await waitFor(() => sandboxes.destroyed.length >= 1, 'the sandbox teardown', 60_000);
      // No key reached the sandbox: not in what it was asked to run, its environment, its process environments or its
      // writable files (checked just before teardown).
      expect(sandboxes.leakChecks).toHaveLength(1);
      expect(sandboxes.leakChecks[0]).toEqual({ leaked: false, checked: true });
      expect(JSON.stringify(sandboxes.execs)).not.toMatch(/sk-ant-/);

      const row = h.api.sessions.get(stepRunId)!;
      expect(row.sandbox_id).not.toBeNull();
      const traffic = workTraffic(workTrafficLog);
      process.stderr.write(`work traffic: ${JSON.stringify(traffic)}\n`);
      writeFixture('work-round-trip', canonicalWork(traffic) as unknown as FixtureEvent[]);
      writeFixture('live-self-hosted-session', await sessionEvents(row.session_id));
    } finally {
      for (const coordinator of coordinators) await coordinator.close();
      await server?.close();
      await sandboxes.close();
      await sweep('live_self_hosted_step_runs_bash_in_our_sandbox');
      await vault?.close();
      // Deleting the queue also retires its environment key. A self-hosted queue that has served work refuses a plain
      // delete (409 "work in the queue", even when its stats show depth 0, and still after archiving): force it.
      const served = GOOGLE ? googleQueue : ENVIRONMENT_KEY && SELF_HOSTED_ENV;
      if (served) {
        await admin().beta.environments.delete(GOOGLE ? served : SELF_HOSTED_ENV!, {}, { query: { force: true } }).catch((error: unknown) => {
          process.stderr.write(`self-hosted environment not deleted: ${(error as { status?: number }).status}\n`);
        });
      }
    }
  });
});

// --- The vault: the Claude key as a credential shared with no project --------

const CLAUDE_CONFIG = { hosts: ['api.anthropic.com'], header_name: 'x-api-key', header_format: '{}' };

/**
 * A vault on a throwaway database holding the Claude key sealed in an
 * `api-key` credential shared with no project and named for the Anthropic
 * group, behind an `anthropic-api` provider; the coordinator's request
 * function reaches its provider-key route with the coordinator's token.
 */
async function vaultWithClaudeKey() {
  const clock = { now: Date.now() };
  const core = await new FakeCore({ now: () => clock.now, releaseToken: TOKENS.release }).start();
  const gateway = await new FakeGateway(TOKENS.gateway).start();
  const h: VaultHarness = await startHarness({ clock, core: { baseUrl: core.url, releaseToken: TOKENS.release },
    gateway: { baseUrl: gateway.url, token: TOKENS.gateway } });
  const credential = await insertCredential(h, { config: CLAUDE_CONFIG, groups: [ANTHROPIC_GROUP], sharing: { projects: 'none' } });
  await h.db.admin().query(`UPDATE credentials SET delivery = '["proxy","model"]' WHERE id = $1`, [credential.id]);
  const ingest = (await h.call('GET', '/internal/ingest-key')).json;
  const blob = await sealSecret(ingest, { orgId: ORG, credentialId: credential.id, field: 'key', expectedVersion: 0,
    bindingHash: credential.hash, value: API_KEY, now: h.clock.now });
  expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
  const providerId = `prov_${credential.id}`;
  await h.db.admin().query(`INSERT INTO providers(id,name,type,auth,credential_id,workspace_id,sharing)
    VALUES ($1,$1,'anthropic-api','stored',$2,$3,'{"projects":"all"}')`, [providerId, credential.id, WORKSPACE]);
  expect((await h.db.admin().query('SELECT sharing FROM credentials WHERE id = $1', [credential.id])).rows[0].sharing)
    .toEqual({ projects: 'none' });
  let released = 0;
  const request: InternalRequest = async <T>(role: Parameters<InternalRequest>[0], path: string,
    options: Parameters<InternalRequest>[2] = {}): Promise<T> => {
    if (role !== 'vault' || path !== '/internal/anthropic/provider-key') throw new Error(`unexpected ${role} ${path}`);
    const reply = await h.call('POST', path, options.body, TOKENS.anthropic);
    if (reply.status !== 200) throw Object.assign(new Error('provider key refused'), { status: reply.status });
    released++;
    return reply.json as T;
  };
  return {
    request, providerId, credentialId: credential.id,
    async close() {
      // Audited without the value; never logged.
      expect(released).toBeGreaterThan(0);
      const audits = (await h.db.admin().query("SELECT detail FROM audit_log WHERE action = 'anthropic.provider_key_released'")).rows;
      expect(audits.length).toBeGreaterThan(0);
      expect(JSON.stringify(audits)).not.toContain(API_KEY);
      expect(h.logs.text()).not.toContain(API_KEY);
      await h.close();
      await core.close();
      await gateway.close();
    },
  };
}

/**
 * The environment key bound as runner-api binds it: an `api-key` credential named for the Anthropic group and shared
 * with no project, sealed in a vault on a throwaway database, set on a self-hosted environment version for one
 * Managed Agents queue. `release` is the sandbox worker's call (its own token, `/internal/anthropic/environment-key`).
 */
async function vaultWithEnvironmentKey(rawKey: string, maEnvironmentId: string) {
  const h: VaultHarness = await startHarness();
  const credential = await insertCredential(h, { groups: [ANTHROPIC_GROUP], sharing: { projects: 'none' } });
  const ingest = (await h.call('GET', '/internal/ingest-key')).json;
  const blob = await sealSecret(ingest, { orgId: ORG, credentialId: credential.id, field: 'key', expectedVersion: 0,
    bindingHash: credential.hash, value: rawKey, now: h.clock.now });
  expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
  const admin = h.db.admin();
  await admin.query("INSERT INTO environments(id,org_id,name) VALUES ('env_rb_live_selfhosted',$1,'Live self-hosted')", [ORG]);
  await admin.query(`
    INSERT INTO providers(id,name,type,auth,workspace_id,sharing) VALUES ('prov_1','Claude','anthropic-api','stored',
      '${WORKSPACE ?? 'wrkspc_live'}','{"projects":"all"}');
    INSERT INTO profiles(id,name,provider_id,model,sharing) VALUES ('profile','Live','prov_1','claude-haiku-5-5','{"projects":"all"}');
  `);
  await admin.query(`INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('envv_live_selfhosted',
    'env_rb_live_selfhosted',1,$1)`, [{ sandbox: 'self_hosted', environment_key_credential_id: credential.id,
    environment_key_ma_environment_id: maEnvironmentId }]);
  await admin.query(`INSERT INTO anthropic_environments VALUES ('envv_live_selfhosted','prov_1','hosted',$1,1)`, [maEnvironmentId]);
  await admin.query(`INSERT INTO agents(id,project_id,group_id,name,status,current_version_id)
    VALUES ('agent','pr_ops',$1,'Agent','active','av')`, [ANTHROPIC_GROUP]);
  await admin.query(`INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
    VALUES ('av','agent',1,'{"environment_id":"env_rb_live_selfhosted","profiles":["profile"]}','{}','user')`);
  expect((await admin.query('SELECT sharing FROM credentials WHERE id = $1', [credential.id])).rows[0].sharing)
    .toEqual({ projects: 'none' });
  return {
    async release(): Promise<string> {
      // Only the sandbox worker may read it, and only for this queue.
      const body = { environment_id: 'env_rb_live_selfhosted', ma_environment_id: maEnvironmentId };
      expect((await h.call('POST', '/internal/anthropic/environment-key', body, TOKENS.anthropic)).status).toBe(403);
      expect((await h.call('POST', '/internal/anthropic/environment-key',
        { ...body, ma_environment_id: 'env_other_queue' }, TOKENS.anthropicSandbox)).status).toBe(403);
      const released = await h.call('POST', '/internal/anthropic/environment-key', body, TOKENS.anthropicSandbox);
      expect(released.status).toBe(200);
      const key = (released.json as { environment_key?: unknown }).environment_key;
      if (typeof key !== 'string' || key !== rawKey) throw new Error('the vault did not release the bound environment key');
      return key;
    },
    async close() {
      const audits = (await admin.query("SELECT detail FROM audit_log WHERE action = 'anthropic.environment_key_released'")).rows;
      expect(audits).toHaveLength(1);
      expect(JSON.stringify(audits)).not.toContain(rawKey);
      expect(h.logs.text()).not.toContain(rawKey);
      await h.close();
    },
  };
}

// --- The local Docker sandbox behind the fake sandbox-ctl routes -------------

function dockerSandboxes(docker: Docker) {
  const backend = new DockerSandboxBackend(docker, 'runbook-sandbox:1');
  const live = new Map<string, { sandbox: DockerSandbox; network: SandboxNetwork }>();
  const execs: string[][] = [];
  const destroyed: string[] = [];
  /** Values that must never reach a sandbox. */
  const secrets: string[] = [];
  const leakChecks: { leaked: boolean; checked: boolean }[] = [];
  const destroy = async (id: string) => {
    const entry = live.get(id);
    if (!entry) return;
    live.delete(id);
    if (secrets.length) {
      // Its environment, every process's environment and its writable trees, read just before teardown. Only a
      // yes/no leaves this function: the output itself is never logged.
      const probe = await backend.exec(entry.sandbox, { argv: ['/bin/bash', '-c',
        'env; cat /proc/[0-9]*/environ 2>/dev/null | tr "\\0" "\\n"; grep -rIh -o "sk-ant-[A-Za-z0-9_-]*" /workspace /runbook-results /tmp 2>/dev/null; echo PROBE-DONE'],
      cwd: '/workspace', timeout_s: 30 }).catch(() => undefined);
      const inspected = JSON.stringify((await docker.getContainer(entry.sandbox.containerId).inspect()).Config.Env ?? []);
      const text = `${probe?.stdout ?? ''}\n${probe?.stderr ?? ''}\n${inspected}`;
      leakChecks.push({ leaked: /sk-ant-/.test(text) || secrets.some((secret) => secret && text.includes(secret)),
        checked: Boolean(probe?.stdout.includes('PROBE-DONE')) });
    }
    destroyed.push(id);
    await backend.destroy(id, entry.network);
  };
  return {
    execs, destroyed, secrets, leakChecks,
    attach(clients: FakeClaimClients) {
      clients.destroySandbox = async (id: string) => { clients.order.push(`destroy:${id}`); clients.destroyed.push(id); await destroy(id); };
      clients.handler = (call) => {
        if (call.process !== 'sandbox-ctl') return undefined;
        const body = call.options.body as Record<string, unknown> | undefined;
        const match = /^\/internal\/sandboxes(?:\/([^/]+)(?:\/(exec|setup|files)(?:\/(.*))?)?)?$/.exec(call.route);
        if (!match) return undefined;
        const [, id, op, path] = match;
        return (async () => {
          if (!id) {
            const sandboxId = sandboxIdForClaim(claimsOf(String(body?.capability)));
            const network = await backend.allocateNetwork(sandboxId);
            const sandbox = await backend.start(sandboxId, network, 'small',
              { proxy_url: 'http://192.0.2.1:8888/', ca_pem: 'test-ca', listener_secret: 'fake-listener-password' });
            live.set(sandboxId, { sandbox, network });
            return { sandbox_id: sandboxId };
          }
          const entry = live.get(id);
          if (!entry) throw Object.assign(new Error('gone'), { status: 410, code: 'sandbox.gone' });
          if (op === 'exec' || op === 'setup') {
            const request = body as { argv: string[]; cwd: string; timeout_s: number };
            execs.push(request.argv);
            return await backend.exec(entry.sandbox, request);
          }
          if (op === 'files' && call.options.method === 'GET') return await backend.read(entry.sandbox, path!);
          if (op === 'files') { await backend.write(entry.sandbox, path!, String(body?.content ?? '')); return undefined; }
          throw new Error(`unexpected sandbox-ctl ${call.route}`);
        })();
      };
    },
    async close() {
      for (const id of [...live.keys()]) await destroy(id);
    },
  };
}

// --- Work traffic (the phase 1 fixture) --------------------------------------

/**
 * The recorded sequence without what depends on timing or on how many tool calls the model made: lease heartbeats
 * after the first, and repeats of an identical tool-result post. What is left is the fixture's shape (poll, ack, first
 * heartbeat, tool result, stop), which the phase 2 client must reproduce.
 */
function canonicalWork(calls: ReturnType<typeof workTraffic>) {
  return calls.filter((call, index) => {
    if (call.route.endsWith('/heartbeat') && call.query['expected_last_heartbeat'] !== 'NO_HEARTBEAT') return false;
    const previous = calls.slice(0, index).filter(({ route }) => !route.endsWith('/heartbeat')).at(-1);
    return !(call.route === '/v1/sessions/{session}/events' && previous?.route === call.route &&
      JSON.stringify(previous.body) === JSON.stringify(call.body));
  });
}

interface RecordedWork { method: string; host: string; path: string; prefixed: boolean; apiKey: boolean;
  workspaceHeader: boolean; bearer: boolean; workerId: boolean; status?: number; body?: unknown }

function workRecording(log: RecordedWork[]): typeof fetch {
  return async (input, init) => {
    const request = describeRequest(input, init);
    const headers = new Headers(init?.headers);
    let body: unknown;
    if (typeof init?.body === 'string') {
      try { body = JSON.parse(init.body); } catch { body = undefined; }
    }
    const entry: RecordedWork = { ...request, workerId: headers.has('anthropic-worker-id'), ...(body !== undefined && { body }) };
    log.push(entry);
    const response = await fetch(input, init);
    entry.status = response.status;
    traffic.push({ ...request, path: request.path.replace(/\/work\/[^/?]+/, '/work/{work}'), status: response.status });
    return response;
  };
}

/**
 * The worker's work calls as route templates, from the poll that yielded the
 * item (empty polls before it dropped; consecutive heartbeats collapsed), plus
 * the posted tool results reduced to their type and error flag: the shape
 * `work-round-trip.jsonl` holds.
 */
function workTraffic(requests: RecordedWork[]) {
  const calls: { method: string; route: string; query: Record<string, string>; worker_id?: true; body?: unknown }[] = [];
  for (const request of requests) {
    const url = new URL(request.path, 'http://live');
    const match = /^\/v1\/environments\/[^/]+\/work\/(?:(poll)|[^/]+\/(ack|heartbeat|stop))$/.exec(url.pathname);
    const events = /^\/v1\/sessions\/[^/]+\/events$/.test(url.pathname) && request.method === 'POST';
    if (!match && !events) continue;
    const route = events ? '/v1/sessions/{session}/events'
      : match![1] ? '/v1/environments/{environment}/work/poll'
        : `/v1/environments/{environment}/work/{work}/${match![2]}`;
    const query = Object.fromEntries(url.searchParams);
    if (route.endsWith('/heartbeat') && calls.at(-1)?.route === route && query['expected_last_heartbeat'] !== 'NO_HEARTBEAT') continue;
    if (route.endsWith('/heartbeat') && query['expected_last_heartbeat'] !== 'NO_HEARTBEAT') query['expected_last_heartbeat'] = '{last}';
    let body: unknown;
    if (events) {
      const sent = (request.body as { events?: { type?: string; is_error?: boolean }[] } | undefined)?.events ?? [];
      body = { events: sent.map(({ type, is_error }) => ({ type, ...(is_error !== undefined && { is_error }) })) };
    } else if (request.method === 'POST' && route.endsWith('/stop')) {
      body = request.body;
    }
    calls.push({ method: request.method, route, query, ...(request.workerId && { worker_id: true as const }),
      ...(body !== undefined && { body }) });
  }
  // Start at the poll that returned the item (the last poll before the first ack).
  const ack = calls.findIndex(({ route }) => route.endsWith('/ack'));
  const poll = ack > 0 ? calls.slice(0, ack).map(({ route }) => route).lastIndexOf('/v1/environments/{environment}/work/poll') : 0;
  return calls.slice(Math.max(0, poll)).filter((call, index, all) =>
    !(call.route.endsWith('/poll') && index > 0 && all.slice(0, index).some(({ route }) => route.endsWith('/ack'))));
}
