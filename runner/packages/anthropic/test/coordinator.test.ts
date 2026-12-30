// The coordinator process (design §5.1, §6.1, §6.3): the shared claim loop
// over admission, one Managed Agents session per claimed step, runner state
// for the install heartbeat, a sandbox per self-hosted session, and the exec
// route the sandbox worker runs built-in tools through.
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import type { ExecutionContext, Outcome } from '@runbook/runner-shared/agent/claim';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { createCoordinator } from '@runbook/runner-anthropic/main';
import { makeStep } from '@runbook/runner-anthropic/test-utils/steps';
import type { FakeTurn } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { claimedDecision, hang } from '@runbook/runner-anthropic/test-utils/core';
import {
  API_KEY, API_TOKEN, capabilityFor, claimsOf, coordinatorHarness, serve, waitFor,
} from '@runbook/runner-anthropic/test-utils/coordinator';

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

const succeeded: Outcome = { status: 'succeeded', summary: 'done', outputs: {}, evidence: [], logs: [] };
const SUBMIT = (evidence: string[]): FakeTurn => ({ customToolUse: { name: 'submit_result', input: {
  outputs: { status: 'ok' }, summary: 'Logs are clean.', evidence: [{ claim: 'checked', tool_call_ids: evidence }],
  unverified: [], checklist: ['Checked logs'],
} } });

it('claims_ready_steps_up_to_capacity', async () => {
  const gate = deferred();
  let active = 0;
  let peak = 0;
  const seen: string[] = [];
  const h = await coordinatorHarness({ capacity: 2, runSession: async (_deps, ctx: ExecutionContext) => {
    seen.push(ctx.stepRunId);
    peak = Math.max(peak, ++active);
    await gate.promise;
    active--;
    return succeeded;
  } });
  stops.push(() => h.fake.stop());
  h.clients.queue.push(...['sr_a', 'sr_b', 'sr_c'].map((step) => ({ step_run_id: step, slot_id: `slot_${step}` })));
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => seen.length === 2, 'two sessions');
  // Admission was asked for the free capacity only, and the third step waits.
  expect(h.clients.admitted[0]).toBe(2);
  expect(coordinator.running()).toBe(2);
  expect(h.clients.claimed).toEqual(['sr_a', 'sr_b']);
  gate.resolve();
  await waitFor(() => h.clients.reports.length === 3, 'three reports');
  expect(peak).toBe(2);
  expect(h.clients.reports.map(({ step, outcome }) => [step, outcome.status]))
    .toEqual([['sr_a', 'succeeded'], ['sr_b', 'succeeded'], ['sr_c', 'succeeded']]);
  // Each slot is released with its outcome; no claim was abandoned.
  expect(h.clients.released.map(({ slot, outcome }) => [slot, outcome?.status]).sort())
    .toEqual([['slot_sr_a', 'succeeded'], ['slot_sr_b', 'succeeded'], ['slot_sr_c', 'succeeded']]);
  expect(h.clients.abandoned).toEqual([]);
});

it('reports_runner_state_to_api', async () => {
  const gate = deferred();
  const h = await coordinatorHarness({ capacity: 3, runSession: async () => { await gate.promise; return succeeded; } });
  stops.push(() => h.fake.stop());
  h.deps.stateIntervalMs = 20;
  h.clients.queue.push({ step_run_id: 'sr_a', slot_id: 'slot_a' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => h.api.states.some(({ state }) => state.running === 1), 'a busy state');
  expect(h.api.states.at(-1)).toEqual({ runnerId: 'rn_anthropic', state: { status: 'ready', running: 1, capacity: 3, decision_contract: 1 } });
  gate.resolve();
  await waitFor(() => h.api.states.at(-1)?.state.running === 0, 'an idle state');
  await coordinator.close();
  // Shutting down reports the runner offline at once.
  expect(h.api.states.at(-1)).toEqual({ runnerId: 'rn_anthropic', state: { status: 'offline', running: 0, capacity: 3, decision_contract: 1 } });
});

it('self_hosted_session_creates_and_destroys_sandbox', async () => {
  const h = await coordinatorHarness({
    view: makeStep({ sandbox: 'self_hosted', image: 'registry.example/ops:1', setup: 'apt-get install -y jq' }),
    turns: [{ builtinToolUse: { name: 'bash', input: { command: 'ls' } } }, SUBMIT(['call 1']), { end: 'end_turn' }],
  });
  stops.push(() => h.fake.stop());
  h.view.profile_verification = 'profile-revision';
  // The environment names a tag; the API gives the step the digest that tag was pinned to.
  const image = `registry.example/ops@sha256:${'a'.repeat(64)}`;
  h.view.step.environment = { image, has_setup: true };
  h.view.step.credentials = [{ credential_id: 'cr_proxy', delivery: 'proxy' }, { credential_id: 'cr_mcp', delivery: 'mcp' }];
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  const server = await serve(coordinator.routes);
  stops.push(() => server.close());
  coordinator.start();
  stops.push(() => coordinator.close());

  const sandbox = sandboxIdForClaim(claimsOf(capabilityFor('sr_1', { id: 'cl_sr_1', generation: 1 })));
  // The built-in tool call waits for the sandbox worker (which finds the session through its row).
  await waitFor(() => [...h.fake.sessions.values()].some((session) => session.pending.length > 0) &&
    h.api.sessions.has('sr_1'), 'a pending built-in call');
  const session = [...h.fake.sessions.values()][0]!;
  // The sandbox was created for the claim before the session, with the environment's image and the step's size,
  // its setup ran, and the row records it.
  expect(h.clients.calls('sandbox-ctl', '/internal/sandboxes')[0]!.options.body).toEqual({
    capability: capabilityFor('sr_1', { id: 'cl_sr_1', generation: 1 }), size: 'small', image });
  expect(h.clients.calls('sandbox-ctl').map(({ route }) => route).slice(0, 2))
    .toEqual(['/internal/sandboxes', `/internal/sandboxes/${sandbox}/setup`]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ session_id: session.id, sandbox_id: sandbox, status: 'running' });
  // Both credentials were released for a self-hosted session (egress and MCP).
  expect(h.clients.calls('vault', '/internal/release').map(({ options }) => (options.body as { credential_id: string }).credential_id))
    .toEqual(['cr_proxy', 'cr_mcp']);

  // The sandbox worker runs the call through the exec route, which proxies to sandbox-ctl with the claim's capability.
  const exec = await server.post(`/internal/anthropic/exec/${session.id}`,
    { op: 'exec', body: { argv: ['/bin/bash', '-lc', 'ls'], cwd: '/workspace', timeout_s: 30 } });
  expect(exec).toEqual({ status: 200, json: { exit_code: 0, stdout: 'ran in sandbox', stderr: '' } });
  const proxied = h.clients.calls('sandbox-ctl', `/internal/sandboxes/${sandbox}/exec`);
  expect(proxied).toHaveLength(1);
  expect(proxied[0]!.options).toMatchObject({ capability: capabilityFor('sr_1', { id: 'cl_sr_1', generation: 1 }),
    body: { argv: ['/bin/bash', '-lc', 'ls'], cwd: '/workspace', timeout_s: 30 } });
  expect(await server.post(`/internal/anthropic/exec/${session.id}`, { op: 'read', path: '/workspace/notes/a.txt' }))
    .toEqual({ status: 200, json: { content: 'file body' } });
  expect(h.clients.calls('sandbox-ctl', `/internal/sandboxes/${sandbox}/files/`).map(({ route }) => route))
    .toEqual([`/internal/sandboxes/${sandbox}/files/notes/a.txt`]);
  expect(await server.post(`/internal/anthropic/exec/${session.id}`, { op: 'write', path: 'b.txt', content: 'x' }))
    .toMatchObject({ status: 204 });
  // The worker posts the result; the session goes on to submit.
  const client = new Anthropic({ apiKey: API_KEY, baseURL: h.baseURL, maxRetries: 0 });
  await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.tool_result', tool_use_id: session.pending[0]!,
    content: [{ type: 'text', text: 'a.txt' }] }] } as never);

  await waitFor(() => h.clients.reports.length === 1, 'the report');
  expect(h.clients.reports[0]!.outcome).toMatchObject({ status: 'succeeded', summary: 'Logs are clean.' });
  expect(h.api.verifiedModels).toEqual([{ stepRunId: 'sr_1', claimId: 'cl_sr_1',
    capability: capabilityFor('sr_1', { id: 'cl_sr_1', generation: 1 }), profile: h.view.step.profile,
    verification: 'profile-revision' }]);
  // The claim loop renewed nothing it didn't own and destroyed the sandbox at the end.
  await waitFor(() => h.clients.destroyed.length === 1, 'the sandbox teardown');
  expect(h.clients.destroyed).toEqual([sandbox]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ status: 'ended', sandbox_id: sandbox });
  // Once the session ended, the exec route refuses it.
  expect(await server.post(`/internal/anthropic/exec/${session.id}`, { op: 'read', path: 'a.txt' }))
    .toMatchObject({ status: 409, json: { error: { code: 'anthropic.session_ended' } } });
});

it('exec_route_refuses_unknown_session', async () => {
  const h = await coordinatorHarness();
  stops.push(() => h.fake.stop());
  const coordinator = createCoordinator(h.deps);
  const server = await serve(coordinator.routes);
  stops.push(() => server.close());
  const body = { op: 'exec', body: { argv: ['true'], cwd: '/workspace', timeout_s: 5 } };
  expect(await server.post('/internal/anthropic/exec/sesn_unknown', body))
    .toMatchObject({ status: 404, json: { error: { code: 'anthropic.unknown_session' } } });
  // Only the sandbox worker may call it.
  expect((await server.post('/internal/anthropic/exec/sesn_unknown', body, API_TOKEN)).status).toBe(403);
  expect((await server.post('/internal/anthropic/exec/sesn_unknown', body, 'not-a-token')).status).toBe(401);
  // Nothing reached sandbox-ctl.
  expect(h.clients.calls('sandbox-ctl')).toEqual([]);
});

it('a_cloud_session_releases_only_mcp_credentials_and_has_no_sandbox', async () => {
  const h = await coordinatorHarness({ turns: [SUBMIT([]), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  h.view.step.credentials = [{ credential_id: 'cr_proxy', delivery: 'proxy' }, { credential_id: 'cr_mcp', delivery: 'mcp' }];
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => h.clients.reports.length === 1, 'the report');
  // Anthropic's cloud sandbox never reaches our egress proxy: no proxy credential is released for it.
  expect(h.clients.calls('vault', '/internal/release').map(({ options }) => (options.body as { credential_id: string }).credential_id))
    .toEqual(['cr_mcp']);
  expect(h.clients.calls('sandbox-ctl')).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ sandbox_id: null, status: 'ended' });
  // The hold was reserved and settled with the same capability.
  const [reserve] = h.clients.calls('api', '/internal/ledger/reserve');
  const [settle] = h.clients.calls('api', '/internal/ledger/settle');
  expect(reserve!.options.body).toMatchObject({ amount_usd: 1, kind: 'model' });
  expect((settle!.options.body as { capability: string }).capability).toBe((reserve!.options.body as { capability: string }).capability);
  expect(settle!.options.body).toMatchObject({ reservation_id: 'res_1', usage: { input_tokens: 0, output_tokens: 0 } });
});

it('stops_acting_when_another_replica_owns_the_session', async () => {
  const h = await coordinatorHarness({ turns: [{ customToolUse: { name: 'search_memory', input: { q: 'logs' } } },
    SUBMIT(['call 1']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  // While the tool runs, another replica takes the session over.
  h.core.memory = async () => {
    h.api.sessions.get('sr_1')!.owner = 'replica-b:8095';
    return { items: [] };
  };
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => coordinator.running() === 0 && h.core.contextReads('memory') === 1, 'the claim to end');
  const session = [...h.fake.sessions.values()][0]!;
  const sent = session.events.filter((event) => ['user.custom_tool_result', 'user.interrupt'].includes(String(event.type)));
  // No result sent, no interrupt, no settlement, nothing written over the new owner's row.
  expect(sent).toEqual([]);
  expect(h.clients.calls('api', '/internal/ledger/settle')).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-b:8095', status: 'running' });
  // The claim belongs to the new owner now: not reported, abandoned, ended or released here.
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.abandoned).toEqual([]);
  expect(h.clients.ended).toEqual([]);
  expect(h.clients.released).toEqual([]);
});

it('claims_a_decision_item_and_finishes_it_through_the_decision_route', async () => {
  const h = await coordinatorHarness({ turns: [
    { customToolUse: { name: 'search_memory', input: { q: 'logs' } } },
    { customToolUse: { name: 'decide', input: { option: 'ship', comment: 'Checks passed.', evidence: ['[call 1]'] } } },
    { end: 'end_turn' },
  ] });
  stops.push(() => h.fake.stop());
  h.core.step = claimedDecision();
  h.deps.verifier = { verifyCapability: async (token) => ({ ...claimsOf(token), reach: 'read' }) };
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1', kind: 'decision' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => h.clients.released.length === 1, 'the slot release');
  expect(h.clients.claimed).toEqual(['sr_1']);
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.decisions).toMatchObject([{ step: 'sr_1', outcome: { status: 'succeeded',
    decision: { option: 'ship', comment: 'Checks passed.', evidence: ['[call 1]'] } } }]);
  expect(h.clients.calls('vault', '/internal/release')).toEqual([]);
  expect(h.clients.calls('sandbox-ctl')).toEqual([]);
});

it('close_leaves_a_live_session_for_reattach', async () => {
  const h = await coordinatorHarness({ view: makeStep({ sandbox: 'self_hosted' }),
    turns: [{ customToolUse: { name: 'search_memory', input: { q: 'logs' } } }, SUBMIT(['call 1']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  let toolRunning = false;
  h.core.memory = (signal) => { toolRunning = true; return hang(signal); };
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  await waitFor(() => toolRunning, 'the tool call');
  await coordinator.close();
  const session = [...h.fake.sessions.values()][0]!;
  // The session keeps running at Anthropic: no interrupt, no result, no settlement.
  expect(session.events.filter((event) => ['user.interrupt', 'user.custom_tool_result'].includes(String(event.type))))
    .toEqual([]);
  expect(h.clients.calls('api', '/internal/ledger/settle')).toEqual([]);
  // The claim, its releases, its sandbox and its slot stay in place for the replica that takes it over.
  expect(h.clients.ended).toEqual([]);
  expect(h.clients.destroyed).toEqual([]);
  expect(h.clients.released).toEqual([]);
  expect(h.clients.abandoned).toEqual([]);
  expect(h.clients.reports).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ status: 'running', owner: 'replica-a:8095' });
  expect(h.api.sessions.get('sr_1')!.sandbox_id).not.toBeNull();
});


const wake = (coordinator: ReturnType<typeof createCoordinator>) =>
  coordinator.routes.find((route) => route.path === '/internal/wake')!.handle({ caller: 'api', params: {}, body: undefined });

it('a_failed_step_retried_on_the_same_step_run_starts_a_new_session', async () => {
  const h = await coordinatorHarness({ capacity: 1, turns: [{ agentMessage: 'Nothing to do.' }, { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  // The first claim's agent ends without reporting: the step fails.
  await waitFor(() => h.clients.reports.length === 1, 'the first report');
  expect(h.clients.reports[0]!.outcome).toMatchObject({ status: 'failed', summary: 'agent_ended_without_report' });

  // The core retries the step under the same step run ID, with a new claim; this time the agent reports.
  h.fake.script('*', [{ customToolUse: { name: 'search_memory', input: { q: 'logs' } } }, SUBMIT(['call 1']),
    { end: 'end_turn' }]);
  h.api.steps.set('sr_1/cl_sr_1_2', h.view);
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_2' });
  await wake(coordinator);
  await waitFor(() => h.clients.reports.length === 2, 'the retry report');
  // The retry ran its own session to its report: no conflict with the first claim's row.
  expect(h.clients.reports[1]).toMatchObject({ step: 'sr_1', claim: { id: 'cl_sr_1_2' },
    outcome: { status: 'succeeded', summary: 'Logs are clean.' } });
  expect(h.fake.sessions.size).toBe(2);
  // Both rows are kept (retention deletes each session), each closed with its own session.
  const rows = h.api.sessions.ofStep('sr_1');
  expect(rows.map(({ claim_id, status }) => [claim_id, status])).toEqual([['cl_sr_1', 'ended'], ['cl_sr_1_2', 'ended']]);
  expect(new Set(rows.map(({ session_id }) => session_id))).toEqual(new Set(h.fake.sessions.keys()));
});

it('a_step_claimed_again_after_its_lease_expired_stops_the_old_session_first', async () => {
  const h = await coordinatorHarness({ turns: [{ customToolUse: { name: 'search_memory', input: { q: 'logs' } } },
    SUBMIT(['call 1']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  // An older claim of the step still has a live session: its lease expired, though its replica may still be
  // writing the row (so reattach won't take it).
  const client = new Anthropic({ apiKey: API_KEY, baseURL: h.baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ name: 'Triage agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const old = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id, metadata: { runbook_step_run_id: 'sr_1' },
    budget: { type: 'limit', max_list_cost: { amount: '100', currency: 'USD' } },
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'Check the service logs.' }] }] });
  h.api.sessions.set('sr_1', {
    step_run_id: 'sr_1', claim_id: 'cl_expired', generation: 3, session_id: old.id, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-dead:8095', status: 'running',
    last_event_id: null, budget_cents: 100, list_cost_cents: null, sandbox_id: null, reservation_id: 'res_old',
    created_at_ms: Date.now() - 120_000, ended_at_ms: null,
  });
  h.api.slots.set('sr_1/cl_expired', 'slot_expired');
  h.api.ownerSeen.set('sr_1/cl_expired', Date.now());
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => h.clients.reports.length === 1, 'the report');

  // The old session was stopped before the new one started, its hold settled through its row and its slot released.
  const oldEvents = h.fake.sessions.get(old.id)!.events;
  expect(oldEvents.filter((event) => event.type === 'user.interrupt')).toHaveLength(1);
  const created = [...h.fake.sessions.values()].find((session) => session.id !== old.id)!;
  const interruptAt = h.fake.requests.findIndex((request) => request.path === `/v1/sessions/${old.id}/events` &&
    JSON.stringify(request.body).includes('user.interrupt'));
  const createAt = h.fake.requests.findIndex((request) => request.method === 'POST' && request.path === '/v1/sessions' &&
    request !== h.fake.requests.find((first) => first.method === 'POST' && first.path === '/v1/sessions'));
  expect(interruptAt).toBeGreaterThan(-1);
  expect(interruptAt).toBeLessThan(createAt);
  expect(h.api.settlements).toEqual([expect.objectContaining({ stepRunId: 'sr_1', claim_id: 'cl_expired', actual_usd: 0 })]);
  expect(h.clients.released.map(({ slot }) => slot)).toContain('slot_expired');
  // The old claim is the core's to have dropped: not abandoned here.
  expect(h.clients.abandoned).toEqual([]);
  expect(h.api.sessions.get('sr_1/cl_expired')).toMatchObject({ status: 'orphaned', owner: 'replica-a:8095' });
  // The new claim's session ran to its report.
  expect(h.clients.reports[0]).toMatchObject({ claim: { id: 'cl_sr_1' }, outcome: { status: 'succeeded' } });
  expect(h.api.sessions.get('sr_1/cl_sr_1')).toMatchObject({ session_id: created.id, status: 'ended' });
});

it('cancel_mid_step_books_actual_cost_and_usage', async () => {
  const h = await coordinatorHarness({ turns: [{ usage: { list_cost_cents: 42, input_tokens: 1200, output_tokens: 300 } },
    { customToolUse: { name: 'search_memory', input: { q: 'logs' } } }, SUBMIT(['call 1']), { end: 'end_turn' }] });
  stops.push(() => h.fake.stop());
  h.deps.heartbeatMs = 20;
  // The step is cancelled while a tool runs: the core refuses the claim's heartbeat.
  h.core.memory = (signal) => {
    h.clients.heartbeatError = Object.assign(new Error('stale claim'), { status: 409, code: 'claim.stale_generation' });
    return hang(signal);
  };
  // The claim loop releases the slot while the session is still being stopped: the ledger closes the hold at the
  // full reservation, pending its usage, and the coordinator's own settlement finds it closed.
  h.clients.handler = (call) => (call.process === 'api' && call.route === '/internal/ledger/settle'
    ? Promise.reject(Object.assign(new Error('already settled'), { status: 409, code: 'ledger.already_settled' }))
    : undefined);
  h.clients.queue.push({ step_run_id: 'sr_1', slot_id: 'slot_1' });
  const coordinator = createCoordinator(h.deps);
  coordinator.start();
  stops.push(() => coordinator.close());
  await waitFor(() => h.api.sessions.get('sr_1')?.status === 'orphaned', 'the stopped session');
  // The session's real cost and tokens were booked through its row (which reconciles the closed hold).
  expect(h.api.settlements).toEqual([{ stepRunId: 'sr_1', claim_id: 'cl_sr_1', actual_usd: 0.42,
    usage: { input_tokens: 1200, output_tokens: 300, cached_tokens: 0, cache_write_tokens: 0 } }]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ list_cost_cents: 42 });
});
