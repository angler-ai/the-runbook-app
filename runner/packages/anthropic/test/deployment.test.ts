// The deployed platform (Terraform and Compose set RUNNER_ANTHROPIC_PLATFORM,
// and RUNNER_ANTHROPIC_GOOGLE_PROJECT on google-cloud): a provider of the other
// platform, or a Google Cloud provider in another project, is refused with
// `anthropic.platform_mismatch` by the coordinator and skipped by the sandbox worker.
import { captureLogs } from '@runbook/runner-shared/log';
import { expect, it } from 'vitest';
import { checkProvider, platformPolicy } from '../src/deployment.ts';
import { providerPlatforms } from '../src/provider-keys.ts';
import { servedQueues } from '../src/sandbox-worker/main.ts';
import type { InternalRequest } from '../src/types.ts';

const GOOGLE = { id: 'prov_g', type: 'anthropic-google-cloud' as const, project_id: 'claude-project', workspace_id: 'wrkspc_1' };
const CLAUDE = { id: 'prov_c', type: 'anthropic-api' as const };

it('platform_policy_reads_the_deployed_platform', () => {
  expect(platformPolicy({})).toEqual({});
  expect(platformPolicy({ RUNNER_ANTHROPIC_PLATFORM: 'claude-api' })).toEqual({ platform: 'claude-api' });
  expect(platformPolicy({ RUNNER_ANTHROPIC_PLATFORM: 'google-cloud', RUNNER_ANTHROPIC_GOOGLE_PROJECT: 'claude-project' }))
    .toEqual({ platform: 'google-cloud', googleProject: 'claude-project' });
  expect(() => platformPolicy({ RUNNER_ANTHROPIC_PLATFORM: 'vertex' })).toThrow('RUNNER_ANTHROPIC_PLATFORM');
  expect(() => platformPolicy({ RUNNER_ANTHROPIC_PLATFORM: 'claude-api', RUNNER_ANTHROPIC_GOOGLE_PROJECT: 'p' }))
    .toThrow('RUNNER_ANTHROPIC_GOOGLE_PROJECT');
});

it('check_provider_refuses_the_other_platform_and_another_project', () => {
  // Absent (local development): both platforms.
  expect(() => checkProvider({}, GOOGLE)).not.toThrow();
  expect(() => checkProvider({}, CLAUDE)).not.toThrow();
  expect(() => checkProvider({ platform: 'claude-api' }, CLAUDE)).not.toThrow();
  expect(() => checkProvider({ platform: 'claude-api' }, GOOGLE)).toThrow(expect.objectContaining({ code: 'anthropic.platform_mismatch' }));
  expect(() => checkProvider({ platform: 'google-cloud' }, CLAUDE)).toThrow(expect.objectContaining({ code: 'anthropic.platform_mismatch' }));
  expect(() => checkProvider({ platform: 'google-cloud', googleProject: 'claude-project' }, GOOGLE)).not.toThrow();
  expect(() => checkProvider({ platform: 'google-cloud', googleProject: 'other-project' }, GOOGLE))
    .toThrow(expect.objectContaining({ code: 'anthropic.platform_mismatch' }));
});

it('the_coordinator_refuses_a_provider_of_the_other_platform_before_any_key_or_request', async () => {
  const asked: string[] = [];
  const request = (async (process: string, route: string) => {
    asked.push(`${process} ${route}`);
    if (route === '/internal/anthropic/providers/prov_g') return GOOGLE;
    return { api_key: 'k', endpoint: null };
  }) as InternalRequest;
  const onClaude = providerPlatforms(request, { policy: { platform: 'claude-api' } });
  await expect(onClaude(GOOGLE)).rejects.toMatchObject({ code: 'anthropic.platform_mismatch' });
  // Known only by ID (reattach, retention): described, then refused.
  await expect(onClaude({ id: 'prov_g' })).rejects.toMatchObject({ code: 'anthropic.platform_mismatch' });
  expect((await onClaude(CLAUDE)).kind).toBe('claude-api');
  const onGoogle = providerPlatforms(request, { policy: { platform: 'google-cloud', googleProject: 'claude-project' } });
  // The Claude API key is never released to a Google Cloud deployment.
  const before = asked.length;
  await expect(onGoogle(CLAUDE)).rejects.toMatchObject({ code: 'anthropic.platform_mismatch' });
  expect(asked.slice(before)).toEqual([]);
  await expect(onGoogle({ ...GOOGLE, project_id: 'other-project' })).rejects.toMatchObject({ code: 'anthropic.platform_mismatch' });
  expect((await onGoogle(GOOGLE)).kind).toBe('google-cloud');
});

it('the_sandbox_worker_skips_queues_of_the_other_platform_with_one_warning', () => {
  const claude = { environment_id: 'e1', ma_environment_id: 'env_c', provider_id: 'prov_c' };
  const google = { environment_id: 'e2', ma_environment_id: 'env_g', provider_id: 'prov_g',
    provider_type: 'anthropic-google-cloud' as const, project_id: 'claude-project', workspace_id: 'wrkspc_1' };
  const elsewhere = { ...google, ma_environment_id: 'env_x', project_id: 'other-project' };
  const logs = captureLogs();
  try {
    const warned = new Set<string>();
    expect(servedQueues([claude, google], {}, warned)).toEqual([claude, google]);
    expect(servedQueues([claude, google], { platform: 'claude-api' }, warned)).toEqual([claude]);
    // The next discovery pass skips it again without another warning.
    expect(servedQueues([claude, google], { platform: 'claude-api' }, warned)).toEqual([claude]);
    expect(servedQueues([claude, google, elsewhere], { platform: 'google-cloud', googleProject: 'claude-project' }, warned))
      .toEqual([google]);
    const warnings = logs.lines.filter((line) => line.includes('anthropic.platform_mismatch'));
    expect(warnings).toHaveLength(3);
    expect(warnings.filter((line) => line.includes('env_g'))).toHaveLength(1);
  } finally {
    logs.restore();
  }
});

it('every_anthropic_role_refuses_to_start_with_custom_headers', async () => {
  // The SDK would add these headers (a key, a workspace) to every Managed Agents request.
  const value = 'x-api-key: sk-ant-custom-header-value-0001';
  const before = process.env['ANTHROPIC_CUSTOM_HEADERS'];
  const roles = {
    anthropic: (await import('../src/main.ts')).main,
    'anthropic-retention': (await import('../src/retention.ts')).main,
    'anthropic-sandbox': (await import('../src/sandbox-worker/main.ts')).main,
  };
  process.env['ANTHROPIC_CUSTOM_HEADERS'] = value;
  const logs = captureLogs();
  try {
    for (const [role, main] of Object.entries(roles)) {
      // Refused before anything else is read or started.
      await expect(main(), role).rejects.toMatchObject({ code: 'anthropic.custom_headers_refused' });
    }
  } finally {
    logs.restore();
    if (before === undefined) delete process.env['ANTHROPIC_CUSTOM_HEADERS'];
    else process.env['ANTHROPIC_CUSTOM_HEADERS'] = before;
  }
  // A clear error for each role, never the value.
  expect(logs.lines.filter((line) => line.includes('ANTHROPIC_CUSTOM_HEADERS is set'))).toHaveLength(3);
  expect(logs.text()).not.toContain('sk-ant-custom-header-value-0001');
});
