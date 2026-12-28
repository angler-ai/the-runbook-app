import { pagerDutyPolicy } from './request-policy-presets.ts';
// Install-defined connection presets (design §6.8): an install lists its own
// MCP servers in `RUNNER_CONNECTION_PRESETS`, and the Add connection form shows
// them after the generic public presets. Pure, so the web app can share the type.
import { OAUTH_EXTRA_PARAMETERS } from './oauth-binding.ts';

export type ConnectionPresetAuth = 'oauth' | 'bearer' | 'none';
export type ConnectionPresetLabel = 'read' | 'write' | 'destructive';
export type OAuthExtraParameter = (typeof OAUTH_EXTRA_PARAMETERS)[number];

export interface ConnectionPreset {
  name: string;
  url: string;
  auth: ConnectionPresetAuth;
  description?: string;
  /** Only with `auth: 'oauth'`. */
  oauth?: { scopes?: string[]; extra_parameters?: Partial<Record<OAuthExtraParameter, string>> };
  default_label?: ConnectionPresetLabel;
}

export const CONNECTION_PRESETS_FORMAT =
  'RUNNER_CONNECTION_PRESETS must be a JSON list of {name, url (https), auth: oauth|bearer|none, description?, ' +
  'oauth?: {scopes?, extra_parameters?: {prompt?, access_type?, login_hint?}} (oauth only), ' +
  'default_label?: read|write|destructive}, with unique names and URLs and at most 50 entries';

const AUTHS: readonly string[] = ['oauth', 'bearer', 'none'];
const LABELS: readonly string[] = ['read', 'write', 'destructive'];
// RFC 6749 scope-token.
const SCOPE = /^[\x21\x23-\x5B\x5D-\x7E]{1,256}$/;

function record(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}
function text(value: unknown, max: number): value is string {
  return typeof value === 'string' && value.trim().length > 0 && value.length <= max &&
    ![...value].some((char) => char.charCodeAt(0) < 0x20 || char.charCodeAt(0) === 0x7f);
}
function httpsUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > 2048) return false;
  try {
    const url = new URL(value);
    return url.protocol === 'https:' && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

/** Drops null optional fields: Terraform's jsonencode writes unset optional attributes as null. */
function present(value: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== null));
}

class PresetProblem extends Error {}
function fail(reason: string): never {
  throw new PresetProblem(reason);
}

const PRESET_KEYS = ['name', 'url', 'auth', 'description', 'oauth', 'default_label'];

function preset(value: unknown): ConnectionPreset {
  if (!record(value)) fail('must be an object');
  const { name, url, auth, description, oauth, default_label, ...rest } = present(value);
  const unknown = Object.keys(rest);
  if (unknown.length) fail(`unknown field ${unknown[0]} (fields: ${PRESET_KEYS.join(', ')})`);
  if (!text(name, 64)) fail('name must be 1 to 64 characters without control characters');
  if (!httpsUrl(url)) fail('url must be an https URL without credentials or a fragment');
  if (typeof auth !== 'string' || !AUTHS.includes(auth)) fail('auth must be oauth, bearer or none');
  if (description !== undefined && !text(description, 200))
    fail('description must be 1 to 200 characters without control characters');
  if (default_label !== undefined && (typeof default_label !== 'string' || !LABELS.includes(default_label)))
    fail('default_label must be read, write or destructive');
  let parsedOAuth: ConnectionPreset['oauth'];
  if (oauth !== undefined) {
    if (auth !== 'oauth') fail('oauth settings need auth oauth');
    if (!record(oauth)) fail('oauth must be an object');
    const { scopes, extra_parameters, ...other } = present(oauth);
    const extra = Object.keys(other);
    if (extra.length) fail(`unknown field oauth.${extra[0]} (fields: scopes, extra_parameters)`);
    if (scopes !== undefined && !(Array.isArray(scopes) && scopes.length <= 50 &&
        scopes.every((scope) => typeof scope === 'string' && SCOPE.test(scope))))
      fail('oauth.scopes must be at most 50 OAuth scope tokens (no spaces or quotes)');
    if (extra_parameters !== undefined) {
      if (!record(extra_parameters)) fail('oauth.extra_parameters must be an object');
      for (const [key, entry] of Object.entries(extra_parameters)) {
        if (!OAUTH_EXTRA_PARAMETERS.some((allowed) => allowed === key))
          fail('oauth.extra_parameters allows only prompt, access_type and login_hint');
        if (!text(entry, 256)) fail(`oauth.extra_parameters.${key} must be 1 to 256 characters`);
      }
    }
    parsedOAuth = {
      ...(scopes !== undefined && { scopes: scopes as string[] }),
      ...(extra_parameters !== undefined && { extra_parameters: extra_parameters as Record<OAuthExtraParameter, string> }),
    };
  }
  return {
    name: name.trim(),
    url,
    auth: auth as ConnectionPresetAuth,
    ...(description !== undefined && { description: description.trim() }),
    ...(parsedOAuth && { oauth: parsedOAuth }),
    ...(default_label !== undefined && { default_label: default_label as ConnectionPresetLabel }),
  };
}

/**
 * Parse `RUNNER_CONNECTION_PRESETS`. A problem names the failing entry (by
 * position and name) and the reason; presets hold no secrets.
 */
export function parseConnectionPresets(
  raw: string | undefined,
): { presets: ConnectionPreset[] } | { problem: string } {
  const variable = 'RUNNER_CONNECTION_PRESETS';
  if (raw === undefined || raw.trim() === '') return { presets: [] };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { problem: `${variable} is not valid JSON. ${CONNECTION_PRESETS_FORMAT}` };
  }
  if (!Array.isArray(parsed)) return { problem: `${variable} must be a JSON list. ${CONNECTION_PRESETS_FORMAT}` };
  if (parsed.length > 50) return { problem: `${variable} has ${parsed.length} entries; at most 50 are allowed` };
  const presets: ConnectionPreset[] = [];
  for (const [index, item] of (parsed as unknown[]).entries()) {
    const label = () => {
      const name = record(item) && typeof item.name === 'string' && text(item.name, 64) ? ` ("${item.name.trim()}")` : '';
      return `${variable} entry ${index + 1}${name}`;
    };
    let entry: ConnectionPreset;
    try {
      entry = preset(item);
    } catch (error) {
      if (error instanceof PresetProblem) return { problem: `${label()}: ${error.message}` };
      throw error;
    }
    const sameName = presets.findIndex(({ name }) => name.toLowerCase() === entry.name.toLowerCase());
    if (sameName >= 0) return { problem: `${label()}: the name is already used by entry ${sameName + 1}` };
    const sameUrl = presets.findIndex(({ url }) => url === entry.url);
    if (sameUrl >= 0) return { problem: `${label()}: the url is already used by entry ${sameUrl + 1}` };
    presets.push(entry);
  }
  return { presets };
}

/** Built-in managed HTTPS connection. The key is entered separately through the vault. */
export function pagerDutyConnection() {
  return {
    name: 'pagerduty-events', type: 'api-key', label: 'write',
    config: {
      hosts: ['events.pagerduty.com'],
      auth_placement: {
        kind: 'json_body', pointer: '/routing_key', origin: 'https://events.pagerduty.com',
        method: 'POST', path: '/v2/enqueue',
        response_fields: { '/status': { type: 'string', max_length: 32 }, '/dedup_key': { type: 'string', max_length: 255 } },
      },
      request_policy: pagerDutyPolicy(),
    },
  };
}
