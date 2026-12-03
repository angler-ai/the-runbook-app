import { APIError, type Anthropic } from '@anthropic-ai/sdk';
import { createLogger } from '@runbook/runner-shared/log';
import { WorkPoller } from '@anthropic-ai/sdk/helpers/beta/environments';

export type WorkItem = { id: string; environment_id: string; session_id: string; secret: string };

export interface WorkSource {
  next(signal: AbortSignal): Promise<WorkItem | null>;
  stop(item: WorkItem, force: boolean): Promise<void>;
}

export function itemClient(client: Anthropic, item: WorkItem, environmentKey: string, warnMissingToken = false): Anthropic {
  let token: unknown;
  try {
    // SDK 1.16 encodes the session bearer in the work response's base64url
    // JSON. Only the configured API origin is trusted, including for item calls.
    const payload = JSON.parse(Buffer.from(item.secret, 'base64url').toString('utf8')) as { sessions_token?: unknown } | null;
    token = payload?.sessions_token;
  } catch {
    // Older work payloads fall back to the environment key as in the SDK.
  }
  const sessionsToken = typeof token === 'string' && token ? token : undefined;
  if (warnMissingToken && item.secret && !sessionsToken) {
    createLogger('anthropic-sandbox').warn('work secret did not contain a sessions token');
  }
  return client.withOptions({ authToken: sessionsToken ?? environmentKey,
    logLevel: 'off', openTelemetry: false });
}

export function sdkWorkSource({ client, environmentId, environmentKey, workerId }: {
  client: Anthropic; environmentId: string; environmentKey: string; workerId: string;
}): WorkSource {
  const quiet = client.withOptions({ authToken: environmentKey, logLevel: 'off', openTelemetry: false });

  async function stop(item: WorkItem, force: boolean) {
    const work = { environment_id: item.environment_id, force };
    const options = { timeout: 5000, maxRetries: 1, signal: AbortSignal.timeout(8000) };
    try {
      await itemClient(quiet, item, environmentKey).beta.environments.work.stop(item.id, work, options);
    } catch (error) {
      if (error instanceof APIError && error.status === 409) return;
      if (!force && error instanceof APIError && error.status === 401) {
        // A terminated session may already have invalidated its token. A
        // non-forced stop cannot take work away from a new lease holder.
        try {
          await quiet.beta.environments.work.stop(item.id, work, options);
          return;
        } catch (fallback) {
          if (fallback instanceof APIError && fallback.status === 409) return;
        }
      }
      throw new Error('could not stop the sandbox work item');
    }
  }

  return {
    async next(signal) {
      if (signal.aborted) return null;
      // SDK drain ends on a 204. Bound only the GET /poll: an ack already in
      // flight owns the item when it succeeds, even after the poll deadline.
      const timeout = AbortSignal.timeout(5000);
      let pollFailed = false;
      const polling = quiet.withOptions({ middleware: [...quiet.middleware, async (request, next) => {
        if (!new URL(request.url).pathname.endsWith('/work/poll')) return next(request);
        if (!timeout.aborted && !signal.aborted) {
          try {
            const requestSignal = request.signal ?? signal;
            const response = await next({ ...request, signal: AbortSignal.any([requestSignal, timeout]) });
            if (response.ok) return response;
            pollFailed = true;
            await response.body?.cancel();
          } catch {
            if (!timeout.aborted && !signal.aborted) pollFailed = true;
          }
        }
        // Exit drain mode so the queue supervisor can own failure backoff.
        return new Response(null, { status: 204 });
      }] });
      const poller = new WorkPoller({ client: polling, environmentId, environmentKey, workerId,
        signal, blockMs: 999, drain: true, autoStop: false });
      for await (const work of poller) {
        const item = { id: work.id, environment_id: work.environment_id,
          session_id: work.data.type === 'session' ? work.data.id : '', secret: work.secret ?? '' };
        if (item.session_id) return item;
        // Unsupported item types have no session or tool loop.
        await stop(item, true);
      }
      if (pollFailed && !signal.aborted) throw new Error('sandbox work poll failed');
      return null;
    },
    stop,
  };
}
