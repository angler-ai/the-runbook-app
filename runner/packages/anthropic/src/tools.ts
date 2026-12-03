// The session's custom tools (design §6.1 step 5): the native loop's tool
// contract, unchanged, carried out on our side. `agent.custom_tool_use` →
// `answerToolUse` → `user.custom_tool_result`. The checks, error codes and
// result framing mirror worker/src/loop/native.ts so a model sees the same
// messages on both runners.
//
// `[call N]` numbers every tool call of the session in the order the
// coordinator first sees it (built-in and custom alike), keyed by event ID,
// so a reconnect that relists events never renumbers or reruns a call.
import { randomBytes } from 'node:crypto';
import { Ajv, type ValidateFunction } from 'ajv';
import type { DecisionFinish } from '@runbook/runner-shared/agent/claim';
import { evidenceReference } from '@runbook/runner-shared/agent/evidence';
import { finishTools, object, string, validateSubmitResult, type BlockKind, type VERDICTS } from '@runbook/runner-shared/agent/finish';
import { OAuthBlocked, StepStopped } from '@runbook/runner-shared/agent/limits';
import { whileActive } from '@runbook/runner-shared/agent/lease';
import { presentResult, renderResult, resultError, TOOL_BYTES } from '@runbook/runner-shared/agent/native-results';
import { compileOutputSchema } from '@runbook/runner-shared/agent/output-schema';
import type { AgentTool } from '@runbook/runner-shared/agent/runbook-tools';
import type { CustomToolDef } from './sync.ts';
import type { AnthropicStep } from './types.ts';

export const FINISH_TOOL_NAMES = ['submit_result', 'report_blocked'] as const;

type ObjectSchema = { properties: Record<string, object>; required?: string[]; [key: string]: unknown };

/**
 * The finish tools as custom tool definitions. Their schemas are the shared
 * ones without `strict` (Managed Agents custom tools have no strict mode),
 * with `type: 'string'` beside the `kind` and `verdict` enums as the native
 * provider tools send them. submit_result keeps `checklist` a plain string
 * list: the schema lives on the agent version, shared by every step, so each
 * call is checked against the step's own checklist (`stepSubmitSchema`).
 */
export function finishAgentTools(): AgentTool[] {
  return finishTools.map(({ name, description, inputSchema }) => {
    const schema = inputSchema as ObjectSchema;
    const properties = Object.fromEntries(Object.entries(schema.properties).map(([key, value]) =>
      [key, (key === 'kind' || key === 'verdict') ? { type: 'string', ...value } : value]));
    return {
      name, description: description ?? '', schema: { ...schema, properties },
      call: async () => { throw new Error(`${name} is answered by the session runner`); },
    };
  });
}

export function decisionAgentTools(options: readonly string[]): AgentTool[] {
  return [
    {
      name: 'decide',
      description: 'Choose the exact option ID supported by current evidence. Cite successful tool calls as [call N].',
      schema: object({
        option: { type: 'string', enum: [...options] },
        comment: { type: 'string', minLength: 1, maxLength: 4096 },
        evidence: { type: 'array', minItems: 1, maxItems: 64, items: string },
      }),
    },
    {
      name: 'abstain',
      description: 'Abstain and leave the approval open for a person. Explain the evidence or access that is missing.',
      schema: object({ reason: { type: 'string', minLength: 1, maxLength: 4096 } }),
    },
  ].map((tool) => ({ ...tool, call: async () => { throw new Error('finish tools are answered by the session runner'); } }));
}

/** submit_result as the native loop's `withChecklist` makes it for a step with a checklist. */
function stepSubmitSchema(schema: unknown, checklist: readonly string[]): unknown {
  if (!checklist.length) return schema;
  const base = schema as ObjectSchema;
  return { ...base,
    properties: { ...base.properties, checklist: { type: 'array', items: { type: 'string', enum: [...checklist] },
      description: 'Exact titles of the checklist items your evidence supports. Use [] if none.' } },
    required: [...new Set([...(base.required ?? []), 'checklist'])] };
}

export function customToolDefs(tools: readonly AgentTool[]): CustomToolDef[] {
  return tools.map((tool) => ({
    type: 'custom', name: tool.name, description: tool.description, input_schema: tool.schema as object,
  }));
}

export type SessionFinish =
  | { status: 'succeeded'; outputs: Record<string, unknown>; summary: string; completed?: string[];
    verdict?: typeof VERDICTS[number]; zeroToolCalls: boolean }
  | { status: 'blocked'; summary: string; blockKind: BlockKind }
  | { status: 'failed'; summary: string }
  | { status: 'decision'; summary: string; decision: DecisionFinish };

export interface SessionToolsOptions {
  /** Working tools: runbook context tools, update_checklist and MCP tools. */
  tools: readonly AgentTool[];
  decisionOptions?: readonly string[];
  outputSchema: unknown;
  checklist: readonly string[];
  check: boolean;
  toolMs: number;
  /** Exact plus pattern redaction of a value before it leaves the coordinator. */
  sanitize(value: unknown): Promise<unknown>;
  record(role: 'model' | 'tool', value: unknown, options?: { sanitized?: boolean }): Promise<unknown>;
  progress(text: string): Promise<void>;
}

export interface ToolUse { id: string; name: string; input: unknown }
export interface ToolAnswer { tool_use_id: string; content: string; is_error: boolean }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const issue = (error: string, details?: unknown) => ({ error, ...(details !== undefined && { details }) });

export class SessionTools {
  /** The step's ending, once submit_result or report_blocked succeeded (or submissions ran out). */
  final: SessionFinish | undefined;
  /** Custom tool uses already answered (ours, or seen echoed back). */
  readonly answered = new Set<string>();
  /** Tool uses (`agent.mcp_tool_use` / `agent.tool_use`) already confirmed or denied (ours, or seen echoed back). */
  readonly confirmed = new Set<string>();
  readonly options: SessionToolsOptions;
  readonly delimiter = randomBytes(16).toString('hex');
  private readonly references = new Map<string, string>();
  private readonly usedIds = new Set<string>();
  private readonly pendingReferences = new Set<string>();
  private readonly successfulReferences = new Set<string>();
  private readonly usedReferences = new Set<string>();
  private readonly work = new Map<string, { tool: AgentTool; validate: ValidateFunction | undefined }>();
  private readonly finishValidators = new Map<string, ValidateFunction>();
  private readonly validateOutput: ValidateFunction;
  private next = 0;
  private invalid = 0;
  workingCalls = 0;

  constructor(options: SessionToolsOptions) {
    this.options = options;
    const ajv = new Ajv({ strict: false, allErrors: true, addUsedSchema: false });
    for (const tool of options.decisionOptions ? decisionAgentTools(options.decisionOptions) : finishAgentTools()) {
      const schema = tool.name === 'submit_result' ? stepSubmitSchema(tool.schema, options.checklist) : tool.schema;
      this.finishValidators.set(tool.name, ajv.compile(schema as object));
    }
    for (const tool of options.tools) {
      let validate: ValidateFunction | undefined;
      try { validate = ajv.compile(tool.schema as object); } catch { validate = undefined; }
      this.work.set(tool.name, { tool, validate });
    }
    this.validateOutput = compileOutputSchema(options.outputSchema ?? { type: 'object' });
  }

  /** `call N` for a tool use event, assigned on first sight. */
  reference(eventId: string): string {
    let reference = this.references.get(eventId);
    if (!reference) {
      reference = `call ${++this.next}`;
      this.references.set(eventId, reference);
    }
    return reference;
  }

  /** A built-in tool ran in Anthropic's sandbox: it counts as evidence like any working call. */
  builtinUse(eventId: string): string {
    const reference = this.reference(eventId);
    if (!this.usedIds.has(eventId)) {
      this.usedIds.add(eventId);
      this.usedReferences.add(reference);
      this.workingCalls++;
    }
    return reference;
  }

  /**
   * A call through Anthropic's MCP proxy (design §6.6): numbered like any call
   * when first seen, but evidence only once its result arrives without an error.
   */
  mcpUse(eventId: string): string {
    return this.reference(eventId);
  }

  /** An `agent.mcp_tool_result`: a successful call becomes citable evidence (once). */
  mcpResult(useId: string, isError: boolean): void {
    const reference = this.references.get(useId);
    if (isError || !reference || this.usedIds.has(useId)) return;
    this.usedIds.add(useId);
    this.usedReferences.add(reference);
    this.workingCalls++;
  }

  workTool(name: string): AgentTool | undefined {
    return this.work.get(name)?.tool;
  }

  hasEvidence = (id: string) => this.usedIds.has(id) || this.usedReferences.has(evidenceReference(id));

  /** Evidence is eligible after the successful result enters a subsequent model request. */
  noteCustomResult(useId: string, isError: boolean): void {
    if (this.options.decisionOptions && !isError && this.usedIds.has(useId)) {
      this.pendingReferences.add(this.reference(useId));
    }
  }

  startModelRequest(): void {
    for (const reference of this.pendingReferences) this.successfulReferences.add(reference);
    this.pendingReferences.clear();
  }

  isFinishTool(name: string): boolean {
    return this.finishValidators.has(name);
  }

  invalidSubmission(error: unknown) {
    if (++this.invalid >= 3) this.final = { status: 'failed', summary: 'invalid_result' };
    return issue('invalid_result', error);
  }

  /**
   * Rebuilds what a tool use another replica already answered changed (its
   * evidence, the step's ending, the invalid-submission count) without running
   * it or recording it again: the checks are the same as `execute`'s, in the
   * same order, so the state matches what the first replica had (reattach).
   */
  async replayToolUse(use: ToolUse): Promise<void> {
    if (this.answered.has(use.id)) return;
    await this.execute(use, this.reference(use.id), new AbortController().signal, true);
    this.answered.add(use.id);
  }

  async execute(use: ToolUse, reference: string, signal: AbortSignal, replay = false): Promise<unknown> {
    const { options } = this;
    const { input, name } = use;
    if (this.final) return issue('step_finished');
    const validator = this.finishValidators.get(name);
    if (validator) {
      if (!isRecord(input)) return this.invalidSubmission('Tool input was not a JSON object.');
      if (!validator(input)) return this.invalidSubmission(validator.errors);
      if (options.decisionOptions) return this.finishDecision(name, input, replay);
      if (name === 'report_blocked') {
        if (!replay) await options.record('tool', { tool: name, kind: input.kind, reason: input.reason, details: input.details });
        this.final = { status: 'blocked', summary: String(input.reason), blockKind: input.kind as BlockKind };
        return { ok: true };
      }
      const checked = validateSubmitResult(this.validateOutput, { input, check: options.check,
        checklist: options.checklist, hasEvidence: this.hasEvidence });
      if (!checked.ok) return this.invalidSubmission(checked.details ?? checked.error);
      if (!replay) {
        await options.record('tool', { tool: name, evidence: input.evidence, unverified: input.unverified,
          zero_tool_calls: this.workingCalls === 0 });
      }
      this.final = { status: 'succeeded', outputs: checked.value as Record<string, unknown>,
        summary: String(input.summary), completed: input.checklist as string[] | undefined,
        zeroToolCalls: this.workingCalls === 0,
        ...(options.check && { verdict: input.verdict as typeof VERDICTS[number] }) };
      return { ok: true };
    }
    const definition = this.work.get(name);
    if (!definition) return issue('unknown_tool');
    if (!isRecord(input)) return issue('invalid_arguments', 'Tool input was not a JSON object.');
    if (definition.validate && !definition.validate(input)) return issue('invalid_arguments', definition.validate.errors);
    if (name === 'update_checklist' && (!Array.isArray(input.tool_call_ids) ||
        input.tool_call_ids.some((id) => typeof id !== 'string' || !this.hasEvidence(id)))) return issue('invalid_evidence');
    if (this.usedIds.has(use.id)) return issue('duplicate_tool_call_id');
    this.usedIds.add(use.id);
    this.usedReferences.add(reference);
    this.workingCalls++;
    if (replay) return undefined;
    await options.progress(`Starting ${name} ${JSON.stringify(input)}`);
    const timeout = AbortSignal.timeout(definition.tool.timeoutMs?.(input) ?? options.toolMs);
    const toolSignal = AbortSignal.any([signal, timeout]);
    try {
      return await whileActive(toolSignal, () => definition.tool.call(input, toolSignal, use.id));
    } catch (error) {
      signal.throwIfAborted();
      if (error instanceof OAuthBlocked || (error instanceof StepStopped && error.reason === 'sandbox_gone')) throw error;
      return issue(timeout.aborted ? 'tool_timeout' : 'tool_failed', timeout.aborted ?
        'Outcome unknown: check before retrying.' : error instanceof Error ? error.message : undefined);
    }
  }

  private async finishDecision(name: string, input: Record<string, unknown>, replay: boolean) {
    let decision: DecisionFinish;
    let summary: string;
    if (name === 'abstain') {
      summary = String(input.reason).trim();
      if (!summary || Buffer.byteLength(summary) > 4096) return this.invalidSubmission('Provide a brief reason for abstaining.');
      decision = { reason: summary };
    } else {
      const evidence = input.evidence as string[];
      summary = String(input.comment).trim();
      if (!summary || Buffer.byteLength(summary) > 4096 ||
          evidence.some((ref) => !/^\[call [1-9]\d*\]$/.test(ref) || !this.successfulReferences.has(ref.slice(1, -1)))) {
        return this.invalidSubmission('Cite only successful earlier tool calls as [call N] and explain the decision.');
      }
      decision = { option: String(input.option), comment: summary, evidence: [...new Set(evidence)] };
    }
    if (!replay) await this.options.record('tool', { tool: name, ...decision });
    this.final = { status: 'decision', summary, decision };
    return { ok: true };
  }
}

export function sessionTools(options: SessionToolsOptions): SessionTools {
  return new SessionTools(options);
}

/** Runs one custom tool use and frames its result as the native loop does. */
export async function answerToolUse(tools: SessionTools, use: ToolUse, signal: AbortSignal): Promise<ToolAnswer> {
  const reference = tools.reference(use.id);
  const value = await tools.execute(use, reference, signal) ?? null;
  const result = await tools.options.sanitize(value);
  const tool = tools.workTool(use.name);
  // Persist failed or empty reads as errors so replay cannot make them citable.
  const isError = resultError(result) || (tools.options.decisionOptions !== undefined && result == null);
  if (!tools.isFinishTool(use.name)) {
    await tools.options.record('tool', { tool: use.name, tool_call_id: use.id, reference, result }, { sanitized: true });
  }
  const body = renderResult(use.name, result, tool?.source);
  return { tool_use_id: use.id,
    content: presentResult(body, TOOL_BYTES, reference, undefined, tool?.source, tools.delimiter, use.name),
    is_error: isError };
}

/** A tool use event as the confirmation rules read it. */
export interface AskedToolUse {
  type: string;
  id: string;
  name: string;
  evaluated_permission?: string | null;
  mcp_server_name?: string;
}

export type ToolConfirmation = { result: 'allow' } | { result: 'deny'; deny_message: string };

/**
 * How Runbook answers a tool use Managed Agents paused on (`evaluated_permission:
 * "ask"`), design §6.6: allow an MCP call only when its server is one of this
 * step's vault servers, the step permits writes through it, and the tool is in
 * the step's tools; deny anything else with a reason the model sees. Built-in
 * tools never ask under Runbook's config; one that does is denied. Undefined
 * for a call that didn't ask.
 */
export function toolConfirmation(view: Pick<AnthropicStep, 'mcp_vault_servers'>, use: AskedToolUse): ToolConfirmation | undefined {
  if (use.evaluated_permission !== 'ask') return undefined;
  if (use.type !== 'agent.mcp_tool_use') {
    return { result: 'deny', deny_message: `This step doesn't allow ${use.name} here.` };
  }
  const serverName = use.mcp_server_name ?? '';
  const server = view.mcp_vault_servers.find(({ name }) => name === serverName);
  if (!server?.write_allowed) return { result: 'deny', deny_message: `This step doesn't allow writes through ${serverName}.` };
  if (!server.tools.some(({ name }) => name === use.name)) {
    return { result: 'deny', deny_message: `This step doesn't allow ${use.name} through ${serverName}.` };
  }
  return { result: 'allow' };
}
