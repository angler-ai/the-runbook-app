import type { ExecutionContext } from './claim.ts';
import type { CoreClient } from './core-client.ts';

export interface AgentTool {
  parallel?: boolean;
  /** Claim-bounded provisioning before the tool's own execution timeout. */
  prepare?(signal: AbortSignal): Promise<void>;
  timeoutMs?(args: Record<string, unknown>): number;
  source?: string;
  name: string;
  description: string;
  schema: unknown;
  call(args: Record<string, unknown>, signal: AbortSignal, callId?: string): Promise<unknown>;
}

export const arg = (args: Record<string, unknown>, name: string) => {
  const value = args[name];
  if (typeof value !== 'string') throw new Error('invalid tool argument');
  return value;
};
export const stringSchema = (keys: readonly string[]) => ({
  type: 'object', properties: Object.fromEntries(keys.map((key) => [key, { type: 'string' }])),
  required: keys, additionalProperties: false,
});

/** Trusted runner calls. The loop redacts and records the returned data before model delivery. */
export function runbookTools(clients: CoreClient, ctx: ExecutionContext): AgentTool[] {
  const read = (action: 'run' | 'step' | 'runs' | 'past-run' | 'memory', signal: AbortSignal,
    query?: Record<string, string>) => clients.context(ctx.stepRunId, ctx.claim, action, signal, query);
  const search = (args: Record<string, unknown>) => {
    const q = args.q === undefined ? '' : arg(args, 'q');
    if (Buffer.byteLength(q) > 512) throw new Error('search query too long');
    return { q };
  };
  const optionalQuery = { type: 'object', properties: { q: { type: 'string' } }, additionalProperties: false };
  let proposals = 0;
  const tools: AgentTool[] = [{
    name: 'run_overview', description: 'Read this run’s title, runbook version, origin, inputs, steps and approvals.',
    schema: stringSchema([]), call: (_args, signal) => read('run', signal),
  }, {
    name: 'step_details', description: 'Read outputs, bounded logs and evidence metadata for a completed step in this run.',
    schema: stringSchema(['step_run_id']),
    call: (args, signal) => read('step', signal, { step_run_id: arg(args, 'step_run_id') }),
  }, {
    name: 'search_runs', description: 'Find earlier runs of this runbook in this project, newest first. Optionally search by title or tag.',
    schema: optionalQuery, call: (args, signal) => read('runs', signal, search(args)),
  }, {
    name: 'get_run', description: 'Read the overview of an earlier run found by search_runs.',
    schema: stringSchema(['run_id']), call: (args, signal) => read('past-run', signal, { run_id: arg(args, 'run_id') }),
  }, {
    name: 'search_memory', description: 'Search active project and runbook memory. The query is optional.',
    schema: optionalQuery, call: (args, signal) => read('memory', signal, search(args)),
  }, {
    name: 'propose_memory', description: 'Propose a durable, evidence-backed fact for human review. Up to five per step.',
    schema: stringSchema(['title', 'body_markdown']),
    async call(args, signal) {
      const title = arg(args, 'title');
      const body_markdown = arg(args, 'body_markdown');
      if (Buffer.byteLength(title) > 1024 || Buffer.byteLength(body_markdown) > 8192) throw new Error('memory proposal too large');
      if (proposals >= 5) return { error: 'memory.proposal_limit' };
      proposals++;
      return clients.context(ctx.stepRunId, ctx.claim, 'memory', signal, {}, { title, body_markdown, tags: [] });
    },
  }];
  return tools.map((tool) => ({ ...tool, source: 'Runbook', parallel: tool.name !== 'propose_memory' }));
}


/**
 * update_checklist: ticks one checklist item, citing the [call N] references of
 * supporting tool calls. The loop checks the citations before calling it.
 */
export function checklistTool(clients: Pick<CoreClient, 'checklist'>, ctx: ExecutionContext,
  checklist: readonly string[], progress: (text: string) => Promise<void>): AgentTool {
  return {
    name: 'update_checklist', description: 'Mark a checklist item done using the [call N] references of supporting tool calls.',
    schema: { type: 'object', properties: { title: { type: 'string' }, tool_call_ids: { type: 'array',
      items: { type: 'string' }, minItems: 1 } }, required: ['title', 'tool_call_ids'], additionalProperties: false },
    async call(args, toolSignal) {
      const title = String(args.title);
      if (!checklist.includes(title)) return { error: 'Unknown checklist title.' };
      await clients.checklist(ctx.stepRunId, ctx.claim, [title], toolSignal);
      await progress(`Checklist completed: ${title}. Evidence: ${(args.tool_call_ids as string[]).join(', ')}.`);
      return { ok: true, title };
    },
  };
}
