import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { expect, it, vi } from 'vitest';
import { FUNCTION_LIMIT_DEFAULTS, sourceDigest } from '@runbook/runner-shared/contracts/function';
import type { Config } from '@runbook/runner-shared/config';
import { HttpError } from '@runbook/runner-shared/http';
import { KubernetesSandboxBackend } from '../../sandbox-ctl/src/kubernetes.ts';
import { sandboxService } from '../../sandbox-ctl/src/server.ts';
import { ledgerRoutes } from '../src/ledger/routes.ts';
import { gatewayResources } from '../src/resources/gateway.ts';
import { scheduler } from '../src/scheduler/service.ts';
import { builtinFunctions, functionEnvironmentRoutes } from '../src/resources/function-environments.ts';

const pin = { environment_id: 'builtin:python@3.12', environment_version: 1, profile: 'python@3.12',
  release: '3.12.16', image_digest: 'sha256:' + 'b'.repeat(64) } as const;
const execution = { group_id: 'g', environment: pin, connections: {} };
const capability = { protocol_version: 1, project_id: 'p', purpose: { kind: 'published', version_id: 'version' },
  claim_id: 'claim', generation: 1, code_digest: 'a'.repeat(64), execution, deadline_ms: 0 } as const;

function grant(sub: string): GrantClaims {
  const deadline_ms = Date.now() + 30_000;
  return {
    iss: 'https://core.example', aud: 'runner:r', sub, kind: 'capability',
    claim_id: 'claim', generation: 1, runner_id: 'r', group_id: 'g', agent_id: 'function', agent_version: 'function',
    project_id: 'p', destructive: false, network: [], connections: [], model_profile: null, max_tokens: null,
    timeout_ms: 30_000, step_deadline_ms: deadline_ms, iat: Math.floor(Date.now() / 1000),
    exp: Math.floor(deadline_ms / 1000), jti: 'token', function: { ...capability, deadline_ms },
  };
}

it('admits deprecated pins, preserves retirement, and refuses mutable runtime images', () => {
  const image = 'registry.example/runtime@' + pin.image_digest;
  const runtime = { profile: pin.profile, release: pin.release, interpreter_path: '/usr/local/bin/python3' };
  const entry = { name: pin.profile, image, pin, runtime, status: 'deprecated', replacement: 'python@3.13', removal_at: '2027-02-01' };
  expect(builtinFunctions(JSON.stringify([entry]))).toMatchObject([{ status: 'deprecated' }]);
  expect(builtinFunctions(JSON.stringify([{ ...entry, status: 'retired' }]))).toMatchObject([{ status: 'retired' }]);
  expect(() => builtinFunctions(JSON.stringify([{ ...entry, image: 'registry.example/runtime:latest' }]))).toThrow();
});

it.skipIf(!hasTestDatabase)('uses registry approval and exact versions for function Environments', async () => {
  const db = await createTestDatabase();
  const api = db.pool('api');
  const claims = grant('s1');
  const image = 'registry.example/runtime@' + pin.image_digest;
  const runtime = { profile: pin.profile, release: pin.release, interpreter_path: '/usr/local/bin/python3' };
  const scope = { ...execution, environment_name: 'custom', environment: { ...pin, environment_id: 'custom' } };
  const routes = functionEnvironmentRoutes(api, 'org', { verifyCapability: async () => ({ ...claims,
    function: { ...capability, execution: scope },
  }) });
  const resolve = () => routes[1]!.handle({ caller: 'sandbox-ctl', params: {}, body: { capability: 'token' } });
  try {
    await db.admin().query("INSERT INTO environments(id,org_id,name) VALUES ('custom','org','custom')");
    await db.admin().query(`INSERT INTO environment_versions(id,environment_id,version,config,image_digest)
      VALUES ('version','custom',1,$1,$2)`, [{ image, function_runtime: runtime, timeout_s: 5, size: 'small', egress: [] }, image]);
    await expect(resolve()).rejects.toMatchObject({ code: 'sandbox.function_environment_retired' });
    await db.admin().query(`INSERT INTO environment_registries(org_id,registries) VALUES ('org','["registry.example"]')`);
    await expect(resolve()).resolves.toEqual({ body: { image, runtime, timeout_s: 5, egress: [], vcpu: 0.5 } });
    await db.admin().query("UPDATE environments SET deleted_at=now() WHERE id='custom'");
    await expect(resolve()).rejects.toMatchObject({ code: 'sandbox.function_environment_retired' });
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('rejects old workers, meters compute only, and refuses an exhausted project quota', async () => {
  const db = await createTestDatabase();
  const pool = db.pool('scheduler');
  const items = ['s1', 's2', 's3'].map((step_run_id) => ({
    step_run_id, execution_id: 'execution', project_id: 'p', agent_id: 'function',
    kind: 'function', function: execution, ready_at: Date.now(), max_cost_usd: 1,
  }));
  vi.stubGlobal('fetch', async (input: string) => input.includes('/ready') ? Response.json({ items }) : new Response(null, { status: 204 }));
  const verifyCapability = async (token: string) => {
    const claims = grant(token);
    return token === 's2' ? { ...claims, function: { ...claims.function!,
      purpose: { kind: 'draft_test' as const, draft_digest: 'c'.repeat(64) } } } : claims;
  };
  const schedulerRoutes = scheduler({ db: pool, coreUrl: 'https://core.example', installId: 'install',
    token: 'dir', orgId: 'org', verifier: { verifyCapability } }).routes;
  const [admit, heartbeat] = [schedulerRoutes[0]!, schedulerRoutes.find(({ path }) => path.endsWith('/heartbeat'))!];
  const ledger = ledgerRoutes(pool, { verifyCapability } as never, 'org', () => {});
  const reserve = (capability: string) => ledger[0]!.handle({
    caller: 'sandbox-ctl', params: {}, body: { capability, kind: 'compute', amount_usd: 0.01, function_hold: { vcpu_seconds: 300, gib_seconds: 150 } },
  });
  try {
    await db.admin().query(`INSERT INTO groups(group_id,name,projects) VALUES ('g','group','["p"]')`);
    await db.admin().query("INSERT INTO runners(runner_id,group_id,name,capacity) VALUES ('r','g','runner',4)");
    const caller = { caller: 'worker', runnerId: 'r', params: {} } as const;
    expect((await admit.handle({ ...caller, body: { free_slots: 4 } })).body).toEqual({ items: [] });
    const admitted = await admit.handle({ ...caller, body: { free_slots: 4, function_protocol_version: 1 } });
    const slots = (admitted.body as { items: { slot_id: string; step_run_id: string }[] }).items;
    expect(slots.map(({ step_run_id }) => step_run_id)).toEqual(['s1', 's2']);
    for (const slot of slots) {
      const renewed = await heartbeat.handle({ ...caller, params: { slot_id: slot.slot_id }, body: { capability: slot.step_run_id } });
      expect(renewed.status).toBe(204);
    }
    const first = await reserve('s1');
    expect(first.body).toHaveProperty('reservation_id');
    // A retried create gets its claim's hold back, not a quota refusal.
    expect(await reserve('s1')).toEqual(first);
    const s1Claims = grant('s1');
    const refreshed = ledgerRoutes(pool, { verifyCapability: async () => s1Claims } as never, 'org', () => {});
    await expect(refreshed[0]!.handle({ caller: 'sandbox-ctl', params: {}, body: { capability: 'another-token', kind: 'compute',
      amount_usd: 0.01, function_hold: { vcpu_seconds: 300, gib_seconds: 150 } } })).rejects.toMatchObject({ status: 409, code: 'ledger.compute_hold_used' });
    // Populate sixteen prior 295-second attempts (4720 seconds).
    await db.admin().query(`INSERT INTO ledger_reservations(id,step_run_id,group_id,runner_id,bucket_ids,kind,amount_usd,status,slot_id)
      SELECT 'old-' || n, 'old', 'g', 'r', '[]', 'compute', 0, 'settled', $1 FROM generate_series(1,16) n`, [slots[0]!.slot_id]);
    await db.admin().query(`INSERT INTO usage_events(step_run_id,group_id,runner_id,project_id,agent_id,kind,vcpu_seconds,reservation_id)
      SELECT 'old', 'g', 'r', 'p', 'function', 'compute', 295, 'old-' || n FROM generate_series(1,16) n`);
    await ledger[1]!.handle({ caller: 'sandbox-ctl', params: {}, body: {
      capability: 's1', reservation_id: (first.body as { reservation_id: string }).reservation_id, actual_usd: 0.01,
      usage: { vcpu_seconds: 1, gib_seconds: 0.5 },
    } });
    await expect(reserve('s1')).rejects.toMatchObject({ status: 409, code: 'ledger.compute_hold_used' });
    // A draft starting on the same day sees the published work's usage.
    expect(await reserve('s2')).toMatchObject({ status: 402, body: { level: 'function_quota' } });
    await db.admin().query("UPDATE usage_events SET vcpu_seconds=200 WHERE step_run_id='old'");
    const draft = await reserve('s2');
    expect(draft.body).toHaveProperty('reservation_id');
    // Once a running draft owns the remaining compute allowance, a
    // published attempt cannot reserve those same seconds.
    await db.admin().query("UPDATE usage_events SET vcpu_seconds=280 WHERE step_run_id='old'");
    await db.admin().query("UPDATE slots SET released_at=now() WHERE step_run_id='s1'");
    items.shift();
    const more = await admit.handle({ ...caller, body: { free_slots: 4, function_protocol_version: 1 } });
    const next = (more.body as { items: { slot_id: string; step_run_id: string }[] }).items.find(({ step_run_id }) => step_run_id === 's3')!;
    expect((await heartbeat.handle({ ...caller, params: { slot_id: next.slot_id }, body: { capability: 's3' } })).status).toBe(204);
    expect(await reserve('s3')).toMatchObject({ status: 402, body: { level: 'function_quota' } });
    // The policy sets the quotas and a group overrides them. Eighteen holds started today.
    await db.admin().query(`UPDATE groups SET function_limits='{"vcpu_seconds_per_day":20000,"starts_per_day":18}'`);
    expect(await reserve('s3')).toMatchObject({ status: 402, body: { level: 'function_quota' } });
    await db.admin().query(`UPDATE policy SET function_limits='{"starts_per_day":19,"egress_requests":8}'`);
    await db.admin().query(`UPDATE groups SET function_limits='{"vcpu_seconds_per_day":20000}'`);
    expect((await reserve('s3')).body).toHaveProperty('reservation_id');
    const egress = gatewayResources(db.pool('api'), { verifyCapability }, 'org').find(({ path }) => path === '/internal/egress/policy')!;
    expect((await egress.handle({ caller: 'gateway', params: {}, body: { capability: 's3' } })).body).toMatchObject({
      functionLimits: { ...FUNCTION_LIMIT_DEFAULTS, starts_per_day: 19, vcpu_seconds_per_day: 20000, egress_requests: 8 },
    });
    expect((await pool.query('SELECT kind,input_tokens,output_tokens FROM usage_events WHERE step_run_id=\'s1\'')).rows)
      .toEqual([{ kind: 'compute', input_tokens: '0', output_tokens: '0' }]);
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('lets a retried sandbox creation take a fresh compute hold when the first sandbox never started', async () => {
  const db = await createTestDatabase();
  const pool = db.pool('scheduler');
  const source = 'print(1)';
  const claims = grant('s1');
  claims.function = { ...claims.function!, code_digest: sourceDigest(source) };
  const verifier = { verifyCapability: async () => claims };
  const ledger = ledgerRoutes(pool, verifier as never, 'org', () => {});
  const runtime = { profile: pin.profile, release: pin.release, interpreter_path: '/usr/local/bin/python3' };
  const item = { step_run_id: 's1', execution_id: 'execution', project_id: 'p', agent_id: 'function',
    kind: 'function', function: execution, ready_at: Date.now(), max_cost_usd: 1 };
  vi.stubGlobal('fetch', async (url: string, init?: RequestInit) => {
    const path = new URL(url).pathname;
    if (path.endsWith('/ready')) return Response.json({ items: [item] });
    if (path === '/internal/functions/environment') {
      return Response.json({ image: `registry.example/python@${pin.image_digest}`, runtime, timeout_s: 300, egress: null, vcpu: 1 });
    }
    if (path === '/internal/compute/rates') return Response.json({ vcpu_per_second_usd: 0.0001, gib_per_second_usd: 0, timeout_s: 30 });
    const route = { '/internal/ledger/reserve': ledger[0], '/internal/ledger/settle': ledger[1] }[path];
    if (route) {
      try {
        const reply = await route.handle({ caller: 'sandbox-ctl', params: {}, body: JSON.parse(String(init!.body)) });
        return reply.status === 204 ? new Response(null, { status: 204 }) : Response.json(reply.body, { status: reply.status ?? 200 });
      } catch (error) {
        if (!(error instanceof HttpError)) throw error;
        return Response.json({ error: { code: error.code } }, { status: error.status });
      }
    }
    return new Response(null, { status: 204 });
  });
  // A Kubernetes backend whose first pod fails before it reaches a node.
  let starts = 0;
  let notifyLaunch!: () => void;
  let resume!: () => void;
  const launched = new Promise<void>(resolve => { notifyLaunch = resolve; });
  const resumed = new Promise<void>(resolve => { resume = resolve; });
  const backend = Object.create(KubernetesSandboxBackend.prototype) as KubernetesSandboxBackend;
  Object.assign(backend, {
    allocateNetwork: async (id: string) => ({ id }),
    destroy: async () => undefined,
    async start(id: string, network: { id: string }, _size: string, provision: () => Promise<unknown>, _timeoutMs: number,
      _claims: unknown, _signal: AbortSignal, onRunning: (resources: { vcpu: number; gib: number }, at: number) => void) {
      if (++starts === 1) throw new Error('image pull failed');
      const at = Date.now() - 1000;
      onRunning({ vcpu: 0.5, gib: 0.5 }, at);
      if (starts === 2) {
        notifyLaunch();
        await resumed;
      }
      await provision();
      return { id, containerId: 'uid', network, listener: { proxy_url: '', listener_secret: '', ca_pem: '' },
        resources: { vcpu: 0.5, gib: 0.5 }, startedAt: at };
    },
  });
  const config: Config = { role: 'sandbox-ctl', listen: { host: '127.0.0.1', port: 0 }, inboundTokens: {}, outboundTokens: {},
    urls: { vault: 'http://vault', gateway: 'http://gateway', api: 'http://api' } };
  const service = sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
  const create = () => service.routes.find((r) => r.method === 'POST' && r.path === '/internal/functions')!.handle({
    caller: 'worker', runnerId: 'r', params: {}, body: { capability: 's1', source, stdin: JSON.stringify({ inputs: {}, operation: null }) },
  });
  const holds = async () => (await pool.query<{ status: string }>(
    "SELECT status FROM ledger_reservations WHERE kind='compute' ORDER BY created_at, id")).rows.map(({ status }) => status);
  try {
    await db.admin().query(`INSERT INTO groups(group_id,name,projects) VALUES ('g','group','["p"]')`);
    await db.admin().query("INSERT INTO runners(runner_id,group_id,name,capacity) VALUES ('r','g','runner',4)");
    const schedulerRoutes = scheduler({ db: pool, coreUrl: 'https://core.example', installId: 'install',
      token: 'dir', orgId: 'org', verifier }).routes;
    const caller = { caller: 'worker', runnerId: 'r', params: {} } as const;
    const admitted = await schedulerRoutes[0]!.handle({ ...caller, body: { free_slots: 1, function_protocol_version: 1 } });
    const [slot] = (admitted.body as { items: { slot_id: string }[] }).items;
    const heartbeat = schedulerRoutes.find(({ path }) => path.endsWith('/heartbeat'))!;
    expect((await heartbeat.handle({ ...caller, params: { slot_id: slot!.slot_id }, body: { capability: 's1' } })).status).toBe(204);

    // The worker's platform retry: the first creation fails before the pod
    // starts, so its hold is released and the second creation gets a new one.
    await expect(create()).rejects.toMatchObject({ status: 503, code: 'sandbox.unavailable' });
    expect(await holds()).toEqual(['released']);
    const pending = create();
    await launched;
    expect(await holds()).toEqual(['released', 'reserved']);
    // A crash after the pod was launched but before the response loses
    // the controller's in-memory map. A replacement must never start it again.
    const replacement = sandboxService(backend, config, verifier, () => {}, { kubernetes: true });
    const retry = replacement.routes.find(r => r.path === '/internal/functions')!;
    try {
      await expect(retry.handle({ caller: 'worker', runnerId: 'r', params: {},
        body: { capability: 's1', source, stdin: JSON.stringify({ inputs: {}, operation: null }) },
      })).rejects.toMatchObject({ status: 409, code: 'sandbox.compute_hold_used' });
      expect(starts).toBe(2);
    } finally {
      resume();
      await expect(pending).resolves.toMatchObject({ status: 201 });
      for (const entry of replacement.live.values()) clearTimeout(entry.timer);
    }
    // The released hold is neither spend nor a function start.
    expect((await pool.query("SELECT count(*)::int AS n FROM usage_events WHERE kind='compute'")).rows).toEqual([{ n: 0 }]);

    // Once a sandbox ran, the claim's hold is used: another creation is a
    // definite refusal the worker does not retry.
    const entry = [...service.live.values()][0]!;
    await service.destroy(entry);
    expect(await holds()).toEqual(['released', 'settled']);
    await expect(create()).rejects.toMatchObject({ status: 409, code: 'sandbox.compute_hold_used' });
    expect(starts).toBe(2);
  } finally {
    for (const entry of service.live.values()) clearTimeout(entry.timer);
    vi.unstubAllGlobals();
    await db.drop();
  }
});
