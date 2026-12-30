import { once } from 'node:events';
import { createJsonServer } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';

import { expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { RunnerEntry } from '@runbook/runner-shared/config';
import { RUNNER_VERSION } from '@runbook/runner-shared/version';
import { RunnerStates, sendInstallationHeartbeat } from '../src/installation-heartbeat.ts';
import { functionBindingsForProject } from '../src/resources/gateway.ts';

const NATIVE: RunnerEntry = { id: 'runner_test', group_id: 'rg_native', kind: 'native', worker_url: 'http://worker', capacity: 2 };
const ANTHROPIC: RunnerEntry = { id: 'rn_anthropic', group_id: 'rg_anthropic', kind: 'anthropic', capacity: 20 };

it('reports installed runner capacity and leases, tolerating one failed worker probe', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [{ runner_id: 'runner_test', running: 1 }] });
  const fetcher = vi.fn<typeof fetch>()
    .mockResolvedValueOnce(new Response(null, { status: 404 }))
    .mockResolvedValueOnce(new Response(null, { status: 204 }))
    .mockRejectedValueOnce(new Error('worker unreachable'))
    .mockResolvedValueOnce(new Response(null, { status: 204 }));
  for (const status of ['ready', 'unobserved']) {
    await sendInstallationHeartbeat({
      coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', runners: [NATIVE], states: new RunnerStates(),
      pool: { query } as unknown as pg.Pool, fetch: fetcher,
    });
    expect(fetcher).toHaveBeenLastCalledWith('http://core/v1/runner-installs/ri_test/heartbeat',
      expect.objectContaining({
        method: 'POST',
        headers: expect.objectContaining({ authorization: 'Bearer test-token' }),
        body: JSON.stringify({ config_review_v1: true, version: RUNNER_VERSION,
          runners: [{ id: 'runner_test', status, capacity: 2, running: 1, version: RUNNER_VERSION,
            ...(status === 'ready' && { function_restrictions: { withdrawn: true } }) }] }),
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
    { id: 'runner_test', status: 'ready', capacity: 2, running: 1, version, function_restrictions: { withdrawn: true } },
    { id: 'rn_anthropic', status: 'offline', capacity: 20, running: 3, version },
  ]);
  states.report('rn_anthropic', { status: 'ready', running: 4, capacity: 16, decision_contract: 1 }, 2_000);
  expect((await beat(3_000)).runners).toEqual([
    { id: 'runner_test', status: 'ready', capacity: 2, running: 1, version, function_restrictions: { withdrawn: true } },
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
    { id: NATIVE.id, status: 'ready', capacity: 2, running: 0, version: RUNNER_VERSION, function_restrictions: { withdrawn: true },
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
    const { bindingHash } = await import('@runbook/runner-shared/binding');
    const hash = bindingHash('secret', binding);
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,binding,binding_hash,label,sharing,delivery,status)
      VALUES ('credential','org','lookup','secret',$1,$2,'read',
        '{"projects":["p"]}','["proxy"]','active')`, [binding, hash]);
    // Without JSON body auth the second lookup credential is ineligible.
    const body = { ...binding, auth_placement: { type: 'json_body' } };
    await db.admin().query(`INSERT INTO credentials(id,org_id,scope,project_id,name,type,binding,binding_hash,label,sharing,delivery,status)
      VALUES ('body','org','project','p','lookup','secret',$1,decode(repeat('b',64),'hex'),'read',
        '{"projects":["p"]}','["proxy"]','active')`, [body]);
    let supporting = true;
    let probing = true;
    let reachable = true;
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.hostname === 'core') return new Response(null, {
        status: 204, headers: supporting ? { 'runbook-binding-comparison': '1' } : {},
      });
      if (url.hostname === 'worker' && !reachable) throw new Error('timeout');
      if (url.pathname === '/health/function') {
        if (!probing) return new Response(null, { status: 503 });
        return Response.json({ protocol_version: 1, environments: [environment], catalog: [] });
      }
      return new Response(null, { status: 204, headers: { 'runbook-function-protocol': '1' } });
    });
    const states = new RunnerStates();
    const beat = async (observations = states) => {
      await sendInstallationHeartbeat({
        coreUrl: 'http://core', installId: 'ri_test', token: 'test-token',
        runners: [NATIVE], states: observations, pool, fetch: fetcher,
        functionDirectory: { pool, orgId: 'org' },
      });
      return JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0];
    };
    expect((await beat()).functions.bindings).toEqual({ p: { lookup: {
      pin: { connection_id: 'credential', fingerprint: hash.toString('hex'), privilege: 'read', permits_mutation: false },
      rules: binding,
    } } });
    supporting = false;
    expect((await beat()).functions.bindings.p.lookup.rules._comparison).toMatchObject({ version: 1 });
    expect((await beat()).functions.bindings.p.lookup.rules).toEqual(binding);
    probing = false;
    expect((await beat()).function_restrictions.bindings.p.lookup.connection_id).toBe('credential');
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,binding,binding_hash,label,sharing,delivery,status)
      SELECT 'body-' || n,'org','extra-' || n,'secret',$1,decode(repeat('c',64),'hex'),'read',
        '{"projects":["p"]}','["proxy"]','active' FROM generate_series(1,101) n`, [body]);
    expect((await beat()).function_restrictions.bindings.p.lookup.connection_id).toBe('credential');
    const cold = await beat(new RunnerStates());
    expect(cold.function_error).toBeUndefined();
    expect(cold.function_restrictions?.bindings).toBeUndefined();
    await db.admin().query("UPDATE credentials SET status='revoked' WHERE id='credential'");
    expect((await beat()).function_restrictions.bindings).toEqual({});
    reachable = false;
    expect(await beat()).toMatchObject({ status: 'unobserved', function_restrictions: { bindings: {} } });
    expect(await beat()).toMatchObject({ status: 'unobserved' });
    reachable = true;
    probing = true;
    expect((await beat()).functions.bindings).toEqual({});
  } finally {
    await db.drop();
  }
});

it('omits unprobed functions on restart and after one failed worker or binding probe', async () => {
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const onDegraded = vi.fn();
  const environment = { environment_id: 'builtin:node@26', environment_version: 1, profile: 'node@26',
    release: '26.8.1', image_digest: 'sha256:' + 'b'.repeat(64) };
  const functions = { protocol_version: 1, environments: [environment], catalog: [] };
  const states = new RunnerStates();
  for (const failure of ['restart', 'none', 'probe', 'bindings', 'none']) {
    const fetcher = vi.fn<typeof fetch>(async (input) => {
      const url = new URL(String(input));
      if (url.pathname === '/health/function') return failure === 'none' || failure === 'bindings'
        ? Response.json(functions) : new Response(null, { status: 503 });
      return new Response(null, { status: 204, headers: { 'runbook-function-protocol': '1' } });
    });
    const directory = vi.fn().mockResolvedValueOnce({ rows: [{ group_id: 'rg_native', projects: ['p'] }] });
    if (failure === 'bindings') directory.mockRejectedValueOnce(new Error('failed lookup'));
    else directory.mockResolvedValue({ rows: [] });
    const options = { coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', states, runners: [NATIVE],
      pool: { query } as unknown as pg.Pool, fetch: fetcher, onDegraded,
      functionDirectory: { pool: { query: directory } as unknown as pg.Pool, orgId: 'org' } };
    await sendInstallationHeartbeat(options);
    const entry = JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0];
    if (failure === 'none') expect(entry.functions).toEqual({ ...functions, bindings: {} });
    else expect(entry.functions).toBeUndefined();
  }
  expect(onDegraded).toHaveBeenCalledTimes(3);
});

it('defers repeated worker failures to the core, and withdraws an unsupported protocol immediately', async () => {
  const states = new RunnerStates();
  const query = vi.fn().mockResolvedValue({ rows: [] });
  const beat = async (reachable: boolean, status = 204) => {
    const fetcher = vi.fn<typeof fetch>(async (url) => {
      if (String(url).startsWith('http://worker')) {
        if (!reachable) throw new Error('timeout');
        return new Response(null, { status });
      }
      return new Response(null, { status: 204 });
    });
    await sendInstallationHeartbeat({ coreUrl: 'http://core', installId: 'ri_test', token: 'token',
      runners: [NATIVE], states, pool: { query } as unknown as pg.Pool, fetch: fetcher });
    return JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0];
  };
  expect(await beat(false)).toMatchObject({ status: 'unobserved' });
  expect(await beat(false)).toMatchObject({ status: 'unobserved' });
  expect(await beat(true)).toMatchObject({ status: 'ready', function_restrictions: { withdrawn: true } });
  expect(await beat(true, 429)).toMatchObject({ status: 'unobserved' });
});

it.each([
  [101, 1, 0, 'projects_100'],
  [1, 101, 0, 'bindings_100'],
  [1, 1, 256 * 1024, 'capability_256_kib'],
] as const)('identifies a function limit (%i projects, %i bindings, %i extra bytes)', async (projects, count, bytes, code) => {
  const onLimit = vi.fn();
  const rows = Array.from({ length: count }, (_, i) => ({
    id: 'id' + i, name: 'binding' + i, label: 'read', fingerprint: 'a'.repeat(64),
    binding: { hosts: ['example.test'], request_policy: { version: 1, max_requests: 1,
      routes: [{ id: 'lookup', method: 'GET', path: '/lookup', effect: 'read' }] } },
  }));
  const directory = vi.fn().mockResolvedValueOnce({ rows: [{ group_id: 'rg_native',
    projects: Array.from({ length: projects }, (_, i) => 'p' + i) }] }).mockResolvedValue({ rows });
  const fetcher = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname === '/health/function'
    ? Response.json({ protocol_version: 1, environments: [{ environment_id: 'builtin:node@26', environment_version: 1,
      profile: 'node@26', release: '26.8.1', image_digest: 'sha256:' + 'b'.repeat(64) }], catalog: [], padding: 'x'.repeat(bytes) })
    : new Response(null, { status: 204, headers: { 'runbook-function-protocol': '1' } }));
  await sendInstallationHeartbeat({ coreUrl: 'http://core', installId: 'ri_test', token: 'token', states: new RunnerStates(),
    runners: [NATIVE], pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as pg.Pool,
    functionDirectory: { pool: { query: directory } as unknown as pg.Pool, orgId: 'org' }, fetch: fetcher, onLimit });
  expect(onLimit).toHaveBeenCalledWith('runner_test', code);
  const entry = JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0];
  expect(entry.function_error).toBe(code);
  expect(entry.functions).toBeUndefined();
});

it('withdraws disabled invocation support even while the sandbox probe fails', async () => {
  const worker = createJsonServer({ log: createLogger('worker'), routes: [], inboundTokens: {},
    invocationSupport: false, functionCapabilities: async () => { throw new Error('sandbox unavailable'); } });
  worker.listen(0, '127.0.0.1');
  await once(worker, 'listening');
  try {
    const address = worker.address();
    if (!address || typeof address === 'string') throw new Error('missing worker address');
    const worker_url = 'http://127.0.0.1:' + address.port;
    const fetcher = vi.fn<typeof fetch>((url, options) => String(url).startsWith(worker_url)
      ? fetch(url, options) : Promise.resolve(new Response(null, { status: 204 })));
    await sendInstallationHeartbeat({ coreUrl: 'http://core', installId: 'ri_test', token: 'token',
      runners: [{ ...NATIVE, worker_url }], states: new RunnerStates(),
      pool: { query: async () => ({ rows: [] }) } as unknown as pg.Pool, fetch: fetcher });
    expect(JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0])
      .toMatchObject({ status: 'ready', function_restrictions: { withdraw_invocations: true } });
  } finally {
    worker.close();
  }
});

it('leaves out only a connection whose request policy this release cannot read', async () => {
  const policy = { version: 1, max_requests: 1, routes: [{ id: 'lookup', method: 'GET', path: '/lookup', effect: 'read' }] };
  const row = (name: string, request_policy: unknown) => ({ id: name, name, label: 'read', fingerprint: 'a'.repeat(64),
    binding: { hosts: ['example.test'], request_policy } });
  const query = vi.fn().mockResolvedValue({ rows: [row('readable', policy), row('newer', { ...policy, version: 99 })] });
  const bindings = await functionBindingsForProject({ query } as unknown as pg.Pool, 'org', 'rg_native', 'p', false, true);
  expect(Object.keys(bindings)).toEqual(['readable']);
});

it('publishes AWS keys with their hosts and the read and write routes the gateway enforces', async () => {
  const binding = { type: 'aws-keys', regions: ['us-east-1'], services: ['logs'], hosts: ['logs.us-east-1.amazonaws.com'], groups: 'all' };
  const row = (name: string, label: string) => ({ id: name, name, type: 'aws-keys', label, fingerprint: 'a'.repeat(64), binding });
  const query = vi.fn().mockResolvedValue({ rows: [row('viewer', 'read'), row('operator', 'write')] });
  const bindings = await functionBindingsForProject({ query } as unknown as pg.Pool, 'org', 'rg_native', 'p', false, true);
  expect(bindings.viewer).toMatchObject({ pin: { privilege: 'read', permits_mutation: false },
    rules: { type: 'aws-keys', hosts: binding.hosts, regions: ['us-east-1'], services: ['logs'],
      request_policy: { routes: [{ id: 'aws-read', effect: 'read' }] } } });
  expect(bindings.operator).toMatchObject({ pin: { privilege: 'write', permits_mutation: true },
    rules: { request_policy: { routes: [{ id: 'aws-read' }, { id: 'aws-write', effect: 'write' }] } } });
});

it('commits every hidden binding input and omits comparisons without an exact canonical fingerprint',async()=>{
 const {bindingHash}=await import('@runbook/runner-shared/binding');
 const select=async(key:string,source:string,hosts:string[],valid=true)=>{
  const binding={hosts,secret_source:source,request_policy:{version:1,max_requests:1,routes:[{id:'lookup',method:'GET',path:'/lookup',effect:'read'}]}};
  const row={id:'id',type:'api-key',name:'key',label:'read',fingerprint:valid?bindingHash('api-key',binding).toString('hex'):'a'.repeat(64),binding};
  const query=vi.fn().mockResolvedValue({rows:[row]});
  const result=await functionBindingsForProject({query} as unknown as pg.Pool,'org','group','p',false,true,key);
  expect(JSON.stringify(result)).not.toContain(source);
  return (result.key!.rules._comparison as {remaining:string}|undefined)?.remaining;
 };
 const first=await select('epoch','private-reference',['a','b']);
 expect(first).toHaveLength(64);
 expect(await select('epoch','private-reference',['a'])).toBe(first);
 expect(await select('epoch','other-reference',['a'])).not.toBe(first);
 expect(await select('rotation','private-reference',['a'])).not.toBe(first);
 expect(await select('epoch','private-reference',['a'],false)).toBeUndefined();
});

it('reports the sandbox isolation the controller uses, beside the function capability', async () => {
  const functions = { protocol_version: 1, environments: [], catalog: [] };
  for (const [reported, expected] of [['standard', 'standard'], ['gvisor', 'gvisor'], ['other', undefined], [undefined, undefined]]) {
    const fetcher = vi.fn<typeof fetch>(async (input) => new URL(String(input)).pathname === '/health/function'
      ? Response.json({ ...functions, sandbox_isolation: reported })
      : new Response(null, { status: 204, headers: { 'runbook-function-protocol': '1' } }));
    await sendInstallationHeartbeat({ coreUrl: 'http://core', installId: 'ri_test', token: 'test-token', states: new RunnerStates(),
      runners: [NATIVE], pool: { query: vi.fn().mockResolvedValue({ rows: [] }) } as unknown as pg.Pool, fetch: fetcher });
    const entry = JSON.parse(fetcher.mock.lastCall?.[1]?.body as string).runners[0];
    expect(entry.sandbox_isolation).toBe(expected);
    expect(entry.functions).toEqual(functions);
  }
});
