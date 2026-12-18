import { randomUUID } from 'node:crypto';
import { CoreError, type ClaimResponse, type components } from '../core-client.ts';
import { FUNCTION_PROTOCOL, type FunctionArtifact } from '../contracts/function.ts';
import type { Admission, Outcome } from './claim.ts';
import { StepStopped } from './limits.ts';

type Claim = components['schemas']['ClaimRef'];

export interface CoreRequestOptions {
  signal?: AbortSignal | undefined;
  maxResponseBytes?: number;
  idempotencyKey?: string | undefined;
  exactIntegers?: boolean;
}

/** One JSON call to the core with the runner's credentials already bound. */
export type CoreRequest = <T>(options: CoreRequestOptions, method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string, body?: unknown) => Promise<T>;

const path = (step: string, action = '') =>
  `/v1/${step.startsWith('inv_') ? 'function-invocations' : 'step-runs'}/${encodeURIComponent(step)}${action}`;

/** The runner's core-route calls for one claimed step run. `runner` names this runner in the claim session. */
export function coreClient(request: CoreRequest, runner: string) {
  return {
    claim: (step: string, signal: AbortSignal, kind?: Admission['kind']) => request<ClaimResponse>({ signal, idempotencyKey: randomUUID() },
      'POST', path(step, '/claim'), { session_id: `runner:${runner}`, actor: { kind: 'agent', agent_name: runner },
        ...(kind === 'function' && { function_protocol_version: FUNCTION_PROTOCOL }),
        ...(step.startsWith('inv_') && { invocation_protocol_version: 1 }) }),
    functionArtifact: (step: string, claim: Claim, signal: AbortSignal) => {
      const query = new URLSearchParams({ claim_id: claim.id, generation: String(claim.generation) });
      // Function inputs keep 64-bit integers exact through to the process's stdin.
      return request<FunctionArtifact>({ signal, maxResponseBytes: 1536 * 1024, exactIntegers: true }, 'GET',
        path(step, `/function-artifact?${query}`));
    },
    heartbeat: (step: string, claim: Claim, signal: AbortSignal) => request<void>({ signal, idempotencyKey: randomUUID() },
      'POST', path(step, '/heartbeat'), { claim }),
    report: (step: string, claim: Claim, outcome: Outcome, signal: AbortSignal, idempotencyKey: string) =>
      request<void>({ signal, idempotencyKey }, 'POST', path(step, '/report'), { ...outcome, step_run_id: step, claim }),
    abandon: (step: string, claim: Claim) => request<void>({ idempotencyKey: randomUUID() }, 'POST', path(step, '/release'), { claim }),
    logs: (step: string, claim: Claim, logs: string[], signal: AbortSignal) =>
      request<void>({ signal, idempotencyKey: randomUUID() }, 'POST', path(step, '/logs'), { claim, logs }),
    checklist: (step: string, claim: Claim, titles: string[], signal: AbortSignal) =>
      request<void>({ signal, idempotencyKey: randomUUID() }, 'POST', path(step, '/checklist'), {
        claim, checklist: titles.map((title) => ({ title, completed: true })),
      }),
    context: async <T>(step: string, claim: Claim,
      action: 'run' | 'step' | 'runs' | 'past-run' | 'memory', signal: AbortSignal,
      query: Record<string, string> = {}, proposal?: components['schemas']['RunnerMemoryProposal']) => {
      const params = new URLSearchParams({ ...query, claim_id: claim.id, generation: String(claim.generation) });
      const route = path(step, `/context/${action}?${params}`);
      try {
        return await request<T>({ signal, ...(proposal && { idempotencyKey: randomUUID() }) },
          proposal ? 'POST' : 'GET', route, proposal);
      } catch (error) {
        if (error instanceof CoreError) {
          if ([401, 403].includes(error.status)) throw new StepStopped('claim_context_refused');
          if (error.status === 409 && error.code === 'memory.proposal_limit') return { error: error.code } as T;
        }
        throw error;
      }
    },
    step: <T>(step: string, signal: AbortSignal) => request<T>({ signal }, 'GET', path(step)),
  };
}

export type CoreClient = ReturnType<typeof coreClient>;
