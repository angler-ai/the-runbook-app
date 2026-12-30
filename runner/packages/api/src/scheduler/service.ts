import { FUNCTION_PROTOCOL, FUNCTION_SENTINEL, validEnvironmentPin } from '@runbook/runner-shared/contracts/function';
import { fetchWithTrace } from '@runbook/runner-shared/telemetry';
import { DECISION_CONTRACT } from '@runbook/runner-shared/contracts/core';
import type { EnvironmentBudgets } from '@runbook/runner-shared/contracts/environments';
import type { SlotOutcome } from '@runbook/runner-shared/contracts/internal';
import type pg from 'pg';
import type { CapabilityVerifier } from '@runbook/runner-shared/capability';
import type { ReadyItem, WaitingReason } from '@runbook/runner-shared/contracts/core';
import type { Logger } from '@runbook/runner-shared/log';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import { configuredAlerts, configuredCaps, type AgentLimits, type BudgetPolicy } from '../ledger/limits.ts';
import { admit, reapSlots, refreshSlot, releaseSandboxSlot, releaseSlot } from './admission.ts';
import { attributeLegacySlots } from '../ledger/legacy-environments.ts';
import { ReadyQueue } from './queue.ts';
import { schedulerMetrics } from './webhook.ts';

interface Runner {
  runner_id: string;
  group_id: string;
  capacity: number;
}

interface Settings extends BudgetPolicy {
  org_concurrency: number | null;
  group_name: string;
  agent_concurrency: number;
  agent_max_cost_usd: string;
  time_zone: string;
  group_concurrency: number | null;
}

export function scheduler(options: { db: pg.Pool; coreUrl: string; installId: string; token: string; orgId: string; log?: Logger; verifier?: Pick<CapabilityVerifier, 'verifyCapability'>; notify?: (group: string) => Promise<void>; wakeAlerts?: () => void; requireDefaultEnvironment?: boolean }) {
  const { db } = options;
  const queues = new Map<string, ReadyQueue>();
  const pending = new Map<string, Promise<ReadyQueue>>();

  async function core(path: string, body?: unknown, signal = AbortSignal.timeout(10_000), token = options.token) {
    const response = await fetchWithTrace(`${options.coreUrl}/v1/runner-installs/${encodeURIComponent(options.installId)}${path}`, {
      method: body ? 'POST' : 'GET',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}` },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      redirect: 'error', signal,
    });
    if (!response.ok) throw new HttpError(502, 'scheduler.core_unavailable', 'scheduler could not reach core');
    return response;
  }

  async function refresh(group: string, project?: string, invocationAccess?: { worker: string; token: string }) {
    const key = JSON.stringify([group, project, invocationAccess?.worker]);
    const existing = pending.get(key);
    if (existing) return existing;
    const operation = (async () => {
      const refreshStartedAt = new Date();
      const items: ReadyItem[] = [];
      const visited = new Set<string>();
      const signal = AbortSignal.timeout(10_000);
      let cursor: string | undefined;
      // Both reads cross the network to the core, so start them together.
      const pendingInvocations = invocationAccess && core(
        `/function-invocations?${new URLSearchParams({ group, protocol: '1', ...(project && { project }) })}`,
        undefined, signal, invocationAccess.token)
        .then((response) => response.json() as Promise<{ items: Array<{
          invocation_id: string; project_id: string; execution_id: string; ready_at: number; function: ReadyItem['function'];
        }> }>).catch(() => undefined);
      do {
        const query = new URLSearchParams({ group, limit: '100', decision_contract: String(DECISION_CONTRACT), function_protocol_version: String(FUNCTION_PROTOCOL) });
        if (cursor) query.set('cursor', cursor);
        if (project) query.set('project', project);
        const result = await core(`/ready?${query}`, undefined, signal);
        const page = await result.json() as {
          items: Array<Omit<ReadyItem, 'ready_at'> & { ready_at: number | string }>;
          next_cursor?: string | null;
        };
        for (const item of page.items) items.push({ ...item, ready_at: new Date(item.ready_at).toISOString() });
        cursor = page.next_cursor ?? undefined;
        if (cursor) {
          if (typeof cursor !== 'string' || cursor.length > 512 || visited.has(cursor)) {
            throw new HttpError(502, 'scheduler.ready_invalid', 'invalid ready page cursor');
          }
          visited.add(cursor);
        }
      } while (cursor);

      if (pendingInvocations) {
        const invocations = await pendingInvocations;
        for (const item of invocations?.items ?? []) {
          if (!/^inv_[0-7][0-9A-HJKMNP-TV-Z]{25}$/.test(item.invocation_id)) continue;
          items.push({ step_run_id: item.invocation_id, execution_id: item.execution_id,
            project_id: item.project_id, ready_at: new Date(item.ready_at).toISOString(), max_cost_usd: null,
            agent_id: FUNCTION_SENTINEL, kind: 'function', function: item.function });
        }
      }
      if (project === undefined) await db.query(
        'DELETE FROM budget_waiting WHERE group_id = $1 AND updated_at < $2 AND NOT (step_run_id = ANY($3))',
        [group, refreshStartedAt, items.map(({ step_run_id }) => step_run_id)],
      );
      const queue = queues.get(group) ?? new ReadyQueue();
      queue.replace(items, project);
      queues.set(group, queue);
      return queue;
    })();
    pending.set(key, operation);
    try {
      return await operation;
    } finally {
      pending.delete(key);
    }
  }

  const routes: Route[] = [
    { method: 'POST', path: '/internal/admission', callers: ['worker', 'anthropic'],
      async handle({ body, runnerId, caller }) {
        const value = body as { free_slots?: number; decision_contract?: unknown; function_protocol_version?: unknown; invocation_protocol_version?: unknown; ready_claim_token?: unknown } | undefined;
        if (!runnerId) throw new HttpError(403, 'scheduler.runner_required', 'runner authentication required');
        if (!value || !Number.isSafeInteger(value.free_slots) || value.free_slots! < 0) {
          throw new HttpError(400, 'scheduler.invalid', 'invalid admission request');
        }
        const received = performance.now();
        const { rows: [runner] } = await db.query<Runner>('SELECT runner_id, group_id, capacity FROM runners WHERE runner_id = $1', [runnerId]);
        if (!runner) throw new HttpError(404, 'scheduler.runner_unavailable', 'runner unavailable');
        const token = value.ready_claim_token;
        const invocationAccess = caller === 'worker' && value.invocation_protocol_version === 1 &&
          typeof token === 'string' && /^[A-Za-z0-9_.~-]{1,256}$/.test(token) ? { worker: runnerId, token } : undefined;
        const queue = await refresh(runner.group_id, undefined, invocationAccess);
        const refreshed = performance.now();
        await attributeLegacySlots(db, options.orgId, options.requireDefaultEnvironment);
        const now = new Date();
        await reapSlots(db, now);
        const items = [];
        const waiting: { step_run_id: string; reason: WaitingReason; detail?: string }[] = [];
        for (const item of queue.ordered()) {
          if (items.length >= Math.min(value.free_slots!, runner.capacity)) break;
          if (item.step_run_id.startsWith('inv_') && !invocationAccess) continue;
          if (item.kind === 'decision' && value.decision_contract !== DECISION_CONTRACT) continue;
          if (item.kind === 'function' && (value.function_protocol_version !== FUNCTION_PROTOCOL ||
              item.agent_id !== FUNCTION_SENTINEL || item.function?.group_id !== runner.group_id ||
              !validEnvironmentPin(item.function.environment))) continue;
          try {
            const result = await admit(db, item, async (client) => {
              const { rows: [policy] } = await client.query<Settings>(
                `SELECT p.*, g.concurrency AS group_concurrency, g.cost_per_day_usd, g.cost_per_month_usd,
                   g.name AS group_name, p.alert_threshold_percent AS org_alert_threshold, g.alert_threshold_percent AS group_alert_threshold
                 FROM policy p CROSS JOIN groups g WHERE g.group_id = $1`, [runner.group_id],
              );
              if (!policy) throw new HttpError(503, 'scheduler.policy_unavailable', 'scheduler policy unavailable');
              if (item.kind === 'function') {
                const pin = item.function!.environment;
                const { rows: [environment] } = await client.query<{
                  name: string; current: EnvironmentBudgets; pinned: EnvironmentBudgets;
                }>(`SELECT e.name, v.config->'budgets' AS pinned, latest.config->'budgets' AS current
                    FROM environments e JOIN environment_versions v ON v.environment_id=e.id
                    JOIN LATERAL (SELECT config FROM environment_versions WHERE environment_id=e.id ORDER BY version DESC LIMIT 1) latest ON true
                    WHERE e.org_id=$1 AND e.id=$2 AND v.version=$3 AND e.deleted_at IS NULL`, [options.orgId, pin.environment_id, pin.environment_version]);
                if (!environment && !pin.environment_id.startsWith('builtin:')) return undefined;
                const stepCap = item.max_cost_usd ?? Number(policy.agent_max_cost_usd);
                return { agentVersionId: FUNCTION_SENTINEL, context: {
                  orgId: options.orgId, groupId: runner.group_id, runnerId: runner.runner_id, projectId: item.project_id,
                  agentId: FUNCTION_SENTINEL, runId: item.step_run_id.startsWith('inv_') ? item.step_run_id : item.execution_id, stepId: item.step_run_id, timeZone: policy.time_zone,
                  environmentId: environment ? pin.environment_id : undefined,
                  names: { org: 'Organization', group: policy.group_name, agent: 'Functions', environment: environment?.name },
                  alerts: configuredAlerts(policy, item.project_id, undefined, environment?.current),
                  caps: configuredCaps(policy, item.project_id, undefined, stepCap, environment?.current),
                  pinnedCaps: configuredCaps(policy, item.project_id, undefined, stepCap, environment?.pinned),
                }, limits: {
                  org: policy.org_concurrency, group: policy.group_concurrency,
                  project: policy.project_limits[item.project_id]?.concurrency ?? null,
                  environment: Math.min(environment?.current?.concurrency ?? Infinity, environment?.pinned?.concurrency ?? Infinity),
                  agent: null, runner: runner.capacity,
                } };
              }
              const { rows: [agent] } = await client.query<{ status: string; name: string; version_id: string; ceiling: { max_cost_usd: number }; config: { limits?: AgentLimits };
                environment_id: string | null; environment_name: string | null; environment_budgets: EnvironmentBudgets | null; pinned_budgets: EnvironmentBudgets | null }>(
                `SELECT a.status,a.name,v.id AS version_id,v.ceiling,v.config,e.id AS environment_id,
                   e.name AS environment_name, ev.config->'budgets' AS environment_budgets, pv.config->'budgets' AS pinned_budgets
                 FROM agents a JOIN agent_versions v ON v.id = a.current_version_id
                 LEFT JOIN environments e ON e.org_id = $4 AND
                   (e.id = v.config->>'environment_id' OR v.config->>'environment_id' IS NULL AND e.is_default)
                 LEFT JOIN LATERAL (
                   SELECT config FROM environment_versions WHERE environment_id=e.id ORDER BY version DESC LIMIT 1
                 ) ev ON true
                 LEFT JOIN environment_versions pv ON pv.environment_id=e.id AND pv.id=COALESCE(
                   v.config->>'environment_version_id', (SELECT id FROM environment_versions WHERE environment_id=e.id AND version=1))
                 JOIN groups g ON g.group_id = a.group_id AND (g.all_projects OR g.projects ? a.project_id)
                 WHERE a.id = $1 AND a.project_id = $2 AND a.group_id = $3`, [item.agent_id, item.project_id, runner.group_id, options.orgId],
              );
              if (!agent || agent.status !== 'active') return undefined;
              if (options.requireDefaultEnvironment && !agent.environment_id)
                throw new HttpError(503, 'environment.default_unavailable', 'sandbox environment unavailable');
              const stepCap = Math.min(item.max_cost_usd ?? Number(policy.agent_max_cost_usd), agent.ceiling.max_cost_usd);
              return { agentVersionId: agent.version_id, context: {
                orgId: options.orgId, groupId: runner.group_id, runnerId: runner.runner_id, projectId: item.project_id,
                agentId: item.agent_id, runId: item.execution_id, stepId: item.step_run_id, timeZone: policy.time_zone,
                environmentId: agent.environment_id ?? undefined,
                names: { org: 'Organization', group: policy.group_name, agent: agent.name,
                  environment: agent.environment_name ?? undefined },
                alerts: configuredAlerts(policy, item.project_id, agent.config.limits, agent.environment_budgets ?? undefined),
                caps: configuredCaps(policy, item.project_id, agent.config.limits, stepCap, agent.environment_budgets ?? undefined),
                pinnedCaps: configuredCaps(policy, item.project_id, agent.config.limits, stepCap, agent.pinned_budgets ?? undefined),
              }, limits: {
                org: policy.org_concurrency, group: policy.group_concurrency, project: policy.project_limits[item.project_id]?.concurrency ?? null,
                environment: Math.min(agent.environment_budgets?.concurrency ?? Infinity, agent.pinned_budgets?.concurrency ?? Infinity),
                agent: agent.config.limits?.concurrency === undefined ? policy.agent_concurrency : agent.config.limits.concurrency, runner: runner.capacity,
              } };
            }, undefined, new Date(now.getTime() + 600_000), now);
            if (!result) continue;
            if ('reason' in result) {
              const budget = result.budget;
              if (!item.step_run_id.startsWith('inv_')) waiting.push({ step_run_id: item.step_run_id, reason: result.reason, ...(budget && { detail: budget.detail }) });
              if (budget) await db.query(
                `INSERT INTO budget_waiting(step_run_id,group_id,project_id,scope,budget_key,period,detail,cap,execution_id)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT (step_run_id) DO UPDATE SET
                   group_id=EXCLUDED.group_id,project_id=EXCLUDED.project_id,scope=EXCLUDED.scope,
                   budget_key=EXCLUDED.budget_key,period=EXCLUDED.period,detail=EXCLUDED.detail,cap=EXCLUDED.cap,execution_id=EXCLUDED.execution_id,updated_at=now()`,
                [item.step_run_id, runner.group_id, item.project_id, budget.scope, budget.key, budget.period, budget.detail, budget.cap,
                  item.step_run_id.startsWith('inv_') ? item.step_run_id : item.execution_id]);
              else await db.query('DELETE FROM budget_waiting WHERE step_run_id = $1', [item.step_run_id]);
            } else {
              queue.admitted(item);
              items.push({ step_run_id: item.step_run_id,
                ...((item.kind === 'decision' || item.kind === 'function') && { kind: item.kind }), ...result });
            }
          } catch {
            options.log?.error('scheduler item admission failed', { step_run_id: item.step_run_id, runner_id: runnerId });
          }
        }
        for (let offset = 0; offset < waiting.length; offset += 100) {
          await core('/waiting', { items: waiting.slice(offset, offset + 100) }).catch(() => undefined);
        }
        if (items.length) options.log?.info('work admitted', { runner_id: runnerId, count: items.length,
          ready_ms: Math.round(refreshed - received), ms: Math.round(performance.now() - received) });
        return { body: { items } };
      } },
    { method: 'POST', path: '/internal/slots/{slot_id}/release', callers: ['worker', 'anthropic'],
      async handle({ runnerId, params, body }) {
        if (!runnerId) throw new HttpError(403, 'scheduler.runner_required', 'runner authentication required');
        const outcome = (body as { outcome?: SlotOutcome } | null)?.outcome;
        if (outcome !== undefined && (!outcome || typeof outcome.claim_id !== 'string' ||
            !Number.isSafeInteger(outcome.generation) || outcome.generation < 0 ||
            !['succeeded', 'failed', 'blocked', 'skipped'].includes(outcome.status) ||
            typeof outcome.idle_stop !== 'boolean' || (outcome.idle_stop && outcome.status !== 'failed'))) {
          throw new HttpError(422, 'scheduler.invalid_outcome', 'invalid step outcome');
        }
        const released = await releaseSlot(db, runnerId, params.slot_id ?? '', outcome);
        if (released) options.wakeAlerts?.();
        return { status: released ? 204 : 404 };
      } },
    { method: 'GET', path: '/internal/slots/sandboxes', callers: ['sandbox-ctl'],
      async handle() {
        // Open slots holding capacity for a sandbox that started and never
        // recorded a stop. The controller releases those it cannot find.
        const { rows } = await db.query<{ sandbox_id: string }>(
          `SELECT sandbox_id FROM slots WHERE released_at IS NULL AND sandbox_id IS NOT NULL
             AND sandbox_started_at IS NOT NULL AND sandbox_stopped_at IS NULL
           ORDER BY sandbox_started_at LIMIT 1000`);
        return { body: { unstopped: rows.map(({ sandbox_id }) => sandbox_id) } };
      } },
    { method: 'POST', path: '/internal/slots/sandbox/{sandbox_id}/release', callers: ['sandbox-ctl'],
      async handle({ params }) {
        const sandbox = params.sandbox_id ?? '';
        if (!/^rb-[a-f0-9]{64}$/.test(sandbox)) throw new HttpError(400, 'scheduler.invalid', 'invalid sandbox identity');
        await releaseSandboxSlot(db, sandbox);
        options.wakeAlerts?.();
        return { status: 204 };
      } },
    { method: 'POST', path: '/internal/slots/{slot_id}/heartbeat', callers: ['worker', 'anthropic'],
      async handle({ runnerId, params, body }) {
        const capability = (body as { capability?: unknown } | undefined)?.capability;
        if (!runnerId || typeof capability !== 'string' || !options.verifier) {
          throw new HttpError(403, 'scheduler.heartbeat_denied', 'slot heartbeat unavailable');
        }
        const claims = await options.verifier.verifyCapability(capability);
        if (claims.runner_id !== runnerId) throw new HttpError(403, 'scheduler.heartbeat_denied', 'slot heartbeat unavailable');
        const refreshed = await refreshSlot(db, params.slot_id ?? '', claims);
        return { status: refreshed ? 204 : 404 };
      } },
  ];

  async function wake(group: string, project?: string) {
    const queue = await refresh(group, project);
    // The end of a webhook receipt transaction must not depend on a
    // worker admission call that needs its pool connection.
    if (queue.size) void options.notify?.(group).catch(() => options.log?.warn('worker notification failed', { group_id: group }));
    return queue;
  }

  return {
    routes,
    wake,
    async sweep() {
      if (await reapSlots(db)) options.wakeAlerts?.();
      await db.query("DELETE FROM work_event_receipts WHERE received_at < now() - interval '7 days'");
      await db.query(`DELETE FROM agent_connection_usage
        WHERE updated_at < now() - interval '7 days' AND (project_id, agent_id, step_run_id) IN (
        SELECT u.project_id, u.agent_id, u.step_run_id FROM agent_connection_usage u
        WHERE u.updated_at < now() - interval '7 days'
          AND NOT EXISTS (SELECT FROM slots s WHERE s.released_at IS NULL
            AND s.project_id=u.project_id AND s.agent_id=u.agent_id AND s.step_run_id=u.step_run_id)
        ORDER BY u.updated_at LIMIT 100
      )`);
      const groups = await db.query<{ group_id: string }>('SELECT group_id FROM groups');
      await Promise.allSettled(groups.rows.map(({ group_id }) => wake(group_id)));
    },
    async metrics() {
      const running = await db.query<{ group: string; runner: string; count: number }>(
        'SELECT group_id AS "group", runner_id AS runner, count(*)::int AS count FROM slots WHERE released_at IS NULL GROUP BY group_id, runner_id',
      );
      return schedulerMetrics([...queues].map(([group, queue]) => ({ group, depth: queue.size })), running.rows);
    },
  };
}
