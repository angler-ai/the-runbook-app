// Coordinator crash or restart (design §6.2, Review Focus 2): another replica
// takes a silent owner's session over, rebuilds the answered tool calls and
// the [call N] numbering from the session's history, answers each pending
// call exactly once and follows the session to its report under the same
// claim; if the claim's lease is gone it interrupts the session instead.
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { captureLogs } from '@runbook/runner-shared/log';
import { createCoordinator } from '@runbook/runner-anthropic/main';
import type { FakeSession, FakeTurn } from '@runbook/runner-anthropic/test-utils/fake-ma';
import {
  API_KEY, capabilityFor, claimsOf, coordinatorHarness, waitFor,
} from '@runbook/runner-anthropic/test-utils/coordinator';
import { claimedDecision } from '@runbook/runner-anthropic/test-utils/core';
import type { AnthropicSessionRow } from '@runbook/runner-anthropic/types';

const NOW = 1_764_000_000_000;
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const MEMORY = { customToolUse: { name: 'search_memory', input: { q: 'logs' } } };
const RUNS: FakeTurn = { customToolUse: { name: 'search_runs', input: { q: 'nightly' } } };
const SUBMIT: FakeTurn = { customToolUse: { name: 'submit_result', input: {
  outputs: { status: 'ok' }, summary: 'Logs are clean.', evidence: [{ claim: 'memory and runs', tool_call_ids: ['call 1', 'call 2'] }],
  unverified: [], checklist: ['Checked logs'],
} } };

/**
 * A session another replica (`replica-a`) started and then went silent on.
 * `answerFirst` plays that replica answering the first tool call just before
 * it crashed, without recording that it had.
 */
async function abandoned(turns: FakeTurn[], answerFirst: boolean) {
  const h = await coordinatorHarness({ owner: 'replica-b:8095', turns });
  stops.push(() => h.fake.stop());
  h.api.now = () => NOW;
  const client = new Anthropic({ apiKey: API_KEY, baseURL: h.baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ name: 'Triage agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const created = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id, metadata: { runbook_step_run_id: 'sr_1' },
    budget: { type: 'limit', max_list_cost: { amount: '100', currency: 'USD' } },
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'Check the service logs.' }] }] });
  const session = h.fake.sessions.get(created.id)!;
  // What the old owner had recorded: up to the session starting to run.
  const recordedThrough = session.events.find((event) => event.type === 'session.status_running')!.id!;
  if (answerFirst) {
    await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.custom_tool_result',
      custom_tool_use_id: session.pending[0]!, content: [{ type: 'text', text: 'no memory' }] }] });
  }
  const row: AnthropicSessionRow = {
    step_run_id: 'sr_1', claim_id: 'cl_sr_1', generation: 1, session_id: session.id, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-a:8095', status: 'running',
    last_event_id: recordedThrough, budget_cents: 100, list_cost_cents: null, sandbox_id: null, reservation_id: 'res_old',
    created_at_ms: NOW - 120_000, ended_at_ms: null,
  };
  h.api.sessions.set('sr_1', row);
  // The old owner last wrote two minutes ago.
  h.api.ownerSeen.set('sr_1', NOW - 120_000);
  h.api.slots.set('sr_1', 'slot_1');
  return { h, client, session, recordedThrough };
}

const sentOf = (session: FakeSession, type: string) => session.events.filter((event) => event.type === type);

it('reattach_answers_pending_tool_once', async () => {
  const { h, session, recordedThrough } = await abandoned([MEMORY, RUNS, SUBMIT, { end: 'end_turn' }], true);
  const [memoryUse, runsUse] = session.events.filter((event) => event.type === 'agent.custom_tool_use');
  // The first call was answered; the session waits on the second.
  expect(session.pending).toEqual([runsUse!.id]);
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.reports.length === 1, 'the report');

  // Taken over from the silent owner, under the same claim, its slot heartbeated and released with the outcome.
  expect(h.api.calls).toContain('claimOwner sr_1');
  expect(h.clients.claimed).toEqual([]);
  expect(h.clients.heartbeats[0]).toBe('sr_1');
  expect(h.clients.reports[0]).toMatchObject({ step: 'sr_1', claim: { id: 'cl_sr_1', generation: 1 },
    outcome: { status: 'succeeded', summary: 'Logs are clean.' } });
  await waitFor(() => h.clients.released.length === 1, 'the slot release');
  expect(h.clients.released[0]).toMatchObject({ slot: 'slot_1', outcome: { status: 'succeeded' } });

  // The call the old owner answered never ran again; the pending one ran once; each has exactly one result.
  expect(h.core.contextReads('memory')).toBe(0);
  expect(h.core.contextReads('runs')).toBe(1);
  const results = sentOf(session, 'user.custom_tool_result').map((event) => event['custom_tool_use_id']);
  expect(results.filter((id) => id === memoryUse!.id)).toHaveLength(1);
  expect(results.filter((id) => id === runsUse!.id)).toHaveLength(1);
  // The numbering was rebuilt: the pending call is [call 2], and submit_result's citations of calls 1 and 2 held.
  const runsResult = sentOf(session, 'user.custom_tool_result').find((event) => event['custom_tool_use_id'] === runsUse!.id)!;
  expect(JSON.stringify(runsResult['content'])).toContain('[call 2]');
  expect(sentOf(session, 'user.interrupt')).toHaveLength(0);

  // Only events after the old owner's last recorded one went into the transcript, each once.
  const recorded = h.clients.transcript.map(({ value }) => (value as { id?: string } | null)?.id).filter(Boolean);
  const ids = session.events.map((event) => event.id!);
  expect(recorded.some((id) => ids.indexOf(id!) <= ids.indexOf(recordedThrough))).toBe(false);
  expect(recorded.filter((id) => id === memoryUse!.id)).toHaveLength(1);
  expect(recorded.filter((id) => id === runsUse!.id)).toHaveLength(1);
  expect(new Set(recorded).size).toBe(recorded.length);

  // The hold was settled through the row (this replica never saw the capability it was made with).
  expect(h.api.settlements).toHaveLength(1);
  expect(h.clients.calls('api', '/internal/ledger/')).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-b:8095', status: 'ended' });
});

it('reattach_after_lease_loss_interrupts', async () => {
  const { h, session } = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  // The claim's lease expired while nobody heartbeated it: the core released the step.
  h.clients.heartbeatError = Object.assign(new Error('stale claim'), { status: 409, code: 'claim.stale_generation' });
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.api.sessions.get('sr_1')?.status === 'orphaned', 'the orphaned row');
  await coordinator.close();

  expect(sentOf(session, 'user.interrupt')).toHaveLength(1);
  // Nothing answered, nothing reported under a claim that is gone.
  expect(sentOf(session, 'user.custom_tool_result')).toHaveLength(0);
  expect(h.core.contextReads('memory')).toBe(0);
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.abandoned).toEqual([]);
  expect(h.api.settlements).toHaveLength(1);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-b:8095', status: 'orphaned', ended_at_ms: NOW });
});

it('a_live_owner_keeps_its_session', async () => {
  const { h, session } = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  // The owner wrote ten seconds ago: not stale.
  h.api.ownerSeen.set('sr_1', NOW - 10_000);
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(0);
  expect(h.clients.heartbeats).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-a:8095', status: 'running' });
  expect(sentOf(session, 'user.custom_tool_result')).toHaveLength(0);
});

it('a_passing_failure_leaves_the_session_for_a_later_pass', async () => {
  const { h, session } = await abandoned([MEMORY, RUNS, SUBMIT, { end: 'end_turn' }], false);
  // runner-api is briefly unavailable when the new owner reads the step view.
  const step = h.api.step.bind(h.api);
  let failures = 1;
  h.api.step = async (...args) => {
    if (failures-- > 0) throw Object.assign(new Error('unavailable'), { status: 503 });
    return step(...args);
  };
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => coordinator.running() === 0, 'the deferred takeover');
  // Nothing was done to the healthy session, and its claim, slot and row stay as they were.
  expect(sentOf(session, 'user.interrupt')).toHaveLength(0);
  expect(sentOf(session, 'user.custom_tool_result')).toHaveLength(0);
  expect(h.api.settlements).toEqual([]);
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.abandoned).toEqual([]);
  expect(h.clients.released).toEqual([]);
  expect(h.clients.ended).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-b:8095', status: 'running' });
  // The row goes stale; the next pass takes the session up and finishes it.
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.reports.length === 1, 'the report');
  expect(h.clients.reports[0]!.outcome).toMatchObject({ status: 'succeeded' });
  expect(h.core.contextReads('memory')).toBe(1);
  expect(sentOf(session, 'user.interrupt')).toHaveLength(0);
});

const SANDBOX = sandboxIdForClaim(claimsOf(capabilityFor('sr_1', { id: 'cl_sr_1', generation: 1 })));

it('an_orphaned_self_hosted_session_destroys_its_sandbox', async () => {
  // No slot left: the session is stopped, its sandbox destroyed while the claim still holds a capability,
  // then the claim is given back.
  const noSlot = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  noSlot.h.api.sessions.get('sr_1')!.sandbox_id = SANDBOX;
  noSlot.h.api.slots.set('sr_1', null);
  const first = createCoordinator(noSlot.h.deps);
  stops.push(() => first.close());
  await first.reattach();
  await waitFor(() => noSlot.h.clients.abandoned.length === 1, 'the abandon');
  expect(noSlot.h.clients.order).toEqual(['destroy:' + SANDBOX, 'abandon:sr_1']);
  expect(sentOf(noSlot.session, 'user.interrupt')).toHaveLength(1);

  // The claim can't be taken up (its slot refresh fails): same order, before runClaim gives the claim back.
  const stuck = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  stuck.h.api.sessions.get('sr_1')!.sandbox_id = SANDBOX;
  stuck.h.clients.refresh = async () => { throw Object.assign(new Error('slot gone'), { status: 404 }); };
  const second = createCoordinator(stuck.h.deps);
  stops.push(() => second.close());
  await second.reattach();
  await waitFor(() => second.running() === 0 && stuck.h.clients.abandoned.length === 1, 'the abandon');
  expect(stuck.h.clients.order).toEqual(['destroy:' + SANDBOX, 'abandon:sr_1', 'release:slot_1']);
  expect(sentOf(stuck.session, 'user.interrupt')).toHaveLength(1);
  expect(stuck.h.api.sessions.get('sr_1')).toMatchObject({ status: 'orphaned' });

  // The lease is gone, so no capability for the sandbox: it is left to sandbox-ctl's reaper, and said so.
  const lost = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  lost.h.api.sessions.get('sr_1')!.sandbox_id = SANDBOX;
  lost.h.clients.heartbeatError = Object.assign(new Error('stale claim'), { status: 409, code: 'claim.stale_generation' });
  lost.h.clients.capability = async () => { throw Object.assign(new Error('claim gone'), { status: 409 }); };
  const logs = captureLogs();
  try {
    const third = createCoordinator(lost.h.deps);
    stops.push(() => third.close());
    await third.reattach();
    await waitFor(() => lost.h.clients.released.length === 1, 'the slot release');
  } finally {
    logs.restore();
  }
  expect(lost.h.clients.destroyed).toEqual([]);
  expect(logs.text()).toContain('sandbox-ctl\'s reaper');
  expect(lost.h.api.sessions.get('sr_1')).toMatchObject({ status: 'orphaned' });
});

it('an_orphan_settled_twice_is_still_closed', async () => {
  const { h, session } = await abandoned([MEMORY, SUBMIT, { end: 'end_turn' }], false);
  h.clients.heartbeatError = Object.assign(new Error('stale claim'), { status: 409, code: 'claim.stale_generation' });
  // The first stop settles the hold, but the row's final write fails.
  const put = h.api.putSession.bind(h.api);
  let failOrphaned = 1;
  h.api.putSession = async (row) => {
    if (row.status === 'orphaned' && failOrphaned-- > 0) throw Object.assign(new Error('unavailable'), { status: 503 });
    return put(row);
  };
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  await coordinator.reattach();
  await waitFor(() => h.api.settlements.length === 1 && coordinator.running() === 0, 'the first stop');
  expect(h.api.sessions.get('sr_1')).toMatchObject({ owner: 'replica-b:8095', status: 'running' });
  // The next pass stops it again; the session cost a little more meanwhile, so the ledger answers
  // 409 ledger.already_settled, which counts as settled: the row is closed all the same.
  session.usage = { input_tokens: 5, output_tokens: 5, list_cost: { amount: '3', currency: 'USD' } };
  const logs = captureLogs();
  try {
    await coordinator.reattach();
    await waitFor(() => h.api.sessions.get('sr_1')?.status === 'orphaned', 'the orphaned row');
  } finally {
    logs.restore();
  }
  expect(h.api.settlements).toHaveLength(1);
  expect(logs.text()).toContain('session hold already settled');
  expect(logs.text()).not.toContain('session settlement failed');
});


it('resume_after_execute_ignores_shutdown', async () => {
  const { h } = await abandoned([MEMORY, RUNS, SUBMIT, { end: 'end_turn' }], true);
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  // The session finished; shutdown starts while its report is in flight.
  const report = h.clients.report;
  let reporting!: () => void;
  const inFlight = new Promise<void>((resolve) => { reporting = resolve; });
  let finishReport!: () => void;
  const gate = new Promise<void>((resolve) => { finishReport = resolve; });
  h.clients.report = async (...args) => {
    reporting();
    await gate;
    await report(...args);
  };
  expect(await coordinator.reattach()).toBe(1);
  await inFlight;
  const closed = coordinator.close();
  finishReport();
  await closed;
  // Execute had returned: the claim is torn down as usual, not left for another replica.
  expect(h.clients.reports).toHaveLength(1);
  expect(h.clients.ended).toHaveLength(1);
  expect(h.clients.released).toEqual([{ slot: 'slot_1', outcome: expect.objectContaining({ status: 'succeeded' }) }]);
});

it('takeover_after_shutdown_is_detached', async () => {
  const { h, session } = await abandoned([MEMORY, RUNS, SUBMIT, { end: 'end_turn' }], false);
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  // Shutdown starts while the pass proves the claim's lease, before the takeover is resumed.
  const heartbeat = h.clients.heartbeat;
  let closing: Promise<void> | undefined;
  h.clients.heartbeat = async (...args) => {
    closing ??= coordinator.close();
    return heartbeat(...args);
  };
  expect(await coordinator.reattach()).toBe(1);
  await closing;
  // The session, its claim and slot are left for the next owner: nothing stopped, given back or ended.
  expect(sentOf(session, 'user.interrupt')).toHaveLength(0);
  expect(h.api.settlements).toEqual([]);
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.abandoned).toEqual([]);
  expect(h.clients.released).toEqual([]);
  expect(h.clients.ended).toEqual([]);
  expect(h.api.sessions.get('sr_1')).toMatchObject({ status: 'running' });
});

it('decision_reattach_answers_once', async () => {
  const { h, session } = await abandoned([MEMORY, {
    customToolUse: { name: 'decide', input: { option: 'ship', comment: 'Checks passed.', evidence: ['[call 1]'] } },
  }, { end: 'end_turn' }], true);
  h.core.step = claimedDecision();
  const readOnly = { ...h.deps, verifier: {
    verifyCapability: async (token: string) => ({ ...claimsOf(token), reach: 'read' as const }),
  } };
  const coordinator = createCoordinator(readOnly);
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.decisions.length === 1, 'the decision');
  expect(h.clients.decisions).toMatchObject([{ claim: { id: 'cl_sr_1', generation: 1 },
    outcome: { decision: { option: 'ship', comment: 'Checks passed.', evidence: ['[call 1]'] } } }]);
  expect(h.clients.reports).toEqual([]);
  expect(h.core.contextReads('memory')).toBe(0);
  const results = sentOf(session, 'user.custom_tool_result').map((event) => event['custom_tool_use_id']);
  expect(results).toHaveLength(2);
  expect(new Set(results).size).toBe(2);
  expect(h.api.settlements).toHaveLength(1);
});

it('a reattached decision cannot cite a sibling call even if its result was already sent', async () => {
  const { h, session } = await abandoned([{ customToolUses: [
    MEMORY.customToolUse,
    { name: 'decide', input: { option: 'ship', comment: 'Checks passed.', evidence: ['[call 1]'] } },
  ] }, { end: 'end_turn' }], true);
  h.core.step = claimedDecision();
  const coordinator = createCoordinator({ ...h.deps, verifier: {
    verifyCapability: async (token: string) => ({ ...claimsOf(token), reach: 'read' as const }),
  } });
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.decisions.length === 1, 'the abstention');
  expect(h.clients.decisions[0]?.outcome.decision).toEqual({ reason: 'Agent ended without a decision.' });
  expect(sentOf(session, 'user.custom_tool_result')[1]).toMatchObject({ is_error: true });
});

it('reattaching a possible decision with a mismatched capability skips both report routes', async () => {
  const { h, session } = await abandoned([MEMORY], false);
  h.core.step = claimedDecision();
  const coordinator = createCoordinator({ ...h.deps, verifier: {
    verifyCapability: async (token: string) => ({ ...claimsOf(token), reach: 'read' as const, sub: 'other' }),
  } });
  stops.push(() => coordinator.close());
  expect(await coordinator.reattach()).toBe(1);
  await waitFor(() => h.clients.released.length === 1, 'slot release');
  expect(h.api.sessions.get('sr_1')?.status).toBe('orphaned');
  expect(sentOf(session, 'user.interrupt')).toHaveLength(1);
  expect(h.clients.reports).toEqual([]);
  expect(h.clients.decisions).toEqual([]);
});
