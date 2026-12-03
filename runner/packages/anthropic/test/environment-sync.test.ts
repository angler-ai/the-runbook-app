// The coordinator creates a self-hosted environment's Managed Agents queue as
// soon as an agent of its group runs in it (design §6.3), so the owner can
// generate the queue's environment key in the Claude Console before any step
// runs. Replicas race for runner-api's creation claim: one queue per environment.
import { afterEach, expect, it } from 'vitest';
import { createCoordinator } from '@runbook/runner-anthropic/main';
import { coordinatorHarness, waitFor } from '@runbook/runner-anthropic/test-utils/coordinator';
import { claudeApiPlatform } from '@runbook/runner-anthropic/platform';
import { environmentHash } from '@runbook/runner-anthropic/environments';

const stops: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const stop of stops.splice(0).reverse()) await stop();
});

const PENDING = { environment_id: 'env_rb_1', environment_version_id: 'envv_1', provider_id: 'prov_1', ma_environment_id: null };
const selfHostedQueues = (fake: { environments: Map<string, { config: unknown }> }) =>
  [...fake.environments.entries()].filter(([, environment]) =>
    (environment.config as { type?: string }).type === 'self_hosted').map(([id]) => id);

it('proactive_sync_creates_queue_once_across_replicas', async () => {
  const h = await coordinatorHarness();
  stops.push(() => h.fake.stop());
  h.api.pending.push({ ...PENDING });
  const a = createCoordinator(h.deps);
  const b = createCoordinator({ ...h.deps, owner: 'replica-b:8095' });
  stops.push(() => a.close(), () => b.close());
  // Both replicas sync on start, before either has recorded anything.
  a.start();
  b.start();
  await waitFor(() => h.api.environments.has('envv_1/prov_1'), 'the recorded queue');
  await Promise.all([a.syncEnvironments(), b.syncEnvironments()]);

  const queues = selfHostedQueues(h.fake);
  expect(queues).toHaveLength(1);
  expect(h.api.calls.filter((call) => call === 'claimEnvironment envv_1')).toHaveLength(2);
  expect(h.api.environments.get('envv_1/prov_1')).toEqual({ provider_id: 'prov_1', ma_environment_id: queues[0],
    config_hash: environmentHash({ type: 'self_hosted' }), requires_environment_key: true });
  expect(h.fake.environments.get(queues[0]!)!.metadata).toMatchObject({ runbook_managed: 'true',
    runbook_environment_id: 'env_rb_1', runbook_environment_version_id: 'envv_1' });
  expect(h.api.audits.filter((entry) => entry.action === 'anthropic.environment_key_required')).toEqual([
    expect.objectContaining({ resource_id: 'env_rb_1', detail: { ma_environment_id: queues[0] } }),
  ]);
  // The Claude API key came from the provider-key route (the coordinator's platform resolver).
  expect(h.platforms).toContain('prov_1');

  // Later passes leave the live queue waiting for its key.
  await a.syncEnvironments();
  await b.syncEnvironments();
  expect(selfHostedQueues(h.fake)).toEqual(queues);
});

it('proactive_sync_replaces_an_archived_unbound_queue', async () => {
  const h = await coordinatorHarness();
  stops.push(() => h.fake.stop());
  const old = await claudeApiPlatform({ apiKey: 'fixture-api-key-never-in-bodies', baseURL: h.baseURL }).client()
    .beta.environments.create({ name: 'old', config: { type: 'self_hosted' } });
  await claudeApiPlatform({ apiKey: 'fixture-api-key-never-in-bodies', baseURL: h.baseURL }).client()
    .beta.environments.archive(old.id);
  h.api.pending.push({ ...PENDING, ma_environment_id: old.id });
  const coordinator = createCoordinator(h.deps);
  stops.push(() => coordinator.close());
  await coordinator.syncEnvironments();
  const replacement = h.api.environments.get('envv_1/prov_1')!;
  expect(replacement).toMatchObject({ requires_environment_key: true, replaces_ma_environment_id: old.id });
  expect(replacement.ma_environment_id).not.toBe(old.id);
  // Once bound, the queue leaves the pending list: nothing more is created.
  h.api.bound.add(replacement.ma_environment_id);
  await coordinator.syncEnvironments();
  expect(selfHostedQueues(h.fake)).toHaveLength(2);
});
