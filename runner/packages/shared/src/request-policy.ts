// Versioned, closed HTTPS request rules, included verbatim in the canonical
// credential binding. A template node {"$parameter":"name"} inserts one value.
//
// Version 1 is frozen: its grammar and rendering never change, so a stored v1
// binding keeps its meaning and fingerprint. Version 2 adds bounded arrays,
// string enums, the {"$each"} and {"$item"} template nodes, and a receipt rule.
export interface ScalarParameterString { type: 'string'; max_length: number; enum?: string[] }
export type ScalarParameter =
  | ScalarParameterString
  | { type: 'integer'; min: number; max: number }
  | { type: 'boolean' };

export interface ObjectItems { type: 'object'; properties: Record<string, ScalarParameter> }

export interface ArrayParameter {
  type: 'array';
  max_items: number;
  min_items?: number;
  items: ScalarParameter | ObjectItems;
}

export type Parameter = ScalarParameter | ArrayParameter;

/** v2: how the platform derives a provider reference from a 2xx JSON response to a write. */
export interface ReceiptRule {
  /** JSON pointers whose string or integer values are joined with ':' into the provider reference. */
  provider_ref: string[];
  /** Response values (JSON pointer to scalar) that must all match before a receipt is recorded. */
  require?: Record<string, string | number | boolean | null>;
  /** JSON pointer to the count of rows or items the write changed, when the provider reports one. */
  affected_rows?: string;
}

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
  /** v2: remove top-level fields for one reviewed string enum value. */
  omit_when?: { parameter: string; equals: string; fields: string[] };
  /** v2, write and destructive routes only. */
  receipt?: ReceiptRule;
}

export interface RequestPolicy {
  version: 1 | 2;
  max_requests: number;
  max_requests_per_minute?: number;
  routes: RequestRule[];
}

export const MAX_ARRAY_ITEMS = 100;
export const MAX_ENUM_VALUES = 64;
export const MAX_ITEM_PROPERTIES = 16;

export const pathParameter = /^\{([A-Za-z][A-Za-z0-9_]{0,63})\}$/;
const name = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
export const safePath = /^\/(?:[A-Za-z0-9_~.:%@!$&'()*+,=-]+(?:\/[A-Za-z0-9_~.:%@!$&'()*+,=-]+)*)?$/;
export const responsePointer = /^(?:\/(?:[A-Za-z0-9_.-]+)){1,12}$/;
const decimal = /^(?:0|[1-9][0-9]{0,18})$/;
const utf8Length = (value: string) => new TextEncoder().encode(value).byteLength;

export function jsonObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function closed(value: unknown, allowed: string[]): value is Record<string, unknown> {
  return jsonObject(value) && Object.keys(value).every((key) => allowed.includes(key));
}

const int = (value: unknown, min: number, max: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min && value <= max;

function validScalar(value: unknown, maxStringBytes: number, version: 1 | 2): value is ScalarParameter {
  if (!closed(value, ['type', 'max_length', 'min', 'max', 'enum'])) return false;
  switch (value.type) {
    case 'string': {
      if (!int(value.max_length, 1, maxStringBytes)) return false;
      if (value.enum === undefined) return Object.keys(value).length === 2;
      const { enum: values, max_length } = value;
      return version === 2 && Object.keys(value).length === 3 && Array.isArray(values) &&
        values.length >= 1 && values.length <= MAX_ENUM_VALUES && new Set(values).size === values.length &&
        values.every((entry) => typeof entry === 'string' && utf8Length(entry) <= max_length);
    }
    case 'integer': return Object.keys(value).length === 3 && int(value.min, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) &&
      int(value.max, value.min, Number.MAX_SAFE_INTEGER);
    case 'boolean': return Object.keys(value).length === 1;
    default: return false;
  }
}

function validArray(value: unknown): value is ArrayParameter {
  if (!closed(value, ['type', 'max_items', 'min_items', 'items']) || value.type !== 'array' ||
      !int(value.max_items, 1, MAX_ARRAY_ITEMS) ||
      (value.min_items !== undefined && !int(value.min_items, 0, value.max_items))) return false;
  const { items } = value;
  if (jsonObject(items) && items.type === 'object') {
    if (!closed(items, ['type', 'properties']) || !jsonObject(items.properties)) return false;
    const entries = Object.entries(items.properties);
    return entries.length >= 1 && entries.length <= MAX_ITEM_PROPERTIES &&
      entries.every(([key, entry]) => name.test(key) && validScalar(entry, 65_536, 2));
  }
  return validScalar(items, 65_536, 2);
}

function validParameter(value: unknown, version: 1 | 2): value is Parameter {
  return validScalar(value, 65_536, version) || (version === 2 && validArray(value));
}

export function templateParameter(value: unknown): string | undefined {
  return closed(value, ['$parameter']) && typeof value.$parameter === 'string' ? value.$parameter : undefined;
}

/** v2 template node {"$item":"property"}: one property of the current {"$each"} item. */
export function templateItem(value: unknown): string | undefined {
  return closed(value, ['$item']) && typeof value.$item === 'string' ? value.$item : undefined;
}

/** v2 template node {"$each":"array", "as": template} or {"$each", "by": "property", "as": {value: template}}. */
export interface EachNode { $each: string; by?: string; as: unknown }

export function templateEach(value: unknown): EachNode | undefined {
  if (!jsonObject(value) || !Object.hasOwn(value, '$each') || !closed(value, ['$each', 'by', 'as']) ||
      typeof value.$each !== 'string' || !Object.hasOwn(value, 'as') ||
      (value.by !== undefined && typeof value.by !== 'string')) return undefined;
  return value as unknown as EachNode;
}

function validReceipt(value: unknown): value is ReceiptRule {
  if (!closed(value, ['provider_ref', 'require', 'affected_rows'])) return false;
  const { provider_ref, require = {}, affected_rows } = value;
  return Array.isArray(provider_ref) && provider_ref.length >= 1 && provider_ref.length <= 4 &&
    provider_ref.every((entry) => typeof entry === 'string' && responsePointer.test(entry)) &&
    jsonObject(require) && Object.keys(require).length <= 8 &&
    Object.entries(require).every(([path, expected]) => responsePointer.test(path) &&
      (expected === null || typeof expected === 'boolean' || int(expected, Number.MIN_SAFE_INTEGER, Number.MAX_SAFE_INTEGER) ||
        (typeof expected === 'string' && utf8Length(expected) <= 256))) &&
    (affected_rows === undefined || (typeof affected_rows === 'string' && responsePointer.test(affected_rows)));
}

function containsCredential(node: unknown): boolean {
  return jsonObject(node) && Object.hasOwn(node, '$credential') ||
    (Array.isArray(node) || jsonObject(node)) && Object.values(node).some(containsCredential);
}

function validRule(value: unknown, version: 1 | 2): boolean {
  const fields = ['id', 'method', 'path', 'effect', 'parameters', 'query', 'body', 'ceilings', 'remember', 'require_observed'];
  if (!closed(value, version === 2 ? [...fields, 'receipt', 'omit_when'] : fields)) return false;
  const { id, method, path, effect, parameters = {}, query = {}, body, ceilings = {}, remember = {}, require_observed = [], receipt } = value;
  if (typeof id !== 'string' || !name.test(id) || typeof method !== 'string' ||
      !['GET', 'HEAD', 'OPTIONS', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method) ||
      !['read', 'write', 'destructive'].includes(String(effect)) ||
      typeof path !== 'string' || path.length > 1024 || !path.startsWith('/') ||
      !jsonObject(parameters) || !jsonObject(query) || !jsonObject(ceilings) || !jsonObject(remember) ||
      !Array.isArray(require_observed) || Object.keys(parameters).length > 32 ||
      (body !== undefined && (!jsonObject(body) || ['GET', 'HEAD', 'OPTIONS'].includes(method)))) return false;
  if (receipt !== undefined && (effect === 'read' || !validReceipt(receipt))) return false;
  if (!Object.entries(parameters).every(([key, entry]) => name.test(key) && validParameter(entry, version))) return false;
  const schemas = parameters as Record<string, Parameter>;

  // Path, query and observed references take scalars; only body templates take arrays.
  const used = new Set<string>();
  const use = (key: string, scalarOnly: boolean) => {
    used.add(key);
    return Object.hasOwn(schemas, key) && (!scalarOnly || schemas[key]!.type !== 'array');
  };
  const parts = path.slice(1).split('/');
  if (path !== '/' && !parts.every((part) => {
    const param = pathParameter.exec(part)?.[1];
    return param ? use(param, true) : /^[A-Za-z0-9_~.@!$&'()*+,=:-]+$/.test(part) && part !== '.' && part !== '..';
  })) return false;

  function template(node: unknown, depth: number, item?: ObjectItems): boolean {
    if (depth > 16) return false;
    if (jsonObject(node)) {
      if (Object.hasOwn(node, '$parameter')) {
        const param = templateParameter(node);
        return param !== undefined && use(param, false);
      }
      if (version === 2 && Object.hasOwn(node, '$item')) {
        const property = templateItem(node);
        return property !== undefined && item !== undefined && Object.hasOwn(item.properties, property);
      }
      if (version === 2 && Object.hasOwn(node, '$each')) {
        const each = templateEach(node);
        // One level of iteration: an item template cannot iterate again.
        if (!each || item || !use(each.$each, false)) return false;
        const array = schemas[each.$each]!;
        if (array.type !== 'array' || array.items.type !== 'object') return false;
        const items = array.items;
        if (each.by === undefined) return template(each.as, depth + 1, items);
        const selector = Object.hasOwn(items.properties, each.by) ? items.properties[each.by] : undefined;
        if (selector?.type !== 'string' || !selector.enum || !jsonObject(each.as)) return false;
        const variants = Object.keys(each.as);
        return variants.length === selector.enum.length && selector.enum.every((entry) => Object.hasOwn(each.as as object, entry)) &&
          Object.values(each.as).every((entry) => template(entry, depth + 1, items));
      }
      return Object.values(node).every((entry) => template(entry, depth + 1, item));
    }
    if (Array.isArray(node)) return node.every((entry) => template(entry, depth + 1, item));
    return node === null || ['string', 'boolean'].includes(typeof node) || Number.isFinite(node);
  }

  if (!Object.entries(query).every(([key, entry]) => name.test(key) &&
      (typeof entry === 'string' || (templateParameter(entry) !== undefined && use(templateParameter(entry)!, true))))) return false;
  if (body && !template(body, 0)) return false;
  if (value.omit_when !== undefined) {
    const rule = value.omit_when;
    if (!body || !closed(rule, ['parameter', 'equals', 'fields']) || typeof rule.parameter !== 'string' ||
        !Object.hasOwn(schemas, rule.parameter) || typeof rule.equals !== 'string') return false;
    const selector = schemas[rule.parameter]!;
    if (selector.type !== 'string' || !selector.enum?.includes(rule.equals) ||
        !Array.isArray(rule.fields) || !rule.fields.length || rule.fields.length > 16 ||
        !rule.fields.every(field => typeof field === 'string' && name.test(field) && Object.hasOwn(body, field) &&
          !containsCredential(body[field]))) return false;
  }
  return Object.keys(schemas).every((key) => used.has(key)) &&
    Object.entries(ceilings).every(([path, limit]) => body !== undefined && responsePointer.test(path) &&
      typeof limit === 'string' && decimal.test(limit) && BigInt(limit) <= 9223372036854775807n) &&
    Object.entries(remember).every(([key, path]) => name.test(key) && typeof path === 'string' && responsePointer.test(path)) &&
    require_observed.every((key: unknown) => typeof key === 'string' && Object.hasOwn(schemas, key) && schemas[key]!.type !== 'array');
}

export function parseRequestPolicy(value: unknown): RequestPolicy {
  if (!closed(value, ['version', 'max_requests', 'max_requests_per_minute', 'routes']) || (value.version !== 1 && value.version !== 2) ||
      !int(value.max_requests, 1, 200) ||
      (value.max_requests_per_minute !== undefined && !int(value.max_requests_per_minute, 1, 120)) || !Array.isArray(value.routes) || value.routes.length < 1 || value.routes.length > 32 ||
      !value.routes.every((route) => validRule(route, value.version as 1 | 2)) || new TextEncoder().encode(JSON.stringify(value)).byteLength > 128 * 1024) throw new Error('invalid request_policy');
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
    if (!validScalar(schema, 4096, 1)) throw invalid();
    return [key, schema];
  }));
  const paths = Object.keys(response_fields);
  if (paths.some((p) => paths.some((q) => p !== q && q.startsWith(p + '/')))) throw invalid();
  return { kind: 'json_body' as const, origin: raw.origin, method: raw.method, path: raw.path, pointer: raw.pointer, response_fields };
}

/**
 * A reviewed connection test grants one separate read, never a run route.
 * An omitted test historically hashes as GET /. Only allow that default
 * when the policy itself permits it, including during a rolling upgrade.
 */
export function allowsManagedTest(policy: unknown, method: string, target: string, explicitPath: boolean): boolean {
  if ((method !== 'GET' && method !== 'HEAD') || typeof target !== 'string' || !target.startsWith('/')) return false;
  const url = new URL('https://probe.invalid' + target);
  if (url.pathname + url.search !== target || !safePath.test(url.pathname) || url.pathname.includes('%')) return false;
  const parts = url.pathname.split('/');
  const matches = parseRequestPolicy(policy).routes.filter((rule) => {
    const pattern = rule.path.split('/');
    return rule.method === method && parts.length === pattern.length &&
      pattern.every((part, i) => part === parts[i] || pathParameter.test(part));
  });
  // Even GET can be classified as a write. A test must never perform one.
  if (matches.some((route) => route.effect !== 'read')) return false;
  if (explicitPath) return true;
  const [route] = matches;
  return matches.length === 1 && route?.path === target && !route.query && !route.require_observed?.length;
}
