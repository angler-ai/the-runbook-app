import { awsDestinations } from '../../../../runner/packages/shared/src/aws-services.ts';
import { oauthBinding } from '../../../../runner/packages/shared/src/oauth-binding.ts';
import { secretManagerReference } from '../../../../runner/packages/shared/src/credential-source.ts';
import {
  bodyAuthPlacement,
  parseRequestPolicy,
} from '../../../../runner/packages/shared/src/request-policy.ts';
import { toBase64Url } from './encoding.ts';

export interface DestinationConfig {
  type: string;
  config: Record<string, unknown>;
  groups: unknown;
}

const bearer = { header_name: 'authorization', header_format: 'Bearer {}' };
const providerHeaders = {
  anthropic: { header_name: 'x-api-key', header_format: '{}' },
  openai: bearer,
  'vertex-gemini': bearer,
  google: { header_name: 'x-goog-api-key', header_format: '{}' },
  'azure-openai': { header_name: 'api-key', header_format: '{}' },
  'openai-compatible': bearer,
};

function invalid(): never {
  throw new Error('Invalid credential destination');
}

function text(value: unknown): string {
  return typeof value === 'string' && value.length > 0 ? value : invalid();
}

function sortedUnique(values: unknown): string[] {
  if (!Array.isArray(values)) return invalid();
  return [...new Set(values.map(text))].sort();
}

function endpoint(value: unknown, allowHttp = false): string {
  const url = new URL(text(value).trim());
  if (
    (url.protocol !== 'https:' && !(allowHttp && url.protocol === 'http:')) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    return invalid();
  return url.origin + url.pathname.replace(/\/+$/, '');
}

function bindingHosts(value: unknown): string[] {
  if (!Array.isArray(value) || !value.length) return invalid();
  return sortedUnique(value.map((host) => text(host).trim().toLowerCase().replace(/\.$/, '')));
}

function testRequest(value: unknown) {
  const test = value as { method?: unknown; path?: unknown } | undefined;
  const method = test?.method ?? 'GET';
  const path = test?.path ?? '/';
  if (method !== 'GET' && method !== 'HEAD') return invalid();
  return { method, path: text(path) };
}

export function destinationBinding(input: DestinationConfig): Record<string, unknown> {
  const { type, config } = input;
  const groups = input.groups === 'all' ? 'all' : sortedUnique(input.groups);
  const source =
    config.secret_source === undefined
      ? {}
      : { secret_source: secretManagerReference(config.secret_source) };
  if (config.auth_placement !== undefined && type !== 'api-key') return invalid();
  if (
    config.secret_source !== undefined &&
    (type === 'mcp-oauth' || type === 'google-identity' || type === 'aws-keys')
  )
    return invalid();
  switch (type) {
    case 'api-key': {
      const hosts = bindingHosts(config.hosts);
      if (config.auth_placement !== undefined) {
        if (
          [config.header_name, config.header_format, config.test].some(
            (value) => value !== undefined,
          )
        )
          return invalid();
        const request_policy = parseRequestPolicy(config.request_policy);
        const auth_placement = bodyAuthPlacement(config.auth_placement, hosts, request_policy);
        return { hosts, auth_placement, request_policy, groups, ...source };
      }
      const policy =
        config.request_policy === undefined
          ? {}
          : { request_policy: parseRequestPolicy(config.request_policy) };
      return {
        hosts,
        header_name: text(config.header_name).toLowerCase(),
        header_format: text(config.header_format),
        test: testRequest(config.test),
        groups,
        ...policy,
        ...source,
      };
    }
    case 'secret':
      return {
        hosts:
          config.hosts === undefined || (Array.isArray(config.hosts) && !config.hosts.length)
            ? []
            : bindingHosts(config.hosts),
        test: testRequest(config.test),
        groups,
        ...(config.request_policy !== undefined && {
          header_name: text(config.header_name ?? bearer.header_name),
          header_format: text(config.header_format ?? bearer.header_format),
          request_policy: parseRequestPolicy(config.request_policy),
        }),
        ...source,
      };
    case 'google-identity': {
      const mode = config.mode;
      if (mode !== 'access_token' && mode !== 'id_token') return invalid();
      const base = {
        type,
        service_account: text(config.service_account),
        mode,
        groups,
        ...bearer,
        ...(mode === 'id_token'
          ? { audience: text(config.audience) }
          : { scopes: sortedUnique(config.scopes) }),
      };
      if (config.url !== undefined) {
        if (
          mode !== 'id_token' ||
          [config.hosts, config.test, config.request_policy].some((value) => value !== undefined)
        )
          return invalid();
        return { ...base, url: endpoint(config.url) };
      }
      return {
        ...base,
        hosts: bindingHosts(config.hosts),
        request_policy: parseRequestPolicy(config.request_policy),
        ...(config.test !== undefined && { test: testRequest(config.test) }),
      };
    }
    case 'aws-keys':
      return { ...awsDestinations(config), groups };
    case 'model-provider': {
      const provider = text(config.provider);
      if (!Object.hasOwn(providerHeaders, provider)) return invalid();
      const headers = providerHeaders[provider as keyof typeof providerHeaders];
      return {
        provider,
        endpoint: endpoint(config.endpoint, provider === 'openai-compatible'),
        ...headers,
        groups,
        ...source,
      };
    }
    case 'mcp-bearer':
      return { url: endpoint(config.url), ...bearer, groups, ...source };
    case 'mcp-oauth':
      return oauthBinding(config, groups);
    default:
      return invalid();
  }
}

// RFC 8785 member order with ECMAScript serialization of primitive values.
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== null) {
    const object = value as Record<string, unknown>;
    return `{${Object.keys(object)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(object[key])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value);
}

export async function credentialBindingHash(input: DestinationConfig): Promise<string> {
  const bytes = new TextEncoder().encode(
    canonicalJson({ type: input.type, binding: destinationBinding(input) }),
  );
  return toBase64Url(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)));
}
