// Phase 2's own Work API client (design §6.3): the SDK's WorkPoller can't run
// on Claude on Google Cloud (it swaps in an environment key), so the sandbox
// worker polls, acks, heartbeats and stops through the Google client itself.
// It must reproduce the work traffic the phase 1 SDK worker produces.
import Anthropic from '@anthropic-ai/sdk';
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { googleCloudPlatform } from '../src/platform.ts';
import { coordinatorRequest, serveWork } from '../src/sandbox-worker/main.ts';
import { googleWorkSource, workClient } from '../src/sandbox-worker/work-client.ts';
import { sdkWorkSource, type WorkItem, type WorkSource } from '../src/sandbox-worker/work-source.ts';
import { loadFixture } from '../test-utils/fixtures.ts';
import { FakeManagedAgents, type FakeTurn, type RecordedRequest } from '../test-utils/fake-ma.ts';

const PROJECT = 'test-project';
const WORKSPACE = 'wrkspc_test';
const PREFIX = `/v1/projects/${PROJECT}/locations/global/workspaces/${WORKSPACE}/invoke`;
const GOOGLE_TOKEN = 'ya29.fixture-google-access-token';

let fakes: FakeManagedAgents[] = [];
beforeEach(() => { fakes = []; });
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(fakes.map((fake) => fake.stop()));
});

interface Harness {
  ma: FakeManagedAgents;
  client: Anthropic;
  source: WorkSource;
  item: WorkItem;
  session: { id: string };
  environmentKey?: string;
  authorizations: { path: string; authorization: string | null }[];
}

async function seed(client: Anthropic, ma: FakeManagedAgents, turns: FakeTurn[]) {
  const agent = await client.beta.agents.create({ name: 'test agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'test', config: { type: 'self_hosted' } });
  ma.script('*', turns);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: environment.id,
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'test' }] }] });
  return { environment, session };
}

function recording(authorizations: Harness['authorizations']): typeof fetch {
  return (input, init) => {
    authorizations.push({ path: new URL(String(input)).pathname, authorization: new Headers(init?.headers).get('authorization') });
    return fetch(input, init);
  };
}

async function googleHarness(turns: FakeTurn[] = []): Promise<Harness> {
  const ma = new FakeManagedAgents({ platform: 'google-cloud', project: PROJECT, workspace: WORKSPACE });
  fakes.push(ma);
  const authorizations: Harness['authorizations'] = [];
  const platform = googleCloudPlatform({ project: PROJECT, workspaceId: WORKSPACE, baseURL: `${await ma.start()}${PREFIX}`,
    tokenProvider: async () => GOOGLE_TOKEN, fetch: recording(authorizations) });
  const { environment, session } = await seed(platform.client(), ma, turns);
  const source = googleWorkSource({ platform, environmentId: environment.id, workerId: 'test-worker' });
  const item = await source.next(AbortSignal.timeout(5000));
  if (!item) throw new Error('fake queue did not yield work');
  return { ma, client: platform.client(), source, item, session, authorizations };
}

async function claudeApiHarness(turns: FakeTurn[] = []): Promise<Harness> {
  const ma = new FakeManagedAgents();
  fakes.push(ma);
  const environmentKey = randomUUID();
  const authorizations: Harness['authorizations'] = [];
  const client = new Anthropic({ baseURL: await ma.start(), authToken: environmentKey, logLevel: 'off', maxRetries: 0,
    fetch: recording(authorizations) });
  const { environment, session } = await seed(client, ma, turns);
  const source = sdkWorkSource({ client, environmentId: environment.id, environmentKey, workerId: 'test-worker' });
  const item = await source.next(AbortSignal.timeout(5000));
  if (!item) throw new Error('fake queue did not yield work');
  return { ma, client, source, item, session, environmentKey, authorizations };
}

const lookup = () => vi.fn(async () => ({ owner: 'first:8095', step_run_id: 'step', status: 'running' as const }));
const stops = (h: Harness) => h.ma.requests.filter(({ path }) => path.endsWith('/stop'));
const results = (h: Harness) => h.ma.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/events'));

/** Serve one session end to end: a `read` tool call answered by the coordinator, then the session ends. */
async function serveOne(h: Harness) {
  const execAt = coordinatorRequest('fixture-peer-token', async () => Response.json({ content: 'first\nselected\nlast' }));
  const api = { sessionBySession: lookup(), audit: vi.fn(async () => {}) };
  const served = serveWork(h.item, { client: h.client, ...(h.environmentKey && { environmentKey: h.environmentKey }),
    source: h.source, execAt, api });
  await vi.waitFor(() => expect(results(h)).toHaveLength(1));
  await h.client.beta.sessions.delete(h.session.id);
  await served;
}

/** The work calls a worker made, as route templates (consecutive heartbeats collapsed), plus the posted tool result. */
function workTraffic(requests: RecordedRequest[]) {
  const calls: { method: string; route: string; query: Record<string, string>; worker_id?: string; body?: unknown }[] = [];
  for (const request of requests) {
    const url = new URL(request.path.startsWith(PREFIX) ? request.path.slice(PREFIX.length) : request.path, 'http://fake');
    const match = /^\/v1\/environments\/[^/]+\/work\/(?:(poll)|[^/]+\/(ack|heartbeat|stop))$/.exec(url.pathname);
    const events = /^\/v1\/sessions\/[^/]+\/events$/.test(url.pathname) && request.method === 'POST';
    if (!match && !events) continue;
    const route = events ? '/v1/sessions/{session}/events'
      : match![1] ? '/v1/environments/{environment}/work/poll'
        : `/v1/environments/{environment}/work/{work}/${match![2]}`;
    const query = Object.fromEntries(url.searchParams);
    if (route.endsWith('/heartbeat') && calls.at(-1)?.route === route && query['expected_last_heartbeat'] !== 'NO_HEARTBEAT') continue;
    if (route.endsWith('/heartbeat') && query['expected_last_heartbeat'] !== 'NO_HEARTBEAT') query['expected_last_heartbeat'] = '{last}';
    calls.push({ method: request.method, route, query,
      ...(request.headers['anthropic-worker-id'] && { worker_id: request.headers['anthropic-worker-id'] }),
      ...(request.method === 'POST' && !route.endsWith('/heartbeat') && !route.endsWith('/ack') && { body: request.body }) });
  }
  return calls;
}

it('work_client_polls_with_worker_id_and_acks_with_google_credentials', async () => {
  const h = await googleHarness();
  const poll = h.ma.requests.find(({ path }) => path.includes('/work/poll'))!;
  expect(poll.path).toMatch(new RegExp(`^${PREFIX}/v1/environments/env_\\w+/work/poll\\?`));
  const query = new URL(poll.path, 'http://fake').searchParams;
  expect(query.get('block_ms')).toBe('999');
  expect(query.get('reclaim_older_than_ms')).toBe('5000');
  expect(poll.headers['anthropic-worker-id']).toBe('test-worker');
  expect(h.ma.requests.filter(({ path }) => path.endsWith(`/work/${h.item.id}/ack`))).toHaveLength(1);
  expect(h.ma.workItems.get(h.item.id)?.state).toBe('starting');
  expect(h.item).toEqual({ id: h.item.id, environment_id: h.item.environment_id, session_id: h.session.id, secret: '' });
  expect(h.authorizations.every(({ authorization }) => authorization === `Bearer ${GOOGLE_TOKEN}`)).toBe(true);
  expect(h.ma.requests.every(({ headers }) => !headers['x-api-key'] && !headers['anthropic-workspace-id'])).toBe(true);
  // An empty queue answers 204: no item, and no error.
  expect(await h.source.next(AbortSignal.timeout(5000))).toBeNull();
});

it('work_client_heartbeats_with_ttl_and_stops', async () => {
  const h = await googleHarness();
  const client = workClient(h.client, { environmentId: h.item.environment_id, workerId: 'test-worker' });
  const first = await client.heartbeat(h.item, 'NO_HEARTBEAT', AbortSignal.timeout(5000));
  expect(first).toMatchObject({ lease_extended: true, ttl_seconds: 60 });
  const beat = h.ma.requests.find(({ path }) => path.includes('/heartbeat'))!;
  expect(new URL(beat.path, 'http://fake').searchParams.get('desired_ttl_seconds')).toBe('60');
  await h.source.stop(h.item, false);
  expect(stops(h).at(-1)?.body).toEqual({ force: false });
  // A second stop of a stopped item (409) is not an error.
  h.ma.failNext(/\/stop$/, 409);
  await h.source.stop(h.item, true);
});

it('serves_builtin_tool_calls_with_the_google_identity', async () => {
  const h = await googleHarness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes', view_range: [2, 2] } } }]);
  await serveOne(h);
  expect(results(h)[0]?.body).toMatchObject({ events: [{
    type: 'user.tool_result', is_error: false, content: [{ type: 'text', text: 'selected' }],
  }] });
  // On Google Cloud the work secret's sessions token isn't used: event posts and heartbeats carry the Google token.
  for (const route of ['/events', '/heartbeat', '/stop']) {
    expect(h.authorizations.filter(({ path }) => path.endsWith(route)).map(({ authorization }) => authorization))
      .toContain(`Bearer ${GOOGLE_TOKEN}`);
  }
  expect(h.authorizations.every(({ authorization }) => authorization === `Bearer ${GOOGLE_TOKEN}`)).toBe(true);
  expect(stops(h).at(-1)?.body).toEqual({ force: false });
});

it('work_client_heartbeat_412_abandons_item', async () => {
  const h = await googleHarness([{ builtinToolUse: { name: 'bash', input: { command: 'printf remote' } } }]);
  h.ma.failNext(/\/heartbeat$/, 412, { type: 'error', error: { type: 'invalid_request_error',
    message: 'heartbeat precondition failed', details: { error_code: 'heartbeat_precondition_failed' } } });
  const execAt = vi.fn();
  const onLeaseLost = vi.fn();
  await serveWork(h.item, { client: h.client, source: h.source, execAt,
    api: { sessionBySession: lookup(), audit: vi.fn(async () => {}) }, onLeaseLost });
  expect(onLeaseLost).toHaveBeenCalledTimes(1);
  expect(execAt).not.toHaveBeenCalled();
  // Another worker may hold the item now: neither stop it nor post for it.
  expect(stops(h)).toHaveLength(0);
  expect(results(h)).toHaveLength(0);
});

it('work_client_replays_phase1_fixtures', async () => {
  const turns: FakeTurn[] = [{ builtinToolUse: { name: 'read', input: { file_path: 'notes', view_range: [2, 2] } } }];
  const phase1 = await claudeApiHarness(turns);
  await serveOne(phase1);
  const phase2 = await googleHarness(turns);
  await serveOne(phase2);
  const sdk = workTraffic(phase1.ma.requests);
  const ours = workTraffic(phase2.ma.requests);
  // Ours names the reclaim window the SDK leaves to the API default (5 s); otherwise the traffic is the SDK's.
  expect(ours[0]?.query).toEqual({ ...sdk[0]?.query, reclaim_older_than_ms: '5000' });
  const withoutReclaim = (calls: typeof ours) => calls.map((call) => ({ ...call,
    query: Object.fromEntries(Object.entries(call.query).filter(([key]) => key !== 'reclaim_older_than_ms')) }));
  expect(withoutReclaim(ours)).toEqual(withoutReclaim(sdk));
  // The recorded phase 1 sequence (test/fixtures/claude-api/work-round-trip.jsonl).
  const fixture = loadFixture('claude-api', 'work-round-trip');
  expect(ours).toMatchObject(fixture.map(({ worker_id: _named, ...call }) => call));
  // The poll names this worker wherever the recording did.
  expect(ours.map((call) => Boolean(call.worker_id))).toEqual(fixture.map((call) => call.worker_id === true));
});

it('work_client_replays_the_live_google_cloud_fixture', async () => {
  // Recorded live on Claude on Google Cloud (test/fixtures/google-cloud/work-round-trip.jsonl): the real API accepted
  // our work client's poll, ack, heartbeat, tool results and stop with the Google token.
  const live = loadFixture('google-cloud', 'work-round-trip');
  const phase1 = loadFixture('claude-api', 'work-round-trip');
  // The same traffic as the SDK worker's on the Claude API, except the reclaim window ours names on the poll.
  const withoutReclaim = (calls: typeof live) => calls.map((call) => ({ ...call, query: Object.fromEntries(
    Object.entries(call['query'] as Record<string, string>).filter(([key]) => key !== 'reclaim_older_than_ms')) }));
  expect(withoutReclaim(live)).toEqual(withoutReclaim(phase1));
  expect(live[0]?.['query']).toEqual({ block_ms: '999', reclaim_older_than_ms: '5000' });
  // The fake reproduces it.
  const h = await googleHarness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes', view_range: [2, 2] } } }]);
  await serveOne(h);
  const ours = workTraffic(h.ma.requests);
  expect(ours).toMatchObject(live.map(({ worker_id: _named, ...call }) => call));
  expect(ours.map((call) => Boolean(call.worker_id))).toEqual(live.map((call) => call.worker_id === true));
});

// --- Review fix round 1 ------------------------------------------------------

/** Runs `body` with process environment overrides, restoring the environment after. */
async function withEnv<T>(values: Record<string, string>, body: () => Promise<T>): Promise<T> {
  const saved = { ...process.env };
  Object.assign(process.env, values);
  try {
    return await body();
  } finally {
    process.env = saved;
  }
}

it('worker_clones_keep_the_platform_base_url_despite_ambient_settings', async () => {
  await withEnv({ ANTHROPIC_GOOGLE_CLOUD_BASE_URL: 'http://ambient-host.invalid/elsewhere' }, async () => {
    // The explicit (fake) base URL: polling, acking, the tool loop, heartbeats and stop all reach it.
    const h = await googleHarness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes', view_range: [2, 2] } } }]);
    await serveOne(h);
    expect(results(h)).toHaveLength(1);
    expect(stops(h).at(-1)?.body).toEqual({ force: false });
    expect(h.authorizations.every(({ path }) => path.startsWith(PREFIX))).toBe(true);

    // The derived claude.googleapis.com URL: the worker's quiet clone keeps it too.
    const urls: string[] = [];
    const platform = googleCloudPlatform({ project: 'example-prod', workspaceId: 'wrkspc_prd', tokenProvider: async () => GOOGLE_TOKEN,
      fetch: async (input) => { urls.push(String(input)); return new Response(null, { status: 204 }); } });
    const source = googleWorkSource({ platform, environmentId: 'env_1', workerId: 'w' });
    expect(await source.next(AbortSignal.timeout(5000))).toBeNull();
    expect(urls).toHaveLength(1);
    expect(new URL(urls[0]!).origin + new URL(urls[0]!).pathname)
      .toBe('https://claude.googleapis.com/v1/projects/example-prod/locations/global/workspaces/wrkspc_prd/invoke/v1/environments/env_1/work/poll');
  });
});

it('a_poll_that_reaches_its_deadline_is_an_empty_queue', async () => {
  const polls: AbortSignal[] = [];
  const platform = googleCloudPlatform({ project: 'example-prod', workspaceId: 'wrkspc_prd', tokenProvider: async () => GOOGLE_TOKEN,
    // A long poll that never answers: only its deadline ends it.
    fetch: (_input, init) => new Promise((_resolve, reject) => {
      polls.push(init!.signal!);
      init!.signal!.addEventListener('abort', () => reject(init!.signal!.reason), { once: true });
    }) });
  const source = googleWorkSource({ platform, environmentId: 'env_1', workerId: 'w', pollDeadlineMs: 50 });
  // As in phase 1: no item and no error, so the queue supervisor neither backs off nor warns.
  const started = performance.now();
  await expect(source.next(AbortSignal.timeout(20_000))).resolves.toBeNull();
  expect(performance.now() - started).toBeLessThan(2000);
  expect(polls).toHaveLength(1);
  // A poll that fails for another reason is still a failure.
  const failing = googleWorkSource({ platform: googleCloudPlatform({ project: 'example-prod', workspaceId: 'wrkspc_prd',
    tokenProvider: async () => GOOGLE_TOKEN, fetch: async () => Response.json({ type: 'error', error: { type: 'api_error' } },
      { status: 500 }) }), environmentId: 'env_1', workerId: 'w', pollDeadlineMs: 50 });
  await expect(failing.next(AbortSignal.timeout(20_000))).rejects.toThrow('sandbox work poll failed');
  // The caller's own abort ends the poll quietly too.
  const caller = new AbortController();
  const pending = source.next(caller.signal);
  caller.abort();
  await expect(pending).resolves.toBeNull();
});
