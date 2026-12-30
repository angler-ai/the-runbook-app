import { FUNCTION_PROTOCOL, record, validEnvironmentPin, type FunctionRunnerCapability } from '@runbook/runner-shared/contracts/function';
import type pg from 'pg';
import { functionCatalog } from './resources/function-environments.ts';
import type { components } from '@runbook/runner-shared/core-client';
import { FunctionBindingLimit, functionBindingsForProject } from './resources/gateway.ts';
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

/** Worker observations and self-reports local to this runner-api. */
export class RunnerStates {
  bindingComparison = false;
  readonly jsonBodyAuth = new Map<string, boolean>();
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
  onLimit?: (runner: string, code: components['schemas']['FunctionProbeError']) => void;
  onDegraded?: (runner: string) => void;
}

async function runnerFunctionBindings(
  { pool, orgId }: NonNullable<HeartbeatOptions['functionDirectory']>, runnerId: string, bodyAuth: boolean, comparisonKey?: string,
): Promise<NonNullable<FunctionRunnerCapability['bindings']>> {
  const { rows: [group] } = await pool.query<{ group_id: string; projects: string[] }>(
    `SELECT g.group_id, g.projects FROM groups g JOIN runners r ON r.group_id=g.group_id
     WHERE r.runner_id=$1 AND g.kind='native'`, [runnerId]);
  const bindings: NonNullable<FunctionRunnerCapability['bindings']> = Object.create(null);
  if (!group) throw new Error('runner directory unavailable');
  for (let offset = 0; offset < group.projects.length; offset += 8) {
    const batch = await Promise.all(group.projects.slice(offset, offset + 8).map(async (project) =>
      [project, await functionBindingsForProject(pool, orgId, group.group_id, project, bodyAuth, true,comparisonKey)] as const));
    for (const [project, entries] of batch) {
      const count = Object.keys(entries).length;
      if (!count) continue;
      if (count > 100) throw new FunctionBindingLimit('bindings_100');
      if (Object.keys(bindings).length >= 100) throw new FunctionBindingLimit('projects_100');
      bindings[project] = entries;
    }
  }
  return bindings;
}

async function functionObservation(options: HeartbeatOptions, id: string, probe: FunctionRunnerCapability | undefined, invocationsDisabled = false) {
  const limits: Partial<components['schemas']['FunctionRestrictions']> = {};
  if (invocationsDisabled) limits.withdraw_invocations = true;
  const directory = options.functionDirectory;
  if (probe) {
    if (invocationsDisabled) delete probe.invocation_protocol_version;
    limits.environments = probe.environments;
    limits.withdraw_invocations = probe.invocation_protocol_version !== 1;
  } else if (directory) {
    // The local registry is independent of sandbox, gateway and vault health.
    // A failed registry read conveys no information about removals.
    const catalog = await functionCatalog(directory.pool, directory.orgId).catch(() => undefined);
    if (catalog) limits.environments = catalog.slice(0, 128).filter((item) => item.status !== 'retired').map((item) => item.pin);
  }
  try {
    // Including body-auth credentials can make a previously unique name
    // ambiguous. Until this worker has been probed, omit the binding filter.
    if (probe) options.states.jsonBodyAuth.set(id, probe.json_body_auth === true);
    const bodyAuth = options.states.jsonBodyAuth.get(id);
    const bindings = directory && bodyAuth !== undefined && (!probe || probe.environments.length)
      ? await runnerFunctionBindings(directory, id, bodyAuth, options.states.bindingComparison ? options.token : undefined) : undefined;
    if (probe) {
      delete probe.json_body_auth;
      delete probe.bindings;
      if (bindings) probe.bindings = bindings;
      if (bindings && Buffer.byteLength(JSON.stringify(probe)) > 256*1024)
        for(const entries of Object.values(bindings))for(const binding of Object.values(entries))
          delete (binding.rules as Record<string,unknown>)._comparison;
      if (Buffer.byteLength(JSON.stringify(probe)) > 256 * 1024) throw new FunctionBindingLimit('capability_256_kib');
      return { functions: probe };
    }
    if (bindings) limits.bindings = Object.fromEntries(Object.entries(bindings).map(([project, entries]) =>
      [project, Object.fromEntries(Object.entries(entries).map(([name, binding]) => [name, binding.pin]))]));
    if (Buffer.byteLength(JSON.stringify(limits)) > 256 * 1024) throw new FunctionBindingLimit('capability_256_kib');
  } catch (error) {
    if (error instanceof FunctionBindingLimit) {
      options.onLimit?.(id, error.code);
      return { function_error: error.code, function_restrictions: { withdrawn: true } };
    }
    // A failed binding read leaves the previous bindings to age out.
  }
  options.onDegraded?.(id);
  return Object.keys(limits).length ? { function_restrictions: limits } : {};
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
      .then(async (response) => {
        await response.body?.cancel();
        // Legacy workers return 404 here. An intermediary timeout or rate
        // limit is inconclusive about the worker's protocol support.
        return response.ok || response.status === 404 ? response.headers : undefined;
      }).catch(() => undefined);
    if (!workerHealth) {
      // Core knows when any replica last reached this worker. Report the
      // miss and independent withdrawals without refreshing that timestamp.
      const observation = await functionObservation(options, runner.id, undefined);
      return { id: runner.id, status: 'unobserved', capacity: runner.capacity, running, version, ...observation };
    }
    const supportsDecisions = options.gatewayUrl && options.vaultUrl &&
      (await Promise.all([runner.worker_url!, options.gatewayUrl, options.vaultUrl].map(async (url) => {
        try {
          const response = await fetcher(`${url}/health/decision`, { signal: AbortSignal.timeout(5000), redirect: 'error' });
          await response.body?.cancel();
          return response.status === 204 && response.headers.get(DECISION_CONTRACT_HEADER) === String(DECISION_CONTRACT);
        } catch {
          return false;
        }
      }))).every(Boolean);
    const supported = workerHealth.get('runbook-function-protocol') === String(FUNCTION_PROTOCOL);
    let sandboxIsolation: components['schemas']['SandboxIsolation'] | undefined;
    const functions = supported ? await fetcher(`${runner.worker_url!}/health/function`, {
      signal: AbortSignal.timeout(5000), redirect: 'error',
    }).then(async (response) => {
      if (!response.ok) { await response.body?.cancel(); return undefined; }
      const payload: unknown = await response.json();
      if (!record(payload) || payload.protocol_version !== FUNCTION_PROTOCOL || !Array.isArray(payload.environments) ||
          !payload.environments.every(validEnvironmentPin) || !Array.isArray(payload.catalog)) return undefined;
      const { sandbox_isolation: isolation, ...capability } = payload;
      if (isolation === 'gvisor' || isolation === 'standard') sandboxIsolation = isolation;
      return capability as unknown as FunctionRunnerCapability;
    }).catch(() => undefined) : undefined;
    const observation = supported ? await functionObservation(options, runner.id, functions,
      workerHealth.get('runbook-function-invocations') === 'disabled')
      : { function_restrictions: { withdrawn: true } };
    return { id: runner.id, status: 'ready', capacity: runner.capacity, running, version, ...observation,
      ...(sandboxIsolation && { sandbox_isolation: sandboxIsolation }),
      ...(supportsDecisions && { decision_contract: DECISION_CONTRACT }) };
  }));
  const response = await fetcher(`${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}/heartbeat`, {
    method: 'POST', headers: { authorization: `Bearer ${options.token}`, 'content-type': 'application/json' },
    body: JSON.stringify({ config_review_v1: true, version: RUNNER_VERSION, runners: entries }),
    signal: AbortSignal.timeout(5000), redirect: 'error',
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('core refused runner heartbeat');
  options.states.bindingComparison = response.headers.get('runbook-binding-comparison') === '1';
  const healthy = entries.filter(entry => ['ready','online','busy'].includes(entry.status));
  if (healthy.length && options.functionDirectory) {
    await options.functionDirectory.pool.query('UPDATE runners SET last_heartbeat_at=now() WHERE runner_id=ANY($1::text[])',
      [healthy.map(entry => entry.id)]);
  }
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
