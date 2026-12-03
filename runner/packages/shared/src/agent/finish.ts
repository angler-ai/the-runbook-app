import type { LanguageModelV4FunctionTool } from '@ai-sdk/provider';
import type { ValidateFunction } from 'ajv';

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const strings = { type: 'array', items: { type: 'string' } };
export const string = { type: 'string' };
export const VERDICTS = ['pass', 'warn', 'fail'] as const;
export const BLOCK_KINDS = ['missing_access', 'missing_information', 'needs_person', 'out_of_scope', 'tool_failure'] as const;
export type BlockKind = typeof BLOCK_KINDS[number];
export const object = (properties: Record<string, object>, required = Object.keys(properties)) =>
  ({ type: 'object' as const, properties, required, additionalProperties: false });

export const finishTools: LanguageModelV4FunctionTool[] = [{
  type: 'function', name: 'submit_result', strict: true,
  description: 'Finish a step with schema-valid outputs, a summary, evidence by [call N] reference, and any unverified claims.',
  inputSchema: object({
    outputs: { type: 'object', additionalProperties: true }, summary: string,
    evidence: { type: 'array', items: object({ claim: string, tool_call_ids: strings }) },
    unverified: strings, checklist: strings, verdict: { enum: [...VERDICTS] },
  }, ['outputs', 'summary', 'evidence', 'unverified']),
}, {
  type: 'function', name: 'report_blocked', strict: true,
  description: 'End the step honestly when you cannot finish. Provide the specific blocker and what is needed.',
  inputSchema: object({ kind: { enum: [...BLOCK_KINDS] }, reason: string, details: string }),
}];

export interface SubmitResultArgs {
  input: Record<string, unknown>;
  check?: boolean | undefined;
  checklist: readonly string[];
  hasEvidence(id: string): boolean;
}

/**
 * Checks a submit_result call that already passed the tool's own input schema.
 * `schema` is the compiled step output schema. On failure `details` carries
 * the validator's errors when the model should see them.
 */
export function validateSubmitResult(schema: ValidateFunction, args: SubmitResultArgs):
  { ok: true; value: unknown } | { ok: false; error: string; details?: unknown } {
  const { input, check, checklist, hasEvidence } = args;
  let outputs = input.outputs;
  if (typeof outputs === 'string') {
    try { outputs = JSON.parse(outputs); } catch { return { ok: false, error: 'outputs must be valid JSON.' }; }
  }
  if (!isRecord(outputs)) return { ok: false, error: 'outputs must be a JSON object.' };
  if (!schema(outputs)) return { ok: false, error: 'outputs do not match the output schema.', details: schema.errors };
  if ((input.evidence as { tool_call_ids: string[] }[]).some((entry) =>
    !entry.tool_call_ids.length || entry.tool_call_ids.some((id) => !hasEvidence(id)))) {
    return { ok: false, error: 'Evidence cites a missing or invalid tool-call ID. Cite earlier tool calls as "call N", for example "call 2".' };
  }
  if (check && !VERDICTS.includes(input.verdict as typeof VERDICTS[number])) return { ok: false, error: 'This check step requires a verdict.' };
  if ((input.checklist as string[] | undefined)?.some((title) => !checklist.includes(title))) {
    return { ok: false, error: 'Checklist contains an unknown title.' };
  }
  return { ok: true, value: outputs };
}
