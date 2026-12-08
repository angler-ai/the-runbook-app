import { FUNCTION_PROTOCOL, record, validEnvironmentPin, type FunctionRunnerCapability } from '@runbook/runner-shared/contracts/function';
import type pg from 'pg';
import { functionBindingsForProject } from './resources/gateway.ts';
import type { RunnerEntry } from '@runbook/runner-shared/config';
import { DECISION_CONTRACT, DECISION_CONTRACT_HEADER } from '@runbook/runner-shared/contracts/core';
import { RUNNER_VERSION } from '@runbook/runner-shared/version';

/** A state a runner reported for itself (the Anthropic coordinator posts its own). */
export interface RunnerState {
  decision_contract?: number;
  status: string;
  running: number;
  capacity: number;
}

/** A reported state counts for this long; after that the runner is offline. */
export const RUNNER_STATE_TTL_MS = 90_000;

/** The latest state each self-reporting runner posted to this runner-api. */
export class RunnerStates {
  private readonly states = new Map<string, RunnerState & { at: number }>();

  report(runnerId: string, state: RunnerState, now = Date.now()): void {
    this.states.set(runnerId, { ...state, at: now });
  }

  /** The runner's state if it reported within the TTL. */
  get(runnerId: string, now = Date.now()): RunnerState | undefined {
    const state = this.states.get(runnerId);
    if (!state || now - state.at > RUNNER_STATE_TTL_MS) return undefined;
    const { at: _at, ...report } = state;
    return report;
  }
}

interface HeartbeatOptions {
  coreUrl: string;
  installId: string;
  token: string;
  runners: readonly RunnerEntry[];
  states: RunnerStates;
  pool: pg.Pool;
  functionDirectory?: { pool: pg.Pool; orgId: string };
  gatewayUrl?: string;
  vaultUrl?: string;
  fetch?: typeof fetch;
  now?: () => number;
}

async function runnerFunctionBindings(
  { pool, orgId }: NonNullable<HeartbeatOptions['functionDirectory']>, runnerId: string, bodyAuth: boolean,
): Promise<NonNullable<FunctionRunnerCapability['bindings']>> {
  const { rows: [group] } = await pool.query<{ group_id: string; projects: string[] }>(
    `SELECT g.group_id, g.projects FROM groups g JOIN runners r ON r.group_id=g.group_id
     WHERE r.runner_id=$1 AND g.kind='native'`, [runnerId]);
  const bindings: NonNullable<FunctionRunnerCapability['bindings']> = Object.create(null);
  if (!group) return bindings;
  for (let offset = 0; offset < group.projects.length && Object.keys(bindings).length < 100; offset += 8) {
    const batch = await Promise.allSettled(group.projects.slice(offset, offset + 8).map(async (project) =>
      [project, await functionBindingsForProject(pool, orgId, group.group_id, project, bodyAuth)] as const));
    for (const result of batch) {
      if (result.status !== 'fulfilled') continue;
      const [project, entries] = result.value;
      const count = Object.keys(entries).length;
      if (count > 0 && count <= 100 && Object.keys(bindings).length < 100) bindings[project] = entries;
    }
  }
  return bindings;
}

/**
 * The runners runner-api heartbeats: a native runner it can probe at its
 * worker URL, and the Anthropic runner, which reports its own state.
 */
export function heartbeatRunners(runners: readonly RunnerEntry[]): RunnerEntry[] {
  return runners.filter((runner) => runner.kind === 'anthropic' || runner.worker_url !== undefined);
}

export async function sendInstallationHeartbeat(options: HeartbeatOptions): Promise<void> {
  const fetcher = options.fetch ?? fetch;
  const now = options.now?.() ?? Date.now();
  const runners = heartbeatRunners(options.runners);
  if (!runners.length) return;
  const query = {
    text: `SELECT runner_id, count(*)::int AS running FROM slots
           WHERE runner_id = ANY($1::text[]) AND released_at IS NULL GROUP BY runner_id`,
    values: [runners.map(({ id }) => id)], query_timeout: 5000,
  };
  const { rows } = await options.pool.query<{ runner_id: string; running: number }>(query);
  const leases = new Map(rows.map(({ runner_id, running }) => [runner_id, running]));
  const entries = await Promise.all(runners.map(async (runner) => {
    const running = leases.get(runner.id) ?? 0;
    // Every runner in this install runs this release: the core replaces the version it recorded at join.
    const version = RUNNER_VERSION;
    if (runner.kind === 'anthropic') {
      const state = options.states.get(runner.id, now);
      return state ? { id: runner.id, ...state, version }
        : { id: runner.id, status: 'offline', capacity: runner.capacity, running, version };
    }
    // A response from the worker's private HTTP server establishes that it
    // is listening without invoking the privileged wake route.
    const workerHealth = await fetcher(runner.worker_url!, { signal: AbortSignal.timeout(5000), redirect: 'error' })
      .then(async (response) => { await response.body?.cancel(); return response.headers; }, () => undefined);
    const ready = Boolean(workerHealth);
    const supportsDecisions = ready && options.gatewayUrl && options.vaultUrl &&
      (await Promise.all([runner.worker_url!, options.gatewayUrl, options.vaultUrl].map(async (url) => {
        try {
          const response = await fetcher(`${url}/health/decision`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
          await response.body?.cancel();
          return response.status === 204 && response.headers.get(DECISION_CONTRACT_HEADER) === String(DECISION_CONTRACT);
        } catch {
          return false;
        }
      }))).every(Boolean);
    const functions = workerHealth?.get('runbook-function-protocol') === String(FUNCTION_PROTOCOL) && await fetcher(`${runner.worker_url!}/health/function`, {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    }).then(async (response) => {
      if (!response.ok) { await response.body?.cancel(); return undefined; }
      const payload: unknown = await response.json();
      if (!record(payload) || payload.protocol_version !== FUNCTION_PROTOCOL || !Array.isArray(payload.environments) ||
          !payload.environments.every(validEnvironmentPin) || !Array.isArray(payload.catalog)) return undefined;
      return payload as unknown as FunctionRunnerCapability;
    }).catch(() => undefined);
    const bodyAuth = Boolean(functions && functions.json_body_auth === true);
    if (functions) {
      delete functions.bindings;
      // Only the worker-to-vault capability probe is trusted for selecting
      // binding projections. Core receives the bindings, not this local flag.
      delete functions.json_body_auth;
    }
    if (functions && functions.environments.length && options.functionDirectory) {
      functions.bindings = await runnerFunctionBindings(options.functionDirectory, runner.id, bodyAuth).catch(() => ({}));
      // Keep the complete advertisement inside the core's capability limit.
      if (Buffer.byteLength(JSON.stringify(functions)) > 256 * 1024) delete functions.bindings;
    }
    return { id: runner.id, status: ready ? 'ready' : 'offline', capacity: runner.capacity, running, version,
      ...(functions && { functions }),
      ...(supportsDecisions && { decision_contract: DECISION_CONTRACT }) };
  }));
  const response = await fetcher(`${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}/heartbeat`, {
    method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ version: RUNNER_VERSION, runners: entries }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('core refused runner heartbeat');
}

export function startInstallationHeartbeat(options: HeartbeatOptions, onError: () => void): () => void {
  let stopped = false;
  let timer: NodeJS.Timeout | undefined;
  const heartbeat = () => {
    void sendInstallationHeartbeat(options).catch(onError).finally(() => {
      if (!stopped) timer = setTimeout(heartbeat, 30_000).unref();
    });
  };
  heartbeat();
  return () => { stopped = true; clearTimeout(timer); };
}
