import type pg from 'pg';
import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '@runbook/runner-shared/config';
import type { UserAssertionClaims } from '@runbook/runner-shared/contracts/core';
import { matchPublicRoute } from '@runbook/runner-shared/contracts/public';
import { publicResources } from '../src/resources/public.ts';

const token = (name: string) => `fake-${name}-`.padEnd(40, 'x');
const apiEnv = (presets?: string): Record<string, string> => ({
  RUNNER_ROLE: 'api',
  RUNNER_ORG_ID: 'org_test',
  CORE_URL: 'https://core.internal:8443',
  CORE_DIRECTORY_TOKEN: token('directory'),
  RUNNER_DATABASE_URL: 'postgres://runner_api:pw@db:5432/runner',
  RUNNER_SCHEDULER_DATABASE_URL: 'postgres://runner_scheduler:pw@db:5432/runner',
  RUNNER_METRICS_TOKEN: token('metrics'),
  VAULT_URL: 'https://vault:8091',
  RUNNER_TOKEN_API_VAULT: token('api-vault'),
  RUNNER_TOKEN_GATEWAY_API: token('gateway-api'),
  RUNNER_TOKEN_SANDBOXCTL_API: token('sandboxctl-api'),
  RUNNER_ALLOWED_RUNNER_IDS: 'runner',
  RUNNER_WORKER_API_TOKENS: JSON.stringify({ runner: token('worker-api') }),
  ...(presets !== undefined && { RUNNER_CONNECTION_PRESETS: presets }),
});

function problems(env: Record<string, string>): string[] {
  try {
    loadConfig('api', env);
  } catch (error) {
    if (error instanceof ConfigError) return error.problems;
    throw error;
  }
  return [];
}

const internal = {
  name: 'Internal data',
  url: 'https://mcp.example.com/mcp',
  auth: 'oauth',
  description: 'Company data tools',
  oauth: { scopes: ['openid', 'email'], extra_parameters: { access_type: 'offline', prompt: 'consent' } },
  default_label: 'read',
};

describe('connection presets', () => {
  it('connection_presets_env_validates_and_serves', async () => {
    // Unset and empty mean no install presets.
    expect(loadConfig('api', apiEnv()).connectionPresets).toEqual([]);
    expect(loadConfig('api', apiEnv('[]')).connectionPresets).toEqual([]);
    const config = loadConfig('api', apiEnv(JSON.stringify([internal, { name: 'Wiki', url: 'https://wiki.example.com/mcp', auth: 'none' }])));
    expect(config.connectionPresets).toEqual([internal, { name: 'Wiki', url: 'https://wiki.example.com/mcp', auth: 'none' }]);
    // Terraform writes unset optional attributes as null.
    expect(loadConfig('api', apiEnv(JSON.stringify([{ name: 'Wiki', url: 'https://wiki.example.com/mcp', auth: 'oauth',
      description: null, default_label: null, oauth: { scopes: null, extra_parameters: { prompt: 'consent' } } }]))).connectionPresets)
      .toEqual([{ name: 'Wiki', url: 'https://wiki.example.com/mcp', auth: 'oauth', oauth: { extra_parameters: { prompt: 'consent' } } }]);

    // Every invalid shape is refused at startup with a message naming the variable.
    const invalid: unknown[] = [
      'not json',
      { name: 'One' },
      [{ ...internal, url: 'http://mcp.example.com/mcp' }],
      [{ ...internal, url: 'https://user:pw@mcp.example.com/mcp' }],
      [{ ...internal, url: 'https://mcp.example.com/mcp#fragment' }],
      [{ ...internal, name: '' }],
      [{ ...internal, auth: 'basic' }],
      [{ ...internal, default_label: 'admin' }],
      [{ ...internal, extra: true }],
      [{ ...internal, oauth: { scopes: ['has space'] } }],
      [{ ...internal, oauth: { extra_parameters: { client_secret: 'x' } } }],
      [{ ...internal, oauth: { unknown: [] } }],
      [{ ...internal, auth: 'bearer' }],
      [internal, { ...internal, url: 'https://other.example.com/mcp' }],
    ];
    for (const value of invalid) {
      const found = problems(apiEnv(typeof value === 'string' ? value : JSON.stringify(value)));
      expect(found.join('\n'), JSON.stringify(value)).toContain('RUNNER_CONNECTION_PRESETS');
    }

    // The startup problem names the failing entry and why.
    const reason = (value: unknown) => problems(apiEnv(JSON.stringify(value))).join('\n');
    expect(reason([internal, { ...internal, name: 'Second', url: 'http://mcp.example.com/two' }]))
      .toContain('RUNNER_CONNECTION_PRESETS entry 2 ("Second"): url must be an https URL');
    expect(reason([{ ...internal, auth: 'basic' }]))
      .toContain('entry 1 ("Internal data"): auth must be oauth, bearer or none');
    expect(reason([{ ...internal, oauth: { extra_parameters: { client_secret: 'x' } } }]))
      .toContain('entry 1 ("Internal data"): oauth.extra_parameters allows only prompt, access_type and login_hint');
    expect(reason([internal, { ...internal, url: 'https://other.example.com/mcp' }]))
      .toContain('entry 2 ("Internal data"): the name is already used by entry 1');
    expect(problems(apiEnv('not json')).join('\n')).toContain('RUNNER_CONNECTION_PRESETS is not valid JSON');

    // Served on a public runner route that needs runner:read.
    expect(matchPublicRoute('GET', '/runner/v1/presets')?.scope).toBe('runner:read');
    const handle = publicResources({} as pg.Pool, config, async () => undefined);
    const claims: UserAssertionClaims = {
      aud: 'runner:install', iss: 'core', jti: 'test', iat: 0, exp: 60, org_id: 'org_test', user_id: 'human',
      org_role: 'member', principal: 'human', project_roles: {}, scopes: ['runner:read'], htm: 'GET', htu: '', bh: '',
    };
    const served = await handle({ method: 'GET', target: '/runner/v1/presets', claims, body: undefined });
    expect(served.body).toEqual({ items: config.connectionPresets });
    await expect(handle({ method: 'GET', target: '/runner/v1/presets', claims: { ...claims, scopes: [] }, body: undefined }))
      .rejects.toMatchObject({ status: 403 });
  });
});
