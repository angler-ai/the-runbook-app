// The Managed Agents platform for a provider. Agent sync, sessions and
// retention all go through here.
//
// - `anthropic-api` (phase 1): its Claude API key from the vault's narrow,
//   audited route `POST /internal/anthropic/provider-key`, held in memory for
//   at most five minutes per provider (so a rotated or revoked key stops being
//   used soon), and never logged.
// - `anthropic-google-cloud` (phase 2): no key. The pod's Google identity
//   (Application Default Credentials) and the provider's project and
//   workspace ID; the vault is never asked.
//
// A caller that knows only the provider ID (a reattach, a retention pass)
// gets its type, project and workspace from runner-api
// `GET /internal/anthropic/providers/{provider_id}`.
import { checkProvider, type PlatformPolicy } from './deployment.ts';
import { googleCloudPlatform, platformFor, type MaPlatform } from './platform.ts';
import { AnthropicRunnerError, type AnthropicProviderType, type InternalRequest } from './types.ts';

export const PROVIDER_KEY_TTL_MS = 5 * 60_000;
const REFRESH_SETTLE_MS = 2_000;

interface ProviderKeyReply {
  api_key: string;
  endpoint: string | null;
}

/** A provider as the resolver needs it: the step view's `provider`, or only its ID. */
export interface ProviderRef {
  id: string;
  type?: AnthropicProviderType;
  project_id?: string;
  workspace_id?: string;
}

interface ProviderDescription {
  type: AnthropicProviderType;
  project_id?: string | null;
  workspace_id?: string | null;
}

export interface ProviderPlatformOptions {
  ttlMs?: number;
  now?: () => number;
  fetch?: typeof fetch;
  /** The Google access token for Google Cloud providers; defaults to Application Default Credentials. */
  googleToken?: () => Promise<string>;
  /** The deployed platform: a provider of the other one is refused (`anthropic.platform_mismatch`) before any key is read. */
  policy?: PlatformPolicy;
}

export function providerPlatforms(request: InternalRequest, opts: ProviderPlatformOptions = {}) {
  const ttl = Math.min(opts.ttlMs ?? PROVIDER_KEY_TTL_MS, PROVIDER_KEY_TTL_MS);
  const now = opts.now ?? Date.now;
  const cache = new Map<string, { platform: Promise<MaPlatform>; expiresAt: number; loadedAt: number }>();
  /** What each provider is, as last seen in a step view or described by runner-api. */
  const known = new Map<string, { value: ProviderDescription; expiresAt: number }>();
  const google = new Map<string, MaPlatform>();

  async function load(providerId: string, workspaceId: string | null): Promise<MaPlatform> {
    const reply = await request<ProviderKeyReply>('vault', '/internal/anthropic/provider-key', {
      body: { provider_id: providerId }, timeoutMs: 15_000,
    });
    if (typeof reply?.api_key !== 'string' || !reply.api_key) {
      throw new AnthropicRunnerError('anthropic.api_key_missing', 'the provider has no API key');
    }
    const endpoint = typeof reply.endpoint === 'string' && reply.endpoint ? reply.endpoint : undefined;
    // The workspace goes on every request (`anthropic-workspace-id`): the API refuses a key from another one.
    return platformFor({ id: providerId, type: 'anthropic-api', ...(workspaceId && { workspace_id: workspaceId }) }, {
      apiKey: reply.api_key, ...(endpoint && { baseURL: endpoint }), ...(opts.fetch && { fetch: opts.fetch }),
    });
  }

  async function describe(provider: ProviderRef): Promise<ProviderDescription> {
    const at = now();
    const complete = provider.type === 'anthropic-api' ||
      (provider.type === 'anthropic-google-cloud' && provider.project_id && provider.workspace_id);
    if (complete) {
      const value = { type: provider.type!, project_id: provider.project_id ?? null, workspace_id: provider.workspace_id ?? null };
      known.set(provider.id, { value, expiresAt: at + ttl });
      return value;
    }
    const seen = known.get(provider.id);
    if (seen && seen.expiresAt > at && (provider.type === undefined || provider.type === seen.value.type)) return seen.value;
    const reply = await request<ProviderDescription>('api', `/internal/anthropic/providers/${encodeURIComponent(provider.id)}`,
      { method: 'GET', timeoutMs: 15_000 });
    if (reply?.type !== 'anthropic-api' && reply?.type !== 'anthropic-google-cloud') {
      throw new AnthropicRunnerError('anthropic.provider_unsupported', 'the provider is not an Anthropic provider');
    }
    const value = { type: reply.type, project_id: reply.project_id ?? null, workspace_id: reply.workspace_id ?? null };
    known.set(provider.id, { value, expiresAt: at + ttl });
    return value;
  }

  function googlePlatform(project: string, workspaceId: string): MaPlatform {
    const key = `${project}/${workspaceId}`;
    let platform = google.get(key);
    if (!platform) {
      platform = googleCloudPlatform({ project, workspaceId, ...(opts.googleToken && { tokenProvider: opts.googleToken }),
        ...(opts.fetch && { fetch: opts.fetch }) });
      google.set(key, platform);
    }
    return platform;
  }

  return async (provider: ProviderRef, options?: { refresh?: boolean }): Promise<MaPlatform> => {
    const at = now();
    const cached = cache.get(provider.id);
    // A provider whose Claude API key is held is a Claude API provider.
    const description: ProviderDescription = provider.type === undefined && cached
      ? known.get(provider.id)?.value ?? { type: 'anthropic-api' }
      : await describe(provider);
    checkProvider(opts.policy ?? {}, description);
    if (description.type === 'anthropic-google-cloud') {
      // A Google token is minted (and refreshed) by google-auth-library on each request: nothing to refresh here.
      return googlePlatform(description.project_id ?? '', description.workspace_id ?? '');
    }
    // A refresh (after a 401) reads the key again, unless it was just read: concurrent 401s share one lookup.
    const fresh = cached && (options?.refresh ? cached.loadedAt > at - REFRESH_SETTLE_MS : cached.expiresAt > at);
    if (cached && fresh) return cached.platform;
    const platform = load(provider.id, description.workspace_id ?? null);
    cache.set(provider.id, { platform, expiresAt: at + ttl, loadedAt: at });
    // A failed lookup isn't cached.
    platform.catch(() => { if (cache.get(provider.id)?.platform === platform) cache.delete(provider.id); });
    return platform;
  };
}
