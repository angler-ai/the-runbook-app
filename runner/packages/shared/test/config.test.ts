import { describe, expect, it } from 'vitest';
import { ConfigError, loadConfig } from '../src/config.ts';

const token = (name: string) => `fake-${name}-`.padEnd(40, 'x');

function vaultEnv(): Record<string, string> {
  return {
    RUNNER_ROLE: 'vault',
    RUNNER_ALLOWED_RUNNER_IDS: 'runner',
    RUNNER_ORG_ID: 'org_test',
    CORE_URL: 'https://core.internal:8443',
    CORE_RELEASE_TOKEN: token('release'),
    RUNNER_DATABASE_URL: 'postgres://runner_vault:pw@db:5432/runner',
    GATEWAY_URL: 'https://gateway:8092',
    RUNNER_TOKEN_API_VAULT: token('api-vault'),
    RUNNER_TOKEN_WORKER_VAULT: token('worker-vault'),
    RUNNER_TOKEN_SANDBOXCTL_VAULT: token('sandboxctl-vault'),
    RUNNER_TOKEN_VAULT_GATEWAY: token('vault-gateway'),
    RUNNER_KEK_PROVIDER: 'local',
    RUNNER_KEK_LOCAL_FILE: '/run/secrets/kek',
  };
}

function problems(fn: () => unknown): string[] {
  try {
    fn();
  } catch (e) {
    if (e instanceof ConfigError) return e.problems;
    throw e;
  }
  throw new Error('expected a ConfigError');
}

describe('loadConfig', () => {
  it('config_lists_all_missing_vars', () => {
    const found = problems(() => loadConfig('vault', { RUNNER_ROLE: 'vault' }));
    for (const name of [
      'RUNNER_ORG_ID',
      'CORE_URL',
      'CORE_RELEASE_TOKEN',
      'RUNNER_DATABASE_URL',
      'GATEWAY_URL',
      'RUNNER_TOKEN_API_VAULT',
      'RUNNER_TOKEN_WORKER_VAULT',
      'RUNNER_TOKEN_VAULT_GATEWAY',
      'RUNNER_KEK_PROVIDER',
    ]) {
      expect(found.some((p) => p.includes(name)), `${name} in ${found.join('; ')}`).toBe(true);
    }
    // One error that names every problem, not the first one only.
    try {
      loadConfig('vault', { RUNNER_ROLE: 'vault' });
    } catch (e) {
      expect((e as Error).message).toContain('RUNNER_ORG_ID');
      expect((e as Error).message).toContain('RUNNER_KEK_PROVIDER');
    }
  });

  it('config_rejects_unknown_kek_provider', () => {
    const env = { ...vaultEnv(), RUNNER_KEK_PROVIDER: 'rot13' };
    expect(problems(() => loadConfig('vault', env)).join('\n')).toMatch(/RUNNER_KEK_PROVIDER.*rot13/);
    const later = { ...vaultEnv(), RUNNER_KEK_PROVIDER: 'aws-kms' };
    expect(problems(() => loadConfig('vault', later)).join('\n')).toMatch(/aws-kms.*not supported/);
  });

  it('loads a complete vault config', () => {
    const config = loadConfig('vault', vaultEnv());
    expect(config.role).toBe('vault');
    expect(config.kek).toEqual({ provider: 'local', file: '/run/secrets/kek' });
    expect(config.inboundTokens.api).toBe(token('api-vault'));
    expect(config.outboundTokens.gateway).toBe(token('vault-gateway'));
    expect(config.listen.port).toBe(8091);
  });

  it('gcp-kms needs its key name', () => {
    const env = { ...vaultEnv(), RUNNER_KEK_PROVIDER: 'gcp-kms' };
    delete (env as Record<string, string | undefined>).RUNNER_KEK_LOCAL_FILE;
    expect(problems(() => loadConfig('vault', env)).join('\n')).toContain('RUNNER_KEK_GCP_KEY');
  });

  it('refuses a role mismatch and short tokens', () => {
    const env = { ...vaultEnv(), RUNNER_ROLE: 'gateway', RUNNER_TOKEN_API_VAULT: 'short' };
    const found = problems(() => loadConfig('vault', env)).join('\n');
    expect(found).toContain('RUNNER_ROLE');
    expect(found).toMatch(/RUNNER_TOKEN_API_VAULT.*32/);
    expect(found).not.toContain('short');
  });

  it('gateway and sandbox-ctl refuse database and key settings', () => {
    const env = {
      RUNNER_ROLE: 'gateway',
      RUNNER_ALLOWED_RUNNER_IDS: 'runner',
      CORE_URL: 'https://core:8443',
      API_URL: 'https://api:8090',
      RUNNER_TOKEN_VAULT_GATEWAY: token('a'),
      RUNNER_TOKEN_WORKER_GATEWAY: token('b'),
      RUNNER_TOKEN_SANDBOXCTL_GATEWAY: token('c'),
      RUNNER_TOKEN_GATEWAY_API: token('d'),
    };
    expect(loadConfig('gateway', env).databaseUrl).toBeUndefined();
    const found = problems(() =>
      loadConfig('gateway', { ...env, RUNNER_DATABASE_URL: 'postgres://x', RUNNER_KEK_PROVIDER: 'local' }),
    ).join('\n');
    expect(found).toMatch(/RUNNER_DATABASE_URL must not be set/);
    expect(found).toMatch(/RUNNER_KEK_PROVIDER must not be set/);
  });

  it('never echoes token values in problems', () => {
    const env = { ...vaultEnv(), CORE_URL: 'not a url', RUNNER_TOKEN_WORKER_VAULT: 'tiny-secret' };
    const found = problems(() => loadConfig('vault', env)).join('\n');
    expect(found).not.toContain('tiny-secret');
  });

  it('requires https for CORE_URL unless RUNNER_INSECURE_CORE_HTTP=true', () => {
    const env = { ...vaultEnv(), CORE_URL: 'http://core.internal:8080' };
    expect(problems(() => loadConfig('vault', env)).join('\n')).toMatch(/CORE_URL must use https:/);
    // The internal-HTTP flag never relaxes the core's URL.
    expect(problems(() => loadConfig('vault', { ...env, RUNNER_INSECURE_INTERNAL_HTTP: 'true' })).join('\n')).toMatch(
      /CORE_URL must use https:/,
    );
    expect(loadConfig('vault', { ...env, RUNNER_INSECURE_CORE_HTTP: 'true' }).coreUrl).toBe('http://core.internal:8080');
  });

  it('requires https for internal URLs unless RUNNER_INSECURE_INTERNAL_HTTP=true', () => {
    const env = { ...vaultEnv(), GATEWAY_URL: 'http://gateway:8092' };
    expect(problems(() => loadConfig('vault', env)).join('\n')).toMatch(/GATEWAY_URL must use https:/);
    expect(problems(() => loadConfig('vault', { ...env, RUNNER_INSECURE_INTERNAL_HTTP: 'false' })).join('\n')).toMatch(
      /GATEWAY_URL must use https:/,
    );
    // The core flag doesn't relax internal URLs.
    expect(problems(() => loadConfig('vault', { ...env, RUNNER_INSECURE_CORE_HTTP: 'true' })).join('\n')).toMatch(
      /GATEWAY_URL must use https:/,
    );
    expect(loadConfig('vault', { ...env, RUNNER_INSECURE_INTERNAL_HTTP: 'true' }).urls.gateway).toBe('http://gateway:8092');
  });

  it('refuses insecure-http flags other than true or false', () => {
    const env = { ...vaultEnv(), RUNNER_INSECURE_INTERNAL_HTTP: 'yes', RUNNER_INSECURE_CORE_HTTP: '1' };
    const found = problems(() => loadConfig('vault', env)).join('\n');
    expect(found).toMatch(/RUNNER_INSECURE_INTERNAL_HTTP must be true or false/);
    expect(found).toMatch(/RUNNER_INSECURE_CORE_HTTP must be true or false/);
  });
});

it('caps the JWKS hard age at 24 hours during config load', () => {
  expect(() => loadConfig('vault', { ...vaultEnv(), RUNNER_JWKS_MAX_AGE_SECONDS: '86400' })).not.toThrow();
  expect(problems(() => loadConfig('vault', { ...vaultEnv(), RUNNER_JWKS_MAX_AGE_SECONDS: '86401' })))
    .toContain('RUNNER_JWKS_MAX_AGE_SECONDS must be an integer from 1 to 86400');
});

function apiEnv(): Record<string, string> {
  return {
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
  };
}

describe('runner list', () => {
  const native = { id: 'rn_native', group_id: 'rg_native', kind: 'native', worker_url: 'https://worker:8094', capacity: 4 };
  const anthropic = { id: 'rn_anthropic', group_id: 'rg_anthropic', kind: 'anthropic', worker_url: 'https://anthropic:8095', capacity: 20 };
  const twoRunners = () => ({
    ...apiEnv(),
    RUNNER_RUNNERS: JSON.stringify([native, anthropic]),
    RUNNER_WORKER_API_TOKENS: JSON.stringify({ rn_native: token('worker-api') }),
    RUNNER_TOKEN_ANTHROPIC_API: token('anthropic-api'),
    RUNNER_TOKEN_ANTHROPIC_SANDBOX_API: token('anthropic-sandbox-api'),
  });

  it('uses a distinct API-to-gateway credential on the private gateway address', () => {
    const api = loadConfig('api', { ...twoRunners(), RUNNER_DECISION_GATEWAY_URL: 'https://gateway:8092' });
    const gateway = loadConfig('gateway', {
      RUNNER_ROLE: 'gateway', CORE_URL: 'https://core:8443', API_URL: 'https://api:8090',
      RUNNER_ALLOWED_RUNNER_IDS: 'runner', RUNNER_TOKEN_GATEWAY_API: token('gateway-api'),
      RUNNER_TOKEN_VAULT_GATEWAY: token('a'), RUNNER_TOKEN_WORKER_GATEWAY: token('b'),
      RUNNER_TOKEN_SANDBOXCTL_GATEWAY: token('c'),
    });
    expect(api.urls.gateway).toBe('https://gateway:8092');
    expect(api.outboundTokens.gateway).toBeTruthy();
    expect(api.outboundTokens.gateway).toBe(gateway.inboundTokens.api);
    expect(api.outboundTokens.gateway).not.toBe(gateway.outboundTokens.api);
  });

  it('runners_from_json', () => {
    const config = loadConfig('api', twoRunners());
    expect(config.runners).toEqual([native, anthropic]);
    // Workers authenticate per runner; the coordinator has its own process token.
    expect(config.runnerIds).toEqual(['rn_native']);
    expect(config.anthropicRunnerId).toBe('rn_anthropic');
    expect(config.inboundTokens.anthropic).toBe(token('anthropic-api'));
    expect(config.inboundTokens['anthropic-sandbox']).toBe(token('anthropic-sandbox-api'));
    // Without the coordinator's tokens the list is refused.
    const env = twoRunners();
    delete (env as Record<string, string | undefined>).RUNNER_TOKEN_ANTHROPIC_API;
    expect(problems(() => loadConfig('api', env)).join('\n')).toContain('RUNNER_TOKEN_ANTHROPIC_API');
  });

  it('legacy_single_runner_env', () => {
    const config = loadConfig('api', {
      ...apiEnv(), RUNNER_ALLOWED_RUNNER_IDS: 'runner', RUNNER_WORKER_API_TOKENS: JSON.stringify({ runner: token('w') }),
      RUNNER_GKE_WORKER_URL: 'http://worker:8094', RUNNER_INSTALL_WORKER_CAPACITY: '2',
    });
    expect(config.runners).toEqual([{ id: 'runner', group_id: '', kind: 'native', worker_url: 'http://worker:8094', capacity: 2 }]);
    expect(config.runnerIds).toEqual(['runner']);
    expect(config.anthropicRunnerId).toBeUndefined();
    expect(config.inboundTokens.anthropic).toBeUndefined();
    // The old single-runner refusal, now at config load.
    expect(problems(() => loadConfig('api', {
      ...apiEnv(), RUNNER_ALLOWED_RUNNER_IDS: 'one,two', RUNNER_GKE_WORKER_URL: 'http://worker:8094',
      RUNNER_INSTALL_WORKER_CAPACITY: '2', RUNNER_WORKER_API_TOKENS: JSON.stringify({ one: token('1'), two: token('2') }),
    })).join('\n')).toMatch(/RUNNER_GKE_WORKER_URL/);
    expect(problems(() => loadConfig('api', {
      ...apiEnv(), RUNNER_ALLOWED_RUNNER_IDS: 'runner', RUNNER_GKE_WORKER_URL: 'http://worker:8094',
      RUNNER_INSTALL_WORKER_CAPACITY: '0', RUNNER_WORKER_API_TOKENS: JSON.stringify({ runner: token('w') }),
    })).join('\n')).toMatch(/RUNNER_INSTALL_WORKER_CAPACITY/);
  });

  it('rejects_two_native_entries_with_one_worker_url', () => {
    const env = {
      ...twoRunners(),
      RUNNER_RUNNERS: JSON.stringify([native, { ...native, id: 'rn_second', group_id: 'rg_second' }]),
      RUNNER_WORKER_API_TOKENS: JSON.stringify({ rn_native: token('1'), rn_second: token('2') }),
    };
    expect(problems(() => loadConfig('api', env)).join('\n')).toMatch(/RUNNER_RUNNERS/);
  });

  it('rejects_an_anthropic_runner_in_a_native_group', () => {
    // A group is single-kind (design §5.2): the Anthropic runner gets its own group.
    const env = { ...twoRunners(), RUNNER_RUNNERS: JSON.stringify([native, { ...anthropic, group_id: native.group_id }]) };
    expect(problems(() => loadConfig('api', env)).join('\n')).toMatch(/RUNNER_RUNNERS.*own group/);
  });

  it('refuses a malformed runner list and mixing it with the legacy variables', () => {
    for (const runners of [
      'not json', '[]', JSON.stringify([{ ...native, kind: 'other' }]), JSON.stringify([{ ...native, capacity: 0 }]),
      JSON.stringify([native, native]), JSON.stringify([anthropic, { ...anthropic, id: 'rn_more', worker_url: undefined }]),
      JSON.stringify([{ ...native, worker_url: 'https://user:pw@worker' }]), JSON.stringify([{ ...native, extra: 1 }]),
    ]) {
      expect(problems(() => loadConfig('api', { ...twoRunners(), RUNNER_RUNNERS: runners })).join('\n'), runners)
        .toMatch(/RUNNER_RUNNERS/);
    }
    expect(problems(() => loadConfig('api', { ...twoRunners(), RUNNER_ALLOWED_RUNNER_IDS: 'rn_native' })).join('\n'))
      .toMatch(/RUNNER_ALLOWED_RUNNER_IDS/);
    expect(problems(() => loadConfig('api', { ...twoRunners(), RUNNER_GKE_WORKER_URL: 'https://worker:8094' })).join('\n'))
      .toMatch(/RUNNER_GKE_WORKER_URL/);
  });

  it('the coordinator and sandbox worker have no database and their own tokens', () => {
    const coordinator = {
      RUNNER_ROLE: 'anthropic', CORE_URL: 'https://core:8443', CORE_CLAIM_TOKEN: token('claim'),
      RUNNER_ID: 'rn_anthropic', RUNNER_GROUP_ID: 'rg_anthropic',
      API_URL: 'https://api:8094', VAULT_URL: 'https://vault:8091', GATEWAY_URL: 'https://gateway:8092',
      SANDBOX_CTL_URL: 'https://sandbox-ctl:8093',
      RUNNER_TOKEN_ANTHROPIC_API: token('a-api'), RUNNER_TOKEN_ANTHROPIC_VAULT: token('a-vault'),
      RUNNER_TOKEN_ANTHROPIC_GATEWAY: token('a-gateway'), RUNNER_TOKEN_ANTHROPIC_SANDBOXCTL: token('a-sandboxctl'),
      RUNNER_TOKEN_API_ANTHROPIC: token('api-a'), RUNNER_TOKEN_ANTHROPIC_SANDBOX_ANTHROPIC: token('as-a'),
    };
    const config = loadConfig('anthropic', coordinator);
    expect(config).toMatchObject({ runnerId: 'rn_anthropic', groupId: 'rg_anthropic', coreToken: token('claim') });
    expect(config.outboundTokens).toEqual({ api: token('a-api'), vault: token('a-vault'), gateway: token('a-gateway'),
      'sandbox-ctl': token('a-sandboxctl') });
    expect(config.inboundTokens).toEqual({ api: token('api-a'), 'anthropic-sandbox': token('as-a') });
    expect(problems(() => loadConfig('anthropic', { ...coordinator, RUNNER_DATABASE_URL: 'postgres://x' })).join('\n'))
      .toMatch(/RUNNER_DATABASE_URL must not be set/);

    const sandbox = {
      RUNNER_ROLE: 'anthropic-sandbox', CORE_URL: 'https://core:8443', API_URL: 'https://api:8094',
      ANTHROPIC_URL: 'https://anthropic:8095', VAULT_URL: 'https://vault:8091',
      RUNNER_TOKEN_ANTHROPIC_SANDBOX_VAULT: token('as-vault'),
      RUNNER_TOKEN_ANTHROPIC_SANDBOX_API: token('as-api'), RUNNER_TOKEN_ANTHROPIC_SANDBOX_ANTHROPIC: token('as-a'),
    };
    const worker = loadConfig('anthropic-sandbox', sandbox);
    expect(worker.anthropicSandboxConcurrency).toBe(8);
    expect(loadConfig('anthropic-sandbox', { ...sandbox, RUNNER_ANTHROPIC_SANDBOX_CONCURRENCY: '2' })
      .anthropicSandboxConcurrency).toBe(2);
    expect(problems(() => loadConfig('anthropic-sandbox', { ...sandbox, RUNNER_ANTHROPIC_SANDBOX_CONCURRENCY: '0' })))
      .toContain('RUNNER_ANTHROPIC_SANDBOX_CONCURRENCY must be a positive integer');
    expect(worker.outboundTokens).toEqual({ api: token('as-api'), anthropic: token('as-a'), vault: token('as-vault') });
    expect(worker.urls).toEqual({ api: 'https://api:8094', anthropic: 'https://anthropic:8095', vault: 'https://vault:8091' });
    expect(problems(() => loadConfig('anthropic-sandbox', { ...sandbox, CORE_CLAIM_TOKEN: token('claim') })).join('\n'))
      .toMatch(/CORE_CLAIM_TOKEN must not be set/);
  });

  it('vault and gateway map the coordinator to its runner', () => {
    const gateway = loadConfig('gateway', {
      RUNNER_ROLE: 'gateway', CORE_URL: 'https://core:8443', API_URL: 'https://api:8090',
      RUNNER_RUNNERS: JSON.stringify([native, anthropic]),
      RUNNER_TOKEN_VAULT_GATEWAY: token('a'), RUNNER_TOKEN_WORKER_GATEWAY: token('b'),
      RUNNER_TOKEN_SANDBOXCTL_GATEWAY: token('c'), RUNNER_TOKEN_GATEWAY_API: token('d'),
      RUNNER_TOKEN_ANTHROPIC_GATEWAY: token('e'),
    });
    // One native runner: the worker keeps its single process token (no per-runner map).
    expect(gateway.runnerIds).toEqual(['rn_native']);
    expect(gateway.workerTokens).toBeUndefined();
    expect(gateway.inboundTokens.anthropic).toBe(token('e'));
    expect(gateway.anthropicRunnerId).toBe('rn_anthropic');
  });
});
