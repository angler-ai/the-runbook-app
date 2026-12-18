import { expect, it } from 'vitest';
import type { Config } from '@runbook/runner-shared/config';
import { workerClients } from '@runbook/runner-shared/agent/clients';
import { anthropicApi } from '@runbook/runner-anthropic/runner-api';
import type { AnthropicSessionRow, InternalRequestOptions } from '@runbook/runner-anthropic/types';

type Call = { process: string; route: string; options: InternalRequestOptions | undefined };

function recorder(reply: (call: Call) => unknown = () => undefined) {
  const calls: Call[] = [];
  const request = async <T>(process: 'api' | 'vault' | 'gateway' | 'sandbox-ctl', route: string,
    options?: InternalRequestOptions): Promise<T> => {
    const call = { process, route, options };
    calls.push(call);
    return reply(call) as T;
  };
  return { calls, request };
}

const ROW: AnthropicSessionRow = {
  step_run_id: 'sr 1', claim_id: 'cl_1', generation: 2, session_id: 'sesn_1', provider_id: 'prov_1', ma_agent_id: 'agent_1',
  ma_version: 2, ma_environment_id: 'env_1', owner: '10.0.0.1:8080', status: 'running', last_event_id: null,
  budget_cents: 50, list_cost_cents: null, sandbox_id: null, reservation_id: 'res_1', created_at_ms: 1, ended_at_ms: null,
};

it('each_method_calls_its_internal_route', async () => {
  const { calls, request } = recorder(({ route }) => (
    route.includes('/sessions/stale') || route.includes('/sessions/expired') || route.endsWith('/supersede')
      ? { sessions: [ROW] } : undefined));
  const api = anthropicApi(request);
  await api.step('sr_1', 'cl_1', 'grant', 'deep');
  await api.step('sr_1', 'cl_1', 'grant');
  await api.recordAgent('agv/1', { provider_id: 'prov_1', ma_agent_id: 'agent_1', ma_version: 2, config_hash: 'h' });
  await api.recordEnvironment('envv_1', { provider_id: 'prov_1', ma_environment_id: 'env_1', config_hash: 'h' });
  await api.putSession(ROW);
  await api.claimOwner('sr 1', { claim_id: 'cl_1', owner: 'b:8095', expected_owner: 'a:8095', stale_after_ms: 30_000 });
  expect(await api.supersedeSessions('sr 1', { claim_id: 'cl_2', owner: 'b:8095' })).toEqual([ROW]);
  await api.markDeleted('sr 1', 'cl_1');
  expect(await api.staleSessions(30_000)).toEqual([ROW]);
  await api.sessionBySession('sesn_1');
  expect(await api.expiredSessions(86_400_000)).toEqual([ROW]);
  await api.expiredSessions(86_400_000, 'sesn_1');
  await api.settleSession('sr 1', { claim_id: 'cl_1', actual_usd: 0.42, usage: { input_tokens: 3 } });
  await api.reportState('rn_anthropic', { status: 'ready', running: 1, capacity: 4 });
  await api.audit({ action: 'anthropic.agent_drift_overwritten', resource_type: 'agent', resource_id: 'ag_1', detail: {} });

  expect(calls.map(({ process, route, options }) => [process, options?.method ?? 'POST', route, options?.body]))
    .toEqual([
      ['api', 'POST', '/internal/anthropic/step', { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'grant', profile: 'deep' }],
      ['api', 'POST', '/internal/anthropic/step', { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'grant' }],
      ['api', 'PUT', '/internal/anthropic/agents/agv%2F1',
        { provider_id: 'prov_1', ma_agent_id: 'agent_1', ma_version: 2, config_hash: 'h' }],
      ['api', 'PUT', '/internal/anthropic/environments/envv_1',
        { provider_id: 'prov_1', ma_environment_id: 'env_1', config_hash: 'h' }],
      ['api', 'PUT', '/internal/anthropic/sessions/sr%201', ROW],
      ['api', 'POST', '/internal/anthropic/sessions/sr%201/claim-owner',
        { claim_id: 'cl_1', owner: 'b:8095', expected_owner: 'a:8095', stale_after_ms: 30_000 }],
      ['api', 'POST', '/internal/anthropic/sessions/sr%201/supersede', { claim_id: 'cl_2', owner: 'b:8095' }],
      ['api', 'POST', '/internal/anthropic/sessions/sr%201/deleted', { claim_id: 'cl_1' }],
      ['api', 'GET', '/internal/anthropic/sessions/stale?owner_older_than_ms=30000', undefined],
      ['api', 'GET', '/internal/anthropic/sessions/by-session/sesn_1', undefined],
      ['api', 'GET', '/internal/anthropic/sessions/expired?older_than_ms=86400000', undefined],
      ['api', 'GET', '/internal/anthropic/sessions/expired?older_than_ms=86400000&after_session_id=sesn_1', undefined],
      ['api', 'POST', '/internal/anthropic/sessions/sr%201/settle',
        { claim_id: 'cl_1', actual_usd: 0.42, usage: { input_tokens: 3 } }],
      ['api', 'POST', '/internal/runners/rn_anthropic/state', { status: 'ready', running: 1, capacity: 4 }],
      ['api', 'POST', '/internal/anthropic/audit',
        { action: 'anthropic.agent_drift_overwritten', resource_type: 'agent', resource_id: 'ag_1', detail: {} }],
    ]);
});

it('unknown_session_is_null', async () => {
  const { calls, request } = recorder();
  expect(await anthropicApi(request).sessionBySession('sesn_missing')).toBeNull();
  expect(calls[0]!.options).toMatchObject({ method: 'GET', ignoreMissing: true });
});

it('claim_environment_maps_409_to_null', async () => {
  // runner-api through the worker's real request client: a won claim, a lost one (409), and other failures.
  const replies = [
    Response.json({ claim_id: 'claim_1' }),
    Response.json({ error: { code: 'anthropic.environment_claimed', message: 'another replica is creating the queue' } },
      { status: 409 }),
    Response.json({ error: { code: 'anthropic.denied', message: 'denied' } }, { status: 403 }),
    new Response(null, { status: 204 }),
  ];
  const seen: { method: string; url: string; body: unknown }[] = [];
  const fetcher = (async (url: string | URL, init?: RequestInit) => {
    seen.push({ method: init?.method ?? 'GET', url: String(url), body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return replies.shift()!;
  }) as typeof fetch;
  const config = { coreUrl: 'https://core.invalid', coreToken: 'core-token', runnerId: 'rn_anthropic',
    urls: { api: 'http://api.invalid' }, outboundTokens: { api: 'api-token' } } as unknown as Config;
  const api = anthropicApi(workerClients(config, fetcher).request);
  const body = { provider_id: 'prov_1', expected_ma_environment_id: null };
  expect(await api.claimEnvironment('envv/1', body)).toBe('claim_1');
  expect(await api.claimEnvironment('envv/1', body)).toBeNull();
  await expect(api.claimEnvironment('envv/1', body)).rejects.toMatchObject({ status: 403, code: 'anthropic.denied' });
  await api.releaseEnvironmentClaim('envv/1', 'prov 1', 'claim_1');
  expect(seen).toEqual([
    ...Array.from({ length: 3 }, () => ({ method: 'POST', url: 'http://api.invalid/internal/anthropic/environments/envv%2F1/claim',
      body })),
    { method: 'DELETE', url: 'http://api.invalid/internal/anthropic/environments/envv%2F1/claim?provider_id=prov%201&claim_id=claim_1',
      body: undefined },
  ]);
});

it('names the cap period of a ledger refusal, so a session stops with limit:<level>:<period>', async () => {
  const replies = [
    Response.json({ level: 'environment', period: 'day' }, { status: 402 }),
    Response.json({ level: 'step', period: 'step' }, { status: 402 }),
    Response.json({ level: 'not-a-level', period: 'day' }, { status: 402 }),
  ];
  const fetcher = (async () => replies.shift()!) as unknown as typeof fetch;
  const config = { coreUrl: 'https://core.invalid', coreToken: 'core-token', runnerId: 'rn_anthropic',
    urls: { api: 'http://api.invalid' }, outboundTokens: { api: 'api-token' } } as unknown as Config;
  const { request } = workerClients(config, fetcher);
  for (const level of ['environment:day', 'step', 'not-a-level']) {
    await expect(request('api', '/internal/ledger/reserve', { body: {} })).rejects.toMatchObject({ status: 402, level });
  }
});
