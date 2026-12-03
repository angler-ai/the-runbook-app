// An in-memory core for session tests: the claim-token step routes the
// session runner reaches through `coreClient` (step read, run context,
// memory search, checklist ticks and log lines). FakeCore in shared serves
// only grants and JWKS, so the routes live here.
import { coreClient, type CoreClient, type CoreRequest } from '@runbook/runner-shared/agent/core-client';
import type { RunOrientation } from '@runbook/runner-shared/agent/prompt';
import type { components } from '@runbook/runner-shared/core-client';

type ClaimedStep = components['schemas']['ClaimedStepRead'];

export function claimedDecision(): components['schemas']['ClaimedDecisionRead'] {
  return { kind: 'decision', step_run_id: 'sr_1', decision: {
    prompt: 'Ship this release?', options: [{ id: 'ship', title: 'Ship', auto: false }, { id: 'hold', title: 'Hold', auto: false }],
    model_profile: 'review', max_tokens: 500,
  } };
}

export interface CoreCall { method: string; path: string; body: unknown }

export function claimedStep(overrides: Partial<ClaimedStep> = {}): ClaimedStep {
  return {
    step_run_id: 'sr_1', checklist: ['Checked logs'], instructions: 'Check the service logs.',
    output_schema: { type: 'object', properties: { status: { type: 'string' } }, required: ['status'] },
    parameters: {}, template: { checklist: ['Checked logs'], instructions: 'Check the service logs.', values: {} },
    ...overrides,
  };
}

export const ORIENTATION: RunOrientation = {
  id: 'run_1', title: 'Nightly check', project: 'ops', runbook_slug: 'nightly', step: { id: 'sr_1', title: 'Check logs' },
};

export class FakeCoreApi {
  readonly calls: CoreCall[] = [];
  readonly ticked: string[] = [];
  readonly logs: string[] = [];
  step: ClaimedStep | components['schemas']['ClaimedDecisionRead'];
  orientation: RunOrientation;
  /** Answers `search_memory` (GET …/context/memory). */
  memory: (signal: AbortSignal) => Promise<unknown> = async () => ({ items: [] });

  constructor(step: ClaimedStep = claimedStep(), orientation: RunOrientation = ORIENTATION) {
    this.step = step;
    this.orientation = orientation;
  }

  readonly request: CoreRequest = async <T>(options: { signal?: AbortSignal | undefined }, method: string,
    path: string, body?: unknown): Promise<T> => {
    this.calls.push({ method, path, body });
    const route = path.split('?')[0]!;
    const action = /^\/v1\/step-runs\/[^/]+(\/.*)?$/.exec(route)?.[1] ?? '';
    if (method === 'GET' && action === '') return structuredClone(this.step) as T;
    if (action === '/context/run') return structuredClone(this.orientation) as T;
    if (action === '/context/memory' && method === 'GET') {
      return await this.memory(options.signal ?? new AbortController().signal) as T;
    }
    if (action === '/checklist') {
      for (const item of (body as { checklist: { title: string }[] }).checklist) this.ticked.push(item.title);
      return undefined as T;
    }
    if (action === '/logs') {
      this.logs.push(...(body as { logs: string[] }).logs);
      return undefined as T;
    }
    return {} as T;
  };

  client(): CoreClient {
    return coreClient(this.request, 'rn_anthropic');
  }

  /** How many times a context action was read. */
  contextReads(action: string): number {
    return this.calls.filter((call) => call.method === 'GET' && call.path.includes(`/context/${action}?`)).length;
  }
}

/** Resolves when `signal` aborts (a tool that never finishes on its own). */
export const hang = (signal: AbortSignal) => new Promise<never>((_, reject) => {
  if (signal.aborted) reject(signal.reason);
  signal.addEventListener('abort', () => reject(signal.reason), { once: true });
});
