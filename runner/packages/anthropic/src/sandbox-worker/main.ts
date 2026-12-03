import Anthropic, { APIError } from '@anthropic-ai/sdk';
import { SessionToolRunner } from '@anthropic-ai/sdk/helpers/beta/environments';
import { loadConfig, required } from '@runbook/runner-shared/config';
import { createLogger } from '@runbook/runner-shared/log';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { CLAUDE_API_BASE_URL, adcToken, cloneClient, googleCloudPlatform } from '../platform.ts';
import { platformPolicy, providerMismatch, refuseCustomHeaders, type PlatformPolicy } from '../deployment.ts';
import { anthropicApi } from '../runner-api.ts';
import type { AnthropicApi, InternalRequest, SessionLookup } from '../types.ts';
import type { SandboxExec, SandboxExecRequest } from './exec-contract.ts';
import { drainWork, pollQueue, queueCapacity, type ActiveWork } from './queues.ts';
import { sandboxToolset } from './tools.ts';
import { googleWorkSource, heartbeatWork, quietClient } from './work-client.ts';
import { itemClient, sdkWorkSource, type WorkItem, type WorkSource } from './work-source.ts';

type SessionApi = Pick<AnthropicApi, 'sessionBySession' | 'audit'>;
type ExecAt = (owner: string, sessionId: string, request: SandboxExecRequest, signal: AbortSignal) => Promise<unknown>;

class UnknownSession extends Error {}

function isLive(row: SessionLookup | null): row is SessionLookup {
  return row?.status === 'starting' || row?.status === 'running';
}

export function coordinatorRequest(token: string, fetcher = fetch): ExecAt {
  return async (owner, sessionId, request, signal) => {
    if (!/^(?:[a-z0-9.-]+|\[[a-f0-9:]+\]):[1-9][0-9]{0,4}$/i.test(owner)) {
      throw new Error('invalid sandbox coordinator address');
    }
    const timeout = request.op === 'exec' ? request.body.timeout_s * 1000 + 5000 : 15_000;
    let response: Response;
    try {
      response = await fetcher(`http://${owner}/internal/anthropic/exec/${encodeURIComponent(sessionId)}`, {
        method: 'POST', redirect: 'error',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(request), signal: AbortSignal.any([signal, AbortSignal.timeout(timeout)]),
      });
    } catch {
      throw new Error('sandbox coordinator request failed');
    }
    if (response.status === 204) return undefined;
    if (response.status === 409) throw new Error('sandbox session ended');
    const body: unknown = await response.json().catch(() => null);
    if (response.status === 404 && (body as { error?: { code?: string } } | null)?.error?.code === 'anthropic.unknown_session') {
      throw new UnknownSession('sandbox coordinator no longer owns the session');
    }
    if (!response.ok || body === null) throw new Error('sandbox operation failed');
    return body;
  };
}

interface ServeDependencies {
  api: SessionApi;
  client: Anthropic;
  /**
   * Claude API only: the queue's environment key. Item calls then use the work
   * secret's sessions token (the key as fallback), as the SDK worker does. On
   * Google Cloud there is none: every call carries the client's Google token.
   */
  environmentKey?: string;
  execAt: ExecAt;
  source: Pick<WorkSource, 'stop'>;
  signal?: AbortSignal;
  onLeaseLost?: () => void;
  lookupWindowMs?: number;
}

/** Hold the SDK claim while serving tools. WorkPoller only polls and acks. */
async function holdWork(client: Anthropic, item: WorkItem, api: SessionApi, signal: AbortSignal,
  lost: AbortController, ended: AbortController, ready: () => void, serving: () => boolean) {
  let last = 'NO_HEARTBEAT';
  let expiresAt = performance.now() + 60_000;
  while (!signal.aborted) {
    const sentAt = performance.now();
    let delay = 1000;
    try {
      const heartbeat = await heartbeatWork(client, item, last, signal);
      if (!heartbeat.lease_extended || heartbeat.state === 'stopping' || heartbeat.state === 'stopped') {
        ended.abort();
        return;
      }
      expiresAt = sentAt + heartbeat.ttl_seconds * 1000;
      delay = Math.min(30_000, heartbeat.ttl_seconds * 500);
      const first = last === 'NO_HEARTBEAT';
      last = heartbeat.last_heartbeat;
      if (first) {
        ready();
      } else if (serving() && !isLive(await api.sessionBySession(item.session_id, signal))) {
        ended.abort();
        return;
      }
    } catch (error) {
      // A precondition error can also mean a heartbeat response was lost.
      // Either way, continuing to execute or stopping the item is unsafe.
      const status = error instanceof APIError ? error.status : undefined;
      if (status !== undefined && status >= 400 && status < 500 && ![408, 429].includes(status)) {
        lost.abort();
        return;
      }
    }
    const remaining = expiresAt - performance.now();
    if (remaining <= 0 && !signal.aborted) {
      lost.abort();
      return;
    }
    await sleep(Math.max(0, Math.min(delay, remaining)), undefined, { signal }).catch(() => {});
  }
}

/** A session can enter the queue before its coordinator has saved the row. */
async function findSession(api: SessionApi, sessionId: string, signal: AbortSignal, windowMs = 30_000) {
  const deadline = AbortSignal.timeout(windowMs);
  const lookupSignal = AbortSignal.any([signal, deadline]);
  let delay = 500;
  while (!lookupSignal.aborted) {
    try {
      const row = await api.sessionBySession(sessionId, lookupSignal);
      if (row) return row;
    } catch {
      // Retry transient lookup failures within the same window.
    }
    await sleep(delay, undefined, { signal: lookupSignal }).catch(() => {});
    delay = Math.min(5000, delay * 2);
  }
  if (signal.aborted) return null;
  // An entry may have arrived during the last backoff. Require a definitive
  // final lookup before force-stopping, with a short bound on its response.
  return api.sessionBySession(sessionId, AbortSignal.any([signal, AbortSignal.timeout(1000)]));
}

export async function serveWork(item: WorkItem, deps: ServeDependencies): Promise<void> {
  const { api, source, execAt } = deps;
  const client = deps.environmentKey === undefined ? deps.client : itemClient(deps.client, item, deps.environmentKey, true);
  const log = createLogger('anthropic-sandbox');
  const lost = new AbortController();
  const ended = new AbortController();
  const signal = AbortSignal.any([lost.signal, ended.signal, ...(deps.signal ? [deps.signal] : [])]);
  if (deps.onLeaseLost) lost.signal.addEventListener('abort', deps.onLeaseLost, { once: true });
  let notifyReady!: () => void;
  const ready = new Promise<void>((resolve) => { notifyReady = resolve; });
  let serving = false;
  let foreign = false;
  const heartbeat = holdWork(client, item, api, signal, lost, ended, notifyReady, () => serving).finally(notifyReady);

  try {
    await ready;
    let row: SessionLookup | null;
    try {
      row = await findSession(api, item.session_id, signal, deps.lookupWindowMs);
    } catch {
      if (!signal.aborted) log.warn('sandbox session lookup failed');
      return;
    }
    if (signal.aborted) return;
    if (!row) {
      foreign = true;
      return;
    }
    if (!isLive(row)) return;
    serving = true;

    let owner = row.owner;
    const exec: SandboxExec = async (sessionId, request, toolSignal) => {
      const execution = toolSignal ? AbortSignal.any([signal, toolSignal]) : signal;
      if (execution.aborted || sessionId !== item.session_id) throw new Error('sandbox session unavailable');
      try {
        return await execAt(owner, sessionId, request, execution);
      } catch (error) {
        if (!(error instanceof UnknownSession)) throw error;
        const updated = await api.sessionBySession(sessionId, execution).catch(() => null);
        if (!isLive(updated)) throw new Error('sandbox session unavailable');
        execution.throwIfAborted();
        owner = updated.owner;
        return execAt(owner, sessionId, request, execution);
      }
    };
    // The SDK normally drains pending tool results on abort. Tie its requests
    // to the lease so a worker that lost ownership cannot post a result.
    const sessionClient = cloneClient(client, { middleware: [...client.middleware, (request, next) =>
      next({ ...request, signal: AbortSignal.any(request.signal ? [request.signal, lost.signal] : [lost.signal]) }),
    ] });
    const runner = new SessionToolRunner(item.session_id, {
      client: sessionClient, tools: sandboxToolset(exec), signal, maxIdleMs: 0,
    });
    for await (const _call of runner) { /* The SDK dispatches calls and posts results. */ }
  } catch {
    // SDK errors can quote the remote request or response. Keep them out of
    // logs, just as the per-client SDK logger and tracing are disabled.
    log.warn('session tool runner failed');
  } finally {
    ended.abort();
    await heartbeat;
    if (lost.signal.aborted) {
      log.warn('sandbox work lease lost');
    } else if (foreign) {
      try {
        await source.stop(item, true);
      } finally {
        await api.audit({ action: 'anthropic.foreign_work', resource_type: 'session', resource_id: item.session_id,
          detail: { environment_id: item.environment_id, work_id: item.id } });
      }
    } else {
      await source.stop(item, false);
    }
  }
}

/** A discovered queue. Google Cloud queues name their project and workspace and need no environment key. */
interface Queue {
  environment_id: string;
  ma_environment_id: string;
  provider_id: string;
  provider_type?: 'anthropic-api' | 'anthropic-google-cloud';
  project_id?: string;
  workspace_id?: string;
}

/**
 * The discovered queues this deployment serves. A queue of the other platform
 * (or of a Google Cloud project our identity isn't for) is skipped, with one
 * warning per queue rather than a failing connection retried forever.
 */
export function servedQueues<T extends Queue>(queues: T[], policy: PlatformPolicy, warned: Set<string>): T[] {
  const log = createLogger('anthropic-sandbox');
  return queues.filter((queue) => {
    const problem = providerMismatch(policy, { type: queue.provider_type ?? 'anthropic-api', project_id: queue.project_id });
    if (!problem) return true;
    if (!warned.has(queue.ma_environment_id)) {
      warned.add(queue.ma_environment_id);
      // The logger keeps only allow-listed fields: the queue and provider go in the reason.
      log.warn('sandbox queue skipped', { code: 'anthropic.platform_mismatch',
        reason: `${problem} (queue ${queue.ma_environment_id}, provider ${queue.provider_id})` });
    }
    return false;
  });
}

export async function main(): Promise<void> {
  refuseCustomHeaders('anthropic-sandbox');
  const config = loadConfig('anthropic-sandbox');
  const policy = platformPolicy();
  const mismatched = new Set<string>();
  const log = createLogger('anthropic-sandbox');
  const controller = new AbortController();
  const { signal } = controller;
  const shutdown = () => controller.abort();
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);

  const request: InternalRequest = async <T>(role: Parameters<InternalRequest>[0], path: string,
    options: Parameters<InternalRequest>[2] = {}): Promise<T> => {
    const { method = 'POST', body, ignoreMissing } = options;
    const response = await fetch(config.urls[role] + path, {
      method, redirect: 'error',
      headers: { authorization: `Bearer ${config.outboundTokens[role]}`,
        ...(body !== undefined && { 'content-type': 'application/json' }) },
      ...(body !== undefined && { body: JSON.stringify(body) }),
      signal: AbortSignal.any([options.signal ?? signal, AbortSignal.timeout(8000)]),
    });
    if (response.status === 204 || (ignoreMissing && response.status === 404)) return undefined as T;
    if (!response.ok) throw new Error('sandbox worker peer request failed');
    return await response.json() as T;
  };
  const api = anthropicApi(request);
  const execAt = coordinatorRequest(required(config.outboundTokens.anthropic, 'RUNNER_TOKEN_ANTHROPIC_SANDBOX_ANTHROPIC'));
  const workerId = randomUUID();
  const queues = new Map<string, { controller: AbortController; done: Promise<void> }>();

  const capacity = queueCapacity(config.anthropicSandboxConcurrency ?? 8);
  const active: ActiveWork = new Set();

  function startQueue(queue: Queue, queueSignal: AbortSignal) {
    return pollQueue({ signal: queueSignal, capacity, active, async connect() {
      if (queue.provider_type === 'anthropic-google-cloud') {
        // The pod's Google identity (Workload Identity): no vault release, no environment key.
        const platform = googleCloudPlatform({ project: queue.project_id ?? '', workspaceId: queue.workspace_id ?? '',
          tokenProvider: adcToken });
        const client = quietClient(platform);
        const source = googleWorkSource({ platform, environmentId: queue.ma_environment_id, workerId });
        return { source, serve: (item, stop, onLeaseLost) => serveWork(item, {
          api, client, execAt, source: { stop: (_item, force) => stop(force) }, signal, onLeaseLost,
        }) };
      }
      const { environment_key: key } = await request<{ environment_key: string }>('vault', '/internal/anthropic/environment-key',
        { body: { environment_id: queue.environment_id, ma_environment_id: queue.ma_environment_id }, signal: queueSignal });
      if (typeof key !== 'string' || !key) throw new Error('vault did not return an environment key');
      const client = new Anthropic({ baseURL: CLAUDE_API_BASE_URL, authToken: key, logLevel: 'off',
        openTelemetry: false, fetchOptions: { redirect: 'error' } });
      const source = sdkWorkSource({ client, environmentId: queue.ma_environment_id, environmentKey: key, workerId });
      return { source, serve: (item, stop, onLeaseLost) => serveWork(item, {
        api, client, environmentKey: key, execAt, source: { stop: (_item, force) => stop(force) },
        signal, onLeaseLost,
      }) };
    } });
  }

  try {
    while (!signal.aborted) {
      try {
        const { environments: discovered } = await request<{ environments: Queue[] }>('api',
          '/internal/anthropic/environments/self-hosted', { method: 'GET' });
        const environments = servedQueues(discovered, policy, mismatched);
        const current = new Set(environments.map((queue) => queue.ma_environment_id));
        for (const [id, queue] of queues) {
          if (!current.has(id)) queue.controller.abort();
        }
        for (const queue of environments) {
          const id = queue.ma_environment_id;
          if (queues.has(id)) continue;
          const controller = new AbortController();
          const done = startQueue(queue, AbortSignal.any([signal, controller.signal])).finally(() => queues.delete(id));
          queues.set(id, { controller, done });
        }
      } catch {
        if (!signal.aborted) log.warn('sandbox queue discovery failed');
      }
      if (!signal.aborted) await sleep(15_000, undefined, { signal }).catch(() => {});
    }
  } finally {
    controller.abort();
    const queuesDone = Promise.allSettled([...queues.values()].map(({ done }) => done));
    if (!await drainWork(active, 25_000, 8000, queuesDone)) {
      log.warn('sandbox worker shutdown deadline reached');
      process.exit(0);
    }
    process.off('SIGINT', shutdown);
    process.off('SIGTERM', shutdown);
  }
}
