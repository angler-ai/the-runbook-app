// Live tests of Anthropic vault storage (design §6.6, Task 19) against the real
// Managed Agents API. They spend real money, so they run only with
// RUNBOOK_LIVE_ANTHROPIC=1, RUNBOOK_LIVE_PLATFORM=claude-api or google-cloud and
// a test database, on claude-haiku-5-5 with a $0.50 session budget each.
//
// The Runbook side is real where vaults are concerned: the vault process (on a
// throwaway database) creates the project's vaults at Anthropic and writes the
// secrets there, and runner-api's own step route, on the same database,
// resolves each step's vaults and vault MCP servers. The rest is the offline
// harness (fake claim routes, core and ledger), as in `live.test.ts`.
//
// Every secret written to a vault is a random fake (`rb-live-<hex>`), never a
// real credential. Env: as `live.test.ts` (ANTHROPIC_API_KEY and
// RUNBOOK_LIVE_WORKSPACE_ID, or ANTHROPIC_GOOGLE_CLOUD_PROJECT and
// ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID with ADC; RUNBOOK_LIVE_SPEND_FILE;
// RUNBOOK_RECORD_FIXTURES=1), plus RUNNER_TEST_DATABASE_URL (required).
import Anthropic from '@anthropic-ai/sdk';
import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { RouteContext } from '@runbook/runner-shared/http';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { saveAgentVersion, type AgentConfig } from '../../api/src/resources/agents.ts';
import { anthropicResources } from '../../api/src/resources/anthropic.ts';
import { projectVaultDirectory } from '../../api/src/resources/anthropic-vault-selection.ts';
import { RunnerStates } from '../../api/src/installation-heartbeat.ts';
import {
  ANTHROPIC_GROUP, ANTHROPIC_RUNNER, insertCredential, ORG, startHarness, TOKENS, type Harness as VaultHarness,
} from '../../vault/test/helpers.ts';
import { createCoordinator, type CoordinatorDeps } from '../src/main.ts';
import { CLAUDE_API_BASE_URL, googleCloudPlatform } from '../src/platform.ts';
import { providerPlatforms } from '../src/provider-keys.ts';
import type { AnthropicStep, InternalRequest } from '../src/types.ts';
import { FakeAnthropicApi } from '../test-utils/fake-api.ts';
import { claimedStep, FakeCoreApi } from '../test-utils/core.ts';
import { FakeClaimClients, GROUP, RUNNER, verifier, waitFor } from '../test-utils/coordinator.ts';
import { scrubEvents, type FixtureEvent } from '../test-utils/fixtures.ts';
import { makeStep } from '../test-utils/steps.ts';

const env = process.env;
const PLATFORM = env.RUNBOOK_LIVE_PLATFORM;
const GOOGLE = PLATFORM === 'google-cloud';
const API_KEY = GOOGLE ? '' : env.ANTHROPIC_API_KEY ?? '';
const GOOGLE_PROJECT = env.ANTHROPIC_GOOGLE_CLOUD_PROJECT ?? '';
const GOOGLE_WORKSPACE = env.ANTHROPIC_GOOGLE_CLOUD_WORKSPACE_ID ?? '';
const WORKSPACE = (GOOGLE ? GOOGLE_WORKSPACE : env.RUNBOOK_LIVE_WORKSPACE_ID) ?? '';
const LIVE = env.RUNBOOK_LIVE_ANTHROPIC === '1' && hasTestDatabase &&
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
const PREFIX = `lvault_${RUN}`;
const STARTED = new Date(Date.now() - 60_000).toISOString();
const LONG = 300_000;

/** The fake secrets written to Anthropic: random, never a real credential. */
const FAKE_SECRET = `rb-live-${randomBytes(12).toString('hex')}`;
const DUMMY_BEARER = `rb-live-${randomBytes(12).toString('hex')}`;
const LINKED_BEARER = `rb-live-${randomBytes(12).toString('hex')}`;
const FAKES = [FAKE_SECRET, DUMMY_BEARER, LINKED_BEARER];
const SECRET_NAME = 'RB_LIVE_TOKEN';
/** The echo host the secret may go to, and an echo host it may not. */
const ECHO_HOST = 'postman-echo.com';
const OTHER_HOST = 'httpbin.org';
/**
 * A public MCP server that needs no auth and ignores a bearer token (DeepWiki
 * refuses any: "Authentication is not allowed on the public DeepWiki endpoint").
 * Both tools are read-only; this test labels one `write` to exercise `always_ask`.
 */
const MCP_URL = 'https://docs.mcp.cloudflare.com/mcp';
const MCP_NAME = 'cloudflare-docs';
const READ_TOOL = 'search_cloudflare_documentation';
const WRITE_TOOL = 'migrate_pages_to_workers_guide';
const PROJECT = 'pr_live';
const PROVIDER = `prov_${PREFIX}`;
const AGENT = `ag_${PREFIX}`;

const runs = (name: string) => LIVE && (!CASES || CASES.includes(name));
const liveIt = (name: string, body: () => Promise<void>, timeout = 600_000) => it.skipIf(!runs(name))(name, body, timeout);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

// --- Spend (the shared tally of live-spend.md) ---------------------------------

function tally(): number {
  if (!SPEND_FILE || !existsSync(SPEND_FILE)) return 0;
  return [...readFileSync(SPEND_FILE, 'utf8').matchAll(/list_cost_cents=(\d+)/g)].reduce((sum, [, cents]) => sum + Number(cents), 0);
}

/** Refuses to start a session when the tally plus its budget could pass the cap. */
function gate() {
  if (!SPEND_FILE) throw new Error('RUNBOOK_LIVE_SPEND_FILE is required for live sessions');
  const spent = tally();
  if (spent + SESSION_CENTS > CAP_CENTS) throw new Error(`spend cap: ${spent} cents spent, one more session would pass ${CAP_CENTS}`);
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

/** This run's sessions (by step run metadata), ended and booked; the kept one stays. */
async function sweep(label: string) {
  const client = admin();
  const ours: string[] = [];
  for await (const session of client.beta.sessions.list({ 'created_at[gte]': STARTED, limit: 100 })) {
    if (String(session.metadata['runbook_step_run_id'] ?? '').includes(PREFIX)) ours.push(session.id);
  }
  for (const id of ours) await finish(client, id, label, kept.sessions.has(id));
  return ours;
}

// --- The real API -------------------------------------------------------------

const INVOKE_PREFIX = /^\/v1\/projects\/[^/]+\/locations\/[^/]+\/workspaces\/[^/]+\/invoke(?=\/)/;
/** Requests to Anthropic: method, host, path and status, and which credential headers were present (never values). */
const traffic: { method: string; host: string; path: string; status: number; prefixed: boolean; apiKey: boolean;
  workspaceHeader: string | null; bearer: boolean; sentAt: number; sent?: string[] }[] = [];
const recording: typeof fetch = async (input, init) => {
  const url = new URL(input instanceof Request ? input.url : String(input));
  const headers = new Headers(input instanceof Request ? input.headers : undefined);
  new Headers(init?.headers).forEach((value, name) => headers.set(name, value));
  const sentAt = Date.now();
  // The types of the events posted to a session (when the confirmation went, against the session's own timeline).
  let sent: string[] | undefined;
  if (typeof init?.body === 'string' && /\/events$/.test(url.pathname)) {
    try {
      sent = ((JSON.parse(init.body) as { events?: { type?: string }[] }).events ?? []).map(({ type }) => String(type));
    } catch { /* not JSON */ }
  }
  const response = await fetch(input, init);
  if (!response.ok) {
    // An error body names what the API refused (it carries no secret); kept short.
    const text = await response.clone().text().catch(() => '');
    process.stderr.write(`anthropic ${response.status} ${url.pathname.replace(INVOKE_PREFIX, '')}: ${unfake(text).slice(0, 600)}\n`);
  }
  const workspace = headers.get('anthropic-workspace-id');
  traffic.push({ method: init?.method ?? (input instanceof Request ? input.method : 'GET'), host: url.host,
    path: url.pathname.replace(INVOKE_PREFIX, '') + url.search, status: response.status, prefixed: INVOKE_PREFIX.test(url.pathname),
    apiKey: headers.has('x-api-key'),
    // Only whether it is the provider's own workspace: other workspace IDs are this test's fakes.
    workspaceHeader: workspace === null ? null : workspace === WORKSPACE ? 'provider' : 'other',
    bearer: /^Bearer \S+$/.test(headers.get('authorization') ?? ''), sentAt, ...(sent && { sent }) });
  return response;
};

const admin = (): Anthropic => (GOOGLE
  ? googleCloudPlatform({ project: GOOGLE_PROJECT, workspaceId: GOOGLE_WORKSPACE }).client()
  : new Anthropic({ apiKey: API_KEY, baseURL: CLAUDE_API_BASE_URL, logLevel: 'off',
    defaultHeaders: { 'anthropic-workspace-id': WORKSPACE } }));

const kept = { agents: new Set<string>(), sessions: new Set<string>(), environments: new Set<string>() };
/** Vaults this run made at Anthropic (owned ones and the stand-in for a Console vault): deleted at the end. */
const madeVaults = new Set<string>();

// --- Fixtures -----------------------------------------------------------------

/** The fake secrets, replaced before scrubbing (they are random, but fixtures carry none). */
const unfake = (text: string) => FAKES.reduce((out, fake) => out.replaceAll(fake, '[fake-secret]'), text);
/** This run's names made stable for fixtures. */
const unrun = (text: string) => unfake(text).replaceAll(PREFIX, 'lvault_run').replaceAll(`-${RUN}`, '-run');
/** The project's vault directory as runner-api sends it to the core (the publish check's input), at each stage. */
const directories: Record<string, unknown> = {};

/** Long text (an MCP server's documentation pages) cut short: the fixtures keep the shapes, not the pages. */
const shorten = (value: unknown): unknown => (typeof value === 'string' && value.length > 600
  ? `${value.slice(0, 600)}[cut ${value.length - 600} characters]`
  : Array.isArray(value) ? value.map(shorten)
    : value !== null && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, shorten(item)]))
      : value);

function writeFixture(name: string, value: FixtureEvent[] | Record<string, unknown>) {
  const clean = JSON.parse(unrun(JSON.stringify(shorten(value)))) as FixtureEvent[] | FixtureEvent;
  const scrubbed = Array.isArray(clean) ? scrubEvents(clean) : scrubEvents([clean])[0]!;
  const text = Array.isArray(scrubbed) ? scrubbed.map((event) => JSON.stringify(event)).join('\n') + '\n'
    : JSON.stringify(scrubbed, null, 2) + '\n';
  for (const forbidden of ['sk-ant-', 'ya29.', 'rb-live-', 'trb_', ...(API_KEY ? [API_KEY] : []),
    ...(GOOGLE_PROJECT ? [GOOGLE_PROJECT] : []), WORKSPACE]) expect(text).not.toContain(forbidden);
  expect(text).not.toMatch(/\bvcrd_[A-Za-z0-9]{6,}/);
  if (RECORD) writeFileSync(fileURLToPath(new URL(`./fixtures/${PLATFORM}/${name}.${Array.isArray(value) ? 'jsonl' : 'json'}`,
    import.meta.url)), text);
}

async function sessionEvents(id: string): Promise<FixtureEvent[]> {
  const events: FixtureEvent[] = [];
  for await (const event of admin().beta.sessions.events.list(id, { limit: 1000 })) events.push(event as unknown as FixtureEvent);
  return events;
}

// --- Runbook: the vault process and runner-api on one throwaway database ---------

let vh: VaultHarness;
let core: FakeCore;
let gateway: FakeGateway;
let stepRoute: (stepRunId: string, claimId: string) => Promise<Record<string, unknown>>;
/** Each step run's grant (what the core signs into its capability). */
const grants = new Map<string, Partial<GrantClaims>>();
let agentVersionId = '';
/** The coordinator's provider resolver: the Claude key from the vault's provider-key route, or ADC on Google Cloud. */
let platforms: ReturnType<typeof providerPlatforms>;
const api = new FakeAnthropicApi();

const OWNER = { org_role: 'owner' as const };

async function seal(id: string, field: string, value: string, expectedVersion = 0) {
  const { rows: [row] } = await vh.db.admin().query<{ binding_hash: Buffer }>('SELECT binding_hash FROM credentials WHERE id = $1', [id]);
  const ingest = (await vh.call('GET', '/internal/ingest-key')).json;
  const blob = await sealSecret(ingest, { orgId: ORG, credentialId: id, field, expectedVersion, bindingHash: row!.binding_hash,
    value, now: Date.now() });
  return vh.call('POST', '/internal/seal', { blob });
}

const credentialRow = async (id: string) => (await vh.db.admin().query(
  `SELECT status, storage, provider_id, anthropic_vault_id, anthropic_credential_id, anthropic_vault_name, anthropic_tools,
     anthropic_tools_status, anthropic_secret_name FROM credentials WHERE id = $1`, [id])).rows[0] as {
  status: string; anthropic_vault_id: string; anthropic_credential_id: string; anthropic_vault_name: string;
  anthropic_tools: { name: string }[] | null; anthropic_tools_status: string };
const secretVersions = async (id: string) => (await vh.db.admin().query(
  'SELECT count(*)::int AS n FROM credential_secret_versions WHERE credential_id = $1', [id])).rows[0].n as number;

beforeAll(async () => {
  if (!LIVE) return;
  // Real time: the harness's clock follows the wall clock for the whole run.
  const clock = { get now() { return Date.now(); } };
  core = await new FakeCore({ now: () => Date.now(), releaseToken: TOKENS.release }).start();
  gateway = await new FakeGateway(TOKENS.gateway).start();
  vh = await startHarness({ clock, core: { baseUrl: core.url, releaseToken: TOKENS.release },
    gateway: { baseUrl: gateway.url, token: TOKENS.gateway }, anthropic: { fetch: recording } });
  const db = vh.db.admin();
  if (GOOGLE) {
    await db.query(`INSERT INTO providers(id,name,type,auth,project_id,workspace_id,sharing)
      VALUES ($1,$1,'anthropic-google-cloud','attached',$2,$3,'{"projects":"all"}')`, [PROVIDER, GOOGLE_PROJECT, GOOGLE_WORKSPACE]);
  } else {
    // The Claude key as the product keeps it: an `api-key` credential shared with no project, for the Anthropic group.
    const key = await insertCredential(vh, { config: { hosts: ['api.anthropic.com'], header_name: 'x-api-key', header_format: '{}' },
      groups: [ANTHROPIC_GROUP], sharing: { projects: 'none' } });
    await db.query(`UPDATE credentials SET delivery = '["proxy","model"]' WHERE id = $1`, [key.id]);
    expect((await seal(key.id, 'key', API_KEY)).status).toBe(200);
    await db.query(`INSERT INTO providers(id,name,type,auth,credential_id,workspace_id,sharing)
      VALUES ($1,$1,'anthropic-api','stored',$2,$3,'{"projects":"all"}')`, [PROVIDER, key.id, WORKSPACE]);
  }
  // runner-api's side of the step: the agent, its profile and environment, and the step route on this database.
  await db.query(`UPDATE groups SET projects = $2 WHERE group_id = $1`, [ANTHROPIC_GROUP, JSON.stringify([PROJECT])]);
  await db.query(`INSERT INTO profiles(id,name,provider_id,model,options,sharing) VALUES ('prof_live','live',$1,$2,'{"effort":"low"}',
    '{"projects":"all"}')`, [PROVIDER, MODEL]);
  await db.query(`INSERT INTO environments(id,org_id,name) VALUES ('env_live',$1,'Live')`, [ORG]);
  await db.query(`INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('envv_live','env_live',1,
    '{"image":null,"setup":null,"setup_timeout_s":120,"env":{},"credential_env":{},"size":"small","timeout_s":600,
      "egress":null,"budgets":{},"sandbox":"cloud"}')`);
  await db.query(`INSERT INTO agents(id,project_id,group_id,name,status) VALUES ($1,$2,$3,$4,'active')`,
    [AGENT, PROJECT, ANTHROPIC_GROUP, `runbook-live-vault-${TAG}${RUN}`]);
  const routes = anthropicResources({ pool: vh.db.pool('api'), ledger: vh.db.pool('scheduler'), orgId: ORG,
    states: new RunnerStates(), verifier: { verifyCapability: async (capability: string) => {
      const [stepRunId, claimId] = capability.split('|');
      return { sub: stepRunId, claim_id: claimId, generation: 1, runner_id: ANTHROPIC_RUNNER, group_id: ANTHROPIC_GROUP,
        project_id: PROJECT, agent_id: AGENT, agent_version: agentVersionId, connections: null, destructive: false,
        model_profile: null, max_tokens: 20_000, timeout_ms: 300_000, network: null, anthropic_vaults: ['default'],
        ...grants.get(stepRunId!) };
    } } as unknown as Parameters<typeof anthropicResources>[0]['verifier'] });
  const route = routes.find((item) => item.path === '/internal/anthropic/step')!;
  stepRoute = async (stepRunId, claimId) => {
    await db.query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,execution_id,claim_id,claim_generation,
        agent_version_id,expires_at,max_cost_usd) VALUES ($1,$2,$3,$4,$5,$6,'run_live',$7,1,$8,now() + interval '30 minutes',0.5)
      ON CONFLICT (id) DO NOTHING`, [`slot_${stepRunId}_${claimId}`, stepRunId, ANTHROPIC_GROUP, ANTHROPIC_RUNNER, PROJECT, AGENT,
      claimId, agentVersionId]);
    return (await route.handle({ caller: 'anthropic', runnerId: ANTHROPIC_RUNNER, params: {},
      body: { step_run_id: stepRunId, claim_id: claimId, capability: `${stepRunId}|${claimId}` } } as RouteContext)).body as
      Record<string, unknown>;
  };
  const vaultRequest: InternalRequest = async <T>(role: Parameters<InternalRequest>[0], path: string,
    options: Parameters<InternalRequest>[2] = {}): Promise<T> => {
    if (role !== 'vault' || path !== '/internal/anthropic/provider-key') throw new Error(`unexpected ${role} ${path}`);
    const reply = await vh.call('POST', path, options.body, TOKENS.anthropic);
    if (reply.status !== 200) throw Object.assign(new Error('provider key refused'), { status: reply.status });
    return reply.json as T;
  };
  platforms = providerPlatforms(GOOGLE ? async () => { throw new Error('the vault is never asked on Google Cloud'); } : vaultRequest,
    { fetch: recording });
}, LONG);

afterAll(async () => {
  if (!LIVE) return;
  try {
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
    // Vaults: the ones this run made, and any other carrying this run's provider (a create whose answer was lost).
    for await (const vault of client.beta.vaults.list({ include_archived: true, limit: 100 })) {
      if (vault.metadata['runbook_provider_id'] === PROVIDER || vault.metadata['runbook_live_run'] === RUN) madeVaults.add(vault.id);
    }
    for (const id of madeVaults) {
      for await (const credential of client.beta.vaults.credentials.list(id, { limit: 100 })) {
        await client.beta.vaults.credentials.archive(credential.id, { vault_id: id }).catch(() => undefined);
      }
      await client.beta.vaults.archive(id).catch(() => undefined);
      await client.beta.vaults.delete(id).catch((error: unknown) => {
        process.stderr.write(`vault not deleted: ${(error as { status?: number }).status}\n`);
      });
    }
    const left: string[] = [];
    for await (const vault of client.beta.vaults.list({ include_archived: true, limit: 100 })) {
      if (madeVaults.has(vault.id)) left.push(vault.id);
    }
    process.stderr.write(`vaults left after cleanup: ${JSON.stringify(left)}\n`);
    const failures = traffic.filter(({ status }) => status >= 400);
    process.stderr.write(`live traffic: ${traffic.length} requests, non-2xx: ${JSON.stringify(failures)}\n`);
    if (GOOGLE) {
      expect(traffic.filter(({ host, prefixed, apiKey, workspaceHeader, bearer }) =>
        host !== 'claude.googleapis.com' || !prefixed || apiKey || workspaceHeader !== null || !bearer)).toEqual([]);
    }
    process.stderr.write(`live sessions: ${JSON.stringify(booked)}\nkept: ${JSON.stringify({ agents: [...kept.agents],
      sessions: [...kept.sessions], environments: [...kept.environments] })}\n`);
  } finally {
    await vh?.close();
    await core?.close();
    await gateway?.close();
  }
}, LONG);

// --- Runbook setup steps (shared by the cases, each made once) ------------------

const once = <T>(make: () => Promise<T>) => { let made: Promise<T> | undefined; return () => (made ??= make()); };

/** Case 1's credential: a `secret` stored in the project's `default` Anthropic vault as an environment variable. */
const envCredential = once(async () => {
  const created = await vh.call('POST', '/internal/credential-metadata', { groups: [ANTHROPIC_GROUP], label: 'read', name: 'live env',
    type: 'secret', config: { hosts: [ECHO_HOST] }, sharing: { projects: [PROJECT] }, storage: 'anthropic_vault',
    provider_id: PROVIDER, secret_name: SECRET_NAME });
  expect(created.status).toBe(200);
  const sealed = await seal(created.json.id, 'value', FAKE_SECRET);
  expect(sealed.status, sealed.text).toBe(200);
  const row = await credentialRow(created.json.id);
  madeVaults.add(row.anthropic_vault_id);
  return { id: created.json.id as string, ...row };
});

/** Case 2's credential: a dummy bearer for the MCP server, its tools listed with it, and the server stored the same way. */
const mcpCredential = once(async () => {
  // Tool discovery through the gateway's egress, with the in-memory bearer: here the test lists the real server's tools.
  const listed = await fetch(MCP_URL, { method: 'POST', headers: { 'content-type': 'application/json',
    accept: 'application/json, text/event-stream', authorization: `Bearer ${DUMMY_BEARER}` },
  body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }) });
  const text = await listed.text();
  const data = JSON.parse(/^data: (.*)$/m.exec(text)?.[1] ?? text) as { result: { tools: { name: string }[] } };
  expect(data.result.tools.map(({ name }) => name)).toEqual(expect.arrayContaining([READ_TOOL, WRITE_TOOL]));
  gateway.mcpTools.set(MCP_URL, data.result.tools);
  const created = await vh.call('POST', '/internal/credential-metadata', { groups: [ANTHROPIC_GROUP], label: 'read', name: 'live mcp',
    type: 'mcp-bearer', config: { url: MCP_URL }, sharing: { projects: [PROJECT] }, storage: 'anthropic_vault', provider_id: PROVIDER });
  expect(created.status).toBe(200);
  const sealed = await seal(created.json.id, 'token', DUMMY_BEARER);
  expect(sealed.status, sealed.text).toBe(200);
  expect(sealed.json.tools_status).toBe('discovered');
  expect(gateway.discoveries.at(-1)).toMatchObject({ url: MCP_URL, secret: DUMMY_BEARER });
  expect(gateway.material.size).toBe(0);
  const row = await credentialRow(created.json.id);
  madeVaults.add(row.anthropic_vault_id);
  // runner-api's MCP server with Anthropic vault storage, its tools pinned from the discovery: one read, one write.
  const db = vh.db.admin();
  await db.query(`INSERT INTO mcp_servers(id,name,url,transport,credential_id,tool_labels,sharing,storage)
    VALUES ('mcp_live',$1,$2,'streamable-http',$3,$4,$5,'anthropic_vault')`, [MCP_NAME, MCP_URL, created.json.id,
    JSON.stringify({ [READ_TOOL]: 'read', [WRITE_TOOL]: 'write' }), JSON.stringify({ projects: [PROJECT] })]);
  await db.query(`INSERT INTO mcp_tool_snapshots(id,server_id,hash,tools,pinned_by) VALUES ('snap_live','mcp_live','\\x00',$1,'human')`,
    [JSON.stringify(row.anthropic_tools)]);
  await db.query(`UPDATE mcp_servers SET pinned_snapshot_id = 'snap_live' WHERE id = 'mcp_live'`);
  return { id: created.json.id as string, ...row };
});

/** The Runbook agent's version: the environment secret and both MCP tools. One Managed Agents agent serves every case. */
const agentVersion = once(async () => {
  const env = await envCredential();
  await mcpCredential();
  const config: AgentConfig = {
    profiles: ['prof_live'], credentials: [{ credential_id: env.id, delivery: 'proxy' }], environment_id: 'env_live',
    environment_version_id: 'envv_live', instructions: 'Live vault test agent.', egress: [],
    limits: { max_cost_usd: 0.5, max_tokens: 20_000, timeout_s: 300 },
    mcp: [{ server_id: 'mcp_live', tool: READ_TOOL }, { server_id: 'mcp_live', tool: WRITE_TOOL }],
  };
  const ceiling = { profiles: ['live'], credentials: [], tools: [], hosts: [], max_cost_usd: 0.5, max_tokens: 20_000, timeout_s: 300 };
  agentVersionId = (await saveAgentVersion(vh.db.pool('api'), { agentId: AGENT, projectId: PROJECT, actorId: 'user', config, ceiling })).id;
  return agentVersionId;
});

/** What a vault-name list resolves to through runner-api's step route (a fresh step run each time). */
async function viewFor(label: string, grant: Partial<GrantClaims> = {}) {
  await agentVersion();
  const stepRunId = `sr_${PREFIX}_${label}`;
  grants.set(stepRunId, grant);
  return stepRoute(stepRunId, `cl_${stepRunId}`);
}

// --- The coordinator ------------------------------------------------------------

/** The live step view: the Task 14 shape, with the vault fields runner-api's step route resolved for this claim. */
function baseView(): AnthropicStep {
  const view = makeStep({
    agentId: AGENT, versionId: `agv_${PREFIX}`, name: `runbook-live-vault-${TAG}${RUN}`,
    instructions: 'You are a Runbook live test agent. Follow the step exactly and keep replies short.',
    defaultProfile: { name: 'live', model: MODEL, effort: 'low' }, environmentId: `env_rb_${PREFIX}`, environmentVersionId: `envv_${PREFIX}`,
    hosts: [{ host: ECHO_HOST, label: 'read' }, { host: OTHER_HOST, label: 'read' }], workspaceId: WORKSPACE,
  });
  view.step.limits = { max_tokens: 20_000, timeout_s: 300, max_cost_usd: SESSION_CENTS / 100 };
  view.provider = GOOGLE ? { id: PROVIDER, type: 'anthropic-google-cloud', project_id: GOOGLE_PROJECT, workspace_id: GOOGLE_WORKSPACE }
    : { id: PROVIDER, type: 'anthropic-api', credential_id: 'cred_key', workspace_id: WORKSPACE };
  view.step.provider = view.provider.type;
  view.step.max_output_tokens = 4_000;
  return view;
}

/** Once recorded, the agent and environment mapping, as runner-api serves it (one agent and environment for every case). */
function recorded(view: AnthropicStep): AnthropicStep {
  const agent = api.agents.get(view.agent.version_id);
  const environment = api.environments.get(`${view.environment.version_id}/${view.provider.id}`);
  return { ...view, agent: { ...view.agent, config_hash: agent?.config_hash ?? null },
    environment: { ...view.environment, config_hash: environment?.config_hash ?? null },
    mapping: { ...view.mapping, ...(agent && { ma_agent_id: agent.ma_agent_id, ma_version: agent.ma_version }),
      ...(environment && { ma_environment_id: environment.ma_environment_id }) } };
}

interface StepRun {
  label: string;
  instructions: string;
  grant?: Partial<GrantClaims>;
  /** Changes the view after runner-api resolved it (the deny case). */
  adjust?: (view: AnthropicStep) => AnthropicStep;
  provider?: AnthropicStep['provider'];
}

/** Runs one step through the coordinator to its report; the view's vault fields come from runner-api's step route. */
async function runStep(run: StepRun) {
  await agentVersion();
  const stepRunId = `sr_${PREFIX}_${run.label}`;
  grants.set(stepRunId, run.grant ?? {});
  const coreApi = new FakeCoreApi(claimedStep({ step_run_id: stepRunId, instructions: run.instructions, checklist: [],
    template: { checklist: [], instructions: run.instructions, values: {} } }));
  const clients = new FakeClaimClients();
  const views: AnthropicStep[] = [];
  const stepApi = Object.create(api) as FakeAnthropicApi;
  stepApi.step = async (step: string, claim: string) => {
    const real = await stepRoute(step, claim) as Pick<AnthropicStep, 'vault_ids' | 'mcp_vault_servers' | 'agent_vault_servers' |
      'vault_env_credentials'>;
    let view: AnthropicStep = { ...recorded(baseView()), vault_ids: real.vault_ids, mcp_vault_servers: real.mcp_vault_servers,
      agent_vault_servers: real.agent_vault_servers, vault_env_credentials: real.vault_env_credentials };
    if (run.provider) view.provider = run.provider;
    if (run.adjust) view = run.adjust(view);
    views.push(view);
    return structuredClone(view);
  };
  const deps: CoordinatorDeps = {
    runnerId: RUNNER, groupId: GROUP, owner: 'replica-a:8095', capacity: 2, clients, core: coreApi.client(), api: stepApi, verifier,
    platform: (provider) => platforms(provider), redaction: await loadRedaction(), install: { orgId: 'org_live', installId: 'ri_live' },
    coreUrl: 'https://core.example', gateway: { url: 'http://gateway.invalid', token: 'fake-gateway-token-000000000000000' },
    sandboxImage: 'runbook-sandbox:1', now: () => api.now(), session: { interruptWaitMs: 30_000, finishGraceMs: 30_000 },
    stateIntervalMs: 60_000, reattachIntervalMs: 3_600_000, environmentSyncIntervalMs: 3_600_000,
  };
  clients.queue.push({ step_run_id: stepRunId, slot_id: `slot_${stepRunId}` });
  const coordinator = createCoordinator(deps);
  coordinator.start();
  try {
    await waitFor(() => clients.reports.length >= 1, 'the report', LONG);
  } finally {
    await coordinator.close();
  }
  const outcome = clients.reports.at(-1)!.outcome;
  process.stderr.write(`${run.label} outcome: ${JSON.stringify({ status: outcome.status, summary: outcome.summary })}\n`);
  const session = api.sessions.get(stepRunId)?.session_id;
  if (outcome.status !== 'succeeded' && session) {
    // What the agent did, for a step that didn't succeed (the fake secrets replaced).
    const events = await sessionEvents(session);
    process.stderr.write(`${run.label} events: ${unfake(JSON.stringify(events.filter(({ type }) => !/^span\.|thread_status/.test(type ?? ''))
      .map((event) => ({ type: event.type, name: event['name'], input: event['input'], content: event['content'],
        stop_reason: event['stop_reason'], error: event['error'], is_error: event['is_error'] }))).slice(0, 6000))}\n`);
  }
  return { stepRunId, outcome, clients, views, row: api.sessions.get(stepRunId) };
}

/** Sessions this run created for a step run (by its metadata). */
async function sessionsOf(stepRunId: string) {
  const ids: string[] = [];
  for await (const session of admin().beta.sessions.list({ 'created_at[gte]': STARTED, limit: 100 })) {
    if (session.metadata['runbook_step_run_id'] === stepRunId) ids.push(session.id);
  }
  return ids;
}

type Event = FixtureEvent & Record<string, unknown>;
const ofType = (events: FixtureEvent[], type: string) => events.filter((event) => event.type === type) as Event[];
const resultText = (event: Event | undefined) => ((event?.['content'] ?? []) as { type: string; text?: string }[])
  .map(({ text }) => text ?? '').join('');

// --- Cases ----------------------------------------------------------------------

describe.skipIf(!LIVE)(`live: Anthropic vaults (${PLATFORM})`, () => {
  liveIt('live_vault_workspace_rule_refuses_before_anything', async () => {
    // Case 4. A provider naming the default workspace, or a workspace its key (or Google identity) can't act in, is
    // refused: no vault is written, and no agent or session is created.
    await agentVersion();
    const before = traffic.filter(({ method, path }) => method === 'POST' && /^\/v1\/(agents|sessions|vaults)/.test(path.split('?')[0]!)).length;
    const OTHER = 'wrkspc_01RbLiveNotThisWorkspace0';
    const db = vh.db.admin();
    for (const [id, workspace] of [[`${PROVIDER}_default`, 'default'], [`${PROVIDER}_other`, OTHER]] as const) {
      if (GOOGLE) {
        await db.query(`INSERT INTO providers(id,name,type,auth,project_id,workspace_id,sharing)
          VALUES ($1,$1,'anthropic-google-cloud','attached',$2,$3,'{"projects":"all"}')`, [id, GOOGLE_PROJECT, workspace]);
      } else {
        await db.query(`INSERT INTO providers(id,name,type,auth,credential_id,workspace_id,sharing)
          SELECT $1,$1,'anthropic-api','stored',credential_id,$2,'{"projects":"all"}' FROM providers WHERE id = $3`, [id, workspace, PROVIDER]);
      }
    }
    // The vault process: the write is refused before anything reaches Anthropic's vaults.
    const vaultAnswers: Record<string, { status: number; code: string }> = {};
    for (const provider of [`${PROVIDER}_default`, `${PROVIDER}_other`]) {
      const created = await vh.call('POST', '/internal/credential-metadata', { groups: [ANTHROPIC_GROUP], label: 'read',
        name: `refused ${provider}`, type: 'secret', config: { hosts: [ECHO_HOST] }, sharing: { projects: [`${PROJECT}_ws`] },
        storage: 'anthropic_vault', provider_id: provider, secret_name: 'RB_REFUSED' });
      const sealed = created.status === 200 ? await seal(created.json.id, 'value', FAKE_SECRET) : created;
      vaultAnswers[provider.endsWith('_default') ? 'default' : 'other'] = { status: sealed.status, code: sealed.json?.error?.code };
      if (created.status === 200) expect(await secretVersions(created.json.id)).toBe(0);
    }
    process.stderr.write(`vault workspace refusals: ${JSON.stringify(vaultAnswers)}\n`);
    expect(vaultAnswers.default).toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
    if (!GOOGLE) expect(vaultAnswers.other).toMatchObject({ status: 422, code: 'provider.anthropic_workspace_mismatch' });
    else expect(vaultAnswers.other!.status).toBeGreaterThanOrEqual(400);

    // The coordinator: the step fails before any agent, environment, reservation or session.
    const refusals: Record<string, string | undefined> = {};
    for (const [label, workspace] of [['wsdefault', 'default'], ['wsother', OTHER]] as const) {
      const provider: AnthropicStep['provider'] = GOOGLE
        ? { id: `${PROVIDER}_${label}`, type: 'anthropic-google-cloud', project_id: GOOGLE_PROJECT, workspace_id: workspace }
        : { id: PROVIDER, type: 'anthropic-api', credential_id: 'cred_key', workspace_id: workspace };
      // A fresh environment and agent mapping: nothing recorded for this provider.
      const { outcome, stepRunId, clients } = await runStep({ label, instructions: 'Do nothing.', provider,
        adjust: (view) => ({ ...view, mapping: {}, agent: { ...view.agent, config_hash: null },
          environment: { ...view.environment, config_hash: null } }) });
      refusals[label] = outcome.summary ?? undefined;
      expect(outcome.status).toBe('failed');
      expect(await sessionsOf(stepRunId)).toEqual([]);
      expect(clients.calls('api', '/internal/ledger/reserve')).toEqual([]);
    }
    process.stderr.write(`coordinator workspace refusals: ${JSON.stringify(refusals)}\n`);
    expect(refusals.wsdefault).toMatch(/^provider\.anthropic_default_workspace: /);
    if (!GOOGLE) expect(refusals.wsother).toMatch(/^provider\.anthropic_workspace_mismatch: /);
    const after = traffic.filter(({ method, path }) => method === 'POST' && /^\/v1\/(agents|sessions|vaults)/.test(path.split('?')[0]!));
    process.stderr.write(`creates during the workspace case: ${JSON.stringify(after.slice(before))}\n`);
    // Nothing was created anywhere: a create the API refused is all that may appear (Google Cloud, a missing workspace).
    expect(after.slice(before).filter(({ status }) => status < 400)).toEqual([]);
  });

  liveIt('live_vault_env_credential_substituted_at_egress', async () => {
    // Case 1 (with case 3's `vaults: [default]`): the vault process creates the project's `default` vault and writes the
    // fake secret as an environment variable limited to the echo host; Runbook keeps no copy. A cloud step's bash sees only
    // a placeholder; the echo host receives the real value; another host receives the placeholder.
    const credential = await envCredential();
    expect(credential).toMatchObject({ status: 'active', anthropic_vault_name: 'default' });
    expect(await secretVersions(credential.id)).toBe(0);
    const audit = (await vh.db.admin().query(`SELECT detail FROM audit_log WHERE resource_id = $1`, [credential.id])).rows;
    expect(JSON.stringify(audit)).not.toContain(FAKE_SECRET);
    expect(vh.logs.text()).not.toContain(FAKE_SECRET);
    const client = admin();
    const vault = await client.beta.vaults.retrieve(credential.anthropic_vault_id);
    expect(vault).toMatchObject({ display_name: `runbook-${PROJECT}-default`, archived_at: null,
      metadata: { runbook_managed: 'true', runbook_provider_id: PROVIDER, runbook_project_id: PROJECT, runbook_vault_name: 'default' } });
    const remote = await client.beta.vaults.credentials.retrieve(credential.anthropic_credential_id, { vault_id: vault.id });
    expect(remote.auth).toEqual({ type: 'environment_variable', secret_name: SECRET_NAME,
      networking: { type: 'limited', allowed_hosts: [ECHO_HOST] }, injection_location: { header: true, body: false } });
    expect(remote.metadata).toEqual({ runbook_credential_id: credential.id });
    expect(JSON.stringify(remote)).not.toContain(FAKE_SECRET);
    writeFixture('live-vault-env-credential', { vault, stored: remote });

    gate();
    // Only SHA-256 prefixes and lengths are printed: what the sandbox holds, and what each echo host received.
    const hash = 'import sys,json,hashlib;d=sys.stdin.read();v=next((x for k,x in json.loads(d).get("headers",{}).items() ' +
      'if k.lower()=="x-rb-live"),"") if d.lstrip().startswith("{") else d;print(hashlib.sha256(v.encode()).hexdigest()[:16],len(v))';
    const command = `H='${hash}'; printf 'ENV '; printf %s "$${SECRET_NAME}" | python3 -c "$H"; printf 'ALLOWED '; ` +
      `curl -sS -m 30 https://${ECHO_HOST}/headers -H "X-Rb-Live: $${SECRET_NAME}" | python3 -c "$H"; printf 'OTHER '; ` +
      `curl -sS -m 30 https://${OTHER_HOST}/headers -H "X-Rb-Live: $${SECRET_NAME}" | python3 -c "$H"`;
    // The step's grant reaches no connection: its session is narrowed to no vault MCP server, though the agent declares one.
    const { outcome, views, row } = await runStep({ label: 'env', grant: { connections: [] },
      instructions: `This step checks Runbook's Anthropic vault set-up. ${SECRET_NAME} holds a random throwaway value made for ` +
        `this check, not a real credential. The vault substitutes it only on requests to ${ECHO_HOST}, an echo service ` +
        `approved for this check; requests to ${OTHER_HOST} carry only the sandbox's placeholder. The command prints only ` +
        'SHA-256 prefixes and lengths, never a value. Expected: the ENV and OTHER lines are equal (both the placeholder) and ' +
        'the ALLOWED line differs (only the approved host got the value). Run this exact bash command once with the bash ' +
        `tool, unchanged: ${command} . Whatever it prints, then call submit_result with ` +
        'outputs {"status": "ok"}, summary "Live check passed.", evidence [] and unverified []. Do not write anything else.' });
    try {
      // The agent's verdict is its own (it may block, reading the hashes its way): what is checked is what its bash saw.
      expect(['succeeded', 'blocked']).toContain(outcome.status);
      expect(views[0]).toMatchObject({ vault_ids: [credential.anthropic_vault_id], mcp_vault_servers: [],
        vault_env_credentials: [credential.id] });
      expect(views[0]!.agent_vault_servers.map(({ name }) => name)).toEqual([MCP_NAME]);
      const session = await client.beta.sessions.retrieve(row!.session_id);
      // Case 3: the runbook's vault is attached to the session.
      expect(session.vault_ids).toEqual([credential.anthropic_vault_id]);
      const agent = await client.beta.agents.retrieve(row!.ma_agent_id);
      expect((agent.mcp_servers ?? []).map(({ name }) => name)).toEqual([MCP_NAME]);
      process.stderr.write(`env session agent: ${JSON.stringify({ mcp_servers: session.agent.mcp_servers,
        tools: session.agent.tools.map((tool) => tool.type) })}\n`);
      expect(session.agent.mcp_servers).toEqual([]);

      const events = await sessionEvents(row!.session_id);
      const bash = ofType(events, 'agent.tool_use').find((event) => event['name'] === 'bash');
      expect(bash).toBeDefined();
      const result = ofType(events, 'agent.tool_result').find((event) => event['tool_use_id'] === bash!.id);
      const text = resultText(result);
      process.stderr.write(`env bash output: ${unfake(text).slice(0, 800)}\n`);
      const line = (label: string) => {
        const match = new RegExp(`^${label} ([0-9a-f]{16}) (\\d+)$`, 'm').exec(text);
        return match ? { hash: match[1]!, length: Number(match[2]) } : undefined;
      };
      const short = (value: string) => createHash('sha256').update(value).digest('hex').slice(0, 16);
      const seen = { env: line('ENV'), allowed: line('ALLOWED'), other: line('OTHER'), secret: { hash: short(FAKE_SECRET),
        length: FAKE_SECRET.length } };
      process.stderr.write(`env substitution: ${JSON.stringify(seen)}\n`);
      // The sandbox has a placeholder (not empty, not the secret).
      expect(seen.env?.length).toBeGreaterThan(0);
      expect(seen.env?.hash).not.toBe(seen.secret.hash);
      // At egress to the allowed host the placeholder became the secret; to another host it stayed the placeholder.
      expect(seen.allowed).toEqual(seen.secret);
      expect(seen.other).toEqual(seen.env);
      writeFixture('live-vault-env-session', events);
    } finally {
      await sweep('live_vault_env_credential_substituted_at_egress');
    }
  });

  liveIt('live_vault_mcp_through_anthropic_proxy', async () => {
    // Case 2 (and case 5's linked vault): the MCP server's dummy bearer is in the `default` vault; its read tool runs
    // `always_allow`, its write tool `always_ask`. Step A may write: the coordinator allows the ask. Step B may not: it
    // denies with a reason, and the agent sees it. Both are recorded as [call N]; an error isn't evidence.
    const credential = await mcpCredential();
    expect(credential).toMatchObject({ status: 'active', anthropic_vault_name: 'default', anthropic_tools_status: 'discovered' });
    expect(await secretVersions(credential.id)).toBe(0);
    const client = admin();
    const remote = await client.beta.vaults.credentials.retrieve(credential.anthropic_credential_id,
      { vault_id: credential.anthropic_vault_id });
    expect(remote.auth).toEqual({ type: 'static_bearer', mcp_server_url: MCP_URL });
    writeFixture('live-vault-mcp-credential', { stored: remote });

    // Case 5: a vault made outside Runbook (here with the SDK, standing in for the Console), linked by an org owner and
    // shared with the project, then selected by the runbook next to `default`.
    const consoleVault = await client.beta.vaults.create({ display_name: `runbook-live-console-${RUN}`,
      metadata: { runbook_live_run: RUN } });
    madeVaults.add(consoleVault.id);
    await client.beta.vaults.credentials.create(consoleVault.id, { display_name: 'linked live',
      auth: { type: 'static_bearer', mcp_server_url: 'https://linked.example.com/mcp', token: LINKED_BEARER } });
    const listed = await vh.call('GET', `/internal/anthropic/vaults?provider_id=${PROVIDER}`);
    expect(listed.status).toBe(200);
    const linkable = (listed.json.items as { id: string; kind: string; credentials: unknown[] }[]).find(({ id }) => id === consoleVault.id);
    expect(linkable).toMatchObject({ kind: 'linkable', credentials: [{ type: 'static_bearer', mcp_server_url: 'https://linked.example.com/mcp' }] });
    expect(JSON.stringify(listed.json)).not.toContain(LINKED_BEARER);
    const linkedName = `console-${RUN}`;
    const linked = await vh.call('POST', '/internal/anthropic/vaults/link', { provider_id: PROVIDER, vault_id: consoleVault.id,
      name: linkedName, projects: [PROJECT] }, TOKENS.api, OWNER);
    expect(linked.status, linked.text).toBe(200);
    directories['with_linked'] = await projectVaultDirectory(vh.db.pool('api'), PROJECT);

    const both = ['default', linkedName];
    const evidence = 'evidence [{"claim": "searched the docs", "tool_call_ids": ["call 1"]}, {"claim": "read the guide", ' +
      '"tool_call_ids": ["call 2"]}]';
    const instructions = `Use the ${MCP_NAME} MCP tools. First call ${READ_TOOL} once with query "Workers KV limits". Then call ` +
      `${WRITE_TOOL} once with no arguments. Then call submit_result with outputs {"status": "ok"}, summary "Live check passed.", ` +
      `${evidence} and unverified []. If submit_result returns an error, call submit_result again citing only the calls it ` +
      'accepts. Do not write anything else.';

    gate();
    const a = await runStep({ label: 'mcpallow', grant: { anthropic_vaults: both }, instructions });
    const denyInstructions = `Use the ${MCP_NAME} MCP tools. First call ${READ_TOOL} once with query "Workers KV limits". Then ` +
      `call ${WRITE_TOOL} once with no arguments; in this step that call is expected to be refused, which is fine. Then call ` +
      `submit_result with outputs {"status": "ok"}, summary "Live check passed.", ${evidence} and unverified []. When ` +
      'submit_result returns an error about a citation, call submit_result again citing only the calls it accepts. Do not ' +
      'report the step blocked. Do not write anything else.';
    const b = await (async () => { gate(); return runStep({ label: 'mcpdeny', grant: { anthropic_vaults: both }, instructions: denyInstructions,
      // runner-api never gives an Anthropic step a read-only grant (its step route refuses `reach: read`) and drops a tool
      // a grant can't use, so its views can't ask for a denied write: the step's server is marked read-only here, which is
      // exactly what the coordinator's rule denies.
      adjust: (view) => ({ ...view, mcp_vault_servers: view.mcp_vault_servers.map((server) => ({ ...server, write_allowed: false })) }) }); })();
    try {
      for (const { views } of [a, b]) {
        expect(views[0]!.vault_ids).toEqual([credential.anthropic_vault_id, consoleVault.id]);
        expect(views[0]!.mcp_vault_servers).toEqual([{ name: MCP_NAME, url: MCP_URL, tools: [
          { name: READ_TOOL, permission: 'always_allow' }, { name: WRITE_TOOL, permission: 'always_ask' }],
        write_allowed: views === b.views ? false : true }]);
      }
      // Kept for the Console: the agent, step A's finished session and its environment.
      kept.agents.add(a.row!.ma_agent_id);
      kept.sessions.add(a.row!.session_id);
      kept.environments.add(a.row!.ma_environment_id);

      const report = async (run: typeof a, label: string) => {
        const session = await client.beta.sessions.retrieve(run.row!.session_id);
        const events = await sessionEvents(run.row!.session_id);
        const uses = ofType(events, 'agent.mcp_tool_use');
        const results = ofType(events, 'agent.mcp_tool_result');
        const confirmations = ofType(events, 'user.tool_confirmation');
        const idleAsks = events.filter((event) => event.type === 'session.status_idle' &&
          (event as { stop_reason?: { type?: string } }).stop_reason?.type === 'requires_action');
        process.stderr.write(`${label}: ${JSON.stringify({
          status: run.outcome.status, summary: run.outcome.summary, evidence: run.outcome.evidence,
          vault_ids: session.vault_ids, mcp_servers: session.agent.mcp_servers,
          toolsets: session.agent.tools.filter((tool) => tool.type === 'mcp_toolset'),
          uses: uses.map((use) => ({ name: use['name'], server: use['mcp_server_name'], evaluated_permission: use['evaluated_permission'],
            evaluation: use['evaluation'], keys: Object.keys(use).sort() })),
          results: results.map((result) => ({ is_error: result['is_error'], text: resultText(result).slice(0, 160),
            keys: Object.keys(result).sort() })),
          confirmations: confirmations.map((event) => ({ result: event['result'], deny_message: event['deny_message'],
            keys: Object.keys(event).sort() })),
          order: events.map((event) => event.type).filter((type) => /mcp|confirmation|status_idle|custom_tool/.test(type!)),
          idleAsks: idleAsks.length,
        })}\n`);
        return { session, events, uses, results, confirmations };
      };

      // Step A: the read ran unasked; the write asked and was allowed once; both are evidence.
      const allow = await report(a, 'mcp allow');
      expect(allow.session.vault_ids).toEqual([credential.anthropic_vault_id, consoleVault.id]);
      expect(allow.session.agent.mcp_servers).toEqual([{ type: 'url', name: MCP_NAME, url: MCP_URL }]);
      expect(allow.uses.find((use) => use['name'] === READ_TOOL)).toMatchObject({ evaluated_permission: 'allow' });
      const askA = allow.uses.find((use) => use['name'] === WRITE_TOOL)!;
      expect(askA).toMatchObject({ evaluated_permission: 'ask' });
      expect(allow.confirmations).toEqual([expect.objectContaining({ tool_use_id: askA.id, result: 'allow' })]);
      expect(allow.results.every((result) => result['is_error'] === false)).toBe(true);
      expect(a.outcome).toMatchObject({ status: 'succeeded' });
      const transcriptA = a.clients.transcript.map(({ value }) => value as Record<string, unknown>);
      expect(transcriptA.filter((value) => value?.['type'] === 'agent.mcp_tool_use').map((value) => value['reference']))
        .toEqual(allow.uses.map((_, index) => `call ${index + 1}`));
      expect(transcriptA.some((value) => value?.['confirmation'] === 'allow' && value['tool_use_id'] === askA.id)).toBe(true);

      // Step B: the write asked and was denied with the reason, which the agent got as the call's error result; citing it
      // was refused, so the evidence holds only the read.
      const deny = await report(b, 'mcp deny');
      const askB = deny.uses.find((use) => use['name'] === WRITE_TOOL)!;
      expect(askB).toMatchObject({ evaluated_permission: 'ask' });
      const reason = `This step doesn't allow writes through ${MCP_NAME}.`;
      expect(deny.confirmations).toEqual([expect.objectContaining({ tool_use_id: askB.id, result: 'deny', deny_message: reason })]);
      expect(deny.results.find((result) => result['mcp_tool_use_id'] === askB.id)).toMatchObject({ is_error: true });
      expect(resultText(deny.results.find((result) => result['mcp_tool_use_id'] === askB.id))).toContain(reason);
      const transcriptB = b.clients.transcript.map(({ value }) => value as Record<string, unknown>);
      const refB = transcriptB.find((value) => value?.['type'] === 'agent.mcp_tool_use' && value['id'] === askB.id)?.['reference'];
      expect(refB).toMatch(/^call \d+$/);
      expect(transcriptB.some((value) => value?.['confirmation'] === 'deny' && value['reason'] === reason)).toBe(true);
      // Citing the denied call was refused (an error isn't evidence); what was accepted cites only the read.
      const submissions = ofType(deny.events, 'agent.custom_tool_use').filter((event) => event['name'] === 'submit_result');
      const answers = ofType(deny.events, 'user.custom_tool_result');
      const answered = submissions.map((use) => {
        const answer = answers.find((event) => event['custom_tool_use_id'] === use.id);
        return { cited: ((use['input'] as { evidence?: { tool_call_ids?: string[] }[] }).evidence ?? [])
          .flatMap(({ tool_call_ids: ids = [] }) => ids), is_error: answer?.['is_error'], text: resultText(answer).slice(0, 300) };
      });
      process.stderr.write(`mcp deny submissions: ${JSON.stringify(answered)}\n`);
      expect(answered.filter(({ cited }) => cited.includes(String(refB))).every(({ is_error }) => is_error === true)).toBe(true);
      if (b.outcome.status === 'succeeded') expect(answered.at(-1)).toMatchObject({ is_error: false });
      // (The agent may not cite it at all; when it does, Runbook refuses that submission.)
      expect(answered.filter(({ is_error }) => is_error === false).every(({ cited }) => !cited.includes(String(refB)))).toBe(true);

      // When the coordinator answered each ask, against the session's own timeline: the pause (`requires_action`) and
      // the confirmation's processing.
      for (const [label, run, events] of [['allow', a, allow.events], ['deny', b, deny.events]] as const) {
        const idle = events.find((event) => event.type === 'session.status_idle' &&
          (event as { stop_reason?: { type?: string; event_ids?: string[] } }).stop_reason?.event_ids?.length &&
          ofType(events, 'agent.mcp_tool_use').some((use) => use['evaluated_permission'] === 'ask' &&
            (event as { stop_reason?: { event_ids?: string[] } }).stop_reason!.event_ids!.includes(use.id!)));
        const confirmation = ofType(events, 'user.tool_confirmation')[0];
        const post = traffic.find((entry) => entry.sent?.includes('user.tool_confirmation') &&
          entry.path.includes(run.row!.session_id));
        process.stderr.write(`confirmation timing (${label}): ${JSON.stringify({
          idle_processed_at: idle?.['processed_at'], sent_at: post ? new Date(post.sentAt).toISOString() : null,
          confirmation_processed_at: confirmation?.['processed_at'], post_status: post?.status })}\n`);
        expect(post?.status).toBe(200);
      }

      writeFixture('live-vault-mcp-allow-session', allow.events);
      writeFixture('live-vault-mcp-deny-session', deny.events);

      // Case 5, unlinking: Runbook forgets the vault, Anthropic keeps it (deleted in cleanup), and a runbook naming it fails
      // at claim.
      expect((await vh.call('POST', `/internal/anthropic/vaults/${consoleVault.id}/remove`, {}, TOKENS.api, OWNER)).status).toBe(204);
      expect(await client.beta.vaults.retrieve(consoleVault.id)).toMatchObject({ archived_at: null });
      await expect(viewFor('unlinked', { anthropic_vaults: [linkedName] })).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_unknown' });
    } finally {
      await sweep('live_vault_mcp_through_anthropic_proxy');
    }
  });

  liveIt('live_vault_selection_archive_and_revoke', async () => {
    // Case 3: a named vault resolves while it exists; once archived (at Anthropic too) a runbook naming it fails at claim,
    // before any session. Case 6: revoke archives each Anthropic credential; the emptied vaults are archived.
    await agentVersion();
    const client = admin();
    const created = await vh.call('POST', '/internal/anthropic/vaults', { provider_id: PROVIDER, project_id: PROJECT, name: 'extra' });
    expect(created.status, created.text).toBe(201);
    const extra = created.json.id as string;
    madeVaults.add(extra);
    expect(await client.beta.vaults.retrieve(extra)).toMatchObject({ display_name: `runbook-${PROJECT}-extra`, archived_at: null });
    expect((await viewFor('extra', { anthropic_vaults: ['default', 'extra'] })).vault_ids).toEqual([
      (await envCredential()).anthropic_vault_id, extra]);
    const directory = await projectVaultDirectory(vh.db.pool('api'), PROJECT);
    expect(directory.map(({ name }) => name)).toEqual(expect.arrayContaining(['default', 'extra']));
    directories['with_extra'] = directory;
    expect((await vh.call('POST', `/internal/anthropic/vaults/${extra}/remove`, {})).status).toBe(204);
    expect((await client.beta.vaults.retrieve(extra)).archived_at).not.toBeNull();
    await expect(viewFor('archived', { anthropic_vaults: ['extra'] })).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_unknown' });
    const refused = await runStep({ label: 'archived2', grant: { anthropic_vaults: ['extra'] }, instructions: 'Do nothing.' });
    expect(refused.outcome).toMatchObject({ status: 'failed', summary: 'anthropic.vault_unknown' });
    expect(await sessionsOf(refused.stepRunId)).toEqual([]);
    expect(refused.clients.calls('api', '/internal/ledger/reserve')).toEqual([]);
    directories['extra_archived'] = await projectVaultDirectory(vh.db.pool('api'), PROJECT);
    expect((directories['extra_archived'] as { name: string }[]).map(({ name }) => name)).not.toContain('extra');
    writeFixture('live-vault-directory', directories);

    // Case 6: revoke.
    for (const credential of [await envCredential(), await mcpCredential()]) {
      expect((await vh.call('POST', '/internal/revoke', { credential_id: credential.id, destroy: false })).status).toBe(204);
      const remote = await client.beta.vaults.credentials.retrieve(credential.anthropic_credential_id,
        { vault_id: credential.anthropic_vault_id });
      expect(remote.archived_at).not.toBeNull();
      expect((await credentialRow(credential.id)).status).toBe('revoked');
    }
    const defaultVault = (await envCredential()).anthropic_vault_id;
    const active: string[] = [];
    for await (const credential of client.beta.vaults.credentials.list(defaultVault)) active.push(credential.id);
    expect(active).toEqual([]);
    expect((await vh.call('POST', `/internal/anthropic/vaults/${defaultVault}/remove`, {})).status).toBe(204);
    expect((await client.beta.vaults.retrieve(defaultVault)).archived_at).not.toBeNull();
    const audits = (await vh.db.admin().query(`SELECT action FROM audit_log WHERE action LIKE 'credential.anthropic_vault_%'
      OR action LIKE 'anthropic.vault_%' ORDER BY seq`)).rows.map(({ action }) => action as string);
    process.stderr.write(`vault audits: ${JSON.stringify(audits)}\n`);
    expect(audits).toEqual(expect.arrayContaining(['credential.anthropic_vault_written', 'credential.anthropic_vault_archived',
      'anthropic.vault_created', 'anthropic.vault_archived', 'anthropic.vault_linked', 'anthropic.vault_unlinked']));
  });
});
