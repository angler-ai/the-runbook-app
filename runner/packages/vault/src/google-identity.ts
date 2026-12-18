import { isDeepStrictEqual } from 'node:util';
import { Compute, type AuthClient } from 'google-auth-library';
import type { Delivery, GrantClaims } from '@runbook/runner-shared/contracts/core';
import { isCredentialPlaceholder, isVisibleAsciiToken } from '@runbook/runner-shared/credential-source';
import { VaultError } from './errors.ts';
import { notAllowed } from './policy.ts';
import { GOOGLE_IDENTITY, googleHost, googleMcpUrl, googleScopes, serviceAccountPattern } from './types/google-identity.ts';

type Scope = Pick<GrantClaims, 'project_id' | 'group_id'>;
type Destination = { host: string; url?: never } | { url: string; host?: never };
type Target = Scope & { service_account: string } &
  ({ mode: 'id_token'; audience: string } & Destination | { mode: 'access_token'; scopes: string[]; host: string; url?: never });

export function googleTargets(raw: string | undefined): Target[] {
  if (!raw) return [];
  try {
    const entries: unknown = JSON.parse(raw);
    if (!Array.isArray(entries) || entries.length > 256) throw new Error();
    return entries.map((entry: Target) => {
      if (!entry || !entry.project_id || !entry.group_id || typeof entry.project_id !== 'string' ||
          typeof entry.group_id !== 'string' || typeof entry.service_account !== 'string' ||
          !serviceAccountPattern.test(entry.service_account)) throw new Error();
      const { project_id, group_id, service_account, mode } = entry;
      const base = { project_id, group_id, service_account };
      if (mode === 'access_token' && Object.keys(entry).length === 6) {
        return { ...base, mode, host: googleHost([entry.host]), scopes: googleScopes(entry.scopes) };
      }
      if (mode === 'id_token' && Object.keys(entry).length === 6 && typeof entry.audience === 'string' &&
          entry.audience.length > 0 && entry.audience.length <= 2048 && !/\p{Cc}/u.test(entry.audience)) {
        const destination = entry.url === undefined ? { host: googleHost([entry.host]) } : { url: googleMcpUrl(entry.url) };
        return { ...base, mode, audience: entry.audience, ...destination };
      }
      throw new Error();
    });
  } catch {
    throw new Error('invalid RUNNER_GOOGLE_IDENTITY_TARGETS');
  }
}

interface Options {
  auth?: { getClient(): Promise<AuthClient> };
  now?: () => Date;
}

const unavailable = () => new VaultError(503, 'google_identity.unavailable', 'Google identity is temporarily unavailable');

export class GoogleIdentity {
  private readonly auth: NonNullable<Options['auth']>;
  private readonly now: () => Date;

  private readonly targets: readonly Target[];

  constructor(targets: readonly Target[], options: Options = {}) {
    this.targets = targets;
    // Compute uses the attached metadata identity, never a credential file.
    const adc = new Compute({ scopes: ['https://www.googleapis.com/auth/cloud-platform'] });
    this.auth = options.auth ?? { getClient: async () => adc };
    this.now = options.now ?? (() => new Date());
  }

  target(claims: Scope, binding: Record<string, unknown>, delivery: Delivery): Target {
    if (binding.type !== GOOGLE_IDENTITY) throw notAllowed('google_binding_type_mismatch');
    // Narrow the same candidates throughout. Separate entries cannot jointly authorize a request.
    const scoped = this.targets.filter((entry) => entry.project_id === claims.project_id && entry.group_id === claims.group_id);
    if (!scoped.length) throw notAllowed('google_project_or_group_mismatch');
    const accounts = scoped.filter((entry) => entry.service_account === binding.service_account);
    if (!accounts.length) throw notAllowed('google_service_account_mismatch');
    const modes = accounts.filter((entry) => entry.mode === binding.mode);
    if (!modes.length) throw notAllowed('google_mode_mismatch');
    const destinations = modes.filter((entry) => delivery === 'proxy'
      ? entry.host !== undefined && isDeepStrictEqual(binding.hosts, [entry.host])
      : delivery === 'mcp' && entry.url !== undefined && binding.url === entry.url);
    if (!destinations.length) throw notAllowed(delivery === 'proxy' ? 'google_host_mismatch' : 'google_mcp_url_mismatch');
    const target = destinations.find((entry) => entry.mode === 'access_token'
      ? isDeepStrictEqual(entry.scopes, binding.scopes) : entry.audience === binding.audience);
    if (!target) throw notAllowed(binding.mode === 'access_token' ? 'google_scopes_mismatch' : 'google_audience_mismatch');
    return target;
  }

  async mint(claims: Scope, binding: Record<string, unknown>, delivery: Delivery, releaseExpiry: number) {
    const target = this.target(claims, binding, delivery);
    const started = this.now().getTime();
    if (!Number.isFinite(releaseExpiry) || releaseExpiry <= started) throw notAllowed('release_expired');
    const access = target.mode === 'access_token';
    const action = access ? 'generateAccessToken' : 'generateIdToken';
    let result: { token?: unknown; accessToken?: unknown; expireTime?: unknown };
    try {
      const client = await this.auth.getClient();
      ({ data: result } = await client.request<typeof result>({
        url: `https://iamcredentials.googleapis.com/v1/projects/-/serviceAccounts/${target.service_account}:${action}`,
        method: 'POST', data: access ? { scope: target.scopes, lifetime: '600s' } : { audience: target.audience, includeEmail: true },
        maxRedirects: 0, retry: false, timeout: 10_000, responseType: 'json',
      }));
    } catch (error) {
      const status = (error as { response?: { status?: number } } | null)?.response?.status;
      if (status && status >= 400 && status < 500 && status !== 429) {
        throw new VaultError(403, 'google_identity.refused', 'Google refused the configured identity');
      }
      throw unavailable();
    }
    const token = access ? result?.accessToken : result?.token;
    if (!isVisibleAsciiToken(token) || token.length > 16_384 || isCredentialPlaceholder(token)) throw unavailable();
    let expiry: number;
    if (access) {
      expiry = typeof result.expireTime === 'string' ? Date.parse(result.expireTime) : NaN;
      if (expiry > started + 610_000) throw unavailable();
    } else {
      try {
        if (token.split('.').length !== 3) throw new Error();
        const payload = JSON.parse(Buffer.from(token.split('.')[1]!, 'base64url').toString('utf8')) as { aud?: unknown; exp?: unknown };
        if (payload.aud !== target.audience || typeof payload.exp !== 'number' || !Number.isSafeInteger(payload.exp)) throw new Error();
        expiry = payload.exp * 1000;
      } catch {
        throw unavailable();
      }
    }
    const expiresAt = Math.min(expiry, releaseExpiry);
    if (!Number.isFinite(expiresAt) || expiresAt <= this.now().getTime()) throw unavailable();
    return { token, expiresAt };
  }
}
