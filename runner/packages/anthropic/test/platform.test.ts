import { afterEach, expect, it } from 'vitest';
import { FakeManagedAgents } from '@runbook/runner-anthropic/test-utils/fake-ma';
import { claudeApiPlatform, platformFor } from '@runbook/runner-anthropic/platform';
import { AnthropicRunnerError } from '@runbook/runner-anthropic/types';

const fakes: FakeManagedAgents[] = [];
afterEach(async () => {
  await Promise.all(fakes.splice(0).map((fake) => fake.stop()));
});

it('claude_api_platform_reaches_managed_agents_with_the_beta_header', async () => {
  const fake = new FakeManagedAgents();
  fakes.push(fake);
  const platform = claudeApiPlatform({ apiKey: 'test-key', baseURL: await fake.start(), environmentKey: 'env-key' });
  expect(platform.kind).toBe('claude-api');
  expect(platform.client()).toBe(platform.client());
  const agent = await platform.client().beta.agents.create({ name: 'a', model: 'claude-haiku-5-5' });
  expect(agent.version).toBe(1);
  const sent = fake.requests.at(-1)!;
  expect(sent.headers['anthropic-beta']).toContain('managed-agents-2026-04-01');
  expect(sent.headers['authorization']).toBe('[redacted]');
  expect(platform.workAuth()).toEqual({ kind: 'environment-key', key: 'env-key' });
});

it('work_auth_without_an_environment_key_fails', () => {
  const platform = claudeApiPlatform({ apiKey: 'test-key', baseURL: 'http://127.0.0.1:1' });
  expect(() => platform.workAuth()).toThrow(expect.objectContaining({ code: 'anthropic.environment_key_missing' }));
});

it('platform_for_picks_the_platform_from_the_provider_type', () => {
  const google = { id: 'prov_g', type: 'anthropic-google-cloud' as const, project_id: 'p', workspace_id: 'wrkspc_1' };
  expect(platformFor(google, { tokenProvider: async () => 'google-token' }).kind).toBe('google-cloud');
  expect(() => platformFor({ ...google, workspace_id: undefined }, {}))
    .toThrow(expect.objectContaining({ code: 'anthropic.provider_incomplete' }));
  const api = platformFor({ id: 'prov_1', type: 'anthropic-api', credential_id: 'cred_1' }, { apiKey: 'k' });
  expect(api.kind).toBe('claude-api');
  expect(() => platformFor({ id: 'prov_1', type: 'anthropic-api', credential_id: 'cred_1' }, {}))
    .toThrow(expect.objectContaining({ code: 'anthropic.api_key_missing' }));
  expect(() => platformFor({ id: 'prov_x', type: 'openai' as never }, {})).toThrow(AnthropicRunnerError);
});
