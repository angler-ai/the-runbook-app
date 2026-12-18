// Shutdown drain for the runner processes that hold running work: the worker,
// the sandbox controller and the gateway. On SIGTERM each stops taking new
// work and lets running steps finish for up to the grace period. The
// deployment's terminationGracePeriodSeconds must exceed the grace plus
// DRAIN_TEARDOWN_MS so the final teardown completes before the pod is killed.
//
// The runner Deployments use Recreate (sandbox-ctl and the gateway hold state
// in memory and must not overlap), so nothing claims steps until the drain
// ends and the new pods start. A function step's deadline is its timeout plus
// a 300 s provisioning allowance counted from when it became ready, so the
// default grace stays well under that allowance: a step that becomes ready
// during a rollout still has time to be claimed and provisioned.
import { setTimeout as sleep } from 'node:timers/promises';

export const DEFAULT_DRAIN_GRACE_MS = 60_000;
export const MAX_DRAIN_GRACE_MS = 3_600_000;
/**
 * How much longer the sandbox controller and gateway wait than the worker, so
 * the worker's own teardown (sandbox removal, claim release) still reaches them.
 */
export const DRAIN_TEARDOWN_MS = 30_000;

/** RUNNER_DRAIN_GRACE_SECONDS: whole seconds from 0 (no drain) to 3600; default 60. */
export function drainGraceMs(raw: string | undefined = process.env.RUNNER_DRAIN_GRACE_SECONDS): number {
  if (raw === undefined || raw === '') return DEFAULT_DRAIN_GRACE_MS;
  const seconds = Number(raw);
  if (!/^\d+$/.test(raw) || !Number.isSafeInteger(seconds) || seconds * 1000 > MAX_DRAIN_GRACE_MS) {
    throw new Error('RUNNER_DRAIN_GRACE_SECONDS must be a whole number of seconds from 0 to 3600');
  }
  return seconds * 1000;
}

/** Resolves true once `idle()` holds, or false when `graceMs` elapses first. */
export async function waitUntilIdle(idle: () => boolean, graceMs: number, pollMs = 1_000): Promise<boolean> {
  const until = Date.now() + graceMs;
  for (;;) {
    if (idle()) return true;
    const left = until - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(pollMs, left));
  }
}
