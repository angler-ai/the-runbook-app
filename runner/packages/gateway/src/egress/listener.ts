import { activeContext, clientKind, inSpan, scopedSpan, serverKind, stripTraceHeaders } from '@runbook/runner-shared/telemetry';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { TLSSocket } from 'node:tls';
import type { Socket } from 'node:net';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import { bindingHash, canonicalJson } from '@runbook/runner-shared/binding';
import { allowsLabel, confirmsKeyedWrite, gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import { isCredentialPlaceholder, MAX_GENERIC_SECRET_BYTES } from '@runbook/runner-shared/credential-source';
import { bodyAuthPlacement, jsonObject, parseRequestPolicy } from '@runbook/runner-shared/request-policy';
import { HttpError } from '@runbook/runner-shared/http';
import type { EgressPolicy, MaterialPush } from '@runbook/runner-shared/contracts/internal';
import type { SandboxCredentialVariable } from '@runbook/runner-shared/contracts/environments';
import type { MaterialStore } from '../material.ts';
import { sandboxCA } from './tls.ts';
import { checkAuthority, checkMethod, connectHost, deny, pinnedAddress, policyForHost, type HostRules } from './rules.ts';
import { bodyAuthResponse, insertBodyAuth, removeBodyAuthMarker } from './body-auth.ts';
import { injectHeader } from './inject.ts';
import { responseGuard } from './guard.ts';
import { MAX_SUBSTITUTION_BODY_BYTES, newPlaceholder, substituteSecrets, type SecretRelease } from './substitute.ts';

import { RequestPolicies, strictJson, type ConnectionRates } from './request-policy.ts';
import { Exchanges, type ReceiptFence } from './receipts.ts';

export type ListenerVariable = SandboxCredentialVariable;

/** Writes an audit entry through runner-api. Never given a value. */
export type EgressAudit = (action: 'credential.env_injected' | 'credential.placeholder_blocked' | 'credential.request_admitted', credentialId: string,
  detail: Record<string, string>) => Promise<void>;

const isSecret = (release: MaterialPush) => typeof release.material.fields.value === 'string' && !release.material.mcp_oauth;


export class ListenerSecret {
  readonly value = randomBytes(32).toString('base64url');

  get header(): string {
    return `Basic ${Buffer.from(`runbook:${this.value}`).toString('base64')}`;
  }

  accepts(header: string | undefined): boolean {
    const expected = Buffer.from(this.header);
    const supplied = Buffer.from(header ?? '');
    return supplied.length === expected.length && timingSafeEqual(supplied, expected);
  }
}


const requestSpanLimit = 100;
const hopHeaders = ['connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization', 'transfer-encoding',
  'te', 'trailer', 'upgrade', 'content-length', 'expect'];

function endToEnd(raw: http.IncomingHttpHeaders): Headers {
  const headers = new Headers();
  const excluded = new Set([...hopHeaders, ...(raw.connection ?? '').toLowerCase().split(',').map((part) => part.trim())]);
  for (const [name, value] of Object.entries(raw)) {
    if (value !== undefined && !excluded.has(name)) headers.set(name, Array.isArray(value) ? value.join(', ') : value);
  }
  return headers;
}

async function readBounded(stream: http.IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let length = 0;
  for await (const part of stream) {
    const chunk = part as Buffer;
    length += chunk.length;
    if (length > max) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function sandboxListener(options: {
  claims: GrantClaims;
  store: MaterialStore;
  layers: readonly HostRules[];
  environmentRules?: HostRules;
  policy?: () => Promise<EgressPolicy>;
  listenHost: string;
  publicHost: string;
  port?: number;
  onClose?: () => void;
  variables?: readonly ListenerVariable[];
  audit?: EgressAudit;
  receiptFence?: ReceiptFence;
  rates?: ConnectionRates;
  controlPlaneHosts?: ReadonlySet<string>;
  sourceRead?: (claims: GrantClaims, action: 'detail' | 'report', continuation?: string) =>
    Promise<{ data_base64: string; continuation?: string }>;
  live?: () => Promise<void>;
  googleToken?: (release: MaterialPush) => Promise<{ token: string; expiresAt: number }>;
  resolve?: typeof pinnedAddress;
  send?: typeof sendHttps;
}) {
  const { store } = options;
  const parent = activeContext();
  let claims = options.claims;
  let expires = claims.exp * 1000;
  const secret = new ListenerSecret();
  // Reassigned only by a renewal that confirms a keyed write (read-only from then on).
  let context = gatewayClaim(claims);
  const ca = await sandboxCA();
  const exchanges = new Exchanges(options.receiptFence);
  const policies = new RequestPolicies();
  const releaseIsGoogle = (release: MaterialPush) => release.binding.type === 'google-identity';
  const currentDeadline = () => Math.min(expires, claims.step_deadline_ms ?? expires);
  function checkLive() {
    if (closed || !store.active(claims) || Date.now() >= currentDeadline()) deny();
  }
  async function policy(): Promise<EgressPolicy> {
    checkLive();
    if (context.function || context.keyed) {
      if (!options.live) deny();
      await options.live();
    }
    return options.policy ? options.policy() : { layers: options.layers, destructive: false, credentialLabels: {} };
  }
  function allowedReleases(current: EgressPolicy) {
    return store.forStep(claims).filter(({ binding, delivery, credential_id }) => {
      const label = Object.hasOwn(current.credentialLabels, credential_id) && current.credentialLabels[credential_id];
      const declared = context.function ? Object.values(context.function.execution.connections).some((pin) => pin.connection_id === credential_id) :
        claims.connections === null || claims.connections.includes(credential_id);
      return delivery === 'proxy' && declared &&
        allowsLabel(label, claims.destructive && current.destructive, context.readOnly) && Array.isArray(binding.hosts);
    });
  }
  function secretReleases(allowed: readonly MaterialPush[]) {
    return new Map<string, SecretRelease>(allowed.filter(isSecret).map((release) => [release.credential_id,
      { value: release.material.fields.value!, hosts: release.binding.hosts as string[] }]));
  }
  async function proxyPolicy(host: string, selector?: string) {
    const current = await policy();
    if (claims.reach === 'read' && (!claims.network?.includes(host) ||
        !current.layers.every((rules) => Object.hasOwn(rules, host) && rules[host] === 'read'))) deny();
    const releases = store.forStep(claims);
    const allowed = allowedReleases(current);
    const pins = context.function?.execution.connections;
    const pin = selector !== undefined && pins && Object.hasOwn(pins, selector) ? pins[selector] : undefined;
    if (pins && !pin) deny();
    if (pin && context.function?.purpose.kind === 'draft_test' && pin.privilege !== 'read') {
      throw new HttpError(403, 'egress.draft_write_denied', 'draft tests cannot use write or destructive connections');
    }
    const candidates = allowed.filter(({ binding, credential_id }) =>
      (binding.hosts as string[]).includes(host) && (!pin || pin.connection_id === credential_id));
    // A policy-bearing credential owns its own request classification. Never
    // merge it with the authority or placeholders from another credential.
    const managed = candidates.filter(({ binding }) => binding.request_policy !== undefined || binding.type === 'google-identity');
    if (managed.length && candidates.length !== 1) deny();
    // At most one credential sets a header on a host. Any number of secrets
    // may be substituted there, each only where its placeholder appears.
    const headers = candidates.filter((release) => !isSecret(release));
    if (!candidates.length || headers.length > 1) deny();
    const baseAccess = policyForHost(host, current.layers, candidates[0]!.binding.hosts as string[]);
    const env = options.environmentRules;
    if (env && !Object.hasOwn(env, host)) deny();
    const access = env?.[host] === 'read' ? 'read' : baseAccess;
    const release = managed[0] ?? headers[0];
    const label = release && current.credentialLabels[release.credential_id];
    if (pin && (!release || !release.credential_type || label !== pin.privilege ||
        bindingHash(release.credential_type, release.binding).toString('hex') !== pin.fingerprint)) deny();
    if (release && current.bindingHashes &&
        (release.binding.request_policy !== undefined || Object.hasOwn(current.bindingHashes, release.credential_id)) &&
        (!release.credential_type ||
          current.bindingHashes[release.credential_id] !== bindingHash(release.credential_type, release.binding).toString('hex'))) deny();
    if ((context.function || context.keyed || (release && releaseIsGoogle(release))) && release?.binding.request_policy === undefined) deny();
    const connectionName = release && current.connectionNames && Object.hasOwn(current.connectionNames, release.credential_id)
      ? current.connectionNames[release.credential_id] : undefined;
    return { releases, release, connectionName, secrets: secretReleases(managed.length ? candidates : allowed), access, label, pin };
  }
  // The sandbox's placeholders for `secret` credentials, by placeholder.
  const placeholders = new Map<string, string>();
  const issued = new Map<string, string>();
  const env: Record<string, string> = {};
  async function credentialVariables(variables: readonly ListenerVariable[]) {
    const current = await policy();
    const allowed = allowedReleases(current);
    const secrets = secretReleases(allowed);
    const managed = new Set(allowed.filter(({ binding }) => binding.request_policy !== undefined).map(({ credential_id }) => credential_id));
    for (const variable of variables) {
      const release = secrets.get(variable.credential_id);
      if (!context.readOnly && !context.function && !context.keyed && !managed.has(variable.credential_id) && variable.value && release && options.audit &&
          current.envValues?.includes(variable.credential_id) &&
          (!variable.file || Buffer.byteLength(release.value) <= MAX_GENERIC_SECRET_BYTES)) {
        // Every real value handed to a sandbox is audited first.
        await options.audit('credential.env_injected', variable.credential_id, { variable: variable.name, ...(variable.file && { file: variable.file.file }) });
        env[variable.name] = release.value;
        continue;
      }
      if (variable.placeholder === false || (release && !release.hosts.length)) continue;
      // Hosted credentials may still use a placeholder when real-value delivery is unavailable.
      const placeholder = newPlaceholder();
      env[variable.name] = placeholder;
      issued.set(placeholder, variable.credential_id);
      if (variable.substitute || variable.value) placeholders.set(placeholder, variable.credential_id);
    }
  }
  const blocked = new Set<string>();
  const tunnels = new WeakMap<Socket, { host: string; address: Awaited<ReturnType<typeof pinnedAddress>> }>();
  const sockets = new Set<Socket>();
  let calls = 0;
  let inFlight = 0;
  let transferred = 0;
  const attempt = new AbortController();
  const requestLimit = 256 * 1024;
  const responseLimit = 1024 * 1024;
  function budget(bytes: number) {
    transferred += bytes;
    if (transferred > 4 * 1024 * 1024) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
  }

  async function dispatch(host: string, target: string, method: string, headers: Headers, received: Buffer,
    address?: Awaited<ReturnType<typeof pinnedAddress>>, traced = false, selector?: string, authPlaceholder?: string) {
    if (context.function?.purpose.kind === 'invocation' && options.controlPlaneHosts?.has(host)) deny();
    const { releases, release, connectionName, secrets, access, label, pin } = await proxyPolicy(host, selector);
    const managed = release?.binding.request_policy !== undefined;
    const placement = release?.binding.auth_placement === undefined ? undefined :
      bodyAuthPlacement(release.binding.auth_placement, release.binding.hosts, parseRequestPolicy(release.binding.request_policy));
    const bodyAuthKey = placement ? release?.material.fields.key : undefined;
    if (placement && (release?.credential_type !== 'api-key' || !context.function || !selector || !bodyAuthKey ||
        placement.origin !== `https://${host}` || placement.method !== method || placement.path !== target)) deny();
    if (authPlaceholder !== undefined && (!placement || issued.get(authPlaceholder) !== release?.credential_id)) deny();
    if (managed && release) {
      if (received.length > requestLimit || ++calls > 32) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
      budget(received.length);
    }
    const prepared = managed && release ? policies.prepare(release.credential_id, release.binding.request_policy,
      { host, target, method, headers, body: received }) : undefined;
    const effect = prepared?.route.effect;
    if (!effect) checkMethod(access, method);
    const mutation = effect !== undefined && effect !== 'read';
    if (mutation && ((context.function && !context.keyed) || context.readOnly || access !== 'write' || label === 'read' ||
        (effect === 'destructive' && label !== 'destructive') || (pin && !pin.permits_mutation))) deny();

    const authName = typeof release?.binding.header_name === 'string' ? release.binding.header_name : 'authorization';
    const authValue = headers.get(authName);
    if (managed) {
      // Forward only application headers with known semantics. In particular
      // method overrides, cookies and alternate authentication cannot reach it.
      for (const name of headers.keys()) {
        if (['host', 'accept', 'content-type', 'content-encoding', 'user-agent'].includes(name)) continue;
        if (name === authName) continue;
        deny();
      }
      const format = release?.binding.header_format;
      if (authValue !== null && (placement || !release || releaseIsGoogle(release) || typeof format !== 'string' ||
          ![...issued].some(([placeholder, id]) =>
            id === release.credential_id && (authValue === placeholder || authValue === format.replace('{}', placeholder))))) deny();
      headers.delete(authName);
      if (prepared) {
        headers.delete('content-encoding');
        headers.delete('content-type');
        if (prepared.body.length) headers.set('content-type', 'application/json');
      }
    }
    // Fingerprint the pre-injection canonical request, excluding client
    // authentication and incidental transport headers.
    const fingerprint = mutation && (context.function || context.keyed) ? createHash('sha256').update(canonicalJson({
      host, method, target: prepared?.target, body_base64: prepared?.body.toString('base64'),
      accept: headers.get('accept'),
    })).digest('hex') : undefined;
    const path = prepared?.target ?? target;
    const body = prepared?.body ?? received;
    if (managed && (body.length > requestLimit || [...issued.keys()].some((placeholder) =>
        path.includes(placeholder) || body.includes(placeholder) ||
          [...headers].some(([key, value]) => key !== authName && value.includes(placeholder))))) deny();

    const substituted = substituteSecrets({ host, target: path, headers, body }, placeholders, secrets);
    if (!substituted.ok) {
      const key = `${substituted.credential_id} ${host}`;
      if (!blocked.has(key) && blocked.size < 1000) {
        blocked.add(key);
        void options.audit?.('credential.placeholder_blocked', substituted.credential_id, { host }).catch(() => undefined);
      }
      deny();
    }
    headers.set('host', host);
    headers.set('accept-encoding', 'identity');
    if (substituted.body.length) headers.set('content-length', String(substituted.body.length));
    stripTraceHeaders(headers);

    const pinned = address ?? await (options.resolve ?? pinnedAddress)(host);
    prepared?.admit();
    if (prepared && release) {
      options.rates?.admit(JSON.stringify([claims.project_id, release.credential_id]), prepared.rate);
      await options.audit?.('credential.request_admitted', release.credential_id, {
        host, route: prepared.route.id, method, effect: prepared.route.effect,
        fingerprint: bindingHash(release.credential_type ?? '', release.binding).toString('hex'),
      });
    }
    const signals = [attempt.signal, AbortSignal.timeout(Math.max(1, Math.min(managed ? 15_000 : 30_000, currentDeadline() - Date.now())))];
    if (release) signals.push(store.signal(release));
    for (const candidate of releases) {
      if (isSecret(candidate) && candidate !== release && secrets.has(candidate.credential_id)) signals.push(store.signal(candidate));
    }
    let googleToken: string | undefined;
    if (release && !placement && (!isSecret(release) || managed)) {
      if (releaseIsGoogle(release)) {
        if (!options.googleToken) deny();
        const minted = await options.googleToken(release);
        googleToken = minted.token;
        signals.push(AbortSignal.timeout(Math.max(0, minted.expiresAt - Date.now())));
        if (minted.expiresAt <= Date.now()) deny();
      }
      const key = googleToken ?? release.material.fields.key ?? release.material.fields.access_token;
      if (key) injectHeader(headers, release.binding, key);
      else if (isSecret(release)) injectHeader(headers, release.binding, release.material.fields.value!);
      else deny();
    }
    const signal = AbortSignal.any(signals);
    if (managed && release) {
      const current = await proxyPolicy(host, selector);
      if (current.release?.release_id !== release.release_id || current.label !== label || current.access !== access) deny();
    }
    checkLive();
    signal.throwIfAborted();
    const uncredentialed = placement ? removeBodyAuthMarker(substituted.body, placement) : substituted.body;
    const outgoing = placement && bodyAuthKey ? insertBodyAuth(uncredentialed, placement, bodyAuthKey) : uncredentialed;
    if (placement) {
      if (outgoing.length > requestLimit) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
      headers.set('content-length', String(outgoing.length));
    }
    const exchange = fingerprint && release && prepared ? await exchanges.begin({
      connection: selector ?? connectionName ?? deny(), route: prepared.route.id, request_fingerprint: fingerprint,
    }) : undefined;
    checkLive();
    signal.throwIfAborted();
    const send = () => (options.send ?? sendHttps)(pinned, host, method, substituted.target, headers, outgoing, signal);
    const response = await (traced ? inSpan('egress.http.client', send, clientKind) : send());
    const status = response.statusCode ?? 502;
    if ((managed && status >= 300 && status < 400 && (placement || status !== 304)) ||
        (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
      response.destroy();
      deny();
    }
    const bytes = await readBounded(response, managed ? responseLimit : 8 * 1024 * 1024);
    if (managed) budget(bytes.length);
    checkLive();
    signal.throwIfAborted();
    const values = [...[...releases, ...store.forStep(claims)].flatMap(({ material }) => Object.values(material.fields)),
      ...store.retiredValues(claims)];
    const guard = responseGuard([...values, ...issued.keys(), ...(googleToken ? [googleToken] : [])]);
    if (placement) {
      const safe = bodyAuthResponse(bytes, placement, guard);
      if (exchange) exchanges.observe(exchange);
      return { status, headers: new Headers(), body: safe, exchange };
    }
    const safe = guard(bytes);
    if (managed && safe.length > responseLimit) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
    if (googleToken && safe !== bytes) deny();
    const outboundHeaders = endToEnd(response.headers);
    for (const [name, value] of outboundHeaders) {
      const header = Buffer.from(name);
      const raw = Buffer.from(value);
      const safeValue = guard(raw);
      if (googleToken && (safeValue !== raw || guard(header) !== header)) deny();
      if (guard(header) !== header) outboundHeaders.delete(name);
      else outboundHeaders.set(name, safeValue.toString());
    }
    if (managed) {
      outboundHeaders.delete('set-cookie');
      outboundHeaders.delete('location');
      outboundHeaders.delete('www-authenticate');
      outboundHeaders.delete('runbook-exchange-id');
    }
    if (status >= 200 && status < 300) prepared?.observe(safe);
    if (exchange) exchanges.observe(exchange);
    return { status, headers: outboundHeaders, body: safe, exchange };
  }

  async function dispatchBounded(...args: Parameters<typeof dispatch>) {
    if (inFlight >= 4) throw new HttpError(429, 'egress.limit', 'egress limit exceeded');
    inFlight++;
    try { return await dispatch(...args); } finally { inFlight--; }
  }

  async function proxyRequest(req: http.IncomingMessage, res: http.ServerResponse, traced: boolean) {
    try {
      const socket = req.socket as TLSSocket & { servername?: string };
      const { host, address } = tunnels.get(socket) ?? deny();
      checkAuthority(host, socket.servername, req.headers.host);
      const target = req.url ?? '';
      if (!/^\/(?![/\\])/.test(target) || /[\\#]/.test(target)) deny();
      const result = await dispatchBounded(host, target, req.method ?? deny(), endToEnd(req.headers),
        await readBounded(req, MAX_SUBSTITUTION_BODY_BYTES), address, traced);
      result.headers.set('content-length', String(result.body.length));
      result.headers.delete('runbook-exchange-id');
      if (result.exchange) result.headers.set('runbook-exchange-id', result.exchange);
      res.writeHead(result.status, Object.fromEntries(result.headers));
      res.end(result.body);
    } catch {
      res.writeHead(403, { connection: 'close' }).end('egress denied');
    }
  }

  async function recordReceipt(id: unknown, raw: unknown) {
    if (context.readOnly || typeof raw !== 'string' || isCredentialPlaceholder(raw)) deny();
    const bytes = Buffer.from(raw);
    const secrets = [...store.forStep(claims).flatMap(({ material }) => Object.values(material.fields)), ...store.retiredValues(claims)];
    if (responseGuard([...secrets, ...issued.keys()])(bytes) !== bytes) deny();
    await policy();
    await exchanges.confirm(id, raw);
  }

  async function control(req: http.IncomingMessage, res: http.ServerResponse) {
    const reply = (status: number, body?: unknown) => res.writeHead(status, {
      'content-type': 'application/json', 'connection': 'close', 'cache-control': 'no-store',
    }).end(body === undefined ? undefined : JSON.stringify(body));
    if (req.method !== 'POST' || !['/v1/request', '/v1/record_receipt', '/v1/credential_placeholder', '/v1/source_execution'].includes(req.url ?? '')) {
      res.writeHead(405, { connection: 'close' }).end();
      return;
    }
    try {
      checkLive();
      if (!secret.accepts(req.headers['proxy-authorization'])) deny();
      const input = strictJson(await readBounded(req, 4 * Math.ceil(requestLimit / 3) + 16 * 1024));
      if (!jsonObject(input)) deny();
      if (req.url === '/v1/record_receipt') {
        if (Object.keys(input).some((key) => !['exchange_id', 'provider_ref'].includes(key))) deny();
        await recordReceipt(input.exchange_id, input.provider_ref);
        reply(204);
        return;
      }
      if (!context.function) deny();
      if (req.url === '/v1/source_execution') {
        const { action, continuation } = input;
        if (context.function.purpose.kind !== 'invocation' || !options.sourceRead || !options.live ||
            (action !== 'detail' && action !== 'report') ||
            Object.keys(input).some((key) => key !== 'action' && key !== 'continuation') ||
            (continuation !== undefined && (typeof continuation !== 'string' || continuation.length > SOURCE_READ_CURSOR_BYTES))) deny();
        if (++calls > 32) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
        await options.live();
        checkLive();
        const page = await options.sourceRead(claims, action, continuation);
        const bytes = Buffer.from(page.data_base64, 'base64');
        if (bytes.length > 256 * 1024 || bytes.toString('base64') !== page.data_base64 ||
            (page.continuation !== undefined && page.continuation.length > SOURCE_READ_CURSOR_BYTES)) deny();
        budget(bytes.length);
        await options.live();
        checkLive();
        reply(200, { data_base64: page.data_base64, continuation: page.continuation });
        return;
      }
      if (req.url === '/v1/credential_placeholder') {
        if (typeof input.connection !== 'string' || Object.keys(input).length !== 1) deny();
        const pin = context.function.execution.connections[input.connection];
        if (!Object.hasOwn(context.function.execution.connections, input.connection) || !pin) deny();
        const current = await policy();
        const candidate = allowedReleases(current).find(({ credential_id }) => credential_id === pin.connection_id);
        if (!candidate || candidate.credential_type !== 'api-key' || !candidate.binding.auth_placement ||
            !Array.isArray(candidate.binding.hosts) || typeof candidate.binding.hosts[0] !== 'string') deny();
        const { release } = await proxyPolicy(candidate.binding.hosts[0], input.connection);
        if (release?.release_id !== candidate.release_id) deny();
        const placeholder = [...issued].find(([, id]) => id === candidate.credential_id)?.[0] ?? newPlaceholder();
        issued.set(placeholder, candidate.credential_id);
        reply(200, { placeholder });
        return;
      }
      const { connection, method, url, headers: supplied = {}, body_base64: encoded = '', auth_placeholder } = input;
      if (Object.keys(input).some((key) => !['connection', 'method', 'url', 'headers', 'body_base64', 'auth_placeholder'].includes(key)) ||
          typeof connection !== 'string' || typeof method !== 'string' || typeof url !== 'string' ||
          (auth_placeholder !== undefined && typeof auth_placeholder !== 'string') ||
          url.length > 2048 || !jsonObject(supplied) || typeof encoded !== 'string') deny();
      const match = /^https:\/\/([^/?#]+)(\/[^#]*)?$/.exec(url);
      if (!match || /[\\\s\p{Cc}]/u.test(url)) deny();
      const host = connectHost(match[1]!);
      const headers = new Headers();
      if (Buffer.byteLength(JSON.stringify(supplied)) > 8192) throw new HttpError(413, 'egress.limit', 'egress limit exceeded');
      for (const [key, values] of Object.entries(supplied)) {
        if (!Array.isArray(values) || values.length !== 1 || typeof values[0] !== 'string' || headers.has(key)) deny();
        headers.set(key, values[0]);
      }
      const body = Buffer.from(encoded, 'base64');
      if (body.toString('base64') !== encoded) deny();
      const result = await dispatchBounded(host, match[2] ?? '/', method, headers, body, undefined, false, connection, auth_placeholder);
      reply(200, {
        status: result.status, headers: Object.fromEntries([...result.headers].map(([key, value]) => [key, [value]])),
        body_base64: result.body.toString('base64'), ...(result.exchange && { exchange_id: result.exchange }),
      });
    } catch (error) {
      if (req.url === '/v1/source_execution' && error instanceof HttpError && error.code === 'function.source_read_changed') {
        reply(409, { code: error.code, message: error.message });
        return;
      }
      const limit = error instanceof HttpError && (error.status === 413 || error.status === 429);
      const policy = (error instanceof HttpError && error.status < 500) || error instanceof SyntaxError || error instanceof TypeError;
      const code = limit ? 'limit_exceeded' : policy ? 'policy_denied' : 'transport';
      const message = error instanceof HttpError && error.code === 'egress.draft_write_denied'
        ? error.message : 'gateway request failed';
      reply(limit ? 413 : policy ? 403 : 502, { code, message });
    }
  }
  let stepSpan: ReturnType<typeof scopedSpan> | undefined;
  let requests = 0;
  const tlsHttp = http.createServer((req, res) => {
    stepSpan ??= scopedSpan('egress.step', parent);
    const traced = ++requests <= requestSpanLimit && stepSpan.span.isRecording();
    const response = traced
      ? inSpan('egress.request', () => proxyRequest(req, res, true), serverKind, stepSpan.context)
      : proxyRequest(req, res, false);
    void response.catch(() => res.destroy());
  });
  tlsHttp.on('upgrade', (_req, socket) => socket.destroy());
  tlsHttp.on('connect', (_req, socket) => socket.destroy());
  const listener = http.createServer({ maxHeaderSize: 8192, requestTimeout: 15_000 }, (req, res) => {
    void control(req, res).catch(() => res.destroy());
  });
  listener.on('connect', (req, socket, head) => {
    void (async () => {
      try {
        if (context.function || Date.now() >= currentDeadline() || !secret.accepts(req.headers['proxy-authorization'])) {
          socket.end('HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm="Runbook"\r\nConnection: close\r\n\r\n');
          return;
        }
        const host = connectHost(req.url ?? '');
        if (connectHost(req.headers.host ?? '') !== host) deny();
        await proxyPolicy(host);
        const address = await (options.resolve ?? pinnedAddress)(host);
        if (socket.destroyed || Date.now() >= expires) return socket.destroy();
        const secureContext = ca.context(host, expires);
        socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length) socket.unshift(head);
        const secured = new TLSSocket(socket, {
          isServer: true, secureContext,
          SNICallback(servername, callback) {
            if (servername.toLowerCase() === host) callback(null, secureContext);
            else callback(new Error('egress denied'));
          },
        });
        tunnels.set(secured, { host, address });
        secured.on('error', () => secured.destroy());
        secured.setTimeout(30_000, () => secured.destroy());
        tlsHttp.emit('connection', secured);
      } catch {
        socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      }
    })();
  });
  listener.on('connection', (socket) => {
    sockets.add(socket);
    socket.once('close', () => sockets.delete(socket));
  });

  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearTimeout(timer);
    attempt.abort();
    if (stepSpan) {
      stepSpan.span.setAttribute('egress.requests_suppressed', Math.max(0, requests - requestSpanLimit));
      stepSpan.span.end();
    }
    options.onClose?.();
    listener.close();
    for (const socket of sockets) socket.destroy();
  };
  await new Promise<void>((resolve, reject) => {
    listener.once('error', reject);
    listener.listen(options.port ?? 0, options.listenHost, () => {
      listener.removeListener('error', reject);
      resolve();
    });
  });
  const scheduleExpiry = () => {
    clearTimeout(timer);
    timer = setTimeout(close, Math.max(0, currentDeadline() - Date.now())).unref();
  };
  scheduleExpiry();
  const address = listener.address();
  if (!address || typeof address === 'string') {
    close();
    deny();
  }
  if (options.variables?.length) {
    try {
      await credentialVariables(options.variables);
    } catch (error) {
      close();
      throw error;
    }
  }
  return {
    close,
    recordReceipt,
    exchanges,
    renew(next: GrantClaims) {
      const nextContext = gatewayClaim(next);
      if (closed || currentDeadline() <= Date.now() || next.exp < claims.exp ||
          (JSON.stringify(nextContext) !== JSON.stringify(context) && !confirmsKeyedWrite(context, nextContext)) ||
          next.step_deadline_ms !== claims.step_deadline_ms) return false;
      claims = next;
      context = nextContext;
      expires = next.exp * 1000;
      scheduleExpiry();
      return true;
    },
    proxy_url: `http://${options.publicHost}:${address.port}`,
    listener_secret: secret.value,
    ca_pem: ca.pem,
    env,
  };
}


function sendHttps(address: Awaited<ReturnType<typeof pinnedAddress>>, host: string, method: string, path: string,
  headers: Headers, body: Buffer, signal: AbortSignal): Promise<http.IncomingMessage> {
  return new Promise((resolve, reject) => {
    const outbound = https.request({
      hostname: address.address, family: address.family, servername: host, method, path,
      headers: Object.fromEntries(headers), agent: false, signal, maxHeaderSize: 8192,
    }, resolve);
    outbound.once('error', reject);
    outbound.end(body);
  });
}
import { SOURCE_READ_CURSOR_BYTES } from '@runbook/runner-shared/contracts/function';
