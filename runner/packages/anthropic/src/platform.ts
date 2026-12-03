// Where Managed Agents is reached from: the Claude API (phase 1) or Claude
// Models on Google Cloud, Anthropic managed (phase 2). The SDK client sends
// the `managed-agents-2026-04-01` beta header itself on every
// `client.beta.agents` / `environments` / `sessions` call.
//
// On Google Cloud, `AnthropicGoogleCloud` (a subclass of the same SDK client)
// sends `Authorization: Bearer <Google access token>` to
// `https://claude.googleapis.com/v1/projects/{project}/locations/global/workspaces/{workspace}/invoke`
// and never `x-api-key` or `anthropic-workspace-id`. It has no API key, and
// the self-hosted worker uses the same Google identity (no environment key).
//
// The default Anthropic workspace is never used (owner's rule, 2026-12-03).
// A Claude API provider names its workspace; every request sends it as
// `anthropic-workspace-id`, which the API requires a workspace-scoped key to
// match, and before a session starts `verifyWorkspace` reads the key's own
// workspace from a free call's `anthropic-workspace-id` response header. The
// Default Workspace has an ordinary `wrkspc_…` ID that only an organization
// admin can look up, so what is refused here is a provider that names no
// workspace or `default` (the Console's name for it in URLs).
import Anthropic from '@anthropic-ai/sdk';
import { AnthropicGoogleCloud } from '@anthropic-ai/google-cloud-sdk';
import { GoogleAuth } from 'google-auth-library';
import { AnthropicRunnerError, type AnthropicStep } from './types.ts';

/** How the self-hosted sandbox worker authenticates to the environment's work queue. */
export type WorkAuth =
  | { kind: 'environment-key'; key: string }
  | { kind: 'google'; token(): Promise<string> };

export interface MaPlatform {
  kind: 'claude-api' | 'google-cloud';
  /** The SDK client (`beta.agents`, `beta.environments`, `beta.sessions`); one per platform. */
  client(): Anthropic;
  workAuth(): WorkAuth;
}

export const CLAUDE_API_BASE_URL = 'https://api.anthropic.com';

export interface ClaudeApiOptions {
  apiKey: string;
  /** Defaults to the public Claude API; never read from the process environment. */
  baseURL?: string;
  fetch?: typeof fetch;
  /** The self-hosted environment's key (Claude Console), for the sandbox worker only. */
  environmentKey?: string;
  /** The provider's workspace, sent as `anthropic-workspace-id` on every request. */
  workspaceId?: string;
}

export function claudeApiPlatform(opts: ClaudeApiOptions): MaPlatform {
  let client: Anthropic | undefined;
  return {
    kind: 'claude-api',
    client() {
      // An explicit key and base URL: no ambient ANTHROPIC_* credential, profile
      // or base URL can change where the key goes.
      client ??= new Anthropic({
        apiKey: opts.apiKey, baseURL: opts.baseURL ?? CLAUDE_API_BASE_URL,
        ...(opts.workspaceId && { defaultHeaders: { 'anthropic-workspace-id': opts.workspaceId } }),
        ...(opts.fetch && { fetch: opts.fetch }),
      });
      return client;
    },
    workAuth() {
      if (!opts.environmentKey) {
        throw new AnthropicRunnerError('anthropic.environment_key_missing', 'the environment has no environment key');
      }
      return { kind: 'environment-key', key: opts.environmentKey };
    },
  };
}

export const GOOGLE_CLOUD_SCOPE = 'https://www.googleapis.com/auth/cloud-platform';

let adc: GoogleAuth | undefined;

/**
 * A Google access token from Application Default Credentials (Workload
 * Identity in GKE), scope `cloud-platform`. google-auth-library caches and
 * refreshes it, so asking on every request is cheap. Never logged.
 */
export async function adcToken(): Promise<string> {
  adc ??= new GoogleAuth({ scopes: GOOGLE_CLOUD_SCOPE });
  const token = await adc.getAccessToken();
  if (!token) throw new AnthropicRunnerError('anthropic.google_token_unavailable', 'no Google access token from the attached identity');
  return token;
}

export interface GoogleCloudOptions {
  project: string;
  workspaceId: string;
  /** A Google access token; defaults to Application Default Credentials. */
  tokenProvider?: () => Promise<string>;
  /** Tests only: the full base URL, invoke prefix included. Never read from the process environment. */
  baseURL?: string;
  fetch?: typeof fetch;
}

export function googleCloudPlatform(opts: GoogleCloudOptions): MaPlatform {
  if (!opts.project || !opts.workspaceId) {
    throw new AnthropicRunnerError('anthropic.provider_incomplete', 'a Google Cloud provider needs a project and a workspace ID');
  }
  const token = opts.tokenProvider ?? adcToken;
  let client: Anthropic | undefined;
  return {
    kind: 'google-cloud',
    client() {
      // Every setting explicit: the ANTHROPIC_GOOGLE_CLOUD_* variables (base
      // URL, location, project, workspace) can't redirect the Google token,
      // and a null base URL makes the client derive the claude.googleapis.com one.
      client ??= new AnthropicGoogleCloud({
        project: opts.project, workspaceId: opts.workspaceId, location: 'global',
        baseURL: opts.baseURL ?? null, bearerTokenProvider: token,
        // Nulled, so ANTHROPIC_CUSTOM_HEADERS can't add a Claude API key or a workspace header.
        defaultHeaders: { 'x-api-key': null, 'anthropic-workspace-id': null },
        ...(opts.fetch && { fetch: opts.fetch }),
      });
      return client;
    },
    workAuth() {
      return { kind: 'google', token };
    },
  };
}

/**
 * A clone of a platform's client with other options. The resolved base URL is
 * passed on explicitly: `AnthropicGoogleCloud.withOptions` otherwise
 * re-derives it, and a derived URL falls back to ANTHROPIC_GOOGLE_CLOUD_BASE_URL,
 * which would then receive the Google token.
 */
export function cloneClient(client: Anthropic, options: Omit<NonNullable<Parameters<Anthropic['withOptions']>[0]>, 'baseURL'>): Anthropic {
  return client.withOptions({ ...options, baseURL: client.baseURL });
}

/** The platform for a provider. */
export function platformFor(provider: AnthropicStep['provider'],
  secrets: { apiKey?: string; environmentKey?: string; baseURL?: string; fetch?: typeof fetch;
    tokenProvider?: () => Promise<string> }): MaPlatform {
  if (provider.type === 'anthropic-google-cloud') {
    return googleCloudPlatform({ project: provider.project_id ?? '', workspaceId: provider.workspace_id ?? '',
      ...(secrets.tokenProvider && { tokenProvider: secrets.tokenProvider }),
      ...(secrets.baseURL && { baseURL: secrets.baseURL }),
      ...(secrets.fetch && { fetch: secrets.fetch }) });
  }
  if (provider.type === 'anthropic-api') {
    if (!secrets.apiKey) throw new AnthropicRunnerError('anthropic.api_key_missing', 'the provider has no API key');
    const workspaceId = WORKSPACE_ID.test(provider.workspace_id ?? '') ? provider.workspace_id : undefined;
    return claudeApiPlatform({ apiKey: secrets.apiKey, ...(workspaceId && { workspaceId }),
      ...(secrets.baseURL && { baseURL: secrets.baseURL }),
      ...(secrets.fetch && { fetch: secrets.fetch }),
      ...(secrets.environmentKey && { environmentKey: secrets.environmentKey }) });
  }
  throw new AnthropicRunnerError('anthropic.provider_unsupported', `provider type ${String(provider.type)} is not an Anthropic provider`);
}

export const WORKSPACE_ID = /^wrkspc_[A-Za-z0-9]+$/;

/**
 * Whether a workspace value names the default workspace (or none): missing,
 * blank, or `default` in any case. Both provider types refuse it.
 */
export function isDefaultWorkspace(value: unknown): boolean {
  return typeof value !== 'string' || value.trim() === '' || value.trim().toLowerCase() === 'default';
}

const verified = new WeakMap<Anthropic, Map<string, Promise<void>>>();

/** What the owner does next, as each refusal's step failure says it. */
const DEFAULT_WORKSPACE_HINT = 'set the provider\'s Anthropic workspace ID (wrkspc_…) in its settings; ' +
  'the default workspace is never used';
const MISMATCH_HINT = 'the provider\'s Claude API key doesn\'t belong to its workspace; use a key from that workspace ' +
  'or correct the provider\'s workspace ID';
const UNVERIFIED_HINT = 'the Claude API endpoint didn\'t say which workspace the provider\'s key belongs to ' +
  '(no anthropic-workspace-id response header); use an endpoint that passes it through';

/**
 * Refuses a provider whose workspace isn't a named, non-default one, and for
 * a Claude API provider one whose key acts in another workspace
 * (`provider.anthropic_workspace_mismatch`) or whose endpoint doesn't say
 * which (`provider.anthropic_workspace_unverified`). The check is a free
 * `GET /v1/models?limit=1`; its answer is kept for the client (a new key is a
 * new client), a refusal is not.
 */
export async function verifyWorkspace(platform: MaPlatform,
  provider: Pick<AnthropicStep['provider'], 'type' | 'workspace_id'>, signal?: AbortSignal): Promise<void> {
  const workspaceId = provider.workspace_id;
  if (isDefaultWorkspace(workspaceId) || !WORKSPACE_ID.test(workspaceId!)) {
    throw new AnthropicRunnerError('provider.anthropic_default_workspace', DEFAULT_WORKSPACE_HINT);
  }
  // Claude on Google Cloud: the workspace is part of every request's URL.
  if (platform.kind !== 'claude-api') return;
  const client = platform.client();
  let checks = verified.get(client);
  if (!checks) verified.set(client, checks = new Map());
  let check = checks.get(workspaceId!);
  if (!check) {
    check = keyWorkspace(client, workspaceId!, signal);
    checks.set(workspaceId!, check);
    check.catch(() => { if (checks.get(workspaceId!) === check) checks.delete(workspaceId!); });
  }
  await check;
}

async function keyWorkspace(client: Anthropic, workspaceId: string, signal?: AbortSignal): Promise<void> {
  let response: Response;
  try {
    response = await client.models.list({ limit: 1 }, { ...(signal && { signal }), maxRetries: 2 }).asResponse();
  } catch (error) {
    // The request named the workspace and the API refused it (any 4xx but a refused key or a rate limit): the key
    // can't act in that workspace.
    const status = error instanceof Anthropic.APIError ? error.status : undefined;
    if (typeof status === 'number' && status >= 400 && status < 500 && status !== 401 && status !== 429) {
      throw new AnthropicRunnerError('provider.anthropic_workspace_mismatch', MISMATCH_HINT);
    }
    throw error;
  }
  await response.body?.cancel().catch(() => undefined);
  const actual = response.headers.get('anthropic-workspace-id');
  if (!actual) {
    throw new AnthropicRunnerError('provider.anthropic_workspace_unverified', UNVERIFIED_HINT);
  }
  if (actual !== workspaceId) throw new AnthropicRunnerError('provider.anthropic_workspace_mismatch', MISMATCH_HINT);
}
