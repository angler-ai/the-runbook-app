// Versioned, closed HTTPS request rules, included verbatim in the canonical
// credential binding. A template node {"$parameter":"name"} inserts one scalar.
export type Parameter =
  | { type: 'string'; max_length: number }
  | { type: 'integer'; min: number; max: number }
  | { type: 'boolean' };

export interface RequestRule {
  id: string;
  method: string;
  path: string;
  effect: 'read' | 'write' | 'destructive';
  parameters?: Record<string, Parameter>;
  query?: Record<string, string | { $parameter: string }>;
  body?: Record<string, unknown>;
  /** JSON pointers and nonnegative integer ceilings, including decimal Int64 strings. */
  ceilings?: Record<string, string>;
  /** Save response fields as named references usable on this connection in this attempt. */
  remember?: Record<string, string>;
  require_observed?: string[];
}

export interface RequestPolicy {
  version: 1;
  max_requests: number;
  max_requests_per_minute?: number;
  routes: RequestRule[];
}

export const pathParameter = /^\{([A-Za-z][A-Za-z0-9_]{0,63})\}$/;
const name = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const safePath = /^\/(?:[A-Za-z0-9_~.:%@!$&'()*+,=-]+(?:\/[A-Za-z0-9_~.:%@!$&'()*+,=-]+)*)?$/;
const pointer = /^(?:\/(?:[A-Za-z0-9_.-]+)){1,12}$/;
const decimal = /^(?:0|[1-9][0-9]{0,18})$/;

export function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function closed(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return jsonObject(value) && Object.keys(value).every((key) => allowed.includes(key));
}

const int = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

function validParameter(value: unknown, maxStringBytes: number): boolean {
  if (!closed(value, ['type', 'max_length', 'min', 'max'])) return false;
  switch (value.type) {
    case 'string': return Object.keys(value).length === 2 && int(value.max_length, 1, maxStringBytes);
    case 'integer': return Object.keys(value).length === 3 && int(value.min, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) &&
      int(value.max, value.min, Number.MAX_SAFE_INTEGER);
    case 'boolean': return Object.keys(value).length === 1;
    default: return false;
  }
}

export function templateParameter(value: unknown): string | undefined {
  return closed(value, ['$parameter']) && typeof value.$parameter === 'string' ? value.$parameter : undefined;
}

function validRule(value: unknown): boolean {
  if (!closed(value, ['id', 'method', 'path', 'effect', 'parameters', 'query', 'body', 'ceilings', 'remember', 'require_observed'])) return false;
  const { id, method, path, effect, parameters = {}, query = {}, body, ceilings = {}, remember = {}, require_observed = [] } = value;
  if (typeof id !== 'string' || !name.test(id) || typeof method !== 'string' ||
      !['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
      !['read', 'write', 'destructive'].includes(String(effect)) ||
      typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') ||
      !jsonObject(parameters) || !jsonObject(query) || !jsonObject(ceilings) || !jsonObject(remember) ||
      !Array.isArray(require_observed) || Object.keys(parameters).length > 32 ||
      (body !== undefined && (!jsonObject(body) || ['GET', 'HEAD', 'OPTIONS'].includes(method)))) return false;

  const used = new Set<string>();
  const use = (key: string) => {
    used.add(key);
    return Object.hasOwn(parameters, key);
  };
  const parts = path.slice(1).split('/');
  if (path !== '/' && !parts.every((part) => {
    const param = pathParameter.exec(part)?.[1];
    return param ? use(param) : /^[A-Za-z0-9_~.@!$&'()*+,=:-]+$/.test(part) && part !== '.' && part !== '..';
  })) return false;

  function template(node: unknown, depth: number): boolean {
    if (depth > 16) return false;
    if (jsonObject(node)) {
      if (Object.hasOwn(node, '$parameter')) {
        const param = templateParameter(node);
        return param !== undefined && use(param);
      }
      return Object.values(node).every((entry) => template(entry, depth + 1));
    }
    if (Array.isArray(node)) return node.every((entry) => template(entry, depth + 1));
    return node === null || ['string', 'boolean'].includes(typeof node) || Number.isFinite(node);
  }

  if (!Object.entries(query).every(([key, entry]) => name.test(key) &&
      (typeof entry === 'string' || (templateParameter(entry) !== undefined && use(templateParameter(entry)!))))) return false;
  if (body && !template(body, 0)) return false;
  return Object.entries(parameters).every(([key, entry]) => name.test(key) && used.has(key) && validParameter(entry, 65_536)) &&
    Object.entries(ceilings).every(([path, limit]) => body !== undefined && pointer.test(path) &&
      typeof limit === 'string' && decimal.test(limit) && BigInt(limit) <= 9223372036854775807n) &&
    Object.entries(remember).every(([key, path]) => name.test(key) && typeof path === 'string' && pointer.test(path)) &&
    require_observed.every((key: unknown) => typeof key === 'string' && Object.hasOwn(parameters, key));
}

export function parseRequestPolicy(value: unknown): RequestPolicy {
  if (!closed(value, ['version', 'max_requests', 'max_requests_per_minute', 'routes']) || value.version !== 1 ||
      !int(value.max_requests, 1, 32) ||
      (value.max_requests_per_minute !== undefined && !int(value.max_requests_per_minute, 1, 120)) || !Array.isArray(value.routes) || value.routes.length < 1 || value.routes.length > 32 ||
      !value.routes.every(validRule) || new TextEncoder().encode(JSON.stringify(value)).byteLength > 128 * 1024) throw new Error('invalid request_policy');
  const routes = value.routes as RequestRule[];
  if (new Set(routes.map(({ id }) => id)).size !== routes.length) throw new Error('duplicate request policy route ID');
  return value as unknown as RequestPolicy;
}

export const BODY_AUTH_CAPABILITY = 'json-body-v1';

export function objectPointer(value: string): string[] {
  if (value.length > 512 || !/^\/(?:[^~/\p{Cc}]|~[01])+(?:\/(?:[^~/\p{Cc}]|~[01])+){0,11}$/u.test(value)) {
    throw new Error('invalid JSON object pointer');
  }
  return value.slice(1).split('/').map((part) => part.replaceAll('~1', '/').replaceAll('~0', '~'));
}

export function bodyAuthPlacement(raw: unknown, hosts: unknown, policy: RequestPolicy) {
  const invalid = () => new Error('invalid JSON body authentication placement');
  if (!closed(raw, ['kind', 'origin', 'method', 'path', 'pointer', 'response_fields']) ||
      raw.kind !== 'json_body' || !Array.isArray(hosts) || hosts.length !== 1 ||
      typeof hosts[0] !== 'string' || !/^[a-z0-9.-]+\.[a-z0-9-]+$/.test(hosts[0]) ||
      raw.origin !== `https://${hosts[0]}` || typeof raw.pointer !== 'string' ||
      typeof raw.method !== 'string' || typeof raw.path !== 'string' ||
      !jsonObject(raw.response_fields) || Object.keys(raw.response_fields).length > 16) throw invalid();
  if (new URL(raw.origin).hostname !== hosts[0] || /^\d+(?:\.\d+){3}$/.test(hosts[0])) throw invalid();
  const route = policy.routes[0];
  if (policy.routes.length !== 1 || !route?.body || route.path !== raw.path || route.method !== raw.method ||
      /[{}]/.test(raw.path) || Object.keys(route.query ?? {}).length || route.require_observed?.length ||
      Object.keys(route.remember ?? {}).length) throw invalid();

  const slot = objectPointer(raw.pointer);
  let node: unknown = route.body;
  for (const part of slot) {
    if (!jsonObject(node) || !Object.hasOwn(node, part)) throw invalid();
    node = node[part];
  }
  function countSlots(value: unknown): number {
    if (Array.isArray(value)) return value.reduce<number>((count, entry) => count + countSlots(entry), 0);
    if (!jsonObject(value)) return 0;
    if (Object.hasOwn(value, '$credential')) return 1;
    return Object.values(value).reduce<number>((count, entry) => count + countSlots(entry), 0);
  }
  if (!closed(node, ['$credential']) || node.$credential !== true || countSlots(route.body) !== 1 ||
      Object.hasOwn(route.parameters ?? {}, slot[0]!)) throw invalid();

  const response_fields = Object.fromEntries(Object.entries(raw.response_fields).map(([key, schema]) => {
    objectPointer(key);
    if (!validParameter(schema, 4096)) throw invalid();
    return [key, schema as Parameter];
  }));
  const paths = Object.keys(response_fields);
  if (paths.some((p) => paths.some((q) => p !== q && q.startsWith(p + '/')))) throw invalid();
  return { kind: 'json_body' as const, origin: raw.origin, method: raw.method, path: raw.path, pointer: raw.pointer, response_fields };
}
