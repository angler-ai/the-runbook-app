// Shared contracts: the runner's public API, served by runner-api under
// /runner/v1 and reached only through the core proxy
// (`/v1/runners/{ri}/proxy/{*path}`, Task R0-5). The core's path allow-list
// is generated from this file: `npm run gen:routes` writes
// public-routes.json, which the core embeds as runner_routes.json.

export const PUBLIC_PREFIX = '/runner/v1';

export type PublicMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';

export interface PublicRoute {
  method: PublicMethod;
  /** Path template under the prefix, with `{name}` segments. */
  path: string;
  /** The runner scope the proxy requires: reads need `runner:read`, writes `runner:admin`. */
  scope: 'runner:read' | 'runner:admin';
  sensitive: boolean;
  mfa_reason: string;
  /** The response may be `text/event-stream`. */
  sse?: true;
  mfa_proposal?: true;
  /** Inert until protocol negotiation. Never use to bypass legacy MFA. */
  config_review?: 'conditional';
  core_only?: true;
}

type MfaPolicy = Pick<PublicRoute, 'sensitive' | 'mfa_reason'>;
const freshMfa = (mfa_reason: string): MfaPolicy => ({ sensitive: true, mfa_reason });
const READ: MfaPolicy = { sensitive: false, mfa_reason: 'Read under runner authorization' };
const PROPOSAL_EDIT: MfaPolicy = { sensitive: false, mfa_reason: 'Edits a proposal without applying it' };

interface Resource {
  /** Collection path, e.g. `/groups`. */
  base: string;
  /** Path parameter of one item. */
  id: string;
  /** Fresh MFA for configuration mutations on this resource. */
  writeMfa: MfaPolicy;
  /** Default: list, get, create, update, delete. */
  ops?: readonly Op[];
  /** Extra routes under the item: `[method, suffix, mfa]`. */
  item?: readonly (readonly [PublicMethod, string, MfaPolicy])[];
}

type Op = 'list' | 'get' | 'create' | 'update' | 'delete';
const CRUD: readonly Op[] = ['list', 'get', 'create', 'update', 'delete'];

/** The plan's resource list ("Runner public API"), in its order. */
const RESOURCES: readonly Resource[] = [
  { base: '/groups', id: 'group_id', writeMfa: freshMfa('Changes runner group configuration'), },
  { base: '/providers', id: 'provider_id', writeMfa: freshMfa('Changes model provider configuration'), },
  { base: '/profiles', id: 'profile_id', writeMfa: freshMfa('Changes runner profile configuration'), },
  {
    base: '/mcp-servers',
    id: 'server_id', writeMfa: freshMfa('Changes upstream MCP configuration'),
    item: [
      ['POST', '/discover', freshMfa('Contacts the configured upstream MCP server')],
      ['POST', '/pin', freshMfa('Changes the trusted upstream tool snapshot')],
      ['GET', '/tools', READ],
      ['GET', '/drift', READ],
    ],
  },
  {
    base: '/credentials',
    id: 'credential_id', writeMfa: freshMfa('Changes runner credentials'),
    item: [
      ['POST', '/secrets/{field}', freshMfa('Changes a runner secret')],
      ['POST', '/test', freshMfa('Exercises a runner credential')],
      ['POST', '/revoke', freshMfa('Revokes a runner credential')],
      ['POST', '/oauth-discover', freshMfa('Discovers the OAuth issuer and endpoints')],
      ['POST', '/oauth-confirm', freshMfa('Confirms the OAuth endpoints and registers a client')],
      ['POST', '/connect', freshMfa('Starts an OAuth authorization under a full human session')],
      ['POST', '/disconnect', freshMfa('Disconnects an OAuth credential')],
    ],
  },
  {
    base: '/projects/{project_id}/agents',
    id: 'agent_id', writeMfa: freshMfa('Changes registered agent configuration'),
    item: [
      ['GET', '/versions', READ],
      ['GET', '/audit', READ],
      ['POST', '/pause', freshMfa('Changes registered agent availability')],
      ['GET', '/activity', READ],
      ['GET', '/tool-calls', READ],
    ],
  },
  {
    base: '/proposals',
    id: 'proposal_id', writeMfa: PROPOSAL_EDIT,
    item: [
      ['POST', '/approve', freshMfa('Authorizes a proposed change')],
      ['POST', '/reject', PROPOSAL_EDIT],
    ],
  },
];

function scopeOf(method: PublicMethod): PublicRoute['scope'] {
  return method === 'GET' ? 'runner:read' : 'runner:admin';
}

function route(method: PublicMethod, path: string, mfa: MfaPolicy, sse?: true): PublicRoute {
  return { method, path, scope: scopeOf(method), ...mfa, ...(sse ? { sse } : {}) };
}

function expand(resource: Resource): PublicRoute[] {
  const item = `${resource.base}/{${resource.id}}`;
  const routes: PublicRoute[] = [];
  for (const op of resource.ops ?? CRUD) {
    switch (op) {
      case 'list':
        routes.push(route('GET', resource.base, READ));
        break;
      case 'get':
        routes.push(route('GET', item, READ));
        break;
      case 'create':
        routes.push(route('POST', resource.base, resource.writeMfa));
        break;
      case 'update':
        routes.push(route('PATCH', item, resource.writeMfa));
        break;
      case 'delete':
        routes.push(route('DELETE', item, resource.writeMfa));
        break;
    }
  }
  for (const [method, suffix, mfa] of resource.item ?? []) routes.push(route(method, item + suffix, mfa));
  return routes;
}

/** Every route of the runner's public API, in a stable order. */
export const PUBLIC_ROUTES: readonly PublicRoute[] = [
  { ...route('POST', '/assistant/stream', READ, true), core_only: true },
  { ...route('GET', '/assistant/calls/{call_id}', READ), core_only: true },
  { ...route('POST', '/assistant/check', READ), core_only: true },
  ...RESOURCES.slice(0, 5).flatMap(expand),
  { ...route('POST', '/oauth/callback/{credential_id}', { sensitive: false, mfa_reason: 'Completes a browser authorization after step-up at connect' }), core_only: true },
  route('GET', '/ingest-key', READ),
  route('GET', '/policy', READ),
  route('PUT', '/policy', freshMfa('Changes runner policy')),
  ...RESOURCES.slice(5).flatMap(expand),
  ...expand({
    base: '/environments', id: 'environment_id', writeMfa: freshMfa('Changes sandbox environment configuration'),
    item: [['POST', '/resolve-digest', freshMfa('Resolves and pins a sandbox image digest')]],
  }),
  route('GET', '/environment-registries', READ),
  route('PUT', '/environment-registries', freshMfa('Changes allowed sandbox image registries')),
  route('GET', '/projects/{project_id}/mcp-tools', READ),
  route('GET', '/budgets', READ),
  route('GET', '/usage', READ),
  route('GET', '/setup-progress', READ),
  route('GET', '/transcripts/{step_run_id}', READ, true),
  route('GET', '/audit', READ),
  // Anthropic vault storage (design §6.6): Managed Agents vaults, listed and linked through the vault process.
  route('GET', '/anthropic/vaults', READ),
  route('POST', '/anthropic/vaults', freshMfa('Creates a named Anthropic vault for a project')),
  route('GET', '/anthropic/vaults/conflicts', READ),
  route('POST', '/anthropic/vaults/link', freshMfa('Links an Anthropic vault made in the Claude Console and shares it with projects')),
  route('PATCH', '/anthropic/vaults/{vault_id}', freshMfa('Renames an Anthropic vault or changes the projects that may use it')),
  route('DELETE', '/anthropic/vaults/{vault_id}', freshMfa('Archives an empty Anthropic vault or unlinks a linked one')),
  // Install-defined connection presets (RUNNER_CONNECTION_PRESETS).
  route('GET', '/presets', READ),
  { ...route('POST', '/proposal-requests', PROPOSAL_EDIT), core_only: true },
];

// Core sends MFA-blocked agent writes here with a request-bound assertion.
export const PROPOSAL_REQUEST = PUBLIC_PREFIX + '/proposal-requests';

/** Configuration changes with a reviewable diff and an approval handler. */
export function canProposeMfa(route: PublicRoute): boolean {
  const [, , , resource, , item, , operation] = route.path.split('/');
  switch (resource) {
    case 'groups':
    case 'providers':
    case 'profiles':
    case 'mcp-servers':
      return route.sensitive && !item && (route.method === 'POST' || route.method === 'PATCH');
    case 'credentials':
      return route.sensitive && (item === 'revoke' || (!item && (route.method === 'POST' || route.method === 'PATCH')));
    case 'policy':
    case 'environments':
    case 'environment-registries':
    case 'anthropic':
      return route.sensitive;
    case 'projects':
      return item === 'agents' && route.sensitive && (!operation || operation === 'pause');
    default:
      return false;
  }
}

// Exact template matches only. A new route needs an explicit review.
const conditional = new Set([
  'POST /groups', 'PATCH /groups/{group_id}',
  'POST /providers', 'PATCH /providers/{provider_id}',
  'POST /profiles', 'PATCH /profiles/{profile_id}',
  'POST /credentials', 'PATCH /credentials/{credential_id}',
  'POST /mcp-servers', 'PATCH /mcp-servers/{server_id}',
  'POST /mcp-servers/{server_id}/pin',
  'POST /projects/{project_id}/agents', 'PATCH /projects/{project_id}/agents/{agent_id}',
  'POST /projects/{project_id}/agents/{agent_id}/pause',
  'POST /environments', 'PATCH /environments/{environment_id}',
  'PUT /policy', 'PUT /environment-registries',
]);

/** The JSON document the core embeds (`crates/runbook-api/src/runner_routes.json`). */
export interface PublicRoutesDocument {
  version: 1;
  prefix: string;
  routes: PublicRoute[];
}

export function publicRoutesDocument(): PublicRoutesDocument {
  return {
    version: 1,
    prefix: PUBLIC_PREFIX,
    routes: PUBLIC_ROUTES.map((r) => {
      const full: PublicRoute = { ...r, path: PUBLIC_PREFIX + r.path };
      if (conditional.has(r.method + ' ' + r.path)) full.config_review = 'conditional';
      return canProposeMfa(full) ? { ...full, mfa_proposal: true } : full;
    }),
  };
}

/** The document as the checked-in file spells it (two-space JSON, trailing newline). */
export function renderPublicRoutes(): string {
  return JSON.stringify(publicRoutesDocument(), null, 2) + '\n';
}

/**
 * Match a concrete path against the route list, as the core proxy does: exact
 * segments, `{name}` matching one non-empty segment without `..`.
 */
export function matchPublicRoute(method: string, path: string): PublicRoute | undefined {
  const segments = path.split('/');
  return publicRoutesDocument().routes.find((r) => {
    if (r.method !== method) return false;
    const want = r.path.split('/');
    if (want.length !== segments.length) return false;
    return want.every((w, i) => {
      const got = segments[i] ?? '';
      if (w.startsWith('{') && w.endsWith('}')) return got !== '' && got !== '.' && got !== '..';
      return w === got;
    });
  });
}

/** Negotiated response and decision shapes. Legacy proposals retain their original wire format. */
export interface ConfigProposalAccepted {
  status: 'open';
  id: string;
  expires_at: string;
  classification: 'narrowing' | 'widening' | 'proposal_only';
  reasons: string[];
  review_url: string;
}

export interface ConfigProposalDecision {
  review_digest: string;
}
