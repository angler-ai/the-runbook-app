import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { ORG, TOKENS, insertClaudeProvider, insertCredential, startHarness } from '../../vault/test/helpers.ts';
import { publicResources } from '../src/resources/public.ts';
import { writeCredentialMetadata } from '@runbook/runner-vault/credential-metadata';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { parseSealedBlob } from '@runbook/runner-shared/seal-client';
import { expect, it, vi } from 'vitest';
import { credentialConfiguration, credentialState, credentialResources } from '../src/resources/credentials.ts';
import { checkRunnerPolicy } from '@runbook/runner-vault/policy';
import { saveAgentVersion } from '../src/resources/agents.ts';
import { gatewayResources } from '../src/resources/gateway.ts';

it('credential_destination_change_requires_new_secret', () => {
  const config = (host: string) => credentialConfiguration('api-key',
    { hosts: [host], header_name: 'X-Api-Key', header_format: '{}' }, 'all');
  const old = config('one.example');
  const next = config('two.example');
  expect(credentialState({ binding_hash: old.hash, status: 'active' }, old.hash)).toBe('active');
  expect(credentialState({ binding_hash: old.hash, status: 'active' }, next.hash)).toBe('needs_secret');
});

it('redacts other projects from non-admin credential reads', async () => {
  const row = { id: 'c', sharing: { projects: ['own', 'other'] } };
  const pool = { query: async () => ({ rows: [row] }) } as unknown as Parameters<typeof credentialResources>[0];
  const read = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 }, urls: {}, inboundTokens: {}, outboundTokens: {} });
  const request: Parameters<typeof read>[0] = {
    method: 'GET', target: '/runner/v1/credentials/c', body: undefined,
    claims: {
      iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
      org_role: 'member', principal: 'human', project_roles: { own: 'viewer' }, scopes: ['runner:read'],
      htm: 'GET', htu: '/runner/v1/credentials/c', bh: '',
    },
  };
  const segments = ['', 'runner', 'v1', 'credentials'];
  const own = { id: 'c', sharing: { projects: ['own'] } };
  expect((await read(request, [...segments, 'c'])).body).toEqual(own);
  expect((await read(request, segments)).body).toEqual({ items: [own] });
  expect((await read({ ...request, claims: { ...request.claims, org_role: 'admin' } }, [...segments, 'c'])).body).toEqual(row);
});

it.skipIf(!hasTestDatabase)('relays the exact assertion and raw body to the vault and reads its committed metadata', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    const config = { hosts: ['api.example'], header_name: 'x-api-key', header_format: '{}' };
    const hash = credentialConfiguration('api-key', config, 'all').hash;
    await pool.query("INSERT INTO credentials (id,org_id,name,type,config,binding_hash) VALUES ('c','org','key','api-key',$1,$2)",
      [JSON.stringify(config), hash]);
    vi.stubGlobal('fetch', async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('runbook-assertion')).toBe('signed-assertion');
      const { blob } = JSON.parse(Buffer.from(init.body as Uint8Array).toString());
      const { field, expected_version } = parseSealedBlob(blob);
      await db.pool('vault').query("UPDATE credentials SET secret_meta = $1, status = 'active' WHERE id = 'c'",
        [JSON.stringify({ key: { version: expected_version + 1, fingerprint: 'fixture' } })]);
      return Response.json({ credential_id: 'c', field, version: expected_version + 1, fingerprint: 'fixture' });
    });
    const handle = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 },
      urls: { vault: 'https://vault.example' }, inboundTokens: {}, outboundTokens: {} });
    const status = async () => (await pool.query("SELECT status FROM credentials WHERE id = 'c'")).rows[0]?.status;
    const request: Parameters<typeof handle>[0] = {
      method: 'POST', target: '', body: undefined,
      claims: { iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
        org_role: 'admin', principal: 'human', project_roles: {}, scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '' },
    };
    const segments = ['', 'runner', 'v1', 'credentials', 'c'];
    async function seal(field: string, expected_version = 0) {
      const blob = Buffer.from(JSON.stringify({
        v: 1, org_id: 'org', credential_id: 'c', field, expected_version,
        binding_hash: 'fixture', ingest_key_id: 'key', expires_at: 1, enc: 'e', ct: 'c',
      })).toString('base64url');
      const rawBody = Buffer.from(JSON.stringify({ blob }));
      return handle({ ...request, body: { blob }, assertion: { rawBody, token: 'signed-assertion' } },
        [...segments, 'secrets', field]);
    }
    expect(await status()).toBe('needs_secret');
    // Release gate 2026-11-22: sealing a model-provider field name into an
    // api-key credential said only "invalid credential configuration".
    await expect(seal('api_key')).rejects.toMatchObject({
      status: 400, code: 'credential.invalid',
      message: 'api-key credentials have no secret field "api_key"; use "key"',
    });
    expect(await status()).toBe('needs_secret');
    await seal('key');
    expect(await status()).toBe('active');
    const detail = await handle({ ...request, method: 'GET', claims: { ...request.claims, scopes: ['runner:read'] } }, segments);
    expect(detail.body).toMatchObject({ secret_meta: { key: { version: 1 } } });
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.each(['secrets', 'test'])('preserves Secret Manager destination policy errors on the %s route', async (operation) => {
  const pool = { query: async () => ({ rowCount: 1, rows: [{ type: 'api-key' }] }) } as unknown as Parameters<typeof credentialResources>[0];
  const handle = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 },
    urls: { vault: 'https://vault.example' }, inboundTokens: {}, outboundTokens: {} });
  const claims: UserAssertionClaims = {
    iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
    org_role: 'admin', principal: 'human', project_roles: {}, scopes: ['runner:admin'],
    htm: 'POST', htu: '', bh: '',
  };
  const blob = Buffer.from(JSON.stringify({
    v: 1, org_id: 'org', credential_id: 'c', field: 'key', expected_version: 0,
    binding_hash: 'fixture', ingest_key_id: 'key', expires_at: 1, enc: 'e', ct: 'c',
  })).toString('base64url');
  const body = operation === 'secrets' ? { blob } : undefined;
  const rawBody = body ? Buffer.from(JSON.stringify(body)) : Buffer.alloc(0);
  vi.stubGlobal('fetch', async () => Response.json({
    error: { code: 'secret_manager.destination_not_allowed', message: 'private upstream message' },
  }, { status: 403 }));
  try {
    await expect(handle({ method: 'POST', target: '', claims, body, assertion: { rawBody, token: 'signed' } },
      ['', 'runner', 'v1', 'credentials', 'c', operation, 'key'])).rejects.toMatchObject({
      status: 403, code: 'secret_manager.destination_not_allowed',
      message: 'This destination is outside the deployment policy for the Secret Manager reference.',
    });
  } finally {
    vi.unstubAllGlobals();
  }
});

it.skipIf(!hasTestDatabase)('reports revocation when testing a credential and keeps other vault refusals generic', async () => {
  const h = await startHarness({
    core: { baseUrl: 'https://core.example', releaseToken: TOKENS.release },
    gateway: { baseUrl: 'https://gateway.example', token: TOKENS.gateway },
  });
  try {
    const { id } = await insertCredential(h);
    const handle = publicResources(h.db.pool('api'), {
      role: 'api', listen: { host: '', port: 0 }, urls: { vault: h.url },
      inboundTokens: {}, outboundTokens: { vault: TOKENS.api },
    }, async () => {});
    const target = `/runner/v1/credentials/${id}/test`;
    const testCredential = () => handle({
      method: 'POST', target, body: undefined,
      claims: {
        iss: 'https://core.example', aud: 'runner:install_test', iat: 0, exp: 60, jti: 'fixture',
        user_id: 'us_admin', org_id: ORG, principal: 'human', org_role: 'admin', project_roles: {},
        scopes: ['runner:admin'], htm: 'POST', htu: target, bh: '',
      },
      assertion: { token: h.signAssertion(target, ''), rawBody: Buffer.alloc(0) },
    });
    await expect(testCredential()).rejects.toMatchObject({
      status: 409, code: 'credential.vault_unavailable', message: 'credential operation refused',
    });
    await h.db.pool('vault').query("UPDATE credentials SET status = 'revoked', revoked_at = now() WHERE id = $1", [id]);
    await expect(testCredential()).rejects.toMatchObject({
      status: 409, code: 'credential.revoked', message: 'The credential is revoked. Re-create it to use it again.',
    });
  } finally {
    await h.close();
  }
});

it.skipIf(!hasTestDatabase)('relays a scoped agent revocation through the vault', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await pool.query(`INSERT INTO credentials (id,org_id,name,type,scope,project_id)
      VALUES ('org-key','org','org-key','api-key','org',NULL),
             ('own-key','org','own-key','api-key','project','own'),
             ('other-key','org','other-key','api-key','project','other')`);
    const revoke = vi.fn(async (_url: string, init: RequestInit) => {
      expect(new Headers(init.headers).get('runbook-assertion')).toBe('fresh-assertion');
      await db.pool('vault').query("UPDATE credentials SET status = 'revoked', revoked_at = now() WHERE id = 'own-key'");
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', revoke);
    const handle = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 },
      urls: { vault: 'https://vault.example' }, inboundTokens: {}, outboundTokens: {} });
    const claims = {
      iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'agent',
      org_role: 'member', principal: 'agent' as const, sponsor_id: 'sponsor', project_roles: { own: 'admin' },
      scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
    } satisfies Parameters<typeof handle>[0]['claims'];
    const call = (id: string, options: Partial<Parameters<typeof handle>[0]['claims']> = {}, method = 'POST') => handle(
      { method, target: '', body: undefined, claims: { ...claims, ...options },
        assertion: { token: 'fresh-assertion', rawBody: Buffer.alloc(0) } },
      ['', 'runner', 'v1', 'credentials', id, ...(method === 'POST' ? ['revoke'] : [])],
    );
    await expect(call('own-key', { scopes: ['runner:read'] })).rejects.toMatchObject({ status: 403 });
    await expect(call('other-key')).rejects.toMatchObject({ status: 403 });
    await expect(call('org-key')).rejects.toMatchObject({ status: 403 });
    await expect(call('org-key', { org_role: 'admin' }, 'DELETE')).rejects.toMatchObject({ status: 403 });
    expect(revoke).not.toHaveBeenCalled();
    expect((await call('own-key')).status).toBe(204);
    expect((await call('org-key', { org_role: 'admin' })).status).toBe(204);
    expect(revoke).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('lets the sole project admin revoke and delete an unrestricted Anthropic secret', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await db.admin().query(`INSERT INTO credentials (id,org_id,name,type,scope,project_id,storage,provider_id,anthropic_secret_name,config,sharing,status)
      VALUES ('own-secret','org','own-secret','secret','org',NULL,'anthropic_vault','prov_test','OWN_KEY','{"hosts":[]}','{"projects":["own"]}','active'),
             ('other-secret','org','other-secret','secret','org',NULL,'anthropic_vault','prov_test','OTHER_KEY','{"hosts":[]}','{"projects":["other"]}','active'),
             ('hosted-key','org','hosted-key','api-key','org',NULL,'runbook',NULL,NULL,'{"hosts":["api.example"]}','{"projects":["own"]}','active')`);
    const relayed: string[] = [];
    const relay = vi.fn(async (url: string) => {
      relayed.push(url);
      return new Response(null, { status: 204 });
    });
    vi.stubGlobal('fetch', relay);
    const handle = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 },
      urls: { vault: 'https://vault.example' }, inboundTokens: {}, outboundTokens: {} });
    const claims: Parameters<typeof handle>[0]['claims'] = {
      iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
      org_role: 'member', principal: 'human', session_hash: 'browser-session', project_roles: { own: 'admin' },
      scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
    };
    const call = (id: string, options: Partial<typeof claims> = {}, method = 'POST') => handle(
      { method, target: '', body: undefined, claims: { ...claims, ...options },
        assertion: { token: 'fresh-assertion', rawBody: Buffer.alloc(0) } },
      ['', 'runner', 'v1', 'credentials', id, ...(method === 'POST' ? ['revoke'] : [])],
    );
    // Another project's admin, an editor, and a session-less admin cannot pull it back.
    await expect(call('own-secret', { project_roles: { other: 'admin' } })).rejects.toMatchObject({ status: 403 });
    await expect(call('own-secret', { project_roles: { own: 'editor' } })).rejects.toMatchObject({ status: 403 });
    await expect(call('own-secret', { session_hash: undefined })).rejects.toMatchObject({ status: 403 });
    await expect(call('other-secret')).rejects.toMatchObject({ status: 403 });
    // No widening: an org-scoped hosted credential shared with the project stays org-admin only.
    await expect(call('hosted-key')).rejects.toMatchObject({ status: 403 });
    // A project admin's agent files a proposal without reaching the vault.
    const agent = { principal: 'agent', session_hash: undefined } as const;
    expect((await call('own-secret', agent)).status).toBe(202);
    await expect(call('own-secret', agent, 'DELETE')).rejects.toMatchObject({ status: 403 });
    await expect(call('other-secret', agent)).rejects.toMatchObject({ status: 403 });
    expect(relay).not.toHaveBeenCalled();
    expect((await call('own-secret')).status).toBe(204);
    expect((await call('own-secret', {}, 'DELETE')).status).toBe(204);
    expect((await call('own-secret', { org_role: 'admin', project_roles: {} })).status).toBe(204);
    expect(relayed).toEqual([
      'https://vault.example/internal/credentials/own-secret/revoke',
      'https://vault.example/internal/credentials/own-secret/destroy',
      'https://vault.example/internal/credentials/own-secret/revoke',
    ]);
    // The MFA-blocked path files the same change against the sole project.
    const proposed = await handle(
      { method: 'POST', target: '', body: undefined, proposeOnly: true,
        claims: { ...claims, principal: 'agent', session_hash: undefined },
        assertion: { token: 'fresh-assertion', rawBody: Buffer.alloc(0) } },
      ['', 'runner', 'v1', 'credentials', 'own-secret', 'revoke'],
    );
    expect(proposed.status).toBe(202);
    expect((await pool.query('SELECT project_id, diff FROM proposals WHERE target_id = $1', ['own-secret'])).rows)
      .toEqual(Array.from({ length: 2 }, () => ({ project_id: 'own', diff: { operation: 'revoke' } })));
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('defaults a new model credential to read and preserves explicit labels', async () => {
  const db = await createTestDatabase();
  try {
    const handle = credentialResources(db.pool('api'), { role: 'api', listen: { host: '', port: 0 },
      urls: {}, inboundTokens: {}, outboundTokens: {} });
    const claims = {
      iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
      org_role: 'admin', principal: 'human', project_roles: {}, scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
    } satisfies Parameters<typeof handle>[0]['claims'];
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      expect(url).toMatch(/\/internal\/credential-metadata$/);
      expect(new Headers(init.headers).get('runbook-assertion')).toBe('fresh-assertion');
      return Response.json(await writeCredentialMetadata(db.pool('vault'), claims, JSON.parse(Buffer.from(init.body as Uint8Array).toString())));
    });
    const create = (label?: string) => {
      const body = { type: 'model-provider', name: label ?? 'default model', config: { provider: 'anthropic', endpoint: 'https://api.example' }, label };
      return handle({ method: 'POST', target: '/runner/v1/credentials', claims,
        assertion: { token: 'fresh-assertion', rawBody: Buffer.from(JSON.stringify(body)) }, body,
      }, ['', 'runner', 'v1', 'credentials']);
    };
    expect((await create()).body).toMatchObject({ label: 'read' });
    expect((await create('destructive')).body).toMatchObject({ label: 'destructive' });
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('warns when a saved agent or connection uses a host the organization does not allow', async () => {
  const db = await createTestDatabase();
  try {
    const pool = db.pool('api');
    await db.admin().query(`INSERT INTO groups(group_id,name,kind,projects) VALUES ('g','Group','native','["p"]'), ('claude','Claude','anthropic','["p"]');
      UPDATE policy SET default_egress = '[{"host":"open.example","label":"write"},{"host":"reads.example","label":"read"},{"host":"private.example","label":"read"}]'`);
    const claims = {
      iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user', session_hash: 'session',
      org_role: 'admin', principal: 'human', project_roles: { p: 'admin' }, scopes: ['runner:read', 'runner:admin'], htm: 'POST', htu: '', bh: '',
    } satisfies UserAssertionClaims;
    const handle = publicResources(pool, { role: 'api', listen: { host: '', port: 0 }, urls: {}, inboundTokens: {}, outboundTokens: {} }, async () => {});
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => Response.json(await writeCredentialMetadata(db.pool('vault'), claims,
      JSON.parse(Buffer.from(init.body as Uint8Array).toString()), /credential-metadata\/(.+)$/.exec(url)?.[1])));
    const call = async (method: string, path: string, body?: unknown) => (await handle({ method, target: `/runner/v1${path}`, claims, body,
      assertion: { token: 'fresh', rawBody: Buffer.from(JSON.stringify(body ?? null)) } })).body as { id: string; warnings?: unknown[] };
    const blocked = { code: 'egress.host_not_allowed', host: 'api.example',
      message: "The organization doesn't allow api.example, so requests to it are blocked. An organization admin can change Default egress on the runner Policy page." };

    const agent = { name: 'checker', group_id: 'g', egress: [{ host: 'API.example', label: 'read' }, { host: 'open.example', label: 'write' }, { host: 'reads.example', label: 'write' }] };
    const saved = await call('POST', '/projects/p/agents', agent);
    expect(saved.warnings).toEqual([blocked, expect.objectContaining({ code: 'egress.host_read_only', host: 'reads.example' })]);
    // It never lists what else the organization allows.
    expect(JSON.stringify(saved)).not.toContain('private.example');
    expect((await call('GET', `/projects/p/agents/${saved.id}`)).warnings).toEqual(saved.warnings);
    // Anthropic's cloud sandbox never goes through this policy.
    expect(await call('POST', '/projects/p/agents', { ...agent, name: 'cloud', group_id: 'claude' })).not.toHaveProperty('warnings');

    const connection = { name: 'key', type: 'api-key', label: 'read', config: { hosts: ['api.example'], header_name: 'authorization', header_format: 'Bearer {}' } };
    const created = await call('POST', '/credentials', connection);
    expect(created.warnings).toEqual([blocked]);
    expect((await call('GET', `/credentials/${created.id}`)).warnings).toEqual([blocked]);

    await db.admin().query(`UPDATE policy SET default_egress = '[{"host":"api.example","label":"write"},{"host":"open.example","label":"write"},{"host":"reads.example","label":"write"}]'`);
    expect(await call('PATCH', `/projects/p/agents/${saved.id}`, { description: 'Checks' })).not.toHaveProperty('warnings');
    expect(await call('GET', `/credentials/${created.id}`)).not.toHaveProperty('warnings');
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('reserves sharing writes for the vault', async () => {
  const db = await createTestDatabase();
  try {
    await expect(db.pool('api').query("UPDATE credentials SET sharing = DEFAULT WHERE id = 'absent'"))
      .rejects.toMatchObject({ code: '42501' });
    await expect(db.pool('vault').query("UPDATE credentials SET sharing = DEFAULT WHERE id = 'absent'"))
      .resolves.toMatchObject({ rowCount: 0 });
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('applies an approved credential policy through the vault under the approver assertion', async () => {
  const h = await startHarness();
  try {
    const handle = publicResources(h.db.pool('api'), {
      role: 'api', listen: { host: '', port: 0 }, urls: { vault: h.url },
      inboundTokens: {}, outboundTokens: { vault: TOKENS.api },
    }, async () => {});
    const metadata = await h.call('POST', '/internal/credential-metadata', {
      name: 'model', type: 'model-provider', config: { provider: 'anthropic', endpoint: 'https://model.example' },
    });
    expect(metadata.status).toBe(200);
    const id = metadata.json.id as string;
    const claims: UserAssertionClaims = {
      iss: 'https://core.example', aud: 'runner:install_test', iat: 0, exp: 60, jti: 'fixture',
      user_id: 'us_admin', org_id: ORG, principal: 'human', org_role: 'admin', project_roles: {},
      scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
    };
    const proposed = await handle({
      method: 'PATCH', target: `/runner/v1/credentials/${id}`,
      claims: { ...claims, user_id: 'agent', principal: 'agent' },
      body: { name: 'reviewed model', sharing: { projects: 'all' } },
    });
    expect(proposed.status).toBe(202);
    const proposalId = (proposed.body as { id: string }).id;
    const target = `/runner/v1/proposals/${proposalId}/approve`;
    const approve = (token: string) => handle({
      method: 'POST', target, claims, body: undefined, assertion: { token, rawBody: Buffer.alloc(0) },
    });
    await expect(approve(h.signAssertion(target + '-other', ''))).rejects.toMatchObject({ status: 401 });
    expect(await approve(h.signAssertion(target, ''))).toEqual({ status: 204 });
    expect((await h.db.pool('api').query('SELECT name, sharing FROM credentials WHERE id = $1', [id])).rows)
      .toEqual([{ name: 'reviewed model', sharing: { projects: 'all' } }]);
    expect((await h.db.pool('api').query('SELECT status, decided_by FROM proposals WHERE id = $1', [proposalId])).rows)
      .toEqual([{ status: 'approved', decided_by: 'us_admin' }]);
  } finally {
    await h.close();
  }
});

it.skipIf(!hasTestDatabase)('proposes unrestricted credentials and requires acknowledgment from the project admin reviewer', async () => {
  const h = await startHarness();
  try {
    const provider = await insertClaudeProvider(h, 'https://claude.example');
    const handle = publicResources(h.db.pool('api'), {
      role: 'api', listen: { host: '', port: 0 }, urls: { vault: h.url },
      inboundTokens: {}, outboundTokens: { vault: TOKENS.api },
    }, async () => {});
    const claims: UserAssertionClaims = {
      iss: 'https://core.example', aud: 'runner:install_test', iat: 0, exp: 60, jti: 'fixture',
      user_id: 'us_admin', org_id: ORG, principal: 'human', org_role: 'member', project_roles: { own: 'admin' },
      session_hash: 'browser-session', scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
    };
    const proposed = await handle({
      method: 'POST', target: '/runner/v1/credentials',
      claims: { ...claims, user_id: 'agent', principal: 'agent', project_roles: { own: 'editor' } },
      body: { name: 'hostless', type: 'secret', storage: 'anthropic_vault', provider_id: provider,
        secret_name: 'ANY_HOST_KEY', config: { hosts: [] }, sharing: { projects: ['own'] }, unrestricted_ack: true },
    });
    expect(proposed.status).toBe(202);
    const proposalId = (proposed.body as { id: string }).id;
    const target = `/runner/v1/proposals/${proposalId}/approve`;
    function approve(actor: Partial<UserAssertionClaims> = {}, body?: { unrestricted_ack: true }) {
      const payload = body ? JSON.stringify(body) : '';
      const approver = { ...claims, ...actor };
      return handle({ method: 'POST', target, claims: approver, body,
        assertion: { token: h.signAssertion(target, payload, { org_role: approver.org_role, project_roles: approver.project_roles, session_hash: approver.session_hash }), rawBody: Buffer.from(payload) } });
    }
    await expect(approve({ project_roles: { own: 'editor' } }, { unrestricted_ack: true }))
      .rejects.toMatchObject({ status: 403 });
    await expect(approve({ project_roles: { other: 'admin' } }, { unrestricted_ack: true }))
      .rejects.toMatchObject({ status: 403 });
    await expect(approve()).rejects.toMatchObject({ status: 400, code: 'credential.anthropic_unrestricted_ack_required' });
    expect(await approve({}, { unrestricted_ack: true })).toEqual({ status: 204 });
    const audit = await h.db.pool('api').query(`SELECT actor, detail, resource_id FROM audit_log
      WHERE action = 'credential.anthropic_unrestricted_enabled'`);
    expect(audit.rows).toEqual([{ actor: { kind: 'user', id: 'us_admin' }, detail: { project_id: 'own' },
      resource_id: expect.any(String) }]);
  } finally {
    await h.close();
  }
});

// Design §5.3: a credential for "all groups" doesn't reach the Anthropic
// runner's group; only an explicit group list naming it does. Checked where
// runner-api lists a step's credentials and again where the vault releases one.
async function groupCase(groups: string) {
  const db = await createTestDatabase();
  const admin = db.admin();
  await admin.query(`INSERT INTO groups(group_id,name,kind,projects) VALUES
      ('rg_anthropic','anthropic','anthropic','["p"]'), ('rg_native','native','native','["p"]');
    INSERT INTO agents(id,project_id,group_id,name,status) VALUES
      ('anthropic_agent','p','rg_anthropic','claude','active'), ('native_agent','p','rg_native','native','active')`);
  await admin.query(`INSERT INTO credentials(id,org_id,name,type,label,sharing,delivery,status,groups)
    VALUES ('shared','org','datadog','api-key','read','{"projects":["p"]}','["proxy","mcp"]','active',$1)`, [groups]);
  const pool = db.pool('api');
  const versions: Record<string, string> = {};
  for (const agent of ['anthropic_agent', 'native_agent']) {
    versions[agent] = (await saveAgentVersion(pool, { agentId: agent, projectId: 'p', actorId: 'user',
      config: { profiles: [], credentials: [{ credential_id: 'shared', delivery: 'proxy' }, { credential_id: 'shared', delivery: 'mcp' }],
        limits: { max_cost_usd: 1, max_tokens: 100, timeout_s: 60 } },
      ceiling: { profiles: [], credentials: [], tools: [], hosts: [], max_cost_usd: 1, max_tokens: 100, timeout_s: 60 } })).id;
  }
  const capability = (agent: 'anthropic_agent' | 'native_agent') => ({
    sub: 'step', runner_id: 'runner', group_id: agent === 'anthropic_agent' ? 'rg_anthropic' : 'rg_native', project_id: 'p',
    agent_id: agent, agent_version: versions[agent]!, connections: null, destructive: false, model_profile: null,
  });
  const visible = async (agent: 'anthropic_agent' | 'native_agent') => {
    const verifier = { verifyCapability: async () => capability(agent) } as unknown as Parameters<typeof gatewayResources>[1];
    const route = gatewayResources(pool, verifier, 'org').find(({ path }) => path === '/internal/egress/policy')!;
    const egress = await route.handle({ caller: 'gateway', params: {}, body: { capability: 'fixture' } });
    return (egress.body as { credentialLabels: Record<string, string> }).credentialLabels;
  };
  const released = async (agent: 'anthropic_agent' | 'native_agent') => {
    const vault = db.pool('vault');
    const { rows: [credential] } = await vault.query('SELECT * FROM credentials WHERE id = $1', ['shared']);
    return checkRunnerPolicy(vault, capability(agent) as Parameters<typeof checkRunnerPolicy>[1], credential, 'proxy')
      .then(() => true, (error: { status?: number }) => { expect(error.status).toBe(403); return false; });
  };
  return { db, visible, released };
}

it.skipIf(!hasTestDatabase)('all_groups_credential_not_released_to_anthropic_group', async () => {
  const { db, visible, released } = await groupCase('"all"');
  try {
    expect(await visible('native_agent')).toEqual({ shared: 'read' });
    expect(await released('native_agent')).toBe(true);
    expect(await visible('anthropic_agent')).toEqual({});
    expect(await released('anthropic_agent')).toBe(false);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('explicit_anthropic_group_credential_released', async () => {
  const { db, visible, released } = await groupCase('["rg_anthropic"]');
  try {
    expect(await visible('anthropic_agent')).toEqual({ shared: 'read' });
    expect(await released('anthropic_agent')).toBe(true);
    expect(await visible('native_agent')).toEqual({});
    expect(await released('native_agent')).toBe(false);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('passes the signed review to the live vault and refuses a replayed assertion',async()=>{
 const h=await startHarness();
 try{
  const {id}=await insertCredential(h);
  const handle=publicResources(h.db.pool('api'),{role:'api',listen:{host:'',port:0},urls:{vault:h.url},inboundTokens:{},outboundTokens:{vault:TOKENS.api}},async()=>{},undefined,undefined,true);
  const path='/runner/v1/credentials/'+id;
  const claims:UserAssertionClaims={iss:'https://core.example',aud:'runner:install_test',iat:0,exp:60,jti:'t',user_id:'us_admin',org_id:ORG,principal:'agent',org_role:'admin',project_roles:{},scopes:['runner:admin','runner:read'],htm:'POST',htu:'',bh:''};
  const current=await handle({method:'GET',target:path,claims,body:null});
  if(!('etag' in current))throw Error('missing baseline');
  const config_review={protocol:'config_review_v1',interaction:'pat',credential_id:'pat:test',agent_config:'auto',policy_revision:1,target:path,method:'PATCH',if_match:current.etag,idempotency_key:'relay'} as const;
  const send=(stage:string,body:unknown)=>{
    const target='/runner/v1/config-review/v1/'+stage;
    const rawBody=Buffer.from(JSON.stringify(body));
    const token=h.signAssertion(target,rawBody.toString(),{principal:'agent',config_review});
    return ()=>handle({method:'POST',target,claims:{...claims,config_review},body,assertion:{token,rawBody}});
  };
  expect((await send('prepare',null)()).body).toMatchObject({protocol:'config_review_v1'});
  const apply=send('apply',{change:{label:'read'},submitter:null});
  expect((await apply()).body).toMatchObject({id,label:'read'});
  await expect(apply()).rejects.toMatchObject({status:401});
  expect((await send('apply',{change:{label:'read'},submitter:null})()).status).toBe(200);
 }finally{await h.close()}
});

it.skipIf(!hasTestDatabase)('keeps revocation pending on vault failure and skips the provider after a lost acknowledgement',async()=>{
 const h=await startHarness({core:{baseUrl:'https://core.example',releaseToken:TOKENS.release},gateway:{baseUrl:'https://gateway.example',token:TOKENS.gateway}});
 try{
  const {id}=await insertCredential(h);
  const pool=h.db.pool('api');
  const handle=publicResources(pool,{role:'api',listen:{host:'',port:0},urls:{vault:h.url},inboundTokens:{},outboundTokens:{vault:TOKENS.api}},async()=>{},undefined,undefined,true);
  const claims:UserAssertionClaims={iss:'https://core.example',aud:'runner:install_test',iat:0,exp:60,jti:'t',user_id:'us_admin',org_id:ORG,principal:'agent',org_role:'admin',project_roles:{},scopes:['runner:admin','runner:read'],htm:'POST',htu:'',bh:''};
  const person={...claims,principal:'human' as const,session_hash:'browser'};
  const revoke=vi.spyOn(h.vault.releases!,'revoke').mockRejectedValueOnce(Error('remote error')).mockImplementationOnce(async()=>{
    await h.db.pool('vault').query("UPDATE credentials SET status='revoked',revoked_at=now() WHERE id=$1",[id]);
    throw Error('lost acknowledgement');
  });
  const submit=()=>handle({claims,method:'POST',target:'/runner/v1/credentials/'+id+'/revoke',body:{}});
  const submitted=await submit();
  expect(submitted.status).toBe(202);
  expect(revoke).not.toHaveBeenCalled();
  const path='/runner/v1/proposals/'+(submitted.body as {id:string}).id;
  const read=async()=> (await handle({claims:person,method:'GET',target:path,body:null})).body as {review_digest:string;retry_attempt?:string;status:string};
  const approve=async()=>{
    const p=await read();
    const body={review_digest:p.review_digest,retry_attempt:p.retry_attempt??undefined};
    const target=path+'/approve';
    const rawBody=Buffer.from(JSON.stringify(body));
    const token=h.signAssertion(target,rawBody.toString(),{session_hash:'browser'});
    return handle({claims:person,method:'POST',target,body,assertion:{token,rawBody}});
  };
  await expect(approve()).rejects.toMatchObject({code:'credential.vault_unavailable'});
  expect(await read()).toMatchObject({status:'open',retry_attempt:expect.any(String)});
  await expect(approve()).rejects.toMatchObject({code:'credential.vault_unavailable'});
  expect((await approve()).status).toBe(204);
  expect((await read()).status).toBe('approved');
  expect(revoke).toHaveBeenCalledTimes(2);
 }finally{await h.close()}
});

it('explains how to configure a read probe without relaying a raw vault error', async () => {
  const pool = { query: async () => ({ rowCount: 1 }) } as unknown as Parameters<typeof credentialResources>[0];
  const handle = credentialResources(pool, { role: 'api', listen: { host: '', port: 0 },
    urls: { vault: 'https://vault.example' }, inboundTokens: {}, outboundTokens: {} });
  vi.stubGlobal('fetch', async () => Response.json({ error: { code: 'credential.test_read_required', message: 'private' } }, { status: 422 }));
  try {
    const target = '/runner/v1/credentials/c/test';
    await expect(handle({ method: 'POST', target, body: undefined, assertion: { rawBody: Buffer.from('{}'), token: 'fixture' },
      claims: { iss: 'core', aud: 'runner:install', jti: 'once', iat: 0, exp: 60, org_id: 'org', user_id: 'user',
        org_role: 'admin', principal: 'human', project_roles: {}, scopes: ['runner:admin'], htm: 'POST', htu: target, bh: '' } },
    target.split('/'))).rejects.toMatchObject({ status: 422, code: 'credential.test_unavailable',
      message: expect.stringMatching(/rules allow no read request.*test.*GET.*HEAD.*path/i) });
  } finally { vi.unstubAllGlobals(); }
});
