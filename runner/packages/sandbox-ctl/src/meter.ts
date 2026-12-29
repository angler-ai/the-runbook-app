import type { FunctionCatalogEntry, FunctionSandboxEnvironment } from '@runbook/runner-shared/contracts/function';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import type { SandboxEnvironment } from '@runbook/runner-shared/contracts/environments';
import type { Config } from '@runbook/runner-shared/config';
import type { ReserveWireRequest, SandboxSize } from '@runbook/runner-shared/contracts/internal';
import { HttpError } from '@runbook/runner-shared/http';
import { SIZES } from './template.ts';

// Leave a bounded allowance for the runtime deadline's rounding and teardown.
export const CLEANUP_ALLOWANCE_MS = 10_000;

export interface ComputeRates {
  exclusive_compute?: boolean;
  vcpu_per_second_usd: number;
  gib_per_second_usd: number;
}

export function meterSandbox(size: SandboxSize, rates: ComputeRates, elapsedMs: number, resources: { vcpu: number; gib: number } = SIZES[size]) {
  const seconds = Math.max(0, elapsedMs) / 1000;
  const usage = { vcpu_seconds: resources.vcpu * seconds, gib_seconds: resources.gib * seconds };
  return { amount: usage.vcpu_seconds * rates.vcpu_per_second_usd + usage.gib_seconds * rates.gib_per_second_usd, usage };
}

export function computeClient(config: Config) {
  const unavailable = () => new HttpError(503, 'sandbox.ledger_unavailable', 'compute ledger unavailable');
  async function post(path: string, body: object) {
    try {
      return await fetchWithTrace(`${config.urls.api}/internal/${path}`, {
        method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${config.outboundTokens.api}` },
        body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(5000),
      });
    } catch {
      throw unavailable();
    }
  }
  return {
    async seedEnvironment(image: string) {
      if (!(await post('environment/default', { image })).ok) throw unavailable();
    },
    async environment(capability: string) {
      const reply = await post('environment/sandbox', { capability });
      if (reply.status === 204) return undefined;
      if (reply.status === 403) throw new HttpError(403, 'sandbox.image_not_approved', 'sandbox image is outside the approved list');
      if (!reply.ok) throw unavailable();
      return await reply.json() as SandboxEnvironment;
    },
    async functionCatalog() {
      const reply = await post('functions/catalog', {});
      if (!reply.ok) throw unavailable();
      return await reply.json() as (FunctionCatalogEntry & FunctionSandboxEnvironment)[];
    },
    async functionEnvironment(capability: string) {
      const reply = await post('functions/environment', { capability });
      if (reply.status === 403) throw new HttpError(403, 'sandbox.function_environment_retired', 'pinned function Environment is retired');
      if (!reply.ok) throw unavailable();
      return await reply.json() as FunctionSandboxEnvironment;
    },
    async rates(capability: string) {
      const reply = await post('compute/rates', { capability });
      if (!reply.ok) throw unavailable();
      const rates = await reply.json() as ComputeRates & { timeout_s: number };
      if ([rates.vcpu_per_second_usd, rates.gib_per_second_usd].some((rate) => !Number.isFinite(rate) || rate < 0) ||
          !Number.isSafeInteger(Math.round(rates.timeout_s * 1000)) || rates.timeout_s < 0.001 || rates.timeout_s > 86400) throw unavailable();
      return rates;
    },
    async reserve(capability: string, size: SandboxSize, rates: ComputeRates & { timeout_s: number },
      resources?: { vcpu: number; gib: number }, purpose: 'worker' | 'function' | 'anthropic' = 'worker', retry = false) {
      if (retry && rates.exclusive_compute !== true) {
        throw new HttpError(409, 'sandbox.retry_unsupported', 'exclusive compute unavailable');
      }
      const fn = purpose === 'function';
      const timeoutMs = Math.floor(rates.timeout_s * 1000);
      const max = meterSandbox(size, rates, timeoutMs + CLEANUP_ALLOWANCE_MS, resources);
      const reservation = await post('ledger/reserve', {
        capability, amount_usd: max.amount, kind: retry ? 'compute_retry' : 'compute',
        ...(purpose !== 'anthropic' && { exclusive_compute: true }), ...(fn && { function_hold: max.usage }),
      } satisfies ReserveWireRequest);
      const body = await reservation.json() as { reservation_id?: string; level?: string; budget?: Record<string, unknown> };
      if (reservation.status === 402 && typeof body.level === 'string' && /^[a-z_]{1,30}$/.test(body.level)) {
        return { level: body.level, ...(body.budget && { budget: body.budget }) } as const;
      }
      // A definite refusal: this claim already used its one compute hold.
      // Retrying the creation cannot succeed.
      if (reservation.status === 409) {
        throw new HttpError(409, 'sandbox.compute_hold_used', 'this claim already used its compute hold');
      }
      if (!reservation.ok || typeof body.reservation_id !== 'string') throw unavailable();
      const reservationId = body.reservation_id;
      return {
        timeoutMs,
        async settle(elapsedMs: number, admitted = resources) {
          const metered = meterSandbox(size, rates, fn ? Math.min(elapsedMs, timeoutMs + CLEANUP_ALLOWANCE_MS) : elapsedMs, admitted);
          const response = await post('ledger/settle', {
            capability, reservation_id: reservationId, actual_usd: metered.amount, usage: metered.usage,
          });
          if (!response.ok) throw unavailable();
        },
        /** Returns a hold whose sandbox never started, so a retried creation can take a fresh one. */
        async release() {
          const response = await post('ledger/settle', {
            capability, reservation_id: reservationId, actual_usd: 0, usage: { vcpu_seconds: 0, gib_seconds: 0 }, unused: true,
          });
          if (!response.ok) throw unavailable();
        },
      } as const;
    },
    async sandbox(id: string, phase: 'started' | 'ready' | 'stopped', at = Date.now()) {
      if (!(await post(`sandboxes/${id}/meter`, { phase, at })).ok) throw unavailable();
    },
    /** Sandbox IDs whose open slots record a start but no stop. */
    async unstoppedSandboxes(): Promise<string[]> {
      let reply: Response;
      try {
        reply = await fetchWithTrace(`${config.urls.api}/internal/slots/sandboxes`, {
          method: 'GET', headers: { authorization: `Bearer ${config.outboundTokens.api}` }, redirect: 'error',
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        throw unavailable();
      }
      const body = reply.ok ? await reply.json().catch(() => undefined) as { unstopped?: unknown } | undefined : undefined;
      const ids = body?.unstopped;
      if (!Array.isArray(ids) || !ids.every((id) => typeof id === 'string' && /^rb-[a-f0-9]{64}$/.test(id))) throw unavailable();
      return ids as string[];
    },
    async releaseSlot(id: string) {
      if (!(await post(`slots/sandbox/${id}/release`, {})).ok) throw unavailable();
    },
    async alert(capability: string) {
      if (!(await post('compute/probe-alert', { capability })).ok) throw unavailable();
    },
  };
}

export type ComputeHold = Exclude<Awaited<ReturnType<ReturnType<typeof computeClient>['reserve']>>, { level: string }>;
