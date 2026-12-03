// Mirrors the Runbook environment a step runs in as a Managed Agents
// environment (design §5.3, §6.3). Cloud mappings are versioned by provider
// and config hash. A self-hosted queue is reused across Runbook versions.
//
// The config itself (`anthropicEnvironmentParams` in shared, which runner-api
// uses to look the recorded environment up by hash): cloud sandboxes get
// `limited` networking to the agent ceiling's hosts, narrowed by the step's
// grant when the step narrows its network, plus the hosts of the step's vault
// MCP servers (design §6.6), with package managers and `allow_mcp_servers`
// off; `unrestricted` only when the org policy allows it and the step doesn't
// narrow (a distinct host set is its own environment).
// A custom image or setup script can't run on `cloud`. Self-hosted sandboxes
// are bare: our sandbox-ctl and egress gateway apply the environment there.
import Anthropic from '@anthropic-ai/sdk';
import type { BetaCloudConfigParams, BetaSelfHostedConfigParams } from '@anthropic-ai/sdk/resources/beta';
import { anthropicEnvironmentHash, anthropicEnvironmentParams } from '@runbook/runner-shared/anthropic-environment';
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import type { MaPlatform } from './platform.ts';
import {
  AnthropicRunnerError, type AnthropicApi, type AnthropicProviderType, type AnthropicStep, type EnvironmentKeyProblem,
} from './types.ts';

const log = createLogger('anthropic', { component: 'environments' });

export type MaEnvironmentParams = BetaCloudConfigParams | BetaSelfHostedConfigParams;

/** The Managed Agents environment config for the step's environment (pure). */
export function maEnvironmentParams(step: AnthropicStep): MaEnvironmentParams {
  const { environment } = step;
  const params = anthropicEnvironmentParams({
    sandbox: environment.sandbox, image: environment.config.image, setup: environment.config.setup,
    unrestricted: environment.network.unrestricted, hosts: environment.network.hosts,
    mcpServers: step.mcp_vault_servers ?? [],
  });
  if (!params) {
    throw new AnthropicRunnerError('anthropic.environment_unsupported',
      'a custom image or setup script needs a self-hosted sandbox on the Anthropic runner');
  }
  return params;
}

/** SHA-256 (hex) of the config's canonical JSON (RFC 8785). */
export function environmentHash(config: MaEnvironmentParams): string {
  return anthropicEnvironmentHash(config as Parameters<typeof anthropicEnvironmentHash>[0]);
}

function keyRequired(id: string): never {
  throw new AnthropicRunnerError('anthropic.environment_key_required',
    `Generate and paste a new environment key for Managed Agents environment ${id} in Runbook.`);
}

/** A key is bound to the queue but can't be released for this step: say why, rather than ask for another key. */
function keyUnavailable(id: string, problem: EnvironmentKeyProblem): never {
  const reason = problem === 'group'
    ? 'is not shared with the Anthropic runner group. Share the credential with that group by name (not "all groups")'
    : 'is not active. Restore the credential or bind a new key';
  throw new AnthropicRunnerError('anthropic.environment_key_unavailable',
    `The environment key bound to Managed Agents environment ${id} ${reason} in Runbook, then retry.`);
}

/** What `ensureEnvironment` keeps in sync: a Runbook environment version on one provider, and what is recorded. */
export interface EnvironmentTarget {
  environment: { id: string; version_id: string; config_hash: string | null };
  provider: { id: string; type: AnthropicProviderType };
  mapping: AnthropicStep['mapping'];
}

/** Ensures the step's environment exists in Managed Agents and is recorded; returns its `env_…` ID. */
export async function syncEnvironment(platform: MaPlatform, api: AnthropicApi, step: AnthropicStep): Promise<string> {
  return await ensureEnvironment(platform, api, step, maEnvironmentParams(step));
}

/**
 * Ensures the environment exists in Managed Agents with `config` and is
 * recorded. A self-hosted queue on a Claude API provider needs an environment
 * key generated for its exact ID: a live queue is reused only once its key is
 * bound, and a missing or archived one is replaced, which needs a new key.
 * Only the replica holding runner-api's creation claim creates such a queue.
 */
export async function ensureEnvironment(platform: MaPlatform, api: AnthropicApi, target: EnvironmentTarget,
  config: MaEnvironmentParams): Promise<string> {
  const hash = environmentHash(config);
  const { environment, mapping } = target;
  const existing = mapping.ma_environment_id;
  const needsKey = config.type === 'self_hosted' && target.provider.type === 'anthropic-api';

  const environments = platform.client().beta.environments;
  const metadata = {
    runbook_managed: 'true',
    runbook_environment_id: environment.id,
    runbook_environment_version_id: environment.version_id,
  };
  // A queue's key is bound to its Managed Agents ID. A self-hosted
  // version reuses a live queue without updating its remote configuration.
  const previous = config.type === 'self_hosted' ? mapping.previous_self_hosted_environment_id : undefined;
  const candidate = existing ?? previous;
  let id: string | undefined;
  if (candidate) {
    let remote: Anthropic.Beta.BetaEnvironment | null;
    try {
      remote = await environments.retrieve(candidate);
    } catch (error) {
      if (!(error instanceof Anthropic.NotFoundError)) throw error;
      remote = null;
    }
    if (remote && remote.archived_at === null && remote.config.type === config.type) {
      if (config.type === 'self_hosted') {
        // Only a live queue waits for its key; an archived or missing one is replaced below.
        if (needsKey && mapping.environment_key_bound !== true) {
          if (mapping.environment_key_problem) keyUnavailable(remote.id, mapping.environment_key_problem);
          keyRequired(remote.id);
        }
        id = remote.id;
      } else if (existing === candidate && environment.config_hash === hash) {
        // Unchanged and still live (it is checked each time: it may have been deleted or archived out of band).
        id = remote.id;
      } else {
        id = (await environments.update(candidate, { config, metadata })).id;
      }
    }
  }
  const keyNeededForCreation = needsKey && !id;
  const claim = keyNeededForCreation ? await api.claimEnvironment(environment.version_id,
    { provider_id: target.provider.id, expected_ma_environment_id: candidate ?? null }) : undefined;
  if (claim === null) {
    throw new AnthropicRunnerError('anthropic.environment_key_required',
      'The Managed Agents environment for this self-hosted sandbox is being created. Open the environment in Runbook ' +
      'to generate and paste its environment key, then retry.');
  }
  let created: string | undefined;
  try {
    if (!id) {
      id = (await environments.create({
        name: `runbook-${environment.id}-${environment.version_id}`, config, metadata,
      })).id;
      created = id;
    }
    if (existing !== id || environment.config_hash !== hash || keyNeededForCreation) {
      await api.recordEnvironment(environment.version_id, { provider_id: target.provider.id, ma_environment_id: id,
        config_hash: hash, ...(keyNeededForCreation && { requires_environment_key: true,
          ...(candidate && { replaces_ma_environment_id: candidate }) }) });
    }
  } catch (error) {
    if (claim) {
      // Nothing was recorded: delete a queue nobody can find again, and give the claim back so a retry
      // (this pass's next run, another replica or a step) needn't wait for it to go stale.
      if (created) {
        await environments.delete(created).catch((cleanup: unknown) =>
          log.warn('unrecorded self-hosted queue not deleted', { ma_environment_id: created, ...errorFields(cleanup) }));
      }
      await api.releaseEnvironmentClaim(environment.version_id, target.provider.id, claim).catch(() => undefined);
    }
    throw error;
  }
  if (keyNeededForCreation) {
    await api.audit({ action: 'anthropic.environment_key_required', resource_type: 'environment', resource_id: environment.id,
      detail: { ...(candidate && { previous_ma_environment_id: candidate }), ma_environment_id: id } });
    keyRequired(id);
  }
  return id;
}
