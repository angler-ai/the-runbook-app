import { budgetScope, type ReserveRefused } from '@runbook/runner-shared/contracts/internal';
import type pg from 'pg';
import type { Config } from '@runbook/runner-shared/config';
import {
  ASSISTANT_CHECK,
  ASSISTANT_STREAM,
  CALL_ID,
  type AssistantRequest,
  type AssistantError,
  type AssistantCheck,
} from '@runbook/runner-shared/contracts/assistant';
import { HttpError } from '@runbook/runner-shared/http';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import { beginCall, lookupCall } from '../ledger/assistant.ts';
import type { PublicRequest } from '../server.ts';

const unavailable: AssistantError = {
  code: 'assistant.profile_unavailable',
  message: 'The assistant profile is unavailable.',
};
const failed: AssistantError = { code: 'assistant.model_failed', message: 'The model call failed.' };
const busy: AssistantError = { code: 'assistant.busy', message: 'The runner is unavailable. Try again later.' };

export async function assistantRequest(pool: pg.Pool, config: Config, req: PublicRequest) {
  const { claims, assertion, target, method } = req;
  if (!assertion || claims.org_id !== config.orgId || claims.htu !== target || claims.htm !== method)
    throw new HttpError(403, 'auth.denied', 'A core assertion is required.');
  const id = /^\/runner\/v1\/assistant\/calls\/([^/]+)$/.exec(target)?.[1];
  if (method === 'GET' && id && CALL_ID.test(id)) return { body: await lookupCall(pool, id) };
  if (method !== 'POST' || (target !== ASSISTANT_CHECK && target !== ASSISTANT_STREAM))
    throw new HttpError(404, 'route.not_found', 'No such route.');
  if (claims.principal !== 'human') throw new HttpError(403, 'auth.denied', 'A user assertion is required.');
  const input = req.body as AssistantRequest;
  if (
    typeof input?.group_id !== 'string' ||
    typeof input.profile_id !== 'string' ||
    (target === ASSISTANT_STREAM && (!CALL_ID.test(input.call_id) || !input.request))
  )
    throw new HttpError(400, failed.code, 'Invalid assistant request.');

  const { token, rawBody } = assertion;
  const abort = new AbortController();
  const signal = AbortSignal.any([abort.signal, AbortSignal.timeout(630_000), ...(req.signal ? [req.signal] : [])]);
  const ready = config.urls.gateway && config.outboundTokens.gateway;
  const vault = (op: 'stream' | 'check') =>
    fetchWithTrace(config.urls.vault + '/internal/assistant/' + op, {
      method: 'POST',
      redirect: 'error',
      body: rawBody,
      signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
      headers: {
        authorization: 'Bearer ' + config.outboundTokens.vault,
        'content-type': 'application/json',
        'runbook-assertion': token,
      },
    });
  if (target === ASSISTANT_CHECK) {
    const response = ready && (await vault('check').catch(() => undefined));
    if (!response || !response.ok) return { body: { ok: false, provider: '', model: '', reason: busy.message } };
    return { body: (await response.json()) as AssistantCheck };
  }

  // Claim the ID before opening a credential. A replay cannot tear down
  // the first caller's release, even while it is still being delivered.
  const { call_id } = input;
  const encode = new TextEncoder();
  return {
    body: new ReadableStream<Uint8Array>({
      cancel() {
        abort.abort();
      },
      async start(controller) {
        let owned = false;
        let terminal = false;
        const emit = (text: string) => {
          if (!abort.signal.aborted && !terminal) controller.enqueue(encode.encode(text));
        };
        const error = (data: AssistantError) => emit('event: error\ndata: ' + JSON.stringify(data) + '\n\n');
        const heartbeat = setInterval(() => emit(': keep-alive\n\n'), 8000);
        try {
          if (!ready) return error(busy);
          await beginCall(pool, input, claims.user_id);
          owned = true;
          const release = await vault('stream');
          await release.arrayBuffer();
          if (!release.ok) return error(release.status === 403 ? unavailable : busy);
          const gateway = await fetchWithTrace(config.urls.gateway + '/assistant/stream', {
            method: 'POST',
            redirect: 'error',
            body: rawBody,
            signal,
            headers: { authorization: 'Bearer ' + config.outboundTokens.gateway, 'content-type': 'application/json' },
          });
          if (gateway.status === 402) {
            const budget = budgetScope((await gateway.json()) as ReserveRefused);
            return error({ code: 'assistant.budget_reached', message: 'The call exceeds the available budget.', budget });
          }
          if (!gateway.ok || !gateway.body) {
            await gateway.body?.cancel();
            return error(gateway.status === 403 ? unavailable : gateway.status >= 500 ? busy : failed);
          }
          // HTTP can split a UTF-8 character or an event anywhere. Insert
          // keep-alive comments only between complete SSE frames.
          let buffer = '';
          for await (const chunk of gateway.body.pipeThrough(new TextDecoderStream())) {
            buffer += chunk;
            let end;
            while ((end = buffer.indexOf('\n\n')) !== -1) {
              const frame = buffer.slice(0, end + 2);
              buffer = buffer.slice(end + 2);
              emit(frame);
              if (frame.startsWith('event: done\n')) terminal = true;
            }
          }
          if (!terminal) error(failed);
        } catch (cause) {
          if (!owned && cause instanceof HttpError && cause.status === 409) error({ ...busy, message: cause.message });
          else if (!owned && cause instanceof HttpError)
            error({ code: 'assistant.budget_reached', message: 'Invalid assistant budget.' });
          else error(failed);
        } finally {
          clearInterval(heartbeat);
          if (owned) {
            await Promise.allSettled([
              pool.query('UPDATE assistant_calls SET closed=true WHERE call_id=$1 AND NOT closed', [call_id]),
              fetchWithTrace(config.urls.vault + '/internal/assistant/' + call_id, {
                method: 'DELETE',
                redirect: 'error',
                headers: { authorization: 'Bearer ' + config.outboundTokens.vault },
                signal: AbortSignal.timeout(20_000),
              }),
            ]);
          }
          if (!abort.signal.aborted) controller.close();
        }
      },
    }),
  };
}
