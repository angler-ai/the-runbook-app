import { sandboxStart } from '../sandbox-start.ts';
import { traceFetch } from '../telemetry.ts';
import { FUNCTION_PROTOCOL } from '../contracts/function.ts';
import { DECISION_CONTRACT } from '../contracts/core.ts';
import type { Config } from '../config.ts';
import { budgetScope, type AdmissionResponse, type CapabilityResponse } from '../contracts/internal.ts';
import { coreJson, type components } from '../core-client.ts';
import { coreClient } from './core-client.ts';
import { type ClaimDependencies } from './claim.ts';

type Process = 'api' | 'vault' | 'gateway' | 'sandbox-ctl';

export class InternalError extends Error {
  readonly status: number;
  readonly level: string | undefined;
  readonly code: string | undefined;
  readonly budgetDetail: string | undefined;
  /** Printable API refusal or an exact match for a fixed sandbox startup message. */
  readonly reason: string | undefined;
  constructor(status: number, level?: string, code?: string, budgetDetail?: string, reason?: string,
    service?: Process) {
    super(`${service ?? 'runner'} request failed with HTTP ${status}`);
    this.status = status;
    this.level = level;
    this.code = code;
    this.budgetDetail = budgetDetail;
    this.reason = reason;
  }
}

export function workerClients(config: Config, fetcher = fetch, functionSupport = false) {
  const core = { baseUrl: config.coreUrl!, token: config.coreToken!, fetch: fetcher };
  const runner = config.runnerId!;

  async function request<T>(process: Process, route: string, options: {
    method?: 'GET' | 'POST' | 'PUT' | 'DELETE'; body?: unknown; signal?: AbortSignal;
    capability?: string; ignoreMissing?: boolean; timeoutMs?: number;
  } = {}): Promise<T> {
    const { method = 'POST', capability, body, signal, ignoreMissing, timeoutMs = 8000 } = options;
    const timeout = AbortSignal.timeout(timeoutMs);
    const response = await traceFetch(fetcher, config.urls[process] + route, {
      method, headers: {
        authorization: `Bearer ${config.outboundTokens[process]}`,
        ...(capability && { 'x-runbook-capability': capability }),
        ...(body !== undefined && { 'content-type': 'application/json' }),
      },
      ...(body !== undefined && { body: JSON.stringify(body) }), redirect: 'error',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    if (response.status === 204 || (ignoreMissing && response.status === 404)) return undefined as T;
    if (!response.ok) {
      const result = await response.json().catch(() => null) as {
        level?: unknown; period?: unknown; budget?: { detail?: unknown }; error?: { code?: unknown; message?: unknown };
      } | null;
      // A ledger refusal names its cap's period, so a daily environment cap reads `environment:day`.
      const level = response.status === 402 ? budgetScope(result) ?? result?.level : result?.level;
      const code = result?.error?.code;
      const detail = result?.budget?.detail;
      const printable = (text: unknown, max: number): text is string => typeof text === 'string' && text.length <= max &&
        [...text].every((char) => {
          const code = char.charCodeAt(0);
          return code >= 32 && (code < 127 || code > 159);
        });
      const budgetDetail = process === 'sandbox-ctl' && response.status === 402 && printable(detail, 240) ? detail : undefined;
      const message = result?.error?.message;
      const startReason = process === 'sandbox-ctl' && (route === '/internal/sandboxes' || route === '/internal/functions') &&
        (code === 'sandbox.unavailable' || code === 'sandbox.runtime_attestation_failed')
        ? Object.values(sandboxStart).find((safe) => safe === message) : undefined;
      const reason = process === 'api' && response.status >= 400 && response.status < 500 && printable(message, 500)
        ? message : startReason;
      throw new InternalError(response.status,
        typeof level === 'string' && /^[a-z][a-z0-9_:.-]{0,30}$/.test(level) ? level : undefined,
        typeof code === 'string' && /^[a-z][a-z0-9_.-]{0,63}$/.test(code) ? code : undefined, budgetDetail, reason, process);
    }
    return await response.json() as T;
  }

  const agent = coreClient(
    (options, method, route, body) => coreJson({ ...core, ...options }, method, route, body), runner);
  const deps: Omit<ClaimDependencies, 'execute'> = {
    claim: agent.claim,
    heartbeat: agent.heartbeat,
    async capability(step, claim, signal) {
      const answer = await request<CapabilityResponse>('vault', '/internal/capability', { signal,
        body: { step_run_id: step, claim_id: claim.id, generation: claim.generation, runner_id: runner } });
      if (typeof answer.capability !== 'string' || !answer.capability) throw new InternalError(502);
      const expiresAt = Date.parse(answer.expires_at);
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) throw new InternalError(502);
      return { token: answer.capability, expiresAt };
    },
    refresh: (slot, capability, signal) => request('api', `/internal/slots/${encodeURIComponent(slot)}/heartbeat`,
      { body: { capability }, signal }),
    cost: (slot, capability, signal) => request<components['schemas']['StepCost']>(
      'api', `/internal/slots/${encodeURIComponent(slot)}/cost`, { body: { capability }, signal }),
    release: (slot, outcome) => request('api', `/internal/slots/${encodeURIComponent(slot)}/release`,
      { ...(outcome && { body: { outcome } }), ignoreMissing: true }),
    endClaim: (capability) => request('vault', '/internal/end-claim', { body: { capability }, timeoutMs: 5000 }),
    renewSandbox: (id, capability, signal) => request('sandbox-ctl', `/internal/sandboxes/${id}/renew`, { capability, signal }),
    destroySandbox: (id, capability) => request('sandbox-ctl', `/internal/sandboxes/${id}`,
      { method: 'DELETE', capability, ignoreMissing: true }),
    report: agent.report,
    finishDecision: async (step, claim, outcome, signal, idempotencyKey) => {
      const finish = outcome.decision ?? { reason: outcome.summary || 'Could not complete review.' };
      const action = 'option' in finish ? 'decide' : 'abstain';
      const query = new URLSearchParams({ step_run_id: step });
      await coreJson({ ...core, signal, idempotencyKey }, 'POST',
        `/v1/runner/decisions/${encodeURIComponent(claim.id)}/${action}?${query}`,
        finish);
    },
    abandon: agent.abandon,
  };
  return {
    ...deps,
    admit: (free_slots: number) => request<AdmissionResponse>('api', '/internal/admission', { body: { free_slots, decision_contract: DECISION_CONTRACT,
      ...(functionSupport && { function_protocol_version: FUNCTION_PROTOCOL }),
      ...(functionSupport && config.corePublicUrl && { invocation_protocol_version: 1,
        ready_claim_token: core.token }) } }),
    request,
    logs: agent.logs,
    checklist: agent.checklist,
    context: agent.context,
    step: agent.step,
    functionArtifact: agent.functionArtifact,
  };
}
