// Anthropic vault storage in a session (design §6.6) and the owner's rule
// that the default Anthropic workspace is never used: the session attaches
// the runbook's vaults and is narrowed to the step's vault MCP servers before
// its first message; MCP calls through Anthropic's proxy are recorded and
// numbered for [call N] evidence; `always_ask` calls are confirmed by
// Runbook's rules, exactly once, by the session's owner; a self-hosted step
// that needs an environment-variable vault credential fails before any
// session; and no session starts for a provider whose workspace isn't a
// named, verified, non-default one.
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import type { ExecutionContext } from '@runbook/runner-shared/agent/claim';
import { transcriptWriter } from '@runbook/runner-shared/agent/transcript';
import type { TranscriptRole } from '@runbook/runner-shared/contracts/internal';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { createCoordinator } from '@runbook/runner-anthropic/main';
import { FakeManagedAgents, type FakeSession, type FakeTurn } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { FakeAnthropicApi } from '@runbook/runner-anthropic/test-utils/fake-api';
import { FakeCoreApi } from '@runbook/runner-anthropic/test-utils/core';
import { API_KEY, coordinatorHarness, waitFor } from '@runbook/runner-anthropic/test-utils/coordinator';
import { makeStep, type StepOptions } from '@runbook/runner-anthropic/test-utils/steps';
import { claudeApiPlatform } from '@runbook/runner-anthropic/platform';
import { runSession, type SessionDeps, type SessionUsage } from '@runbook/runner-anthropic/session';
import { customToolDefs, finishAgentTools, toolConfirmation } from '@runbook/runner-anthropic/tools';
import { maAgentConfig } from '@runbook/runner-anthropic/sync';
import type { AnthropicSessionRow, AnthropicVaultMcpServer } from '@runbook/runner-anthropic/types';
import { anthropicApi } from '@runbook/runner-anthropic/runner-api';
import { workerClients } from '@runbook/runner-shared/agent/clients';
import type { Config } from '@runbook/runner-shared/config';

const CAPABILITY = 'cap.fixture.capability-token-0001';
const SECRET = 'released-credential-value-7f3a9c';
const NOW = 1_764_000_000_000;

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const LINEAR: AnthropicVaultMcpServer = { name: 'linear', url: 'https://mcp.linear.app/mcp', write_allowed: true,
  tools: [{ name: 'search', permission: 'always_allow' }, { name: 'create_issue', permission: 'always_ask' }] };
const NOTION: AnthropicVaultMcpServer = { name: 'notion', url: 'https://mcp.notion.com/mcp', write_allowed: true,
  tools: [{ name: 'search', permission: 'always_allow' }] };

const SUBMIT = (calls: string[]): FakeTurn => ({ customToolUse: { name: 'submit_result', input: {
  outputs: { status: 'ok' }, summary: 'Done.', evidence: [{ claim: 'looked it up', tool_call_ids: calls }],
  unverified: [], checklist: [],
} } });
const MCP = (server: string, name: string, extra: { result?: string; isError?: boolean } = {}): FakeTurn =>
  ({ mcpToolUse: { server, name, input: { q: 'outage' }, ...extra } });

async function setup(turns: FakeTurn[], opts: StepOptions = {}, configure?: (fake: FakeManagedAgents) => void) {
  const fake = new FakeManagedAgents();
  const baseURL = await fake.start();
  stops.push(() => fake.stop());
  configure?.(fake);
  fake.script('*', turns);
  const api = new FakeAnthropicApi();
  const view = makeStep({ vaultIds: ['vlt_default', 'vlt_console'], mcpVaultServers: [LINEAR], ...opts });
  api.steps.set('sr_1/cl_1', view);
  const core = new FakeCoreApi();
  const ledger = {
    reserved: [] as number[],
    settled: [] as { id: string; cents: number; usage: SessionUsage }[],
    async reserve(cents: number) { this.reserved.push(cents); return 'res_1'; },
    async settle(id: string, cents: number, usage: SessionUsage) { this.settled.push({ id, cents, usage }); },
  };
  const appended: { role: TranscriptRole; value: unknown }[] = [];
  const transcript = transcriptWriter(async (role, value) => { appended.push({ role, value }); }, await loadRedaction(),
    async (value) => JSON.parse(JSON.stringify(value).replaceAll(SECRET, '[REDACTED:released]')) as unknown);
  const ctx: ExecutionContext = {
    stepRunId: 'sr_1', claim: { id: 'cl_1', generation: 1 }, signal: new AbortController().signal, capability: () => CAPABILITY,
    registerSandbox() {}, sandboxStarted() {},
  };
  const deps: SessionDeps = {
    platform: claudeApiPlatform({ apiKey: API_KEY, baseURL }), api, core: core.client(),
    gateway: { mcpUrl: 'http://gateway.invalid', token: 'fake-gateway-process-token-0001' }, transcript, ledger,
    owner: 'coordinator-0:8080', now: () => NOW, install: { orgId: 'org_1', installId: 'ri_1' }, interruptWaitMs: 2_000,
  };
  return { fake, baseURL, api, core, ledger, appended, ctx, deps, view };
}

const posted = (fake: FakeManagedAgents) => fake.requests.filter((r) => r.method === 'POST' && /\/events$/.test(r.path))
  .flatMap((r) => (r.body as { events: { type: string; [key: string]: unknown }[] }).events);
const confirmations = (fake: FakeManagedAgents) => posted(fake).filter((event) => event.type === 'user.tool_confirmation');
const sessionCreates = (fake: FakeManagedAgents) => fake.requests.filter((r) => r.method === 'POST' && r.path === '/v1/sessions');
const toolResults = (fake: FakeManagedAgents) => posted(fake).filter((event) => event.type === 'user.custom_tool_result') as
  unknown as { content: { text: string }[]; is_error?: boolean }[];
const only = (fake: FakeManagedAgents) => [...fake.sessions.values()][0]!;
const ofType = (session: FakeSession, type: string) => session.events.filter((event) => event.type === type);

it('session_attaches_vault_ids', async () => {
  const { fake, ctx, deps, view } = await setup([MCP('linear', 'search'), SUBMIT(['call 1']), { end: 'end_turn' }]);
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'succeeded' });
  const create = sessionCreates(fake)[0]!.body as { vault_ids?: string[]; agent: Record<string, unknown> };
  // The runbook's vaults, exactly, at create (vault_ids can't be changed later).
  expect(create.vault_ids).toEqual(['vlt_default', 'vlt_console']);
  // Before the first message the session is narrowed to this step's vault MCP servers: `always_allow` tools run
  // at Anthropic without asking us, so the session's own tool list is the step's, whatever the agent declares.
  const agent = maAgentConfig(view, customToolDefs([...finishAgentTools()]));
  expect(create.agent).toMatchObject({ type: 'agent_with_overrides', mcp_servers: [{ type: 'url', name: 'linear',
    url: 'https://mcp.linear.app/mcp' }] });
  const tools = create.agent['tools'] as { type: string; mcp_server_name?: string }[];
  expect(tools.filter((tool) => tool.type === 'mcp_toolset')).toEqual(
    agent.tools!.filter((tool) => tool.type === 'mcp_toolset'));
  expect(tools.filter((tool) => tool.type === 'agent_toolset_20260401')).toHaveLength(1);
  expect(tools.some((tool) => tool.type === 'custom')).toBe(true);
  // The step's tools are what ran: the session's own list, not the agent's.
  expect(fake.sessionTools(only(fake)).mcp_servers).toEqual([{ type: 'url', name: 'linear', url: 'https://mcp.linear.app/mcp' }]);

  // A step whose grant allows no vault server, though its agent declares one: every session is narrowed, so this
  // one gets `mcp_servers: []` and no toolset (the agent's ceiling never reaches a session whose grant excludes it).
  const narrowed = await setup([MCP('notion', 'search'), { end: 'end_turn' }, { end: 'end_turn' }],
    { mcpVaultServers: [], agentVaultServers: [{ name: 'notion', url: NOTION.url, tools: NOTION.tools }] });
  await runSession(narrowed.deps, narrowed.ctx);
  const declaring = [...narrowed.fake.agents.values()][0]!;
  expect(declaring.mcp_servers).toEqual([{ type: 'url', name: 'notion', url: NOTION.url }]);
  const second = sessionCreates(narrowed.fake)[0]!.body as { agent: Record<string, unknown>; vault_ids?: string[] };
  expect(second.agent).toMatchObject({ type: 'agent_with_overrides', mcp_servers: [] });
  expect((second.agent['tools'] as { type: string }[]).some((tool) => tool.type === 'mcp_toolset')).toBe(false);
  expect(narrowed.fake.sessionTools(only(narrowed.fake)).mcp_servers).toEqual([]);
  expect(second.vault_ids).toEqual(['vlt_default', 'vlt_console']);
  // Anthropic refused the call (not enabled in this session): it never ran.
  const use = ofType(only(narrowed.fake), 'agent.mcp_tool_use')[0]!;
  expect(use['evaluated_permission']).toBe('deny');
});

it('mcp_tool_use_is_recorded_and_cited', async () => {
  const { fake, appended, ctx, deps } = await setup([
    MCP('linear', 'search', { result: `found INC-7 token=${SECRET}` }),
    MCP('linear', 'search', { result: 'upstream failed', isError: true }),
    // An MCP call that failed is not evidence; the one that succeeded is.
    SUBMIT(['call 2']), SUBMIT(['call 1']), { end: 'end_turn' },
  ]);
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'succeeded', summary: 'Done.' });
  const results = toolResults(fake);
  expect(results[0]!.is_error).toBe(true);
  expect(results[0]!.content[0]!.text).toContain('invalid_result');
  expect(results[1]!.is_error).toBe(false);

  // Both calls and both results are in the transcript, numbered like any other call, and redacted.
  const session = only(fake);
  const [first, second] = ofType(session, 'agent.mcp_tool_use');
  const recorded = appended.map(({ value }) => value as Record<string, unknown>);
  expect(recorded.find((value) => value?.['id'] === first!.id)).toMatchObject({ type: 'agent.mcp_tool_use',
    mcp_server_name: 'linear', name: 'search', reference: 'call 1' });
  expect(recorded.find((value) => value?.['id'] === second!.id)).toMatchObject({ reference: 'call 2' });
  const firstResult = recorded.find((value) => value?.['mcp_tool_use_id'] === first!.id);
  expect(firstResult).toMatchObject({ type: 'agent.mcp_tool_result' });
  expect(JSON.stringify(appended)).not.toContain(SECRET);
  expect(JSON.stringify(appended)).toContain('found INC-7');
  // Nothing was confirmed: both calls were always_allow.
  expect(confirmations(fake)).toEqual([]);
});

it('ask_is_allowed_when_writes_permitted', async () => {
  const { fake, appended, ctx, deps } = await setup([
    MCP('linear', 'create_issue', { result: 'created INC-8' }), SUBMIT(['call 1']), { end: 'end_turn' },
  ]);
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'succeeded' });
  const use = ofType(only(fake), 'agent.mcp_tool_use')[0]!;
  expect(use['evaluated_permission']).toBe('ask');
  expect(confirmations(fake)).toEqual([{ type: 'user.tool_confirmation', tool_use_id: use.id, result: 'allow' }]);
  expect(ofType(only(fake), 'agent.mcp_tool_result')[0]).toMatchObject({ is_error: false });
  // The decision is in the transcript.
  expect(appended.some(({ value }) => (value as Record<string, unknown> | null)?.['confirmation'] === 'allow')).toBe(true);
});

it('ask_is_denied_on_read_only_step', async () => {
  const readOnly = { ...LINEAR, write_allowed: false };
  const { fake, ctx, deps } = await setup([
    MCP('linear', 'create_issue'), { customToolUse: { name: 'report_blocked', input: { kind: 'missing_access',
      reason: 'No write access to Linear.', details: 'Ask for a step that may write to Linear.' } } }, { end: 'end_turn' },
  ], { mcpVaultServers: [readOnly] });
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'blocked' });
  const use = ofType(only(fake), 'agent.mcp_tool_use')[0]!;
  expect(confirmations(fake)).toEqual([{ type: 'user.tool_confirmation', tool_use_id: use.id, result: 'deny',
    deny_message: "This step doesn't allow writes through linear." }]);
  // The model sees the reason as the call's error result; the call isn't evidence.
  expect(ofType(only(fake), 'agent.mcp_tool_result')[0]).toMatchObject({ is_error: true, content: [{ type: 'text',
    text: "Permission to use mcp__linear__create_issue has been rejected. Rejection message: This step doesn't allow writes through linear." }] });

  // The rules: allow only a tool this step lists, on a server whose writes it permits; deny everything else.
  const view = makeStep({ mcpVaultServers: [LINEAR, { ...NOTION, write_allowed: false }] });
  const ask = (event: { type: string; name: string; mcp_server_name?: string }) =>
    toolConfirmation(view, { id: 'sevt_1', evaluated_permission: 'ask', ...event });
  expect(ask({ type: 'agent.mcp_tool_use', mcp_server_name: 'linear', name: 'create_issue' })).toEqual({ result: 'allow' });
  expect(ask({ type: 'agent.mcp_tool_use', mcp_server_name: 'linear', name: 'delete_issue' }))
    .toEqual({ result: 'deny', deny_message: "This step doesn't allow delete_issue through linear." });
  expect(ask({ type: 'agent.mcp_tool_use', mcp_server_name: 'notion', name: 'search' }))
    .toEqual({ result: 'deny', deny_message: "This step doesn't allow writes through notion." });
  expect(ask({ type: 'agent.mcp_tool_use', mcp_server_name: 'github', name: 'search' }))
    .toEqual({ result: 'deny', deny_message: "This step doesn't allow writes through github." });
  // A built-in tool never asks under Runbook's config (always_allow); if one does, it's denied.
  expect(ask({ type: 'agent.tool_use', name: 'bash' })).toEqual({ result: 'deny',
    deny_message: "This step doesn't allow bash here." });
  // Calls that don't ask need no answer.
  expect(toolConfirmation(view, { type: 'agent.mcp_tool_use', id: 'sevt_2', mcp_server_name: 'linear', name: 'search',
    evaluated_permission: 'allow' })).toBeUndefined();
});

it('confirmation_not_repeated_after_reconnect_or_reattach', async () => {
  // Reconnect: the event stream drops right after the session asks; the reconnect lists the same events again.
  const { fake, ctx, deps } = await setup([MCP('linear', 'create_issue'), SUBMIT(['call 1']), { end: 'end_turn' }],
    {}, (configured) => configured.dropStreamAfter(4));
  expect(await runSession(deps, ctx)).toMatchObject({ status: 'succeeded' });
  expect(confirmations(fake)).toHaveLength(1);
  expect(ofType(only(fake), 'user.tool_confirmation')).toHaveLength(1);

  // Reattach: another replica took over a session the old owner had asked about twice; it had answered the first
  // confirmation before it went silent. The new owner answers only the second, once.
  const h = await coordinatorHarness({ owner: 'replica-b:8095',
    view: makeStep({ vaultIds: ['vlt_default'], mcpVaultServers: [LINEAR] }),
    turns: [MCP('linear', 'create_issue', { result: 'created INC-1' }), MCP('linear', 'create_issue', { result: 'created INC-2' }),
      SUBMIT(['call 1', 'call 2']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  h.api.now = () => NOW;
  const client = new Anthropic({ apiKey: API_KEY, baseURL: h.baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ ...maAgentConfig(h.view, customToolDefs([...finishAgentTools()])) });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const created = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id, metadata: { runbook_step_run_id: 'sr_1' }, vault_ids: ['vlt_default'],
    budget: { type: 'limit', max_list_cost: { amount: '100', currency: 'USD' } },
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'File the incident.' }] }] });
  const session = h.fake.sessions.get(created.id)!;
  const recordedThrough = session.events.find((event) => event.type === 'session.status_running')!.id!;
  // The old owner allowed the first call, then crashed before recording it.
  await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.tool_confirmation',
    tool_use_id: session.pending[0]!, result: 'allow' }] });
  const [firstAsk, secondAsk] = ofType(session, 'agent.mcp_tool_use');
  expect(session.pending).toEqual([secondAsk!.id]);
  const row: AnthropicSessionRow = {
    step_run_id: 'sr_1', claim_id: 'cl_sr_1', generation: 1, session_id: session.id, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-a:8095', status: 'running',
    last_event_id: recordedThrough, budget_cents: 100, list_cost_cents: null, sandbox_id: null, reservation_id: 'res_old',
    created_at_ms: NOW - 120_000, ended_at_ms: null,
  };
  h.api.sessions.set('sr_1', row);
  h.api.ownerSeen.set('sr_1', NOW - 120_000);
  h.api.slots.set('sr_1', 'slot_1');
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.reports.length === 1, 'the report');
  // Both calls succeeded and count as evidence: the rebuilt numbering kept [call 1] and [call 2].
  expect(h.clients.reports[0]!.outcome).toMatchObject({ status: 'succeeded' });
  const answered = ofType(session, 'user.tool_confirmation').map((event) => event['tool_use_id']);
  expect(answered).toEqual([firstAsk!.id, secondAsk!.id]);
});

it('pending_ask_in_a_reattached_history_is_answered_when_the_session_pauses', async () => {
  // The old owner went silent just after the session asked, before the pause reached the event list: the new
  // owner's history ends on the call. It answers when the pause arrives, once.
  const h = await coordinatorHarness({ owner: 'replica-b:8095', view: makeStep({ vaultIds: ['vlt_default'], mcpVaultServers: [LINEAR] }),
    turns: [MCP('linear', 'create_issue'), SUBMIT(['call 1']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  h.api.now = () => NOW;
  h.fake.askIdleDelayMs = 400;
  const client = new Anthropic({ apiKey: API_KEY, baseURL: h.baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ ...maAgentConfig(h.view, customToolDefs([...finishAgentTools()])) });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const created = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id, metadata: { runbook_step_run_id: 'sr_1' }, vault_ids: ['vlt_default'],
    budget: { type: 'limit', max_list_cost: { amount: '100', currency: 'USD' } },
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'File the incident.' }] }] });
  const session = h.fake.sessions.get(created.id)!;
  expect(session.events.at(-1)!.type).toBe('agent.mcp_tool_use');
  h.api.sessions.set('sr_1', {
    step_run_id: 'sr_1', claim_id: 'cl_sr_1', generation: 1, session_id: session.id, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-a:8095', status: 'running',
    last_event_id: session.events.find((event) => event.type === 'session.status_running')!.id!, budget_cents: 100,
    list_cost_cents: null, sandbox_id: null, reservation_id: 'res_old', created_at_ms: NOW - 120_000, ended_at_ms: null,
  });
  h.api.ownerSeen.set('sr_1', NOW - 120_000);
  h.api.slots.set('sr_1', 'slot_1');
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.reports.length === 1, 'the report');
  expect(h.clients.reports[0]!.outcome).toMatchObject({ status: 'succeeded' });
  expect(ofType(session, 'user.tool_confirmation')).toHaveLength(1);
});

it('claim_refusal_for_the_runbook_vaults_names_them', async () => {
  // runner-api refuses the step view when the runbook's vaults don't resolve or clash: the step's summary keeps the
  // refusal's message (which vaults), read through the worker's real request client, not just its code.
  const refusals = [
    ['anthropic.vault_unknown', 'the runbook selects Anthropic vaults this project doesn\'t have: marketing, old'],
    ['anthropic.vault_key_clash',
      'Vaults \'default\' and \'notion\' both hold a credential for \'https://mcp.notion.com/mcp\'; a runbook can select only one of them.'],
  ] as const;
  for (const [code, message] of refusals) {
    const { fake, ledger, ctx, deps, api } = await setup([{ end: 'end_turn' }]);
    const fetcher = (async () => Response.json({ error: { code, message } }, { status: 409 })) as unknown as typeof fetch;
    const config = { coreUrl: 'https://core.invalid', coreToken: 'core-token', runnerId: 'rn_anthropic',
      urls: { api: 'http://api.invalid' }, outboundTokens: { api: 'api-token' } } as unknown as Config;
    api.step = anthropicApi(workerClients(config, fetcher).request).step;
    const outcome = await runSession(deps, ctx);
    expect(outcome).toMatchObject({ status: 'failed', summary: `${code}: ${message}` });
    expect(sessionCreates(fake)).toEqual([]);
    expect(ledger.reserved).toEqual([]);
  }
});

it('self_hosted_with_env_vault_credential_fails_clearly', async () => {
  const { fake, ledger, ctx, deps } = await setup([{ end: 'end_turn' }], {
    sandbox: 'self_hosted', vaultEnvCredentials: ['cred_env'],
    mapping: { ma_environment_id: 'env_queue', environment_key_bound: true },
  });
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'failed' });
  expect(outcome.summary).toContain('anthropic.vault_env_unsupported_self_hosted');
  expect(outcome.summary).toMatch(/self-hosted/);
  // Nothing was started or reserved.
  expect(sessionCreates(fake)).toEqual([]);
  expect(ledger.reserved).toEqual([]);

  // The same credential in a cloud step is fine.
  const cloud = await setup([SUBMIT([]), { end: 'end_turn' }], { vaultEnvCredentials: ['cred_env'] });
  await runSession(cloud.deps, cloud.ctx);
  expect(sessionCreates(cloud.fake)).toHaveLength(1);
});

it('cloud_sandbox_with_aws_keys_fails_clearly', async () => {
  const { fake, ledger, ctx, deps } = await setup([{ end: 'end_turn' }], { unsignedAwsCredentials: ['cred_aws'] });
  const outcome = await runSession(deps, ctx);
  expect(outcome).toMatchObject({ status: 'failed' });
  expect(outcome.summary).toMatch(/^anthropic\.aws_keys_unsupported_cloud: .*self-hosted/);
  expect(sessionCreates(fake)).toEqual([]);
  expect(ledger.reserved).toEqual([]);
});

const refusedBeforeSession = async (opts: StepOptions, configure?: (fake: FakeManagedAgents) => void) => {
  const { fake, ledger, ctx, deps } = await setup([SUBMIT([]), { end: 'end_turn' }], { mcpVaultServers: [], ...opts }, configure);
  const outcome = await runSession(deps, ctx);
  expect(sessionCreates(fake)).toEqual([]);
  expect(fake.requests.some((r) => r.path.startsWith('/v1/agents'))).toBe(false);
  expect(ledger.reserved).toEqual([]);
  return outcome;
};

it('coordinator_refuses_unverified_workspace', async () => {
  // A Claude API provider that names no workspace (a row saved before the rule) or the default one.
  expect(await refusedBeforeSession({ workspaceId: null })).toMatchObject({ status: 'failed',
    summary: expect.stringMatching(/^provider\.anthropic_default_workspace: .*wrkspc_.*default workspace is never used/) });
  expect(await refusedBeforeSession({ workspaceId: 'default' })).toMatchObject({ status: 'failed',
    summary: expect.stringMatching(/^provider\.anthropic_default_workspace: .*wrkspc_.*default workspace is never used/) });
  // An endpoint that doesn't say which workspace the key acts in: unverifiable, so refused.
  expect(await refusedBeforeSession({}, (fake) => { fake.workspaceHeader = false; })).toMatchObject({ status: 'failed',
    summary: expect.stringMatching(/^provider\.anthropic_workspace_unverified: .*anthropic-workspace-id/) });

  // A Google Cloud provider's workspace is in its URL; it too must be named and not the default.
  const google = makeStep();
  google.provider = { id: 'prov_g', type: 'anthropic-google-cloud', project_id: 'example-prod', workspace_id: 'default' };
  const { fake, ctx, deps, api } = await setup([], {});
  api.steps.set('sr_1/cl_1', google);
  expect(await runSession(deps, ctx)).toMatchObject({ status: 'failed',
    summary: expect.stringMatching(/^provider\.anthropic_default_workspace: /) });
  expect(sessionCreates(fake)).toEqual([]);

  // A verified workspace starts the session, and every Managed Agents call names it, so the API itself refuses
  // the key should it ever act elsewhere.
  const ok = await setup([{ customToolUse: { name: 'search_memory', input: { q: 'logs' } } }, SUBMIT(['call 1']),
    { end: 'end_turn' }], { mcpVaultServers: [] });
  expect(await runSession(ok.deps, ok.ctx)).toMatchObject({ status: 'succeeded' });
  const check = ok.fake.requests.find((r) => r.path.startsWith('/v1/models'))!;
  expect(check.method).toBe('GET');
  expect(ok.fake.requests.indexOf(check)).toBeLessThan(ok.fake.requests.indexOf(sessionCreates(ok.fake)[0]!));
});

it('key_from_other_workspace_refused', async () => {
  // The provider names wrkspc_test, but its key belongs to another workspace (the live API names the key's
  // workspace in every response's anthropic-workspace-id header).
  const mismatch = expect.stringMatching(/^provider\.anthropic_workspace_mismatch: .*key from that workspace/);
  const outcome = await refusedBeforeSession({}, (fake) => fake.keyWorkspaces.set(API_KEY, 'wrkspc_other'));
  expect(outcome).toMatchObject({ status: 'failed', summary: mismatch });
  // Any other refusal of the check (4xx other than 401 and 429) is the same answer: the key can't act there.
  for (const status of [400, 403, 404, 422]) {
    expect(await refusedBeforeSession({}, (fake) => fake.failNext(/^\/v1\/models$/, status)), String(status))
      .toMatchObject({ status: 'failed', summary: mismatch });
  }
  // A refused key (401) is not a workspace answer.
  expect(await refusedBeforeSession({}, (fake) => fake.failNext(/^\/v1\/models$/, 401)))
    .toMatchObject({ status: 'failed', summary: 'anthropic_error:401' });
});

it('vault_selection_refused_at_claim_fails_before_session', async () => {
  // runner-api refuses the step view when the runbook's selected vaults no longer resolve or hold a key twice.
  for (const code of ['anthropic.vault_unknown', 'anthropic.vault_key_clash']) {
    const { fake, api, ledger, ctx, deps } = await setup([SUBMIT([]), { end: 'end_turn' }]);
    api.step = async () => { throw Object.assign(new Error('refused'), { status: 409, code }); };
    expect(await runSession(deps, ctx)).toMatchObject({ status: 'failed', summary: code });
    expect(ledger.reserved).toEqual([]);
    expect(fake.requests).toEqual([]);
  }
});
