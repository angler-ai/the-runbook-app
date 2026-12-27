import { expect, it, vi } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createTestDatabase, hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import type { UserAssertionClaims, ConfigReviewAssertion } from '@runbook/runner-shared/contracts/core';
import { publicResources } from '../src/resources/public.ts';
import { sweepConfig } from '../src/resources/config-retention.ts';
import { hash } from '../src/resources/catalog.ts';

const agent: UserAssertionClaims = {
  iss: 'https://core.example',
  aud: 'runner:i',
  jti: 'challenge',
  iat: 0,
  exp: 60,
  principal: 'agent',
  org_id: 'o',
  user_id: 'u',
  sponsor_id: 'u',
  org_role: 'admin',
  project_roles: { p: 'admin' },
  scopes: ['runner:read', 'runner:admin'],
  htm: 'POST',
  htu: '',
  bh: '',
};
const human: UserAssertionClaims = { ...agent, principal: 'human', fresh_mfa: true, session_hash: 'browser' };
const path = '/runner/v1/projects/p/agents/a';
const fixture = async (directory?: Parameters<typeof publicResources>[3]) => {
  const db = await createTestDatabase();
  const pool = db.pool('api');
  await pool.query(`INSERT INTO groups(group_id,name,projects,concurrency) VALUES ('g','group','["p"]',5);
    INSERT INTO agents(id,project_id,group_id,name,status) VALUES ('a','p','g','agent','active')`);
  const config = {
    role: 'api' as const,
    listen: { host: '', port: 0 },
    urls: { vault: 'https://vault.example' },
    inboundTokens: {},
    outboundTokens: { vault: 'vault-process-token' },
  };
  const sync = vi.fn(async () => {});
  const handle = publicResources(pool, config, sync, directory, undefined, true);
  const read = (target: string, claims = human) => handle({ method: 'GET', target, claims, body: null });
  const tag = async (target: string) => {
    const result = await read(target);
    if (!('etag' in result)) throw Error('missing ETag');
    return result.etag;
  };
  function operation(
    target: string,
    change: unknown,
    if_match?: string,
    options: Partial<ConfigReviewAssertion> = {},
    claims = agent,
  ) {
    const config_review: ConfigReviewAssertion = {
      protocol: 'config_review_v1',
      interaction: 'pat',
      credential_id: 'pat:one',
      agent_config: 'propose',
      policy_revision: 0,
      target,
      method: /\/(pause|approve|reject|pin)$/.test(target) ? 'POST' : 'PATCH',
      idempotency_key: randomUUID(),
      if_match,
      ...options,
    };
    return (stage = 'apply', submitter: unknown = { ...agent, credential_id: 'pat:one' }) =>
      handle({
        method: 'POST',
        target: '/runner/v1/config-review/v1/' + stage,
        claims: { ...claims, config_review },
        body: { change, submitter },
      });
  }
  async function review(reply: { body?: unknown }) {
    const { id } = reply.body as { id: string };
    const url = '/runner/v1/proposals/' + id;
    const { review_digest } = (await read(url)).body as { review_digest: string };
    const decide = (who = human, action = 'approve') =>
      operation(
        url + '/' + action,
        { review_digest },
        undefined,
        { credential_id: 'browser:other', interaction: 'browser', review_digest },
        who,
      );
    return { id, url, decide };
  }
  return { db, pool, tag, read, operation, review, sync };
};

it.skipIf(!hasTestDatabase)('binds pause, fresh browser approval and retries to one effect', async () => {
  const { db, pool, tag, operation, review } = await fixture();
  try {
    const pause = operation(path + '/pause', {}, await tag(path));
    expect((await pause('prepare')).body).toMatchObject({ challenge: 'challenge' });
    const queued = await pause();
    expect(queued.status).toBe(202);
    expect(queued).toEqual(await pause());
    expect(queued.body).toMatchObject({
      review_url: expect.stringMatching(/^https:\/\/core.example\/runner\/g\/proposals#cfg_/),
    });
    const { decide } = await review(queued);
    await expect(decide(agent)()).rejects.toMatchObject({ status: 403 });
    await expect(decide({ ...human, fresh_mfa: false })()).rejects.toMatchObject({ status: 403 });
    const approve = decide();
    const race = await Promise.allSettled([approve(), decide()()]);
    expect(race.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    if (race[0].status === 'fulfilled') expect((await approve()).status).toBe(204);
    expect((await pool.query('SELECT status FROM agents')).rows[0].status).toBe('paused');
    expect((await pool.query("SELECT 1 FROM audit_log WHERE action='runner.config_applied'")).rows).toHaveLength(1);
    expect((await pool.query('SELECT 1 FROM config_sync')).rows).toHaveLength(1);
    await db
      .admin()
      .query(
        "UPDATE config_receipts SET completed_at=now()-interval '31 days'; UPDATE config_sync SET delivered_at=now()-interval '2 days'",
      );
    await sweepConfig(pool);
    await expect(pause()).rejects.toMatchObject({ code: 'runner.replay_expired' });
    expect((await pool.query('SELECT 1 FROM config_sync')).rows).toHaveLength(0);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('rejects secret-shaped input and never projects private review rows', async () => {
  const { db, pool, read, tag, operation, review } = await fixture();
  const endpoint = 'https://private.example/credential-reference';
  const sent = vi.spyOn(globalThis, 'fetch');
  const log = vi.spyOn(process.stdout, 'write');
  try {
    const base = await tag(path);
    await expect(operation(path, { description: 'sk-01234567890123456789012345' }, base)()).rejects.toMatchObject({
      status: 422,
      message: expect.stringMatching(/description/),
    });
    await pool.query("UPDATE agents SET description='sk-01234567890123456789012345'");
    await expect(operation(path, { description: 'safe' }, await tag(path))()).rejects.toMatchObject({
      status: 403,
      code: 'auth.browser_session_required',
    });
    await pool.query("UPDATE agents SET description=''");
    expect((await pool.query('SELECT 1 FROM config_proposal_details')).rowCount).toBe(0);
    const { url, decide } = await review(await operation(path, { description: endpoint }, base)());
    expect((await read(url)).body).toMatchObject({ review: { after: { description: endpoint } } });
    for (const actor of [
      agent,
      { ...human, session_hash: undefined },
      { ...human, project_roles: { p: 'editor' as const } },
    ])
      expect(JSON.stringify((await read(url, actor)).body)).not.toContain(endpoint);
    for (const p of ['/runner/v1/proposals', '/runner/v1/audit', '/runner/v1/audit?mode=browse']) {
      expect(JSON.stringify((await read(p)).body)).not.toContain(endpoint);
    }
    expect(JSON.stringify(sent.mock.calls)).not.toContain(endpoint);
    expect(log.mock.calls.some((args) => String(args[0]).includes(endpoint))).toBe(false);
    expect((await db.admin().query('SELECT 1 FROM budget_event_outbox')).rowCount).toBe(0);
    await pool.query("UPDATE agents SET description='edited' WHERE id='a'");
    expect((await decide()()).status).toBe(409);
  } finally {
    sent.mockRestore();
    log.mockRestore();
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)(
  'classifies all fields and fences an alternate credential, stale edit and changed key',
  async () => {
    const { db, tag, operation, review } = await fixture();
    try {
      const group = '/runner/v1/groups/g';
      const base = await tag(group);
      const mode = { agent_config: 'non_widening' as const, idempotency_key: 'once' };
      const mixed = await operation(group, { concurrency: 2, cost_per_day_usd: 500 }, base, mode)();
      expect(mixed.status).toBe(202);
      const { decide } = await review(mixed);
      expect((await decide()('apply', { ...agent, credential_id: 'pat:second' })).status).toBe(409);
      await expect(operation(group, { concurrency: 3 }, base, mode)()).rejects.toMatchObject({
        code: 'runner.idempotency_conflict',
      });
      const direct = operation(group, { concurrency: 2 }, base, { ...mode, idempotency_key: 'next' });
      expect((await direct()).status).toBe(200);
      expect((await direct()).status).toBe(200);
      await expect(operation(group, { concurrency: 1 }, base)()).rejects.toMatchObject({ status: 412 });
      expect((await operation(group, { concurrency: 6 }, await tag(group), { agent_config: 'auto' })()).status).toBe(
        200,
      );
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'compares retained schemas, effective labels and server source before pinning',
  async () => {
    const { db, pool, tag, operation } = await fixture();
    try {
      const source = { url: 'https://mcp.example', transport: 'sse' };
      await pool.query(
        "INSERT INTO mcp_servers(id,name,url,transport,pinned_snapshot_id) VALUES ('s','test',$1,'sse','old')",
        [source.url],
      );
      for (const [id, tools] of Object.entries({
        old: [{ name: 'a' }, { name: 'b' }],
        subset: [{ name: 'a' }],
        changed: [{ name: 'a', inputSchema: {} }],
      }))
        await pool.query(
          "INSERT INTO mcp_tool_snapshots(id,server_id,tools,hash,source_hash,pinned_by) VALUES ($1,'s',$2,$3,$4,'u')",
          [id, JSON.stringify(tools), hash(tools), hash(source)],
        );
      const server = '/runner/v1/mcp-servers/s';
      const pin = async (body: unknown) =>
        operation(server + '/pin', body, await tag(server), { agent_config: 'non_widening' })();
      expect((await pin({ snapshot_id: 'changed' })).status).toBe(202);
      expect((await pin({ snapshot_id: 'subset', tool_labels: { a: 'read' } })).status).toBe(202);
      expect((await pin({ snapshot_id: 'subset' })).status).toBe(200);
      await pool.query("UPDATE mcp_servers SET url='https://other.example'");
      await expect(pin({ snapshot_id: 'subset' })).rejects.toMatchObject({ code: 'catalog.invalid_snapshot' });
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'enforces editor, reviewer, policy, expiry and stored review fences independently',
  async () => {
    const { db, pool, tag, operation, review, read } = await fixture();
    try {
      const base = await tag(path);
      const editor = { ...agent, project_roles: { p: 'editor' as const } };
      await expect(operation(path + '/pause', {}, base, {}, editor)()).rejects.toMatchObject({ status: 403 });
      const submit = () => operation(path, { description: 'safe' }, base, { agent_config: 'auto' }, editor)();
      const pending = await review(await submit());
      expect((await read(pending.url, editor)).body).not.toHaveProperty('review');
      await expect(pending.decide({ ...human, project_roles: {} })()).rejects.toMatchObject({ status: 403 });
      await expect(
        operation(
          pending.url + '/approve',
          { review_digest: 'wrong' },
          undefined,
          { credential_id: 'browser:other', interaction: 'browser', review_digest: 'wrong' },
          human,
        )(),
      ).rejects.toMatchObject({ status: 409 });
      await db.admin().query('UPDATE proposals SET diff=diff || \'{"fields":[]}\' WHERE id=$1', [pending.id]);
      expect((await pending.decide()()).status).toBe(409);
      const priv = await review(await submit());
      await db.admin().query("UPDATE config_proposal_details SET after_state='{}' WHERE proposal_id=$1", [priv.id]);
      expect((await priv.decide()()).status).toBe(409);
      const changed = await review(await submit());
      await db.admin().query('UPDATE config_proposal_details SET policy_revision=1 WHERE proposal_id=$1', [changed.id]);
      expect((await changed.decide()()).status).toBe(409);
      const expired = await review(await submit());
      await db.admin().query('UPDATE proposals SET expires_at=now() WHERE id=$1', [expired.id]);
      expect((await expired.decide()()).status).toBe(410);
      const reject = await review(await submit());
      expect((await reject.decide(human, 'reject')()).status).toBe(204);
      await expect(reject.decide()()).rejects.toMatchObject({ code: 'proposal.closed' });
      expect((await pool.query('SELECT 1 FROM config_sync')).rowCount).toBe(0);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'saves one instruction version, preserves the ceiling and refuses a lost group assignment',
  async () => {
    const { db, pool, tag, operation, review } = await fixture();
    try {
      const { computeCeiling, saveAgentVersion } = await import('../src/resources/agents.ts');
      const config = { profiles: [], credentials: [], limits: { max_cost_usd: 1, max_tokens: 100, timeout_s: 60 } };
      const ceiling = computeCeiling(config, { profiles: [], credentials: [] }, 'p');
      const original = await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'u', config, ceiling });
      const change = { instructions: 'Use the current version.', expected_version_id: original.id };
      const base = await tag(path);
      const pending = await review(await operation(path, change, base, { agent_config: 'non_widening' })());
      expect((await pending.decide()()).status).toBe(204);
      expect((await pool.query('SELECT config,ceiling FROM agent_versions ORDER BY version')).rows).toEqual([
        { config, ceiling },
        { config: expect.objectContaining({ ...config, instructions: change.instructions }), ceiling },
      ]);
      const next = await tag(path);
      await expect(operation(path, change, next)()).rejects.toMatchObject({ code: 'agent.version_conflict' });
      const again = await review(await operation(path, { instructions: 'Update' }, next)());
      await pool.query("UPDATE groups SET projects='[]',all_projects=false");
      expect((await again.decide()()).status).toBe(409);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'rechecks provider dependencies and routes policy resets to review even under auto',
  async () => {
    const { db, pool, tag, operation, review } = await fixture();
    try {
      await pool.query(`INSERT INTO providers(id,name,type,auth,models) VALUES('v','v','anthropic','stored','[{"id":"x"},{"id":"y"}]');
      INSERT INTO profiles(id,name,provider_id,model) VALUES('z','z','v','x')`);
      const profile = '/runner/v1/profiles/z';
      const pending = await review(await operation(profile, { model: 'y' }, await tag(profile))());
      await pool.query('UPDATE providers SET models=\'[{"id":"x"},{"id":"y"},{"id":"z"}]\'');
      expect((await pending.decide()()).status).toBe(409);
      const policy = '/runner/v1/policy';
      expect(
        (
          await operation(policy, { org_concurrency: 1, agent_concurrency: 0 }, await tag(policy), {
            method: 'PUT',
            agent_config: 'auto',
          })()
        ).status,
      ).toBe(202);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'refuses legacy dispatch, mixed pause fields and receipt lookup through another PAT',
  async () => {
    const { db, pool, operation, tag, sync } = await fixture();
    try {
      const config = {
        role: 'api' as const,
        listen: { host: '', port: 0 },
        urls: {},
        inboundTokens: {},
        outboundTokens: {},
      };
      const handle = publicResources(pool, config, vi.fn(), undefined, undefined, true);
      const pause = path + '/pause';
      const request = { method: 'POST', target: pause, claims: agent, body: {} };
      await expect(handle(request)).rejects.toMatchObject({ code: 'runner.config_review_upgrade_required' });
      await expect(
        handle({ ...request, target: '/runner/v1/proposal-requests', body: { path: pause, method: 'POST' } }),
      ).rejects.toMatchObject({ code: 'runner.config_review_upgrade_required' });
      await expect(
        publicResources(pool, config, vi.fn())({ ...request, target: '/runner/v1/config-review/v1/prepare' }),
      ).rejects.toMatchObject({ code: 'route.not_found' });
      const base = await tag(path);
      const key = { agent_config: 'non_widening' as const, idempotency_key: 'apply' };
      await expect(operation(pause, { status: 'active' }, base, key)()).rejects.toMatchObject({ status: 422 });
      await expect(operation(pause, {}, undefined, key)()).rejects.toMatchObject({ status: 428 });
      const run = operation(pause, {}, base, key);
      sync.mockRejectedValueOnce(new Error('directory offline'));
      const result = await run();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(result).toMatchObject({ status: 204, etag: await tag(path) });
      expect(await run()).toEqual(result);
      await expect(operation(pause, {}, base, { ...key, credential_id: 'pat:other' })()).rejects.toMatchObject({
        status: 412,
      });
      expect((await pool.query('SELECT 1 FROM config_receipts')).rowCount).toBe(1);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)('classifies every column of each reviewed table', async () => {
  const db = await createTestDatabase();
  try {
    const { columns } = await import('../src/resources/config-state.ts');
    for (const [table, sets] of Object.entries(columns)) {
      const { rows } = await db
        .admin()
        .query("SELECT column_name FROM information_schema.columns WHERE table_schema='public' AND table_name=$1", [
          table,
        ]);
      expect(sets.join(' ').trim().split(' ').sort(), table).toEqual(rows.map((r) => r.column_name).sort());
    }
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)(
  'ignores OAuth refresh but detects semantic changes to credential bindings and permits a true revert',
  async () => {
    const { db, pool, tag, operation, review } = await fixture();
    try {
      await db.admin()
        .query(`INSERT INTO credentials(id,org_id,name,type,config,binding,status) VALUES ('c','o','private','mcp-oauth','{}','{"url":"https://server.example"}','active');
 INSERT INTO mcp_servers(id,name,url,transport,credential_id) VALUES ('s','server','https://server.example','sse','c')`);
      const server = '/runner/v1/mcp-servers/s';
      const submit = async () => review(await operation(server, { never_allowed: ['write'] }, await tag(server))());
      const first = await submit();
      await db.admin().query(`UPDATE credentials SET oauth_status='{"last_refresh":42}',updated_at=now();
 UPDATE mcp_servers SET updated_at=now()`);
      expect((await first.decide()()).status).toBe(204);
      const second = await submit();
      await db.admin().query('UPDATE credentials SET sharing=\'{"projects":"all"}\'');
      expect((await second.decide()()).status).toBe(409);
      const third = await submit();
      await pool.query("UPDATE mcp_servers SET name='new';UPDATE mcp_servers SET name='server'");
      expect((await third.decide()()).status).toBe(204);
      const fourth = await submit();
      await db.admin().query("UPDATE credentials SET status='revoked'");
      expect((await fourth.decide()()).status).toBe(409);
      expect((await pool.query('SELECT reason FROM proposals WHERE id=$1', [fourth.id])).rows[0].reason).toBe(
        'runner.resource_changed',
      );
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'allows only the proposing credential or its browser sponsor to withdraw once',
  async () => {
    const { db, tag, operation, review, read } = await fixture();
    try {
      for (const browser of [false, true]) {
        const { url, decide } = await review(await operation(path + '/pause', {}, await tag(path))());
        const { review_digest } = (await read(url)).body as { review_digest: string };
        const withdraw = (
          claims: UserAssertionClaims,
          credential_id: string,
          interaction: ConfigReviewAssertion['interaction'],
        ) =>
          operation(
            url,
            { action: 'withdraw', review_digest },
            undefined,
            { review_digest, interaction, credential_id },
            claims,
          );
        await expect(withdraw(agent, 'pat:second', 'pat')()).rejects.toMatchObject({ status: 403 });
        await expect(withdraw({ ...human, user_id: 'other' }, 'browser:other', 'browser')()).rejects.toMatchObject({
          status: 403,
        });
        await expect(withdraw(human, 'pat:user', 'pat')()).rejects.toMatchObject({ status: 403 });
        const cancel = browser ? withdraw(human, 'browser:sponsor', 'browser') : withdraw(agent, 'pat:one', 'pat');
        expect((await cancel()).status).toBe(204);
        expect((await cancel()).status).toBe(204);
        expect((await read(url)).body).toMatchObject({ status: 'withdrawn' });
        await expect(decide()()).rejects.toMatchObject({ code: 'proposal.closed' });
      }
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'reviews complete agent creates and edits with existing credential, tools, environment and pinned skills',
  async () => {
    let skill = 'original';
    const fetcher = vi.fn(async () => Response.json({ name: 'checks', hash: 'a'.repeat(64), body: skill }));
    const { db, pool, operation, review, read, tag } = await fixture({
      coreUrl: 'https://core.example',
      installId: 'i',
      token: 'test',
      fetch: fetcher,
    });
    try {
      const { environmentConfig } = await import('../src/resources/environments.ts');
      await db.admin()
        .query(`INSERT INTO credentials(id,org_id,name,type,config,delivery,sharing,status) VALUES ('c','o','Warehouse key','secret','{"hosts":["warehouse.example"]}','["proxy"]','{"projects":"all"}','active');
 INSERT INTO mcp_servers(id,name,url,transport,pinned_snapshot_id,sharing) VALUES('s','tools','https://tool.example','sse','snap','{"projects":"all"}');
 INSERT INTO mcp_tool_snapshots(id,server_id,tools,hash,pinned_by) VALUES ('snap','s','[{"name":"list"}]','abc','u');
 INSERT INTO environments(id,org_id,name) VALUES('env','o','work')`);
      await db
        .admin()
        .query("INSERT INTO environment_versions(id,environment_id,version,config) VALUES('v','env',1,$1)", [
          environmentConfig({}),
        ]);
      const change = {
        group_id: 'g',
        name: 'newagent',
        skills: ['checks'],
        environment_id: 'env',
        instructions: 'Read data',
        credentials: [{ credential_id: 'c', delivery: 'proxy' }],
        mcp: [{ server_id: 's', tool: 'list' }],
      };
      const submit = async () =>
        review(await operation(path.slice(0, -2), change, undefined, { method: 'POST', agent_config: 'auto' })());
      const first = await submit();
      expect((await read(first.url)).body).toMatchObject({
        review: {
          after: {
            credential_names: { c: 'Warehouse key' },
            config: { instructions: 'Read data', environment_version_id: 'v', skill_pins: [{ body: 'original' }] },
          },
        },
      });
      expect((await pool.query("SELECT 1 FROM agents WHERE name='newagent'")).rowCount).toBe(0);
      skill = 'revised';
      expect((await first.decide()()).status).toBe(409);
      const second = await submit();
      const clash = await submit();
      expect((await second.decide()()).status).toBe(204);
      expect((await clash.decide()()).body).toMatchObject({ error: { code: 'runner.name_conflict' } });
      const edit = path.slice(0, -1) + (await pool.query("SELECT id FROM agents WHERE name='newagent'")).rows[0].id;
      const third = await review(
        await operation(edit, { instructions: 'Recheck' }, await tag(edit), { agent_config: 'auto' })(),
      );
      expect((await third.decide()()).status).toBe(204);
      expect(fetcher).toHaveBeenCalledTimes(8);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'forces model and connection creates, manual tools and source changes through review under auto',
  async () => {
    const { db, pool, operation, review, tag } = await fixture();
    try {
      const base = '/runner/v1/';
      const create = async (kind: string, change: unknown) => {
        const response = await operation(base + kind, change, undefined, { method: 'POST', agent_config: 'auto' })();
        expect(response.body).toMatchObject({ classification: 'proposal_only' });
        const { decide } = await review(response);
        expect((await decide()()).status).toBe(204);
      };
      await db
        .admin()
        .query(
          `INSERT INTO credentials(id,org_id,name,type,binding,status) VALUES('model','o','key','model-provider','{"provider":"openai-compatible","endpoint":"https://model.example"}','active')`,
        );
      await create('providers', {
        name: 'provider',
        auth: 'stored',
        type: 'openai-compatible',
        endpoint: 'https://model.example',
        credential_id: 'model',
        models: [{ id: 'm', input_usd_per_million: 1, output_usd_per_million: 1 }],
      });
      await create('profiles', {
        name: 'profile',
        provider_id: (await pool.query('SELECT id FROM providers')).rows[0].id,
        model: 'm',
      });
      await create('mcp-servers', { name: 'server', url: 'https://one.example', transport: 'sse' });
      const server = base + 'mcp-servers/' + (await pool.query('SELECT id FROM mcp_servers')).rows[0].id;
      const change = await review(
        await operation(server, { url: 'https://two.example' }, await tag(server), { agent_config: 'auto' })(),
      );
      expect((await change.decide()()).status).toBe(204);
      await db.admin().query("UPDATE mcp_servers SET storage='anthropic_vault'");
      const pin = await review(
        await operation(server + '/pin', { manual_tools: [{ name: 'read', label: 'read' }] }, await tag(server), {
          agent_config: 'auto',
        })(),
      );
      expect((await pin.decide()()).status).toBe(204);
      expect((await pool.query('SELECT 1 FROM mcp_tool_snapshots WHERE manual')).rowCount).toBe(1);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'shows the full network change only to an authorized browser and respects a signed exemption',
  async () => {
    const { db, tag, operation, read, review } = await fixture();
    try {
      const policy = '/runner/v1/policy';
      const next = [{ host: 'private.example', label: 'read' }];
      const { url } = await review(
        await operation(policy, { default_egress: next }, await tag(policy), { method: 'PUT', agent_config: 'auto' })(),
      );
      const { review_digest } = (await read(url)).body as { review_digest: string };
      expect((await read(url)).body).toMatchObject({
        review: { before: { default_egress: [] }, after: { default_egress: next } },
      });
      for (const audience of [
        agent,
        { ...human, session_hash: undefined },
        { ...human, org_role: 'member' as const },
        { ...human, scopes: ['runner:read' as const] },
      ]) {
        expect(JSON.stringify((await read(url, audience)).body)).not.toContain('private.example');
      }
      expect(JSON.stringify((await read('/runner/v1/proposals')).body)).not.toContain('private.example');
      const options = {
        interaction: 'browser' as const,
        credential_id: 'browser:user',
        review_digest,
        mfa_exempt: true,
      };
      const exempt = { ...human, fresh_mfa: false };
      await expect(
        operation(url + '/approve', { review_digest }, undefined, options, { ...exempt, session_hash: undefined })(),
      ).rejects.toMatchObject({ status: 403 });
      expect((await operation(url + '/approve', { review_digest }, undefined, options, exempt)()).status).toBe(204);
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'commits metadata, receipt and review together as the vault, retaining config siblings',
  async () => {
    const { db } = await fixture();
    try {
      const { credentialReview, credentialState, credentialTarget } =
        await import('@runbook/runner-vault/config-review');
      const { writeCredentialMetadata } = await import('@runbook/runner-vault/credential-metadata');
      const { etag } = await import('@runbook/runner-shared/config-review');
      const vault = db.pool('vault');
      const policy = {
        version: 1,
        max_requests: 10,
        routes: [{ id: 'one', path: '/x', method: 'GET', effect: 'read' }],
      };
      const { id } = await writeCredentialMetadata(vault, human, {
        name: 'key',
        type: 'api-key',
        config: { hosts: ['one.example'], header_name: 'x-api-key', header_format: '{}', request_policy: policy },
      });
      const target = '/runner/v1/credentials/' + id;
      const tag = async () =>
        etag(['o', 'i'], credentialTarget('PATCH', target)!, (await credentialState(vault, 'o', id, false))!);
      const x: ConfigReviewAssertion = {
        protocol: 'config_review_v1',
        interaction: 'pat',
        agent_config: 'non_widening',
        policy_revision: 1,
        method: 'PATCH',
        target,
        if_match: await tag(),
        credential_id: 'pat:one',
        idempotency_key: 'one',
      };
      const call = (change: unknown, config_review = x, claims = agent) =>
        credentialReview(vault, { ...claims, config_review }, '/runner/v1/config-review/v1/apply', {
          change,
          submitter: { ...agent, credential_id: 'pat:one' },
        });
      const edit = { request_policy: { ...policy, max_requests: 5 } };
      const result = await call(edit);
      expect(result.status).toBe(200);
      expect(await call(edit)).toEqual(result);
      expect((await credentialState(vault, 'o', id, false))?.config).toMatchObject({
        header_name: 'x-api-key',
        request_policy: { max_requests: 5 },
      });
      const next = { ...x, idempotency_key: 'two', if_match: await tag() };
      const proposal = await call({ label: 'write' }, next);
      expect(proposal.status).toBe(202);
      const p = proposal.body as { id: string; review_digest: string };
      expect(
        (
          await call(
            { review_digest: p.review_digest },
            {
              ...next,
              method: 'POST',
              target: '/runner/v1/proposals/' + p.id + '/approve',
              review_digest: p.review_digest,
              credential_id: 'browser:h',
              interaction: 'browser',
            },
            human,
          )
        ).status,
      ).toBe(204);
      expect((await credentialState(vault, 'o', id, false))?.label).toBe('write');
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)(
  'requires a fresh human retry after a remote failure and after losing the revoke reply',
  async () => {
    const { db, pool, read } = await fixture();
    try {
      const { proposalResources, createProposal } = await import('../src/resources/proposals.ts');
      const { id } = await createProposal(pool, agent, {
        kind: 'credential.change',
        targetType: 'credential',
        targetId: 'c',
        diff: { operation: 'revoke' },
      });
      const target = '/runner/v1/proposals/' + id;
      let revoked = false,
        calls = 0;
      const apply = vi.fn(async () => {
        expect((await pool.query('SELECT * FROM pending_approvals WHERE proposal_id=$1', [id])).rowCount).toBe(1);
        if (revoked) return;
        if (++calls === 1) throw Error('remote unavailable');
        revoked = true;
        throw Error('lost reply');
      });
      const handle = proposalResources(pool, apply, async () => {}, true);
      const approve = async () => {
        const { review_digest, retry_attempt } = (await read(target)).body as {
          review_digest: string;
          retry_attempt?: string;
        };
        return () =>
          handle(
            {
              method: 'POST',
              target: target + '/approve',
              claims: human,
              body: { review_digest, retry_attempt: retry_attempt ?? undefined },
            },
            id,
            'approve',
          );
      };
      const first = await approve();
      await expect(first()).rejects.toThrow('remote unavailable');
      await expect(first()).rejects.toMatchObject({ status: 409 });
      expect((await read(target)).body).toMatchObject({ status: 'open', retry_attempt: expect.any(String) });
      const retry = await approve();
      const raced = await Promise.allSettled([retry(), retry()]);
      expect(raced.every((r) => r.status === 'rejected')).toBe(true);
      expect(apply).toHaveBeenCalledTimes(2);
      expect((await read(target)).body).toMatchObject({ status: 'open' });
      expect((await (await approve())()).status).toBe(204);
      expect(calls).toBe(2);
      expect((await read(target)).body).toMatchObject({ status: 'approved' });
    } finally {
      await db.drop();
    }
  },
);

it.skipIf(!hasTestDatabase)('closes only the current failed attempt and never interrupts an active retry', async () => {
  const { db, pool, read } = await fixture();
  try {
    const { proposalResources, createProposal } = await import('../src/resources/proposals.ts');
    const { id } = await createProposal(pool, agent, {
      kind: 'credential.change', targetType: 'credential', targetId: 'c', diff: { operation: 'revoke' },
    });
    const target = '/runner/v1/proposals/' + id;
    const current = async () => {
      const { review_digest, retry_attempt } = (await read(target)).body as { review_digest: string; retry_attempt?: string };
      return { review_digest, retry_attempt: retry_attempt ?? undefined };
    };
    const apply = vi.fn(async () => {
      await expect(decide('reject', await current())).rejects.toMatchObject({ code: 'proposal.pending' });
      throw Error('credential deleted');
    });
    const handle = proposalResources(pool, apply, async () => {}, true);
    const decide = (action: 'approve' | 'reject', body: object, claims = human) =>
      handle({ method: 'POST', target: target + '/' + action, claims, body }, id, action);
    const initial = await current();
    await expect(decide('approve', initial)).rejects.toThrow('credential deleted');
    const failed = await current();
    await expect(decide('reject', initial)).rejects.toMatchObject({ status: 409 });
    await expect(decide('approve', failed)).rejects.toThrow('credential deleted');
    await expect(decide('reject', failed)).rejects.toMatchObject({ status: 409 });
    const latest = await current();
    await expect(decide('reject', { ...latest, review_digest: 'wrong' })).rejects.toMatchObject({ status: 409 });
    await expect(decide('reject', latest, { ...human, org_role: 'member' })).rejects.toMatchObject({ status: 403 });
    expect((await decide('reject', latest)).status).toBe(204);
    expect((await read(target)).body).toMatchObject({ status: 'rejected', retry_attempt: null });
    await expect(decide('approve', latest)).rejects.toMatchObject({ status: 409 });
    expect(apply).toHaveBeenCalledTimes(2);
    expect((await db.admin().query("SELECT 1 FROM audit_log WHERE resource_id=$1 AND action='proposal.closed_unconfirmed'", [id])).rowCount).toBe(1);
  } finally {
    await db.drop();
  }
});

it.skipIf(!hasTestDatabase)('validates Vertex only on human approval and tolerates a failed post-commit sync', async () => {
  const { db, operation, review, sync } = await fixture();
  const outbound = vi.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 204 }));
  try {
    const change = { name: 'Google identity', type: 'vertex-gemini', auth: 'attached', project_id: 'example-project',
      region: 'global', models: [{ id: 'gemini-4-hydrogen', input_usd_per_million: 1, output_usd_per_million: 2 }] };
    const pending = await review(await operation('/runner/v1/providers', change, undefined, { method: 'POST' })());
    expect(outbound).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
    sync.mockRejectedValueOnce(new Error('directory offline'));
    expect((await pending.decide()()).status).toBe(204);
    expect(outbound).toHaveBeenCalledTimes(1);
    expect(sync).toHaveBeenCalledTimes(1);
  } finally {
    outbound.mockRestore();
    await db.drop();
  }
});
