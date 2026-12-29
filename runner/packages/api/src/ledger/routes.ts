import { FUNCTION_LIMITS, functionLimits } from '@runbook/runner-shared/contracts/function';
import { inSpan, setLabels } from '@runbook/runner-shared/telemetry';
import { createHash, randomUUID } from 'node:crypto';
import type { EnvironmentBudgets } from '@runbook/runner-shared/contracts/environments';
import type pg from 'pg';
import type { CapabilityVerifier } from '@runbook/runner-shared/capability';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import type { ReserveRefused, ReserveRequest, ReserveWireRequest, SettleRequest } from '@runbook/runner-shared/contracts/internal';
import { withTransaction } from '@runbook/runner-shared/db';
import { budgetBlock } from '../scheduler/admission.ts';
import { CapExceeded, tryReserve } from './reserve.ts';
import { configuredAlerts, configuredCaps, lockBudgetSettings, type AgentLimits, type BudgetPolicy } from './limits.ts';
import { attributeLegacySlots } from './legacy-environments.ts';
import { settle } from './settle.ts';

interface ContextRow extends BudgetPolicy {
  slot_id: string;
  execution_id: string;
  max_cost_usd: string;
  time_zone: string;
  agent_limits: AgentLimits | null;
  pinned_agent_limits: AgentLimits | null;
  pinned_environment_budgets: EnvironmentBudgets | null;
  environment_name: string | null;
  environment_id: string | null;
  environment_budgets: EnvironmentBudgets | null;
  policy_function_limits: unknown;
  group_function_limits: unknown;
}

export function ledgerRoutes(pool: pg.Pool, verifier: CapabilityVerifier, orgId: string,
  wakeAlerts: () => void, requireDefaultEnvironment = false): Route[] {
  return [
    // The Anthropic coordinator holds each session's budget as a model reservation (design §6.1).
    { method: 'POST', path: '/internal/ledger/reserve', callers: ['gateway', 'sandbox-ctl', 'anthropic'],
      async handle({ body, caller, runnerId }) {
        const input = body as ReserveWireRequest | undefined;
        const request: ReserveRequest | undefined = input?.kind === 'compute_retry'
          ? { ...input, kind: 'compute', exclusive_compute: true } : input;
        if (!request || typeof request.capability !== 'string' || typeof request.amount_usd !== 'number' ||
            (request.kind !== 'model' && request.kind !== 'compute') ||
            (request.exclusive_compute !== undefined && (request.kind !== 'compute' || request.exclusive_compute !== true)) ||
            (request.concurrent_upper_usd !== undefined && (request.kind !== 'model' ||
              !Number.isFinite(request.concurrent_upper_usd) || request.concurrent_upper_usd < request.amount_usd)) ||
            (request.minimum_usd !== undefined && (request.kind !== 'model' ||
              !Number.isFinite(request.minimum_usd) || request.minimum_usd < 0 || request.minimum_usd > request.amount_usd)) ||
            (request.headroom_usd !== undefined && (request.minimum_usd === undefined ||
              !Number.isFinite(request.headroom_usd) || request.headroom_usd < 0))) {
          throw new HttpError(400, 'ledger.invalid_request', 'invalid reservation request');
        }
        if ((caller === 'sandbox-ctl') !== (request.kind === 'compute')) {
          throw new HttpError(403, 'ledger.kind_denied', 'reservation kind unavailable');
        }
        const claims = await verifier.verifyCapability(request.capability);
        if (caller === 'anthropic' && claims.runner_id !== runnerId) {
          throw new HttpError(403, 'ledger.runner_denied', 'the capability belongs to another runner');
        }
        const fnHold = request.function_hold;
        if (claims.function && request.kind !== 'compute') {
          throw new HttpError(403, 'ledger.kind_denied', 'function claims have compute usage only');
        }
        if (claims.function && (!fnHold || !Number.isFinite(fnHold.vcpu_seconds) || !Number.isFinite(fnHold.gib_seconds) ||
          fnHold.vcpu_seconds <= 0 || fnHold.vcpu_seconds > 310 || fnHold.gib_seconds <= 0 || fnHold.gib_seconds > 155) ||
          (!claims.function && fnHold !== undefined)) {
          throw new HttpError(400, 'ledger.invalid_request', 'invalid function compute allowance');
        }
        if (!claims.function) await attributeLegacySlots(pool, orgId, requireDefaultEnvironment);
        const capabilityHash = createHash('sha256').update(request.capability).digest();
        let budgetContext: Parameters<typeof budgetBlock>[0] | undefined;
        try {
          const result = await withTransaction(pool, async (client) => {
            await lockBudgetSettings(client);
            const { rows: [context] } = await client.query<ContextRow>(
              `SELECT s.id AS slot_id, s.execution_id, s.max_cost_usd, p.time_zone, p.org_cost_per_day_usd, p.org_cost_per_month_usd,
                 p.project_limits, p.run_max_cost_usd, current_version.config->'limits' AS agent_limits, v.config->'limits' AS pinned_agent_limits,
                 COALESCE(fn_pin.config->'budgets',pinned.config->'budgets') AS pinned_environment_budgets, e.name AS environment_name,
                 g.cost_per_day_usd, g.cost_per_month_usd,s.environment_id,ev.config->'budgets' AS environment_budgets,
                 p.alert_threshold_percent AS org_alert_threshold,g.alert_threshold_percent AS group_alert_threshold,
                 p.function_limits AS policy_function_limits,g.function_limits AS group_function_limits
               FROM slots s JOIN groups g ON g.group_id = s.group_id
               LEFT JOIN agent_versions v ON v.id = $6 AND v.agent_id = s.agent_id
               LEFT JOIN agents a ON a.id = s.agent_id LEFT JOIN agent_versions current_version ON current_version.id = a.current_version_id
               CROSS JOIN policy p
               LEFT JOIN environments e ON e.id=s.environment_id
               LEFT JOIN environment_versions pinned ON pinned.environment_id=e.id AND pinned.id=COALESCE(
                 v.config->>'environment_version_id', (SELECT id FROM environment_versions WHERE environment_id=e.id AND version=1))
                 AND NOT $9::boolean
               LEFT JOIN environment_versions fn_pin ON fn_pin.environment_id=e.id AND fn_pin.version=$10::int
               LEFT JOIN LATERAL (
                 SELECT config FROM environment_versions WHERE environment_id=s.environment_id ORDER BY version DESC LIMIT 1
               ) ev ON true
               WHERE s.step_run_id = $1 AND s.runner_id = $2 AND s.group_id = $3 AND s.project_id = $4 AND s.agent_id = $5
                 AND s.released_at IS NULL AND s.metering_closed_at IS NULL AND s.expires_at > now()
                 AND s.claim_id = $7 AND s.claim_generation = $8
                 AND (s.agent_version_id IS NULL OR s.agent_version_id=$6)
                 AND ($9::boolean OR (v.id IS NOT NULL AND current_version.id IS NOT NULL)) FOR UPDATE OF s`,
              [claims.sub, claims.runner_id, claims.group_id, claims.project_id, claims.agent_id, claims.agent_version, claims.claim_id, claims.generation,
                Boolean(claims.function), claims.function?.execution.environment.environment_version ?? null],
            );
            if (!context?.execution_id || context.max_cost_usd === null) {
              throw new HttpError(403, 'ledger.slot_unavailable', 'active reservation context unavailable');
            }
            if (claims.function || request.exclusive_compute) {
              // The slot row lock serializes competing starts. A replacement
              // controller has lost its live map, so even the same capability
              // must not launch again against a previous controller's hold.
              // A confirmed unused hold is released and permits a fresh start.
              const { rows: [existing] } = await client.query<{ id: string; status: string; capability_hash: Buffer | null }>(
                `SELECT id, status, capability_hash FROM ledger_reservations
                 WHERE slot_id=$1 AND kind='compute' AND status <> 'released' ORDER BY created_at, id LIMIT 1`, [context.slot_id]);
              if (existing) {
                // Preserve the legacy function reservation replay contract.
                if (!request.exclusive_compute && existing.status === 'reserved' && existing.capability_hash?.equals(capabilityHash)) {
                  return { reservation_id: existing.id };
                }
                throw new HttpError(409, 'ledger.compute_hold_used', 'this claim already used its compute hold');
              }
            }
            if (claims.function) {
              const { rows: [usage] } = await client.query<{ starts: number; seconds: number }>(
                `SELECT count(*)::int AS starts,
                   coalesce(sum(CASE WHEN u.vcpu_seconds > 0 THEN u.vcpu_seconds
                     WHEN r.status='reserved' THEN r.function_vcpu_seconds ELSE 0 END),0)::double precision AS seconds
                 FROM ledger_reservations r JOIN slots s ON s.id=r.slot_id
                 LEFT JOIN usage_events u ON u.reservation_id=r.id
                 WHERE s.project_id=$1 AND s.agent_id='function' AND r.kind='compute' AND r.status <> 'released'
                   AND r.created_at >= date_trunc('day',now() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
                [claims.project_id]);
              const quota = functionLimits(context.policy_function_limits, context.group_function_limits);
              if (usage!.starts >= quota.starts_per_day || usage!.seconds + fnHold!.vcpu_seconds > quota.vcpu_seconds_per_day) {
                return { level: 'function_quota' } as const;
              }
            }
            budgetContext = {
              orgId, groupId: claims.group_id, projectId: claims.project_id, agentId: claims.agent_id,
              runnerId: claims.runner_id, runId: context.execution_id, stepId: claims.sub, attemptId: context.slot_id,
              timeZone: context.time_zone,
              environmentId: context.environment_id ?? undefined,
              names: { environment: context.environment_name ?? undefined },
              pinnedCaps: configuredCaps(context, claims.project_id, context.pinned_agent_limits ?? undefined,
                Number(context.max_cost_usd), context.pinned_environment_budgets ?? undefined),
              alerts: configuredAlerts(context, claims.project_id, context.agent_limits ?? undefined, context.environment_budgets ?? undefined),
              caps: configuredCaps(context, claims.project_id, context.agent_limits ?? undefined, Number(context.max_cost_usd), context.environment_budgets ?? undefined),
            };
            const reservation = await inSpan('ledger.reserve', async () => {
              setLabels({ org: orgId, project: claims.project_id, run: context.execution_id, step_run: claims.sub });
              return tryReserve(client, budgetContext!, request.amount_usd, request.kind, new Date(), request.minimum_usd, request.headroom_usd, request.concurrent_upper_usd);
            });
            if (reservation instanceof CapExceeded) return reservation;
            await client.query(`UPDATE ledger_reservations SET capability_hash = $2, decision_lease_id = $3, slot_id = $4,
              function_vcpu_seconds = $5, function_gib_seconds = $6 WHERE id = $1`,
              [reservation.reservation_id, capabilityHash,
                claims.reach === 'read' ? claims.claim_id : null, context.slot_id, fnHold?.vcpu_seconds ?? null, fnHold?.gib_seconds ?? null]);
            return reservation;
          });
          if (result instanceof CapExceeded) throw result;
          if ('level' in result) return { status: 402, body: result };
          return { body: result };
        } catch (error) {
          if (error instanceof CapExceeded) {
            const budget = request.kind === 'compute' && budgetContext
              ? budgetBlock(budgetContext, error.level, error.key, error.period, error.cap) : undefined;
            const refused: ReserveRefused = { level: error.level, period: error.period };
            return { status: 402, body: { ...refused, ...(budget && { budget }) } };
          }
          throw error;
        }
      } },
    { method: 'POST', path: '/internal/ledger/settle', callers: ['gateway', 'sandbox-ctl', 'anthropic'],
      async handle({ body, caller }) {
        const request = body as (SettleRequest & { capability?: unknown }) | undefined;
        if (!request || (request.capability !== undefined &&
            (typeof request.capability !== 'string' || !request.capability)) || typeof request.reservation_id !== 'string' || typeof request.actual_usd !== 'number' ||
            !request.usage || typeof request.usage !== 'object' || Array.isArray(request.usage)) {
          throw new HttpError(400, 'ledger.invalid_request', 'invalid settlement request');
        }
        // The same capability was verified and bound to this reservation at
        // dispatch. Settlement must remain available after the lease ends.
        const digest = request.capability === undefined ? null : createHash('sha256').update(request.capability).digest();
        const alerts = await settle(pool, request, caller === 'sandbox-ctl' ? 'compute' : 'model', digest);
        if (alerts.length) wakeAlerts();
        return { status: 204 };
      } },
    { method: 'POST', path: '/internal/compute/rates', callers: ['sandbox-ctl'],
      async handle({ body }) {
        const capability = (body as { capability?: unknown } | null)?.capability;
        if (typeof capability !== 'string') throw new HttpError(401, 'capability.invalid', 'the step capability is invalid');
        const claims = await verifier.verifyCapability(capability);
        const { rows: [row] } = await pool.query<{ compute_rate: Record<string, unknown>; timeout_s: unknown }>(
          claims.function ? `SELECT g.compute_rate, $2::int AS timeout_s FROM groups g
             WHERE g.group_id=$1 AND (g.all_projects OR g.projects ? $3)` :
          `SELECT g.compute_rate, v.config->'limits'->'timeout_s' AS timeout_s FROM groups g
           JOIN agents a ON a.group_id = g.group_id JOIN agent_versions v ON v.agent_id = a.id
           WHERE g.group_id = $1 AND a.id = $2 AND a.project_id = $3 AND v.id = $4 AND a.status = 'active'`,
          claims.function ? [claims.group_id, FUNCTION_LIMITS.timeoutMs / 1000, claims.project_id] :
            [claims.group_id, claims.agent_id, claims.project_id, claims.agent_version],
        );
        const remaining = claims.step_deadline_ms == null ? Infinity : claims.step_deadline_ms - Date.now();
        if (remaining <= 0 || !row || typeof row.timeout_s !== 'number') throw new HttpError(403, 'ledger.compute_unavailable', 'compute context unavailable');
        return { body: { exclusive_compute: true, vcpu_per_second_usd: row.compute_rate.vcpu_per_second_usd ?? 0,
          gib_per_second_usd: row.compute_rate.gib_per_second_usd ?? 0, timeout_s: Math.min(row.timeout_s, (claims.timeout_ms ?? Infinity) / 1000, remaining / 1000) } };
      } },
    { method: 'POST', path: '/internal/compute/probe-alert', callers: ['sandbox-ctl'],
      async handle({ body }) {
        const capability = (body as { capability?: unknown } | null)?.capability;
        if (typeof capability !== 'string') throw new HttpError(401, 'capability.invalid', 'the step capability is invalid');
        const claims = await verifier.verifyCapability(capability);
        const id = randomUUID();
        await pool.query("INSERT INTO budget_event_outbox(id, group_id, runner_id, data, kind) VALUES ($1,$2,$3,$4,'runner.probe_succeeded')",
          [id, claims.group_id, claims.runner_id, JSON.stringify({ event_id: id, step_run_id: claims.sub,
            group_id: claims.group_id, runner_id: claims.runner_id })]);
        wakeAlerts();
        return { status: 204 };
      } },
  ];
}
