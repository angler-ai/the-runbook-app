import { setTimeout as sleep } from 'node:timers/promises';
import { createLogger } from '@runbook/runner-shared/log';
import type { WorkItem, WorkSource } from './work-source.ts';

type Release = () => void;
type Acquire = (signal: AbortSignal) => Promise<Release | undefined>;

/** Reserve a replica slot before polling, so we never claim work we cannot serve. */
export function queueCapacity(limit: number): Acquire {
  let available = limit;
  const waiting = new Set<() => void>();
  const release = () => {
    available++;
    waiting.values().next().value?.();
  };
  return async (signal) => {
    if (signal.aborted) return;
    if (available > 0) {
      available--;
      return release;
    }
    return new Promise<Release | undefined>((resolve) => {
      const finish = (slot?: Release) => {
        waiting.delete(take);
        signal.removeEventListener('abort', cancel);
        resolve(slot);
      };
      const take = () => { available--; finish(release); };
      const cancel = () => finish();
      waiting.add(take);
      signal.addEventListener('abort', cancel, { once: true });
    });
  };
}

type Stop = (force: boolean) => Promise<void>;
export type ActiveWork = Set<{ done: Promise<void>; stop: () => Promise<void> }>;
interface Connection {
  source: WorkSource;
  serve(item: WorkItem, stop: Stop, onLeaseLost: () => void): Promise<void>;
}

export async function pollQueue({ signal, capacity, active, connect, pause = wait }: {
  signal: AbortSignal;
  capacity: Acquire;
  active: ActiveWork;
  connect: () => Promise<Connection>;
  pause?: (ms: number, signal: AbortSignal) => Promise<void>;
}): Promise<void> {
  const log = createLogger('anthropic-sandbox');
  let connection: Connection | undefined;
  let backoff = 5000;
  let connectedAt = 0;
  while (!signal.aborted) {
    let release: Release | undefined;
    try {
      // A refusal from the queue does not justify another vault key release.
      if (!connection) {
        connection = await connect();
        connectedAt = performance.now();
      }
      const { source, serve } = connection;
      release = await capacity(signal);
      if (!release) return;
      const item = await source.next(signal);
      if (item) {
        backoff = 5000;
        const free = release;
        let stopping: { force: boolean; done: Promise<void> } | undefined;
        let stopped: boolean | undefined;
        let forceRequested = false;
        let leaseLost = false;
        const stop: Stop = async (force) => {
          force ||= forceRequested;
          forceRequested = force;
          if (leaseLost || stopped === true || (stopped === false && !force)) return;
          if (stopping) {
            if (!force || stopping.force) return stopping.done;
            await stopping.done.catch(() => {});
            return stop(true);
          }
          const done = Promise.resolve().then(() => source.stop(item, force)).then(() => {
            stopped = force;
          }).finally(() => { stopping = undefined; });
          stopping = { force, done };
          return done;
        };
        const done = Promise.resolve().then(() => serve(item, stop, () => { leaseLost = true; })).catch(async () => {
          log.warn('sandbox work item failed');
          await stop(false).catch(() => {});
        }).finally(() => {
          active.delete(work);
          free();
        });
        const work = { done, stop: () => stop(false) };
        active.add(work);
        release = undefined;
        continue;
      }
    } catch {
      if (!signal.aborted) log.warn('sandbox queue poll failed');
      release?.();
      release = undefined;
      await pause(backoff, signal);
      backoff = Math.min(300_000, backoff * 2);
      // Keep using the cached key through brief failures, but recover if a
      // long-running queue starts refusing a retired key after rotation.
      if (performance.now() - connectedAt >= 15 * 60_000) connection = undefined;
      continue;
    } finally {
      release?.();
    }
    if (!signal.aborted) await pause(250, signal);
  }
}

const wait = (ms: number, signal: AbortSignal) => sleep(ms, undefined, { signal }).catch(() => {});

async function settlesWithin(done: Promise<unknown>, ms: number): Promise<boolean> {
  const controller = new AbortController();
  try {
    return await Promise.race([done.then(() => true), sleep(ms, false, { signal: controller.signal })]);
  } finally {
    controller.abort();
  }
}

/** Leave time for non-forced stop requests inside the overall shutdown deadline. */
export async function drainWork(active: ActiveWork, deadlineMs = 25_000, stopWindowMs = 8000, polls?: Promise<unknown>): Promise<boolean> {
  const deadline = performance.now() + deadlineMs;
  const done = (polls ?? Promise.resolve()).then(() => Promise.allSettled(Array.from(active, (work) => work.done)));
  if (await settlesWithin(done, Math.max(0, deadlineMs - stopWindowMs))) return true;
  const stops = Promise.allSettled(Array.from(active, (work) => Promise.resolve().then(work.stop)));
  return settlesWithin(Promise.all([done, stops]), Math.max(0, deadline - performance.now()));
}
