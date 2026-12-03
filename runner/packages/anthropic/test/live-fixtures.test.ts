// The fake Managed Agents server against sessions recorded live (Task 14,
// test/fixtures/{claude-api,google-cloud}/live-*.jsonl, scrubbed): the events the session
// runner reads have the same shape in both, and the fake resolves a pending
// tool call on interrupt as the live API does.
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import { sessionUsage } from '../src/session.ts';
import { FakeManagedAgents, type FakeTurn } from '../test-utils/fake-ma.ts';
import { loadFixture, scrubEvents, type FixtureEvent } from '../test-utils/fixtures.ts';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function fakeSession(turns: FakeTurn[]) {
  const fake = new FakeManagedAgents();
  fakes.push(fake);
  const client = new Anthropic({ apiKey: 'test', baseURL: await fake.start(), maxRetries: 0 });
  const agent = await client.beta.agents.create({ name: 'Fake agent', model: 'claude-haiku-5-5' });
  const env = await client.beta.environments.create({ name: 'Fake env', config: { type: 'cloud' } as never });
  fake.script('*', turns);
  const session = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: env.id, budget: { type: 'limit', max_list_cost: { amount: '50', currency: 'USD' } },
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'go' }] }] });
  const events = async () => {
    const all: FixtureEvent[] = [];
    for await (const event of client.beta.sessions.events.list(session.id, { limit: 1000 })) all.push(event as unknown as FixtureEvent);
    return all;
  };
  return { fake, client, session, events };
}

const waitFor = async (check: () => Promise<boolean>, label: string) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

const keys = (event: FixtureEvent | undefined) => Object.keys(event ?? {}).filter((key) => key !== 'processed_at').sort();
const firstOf = (events: FixtureEvent[], type: string) => events.find((event) => event.type === type);

// Recorded on both platforms: the Claude API (phase 1) and Claude on Google Cloud (phase 2).
for (const platform of ['claude-api', 'google-cloud']) {
  it(`live_cloud_session_has_the_event_fields_the_runner_reads (${platform})`, () => {
    const live = loadFixture(platform, 'live-cloud-session');
    const use = firstOf(live, 'agent.custom_tool_use') as { id: string; name: string; input: Record<string, unknown> };
    expect(use).toMatchObject({ name: 'submit_result', input: { outputs: { status: 'ok' } } });
    const pending = live.find((event) => event.type === 'session.status_idle' &&
      (event as { stop_reason?: { type?: string } }).stop_reason?.type === 'requires_action');
    expect(pending).toMatchObject({ stop_reason: { type: 'requires_action', event_ids: [use.id] } });
    expect(live.at(-1)).toMatchObject({ type: 'session.status_idle', stop_reason: { type: 'end_turn' } });
    expect(firstOf(live, 'user.custom_tool_result')).toMatchObject({ custom_tool_use_id: use.id, is_error: false });
    expect(firstOf(live, 'span.model_request_end')).toMatchObject({ is_error: false,
      model_usage: { output_tokens: expect.any(Number) } });
    // session.usage arrives before each idle, with the budget echoed and the cost in cents as an integer string.
    const usage = live.filter((event) => event.type === 'session.usage') as { usage: Record<string, unknown>; budget: unknown }[];
    expect(usage.length).toBeGreaterThan(0);
    for (const event of usage) {
      expect(event.budget).toEqual({ type: 'limit', max_list_cost: { amount: '50', currency: 'USD' } });
      expect((event.usage['list_cost'] as { amount: string }).amount).toMatch(/^\d+$/);
      expect(sessionUsage(event.usage, 'claude-haiku-5-5')).toMatchObject({ output_tokens: expect.any(Number),
        cache_read_input_tokens: expect.any(Number), active_seconds: expect.any(Number) });
    }
  });

  it(`fake_session_events_have_the_live_shapes (${platform})`, async () => {
    const live = loadFixture(platform, 'live-cloud-session');
    const { client, session, events } = await fakeSession([
      { customToolUse: { name: 'submit_result', input: { outputs: { status: 'ok' } } } },
      { agentMessage: 'done' }, { end: 'end_turn' },
    ]);
    await waitFor(async () => (await events()).some((event) => event.type === 'agent.custom_tool_use'), 'the tool use');
    const use = firstOf(await events(), 'agent.custom_tool_use')!;
    await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.custom_tool_result',
      custom_tool_use_id: use.id!, content: [{ type: 'text', text: 'ok' }] }] });
    await waitFor(async () => (await events()).at(-1)?.type === 'session.status_idle' &&
      ((await events()).at(-1) as { stop_reason?: { type?: string } }).stop_reason?.type === 'end_turn', 'end_turn');
    const fake = scrubEvents(await events());
    // Every event type the fake emits (and the runner reads) carries the live event's fields, no fewer and no others.
    for (const type of ['agent.custom_tool_use', 'user.custom_tool_result', 'agent.message', 'session.status_running',
      'session.status_idle', 'user.message']) {
      const fakeEvent = firstOf(fake, type);
      expect(fakeEvent, type).toBeDefined();
      expect(keys(fakeEvent), type).toEqual(keys(firstOf(live, type)));
    }
  });

  it(`fake_interrupt_resolves_a_pending_tool_like_the_live_api (${platform})`, async () => {
    const live = loadFixture(platform, 'live-interrupt-requires-action');
    const { client, session, events } = await fakeSession([
      { customToolUse: { name: 'search_memory', input: { q: 'live test' } } }, { end: 'end_turn' },
    ]);
    await waitFor(async () => (await events()).some((event) => event.type === 'agent.custom_tool_use'), 'the tool use');
    await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.interrupt' }] });
    const core = ['agent.custom_tool_use', 'agent.tool_result', 'user.interrupt', 'session.status_idle'];
    const sequence = (all: FixtureEvent[]) => all.filter((event) => core.includes(String(event.type))).map((event) => ({
      type: event.type, ...(event.type === 'session.status_idle' && { stop: (event as { stop_reason: { type: string } }).stop_reason.type }),
    }));
    const fake = scrubEvents(await events());
    expect(sequence(fake)).toEqual(sequence(live));
    // The pending call is answered by the API itself: an error result for the custom tool use, before the interrupt.
    for (const all of [live, fake]) {
      const use = firstOf(all, 'agent.custom_tool_use')!;
      expect(firstOf(all, 'agent.tool_result')).toMatchObject({ tool_use_id: use.id, is_error: true,
        content: [{ type: 'text', text: 'Tool execution was interrupted before completion. Please retry.' }] });
    }
    expect(keys(firstOf(fake, 'agent.tool_result'))).toEqual(keys(firstOf(live, 'agent.tool_result')));
  });

  it(`fake_builtin_tool_use_has_the_live_self_hosted_shape (${platform})`, async () => {
    const live = loadFixture(platform, 'live-self-hosted-session');
    // Live: each bash call is an agent.tool_use the session waits on, answered by the worker's user.tool_result.
    const uses = live.filter((event) => event.type === 'agent.tool_use') as { id: string; name: string; input: { command: string } }[];
    expect(uses.map(({ name }) => name)).toEqual(['bash', 'bash']);
    for (const use of uses) {
      expect(live.find((event) => event.type === 'user.tool_result' &&
        (event as { tool_use_id?: string }).tool_use_id === use.id)).toMatchObject({ is_error: false });
    }
    const { client, session, events } = await fakeSession([
      { builtinToolUse: { name: 'bash', input: { command: 'pwd' } } }, { end: 'end_turn' },
    ]);
    await waitFor(async () => (await events()).some((event) => event.type === 'agent.tool_use'), 'the tool use');
    const use = firstOf(await events(), 'agent.tool_use')!;
    await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.tool_result', tool_use_id: use.id!,
      content: [{ type: 'text', text: '/workspace' }] }] } as never);
    await waitFor(async () => (await events()).some((event) => event.type === 'user.tool_result'), 'the tool result');
    const fake = scrubEvents(await events());
    for (const type of ['agent.tool_use', 'user.tool_result']) {
      expect(keys(firstOf(fake, type)), type).toEqual(keys(firstOf(live, type)));
    }
    expect(firstOf(fake, 'agent.tool_use')).toMatchObject({ evaluated_permission: 'allow', evaluation: { type: 'always_allow' } });
  });
}

it('scrub_replaces_session_thread_ids', () => {
  const [running, idle] = scrubEvents([
    { id: 'sevt_x1', type: 'session.thread_status_running', session_thread_id: 'sthr_01AbCdEf' },
    { id: 'sevt_x2', type: 'session.thread_status_idle', session_thread_id: 'sthr_01AbCdEf' },
  ]);
  expect(running).toMatchObject({ session_thread_id: 'sthr_0001' });
  expect(idle).toMatchObject({ session_thread_id: 'sthr_0001' });
  expect(JSON.stringify(loadFixture('claude-api', 'live-cloud-session'))).not.toMatch(/sthr_(?!\d{4}\b)/);
});
