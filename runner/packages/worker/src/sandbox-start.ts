import { sleep } from '@runbook/runner-shared/agent/lease';
import type { CreateSandboxResponse } from '@runbook/runner-shared/contracts/internal';
import { retryDelay } from '@runbook/runner-shared/retry';
import { sandboxStart } from '@runbook/runner-shared/sandbox-start';
import { InternalError, type workerClients } from './clients.ts';

const RETRY_WINDOW_MS = 60_000;

function transient(error: unknown) {
  if (!(error instanceof InternalError)) return true; // lost connection or response
  if (error.status === 409) return error.code === 'sandbox.creating' || error.code === 'sandbox.exists';
  if (![502, 503, 504].includes(error.status)) return false;
  if (!error.code || error.code === 'sandbox.shutting_down') return true;
  // Kubernetes uses sandbox.unavailable for policy, quota and image failures too.
  return error.code === 'sandbox.unavailable' && (!error.reason || error.reason === sandboxStart.unavailable);
}

/**
 * Only creation is retryable. Renew doubles as a claim-authenticated lookup:
 * 204 means ready, 409 means creating, and only an explicit retry signal permits a new
 * create. A failed lookup must never be taken as evidence of absence.
 */
export async function startSandbox(clients: Pick<ReturnType<typeof workerClients>, 'request'>,
  capability: () => string, id: string, route: '/internal/sandboxes' | '/internal/functions',
  body: object, signal: AbortSignal, timeoutMs: number, delays?: readonly number[]): Promise<CreateSandboxResponse> {
  // Limit the retry window, not the time a successful create can take waiting
  // for a cold node. The step's own wall signal still applies to every request.
  const until = performance.now() + RETRY_WINDOW_MS;
  let lookup = false;
  let failure: unknown;
  let attempt = 0;
  for (;;) {
    signal.throwIfAborted();
    if (attempt && performance.now() >= until) throw failure;
    try {
      if (lookup) {
        const result = await clients.request<void>('sandbox-ctl', `/internal/sandboxes/${id}/renew`, {
          capability: capability(), body: { check_retry: true }, signal,
          timeoutMs: Math.max(1, Math.min(8000, Math.floor(until - performance.now()))),
        });
        if (result !== undefined) throw new InternalError(409, undefined, 'sandbox.invalid_lookup');
        return { sandbox_id: id };
      }
      return await clients.request<CreateSandboxResponse>('sandbox-ctl', route, {
        // A 0.7.3 controller requires the capability in the body. Even
        // a downgrade after the lookup cannot accept a retry.
        ...(attempt ? { body: { ...body, retry: true }, capability: capability() }
          : { body: { ...body, capability: capability() } }),
        signal, timeoutMs,
      });
    } catch (error) {
      signal.throwIfAborted();
      if (attempt && error instanceof InternalError) {
        if (lookup && error.status === 410 && error.code === 'sandbox.retry_available') {
          lookup = false;
          continue;
        }
        if (error.code === 'sandbox.gone' || error.code === 'sandbox.compute_hold_used' ||
            error.code === 'sandbox.retry_unsupported') throw failure;
      }
      if (!transient(error)) throw error;
      if (!attempt) failure = error;
      lookup = true;
      const backoff = delays ? delays[attempt] : retryDelay(attempt, 500, 3000);
      const left = until - performance.now();
      if (backoff === undefined || left <= 0) throw failure;
      attempt++;
      await sleep(Math.min(backoff, Math.ceil(left)), signal);
    }
  }
}
