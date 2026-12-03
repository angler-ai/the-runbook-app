// Our Work API client (design §6.3, phase 2). The SDK's WorkPoller and
// EnvironmentWorker don't support Claude on Google Cloud: they authenticate
// with an environment key or the work secret's sessions token, which the
// Google client refuses. This client calls the same Work endpoints through the
// platform's own client, so on Google Cloud every request carries the pod's
// Google token and the workspace path:
//
//   GET  …/environments/{env}/work/poll?block_ms=999&reclaim_older_than_ms=5000  (Anthropic-Worker-ID)
//   POST …/environments/{env}/work/{id}/ack
//   POST …/environments/{env}/work/{id}/heartbeat?expected_last_heartbeat=…&desired_ttl_seconds=60
//   POST …/environments/{env}/work/{id}/stop {force}
//
// It replaces only the SDK poller; the tool loop (SessionToolRunner and our
// sandbox executors) is the same as in phase 1. The work `secret` is dropped:
// memory stores aren't supported on Google Cloud self-hosted environments, and
// session events are posted with the Google identity.
import { APIError, type Anthropic } from '@anthropic-ai/sdk';
import { cloneClient, type MaPlatform } from '../platform.ts';
import type { WorkItem, WorkSource } from './work-source.ts';

export const POLL_BLOCK_MS = 999;
export const RECLAIM_OLDER_THAN_MS = 5000;
export const HEARTBEAT_TTL_SECONDS = 60;
const POLL_DEADLINE_MS = 5000;
const ACK_TIMEOUT_MS = 30_000;

export interface WorkHeartbeat {
  last_heartbeat: string;
  lease_extended: boolean;
  state: string;
  ttl_seconds: number;
}

/**
 * Extends a work item's lease. A 412 `heartbeat_precondition_failed` (another
 * worker holds the item, or our last heartbeat's response was lost) rejects
 * with that APIError: the caller abandons the item without stopping it.
 */
export async function heartbeatWork(client: Anthropic, item: Pick<WorkItem, 'id' | 'environment_id'>, expected: string,
  signal: AbortSignal): Promise<WorkHeartbeat> {
  const heartbeat = await client.beta.environments.work.heartbeat(item.id, {
    environment_id: item.environment_id, expected_last_heartbeat: expected, desired_ttl_seconds: HEARTBEAT_TTL_SECONDS,
  }, { signal, timeout: 5000, maxRetries: 0 });
  if (!heartbeat) throw new Error('empty sandbox work heartbeat');
  return heartbeat;
}

/** The Work endpoints for one environment, through a platform's client. */
export function workClient(client: Anthropic, { environmentId, workerId, pollDeadlineMs = POLL_DEADLINE_MS }: {
  environmentId: string; workerId: string; pollDeadlineMs?: number;
}) {
  const work = client.beta.environments.work;
  return {
    /**
     * One long poll; null when the queue is empty (204), when the poll reaches
     * its deadline, or when `signal` is aborted. As in phase 1, a deadline is
     * an empty queue, not a failure: no backoff and no warning.
     */
    async poll(signal: AbortSignal) {
      const timeout = AbortSignal.timeout(pollDeadlineMs);
      try {
        const item = await work.poll(environmentId, {
          'Anthropic-Worker-ID': workerId, block_ms: POLL_BLOCK_MS, reclaim_older_than_ms: RECLAIM_OLDER_THAN_MS,
        }, { signal: AbortSignal.any([signal, timeout]), timeout: pollDeadlineMs, maxRetries: 0 });
        return item ?? null;
      } catch (error) {
        if (signal.aborted || timeout.aborted) return null;
        throw error;
      }
    },
    async ack(id: string, signal: AbortSignal) {
      await work.ack(id, { environment_id: environmentId }, { signal, timeout: ACK_TIMEOUT_MS, maxRetries: 0 });
    },
    heartbeat: (item: Pick<WorkItem, 'id' | 'environment_id'>, expected: string, signal: AbortSignal) =>
      heartbeatWork(client, item, expected, signal),
    async stop(item: Pick<WorkItem, 'id' | 'environment_id'>, force: boolean) {
      try {
        await work.stop(item.id, { environment_id: item.environment_id, force },
          { timeout: 5000, maxRetries: 1, signal: AbortSignal.timeout(8000) });
      } catch (error) {
        if (error instanceof APIError && error.status === 409) return; // Already stopped.
        // SDK errors can quote the request; keep them out of logs.
        throw new Error('could not stop the sandbox work item');
      }
    },
  };
}

/** The sandbox worker's queue on Claude on Google Cloud: claims session work with the Google identity. */
export function googleWorkSource({ platform, environmentId, workerId, pollDeadlineMs }: {
  platform: MaPlatform; environmentId: string; workerId: string;
  /** Tests only: how long one poll may take (default 5 s). */
  pollDeadlineMs?: number;
}): WorkSource {
  const client = quietClient(platform);
  const queue = workClient(client, { environmentId, workerId, ...(pollDeadlineMs !== undefined && { pollDeadlineMs }) });
  return {
    async next(signal) {
      while (!signal.aborted) {
        let work;
        try {
          work = await queue.poll(signal);
        } catch {
          if (signal.aborted) return null;
          throw new Error('sandbox work poll failed');
        }
        if (!work) return null;
        try {
          await queue.ack(work.id, signal);
        } catch {
          if (signal.aborted) return null;
          // Unacknowledged, the item is reclaimed by the next poll after the reclaim window.
          throw new Error('sandbox work ack failed');
        }
        const item: WorkItem = { id: work.id, environment_id: work.environment_id,
          session_id: work.data.type === 'session' ? work.data.id : '', secret: '' };
        if (item.session_id && item.environment_id === environmentId) return item;
        // Unsupported item types have no session or tool loop.
        await queue.stop(item, true);
      }
      return null;
    },
    stop: (item, force) => queue.stop(item, force),
  };
}

/** The platform's client for worker traffic: SDK logging and tracing off (they can quote requests), no redirects. */
export function quietClient(platform: MaPlatform): Anthropic {
  return cloneClient(platform.client(), { logLevel: 'off', openTelemetry: false, fetchOptions: { redirect: 'error' } });
}
