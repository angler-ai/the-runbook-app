// runner-api's internal routes for the Anthropic Runner (design §5.3): the
// step view the coordinator runs a session from, the Managed Agents mapping
// records, the session rows used for reattach and retention, and the runner
// state the install heartbeat reports.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type pg from 'pg';
import type { AddressInfo } from 'node:net';
import { createJsonServer, type Route, type RouteContext } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import { anthropicEnvironmentHash, anthropicEnvironmentParams } from '@runbook/runner-shared/anthropic-environment';
import { createTestDatabase, hasTestDatabase, type TestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { checkAwsSandbox, loadCeiling, saveAgentVersion, type AgentConfig } from '../src/resources/agents.ts';
import { anthropicResources } from '../src/resources/anthropic.ts';
import { credentialLabels } from '../src/resources/gateway.ts';
import { RunnerStates } from '../src/installation-heartbeat.ts';

// The step view as the coordinator reads it (packages/anthropic/src/types.ts `AnthropicStep`).
interface View {
  step: { profile: string };
  agent: { config_hash: string | null };
  environment: { config_hash: string | null };
  mapping: Record<string, unknown>;
}

const RUNNER = 'rn_anthropic';
const GROUP = 'rg_anthropic';
const ROW = {
  step_run_id: 'sr_1', claim_id: 'cl_1', generation: 1, session_id: 'sesn_1', provider_id: 'prov', ma_agent_id: 'agent_ma',
  ma_version: 2, ma_environment_id: 'env_ma', owner: '10.0.0.1:8095', status: 'running', last_event_id: null as string | null,
  budget_cents: 150, list_cost_cents: null as number | null, sandbox_id: null as string | null,
  reservation_id: null as string | null, created_at_ms: 1_000,
  ended_at_ms: null as number | null,
};
type Row = typeof ROW;

describe.skipIf(!hasTestDatabase)('anthropic internal routes', () => {
  let db: TestDatabase;
  let pool: pg.Pool;
  let routes: Route[];
  let versionId: string;
  let now = 1_000_000;
  const claims = {
    sub: 'sr_1', claim_id: 'cl_1', generation: 1, runner_id: RUNNER, group_id: GROUP, project_id: 'p', agent_id: 'a',
    agent_version: '', connections: null as string[] | null, destructive: false, reach: undefined as 'read' | undefined,
    model_id: null as string | null, model_profile: null as string | null, max_tokens: 5000, timeout_ms: 300_000, network: null as string[] | null,
  };

  beforeAll(async () => {
    db = await createTestDatabase();
    pool = db.pool('api');
    await db.admin().query(`INSERT INTO groups(group_id,name,kind,projects) VALUES ('${GROUP}','anthropic','anthropic','["p"]');
      INSERT INTO credentials(id,org_id,name,type,label,sharing,delivery,status,groups)
      VALUES ('key','org','claude key','api-key','read','{"projects":"none"}','["model"]','active','["${GROUP}"]');
      INSERT INTO providers(id,name,type,auth,credential_id,endpoint,models,sharing)
      VALUES ('prov','claude','anthropic-api','stored','key','https://api.anthropic.com',
              '[{"id":"claude-sonnet-5-5","input_usd_per_million":3,"output_usd_per_million":15}]','{"projects":["p"]}');
      INSERT INTO profiles(id,name,provider_id,model,options,sharing)
      VALUES ('p1','standard','prov','claude-sonnet-5-5','{"effort":"medium"}','{"projects":["p"]}'),
             ('p2','deep','prov','claude-sonnet-5-5','{"effort":"high"}','{"projects":["p"]}');
      INSERT INTO environments(id,org_id,name,is_default) VALUES ('env','org','Default',true);
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('envv','env',1,
        '{"image":null,"setup":null,"setup_timeout_s":120,"env":{},"credential_env":{},"size":"small","timeout_s":600,
          "egress":null,"budgets":{},"sandbox":"cloud"}');
      INSERT INTO agents(id,project_id,group_id,name,status) VALUES ('a','p','${GROUP}','triage','active');
      INSERT INTO runners(runner_id,group_id,name) VALUES ('${RUNNER}','${GROUP}','anthropic');
      UPDATE policy SET anthropic_web_tools = true`);
    const config: AgentConfig = {
      profiles: ['p1', 'p2'], credentials: [], environment_id: 'env', environment_version_id: 'envv',
      instructions: 'You triage incidents.', egress: [{ host: 'API.github.com', label: 'read' }],
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 },
    };
    const ceiling = { profiles: ['standard', 'deep'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000,
      timeout_s: 600 };
    versionId = (await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user', config, ceiling })).id;
    claims.agent_version = versionId;
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,execution_id,
      claim_id,claim_generation,agent_version_id,expires_at,max_cost_usd)
      VALUES ('slot','sr_1','${GROUP}','${RUNNER}','p','a','run','cl_1',1,$1,now() + interval '5 minutes',1.5)`, [versionId]);
    const verifier = { verifyCapability: async () => claims } as unknown as Parameters<typeof anthropicResources>[0]['verifier'];
    routes = anthropicResources({ pool, ledger: db.pool('scheduler'), verifier, orgId: 'org', states: new RunnerStates(),
      now: () => now });
  });
  afterAll(async () => db?.drop());

  function call(method: string, path: string, params: Record<string, string>, body?: unknown,
    ctx: Partial<RouteContext> = {}) {
    const route = routes.find((item) => item.method === method && item.path === path);
    if (!route) throw new Error(`no route ${method} ${path}`);
    return route.handle({ caller: 'anthropic', runnerId: RUNNER, params, body, ...ctx });
  }
  /** A claimed slot of this runner and its session row, both owned by the calling test. */
  async function session(stepRunId: string, overrides: Partial<Row> = {}): Promise<Row> {
    const row = { ...ROW, step_run_id: stepRunId, claim_id: `cl_${stepRunId}`, session_id: `sesn_${stepRunId}`, ...overrides };
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,claim_id,claim_generation)
      VALUES ($1,$2,$3,$4,'p','a',$5,$6)`, [`slot_${stepRunId}`, stepRunId, GROUP, RUNNER, row.claim_id, row.generation]);
    await put(row);
    return row;
  }
  const put = (row: Partial<Row> & { step_run_id: string }) =>
    call('PUT', '/internal/anthropic/sessions/{step_run_id}', { step_run_id: row.step_run_id }, row);
  const stored = async (stepRunId: string) =>
    (await pool.query('SELECT * FROM anthropic_sessions WHERE step_run_id = $1', [stepRunId])).rows[0] as Record<string, unknown>;
  const list = async (which: 'stale' | 'expired', ms: number, prefix: string) =>
    ((await call('GET', `/internal/anthropic/sessions/${which}`, {}, undefined,
      { query: { [which === 'stale' ? 'owner_older_than_ms' : 'older_than_ms']: String(ms) } }))
      .body as { sessions: Row[] }).sessions.filter(({ step_run_id }) => step_run_id.startsWith(prefix));
  const claimOwner = (stepRunId: string, body: Record<string, unknown>) =>
    call('POST', '/internal/anthropic/sessions/{step_run_id}/claim-owner', { step_run_id: stepRunId },
      { claim_id: `cl_${stepRunId}`, ...body });
  const supersede = (stepRunId: string, body: Record<string, unknown>) =>
    call('POST', '/internal/anthropic/sessions/{step_run_id}/supersede', { step_run_id: stepRunId }, body);
  const step = (body: Record<string, unknown> = {}) => call('POST', '/internal/anthropic/step', {},
    { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture', ...body });

  it('projects a read-only decision grant into a tool-free session environment', async () => {
    claims.reach = 'read';
    claims.model_profile = 'deep';
    claims.model_id = 'claude-sonnet-5-5';
    try {
      const view = (await step()).body;
      expect(view).toMatchObject({
        step: { profile: 'deep', has_mcp: false, credentials: [],
          limits: { max_cost_usd: 1.5, max_tokens: 5000, timeout_s: 300 } },
        environment: { sandbox: 'cloud', network: { unrestricted: false, hosts: [] } },
        vault_ids: [], mcp_vault_servers: [], vault_env_credentials: [],
      });
      claims.model_id = 'a-different-model';
      await expect(step()).rejects.toMatchObject({ status: 403 });
    } finally {
      claims.reach = undefined;
      claims.model_profile = null;
      claims.model_id = null;
    }
  });

  it('records verification for the exact profile used by a successful session', async () => {
    const view = (await step()).body as View & { profile_verification: string };
    const body = { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture',
      profile: view.step.profile, verification: view.profile_verification };
    const mark = () => call('POST', '/internal/anthropic/model/verified', {}, body);
    await expect(mark()).resolves.toMatchObject({ status: 204 });
    const pool = db.pool('api');
    expect((await pool.query("SELECT verified_at FROM profiles WHERE name = 'standard'")).rows)
      .toEqual([{ verified_at: expect.any(Date) }]);
    await pool.query("UPDATE providers SET updated_at = clock_timestamp() + interval '1 second' WHERE id = 'prov'");
    try { await expect(mark()).rejects.toMatchObject({ status: 409 }); }
    finally { await pool.query("UPDATE providers SET updated_at = clock_timestamp() WHERE id = 'prov'"); }
  });

  it('step_view_includes_mapping_after_sync', async () => {
    now = 500_000;
    const before = (await step()).body as View;
    expect(before).toMatchObject({
      step: {
        profile: 'standard', provider: 'anthropic-api', model: 'claude-sonnet-5-5', effort: 'medium',
        credentials: [], instructions: 'You triage incidents.',
        limits: { max_cost_usd: 1.5, max_tokens: 5000, timeout_s: 300 }, max_output_tokens: 5000,
      },
      agent: {
        agent_id: 'a', version_id: versionId, name: 'triage', config_hash: null,
        config: { instructions: 'You triage incidents.', default_profile: { name: 'standard', model: 'claude-sonnet-5-5',
          effort: 'medium' }, hosts: [{ host: 'api.github.com', label: 'read' }] },
      },
      environment: { id: 'env', version_id: 'envv', sandbox: 'cloud', config_hash: null, config: { size: 'small' } },
      provider: { id: 'prov', type: 'anthropic-api', credential_id: 'key' },
      mapping: {},
      policy: { web_tools: true, cloud_unrestricted_network: false },
    });

    // The coordinator records what it synced; the next view carries it.
    await call('PUT', '/internal/anthropic/agents/{agent_version_id}', { agent_version_id: versionId },
      { provider_id: 'prov', ma_agent_id: 'agent_ma', ma_version: 3, config_hash: 'agent-hash' });
    const hash = anthropicEnvironmentHash(anthropicEnvironmentParams({ sandbox: 'cloud', image: null, setup: null,
      unrestricted: false, hosts: [{ host: 'api.github.com' }] })!);
    await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'envv' },
      { provider_id: 'prov', ma_environment_id: 'env_ma', config_hash: hash });
    // Another agent's host set on the same environment version is a separate environment.
    await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'envv' },
      { provider_id: 'prov', ma_environment_id: 'env_other', config_hash: 'other-hosts' });
    const after = (await step({ profile: 'deep' })).body as View;
    expect(after.step).toMatchObject({ profile: 'deep', effort: 'high' });
    expect(after.agent.config_hash).toBe('agent-hash');
    expect(after.environment.config_hash).toBe(hash);
    expect(after.mapping).toEqual({ ma_agent_id: 'agent_ma', ma_version: 3, ma_environment_id: 'env_ma' });

    // A new agent version, not yet synced, maps to the agent's Managed Agents agent with no hash of its own.
    const next = await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user',
      config: { profiles: ['p1'], credentials: [], environment_id: 'env', environment_version_id: 'envv',
        instructions: 'Changed.', egress: [{ host: 'api.github.com', label: 'read' }],
        limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } },
      ceiling: { profiles: ['standard'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } });
    claims.agent_version = next.id;
    await db.admin().query('UPDATE slots SET agent_version_id = $1', [next.id]);
    try {
      const unsynced = (await step()).body as View;
      expect(unsynced.agent).toMatchObject({ version_id: next.id, config_hash: null, config: { instructions: 'Changed.' } });
      expect(unsynced.mapping).toEqual({ ma_agent_id: 'agent_ma', ma_version: 3, ma_environment_id: 'env_ma' });
    } finally {
      claims.agent_version = versionId;
      await db.admin().query('UPDATE slots SET agent_version_id = $1', [versionId]);
    }

    // The provider key must be a model-delivery credential naming this group.
    await db.admin().query(`UPDATE credentials SET delivery = '["proxy"]' WHERE id = 'key'`);
    try {
      await expect(step()).rejects.toMatchObject({ status: 403, code: 'anthropic.provider_credential_unavailable' });
    } finally {
      await db.admin().query(`UPDATE credentials SET delivery = '["model"]' WHERE id = 'key'`);
    }

    // The grant pins the profile; a mismatched claim, runner or step is refused.
    claims.model_profile = 'deep';
    try {
      expect(((await step()).body as View).step.profile).toBe('deep');
      await expect(step({ profile: 'standard' })).rejects.toMatchObject({ status: 403 });
    } finally {
      claims.model_profile = null;
    }
    await expect(step({ claim_id: 'cl_other' })).rejects.toMatchObject({ status: 403 });
    await expect(call('POST', '/internal/anthropic/step', {}, { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture' },
      { runnerId: 'rn_native' })).rejects.toMatchObject({ status: 403 });
    await expect(call('POST', '/internal/anthropic/step', {}, { step_run_id: 'sr_1', claim_id: 'cl_1' }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('keeps a reused queue blocked until its exact key binding is persisted', async () => {
    const admin = db.admin();
    await admin.query(`
      INSERT INTO environments(id,org_id,name) VALUES ('reused','org','Reused');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status)
        VALUES ('hosted_key','org','Hosted key','api-key','["${GROUP}"]','{"projects":["p"]}','active');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES
        ('reused_v1','reused',1,'{"sandbox":"self_hosted","size":"small"}'),
        ('reused_v2','reused',2,'{"sandbox":"self_hosted","size":"medium","environment_key_credential_id":"hosted_key"}');
    `);
    const hash = anthropicEnvironmentHash({ type: 'self_hosted' });
    await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'reused_v1' },
      { provider_id: 'prov', ma_environment_id: 'env_reuse', config_hash: hash, requires_environment_key: true });
    const version = await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user',
      config: { profiles: ['p1'], credentials: [], environment_id: 'reused', environment_version_id: 'reused_v2',
        limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } },
      ceiling: { profiles: ['standard'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } });
    claims.agent_version = version.id;
    try {
      const discovered = () => call('GET', '/internal/anthropic/environments/self-hosted', {}, undefined, { caller: 'anthropic-sandbox' });
      expect((await step()).body).toMatchObject({ environment: { id: 'reused', version_id: 'reused_v2' },
        mapping: { previous_self_hosted_environment_id: 'env_reuse', environment_key_bound: false } });
      expect((await discovered()).body).toEqual({ environments: [] });
      await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'reused_v2' },
        { provider_id: 'prov', ma_environment_id: 'env_reuse', config_hash: hash });
      expect((await step()).body).toMatchObject({ mapping: { ma_environment_id: 'env_reuse', environment_key_bound: false } });
      await admin.query(`
        INSERT INTO environment_versions(id,environment_id,version,config)
        VALUES ('reused_v3','reused',3,'{"sandbox":"self_hosted","size":"medium","environment_key_credential_id":"hosted_key",
          "environment_key_ma_environment_id":"env_reuse"}')
      `);
      expect((await step()).body).toMatchObject({ mapping: { ma_environment_id: 'env_reuse', environment_key_bound: true } });
      expect((await discovered()).body).toEqual({ environments: [{
        environment_id: 'reused', ma_environment_id: 'env_reuse', provider_id: 'prov',
      }] });
      await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'reused_v2' },
        { provider_id: 'prov', ma_environment_id: 'env_replacement', config_hash: hash, requires_environment_key: true,
          replaces_ma_environment_id: 'env_reuse' });
      const prior = await admin.query("SELECT ma_environment_id FROM anthropic_environments WHERE environment_version_id = 'reused_v1'");
      expect(prior.rows).toEqual([{ ma_environment_id: 'env_replacement' }]);
      expect((await step()).body).toMatchObject({ mapping: { ma_environment_id: 'env_replacement', environment_key_bound: false } });
    } finally {
      claims.agent_version = versionId;
      await admin.query("UPDATE agents SET current_version_id = $1 WHERE id = 'a'", [versionId]);
    }
  });

  /** An agent version of agent `a` pinned to `environmentVersionId`, used by the step view for the test's body. */
  async function pinnedTo(environmentId: string, environmentVersionId: string, body: () => Promise<void>) {
    const version = await saveAgentVersion(pool, { agentId: 'a', projectId: 'p', actorId: 'user',
      config: { profiles: ['p1'], credentials: [], environment_id: environmentId, environment_version_id: environmentVersionId,
        limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } },
      ceiling: { profiles: ['standard'], credentials: [], tools: [], hosts: [], max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } });
    claims.agent_version = version.id;
    try {
      await body();
    } finally {
      claims.agent_version = versionId;
      await db.admin().query("UPDATE agents SET current_version_id = $1 WHERE id = 'a'", [versionId]);
    }
  }
  const selfHostedHash = anthropicEnvironmentHash({ type: 'self_hosted' });
  const record = (environmentVersionId: string, body: Record<string, unknown>) =>
    call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: environmentVersionId },
      { provider_id: 'prov', config_hash: selfHostedHash, ...body });
  const claimCreation = (environmentVersionId: string, expected: string | null) =>
    call('POST', '/internal/anthropic/environments/{environment_version_id}/claim',
      { environment_version_id: environmentVersionId }, { provider_id: 'prov', expected_ma_environment_id: expected });
  const pending = async (environmentId: string) =>
    ((await call('GET', '/internal/anthropic/environments/pending', {})).body as { environments: { environment_id: string }[] })
      .environments.filter((row) => row.environment_id === environmentId);

  it('keeps a decision cloud mapping out of self-hosted queue discovery', async () => {
    await db.admin().query(`INSERT INTO environments(id,org_id,name) VALUES ('decision_hosted','org','Decision hosted');
      INSERT INTO environment_versions(id,environment_id,version,config)
      VALUES ('decision_hosted_v1','decision_hosted',1,'{"sandbox":"self_hosted"}')`);
    await pinnedTo('decision_hosted', 'decision_hosted_v1', async () => {
      claims.reach = 'read';
      claims.model_id = 'claude-sonnet-5-5';
      try {
        const decision = (await step()).body as { environment: { version_id: string; sandbox: string } };
        expect(decision.environment).toMatchObject({ version_id: 'envv', sandbox: 'cloud' });
        const hash = anthropicEnvironmentHash({
          type: 'cloud', networking: { type: 'limited', allowed_hosts: [], allow_mcp_servers: false, allow_package_managers: false },
        });
        await record(decision.environment.version_id, { ma_environment_id: 'env_decision', config_hash: hash });
        expect((await claimCreation('decision_hosted_v1', null)).body).toHaveProperty('claim_id');
      } finally {
        claims.reach = undefined;
        claims.model_id = null;
        await db.admin().query("DELETE FROM anthropic_environments WHERE ma_environment_id = 'env_decision'");
      }
    });
  });

  it('proactive_sync_creates_queue_once_across_replicas', async () => {
    now = 2_000_000;
    await db.admin().query(`
      INSERT INTO environments(id,org_id,name) VALUES ('fresh','org','Fresh');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('fresh_v1','fresh',1,'{"sandbox":"self_hosted"}');
    `);
    await pinnedTo('fresh', 'fresh_v1', async () => {
      // An active agent of this runner's group runs in it on a Claude API provider, and it has no queue yet.
      expect(await pending('fresh')).toEqual([{ environment_id: 'fresh', environment_version_id: 'fresh_v1',
        provider_id: 'prov', ma_environment_id: null }]);
      // Two replicas race to create it: exactly one wins the claim.
      const raced = await Promise.allSettled([claimCreation('fresh_v1', null), claimCreation('fresh_v1', null)]);
      expect(raced.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
      expect(raced.find((result) => result.status === 'rejected')).toMatchObject({
        reason: { status: 409, code: 'anthropic.environment_claimed' } });
      await record('fresh_v1', { ma_environment_id: 'env_fresh', requires_environment_key: true });
      // A replica that listed the environment before the queue was recorded can't create another one.
      await expect(claimCreation('fresh_v1', null)).rejects.toMatchObject({ status: 409 });
      // The queue waits for its key: it stays listed so an archived queue can be replaced, once.
      expect(await pending('fresh')).toEqual([{ environment_id: 'fresh', environment_version_id: 'fresh_v1',
        provider_id: 'prov', ma_environment_id: 'env_fresh' }]);
      const replacing = ((await claimCreation('fresh_v1', 'env_fresh')).body as { claim_id: string }).claim_id;
      await expect(claimCreation('fresh_v1', 'env_fresh')).rejects.toMatchObject({ status: 409 });
      // A failed creation gives its claim back (only its own): another attempt needn't wait for it to go stale.
      const release = (claimId: string) => call('DELETE', '/internal/anthropic/environments/{environment_version_id}/claim',
        { environment_version_id: 'fresh_v1' }, undefined, { query: { provider_id: 'prov', claim_id: claimId } });
      await release('claim_someone_else');
      await expect(claimCreation('fresh_v1', 'env_fresh')).rejects.toMatchObject({ status: 409 });
      expect((await release(replacing)).status).toBe(204);
      expect((await claimCreation('fresh_v1', 'env_fresh')).body).toEqual({ claim_id: expect.any(String) });
      await expect(claimCreation('fresh_v1', 'env_fresh')).rejects.toMatchObject({ status: 409 });
      // A replica that died holding the claim stops blocking the queue once its claim is stale.
      now += 10 * 60_000;
      expect((await claimCreation('fresh_v1', 'env_fresh')).body).toEqual({ claim_id: expect.any(String) });
      // Only the coordinator, for an environment of its organization and a Claude API provider.
      await expect(call('POST', '/internal/anthropic/environments/{environment_version_id}/claim',
        { environment_version_id: 'envv' }, { provider_id: 'prov', expected_ma_environment_id: 'bad id' }))
        .rejects.toMatchObject({ status: 400 });
    });
    // No active agent runs in it any more: nothing is pending.
    expect(await pending('fresh')).toEqual([]);
  });

  it('legacy_unbound_queue_key_is_refused', async () => {
    await db.admin().query(`
      INSERT INTO environments(id,org_id,name) VALUES ('legacy','org','Legacy');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status)
        VALUES ('legacy_key','org','Legacy key','api-key','["${GROUP}"]','{"projects":"all"}','active');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES
        ('legacy_v1','legacy',1,'{"sandbox":"self_hosted","environment_key_credential_id":"legacy_key"}');
      INSERT INTO anthropic_environments VALUES ('legacy_v1','prov','${selfHostedHash}','env_legacy',1);
    `);
    await pinnedTo('legacy', 'legacy_v1', async () => {
      // A key credential that names no queue (and a queue recorded without a key requirement) binds nothing.
      expect((await step()).body).toMatchObject({ mapping: { ma_environment_id: 'env_legacy', environment_key_bound: false } });
      expect(((await step()).body as View).mapping).not.toHaveProperty('environment_key_problem');
      const discovered = await call('GET', '/internal/anthropic/environments/self-hosted', {}, undefined,
        { caller: 'anthropic-sandbox' });
      expect((discovered.body as { environments: { environment_id: string }[] }).environments
        .filter((row) => row.environment_id === 'legacy')).toEqual([]);
      expect(await pending('legacy')).toEqual([{ environment_id: 'legacy', environment_version_id: 'legacy_v1',
        provider_id: 'prov', ma_environment_id: 'env_legacy' }]);
    });
  });

  it('bound_key_with_bad_sharing_names_the_sharing_problem', async () => {
    const admin = db.admin();
    await admin.query(`
      INSERT INTO environments(id,org_id,name) VALUES ('shared','org','Shared');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status)
        VALUES ('shared_key','org','Shared key','api-key','["rg_other"]','{"projects":"all"}','active');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES
        ('shared_v1','shared',1,'{"sandbox":"self_hosted","environment_key_credential_id":"shared_key",
          "environment_key_ma_environment_id":"env_shared"}');
      INSERT INTO anthropic_environments VALUES ('shared_v1','prov','${selfHostedHash}','env_shared',1);
    `);
    const mapping = async () => ((await step()).body as View).mapping;
    await pinnedTo('shared', 'shared_v1', async () => {
      expect(await mapping()).toMatchObject({ ma_environment_id: 'env_shared', environment_key_bound: false,
        environment_key_problem: 'group' });
      await admin.query(`UPDATE credentials SET groups = '"all"' WHERE id = 'shared_key'`);
      expect(await mapping()).toMatchObject({ environment_key_bound: false, environment_key_problem: 'group' });
      await admin.query(`UPDATE credentials SET groups = '["${GROUP}"]', status = 'revoked' WHERE id = 'shared_key'`);
      expect(await mapping()).toMatchObject({ environment_key_bound: false, environment_key_problem: 'inactive' });
      // An environment key is shared with no project: the named group and the exact queue gate it.
      await admin.query(`UPDATE credentials SET status = 'active', sharing = '{"projects":"none"}' WHERE id = 'shared_key'`);
      const bound = await mapping();
      expect(bound).toMatchObject({ environment_key_bound: true });
      expect(bound).not.toHaveProperty('environment_key_problem');
    });
  });

  it('a_step_that_narrows_its_network_narrows_its_cloud_sandbox', async () => {
    const admin = db.admin();
    const network = async () => ((await step()).body as { environment: { network: unknown; config_hash: string | null };
      mapping: { ma_environment_id?: string } });
    await admin.query('UPDATE policy SET anthropic_cloud_unrestricted_network = true');
    try {
      // Not narrowed: the agent's hosts, and the org policy's unrestricted network.
      expect((await network()).environment.network).toEqual({ unrestricted: true,
        hosts: [{ host: 'api.github.com', label: 'read' }] });
      // Narrowed by the step's grant: only those of the agent's hosts, and limited whatever the policy says.
      claims.network = ['API.GITHUB.COM'];
      expect((await network()).environment.network).toEqual({ unrestricted: false,
        hosts: [{ host: 'api.github.com', label: 'read' }] });
      claims.network = ['example.org'];
      expect((await network()).environment.network).toEqual({ unrestricted: false, hosts: [] });
      // The recorded environment is looked up under the narrowed config: its own Managed Agents environment.
      const narrowed = anthropicEnvironmentHash(anthropicEnvironmentParams({ sandbox: 'cloud', image: null, setup: null,
        unrestricted: false, hosts: [] })!);
      expect((await network()).mapping.ma_environment_id).toBeUndefined();
      await call('PUT', '/internal/anthropic/environments/{environment_version_id}', { environment_version_id: 'envv' },
        { provider_id: 'prov', ma_environment_id: 'env_narrowed', config_hash: narrowed });
      expect(await network()).toMatchObject({ environment: { config_hash: narrowed },
        mapping: { ma_environment_id: 'env_narrowed' } });
    } finally {
      claims.network = null;
      await admin.query('UPDATE policy SET anthropic_cloud_unrestricted_network = false');
    }
  });

  it('claude_api_key_is_shared_with_no_project_and_never_an_agent_credential', async () => {
    const admin = db.admin();
    // The key is shared with no project: the provider and profile sharing admit the project, the view is served.
    expect((await step()).body).toMatchObject({ provider: { id: 'prov', credential_id: 'key' } });
    // Its profiles stay available to agents without it, and it never joins the ceiling.
    const anthropicAgent = { profiles: ['p1'], credentials: [], environment_id: 'env', environment_version_id: 'envv',
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } };
    const ceiling = await loadCeiling(pool, anthropicAgent, 'p', 'org');
    expect(ceiling.profiles).toEqual(['standard']);
    expect(ceiling.credentials).toEqual([]);
    const proxied = { ...anthropicAgent, credentials: [{ credential_id: 'key', delivery: 'proxy' as const }],
      egress: [{ host: 'api.anthropic.com', label: 'read' as const }] };
    try {
      // Shared with a project anyway (written around validation): the step view refuses to run with it.
      await admin.query(`UPDATE credentials SET sharing = '{"projects":["p"]}', delivery = '["model","proxy"]' WHERE id = 'key'`);
      await expect(step()).rejects.toMatchObject({ status: 403, code: 'anthropic.provider_credential_unavailable' });
      // (a) An agent author can't attach it as a proxy credential, however it is shared.
      await expect(loadCeiling(pool, proxied, 'p', 'org')).rejects.toMatchObject({ code: 'agent.credential_unavailable' });
      // (b) An agent version that names it anyway (written around validation) never gets it as a proxy or MCP
      // credential, shared with the project and in the group as it is.
      const named = { ...proxied, credentials: [{ credential_id: 'key', delivery: 'proxy' as const },
        { credential_id: 'key', delivery: 'mcp' as const }] };
      await admin.query(`UPDATE credentials SET delivery = '["model","proxy","mcp"]' WHERE id = 'key'`);
      for (const delivery of ['proxy', 'mcp'] as const) {
        expect(await credentialLabels(pool, 'org', claims, named, delivery)).toEqual({});
      }
      // Not the provider's key any more: the same credential would be allowed (the exclusion is what refuses it).
      await admin.query("UPDATE providers SET type = 'anthropic' WHERE id = 'prov'");
      try {
        expect(await credentialLabels(pool, 'org', claims, named, 'proxy')).toEqual({ key: 'read' });
      } finally {
        await admin.query("UPDATE providers SET type = 'anthropic-api' WHERE id = 'prov'");
      }
    } finally {
      claims.agent_version = versionId;
      await admin.query(`UPDATE credentials SET sharing = '{"projects":"none"}', delivery = '["model"]' WHERE id = 'key'`);
      await admin.query("UPDATE agents SET current_version_id = $1 WHERE id = 'a'", [versionId]);
    }
  });

  it('aws_keys_need_a_self_hosted_sandbox', async () => {
    const admin = db.admin();
    await admin.query(`
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status,delivery,label,config)
        VALUES ('aws','org','AWS','aws-keys','["${GROUP}"]','{"projects":"all"}','active','["proxy"]','read',
          '{"regions":["us-east-1"],"services":["logs"]}');
      INSERT INTO environments(id,org_id,name) VALUES ('hosted','org','Hosted');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES ('hosted_v1','hosted',1,'{"sandbox":"self_hosted"}');
    `);
    const config = { profiles: ['p1'], credentials: [{ credential_id: 'aws', delivery: 'proxy' as const }],
      environment_id: 'env', environment_version_id: 'envv', egress: [{ host: 'logs.us-east-1.amazonaws.com', label: 'read' as const }],
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } };
    try {
      // Saving is refused in the cloud sandbox, and fine in a self-hosted one.
      await expect(checkAwsSandbox(pool, 'org', GROUP, config))
        .rejects.toMatchObject({ status: 422, code: 'agent.aws_keys_unsupported_cloud' });
      await expect(checkAwsSandbox(pool, 'org', GROUP, { ...config, environment_version_id: 'hosted_v1' })).resolves.toBeUndefined();
      await expect(checkAwsSandbox(pool, 'org', GROUP, { ...config, credentials: [] })).resolves.toBeUndefined();
      // A version saved around the check is still named to the coordinator, which fails the step.
      await admin.query(`INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by) VALUES
        ('aws_cloud','a',901,$1,'{}','user')`, [JSON.stringify(config)]);
      claims.agent_version = 'aws_cloud';
      expect((await step()).body).toMatchObject({ unsigned_aws_credentials: ['aws'] });
    } finally {
      claims.agent_version = versionId;
      await admin.query("UPDATE agents SET current_version_id = $1 WHERE id = 'a'", [versionId]);
    }
  });

  it('environment_key_is_never_an_agent_credential', async () => {
    const admin = db.admin();
    await admin.query(`
      INSERT INTO environments(id,org_id,name) VALUES ('keyed','org','Keyed');
      INSERT INTO credentials(id,org_id,name,type,groups,sharing,status,delivery,label,config)
        VALUES ('keyed_key','org','Keyed environment key','api-key','["${GROUP}"]','{"projects":"none"}','active','["proxy"]',
          'read','{"hosts":["api.anthropic.com"],"header_name":"x-api-key","header_format":"{}"}');
      INSERT INTO environment_versions(id,environment_id,version,config) VALUES
        ('keyed_v1','keyed',1,'{"sandbox":"self_hosted","environment_key_credential_id":"keyed_key",
          "environment_key_ma_environment_id":"env_keyed"}');
    `);
    const proxied = { profiles: ['p1'], credentials: [{ credential_id: 'keyed_key', delivery: 'proxy' as const }],
      environment_id: 'keyed', environment_version_id: 'keyed_v1', egress: [{ host: 'api.anthropic.com', label: 'read' as const }],
      limits: { max_cost_usd: 2, max_tokens: 10_000, timeout_s: 600 } };
    try {
      // (a) An agent author can't attach it (the agent routes' check): it is shared with no project, and even
      // shared widely it stays an environment key.
      await expect(loadCeiling(pool, proxied, 'p', 'org')).rejects.toMatchObject({ code: 'agent.credential_unavailable' });
      await admin.query(`UPDATE credentials SET sharing = '{"projects":"all"}' WHERE id = 'keyed_key'`);
      await expect(loadCeiling(pool, proxied, 'p', 'org')).rejects.toMatchObject({ code: 'agent.credential_unavailable' });
      // (b) An agent version that names it anyway (written around validation) never gets it as a proxy credential.
      await admin.query(`INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
        VALUES ('keyed_av','a',900,$1,'{}','user')`, [JSON.stringify(proxied)]);
      claims.agent_version = 'keyed_av';
      const view = (await step()).body as { step: { credentials: { credential_id: string }[] } };
      expect(view.step.credentials.map(({ credential_id }) => credential_id)).not.toContain('keyed_key');
    } finally {
      claims.agent_version = versionId;
      await admin.query("UPDATE agents SET current_version_id = $1 WHERE id = 'a'", [versionId]);
    }
  });

  it('session_upsert_and_lookup_by_session', async () => {
    now = 1_000_000;
    await session('up_1', { reservation_id: 'res_up_1' });
    const lookup = (sessionId: string, ctx: Partial<RouteContext> = {}) =>
      call('GET', '/internal/anthropic/sessions/by-session/{session_id}', { session_id: sessionId }, undefined, ctx);
    expect((await lookup('sesn_up_1')).body).toEqual({ step_run_id: 'up_1', owner: '10.0.0.1:8095', status: 'running' });
    // The sandbox worker looks sessions up too.
    expect((await lookup('sesn_up_1', { caller: 'anthropic-sandbox', runnerId: undefined })).body)
      .toMatchObject({ step_run_id: 'up_1' });
    expect((await lookup('sesn_missing')).status).toBe(404);

    // Updates keep the session, its creation time and its reservation; the owner's writes keep it fresh.
    now += 5_000;
    await put({ ...ROW, step_run_id: 'up_1', claim_id: 'cl_up_1', session_id: 'sesn_up_1', status: 'ended',
      last_event_id: 'sevt_9', list_cost_cents: 42, sandbox_id: 'rb-1', reservation_id: null, created_at_ms: 99, ended_at_ms: 5_000 });
    expect(await stored('up_1')).toMatchObject({ status: 'ended', last_event_id: 'sevt_9', list_cost_cents: '42',
      reservation_id: 'res_up_1', created_at_ms: '1000', ended_at_ms: '5000', group_id: GROUP, runner_id: RUNNER,
      owner_seen_at_ms: String(now) });
    expect((await lookup('sesn_up_1')).body)
      .toEqual({ step_run_id: 'up_1', owner: '10.0.0.1:8095', status: 'ended', sandbox_id: 'rb-1' });

    // A row can't move to another session or claim, and only a claim of this runner can start one.
    await session('up_2');
    await expect(put({ ...ROW, step_run_id: 'up_2', claim_id: 'cl_up_2', session_id: 'sesn_other' }))
      .rejects.toMatchObject({ status: 409 });
    await expect(put({ ...ROW, step_run_id: 'up_2', claim_id: 'cl_other', session_id: 'sesn_up_2' }))
      .rejects.toMatchObject({ status: 403 });
    await expect(put({ ...ROW, step_run_id: 'up_none', session_id: 'sesn_none' })).rejects.toMatchObject({ status: 403 });
    await expect(put({ ...ROW, step_run_id: 'up_2', claim_id: 'cl_up_2', session_id: 'sesn_up_2', status: 'paused' }))
      .rejects.toMatchObject({ status: 400 });
    await expect(put({ ...ROW, step_run_id: 'up_2', claim_id: 'cl_up_2', session_id: 'sesn_up_2', generation: 0 }))
      .rejects.toMatchObject({ status: 400 });
  });

  it('session_rows_refuse_reopening_and_a_new_reservation', async () => {
    now = 2_000_000;
    const base = await session('guard_1', { reservation_id: 'res_guard' });
    // The hold is fixed once set; leaving it out keeps it.
    await expect(put({ ...base, reservation_id: 'res_other' })).rejects.toMatchObject({ status: 409, code: 'anthropic.reservation_conflict' });
    await put({ ...base, reservation_id: null, last_event_id: 'sevt_1' });
    expect(await stored('guard_1')).toMatchObject({ reservation_id: 'res_guard', last_event_id: 'sevt_1' });
    // A finished session stays finished; repeating its final write is fine.
    const ended = { ...base, status: 'ended', ended_at_ms: now };
    await put(ended);
    await put(ended);
    for (const status of ['running', 'starting', 'orphaned']) {
      await expect(put({ ...ended, status })).rejects.toMatchObject({ status: 409, code: 'anthropic.session_ended' });
    }
    const orphan = await session('guard_2', { status: 'orphaned', ended_at_ms: now });
    await expect(put({ ...orphan, status: 'running', ended_at_ms: null })).rejects.toMatchObject({ status: 409 });
    expect(await stored('guard_2')).toMatchObject({ status: 'orphaned' });
  });

  it('claim_owner_takeover_is_atomic', async () => {
    now = 3_000_000;
    const row = await session('own_1', { owner: 'replica-a:8095' });
    const take = (owner: string) => claimOwner('own_1', { owner, expected_owner: 'replica-a:8095', stale_after_ms: 30_000 });
    // A live owner keeps its session.
    await expect(take('replica-b:8095')).rejects.toMatchObject({ status: 409, code: 'anthropic.owner_conflict' });
    now += 31_000;
    // Two replicas saw the stale row and race: exactly one takes it over.
    const results = await Promise.allSettled([take('replica-b:8095'), take('replica-c:8095')]);
    const won = results.filter((result) => result.status === 'fulfilled');
    expect(won).toHaveLength(1);
    expect(results.find((result) => result.status === 'rejected')).toMatchObject({ reason: { status: 409 } });
    const winner = ((won[0] as PromiseFulfilledResult<{ body?: unknown }>).value.body as Row).owner;
    const loser = winner === 'replica-b:8095' ? 'replica-c:8095' : 'replica-b:8095';
    expect(await stored('own_1')).toMatchObject({ owner: winner, owner_seen_at_ms: String(now) });
    expect((won[0] as PromiseFulfilledResult<{ body?: unknown }>).value.body).toMatchObject({ step_run_id: 'own_1', generation: 1 });
    // The loser's and the old owner's later writes are refused; the winner's go through.
    await expect(put({ ...row, owner: loser, last_event_id: 'sevt_loser' }))
      .rejects.toMatchObject({ status: 409, code: 'anthropic.not_owner' });
    await expect(put({ ...row, owner: 'replica-a:8095', last_event_id: 'sevt_old' }))
      .rejects.toMatchObject({ status: 409, code: 'anthropic.not_owner' });
    await put({ ...row, owner: winner, last_event_id: 'sevt_winner' });
    expect(await stored('own_1')).toMatchObject({ owner: winner, last_event_id: 'sevt_winner' });
    // Finished sessions and bad requests are not taken over.
    await put({ ...row, owner: winner, status: 'ended', ended_at_ms: now });
    now += 60_000;
    await expect(claimOwner('own_1', { owner: 'replica-d:8095', expected_owner: winner, stale_after_ms: 30_000 }))
      .rejects.toMatchObject({ status: 409 });
    await expect(claimOwner('own_1', { owner: 'replica-d:8095', expected_owner: winner, stale_after_ms: -1 }))
      .rejects.toMatchObject({ status: 400 });
    await expect(claimOwner('own_missing', { owner: 'replica-d:8095', expected_owner: winner, stale_after_ms: 30_000 }))
      .rejects.toMatchObject({ status: 404 });
  });

  it('claim_owner_names_the_claims_live_slot', async () => {
    now = 3_200_000;
    await session('slt_1', { owner: 'replica-a:8095' });
    now += 31_000;
    const taken = await claimOwner('slt_1', { owner: 'replica-b:8095', expected_owner: 'replica-a:8095', stale_after_ms: 30_000 });
    // The new owner heartbeats and releases the slot the old owner was admitted with.
    expect(taken.body).toMatchObject({ step_run_id: 'slt_1', owner: 'replica-b:8095', slot_id: 'slot_slt_1' });
    await db.admin().query("UPDATE slots SET released_at = now() WHERE id = 'slot_slt_1'");
    const again = await claimOwner('slt_1', { owner: 'replica-b:8095', expected_owner: 'replica-b:8095', stale_after_ms: 30_000 });
    expect(again.body).toMatchObject({ slot_id: null });
  });

  it('claim_owner_refuses_a_short_staleness_window', async () => {
    now = 3_500_000;
    await session('floor_1', { owner: 'replica-a:8095' });
    now += 5_000;
    // A misconfigured replica can't call a live owner stale after a few seconds.
    for (const ms of [0, 1, 5_000, 29_999]) {
      await expect(claimOwner('floor_1', { owner: 'replica-b:8095', expected_owner: 'replica-a:8095', stale_after_ms: ms }))
        .rejects.toMatchObject({ status: 422, code: 'anthropic.stale_window_too_short' });
    }
    expect(await stored('floor_1')).toMatchObject({ owner: 'replica-a:8095' });
    now += 25_001;
    expect(await claimOwner('floor_1', { owner: 'replica-b:8095', expected_owner: 'replica-a:8095', stale_after_ms: 30_000 }))
      .toMatchObject({ body: { owner: 'replica-b:8095' } });
  });

  it('session_put_never_lowers_the_claim_generation', async () => {
    now = 3_700_000;
    const row = await session('gen_1', { generation: 2 });
    await put({ ...row, generation: 4, last_event_id: 'sevt_4' });
    // A write from before the renewal arrives late: refused, the newer generation stays.
    await expect(put({ ...row, generation: 3, last_event_id: 'sevt_3' }))
      .rejects.toMatchObject({ status: 409, code: 'anthropic.stale_generation' });
    expect(await stored('gen_1')).toMatchObject({ claim_generation: '4', last_event_id: 'sevt_4' });
    await put({ ...row, generation: 4, last_event_id: 'sevt_5' });
    expect(await stored('gen_1')).toMatchObject({ claim_generation: '4', last_event_id: 'sevt_5' });
  });

  it('stale_sessions_listed_for_reattach_with_their_claim_generation', async () => {
    now = 4_000_000;
    await session('stale_1', { owner: 'replica-a:8095', generation: 3, reservation_id: 'res_stale' });
    await session('stale_2', { status: 'ended', ended_at_ms: now });
    expect(await list('stale', 30_000, 'stale_')).toEqual([]);
    now += 31_000;
    // Ended sessions are never reattached; the row carries what a new owner needs to resume.
    expect(await list('stale', 30_000, 'stale_')).toEqual([expect.objectContaining({
      step_run_id: 'stale_1', claim_id: 'cl_stale_1', generation: 3, owner: 'replica-a:8095', reservation_id: 'res_stale' })]);
    // The owner's write carries a new claim generation after a renewal.
    await put({ ...ROW, step_run_id: 'stale_1', claim_id: 'cl_stale_1', session_id: 'sesn_stale_1', owner: 'replica-a:8095',
      generation: 4 });
    expect(await stored('stale_1')).toMatchObject({ claim_generation: '4' });
    await expect(list('stale', -1, 'stale_')).rejects.toMatchObject({ status: 400 });
  });

  it('expired_sessions_drop_out_once_deleted_at_anthropic', async () => {
    now = 5_000_000;
    await session('exp_1', { status: 'ended', ended_at_ms: 1_000 });
    await session('exp_2', { status: 'orphaned', ended_at_ms: 2_000 });
    await session('exp_live');
    const deleted = (stepRunId: string) =>
      call('POST', '/internal/anthropic/sessions/{step_run_id}/deleted', { step_run_id: stepRunId },
        { claim_id: `cl_${stepRunId}` });
    expect((await list('expired', 86_400, 'exp_')).map(({ step_run_id }) => step_run_id)).toEqual(['exp_1', 'exp_2']);
    // Each says whether our transcript copy exists, in the live table or in an archive.
    const copies = async () => Object.fromEntries((await list('expired', 86_400, 'exp_'))
      .map((row) => [row.step_run_id, (row as Row & { transcript_copy: boolean }).transcript_copy]));
    expect(await copies()).toEqual({ exp_1: false, exp_2: false });
    // A cursor pages past sessions that are kept.
    const after = async (cursor: string) => ((await call('GET', '/internal/anthropic/sessions/expired', {}, undefined,
      { query: { older_than_ms: '86400', after_session_id: cursor } })).body as { sessions: Row[] }).sessions
      .filter(({ step_run_id }) => step_run_id.startsWith('exp_')).map(({ step_run_id }) => step_run_id);
    expect(await after('sesn_exp_1')).toEqual(['exp_2']);
    expect(await after('sesn_exp_2')).toEqual([]);
    await expect(after('bad cursor')).rejects.toMatchObject({ status: 400 });
    await db.admin().query(`INSERT INTO transcripts(step_run_id,group_id,runner_id,project_id,agent_id,seq,entry)
      VALUES ('exp_1','${GROUP}','${RUNNER}','p','a',1,'{"role":"input","value":"x"}')`);
    await db.admin().query(`INSERT INTO runner_archive_days(day, archived_at) VALUES ('2026-01-02', now()) ON CONFLICT DO NOTHING;
      INSERT INTO runner_archive_steps(day,step_run_id,transcript_projects,tool_owners,byte_offset,byte_length,sha256)
      VALUES ('2026-01-02','exp_2','{}','[]',0,1,'00')`);
    // An archive entry without transcript rows is no copy.
    expect(await copies()).toEqual({ exp_1: true, exp_2: false });
    await db.admin().query("UPDATE runner_archive_steps SET transcript_projects = '{p}' WHERE step_run_id = 'exp_2'");
    expect(await copies()).toEqual({ exp_1: true, exp_2: true });
    expect(await deleted('exp_1')).toMatchObject({ status: 204 });
    expect(await deleted('exp_1')).toMatchObject({ status: 204 });
    expect(await stored('exp_1')).toMatchObject({ deleted_at_ms: String(now), status: 'ended' });
    expect((await list('expired', 86_400, 'exp_')).map(({ step_run_id }) => step_run_id)).toEqual(['exp_2']);
    // A running session is never marked; neither is another runner's.
    await expect(deleted('exp_live')).rejects.toMatchObject({ status: 409 });
    await expect(call('POST', '/internal/anthropic/sessions/{step_run_id}/deleted', { step_run_id: 'exp_2' },
      { claim_id: 'cl_exp_2' }, { runnerId: 'rn_native' })).rejects.toMatchObject({ status: 404 });
    // The claim names the row.
    await expect(call('POST', '/internal/anthropic/sessions/{step_run_id}/deleted', { step_run_id: 'exp_2' }, {}))
      .rejects.toMatchObject({ status: 400 });
  });

  it('a_reattached_session_settles_its_hold_through_its_row', async () => {
    now = 6_000_000;
    const admin = db.admin();
    await admin.query(`INSERT INTO ledger_buckets(id,level,key,period,period_start,cap_usd,reserved_usd)
        VALUES ('bp','project','p','day',current_date,100,3), ('ba','agent','a','day',current_date,100,3);
      INSERT INTO ledger_reservations(id,step_run_id,group_id,runner_id,bucket_ids,kind,amount_usd,capability_hash)
        VALUES ('res_live','set_1','${GROUP}','${RUNNER}','["bp","ba"]','model',1.5,'\\x01'),
               ('res_released','set_2','${GROUP}','${RUNNER}','["bp","ba"]','model',1.5,'\\x02'),
               ('res_other','set_other','${GROUP}','${RUNNER}','["bp","ba"]','model',1.5,'\\x03')`);
    const settle = (stepRunId: string, body: Record<string, unknown>, ctx: Partial<RouteContext> = {}) =>
      call('POST', '/internal/anthropic/sessions/{step_run_id}/settle', { step_run_id: stepRunId },
        { claim_id: `cl_${stepRunId}`, ...body }, ctx);
    await session('set_1', { reservation_id: 'res_live' });
    await settle('set_1', { actual_usd: 0.42, usage: { input_tokens: 10, output_tokens: 5, cached_tokens: 2, cache_write_tokens: 1 } });
    const reservation = async (reservationId: string) => (await admin.query(
      'SELECT status, actual_usd, usage_pending FROM ledger_reservations WHERE id = $1', [reservationId])).rows[0];
    expect(await reservation('res_live')).toEqual({ status: 'settled', actual_usd: '0.420000', usage_pending: false });
    expect((await admin.query("SELECT input_tokens, output_tokens, cost_usd FROM usage_events WHERE reservation_id = 'res_live'")).rows)
      .toEqual([{ input_tokens: '10', output_tokens: '5', cost_usd: '0.420000' }]);

    // The slot was released first, so the ledger charged the whole hold as pending: the real cost reconciles it.
    await session('set_2', { reservation_id: 'res_released' });
    const { settle: closeHold } = await import('../src/ledger/settle.ts');
    await closeHold(db.pool('scheduler'), { reservation_id: 'res_released', actual_usd: 1.5, usage: {}, usage_pending: true });
    await settle('set_2', { actual_usd: 0.3, usage: { input_tokens: 7, output_tokens: 3 } });
    expect(await reservation('res_released')).toEqual({ status: 'settled', actual_usd: '0.300000', usage_pending: false });

    // Only the session's own hold, on this runner.
    await session('set_3', { reservation_id: 'res_other' });
    await expect(settle('set_3', { actual_usd: 0, usage: {} })).rejects.toMatchObject({ status: 403 });
    await expect(settle('set_1', { actual_usd: 0, usage: {} }, { runnerId: 'rn_native' })).rejects.toMatchObject({ status: 404 });
    await expect(settle('set_1', { actual_usd: -1, usage: {} })).rejects.toMatchObject({ status: 400 });
  });

  it('a_step_claimed_again_keeps_one_row_per_claim_and_supersedes_the_older_live_one', async () => {
    now = 6_500_000;
    // The first claim's session is live; its owner may be gone. Its lease expired and the slot was released.
    const first = await session('rc_1', { owner: 'replica-a:8095', reservation_id: 'res_rc_1' });
    await db.admin().query("UPDATE slots SET released_at = now() WHERE id = 'slot_rc_1'");
    // The core gives the step to a new claim (the step run ID is reused).
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,claim_id,claim_generation,
      expires_at, created_at) VALUES ('slot_rc_1_b','rc_1','${GROUP}','${RUNNER}','p','a','cl_rc_1_b',1,
      now() + interval '5 minutes', now() + interval '1 second')`);
    // Before starting its own session the new claim takes the older live row over at once, owner alive or not.
    const taken = await supersede('rc_1', { claim_id: 'cl_rc_1_b', owner: 'replica-b:8095' });
    expect(taken.body).toEqual({ sessions: [expect.objectContaining({ step_run_id: 'rc_1', claim_id: 'cl_rc_1',
      session_id: 'sesn_rc_1', owner: 'replica-b:8095', reservation_id: 'res_rc_1', slot_id: null })] });
    // The old owner's next write is refused: it detaches.
    await expect(put({ ...first, last_event_id: 'sevt_old' })).rejects.toMatchObject({ status: 409, code: 'anthropic.not_owner' });
    // The new claim's row stands beside the old one.
    const second = { ...ROW, step_run_id: 'rc_1', claim_id: 'cl_rc_1_b', session_id: 'sesn_rc_1_b', owner: 'replica-b:8095',
      reservation_id: 'res_rc_1_b' };
    await put(second);
    // The new owner stops the old session and records it; the older row stays for retention.
    await put({ ...first, owner: 'replica-b:8095', status: 'orphaned', ended_at_ms: now });
    expect((await pool.query(
      'SELECT claim_id, session_id, status, owner FROM anthropic_sessions WHERE step_run_id = $1 ORDER BY claim_id', ['rc_1'])).rows)
      .toEqual([
        { claim_id: 'cl_rc_1', session_id: 'sesn_rc_1', status: 'orphaned', owner: 'replica-b:8095' },
        { claim_id: 'cl_rc_1_b', session_id: 'sesn_rc_1_b', status: 'running', owner: 'replica-b:8095' },
      ]);
    // Each claim's row is written, taken over, settled and marked deleted on its own.
    await put({ ...second, last_event_id: 'sevt_b1' });
    expect(await claimOwner('rc_1', { claim_id: 'cl_rc_1_b', owner: 'replica-b:8095', expected_owner: 'replica-b:8095',
      stale_after_ms: 30_000 })).toMatchObject({ body: { claim_id: 'cl_rc_1_b', session_id: 'sesn_rc_1_b', slot_id: 'slot_rc_1_b' } });
    await expect(claimOwner('rc_1', { claim_id: 'cl_rc_1', owner: 'replica-b:8095', expected_owner: 'replica-b:8095',
      stale_after_ms: 30_000 })).rejects.toMatchObject({ status: 409 });
    expect(await call('POST', '/internal/anthropic/sessions/{step_run_id}/deleted', { step_run_id: 'rc_1' },
      { claim_id: 'cl_rc_1' })).toMatchObject({ status: 204 });
    await expect(call('POST', '/internal/anthropic/sessions/{step_run_id}/deleted', { step_run_id: 'rc_1' },
      { claim_id: 'cl_rc_1_b' })).rejects.toMatchObject({ status: 409 });
    // Nothing more to supersede; a finished claim, an unknown claim or a bad request supersedes nothing.
    expect((await supersede('rc_1', { claim_id: 'cl_rc_1_b', owner: 'replica-b:8095' })).body).toEqual({ sessions: [] });
    await expect(supersede('rc_1', { claim_id: 'cl_rc_1', owner: 'replica-c:8095' })).rejects.toMatchObject({ status: 403 });
    await expect(supersede('rc_1', { claim_id: 'cl_unknown', owner: 'replica-c:8095' })).rejects.toMatchObject({ status: 403 });
    await expect(supersede('rc_1', { owner: 'replica-c:8095' })).rejects.toMatchObject({ status: 400 });
    expect(await stored('rc_1')).toBeDefined();
  });

  it('an_older_claim_never_supersedes_a_newer_claims_session', async () => {
    now = 6_700_000;
    // A newer claim of the step runs; a slot of an older claim is still open (its release lagged).
    await db.admin().query(`INSERT INTO slots(id,step_run_id,group_id,runner_id,project_id,agent_id,claim_id,claim_generation,
      expires_at, created_at) VALUES ('slot_ord_old','ord_1','${GROUP}','${RUNNER}','p','a','cl_ord_old',1,
      now() + interval '5 minutes', now() - interval '1 minute')`);
    await session('ord_1', { owner: 'replica-b:8095' });
    expect((await supersede('ord_1', { claim_id: 'cl_ord_old', owner: 'replica-a:8095' })).body).toEqual({ sessions: [] });
    expect(await stored('ord_1')).toMatchObject({ owner: 'replica-b:8095', status: 'running' });
  });

  it('records the runner state and audits for the coordinator', async () => {
    now = 7_000_000;
    const states = new RunnerStates();
    const verifier = { verifyCapability: async () => claims } as unknown as Parameters<typeof anthropicResources>[0]['verifier'];
    const own = anthropicResources({ pool, ledger: db.pool('scheduler'), verifier, orgId: 'org', states, now: () => now });
    const invoke = (path: string, params: Record<string, string>, body: unknown, ctx: Partial<RouteContext> = {}) =>
      own.find((route) => route.path === path)!.handle({ caller: 'anthropic', runnerId: RUNNER, params, body, ...ctx });
    await invoke('/internal/runners/{runner_id}/state', { runner_id: RUNNER }, { status: 'ready', running: 2, capacity: 20, decision_contract: 1 });
    expect(states.get(RUNNER, now)).toEqual({ status: 'ready', running: 2, capacity: 20, decision_contract: 1 });
    await expect(invoke('/internal/runners/{runner_id}/state', { runner_id: 'rn_native' },
      { status: 'ready', running: 0, capacity: 1 })).rejects.toMatchObject({ status: 403 });
    await expect(invoke('/internal/runners/{runner_id}/state', { runner_id: RUNNER },
      { status: 'ready', running: -1, capacity: 1 })).rejects.toMatchObject({ status: 400 });

    await invoke('/internal/anthropic/audit', {}, { action: 'anthropic.state_audit_check', resource_type: 'agent',
      resource_id: 'a', detail: { ma_agent_id: 'agent_ma', ma_version: 4 } });
    const { rows } = await pool.query(
      "SELECT actor, action, group_id, runner_id, detail FROM audit_log WHERE action = 'anthropic.state_audit_check'");
    expect(rows).toEqual([{ actor: { kind: 'process', id: 'anthropic' }, action: 'anthropic.state_audit_check', group_id: GROUP,
      runner_id: RUNNER, detail: { ma_agent_id: 'agent_ma', ma_version: 4 } }]);
    await expect(invoke('/internal/anthropic/audit', {}, { action: 'credential.released', resource_type: 'agent',
      resource_id: null, detail: {} })).rejects.toMatchObject({ status: 400 });
    await expect(invoke('/internal/anthropic/audit', {}, { action: 'anthropic.x', resource_type: 'agent',
      resource_id: null, detail: { key: 'sk-ant-api03-' + 'a'.repeat(80) } })).rejects.toMatchObject({ status: 400 });
  });

  it('routes_refuse_other_callers', async () => {
    now = 8_000_000;
    await session('http_1', { owner: 'replica-a:8095' });
    now += 10;
    const sharedWithSandbox = new Set(['/internal/anthropic/sessions/by-session/{session_id}', '/internal/anthropic/audit']);
    expect(routes.length).toBeGreaterThanOrEqual(12);
    for (const route of routes) {
      const callers = route.path === '/internal/anthropic/environments/self-hosted' ? ['anthropic-sandbox']
        : sharedWithSandbox.has(route.path) ? ['anthropic', 'anthropic-sandbox'] : ['anthropic'];
      expect(route.callers, route.path).toEqual(callers);
    }
    // Over HTTP: a native worker's token is refused; the coordinator's acts for its runner.
    const tokens = { anthropic: 'a'.repeat(40), worker: 'w'.repeat(40), sandbox: 's'.repeat(40) };
    const server = createJsonServer({ routes, log: createLogger('api'),
      inboundTokens: { anthropic: tokens.anthropic, 'anthropic-sandbox': tokens.sandbox },
      workerTokens: { rn_native: tokens.worker }, callerRunners: { anthropic: RUNNER, 'anthropic-sandbox': RUNNER } });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
      const send = (token: string, path: string, body?: unknown) => fetch(base + path, {
        method: body === undefined ? 'GET' : 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        ...(body !== undefined && { body: JSON.stringify(body) }) });
      const view = { step_run_id: 'sr_1', claim_id: 'cl_1', capability: 'fixture' };
      expect((await send(tokens.worker, '/internal/anthropic/step', view)).status).toBe(403);
      expect((await send(tokens.sandbox, '/internal/anthropic/step', view)).status).toBe(403);
      expect((await send(tokens.anthropic, '/internal/anthropic/step', view)).status).toBe(200);
      expect((await send(tokens.worker, '/internal/anthropic/sessions/by-session/sesn_http_1')).status).toBe(403);
      expect((await send(tokens.sandbox, '/internal/anthropic/sessions/by-session/sesn_http_1')).status).toBe(200);
      const audit = { action: 'anthropic.foreign_work', resource_type: 'session', resource_id: 's_foreign',
        detail: { environment_id: 'e_test', work_id: 'w_test' } };
      expect((await send(tokens.sandbox, '/internal/anthropic/audit', audit)).status).toBe(204);
      expect((await send(tokens.sandbox, '/internal/anthropic/audit', { ...audit, action: 'anthropic.other' })).status).toBe(403);
      expect((await send(tokens.worker, '/internal/anthropic/audit', audit)).status).toBe(403);
      const stale = await send(tokens.anthropic, '/internal/anthropic/sessions/stale?owner_older_than_ms=1');
      expect(((await stale.json()) as { sessions: Row[] }).sessions.map(({ step_run_id }) => step_run_id)).toContain('http_1');
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });
});

describe.skipIf(!hasTestDatabase)('discovering self-hosted queues', () => {
  it('lists synced Claude API self-hosted environments to the sandbox worker only', async () => {
    const db = await createTestDatabase();
    try {
      await db.admin().query(`
        INSERT INTO environments(id,org_id,name) VALUES ('local','org','Local'),('other','other','Other');
        INSERT INTO environment_versions(id,environment_id,version,config) VALUES
          ('unsynced','local',4,'{"sandbox":"self_hosted","environment_key_credential_id":"queue_key",
            "environment_key_ma_environment_id":"env_hosted"}'),
          ('old','local',2,'{"sandbox":"self_hosted"}'),('hosted','local',1,'{"sandbox":"self_hosted"}'),
          ('foreign','other',1,'{"sandbox":"self_hosted"}');
        INSERT INTO providers(id,name,type,auth,sharing) VALUES
          ('claude','claude','anthropic-api','stored','{"projects":"all"}'),
          ('duplicate','duplicate','anthropic-api','stored','{"projects":"all"}'),
          ('google','google','anthropic-google-cloud','stored','{"projects":"all"}');
        INSERT INTO groups(group_id,name,kind) VALUES ('group','Anthropic','anthropic');
        INSERT INTO runners(runner_id,group_id,name) VALUES ('runner','group','Runner');
        INSERT INTO profiles(id,name,provider_id,model,sharing)
          VALUES ('profile','Profile','claude','claude-sonnet-5-5','{"projects":"all"}');
        INSERT INTO credentials(id,org_id,name,type,groups,sharing,status)
          VALUES ('queue_key','org','Queue key','api-key','["group"]','{"projects":"all"}','active');
        INSERT INTO agents(id,project_id,group_id,name,status,current_version_id)
          VALUES ('pinned_agent','project','group','Pinned agent','active','pinned_av');
        INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
          VALUES ('pinned_av','pinned_agent',1,'{"environment_id":"local","profiles":["profile"]}','{}','user');
        INSERT INTO anthropic_environments VALUES
          ('old','claude','hosted','env_old',1),
          ('hosted','claude','hosted','env_hosted',2),('hosted','duplicate','hosted','env_hosted',2),
          ('hosted','google','hosted','env_google',0),('foreign','claude','hosted','env_foreign',0);
      `);
      const routes = anthropicResources({ pool: db.pool('api'), ledger: db.pool('scheduler'),
        verifier: { verifyCapability: async () => { throw new Error('no capability'); } }, orgId: 'org',
        states: new RunnerStates() });
      const route = routes.find(({ path }) => path === '/internal/anthropic/environments/self-hosted');
      expect(route?.callers).toEqual(['anthropic-sandbox']);
      const discover = () => route!.handle({ params: {}, body: undefined, caller: 'anthropic-sandbox', runnerId: 'runner' });
      const expected = { body: { environments: [{ environment_id: 'local', ma_environment_id: 'env_hosted', provider_id: 'claude' }] } };
      expect(await discover()).toEqual(expected);
      await db.admin().query(`
        INSERT INTO environment_versions(id,environment_id,version,config)
          VALUES ('cloud','local',5,'{"sandbox":"cloud"}');
        INSERT INTO anthropic_environments VALUES ('cloud','claude','cloud','env_cloud',3);
      `);
      expect(await discover()).toEqual(expected);
      await db.admin().query(`UPDATE agent_versions SET config = config || '{"environment_version_id":"cloud"}'
        WHERE id = 'pinned_av'`);
      expect(await discover()).toEqual({ body: { environments: [] } });
      await db.admin().query("UPDATE environments SET deleted_at = now() WHERE id = 'local'");
      expect(await discover()).toEqual({ body: { environments: [] } });
    } finally {
      await db.drop();
    }
  });
});

describe.skipIf(!hasTestDatabase)('Claude on Google Cloud providers', () => {
  it('describes_a_provider_to_the_coordinator', async () => {
    const db = await createTestDatabase();
    try {
      await db.admin().query(`
        INSERT INTO providers(id,name,type,auth,project_id,workspace_id,sharing) VALUES
          ('google','google','anthropic-google-cloud','attached','claude-project','wrkspc_prd','{"projects":"all"}'),
          ('native','native','vertex','attached',NULL,NULL,'{"projects":"all"}');
        INSERT INTO providers(id,name,type,auth,credential_id,endpoint,workspace_id,sharing)
          VALUES ('claude','claude','anthropic-api','stored','key','https://api.anthropic.com','wrkspc_api','{"projects":"all"}');
      `);
      const routes = anthropicResources({ pool: db.pool('api'), ledger: db.pool('scheduler'),
        verifier: { verifyCapability: async () => { throw new Error('no capability'); } }, orgId: 'org',
        states: new RunnerStates() });
      const route = routes.find(({ path }) => path === '/internal/anthropic/providers/{provider_id}');
      expect(route?.method).toBe('GET');
      expect(route?.callers).toEqual(['anthropic']);
      const describe = (providerId: string) => route!.handle({ params: { provider_id: providerId }, body: undefined,
        caller: 'anthropic', runnerId: RUNNER });
      expect(await describe('google')).toEqual({ body: { id: 'google', type: 'anthropic-google-cloud',
        project_id: 'claude-project', workspace_id: 'wrkspc_prd' } });
      // No key, credential or endpoint: what the coordinator needs to pick the platform.
      // The Claude API provider's workspace too: it goes on every request, so a key from another one is refused.
      expect(await describe('claude')).toEqual({ body: { id: 'claude', type: 'anthropic-api', workspace_id: 'wrkspc_api' } });
      await expect(describe('native')).rejects.toMatchObject({ status: 403 });
      await expect(describe('missing')).rejects.toMatchObject({ status: 403 });
    } finally {
      await db.drop();
    }
  });

  it('lists_google_cloud_self_hosted_queues_without_an_environment_key', async () => {
    const db = await createTestDatabase();
    try {
      await db.admin().query(`
        INSERT INTO environments(id,org_id,name) VALUES ('local','org','Local'),('other','other','Other');
        INSERT INTO environment_versions(id,environment_id,version,config) VALUES
          ('hosted','local',1,'{"sandbox":"self_hosted"}'),('foreign','other',1,'{"sandbox":"self_hosted"}');
        INSERT INTO providers(id,name,type,auth,project_id,workspace_id,sharing) VALUES
          ('google','google','anthropic-google-cloud','attached','claude-project','wrkspc_prd','{"projects":"all"}');
        INSERT INTO groups(group_id,name,kind) VALUES ('group','Anthropic','anthropic'),('native','Native','native');
        INSERT INTO runners(runner_id,group_id,name) VALUES ('runner','group','Runner'),('native_runner','native','Native');
        INSERT INTO profiles(id,name,provider_id,model,sharing)
          VALUES ('profile','Profile','google','claude-sonnet-5-5','{"projects":"all"}');
        INSERT INTO agents(id,project_id,group_id,name,status,current_version_id)
          VALUES ('agent','project','group','Agent','active','av');
        INSERT INTO agent_versions(id,agent_id,version,config,ceiling,created_by)
          VALUES ('av','agent',1,'{"environment_id":"local","profiles":["profile"]}','{}','user');
        INSERT INTO anthropic_environments VALUES
          ('hosted','google','hosted','env_google',1),('foreign','google','hosted','env_foreign',0);
      `);
      const routes = anthropicResources({ pool: db.pool('api'), ledger: db.pool('scheduler'),
        verifier: { verifyCapability: async () => { throw new Error('no capability'); } }, orgId: 'org',
        states: new RunnerStates() });
      const route = routes.find(({ path }) => path === '/internal/anthropic/environments/self-hosted')!;
      const discover = (runnerId = 'runner') => route.handle({ params: {}, body: undefined, caller: 'anthropic-sandbox', runnerId });
      // No key bound, and none needed: the worker serves the queue with its Google identity.
      expect(await discover()).toEqual({ body: { environments: [{ environment_id: 'local', ma_environment_id: 'env_google',
        provider_id: 'google', provider_type: 'anthropic-google-cloud', project_id: 'claude-project', workspace_id: 'wrkspc_prd' }] } });
      expect(await discover('native_runner')).toEqual({ body: { environments: [] } });
      // The vault's release view stays for Claude API keys only.
      const { rowCount } = await db.admin().query('SELECT 1 FROM anthropic_self_hosted_queue_releases');
      expect(rowCount).toBe(0);
      // The coordinator's pending list (queues waiting for a key) leaves Google Cloud out.
      const pending = routes.find(({ path }) => path === '/internal/anthropic/environments/pending')!;
      expect(await pending.handle({ params: {}, body: undefined, caller: 'anthropic', runnerId: 'runner' }))
        .toEqual({ body: { environments: [] } });
      await db.admin().query("UPDATE agents SET status = 'paused' WHERE id = 'agent'");
      expect(await discover()).toEqual({ body: { environments: [] } });
    } finally {
      await db.drop();
    }
  });
});
