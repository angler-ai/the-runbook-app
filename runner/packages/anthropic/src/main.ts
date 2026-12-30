// The Anthropic Runner's coordinator process, role `anthropic` (design §5.1,
// §6). It takes admitted steps of the Anthropic group through the shared
// claim loop (the worker's `runClaim`, which heartbeats the core lease, keeps
// the capability fresh, renews the sandbox and reports), and runs each as one
// Managed Agents session (`runSession`). It owns the sandbox of a self-hosted
// session and serves the sandbox worker's exec calls for it, takes over
// sessions whose replica went silent (`reattach`), creates self-hosted queues
// before their first step so their environment key can be generated
// (`environment-sync`), and posts its state for the install heartbeat.
//
// A session row's owner is the replica that writes it; the write is the
// owner's heartbeat. A replica that is shutting down, or that learns another
// replica owns its session, leaves the session running and its claim, slot,
// releases and sandbox in place for the replica that takes it over.
import { setLabels, withStep, inSpan } from '@runbook/runner-shared/telemetry';
import { CapabilityVerifier, sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { loadConfig, required } from '@runbook/runner-shared/config';
import { loadRedaction, type Redaction } from '@runbook/runner-shared/redact';
import { createJsonServer, type Route } from '@runbook/runner-shared/http';
import { createLogger, errorFields } from '@runbook/runner-shared/log';
import { admissionLoop } from '@runbook/runner-shared/agent/admission';
import {
  runClaim, type Admission, type ClaimDependencies, type ExecutionContext, type Outcome,
} from '@runbook/runner-shared/agent/claim';
import { InternalError, workerClients } from '@runbook/runner-shared/agent/clients';
import { coreClient, type CoreClient } from '@runbook/runner-shared/agent/core-client';
import { clipUtf8, transcriptEvidence } from '@runbook/runner-shared/agent/evidence';
import { OAuthBlocked, StepStopped } from '@runbook/runner-shared/agent/limits';
import { transcriptWriter } from '@runbook/runner-shared/agent/transcript';
import { DECISION_CONTRACT, type GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { CreateSandboxResponse, ExecResponse } from '@runbook/runner-shared/contracts/internal';
import { coreJson } from '@runbook/runner-shared/core-client';
import { ENVIRONMENT_SYNC_INTERVAL_MS, syncSelfHostedEnvironments } from './environment-sync.ts';
import { ExecRegistry, execRoute } from './exec.ts';
import { platformPolicy, refuseCustomHeaders } from './deployment.ts';
import { providerPlatforms } from './provider-keys.ts';
import { reattach } from './reattach.ts';
import { anthropicApi } from './runner-api.ts';
import {
  OWNER_STALE_AFTER_MS, orphanSession, resumeSession, runSession, type OrphanDeps, type PlatformResolver,
  type PreparedSession, type SessionDeps, type SessionLedger, type SessionUsage,
} from './session.ts';
import type { AnthropicApi, AnthropicSessionRow, AnthropicStep, ClaimedSession, InternalRequest } from './types.ts';

const log = createLogger('anthropic', { component: 'coordinator' });

/** The claim-token and internal-route clients the coordinator uses (the worker's, moved to shared). */
export type CoordinatorClients = Pick<ReturnType<typeof workerClients>,
  'admit' | 'claim' | 'heartbeat' | 'capability' | 'refresh' | 'cost' | 'release' | 'endClaim' | 'renewSandbox' |
  'destroySandbox' | 'report' | 'finishDecision' | 'abandon'> & { request: InternalRequest };

export interface CoordinatorDeps {
  runnerId: string;
  groupId: string;
  /** host:port of this replica: the owner it writes on session rows. */
  owner: string;
  capacity: number;
  clients: CoordinatorClients;
  core: CoreClient;
  api: AnthropicApi;
  verifier: Pick<CapabilityVerifier, 'verifyCapability'>;
  platform: PlatformResolver;
  redaction: Redaction;
  install: { orgId: string; installId: string };
  coreUrl: string;
  /** The gateway (MCP, transcripts, redaction) and this process's token for its MCP route. */
  gateway: { url: string; token: string };
  /** The sandbox image when the environment names none (as the worker's). */
  sandboxImage: string;
  /** sandbox-ctl on Kubernetes (pod start takes longer). */
  kubernetes?: boolean;
  now?: () => number;
  /** Session runner tunables (tests). */
  session?: Pick<SessionDeps, 'interruptWaitMs' | 'finishGraceMs' | 'sleep' | 'ownerHeartbeatMs' | 'ownerTrustMs'>;
  /** The core lease heartbeat interval (tests; the claim loop's default otherwise). */
  heartbeatMs?: number;
  /** Replaces `runSession` (tests). */
  runSession?: (deps: SessionDeps, ctx: ExecutionContext) => Promise<Outcome>;
  stateIntervalMs?: number;
  reattachIntervalMs?: number;
  /** How often self-hosted queues waiting to exist (or for their key) are synced; also on start. */
  environmentSyncIntervalMs?: number;
  staleAfterMs?: number;
}

const STATE_INTERVAL_MS = 30_000;
const REATTACH_INTERVAL_MS = 20_000;

function failed(summary: string): Outcome {
  return { status: 'failed', summary, outputs: {}, evidence: [], logs: [] };
}

const usageBody = (usage: SessionUsage) => ({ input_tokens: usage.input_tokens, output_tokens: usage.output_tokens,
  cached_tokens: usage.cache_read_input_tokens, cache_write_tokens: usage.cache_creation_input_tokens });

/** One claim's teardown state: a detached claim (session left for another replica) is not torn down. */
interface ClaimState {
  sessionId?: string;
  sandboxId?: string;
  detached: boolean;
}

export function createCoordinator(deps: CoordinatorDeps) {
  const { clients } = deps;
  const now = deps.now ?? Date.now;
  const registry = new ExecRegistry();
  const shutdown = new AbortController();
  const reattached = new Set<Promise<void>>();
  let running = 0;
  let loop: ReturnType<typeof admissionLoop> | undefined;
  let stateTimer: ReturnType<typeof setInterval> | undefined;
  let reattachTimer: ReturnType<typeof setInterval> | undefined;
  let reattaching: Promise<number> | undefined;
  let environmentTimer: ReturnType<typeof setInterval> | undefined;
  let syncing: Promise<void> | undefined;
  let closing: Promise<void> | undefined;

  const reportState = () => deps.api.reportState(deps.runnerId,
    { status: shutdown.signal.aborted ? 'offline' : 'ready', running, capacity: deps.capacity, decision_contract: DECISION_CONTRACT })
    .catch((error: unknown) => log.warn('runner state report failed', errorFields(error)));

  /** The claim deps for one claim; teardown is skipped once the session is left to another replica. */
  function claimDeps(state: ClaimState, execute: ClaimDependencies['execute'],
    claim: ClaimDependencies['claim'] = clients.claim): ClaimDependencies {
    return {
      claim, heartbeat: clients.heartbeat, capability: clients.capability, refresh: clients.refresh, cost: clients.cost,
      renewSandbox: clients.renewSandbox, report: clients.report, finishDecision: clients.finishDecision, execute,
      endClaim: async (capability) => { if (!state.detached) await clients.endClaim?.(capability); },
      destroySandbox: async (id, capability) => { if (!state.detached) await clients.destroySandbox(id, capability); },
      abandon: async (step, held) => { if (!state.detached) await clients.abandon(step, held); },
      release: async (slot, outcome) => { if (!state.detached) await clients.release(slot, outcome); },
      onSlotReleaseFailure: () => log.warn('scheduler slot release incomplete'),
      ...(deps.heartbeatMs !== undefined && { heartbeatMs: deps.heartbeatMs }),
    };
  }

  /** Match the claim and runner identity before using the grant's scope. */
  async function verifyClaim(ctx: ExecutionContext): Promise<GrantClaims | undefined> {
    const claims = await deps.verifier.verifyCapability(ctx.capability());
    if (claims.sub !== ctx.stepRunId || claims.claim_id !== ctx.claim.id || claims.generation !== ctx.claim.generation ||
        claims.runner_id !== deps.runnerId || claims.group_id !== deps.groupId) return undefined;
    setLabels({ project: claims.project_id });
    return claims;
  }

  /** runner-api's routes, with the session row's writes feeding the exec registry. */
  function trackedApi(state: ClaimState, capability: () => string): AnthropicApi {
    const putSession = async (row: AnthropicSessionRow) => {
      state.sessionId = row.session_id;
      // Only a sandbox this claim created (or verified on takeover) is served.
      const sandbox = state.sandboxId;
      if (sandbox) {
        registry.track(row.session_id, sandbox, capability);
        if (row.status === 'ended' || row.status === 'orphaned') registry.end(row.session_id);
      }
      return deps.api.putSession(row);
    };
    return new Proxy(deps.api, {
      get(target, property) {
        if (property === 'putSession') return putSession;
        const value = Reflect.get(target, property, target) as unknown;
        return typeof value === 'function' ? (value as (...args: unknown[]) => unknown).bind(target) : value;
      },
    });
  }

  function sessionDeps(ctx: ExecutionContext, state: ClaimState, signal: AbortSignal, ledger: SessionLedger,
    claims: GrantClaims): SessionDeps {
    const request = clients.request;
    const transcript = transcriptWriter(async (role, value) => {
      await request('gateway', '/internal/claims/transcript', {
        body: { capability: ctx.capability(), step_run_id: ctx.stepRunId, role, value }, signal: ctx.signal,
      });
    }, deps.redaction, async (value, role) => {
      const response = await request<{ value: unknown }>('gateway', '/internal/claims/redact', {
        body: { capability: ctx.capability(), step_run_id: ctx.stepRunId, role, value }, signal: ctx.signal,
      }).catch(() => { throw new StepStopped('redaction_failed'); });
      if (!response || !Object.hasOwn(response, 'value')) throw new StepStopped('redaction_failed');
      return response.value;
    }, ctx.signal);
    return {
      platform: deps.platform, api: trackedApi(state, ctx.capability), core: deps.core,
      gateway: { mcpUrl: deps.gateway.url, token: deps.gateway.token }, transcript, ledger, owner: deps.owner, now,
      install: deps.install, shutdown: signal,
      ...(ctx.kind === 'decision' && claims.step_deadline_ms != null && { deadlineMs: claims.step_deadline_ms }),
      oauthRejected: (releaseId, tokenVersion, rejectSignal) => request('vault', '/internal/oauth/rejected', {
        signal: rejectSignal, timeoutMs: 20_000,
        body: { capability: ctx.capability(), release_id: releaseId, token_version: tokenVersion } }),
      evidence: (excerpt, policy) => transcriptEvidence(deps.coreUrl, claims.project_id, ctx.stepRunId, excerpt, policy),
      prepare: (view, prepareSignal) => prepare(ctx, state, claims, view, prepareSignal, transcript),
      ...deps.session,
    };
  }

  /**
   * Before the session: release the step's credentials to the gateway (MCP
   * always; egress proxy only for a self-hosted sandbox, since Anthropic's
   * cloud sandbox never reaches our proxy) and create the self-hosted sandbox
   * exactly as the worker does (size, image, setup, under the step's grant).
   */
  async function prepare(ctx: ExecutionContext, state: ClaimState, claims: GrantClaims, view: AnthropicStep,
    signal: AbortSignal, transcript: ReturnType<typeof transcriptWriter>): Promise<PreparedSession> {
    const selfHosted = view.environment.sandbox === 'self_hosted';
    try {
      for (const release of view.step.credentials) {
        if (release.delivery === 'proxy' && !selfHosted) continue;
        signal.throwIfAborted();
        await clients.request('vault', '/internal/release', { body: { capability: ctx.capability(), ...release }, signal,
          timeoutMs: 25_000 });
      }
      if (!selfHosted) return { sandboxId: null };
      const id = sandboxIdForClaim(claims);
      ctx.registerSandbox(id);
      const sandbox = await clients.request<CreateSandboxResponse>('sandbox-ctl', '/internal/sandboxes', {
        body: { capability: ctx.capability(), size: view.step.size, image: view.step.environment?.image ?? deps.sandboxImage },
        signal, timeoutMs: deps.kubernetes ? 320_000 : 155_000,
      });
      if (sandbox.sandbox_id !== id) throw new StepStopped('sandbox_identity_mismatch');
      ctx.sandboxStarted();
      state.sandboxId = id;
      if (view.environment.config.setup) {
        let result: ExecResponse;
        try {
          result = await clients.request<ExecResponse>('sandbox-ctl', `/internal/sandboxes/${id}/setup`, {
            body: {}, capability: ctx.capability(), signal, timeoutMs: 605_000,
          });
        } catch {
          signal.throwIfAborted();
          throw new StepStopped('environment_setup_failed');
        }
        await transcript.record('tool', { tool: 'environment_setup', result: {
          exit_code: result.exit_code, timed_out: Boolean(result.timed_out),
          stdout: clipUtf8(result.stdout, 8_000), stderr: clipUtf8(result.stderr, 8_000),
        } });
        if (result.exit_code !== 0 || result.timed_out) throw new StepStopped('environment_setup_failed');
      }
      return { sandboxId: id };
    } catch (error) {
      if (error instanceof InternalError) {
        if (error.code === 'oauth.reconnect_required') throw new OAuthBlocked('missing_access');
        if (error.code === 'sandbox.image_not_approved') throw new StepStopped('environment_image_not_approved');
        if (error.code === 'sandbox.runtime_attestation_failed' && error.reason) throw new StepStopped(error.reason);
        if (error.status === 402) throw new StepStopped(error.budgetDetail ?? `limit:${error.level ?? 'unknown'}`);
      }
      throw error;
    }
  }

  /**
   * A new session's hold: reserved and settled with the same capability (the
   * ledger binds it). When the claim ends first (cancelled, lease lost),
   * releasing its slot closes the hold at the full reservation, pending its
   * usage; the session's settlement then goes through its row, which
   * reconciles the hold to what the session really cost.
   */
  function capabilityLedger(ctx: ExecutionContext): SessionLedger {
    const held = new Map<string, string>();
    return {
      async reserve(cents) {
        const capability = ctx.capability();
        const { reservation_id } = await clients.request<{ reservation_id: string }>('api', '/internal/ledger/reserve',
          { body: { capability, amount_usd: cents / 100, kind: 'model' }, signal: ctx.signal });
        held.set(reservation_id, capability);
        return reservation_id;
      },
      async settle(reservationId, cents, usage) {
        try {
          await clients.request('api', '/internal/ledger/settle', { body: { capability: held.get(reservationId),
            reservation_id: reservationId, actual_usd: cents / 100, usage: usageBody(usage) } });
        } catch (error) {
          if ((error as { code?: unknown } | null)?.code !== 'ledger.already_settled') throw error;
          await deps.api.settleSession(ctx.stepRunId,
            { claim_id: ctx.claim.id, actual_usd: cents / 100, usage: usageBody(usage) });
        }
      },
    };
  }

  /** A taken-over session's hold, settled through its row (this replica never saw the reserving capability). */
  function rowLedger(row: Pick<ClaimedSession, 'step_run_id' | 'claim_id'>): SessionLedger {
    return {
      reserve: async () => { throw new Error('a reattached session has its hold already'); },
      settle: (_reservationId, cents, usage) => deps.api.settleSession(row.step_run_id,
        { claim_id: row.claim_id, actual_usd: cents / 100, usage: usageBody(usage) }),
    };
  }

  /**
   * The core claims a step again under the same step run ID (a retry, or a
   * lease that expired): before the new claim starts its session, any older
   * claim's session still live is taken over and stopped (interrupted,
   * settled, recorded `orphaned`), its sandbox destroyed if the old claim still
   * allows it and its slot released. Its owner, if still alive, detaches.
   */
  async function supersedeOlder(ctx: ExecutionContext): Promise<void> {
    const older = await deps.api.supersedeSessions(ctx.stepRunId, { claim_id: ctx.claim.id, owner: deps.owner });
    for (const row of older) {
      log.info('stopping an older claim\'s session', { step_run_id: row.step_run_id, session_id: row.session_id });
      await orphan(row, { abandon: false });
    }
  }

  /** The claim's session ended or was left: its exec entry follows. */
  function finishClaim(state: ClaimState) {
    if (!state.sessionId) return;
    if (state.detached) registry.drop(state.sessionId);
    else registry.end(state.sessionId);
  }

  async function runSessionClaim(ctx: ExecutionContext, state: ClaimState, signal: AbortSignal): Promise<Outcome> {
    // runClaim tears the claim down as soon as shutdown aborts it, before this execute unwinds: a claim
    // whose session exists must count as detached by then.
    const leave = () => { if (state.sessionId) state.detached = true; };
    signal.addEventListener('abort', leave, { once: true });
    try {
      const claims = await verifyClaim(ctx);
      if (!claims || (claims.reach === 'read') !== (ctx.kind === 'decision')) return failed('capability_mismatch');
      try {
        await supersedeOlder(ctx);
      } catch (error) {
        // An older claim's session may still run: don't start a second one beside it.
        log.warn('older sessions of the step not checked', { step_run_id: ctx.stepRunId, ...errorFields(error) });
        return failed('runner_step_unavailable');
      }
      return await (deps.runSession ?? runSession)(sessionDeps(ctx, state, signal, capabilityLedger(ctx), claims), ctx);
    } catch (error) {
      // A session exists: shutting down or no longer its owner, leave it (and the claim) to the next owner.
      if (state.sessionId) state.detached = true;
      throw error;
    } finally {
      signal.removeEventListener('abort', leave);
      finishClaim(state);
    }
  }

  async function runItem(item: Admission, signal: AbortSignal): Promise<boolean> {
    running++;
    try {
      const state: ClaimState = { detached: false };
      return await withStep(item.step_run_id, () => inSpan('runner.step', () =>
        runClaim(item, claimDeps(state, (ctx) => runSessionClaim(ctx, state, signal)), signal)));
    } finally {
      running--;
    }
  }

  /** Follows a session taken over from a silent replica, under its existing claim. */
  async function resume(row: ClaimedSession): Promise<void> {
    const state: ClaimState = { detached: false, sessionId: row.session_id };
    const held = { id: row.claim_id, generation: row.generation };
    const item: Admission = { step_run_id: row.step_run_id, slot_id: row.slot_id! };
    let started = false;
    // Shutting down while the session is followed: leave the session, its claim and sandbox for the next
    // pass (runClaim tears down at once). Once execute has returned, teardown goes ahead as usual.
    const leave = () => { state.detached = true; };
    const execute = async (ctx: ExecutionContext): Promise<Outcome> => {
      started = true;
      try {
        const claims = await verifyClaim(ctx);
        if (claims) {
          // The persisted row is shared by both kinds. The refreshed grant identifies the
          // scope of this claim, including which finishing route runClaim must use.
          item.kind = ctx.kind = claims.reach === 'read' ? 'decision' : 'step';
          const session = sessionDeps(ctx, state, shutdown.signal, rowLedger(row), claims);
          if (item.kind === 'step' && row.sandbox_id) {
            if (sandboxIdForClaim(claims) === row.sandbox_id) {
              ctx.registerSandbox(row.sandbox_id);
              ctx.sandboxStarted();
              state.sandboxId = row.sandbox_id;
              registry.track(row.session_id, row.sandbox_id, ctx.capability);
            } else {
              log.warn('reattached sandbox is not this claim\'s', { step_run_id: row.step_run_id });
            }
          }
          return await resumeSession(session, ctx, row);
        }
      } catch (error) {
        state.detached = true;
        throw error;
      } finally {
        shutdown.signal.removeEventListener('abort', leave);
        finishClaim(state);
      }
      // There is no trusted claim kind. Stop the session and let runClaim
      // release the slot and abandon the claim without sending a report.
      await orphan(row, { abandon: false, releaseSlot: false });
      throw new StepStopped('capability_mismatch');
    };
    // A takeover that starts after shutdown began is left at once (an aborted signal fires no listener).
    if (shutdown.signal.aborted) leave();
    else shutdown.signal.addEventListener('abort', leave, { once: true });
    let orphaned = false;
    const claim = claimDeps(state, execute, async () => held);
    const giveBack = claim.abandon;
    // The claim couldn't be taken up (runClaim gives it back): stop the session and destroy its sandbox
    // first, while the claim still holds a capability for it.
    claim.abandon = async (step, current) => {
      if (!started && !state.detached) {
        orphaned = true;
        await orphan(row, { abandon: false, releaseSlot: false });
      }
      await giveBack(step, current);
    };
    try {
      await withStep(row.step_run_id, () => runClaim(item, claim, shutdown.signal));
    } finally {
      shutdown.signal.removeEventListener('abort', leave);
    }
    if (!started && !orphaned && !state.detached) await orphan(row, { abandon: false });
  }

  const orphanDeps = (row: ClaimedSession): OrphanDeps => ({
    api: deps.api, platform: deps.platform, ledger: rowLedger(row), owner: deps.owner, now, ...deps.session,
  });

  /**
   * Stops a session whose claim is gone or can't be carried on, then destroys
   * its self-hosted sandbox, gives the claim back (`abandon`) and releases the
   * slot. The sandbox goes first: destroying it takes a capability, which only
   * a live claim gets.
   */
  async function orphan(row: ClaimedSession, opts: { abandon: boolean; releaseSlot?: boolean }): Promise<void> {
    try {
      await orphanSession(orphanDeps(row), row);
    } catch (error) {
      log.warn('orphaned session not stopped', { step_run_id: row.step_run_id, ...errorFields(error) });
    }
    if (row.sandbox_id) await destroyOrphanSandbox(row, row.sandbox_id);
    if (opts.abandon) {
      await clients.abandon(row.step_run_id, { id: row.claim_id, generation: row.generation }).catch(() => undefined);
    }
    if (opts.releaseSlot !== false && row.slot_id) await clients.release(row.slot_id).catch(() => undefined);
  }

  async function destroyOrphanSandbox(row: ClaimedSession, sandboxId: string) {
    const fields = { step_run_id: row.step_run_id, sandbox_id: sandboxId };
    let capability: string;
    try {
      capability = (await clients.capability(row.step_run_id, { id: row.claim_id, generation: row.generation },
        AbortSignal.timeout(10_000))).token;
    } catch {
      // The claim is gone, so nothing may act on its sandbox: sandbox-ctl's reaper collects it.
      log.info('orphaned sandbox left to sandbox-ctl\'s reaper', fields);
      return;
    }
    try {
      await clients.destroySandbox(sandboxId, capability);
    } catch (error) {
      log.warn('orphaned sandbox not destroyed; sandbox-ctl\'s reaper collects it', { ...fields, ...errorFields(error) });
    }
  }

  function track(work: () => Promise<void>) {
    running++;
    const task = work().catch((error: unknown) => log.warn('reattached session failed', errorFields(error)))
      .finally(() => { running--; reattached.delete(task); });
    reattached.add(task);
  }

  function reattachPass(): Promise<number> {
    reattaching ??= reattach({
      api: deps.api, owner: deps.owner, staleAfterMs: deps.staleAfterMs ?? OWNER_STALE_AFTER_MS,
      free: () => deps.capacity - running, signal: shutdown.signal,
      heartbeat: (step, claim, signal) => clients.heartbeat(step, claim, signal),
      resume: (row) => track(() => resume(row)),
      orphan: (row, abandon) => track(() => orphan(row, { abandon })),
    }).finally(() => { reattaching = undefined; });
    return reattaching;
  }

  /** One proactive sync pass of self-hosted queues (passes don't overlap). */
  function environmentPass(): Promise<void> {
    syncing ??= syncSelfHostedEnvironments({ api: deps.api, platform: deps.platform, signal: shutdown.signal })
      .finally(() => { syncing = undefined; });
    return syncing;
  }

  const routes: Route[] = [
    { method: 'POST', path: '/internal/wake', callers: ['api'], async handle() {
      loop?.wake();
      return { status: 204 };
    } },
    execRoute(registry, clients.request),
  ];

  return {
    routes,
    /** Starts admission, state reports and the reattach loop. */
    start() {
      loop = admissionLoop(deps.capacity, async (free) => {
        // Taken-over sessions count against capacity too.
        const room = Math.min(free, deps.capacity - running);
        return room > 0 ? clients.admit(room) : { items: [] };
      }, (item, signal) => runItem(item, signal).then((finished) => {
        if (finished) log.info('runner step finished');
        return finished;
      }), () => log.error('coordinator admission or teardown failed'));
      void reportState();
      stateTimer = setInterval(() => void reportState(), deps.stateIntervalMs ?? STATE_INTERVAL_MS);
      void reattachPass();
      reattachTimer = setInterval(() => void reattachPass(), deps.reattachIntervalMs ?? REATTACH_INTERVAL_MS);
      void environmentPass();
      environmentTimer = setInterval(() => void environmentPass(),
        deps.environmentSyncIntervalMs ?? ENVIRONMENT_SYNC_INTERVAL_MS);
      stateTimer.unref?.();
      reattachTimer.unref?.();
      environmentTimer.unref?.();
    },
    /** One takeover pass (also run on a timer). */
    reattach: reattachPass,
    /** One proactive sync pass of self-hosted queues (also run on start and on a timer). */
    syncEnvironments: environmentPass,
    running: () => running,
    /**
     * Stops taking work and leaves every running session to the replicas that
     * take them over (design §6.2): no interrupt, no report, no teardown.
     */
    close(): Promise<void> {
      closing ??= (async () => {
        clearInterval(stateTimer);
        clearInterval(reattachTimer);
        clearInterval(environmentTimer);
        shutdown.abort();
        await loop?.close();
        await reattaching?.catch(() => undefined);
        await syncing?.catch(() => undefined);
        await Promise.allSettled([...reattached]);
        registry.clear();
        await reportState();
      })();
      return closing;
    },
  };
}

const OWNER = /^[A-Za-z0-9.-]{1,253}:\d{1,5}$/;

export async function main(): Promise<void> {
  refuseCustomHeaders('anthropic');
  const config = loadConfig('anthropic');
  const owner = required(process.env.RUNNER_ANTHROPIC_OWNER, 'RUNNER_ANTHROPIC_OWNER');
  if (!OWNER.test(owner)) throw new Error('RUNNER_ANTHROPIC_OWNER must be host:port');
  const capacity = Number(process.env.RUNNER_ANTHROPIC_CAPACITY ?? 20);
  if (!Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10_000) throw new Error('invalid RUNNER_ANTHROPIC_CAPACITY');
  const runnerId = required(config.runnerId, 'RUNNER_ID');
  const coreUrl = required(config.coreUrl, 'CORE_URL');
  const clients = workerClients(config);
  const core = coreClient((options, method, route, body) => coreJson({ baseUrl: coreUrl, token: config.coreToken!, ...options },
    method, route, body), runnerId);
  const coordinator = createCoordinator({
    runnerId, groupId: required(config.groupId, 'RUNNER_GROUP_ID'), owner, capacity, clients, core,
    api: anthropicApi(clients.request), verifier: new CapabilityVerifier({ coreUrl, ...(config.corePublicUrl && { issuer: config.corePublicUrl }), runnerIds: [runnerId] }),
    platform: providerPlatforms(clients.request, { policy: platformPolicy() }), redaction: await loadRedaction(),
    install: { orgId: required(process.env.RUNNER_ORG_ID, 'RUNNER_ORG_ID'),
      installId: required(process.env.RUNNER_INSTALL_ID, 'RUNNER_INSTALL_ID') },
    coreUrl: config.corePublicUrl ?? coreUrl, gateway: { url: required(config.urls.gateway, 'GATEWAY_URL'), token: required(config.outboundTokens.gateway, 'gateway token') },
    sandboxImage: required(process.env.RUNNER_SANDBOX_IMAGE, 'RUNNER_SANDBOX_IMAGE'),
    kubernetes: process.env.RUNNER_SANDBOX_BACKEND === 'kubernetes',
  });
  const server = createJsonServer({ log, inboundTokens: config.inboundTokens, routes: coordinator.routes });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.listen.port, config.listen.host, resolve);
  });
  coordinator.start();
  log.info('coordinator started', { runner_id: runnerId, capacity });
  const close = () => {
    void coordinator.close().finally(() => server.close());
  };
  process.once('SIGINT', close);
  process.once('SIGTERM', close);
}
