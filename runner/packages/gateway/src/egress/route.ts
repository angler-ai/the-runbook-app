import { bindingHash } from '@runbook/runner-shared/binding';
import { gatewayClaim } from '@runbook/runner-shared/gateway-claim';
import { isVisibleAsciiToken } from '@runbook/runner-shared/credential-source';
import { exchangeId } from '@runbook/runner-shared/gateway-operation';
import type { MaterialPush } from '@runbook/runner-shared/contracts/internal';
import { isIPv4 } from 'node:net';
import { networkInterfaces } from 'node:os';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { Config } from '@runbook/runner-shared/config';
import { validConnectionLimits, type ConnectionCharge, type EgressPolicy } from '@runbook/runner-shared/contracts/internal';
import { isCredentialFile } from '@runbook/runner-shared/credential-source';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import type { CapabilityVerifier } from '../capability.ts';
import type { MaterialStore } from '../material.ts';
import { ConnectionLimitExceeded } from './failure.ts';
import { ConnectionRates } from './request-policy.ts';
import type { ReceiptFence } from './receipts.ts';
import { connectHost, type HostRules } from './rules.ts';
import { sandboxListener, type EgressAudit, type ListenerVariable } from './listener.ts';

const VARIABLE_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const CREDENTIAL_ID = /^[A-Za-z0-9_.:-]{1,128}$/;

function listenerVariables(value: unknown): ListenerVariable[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length > 256) throw new HttpError(400, 'egress.invalid', 'invalid sandbox listener request');
  const names = new Set<string>();
  return value.map((item: unknown) => {
    const { name, credential_id, value: real, substitute, placeholder, file, ...extra } = (item ?? {}) as Record<string, unknown>;
    if (Object.keys(extra).length || typeof name !== 'string' || !VARIABLE_NAME.test(name) || names.has(name) ||
        typeof credential_id !== 'string' || !CREDENTIAL_ID.test(credential_id) ||
        typeof real !== 'boolean' || typeof substitute !== 'boolean' || (placeholder !== undefined && placeholder !== false) ||
        (file !== undefined && (!real || placeholder !== false || !isCredentialFile(file) ||
          Object.keys(file).some((key) => key !== 'file' && key !== 'mode')))) {
      throw new HttpError(400, 'egress.invalid', 'invalid sandbox listener request');
    }
    names.add(name);
    return { name, credential_id, value: real, substitute, placeholder, file };
  });
}

export async function vaultDispatch(config: Config, operation: string, capability: string, input: object = {}) {
  if (!config.urls.vault || !config.outboundTokens.vault) throw new HttpError(503, 'egress.unavailable', 'gateway authority unavailable');
  const res = await fetch(`${config.urls.vault}/internal/egress/${operation}`, {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
    headers: { authorization: `Bearer ${config.outboundTokens.vault}`, 'content-type': 'application/json' },
    body: JSON.stringify({ ...input, capability }),
  });
  if (!res.ok) {
    if (operation === 'source-execution' && res.status === 409) {
      throw new HttpError(409, 'function.source_read_changed', 'Source execution changed during pagination');
    }
    throw new HttpError(res.status >= 500 ? 503 : 403, 'egress.denied', 'gateway authority unavailable');
  }
  return res.status === 204 ? undefined : await res.json() as unknown;
}

export async function mintGoogleToken(config: Config, capability: string, release: MaterialPush) {
  const result = await vaultDispatch(config, 'google-token', capability, { release_id: release.release_id }) as {
    token?: unknown; expiresAt?: number; binding_fingerprint?: unknown;
  } | undefined;
  if (!result || !isVisibleAsciiToken(result.token) || result.token.length > 16_384 || !Number.isFinite(result.expiresAt) ||
      result.expiresAt! <= Date.now() || result.binding_fingerprint !== bindingHash('google-identity', release.binding).toString('hex')) {
    throw new HttpError(403, 'egress.denied', 'gateway authority unavailable');
  }
  return { token: result.token, expiresAt: result.expiresAt! };
}

/** During an upgrade an older API answers 400 to `credential.write_risk`. It
 * cannot clean up runs either, so the sandbox request may go ahead. */
export function auditAccepted(response: Pick<Response, 'ok' | 'status'>, action: Parameters<EgressAudit>[0]) {
  return response.ok || (response.status === 400 && action === 'credential.write_risk');
}

export function sandboxRoute(config: Config, verifier: Pick<CapabilityVerifier, 'verifyCapability'>, store: MaterialStore, publicHost: string) {
  const listeners = new Map<string, { listener: Awaited<ReturnType<typeof sandboxListener>>; capability: string }>();
  const creating = new Set<string>();
  const rates = new ConnectionRates();
  let closing = false;
  const kubernetes = process.env.RUNNER_SANDBOX_BACKEND === 'kubernetes';
  const ports = new Set<number>();

  async function authenticate(body: unknown, routeId?: string) {
    const input = body as { capability?: unknown; sandbox_id?: unknown; listen_host?: unknown; variables?: unknown; function_egress?: unknown } | undefined;
    const id = routeId ?? input?.sandbox_id;
    if (typeof input?.capability !== 'string' || typeof id !== 'string') {
      throw new HttpError(400, 'egress.invalid', 'invalid sandbox listener request');
    }
    const claims = await verifier.verifyCapability(input.capability);
    if (id !== sandboxIdForClaim(claims)) throw new HttpError(403, 'egress.sandbox_denied', 'sandbox listener unavailable');
    return { id, claims, capability: input.capability, listenHost: input.listen_host, variables: input.variables, functionEgress: input.function_egress };
  }

  async function audit(capability: string, action: Parameters<EgressAudit>[0], credentialId: string, detail: Record<string, string>) {
    const response = await fetch(`${config.urls.api}/internal/egress/audit`, {
      method: 'POST',
      headers: { authorization: `Bearer ${config.outboundTokens.api}`, 'content-type': 'application/json' },
      body: JSON.stringify({ capability, action, credential_id: credentialId, detail }), redirect: 'error', signal: AbortSignal.timeout(10_000),
    });
    if (!auditAccepted(response, action)) throw new Error('audit unavailable');
  }

  async function policy(capability: string): Promise<EgressPolicy> {
    try {
      // Sandbox traffic drives policy lookups on every request and CONNECT.
      const response = await fetch(`${config.urls.api}/internal/egress/policy`, {
        method: 'POST',
        headers: { authorization: `Bearer ${config.outboundTokens.api}`, 'content-type': 'application/json' },
        body: JSON.stringify({ capability, connection_limits_version: 1, tracks_writes: true }), redirect: 'error', signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error();
      const result = await response.json() as EgressPolicy;
      if ((result.connectionLimits !== undefined && !validConnectionLimits(result.connectionLimits)) ||
          !Array.isArray(result.layers) || result.layers.length !== 3 ||
          result.layers.some((layer) => !layer || typeof layer !== 'object' || Array.isArray(layer)) ||
          typeof result.destructive !== 'boolean' || !result.credentialLabels ||
          typeof result.credentialLabels !== 'object' || Array.isArray(result.credentialLabels)) throw new Error();
      return result;
    } catch {
      throw new HttpError(503, 'egress.unavailable', 'sandbox listener unavailable');
    }
  }

  const details = ({ proxy_url, listener_secret, ca_pem }: Awaited<ReturnType<typeof sandboxListener>>) =>
    ({ proxy_url, listener_secret, ca_pem });
  // Only the creating call gets the sandbox's credential variables.
  const created = (listener: Awaited<ReturnType<typeof sandboxListener>>, variables: unknown) =>
    ({ ...details(listener), ...(variables !== undefined && { env: listener.env }),
      ...(Object.keys(listener.awsEnv).length && { aws_env: listener.awsEnv }) });

  const route: Route = {
    method: 'POST', path: '/internal/sandboxes', callers: ['sandbox-ctl'],
    async handle({ body }) {
      const { id, claims, capability, listenHost, variables: requested, functionEgress } = await authenticate(body);
      const context = gatewayClaim(claims);
      if (context.function?.purpose.kind === 'invocation' && !config.corePublicUrl) {
        throw new HttpError(503, 'egress.public_core_required', 'function invocations require RUNNER_CORE_PUBLIC_URL');
      }
      const variables = listenerVariables(requested);
      let environmentRules: HostRules | undefined;
      if (context.function) {
        if (functionEgress !== null && functionEgress !== undefined) {
          if (!Array.isArray(functionEgress) || functionEgress.length > 256) {
            throw new HttpError(400, 'egress.invalid', 'invalid function environment policy');
          }
          const entries: [string, 'read' | 'write'][] = functionEgress.map((rule: { host?: unknown; label?: unknown } | null) => {
            if (typeof rule?.host !== 'string' || connectHost(rule.host) !== rule.host ||
                (rule.label !== 'read' && rule.label !== 'write')) {
              throw new HttpError(400, 'egress.invalid', 'invalid function environment policy');
            }
            return [rule.host, rule.label];
          });
          if (new Set(entries.map(([host]) => host)).size !== entries.length) {
            throw new HttpError(400, 'egress.invalid', 'invalid function environment policy');
          }
          environmentRules = Object.fromEntries(entries);
        }
      } else if (functionEgress !== undefined) throw new HttpError(400, 'egress.invalid', 'invalid sandbox listener request');
      if (context.function && variables?.length) throw new HttpError(403, 'egress.sandbox_denied', 'function credential variables unavailable');
      if (creating.has(id) || listeners.has(id) || closing) {
        throw new HttpError(409, 'egress.listener_exists', 'sandbox listener unavailable');
      }
      creating.add(id);
      try {
        const { connectionLimits } = await policy(capability);
        if (closing || claims.exp * 1000 <= Date.now()) throw new Error();
        // A Docker listener is bound to its dedicated bridge address. The
        // control-plane listener must bind a different, explicit interface.
        if (listenHost !== undefined && (typeof listenHost !== 'string' || !isIPv4(listenHost) ||
            !isIPv4(config.listen.host) || config.listen.host === '0.0.0.0' || config.listen.host === listenHost ||
            !Object.values(networkInterfaces()).flat().some((address) => address?.address === listenHost && !address.internal))) {
          throw new Error();
        }
        const entry = { capability };
        const options = {
          claims, store, layers: [], environmentRules, rates, controlPlaneHosts: new Set([config.coreUrl, config.corePublicUrl, claims.iss]
            .filter((url): url is string => !!url).map((url) => new URL(url).hostname)), variables,
          policy: async () => {
            const current = await policy(entry.capability);
            if (current.connectionLimits?.requests !== connectionLimits?.requests ||
                current.connectionLimits?.response_bytes !== connectionLimits?.response_bytes)
              throw new HttpError(503, 'egress.unavailable', 'connection limits changed');
            return current;
          },
          charge: async (cost: ConnectionCharge) => {
            if (!connectionLimits) throw new HttpError(403, 'egress.denied', 'connection limits unavailable');
            const response = await fetch(`${config.urls.api}/internal/egress/charge`, {
              method: 'POST', redirect: 'error', signal: AbortSignal.timeout(10_000),
              headers: { authorization: `Bearer ${config.outboundTokens.api}`, 'content-type': 'application/json' },
              body: JSON.stringify({ capability: entry.capability, ...cost }),
            });
            if (response.status === 413) throw new ConnectionLimitExceeded(connectionLimits);
            if (response.status !== 204) throw new HttpError(503, 'egress.unavailable', 'connection usage unavailable');
          },
          live: async () => { await vaultDispatch(config, 'check', entry.capability); },
          sourceRead: context.function?.purpose.kind === 'invocation' ? async (_claims: unknown, action: 'detail' | 'report', continuation?: string) =>
            await vaultDispatch(config, 'source-execution', entry.capability, { action, continuation }) as { data_base64: string; continuation?: string } : undefined,
          googleToken: (release: MaterialPush) => mintGoogleToken(config, entry.capability, release),
          receiptFence: {
            async begin(input) {
              const result = await vaultDispatch(config, 'receipt/send', entry.capability, input) as { exchange_id?: unknown } | undefined;
              if (!exchangeId(result?.exchange_id)) throw new HttpError(503, 'receipt.unavailable', 'receipt unavailable');
              return result.exchange_id;
            },
            async confirm(exchange_id, provider_ref) {
              await vaultDispatch(config, 'receipt/confirm', entry.capability, { exchange_id, provider_ref });
            },
          } satisfies ReceiptFence,
          audit: ((action, credentialId, detail) => audit(entry.capability, action, credentialId, detail)) satisfies EgressAudit,
          listenHost: typeof listenHost === 'string' ? listenHost : config.listen.host,
          publicHost: typeof listenHost === 'string' ? listenHost : publicHost,
          onClose: () => { listeners.delete(id); },
        };
        let listener: Awaited<ReturnType<typeof sandboxListener>> | undefined;
        if (!kubernetes) listener = await sandboxListener(options);
        else {
          if (listenHost !== undefined || !isIPv4(publicHost)) throw new Error();
          for (let port = 20000; port <= 29999; port++) {
            if (ports.has(port)) continue;
            ports.add(port);
            try {
              listener = await sandboxListener({ ...options, port, onClose: () => {
                ports.delete(port);
                options.onClose();
              } });
              break;
            } catch (error) {
              ports.delete(port);
              if ((error as NodeJS.ErrnoException).code !== 'EADDRINUSE') throw error;
            }
          }
        }
        if (!listener) throw new Error();
        if (closing || claims.exp * 1000 <= Date.now()) {
          listener.close();
          throw new Error();
        }
        listeners.set(id, Object.assign(entry, { listener }));
        store.attachSandbox(id);
        return { status: 201, body: created(listener, variables) };
      } catch {
        throw new HttpError(503, 'egress.unavailable', 'sandbox listener unavailable');
      } finally {
        creating.delete(id);
      }
    },
  };

  const routes: Route[] = [route, {
    method: 'POST', path: '/internal/sandboxes/{sandbox_id}/check', callers: ['sandbox-ctl'],
    async handle({ body, params }) {
      const { id } = await authenticate(body, params.sandbox_id);
      return { status: listeners.has(id) ? 204 : 410 };
    },
  }, {
    method: 'POST', path: '/internal/sandboxes/{sandbox_id}/renew', callers: ['sandbox-ctl'],
    async handle({ body, params }) {
      const { id, claims, capability } = await authenticate(body, params.sandbox_id);
      const entry = listeners.get(id);
      if (!entry) return { status: 404 };
      await policy(capability);
      if (!entry.listener.renew(claims)) return { status: 409 };
      entry.capability = capability;
      store.retiredValues(claims); // a renewed claim keeps its retired values redactable
      return { body: details(entry.listener) };
    },
  }, {
    method: 'DELETE', path: '/internal/sandboxes/{sandbox_id}', callers: ['sandbox-ctl'],
    async handle({ body, params }) {
      const { id, claims } = await authenticate(body, params.sandbox_id);
      const entry = listeners.get(id);
      entry?.listener.close();
      store.endClaim(claims);
      return { status: entry ? 204 : 404 };
    },
  }];

  routes.push({
    method: 'POST', path: '/internal/claims/prepare', callers: ['worker'],
    async handle({ body, runnerId }) {
      const input = body as { capability?: unknown; releases?: unknown } | undefined;
      const denied = () => new HttpError(403, 'redaction.claim_ended', 'redaction claim unavailable');
      if (typeof input?.capability !== 'string') throw denied();
      const claims = await verifier.verifyCapability(input.capability);
      const runner = runnerId ?? (config.runnerIds?.length === 1 ? config.runnerIds[0] : undefined);
      const context = gatewayClaim(claims);
      if (runner !== claims.runner_id || context.function || (context.keyed && !context.readOnly) ||
          !store.active(claims) || listeners.has(sandboxIdForClaim(claims))) throw denied();
      await policy(input.capability);
      const session = store.prepareRedaction(claims, input.releases);
      if (!session) throw denied();
      return { body: { session } };
    },
  }, {
    method: 'POST', path: '/internal/claims/record-receipt', callers: ['worker'],
    async handle({ body, runnerId }) {
      const input = body as { capability?: unknown; exchange_id?: unknown; provider_ref?: unknown } | null;
      if (typeof input?.capability !== 'string') throw new HttpError(403, 'receipt.denied', 'receipt unavailable');
      const claims = await verifier.verifyCapability(input.capability);
      const runner = runnerId ?? (config.runnerIds?.length === 1 ? config.runnerIds[0] : undefined);
      const entry = listeners.get(sandboxIdForClaim(claims));
      if (!entry || runner !== claims.runner_id) throw new HttpError(403, 'receipt.denied', 'receipt unavailable');
      await entry.listener.recordReceipt(input.exchange_id, input.provider_ref);
      return { status: 204 };
    },
  });
  return {
    routes,
    exchanges: (id: string) => listeners.get(id)?.listener.exchanges,
    hasSandbox: (id: string) => listeners.has(id),
    /** Sandbox listeners open or being opened; a shutdown drain waits for zero. */
    active: () => listeners.size + creating.size,
    close() {
      closing = true;
      for (const { listener } of listeners.values()) listener.close();
      listeners.clear();
    },
  };
}
