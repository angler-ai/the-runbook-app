import { fetchWithTrace, inSpan, setLabels } from '@runbook/runner-shared/telemetry';
import { createLogger } from '@runbook/runner-shared/log';
import type { Config } from '@runbook/runner-shared/config';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { RELEASED_MARKER, type Redaction } from '@runbook/runner-shared/redact';
import type { CapabilityVerifier } from '../capability.ts';
import { secretFieldValues, type MaterialStore } from '../material.ts';
import { generateModel, matchesModelMaterial, type ModelProfile } from './endpoint.ts';
import { invokeModel, providerModel } from './providers.ts';
import type { ReserveRefused, ReserveResponse } from '@runbook/runner-shared/contracts/internal';

import { promptCacheTracker, streamModel, type StreamInput } from './stream.ts';
import { observeProviderFetch, streamResponseLimit } from './stream-fetch.ts';

const log = createLogger('gateway', { component: 'model' });

export function modelRoute(config: Config, verifier: Pick<CapabilityVerifier, 'verifyCapability'>, store: MaterialStore, redaction: Redaction, streaming = false): Route {
  async function api(path: string, body: unknown, permittedStatus = 200, timeoutMs = 10_000): Promise<Response> {
    try {
      const response = await fetchWithTrace(`${config.urls.api}${path}`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${config.outboundTokens.api}`,
        },
        body: JSON.stringify(body),
        redirect: 'error',
        signal: AbortSignal.timeout(timeoutMs),
      });
      if (response.ok || response.status === permittedStatus) return response;
    } catch {
      // Upstream errors can carry request details.
    }
    throw new HttpError(502, 'model.api_unavailable', 'model control plane unavailable');
  }

  const promptCache = promptCacheTracker();

  return {
    method: 'POST', path: streaming ? '/model/stream' : '/model/generate', maxBodyBytes: streaming ? 8 * 1024 * 1024 : undefined, callers: ['worker'],
    async handle({ body, request: inbound, runnerId }) {
      if (!body || typeof body !== 'object') throw new HttpError(400, 'model.invalid', 'invalid model request');
      const input = body as Parameters<typeof generateModel>[1];
      const claims = await verifier.verifyCapability(input.capability);
      const authenticatedRunner = runnerId ?? (config.runnerIds?.length === 1 ? config.runnerIds[0] : undefined);
      if (!authenticatedRunner || claims.runner_id !== authenticatedRunner) {
        throw new HttpError(403, 'model.runner_denied', 'worker is not authorized for this runner');
      }
      if (claims.model_profile !== null && input.profile !== claims.model_profile) {
        throw new HttpError(403, 'model.profile_denied', 'model profile is not allowed');
      }
      if (!streaming && claims.max_tokens !== null && input.request?.max_tokens > claims.max_tokens) {
        throw new HttpError(400, 'model.invalid', 'output token limit exceeded');
      }
      setLabels({ project: claims.project_id, step_run: claims.sub });
      function reportSecret(credential_id: string) {
        void api('/internal/egress/audit', { capability:input.capability, action:'runner.secret_in_response',
          credential_id, detail:{} }).catch(() => undefined);
      }
      const now = Date.now();
      const availableMs = Math.min(claims.timeout_ms ?? Infinity, claims.exp * 1000 - now,
        (claims.step_deadline_ms ?? Infinity) - now);
      if (availableMs <= 0) throw new HttpError(403, 'model.claim_ended', 'model claim unavailable');
      const timeout = AbortSignal.timeout(availableMs);
      const signal = inbound?.signal ? AbortSignal.any([timeout, inbound.signal]) : timeout;
      if (!store.active(claims)) throw new HttpError(403, 'model.claim_ended', 'model claim unavailable');
      async function verify(verification: string | undefined) {
        if (!verification) return;
        try {
          await api('/internal/model/verified', {
            capability: input.capability, profile: input.profile, verification,
          }, 409, 2000);
        } catch {
          log.warn('Model profile verification could not be recorded');
        }
      }
      if (streaming) {
        const streamInput = body as StreamInput;
        const response = await api('/internal/model/profile', { capability: input.capability, profile: input.profile }, 403);
        if (response.status === 403) throw new HttpError(403, 'model.profile_denied', 'model profile is not allowed');
        const profile = await response.json() as ModelProfile & { verification?: string };
        if (profile.provider === 'bedrock') {
          throw new HttpError(403, 'model.attached_identity_disabled', 'attached model identity is unavailable');
        }
        const findRelease = () => store.forStep(claims).find((candidate) =>
          candidate.delivery === 'model' && candidate.credential_id === profile.credentialId &&
          matchesModelMaterial(profile, { ...candidate.material, binding: candidate.binding }));
        const release = findRelease();
        if (!release) throw new HttpError(403, 'model.material_denied', 'model credential unavailable');
        // Secret fields of live releases and of releases that ended during this claim (retired), as the
        // non-streaming path redacts both. Refreshed before each provider call: a release can end mid-stream.
        const currentSecrets = () => [...store.forStep(claims).flatMap(secretFieldValues), ...store.retiredSecrets(claims)]
          .filter((value) => value.length >= 8);
        const secrets = currentSecrets();
        const cacheKey = JSON.stringify([claims.sub, claims.claim_id, claims.generation, profile.model]);
        return streamModel(streamInput, profile, {
          onSecret: () => reportSecret(profile.credentialId),
          signal, availableMs, secrets, cacheWarm: promptCache.warm(cacheKey),
          async reserve(request) {
            return await (await api('/internal/ledger/reserve', { ...request, capability:input.capability }, 402)).json() as
              ReserveResponse | ReserveRefused;
          },
          async settle(request) { await api('/internal/ledger/settle', { ...request, capability: input.capability }); },
          invoke(call, tick, observe, dispatched, respond) {
            call.abortSignal?.throwIfAborted();
            const current = findRelease();
            if (!current) throw new Error('model release unavailable');
            // The vault can rotate the token, or end another release, while the ledger reservation is in flight.
            for (const value of currentSecrets()) if (!secrets.includes(value)) secrets.push(value);
            return providerModel(profile, current.material.fields, (fetcher) =>
              observeProviderFetch(fetcher, tick, observe, undefined, streamResponseLimit(profile), respond), () => {
              promptCache.dispatched(cacheKey);
              dispatched();
            }).doStream(call);
          },
          finished: () => verify(profile.verification),
        });
      }
      let verification: string | undefined;
      const result = await inSpan('model.call', () => generateModel({
        async resolve(capability, profile) {
          const response = await api('/internal/model/profile', { capability, profile }, 403);
          if (response.status === 403) return undefined;
          const selected = await response.json() as ModelProfile & { verification?: string };
          verification = selected.verification;
          return selected;
        },
        material(_capability, credentialId) {
          const release = store.forStep(claims).find((candidate) =>
            candidate.delivery === 'model' && candidate.credential_id === credentialId);
          return release && { fields: release.material.fields, binding: release.binding };
        },
        async reserve(request) {
          const response = await api('/internal/ledger/reserve', request, 402);
          return await response.json() as ReserveResponse | ReserveRefused;
        },
        invoke(profile, request, _fields, dispatched, respond) {
          // Reservation involves network I/O. Recheck expiry/revocation before sending credentials.
          const release = store.forStep(claims).find((candidate) =>
            candidate.delivery === 'model' && candidate.credential_id === profile.credentialId &&
            matchesModelMaterial(profile, { ...candidate.material, binding: candidate.binding }));
          signal.throwIfAborted();
          if (!release) throw new Error('model release unavailable');
          const secrets = [...store.forStep(claims).flatMap(({ material }) => Object.values(material.fields)), ...store.retiredValues(claims)];
          return invokeModel(profile, request, release.material.fields, signal, dispatched, respond).then((result) => {
            const text = redaction.redact(result.text, secrets);
            if (text !== result.text && text.includes(RELEASED_MARKER)) reportSecret(profile.credentialId);
            return { ...result, text };
          });
        },
        async settle(request) {
          await api('/internal/ledger/settle', { ...request, capability: input.capability });
        },
        redact: redaction.redact,
      }, input));
      await verify(verification);
      return { body: result };
    },
  };
}
