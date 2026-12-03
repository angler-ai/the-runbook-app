import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents, type FakeTurn } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { BACKOFF_MAX_MS, BACKOFF_MIN_MS, sessionEvents, type MaEvent } from '@runbook/runner-anthropic/events';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function setup() {
  const fake = new FakeManagedAgents();
  fakes.push(fake);
  const baseURL = await fake.start();
  const client = new Anthropic({ apiKey: 'test-key', baseURL, maxRetries: 0 });
  return { fake, client };
}

/** A session whose first turn already ran (its events are history before any stream opens). */
async function session(fake: FakeManagedAgents, client: Anthropic, turns: FakeTurn[]) {
  const agent = await client.beta.agents.create({ name: 'Events agent', model: 'claude-haiku-5-5' });
  const env = await client.beta.environments.create({ name: 'Events env', config: { type: 'cloud' } });
  fake.script('*', turns);
  const created = await client.beta.sessions.create({
    agent: { type: 'agent', id: agent.id, version: agent.version }, environment_id: env.id,
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'start' }] }],
  });
  return created.id;
}

const say = (client: Anthropic, id: string, text: string) => client.beta.sessions.events.send(id,
  { events: [{ type: 'user.message', content: [{ type: 'text', text }] }] });
const isIdle = (event: MaEvent) => event.type === 'session.status_idle';
const listRequests = (fake: FakeManagedAgents, id: string) =>
  fake.requests.filter((r) => r.method === 'GET' && r.path.startsWith(`/v1/sessions/${id}/events?`) ||
    (r.method === 'GET' && r.path === `/v1/sessions/${id}/events`));

it('reconnect_lists_after_last_id', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ agentMessage: 'one' }, { end: 'end_turn' }]);
  const seen: MaEvent[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(client, id, { signal: controller.signal, sleep: async () => undefined })) {
    seen.push(event);
    if (isIdle(event) && seen.filter(isIdle).length === 1) {
      // Live events: echo, running, two messages, idle. The stream drops after two.
      fake.dropStreamAfter(2);
      fake.script(id, [{ agentMessage: 'three' }, { agentMessage: 'four' }, { end: 'end_turn' }]);
      await say(client, id, 'more');
    }
    if (seen.filter(isIdle).length === 2) break;
  }
  const all = fake.sessions.get(id)!.events;
  // Nothing lost, nothing repeated, in order.
  expect(seen.map((event) => event.id)).toEqual(all.map((event) => event.id));
  // The reconnect listed from the last event it had seen.
  const lists = listRequests(fake, id);
  expect(lists).toHaveLength(2);
  const lastBeforeDrop = all.find((event) => event.type === 'session.status_running' &&
    all.indexOf(event) > all.findIndex((item) => item.type === 'session.status_idle'))!;
  expect(decodeURIComponent(lists[1]!.path)).toContain(`created_at[gte]=${String(lastBeforeDrop['processed_at'])}`);
});

it('duplicate_ids_are_dropped', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ agentMessage: 'one' }, { agentMessage: 'two' }, { end: 'end_turn' }]);
  const history = fake.sessions.get(id)!.events;
  const after = history[2]!.id;
  const seen: MaEvent[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(client, id, { afterId: after, signal: controller.signal,
    sleep: async () => undefined })) {
    seen.push(event);
    if (isIdle(event) && seen.filter(isIdle).length === 1) {
      // Each drop relists the whole history; none of it may come back.
      fake.dropStreamAfter(1);
      fake.script(id, [{ agentMessage: 'three' }, { end: 'end_turn' }]);
      await say(client, id, 'more');
    }
    if (seen.filter(isIdle).length === 2) break;
  }
  const ids = seen.map((event) => event.id);
  expect(new Set(ids).size).toBe(ids.length);
  const all = fake.sessions.get(id)!.events;
  // Events up to and including afterId are skipped.
  expect(ids).toEqual(all.slice(3).map((event) => event.id));
  expect(listRequests(fake, id).length).toBeGreaterThanOrEqual(2);
});

it('backoff_resets_after_event', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ agentMessage: 'one' }, { end: 'end_turn' }]);
  fake.failNext(/\/events\/stream$/, 503);
  fake.failNext(/\/events\/stream$/, 503);
  const sleeps: number[] = [];
  const seen: MaEvent[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(client, id, { signal: controller.signal,
    sleep: async (ms) => { sleeps.push(ms); } })) {
    seen.push(event);
    if (isIdle(event) && seen.filter(isIdle).length === 1) {
      fake.dropStreamAfter(1);
      fake.script(id, [{ end: 'end_turn' }]);
      await say(client, id, 'more');
    }
    if (seen.filter(isIdle).length === 2) break;
  }
  // Two failed connects double the wait; the events after them reset it.
  expect(sleeps).toEqual([BACKOFF_MIN_MS, BACKOFF_MIN_MS * 2, BACKOFF_MIN_MS]);
  expect(BACKOFF_MAX_MS).toBe(10_000);
});

it('backoff_caps_at_ten_seconds', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ end: 'end_turn' }]);
  for (let i = 0; i < 8; i++) fake.failNext(/\/events\/stream$/, 503);
  const sleeps: number[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(client, id, { signal: controller.signal,
    sleep: async (ms) => { sleeps.push(ms); } })) {
    if (isIdle(event)) break;
  }
  expect(sleeps).toEqual([250, 500, 1000, 2000, 4000, 8000, 10_000, 10_000]);
});

it('not_found_is_not_retried', async () => {
  const { client } = await setup();
  const controller = new AbortController();
  const sleeps: number[] = [];
  const consume = async () => {
    for await (const _event of sessionEvents(client, 'sesn_missing', { signal: controller.signal,
      sleep: async (ms) => { sleeps.push(ms); } })) { /* none */ }
  };
  await expect(consume()).rejects.toBeInstanceOf(Anthropic.NotFoundError);
  expect(sleeps).toEqual([]);
});

it('reconnect_cursor_ignores_user_events', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ customToolUse: { name: 'lookup', input: { q: 'x' } } }]);
  // A queued user event stamped later than the agent events streamed after it.
  const history = fake.sessions.get(id)!.events;
  history[0]!['processed_at'] = '2099-01-01T00:00:00.000Z';
  const seen: MaEvent[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(client, id, { signal: controller.signal, sleep: async () => undefined })) {
    seen.push(event);
    if (event.type === 'agent.custom_tool_use') {
      // Live: our result's echo (a user event), then the agent's next events. The stream drops after the echo.
      fake.dropStreamAfter(1);
      fake.script(id, [{ end: 'end_turn' }]);
      await client.beta.sessions.events.send(id, { events: [{ type: 'user.custom_tool_result',
        custom_tool_use_id: event.id, content: [{ type: 'text', text: 'ok' }] }] });
    }
    if (isIdle(event) && (event as { stop_reason: { type: string } }).stop_reason.type === 'end_turn') break;
  }
  const lists = listRequests(fake, id);
  expect(lists).toHaveLength(2);
  // The cursor is the last session event before the drop (the requires_action idle), not a user event.
  const idle = history.find((event) => event.type === 'session.status_idle')!;
  expect(decodeURIComponent(lists[1]!.path)).toContain(`created_at[gte]=${String(idle['processed_at'])}`);
  expect(new Set(seen.map((event) => event.id)).size).toBe(seen.length);
});

it('vault_failure_during_key_refresh_reconnects', async () => {
  const { fake, client } = await setup();
  const id = await session(fake, client, [{ agentMessage: 'one' }, { end: 'end_turn' }]);
  // The session's key was rotated: the old one now gets 401. The first refresh can't reach the vault.
  const rotated = new Anthropic({ apiKey: 'rotated-key', baseURL: client.baseURL, maxRetries: 0 });
  fake.revokedKeys.add('rotated-key');
  let current = rotated;
  let refreshes = 0;
  const source = {
    current: async () => current,
    refresh: async () => {
      if (refreshes++ === 0) throw new Error('vault unavailable');
      current = client;
      return client;
    },
  };
  const sleeps: number[] = [];
  const seen: MaEvent[] = [];
  const controller = new AbortController();
  for await (const event of sessionEvents(source, id, { signal: controller.signal,
    sleep: async (ms) => { sleeps.push(ms); } })) {
    seen.push(event);
    if (isIdle(event)) break;
  }
  // The failed refresh backed off and reconnected; the next 401 refreshed again and the session went on.
  expect(refreshes).toBe(2);
  expect(sleeps).toEqual([BACKOFF_MIN_MS]);
  expect(seen.map((event) => event.id)).toEqual(fake.sessions.get(id)!.events.map((event) => event.id));
});
