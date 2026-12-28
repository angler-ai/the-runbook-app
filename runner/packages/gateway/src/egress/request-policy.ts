import { HttpError } from '@runbook/runner-shared/http';
import { canonicalJson } from '@runbook/runner-shared/binding';
import { providerRef } from '@runbook/runner-shared/gateway-operation';
import {
  jsonObject, parseRequestPolicy, pathParameter, safePath, templateEach, templateItem, templateParameter,
  type Parameter, type ReceiptRule, type RequestRule, type ScalarParameter,
} from '@runbook/runner-shared/request-policy';
import { deny } from './rules.ts';
import type { SubstitutionRequest } from './substitute.ts';

// JSON.parse establishes the grammar. Scan the original tokens as well so
// duplicate member names (including escaped spellings) are rejected before
// values are interpreted. Bound depth before passing objects to templates.
export function strictJson(bytes: Buffer): unknown {
  const source = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  const result: unknown = JSON.parse(source);
  const stack: (Set<string> | null)[] = [];
  for (const { 0: token, index } of source.matchAll(/"(?:[^"\\]|\\.)*"|[{}[\]]/g)) {
    if (token === '{' || token === '[') {
      if (stack.length >= 32) deny();
      stack.push(token === '{' ? new Set() : null);
    } else if (token === '}' || token === ']') stack.pop();
    else if (stack.at(-1) && /^\s*:/.test(source.slice(index! + token.length))) {
      const key = JSON.parse(token) as string;
      const keys = stack.at(-1)!;
      if (keys.has(key)) deny();
      keys.add(key);
    }
  }
  return result;
}

function pointer(value: unknown, path: string): unknown {
  for (const part of path.slice(1).split('/')) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) return undefined;
    value = (value as Record<string, unknown>)[part];
  }
  return value;
}

function matchPath(pattern: string, path: string): [string, string][] | undefined {
  const parts = path.split('/');
  const patterns = pattern.split('/');
  if (parts.length !== patterns.length) return;
  const params: [string, string][] = [];
  for (const [index, part] of patterns.entries()) {
    const param = pathParameter.exec(part)?.[1];
    if (param) {
      // Dynamic paths intentionally use URL-safe opaque segments only.
      if (!/^[A-Za-z0-9_~.-]{1,1024}$/.test(parts[index]!)) return;
      params.push([param, parts[index]!]);
    } else if (parts[index] !== part) return;
  }
  return params;
}

type Scalar = string | number | boolean;
type Value = Scalar | Scalar[] | Record<string, Scalar>[];

function scalarValue(schema: ScalarParameter, value: unknown): Scalar | undefined {
  if (schema.type === 'string' && typeof value === 'string' && Buffer.byteLength(value) <= schema.max_length &&
      (!schema.enum || schema.enum.includes(value))) return value;
  if (schema.type === 'integer' && typeof value === 'number' && Number.isSafeInteger(value) &&
      value >= schema.min && value <= schema.max) return value;
  if (schema.type === 'boolean' && typeof value === 'boolean') return value;
  return undefined;
}

// Returns a fresh copy built only from declared fields, or undefined.
function typedValue(schema: Parameter, value: unknown, textual: boolean): Value | undefined {
  if (schema.type !== 'array') return scalarValue(schema, value);
  if (textual || !Array.isArray(value) || value.length > schema.max_items || value.length < (schema.min_items ?? 0)) return undefined;
  const { items } = schema;
  if (items.type !== 'object') {
    const result = value.map((entry) => scalarValue(items, entry));
    return result.every((entry) => entry !== undefined) ? result as Scalar[] : undefined;
  }
  const keys = Object.keys(items.properties);
  const result: Record<string, Scalar>[] = [];
  for (const entry of value) {
    if (!jsonObject(entry) || Object.keys(entry).length !== keys.length) return undefined;
    const item: Record<string, Scalar> = {};
    for (const key of keys) {
      const field = Object.hasOwn(entry, key) ? scalarValue(items.properties[key]!, entry[key]) : undefined;
      if (field === undefined) return undefined;
      item[key] = field;
    }
    result.push(item);
  }
  return result;
}

// Frozen v1 rendering: only {"$parameter"} is a template node.
function renderV1(node: unknown, values: Map<string, Value>): unknown {
  const param = templateParameter(node);
  if (param !== undefined) return values.get(param);
  if (Array.isArray(node)) return node.map((entry) => renderV1(entry, values));
  if (jsonObject(node)) return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, renderV1(value, values)]));
  return node;
}

// v2 adds {"$each"}, which yields one rendered template per array item and
// is spliced in place when it is an array element, and {"$item"}.
function renderV2(node: unknown, values: Map<string, Value>, item?: Record<string, Scalar>): unknown {
  const param = templateParameter(node);
  if (param !== undefined) return values.get(param);
  const property = templateItem(node);
  if (property !== undefined) return item![property];
  const each = templateEach(node);
  if (each) {
    return (values.get(each.$each) as Record<string, Scalar>[]).map((entry) => renderV2(
      each.by === undefined ? each.as : (each.as as Record<string, unknown>)[entry[each.by] as string], values, entry));
  }
  if (Array.isArray(node)) {
    return node.flatMap((entry) => templateEach(entry) ? renderV2(entry, values, item) as unknown[] : [renderV2(entry, values, item)]);
  }
  if (jsonObject(node)) return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, renderV2(value, values, item)]));
  return node;
}

export interface DeclaredReceipt { provider_ref: string; affected_rows?: string }

/**
 * Applies a route's v2 receipt rule to the response the function receives.
 * Returns nothing unless the status is 2xx, the body is strict JSON, every
 * `require` value matches, and the reference parts are non-empty strings or
 * integers that join into a valid provider reference.
 */
export function receiptFromResponse(rule: ReceiptRule, status: number, bytes: Buffer): DeclaredReceipt | undefined {
  if (status < 200 || status >= 300) return undefined;
  let result: unknown;
  try { result = strictJson(bytes); } catch { return undefined; }
  for (const [path, expected] of Object.entries(rule.require ?? {})) {
    if (pointer(result, path) !== expected) return undefined;
  }
  const parts: string[] = [];
  for (const path of rule.provider_ref) {
    const value = pointer(result, path);
    if (typeof value === 'string' && value.length) parts.push(value);
    else if (Number.isSafeInteger(value)) parts.push(String(value));
    else return undefined;
  }
  const provider_ref = parts.join(':');
  if (!providerRef(provider_ref)) return undefined;
  const count = rule.affected_rows === undefined ? undefined : pointer(result, rule.affected_rows);
  // BigQuery reports DML counts as Int64 decimal strings.
  const affected_rows = typeof count === 'number' && Number.isSafeInteger(count) && count >= 0 ? String(count) :
    typeof count === 'string' && /^(?:0|[1-9][0-9]{0,18})$/.test(count) ? count : undefined;
  return { provider_ref, ...(affected_rows !== undefined && { affected_rows }) };
}

// Installations share this budget across listeners in each gateway process.
export class ConnectionRates {
  private readonly windows = new Map<string, { count: number; expires: number }>();

  admit(key: string, limit: number, now = Date.now()): void {
    const window = this.windows.get(key);
    if (window && window.expires > now) {
      if (window.count >= limit) throw new HttpError(429, 'egress.limit', 'connection rate exceeded');
      window.count++;
      return;
    }
    if (this.windows.size >= 4096) {
      for (const [id, entry] of this.windows) if (entry.expires <= now) this.windows.delete(id);
      if (this.windows.size >= 4096) throw new HttpError(429, 'egress.limit', 'connection capacity exceeded');
    }
    this.windows.set(key, { count: 1, expires: now + 60_000 });
  }
}

export class RequestPolicies {
  private readonly counts = new Map<string, number>();
  private readonly references = new Map<string, Set<string>>();

  prepare(connection: string, raw: unknown, request: SubstitutionRequest & { method: string }) {
    let policy;
    try { policy = parseRequestPolicy(raw); } catch { return deny(); }
    const split = request.target.indexOf('?');
    const path = split < 0 ? request.target : request.target.slice(0, split);
    if (!safePath.test(path) || path.split('/').some((part) => part === '.' || part === '..')) deny();
    const matches: { route: RequestRule; params: [string, string][] }[] = [];
    for (const route of policy.routes) {
      if (route.method !== request.method) continue;
      const params = matchPath(route.path, path);
      if (params) matches.push({ route, params });
    }
    if (matches.length !== 1) deny();
    const { route, params: pathValues } = matches[0]!;
    const parameters = route.parameters ?? {};
    const values = new Map<string, Value>();
    const assign = (key: string, value: unknown, textual: boolean) => {
      const schema = parameters[key];
      if (!Object.hasOwn(parameters, key) || !schema || values.has(key)) deny();
      // Path and query values arrive as text; body values keep their JSON type.
      if (textual && typeof value === 'string' && schema.type !== 'array') {
        if (schema.type === 'integer' && /^-?(?:0|[1-9][0-9]*)$/.test(value)) value = Number(value);
        if (schema.type === 'boolean' && (value === 'true' || value === 'false')) value = value === 'true';
      }
      values.set(key, typedValue(schema, value, textual) ?? deny());
    };
    for (const [key, value] of pathValues) assign(key, value, true);

    const receivedQuery = new URLSearchParams(split < 0 ? '' : request.target.slice(split + 1));
    const query = new URLSearchParams();
    if (receivedQuery.size !== Object.keys(route.query ?? {}).length) deny();
    for (const [key, expected] of Object.entries(route.query ?? {}).sort(([a], [b]) => a.localeCompare(b))) {
      const supplied = receivedQuery.getAll(key);
      if (supplied.length !== 1) deny();
      if (typeof expected === 'string') {
        if (supplied[0] !== expected) deny();
        query.set(key, expected);
      } else {
        assign(expected.$parameter, supplied[0], true);
        query.set(key, String(values.get(expected.$parameter)));
      }
    }

    const encoding = request.headers.get('content-encoding');
    if (encoding && encoding !== 'identity') deny();
    let body = Buffer.alloc(0);
    if (route.body) {
      if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers.get('content-type') ?? '')) deny();
      const fields = strictJson(request.body);
      if (!jsonObject(fields)) deny();
      for (const [key, value] of Object.entries(fields)) assign(key, value, false);
      if (values.size !== Object.keys(parameters).length) deny();
      const rendered = policy.version === 1 ? renderV1(route.body, values) : renderV2(route.body, values);
      const omit = route.omit_when;
      if (omit && values.get(omit.parameter) === omit.equals) {
        if (!jsonObject(rendered)) deny();
        for (const field of omit.fields) delete rendered[field];
      }
      for (const [path, limit] of Object.entries(route.ceilings ?? {})) {
        const value = pointer(rendered, path);
        if (!(typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) &&
            !(typeof value === 'string' && /^(0|[1-9][0-9]{0,18})$/.test(value))) deny();
        if (BigInt(value as number | string) > BigInt(limit)) deny();
      }
      body = Buffer.from(canonicalJson(rendered));
    } else if (request.body.length || values.size !== Object.keys(parameters).length) deny();

    const referenceKey = (tuple: [string, unknown][]) => JSON.stringify([request.host, tuple.sort(([a], [b]) => a.localeCompare(b))]);
    if (route.require_observed?.length) {
      const tuple = route.require_observed.map((key): [string, unknown] => [key, values.get(key)]);
      if (!this.references.get(connection)?.has(referenceKey(tuple))) deny();
    }

    return {
      route, body, maxRequests: policy.max_requests, rate: policy.max_requests_per_minute ?? 120, target: query.size ? `${path}?${query}` : path,
      admit: (ceiling = 32) => {
        const next = (this.counts.get(connection) ?? 0) + 1;
        if (next > Math.min(ceiling, policy.max_requests)) deny();
        this.counts.set(connection, next);
      },
      observe: (bytes: Buffer) => {
        if (!route.remember || !Object.keys(route.remember).length) return;
        let result: unknown;
        try { result = strictJson(bytes); } catch { return; }
        const observed = this.references.get(connection) ?? new Set<string>();
        const tuple = Object.entries(route.remember).map(([key, field]): [string, unknown] => [key, pointer(result, field)]);
        if (observed.size < 256 && tuple.every(([, value]) => (typeof value === 'string' && value.length <= 1024) ||
            typeof value === 'boolean' || Number.isSafeInteger(value))) observed.add(referenceKey(tuple));
        this.references.set(connection, observed);
      },
    };
  }
}
