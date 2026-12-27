import { retryDelay } from '../retry.ts';
import type { AdmissionResponse } from '../contracts/internal.ts';
import type { Admission } from './claim.ts';

/** Why running work stopped: the process is shutting down, so the step goes back to the queue. */
export class RunnerShutdown extends Error {
  readonly code = 'runner.shutdown';
  constructor(message = 'The runner shut down before this step finished; the step was released for another runner.') {
    super(message);
    this.name = 'RunnerShutdown';
  }
}

export interface DrainOptions {
  /** How long running work may continue after admission stops. */
  graceMs: number;
  /** Called once when the grace period ends with work still running. */
  onGraceExpired?(running: number): void;
}

export function admissionLoop(capacity: number, admit: (free: number) => Promise<AdmissionResponse>,
  run: (item: Admission, shutdown: AbortSignal) => Promise<boolean>, failure: (error: unknown) => void) {
  const tasks = new Set<Promise<void>>();
  let pending: Promise<void> | undefined;
  let requested = false;
  let failures = 0;
  let capacityPoll: NodeJS.Timeout | undefined;
  let retry: NodeJS.Timeout | undefined;
  // Admission stops first; running work is stopped separately, after any drain.
  const admission = new AbortController();
  const shutdown = new AbortController();

  function wake(): void {
    if (admission.signal.aborted) return;
    requested = true;
    if (pending || retry) return;
    pending = drain().finally(() => { pending = undefined; if (requested) wake(); });
  }

  async function drain() {
    while (requested) {
      requested = false;
      const free = capacity - tasks.size;
      if (free <= 0 || admission.signal.aborted) return;
      try {
        const { items } = await admit(free);
        failures = 0;
        for (const item of items) {
          // Slots admitted while the loop was stopping are handed back
          // unclaimed: runClaim with a stopped signal only releases the slot.
          const signal = admission.signal.aborted ? AbortSignal.abort(admission.signal.reason) : shutdown.signal;
          const task = run(item, signal).then((finished) => {
            tasks.delete(task);
            if (finished) wake();
          }, (error) => { tasks.delete(task); failure(error); });
          tasks.add(task);
        }
      } catch (error) {
        failure(error);
        if (!admission.signal.aborted) {
          retry = setTimeout(() => {
            retry = undefined;
            wake();
          }, retryDelay(failures++, 2_000, 30_000)).unref();
        }
        return;
      }
    }
  }

  const fallback = setInterval(wake, 30_000).unref();
  wake();
  return {
    wake,
    capacityWait() {
      if (admission.signal.aborted || capacityPoll) return;
      capacityPoll = setTimeout(() => {
        capacityPoll = undefined;
        wake();
      }, 2_000).unref();
    },
    /** Running work items, including ones still finishing during a drain. */
    running: () => tasks.size,
    /**
     * Stops admitting work. With `drain`, running work may finish for up to
     * `graceMs` before it is stopped; without it, running work stops now.
     */
    async close(drain?: DrainOptions) {
      clearInterval(fallback);
      clearTimeout(capacityPoll);
      clearTimeout(retry);
      const reason = new RunnerShutdown();
      admission.abort(reason);
      await pending;
      if (drain && tasks.size > 0) {
        let timer: NodeJS.Timeout | undefined;
        const expired = new Promise<true>((resolve) => { timer = setTimeout(() => resolve(true), Math.max(0, drain.graceMs)); });
        const timedOut = await Promise.race([Promise.allSettled([...tasks]).then(() => false), expired]);
        clearTimeout(timer);
        if (timedOut && tasks.size > 0) drain.onGraceExpired?.(tasks.size);
      }
      shutdown.abort(reason);
      await Promise.allSettled(tasks);
    },
  };
}
