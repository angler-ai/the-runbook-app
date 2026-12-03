// Retention (design §6.5): sessions past the transcript retention are deleted
// at Anthropic once our own transcript copy is confirmed, then marked so the
// job doesn't list them again. A session without our copy is kept and logged.
import Anthropic from '@anthropic-ai/sdk';
import { afterEach, expect, it } from 'vitest';
import { captureLogs } from '@runbook/runner-shared/log';
import { claudeApiPlatform } from '@runbook/runner-anthropic/platform';
import { runRetention } from '@runbook/runner-anthropic/retention';
import { FakeAnthropicApi } from '@runbook/runner-anthropic/test-utils/fake-api';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import type { AnthropicSessionRow } from '@runbook/runner-anthropic/types';

const NOW = 1_764_000_000_000;
const DAY = 86_400_000;
const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

it('retention_deletes_sessions_after_transcript_check', async () => {
  const fake = new FakeManagedAgents();
  const baseURL = await fake.start();
  stops.push(() => fake.stop());
  const client = new Anthropic({ apiKey: 'test', baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ name: 'Triage agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const session = async () => (await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id })).id;

  const api = new FakeAnthropicApi();
  api.now = () => NOW;
  const row = (stepRunId: string, sessionId: string, overrides: Partial<AnthropicSessionRow> = {}): AnthropicSessionRow => ({
    step_run_id: stepRunId, claim_id: `cl_${stepRunId}`, generation: 1, session_id: sessionId, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-a:8095', status: 'ended',
    last_event_id: null, budget_cents: 100, list_cost_cents: 12, sandbox_id: null, reservation_id: 'res_1',
    created_at_ms: NOW - 40 * DAY, ended_at_ms: NOW - 31 * DAY, ...overrides,
  });
  const old = await session();
  const orphaned = await session();
  const uncopied = await session();
  const recent = await session();
  const retried = await session();
  const gone = 'sesn_already_deleted';
  api.sessions.set('sr_old', row('sr_old', old));
  api.sessions.set('sr_orphaned', row('sr_orphaned', orphaned, { status: 'orphaned' }));
  api.sessions.set('sr_uncopied', row('sr_uncopied', uncopied));
  api.sessions.set('sr_recent', row('sr_recent', recent, { ended_at_ms: NOW - 2 * DAY }));
  api.sessions.set('sr_gone', row('sr_gone', gone));
  // The step was retried: its second claim had its own session, deleted on its own.
  api.sessions.set('sr_old', row('sr_old', retried, { claim_id: 'cl_sr_old_2' }));
  for (const step of ['sr_old', 'sr_orphaned', 'sr_recent', 'sr_gone']) api.transcripts.add(step);

  const platforms: string[] = [];
  const logs = captureLogs();
  let result;
  try {
    result = await runRetention({ api, platform: async (provider) => {
      platforms.push(provider.id);
      return claudeApiPlatform({ apiKey: 'retention-key-0001', baseURL });
    } }, 30);
  } finally {
    logs.restore();
  }

  // Deleted at Anthropic and marked: the two expired sessions with our copy, and one already gone there.
  expect(result).toEqual({ deleted: 4, kept: 1 });
  const deletes = fake.requests.filter((request) => request.method === 'DELETE').map((request) => request.path);
  expect(deletes.sort()).toEqual([`/v1/sessions/${gone}`, `/v1/sessions/${old}`, `/v1/sessions/${orphaned}`,
    `/v1/sessions/${retried}`].sort());
  expect([...api.deleted].sort())
    .toEqual(['sr_gone/cl_sr_gone', 'sr_old/cl_sr_old', 'sr_old/cl_sr_old_2', 'sr_orphaned/cl_sr_orphaned']);
  // Without our transcript copy the session stays at Anthropic, unmarked, and the job says so.
  expect(api.deleted.has('sr_uncopied/cl_sr_uncopied')).toBe(false);
  expect(logs.text()).toContain('sr_uncopied');
  expect(logs.text()).toContain('no transcript copy');
  // Not yet expired: untouched.
  expect(api.deleted.has('sr_recent/cl_sr_recent')).toBe(false);
  // Each deletion is audited with IDs only.
  expect(api.audits.map(({ action, resource_id, detail }) => [action, resource_id, detail.session_id]).sort()).toEqual([
    ['anthropic.session_deleted', 'sr_gone', gone], ['anthropic.session_deleted', 'sr_old', old],
    ['anthropic.session_deleted', 'sr_old', retried], ['anthropic.session_deleted', 'sr_orphaned', orphaned]].sort());
  // The key was looked up once per provider.
  expect(platforms).toEqual(['prov_1']);
  expect(logs.text()).not.toContain('retention-key-0001');

  // A second run finds nothing left to delete.
  expect(await runRetention({ api, platform: async () => claudeApiPlatform({ apiKey: 'test', baseURL }) }, 30))
    .toEqual({ deleted: 0, kept: 1 });
});

it('retention_pages_past_sessions_it_keeps', async () => {
  const fake = new FakeManagedAgents();
  const baseURL = await fake.start();
  stops.push(() => fake.stop());
  const client = new Anthropic({ apiKey: 'test', baseURL, maxRetries: 0 });
  const agent = await client.beta.agents.create({ name: 'Triage agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'Default', config: { type: 'cloud' } as never });
  const deletable = (await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
    environment_id: environment.id })).id;
  const api = new FakeAnthropicApi();
  api.now = () => NOW;
  const row = (stepRunId: string, sessionId: string): AnthropicSessionRow => ({
    step_run_id: stepRunId, claim_id: `cl_${stepRunId}`, generation: 1, session_id: sessionId, provider_id: 'prov_1',
    ma_agent_id: agent.id, ma_version: 1, ma_environment_id: environment.id, owner: 'replica-a:8095', status: 'ended',
    last_event_id: null, budget_cents: 100, list_cost_cents: 12, sandbox_id: null, reservation_id: 'res_1',
    created_at_ms: NOW - 40 * DAY, ended_at_ms: NOW - 31 * DAY,
  });
  // A full page (500) of sessions without our transcript copy sorts before the one that can go.
  for (let i = 0; i < 500; i++) {
    const step = `sr_a${String(i).padStart(3, '0')}`;
    api.sessions.set(step, row(step, `sesn_00000000_kept_${String(i).padStart(3, '0')}`));
  }
  api.sessions.set('sr_z', row('sr_z', deletable));
  api.transcripts.add('sr_z');
  const logs = captureLogs();
  let result;
  try {
    result = await runRetention({ api, platform: async () => claudeApiPlatform({ apiKey: 'test', baseURL }) }, 30);
  } finally {
    logs.restore();
  }
  expect(result).toEqual({ deleted: 1, kept: 500 });
  expect([...api.deleted]).toEqual(['sr_z/cl_sr_z']);
  expect(fake.requests.filter((request) => request.method === 'DELETE').map((request) => request.path))
    .toEqual([`/v1/sessions/${deletable}`]);
});

