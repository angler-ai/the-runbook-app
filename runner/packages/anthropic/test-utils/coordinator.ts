// A coordinator under test: fake claim-token routes, runner-api, vault,
// gateway and sandbox-ctl behind the clients the coordinator uses (the
// worker's clients, moved to shared), a capability verifier that reads the
// fake capabilities, and the fake Managed Agents server for sessions.
import type { Admission, Outcome } from '@runbook/runner-shared/agent/claim';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { SlotOutcome } from '@runbook/runner-shared/contracts/internal';
import { loadRedaction } from '@runbook/runner-shared/redact';
import { createJsonServer, type Route } from '@runbook/runner-shared/http';
import { createLogger } from '@runbook/runner-shared/log';
import type { AddressInfo } from 'node:net';
import { claudeApiPlatform } from '../src/platform.ts';
import type { CoordinatorClients, CoordinatorDeps } from '../src/main.ts';
import { FakeAnthropicApi } from './fake-api.ts';
import { FakeCoreApi } from './core.ts';
import { FakeManagedAgents, type FakeTurn } from './fake-ma.ts';
import { makeStep } from './steps.ts';
import type { AnthropicStep, InternalRequestOptions } from '../src/types.ts';

export const RUNNER = 'rn_anthropic';
export const GROUP = 'rg_anthropic';
export const API_KEY = 'fixture-api-key-never-in-bodies';
export const SANDBOX_TOKEN = 'fake-token-sandbox-to-coordinator-000000';
export const API_TOKEN = 'fake-token-api-to-coordinator-0000000000';

type Claim = { id: string; generation: number };

/** `cap.<step>.<claim>.<generation>`: what the fake vault hands out and the fake verifier reads. */
export const capabilityFor = (step: string, claim: Claim) => `cap.${step}.${claim.id}.${claim.generation}`;

export function claimsOf(token: string): GrantClaims {
  const [, sub, claimId, generation] = token.split('.');
  return {
    iss: 'https://core.example', aud: `runner:${RUNNER}`, sub: sub!, kind: 'capability', claim_id: claimId!,
    generation: Number(generation), runner_id: RUNNER, group_id: GROUP, agent_id: 'ag_1', agent_version: 'agv_1',
    project_id: 'pr_ops', destructive: false, network: null, connections: null, model_profile: null, max_tokens: null,
    timeout_ms: null, step_deadline_ms: null, iat: 0, exp: Math.floor(Date.now() / 1000) + 600, jti: `jti_${sub}`,
  };
}

export interface RequestCall { process: string; route: string; options: InternalRequestOptions }

/** The claim-token and internal routes the coordinator calls, recorded. */
export class FakeClaimClients implements CoordinatorClients {
  readonly queue: Admission[] = [];
  readonly admitted: number[] = [];
  readonly claimed: string[] = [];
  readonly heartbeats: string[] = [];
  readonly reports: { step: string; claim: Claim; outcome: Outcome }[] = [];
  readonly decisions: typeof this.reports = [];
  finishDecision = async (step: string, claim: Claim, outcome: Outcome) => { this.decisions.push({ step, claim, outcome }); };
  readonly released: { slot: string; outcome?: SlotOutcome }[] = [];
  readonly abandoned: string[] = [];
  readonly ended: string[] = [];
  readonly renewed: string[] = [];
  readonly destroyed: string[] = [];
  /** Teardown calls in order (`destroy:<sandbox>`, `abandon:<step>`, `release:<slot>`). */
  readonly order: string[] = [];
  readonly requests: RequestCall[] = [];
  readonly transcript: { role: string; value: unknown }[] = [];
  /** Makes the core heartbeat fail (a lost lease: `claim.stale_generation`). */
  heartbeatError: unknown;
  private reservations = 0;
  /** Answers internal requests the defaults don't cover. */
  handler: ((call: RequestCall) => Promise<unknown> | undefined) | undefined;

  admit = async (free: number) => {
    this.admitted.push(free);
    return { items: this.queue.splice(0, free) };
  };

  /** `cl_<step>`, then `cl_<step>_2`, … when the core gives the same step run to a new claim (a retry, a re-claim). */
  claim = async (step: string) => {
    this.claimed.push(step);
    const n = this.claimed.filter((claimed) => claimed === step).length;
    return { id: n === 1 ? `cl_${step}` : `cl_${step}_${n}`, generation: 1 };
  };

  heartbeat = async (step: string) => {
    this.heartbeats.push(step);
    if (this.heartbeatError) throw this.heartbeatError;
  };

  capability = async (step: string, claim: Claim) => ({ token: capabilityFor(step, claim), expiresAt: Date.now() + 600_000 });
  refresh = async () => undefined;
  cost = async () => undefined as never;
  release = async (slot: string, outcome?: SlotOutcome) => {
    this.order.push(`release:${slot}`);
    this.released.push({ slot, ...(outcome && { outcome }) });
  };
  endClaim = async (capability: string) => { this.ended.push(capability); };
  renewSandbox = async (id: string) => { this.renewed.push(id); };
  destroySandbox = async (id: string) => { this.order.push(`destroy:${id}`); this.destroyed.push(id); };
  report = async (step: string, claim: Claim, outcome: Outcome) => { this.reports.push({ step, claim, outcome }); };
  abandon = async (step: string) => { this.order.push(`abandon:${step}`); this.abandoned.push(step); };

  request = async <T>(process: string, route: string, options: InternalRequestOptions = {}): Promise<T> => {
    const call = { process, route, options };
    this.requests.push(call);
    const custom = this.handler?.(call);
    if (custom) return await custom as T;
    const body = options.body as Record<string, unknown> | undefined;
    if (process === 'gateway' && route === '/internal/claims/redact') return { value: body?.value } as T;
    if (process === 'gateway' && route === '/internal/claims/transcript') {
      this.transcript.push({ role: String(body?.role), value: body?.value });
      return undefined as T;
    }
    if (process === 'api' && route === '/internal/ledger/reserve') return { reservation_id: `res_${++this.reservations}` } as T;
    if (process === 'api' && route === '/internal/ledger/settle') return undefined as T;
    if (process === 'vault' && route === '/internal/release') return { release_id: 'rel_1' } as T;
    if (process === 'sandbox-ctl' && route === '/internal/sandboxes') {
      return { sandbox_id: sandboxIdForClaim(claimsOf(String(body?.capability))) } as T;
    }
    if (process === 'sandbox-ctl' && route.endsWith('/exec')) return { exit_code: 0, stdout: 'ran in sandbox', stderr: '' } as T;
    if (process === 'sandbox-ctl' && route.endsWith('/setup')) return { exit_code: 0, stdout: 'set up', stderr: '' } as T;
    if (process === 'sandbox-ctl' && route.includes('/files/')) {
      return (options.method === 'GET' ? { content: 'file body' } : undefined) as T;
    }
    throw new Error(`unexpected request ${process} ${route}`);
  };

  /** Requests to one process and route prefix. */
  calls(process: string, prefix = ''): RequestCall[] {
    return this.requests.filter((call) => call.process === process && call.route.startsWith(prefix));
  }
}

export const verifier = { verifyCapability: async (token: string) => claimsOf(token) };

export interface HarnessOptions {
  capacity?: number;
  owner?: string;
  view?: AnthropicStep;
  turns?: FakeTurn[];
  stepRunId?: string;
  runSession?: CoordinatorDeps['runSession'];
}

export async function coordinatorHarness(opts: HarnessOptions = {}) {
  const stepRunId = opts.stepRunId ?? 'sr_1';
  const fake = new FakeManagedAgents();
  const baseURL = await fake.start();
  if (opts.turns) fake.script('*', opts.turns);
  const api = new FakeAnthropicApi();
  const view = opts.view ?? makeStep();
  if (view.environment.sandbox === 'self_hosted' && !view.mapping.ma_environment_id
    && !view.mapping.previous_self_hosted_environment_id) {
    // A self-hosted queue runs sessions only once its environment key is bound in Runbook: start from a bound one.
    const queue = await claudeApiPlatform({ apiKey: API_KEY, baseURL }).client().beta.environments
      .create({ name: 'self-hosted queue', config: { type: 'self_hosted' } });
    view.mapping = { ...view.mapping, ma_environment_id: queue.id, environment_key_bound: true };
  }
  api.steps.set(`${stepRunId}/cl_${stepRunId}`, view);
  const core = new FakeCoreApi();
  const clients = new FakeClaimClients();
  const platforms: string[] = [];
  const deps: CoordinatorDeps = {
    runnerId: RUNNER, groupId: GROUP, owner: opts.owner ?? 'replica-a:8095', capacity: opts.capacity ?? 4,
    clients, core: core.client(), api, verifier,
    platform: async (provider) => {
      platforms.push(provider.id);
      return claudeApiPlatform({ apiKey: API_KEY, baseURL });
    },
    redaction: await loadRedaction(), install: { orgId: 'org_1', installId: 'ri_1' }, coreUrl: 'https://core.example',
    gateway: { url: 'http://gateway.invalid', token: 'fake-gateway-token-000000000000000' },
    sandboxImage: 'runbook-sandbox:test', now: () => api.now(),
    session: { interruptWaitMs: 2_000, finishGraceMs: 2_000 },
    stateIntervalMs: 60_000, reattachIntervalMs: 3_600_000,
    ...(opts.runSession && { runSession: opts.runSession }),
  };
  return { fake, baseURL, api, core, clients, view, deps, stepRunId, platforms };
}

/** The coordinator's routes behind the real router and tokens, for the sandbox worker's calls. */
export async function serve(routes: readonly Route[]) {
  const server = createJsonServer({ routes, log: createLogger('anthropic'),
    inboundTokens: { 'anthropic-sandbox': SANDBOX_TOKEN, api: API_TOKEN } });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    url,
    async post(path: string, body: unknown, token = SANDBOX_TOKEN) {
      const response = await fetch(url + path, { method: 'POST', body: JSON.stringify(body),
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' } });
      const text = await response.text();
      return { status: response.status, json: text ? JSON.parse(text) as Record<string, unknown> : undefined };
    },
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

export const waitFor = async (check: () => boolean, label: string, ms = 8_000) => {
  const deadline = Date.now() + ms;
  while (Date.now() < deadline) {
    if (check()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  throw new Error(`Timed out waiting for ${label}`);
};
