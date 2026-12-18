import { afterEach, expect, it, vi } from 'vitest';
import { DEFAULT_DRAIN_GRACE_MS, DRAIN_TEARDOWN_MS, drainGraceMs, waitUntilIdle } from '../src/drain.ts';
import { FUNCTION_LIMITS } from '../src/contracts/function.ts';

afterEach(() => { vi.useRealTimers(); });

it('reads the drain grace in whole seconds and refuses anything else', () => {
  expect(drainGraceMs(undefined)).toBe(DEFAULT_DRAIN_GRACE_MS);
  expect(drainGraceMs('')).toBe(DEFAULT_DRAIN_GRACE_MS);
  expect(drainGraceMs('0')).toBe(0);
  expect(drainGraceMs('3600')).toBe(3_600_000);
  for (const bad of ['-1', '3601', '1.5', '10s', ' 5']) expect(() => drainGraceMs(bad), bad).toThrow(/RUNNER_DRAIN_GRACE_SECONDS/);
});

it('keeps the default drain well inside the function provisioning allowance', () => {
  // During a Recreate rollout nothing claims until the old pods stop (at most
  // the grace plus their 90 s termination margin, which covers the teardown)
  // and the new pods start. A function step that became ready then must still
  // be claimed and provisioned before its deadline (timeout plus the
  // provisioning allowance, counted from ready).
  expect(DRAIN_TEARDOWN_MS).toBeLessThan(90_000);
  expect(DEFAULT_DRAIN_GRACE_MS + 90_000).toBeLessThanOrEqual(FUNCTION_LIMITS.provisionMs / 2);
});

it('waits for idle work and gives up at the grace period', async () => {
  vi.useFakeTimers();
  let busy = 2;
  const drained = waitUntilIdle(() => busy === 0, 10_000);
  await vi.advanceTimersByTimeAsync(3_000);
  busy = 0;
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(drained).resolves.toBe(true);

  const expired = waitUntilIdle(() => false, 2_500);
  await vi.advanceTimersByTimeAsync(2_500);
  await expect(expired).resolves.toBe(false);
  await expect(waitUntilIdle(() => true, 0)).resolves.toBe(true);
});
