import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { loadFixture, scrub, scrubEvents } from '@runbook/runner-anthropic/test-utils/fixtures';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function setup(opts?: ConstructorParameters<typeof FakeManagedAgents>[0]) {
  const fake = new FakeManagedAgents(opts);
  fakes.push(fake);
  const baseURL = await fake.start();
  const client = new Anthropic({ apiKey: 'test', baseURL, maxRetries: 0 });
  return { fake, baseURL, client };
}

async function makeAgentAndEnv(client: Anthropic) {
  const agent = await client.beta.agents.create({ name: 'Fake agent', model: 'claude-haiku-5-5' });
  const env = await client.beta.environments.create({ name: 'Fake env', config: { type: 'self_hosted' } });
  return { agent, env };
}

const waitFor = async (check: () => boolean, label: string) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

type SeenEvent = { id?: string; type?: string; name?: string; stop_reason?: { type?: string; event_ids?: string[] } };

it('creates_versioned_agent', async () => {
  const { client } = await setup();
  const agent = await client.beta.agents.create({
    name: 'Versioned', model: 'claude-haiku-5-5', system: 'first',
    metadata: { runbook_managed: 'true', runbook_agent_id: 'ag1' },
  });
  expect(agent.id).toMatch(/^agent_/);
  expect(agent.version).toBe(1);
  const updated = await client.beta.agents.update(agent.id, { system: 'second' });
  expect(updated.version).toBe(2);
  expect(updated.system).toBe('second');
  const fetched = await client.beta.agents.retrieve(agent.id);
  expect(fetched.version).toBe(2);
  const listed = await client.beta.agents.list();
  expect(listed.data.map((a) => a.id)).toContain(agent.id);
});

it('session_runs_scripted_custom_tool_round_trip', async () => {
  const { fake, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  fake.script('*', [
    { customToolUse: { name: 'submit_result', input: { ok: true } } },
    { agentMessage: 'done' },
    { end: 'end_turn' },
  ]);
  const session = await client.beta.sessions.create({
    agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: env.id,
    budget: { type: 'limit', max_list_cost: { amount: '50', currency: 'USD' } },
    metadata: { runbook_step_run_id: 'sr_1' },
  });
  expect(session.status).toBe('idle');
  expect(fake.sessions.get(session.id)?.agent).toMatchObject({ id: agent.id, version: 1 });
  expect(fake.sessions.get(session.id)?.budget).toMatchObject({ max_list_cost: { amount: '50' } });

  const stream = await client.beta.sessions.events.stream(session.id);
  const seen: SeenEvent[] = [];
  const collecting = (async () => {
    for await (const event of stream) seen.push(event as SeenEvent);
  })();
  collecting.catch(() => undefined);

  await client.beta.sessions.events.send(session.id, {
    events: [{ type: 'user.message', content: [{ type: 'text', text: 'go' }] }],
  });
  await waitFor(
    () => seen.some((e) => e.type === 'session.status_idle' && e.stop_reason?.type === 'requires_action'),
    'requires_action',
  );
  const toolUse = seen.find((e) => e.type === 'agent.custom_tool_use');
  expect(toolUse?.name).toBe('submit_result');
  const idle = seen.find((e) => e.type === 'session.status_idle');
  expect(idle?.stop_reason).toMatchObject({ type: 'requires_action', event_ids: [toolUse?.id] });

  await client.beta.sessions.events.send(session.id, {
    events: [{
      type: 'user.custom_tool_result', custom_tool_use_id: toolUse!.id!,
      content: [{ type: 'text', text: '{"ok":true}' }],
    }],
  });
  await waitFor(
    () => seen.filter((e) => e.type === 'session.status_idle').some((e) => e.stop_reason?.type === 'end_turn'),
    'end_turn',
  );
  expect(seen.some((e) => e.type === 'agent.message')).toBe(true);
  stream.controller.abort();
  await collecting.catch(() => undefined);
});

it('stream_drop_then_list_after_id_has_no_gap', async () => {
  const { fake, baseURL, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  fake.script('*', [{ agentMessage: 'one' }, { agentMessage: 'two' }, { end: 'end_turn' }]);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
  fake.dropStreamAfter(1);

  const stream = await client.beta.sessions.events.stream(session.id);
  const seen: SeenEvent[] = [];
  const collecting = (async () => {
    for await (const event of stream) seen.push(event as SeenEvent);
  })();
  collecting.catch(() => undefined);
  await client.beta.sessions.events.send(session.id, {
    events: [{ type: 'user.message', content: [{ type: 'text', text: 'go' }] }],
  });
  await collecting.catch(() => undefined);
  expect(seen).toHaveLength(1);

  const headers = { 'x-api-key': 'test', 'anthropic-beta': 'managed-agents-2026-04-01' };
  const allRes = await fetch(`${baseURL}/v1/sessions/${session.id}/events`, { headers });
  expect(allRes.status).toBe(200);
  const all = (await allRes.json()) as { data: SeenEvent[] };
  const afterRes = await fetch(`${baseURL}/v1/sessions/${session.id}/events?after_id=${seen[0]!.id}`, { headers });
  const after = (await afterRes.json()) as { data: SeenEvent[] };
  const combined = [...seen, ...after.data].map((e) => e.id);
  expect(combined).toEqual(all.data.map((e) => e.id));
  expect(new Set(combined).size).toBe(combined.length);
});

it('work_poll_ack_heartbeat_stop', async () => {
  const { fake, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
  const work = fake.enqueueWork(session.id);
  expect(work.data).toMatchObject({ type: 'session', id: session.id });
  expect(work.environment_id).toBe(env.id);

  const polled = await client.beta.environments.work.poll(env.id, {
    'Anthropic-Worker-ID': 'worker-1', block_ms: 10,
  });
  expect(polled?.id).toBe(work.id);
  const acked = await client.beta.environments.work.ack(work.id, { environment_id: env.id });
  expect(['starting', 'active']).toContain(acked.state);

  const first = await client.beta.environments.work.heartbeat(work.id, {
    environment_id: env.id, expected_last_heartbeat: 'NO_HEARTBEAT', desired_ttl_seconds: 60,
  });
  expect(first.last_heartbeat).toBeTruthy();
  await expect(client.beta.environments.work.heartbeat(work.id, {
    environment_id: env.id, expected_last_heartbeat: 'NO_HEARTBEAT',
  })).rejects.toMatchObject({ status: 412 });
  const second = await client.beta.environments.work.heartbeat(work.id, {
    environment_id: env.id, expected_last_heartbeat: first.last_heartbeat,
  });
  expect(second.lease_extended).toBe(true);

  const stopped = await client.beta.environments.work.stop(work.id, { environment_id: env.id, force: true });
  expect(stopped.state).toBe('stopped');
  const stats = await client.beta.environments.work.stats(env.id);
  expect(stats.type).toBe('work_queue_stats');
  expect(stats.depth).toBe(0);
});

it('google_cloud_mode_rejects_api_key', async () => {
  const { baseURL } = await setup({ platform: 'google-cloud', project: 'proj1', workspace: 'wrkspc_abc' });
  const prefix = `${baseURL}/v1/projects/proj1/locations/global/workspaces/wrkspc_abc/invoke`;
  const withKey = await fetch(`${prefix}/v1/agents`, {
    method: 'POST',
    headers: { 'x-api-key': 'test', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Nope', model: 'claude-haiku-5-5' }),
  });
  expect([401, 403]).toContain(withKey.status);
  const withBearer = await fetch(`${prefix}/v1/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer fake-token', 'anthropic-beta': 'managed-agents-2026-04-01', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'Ok', model: 'claude-haiku-5-5' }),
  });
  expect(withBearer.status).toBe(200);
});

it('scrub_and_load_fixture', () => {
  const scrubbed = scrub({
    id: 'sevt_9f8e7d', type: 'agent.custom_tool_use', name: 'submit_result',
    custom_tool_use_id: 'sevt_9f8e7d', secret: 'sk-ant-secret-value',
    authorization_token: 'ghp_example', nested: { session_id: 'sesn_abc123', text: 'hi' },
  });
  const json = JSON.stringify(scrubbed);
  expect(json).not.toContain('sevt_9f8e7d');
  expect(json).not.toContain('sk-ant');
  expect(json).not.toContain('ghp_example');
  expect(scrubbed['id']).toBe(scrubbed['custom_tool_use_id']);
  const events = loadFixture('claude-api', 'sample');
  expect(events.length).toBeGreaterThan(0);
  expect(events[0]?.type).toBeTruthy();
  expect(JSON.stringify(events)).not.toContain('sk-ant-');
});

it('scrub_drops_plural_secret_and_credential_keys', () => {
  const scrubbed = scrub({
    id: 'sevt_plural', type: 'session.updated', secrets: { github: 'ghp_plural_value' }, client_secrets: ['cs_plural_value'],
    credentials: [{ id: 'cred_plural', value: 'plural-credential-value' }], 'mcp-credentials': 'mcp_plural_value',
    usage: { input_tokens: 12, output_tokens: 3 },
  });
  const json = JSON.stringify(scrubbed);
  for (const value of ['ghp_plural_value', 'cs_plural_value', 'plural-credential-value', 'mcp_plural_value']) {
    expect(json).not.toContain(value);
  }
  expect(Object.keys(scrubbed).sort()).toEqual(['id', 'type', 'usage']);
  // Token counts are not secrets.
  expect(scrubbed['usage']).toEqual({ input_tokens: 12, output_tokens: 3 });
});

it('scrub_batch_keeps_distinct_ids_and_cross_references', () => {
  const events = scrubEvents([
    { id: 'sevt_aaa111', type: 'agent.custom_tool_use', name: 'submit_result' },
    { id: 'sevt_bbb222', type: 'session.status_idle', stop_reason: { type: 'requires_action', event_ids: ['sevt_aaa111'] } },
    { id: 'sevt_ccc333', type: 'agent.message', content: [{ type: 'text', text: 'done' }] },
  ]);
  const ids = events.map((e) => e.id);
  expect(new Set(ids).size).toBe(3);
  expect(ids).toEqual(['sevt_0001', 'sevt_0002', 'sevt_0003']);
  const idle = events[1] as { stop_reason: { event_ids: string[] } };
  expect(idle.stop_reason.event_ids).toEqual([events[0]?.id]);

  const fixture = loadFixture('claude-api', 'round-trip');
  expect(fixture.map((e) => e.id)).toEqual(['sevt_0001', 'sevt_0002', 'sevt_0003']);
  const fixtureIdle = fixture[1] as { stop_reason: { event_ids: string[] } };
  expect(fixtureIdle.stop_reason.event_ids).toEqual([fixture[0]?.id]);

  const sample = loadFixture('claude-api', 'sample');
  expect(sample.map((e) => e.id)).toEqual(['sevt_0001', 'sevt_0002']);
});

it('scrub_keeps_token_counts_and_drops_secrets', () => {
  const scrubbed = scrub({
    id: 'sevt_zzz999', type: 'session.usage',
    usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2 },
    access_token: 'access-value', sessions_token: 'session-value', token_count_note: 'kept',
    nested: { authorization: 'Bearer abc', api_key: 'key-value', input_tokens: 7 },
  }) as { usage: Record<string, unknown>; nested: Record<string, unknown>; token_count_note?: unknown };
  expect(scrubbed.usage).toEqual({
    input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 3, cache_creation_input_tokens: 2,
  });
  expect(scrubbed).not.toHaveProperty('access_token');
  expect(scrubbed).not.toHaveProperty('sessions_token');
  expect(scrubbed['token_count_note']).toBe('kept');
  expect(scrubbed.nested).toEqual({ input_tokens: 7 });
});

it('work_poll_reclaim_after_lease_window', async () => {
  const { fake, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
  const work = fake.enqueueWork(session.id);
  const first = await client.beta.environments.work.poll(env.id, {
    'Anthropic-Worker-ID': 'worker-1', block_ms: 10, reclaim_older_than_ms: 60,
  });
  expect(first?.id).toBe(work.id);
  const tooSoon = await client.beta.environments.work.poll(env.id, {
    'Anthropic-Worker-ID': 'worker-2', block_ms: 10, reclaim_older_than_ms: 60,
  });
  expect(tooSoon).toBeNull();
  await new Promise((resolve) => setTimeout(resolve, 80));
  const reclaimed = await client.beta.environments.work.poll(env.id, {
    'Anthropic-Worker-ID': 'worker-2', block_ms: 10, reclaim_older_than_ms: 60,
  });
  expect(reclaimed?.id).toBe(work.id);
});

const betaHeaders = { 'anthropic-beta': 'managed-agents-2026-04-01', 'content-type': 'application/json' };

it('rejects_missing_beta_header', async () => {
  const { baseURL } = await setup();
  const res = await fetch(`${baseURL}/v1/agents`, {
    method: 'POST', headers: { 'x-api-key': 'test', 'content-type': 'application/json' },
    body: JSON.stringify({ name: 'No beta', model: 'claude-haiku-5-5' }),
  });
  expect(res.status).toBe(400);
});

it('google_cloud_rejects_workspace_id_header', async () => {
  const { baseURL } = await setup({ platform: 'google-cloud', project: 'proj1', workspace: 'wrkspc_abc' });
  const prefix = `${baseURL}/v1/projects/proj1/locations/global/workspaces/wrkspc_abc/invoke`;
  const res = await fetch(`${prefix}/v1/agents`, {
    method: 'POST',
    headers: { authorization: 'Bearer fake-token', 'anthropic-workspace-id': 'wrkspc_abc', ...betaHeaders },
    body: JSON.stringify({ name: 'Nope', model: 'claude-haiku-5-5' }),
  });
  expect(res.status).toBe(400);
});

it('session_create_rejects_too_many_metadata_keys', async () => {
  const { baseURL, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  const metadata = Object.fromEntries(Array.from({ length: 9 }, (_, i) => [`k${i}`, 'v']));
  const res = await fetch(`${baseURL}/v1/sessions`, {
    method: 'POST', headers: { 'x-api-key': 'test', ...betaHeaders },
    body: JSON.stringify({ agent: agent.id, environment_id: env.id, metadata }),
  });
  expect(res.status).toBe(400);
});

it('session_create_rejects_malformed_budget', async () => {
  const { baseURL, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  const post = (budget: unknown) => fetch(`${baseURL}/v1/sessions`, {
    method: 'POST', headers: { 'x-api-key': 'test', ...betaHeaders },
    body: JSON.stringify({ agent: agent.id, environment_id: env.id, budget }),
  });
  expect((await post({ type: 'limit', max_list_cost: { amount: 50, currency: 'USD' } })).status).toBe(400);
  expect((await post({ type: 'limit', max_list_cost: { amount: '50', currency: 'EUR' } })).status).toBe(400);
  expect((await post({ type: 'cap', max_list_cost: { amount: '50', currency: 'USD' } })).status).toBe(400);
  expect((await post({ type: 'limit', max_list_cost: { amount: '50', currency: 'USD' } })).status).toBe(200);
});

it('session_object_has_no_stop_reason', async () => {
  const { fake, client } = await setup();
  const { agent, env } = await makeAgentAndEnv(client);
  fake.script('*', [{ customToolUse: { name: 'submit_result', input: { ok: true } } }]);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: env.id });
  await client.beta.sessions.events.send(session.id, {
    events: [{ type: 'user.message', content: [{ type: 'text', text: 'go' }] }],
  });
  expect(fake.sessions.get(session.id)?.stop_reason).toMatchObject({ type: 'requires_action' });
  const fetched = await client.beta.sessions.retrieve(session.id);
  expect(fetched.status).toBe('idle');
  expect(fetched).not.toHaveProperty('stop_reason');
});

it('session_echoes_agent_overrides_like_the_live_api', async () => {
  // Seen live (v0.2.1 decision sessions, Claude API and Google Cloud): the session's `agent` echoes the overrides
  // (`system`, `tools`, `mcp_servers`, `skills`) as `type: "agent"` with the pinned version, not the agent's own.
  const { client } = await setup();
  const agent = await client.beta.agents.create({ name: 'Overrides', model: 'claude-haiku-5-5', system: 'agent system',
    tools: [{ type: 'agent_toolset_20260401' }, { type: 'custom', name: 'submit_result', description: 'Finish.',
      input_schema: { type: 'object', properties: {} } }],
    mcp_servers: [{ type: 'url', name: 'records', url: 'https://records.example/mcp' }],
    skills: [{ type: 'anthropic', skill_id: 'xlsx' }] });
  const updated = await client.beta.agents.update(agent.id, { version: 1, system: 'agent system v2' });
  const { env } = await makeAgentAndEnv(client);
  const decide = { type: 'custom' as const, name: 'decide', description: 'Decide.', input_schema: { type: 'object' as const, properties: {} } };
  const created = await client.beta.sessions.create({ environment_id: env.id,
    agent: { type: 'agent_with_overrides', id: agent.id, version: 1, system: 'decision system', tools: [decide], mcp_servers: [], skills: [] } });
  const expected = { type: 'agent', id: agent.id, version: 1, system: 'decision system', tools: [decide], mcp_servers: [], skills: [] };
  expect(created.agent).toMatchObject(expected);
  expect((await client.beta.sessions.retrieve(created.id)).agent).toMatchObject(expected);
  // Without overrides: the pinned version's own fields (not the latest version's).
  const plain = await client.beta.sessions.create({ environment_id: env.id, agent: { type: 'agent', id: agent.id, version: 1 } });
  expect(updated.version).toBe(2);
  expect(plain.agent).toMatchObject({ version: 1, system: 'agent system', mcp_servers: [expect.objectContaining({ name: 'records' })],
    skills: [expect.objectContaining({ skill_id: 'xlsx' })] });
  expect(plain.agent.tools).toHaveLength(2);
});
