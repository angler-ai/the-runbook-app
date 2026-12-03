// Proactive sync of self-hosted queues (design §6.3). The Claude Console
// generates an environment key only for a Managed Agents environment that
// already exists, so the coordinator creates a self-hosted environment's queue
// as soon as an active agent of its group runs in it, rather than when a step
// first runs there. runner-api lists those environments (resolved like the
// `anthropic_self_hosted_queue_releases` view) and hands out one creation
// claim per environment and provider, so replicas racing create one queue.
// A queue still waiting for its key is checked too: an archived or missing
// one is replaced (and needs a new key), so the owner never waits on a key
// that can't be generated. The Claude API key comes from the provider-key route.
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import { ensureEnvironment, environmentHash } from './environments.ts';
import type { PlatformResolver } from './session.ts';
import { AnthropicRunnerError, type AnthropicApi } from './types.ts';

const log = createLogger('anthropic', { component: 'environment-sync' });

export const ENVIRONMENT_SYNC_INTERVAL_MS = 60_000;
const SELF_HOSTED = { type: 'self_hosted' } as const;
const SELF_HOSTED_HASH = environmentHash(SELF_HOSTED);

export interface EnvironmentSyncDeps {
  api: Pick<AnthropicApi, 'pendingEnvironments' | 'claimEnvironment' | 'recordEnvironment' | 'audit'>;
  /** The Claude API platform for a provider (the coordinator's provider-key resolver). */
  platform: PlatformResolver;
  signal?: AbortSignal;
}

/** One pass over the pending environments. A queue that waits for its key is the expected outcome. */
export async function syncSelfHostedEnvironments(deps: EnvironmentSyncDeps): Promise<void> {
  let pending;
  try {
    pending = await deps.api.pendingEnvironments();
  } catch (error) {
    log.warn('pending environment list failed', errorFields(error));
    return;
  }
  for (const row of pending) {
    if (deps.signal?.aborted) return;
    const provider = { id: row.provider_id, type: 'anthropic-api' as const };
    const fields = { environment_id: row.environment_id, provider_id: row.provider_id };
    try {
      const platform = await deps.platform(provider);
      await ensureEnvironment(platform, deps.api as AnthropicApi, {
        environment: { id: row.environment_id, version_id: row.environment_version_id,
          config_hash: row.ma_environment_id ? SELF_HOSTED_HASH : null },
        provider,
        mapping: row.ma_environment_id ? { ma_environment_id: row.ma_environment_id, environment_key_bound: false } : {},
      }, SELF_HOSTED);
    } catch (error) {
      // Created (or still live) and waiting for its key, or another replica is creating it.
      if (error instanceof AnthropicRunnerError && (error.code === 'anthropic.environment_key_required' ||
          error.code === 'anthropic.environment_key_unavailable')) continue;
      log.warn('self-hosted environment sync failed', { ...fields, ...errorFields(error) });
    }
  }
}
