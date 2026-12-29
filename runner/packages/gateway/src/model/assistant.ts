import { createHash } from 'node:crypto';
import { cachedPrompt, nativeModelSettings } from '@runbook/runner-shared/native-model';
import type { Config } from '@runbook/runner-shared/config';
import {
  assistantReleaseId,
  CALL_ID,
  ASSISTANT_MAX_BYTES,
  type AssistantDone,
  type AssistantRequest,
} from '@runbook/runner-shared/contracts/assistant';
import type { ReserveRefused, ReserveResponse } from '@runbook/runner-shared/contracts/internal';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import { secretFieldValues, type MaterialStore } from '../material.ts';
import { matchesModelMaterial, type ModelProfile } from './endpoint.ts';
import { providerModel } from './providers.ts';
import { streamModel, validateCall } from './stream.ts';
import { observeProviderFetch, streamResponseLimit } from './stream-fetch.ts';

export function assistantModelCall(
  profile: ModelProfile & { name: string; effort?: AssistantDone['effort'] },
  request: AssistantRequest['request'],
): { effort?: AssistantDone['effort']; request: AssistantRequest['request'] } {
  const { anthropic, modelOptions, gemini, effort } = nativeModelSettings(
    profile.provider,
    profile.model,
    profile.name,
    profile.effort,
  );
  if (anthropic) {
    // The profile owns thinking, even when a caller asks to disable it.
    // Preserve explicit fallbacks for validateCall and reservation pricing.
    const { effort: _effort, thinking: _thinking, ...caller } = request.providerOptions?.anthropic ?? {};
    // https://platform.claude.com/docs/en/build-with-claude/preserved-thinking/prefix-checks
    // The SDK emits the binding-controls beta when it serializes blockBinding.
    const id = profile.model.replace(/(?:@|-)\d{8}$/, '');
    const bound = /^claude-(?:(?:fable|mythos)-5-[12]|(?:opus|sonnet)-5-[56]|haiku-5-5)$/.test(id);
    const options = {
      ...caller,
      ...modelOptions,
      sendReasoning: true,
      ...(bound &&
        modelOptions.thinking && {
          thinking: {
            ...modelOptions.thinking,
            blockBinding: { prefixMismatchBehavior: 'drop_block' },
          },
        }),
    };
    const call = { ...request, providerOptions: { ...request.providerOptions, anthropic: options } };
    validateCall(profile, call);
    return { effort, request: { ...call, prompt: cachedPrompt(call.prompt, '5m') } };
  }
  // Check both Vertex aliases before normalizing. streamModel validates the
  // final call for every provider before pricing and dispatch.
  validateCall(profile, request);
  if (gemini) return { effort, request: { ...request, providerOptions: { googleVertex: { thinkingConfig: gemini } } } };
  return { effort, request };
}

export function assistantRoute(config: Config, store: MaterialStore, model = providerModel): Route {
  // Both callbacks use their own timeout. A disconnect must never interrupt
  // settlement, including when the hold was just committed.
  async function ledger<T>(path: 'reserve' | 'settle', body: unknown): Promise<T> {
    const response = await fetchWithTrace(config.urls.api + '/internal/assistant/' + path, {
      method: 'POST',
      redirect: 'error',
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(10_000),
      headers: { authorization: 'Bearer ' + config.outboundTokens.api, 'content-type': 'application/json' },
    });
    if (!response.ok && !(path === 'reserve' && response.status === 402)) throw new Error('Ledger unavailable');
    return (await response.json()) as T;
  }

  return {
    method: 'POST',
    path: '/assistant/stream',
    callers: ['api'],
    maxBodyBytes: ASSISTANT_MAX_BYTES,
    async handle({ body, rawBody, request: inbound }) {
      const input = body as AssistantRequest;
      const id = assistantReleaseId(input?.call_id);
      const release = store.get(id);
      const profile = release?.assistant?.profile;
      if (
        !rawBody ||
        !input?.request ||
        !CALL_ID.test(input.call_id) ||
        !profile ||
        !release?.assistant ||
        release.step_run_id !== 'assistant:' + input.call_id ||
        release.claim_id !== undefined ||
        release.delivery !== 'model' ||
        release.credential_id !== profile.credentialId ||
        input.profile_id !== profile.id ||
        profile.provider === 'bedrock' ||
        !matchesModelMaterial(profile, { ...release.material, binding: release.binding }) ||
        release.assistant.requestHash !== createHash('sha256').update(rawBody).digest('base64url')
      ) {
        throw new HttpError(403, 'assistant.profile_unavailable', 'Model release unavailable.');
      }
      const signal = store.signal(release);
      const call_id = input.call_id;
      let refused: ReserveRefused | undefined;
      try {
        const { request, effort } = assistantModelCall(profile, input.request);
        return await streamModel({ request, attemptLimit: 1 }, profile, {
          assistant: {
            callId: call_id,
            effort,
            release: () => {
              store.cancel(id);
            },
          },
          signal: inbound?.signal ? AbortSignal.any([signal, inbound.signal]) : signal,
          availableMs: Date.parse(release.expires_at) - Date.now(),
          cacheWarm: false,
          secrets: secretFieldValues(release),
          async reserve(hold) {
            const result = await ledger<ReserveResponse | ReserveRefused>('reserve', {
              call_id,
              amount_usd: hold.amount_usd,
              minimum_usd: hold.minimum_usd,
              concurrent_upper_usd: hold.concurrent_upper_usd,
              max_output_tokens: profile.maxOutputTokens < Number.MAX_SAFE_INTEGER ? profile.maxOutputTokens : undefined,
              provider: profile.provider,
              model: profile.model,
              effort,
            });
            if ('level' in result) refused = result;
            return result;
          },
          async settle(charge) {
            const payload = { ...charge, call_id };
            try {
              return await ledger<AssistantDone>('settle', payload);
            } catch {
              // A lost reply is safe to retry with exactly the same charge.
              return await ledger<AssistantDone>('settle', payload);
            }
          },
          invoke(call, tick, observe, dispatched, respond) {
            call.abortSignal?.throwIfAborted();
            if (store.get(id) !== release) throw new Error('Model release unavailable');
            return model(
              profile,
              release.material.fields,
              (fetcher) =>
                observeProviderFetch(
                  fetcher,
                  tick,
                  observe,
                  undefined,
                  streamResponseLimit({ ...profile, maxOutputTokens: call.maxOutputTokens! }),
                  respond,
                ),
              dispatched,
            ).doStream(call);
          },
          finished() {},
        });
      } catch (error) {
        if (refused) return { status: 402, body: refused };
        if (error instanceof HttpError) throw error;
        throw new HttpError(503, 'assistant.busy', 'Model service unavailable.');
      }
    },
  };
}
