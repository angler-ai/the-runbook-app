import { isIP } from 'node:net';
import { parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { canonicalGroups, hosts, httpsUrl, invalid, record, string } from './common.ts';
import type { CredentialTypeImpl } from './index.ts';
import { mcpBearer } from './mcp-bearer.ts';

export const GOOGLE_IDENTITY = 'google-identity';
export const GOOGLE_FIELD = 'attached_google';
export const serviceAccountPattern = /^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z][a-z0-9-]{4,28}[a-z0-9]\.iam\.gserviceaccount\.com$/;

export function googleScopes(value: unknown) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 16 ||
      !value.every((scope) => typeof scope === 'string' && /^https:\/\/www\.googleapis\.com\/auth\/[a-zA-Z0-9_.-]{1,128}$/.test(scope)) ||
      new Set(value).size !== value.length) throw invalid('scopes must be a set of Google OAuth scopes');
  return [...value as string[]].sort();
}

export function googleHost(value: unknown) {
  const names = hosts(value, 'hosts');
  const destination = names[0]!;
  if (names.length !== 1 || destination.includes(':') || isIP(destination) ||
      !destination.includes('.') || new URL(`https://${destination}`).hostname !== destination) throw invalid('one exact HTTPS host is required');
  return destination;
}

export function googleMcpUrl(value: unknown) {
  const url = httpsUrl(value, 'url');
  const endpoint = new URL(url);
  googleHost([endpoint.host]);
  if (/[%\\;]/.test(endpoint.pathname) || endpoint.pathname.includes('//')) throw invalid('invalid MCP path');
  return url;
}

export const googleIdentity: CredentialTypeImpl = {
  type: GOOGLE_IDENTITY,
  secretFields: [],
  deliveries: ['proxy', 'mcp'],
  binding(config, groups) {
    const c = record(config);
    const allowed = ['service_account', 'mode', 'scopes', 'audience', 'hosts', 'request_policy', 'url', 'test'];
    if (Object.keys(c).some((key) => !allowed.includes(key))) throw invalid('unexpected field');
    const serviceAccount = string(c.service_account, 'service_account');
    if (!serviceAccountPattern.test(serviceAccount)) throw invalid('service_account must be a Google service account');
    const base = { type: GOOGLE_IDENTITY, service_account: serviceAccount, groups: canonicalGroups(groups),
      header_name: 'authorization', header_format: 'Bearer {}' };
    if (c.mode === 'id_token') {
      const audience = string(c.audience, 'audience', 2048);
      if (/\p{Cc}/u.test(audience) || c.scopes !== undefined) throw invalid('invalid ID token options');
      if (c.url !== undefined) {
        if (c.hosts !== undefined || c.request_policy !== undefined || c.test !== undefined) throw invalid('MCP has a single URL');
        return { ...base, mode: c.mode, audience, url: googleMcpUrl(c.url) };
      }
      return { ...base, ...httpsBinding(c), mode: c.mode, audience };
    }
    if (c.mode !== 'access_token' || c.audience !== undefined || c.url !== undefined) throw invalid('invalid access token options');
    return { ...base, ...httpsBinding(c), mode: c.mode, scopes: googleScopes(c.scopes) };
  },
  testRequest(binding) {
    if (typeof binding.url === 'string') return mcpBearer.testRequest(binding, {});
    const test = binding.test as { method: 'GET' | 'HEAD'; path: string } | undefined;
    if (!test) throw invalid('a read probe must be configured');
    return { method: test.method, url: `https://${(binding.hosts as string[])[0]}${test.path}` };
  },
};

function httpsBinding(c: Record<string, unknown>) {
  const host = googleHost(c.hosts);
  const policy = parseRequestPolicy(c.request_policy);
  if (c.test === undefined) return { hosts: [host], request_policy: policy };
  const test = record(c.test);
  const matching = policy.routes.filter((route) => route.path === test.path && route.method === test.method);
  const route = matching[0];
  if (Object.keys(test).some((key) => !['method', 'path'].includes(key)) || (test.method !== 'GET' && test.method !== 'HEAD') ||
      matching.length !== 1 || route?.effect !== 'read' || /[{}]/.test(route.path) || route.query || route.body ||
      route.require_observed?.length) throw invalid('test must name a fixed read route');
  return { hosts: [host], request_policy: policy, test: { method: test.method, path: test.path } };
}
