import { expect, it } from 'vitest';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { publicResources } from '../src/resources/public.ts';

it.skipIf(!hasTestDatabase)('setup progress checks pinned tools and all-time successes only for readable projects', async () => {
  const db = await createTestDatabase();
  try {
    const admin = db.admin();
    await admin.query(`
      INSERT INTO agents(id, project_id, group_id, name, status, current_version_id) VALUES
        ('a', 'p', 'g', 'active', 'active', 'v'),
        ('draft', 'p', 'g', 'draft', 'draft', NULL),
        ('private', 'q', 'g', 'private', 'active', NULL);
      INSERT INTO agent_versions(id, agent_id, version, config, ceiling, created_by) VALUES
        ('v', 'a', 1, '{"mcp":[{"server_id":"m","tool":"read"}],
          "credentials":[{"credential_id":"c","delivery":"mcp"}]}', '{}', 'author');
      INSERT INTO credentials(id, org_id, name, type, label, status, sharing) VALUES
        ('c', 'org', 'credential', 'mcp-bearer', 'read', 'active', '{"projects":["p"]}');
      INSERT INTO mcp_servers(id, name, url, transport, sharing, pinned_snapshot_id, credential_id) VALUES
        ('m', 'shared', 'https://example.test', 'streamable-http', '{"projects":"all"}', 'pin', 'c');
      INSERT INTO mcp_tool_snapshots(id, server_id, hash, tools, pinned_by) VALUES
        ('pin', 'm', 'hash', '[{"name":"read"}]', 'author');
      INSERT INTO slots(id, step_run_id, group_id, runner_id, project_id, agent_id, execution_id,
          claimed_at, reported_at, outcome) VALUES
        ('old','first','g','r','p','a','exe_old', now() - interval '30 days', now() - interval '30 days','succeeded'),
        ('failed','next','g','r','p','a','exe_failed', now(), now(), 'failed'),
        ('other','other','other_group','r','p','a','exe_other', now(), now(), 'succeeded');
      INSERT INTO tool_calls(step_run_id, group_id, runner_id, project_id, agent_id, server_id, tool, error) VALUES
        ('first', 'g', 'r', 'p', 'a', 'm', 'read', 'failed'),
        ('first', 'g', 'r', 'p', 'a', 'm', 'unbound', NULL),
        ('next', 'g', 'r', 'p', 'a', 'm', 'read', NULL);
    `);
    const handle = publicResources(db.pool('api'), {
      role: 'api', listen: { host: '', port: 0 }, urls: {}, inboundTokens: {}, outboundTokens: {},
    }, async () => {});
    const claims: UserAssertionClaims = {
      aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org', user_id: 'human',
      org_role: 'admin', principal: 'human', project_roles: { p: 'viewer' }, scopes: ['runner:read'],
      htm: 'GET', htu: '', bh: '',
    };
    const read = async (query = '') => (await handle({
      method: 'GET', target: '/runner/v1/setup-progress' + query, claims, body: undefined,
    })).body;
    expect(await read()).toEqual({ items: [
      { project_id: 'p', group_id: 'g', agent_id: 'a', archived: false, has_tool: true, execution_id: 'exe_old' },
      { project_id: 'p', group_id: 'g', agent_id: 'draft', archived: false, has_tool: false, execution_id: null },
    ] });
    const first = (has_tool: boolean, execution_id: string | null = 'exe_old') =>
      ({ items: [{ has_tool, execution_id }, {}] });
    expect(await read('?connection=other')).toMatchObject(first(false, null));
    expect(await read('?connection=m')).toMatchObject(first(true, null));
    await admin.query(`INSERT INTO tool_calls(step_run_id, group_id, runner_id, project_id, agent_id, server_id, tool)
      VALUES ('first', 'g', 'r', 'p', 'a', 'm', 'read')`);
    expect(await read('?connection=m')).toMatchObject(first(true));
    expect(await read('?connection=m&agent=a')).toMatchObject({ items: [{ agent_id: 'a', has_tool: true, execution_id: 'exe_old' }] });
    expect(await read('?agent=private')).toEqual({ items: [] });
    await admin.query("UPDATE credentials SET status = 'revoked'");
    expect(await read()).toMatchObject(first(false));
    await admin.query(`UPDATE credentials SET status = 'active'; UPDATE mcp_servers SET never_allowed = '["read"]'`);
    expect(await read()).toMatchObject(first(false));
    await admin.query(`UPDATE mcp_servers SET never_allowed = '[]', sharing = '{"projects":["q"]}'`);
    expect(await read()).toMatchObject(first(false));
    await admin.query("INSERT INTO groups(group_id,name,kind) VALUES ('g','group','anthropic')");
    expect(await read('?agent=a')).toMatchObject({ items:[{agent_id:'a', agent_name:'active', missing_cost_limit:true}] });
    claims.project_roles = {};
    expect(await read()).toEqual({ items: [] });
    claims.scopes = [];
    await expect(read()).rejects.toMatchObject({ status: 403 });
  } finally {
    await db.drop();
  }
});
