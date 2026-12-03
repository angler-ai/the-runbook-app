// Phase 2 (design §2.1, §6.4): Managed Agents through Claude on Google Cloud.
// Builder check (@anthropic-ai/google-cloud-sdk 1.1.4): `AnthropicGoogleCloud`
// subclasses the deduped `@anthropic-ai/sdk` 1.16.0 client, so `beta.agents`,
// `beta.environments`, `beta.sessions` and `SessionToolRunner` take it as is.
// It refuses `apiKey` / `authToken` (so the SDK work helpers, which swap in an
// environment key or the work secret's sessions token, can't run on it) and
// sends `Authorization: Bearer <Google token>` with the workspace in the path.
import { afterEach, expect, it } from 'vitest';
import type { ExecutionContext } from '@runbook/runner-shared/agent/claim';
import { transcriptWriter } from '@runbook/runner-shared/agent/transcript';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { FakeManagedAgents, type FakeTurn, type RecordedRequest } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { FakeAnthropicApi } from '@runbook/runner-anthropic/test-utils/fake-api';
import { FakeCoreApi } from '@runbook/runner-anthropic/test-utils/core';
import { FakeMcpGateway } from '@runbook/runner-anthropic/test-utils/fake-mcp-gateway';
import { makeStep } from '@runbook/runner-anthropic/test-utils/steps';
import { claudeApiPlatform, googleCloudPlatform, platformFor, type MaPlatform } from '@runbook/runner-anthropic/platform';
import { providerPlatforms } from '@runbook/runner-anthropic/provider-keys';
import { runSession, type SessionDeps, type SessionUsage } from '@runbook/runner-anthropic/session';
import type { AnthropicStep, InternalRequest } from '@runbook/runner-anthropic/types';

const PROJECT = 'test-project';
const WORKSPACE = 'wrkspc_test';
const PREFIX = `/v1/projects/${PROJECT}/locations/global/workspaces/${WORKSPACE}/invoke`;
const GOOGLE_TOKEN = 'ya29.fixture-google-access-token';
const API_KEY = 'fixture-api-key-never-on-google';
const GOOGLE_PROVIDER: AnthropicStep['provider'] = {
  id: 'prov_g', type: 'anthropic-google-cloud', project_id: PROJECT, workspace_id: WORKSPACE,
};

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  await Promise.all(stops.splice(0).map((stop) => stop()));
});

async function googleFake() {
  const fake = new FakeManagedAgents({ platform: 'google-cloud', project: PROJECT, workspace: WORKSPACE });
  const origin = await fake.start();
  stops.push(() => fake.stop());
  fake.keyLabels.set(GOOGLE_TOKEN, 'google');
  return { fake, origin, baseURL: `${origin}${PREFIX}` };
}

function google(baseURL: string, fetcher?: typeof fetch) {
  return googleCloudPlatform({ project: PROJECT, workspaceId: WORKSPACE, baseURL,
    tokenProvider: async () => GOOGLE_TOKEN, ...(fetcher && { fetch: fetcher }) });
}

it('requests_use_bearer_and_workspace_path', async () => {
  const { fake, baseURL } = await googleFake();
  const platform = google(baseURL);
  expect(platform.kind).toBe('google-cloud');
  expect(platform.client()).toBe(platform.client());
  const agent = await platform.client().beta.agents.create({ name: 'a', model: 'claude-haiku-5-5' });
  expect(agent.version).toBe(1);
  const sent = fake.requests.at(-1)!;
  expect(sent.path).toBe(`${PREFIX}/v1/agents`);
  expect(sent.key).toBe('google');
  expect(sent.headers['authorization']).toBe('[redacted]');
  expect(sent.headers['anthropic-beta']).toContain('managed-agents-2026-04-01');
  // The sandbox worker authenticates to the work queue with the same Google identity.
  const auth = platform.workAuth();
  expect(auth.kind).toBe('google');
  expect(auth.kind === 'google' && await auth.token()).toBe(GOOGLE_TOKEN);
});

it('derives_the_claude_googleapis_url_and_ignores_ambient_settings', async () => {
  const urls: string[] = [];
  const authorization: (string | null)[] = [];
  const saved = { ...process.env };
  // Ambient settings must not redirect the Google token or add a Claude API credential.
  process.env['ANTHROPIC_GOOGLE_CLOUD_BASE_URL'] = 'http://127.0.0.1:1/elsewhere';
  process.env['ANTHROPIC_GOOGLE_CLOUD_LOCATION'] = 'us-east5';
  process.env['ANTHROPIC_BASE_URL'] = 'http://127.0.0.1:1/claude';
  process.env['ANTHROPIC_API_KEY'] = API_KEY;
  try {
    const platform = googleCloudPlatform({ project: 'example-prod', workspaceId: 'wrkspc_prd',
      tokenProvider: async () => GOOGLE_TOKEN, fetch: async (input, init) => {
        urls.push(String(input));
        authorization.push(new Headers(init?.headers).get('authorization'));
        return Response.json({ data: [], next_page: null });
      } });
    await platform.client().beta.agents.list().catch(() => undefined);
  } finally {
    process.env = saved;
  }
  expect(urls[0]).toBe('https://claude.googleapis.com/v1/projects/example-prod/locations/global/workspaces/wrkspc_prd/invoke/v1/agents');
  expect(authorization[0]).toBe(`Bearer ${GOOGLE_TOKEN}`);
});

it('no_api_key_header_ever', async () => {
  const { fake, baseURL } = await googleFake();
  const headers: Headers[] = [];
  const platform = google(baseURL, async (input, init) => {
    headers.push(new Headers(init?.headers));
    return fetch(input, init);
  });
  const client = platform.client();
  const agent = await client.beta.agents.create({ name: 'a', model: 'claude-haiku-5-5' });
  const environment = await client.beta.environments.create({ name: 'e', config: { type: 'self_hosted' } });
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: environment.id });
  await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.interrupt' }] });
  await client.beta.environments.work.stats(environment.id);
  expect(headers.length).toBeGreaterThanOrEqual(5);
  for (const sent of headers) {
    expect(sent.has('x-api-key')).toBe(false);
    expect(sent.has('anthropic-workspace-id')).toBe(false);
    expect(sent.get('authorization')).toBe(`Bearer ${GOOGLE_TOKEN}`);
  }
  expect(fake.requests.every((request) => request.path.startsWith(`${PREFIX}/v1/`))).toBe(true);
  // A Claude API key can't be smuggled into the Google client.
  expect(() => client.withOptions({ apiKey: API_KEY } as never)).toThrow();
});

it('platform_for_builds_google_cloud_from_the_provider', () => {
  const platform = platformFor(GOOGLE_PROVIDER, { tokenProvider: async () => GOOGLE_TOKEN });
  expect(platform.kind).toBe('google-cloud');
  expect(() => platformFor({ id: 'prov_g', type: 'anthropic-google-cloud', project_id: PROJECT }, {}))
    .toThrow(expect.objectContaining({ code: 'anthropic.provider_incomplete' }));
});

it('provider_platforms_reach_google_cloud_without_the_vault', async () => {
  const asked: { process: string; route: string; method?: string }[] = [];
  const request = (async (process: string, route: string, options?: { method?: string }) => {
    asked.push({ process, route, ...(options?.method && { method: options.method }) });
    if (process === 'api' && route === '/internal/anthropic/providers/prov_g') {
      return { id: 'prov_g', type: 'anthropic-google-cloud', project_id: PROJECT, workspace_id: WORKSPACE };
    }
    throw Object.assign(new Error('unexpected'), { status: 500 });
  }) as InternalRequest;
  const platforms = providerPlatforms(request, { googleToken: async () => GOOGLE_TOKEN });
  // The step view carries the project and workspace: no lookup, and never the vault.
  const fromStep = await platforms(GOOGLE_PROVIDER);
  expect(fromStep.kind).toBe('google-cloud');
  expect(asked).toEqual([]);
  // A reattach or retention pass knows only the provider ID: runner-api describes it.
  const platforms2 = providerPlatforms(request, { googleToken: async () => GOOGLE_TOKEN });
  expect((await platforms2({ id: 'prov_g' })).kind).toBe('google-cloud');
  expect(asked).toEqual([{ process: 'api', route: '/internal/anthropic/providers/prov_g', method: 'GET' }]);
});

// --- The Task 7 session flow on both platforms --------------------------------

const SEARCH: FakeTurn = { customToolUse: { name: 'search_memory', input: { q: 'logs' } } };
const SUBMIT: FakeTurn = { customToolUse: { name: 'submit_result', input: {
  outputs: { status: 'ok' }, summary: 'Logs are clean.', evidence: [{ claim: 'memory checked', tool_call_ids: ['call 1'] }],
  unverified: [], checklist: ['Checked logs'],
} } };
const BLOCKED: FakeTurn = { customToolUse: { name: 'report_blocked', input: { kind: 'missing_access',
  reason: 'No GitHub token.', details: 'Connect a GitHub credential.' } } };

async function runOn(kind: MaPlatform['kind'], turns: FakeTurn[], view: AnthropicStep, resolver?: SessionDeps['platform']) {
  const fake = kind === 'google-cloud'
    ? new FakeManagedAgents({ platform: 'google-cloud', project: PROJECT, workspace: WORKSPACE })
    : new FakeManagedAgents();
  const origin = await fake.start();
  stops.push(() => fake.stop());
  fake.script('*', turns);
  const gateway = new FakeMcpGateway('released-credential-value');
  const mcpUrl = await gateway.start();
  stops.push(() => gateway.stop());
  const api = new FakeAnthropicApi();
  view.step.limits = { ...view.step.limits, max_cost_usd: 1 };
  if (kind === 'google-cloud') view.provider = { ...GOOGLE_PROVIDER };
  api.steps.set('sr_1/cl_1', view);
  const core = new FakeCoreApi();
  const settled: { cents: number; usage: SessionUsage }[] = [];
  const ledger = {
    async reserve() { return 'res_1'; },
    async settle(_id: string, cents: number, usage: SessionUsage) { settled.push({ cents, usage }); },
  };
  const transcript = transcriptWriter(async () => {}, await loadRedaction(), async (value) => value);
  const lease = new AbortController();
  const ctx: ExecutionContext = {
    stepRunId: 'sr_1', claim: { id: 'cl_1', generation: 1 }, signal: lease.signal, capability: () => 'cap.fixture',
    registerSandbox() {}, sandboxStarted() {},
  };
  const platform = resolver ?? (kind === 'google-cloud' ? google(`${origin}${PREFIX}`) : claudeApiPlatform({ apiKey: API_KEY, baseURL: origin }));
  const deps: SessionDeps = {
    platform, api, core: core.client(), gateway: { mcpUrl, token: 'g'.repeat(32) }, transcript, ledger,
    owner: 'coordinator-0:8080', now: () => 1_764_000_000_000, install: { orgId: 'org_1', installId: 'ri_1' },
    interruptWaitMs: 2_000,
  };
  const outcome = await runSession(deps, ctx);
  return { fake, api, core, outcome, settled };
}

/** Each request as the platform-neutral Claude API sees it: method, API path and body. */
function traffic(requests: RecordedRequest[]) {
  return requests.map((request) => ({
    method: request.method, path: request.path.startsWith(PREFIX) ? request.path.slice(PREFIX.length) : request.path,
    // Each untrusted-data fence has a fresh random marker.
    body: JSON.parse(JSON.stringify(request.body).replace(/\[[0-9a-f]{32}\]/g, '[marker]')) as unknown,
  }));
}

for (const [name, turns, expected] of [
  ['happy path', [{ agentMessage: 'Checking memory first.' }, SEARCH, SUBMIT,
    { usage: { list_cost_cents: 42, input_tokens: 1200, output_tokens: 300 } }, { end: 'end_turn' }],
  { status: 'succeeded', summary: 'Logs are clean.', outputs: { status: 'ok' } }],
  ['custom tool report_blocked', [BLOCKED, { end: 'end_turn' }], { status: 'blocked', summary: 'No GitHub token.' }],
] as const) {
  it(`session_flow_matches_claude_api_flow (${name})`, async () => {
    const claude = await runOn('claude-api', [...turns], makeStep());
    const gcp = await runOn('google-cloud', [...turns], makeStep());
    expect(claude.outcome).toMatchObject(expected);
    expect(gcp.outcome).toEqual(claude.outcome);
    expect(gcp.settled).toEqual(claude.settled);
    expect(gcp.core.logs).toEqual(claude.core.logs);
    expect(gcp.api.sessions.get('sr_1')).toEqual({ ...claude.api.sessions.get('sr_1'), provider_id: 'prov_g' });
    // The Claude API flow first confirms its key's workspace (a free models call); on Google Cloud the workspace is
    // in every request's URL, so there's nothing to confirm. Otherwise the traffic is the same.
    const [check, ...rest] = traffic(claude.fake.requests);
    expect(check).toEqual({ method: 'GET', path: '/v1/models?limit=1', body: {} });
    expect(traffic(gcp.fake.requests)).toEqual(rest);
    expect(gcp.fake.requests.every((request) => request.path.startsWith(`${PREFIX}/v1/`) && request.key === undefined))
      .toBe(true);
  });
}

it('self_hosted_on_google_cloud_needs_no_environment_key', async () => {
  const view = makeStep({ sandbox: 'self_hosted' });
  const { fake, api, outcome } = await runOn('google-cloud', [SEARCH, SUBMIT, { end: 'end_turn' }], view);
  expect(outcome).toMatchObject({ status: 'succeeded' });
  const [environment] = [...fake.environments.values()];
  expect(environment?.config).toEqual({ type: 'self_hosted' });
  // No creation claim, no key requirement, no "paste a key" audit: the queue is served with Google credentials.
  expect(api.calls.some((call) => call.startsWith('claimEnvironment'))).toBe(false);
  expect([...api.environments.values()]).toEqual([expect.not.objectContaining({ requires_environment_key: true })]);
  expect(api.audits.map((entry) => entry.action)).not.toContain('anthropic.environment_key_required');
});

it('custom_header_settings_cannot_add_a_key_or_workspace_header', async () => {
  const { fake, baseURL } = await googleFake();
  const saved = { ...process.env };
  process.env['ANTHROPIC_CUSTOM_HEADERS'] = `x-api-key: ${API_KEY}\nanthropic-workspace-id: wrkspc_other\nx-fixture: kept`;
  try {
    const client = google(baseURL).client();
    await client.beta.agents.create({ name: 'a', model: 'claude-haiku-5-5' });
    // A clone (as the sandbox worker makes) keeps the guard.
    await client.withOptions({ logLevel: 'off', baseURL: client.baseURL }).beta.agents.list();
  } finally {
    process.env = saved;
  }
  expect(fake.requests).toHaveLength(2);
  for (const request of fake.requests) {
    expect(request.headers['x-api-key']).toBeUndefined();
    expect(request.headers['anthropic-workspace-id']).toBeUndefined();
    expect(request.key).toBe('google');
    expect(request.headers['x-fixture']).toBe('kept');
  }
});

it('a_step_on_a_provider_of_the_other_platform_fails_with_platform_mismatch', async () => {
  const request = (async () => { throw new Error('no key or description is read'); }) as InternalRequest;
  const resolver = providerPlatforms(request, { googleToken: async () => GOOGLE_TOKEN, policy: { platform: 'claude-api' } });
  const { fake, api, outcome, settled } = await runOn('google-cloud', [SEARCH, SUBMIT, { end: 'end_turn' }], makeStep(), resolver);
  expect(outcome).toMatchObject({ status: 'failed', summary: 'anthropic.platform_mismatch' });
  // Refused before anything reached Anthropic or the ledger.
  expect(fake.requests).toEqual([]);
  expect(settled).toEqual([]);
  expect(api.sessions.size).toBe(0);
});
