import { isDeepStrictEqual } from 'node:util';
import type { ExecutionContext, Outcome } from '@runbook/runner-shared/agent/claim';
import { compileOutputSchema } from '@runbook/runner-shared/agent/output-schema';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { CreateSandboxResponse, ExecResponse } from '@runbook/runner-shared/contracts/internal';
import {
  FUNCTION_LIMITS, FUNCTION_PROTOCOL, record, sourceDigest, validProcessInput, wellFormedUtf8, type FunctionFailure,
} from '@runbook/runner-shared/contracts/function';
import { redactValue, type Redaction } from '@runbook/runner-shared/redact';
import { clipUtf8 } from './evidence.ts';
import { InternalError, type workerClients } from './clients.ts';

export function functionFailure(failure: FunctionFailure, logs: string[] = [], exit_code?: number, summary: string = failure): Outcome {
  return {
    status: 'failed', outputs: {}, summary, logs, evidence: [],
    function: { protocol_version: FUNCTION_PROTOCOL, failure, ...(exit_code !== undefined && { exit_code }) },
  };
}

export async function functionResult(result: ExecResponse, schema: unknown,
  redact: (value: unknown) => Promise<unknown>, signal: AbortSignal): Promise<Outcome> {
  const { exit_code: exit } = result;
  if (result.truncated || Buffer.byteLength(result.stdout) > FUNCTION_LIMITS.stdout ||
    Buffer.byteLength(result.stderr) > FUNCTION_LIMITS.stderr) return functionFailure('output_limit');
  const log = result.stderr ? await redact(result.stderr) : '';
  if (typeof log !== 'string') return functionFailure('redaction_failed');
  const logs = log ? [clipUtf8(log, FUNCTION_LIMITS.stderr)] : [];
  signal.throwIfAborted();
  if (result.timed_out) return functionFailure('timeout', logs, exit);
  if (exit === 128) return functionFailure('policy_denied', logs, exit);
  if (exit !== 0 && exit !== 75) return functionFailure('process_exit', logs, exit);
  const envelope: unknown = (() => { try { return JSON.parse(result.stdout); } catch { return null; } })();
  if (!record(envelope) || Object.keys(envelope).length !== 1) return functionFailure('invalid_output', logs, exit);
  if (exit === 75) {
    const error = envelope.error;
    if (!record(error) || Object.keys(error).length !== 2 || error.code !== 'transient' || typeof error.message !== 'string') {
      return functionFailure('invalid_output', logs, exit);
    }
    const summary = await redact(error.message);
    return typeof summary === 'string' ? functionFailure('transient', logs, exit, clipUtf8(summary, 4096))
      : functionFailure('redaction_failed');
  }
  if (!record(envelope.outputs)) return functionFailure('invalid_output', logs, exit);
  const outputs = await redact(envelope.outputs);
  if (!record(outputs) || Buffer.byteLength(JSON.stringify({ outputs })) > FUNCTION_LIMITS.stdout ||
    !compileOutputSchema(schema)(outputs)) return functionFailure('invalid_output', logs, exit);
  return { status: 'succeeded', outputs, summary: '', logs, evidence: [], function: { protocol_version: FUNCTION_PROTOCOL, exit_code: exit } };
}

export async function executeFunction(ctx: ExecutionContext, claims: GrantClaims, clients: ReturnType<typeof workerClients>,
  localRedaction: Redaction): Promise<Outcome> {
  const target = claims.function;
  if (!target || ctx.kind !== 'function') return functionFailure('capability_mismatch');
  const remaining = Math.min(target.deadline_ms - Date.now(), claims.timeout_ms ?? FUNCTION_LIMITS.defaultTimeoutMs, FUNCTION_LIMITS.timeoutMs);
  if (remaining <= 0) return functionFailure('timeout');
  const wall = AbortSignal.timeout(remaining);
  const signal = AbortSignal.any([ctx.signal, wall]);
  let stage: 'artifact' | 'preparation' | 'sandbox' | { connection: string } = 'artifact';
  try {
    const artifact = await clients.functionArtifact(ctx.stepRunId, ctx.claim, signal);
    stage = 'preparation';
    if (typeof artifact?.source !== 'string' || !wellFormedUtf8(artifact.source) ||
        Buffer.byteLength(artifact.source) > FUNCTION_LIMITS.source || sourceDigest(artifact.source) !== target.code_digest) {
      return functionFailure('artifact_digest_mismatch');
    }
    const input = { inputs: artifact.inputs, operation: artifact.operation };
    const stdin = JSON.stringify(input);
    if (!validProcessInput(input) || !isDeepStrictEqual(input.operation, claims.operation ?? null) || (target.purpose.kind === 'draft_test' && input.operation !== null) ||
        Buffer.byteLength(stdin) > FUNCTION_LIMITS.stdin || !compileOutputSchema(artifact.input_schema)(input.inputs)) {
      return functionFailure('invalid_input');
    }
    compileOutputSchema(artifact.output_schema);
    const connections = Object.values(target.execution.connections);
    for (const binding of connections) {
      stage = { connection: binding.connection_id };
      await clients.request('vault', '/internal/release', { signal, timeoutMs: 25_000,
        body: { capability: ctx.capability(), credential_id: binding.connection_id, delivery: 'proxy' } });
    }
    stage = 'sandbox';
    const id = sandboxIdForClaim(claims);
    ctx.registerSandbox(id);
    const sandbox = await clients.request<CreateSandboxResponse>('sandbox-ctl', '/internal/functions', {
      body: { capability: ctx.capability(), source: artifact.source, stdin }, signal, timeoutMs: remaining,
    });
    if (sandbox.sandbox_id !== id) return functionFailure('sandbox_unavailable');
    ctx.sandboxStarted();
    const result = await clients.request<ExecResponse>('sandbox-ctl', `/internal/sandboxes/${id}/function`, {
      capability: ctx.capability(), signal, timeoutMs: remaining,
    });

    const redact = async (value: unknown) => {
      const clean = (entry: unknown) => redactValue(entry, localRedaction.redact, 0, true);
      if (!connections.length) return clean(value);
      const reply = await clients.request<{ value: unknown }>('gateway', '/internal/claims/redact', {
        body: { capability: ctx.capability(), step_run_id: ctx.stepRunId, role: 'tool', value }, signal,
      });
      if (!reply || !Object.hasOwn(reply, 'value')) throw new Error('redaction unavailable');
      return clean(reply.value);
    };
    try {
      return await functionResult(result, artifact.output_schema, redact, signal);
    } catch {
      ctx.signal.throwIfAborted();
      return functionFailure(wall.aborted ? 'timeout' : 'redaction_failed');
    }
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (wall.aborted) return functionFailure('timeout');
    if (typeof stage === 'object') {
      // InternalError.code is validated by the client. Never forward response text or exception messages.
      const code = error instanceof InternalError && error.code ? ` (${error.code})` : '';
      const detail = `Vault could not release connection ${stage.connection}${code}.`;
      // A refusal (4xx) is final. A vault outage or network error stays retryable.
      const refused = error instanceof InternalError && error.status >= 400 && error.status < 500;
      const failure = refused ? 'connection_unavailable' : 'transient';
      return functionFailure(failure, [detail], undefined, `${failure}: ${detail}`);
    }
    // A network error or 5xx fetching the artifact is retryable, as before. A refusal
    // (4xx) or a local failure (e.g. an uncompilable schema) will not change on retry.
    if (stage === 'artifact') {
      const retryable = !(error instanceof InternalError) || error.status >= 500 || error.status === 429;
      return functionFailure(retryable ? 'transient' : 'execution_failed');
    }
    if (stage === 'preparation') return functionFailure('execution_failed');
    if (error instanceof InternalError) {
      if (error.status === 402) return functionFailure('quota_exhausted');
      if (error.code === 'sandbox.exec_timeout') return functionFailure('timeout');
      if (error.code === 'sandbox.function_output_limit') return functionFailure('output_limit');
      if (error.code === 'sandbox.function_runtime_mismatch') return functionFailure('runtime_mismatch');
      if (error.code === 'sandbox.function_environment_retired') {
        const pin = target.execution.environment;
        return functionFailure('environment_retired', [], undefined,
          `Function Environment ${pin.environment_id} version ${pin.environment_version} is no longer available.`);
      }
      if (error.code === 'sandbox.image_not_approved' || error.code === 'sandbox.image_missing') return functionFailure('environment_unavailable');
    }
    return functionFailure('sandbox_unavailable');
  }
}
