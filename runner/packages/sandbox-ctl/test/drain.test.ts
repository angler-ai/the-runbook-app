import { afterEach, expect, it, vi } from 'vitest';
import { drainSandboxes } from '../src/drain.ts';
import type { RunningSandbox } from '../src/server.ts';

afterEach(() => { vi.useRealTimers(); });

function service(ids: string[]) {
  const live = new Map(ids.map((id) => [id, { sandbox: { id } } as RunningSandbox]));
  const destroy = vi.fn(async (entry: RunningSandbox) => { live.delete(entry.sandbox.id); });
  return { live, destroy, stopCreating: vi.fn(), busy: () => live.size };
}

it('keeps running sandboxes through the drain and leaves nothing to tear down once their steps end', async () => {
  vi.useFakeTimers();
  const s = service(['rb-a', 'rb-b']);
  const drained = drainSandboxes(s, 60_000);
  await vi.advanceTimersByTimeAsync(20_000);
  expect(s.destroy).not.toHaveBeenCalled();
  expect(s.stopCreating).not.toHaveBeenCalled();
  // The worker finishes its steps and removes their sandboxes itself.
  s.live.clear();
  await vi.advanceTimersByTimeAsync(1_000);
  await expect(drained).resolves.toEqual({ drained: true, destroyed: 0, failed: 0 });
  expect(s.destroy).not.toHaveBeenCalled();
});

it('tears down sandboxes still running when the grace period ends', async () => {
  vi.useFakeTimers();
  const s = service(['rb-a', 'rb-b']);
  s.destroy.mockRejectedValueOnce(new Error('pod API unavailable'));
  const drained = drainSandboxes(s, 5_000);
  await vi.advanceTimersByTimeAsync(4_999);
  expect(s.destroy).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  await expect(drained).resolves.toEqual({ drained: false, destroyed: 2, failed: 1 });
  expect(s.stopCreating).toHaveBeenCalledBefore(s.destroy);
  expect(s.destroy).toHaveBeenCalledTimes(2);
});
