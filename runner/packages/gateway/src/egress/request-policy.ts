import { HttpError } from '@runbook/runner-shared/http';
import { canonicalJson } from '@runbook/runner-shared/binding';
import { jsonObject, parseRequestPolicy, pathParameter, safePath, templateParameter, type RequestRule } from '@runbook/runner-shared/request-policy';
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
    const values = new Map<string, string | number | boolean>();
    const assign = (key: string, value: unknown, textual: boolean) => {
      const schema = parameters[key];
      if (!Object.hasOwn(parameters, key) || !schema || values.has(key)) deny();
      if (textual && typeof value === 'string') {
        if (schema.type === 'integer' && /^-?(?:0|[1-9][0-9]*)$/.test(value)) value = Number(value);
        if (schema.type === 'boolean' && (value === 'true' || value === 'false')) value = value === 'true';
      }
      if (schema.type === 'string' && typeof value === 'string' && Buffer.byteLength(value) <= schema.max_length) values.set(key, value);
      else if (schema.type === 'integer' && typeof value === 'number' && Number.isSafeInteger(value) &&
          value >= schema.min && value <= schema.max) values.set(key, value);
      else if (schema.type === 'boolean' && typeof value === 'boolean') values.set(key, value);
      else deny();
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
      const render = (node: unknown): unknown => {
        const param = templateParameter(node);
        if (param !== undefined) return values.get(param);
        if (Array.isArray(node)) return node.map(render);
        if (jsonObject(node)) return Object.fromEntries(Object.entries(node).map(([key, value]) => [key, render(value)]));
        return node;
      };
      const rendered = render(route.body);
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
      route, body, rate: policy.max_requests_per_minute ?? 120, target: query.size ? `${path}?${query}` : path,
      admit: () => {
        const next = (this.counts.get(connection) ?? 0) + 1;
        if (next > policy.max_requests) deny();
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
