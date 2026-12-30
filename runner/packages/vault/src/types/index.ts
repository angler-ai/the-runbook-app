// Credential types the vault knows (design §7.2): built-in code, no plugin
// loading. Each type turns a credential's config into its destination
// binding, says which fields are secret and how material is delivered, and
// builds the connection test request (sent by the gateway, never the vault).
import { secretManagerReference } from '@runbook/runner-shared/credential-source';
import { oauthBinding } from '@runbook/runner-shared/oauth-binding';
import type { Delivery } from '@runbook/runner-shared/contracts/core';
import type { GatewayTestRequest, ReleaseMaterial } from '@runbook/runner-shared/contracts/internal';
import { VaultError } from '../errors.ts';
import { apiKey } from './api-key.ts';
import { awsKeys } from './aws-keys.ts';
import { mcpBearer } from './mcp-bearer.ts';
import { modelProvider } from './model-provider.ts';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { googleIdentity } from './google-identity.ts';
import { secret } from './secret.ts';
import { canonicalGroups, record, type Groups } from './common.ts';

export { canonicalGroups, groupAllowed, type Groups } from './common.ts';

export interface CredentialTypeImpl {
  type: string;
  secretFields: readonly string[];
  deliveries: readonly Delivery[];
  /** The canonical destination binding, including the groups it may go to. Throws on invalid config. */
  binding(config: unknown, groups: Groups): Record<string, unknown>;
  /** The test request: always to a bound destination, with the material applied by the gateway. */
  testRequest(binding: Record<string, unknown>, config: unknown): GatewayTestRequest['request'];
  /** For a type whose secret has parts: checks the sealed value and names its parts for the gateway. */
  releaseFields?(value: string): Record<string, string>;
}

const mcpOAuth: CredentialTypeImpl = {
  ...mcpBearer,
  type: 'mcp-oauth',
  secretFields: ['client_secret', 'access_token', 'refresh_token', 'oauth_pending'],
  binding: (config, groups) => oauthBinding(record(config), canonicalGroups(groups)),
};

const TYPES = new Map<string, CredentialTypeImpl>([apiKey, secret, modelProvider, mcpBearer, mcpOAuth, googleIdentity, awsKeys].map((t) => [t.type, t]));

export function registerType(impl: CredentialTypeImpl): void {
  TYPES.set(impl.type, impl);
}

export function typeImpl(type: string): CredentialTypeImpl {
  const impl = TYPES.get(type);
  if (!impl) throw new VaultError(400, 'credential.unknown_type', 'the credential type is not supported');
  return impl;
}

export function credentialBinding(type: string, config: unknown, groups: Groups): Record<string, unknown> {
  const c = record(config);
  let binding = typeImpl(type).binding(config, groups);
  if (c.auth_placement !== undefined && type !== 'api-key') {
    throw new VaultError(400, 'credential.invalid', 'JSON body authentication requires an API key');
  }
  if ((type === 'secret' || type === 'api-key') && c.request_policy !== undefined && binding.auth_placement === undefined) {
    const header = type === 'secret' ? c.header_name ?? 'authorization' : binding.header_name;
    const format = type === 'secret' ? c.header_format ?? 'Bearer {}' : binding.header_format;
    if (typeof header !== 'string' || !/^[a-z0-9!#$%&'*+.^_`|~-]{1,64}$/.test(header) ||
        /^(host|connection|proxy-.*|content-.*|transfer-encoding|upgrade|accept.*|te|trailer|keep-alive|range|if-range|cookie|x-forwarded-.*|x-(?:http-)?method(?:-override)?|x-original-url|x-rewrite-url)$/i.test(header) ||
        typeof format !== 'string' || format.length > 128 || format.split('{}').length !== 2 || /[\r\n]/.test(format)) {
      throw new VaultError(400, 'credential.invalid', 'invalid request policy authentication header');
    }
    if (!Array.isArray(binding.hosts) || !binding.hosts.length ||
        binding.hosts.some((host) => typeof host !== 'string' || host.includes(':') || !host.includes('.') ||
          new URL(`https://${host}`).hostname !== host)) throw new VaultError(400, 'credential.invalid', 'invalid request policy host');
    binding = { ...binding, header_name: header, header_format: format, request_policy: parseRequestPolicy(c.request_policy) };
  } else if (type === 'secret' && (c.header_name !== undefined || c.header_format !== undefined)) {
    throw new VaultError(400, 'credential.invalid', 'secret authentication header requires a request policy');
  }
  const source = c.secret_source;
  if (source === undefined) return binding;
  if (type !== 'api-key' && type !== 'secret' && type !== 'model-provider' && type !== 'mcp-bearer') {
    throw new VaultError(400, 'credential.invalid', 'Secret Manager is unavailable for this credential type');
  }
  return { ...binding, secret_source: secretManagerReference(source) };
}

/** Material for a release: the opened secret field, or its parts, by name. */
export function material(type: string, field: string, value: Buffer): ReleaseMaterial {
  const text = value.toString('utf8');
  return { fields: typeImpl(type).releaseFields?.(text) ?? { [field]: text } };
}
