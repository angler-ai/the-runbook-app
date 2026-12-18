// The Claude API key of an `anthropic-api` provider (design §5.3, §6.4): an
// `api-key` credential, shared with no project, that only the Anthropic
// coordinator reads, through its own audited route (`/internal/anthropic/
// provider-key`). It is never released for a step, with any delivery.
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { FakeCore } from '@runbook/runner-shared/test-utils/fake-core';
import { FakeGateway } from '@runbook/runner-shared/test-utils/fake-gateway';
import { hasTestDatabase } from '@runbook/runner-shared/test-utils/pg';
import { checkRunnerPolicy } from '../src/policy.ts';
import { sealSecret } from '@runbook/runner-shared/seal-client';
import {
  ANTHROPIC_GROUP, ANTHROPIC_RUNNER, GROUP, type Harness, insertCredential, ORG, RUNNER, startHarness, TOKENS,
} from './helpers.ts';

const KEY = 'fake-claude-api-key-EEEEEEEEEEEEEEEEEEEEEEEE';
const CLAUDE_CONFIG = { hosts: ['api.anthropic.com'], header_name: 'x-api-key', header_format: '{}' };

describe.skipIf(!hasTestDatabase)('the Claude API key', () => {
  let h: Harness;
  let core: FakeCore;
  let gateway: FakeGateway;

  beforeEach(async () => {
    const clock = { now: Date.now() };
    core = await new FakeCore({ now: () => clock.now, releaseToken: TOKENS.release }).start();
    gateway = await new FakeGateway(TOKENS.gateway).start();
    h = await startHarness({
      clock, core: { baseUrl: core.url, releaseToken: TOKENS.release }, gateway: { baseUrl: gateway.url, token: TOKENS.gateway },
    });
  });
  afterEach(async () => {
    await h?.close();
    await core?.close();
    await gateway?.close();
  });

  async function key(groups: 'all' | string[], providerType = 'anthropic-api',
    sharing: { projects: 'none' | 'all' | string[] } = { projects: 'none' }) {
    const credential = await insertCredential(h, { config: CLAUDE_CONFIG, groups, sharing });
    // Saving an anthropic-api provider gives its key `model` delivery (runner-api).
    await h.db.admin().query(`UPDATE credentials SET delivery = '["proxy","model"]' WHERE id = $1`, [credential.id]);
    const ingest = (await h.call('GET', '/internal/ingest-key')).json;
    const blob = await sealSecret(ingest, { orgId: ORG, credentialId: credential.id, field: 'key', expectedVersion: 0,
      bindingHash: credential.hash, value: KEY, now: h.clock.now });
    expect((await h.call('POST', '/internal/seal', { blob })).status).toBe(200);
    await h.db.admin().query(`INSERT INTO providers(id,name,type,auth,credential_id,sharing)
      VALUES ($1,$1,$2,'stored',$3,'{"projects":"all"}')`, [`prov_${credential.id}`, providerType, credential.id]);
    await h.db.admin().query(`INSERT INTO profiles(id,name,provider_id,model,sharing)
      VALUES ($1,$1,$2,'claude-sonnet-5-5','{"projects":"all"}')`, [`prof_${credential.id}`, `prov_${credential.id}`]);
    return credential.id;
  }

  async function agent(id: string, group: string, profile: string, credentials: unknown[] = []) {
    await h.db.admin().query(`INSERT INTO agents (id, project_id, group_id, name, status, current_version_id)
      VALUES ($1, 'pr_ops', $2, $1, 'active', $3)`, [id, group, `av_${id}`]);
    await h.db.admin().query(`INSERT INTO agent_versions (id, agent_id, version, config, ceiling, created_by)
      VALUES ($1, $2, 1, $3, '{}', 'us_admin')`, [`av_${id}`, id, JSON.stringify({ profiles: [profile], credentials })]);
  }

  /** A capability and a release of the key, asked as `token` for `runner`. */
  async function release(step: string, credentialId: string, token: string, runner: string, group: string, agentId: string,
    delivery = 'model') {
    const lease = core.lease(step, { runner_id: runner, group_id: group, agent_id: agentId, agent_version: `av_${agentId}`,
      credentials: [], model_profile: `prof_${credentialId}` });
    const cap = await h.call('POST', '/internal/capability',
      { step_run_id: step, claim_id: lease.claim_id, generation: lease.generation, runner_id: runner }, token);
    expect(cap.status).toBe(200);
    return h.call('POST', '/internal/release', { capability: cap.json.capability, credential_id: credentialId, delivery }, token);
  }

  it('is_never_released_for_a_step', async () => {
    // Shared widely and named by the agent as a proxy credential too: still never released for a step, to the
    // coordinator or a worker, with any delivery. The coordinator reads it only through the provider-key route.
    const claude = await key([GROUP, ANTHROPIC_GROUP], 'anthropic-api', { projects: 'all' });
    await agent('ag_claude', ANTHROPIC_GROUP, `prof_${claude}`, [{ credential_id: claude, delivery: 'proxy' }]);
    for (const delivery of ['model', 'proxy']) {
      const refused = await release(`sr_claude_${delivery}`, claude, TOKENS.anthropic, ANTHROPIC_RUNNER, ANTHROPIC_GROUP,
        'ag_claude', delivery);
      expect(refused.status, delivery).toBe(403);
      expect(refused.json.error.code).toBe('release.not_allowed');
    }
    await agent('ag_native', GROUP, `prof_${claude}`, [{ credential_id: claude, delivery: 'proxy' }]);
    for (const delivery of ['model', 'proxy']) {
      expect((await release(`sr_native_${delivery}`, claude, TOKENS.worker, RUNNER, GROUP, 'ag_native', delivery)).status)
        .toBe(403);
    }
    // The runner policy itself refuses it (no caller check needed), before the core is asked for a grant.
    const credential = await h.vault.secrets.credential(claude);
    await expect(checkRunnerPolicy(h.db.pool('vault'), { project_id: 'pr_ops', group_id: ANTHROPIC_GROUP, agent_id: 'ag_claude',
      agent_version: 'av_ag_claude', connections: null, destructive: false, reach: undefined, model_profile: `prof_${claude}` },
    credential, 'model')).rejects.toMatchObject({ code: 'release.not_allowed' });
    expect(core.grantRequests('credential')).toHaveLength(0);
    expect(gateway.pushes).toHaveLength(0);
  });

  it('needs_an_anthropic_api_provider_and_an_explicit_group', async () => {
    // Another provider type using an api-key: model delivery stays refused.
    const other = await key([ANTHROPIC_GROUP], 'anthropic');
    await agent('ag_other', ANTHROPIC_GROUP, `prof_${other}`);
    expect((await release('sr_other', other, TOKENS.anthropic, ANTHROPIC_RUNNER, ANTHROPIC_GROUP, 'ag_other')).status).toBe(403);
    // "All groups" doesn't reach the Anthropic group.
    const everywhere = await key('all');
    await agent('ag_all', ANTHROPIC_GROUP, `prof_${everywhere}`);
    expect((await release('sr_all', everywhere, TOKENS.anthropic, ANTHROPIC_RUNNER, ANTHROPIC_GROUP, 'ag_all')).status).toBe(403);
    expect(gateway.pushes).toHaveLength(0);
  });

  it('stays_shared_with_no_project', async () => {
    const claude = await key([ANTHROPIC_GROUP]);
    const share = (projects: unknown) => h.call('POST', `/internal/credential-metadata/${claude}`, { sharing: { projects } });
    for (const projects of [['pr_ops'], 'all']) {
      const refused = await share(projects);
      expect(refused.status).toBe(422);
      expect(refused.json.error.code).toBe('credential.anthropic_key_shared');
    }
    expect((await share('none')).status).toBe(200);
    expect((await h.db.admin().query('SELECT sharing FROM credentials WHERE id = $1', [claude])).rows[0].sharing)
      .toEqual({ projects: 'none' });
  });

  /** The coordinator's control-plane read of a provider's key (agent sync, sessions, retention). */
  const providerKey = (providerId: unknown, token = TOKENS.anthropic) =>
    h.call('POST', '/internal/anthropic/provider-key', { provider_id: providerId }, token);
  const audits = async (action: string) => (await h.db.admin().query(
    'SELECT resource_id, runner_id, group_id, detail FROM audit_log WHERE action = $1 ORDER BY id', [action])).rows;

  it('provider_key_goes_to_the_coordinator_for_an_anthropic_group_key', async () => {
    const claude = await key([GROUP, ANTHROPIC_GROUP]);
    await h.db.admin().query("UPDATE providers SET endpoint = 'https://claude.example' WHERE id = $1", [`prov_${claude}`]);
    const reply = await providerKey(`prov_${claude}`);
    expect(reply.status).toBe(200);
    expect(reply.json).toEqual({ api_key: KEY, endpoint: 'https://claude.example' });
    // Audited without the value; nothing reaches the gateway and nothing is logged.
    expect(await audits('anthropic.provider_key_released')).toEqual([{ resource_id: claude, runner_id: ANTHROPIC_RUNNER,
      group_id: ANTHROPIC_GROUP, detail: { provider_id: `prov_${claude}` } }]);
    expect(JSON.stringify(await audits('anthropic.provider_key_released'))).not.toContain(KEY);
    expect(gateway.pushes).toHaveLength(0);
    expect(h.logs.text()).not.toContain(KEY);
  });

  it('provider_key_route_refuses_other_callers_providers_and_keys', async () => {
    const claude = await key([ANTHROPIC_GROUP]);
    // Only the coordinator may ask.
    expect((await providerKey(`prov_${claude}`, TOKENS.worker)).status).toBe(403);
    expect((await providerKey(`prov_${claude}`, TOKENS.api)).status).toBe(403);
    // A malformed or unknown provider.
    expect((await providerKey('../x')).status).toBe(400);
    expect((await providerKey('prov_missing')).status).toBe(403);
    // Another provider type with an api-key.
    const other = await key([ANTHROPIC_GROUP], 'anthropic');
    expect((await providerKey(`prov_${other}`)).status).toBe(403);
    // "All groups", or a group list without the Anthropic group, isn't enough.
    const everywhere = await key('all');
    expect((await providerKey(`prov_${everywhere}`)).status).toBe(403);
    const native = await key([GROUP]);
    expect((await providerKey(`prov_${native}`)).status).toBe(403);
    // A key shared with a project (an agent could otherwise use it as a proxy credential).
    const shared = await key([ANTHROPIC_GROUP], 'anthropic-api', { projects: ['pr_ops'] });
    expect((await providerKey(`prov_${shared}`)).status).toBe(403);
    // A key without model delivery, or a revoked one.
    const proxyOnly = await key([ANTHROPIC_GROUP]);
    await h.db.admin().query(`UPDATE credentials SET delivery = '["proxy"]' WHERE id = $1`, [proxyOnly]);
    expect((await providerKey(`prov_${proxyOnly}`)).status).toBe(403);
    const revoked = await key([ANTHROPIC_GROUP]);
    await h.db.admin().query("UPDATE credentials SET status = 'revoked' WHERE id = $1", [revoked]);
    expect((await providerKey(`prov_${revoked}`)).status).toBe(403);
    const refused = await providerKey(`prov_${native}`);
    expect(refused.json.error.code).toBe('release.not_allowed');
    expect(refused.text).not.toContain(KEY);
    // Each refusal is audited; none carries a value.
    const denied = await audits('anthropic.provider_key_denied');
    expect(denied.map(({ detail }) => detail.provider_id).sort()).toEqual([
      'prov_missing', `prov_${other}`, `prov_${everywhere}`, `prov_${native}`, `prov_${shared}`, `prov_${proxyOnly}`,
      `prov_${revoked}`, `prov_${native}`].sort());
    expect(JSON.stringify(denied)).not.toContain(KEY);
    // Each refusal names why, in the audit entry and the log.
    expect(denied.map(({ detail }) => `${detail.provider_id} ${detail.reason}`).sort()).toEqual([
      'prov_missing provider_not_anthropic_api', `prov_${other} provider_not_anthropic_api`,
      `prov_${everywhere} group_not_allowed`, `prov_${native} group_not_allowed`, `prov_${native} group_not_allowed`,
      `prov_${shared} provider_key_not_eligible`, `prov_${proxyOnly} provider_key_not_eligible`,
      `prov_${revoked} provider_key_not_eligible`].sort());
    const logged = h.logs.lines.map((line) => JSON.parse(line)).filter((line) => line.message === 'provider key denied');
    expect(logged.map((line) => line.reason)).toContain('group_not_allowed');
    expect(logged.every((line) => typeof line.reason === 'string')).toBe(true);
    expect(await audits('anthropic.provider_key_released')).toHaveLength(0);
  });
});
