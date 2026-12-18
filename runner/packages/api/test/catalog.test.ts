import { writeCredentialMetadata } from '@runbook/runner-vault/credential-metadata';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Tool } from '@runbook/runner-shared/contracts/catalog';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { loadCeiling, type AgentConfig } from '../src/resources/agents.ts';
import { gatewayResources } from '../src/resources/gateway.ts';
import { publicResources } from '../src/resources/public.ts';

it.skipIf(!hasTestDatabase)('authors the catalog, discovers through the gateway path and pins only reviewed snapshots', async () => {
  const db = await createTestDatabase();
  const sync = vi.fn(async () => {});
  const claims: UserAssertionClaims = {
    aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
    org_role: 'admin', principal: 'human', project_roles: { p: 'admin' }, scopes: ['runner:admin', 'runner:read'],
    htm: 'POST', htu: '', bh: '',
  };
  const handle = publicResources(db.pool('api'), {
    role: 'api', listen: { host: '', port: 0 }, urls: { vault: 'https://vault.example' },
    inboundTokens: {}, outboundTokens: { vault: 'vault-process-token' },
  }, sync);
  const call = (method: string, path: string, body?: unknown) => handle({
    method, target: '/runner/v1' + path, claims, body,
    ...(body !== undefined && { assertion: { token: 'fixture-assertion', rawBody: Buffer.from(JSON.stringify(body)) } }),
  });
  let tools: Tool[] = [
    { name: 'read', inputSchema: { type: 'object', properties: {} }, description: 'Read' },
    { name: 'retired', inputSchema: { type: 'object' }, description: 'Retired' },
    { name: 'stable', inputSchema: { type: 'object', properties: {} }, description: 'Stable' },
  ];
  const outbound = vi.fn(async (url: string, init: RequestInit) => {
    if (url.endsWith('/internal/credential-metadata')) {
      return Response.json(await writeCredentialMetadata(db.pool('vault'), claims, JSON.parse(Buffer.from(init.body as Uint8Array).toString())));
    }
    return Response.json({ tools });
  });
  vi.stubGlobal('fetch', outbound);
  try {
    expect((await call('POST', '/groups', { group_id: 'g', name: 'test', projects: ['p'] })).status).toBe(201);
    expect((await call('PUT', '/policy', { project_limits: { p: { concurrency: 2 } }, run_max_cost_usd: 1 })).status).toBe(200);
    expect((await call('GET', '/policy')).body).toMatchObject({ project_limits: { p: { concurrency: 2 } } });

    const credential = await call('POST', '/credentials', {
      name: 'provider-key', type: 'model-provider', config: { provider: 'anthropic', endpoint: 'https://model.example' },
    });
    const credential_id = (credential.body as { id: string }).id;
    const provider = await call('POST', '/providers', {
      name: 'test-provider', type: 'anthropic', auth: 'stored', endpoint: 'https://model.example',
      credential_id, models: [{ id: 'model', input_usd_per_million: 1, output_usd_per_million: 2 }],
    });
    expect(provider.status).toBe(201);
    const provider_id = (provider.body as { id: string }).id;
    const profile = await call('POST', '/profiles', { name: 'fast', provider_id, model: 'model', sharing: { projects: ['p'] } });
    expect(profile.status).toBe(201);
    const profileId = (profile.body as { id: string }).id;
    expect((await call('PATCH', '/profiles/' + profileId, { name: 'default' })).body).toMatchObject({ name: 'default' });
    expect((await call('GET', '/profiles')).body).toMatchObject({ items: [{ name: 'default' }] });

    const proposed = await handle({
      method: 'POST', target: '/runner/v1/profiles',
      claims: { ...claims, user_id: 'agent', principal: 'agent' },
      body: { name: 'proposed', provider_id, model: 'model' },
    });
    expect(proposed.status).toBe(202);
    const proposalId = (proposed.body as { id: string }).id;
    expect((await call('POST', '/proposals/' + proposalId + '/approve')).status).toBe(204);
    const profiles = (await call('GET', '/profiles')).body as { items: { id: string; name: string }[] };
    const proposedProfile = profiles.items.find(({ name }) => name === 'proposed');
    expect(proposedProfile).toBeDefined();
    await call('DELETE', '/profiles/' + proposedProfile!.id);

    const mcp = await call('POST', '/mcp-servers', { name: 'fixture', url: 'https://mcp.example/', transport: 'streamable-http',
      sharing: { projects: ['p'] }, tool_labels: { read: 'read' }, never_allowed: ['retired'] });
    const id = (mcp.body as { id: string }).id;
    const discovered = await call('POST', `/mcp-servers/${id}/discover`);
    expect(discovered.body).toMatchObject({ snapshot_id: expect.any(String), tools });
    expect(outbound).toHaveBeenCalledWith('https://vault.example/internal/mcp/discover', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ url: 'https://mcp.example', transport: 'streamable-http' }),
    }));
    const snapshot_id = (discovered.body as { snapshot_id: string }).snapshot_id;
    expect((await call('GET', `/mcp-servers/${id}`)).body).toMatchObject({ pinned_snapshot_id: null });
    expect((await call('POST', `/mcp-servers/${id}/pin`, { snapshot_id })).body).toMatchObject({ pinned_snapshot_id: snapshot_id });
    const serverPath = `/mcp-servers/${id}`;
    const pickerPath = '/projects/p/mcp-tools';
    const read = (path: string, project_roles: UserAssertionClaims['project_roles']) => handle({
      method: 'GET', target: '/runner/v1' + path, body: undefined,
      claims: { ...claims, org_role: 'member', project_roles, scopes: ['runner:read'] },
    });

    expect((await read(serverPath + '/tools', { p: 'viewer' })).body).toMatchObject({
      snapshot: { snapshot_id, tools },
    });
    expect((await read(pickerPath, { p: 'viewer' })).body).toEqual({
      items: [{ id, name: 'fixture', pinned_snapshot_id: snapshot_id,
        tools: [{ name: 'read', label: 'read' }, { name: 'stable', label: 'destructive' }] }],
    });
    await expect(read(pickerPath, {})).rejects.toMatchObject({ status: 403 });
    await expect(read(serverPath + '/tools', { other: 'viewer' })).rejects.toMatchObject({ status: 404 });
    await expect(read(serverPath + '/drift', { other: 'viewer' })).rejects.toMatchObject({ status: 404 });
    expect((await read('/projects/other/mcp-tools', { other: 'viewer' })).body).toEqual({ items: [] });
    expect((await call('GET', serverPath)).body).toMatchObject({ pinned_tool_count: 3, drift: false });

    const reordered = [...tools].reverse();
    tools = reordered;
    await call('POST', serverPath + '/discover');
    expect((await call('GET', serverPath)).body).toMatchObject({ drift: false });
    expect((await call('GET', serverPath + '/drift')).body).toMatchObject({
      changes: { added: [], changed: [], removed: [] },
    });

    const [stable, retired, previous] = reordered;
    tools = [
      { ...previous!, inputSchema: { type: 'object', required: ['query'] } },
      { name: 'new', inputSchema: { type: 'object' }, description: 'New' },
      { ...stable!, inputSchema: { properties: {}, type: 'object' } },
    ];
    const latest = await call('POST', serverPath + '/discover');
    expect((await read(serverPath + '/drift', { p: 'viewer' })).body).toEqual({
      latest: latest.body,
      changes: {
        added: ['new'], changed: [{ name: 'read', before: previous, schema_changed: true }],
        removed: [retired],
      },
    });
    expect((await call('GET', '/mcp-servers')).body).toMatchObject({
      items: [{ id, pinned_tool_count: 3, drift: true }],
    });
    expect((await read(pickerPath, { p: 'viewer' })).body).toMatchObject({
      items: [{ tools: [{ name: 'read' }, { name: 'stable' }] }],
    });

    const reviewed = (latest.body as { snapshot_id: string }).snapshot_id;
    await expect(call('POST', serverPath + '/pin', {
      snapshot_id: 'bad-pin', tool_labels: { read: 'write' }, never_allowed: ['read'],
    })).rejects.toMatchObject({ status: 409 });
    expect((await call('GET', serverPath)).body).toMatchObject({
      pinned_snapshot_id: snapshot_id, tool_labels: { read: 'read' }, never_allowed: ['retired'],
    });
    expect((await call('POST', serverPath + '/pin', {
      snapshot_id: reviewed, tool_labels: { read: 'read', new: 'write' }, never_allowed: ['new'],
    })).body).toMatchObject({
      pinned_snapshot_id: reviewed, tool_labels: { read: 'read', new: 'write' }, never_allowed: ['new'],
    });

    await call('PATCH', `/mcp-servers/${id}`, { url: 'https://changed.example/' });
    expect((await call('GET', serverPath + '/tools')).body).toEqual({ snapshot: null });
    expect((await call('GET', serverPath + '/drift')).body).toEqual({
      latest: null, changes: { added: [], changed: [], removed: [] },
    });
    expect((await call('GET', `/mcp-servers/${id}`)).body).toMatchObject({ pinned_snapshot_id: null });
    await expect(call('POST', `/mcp-servers/${id}/pin`, { snapshot_id })).rejects.toMatchObject({ status: 409 });

    expect((await call('GET', '/mcp-servers?presets=true')).body).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ name: 'linear-readonly' })]),
    });
    expect((await call('GET', '/credentials?presets=true')).body).toMatchObject({
      items: expect.arrayContaining([expect.objectContaining({ type: 'api-key' })]),
    });
    expect(sync).toHaveBeenCalled();
    expect((await call('DELETE', `/mcp-servers/${id}`)).status).toBe(204);
    expect((await call('GET', `/mcp-servers/${id}`)).status).toBe(404);
    expect((await read(pickerPath, { p: 'viewer' })).body).toEqual({ items: [] });
    expect((await call('DELETE', '/profiles/' + profileId)).status).toBe(204);
    expect((await call('DELETE', '/providers/' + provider_id)).status).toBe(204);
    expect((await call('DELETE', '/groups/g')).status).toBe(204);
  } finally {
    vi.unstubAllGlobals();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('derives and confirms the attached Vertex destination, rebinding only on destination changes', async () => {
  const db = await createTestDatabase();
  const claims: UserAssertionClaims = {
    aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
    org_role: 'admin', principal: 'human', project_roles: {}, scopes: ['runner:admin'], htm: 'POST', htu: '', bh: '',
  };
  const handle = publicResources(db.pool('api'), {
    role: 'api', listen: { host: '', port: 0 }, urls: { vault: 'https://vault.example' },
    inboundTokens: {}, outboundTokens: { vault: 'vault-process-token' },
  }, async () => {});
  let allowed = false;
  const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async (url, init) => {
    expect(url).toBe('https://vault.example/internal/vertex/validate');
    expect(init?.headers).toMatchObject({ authorization: 'Bearer vault-process-token' });
    const { project_id, region } = JSON.parse(String(init?.body));
    return new Response(null, { status: allowed && project_id === 'example-project' && ['global', 'us-east5'].includes(region) ? 204 : 403 });
  });
  const save = (body: unknown, id?: string) => handle({
    method: id ? 'PATCH' : 'POST', target: '/runner/v1/providers' + (id ? '/' + id : ''), claims, body,
  });
  const binding = (id: string) => db.admin().query<{ attached_binding_id: string }>(
    'SELECT attached_binding_id FROM providers WHERE id = $1', [id]).then(({ rows }) => rows[0]!.attached_binding_id);
  const base = { name: 'Google identity', type: 'vertex-gemini', auth: 'attached', project_id: 'example-project', region: 'global',
    models: [{ id: 'gemini-4-hydrogen', input_usd_per_million: 1.5, output_usd_per_million: 7.5 }] };
  try {
    for (const patch of [
      { project_id: 'example-project/path' }, { region: 'us' }, { region: 'us-east5.example' },
      { endpoint: 'https://example.com' }, { endpoint: 'https://us-east5-aiplatform.googleapis.com' }, { credential_id: 'stored' },
      { models: [{ ...base.models[0], output_usd_per_million: -1 }] }, { models: [base.models[0], base.models[0]] },
      { models: [{ ...base.models[0], id: '../model' }] }, { type: 'bedrock' },
    ]) await expect(save({ ...base, ...patch })).rejects.toMatchObject({ status: 422 });
    await expect(save(base)).rejects.toMatchObject({ code: 'catalog.attached_identity_disabled' });
    allowed = true;
    await expect(save({ ...base, region: 'us-east1' })).rejects.toMatchObject({ code: 'catalog.attached_identity_disabled' });
    const saved = await save(base);
    const { id } = saved.body as { id: string };
    expect(saved.body).toMatchObject({ credential_id: null,
      endpoint: 'https://aiplatform.googleapis.com/v1/projects/example-project/locations/global/publishers/google/models' });
    const original = await binding(id);
    await save({ name: 'Vertex model' }, id);
    expect(await binding(id)).toBe(original);
    const endpoint = 'https://us-east5-aiplatform.googleapis.com/v1/projects/example-project/locations/us-east5/publishers/anthropic/models';
    const change = { type: 'vertex', region: 'us-east5',
      models: [{ id: 'claude-sonnet-5-5', input_usd_per_million: 2, output_usd_per_million: 10 }] };
    await expect(save(change, id)).rejects.toMatchObject({ code: 'catalog.binding_confirmation_required' });
    await expect(save({ ...change, confirm_binding: 'stale' }, id)).rejects.toMatchObject({ code: 'catalog.binding_confirmation_required' });
    expect((await save({ ...change, confirm_binding: endpoint }, id)).body).toMatchObject({ endpoint, type: 'vertex' });
    expect(await binding(id)).not.toBe(original);
    const bindingId = await binding(id);
    await expect(save({ project_id: 'other-project' }, id)).rejects.toMatchObject({ code: 'catalog.binding_confirmation_required' });
    const unlisted = 'https://us-east5-aiplatform.googleapis.com/v1/projects/other-project/locations/us-east5/publishers/anthropic/models';
    await expect(save({ project_id: 'other-project', confirm_binding: unlisted }, id))
      .rejects.toMatchObject({ code: 'catalog.attached_identity_disabled' });
    const proposal = await handle({
      method: 'PATCH', target: '/runner/v1/providers/' + id,
      claims: { ...claims, user_id: 'agent', principal: 'agent' },
      body: { project_id: 'other-project', confirm_binding: unlisted },
    });
    expect(proposal.status).toBe(202);
    await expect(handle({
      method: 'POST', target: '/runner/v1/proposals/' + (proposal.body as { id: string }).id + '/approve', claims, body: undefined,
    })).rejects.toMatchObject({ code: 'catalog.attached_identity_disabled' });
    expect(await binding(id)).toBe(bindingId);
    const events = await db.admin().query("SELECT detail FROM audit_log WHERE resource_id = $1 AND action = 'catalog.updated'", [id]);
    expect(events.rows.map(({ detail }) => detail)).toContainEqual({
      old_binding: { id: original, project_id: 'example-project', region: 'global', publisher: 'google' },
      new_binding: { id: bindingId, project_id: 'example-project', region: 'us-east5', publisher: 'anthropic' },
    });
    await save({ sharing: { projects: ['p'] } }, id);
    const profile = await handle({ method: 'POST', target: '/runner/v1/profiles', claims,
      body: { name: 'default', provider_id: id, model: 'claude-sonnet-5-5', sharing: { projects: ['p'] } } });
    const profileId = (profile.body as { id: string }).id;
    const config: AgentConfig = { profiles: [profileId], credentials: [], limits: { max_tokens: 100, max_cost_usd: 1, timeout_s: 60 } };
    const pool = db.pool('api');
    const ceiling = await loadCeiling(pool, config, 'p', 'org');
    expect(ceiling.credentials).toEqual([{ id: bindingId, name: 'Vertex model', delivery: ['model'], label: 'read' }]);
    expect(ceiling.profile_models).toEqual({ default: 'claude-sonnet-5-5' });
    await pool.query(`INSERT INTO groups (group_id, name) VALUES ('g', 'default');
      INSERT INTO agents (id, project_id, group_id, name, status) VALUES ('a', 'p', 'g', 'agent', 'active')`);
    await pool.query(`INSERT INTO agent_versions (id, agent_id, version, config, ceiling, created_by)
      VALUES ('v', 'a', 1, $1, $2, 'human')`, [config, ceiling]);
    const verifier = {
      verifyCapability: async () => ({ project_id: 'p', group_id: 'g', agent_id: 'a',
        agent_version: 'v', runner_id: 'r', model_profile: 'default' }),
    } as unknown as Parameters<typeof gatewayResources>[1];
    const routes = gatewayResources(pool, verifier, 'org');
    const model = routes.find(({ path }) => path === '/internal/model/profile')!;
    const resolved = await model.handle({ caller: 'gateway', params: {}, body: { capability: 'fixture', profile: 'default' } });
    expect(resolved.body).toMatchObject({ credentialId: bindingId, inputUsdPerMillion: 2.2, outputUsdPerMillion: 11,
      vertexBinding: { provider: 'vertex', project_id: 'example-project', region: 'us-east5', publisher: 'anthropic', endpoint } });
    const worker = routes.find(({ path }) => path === '/internal/worker/step')!;
    expect((await worker.handle({ caller: 'worker', runnerId: 'r', params: {}, body: { capability: 'fixture' } })).body)
      .toMatchObject({ credentials: [{ credential_id: bindingId, delivery: 'model' }] });

  } finally {
    outbound.mockRestore();
    await db.drop();
  }
});

describe.skipIf(!hasTestDatabase)('Anthropic providers and policy', () => {
  const claims: UserAssertionClaims = {
    aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
    org_role: 'owner', principal: 'human', session_hash: 'browser', project_roles: { p: 'admin' },
    scopes: ['runner:admin', 'runner:read'], htm: 'POST', htu: '', bh: '',
  };
  const models = [{ id: 'claude-sonnet-5-5', input_usd_per_million: 3, output_usd_per_million: 15 }];
  let db: Awaited<ReturnType<typeof createTestDatabase>>;
  let call: (method: string, path: string, body?: unknown) => Promise<{ status?: number; body?: unknown }>;

  beforeAll(async () => {
    db = await createTestDatabase();
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,status,groups,sharing,delivery) VALUES
      ('key','org','claude key','api-key','active','["rg_anthropic"]','{"projects":"none"}','["model"]'),
      ('revoked','org','old key','api-key','revoked','["rg_anthropic"]','{"projects":"none"}','["proxy"]'),
      ('proxykey','org','new key','api-key','active','["rg_anthropic"]','{"projects":[]}','["proxy"]'),
      ('sharedkey','org','shared key','api-key','active','["rg_anthropic"]','{"projects":["p"]}','["proxy"]'),
      ('everywherekey','org','key for all','api-key','active','["rg_anthropic"]','{"projects":"all"}','["proxy"]'),
      ('envkey','org','environment key','api-key','active','["rg_anthropic"]','{"projects":"none"}','["proxy"]'),
      ('model','org','model key','model-provider','active','"all"','{"projects":["p"]}','["model"]')`);
    const handle = publicResources(db.pool('api'), {
      role: 'api', listen: { host: '', port: 0 }, urls: {}, inboundTokens: {}, outboundTokens: {},
    }, async () => undefined);
    call = (method, path, body) => handle({ method, target: '/runner/v1' + path, claims, body });
  });
  afterAll(async () => db?.drop());

  it('anthropic_api_provider_requires_api_key_credential', async () => {
    const provider = (body: Record<string, unknown>) => call('POST', '/providers', {
      name: `claude-${Math.random()}`, type: 'anthropic-api', auth: 'stored', credential_id: 'key', workspace_id: 'wrkspc_01AbCd',
      models, ...body });
    const created = await provider({});
    expect(created).toMatchObject({ status: 201, body: { type: 'anthropic-api', credential_id: 'key', endpoint: null,
      workspace_id: 'wrkspc_01AbCd' } });
    expect(await provider({ endpoint: 'https://claude.example/' })).toMatchObject({ body: { endpoint: 'https://claude.example' } });
    // The key a Claude API provider uses gains model delivery (the vault still releases it only to the coordinator).
    const delivery = async () => (await db.admin().query("SELECT delivery FROM credentials WHERE id = 'proxykey'")).rows[0]?.delivery;
    expect(await delivery()).toEqual(['proxy']);
    await provider({ credential_id: 'proxykey' });
    expect(await delivery()).toEqual(['proxy', 'model']);
    await provider({ credential_id: 'proxykey' });
    expect(await delivery()).toEqual(['proxy', 'model']);
    // Only the coordinator reads a Claude API key: one shared with a project (an agent there could use it as a proxy
    // credential) is refused, with its reason.
    for (const credential of ['sharedkey', 'everywherekey']) {
      await expect(provider({ credential_id: credential })).rejects.toMatchObject({ status: 422, code: 'catalog.provider_key_shared' });
    }
    // An environment key is never a provider's key.
    await db.admin().query(`INSERT INTO environments(id,org_id,name) VALUES ('keyed','org','Keyed');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES
        ('keyed_v1','keyed',1,'{"sandbox":"self_hosted","environment_key_credential_id":"envkey"}')`);
    for (const body of [{ credential_id: 'envkey' }, { credential_id: 'model' }, { credential_id: 'revoked' }, { credential_id: 'missing' },
      { credential_id: undefined }, { auth: 'attached' }, { project_id: 'proj' }, { workspace_id: 'abc' },
      { endpoint: 'http://claude.example' }, { models: [{ ...models[0], id: 'gpt-5' }] }, { region: 'global' }]) {
      await expect(provider(body), JSON.stringify(body)).rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
    }
  });

  it('workspace_required_for_claude_api_provider', async () => {
    // The owner's rule: Runbook never uses the default Anthropic workspace, so a Claude API provider names its
    // workspace, as a Google Cloud one does (an unnamed key would act in its own workspace, possibly the default).
    const base = { type: 'anthropic-api', auth: 'stored', credential_id: 'key', models };
    for (const workspace of [{}, { workspace_id: null }, { workspace_id: '' }]) {
      await expect(call('POST', '/providers', { name: `claude-${Math.random()}`, ...base, ...workspace }), JSON.stringify(workspace))
        .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
    }
    const created = await call('POST', '/providers', { name: `claude-${Math.random()}`, ...base, workspace_id: 'wrkspc_01Named' });
    expect(created).toMatchObject({ status: 201, body: { workspace_id: 'wrkspc_01Named' } });
    // It can't be cleared later either.
    const id = (created.body as { id: string }).id;
    await expect(call('PATCH', `/providers/${id}`, { workspace_id: null }))
      .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
  });

  it('default_workspace_refused', async () => {
    // The Console addresses the Default Workspace as `default` (its other workspaces by ID): that value, in any
    // case, names the default workspace and is refused for both Anthropic provider types.
    for (const workspace_id of ['default', 'Default', 'DEFAULT', ' default ']) {
      await expect(call('POST', '/providers', { name: `claude-${Math.random()}`, type: 'anthropic-api', auth: 'stored',
        credential_id: 'key', models, workspace_id }), workspace_id)
        .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
      await expect(call('POST', '/providers', { name: `gcp-${Math.random()}`, type: 'anthropic-google-cloud', auth: 'attached',
        project_id: 'example-prod', region: 'global', models, workspace_id }), workspace_id)
        .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
    }
    await expect(call('POST', '/providers', { name: `gcp-${Math.random()}`, type: 'anthropic-google-cloud', auth: 'attached',
      project_id: 'example-prod', region: 'global', models }))
      .rejects.toMatchObject({ status: 422, code: 'provider.anthropic_default_workspace' });
  });

  it('google_cloud_provider_validates_workspace_id', async () => {
    const provider = (body: Record<string, unknown>) => call('POST', '/providers', {
      name: `gcp-${Math.random()}`, type: 'anthropic-google-cloud', auth: 'attached', project_id: 'example-prod',
      workspace_id: 'wrkspc_01AbCd', region: 'global', models, ...body });
    expect(await provider({})).toMatchObject({ status: 201, body: { workspace_id: 'wrkspc_01AbCd', region: 'global',
      credential_id: null } });
    for (const body of [{ workspace_id: 'abc' }, { region: 'us-east5' }, { project_id: 'Bad Project' },
      { credential_id: 'key' }, { auth: 'stored' }, { endpoint: 'https://claude.googleapis.com' }]) {
      await expect(provider(body), JSON.stringify(body)).rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
    }
    // Other provider types take no workspace.
    await expect(call('POST', '/providers', { name: 'native', type: 'anthropic', auth: 'stored', credential_id: 'model',
      endpoint: 'https://model.example', models, workspace_id: 'wrkspc_01AbCd' })).rejects.toMatchObject({ status: 422 });
  });

  it('policy_has_anthropic_switches_off_by_default', async () => {
    expect((await call('GET', '/policy')).body).toMatchObject({ anthropic_web_tools: false,
      anthropic_cloud_unrestricted_network: false });
    expect((await call('PUT', '/policy', { anthropic_web_tools: true })).body).toMatchObject({ anthropic_web_tools: true });
    await expect(call('PUT', '/policy', { anthropic_cloud_unrestricted_network: 'yes' })).rejects.toMatchObject({ status: 422 });
    // A group's kind comes from the core, not the catalog.
    await expect(call('POST', '/groups', { group_id: 'rg_x', name: 'x', kind: 'anthropic' })).rejects.toMatchObject({ status: 422 });
  });

  it('validates function limits on the policy and groups', async () => {
    expect((await call('GET', '/policy')).body).toMatchObject({ function_limits: {} });
    expect((await call('PUT', '/policy', { function_limits: { starts_per_day: 2000, egress_response_bytes: 2_097_152 } })).body)
      .toMatchObject({ function_limits: { starts_per_day: 2000, egress_response_bytes: 2_097_152 } });
    for (const function_limits of [{ starts_per_day: 0 }, { egress_request_timeout_s: 31 }, { vcpu_seconds_per_day: 1.5 },
      { egress_step_bytes: 64 * 1024 * 1024 + 1 }, { unknown: 1 }, [], null]) {
      await expect(call('PUT', '/policy', { function_limits }), JSON.stringify(function_limits)).rejects.toMatchObject({ status: 422 });
      await expect(call('POST', '/groups', { group_id: 'rg_limits', name: 'limits', function_limits }))
        .rejects.toMatchObject({ status: 422 });
    }
    expect((await call('POST', '/groups', { group_id: 'rg_limits', name: 'limits', function_limits: { egress_requests: 64 } })).body)
      .toMatchObject({ function_limits: { egress_requests: 64 } });
  });

  it('policy_null_clears_an_organization_cap', async () => {
    // The policy screen sends null for a cap it clears: the cap is removed, not kept.
    await call('PUT', '/policy', { org_cost_per_day_usd: 60, org_cost_per_month_usd: 1200, org_concurrency: 20,
      alert_threshold_percent: 80 });
    const cleared = (await call('PUT', '/policy', { org_cost_per_day_usd: null, org_cost_per_month_usd: null,
      org_concurrency: null, alert_threshold_percent: null })).body;
    expect(cleared).toMatchObject({ org_cost_per_day_usd: null, org_cost_per_month_usd: null, org_concurrency: null,
      alert_threshold_percent: null });
    expect((await call('GET', '/policy')).body).toMatchObject({ org_cost_per_day_usd: null, org_concurrency: null });
    // The defaults a step relies on can't be cleared.
    await expect(call('PUT', '/policy', { agent_max_cost_usd: null })).rejects.toMatchObject({ status: 422 });
  });

  it('anthropic_profile_must_use_anthropic_provider', async () => {
    await db.admin().query(`INSERT INTO groups(group_id,name,kind,projects) VALUES
        ('rg_anthropic','anthropic','anthropic','["p"]'), ('rg_native','native','native','["p"]');
      INSERT INTO providers(id,name,type,auth,credential_id,endpoint,models,sharing) VALUES
        ('vertexish','native provider','anthropic','stored','model','https://model.example',
          '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}'),
        ('claude','claude api','anthropic-api','stored','key',null,
          '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}');
      INSERT INTO profiles(id,name,provider_id,model,sharing) VALUES
        ('native_profile','native','vertexish','claude-sonnet-5-5','{"projects":["p"]}'),
        ('claude_profile','claude','claude','claude-sonnet-5-5','{"projects":["p"]}')`);
    const agent = (name: string, group: string, profile: string) =>
      call('POST', '/projects/p/agents', { name, group_id: group, status: 'active', profiles: [profile] });
    await expect(agent('mixed', 'rg_anthropic', 'native_profile'))
      .rejects.toMatchObject({ status: 422, code: 'agent.provider_kind' });
    await expect(agent('backwards', 'rg_native', 'claude_profile'))
      .rejects.toMatchObject({ status: 422, code: 'agent.provider_kind' });
    expect(await agent('claude', 'rg_anthropic', 'claude_profile')).toMatchObject({ status: 201 });
    expect(await agent('native', 'rg_native', 'native_profile')).toMatchObject({ status: 201 });
    // Moving an agent to the other kind of group re-checks its profiles.
    const { id } = (await agent('mover', 'rg_native', 'native_profile')).body as { id: string };
    await expect(call('PATCH', `/projects/p/agents/${id}`, { group_id: 'rg_anthropic' }))
      .rejects.toMatchObject({ status: 422, code: 'agent.provider_kind' });
  });
});
