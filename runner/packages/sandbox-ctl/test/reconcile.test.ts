import { expect, it, vi } from 'vitest';
import { strandedSandboxes } from '../src/reconcile.ts';

const id = (n: number) => `rb-${String(n).repeat(64)}`;

it('releases started slots whose sandbox is neither held nor present in the runtime', async () => {
  const calls: string[] = [];
  const unstopped = vi.fn(async () => { calls.push('scheduler'); return [id(1), id(2), id(3), id(4)]; });
  const inventory = vi.fn(async () => { calls.push('runtime'); return new Set([id(2)]); });
  const owns = (candidate: string) => candidate === id(3);
  await expect(strandedSandboxes(unstopped, inventory, owns)).resolves.toEqual([id(1), id(4)]);
  // The scheduler list is read first, so a sandbox started meanwhile is never in it.
  expect(calls).toEqual(['scheduler', 'runtime']);
});

it('does not list the runtime when no slot is waiting on a sandbox', async () => {
  const inventory = vi.fn(async () => new Set<string>());
  await expect(strandedSandboxes(async () => [], inventory, () => false)).resolves.toEqual([]);
  expect(inventory).not.toHaveBeenCalled();
});

it('releases nothing when the runtime cannot be listed', async () => {
  await expect(strandedSandboxes(async () => [id(1)], async () => { throw new Error('unavailable'); }, () => false))
    .rejects.toThrow('unavailable');
});
