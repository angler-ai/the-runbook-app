// The platform this deployment runs on (design §8). Terraform and Compose set
// RUNNER_ANTHROPIC_PLATFORM (`claude-api` | `google-cloud`) and, on
// google-cloud, RUNNER_ANTHROPIC_GOOGLE_PROJECT (the Claude project its
// identities have `roles/claude.user` in). A provider of the other platform,
// or a Google Cloud provider in another project, is refused: the coordinator
// fails the step (`anthropic.platform_mismatch`) and the sandbox worker skips
// the queue. Both unset (local development): either platform.
import { createLogger } from '@runbook/runner-shared/log';
import { AnthropicRunnerError, type AnthropicProviderType } from './types.ts';

export type DeployedPlatform = 'claude-api' | 'google-cloud';

export interface PlatformPolicy {
  platform?: DeployedPlatform;
  googleProject?: string;
}

const PROVIDER_TYPES: Record<DeployedPlatform, AnthropicProviderType> = {
  'claude-api': 'anthropic-api',
  'google-cloud': 'anthropic-google-cloud',
};

export function platformPolicy(env: Record<string, string | undefined> = process.env): PlatformPolicy {
  const platform = env['RUNNER_ANTHROPIC_PLATFORM'] || undefined;
  const googleProject = env['RUNNER_ANTHROPIC_GOOGLE_PROJECT'] || undefined;
  if (platform !== undefined && platform !== 'claude-api' && platform !== 'google-cloud') {
    throw new Error('RUNNER_ANTHROPIC_PLATFORM must be claude-api or google-cloud');
  }
  if (googleProject !== undefined && platform !== 'google-cloud') {
    throw new Error('RUNNER_ANTHROPIC_GOOGLE_PROJECT needs RUNNER_ANTHROPIC_PLATFORM=google-cloud');
  }
  return { ...(platform && { platform }), ...(googleProject && { googleProject }) };
}

/** Why the deployment can't serve this provider, or null when it can. */
export function providerMismatch(policy: PlatformPolicy,
  provider: { type?: AnthropicProviderType | undefined; project_id?: string | null | undefined }): string | null {
  if (policy.platform && provider.type !== PROVIDER_TYPES[policy.platform]) {
    return `this Anthropic runner is deployed for ${policy.platform}, and the agent's provider is ${provider.type ?? 'unknown'}`;
  }
  if (policy.googleProject && provider.type === 'anthropic-google-cloud' && provider.project_id !== policy.googleProject) {
    return `this Anthropic runner's Google identity is for project ${policy.googleProject}, not the provider's project ${provider.project_id ?? 'unknown'}`;
  }
  return null;
}

/**
 * The Anthropic runner roles refuse to start with ANTHROPIC_CUSTOM_HEADERS
 * set: the SDK adds its headers to every Managed Agents request, which could
 * carry a key or a workspace to the wrong platform. The value is never logged.
 */
export function refuseCustomHeaders(role: 'anthropic' | 'anthropic-retention' | 'anthropic-sandbox',
  env: Record<string, string | undefined> = process.env): void {
  if (!env['ANTHROPIC_CUSTOM_HEADERS']?.trim()) return;
  createLogger(role, { component: 'deployment' }).error('ANTHROPIC_CUSTOM_HEADERS is set: unset it to start this role. ' +
    'The Anthropic runner refuses it, because every Managed Agents request would carry its headers.');
  throw new AnthropicRunnerError('anthropic.custom_headers_refused',
    'ANTHROPIC_CUSTOM_HEADERS is not allowed in the Anthropic runner roles');
}

export function checkProvider(policy: PlatformPolicy,
  provider: { type?: AnthropicProviderType | undefined; project_id?: string | null | undefined }): void {
  const problem = providerMismatch(policy, provider);
  if (problem) throw new AnthropicRunnerError('anthropic.platform_mismatch', problem);
}
