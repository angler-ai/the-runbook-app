// The `secret` credential type on the runner API: who can turn on the real
// value in the sandbox environment, what the gateway is told, and the audit
// records the gateway writes through runner-api.
import type pg from 'pg';
import { expect, it } from 'vitest';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import type { Environment } from '@runbook/runner-shared/contracts/environments';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { checkEnvValues } from '../src/resources/agent-routes.ts';
import { environmentConfig, seedEnvironment } from '../src/resources/environments.ts';
import { gatewayResources } from '../src/resources/gateway.ts';
import { publicResources } from '../src/resources/public.ts';

const owner = {
  session_hash: 'browser', org_id: 'org', org_role: 'owner', principal: 'human', scopes: ['runner:read', 'runner:admin'],
  project_roles: { p: 'admin' }, user_id: 'owner',
} as unknown as UserAssertionClaims;

it('only a person who is a project admin can turn on a real value', async () => {
  const client = { query: async () => ({ rows: [{ id: 'sec', type: 'secret' }] }) } as unknown as pg.PoolClient;
  const config = { profiles: [], limits: { max_cost_usd: 1, max_tokens: 1, timeout_s: 1 },
    credentials: [{ credential_id: 'sec', delivery: 'proxy' as const, env_value: true as const }] };
  for (const claims of [
    { ...owner, project_roles: { p: 'editor' } },
    { ...owner, project_roles: { q: 'admin' } },
    { ...owner, principal: 'agent' },
    { ...owner, scopes: ['runner:read'] },
  ] as UserAssertionClaims[]) {
    await expect(checkEnvValues(client, claims, 'p', undefined, config)).rejects.toMatchObject({
      status: 403, code: 'agent.env_value_forbidden',
    });
  }
  await expect(checkEnvValues(client, owner, 'p', undefined, config)).resolves.toEqual([['sec', true]]);
  // Keeping an existing setting, or turning it off, needs no new permission.
  await expect(checkEnvValues(client, { ...owner, project_roles: { p: 'editor' } } as UserAssertionClaims, 'p', config, config))
    .resolves.toEqual([]);
  await expect(checkEnvValues(client, { ...owner, project_roles: { p: 'editor' } } as UserAssertionClaims, 'p', config,
    { ...config, credentials: [{ credential_id: 'sec', delivery: 'proxy' }] })).resolves.toEqual([['sec', false]]);
  const apiKey = { query: async () => ({ rows: [{ id: 'sec', type: 'api-key' }] }) } as unknown as pg.PoolClient;
  await expect(checkEnvValues(apiKey, owner, 'p', undefined, config)).rejects.toMatchObject({
    status: 422, code: 'agent.env_value_unsupported',
  });
  const awsKeys = { query: async () => ({ rows: [{ id: 'sec', type: 'aws-keys' }] }) } as unknown as pg.PoolClient;
  await expect(checkEnvValues(awsKeys, owner, 'p', undefined, config)).rejects.toMatchObject({
    status: 422, code: 'agent.env_value_unsupported',
  });
});

it('validates secret file paths and modes before saving an environment', () => {
  const target = { credential_id: 'sec', file: '/run/secrets/key.pem', mode: '0400' };
  const config = (entry: unknown) => environmentConfig({ credential_env: { KEY: entry } });
  expect(config(target).credential_env.KEY).toEqual(target);
  for (const file of ['relative', '/run/secrets/../key', '/run/secrets2/key', '/run/secrets/']) {
    expect(() => config({ ...target, file })).toThrow(/requires a file directly under/);
  }
  expect(() => config({ ...target, mode: '0644' })).toThrow(/0400 or 0600/);
  expect(() => environmentConfig({ credential_env: { KEY: target, DUPLICATE: target } })).toThrow(/unique secret file paths/);
});

it.skipIf(!hasTestDatabase)('tells sandbox-ctl and the gateway which secrets get placeholders and which get real values', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const resolver = publicResources(pool, {} as Parameters<typeof publicResources>[1], async () => {});
    const call = (method: string, path: string, body?: unknown, actor = owner) =>
      resolver({ method, target: `/runner/v1${path}`, claims: actor, body });
    await seedEnvironment(pool, 'org', `sha256:${'0'.repeat(64)}`);
    await db.admin().query(`INSERT INTO groups(group_id,name,projects) VALUES ('g','Group','["p"]');
      INSERT INTO credentials(id,org_id,name,type,config,delivery,status,sharing,label) VALUES
        ('sec','org','Warehouse password','secret','{"hosts":["db.example"]}','["proxy"]','active','{"projects":"all"}','write'),
        ('http','org','API key','api-key','{"hosts":["api.example"]}','["proxy"]','active','{"projects":"all"}','read');`);
    const environment = (await call('POST', '/environments', { name: 'Data',
      credential_env: { DB_PASSWORD: 'sec', API_TOKEN: 'http' } })).body as Environment;
    const agent = { name: 'data', group_id: 'g', environment_id: environment.id, status: 'active',
      credentials: [{ credential_id: 'sec', delivery: 'proxy' }, { credential_id: 'http', delivery: 'proxy' }] };

    for (const credentials of [
      [{ credential_id: 'sec', delivery: 'proxy', env_value: false }, { credential_id: 'http', delivery: 'proxy' }],
      [{ credential_id: 'sec', delivery: 'mcp', env_value: true }, { credential_id: 'sec', delivery: 'proxy' },
        { credential_id: 'http', delivery: 'proxy' }],
    ]) await expect(call('POST', '/projects/p/agents', { ...agent, credentials })).rejects.toMatchObject({ code: 'agent.invalid' });
    await expect(call('POST', '/projects/p/agents', { ...agent, credentials: [{ credential_id: 'sec', delivery: 'proxy' },
      { credential_id: 'http', delivery: 'proxy', env_value: true }] })).rejects.toMatchObject({ code: 'agent.env_value_unsupported' });
    await expect(call('POST', '/projects/p/agents', agent, { ...owner, project_roles: { p: 'editor' } } as UserAssertionClaims))
      .rejects.toMatchObject({ status: 403 });

    const plain = (await call('POST', '/projects/p/agents', agent)).body as { id: string; version_id: string };
    const grant = { agent_version: plain.version_id, agent_id: plain.id, project_id: 'p', group_id: 'g', sub: 'step',
      runner_id: 'r', connections: null as string[] | null, destructive: false, reach: undefined as string | undefined };
    const verifier = { verifyCapability: async () => grant } as unknown as Parameters<typeof gatewayResources>[1];
    const routes = gatewayResources(pool, verifier, 'org');
    const invoke = (path: string, body: Record<string, unknown> = {}) => routes.find((route) => route.path === path)!
      .handle({ caller: 'gateway', params: {}, body: { capability: 'fixture', ...body } });
    expect((await invoke('/internal/environment/sandbox')).body).toMatchObject({ credential_variables: [
      { name: 'API_TOKEN', credential_id: 'http', value: false, substitute: false },
      { name: 'DB_PASSWORD', credential_id: 'sec', value: false, substitute: true },
    ] });
    expect((await invoke('/internal/egress/policy')).body).not.toHaveProperty('envValues');
    const injected = { action: 'credential.env_injected', credential_id: 'sec', detail: { variable: 'DB_PASSWORD' } };
    await expect(invoke('/internal/egress/audit', injected)).rejects.toMatchObject({ status: 403 });

    // A project admin turns on the real value for this agent's binding.
    await call('PATCH', `/projects/p/agents/${plain.id}`, { credentials: [
      { credential_id: 'sec', delivery: 'proxy', env_value: true }, { credential_id: 'http', delivery: 'proxy' }] });
    const enabled = (await call('GET', `/projects/p/agents/${plain.id}`)).body as { current_version_id: string };
    grant.agent_version = enabled.current_version_id;
    expect((await invoke('/internal/environment/sandbox')).body).toMatchObject({ credential_variables: [
      { name: 'API_TOKEN', credential_id: 'http', value: false },
      { name: 'DB_PASSWORD', credential_id: 'sec', value: true, substitute: true },
    ] });
    expect((await invoke('/internal/egress/policy')).body).toMatchObject({ envValues: ['sec'] });
    expect(await invoke('/internal/egress/audit', injected)).toEqual({ status: 204 });
    expect(await invoke('/internal/egress/audit', { action: 'credential.placeholder_blocked', credential_id: 'sec',
      detail: { host: 'other.example' } })).toEqual({ status: 204 });
    for (const bad of [
      { ...injected, detail: { variable: 'DB_PASSWORD', value: 'leak' } },
      { ...injected, action: 'credential.released' },
      { action: 'credential.placeholder_blocked', credential_id: 'sec', detail: { host: 'https://x' } },
    ]) await expect(invoke('/internal/egress/audit', bad)).rejects.toMatchObject({ status: 400 });

    // A decision step never gets a real value.
    grant.reach = 'read';
    expect((await invoke('/internal/egress/policy')).body).not.toHaveProperty('envValues');
    grant.reach = undefined;
    // Revoking the credential stops future injections.
    await db.admin().query("UPDATE credentials SET status = 'revoked' WHERE id = 'sec'");
    expect((await invoke('/internal/egress/policy')).body).not.toHaveProperty('envValues');
    expect((await invoke('/internal/environment/sandbox')).body).toMatchObject({ credential_variables: [
      { name: 'API_TOKEN', credential_id: 'http', value: false },
    ] });

    // A hostless secret cannot bind as a placeholder. File delivery uses the same admin opt-in and injection audit.
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,config,delivery,status,sharing,label)
      VALUES ('key','org','Private key','secret','{}','["proxy"]','active','{"projects":"all"}','read')`);
    const key = { credential_id: 'key', delivery: 'proxy' };
    await expect(call('POST', '/projects/p/agents', { ...agent, name: 'hostless', credentials: [key] }))
      .rejects.toMatchObject({ code: 'agent.hostless_secret_requires_value' });
    const file = '/run/secrets/deploy_key';
    const fileEnvironment = (await call('POST', '/environments', { name: 'File',
      credential_env: { KEY: { credential_id: 'key', file }, HTTP: 'http' } })).body as Environment;
    const fileAgent = { ...agent, name: 'file', environment_id: fileEnvironment.id, credentials: [
      { ...key, env_value: true }, { credential_id: 'http', delivery: 'proxy' },
    ] };
    const fileVersion = (await call('POST', '/projects/p/agents', fileAgent)).body as { id: string; version_id: string };
    Object.assign(grant, { agent_id: fileVersion.id, agent_version: fileVersion.version_id });
    expect((await invoke('/internal/environment/sandbox')).body).toMatchObject({
      credential_names: ['HTTP'],
      credential_variables: expect.arrayContaining([{ name: 'KEY', credential_id: 'key', value: true,
        placeholder: false, substitute: true, file: { file, mode: undefined } }]),
    });
    const fileAudit = { ...injected, credential_id: 'key', detail: { variable: 'KEY', file } };
    await expect(invoke('/internal/egress/audit', { ...fileAudit, detail: { variable: 'KEY', file: '/run/secrets/other' } }))
      .rejects.toMatchObject({ status: 403 });
    expect(await invoke('/internal/egress/audit', fileAudit)).toEqual({ status: 204 });
    grant.reach = 'read';
    grant.connections = ['key'];
    expect((await invoke('/internal/environment/sandbox')).body).toMatchObject({ credential_variables: [] });
    await expect(invoke('/internal/egress/audit', fileAudit)).rejects.toMatchObject({ status: 403 });

    const { rows } = await pool.query(`SELECT action, resource_id, actor, detail FROM audit_log
      WHERE resource_type = 'credential' ORDER BY seq`);
    expect(rows.map(({ action }) => action)).toEqual([
      'credential.env_value_enabled', 'credential.env_injected', 'credential.placeholder_blocked',
      'credential.env_value_enabled', 'credential.env_injected',
    ]);
    expect(rows[4]).toMatchObject({ resource_id: 'key', detail: { variable: 'KEY', file } });
    expect(rows[1]).toMatchObject({ resource_id: 'sec', actor: { kind: 'process', id: 'gateway' },
      detail: { variable: 'DB_PASSWORD', step_run_id: 'step', agent_id: plain.id } });
  } finally {
    await db.drop();
  }
});
