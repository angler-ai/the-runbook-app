import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';

import { expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { RunnerEntry } from '@runbook/runner-shared/config';
import { RUNNER_VERSION } from '@runbook/runner-shared/version';
import { RunnerStates, sendInstallationHeartbeat } from '../src/installation-heartbeat.ts';

const NATIVE: RunnerEntry = { id: 'runner_test', group_id: 'rg_native', kind: 'native', worker_url: 'http://worker', capacity: 2 };
const ANTHROPIC: RunnerEntry = { id: 'rn_anthropic', group_id: 'rg_anthropic', kind: 'anthropic', capacity: 20 };

it('reports installed runner capacity and leases, marking an unreachable worker offline', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ runner_id: 'runner_test', running: 1 }] });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockRejectedValueOnce(new Error('worker unreachable'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  for (const status of ['ready', 'offline']) {
    await sendInstallationHeartbeat({
      coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', runners: [NATIVE], states: new RunnerStates(),
      pool: { query } as unknown as pg.Pool, fetch: fetcher,
    });
    expect(fetcher).toHaveBeenLastCalledWith('http://core/v1/runner-installs/ri_test/heartbeat',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'Bearer test-token' }),
        body: JSON.stringify({ version: RUNNER_VERSION,
          runners: [{ id: 'runner_test', status, capacity: 2, running: 1, version: RUNNER_VERSION }] }),
      }));
  }
  expect(query).toHaveBeenCalledWith(expect.objectContaining({ values: [['runner_test']] }));
});

it('heartbeats_every_configured_runner', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ runner_id: 'runner_test', running: 1 }, { runner_id: 'rn_anthropic', running: 3 }] });
  const fetcher = vi.fn<typeof fetch>(async () => new Response(null, { status: 204 }));
  const states = new RunnerStates();
  const beat = async (now: number) => {
    await sendInstallationHeartbeat({
      coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', states, now: () => now,
      // A native runner without a worker URL isn't runner-api's to report.
      runners: [NATIVE, ANTHROPIC, { id: 'rn_compose', group_id: 'rg_native', kind: 'native', capacity: 1 }],
      pool: { query } as unknown as pg.Pool, fetch: fetcher,
    });
    return JSON.parse(fetcher.mock.lastCall?.[1]?.body as string) as { runners: unknown[] };
  };
  const version = RUNNER_VERSION;
  // Before the coordinator reports, its runner is offline at its configured capacity.
  expect((await beat(1_000)).runners).toEqual([
    { id: 'runner_test', status: 'ready', capacity: 2, running: 1, version },
    { id: 'rn_anthropic', status: 'offline', capacity: 20, running: 3, version },
  ]);
  states.report('rn_anthropic', { status: 'ready', running: 4, capacity: 16, decision_contract: 1 }, 2_000);
  expect((await beat(3_000)).runners).toEqual([
    { id: 'runner_test', status: 'ready', capacity: 2, running: 1, version },
    { id: 'rn_anthropic', status: 'ready', running: 4, capacity: 16, decision_contract: 1, version },
  ]);
  // A state the coordinator stopped refreshing expires.
  expect((await beat(2_000 + 91_000)).runners)
    .toContainEqual({ id: 'rn_anthropic', status: 'offline', capacity: 20, running: 3, version });
  expect(fetcher).not.toHaveBeenCalledWith(expect.stringContaining('compose'), expect.anything());
});

it('reports_the_runner_release_from_its_package_version', async () => {
  // The core records a runner's version at join; the heartbeat carries the running release so an upgrade shows.
  const { readFile } = await import('node:fs/promises');
  const packageVersion = async (path: string) =>
    (JSON.parse(await readFile(new URL(path, import.meta.url), 'utf8')) as { version: string }).version;
  expect(RUNNER_VERSION).toBe(await packageVersion('../../../package.json'));
  expect(RUNNER_VERSION).toBe(await packageVersion('../../shared/package.json'));
  expect(RUNNER_VERSION).toMatch(/^[A-Za-z0-9_.+-]{1,64}$/);
});

it.each([undefined, 'worker', 'gateway', 'vault'])('advertises native decisions only when all three services support them (%s unavailable)', async (unavailable) => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const fetcher = vi.fn<typeof fetch>(async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/health/decision') {
      return new Response(null, { status: 204, headers: {
        'runbook-decision-contract': url.hostname === unavailable ? '2' : '1',
      } });
    }
    return new Response(null, { status: url.hostname === 'worker' ? 404 : 204 });
  });
  const states = new RunnerStates();
  states.report(ANTHROPIC.id, { status: 'ready', capacity: 20, running: 0, decision_contract: 1 });
  await sendInstallationHeartbeat({
    coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', states, runners: [NATIVE, ANTHROPIC],
    pool: { query } as unknown as pg.Pool, fetch: fetcher, gatewayUrl: 'http://gateway', vaultUrl: 'http://vault',
  });
  const { runners } = JSON.parse(fetcher.mock.lastCall?.[1]?.body as string);
  expect(runners).toEqual([
    { id: NATIVE.id, status: 'ready', capacity: 2, running: 0, version: RUNNER_VERSION,
      ...(unavailable === undefined && { decision_contract: 1 }) },
    { id: ANTHROPIC.id, status: 'ready', capacity: 20, running: 0, version: RUNNER_VERSION, decision_contract: 1 },
  ]);
  for (const service of ['worker', 'gateway', 'vault']) {
    expect(fetcher).toHaveBeenCalledWith(`http://${service}/health/decision`, expect.objectContaining({ redirect: 'error' }));
  }
});

it.skipIf(!hasTestDatabase)('advertises live function bindings for each allowed project', async () => {
  const db = await createTestDatabase();
  const pool = db.pool('api');
  const environment = {
    environment_id: 'builtin:node@26',
    environment_version: 1,
    profile: 'node@26',
    release: '26.8.1',
    image_digest: 'sha256:' + 'b'.repeat(64),
  };
  try {
    await db.admin().query("INSERT INTO groups(group_id, name, projects) VALUES ('rg_native','Native','[\"p\",\"q\"]')");
    await db.admin().query("INSERT INTO runners(runner_id,group_id,name,capacity) VALUES ('runner_test','rg_native','Native',2)");
    const binding = {
      hosts: ['provider.example'],
      request_policy: { version: 1, max_requests: 8, routes: [{ id: 'lookup', method: 'GET', path: '/lookup', effect: 'read' }] },
    };
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,binding,binding_hash,label,sharing,delivery,status)
      VALUES ('credential','org','lookup','secret',$1,decode(repeat('a',64),'hex'),'read',
        '{"projects":["p"]}','["proxy"]','active')`, [binding]);
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/health/function') {
        return Response.json({ protocol_version: 1, environments: [environment], catalog: [] });
      }
      return new Response(null, { status: 204, headers: { 'runbook-function-protocol': '1' } });
    });
    const beat = async () => {
      await sendInstallationHeartbeat({
        coreUrl: 'http://core', installId: 'ri_test', token: 'test-token',
        runners: [NATIVE], states: new RunnerStates(), pool, fetch: fetcher,
        functionDirectory: { pool, orgId: 'org' },
      });
      return JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0].functions.bindings;
    };
    expect(await beat()).toEqual({ p: { lookup: {
      pin: { connection_id: 'credential', fingerprint: 'a'.repeat(64), privilege: 'read', permits_mutation: false },
      rules: binding,
    } } });
    await db.admin().query("UPDATE credentials SET status='revoked' WHERE id='credential'");
    expect(await beat()).toEqual({});
  } finally {
    await db.drop();
  }
});
