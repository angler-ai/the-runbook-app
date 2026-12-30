import { expect, it, vi } from 'vitest';
import type { Environment } from '@runbook/runner-shared/contracts/environments';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { environmentConfig, installationImage, seedEnvironment } from '../src/resources/environments.ts';
import { publicResources } from '../src/resources/public.ts';
import { gatewayResources } from '../src/resources/gateway.ts';
import { reserve } from '../src/ledger/reserve.ts';
import { settle } from '../src/ledger/settle.ts';
import type { Budget } from '@runbook/runner-shared/contracts/budgets';

it.each(['PATH', 'HOME', 'HTTP_PROXY', 'NODE_OPTIONS', 'RUNBOOK_TEST', 'bad_name'])('refuses %s', (name) => {
  expect(() => environmentConfig({ env: { [name]: 'fixture' } })).toThrow('invalid or reserved');
});

it('checks secret shape, collisions and setup limits', () => {
  const fixture = 'ghp_' + 'X'.repeat(20);
  expect(() => environmentConfig({ env: { MY_TOKEN: fixture } })).toThrow('use a credential');
  expect(() => environmentConfig({ env: { TOKEN: 'placeholder' }, credential_env: { TOKEN: 'id' } })).toThrow('already defined');
  expect(() => environmentConfig({ setup_timeout_s: 601 })).toThrow('between 1 and 600');
  expect(environmentConfig({}).setup_timeout_s).toBe(120);
});

const claims = {
  session_hash: 'browser', org_id: 'org', org_role: 'owner', principal: 'human', scopes: ['runner:read', 'runner:admin'],
  project_roles: { p: 'admin' }, user_id: 'owner',
} as unknown as UserAssertionClaims;

it('environment_sandbox_mode_for_the_anthropic_runner', () => {
  // Absent means cloud; the native runner ignores it, so existing configs stay as they are.
  expect(environmentConfig({})).not.toHaveProperty('sandbox');
  expect(environmentConfig({ sandbox: 'cloud' })).toMatchObject({ sandbox: 'cloud' });
  expect(environmentConfig({ sandbox: 'self_hosted', environment_key_credential_id: 'cred_env_key' }))
    .toMatchObject({ sandbox: 'self_hosted', environment_key_credential_id: 'cred_env_key' });
  expect(() => environmentConfig({ sandbox: 'hosted' })).toThrow('sandbox');
  // An environment key belongs to a self-hosted environment only.
  expect(() => environmentConfig({ environment_key_credential_id: 'cred_env_key' })).toThrow('environment_key_credential_id');
  expect(() => environmentConfig({ sandbox: 'self_hosted', environment_key_credential_id: 'bad id' }))
    .toThrow('environment_key_credential_id');
  // Clearing the key or moving back to cloud.
  const hosted = environmentConfig({ sandbox: 'self_hosted', environment_key_credential_id: 'k' });
  expect(environmentConfig({ sandbox: 'cloud', environment_key_credential_id: null }, hosted))
    .not.toHaveProperty('environment_key_credential_id');
});

it.skipIf(!hasTestDatabase)('audits environment writes and uses pinned digests, limits and placeholder bindings', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const admin = db.admin();
    const resolver = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = (method: string, path: string, body?: unknown, actor = claims) =>
      resolver({ method, target: `/runner/v1${path}`, claims: actor, body });
    const digest = (value: string) => `registry.example/sandbox@sha256:${value.repeat(64)}`;
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    const initial = (await call('GET', '/environments')).body as { items: Environment[] };
    expect(initial.items[0]).toMatchObject({ is_default: true, image_digest: `sha256:${'0'.repeat(64)}`, version: 1 });
    await expect(call('DELETE', `/environments/${initial.items[0]!.id}`)).rejects.toMatchObject({ status: 409 });
    await expect(call('POST', '/environments', { name: 'Data', image: digest('1') })).rejects.toMatchObject({
      code: 'environment.registry_not_allowed',
    });
    await expect(call('PUT', '/environment-registries', { items: ['registry.example'] }, { ...claims, org_role: 'admin' }))
      .rejects.toMatchObject({ status: 403 });
    await expect(call('PUT', '/environment-registries', { items: [] }, { ...claims, session_hash: undefined }))
      .rejects.toMatchObject({ status: 403 });
    await expect(call('GET', '/environment-registries')).resolves.toEqual({ body: { items: [] } });
    await call('PUT', '/environment-registries', { items: ['registry.example'] });
    await admin.query(`INSERT INTO groups(group_id,name,projects) VALUES ('g','Group','["p"]');
      INSERT INTO credentials(id,org_id,name,type,config,delivery,status,sharing,label) VALUES
        ('http','org','API key','api-key','{"hosts":["api.example"]}','["proxy"]','active','{"projects":"all"}','read'),
        ('model','org','Model key','model-provider','{}','["model"]','active','{"projects":"all"}','read');`);
    await expect(call('POST', '/environments', { name: 'Data', credential_env: { TOKEN: 'model' } })).rejects.toMatchObject({
      code: 'environment.invalid', message: expect.stringContaining('proxy credential'),
    });
    const response = await call('POST', '/environments', { name: 'Data', image: digest('1'), setup: 'printf prepared',
      env: { REGION: 'us' }, credential_env: { TOKEN: 'http' }, size: 'medium', timeout_s: 20,
      egress: [{ host: 'api.example', label: 'read' }], budgets: { max_step_cost_usd: 0.5, max_run_cost_usd: 2 } });
    expect(response.status).toBe(201);
    const environment = response.body as Environment;
    expect((await call('GET', `/environments/${environment.id}`)).body).toEqual(environment);
    const agent = { name: 'data', group_id: 'g', environment_id: environment.id, status: 'active',
      credentials: [{ credential_id: 'http', delivery: 'proxy' }] };
    await expect(call('POST', '/projects/p/agents', { ...agent, limits: { max_cost_usd: 1, max_tokens: 100, timeout_s: 20 } }))
      .rejects.toMatchObject({ code: 'agent.environment_limit' });
    await expect(call('POST', '/projects/p/agents', { ...agent, egress: [{ host: 'api.example', label: 'write' }] }))
      .rejects.toMatchObject({ code: 'agent.environment_limit' });
    const saved = (await call('POST', '/projects/p/agents', agent)).body as { id: string; version_id: string };
    const agentRead = (await call('GET', `/projects/p/agents/${saved.id}`)).body;
    expect(agentRead).toMatchObject({ config: { environment_version_id: environment.version_id, sandbox: { size: 'medium' },
      limits: { timeout_s: 20, max_cost_usd: 0.5, max_run_cost_usd: 2 } } });
    await call('PATCH', `/environments/${environment.id}`, { image: digest('2') });
    expect((await call('POST', `/environments/${environment.id}/resolve-digest`)).body).toMatchObject({ version: 3, image_digest: digest('2') });

    const grant = { agent_version: saved.version_id, agent_id: saved.id, project_id: 'p', group_id: 'g', connections: ['http'] };
    const verifier = { verifyCapability: async () => grant } as unknown as Parameters<typeof gatewayResources>[1];
    const route = gatewayResources(pool, verifier, 'org').find(({ path }) => path === '/internal/environment/sandbox')!;
    const sandbox = () => route.handle({ caller: 'sandbox-ctl', body: { capability: 'test' }, params: {} });
    expect((await sandbox()).body).toMatchObject({
      image: digest('1'), credential_names: ['TOKEN'], setup: 'printf prepared', env: { REGION: 'us' },
    });
    await call('DELETE', `/environments/${environment.id}`);
    await expect(call('GET', `/environments/${environment.id}`)).rejects.toMatchObject({ status: 404 });
    await expect(sandbox()).resolves.toMatchObject({ body: { image: digest('1') } });
    await call('PUT', '/environment-registries', { items: [] });
    await expect(sandbox()).rejects.toMatchObject({ code: 'sandbox.image_not_approved' });
    expect((await pool.query("SELECT action FROM audit_log WHERE resource_type='environment' ORDER BY seq")).rows.map(({ action }) => action))
      .toEqual(['environment.seeded', 'environment.registries_updated', 'environment.created',
        'environment.updated', 'environment.digest_resolved', 'environment.deleted', 'environment.registries_updated']);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('enforces environment and monthly caps, with one configured alert and overview history', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const scheduler = db.pool('scheduler');
    const api = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    const created = await api({
      method: 'POST', target: '/runner/v1/environments', claims,
      body: { name: 'Budgeted', budgets: { cost_per_day_usd: 1, cost_per_month_usd: 2, concurrency: 2, alert_threshold_percent: 25 } },
    });
    const { id } = created.body as Environment;
    const context = { orgId: 'org', groupId: 'g', projectId: 'p', agentId: 'a', environmentId: id, runnerId: 'r',
      timeZone: 'UTC', stepId: 'step', runId: 'run', caps: { 'environment:day': 1, 'environment:month': 2,
        'agent:month': 1.2, 'project:month': 1.3 },
      alerts: { environment: 25 } } as const;
    for (const amount of [0.5, 0.25]) {
      const hold = await reserve(scheduler, context, amount, 'model');
      if (!('reservation_id' in hold)) throw new Error('reservation failed');
      const alerts = await settle(scheduler, { reservation_id: hold.reservation_id, actual_usd: amount, usage: {} });
      expect(alerts.filter((event) => event.level === 'environment')).toHaveLength(amount === 0.5 ? 2 : 0);
    }
    await expect(reserve(scheduler, context, 0.3, 'model')).resolves.toEqual({ level: 'environment' });
    await expect(reserve(scheduler, { ...context, caps: { ...context.caps, 'environment:day': 2 } }, 0.5, 'model'))
      .resolves.toEqual({ level: 'agent' });
    await db.admin().query(`INSERT INTO budget_waiting(step_run_id,group_id,project_id,scope,budget_key,period,detail,execution_id)
      VALUES ('blocked','g','p','environment',$1,'day','environment Budgeted: daily budget $1 reached','exe_budgeted')`, [id]);
    const { body } = await api({ method: 'GET', target: '/runner/v1/budgets', claims, body: undefined });
    const { items } = body as { items: Budget[] };
    const daily = items.find((row) => row.id === id && row.period === 'day')!;
    expect(daily).toMatchObject({ scope: 'environment', cap: 1, spend: 0.75, percentage: 75,
      alert_threshold_percent: 25, blocked_count: 1, blocked: [{ step_run_id: 'blocked', execution_id: 'exe_budgeted', reason: expect.stringContaining('Budgeted') }] });
    expect(daily.daily_spend).toHaveLength(30);
    expect(daily.daily_spend.at(-1)?.spend_usd).toBe(0.75);
    expect(items.find((row) => row.id === id && row.period === 'concurrency')).toMatchObject({ cap: 2, spend: 0 });
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('paginates only visible budget rows and includes a waiting-only run', async () => {
  const db = await createTestDatabase();
  try {
    await db.admin().query(`INSERT INTO budget_waiting(step_run_id,group_id,project_id,scope,budget_key,period,detail,cap)
      VALUES ('step-a','g','p','run','run-a','run','run-a is blocked',0.1),
             ('step-b','g','p','run','run-b','run','run-b is blocked',0.1),
             ('step-c','g','private','run','run-c','run','private',0.1)`);
    const api = publicResources(db.pool('api'), {} as Parameters<typeof publicResources>[1], async () => {});
    const read = async (query: string) => {
      const target = '/runner/v1/budgets?' + query;
      const { body } = await api({ method: 'GET', target, claims: { ...claims, htu: target, org_role: 'member' }, body: undefined });
      return body as { items: Budget[]; next_cursor: string | null };
    };
    const first = await read('limit=1');
    expect(first.items).toEqual([expect.objectContaining({ id: 'run-a', spend: 0, cap: 0.1,
      blocked_count: 1, execution_id: 'run-a',
      blocked: [{ step_run_id: 'step-a', reason: 'run-a is blocked', execution_id: 'run-a' }] })]);
    expect(first.items[0]?.daily_spend).toHaveLength(30);
    const second = await read('limit=1&cursor=' + first.next_cursor);
    expect(second.items).toEqual([expect.objectContaining({ id: 'run-b' })]);
    expect(second.next_cursor).toBeNull();
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('counts all visible budget waits before limiting linked details', async () => {
  const db = await createTestDatabase();
  try {
    await db.admin().query(`INSERT INTO budget_waiting(step_run_id,group_id,project_id,scope,budget_key,period,detail,cap,execution_id)
      SELECT 'step-' || n, 'g', 'p', 'run', 'run-a', 'run', 'budget reached', 1, 'run-a'
      FROM generate_series(1,26) n`);
    const api = publicResources(db.pool('api'), {} as Parameters<typeof publicResources>[1], async () => {});
    const target = '/runner/v1/budgets?scope=run&blocked=1';
    const { body } = await api({ method: 'GET', target, claims: { ...claims, htu: target, org_role: 'member' }, body: undefined });
    const { items } = body as { items: Budget[] };
    expect(items).toHaveLength(1);
    expect(items[0]?.blocked_count).toBe(26);
    expect(items[0]?.blocked).toHaveLength(25);
    expect(items[0]?.blocked[0]).toEqual({ step_run_id: 'step-1', execution_id: 'run-a', reason: 'budget reached' });
  } finally {
    await db.drop();
  }
});

it('accepts the queue identifier alongside the pasted key credential on self-hosted environments', () => {
  const binding = { environment_key_credential_id: 'cred_key', environment_key_ma_environment_id: 'env_queue' };
  expect(environmentConfig({ sandbox: 'self_hosted', ...binding })).toMatchObject(binding);
  expect(() => environmentConfig({ sandbox: 'self_hosted', environment_key_ma_environment_id: 'env_queue' }))
    .toThrow('environment_key_ma_environment_id');
});

it.skipIf(!hasTestDatabase)('exposes mapped queue IDs and persists only a binding for this environment', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    const api = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = (method: string, path: string, body?: unknown) => api({ method, target: '/runner/v1' + path, body, claims });
    const { body } = await call('POST', '/environments', { name: 'Hosted', sandbox: 'self_hosted' });
    const hosted = body as Environment;
    const path = '/environments/' + hosted.id;
    const admin = db.admin();
    await admin.query(`INSERT INTO providers(id,name,type,auth,sharing)
      VALUES ('claude','Claude','anthropic-api','stored','{"projects":"all"}');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status,delivery)
        VALUES ('credential','org','Hosted environment key','api-key','["g"]','{"projects":"none"}','active','["proxy"]')`);
    await admin.query(`INSERT INTO anthropic_environments VALUES ($1,'claude','hosted','env_queue',1)`, [hosted.version_id]);
    expect((await call('GET', path)).body).toMatchObject({ managed_agents_environment_ids: ['env_queue'] });
    const binding = { environment_key_credential_id: 'credential', environment_key_ma_environment_id: 'env_queue' };
    await expect(call('PATCH', path, { ...binding, environment_key_ma_environment_id: 'env_other' }))
      .rejects.toMatchObject({ code: 'environment.invalid' });
    // A pinned hosted version can still be using the queue when the current mode changes.
    await call('PATCH', path, { sandbox: 'cloud' });
    expect((await call('GET', path)).body).toMatchObject({ managed_agents_environment_ids: ['env_queue'] });
    expect((await call('PATCH', path, binding)).body).toMatchObject(binding);
    expect((await call('GET', path)).body).toMatchObject(binding);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('environment_state_reports_creating_needs_key_ready', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    const api = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = (method: string, path: string, body?: unknown) => api({ method, target: '/runner/v1' + path, body, claims });
    const hosted = (await call('POST', '/environments', { name: 'Hosted', sandbox: 'self_hosted' })).body as Environment;
    const cloud = (await call('POST', '/environments', { name: 'Cloud', sandbox: 'cloud' })).body as Environment;
    const path = '/environments/' + hosted.id;
    const admin = db.admin();
    await admin.query(`
      INSERT INTO groups(group_id,name,kind,projects) VALUES ('claude_group','Claude','anthropic','["p"]');
      INSERT INTO runners(runner_id,group_id,name) VALUES ('claude_runner','claude_group','Anthropic');
      INSERT INTO providers(id,name,type,auth,sharing) VALUES ('claude','Claude','anthropic-api','stored','{"projects":"all"}');
      INSERT INTO profiles(id,name,provider_id,model,sharing) VALUES ('profile','Default','claude','claude-sonnet-5-5','{"projects":"all"}');
      INSERT INTO agents(id,project_id,group_id,name,status,current_version_id) VALUES
        ('agent','p','claude_group','Agent','active','av'),('cloud_agent','p','claude_group','Cloud agent','active','cav');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status,delivery)
        VALUES ('env_key','org','Hosted environment key','api-key','["claude_group"]','{"projects":"none"}','active','["proxy"]');
    `);
    await admin.query(`INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by) VALUES
      ('av','agent',1,$1,'{}','user'),('cav','cloud_agent',1,$2,'{}','user')`,
    [{ environment_id: hosted.id, profiles: ['profile'] }, { environment_id: cloud.id, profiles: ['profile'] }]);
    const state = async (target = path) =>
      ((await call('GET', target)).body as Environment).managed_agents_environments;

    // An agent of the Anthropic group runs in it, and the coordinator hasn't created its queue yet.
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: null, key_bound: false, key_problem: null, state: 'creating' }]);
    // The queue exists: its ID is shown so the owner can generate a key for it.
    await admin.query(`INSERT INTO anthropic_environments VALUES ($1,'claude','hosted','env_queue',1)`,
      [hosted.version_id]);
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: false, key_problem: null, state: 'needs_key' }]);
    // A key bound to another queue doesn't count.
    await admin.query(`INSERT INTO anthropic_environments VALUES ('${hosted.version_id}','claude','other','env_other',0)`);
    await call('PATCH', path, { environment_key_credential_id: 'env_key', environment_key_ma_environment_id: 'env_other' });
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: false, key_problem: null, state: 'needs_key' }]);
    const bound = (await call('PATCH', path, { environment_key_credential_id: 'env_key',
      environment_key_ma_environment_id: 'env_queue' })).body as Environment;
    expect(bound.managed_agents_environments).toEqual([
      { provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: true, key_problem: null, state: 'ready' },
    ]);
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: true, key_problem: null, state: 'ready' }]);
    // A bound key the release refuses is named, rather than shown as a key still to add.
    await admin.query(`UPDATE credentials SET groups = '"all"' WHERE id = 'env_key'`);
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: false,
      key_problem: 'group', state: 'needs_key' }]);
    await admin.query(`UPDATE credentials SET groups = '["claude_group"]', status = 'revoked' WHERE id = 'env_key'`);
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: false,
      key_problem: 'inactive', state: 'needs_key' }]);
    await admin.query(`UPDATE credentials SET status = 'active' WHERE id = 'env_key'`);
    // The queue is the one releases use: the agent's pinned version first, even when another version's mapping is newer.
    await admin.query(`INSERT INTO environment_versions(id,environment_id,version,config)
      VALUES ('hosted_v9','${hosted.id}',9,'{"sandbox":"self_hosted","environment_key_credential_id":"env_key",
        "environment_key_ma_environment_id":"env_queue"}');
      INSERT INTO anthropic_environments VALUES ('hosted_v9','claude','newer','env_newer',5)`);
    expect(await state()).toEqual([{ provider_id: 'claude', ma_environment_id: 'env_queue', key_bound: true, key_problem: null,
      state: 'ready' }]);
    // A cloud environment has no queue to set up.
    expect(await state('/environments/' + cloud.id)).toBeUndefined();
    // The list stays light.
    const listed = ((await call('GET', '/environments')).body as { items: Environment[] }).items;
    expect(listed.every((item) => item.managed_agents_environments === undefined)).toBe(true);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('environment_key_must_be_its_own_credential', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    const api = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = (method: string, path: string, body?: unknown) => api({ method, target: '/runner/v1' + path, body, claims });
    const hosted = (await call('POST', '/environments', { name: 'Hosted', sandbox: 'self_hosted' })).body as Environment;
    const path = '/environments/' + hosted.id;
    await db.admin().query(`
      INSERT INTO groups(group_id,name,kind,projects) VALUES ('claude_group','Claude','anthropic','["p"]');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status,delivery,config) VALUES
        ('good','org','Environment key','api-key','["claude_group"]','{"projects":"none"}','active','["proxy"]','{}'),
        ('listed','org','Empty project list','api-key','["claude_group"]','{"projects":[]}','active','["proxy"]','{}'),
        ('shared','org','Shared key','api-key','["claude_group"]','{"projects":["p"]}','active','["proxy"]','{}'),
        ('everywhere','org','Key for all','api-key','["claude_group"]','{"projects":"all"}','active','["proxy"]','{}'),
        ('modelkey','org','Model delivery key','api-key','["claude_group"]','{"projects":"none"}','active','["proxy","model"]','{}'),
        ('provider_key','org','Claude API key','api-key','["claude_group"]','{"projects":"none"}','active','["model"]','{}'),
        ('agent_key','org','Agent credential','api-key','["claude_group"]','{"projects":"none"}','active','["proxy"]','{}'),
        ('mcp_key','org','MCP credential','mcp-bearer','["claude_group"]','{"projects":"none"}','active','["mcp"]','{}'),
        ('mcp_api_key','org','MCP API key','api-key','["claude_group"]','{"projects":"none"}','active','["proxy"]','{}'),
        ('modelprovider','org','Model provider key','model-provider','"all"','{"projects":"none"}','active','["model"]','{}'),
        ('revoked','org','Revoked key','api-key','["claude_group"]','{"projects":"none"}','revoked','["proxy"]','{}'),
        ('other_org','other','Other org key','api-key','["claude_group"]','{"projects":"none"}','active','["proxy"]','{}');
      INSERT INTO providers(id,name,type,auth,credential_id,sharing)
        VALUES ('claude','Claude','anthropic-api','stored','provider_key','{"projects":"all"}');
      INSERT INTO mcp_servers(id,name,url,transport,credential_id) VALUES
        ('mcp','MCP','https://mcp.example','streamable-http','mcp_api_key');
      INSERT INTO agents(id,project_id,group_id,name,status) VALUES ('agent','p','claude_group','Agent','active');
      INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by) VALUES
        ('av','agent',1,'{"profiles":[],"credentials":[{"credential_id":"agent_key","delivery":"proxy"}]}','{}','user');
    `);
    // Binding a Claude API provider's key, a key some project or agent or MCP server can use, a model-delivery key or
    // any other credential is refused: the key would leave as something other than the sandbox worker's key.
    for (const credential of ['shared', 'everywhere', 'modelkey', 'provider_key', 'agent_key', 'mcp_key', 'mcp_api_key',
      'modelprovider', 'revoked', 'other_org', 'missing']) {
      await expect(call('PATCH', path, { environment_key_credential_id: credential }), credential)
        .rejects.toMatchObject({ status: 422, code: 'environment.invalid',
          message: expect.stringContaining('environment_key_credential_id') });
    }
    // An api-key credential of its own, shared with no project, is accepted.
    for (const credential of ['good', 'listed']) {
      expect((await call('PATCH', path, { environment_key_credential_id: credential })).body)
        .toMatchObject({ environment_key_credential_id: credential });
    }
    // Other edits keep the bound key without checking it again.
    expect((await call('PATCH', path, { timeout_s: 30 })).body).toMatchObject({ environment_key_credential_id: 'listed' });
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('advances live installation images once and repairs stale pins', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const admin = db.admin();
    const resolver = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = async (method: string, path: string, body?: unknown) =>
      (await resolver({ method, target: `/runner/v1/environments${path}`, claims, body })).body as Environment;
    const old = `sha256:${'a'.repeat(64)}`;
    const next = `sha256:${'b'.repeat(64)}`;
    await seedEnvironment(pool, 'org', old);
    const follower = await call('POST', '', { name: 'Build', env: { REGION: 'us' }, setup: 'true' });
    const removed = await call('POST', '', { name: 'Removed' });
    await call('DELETE', '/' + removed.id);
    await admin.query("INSERT INTO environment_registries VALUES ('org','[\"registry.example\"]')");
    const custom = await call('POST', '', { name: 'Custom', image: 'registry.example/build@' + old });
    await Promise.all([seedEnvironment(pool, 'org', next), seedEnvironment(pool, 'org', next)]);
    expect(await call('GET', '/' + follower.id)).toMatchObject({
      version: 2, image_digest: next, image: null, setup: 'true', env: { REGION: 'us' },
    });
    expect(await call('GET', '/' + custom.id)).toEqual(custom);
    expect((await admin.query('SELECT * FROM environment_versions WHERE environment_id=$1', [removed.id])).rows).toHaveLength(1);
    expect((await admin.query('SELECT image_digest FROM environment_versions WHERE id=$1', [follower.version_id]))
      .rows[0].image_digest).toBe(old);
    // 0.5.0 recorded the installation change without moving either follower.
    await admin.query("UPDATE environment_installation_images SET image_digest=$1 WHERE org_id='org'", [old]);
    await seedEnvironment(pool, 'org', old);
    await seedEnvironment(pool, 'org', old);
    expect(await call('GET', '/' + follower.id)).toMatchObject({ version: 3, image_digest: old });
    expect((await admin.query(`SELECT * FROM audit_log WHERE action='environment.digest_resolved'
      AND actor->>'kind'='system'`)).rows).toHaveLength(4);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase).each(['kubernetes', 'docker'])('keeps agents from the previous release working after an upgrade on %s', async (backend) => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const resolver = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = async (method: string, path: string, body?: unknown) =>
      (await resolver({ method, target: `/runner/v1${path}`, claims, body })).body as Record<string, unknown>;
    const digest = (value: string) => `${backend === 'kubernetes' ? 'registry.example/runbook-sandbox@' : ''}sha256:${value.repeat(64)}`;
    const [previous, current] = [digest('a'), digest('b')];
    const custom = `registry.example/build@sha256:${'c'.repeat(64)}`;
    // Each release approves its own sandbox image and the operator's custom ones.
    const release = async (image: string, approved = [image, custom]) => {
      vi.stubEnv('RUNNER_SANDBOX_BACKEND', backend);
      vi.stubEnv('RUNNER_SANDBOX_IMAGE', image);
      vi.stubEnv('RUNNER_SANDBOX_APPROVED_IMAGES', approved.join(','));
      await seedEnvironment(pool, 'org', image);
    };
    await release(previous);
    await db.admin().query(`INSERT INTO groups(group_id,name,projects) VALUES ('g','Group','["p"]');
      INSERT INTO environment_registries VALUES ('org','["registry.example"]')`);
    const build = await call('POST', '/environments', { name: 'Build', setup: 'true', env: { REGION: 'us' } });
    const pinned = await call('POST', '/environments', { name: 'Custom', image: custom });
    const publish = async (name: string, environment_id?: unknown) => {
      const saved = await call('POST', '/projects/p/agents', { name, group_id: 'g', status: 'active', ...(environment_id ? { environment_id } : {}) });
      return { agent_version: saved.version_id, agent_id: saved.id, project_id: 'p', group_id: 'g', connections: [] };
    };
    const agents = { default: await publish('default'), build: await publish('build', build.id), custom: await publish('custom', pinned.id) };
    // An agent older than Environments has no pinned version at all.
    const legacy = await publish('legacy');
    await db.admin().query(`UPDATE agent_versions SET config = config - 'environment_id' - 'environment_version_id' WHERE id = $1`, [legacy.agent_version]);
    const sandbox = async (grant: object) => {
      const verifier = { verifyCapability: async () => grant } as unknown as Parameters<typeof gatewayResources>[1];
      const route = gatewayResources(pool, verifier, 'org').find(({ path }) => path === '/internal/environment/sandbox')!;
      return (await route.handle({ caller: 'sandbox-ctl', body: { capability: 'test' }, params: {} })).body;
    };
    for (const grant of [agents.default, agents.build, legacy]) expect(await sandbox(grant)).toMatchObject({ image: previous, custom: false });

    await release(current);
    for (const grant of [agents.default, agents.build, legacy]) expect(await sandbox(grant)).toMatchObject({ image: current, custom: false });
    // Only the image follows the release. The rest of the pinned version stays, and so does a custom image.
    await call('PATCH', `/environments/${build.id}`, { env: { REGION: 'eu' } });
    expect(await sandbox(agents.build)).toMatchObject({ image: current, setup: 'true', env: { REGION: 'us' } });
    expect(await sandbox(agents.custom)).toMatchObject({ image: custom, custom: true });
    if (backend === 'kubernetes') {
      await release(current, [current]);
      await expect(sandbox(agents.custom)).rejects.toMatchObject({ code: 'sandbox.image_not_approved' });
    }
  } finally {
    vi.unstubAllEnvs();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('does not alternate registry and local Docker digests on a pinned restart', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const image = 'registry.example/sandbox@sha256:' + '1'.repeat(64);
    const local = 'sha256:' + '2'.repeat(64);
    vi.stubEnv('RUNNER_SANDBOX_IMAGE', image);
    const route = gatewayResources(pool, {} as Parameters<typeof gatewayResources>[1], 'org')
      .find(r => r.path === '/internal/environment/default')!;
    for (const backend of [undefined, 'docker', 'docker']) {
      vi.stubEnv('RUNNER_SANDBOX_BACKEND', backend);
      const initial = installationImage();
      if (initial) await seedEnvironment(pool, 'org', initial);
      await route.handle({ params:{}, caller:'sandbox-ctl', body:{ image:local } });
    }
    expect((await pool.query('SELECT image_digest FROM environment_versions')).rows).toEqual([{image_digest:local}]);
    vi.stubEnv('RUNNER_SANDBOX_BACKEND','kubernetes');
    expect(installationImage()).toBe(image);
  } finally {
    vi.unstubAllEnvs();
    await db.drop();
  }
});
