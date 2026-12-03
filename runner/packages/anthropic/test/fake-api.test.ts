// The in-memory runner-api must refuse what the real routes refuse, so a
// coordinator test can't pass by claiming a live owner's session.
import { expect, it } from 'vitest';
import type { AnthropicSessionRow } from '@runbook/runner-anthropic/types';
import { FakeAnthropicApi } from '../test-utils/fake-api.ts';

const ROW: AnthropicSessionRow = {
  step_run_id: 'sr_1', claim_id: 'cl_1', generation: 1, session_id: 'sesn_1', provider_id: 'prov_1', ma_agent_id: 'agent_1',
  ma_version: 1, ma_environment_id: 'env_1', owner: 'replica-a:8095', status: 'running', last_event_id: null,
  budget_cents: 50, list_cost_cents: null, sandbox_id: null, reservation_id: null, created_at_ms: 0, ended_at_ms: null,
};

it('fake_claim_owner_mirrors_the_route', async () => {
  const api = new FakeAnthropicApi();
  let now = 1_000_000;
  api.now = () => now;
  await api.putSession({ ...ROW });
  const take = (owner: string, expected = 'replica-a:8095', stale = 30_000) =>
    api.claimOwner('sr_1', { claim_id: 'cl_1', owner, expected_owner: expected, stale_after_ms: stale });
  // The owner is live: refused, as is a window under the server's floor.
  await expect(take('replica-b:8095')).rejects.toMatchObject({ status: 409, code: 'anthropic.owner_conflict' });
  now += 31_000;
  await expect(take('replica-b:8095', 'replica-a:8095', 1_000))
    .rejects.toMatchObject({ status: 422, code: 'anthropic.stale_window_too_short' });
  // Stale and expected: taken over; the next racer sees a fresh, different owner.
  expect(await take('replica-b:8095')).toMatchObject({ owner: 'replica-b:8095' });
  await expect(take('replica-c:8095')).rejects.toMatchObject({ status: 409 });
  // The owner may re-claim at once; the old owner's writes are refused.
  expect(await take('replica-b:8095', 'replica-b:8095')).toMatchObject({ owner: 'replica-b:8095' });
  await expect(api.putSession({ ...ROW, owner: 'replica-a:8095' })).rejects.toMatchObject({ status: 409, code: 'anthropic.not_owner' });
  await api.putSession({ ...ROW, owner: 'replica-b:8095', generation: 2 });
  await expect(api.putSession({ ...ROW, owner: 'replica-b:8095', generation: 1 }))
    .rejects.toMatchObject({ status: 409, code: 'anthropic.stale_generation' });
  // A finished session isn't taken over.
  await api.putSession({ ...ROW, owner: 'replica-b:8095', generation: 2, status: 'ended', ended_at_ms: now });
  now += 60_000;
  await expect(take('replica-c:8095', 'replica-b:8095')).rejects.toMatchObject({ status: 409 });
  await expect(api.claimOwner('sr_missing', { claim_id: 'cl_1', owner: 'x', expected_owner: 'y', stale_after_ms: 30_000 }))
    .rejects.toMatchObject({ status: 404 });
});

it('fake_keeps_one_row_per_claim_and_supersedes_older_live_ones', async () => {
  const api = new FakeAnthropicApi();
  await api.putSession({ ...ROW });
  // The step is claimed again: the new claim's row stands beside the old one; a session belongs to one claim only.
  await api.putSession({ ...ROW, claim_id: 'cl_2', session_id: 'sesn_2', owner: 'replica-b:8095' });
  await expect(api.putSession({ ...ROW, claim_id: 'cl_3', session_id: 'sesn_1' }))
    .rejects.toMatchObject({ status: 409, code: 'anthropic.session_conflict' });
  expect(api.sessions.ofStep('sr_1').map(({ claim_id }) => claim_id)).toEqual(['cl_1', 'cl_2']);
  // The new claim takes the older live row over at once.
  expect(await api.supersedeSessions('sr_1', { claim_id: 'cl_2', owner: 'replica-b:8095' }))
    .toEqual([expect.objectContaining({ claim_id: 'cl_1', owner: 'replica-b:8095' })]);
  await expect(api.putSession({ ...ROW })).rejects.toMatchObject({ status: 409, code: 'anthropic.not_owner' });
  // Once it ended, nothing is left to supersede.
  await api.putSession({ ...ROW, owner: 'replica-b:8095', status: 'orphaned', ended_at_ms: 1 });
  expect(await api.supersedeSessions('sr_1', { claim_id: 'cl_2', owner: 'replica-b:8095' })).toEqual([]);
});
