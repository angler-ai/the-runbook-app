import { waitUntilIdle } from '@runbook/runner-shared/drain';
import type { RunningSandbox } from './server.ts';

export interface DrainableService {
  live: ReadonlyMap<string, RunningSandbox>;
  /** Live sandboxes plus ones still being created. */
  busy(): number;
  stopCreating(): void;
  destroy(entry: RunningSandbox): Promise<void>;
}

/**
 * Shutdown: keep serving running sandboxes until their steps end or the grace
 * period passes, then tear down whatever is left. Creation stays open while
 * draining because a step that was already running may still need its
 * sandbox; the worker has stopped claiming new steps.
 */
export async function drainSandboxes(service: DrainableService, graceMs: number, pollMs = 1_000) {
  const drained = await waitUntilIdle(() => service.busy() === 0, graceMs, pollMs);
  // A request still verifying its capability may enter after the idle
  // check. Refuse it before taking the teardown snapshot.
  service.stopCreating();
  const remaining = [...service.live.values()];
  const results = await Promise.allSettled(remaining.map((entry) => service.destroy(entry)));
  return { drained, destroyed: remaining.length, failed: results.filter(({ status }) => status === 'rejected').length };
}
