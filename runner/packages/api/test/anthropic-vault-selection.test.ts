// A runbook's Anthropic vault selection, runner-api's side (design §6.6):
// Anthropic agents' directory ceilings carry their project's vaults and keys
// (the core's publish check), the directory is re-synced when vaults or vault
// credentials change, and a claim whose selected vaults no longer resolve or
// hold a key twice fails before any reservation or session. Also the step
// view's environment-variable vault credentials (self-hosted steps can't use them).
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type pg from 'pg';
import type { RouteContext } from '@runbook/runner-shared/http';
import type { AgentDirectoryEntry, UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { CREDENTIAL_TYPES } from '@runbook/runner-shared/credential-types';
import { anthropicEnvironmentHash, anthropicEnvironmentParams } from '@runbook/runner-shared/anthropic-environment';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { saveAgentVersion, type AgentConfig } from '../src/resources/agents.ts';
import { anthropicResources } from '../src/resources/anthropic.ts';
import { publicResources } from '../src/resources/public.ts';
import { syncDirectory } from '../src/directory-sync.ts';
import { projectVaultDirectory } from '../src/resources/anthropic-vault-selection.ts';
import { RunnerStates } from '../src/installation-heartbeat.ts';

const RUNNER = 'rn_anthropic';
const GROUP = 'rg_anthropic';
const TOOLS = [{ name: 'search', inputSchema: { type: 'object' } }, { name: 'delete_issue', inputSchema: { type: 'object' } }];

describe.skipIf(!hasTestDatabase)('Anthropic vault selection in runner-api', () => {
  let db: TestDatabase;
  let pool: pg.Pool;
  const claims = {
    sub: 'sr_1', claim_id: 'cl_1', generation: 1, runner_id: RUNNER, group_id: GROUP, project_id: 'p', agent_id: 'a',
    agent_version: '', connections: null as string[] | null, destructive: false, reach: undefined as 'read' | undefined,
    model_profile: null as string | null, max_tokens: 5000, timeout_ms: 300_000, network: null as string[] | null,
    anthropic_vaults: ['default'] as string[] | undefined,
  };
  const admin: UserAssertionClaims = {
    aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
    org_role: 'admin', principal: 'human', project_roles: { p: 'admin' }, scopes: ['runner:admin', 'runner:read'],
    htm: 'POST', htu: '', bh: '', session_hash: 'fixture-session',
  };
  let step: () => Promise<Record<string, unknown>>;

  beforeAll(async () => {
    db = await createTestDatabase();
    pool = db.pool('api');
    await db.admin().query(`INSERT INTO groups(group_id,name,kind,projects) VALUES ('${GROUP}','anthropic','anthropic','["p"]'),
        ('rg_native','native','native','["p"]');
      INSERT INTO credentials(id,org_id,name,type,label,sharing,delivery,status,groups)
      VALUES ('key','org','claude key','api-key','read','{"projects":"none"}','["model"]','active','["${GROUP}"]'),
        ('model_key','org','model key','model-provider','read','{"projects":["p"]}','["model"]','active','"all"');
      INSERT INTO providers(id,name,type,auth,credential_id,endpoint,workspace_id,models,sharing)
      VALUES ('prov','claude','anthropic-api','stored','key','https://api.anthropic.com','wrkspc_named',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}'),
             ('model','native','anthropic','stored','model_key','https://model.example',null,
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}');
      INSERT INTO profiles(id,name,provider_id,model,options,sharing)
      VALUES ('p1','standard','prov','claude-sonnet-5-5','{}','{"projects":["p"]}'),
             ('np','native','model','claude-sonnet-5-5','{}','{"projects":["p"]}');
      INSERT INTO environments(id,org_id,name,is_default) VALUES ('env','org','Default',true);
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('envv','env',1,
        '{"image":null,"setup":null,"setup_timeout_s":120,"env":{},"credential_env":{},"size":"small","timeout_s":600,
          "egress":null,"budgets":{},"sandbox":"cloud"}');
      INSERT INTO agents(id,project_id,group_id,name,status) VALUES ('a','p','${GROUP}','triage','active'),
        ('n','p','rg_native','native agent','active');
      INSERT INTO runners(runner_id,group_id,name) VALUES ('${RUNNER}','${GROUP}','anthropic');
      INSERT INTO anthropic_vaults(id,provider_id,project_id,kind,name,display_name,credential_count,credentials,created_at_ms,
          archived_at_ms,projects)
      VALUES ('vlt_p','prov','p','owned','default','runbook-p-default',2,'[]',1,null,'[]'),
        ('vlt_p2','prov','p','owned','marketing','runbook-p-marketing',1,'[]',2,null,'[]'),
        ('vlt_other','prov','q','owned','default','runbook-q-default',1,'[]',3,null,'[]'),
        ('vlt_gone','prov','p','owned','old','runbook-p-old',0,'[]',4,5,'[]'),
        ('vlt_console','prov',null,'linked','notion','Console',1,
          '[{"id":"vcrd_notion","type":"static_bearer","display_name":"notion","mcp_server_url":"https://MCP.notion.com/mcp/"}]',6,null,
          '["p"]'),
        ('vlt_spare','prov',null,'linked','spare','Spare',0,'[]',7,null,'["q"]');
      -- Vault credentials: an MCP bearer and an environment-variable secret in default, a GitHub token in marketing,
      -- a revoked one (not a key any more).
      INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id,
          anthropic_vault_id,anthropic_credential_id,anthropic_secret_name)
      VALUES ('linear_vault','org','linear','mcp-bearer','{"url":"https://mcp.linear.app/mcp"}','write','{"projects":["p"]}','[]',
          'active','["${GROUP}"]','anthropic_vault','prov','vlt_p','vcrd_linear',null),
        ('env_secret','org','pagerduty','secret','{"hosts":["api.pagerduty.com"]}','write','{"projects":["p"]}','[]',
          'active','["${GROUP}"]','anthropic_vault','prov','vlt_p','vcrd_env','PAGERDUTY_TOKEN'),
        ('github_marketing','org','github','secret','{"hosts":["api.github.com"]}','write','{"projects":["p"]}','[]',
          'active','["${GROUP}"]','anthropic_vault','prov','vlt_p2','vcrd_gh','GITHUB_TOKEN'),
        ('old_marketing','org','old','secret','{"hosts":["old.example"]}','write','{"projects":["p"]}','[]',
          'revoked','["${GROUP}"]','anthropic_vault','prov','vlt_p2','vcrd_old','OLD_TOKEN');
      INSERT INTO mcp_servers(id,name,url,transport,credential_id,tool_labels,sharing,storage)
      VALUES ('linear','linear','https://mcp.linear.app/mcp','streamable-http','linear_vault','{"search":"read","delete_issue":"destructive"}',
          '{"projects":["p"]}','anthropic_vault');
      INSERT INTO mcp_tool_snapshots(id,server_id,hash,tools,pinned_by)
      SELECT 'snap_' || id, id, '\\x00', $1::jsonb, 'human' FROM mcp_servers;
      UPDATE mcp_servers SET pinned_snapshot_id = 'snap_' || id;`.replace('$1::jsonb', `'${JSON.stringify(TOOLS)}'::jsonb`));
    const config: AgentConfig = {
      profiles: ['p1'], credentials: [{ credential_id: 'env_secret', delivery: 'proxy' }], environment_id: 'env',
      environment_version_id: 'envv', instructions: 'Triage.', egress: [],
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 },
      mcp: [{ server_id: 'linear', tool: 'search' }, { server_id: 'linear', tool: 'delete_issue' }],
    };
    const ceiling = { profiles: ['standard'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 };
    const versionId = (await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user', config, ceiling })).id;
    await saveAgentVersion(pool, { agentId: 'n', projectId: 'p', actorId: 'user', ceiling,
      config: { profiles: ['np'], credentials: [], limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } } });
    claims.agent_version = versionId;
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,execution_id,
      claim_id,claim_generation,agent_version_id,expires_at,max_cost_usd)
      VALUES ('slot','sr_1','${GROUP}','${RUNNER}','p','a','run','cl_1',1,$1,now() + interval '5 minutes',1.5)`, [versionId]);
    const verifier = { verifyCapability: async () => claims } as unknown as Parameters<typeof anthropicResources>[0]['verifier'];
    const routes = anthropicResources({ pool, ledger: db.pool('scheduler'), verifier, orgId: 'org', states: new RunnerStates() });
    const route = routes.find((item) => item.path === '/internal/anthropic/step')!;
    step = async () => (await route.handle({ caller: 'anthropic', runnerId: RUNNER, params: {},
      body: { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture' } } as RouteContext)).body as Record<string, unknown>;
  });
  afterAll(async () => db?.drop());

  const directory = async () => {
    const entries: AgentDirectoryEntry[] = [];
    const fetcher = vi.fn<typeof fetch>(async (input, init) => {
      if (String(input).endsWith('/groups')) {
        return Response.json({ install_id: 'install', groups: [{ id: GROUP, projects: ['p'], kind: 'anthropic' },
          { id: 'rg_native', projects: ['p'], kind: 'native' }] });
      }
      entries.push(JSON.parse(String(init?.body)) as AgentDirectoryEntry);
      return new Response(null, { status: 204 });
    });
    await syncDirectory(pool, { coreUrl: 'https://core.example', installId: 'install', token: 'test', orgId: 'org', fetch: fetcher });
    return entries;
  };

  it('directory_ceiling_carries_project_vaults', async () => {
    const entries = await directory();
    const anthropic = entries.find(({ agent_id: id }) => id === 'a')!;
    // The project's live vaults by name (owned, and linked ones shared with it), each with its credential keys:
    // MCP URLs as Anthropic matches them and secret names. Never another project's, an archived or a revoked one.
    // Keys carry their type and provider (`<provider>:<type>:<value>`), so publish finds a clash only where the
    // claim check does: the same key in two selected vaults on one provider.
    expect(anthropic.ceiling.anthropic_vaults).toEqual([
      { name: 'default', keys: ['prov:mcp_server_url:https://mcp.linear.app/mcp', 'prov:secret_name:PAGERDUTY_TOKEN'] },
      { name: 'marketing', keys: ['prov:secret_name:GITHUB_TOKEN'] },
      { name: 'notion', keys: ['prov:mcp_server_url:https://mcp.notion.com/mcp'] },
    ]);
    expect(anthropic.ceiling.runner_kind).toBe('anthropic');
    // Native agents carry no vaults.
    const native = entries.find(({ agent_id: id }) => id === 'n')!;
    expect(native.ceiling).not.toHaveProperty('anthropic_vaults');
  });

  it('directory_is_capped_to_the_core_limits', async () => {
    // The core takes at most 64 vaults per entry, 100 keys per vault and keys of 1 to 2048 bytes (vault names are
    // runbook-selectable by the database's rule); an entry past them is refused whole, so the directory stays within them.
    await db.admin().query(`
      INSERT INTO anthropic_vaults(id,provider_id,project_id,kind,name,display_name,credential_count,credentials,created_at_ms,projects)
      SELECT 'vlt_big_' || n, 'prov', 'big', 'owned', 'v' || lpad(n::text, 2, '0'), 'big', 0, '[]', n, '[]'
      FROM generate_series(0, 69) AS n;
      INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id,
          anthropic_vault_id,anthropic_credential_id,anthropic_secret_name)
      SELECT 'big_secret_' || n, 'org', 'big ' || n, 'secret', '{"hosts":["x.example"]}', 'write', '{"projects":["big"]}', '[]',
        'active', '["${GROUP}"]', 'anthropic_vault', 'prov', 'vlt_big_0', 'vcrd_big_' || n, 'S' || lpad(n::text, 3, '0')
      FROM generate_series(0, 104) AS n;
      INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,provider_id,
          anthropic_vault_id,anthropic_credential_id,anthropic_secret_name)
      VALUES ('big_huge','org','huge','secret','{"hosts":["x.example"]}','write','{"projects":["big"]}','[]','active',
        '["${GROUP}"]','anthropic_vault','prov','vlt_big_1','vcrd_huge','${'H'.repeat(2100)}');`);
    const listed = await projectVaultDirectory(pool, 'big');
    expect(listed).toHaveLength(64);
    expect(listed.map(({ name }) => name)).toEqual(Array.from({ length: 64 }, (_, n) => `v${String(n).padStart(2, '0')}`));
    expect(listed[0]!.keys).toHaveLength(100);
    expect(listed[1]!.keys).toEqual([]);
    expect(listed.every(({ keys }) => keys.every((key) => Buffer.byteLength(key) <= 2048))).toBe(true);
  });

  it('vault_change_resyncs_anthropic_agents', async () => {
    const sync = vi.fn(async () => {});
    const handle = publicResources(pool, { role: 'api', listen: { host: '', port: 0 }, urls: { vault: 'https://vault.example' },
      inboundTokens: {}, outboundTokens: { vault: 'vault-process-token' } }, sync);
    const call = (method: string, path: string, body?: unknown) => handle({ method, target: '/runner/v1' + path, claims: admin,
      body, assertion: { token: 'fixture-assertion', rawBody: Buffer.from(body === undefined ? '' : JSON.stringify(body)) } });
    const field = CREDENTIAL_TYPES['mcp-bearer'].secretFields[0]!.name;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      if (url.includes('/internal/anthropic/vaults?')) return Response.json({ items: [] });
      if (url.endsWith('/link')) return Response.json({ id: 'vlt_new', kind: 'linked' });
      if (url.endsWith('/internal/anthropic/vaults')) return Response.json({ id: 'vlt_made', kind: 'owned' }, { status: 201 });
      if (url.includes('/internal/seal/')) return Response.json({ credential_id: 'linear_vault', field, version: 2, tools_status: 'unknown' });
      if (url.includes('/oauth-confirm')) return Response.json({ tools_status: 'unknown' });
      if (url.includes('/disconnect')) {
        return Response.json({ revoked: false, pending_purge: false, access_token_remaining_ms: 0,
          ...(url.includes('linear_vault') && { anthropic_archived: true }) });
      }
      return new Response(null, { status: 204 });
    }));
    try {
      // Reading changes nothing.
      await call('GET', '/anthropic/vaults?provider_id=prov');
      expect(sync).not.toHaveBeenCalled();
      // Created, linked, renamed or reshared, archived or unlinked: each re-syncs the directory once.
      await call('POST', '/anthropic/vaults', { provider_id: 'prov', project_id: 'p', name: 'ops' });
      await call('POST', '/anthropic/vaults/link', { provider_id: 'prov', vault_id: 'vlt_new', name: 'console', projects: ['p'] });
      await call('PATCH', '/anthropic/vaults/vlt_new', { projects: ['p', 'q'] });
      await call('DELETE', '/anthropic/vaults/vlt_spare');
      expect(sync).toHaveBeenCalledTimes(4);
      // A vault credential written to its vault (sealed, or an OAuth connection confirmed) adds its key.
      const blob = Buffer.from(JSON.stringify({ v: 1, org_id: 'org', credential_id: 'linear_vault', field, expected_version: 1,
        binding_hash: 'b'.repeat(64), ingest_key_id: 'ik_1', expires_at: Date.now() + 60_000, enc: 'e', ct: 'c' })).toString('base64url');
      await call('POST', `/credentials/linear_vault/secrets/${field}`, { blob });
      expect(sync).toHaveBeenCalledTimes(5);
      await call('POST', '/credentials/linear_vault/oauth-confirm', {});
      expect(sync).toHaveBeenCalledTimes(6);
      // Disconnecting a vault-stored connection archives it at Anthropic: its key leaves the vault. Not so elsewhere.
      await call('POST', '/credentials/linear_vault/disconnect', {});
      expect(sync).toHaveBeenCalledTimes(7);
      await call('POST', '/credentials/runbook_oauth/disconnect', {});
      expect(sync).toHaveBeenCalledTimes(7);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('claim_refuses_unknown_vault', async () => {
    // Published against an older directory (or none): the runbook selects a vault the project no longer has.
    claims.anthropic_vaults = ['default', 'old'];
    try {
      await expect(step()).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_unknown' });
      // Another project's vault or a linked vault not shared with this project doesn't resolve either.
      claims.anthropic_vaults = ['spare'];
      await expect(step()).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_unknown' });
      // `default` may be missing (it's made on first use); known names resolve.
      claims.anthropic_vaults = ['default', 'marketing', 'notion'];
      expect((await step()).vault_ids).toEqual(['vlt_p', 'vlt_p2', 'vlt_console']);
    } finally {
      claims.anthropic_vaults = ['default'];
    }
  });

  it('claim_refuses_key_clash', async () => {
    // Since publish, marketing gained a credential for the same MCP server default holds.
    await db.admin().query(`INSERT INTO credentials(id,org_id,name,type,config,label,sharing,delivery,status,groups,storage,
        provider_id,anthropic_vault_id,anthropic_credential_id)
      VALUES ('linear_marketing','org','linear 2','mcp-bearer','{"url":"https://mcp.linear.app/mcp/"}','write','{"projects":["p"]}','[]',
          'active','["${GROUP}"]','anthropic_vault','prov','vlt_p2','vcrd_linear2')`);
    claims.anthropic_vaults = ['default', 'marketing'];
    try {
      await expect(step()).rejects.toMatchObject({ status: 409, code: 'anthropic.vault_key_clash',
        message: "Vaults 'default' and 'marketing' both hold a credential for 'https://mcp.linear.app/mcp'; " +
          'a runbook can select only one of them.' });
      // Selecting one of them is fine.
      claims.anthropic_vaults = ['marketing'];
      expect((await step()).vault_ids).toEqual(['vlt_p2']);
    } finally {
      claims.anthropic_vaults = ['default'];
      await db.admin().query("DELETE FROM credentials WHERE id = 'linear_marketing'");
    }
  });

  it('step_view_lists_agent_vault_servers_without_the_grant_filter', async () => {
    // The agent's ceiling: every vault server and tool its config allows, at its label's policy, whatever the step's
    // grant (destructive, connections) or the runbook's vaults. The Managed Agents agent declares it, so one version
    // serves every step of the Runbook version; each session is narrowed to the step's `mcp_vault_servers`.
    const ceiling = [{ name: 'linear', url: 'https://mcp.linear.app/mcp', tools: [
      { name: 'search', permission: 'always_allow' }, { name: 'delete_issue', permission: 'always_ask' }] }];
    const plain = await step();
    expect(plain.agent_vault_servers).toEqual(ceiling);
    expect(plain.mcp_vault_servers).toEqual([{ name: 'linear', url: 'https://mcp.linear.app/mcp', write_allowed: true,
      tools: [{ name: 'search', permission: 'always_allow' }] }]);
    claims.anthropic_vaults = ['marketing'];
    claims.connections = [];
    try {
      const narrowed = await step();
      expect(narrowed.mcp_vault_servers).toEqual([]);
      expect(narrowed.agent_vault_servers).toEqual(ceiling);
    } finally {
      claims.anthropic_vaults = ['default'];
      claims.connections = null;
    }
  });

  it('step_view_environment_allows_vault_mcp_hosts', async () => {
    // Found live (Task 19): Managed Agents refuses a session whose MCP servers' hosts its limited environment doesn't
    // allow. The step's vault MCP servers' hosts join its environment's allowed hosts, so the recorded environment is
    // looked up by that config's hash (the coordinator computes the same from the view).
    const params = anthropicEnvironmentParams({ sandbox: 'cloud', image: null, setup: null, unrestricted: false, hosts: [],
      mcpServers: [{ url: 'https://mcp.linear.app/mcp' }] })!;
    expect(params).toMatchObject({ networking: { type: 'limited', allowed_hosts: ['mcp.linear.app'], allow_mcp_servers: false } });
    const hash = anthropicEnvironmentHash(params);
    await db.admin().query(`INSERT INTO anthropic_environments(environment_version_id, provider_id, config_hash, ma_environment_id,
      synced_at_ms) VALUES ('envv','prov',$1,'env_with_mcp',1)`, [hash]);
    try {
      const view = await step() as { mapping: Record<string, unknown>; environment: { config_hash: string | null } };
      expect(view.mapping).toMatchObject({ ma_environment_id: 'env_with_mcp' });
      expect(view.environment.config_hash).toBe(hash);
      // A step whose grant reaches no vault MCP server has the environment without the host (not recorded here).
      claims.connections = [];
      try {
        const plain = await step() as { mapping: Record<string, unknown>; environment: { config_hash: string | null } };
        expect(plain.mapping).not.toHaveProperty('ma_environment_id');
        expect(plain.environment.config_hash).toBeNull();
      } finally {
        claims.connections = null;
      }
    } finally {
      await db.admin().query("DELETE FROM anthropic_environments WHERE ma_environment_id = 'env_with_mcp'");
    }
  });

  it('step_view_names_vault_env_credentials', async () => {
    // The agent uses an environment-variable secret from the step's vaults: a self-hosted sandbox can't.
    expect((await step()).vault_env_credentials).toEqual(['env_secret']);
    // Not in the step's vaults (the runbook selects only marketing): nothing to refuse.
    claims.anthropic_vaults = ['marketing'];
    try {
      expect((await step()).vault_env_credentials).toEqual([]);
    } finally {
      claims.anthropic_vaults = ['default'];
    }
  });
});
