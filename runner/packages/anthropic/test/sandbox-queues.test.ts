import Anthropic from '@anthropic-ai/sdk';
import { captureLogs } from '@runbook/runner-shared/log';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { expect, it } from 'vitest';
import { drainWork, pollQueue, queueCapacity, type ActiveWork } from '../src/sandbox-worker/queues.ts';
import { sdkWorkSource, type WorkItem } from '../src/sandbox-worker/work-source.ts';

const item = (id: string): WorkItem => ({ id, session_id: id, environment_id: 'queue', secret: '' });

it('serves two items concurrently on one queue and reserves capacity before polling', async () => {
  const controller = new AbortController();
  const items = [item('one'), item('two'), item('three')];
  const started: string[] = [];
  const active: ActiveWork = new Set();
  const queue = pollQueue({
    signal: controller.signal, capacity: queueCapacity(2), active,
    connect: async () => ({
      source: { next: async () => items.shift() ?? null, stop: async () => {} },
      serve: async (work) => {
        started.push(work.id);
        await new Promise<void>((resolve) => controller.signal.addEventListener('abort', () => resolve(), { once: true }));
      },
    }),
  });
  try {
    await expect.poll(() => started).toEqual(['one', 'two']);
    expect(items.map(({ id }) => id)).toEqual(['three']);
  } finally {
    controller.abort();
    await queue;
    await drainWork(active);
  }
});

it('non-force stops outstanding work and bounds shutdown when SDK promises do not settle', async () => {
  const controller = new AbortController();
  const stopped: boolean[] = [];
  const never = new Promise<void>(() => {});
  const active: ActiveWork = new Set();
  const queue = pollQueue({
    signal: controller.signal, capacity: queueCapacity(1), active,
    connect: async () => ({
      source: {
        next: async () => item('stuck'),
        stop: async (_work, force) => { stopped.push(force); await never; },
      },
      serve: () => never,
    }),
  });
  await expect.poll(() => active.size).toBe(1);
  controller.abort();
  await queue;
  const began = performance.now();
  expect(await drainWork(active, 50, 25)).toBe(false);
  expect(stopped).toEqual([false]);
  expect(performance.now() - began).toBeLessThan(250);
});

it('caches the connection of a refused queue and backs off to five minutes', async () => {
  const abort = new AbortController();
  const waits: number[] = [];
  let connects = 0;
  await pollQueue({
    signal: abort.signal, active: new Set(), capacity: queueCapacity(1),
    connect: async () => {
      connects++;
      return { source: { next: async () => { throw new Error('refused'); }, stop: async () => {} }, serve: async () => {} };
    },
    pause: async (ms) => { waits.push(ms); if (waits.length === 8) abort.abort(); },
  });
  expect(connects).toBe(1);
  expect(waits).toEqual([5000, 10_000, 20_000, 40_000, 80_000, 160_000, 300_000, 300_000]);
});

it('escalates an in-flight graceful stop and retries a failed forced stop', async () => {
  const controller = new AbortController();
  const calls: boolean[] = [];
  let releaseStop!: () => void;
  const gracefulPending = new Promise<void>((resolve) => { releaseStop = resolve; });
  let ready!: (stop: (force: boolean) => Promise<void>) => void;
  const readyToStop = new Promise<(force: boolean) => Promise<void>>((resolve) => { ready = resolve; });
  let finish!: () => void;
  const served = new Promise<void>((resolve) => { finish = resolve; });
  const active: ActiveWork = new Set();
  const queue = pollQueue({
    signal: controller.signal, capacity: queueCapacity(1), active,
    connect: async () => ({
      source: {
        next: async () => item('stop'),
        async stop(_item, force) {
          calls.push(force);
          if (!force) await gracefulPending;
          else if (calls.length === 2) throw new Error('stop refused');
        },
      },
      serve: async (_item, stop) => { ready(stop); await served; },
    }),
  });
  try {
    const stop = await readyToStop;
    const graceful = stop(false);
    const forced = stop(true);
    releaseStop();
    await graceful;
    await expect(forced).rejects.toThrow('stop refused');
    await stop(false);
    expect(calls).toEqual([false, true, true]);
  } finally {
    controller.abort();
    finish();
    await queue;
    await drainWork(active);
  }
});

function workSource(fetcher: typeof fetch) {
  const environmentKey = randomUUID();
  const client = new Anthropic({ baseURL: 'https://api.example.test', authToken: environmentKey, fetch: fetcher,
    maxRetries: 0, logLevel: 'off' });
  return sdkWorkSource({ client, environmentKey, environmentId: 'queue', workerId: 'worker' });
}

it('treats both an empty poll and a poll exceeding five seconds as idle without warnings', async () => {
  const logs = captureLogs();
  try {
    const pauses: number[] = [];
    let polls = 0;
    const source = workSource(async (input, init) => {
      expect(new URL(String(input)).searchParams.get('block_ms')).toBe('999');
      if (++polls === 2) await sleep(5200, undefined, { signal: init?.signal ?? undefined });
      return new Response(null, { status: 204 });
    });
    const controller = new AbortController();
    await pollQueue({
      signal: controller.signal, capacity: queueCapacity(1), active: new Set(),
      connect: async () => ({ source, serve: async () => { throw new Error('empty queue has no work'); } }),
      pause: async (ms) => { pauses.push(ms); if (pauses.length === 2) controller.abort(); },
    });
    expect(pauses).toEqual([250, 250]);
    expect(logs.text()).toBe('');
  } finally {
    logs.restore();
  }
});

it('serves work whose ack response arrives after the poll-only deadline', async () => {
  const controller = new AbortController();
  const active: ActiveWork = new Set();
  const served: string[] = [];
  const work = { id: 'work', environment_id: 'queue', data: { type: 'session', id: 'session' } };
  const source = workSource(async (input, init) => {
    const signal = init?.signal ?? undefined;
    if (new URL(String(input)).pathname.endsWith('/poll')) {
      await sleep(4500, undefined, { signal });
    } else {
      await sleep(800, undefined, { signal });
    }
    return Response.json(work);
  });
  await pollQueue({
    signal: controller.signal, capacity: queueCapacity(1), active,
    connect: async () => ({ source, async serve(work) { served.push(work.session_id); controller.abort(); } }),
    pause: async () => { controller.abort(); },
  });
  await drainWork(active);
  expect(served).toEqual(['session']);
});

it('backs off for real HTTP poll failures without changing the backoff during an empty poll', async () => {
  let polls = 0;
  const source = workSource(async () => ++polls === 2 ? new Response(null, { status: 204 })
    : Response.json({ error: { type: 'api_error', message: 'fixture refusal' } }, { status: 503 }));
  const controller = new AbortController();
  const pauses: number[] = [];
  await pollQueue({
    signal: controller.signal, capacity: queueCapacity(1), active: new Set(),
    connect: async () => ({ source, serve: async () => {} }),
    pause: async (ms) => { pauses.push(ms); if (pauses.length === 3) controller.abort(); },
  });
  expect(pauses).toEqual([5000, 250, 10_000]);
});
