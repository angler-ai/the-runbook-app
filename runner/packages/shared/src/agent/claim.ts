import type { FunctionFinish } from '../contracts/function.ts';
import { retryDelay } from '../retry.ts';
import type { SlotOutcome } from '../contracts/internal.ts';
import { randomUUID } from 'node:crypto';
import { CoreError, type components, type ReportRequest } from '../core-client.ts';
import { HEARTBEAT_MS, sleep, superviseLease, whileActive } from './lease.ts';

export interface Admission { step_run_id: string; slot_id: string; kind?: 'step' | 'decision' | 'function' }
type Claim = components['schemas']['ClaimRef'];
export type DecisionFinish = { option: string; comment: string; evidence: string[] } | { reason: string };
export type Outcome = Omit<ReportRequest, 'claim' | 'step_run_id'> & {
  decision?: DecisionFinish;
  function?: FunctionFinish;
};

export interface ExecutionContext {
  stepRunId: string;
  kind?: Admission['kind'];
  claim: Claim;
  signal: AbortSignal;
  capability(): string;
  registerSandbox(id: string): void;
  sandboxStarted(): void;
  /** Adds a phase's duration to the attempt's timing log. */
  timed?(phase: string, ms: number): void;
}

export interface ClaimDependencies {
  claim(step: string, signal: AbortSignal, kind?: Admission['kind']): Promise<Claim>;
  heartbeat(step: string, claim: Claim, signal: AbortSignal): Promise<void>;
  capability(step: string, claim: Claim, signal: AbortSignal): Promise<{ token: string; expiresAt: number }>;
  refresh(slot: string, capability: string, signal: AbortSignal): Promise<void>;
  renewSandbox(id: string, capability: string, signal: AbortSignal): Promise<void>;
  destroySandbox(id: string, capability: string): Promise<void>;
  release(slot: string, outcome?: SlotOutcome): Promise<void>;
  cost?(slot: string, capability: string, signal: AbortSignal): Promise<components['schemas']['StepCost']>;
  report(step: string, claim: Claim, outcome: Outcome, signal: AbortSignal, idempotencyKey: string): Promise<void>;
  finishDecision?(step: string, claim: Claim, outcome: Outcome, signal: AbortSignal, idempotencyKey: string): Promise<void>;
  abandon(step: string, claim: Claim): Promise<void>;
  /** Appends lines to the step's log under the claim; used to say why a claim is handed back. */
  logs?(step: string, claim: Claim, logs: string[], signal: AbortSignal): Promise<void>;
  execute(ctx: ExecutionContext): Promise<Outcome>;
  onCapacityWait?(): void;
  /** The core accepted the outcome; the sandbox and slot may still be closing. */
  onReported?(): void;
  /** Phase durations of a finished attempt, in milliseconds. */
  onTimings?(timings: Record<string, number>): void;
  heartbeatMs?: number;
  endClaim?(capability: string): Promise<void>;
  onSlotReleaseFailure?(error: unknown): void;
  onSandboxTeardownFailure?(error: unknown): void;
}

/** The core gives a function draft test a step ID with this prefix. */
const DRAFT_TEST_STEP = 'sr_0000000000';

function staleClaim(error: unknown) {
  const { code } = (error ?? {}) as { code?: string };
  return ['claim.stale_generation', 'claim.not_found', 'grant.claim_moved', 'grant.lease_expired', 'function.invocation_stale'].includes(code ?? '');
}

function shutdownReason(reason: unknown): string | undefined {
  const { code, message } = (reason ?? {}) as { code?: unknown; message?: unknown };
  return code === 'runner.shutdown' && typeof message === 'string' ? `${code}: ${message}` : undefined;
}

export async function runClaim(item: Admission, deps: ClaimDependencies, shutdown: AbortSignal): Promise<boolean> {
  const { step_run_id: step, slot_id: slot } = item;
  let claim: Claim | undefined;
  let capability: string | undefined;
  let expiresAt = 0;
  let sandbox: string | undefined;
  let sandboxReady = false;
  let lost = false;
  let sandboxLost = false;
  let executed = false;
  let outcomeUnknown = false;
  let reported: SlotOutcome | undefined;
  let stop: (() => Promise<void>) | undefined;
  let teardown: Promise<boolean> | undefined;
  const timings: Record<string, number> = {};
  const startedAt = performance.now();
  const timed = (phase: string, ms: number) => { timings[`${phase}_ms`] = Math.round(ms); };
  const lease = new AbortController();
  const signal = AbortSignal.any([shutdown, lease.signal]);
  async function destroy() {
    sandboxReady = false;
    const id = sandbox;
    if (!id || !capability) return true;
    for (let attempt = 0; attempt < 3; attempt++) {
      try {
        await deps.destroySandbox(id, capability);
        sandbox = undefined;
        return true;
      } catch (error) {
        if (attempt < 2) await sleep(retryDelay(attempt, 250, 1_000));
        else deps.onSandboxTeardownFailure?.(error);
      }
    }
    // The controller retains the sandbox in its reaper until teardown succeeds.
    return false;
  }
  try {
    const held = await deps.claim(step, signal, item.kind);
    claim = held;
    const refresh = async (tick: AbortSignal) => {
      const active = AbortSignal.any([tick, lease.signal]);
      const next = await deps.capability(step, held, active);
      active.throwIfAborted();
      // Keep the freshest grant for cleanup even if renewing the slot fails.
      capability = next.token;
      await deps.refresh(slot, next.token, active);
      if (sandbox && sandboxReady) {
        try {
          await deps.renewSandbox(sandbox, next.token, active);
        } catch (error) {
          if (!active.aborted && (error as { code?: string } | undefined)?.code === 'sandbox.gone') {
            sandboxLost = true;
            lease.abort();
          }
          throw error;
        }
      }
      active.throwIfAborted();
      expiresAt = next.expiresAt;
    };
    await refresh(signal);
    timed('claim', performance.now() - startedAt);
    stop = superviseLease(deps.heartbeatMs ?? HEARTBEAT_MS, () => expiresAt, lease.signal, async (tick) => {
      await deps.heartbeat(step, held, tick);
      await refresh(tick);
    }, staleClaim, () => { lost = true; lease.abort(); });
    // `executed` means this attempt has an outcome to report. An executor
    // that returns after the signal aborted (shutdown) produced none, so its
    // claim is handed back below instead of waiting for the lease to lapse.
    const executing = performance.now();
    const outcome = await whileActive(signal, () => deps.execute({
      stepRunId: step, kind: item.kind, claim: held, signal, capability: () => capability!, timed,
      registerSandbox(id) { signal.throwIfAborted(); sandbox = id; },
      sandboxStarted() { signal.throwIfAborted(); sandboxReady = true; },
    }));
    executed = true;
    const reporting = performance.now();
    timed('execute', reporting - executing);
    teardown = destroy();
    // A function that succeeded left no process behind: its launcher ends every
    // descendant before it exits. Its report need not wait for the sandbox to
    // go. The slot still does, and its release sends the cost to the core. Any
    // other outcome may leave code running, so its report waits for teardown.
    // So does a draft test: the core keeps only the cost its report carries.
    const early = item.kind === 'function' && outcome.status === 'succeeded' && !step.startsWith(DRAFT_TEST_STEP);
    const cost = !early && await teardown && item.kind !== 'decision' && capability && deps.cost
      ? await deps.cost(slot, capability, lease.signal).catch(() => undefined) : undefined;
    let report = { ...outcome, ...(cost && { cost }) };
    let idempotencyKey = randomUUID();
    let fellBack = false;
    let failures = 0;
    while (!lease.signal.aborted) {
      try {
        if (item.kind === 'decision') {
          if (!deps.finishDecision) return false;
          await deps.finishDecision(step, held, report, lease.signal, idempotencyKey);
        } else {
          await deps.report(step, held, report, lease.signal, idempotencyKey);
        }
        reported = { claim_id: held.id, generation: held.generation, status: report.status,
          idle_stop: report.status === 'failed' && outcome.summary === 'idle' };
        timed('report', performance.now() - reporting);
        deps.onReported?.();
        return true;
      } catch (error) {
        if (error instanceof CoreError) {
          if (item.kind === 'decision' && error.status === 409 &&
              ['approval.not_open', 'approval.deadline_exceeded'].includes(error.code)) return true;
          if (staleClaim(error)) return false;
          if (item.kind === 'function' && error.code === 'receipt.outcome_unknown') {
            outcomeUnknown = true;
            return false;
          }
          // A task report the core refuses for good (not a stale claim, a
          // timeout or a rate limit) is replaced once by a minimal failed
          // report, so the step ends instead of holding its claim forever.
          const permanent = error.status >= 400 && error.status < 500 && ![408, 429].includes(error.status);
          if (item.kind !== 'decision' && permanent) {
            if (fellBack) return false;
            fellBack = true;
            report = { status: 'failed', summary: `report_rejected:${error.code}`, outputs: {}, evidence: [], logs: [],
              ...(item.kind === 'function' && { function: { protocol_version: 1, failure: 'invalid_output' } }),
              ...(cost && { cost }) };
            idempotencyKey = randomUUID();
            continue;
          }
          if (item.kind === 'decision' && error.status === 422) {
            if (!report.decision || !('option' in report.decision)) return false;
            report = { ...report, status: 'blocked',
              decision: { reason: 'The runner decision was rejected. Waiting for a person.' } };
            idempotencyKey = randomUUID();
          }
        }
        await sleep(retryDelay(failures++, 1_000, 15_000), lease.signal);
      }
    }
    return false;
  } catch (error) {
    if (!claim && error instanceof CoreError && error.status === 409 && error.code === 'function.capacity') {
      deps.onCapacityWait?.();
    }
    return false;
  } finally {
    // Stop model and tool work before issuing any teardown requests.
    lease.abort();
    await stop?.();
    const closing = performance.now();
    const [sandboxStopped] = await Promise.all([
      (async () => { await teardown; return destroy(); })(),
      capability && deps.endClaim?.(capability).catch(() => undefined),
    ]);
    timed('close', performance.now() - closing);
    // A missing listener ends this attempt even though its core claim may
    // still be valid. For an ambiguous write, release only after teardown
    // so the step can wait for an operator without an active dispatcher.
    if (claim && !lost && (!executed || (sandboxLost && !reported) || (outcomeUnknown && sandboxStopped))) {
      // Say why the step went back to the queue. A shutdown release does
      // not use an author retry: the step is simply Ready again.
      const reason = shutdown.aborted && !reported ? shutdownReason(shutdown.reason) : undefined;
      if (reason && deps.logs && item.kind !== 'decision' && !step.startsWith('inv_')) {
        await deps.logs(step, claim, [reason], AbortSignal.timeout(5_000)).catch(() => undefined);
      }
      await deps.abandon(step, claim).catch(() => undefined);
    }
    if (sandboxStopped) {
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          await deps.release(slot, reported);
          break;
        } catch (error) {
          if (attempt < 2) await sleep(retryDelay(attempt, 250, 1_000));
          else deps.onSlotReleaseFailure?.(error);
        }
      }
    }
    timed('total', performance.now() - startedAt);
    if (reported) deps.onTimings?.(timings);
  }
}
