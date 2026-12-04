// Anthropic vault storage in runner-api (design §6.6): the step view's
// `vault_ids` and `mcp_vault_servers`, the routes that list, link and unlink
// vaults (through the vault process, which holds the provider's key) and give
// an agent linked vaults, MCP servers with Anthropic vault storage, and the
// native runner's refusal of both.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { RouteContext } from '@runbook/runner-shared/http';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { saveAgentVersion, type AgentConfig } from '../src/resources/agents.ts';
import { anthropicResources } from '../src/resources/anthropic.ts';
import { stepVaults } from '../src/resources/anthropic-vaults.ts';
import { credentialLabels, gatewayResources } from '../src/resources/gateway.ts';
import { publicResources } from '../src/resources/public.ts';
import { vaultRelayTimeoutMs } from '../src/resources/credentials.ts';
import { RunnerStates } from '../src/installation-heartbeat.ts';

const RUNNER = 'rn_anthropic';
const GROUP = 'rg_anthropic';
const TOOLS = [
  { name: 'search', inputSchema: { type: 'object' } },
  { name: 'create_issue', inputSchema: { type: 'object' } },
  { name: 'delete_issue', inputSchema: { type: 'object' } },
  { name: 'unlabelled', inputSchema: { type: 'object' } },
];

interface VaultServer { name: string; url: string; tools: { name: string; permission: string }[]; write_allowed: boolean }
interface View { vault_ids: string[]; mcp_vault_servers: VaultServer[]; step: { credentials: { credential_id: string }[] } }

describe.skipIf(!hasTestDatabase)('Anthropic vault storage in runner-api', () => {
  let db: TestDatabase;
  let pool: pg.Pool;
  let versionId: string;
  const claims = {
    sub: 'sr_1', claim_id: 'cl_1', generation: 1, runner_id: RUNNER, group_id: GROUP, project_id: 'p', agent_id: 'a',
    agent_version: '', connections: null as string[] | null, destructive: false, reach: undefined as 'read' | undefined,
    model_profile: null as string | null, max_tokens: 5000, timeout_ms: 300_000, network: null as string[] | null,
    // The runbook's selected vaults (design §6.6), carried by the grant.
    anthropic_vaults: ['default', 'marketing', 'notion'] as string[] | undefined,
  };
  const admin: UserAssertionClaims = {
    aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
    org_role: 'admin', principal: 'human', project_roles: { p: 'admin' }, scopes: ['runner:admin', 'runner:read'],
    htm: 'POST', htu: '', bh: '', session_hash: 'fixture-session',
  };
  let step: () => Promise<View>;
  let call: (method: string, path: string, body?: unknown, who?: UserAssertionClaims) => Promise<{ status?: number; body?: unknown }>;

  beforeAll(async () => {
    db = await createTestDatabase();
    pool = db.pool('api');
    await db.admin().query(`INSERT INTO groups(group_id,name,kind,projects) VALUES ('${GROUP}','anthropic','anthropic','["p"]'),
        ('rg_native','native','native','["p"]');
      INSERT INTO credentials(id,org_id,name,type,label,sharing,delivery,status,groups)
      VALUES ('key','org','claude key','api-key','read','{"projects":"none"}','["model"]','active','["${GROUP}"]');
      INSERT INTO providers(id,name,type,auth,credential_id,endpoint,models,sharing)
      VALUES ('prov','claude','anthropic-api','stored','key','https://api.anthropic.com',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}'),
             ('model','native','anthropic','stored',null,'https://model.example',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}');
      INSERT INTO profiles(id,name,provider_id,model,options,sharing)
      VALUES ('p1','standard','prov','claude-sonnet-5-5','{}','{"projects":["p"]}'),
             ('np','native','model','claude-sonnet-5-5','{}','{"projects":["p"]}');
      INSERT INTO environments(id,org_id,name,is_default) VALUES ('env','org','Default',true);
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('envv','env',1,
        '{"image":null,"setup":null,"setup_timeout_s":120,"env":{},"credential_env":{},"size":"small","timeout_s":600,
          "egress":null,"budgets":{},"sandbox":"cloud"}');
      INSERT INTO agents(id,project_id,group_id,name,status) VALUES ('a','p','${GROUP}','triage','active');
      INSERT INTO runners(runner_id,group_id,name) VALUES ('${RUNNER}','${GROUP}','anthropic');
      -- Credentials stored in the Anthropic vault: an MCP bearer for the vault server, and one in another project.
      INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id,
          anthropic_vault_id,anthropic_credential_id)
      VALUES ('linear_vault','org','linear','mcp-bearer','{"url":"https://mcp.linear.app/mcp"}','write','{"projects":["p"]}','[]',
          'active','["${GROUP}"]','anthropic_vault','prov','vlt_p','vcrd_linear'),
        ('destructive_vault','org','danger','mcp-bearer','{"url":"https://mcp.danger.example/mcp"}','destructive',
          '{"projects":["p"]}','[]','active','["${GROUP}"]','anthropic_vault','prov','vlt_p','vcrd_danger'),
        ('runbook_bearer','org','github','mcp-bearer','{"url":"https://mcp.github.example/mcp"}','write','{"projects":["p"]}','["mcp"]',
          'active','["${GROUP}"]','runbook',null,null,null);
      INSERT INTO anthropic_vaults(id,provider_id,project_id,kind,name,display_name,credential_count,credentials,created_at_ms,
          archived_at_ms,projects)
      VALUES ('vlt_p','prov','p','owned','default','runbook-p-default',20,'[]',1,null,'[]'),
        ('vlt_p2','prov','p','owned','marketing','runbook-p-marketing',1,'[]',2,null,'[]'),
        ('vlt_other','prov','q','owned','default','runbook-q-default',1,'[]',4,null,'[]'),
        ('vlt_gone','prov','p','owned','old','runbook-p-old',0,'[]',0,5,'[]'),
        ('vlt_console','prov',null,'linked','notion','Console',1,
          '[{"id":"vcrd_notion","type":"static_bearer","display_name":"notion","mcp_server_url":"https://mcp.notion.com/mcp"}]',6,null,
          '["p"]'),
        ('vlt_unlinked','prov',null,'linked','old-console','Old console',0,'[]',7,8,'["p"]'),
        ('vlt_spare','prov',null,'linked','spare','Spare',0,'[]',9,null,'["q"]');
      INSERT INTO mcp_servers(id,name,url,transport,credential_id,tool_labels,sharing,storage)
      VALUES ('linear','linear','https://mcp.linear.app/mcp','streamable-http','linear_vault',
          '{"search":"read","create_issue":"write","delete_issue":"destructive"}','{"projects":["p"]}','anthropic_vault'),
        ('notion','notion','https://mcp.notion.com/mcp','streamable-http',null,'{"search":"read"}','{"projects":["p"]}','anthropic_vault'),
        ('danger','danger','https://mcp.danger.example/mcp','streamable-http','destructive_vault','{"search":"read"}',
          '{"projects":["p"]}','anthropic_vault'),
        ('github','github','https://mcp.github.example/mcp','streamable-http','runbook_bearer','{"search":"read"}',
          '{"projects":["p"]}','runbook');
      INSERT INTO mcp_tool_snapshots(id,server_id,hash,tools,pinned_by)
      SELECT 'snap_' || id, id, '\\x00', $1::jsonb, 'human' FROM mcp_servers;
      UPDATE mcp_servers SET pinned_snapshot_id = 'snap_' || id;`.replace('$1::jsonb', `'${JSON.stringify(TOOLS)}'::jsonb`));
    const config: AgentConfig = {
      profiles: ['p1'], credentials: [{ credential_id: 'runbook_bearer', delivery: 'mcp' }], environment_id: 'env',
      environment_version_id: 'envv', instructions: 'Triage.', egress: [],
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 },
      mcp: [...TOOLS.map(({ name }) => ({ server_id: 'linear', tool: name })), { server_id: 'notion', tool: 'search' },
        { server_id: 'danger', tool: 'search' }, { server_id: 'github', tool: 'search' }],
    };
    const ceiling = { profiles: ['standard'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 };
    versionId = (await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user', config, ceiling })).id;
    claims.agent_version = versionId;
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,execution_id,
      claim_id,claim_generation,agent_version_id,expires_at,max_cost_usd)
      VALUES ('slot','sr_1','${GROUP}','${RUNNER}','p','a','run','cl_1',1,$1,now() + interval '5 minutes',1.5)`, [versionId]);
    const verifier = { verifyCapability: async () => claims } as unknown as Parameters<typeof anthropicResources>[0]['verifier'];
    const routes = anthropicResources({ pool, ledger: db.pool('scheduler'), verifier, orgId: 'org', states: new RunnerStates() });
    const route = routes.find((item) => item.path === '/internal/anthropic/step')!;
    step = async () => (await route.handle({ caller: 'anthropic', runnerId: RUNNER, params: {},
      body: { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture' } } as RouteContext)).body as View;
    const handle = publicResources(pool, { role: 'api', listen: { host: '', port: 0 }, urls: { vault: 'https://vault.example' },
      inboundTokens: {}, outboundTokens: { vault: 'vault-process-token' } }, async () => {});
    call = (method, path, body, who = admin) => handle({ method, target: '/runner/v1' + path, claims: who, body,
      assertion: { token: 'fixture-assertion', rawBody: Buffer.from(body === undefined ? '' : JSON.stringify(body)) } });
  });
  afterAll(async () => db?.drop());

  it('step_view_lists_vault_ids_and_mcp_vault_servers', async () => {
    const view = await step();
    // The runbook's selected names, resolved on the step's provider: the project's own named vaults and the linked
    // vaults shared with it, in the runbook's order; never another project's vault or an archived one.
    expect(view.vault_ids).toEqual(['vlt_p', 'vlt_p2', 'vlt_console']);
    // Vault MCP servers are declared on the Managed Agents agent, not custom tools: a Runbook-stored server isn't one.
    expect(view.mcp_vault_servers.map(({ name }) => name)).toEqual(['linear', 'notion']);
    expect(view.mcp_vault_servers[0]).toMatchObject({ name: 'linear', url: 'https://mcp.linear.app/mcp', write_allowed: true });
    // An Anthropic vault credential is never a step's Runbook credential.
    expect(view.step.credentials).toEqual([{ credential_id: 'runbook_bearer', delivery: 'mcp' }]);
    // A runbook that names no vaults gets the project's `default`; a server whose credential isn't in the selected
    // vaults is left out (here: the linked vault isn't selected).
    claims.anthropic_vaults = undefined;
    try {
      const plain = await step();
      expect(plain.vault_ids).toEqual(['vlt_p']);
      expect(plain.mcp_vault_servers.map(({ name }) => name)).toEqual(['linear']);
      // A name the project can't use (another project's linked vault, an archived or unknown one) fails the step clearly
      // (checked at claim before the view is built: `anthropic.vault_unknown`).
      for (const names of [['spare'], ['old-console'], ['nope']]) {
        claims.anthropic_vaults = names;
        await expect(step()).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_unknown' });
      }
      // A selection without its credential's vault drops the server: linear's credential is in `default`.
      claims.anthropic_vaults = ['marketing'];
      expect((await step()).mcp_vault_servers).toEqual([]);
    } finally {
      claims.anthropic_vaults = ['default', 'marketing', 'notion'];
    }
  });

  it('write_tools_are_always_ask_and_write_allowed_follows_grant', async () => {
    // Read-only tools run without asking; write tools ask (the coordinator answers by the grant). Destructive tools
    // (and unlabelled ones, which count as destructive) only in a destructive step, as at the MCP gateway.
    const linear = (view: View) => view.mcp_vault_servers.find(({ name }) => name === 'linear');
    expect(linear(await step())).toEqual({ name: 'linear', url: 'https://mcp.linear.app/mcp', write_allowed: true, tools: [
      { name: 'search', permission: 'always_allow' }, { name: 'create_issue', permission: 'always_ask' }] });
    claims.destructive = true;
    try {
      const view = await step();
      expect(linear(view)?.tools).toEqual([{ name: 'search', permission: 'always_allow' },
        { name: 'create_issue', permission: 'always_ask' }, { name: 'delete_issue', permission: 'always_ask' },
        { name: 'unlabelled', permission: 'always_ask' }]);
      // A destructive-labelled credential's server is usable only in a destructive step.
      expect(view.mcp_vault_servers.map(({ name }) => name)).toEqual(['linear', 'notion', 'danger']);
    } finally {
      claims.destructive = false;
    }
    // A grant with read reach may not write: only read tools, and write_allowed is false. As at the gateway, it then
    // uses only a read-labelled credential among its connections.
    const { rows: [{ config }] } = await pool.query('SELECT config FROM agent_versions WHERE id = $1', [versionId]);
    const read = { ...claims, reach: 'read' as const, connections: ['linear_vault'] };
    // (A server without a Runbook credential, like notion here, follows the gateway too: only its read tools.)
    const readView = async () => (await stepVaults(pool, 'org', read, config, 'prov')).mcp_vault_servers;
    expect((await readView()).map(({ name }) => name)).toEqual(['notion']);
    await db.admin().query(`UPDATE credentials SET label = 'read' WHERE id = 'linear_vault'`);
    try {
      expect(await readView()).toEqual([{ name: 'linear', url: 'https://mcp.linear.app/mcp', write_allowed: false,
        tools: [{ name: 'search', permission: 'always_allow' }] },
      { name: 'notion', url: 'https://mcp.notion.com/mcp', write_allowed: false, tools: [{ name: 'search', permission: 'always_allow' }] }]);
    } finally {
      await db.admin().query(`UPDATE credentials SET label = 'write' WHERE id = 'linear_vault'`);
    }
    // A grant whose connections leave the server's credential out leaves the server out.
    expect((await stepVaults(pool, 'org', { ...claims, connections: ['runbook_bearer'] }, config, 'prov')).mcp_vault_servers
      .map(({ name }) => name)).toEqual(['notion']);
  });

  it('native_agent_cannot_use_anthropic_vault_items', async () => {
    const outbound = vi.fn(async () => Response.json({}));
    vi.stubGlobal('fetch', outbound);
    try {
      const agent = (name: string, mcp: { server_id: string; tool: string }[], credentials: unknown[] = []) =>
        call('POST', '/projects/p/agents', { name, group_id: 'rg_native', status: 'active', profiles: ['np'], mcp, credentials });
      await expect(agent('native_vault_mcp', [{ server_id: 'linear', tool: 'search' }]))
        .rejects.toMatchObject({ status: 422, code: 'agent.anthropic_vault_native' });
      await expect(agent('native_vault_credential', [], [{ credential_id: 'linear_vault', delivery: 'mcp' }]))
        .rejects.toMatchObject({ status: 422, code: 'agent.anthropic_vault_native' });
      expect(await agent('native_runbook_mcp', [{ server_id: 'github', tool: 'search' }],
        [{ credential_id: 'runbook_bearer', delivery: 'mcp' }])).toMatchObject({ status: 201 });
    } finally {
      vi.unstubAllGlobals();
    }
    // Even listed with a delivery (as a compromised write could), an Anthropic vault credential is no step's credential,
    // and the MCP gateway never serves a vault server.
    await db.admin().query(`UPDATE credentials SET delivery = '["mcp"]' WHERE id = 'linear_vault'`);
    try {
      const config = { credentials: [{ credential_id: 'linear_vault', delivery: 'mcp' as const }] } as AgentConfig;
      expect(await credentialLabels(pool, 'org', { ...claims, group_id: 'rg_native' }, config, 'mcp')).toEqual({});
    } finally {
      await db.admin().query(`UPDATE credentials SET delivery = '[]' WHERE id = 'linear_vault'`);
    }
    const snapshotRoute = gatewayResources(pool, { verifyCapability: async () => claims } as never, 'org')
      .find((route) => route.path === '/internal/mcp/snapshot')!;
    const snapshot = (await snapshotRoute.handle({ caller: 'gateway', params: {}, body: { capability: 'fixture' } })).body as {
      servers: { id: string }[] };
    expect(snapshot.servers.map(({ id }) => id)).toEqual(['github']);
  });

  it('mcp_server_anthropic_vault_storage_needs_a_vault_credential', async () => {
    // A Runbook-stored credential can't back an Anthropic vault server, and a server without a credential needs a
    // linked vault holding one for its URL.
    await expect(call('PATCH', '/mcp-servers/github', { storage: 'anthropic_vault' }))
      .rejects.toMatchObject({ status: 422, code: 'catalog.anthropic_vault_credential' });
    const created = await call('POST', '/mcp-servers', { name: 'stray', url: 'https://mcp.stray.example/mcp',
      transport: 'streamable-http', storage: 'anthropic_vault' }).catch((error: unknown) => error);
    expect(created).toMatchObject({ status: 422, code: 'catalog.anthropic_vault_credential' });
    expect(await call('POST', '/mcp-servers', { name: 'notion_two', url: 'https://mcp.notion.com/mcp',
      transport: 'streamable-http', storage: 'anthropic_vault' })).toMatchObject({ status: 201 });
    // And back to Runbook storage: a vault credential can't back a Runbook server.
    await expect(call('PATCH', '/mcp-servers/linear', { storage: 'runbook' }))
      .rejects.toMatchObject({ status: 422, code: 'catalog.anthropic_vault_credential' });
    await expect(call('PATCH', '/mcp-servers/linear', { storage: 'elsewhere' }))
      .rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
  });

  it('lists only the project’s owned vaults for a project credential admin', async () => {
    const target = '/anthropic/vaults?provider_id=prov&project_id=p';
    const member = { ...admin, org_role: 'member' } as const;
    expect(await call('GET', target, undefined, member)).toEqual({ body: { items: [
      { id: 'vlt_p', kind: 'owned', name: 'default', project_id: 'p', credential_count: 20 },
      { id: 'vlt_p2', kind: 'owned', name: 'marketing', project_id: 'p', credential_count: 1 },
    ] } });
    await expect(call('GET', target, undefined, { ...member, project_roles: { p: 'editor' } }))
      .rejects.toMatchObject({ status: 403 });
    await expect(call('GET', target, undefined, { ...member, project_roles: { q: 'admin' } }))
      .rejects.toMatchObject({ status: 403 });
  });

  it('vault_routes_relay_to_the_vault_process_and_unlink_never_deletes', async () => {
    // runner-api relays these to the vault process (which holds the key) with the administrator's assertion; the
    // vault process does the Anthropic side (tested there) and never touches a linked vault on unlink.
    const seen: { url: string; method: string; assertion: string | null }[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      seen.push({ url, method: String(init.method), assertion: new Headers(init.headers).get('runbook-assertion') });
      if (url.includes('/internal/anthropic/vaults?')) return Response.json({ items: [{ id: 'vlt_console', kind: 'linked' }] });
      if (url.endsWith('/link')) return Response.json({ id: 'vlt_new', kind: 'linked' });
      if (url.endsWith('/internal/anthropic/vaults')) return Response.json({ id: 'vlt_made', kind: 'owned' }, { status: 201 });
      if (url.includes('/vlt_owned/remove')) {
        return Response.json({ error: { code: 'anthropic.vault_not_empty', message: 'revoke the vault\'s credentials first' } },
          { status: 409 });
      }
      return new Response(null, { status: 204 });
    }));
    try {
      expect(await call('GET', '/anthropic/vaults?provider_id=prov', undefined)).toEqual({ body: { items: [{ id: 'vlt_console',
        kind: 'linked' }] } });
      await expect(call('GET', '/anthropic/vaults?provider_id=prov', undefined, { ...admin, org_role: 'member' }))
        .rejects.toMatchObject({ status: 403 });
      expect(await call('POST', '/anthropic/vaults', { provider_id: 'prov', project_id: 'p', name: 'marketing-prod' }))
        .toMatchObject({ status: 201, body: { id: 'vlt_made' } });
      expect(await call('POST', '/anthropic/vaults/link', { provider_id: 'prov', vault_id: 'vlt_new', name: 'ops', projects: ['p'] }))
        .toMatchObject({ body: { id: 'vlt_new' } });
      expect(await call('PATCH', '/anthropic/vaults/vlt_new', { projects: ['p', 'q'] })).toMatchObject({ status: 204 });
      expect(await call('DELETE', '/anthropic/vaults/vlt_spare')).toMatchObject({ status: 204 });
      // The vault's reason comes back as is.
      await expect(call('DELETE', '/anthropic/vaults/vlt_owned')).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_not_empty' });
      expect(seen.map(({ url, method, assertion }) => [url.replace('https://vault.example', ''), method, assertion])).toEqual([
        ['/internal/anthropic/vaults?provider_id=prov', 'GET', null],
        ['/internal/anthropic/vaults', 'POST', 'fixture-assertion'],
        ['/internal/anthropic/vaults/link', 'POST', 'fixture-assertion'],
        ['/internal/anthropic/vaults/vlt_new/update', 'POST', 'fixture-assertion'],
        ['/internal/anthropic/vaults/vlt_spare/remove', 'POST', 'fixture-assertion'],
        ['/internal/anthropic/vaults/vlt_owned/remove', 'POST', 'fixture-assertion'],
      ]);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('vault_conflicts_name_shared_keys_for_a_runbook_selection', async () => {
    // For the core's publish check: two selected vaults may not hold the same key (MCP URL or secret name).
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id,
        anthropic_vault_id,anthropic_credential_id) VALUES ('notion_owned','org','notion owned','mcp-bearer',
        '{"url":"https://MCP.notion.com/mcp/"}','read','{"projects":["p"]}','[]','active','["${GROUP}"]','anthropic_vault','prov',
        'vlt_p2','vcrd_notion_owned')`);
    try {
      const check = (names: string, who = admin) => call('GET', `/anthropic/vaults/conflicts?project_id=p&names=${names}`, undefined, who);
      expect((await check('default,marketing,notion')).body).toEqual({ unknown: [], conflicts: [
        { provider_id: 'prov', type: 'mcp_server_url', value: 'https://mcp.notion.com/mcp', vaults: ['marketing', 'notion'] }] });
      expect((await check('default,notion')).body).toEqual({ unknown: [], conflicts: [] });
      expect((await check('default,spare,nope')).body).toEqual({ unknown: ['spare', 'nope'], conflicts: [] });
      // A project viewer may check; someone without the project may not.
      expect((await check('default', { ...admin, org_role: 'member', project_roles: { p: 'viewer' } })).body)
        .toEqual({ unknown: [], conflicts: [] });
      await expect(check('default', { ...admin, org_role: 'member', project_roles: {} })).rejects.toMatchObject({ status: 403 });
      await expect(check('Bad Name')).rejects.toMatchObject({ status: 400 });
    } finally {
      await db.admin().query(`DELETE FROM credentials WHERE id = 'notion_owned'`);
    }
  });

  it('vault_tools_become_an_unpinned_snapshot_to_review', async () => {
    // The vault process listed the server's tools with the secret (credentials.anthropic_tools): discover on an
    // Anthropic vault server serves them, and a write's relay snapshots them for every bound server. Nothing is pinned.
    await db.admin().query(`UPDATE credentials SET anthropic_tools = $1, anthropic_tools_status = 'discovered' WHERE id = 'linear_vault'`,
      [JSON.stringify(TOOLS.slice(0, 2))]);
    const discovered = await call('POST', '/mcp-servers/linear/discover', {});
    expect(discovered.body).toMatchObject({ tools: TOOLS.slice(0, 2), snapshot_id: expect.any(String) });
    const { rows: [server] } = await pool.query(`SELECT pinned_snapshot_id FROM mcp_servers WHERE id = 'linear'`);
    expect(server.pinned_snapshot_id).toBe('snap_linear');
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ credential_id: 'linear_vault', field: 'token', version: 3,
      tools_status: 'discovered' })));
    try {
      const before = (await pool.query(`SELECT count(*)::int AS n FROM mcp_tool_snapshots WHERE server_id = 'linear'`)).rows[0].n;
      const blob = Buffer.from(JSON.stringify({ v: 1, org_id: 'org', credential_id: 'linear_vault', field: 'token', expected_version: 2,
        binding_hash: 'fixture', ingest_key_id: 'key', expires_at: 1, enc: 'e', ct: 'c' })).toString('base64url');
      expect(await call('POST', '/credentials/linear_vault/secrets/token', { blob })).toMatchObject({ body: { tools_status: 'discovered' } });
      expect((await pool.query(`SELECT count(*)::int AS n FROM mcp_tool_snapshots WHERE server_id = 'linear'`)).rows[0].n).toBe(before + 1);
    } finally {
      vi.unstubAllGlobals();
    }
    // Tools unknown (discovery failed): a clear refusal, never a call to the server.
    await db.admin().query(`UPDATE credentials SET anthropic_tools = NULL, anthropic_tools_status = 'unknown' WHERE id = 'linear_vault'`);
    await expect(call('POST', '/mcp-servers/linear/discover', {})).rejects.toMatchObject({ status: 409, code: 'catalog.tools_unknown' });
  });

  it('linked_vault_server_tools_can_be_entered_by_hand', async () => {
    // A server whose credential is in a linked Console vault has no secret anywhere Runbook can reach: when it needs a
    // sign-in to list its tools, an org admin enters them by hand. They're pinned as a snapshot marked as entered manually.
    await db.admin().query(`INSERT INTO mcp_servers(id,name,url,transport,credential_id,tool_labels,sharing,storage)
      VALUES ('crm','crm','https://mcp.crm.example/mcp','streamable-http',null,'{}','{"projects":["p"]}','anthropic_vault')`);
    const manual_tools = [{ name: 'search_records', description: 'Search CRM records', label: 'read' },
      { name: 'update_record', label: 'write' }];
    const pinned = await call('POST', '/mcp-servers/crm/pin', { manual_tools, never_allowed: ['update_record'] });
    expect(pinned).toMatchObject({ body: { pinned_snapshot_id: expect.any(String),
      tool_labels: { search_records: 'read', update_record: 'write' }, never_allowed: ['update_record'] } });
    const { body: { snapshot } } = await call('GET', '/mcp-servers/crm/tools') as { body: { snapshot: Record<string, unknown> } };
    expect(snapshot).toMatchObject({ snapshot_id: (pinned.body as { pinned_snapshot_id: string }).pinned_snapshot_id, manual: true,
      tools: [{ name: 'search_records', description: 'Search CRM records', inputSchema: { type: 'object' } },
        { name: 'update_record', inputSchema: { type: 'object' } }] });
    // Nothing differs from the pin, and a discovered snapshot isn't marked.
    expect((await call('GET', '/mcp-servers/crm/drift')).body).toMatchObject({ changes: { added: [], changed: [], removed: [] } });
    expect((await call('GET', '/mcp-servers/linear/tools')).body).toMatchObject({ snapshot: { manual: false } });
    const { rows: [entry] } = await db.admin().query(
      `SELECT detail FROM audit_log WHERE action = 'catalog.tools_entered' AND resource_id = 'crm'`);
    expect(entry?.detail).toMatchObject({ tools: 2 });

    // Only for a server whose credential is in a linked vault: others are discovered with their credential.
    for (const server of ['linear', 'github']) {
      await expect(call('POST', `/mcp-servers/${server}/pin`, { manual_tools }), server)
        .rejects.toMatchObject({ status: 409, code: 'catalog.manual_tools_unavailable' });
    }
    // A name, an optional description and a classification per tool; no duplicates, at least one tool.
    for (const bad of [[], [{ name: 'a', label: 'admin' }], [{ name: 'a', label: 'read' }, { name: 'a', label: 'read' }],
      [{ name: 'a', label: 'read', inputSchema: {} }], [{ name: '', label: 'read' }], [{ name: 'a', description: 3, label: 'read' }]]) {
      await expect(call('POST', '/mcp-servers/crm/pin', { manual_tools: bad }), JSON.stringify(bad))
        .rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
    }
    await expect(call('POST', '/mcp-servers/crm/pin', { manual_tools, snapshot_id: 'snap_crm' }))
      .rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
    // An owner or admin enters them; a project member can't.
    await expect(call('POST', '/mcp-servers/crm/pin', { manual_tools },
      { ...admin, org_role: 'member', project_roles: { p: 'admin' }, scopes: ['runner:read'] })).rejects.toMatchObject({ status: 403 });
  });

  it('tools_entered_by_hand_are_scanned_and_unpinned_when_storage_changes', async () => {
    // never_allowed is scanned for secret-shaped values as on the normal pin route.
    await db.admin().query(`INSERT INTO mcp_servers(id,name,url,transport,credential_id,tool_labels,sharing,storage)
      VALUES ('crm_moved','crm moved','https://mcp.crm-moved.example/mcp','streamable-http',null,'{}','{"projects":["p"]}',
        'anthropic_vault')`);
    const manual_tools = [{ name: 'search_records', label: 'read' }];
    await expect(call('POST', '/mcp-servers/crm_moved/pin', { manual_tools, never_allowed: ['ghp_' + 'A1b2C3d4E5f6G7h8J9k0'] }))
      .rejects.toMatchObject({ status: 422, code: 'catalog.invalid' });
    const { body } = await call('POST', '/mcp-servers/crm_moved/pin', { manual_tools });
    const manual = (body as { pinned_snapshot_id: string }).pinned_snapshot_id;
    // The hand-entered pin belongs to the linked-vault storage: moving the server to Runbook's vault clears it,
    // and the manual snapshot can't be pinned again through the normal pin route.
    expect(await call('PATCH', '/mcp-servers/crm_moved', { storage: 'runbook' }))
      .toMatchObject({ status: 200, body: { storage: 'runbook', pinned_snapshot_id: null } });
    await expect(call('POST', '/mcp-servers/crm_moved/pin', { snapshot_id: manual }))
      .rejects.toMatchObject({ status: 409, code: 'catalog.invalid_snapshot' });
  });

  it('provider_with_vault_state_keeps_its_workspace_endpoint_project_and_type', async () => {
    // A vault-stored credential is archived (and swept) through its provider: pointing the provider at another
    // workspace, endpoint, project or type would make Anthropic answer 404 for vaults that still hold live secrets,
    // and a revoke would report them gone. While the provider has vaults, vault credentials or pending writes, those
    // fields are fixed and it can't be deleted. Rotating its key in the same workspace is fine.
    await db.admin().query(`UPDATE providers SET workspace_id = 'wrkspc_01Vault' WHERE id = 'prov';
      INSERT INTO credentials(id,org_id,name,type,label,sharing,delivery,status,groups)
      VALUES ('key2','org','claude key 2','api-key','read','{"projects":"none"}','[]','active','["${GROUP}"]');
      INSERT INTO providers(id,name,type,auth,credential_id,endpoint,workspace_id,models,sharing)
      VALUES ('prov_pending','pending','anthropic-api','stored','key','https://api.anthropic.com','wrkspc_01Pending',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}'),
             ('prov_done','done','anthropic-api','stored','key','https://api.anthropic.com','wrkspc_01Done',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}');
      -- prov_pending: only a pending write marker (its credential already revoked); prov_done: nothing left at Anthropic.
      INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id)
      VALUES ('pending_vault','org','pending','mcp-bearer','{"url":"https://mcp.pending.example/mcp"}','read','{"projects":["p"]}',
          '[]','revoked','["${GROUP}"]','anthropic_vault','prov_pending'),
        ('done_vault','org','done','mcp-bearer','{"url":"https://mcp.done.example/mcp"}','read','{"projects":["p"]}',
          '[]','revoked','["${GROUP}"]','anthropic_vault','prov_done');
      INSERT INTO anthropic_credential_writes(credential_id,vault_id,state,updated_at_ms)
      VALUES ('pending_vault','vlt_pending','pending',1), ('done_vault','vlt_done','none',1);
      INSERT INTO anthropic_vaults(id,provider_id,project_id,kind,name,display_name,created_at_ms,archived_at_ms)
      VALUES ('vlt_done','prov_done','p','owned','default','runbook-p-default',1,2)`);
    const inUse = { status: 409, code: 'provider.anthropic_vault_in_use' };
    for (const [provider, change] of [['prov', { workspace_id: 'wrkspc_01Other' }], ['prov', { endpoint: 'https://claude.example' }],
      ['prov', { type: 'anthropic-google-cloud', auth: 'attached', credential_id: null, endpoint: null, project_id: 'example-prod',
        region: 'global' }], ['prov_pending', { workspace_id: 'wrkspc_01Other' }]] as const) {
      await expect(call('PATCH', `/providers/${provider}`, change), JSON.stringify(change)).rejects.toMatchObject(inUse);
    }
    await expect(call('DELETE', '/providers/prov')).rejects.toMatchObject(inUse);
    await expect(call('DELETE', '/providers/prov_pending')).rejects.toMatchObject(inUse);
    // Its key rotates within the workspace, and the same values (normalized) aren't a change.
    expect(await call('PATCH', '/providers/prov', { credential_id: 'key2', workspace_id: 'wrkspc_01Vault',
      endpoint: 'https://api.anthropic.com/' })).toMatchObject({ status: 200, body: { credential_id: 'key2' } });
    expect(await call('PATCH', '/providers/prov', { credential_id: 'key' })).toMatchObject({ status: 200 });
    // No endpoint means the Claude API: saving the form with that URL (or clearing it again) isn't a change either.
    await db.admin().query(`UPDATE providers SET endpoint = NULL WHERE id = 'prov'`);
    expect(await call('PATCH', '/providers/prov', { endpoint: 'https://api.anthropic.com' })).toMatchObject({ status: 200 });
    expect(await call('PATCH', '/providers/prov', { endpoint: null })).toMatchObject({ status: 200 });
    // With every vault archived and credential revoked and no pending write, the provider is free again.
    expect(await call('PATCH', '/providers/prov_done', { workspace_id: 'wrkspc_01Moved' })).toMatchObject({ status: 200 });
    expect(await call('DELETE', '/providers/prov_done')).toMatchObject({ status: 204 });
  });

  it('credential_routes_relay_anthropic_vault_refusals', async () => {
    // The vault's reasons reach the owner (shared with two projects, a non-Anthropic provider, a fixed field, Anthropic
    // unavailable) instead of a bare "credential operation refused".
    for (const [status, code] of [[422, 'credential.anthropic_vault_sharing'], [422, 'credential.anthropic_vault_provider'],
      [409, 'credential.anthropic_vault_immutable'], [409, 'credential.anthropic_vault_write_pending'],
      [502, 'anthropic.vault_unavailable'],
      [502, 'anthropic.vault_outcome_unknown'], [409, 'credential.anthropic_vault_cleanup_pending']] as const) {
      vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code, message: 'fixture reason' } }, { status })));
      try {
        await expect(call('POST', '/credentials', { name: 'vaulted', type: 'mcp-bearer', config: { url: 'https://mcp.example/x' },
          storage: 'anthropic_vault', provider_id: 'prov' })).rejects.toMatchObject({ status, code,
          // Only a refusal says nothing was stored; a lost answer says the outcome is unknown (N6).
          message: code === 'anthropic.vault_outcome_unknown' ? expect.stringMatching(/unknown.*retry.*revoke/i)
            : expect.not.stringMatching(/outcome is unknown/i) });
      } finally {
        vi.unstubAllGlobals();
      }
    }
  });

  it('cleanup_pending_names_the_operation_to_retry', async () => {
    // A disconnect refused because a possible copy couldn't be cleared yet is retried as a disconnect, not a revoke.
    const code = 'credential.anthropic_vault_cleanup_pending';
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: { code, message: 'fixture reason' } }, { status: 409 })));
    try {
      await expect(call('POST', '/credentials/linear_vault/disconnect', {})).rejects.toMatchObject({ status: 409, code,
        message: expect.stringMatching(/try the disconnect again/i) });
      await expect(call('POST', '/credentials/linear_vault/oauth-confirm', {})).rejects.toMatchObject({ status: 409, code,
        message: expect.stringMatching(/try the revoke again/i) });
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

it('vault_relay_timeouts_fit_anthropic_vault_work', () => {
  // A vault-stored seal, revoke or delete calls Anthropic (and a seal lists tools): runner-api waits 27 s for it;
  // the vault bounds each of its calls below that. Runbook-stored ones keep 10 s.
  for (const operation of ['seal', 'revoke', 'destroy'] as const) {
    expect(vaultRelayTimeoutMs(operation, 'anthropic_vault')).toBe(27_000);
    expect(vaultRelayTimeoutMs(operation, 'runbook')).toBe(10_000);
  }
});
