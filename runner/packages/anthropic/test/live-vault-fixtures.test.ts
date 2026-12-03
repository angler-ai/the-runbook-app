// Anthropic vault storage as recorded live (Task 19,
// test/fixtures/{claude-api,google-cloud}/live-vault-*, scrubbed): the vault and
// credential shapes the vault process reads, the MCP events of a session that
// reaches a server through Anthropic's proxy (allow and deny), what a cloud
// sandbox saw of an environment-variable secret, and the vault directory
// runner-api built at each stage. The fake Managed Agents server reproduces the
// shapes.
import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents } from '../test-utils/fake-ma.ts';
import { loadFixture, scrubEvents, type FixtureEvent } from '../test-utils/fixtures.ts';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

async function fakeClient() {
  const fake = new FakeManagedAgents();
  fakes.push(fake);
  return { fake, client: new Anthropic({ apiKey: 'test', baseURL: await fake.start(), maxRetries: 0 }) };
}

type Json = Record<string, unknown>;
const json = (platform: string, name: string) => JSON.parse(readFileSync(fileURLToPath(new URL(`./fixtures/${platform}/${name}.json`,
  import.meta.url)), 'utf8')) as Json;
const keys = (value: unknown) => Object.keys((value ?? {}) as Json).sort();
const firstOf = (events: FixtureEvent[], type: string, where: (event: Json) => boolean = () => true) =>
  events.find((event) => event.type === type && where(event as Json)) as Json | undefined;
const text = (event: Json | undefined) => ((event?.['content'] ?? []) as { text?: string }[]).map((block) => block.text ?? '').join('');
const waitFor = async (check: () => Promise<boolean>, label: string) => {
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline) {
    if (await check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
};

it('scrub_replaces_vault_credential_ids', () => {
  const [credential] = scrubEvents([{ id: 'vcrd_011D6MgvnuBKkkV7KVEMMRgU', type: 'vault_credential', vault_id: 'vlt_011Chf2Qru5jUrvy' }]);
  expect(credential).toEqual({ id: 'vcrd_0001', type: 'vault_credential', vault_id: 'vlt_0001' });
});

for (const platform of ['claude-api', 'google-cloud']) {
  it(`live_vault_credentials_have_the_shapes_the_vault_reads (${platform})`, async () => {
    // Live: a Runbook-owned vault and the two credential types it writes. Secrets are never returned; the MCP server
    // URL comes back normalized.
    const env = json(platform, 'live-vault-env-credential');
    const mcp = json(platform, 'live-vault-mcp-credential')['stored'] as Json;
    const vault = env['vault'] as Json;
    const stored = env['stored'] as Json;
    expect(vault).toMatchObject({ type: 'vault', display_name: 'runbook-pr_live-default', archived_at: null,
      metadata: { runbook_managed: 'true', runbook_project_id: 'pr_live', runbook_vault_name: 'default' } });
    expect(stored).toMatchObject({ type: 'vault_credential', vault_id: vault['id'], auth: { type: 'environment_variable',
      secret_name: 'RB_LIVE_TOKEN', networking: { type: 'limited', allowed_hosts: ['postman-echo.com'] },
      injection_location: { header: true, body: false } } });
    expect(mcp).toMatchObject({ type: 'vault_credential', auth: { type: 'static_bearer', mcp_server_url: 'https://docs.mcp.cloudflare.com/mcp' } });
    for (const credential of [stored, mcp]) {
      expect(JSON.stringify(credential)).not.toMatch(/secret_value|"token"/);
      expect(keys(credential['metadata'])).toEqual(['runbook_credential_id']);
    }

    // The fake answers the same creates with the same fields.
    const { client } = await fakeClient();
    const made = await client.beta.vaults.create({ display_name: 'runbook-pr_live-default', metadata: { runbook_managed: 'true' } });
    const fakeEnv = await client.beta.vaults.credentials.create(made.id, { display_name: 'live env',
      metadata: { runbook_credential_id: 'cr_1' }, auth: { type: 'environment_variable', secret_name: 'RB_LIVE_TOKEN',
        secret_value: 'fake-secret-value-0000', networking: { type: 'limited', allowed_hosts: ['postman-echo.com'] },
        injection_location: { header: true, body: false } } });
    const fakeMcp = await client.beta.vaults.credentials.create(made.id, { display_name: 'live mcp',
      metadata: { runbook_credential_id: 'cr_2' }, auth: { type: 'static_bearer', mcp_server_url: 'https://Docs.MCP.cloudflare.com/mcp/',
        token: 'fake-bearer-value-0000' } });
    expect(keys(made)).toEqual(keys(vault));
    expect(keys(fakeEnv)).toEqual(keys(stored));
    expect(keys(fakeEnv.auth)).toEqual(keys(stored['auth']));
    expect(keys(fakeMcp)).toEqual(keys(mcp));
    expect(fakeMcp.auth).toEqual(mcp['auth']);
  });

  it(`live_vault_mcp_ask_is_paused_then_confirmed (${platform})`, async () => {
    // Live: the read tool ran unasked (always_allow); the write tool asked, the session paused on it
    // (`requires_action`), and only then was the confirmation processed, followed by the call's result.
    for (const [name, result] of [['live-vault-mcp-allow-session', 'allow'], ['live-vault-mcp-deny-session', 'deny']] as const) {
      const live = loadFixture(platform, name);
      const read = firstOf(live, 'agent.mcp_tool_use', (event) => event['name'] === 'search_cloudflare_documentation');
      expect(read, name).toMatchObject({ mcp_server_name: 'cloudflare-docs', evaluated_permission: 'allow', evaluation: { type: 'always_allow' } });
      const ask = firstOf(live, 'agent.mcp_tool_use', (event) => event['name'] === 'migrate_pages_to_workers_guide')!;
      expect(ask).toMatchObject({ evaluated_permission: 'ask', evaluation: { type: 'always_ask' } });
      const at = (event: Json | undefined) => live.indexOf(event as FixtureEvent);
      const pause = firstOf(live, 'session.status_idle', (event) =>
        ((event['stop_reason'] as { event_ids?: string[] } | undefined)?.event_ids ?? []).includes(String(ask['id'])));
      const confirmation = firstOf(live, 'user.tool_confirmation')!;
      const answer = firstOf(live, 'agent.mcp_tool_result', (event) => event['mcp_tool_use_id'] === ask['id'])!;
      expect(confirmation).toMatchObject({ tool_use_id: ask['id'], result });
      expect(at(ask)).toBeLessThan(at(pause));
      expect(at(pause)).toBeLessThan(at(confirmation));
      expect(at(confirmation)).toBeLessThan(at(answer));
      expect(answer['is_error']).toBe(result === 'deny');
      if (result === 'deny') {
        expect(confirmation['deny_message']).toBe("This step doesn't allow writes through cloudflare-docs.");
        // The denial reaches the agent in the API's own words, with Runbook's reason.
        expect(text(answer)).toBe('Permission to use mcp__cloudflare-docs__migrate_pages_to_workers_guide has been rejected. ' +
          "Rejection message: This step doesn't allow writes through cloudflare-docs.");
      }
    }
  });

  it(`fake_mcp_events_have_the_live_shapes (${platform})`, async () => {
    const live = loadFixture(platform, 'live-vault-mcp-deny-session');
    const { fake, client } = await fakeClient();
    const agent = await client.beta.agents.create({ name: 'MCP agent', model: 'claude-haiku-5-5',
      mcp_servers: [{ type: 'url', name: 'cloudflare-docs', url: 'https://docs.mcp.cloudflare.com/mcp' }],
      tools: [{ type: 'mcp_toolset', mcp_server_name: 'cloudflare-docs', default_config: { enabled: false,
        permission_policy: { type: 'always_ask' } }, configs: [
        { name: 'search_cloudflare_documentation', enabled: true, permission_policy: { type: 'always_allow' } },
        { name: 'migrate_pages_to_workers_guide', enabled: true, permission_policy: { type: 'always_ask' } }] }] });
    const environment = await client.beta.environments.create({ name: 'Fake env', config: { type: 'cloud' } as never });
    fake.script('*', [{ mcpToolUse: { server: 'cloudflare-docs', name: 'search_cloudflare_documentation', input: { query: 'kv' } } },
      { mcpToolUse: { server: 'cloudflare-docs', name: 'migrate_pages_to_workers_guide', input: {} } }, { end: 'end_turn' }]);
    const session = await client.beta.sessions.create({ agent: { type: 'agent', id: agent.id, version: 1 },
      environment_id: environment.id, initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'go' }] }] });
    const events = async () => {
      const all: FixtureEvent[] = [];
      for await (const event of client.beta.sessions.events.list(session.id, { limit: 1000 })) all.push(event as unknown as FixtureEvent);
      return all;
    };
    await waitFor(async () => (await events()).some((event) => event.type === 'session.status_idle'), 'the pause');
    const ask = firstOf(await events(), 'agent.mcp_tool_use', (event) => event['evaluated_permission'] === 'ask')!;
    await client.beta.sessions.events.send(session.id, { events: [{ type: 'user.tool_confirmation', tool_use_id: String(ask['id']),
      result: 'deny', deny_message: "This step doesn't allow writes through cloudflare-docs." }] });
    await waitFor(async () => (await events()).filter((event) => event.type === 'agent.mcp_tool_result').length === 2, 'the denial');
    const faked = scrubEvents(await events());
    for (const type of ['agent.mcp_tool_use', 'agent.mcp_tool_result', 'user.tool_confirmation']) {
      expect(keys(firstOf(faked, type)), type).toEqual(keys(firstOf(live, type)));
    }
    const denied = (all: FixtureEvent[]) => text(firstOf(all, 'agent.mcp_tool_result', (event) => event['is_error'] === true));
    expect(denied(faked)).toBe(denied(live));
  });

  it(`live_vault_env_secret_reached_only_its_host (${platform})`, () => {
    // Live: the bash call printed SHA-256 prefixes and lengths of what the sandbox held (ENV) and of the header each echo
    // host received. The allowed host got the secret (another value, 32 characters); the other host got the
    // placeholder the sandbox holds.
    const live = loadFixture(platform, 'live-vault-env-session');
    const bash = firstOf(live, 'agent.tool_use', (event) => event['name'] === 'bash')!;
    expect(bash).toMatchObject({ evaluated_permission: 'allow', evaluation: { type: 'always_allow' } });
    const output = text(firstOf(live, 'agent.tool_result', (event) => event['tool_use_id'] === bash['id']));
    const line = (label: string) => new RegExp(`^${label} ([0-9a-f]{16}) (\\d+)$`, 'm').exec(output)?.slice(1);
    const [envHash, envLength] = line('ENV')!;
    expect(line('OTHER')).toEqual([envHash, envLength]);
    const [allowedHash, allowedLength] = line('ALLOWED')!;
    expect(allowedHash).not.toBe(envHash);
    expect(Number(allowedLength)).toBe(32); // The fake secret: a fixed prefix and 24 hex characters.
    expect(Number(envLength)).toBeGreaterThan(0);
  });

  it(`live_vault_directory_follows_the_project_vaults (${platform})`, () => {
    // What runner-api sent the core for the project's publish check: linked and owned vaults by name, each credential's
    // key typed and scoped to the provider; an archived vault drops out.
    const directory = json(platform, 'live-vault-directory') as Record<string, { name: string; keys: string[] }[]>;
    const names = (stage: string) => directory[stage]!.map(({ name }) => name);
    expect(names('with_linked')).toEqual(['console-run', 'default']);
    expect(names('with_extra')).toEqual(['default', 'extra']);
    expect(names('extra_archived')).toEqual(['default']);
    expect(directory['with_extra']![0]!.keys).toEqual(['prov_lvault_run:mcp_server_url:https://docs.mcp.cloudflare.com/mcp',
      'prov_lvault_run:secret_name:RB_LIVE_TOKEN']);
    expect(directory['with_linked']![0]!.keys).toEqual(['prov_lvault_run:mcp_server_url:https://linked.example.com/mcp']);
  });
}
