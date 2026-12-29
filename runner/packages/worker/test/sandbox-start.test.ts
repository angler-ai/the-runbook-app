import { afterEach, expect, it, vi } from 'vitest';
import { InternalError } from '../src/clients.ts';
import { startSandbox } from '../src/sandbox-start.ts';

afterEach(() => vi.useRealTimers());

const gone = () => new InternalError(410, undefined, 'sandbox.retry_available');
const restarting = () => new InternalError(503, undefined, 'sandbox.shutting_down');
function start(request: ReturnType<typeof vi.fn>, signal = new AbortController().signal) {
  let generation = 0;
  return startSandbox({ request } as never, () => String(++generation), 'sandbox', '/internal/sandboxes',
    { size: 'small', image: 'image' }, signal, 320_000);
}

it('waits through a controller restart, then recreates only on a confirmed absence with the latest capability', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValueOnce(new TypeError('connection reset'))
    .mockRejectedValueOnce(restarting()).mockRejectedValueOnce(new InternalError(502))
    .mockRejectedValueOnce(gone()).mockResolvedValueOnce({ sandbox_id: 'sandbox' });
  const run = start(request);
  await vi.advanceTimersByTimeAsync(10_000);
  await expect(run).resolves.toEqual({ sandbox_id: 'sandbox' });
  const create = '/internal/sandboxes';
  const probe = create + '/sandbox/renew';
  expect(request.mock.calls.map(([, path]) => path)).toEqual([create, probe, probe, probe, create]);
  expect(request.mock.calls[4]![2].capability).toBe('5');
  expect(request.mock.calls[4]![2].body).not.toHaveProperty('capability');
});

it('waits for an in-flight start and adopts its ready sandbox without another create', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValueOnce(new InternalError(409, undefined, 'sandbox.exists'))
    .mockRejectedValueOnce(new InternalError(409, undefined, 'sandbox.creating')).mockResolvedValueOnce(undefined);
  const run = start(request);
  await vi.advanceTimersByTimeAsync(5_000);
  await expect(run).resolves.toEqual({ sandbox_id: 'sandbox' });
  expect(request.mock.calls.filter(([, path]) => path === '/internal/sandboxes')).toHaveLength(1);
});

it('bounds retries to one minute even when the controller stays unreachable', async () => {
  vi.useFakeTimers();
  const request = vi.fn().mockRejectedValue(restarting());
  let finished = false;
  const run = start(request).catch(error => { finished = true; return error; });
  await vi.advanceTimersByTimeAsync(55_000);
  expect(finished).toBe(false);
  await vi.advanceTimersByTimeAsync(5_001);
  expect(finished).toBe(true);
  expect(await run).toMatchObject({ status: 503 });
  expect(request.mock.calls.length).toBeLessThan(70);
});

it('stops during backoff when the step expires', async () => {
  vi.useFakeTimers();
  const stop = new AbortController();
  const request = vi.fn().mockRejectedValue(restarting());
  const run = expect(start(request, stop.signal)).rejects.toThrow('step deadline');
  await vi.advanceTimersByTimeAsync(100);
  stop.abort(new Error('step deadline'));
  await run;
  expect(request).toHaveBeenCalledOnce();
});

it.each(['/internal/functions', '/internal/sandboxes'] as const)('never retries %s on a legacy 410', async route => {
  const failure = new InternalError(503, undefined, 'sandbox.unavailable');
  const request = vi.fn().mockRejectedValueOnce(failure)
    .mockRejectedValueOnce(new InternalError(410, undefined, 'sandbox.gone')).mockResolvedValue({ sandbox_id: 'sandbox' });
  await expect(startSandbox({ request } as never, () => 'grant', 'sandbox', route, {}, new AbortController().signal,
    10_000, [0])).rejects.toBe(failure);
  expect(request).toHaveBeenCalledTimes(2);
});

it('preserves the first failure when an exclusive hold prevents a later launch', async () => {
  const first = new InternalError(503, undefined, 'sandbox.unavailable');
  const request = vi.fn().mockRejectedValueOnce(first).mockRejectedValueOnce(gone())
    .mockRejectedValueOnce(restarting()).mockRejectedValueOnce(gone())
    .mockRejectedValueOnce(new InternalError(409, undefined, 'sandbox.compute_hold_used'));
  await expect(startSandbox({ request } as never, () => 'grant', 'sandbox', '/internal/functions', {},
    new AbortController().signal, 10_000, [0, 0])).rejects.toBe(first);
  expect(request).toHaveBeenCalledTimes(5);
});
