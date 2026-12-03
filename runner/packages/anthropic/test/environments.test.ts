import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { FakeAnthropicApi } from '@runbook/runner-anthropic/test-utils/fake-api';
import { makeStep, type StepOptions } from '@runbook/runner-anthropic/test-utils/steps';
import { claudeApiPlatform } from '@runbook/runner-anthropic/platform';
import { environmentHash, maEnvironmentParams, syncEnvironment } from '@runbook/runner-anthropic/environments';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function setup() {
  const fake = new FakeManagedAgents();
  fakes.push(fake);
  const platform = claudeApiPlatform({ apiKey: 'test-key', baseURL: await fake.start() });
  return { fake, platform, api: new FakeAnthropicApi() };
}

const envWrites = (fake: FakeManagedAgents) =>
  fake.requests.filter((r) => r.method === 'POST' && /^\/v1\/environments(\/[^/]+)?$/.test(r.path));

/** The step runner-api would return after a sync recorded this environment version. */
function synced(api: FakeAnthropicApi, opts: StepOptions = {}) {
  const row = api.environments.get(`${opts.environmentVersionId ?? 'envv_1'}/prov_1`);
  return makeStep({ ...opts, environmentConfigHash: row?.config_hash ?? null,
    mapping: row ? { ma_environment_id: row.ma_environment_id } : {} });
}

it('cloud_env_is_limited_to_ceiling_hosts', () => {
  const step = makeStep({ hosts: [
    { host: 'api.github.com', label: 'read' }, { host: 'hooks.slack.com', label: 'write' },
    { host: 'API.GitHub.com', label: 'write' },
  ] });
  expect(maEnvironmentParams(step)).toEqual({
    type: 'cloud',
    networking: { type: 'limited', allowed_hosts: ['api.github.com', 'hooks.slack.com'],
      allow_mcp_servers: false, allow_package_managers: false },
  });
  // No hosts in the ceiling: no network at all, not "unrestricted".
  expect(maEnvironmentParams(makeStep({ hosts: [] }))).toMatchObject({
    networking: { type: 'limited', allowed_hosts: [] },
  });
});

it('unrestricted_only_with_policy', () => {
  expect(maEnvironmentParams(makeStep({ unrestricted: false }))).toMatchObject({ networking: { type: 'limited' } });
  expect(maEnvironmentParams(makeStep({ unrestricted: true }))).toEqual({
    type: 'cloud', networking: { type: 'unrestricted' },
  });
  // The policy does nothing for self-hosted sandboxes (our egress gateway applies).
  expect(maEnvironmentParams(makeStep({ unrestricted: true, sandbox: 'self_hosted' }))).toEqual({ type: 'self_hosted' });
});

it('self_hosted_env_config_is_bare', async () => {
  const step = makeStep({ sandbox: 'self_hosted', image: 'registry.example.com/team/image:1', setup: 'make deps' });
  expect(maEnvironmentParams(step)).toEqual({ type: 'self_hosted' });

  const { fake, platform, api } = await setup();
  await expect(syncEnvironment(platform, api, step)).rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const id = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  expect(fake.environments.get(id)!.config).toEqual({ type: 'self_hosted' });
  expect(fake.environments.get(id)!.metadata).toMatchObject({
    runbook_managed: 'true', runbook_environment_id: 'env_rb_1', runbook_environment_version_id: 'envv_1',
  });
  expect(api.environments.get('envv_1/prov_1')).toEqual({
    provider_id: 'prov_1', ma_environment_id: id, config_hash: environmentHash({ type: 'self_hosted' }),
    requires_environment_key: true,
  });
});

it('custom_image_on_cloud_is_refused', async () => {
  const refused = expect.objectContaining({ code: 'anthropic.environment_unsupported' });
  expect(() => maEnvironmentParams(makeStep({ image: 'registry.example.com/team/image:1' }))).toThrow(refused);
  expect(() => maEnvironmentParams(makeStep({ setup: 'apt-get install -y jq' }))).toThrow(refused);

  const { fake, platform, api } = await setup();
  await expect(syncEnvironment(platform, api, makeStep({ image: 'registry.example.com/team/image:1' })))
    .rejects.toMatchObject({ code: 'anthropic.environment_unsupported' });
  expect(envWrites(fake)).toHaveLength(0);
  expect(api.environments.size).toBe(0);
});

it('same_hash_reuses_environment', async () => {
  const { fake, platform, api } = await setup();
  const id = await syncEnvironment(platform, api, makeStep());
  expect(fake.environments.get(id)!.config).toEqual(maEnvironmentParams(makeStep()));
  expect(envWrites(fake)).toHaveLength(1);
  const calls = api.calls.length;

  for (let i = 0; i < 3; i += 1) expect(await syncEnvironment(platform, api, synced(api))).toBe(id);
  // Each reuse checks the environment is still live, and writes nothing.
  expect(envWrites(fake)).toHaveLength(1);
  expect(fake.requests.filter((r) => r.path.startsWith('/v1/environments')).map((r) => `${r.method} ${r.path}`))
    .toEqual(['POST /v1/environments', ...Array<string>(3).fill(`GET /v1/environments/${id}`)]);
  expect(api.calls.length).toBe(calls);

  // A different host ceiling is a different hash: the same environment is updated.
  const wider = synced(api, { hosts: [{ host: 'api.github.com', label: 'read' }, { host: 'pypi.org', label: 'read' }] });
  expect(await syncEnvironment(platform, api, wider)).toBe(id);
  expect(envWrites(fake)).toHaveLength(2);
  expect(fake.environments.get(id)!.config).toMatchObject({
    networking: { allowed_hosts: ['api.github.com', 'pypi.org'] },
  });
  expect(api.environments.get('envv_1/prov_1')!.config_hash).toBe(environmentHash(maEnvironmentParams(wider)));
});

it('missing_remote_environment_is_recreated', async () => {
  const { fake, platform, api } = await setup();
  const id = await syncEnvironment(platform, api, makeStep());
  fake.environments.delete(id);
  const step = synced(api, { hosts: [{ host: 'pypi.org', label: 'read' }] });
  const again = await syncEnvironment(platform, api, step);
  expect(again).not.toBe(id);
  expect(api.environments.get('envv_1/prov_1')!.ma_environment_id).toBe(again);
});

it('an_unchanged_environment_deleted_or_archived_out_of_band_is_replaced', async () => {
  const { fake, platform, api } = await setup();
  const id = await syncEnvironment(platform, api, makeStep());
  // Deleted at Anthropic while the recorded hash still matches: a new one is created and recorded.
  fake.environments.delete(id);
  const replaced = await syncEnvironment(platform, api, synced(api));
  expect(replaced).not.toBe(id);
  expect(api.environments.get('envv_1/prov_1')!.ma_environment_id).toBe(replaced);
  expect(fake.environments.get(replaced)!.config).toEqual(maEnvironmentParams(makeStep()));
  // Archived: the same.
  fake.environments.get(replaced)!.archived_at = new Date().toISOString();
  const again = await syncEnvironment(platform, api, synced(api));
  expect(again).not.toBe(replaced);
  expect(api.environments.get('envv_1/prov_1')!.ma_environment_id).toBe(again);
});

it('a_step_that_narrows_its_network_narrows_its_cloud_environment', () => {
  const hosts = [{ host: 'api.github.com', label: 'read' as const }, { host: 'pypi.org', label: 'read' as const }];
  // The step's grant narrows the agent's hosts: the cloud sandbox may reach only those.
  expect(maEnvironmentParams(makeStep({ hosts, narrowed: ['pypi.org'] }))).toEqual({ type: 'cloud', networking: {
    type: 'limited', allowed_hosts: ['pypi.org'], allow_mcp_servers: false, allow_package_managers: false } });
  // An unrestricted org policy doesn't widen a step that narrowed.
  expect(maEnvironmentParams(makeStep({ hosts, narrowed: ['pypi.org'], unrestricted: true })))
    .toMatchObject({ networking: { type: 'limited', allowed_hosts: ['pypi.org'] } });
  expect(maEnvironmentParams(makeStep({ hosts, narrowed: [], unrestricted: true })))
    .toMatchObject({ networking: { type: 'limited', allowed_hosts: [] } });
  // Its own host set is its own environment (another config hash).
  expect(environmentHash(maEnvironmentParams(makeStep({ hosts, narrowed: ['pypi.org'] }))))
    .not.toBe(environmentHash(maEnvironmentParams(makeStep({ hosts }))));
});

it('vault_mcp_hosts_are_allowed_in_the_step_environment', async () => {
  // Design §6.6, found live (Task 19): Managed Agents refuses a session whose MCP servers' hosts its limited environment
  // doesn't allow. The step's vault MCP servers' hosts (only those) join the allowed hosts; package managers and
  // `allow_mcp_servers` stay off.
  const server = { name: 'docs', url: 'https://Docs.MCP.example.com:8443/mcp', write_allowed: true,
    tools: [{ name: 'search', permission: 'always_allow' as const }] };
  const plain = makeStep();
  const withMcp = makeStep({ mcpVaultServers: [server], agentVaultServers: [server,
    { name: 'other', url: 'https://other.example.com/mcp', tools: server.tools }] });
  expect(maEnvironmentParams(withMcp)).toEqual({ type: 'cloud', networking: { type: 'limited',
    allowed_hosts: ['api.github.com', 'docs.mcp.example.com'], allow_mcp_servers: false, allow_package_managers: false } });
  // A step without vault MCP servers keeps the environment (and config hash) it had.
  expect(maEnvironmentParams(plain)).toEqual({ type: 'cloud', networking: { type: 'limited',
    allowed_hosts: ['api.github.com'], allow_mcp_servers: false, allow_package_managers: false } });
  expect(environmentHash(maEnvironmentParams(withMcp))).not.toBe(environmentHash(maEnvironmentParams(plain)));
  // Narrowing applies to the step's own egress hosts, not to the MCP servers its grant allows.
  expect(maEnvironmentParams(makeStep({ narrowed: [], mcpVaultServers: [server] })))
    .toMatchObject({ networking: { allowed_hosts: ['docs.mcp.example.com'] } });
  expect(maEnvironmentParams(makeStep({ unrestricted: true, mcpVaultServers: [server] })))
    .toEqual({ type: 'cloud', networking: { type: 'unrestricted' } });

  // The fake refuses a session as the live API does; the synced environment lets it start.
  const { fake, platform, api } = await setup();
  const client = platform.client();
  const agent = await client.beta.agents.create({ name: 'MCP agent', model: 'claude-haiku-5-5',
    mcp_servers: [{ type: 'url', name: 'docs', url: server.url }] });
  const narrowEnv = await syncEnvironment(platform, api, makeStep());
  const refused = await client.beta.sessions.create({ agent: agent.id, environment_id: narrowEnv }).catch((error: unknown) => error);
  expect(refused).toMatchObject({ status: 400, error: { error: { type: 'invalid_request_error',
    message: expect.stringContaining('MCP server host(s) blocked by environment network policy: "docs" (docs.mcp.example.com)') } } });
  const mcpEnv = await syncEnvironment(platform, new FakeAnthropicApi(), withMcp);
  expect((await client.beta.sessions.create({ agent: agent.id, environment_id: mcpEnv })).id).toMatch(/^sesn_/);
  // A session narrowed to no MCP server starts in either.
  expect((await client.beta.sessions.create({ agent: { type: 'agent_with_overrides', id: agent.id, mcp_servers: [] } as never,
    environment_id: narrowEnv })).id).toMatch(/^sesn_/);
  expect(fake.sessions.size).toBe(2);
});

it('sandbox_kind_change_creates_a_new_environment', async () => {
  const { fake, platform, api } = await setup();
  const id = await syncEnvironment(platform, api, makeStep());
  const selfHosted = synced(api, { sandbox: 'self_hosted' });
  // In production, another sandbox kind has no matching hosted mapping.
  selfHosted.mapping = {};
  await expect(syncEnvironment(platform, api, selfHosted)).rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const next = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  expect(next).not.toBe(id);
  expect(fake.environments.get(next)!.config).toEqual({ type: 'self_hosted' });
  expect(fake.environments.get(id)!.config).toMatchObject({ type: 'cloud' });
});

it('records a new self-hosted version against its previous queue without writing upstream', async () => {
  const { fake, platform, api } = await setup();
  await expect(syncEnvironment(platform, api, makeStep({ sandbox: 'self_hosted' })))
    .rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const id = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  const next = makeStep({ sandbox: 'self_hosted', environmentVersionId: 'envv_2',
    mapping: { previous_self_hosted_environment_id: id, environment_key_bound: true } });
  expect(await syncEnvironment(platform, api, next)).toBe(id);
  expect(api.environments.get('envv_2/prov_1')?.ma_environment_id).toBe(id);
  expect(envWrites(fake)).toHaveLength(1);
});

it.each(['archived', 'missing'])('replaces a %s self-hosted queue and reports that it needs a new key', async (state) => {
  const { fake, platform, api } = await setup();
  await expect(syncEnvironment(platform, api, makeStep({ sandbox: 'self_hosted' })))
    .rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const old = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  if (state === 'archived') await platform.client().beta.environments.archive(old);
  else fake.environments.delete(old);
  const next = makeStep({ sandbox: 'self_hosted', environmentVersionId: 'envv_2',
    mapping: { previous_self_hosted_environment_id: old, environment_key_bound: true } });
  await expect(syncEnvironment(platform, api, next)).rejects.toMatchObject({
    code: 'anthropic.environment_key_required', message: expect.stringContaining('paste a new environment key'),
  });
  const replacement = api.environments.get('envv_2/prov_1')?.ma_environment_id;
  expect(replacement).toBeDefined();
  expect(replacement).not.toBe(old);
  expect(api.audits).toContainEqual(expect.objectContaining({ action: 'anthropic.environment_key_required',
    resource_id: next.environment.id, detail: { previous_ma_environment_id: old, ma_environment_id: replacement } }));
});

it('keeps a replaced existing queue blocked until its own key is bound', async () => {
  const { fake, platform, api } = await setup();
  const old = await platform.client().beta.environments.create({ name: 'old', config: { type: 'self_hosted' } });
  const step = makeStep({ sandbox: 'self_hosted', environmentConfigHash: environmentHash({ type: 'self_hosted' }),
    mapping: { ma_environment_id: old.id, environment_key_bound: true } });
  fake.environments.delete(old.id);
  await expect(syncEnvironment(platform, api, step)).rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const id = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  expect(id).not.toBe(old.id);
  expect(api.environments.get('envv_1/prov_1')).toMatchObject({ requires_environment_key: true });

  const retry = { ...step, mapping: { ma_environment_id: id, environment_key_bound: false } };
  await expect(syncEnvironment(platform, api, retry)).rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  expect(envWrites(fake)).toHaveLength(2);
  retry.mapping.environment_key_bound = true;
  expect(await syncEnvironment(platform, api, retry)).toBe(id);
  expect(envWrites(fake)).toHaveLength(2);
});

const SELF_HOSTED_HASH = environmentHash({ type: 'self_hosted' });
/** The error a sync was refused with. */
const refusal = (sync: Promise<string>): Promise<Error> => sync.then(
  () => { throw new Error('the sync was not refused'); }, (error: unknown) => error as Error);

it('archived_unbound_queue_is_replaced_not_deadlocked', async () => {
  const { fake, platform, api } = await setup();
  await expect(syncEnvironment(platform, api, makeStep({ sandbox: 'self_hosted' })))
    .rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  const old = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  // Nobody pasted a key for it, and the queue was archived at Anthropic: no key can ever be generated for it.
  await platform.client().beta.environments.archive(old);
  const step = makeStep({ sandbox: 'self_hosted', environmentConfigHash: SELF_HOSTED_HASH,
    mapping: { ma_environment_id: old, environment_key_bound: false } });
  const refused = await refusal(syncEnvironment(platform, api, step));
  const replacement = api.environments.get('envv_1/prov_1')!.ma_environment_id;
  expect(replacement).not.toBe(old);
  expect(fake.environments.get(replacement)!.config).toEqual({ type: 'self_hosted' });
  expect(api.environments.get('envv_1/prov_1')).toMatchObject({ requires_environment_key: true,
    replaces_ma_environment_id: old });
  // The key now asked for is the replacement's, never the archived queue's.
  expect(refused).toMatchObject({ code: 'anthropic.environment_key_required' });
  expect(refused.message).toContain(replacement);
  expect(refused.message).not.toContain(old);

  // A live queue without a key is still refused as before, without a new queue.
  const writes = envWrites(fake).length;
  const retry = { ...step, mapping: { ma_environment_id: replacement, environment_key_bound: false } };
  await expect(syncEnvironment(platform, api, retry)).rejects.toMatchObject({
    code: 'anthropic.environment_key_required', message: expect.stringContaining(replacement) });
  expect(envWrites(fake)).toHaveLength(writes);
});

it('bound_key_with_bad_sharing_names_the_sharing_problem', async () => {
  const { fake, platform, api } = await setup();
  const queue = await platform.client().beta.environments.create({ name: 'queue', config: { type: 'self_hosted' } });
  const step = (problem: 'group' | 'inactive') => makeStep({ sandbox: 'self_hosted',
    environmentConfigHash: SELF_HOSTED_HASH,
    mapping: { ma_environment_id: queue.id, environment_key_bound: false, environment_key_problem: problem } });
  const group = await refusal(syncEnvironment(platform, api, step('group')));
  expect(group).toMatchObject({ code: 'anthropic.environment_key_unavailable' });
  expect(group.message).toContain('not shared with the Anthropic runner group');
  expect(group.message).not.toMatch(/paste/i);
  const inactive = await refusal(syncEnvironment(platform, api, step('inactive')));
  expect(inactive).toMatchObject({ code: 'anthropic.environment_key_unavailable' });
  expect(inactive.message).toContain('not active');
  // Nothing was created or recorded for a queue whose key exists.
  expect(envWrites(fake)).toHaveLength(1);
  expect(api.environments.size).toBe(0);
});

it('a_step_leaves_a_queue_another_replica_is_creating', async () => {
  const { fake, platform, api } = await setup();
  api.claimEnvironment = async () => null;
  await expect(syncEnvironment(platform, api, makeStep({ sandbox: 'self_hosted' }))).rejects.toMatchObject({
    code: 'anthropic.environment_key_required', message: expect.stringContaining('being created') });
  expect(envWrites(fake)).toHaveLength(0);
  expect(api.environments.size).toBe(0);
});

it('a_failed_create_or_record_gives_the_claim_back', async () => {
  const { fake, platform, api } = await setup();
  const step = makeStep({ sandbox: 'self_hosted' });
  // The create fails: the claim is given back at once, so the next attempt creates the queue.
  fake.failNext(/^\/v1\/environments$/, 400);
  await expect(syncEnvironment(platform, api, step)).rejects.toMatchObject({ status: 400 });
  expect(api.calls).toContain('releaseEnvironmentClaim envv_1');
  expect(api.creations.size).toBe(0);
  expect(api.environments.size).toBe(0);

  // The create succeeds but the record fails: the queue nobody can find again is deleted, and the claim given back.
  const record = api.recordEnvironment.bind(api);
  api.recordEnvironment = async () => { throw Object.assign(new Error('unavailable'), { status: 503 }); };
  await expect(syncEnvironment(platform, api, step)).rejects.toMatchObject({ status: 503 });
  expect(selfHosted(fake)).toEqual([]);
  expect(fake.requests.filter((r) => r.method === 'DELETE' && r.path.startsWith('/v1/environments/'))).toHaveLength(1);
  expect(api.creations.size).toBe(0);

  api.recordEnvironment = record;
  await expect(syncEnvironment(platform, api, step)).rejects.toMatchObject({ code: 'anthropic.environment_key_required' });
  expect(selfHosted(fake)).toEqual([api.environments.get('envv_1/prov_1')!.ma_environment_id]);
});

const selfHosted = (fake: FakeManagedAgents) => [...fake.environments.entries()]
  .filter(([, environment]) => (environment.config as { type?: string }).type === 'self_hosted').map(([id]) => id);
