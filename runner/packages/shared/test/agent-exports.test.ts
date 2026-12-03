import { describe, expect, it } from 'vitest';
import { runClaim } from '../src/agent/claim.ts';
import { HEARTBEAT_MS, superviseLease, whileActive } from '../src/agent/lease.ts';
import { admissionLoop } from '../src/agent/admission.ts';
import { nativeStepPrompt } from '../src/agent/prompt.ts';
import { transcriptWriter } from '../src/agent/transcript.ts';
import { runbookTools } from '../src/agent/runbook-tools.ts';
import { BLOCK_KINDS, finishTools, validateSubmitResult } from '../src/agent/finish.ts';
import { coreClient } from '../src/agent/core-client.ts';
import { compileOutputSchema } from '../src/agent/output-schema.ts';
import { StepStopped } from '../src/agent/limits.ts';
import { clipUtf8, EXCERPT_MAX_BYTES } from '../src/agent/evidence.ts';
import type { RunnerStep } from '../src/agent/step.ts';
import type { AgentTool } from '../src/agent/runbook-tools.ts';
import type { ClaimDependencies, ExecutionContext, Outcome, Admission } from '../src/agent/claim.ts';
import type { RunOrientation } from '../src/agent/prompt.ts';

describe('shared agent modules', () => {
  it('exports the moved functions', () => {
    for (const fn of [runClaim, superviseLease, whileActive, admissionLoop, nativeStepPrompt, transcriptWriter,
      runbookTools, validateSubmitResult, coreClient, compileOutputSchema, clipUtf8]) expect(fn).toBeTypeOf('function');
    expect(HEARTBEAT_MS).toBeTypeOf('number');
    expect(EXCERPT_MAX_BYTES).toBe(8191);
    expect(new StepStopped('x').reason).toBe('x');
  });

  it('keeps the finish-tool contract', () => {
    expect([...BLOCK_KINDS]).toEqual(['missing_access', 'missing_information', 'needs_person', 'out_of_scope', 'tool_failure']);
    expect(finishTools.map(({ name }) => name)).toEqual(['submit_result', 'report_blocked']);
  });

  it('validates submit_result with the old messages', () => {
    const schema = compileOutputSchema({ type: 'object' });
    const base = { schema, checklist: ['a'], hasEvidence: () => true };
    const input = { outputs: '{"x":1}', summary: 's', evidence: [], unverified: [] };
    expect(validateSubmitResult(schema, { ...base, input })).toEqual({ ok: true, value: { x: 1 } });
    expect(validateSubmitResult(schema, { ...base, input: { ...input, outputs: '{' } }))
      .toMatchObject({ ok: false, error: 'outputs must be valid JSON.' });
    expect(validateSubmitResult(schema, { ...base, input: { ...input, outputs: '[1]' } }))
      .toMatchObject({ ok: false, error: 'outputs must be a JSON object.' });
    expect(validateSubmitResult(schema, { ...base, check: true, input }))
      .toMatchObject({ ok: false, error: 'This check step requires a verdict.' });
    expect(validateSubmitResult(schema, { ...base, input: { ...input, checklist: ['zzz'] } }))
      .toMatchObject({ ok: false, error: 'Checklist contains an unknown title.' });
  });

  it('exposes the types', () => {
    const types: [RunnerStep?, AgentTool?, ClaimDependencies?, ExecutionContext?, Outcome?, Admission?, RunOrientation?] = [];
    expect(types).toEqual([]);
  });
});
