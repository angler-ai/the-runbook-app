import { setTimeout as delay } from 'node:timers/promises';
import { isDeepStrictEqual } from 'node:util';
import type { ExecutionContext, Outcome } from '@runbook/runner-shared/agent/claim';
import { compileOutputSchema } from '@runbook/runner-shared/agent/output-schema';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import type { GrantClaims } from '@runbook/runner-shared/contracts/core';
import type { ExecResponse } from '@runbook/runner-shared/contracts/internal';
import {
  FUNCTION_LIMITS, FUNCTION_PROTOCOL, record, sourceDigest, validProcessInput, wellFormedUtf8, type FunctionFailure,
} from '@runbook/runner-shared/contracts/function';
import { CoreError } from '@runbook/runner-shared/core-client';
import {
  approximate, bigintsAsText, parseExact, restoreBigints, stringifyExact, toWire,
} from '@runbook/runner-shared/exact-json';
import { redactValue, type Redaction } from '@runbook/runner-shared/redact';
import { startSandbox } from './sandbox-start.ts';
import { clipUtf8 } from './evidence.ts';
import { InternalError, type workerClients } from './clients.ts';

/**
 * A platform failure before the function's code runs (the core's artifact
 * route, the vault) is retried here, inside the claim and
 * its deadline, without spending the author's `retry` budget. That budget is
 * for the author's own exit 75. Delays between the tries:
 */
export const PLATFORM_RETRY_DELAYS_MS: readonly number[] = [1_000, 3_000];

/** Connections released at the same time. The vault has a small database pool. */
const RELEASE_BATCH = 4;

export function functionFailure(failure: FunctionFailure, logs: string[] = [], exit_code?: number, summary: string = failure): Outcome {
  return {
    status: 'failed', outputs: {}, summary, logs, evidence: [],
    function: { protocol_version: FUNCTION_PROTOCOL, failure, ...(exit_code !== undefined && { exit_code }) },
  };
}

/** A failure with a one-sentence reason, also kept in the step's logs. */
const explained = (failure: FunctionFailure, reason: string) => functionFailure(failure, [reason], undefined, `${failure}: ${reason}`);

const httpStatus = (error: unknown) => error instanceof InternalError || error instanceof CoreError ? error.status : undefined;
// InternalError.code and CoreError.code are validated by their clients. Never forward response text or exception messages.
const httpCode = (error: unknown) => {
  const code = error instanceof InternalError ? error.code : error instanceof CoreError && error.code !== 'core.error' ? error.code : undefined;
  return code ? ` (${code})` : '';
};
/** A network error, a 5xx or a 429 can pass; any other refusal is final. */
const passing = (error: unknown) => {
  const status = httpStatus(error);
  return status === undefined || status >= 500 || status === 429;
};

async function withPlatformRetry<T>(call: () => Promise<T>, retryable: (error: unknown) => boolean,
  delays: readonly number[], signal: AbortSignal): Promise<T> {
  for (let attempt = 0; ; attempt++) {
    try {
      return await call();
    } catch (error) {
      if (attempt >= delays.length || signal.aborted || !retryable(error)) throw error;
      await delay(delays[attempt] ?? 0, undefined, { signal });
    }
  }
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
  // The launcher reserves 128 for a gateway refusal of an SDK request; user
  // code exiting 124 to 128 itself is reported as 1 (sandbox-ctl helper/exit.go).
  if (exit === 128) return functionFailure('policy_denied', logs, exit);
  if (exit !== 0 && exit !== 75) return functionFailure('process_exit', logs, exit);
  const envelope: unknown = (() => { try { return parseExact(result.stdout); } catch { return null; } })();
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
  if (!record(outputs)) return functionFailure('invalid_output', logs, exit);
  // A credential value in an output would reach later steps as redaction
  // text under a succeeded status. Fail as agent steps do, also when the
  // sandbox controller already redacted it from stdout.
  if (result.stdout_redacted === true || !isDeepStrictEqual(envelope.outputs, outputs)) {
    return functionFailure('output_redacted', logs, exit,
      'output_redacted: An output contained a value the runner redacts, such as a credential released to this step.');
  }
  if (Buffer.byteLength(stringifyExact({ outputs })) > FUNCTION_LIMITS.stdout ||
    !compileOutputSchema(schema)(approximate(outputs))) return functionFailure('invalid_output', logs, exit);
  // Integers past 2^53 stay exact in the report.
  return { status: 'succeeded', outputs: toWire(outputs) as Record<string, unknown>, summary: '', logs, evidence: [],
    function: { protocol_version: FUNCTION_PROTOCOL, exit_code: exit } };
}

export async function executeFunction(ctx: ExecutionContext, claims: GrantClaims, clients: ReturnType<typeof workerClients>,
  localRedaction: Redaction, delays?: readonly number[]): Promise<Outcome> {
  const retryDelaysMs = delays ?? PLATFORM_RETRY_DELAYS_MS;
  const target = claims.function;
  if (!target || ctx.kind !== 'function') return functionFailure('capability_mismatch');
  // The step's timeout is run time; waiting for a sandbox has its own bound
  // (see the sandbox controller). The core's signed deadline caps both.
  const remaining = Math.min(target.deadline_ms - Date.now(), FUNCTION_LIMITS.provisionMs +
    Math.min(claims.timeout_ms ?? FUNCTION_LIMITS.defaultTimeoutMs, FUNCTION_LIMITS.timeoutMs));
  if (remaining <= 0) return functionFailure('timeout');
  const wall = AbortSignal.timeout(remaining);
  const signal = AbortSignal.any([ctx.signal, wall]);
  const retry = <T>(call: () => Promise<T>, retryable: (error: unknown) => boolean) =>
    withPlatformRetry(call, retryable, retryDelaysMs, signal);
  let mark = performance.now();
  const timed = (phase: string) => {
    const now = performance.now();
    ctx.timed?.(phase, now - mark);
    mark = now;
  };
  let stage: 'artifact' | 'preparation' | 'sandbox' | 'execution' | { connection: string } = 'artifact';
  try {
    const artifact = await retry(() => clients.functionArtifact(ctx.stepRunId, ctx.claim, signal), passing);
    stage = 'preparation';
    if (typeof artifact?.source !== 'string' || !wellFormedUtf8(artifact.source) ||
        Buffer.byteLength(artifact.source) > FUNCTION_LIMITS.source || sourceDigest(artifact.source) !== target.code_digest) {
      return functionFailure('artifact_digest_mismatch');
    }
    const input = { inputs: artifact.inputs, operation: artifact.operation };
    const stdin = stringifyExact(input);
    // The artifact is read with exact integers, so a schema's 64-bit bounds
    // (every integer field has them) arrive as bigints, which Ajv rejects.
    // The schemas only ever check doubles (see approximate below).
    const inputSchema = approximate(artifact.input_schema);
    const outputSchema = approximate(artifact.output_schema);
    if (!validProcessInput(input) || !isDeepStrictEqual(input.operation, claims.operation ?? null) || (target.purpose.kind === 'draft_test' && input.operation !== null) ||
        Buffer.byteLength(stdin) > FUNCTION_LIMITS.stdin || !compileOutputSchema(inputSchema)(approximate(input.inputs))) {
      return functionFailure('invalid_input');
    }
    compileOutputSchema(outputSchema);
    timed('artifact');
    const connections = Object.values(target.execution.connections);
    for (let at = 0; at < connections.length; at += RELEASE_BATCH) {
      const batch = connections.slice(at, at + RELEASE_BATCH);
      // Every release settles before a failure ends the claim, so none starts after it.
      const released = await Promise.allSettled(batch.map((binding) =>
        retry(() => clients.request('vault', '/internal/release', { signal, timeoutMs: 25_000,
          body: { capability: ctx.capability(), credential_id: binding.connection_id, delivery: 'proxy' } }), passing)));
      const failed = released.findIndex(({ status }) => status === 'rejected');
      if (failed >= 0) {
        stage = { connection: batch[failed]!.connection_id };
        throw (released[failed] as PromiseRejectedResult).reason;
      }
    }
    timed('release');
    stage = 'sandbox';
    const id = sandboxIdForClaim(claims);
    ctx.registerSandbox(id);
    const sandbox = await startSandbox(clients, ctx.capability, id, '/internal/functions',
      { source: artifact.source, stdin }, signal, remaining, delays);
    signal.throwIfAborted();
    if (sandbox.sandbox_id !== id) {
      return explained('sandbox_unavailable', 'The sandbox controller answered for a different sandbox than this claim\'s.');
    }
    ctx.sandboxStarted();
    timed('sandbox');
    stage = 'execution';
    const result = await clients.request<ExecResponse>('sandbox-ctl', `/internal/sandboxes/${id}/function`, {
      capability: ctx.capability(), signal, timeoutMs: remaining,
    });
    timed('run');

    const redact = async (value: unknown) => {
      const clean = (entry: unknown) => redactValue(entry, localRedaction.redact, 0, true);
      if (!connections.length) return clean(value);
      // The gateway parses JSON numbers as doubles, so exact integers cross
      // it as text and come back where it left them unchanged.
      const reply = await clients.request<{ value: unknown }>('gateway', '/internal/claims/redact', {
        body: { capability: ctx.capability(), step_run_id: ctx.stepRunId, role: 'tool', value: bigintsAsText(value) }, signal,
      });
      if (!reply || !Object.hasOwn(reply, 'value')) throw new Error('redaction unavailable');
      return clean(restoreBigints(value, reply.value));
    };
    try {
      return await functionResult(result, outputSchema, redact, signal);
    } catch {
      ctx.signal.throwIfAborted();
      return functionFailure(wall.aborted ? 'timeout' : 'redaction_failed');
    }
  } catch (error) {
    ctx.signal.throwIfAborted();
    if (wall.aborted) return functionFailure('timeout');
    const code = httpCode(error);
    if (typeof stage === 'object') {
      const detail = `Vault could not release connection ${stage.connection}${code}`;
      // A refusal is final and names the connection. An outage outlasted the platform's retries.
      return passing(error)
        ? explained('vault_unavailable', `${detail} after ${retryDelaysMs.length + 1} tries.`)
        : explained('connection_unavailable', `${detail}.`);
    }
    if (stage === 'artifact') {
      return passing(error)
        ? explained('artifact_unavailable', `The core did not return the function's source and inputs${code} after ${retryDelaysMs.length + 1} tries.`)
        : explained('execution_failed', `The core refused the function's source and inputs${code}.`);
    }
    if (stage === 'preparation') return explained('execution_failed', 'The function\'s input or output schema could not be compiled.');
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
    if (stage === 'execution') {
      return explained('sandbox_lost', `The sandbox controller stopped answering while the function ran, so it may have partly run${code}.`);
    }
    const reason = error instanceof InternalError && error.reason ? ` ${error.reason}` : '';
    return explained('sandbox_unavailable', `The sandbox controller could not start the function's sandbox${code}.${reason}`);
  }
}
