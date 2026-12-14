import { sourceDigest } from '@runbook/runner-shared/contracts/function';
import { claimExecutor } from '../src/execute.ts';
import { describe, expect, it, vi } from 'vitest';
import { InternalError } from '../src/clients.ts';
import { executeFunction, functionResult } from '../src/function.ts';

describe('function process result', () => {
  const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false };
  const signal = new AbortController().signal;
  const redact = async (value: unknown) => value;

  it('validates redacted outputs and carries only bounded sanitized stderr', async () => {
    const result = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: 'token' }, schema,
      async (value) => value === 'token' ? '[REDACTED]' : value, signal);
    expect(result).toMatchObject({ status: 'succeeded', outputs: { count: 2 }, logs: ['[REDACTED]'] });
    const invalid = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: '' }, schema,
      async () => ({ count: 'masked' }), signal);
    expect(invalid).toMatchObject({ status: 'failed', outputs: {}, function: { failure: 'invalid_output' } });
  });

  it('requires exit 75 and an exact transient envelope to request retry', async () => {
    const stdout = '{"error":{"code":"transient","message":"try later"}}';
    expect(await functionResult({ exit_code: 75, stdout, stderr: '' }, schema, redact, signal))
      .toMatchObject({ status: 'failed', summary: 'try later', function: { failure: 'transient' } });
    expect(await functionResult({ exit_code: 1, stdout, stderr: '' }, schema, redact, signal))
      .toMatchObject({ status: 'failed', function: { failure: 'process_exit' } });
    expect(await functionResult({ exit_code: 75, stdout: stdout + '\n{}', stderr: '' }, schema, redact, signal))
      .toMatchObject({ status: 'failed', function: { failure: 'invalid_output' } });
  });
});

it('dispatches a signed function before agent hydration and reports sanitized output', async () => {
  const source = 'print(1)';
  const schema = { type: 'object', properties: { value: { type: 'string' } }, required: ['value'], additionalProperties: false };
  const capability = {
    sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group',
    function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source),
      deadline_ms: Date.now() + 10_000, execution: { connections: {} } },
  };
  const step = vi.fn(() => { throw new Error('agent hydration must not run'); });
  let id = '';
  const functionArtifact = vi.fn(async () => ({ source, inputs: {}, input_schema: { type: 'object' }, output_schema: schema, operation: null }));
  const request = vi.fn(async (_process: string, path: string) => {
    if (path === '/internal/functions') return { sandbox_id: id };
    if (path === `/internal/sandboxes/${id}/function`) {
      return { exit_code: 0, stdout: '{"outputs":{"value":"sensitive"}}', stderr: 'sensitive' };
    }
    throw new Error('unexpected agent request');
  });
  const execute = claimExecutor(
    { runnerId: 'runner', groupId: 'group' } as never,
    { step, functionArtifact, request } as never,
    { verifyCapability: async () => capability as never },
    'unused-agent-image',
    { redaction: { redact: (value: string) => value.replaceAll('sensitive', '[REDACTED]') } as never, installId: 'install' },
  );
  const result = await execute({ stepRunId: 'step', kind: 'function', claim: { id: 'claim', generation: 1 },
    signal: new AbortController().signal, capability: () => 'signed',
    registerSandbox: (value) => { id = value; }, sandboxStarted: () => {} });
  expect(step).not.toHaveBeenCalled();
  expect(functionArtifact).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ status: 'succeeded', outputs: { value: '[REDACTED]' }, logs: ['[REDACTED]'] });
});

describe('function startup failures', () => {
  const source = 'print(1)';
  const execute = async (error: Error, failAt = 'vault') => {
    const request = vi.fn(async (service: string) => {
      if (service === failAt) throw error;
      return {};
    });
    const result = await executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed', registerSandbox: vi.fn(),
    } as never, {
      sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group',
      function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source),
        deadline_ms: Date.now() + 10_000, execution: { environment: { environment_id: 'builtin:python', environment_version: 7 },
          connections: { reader: { connection_id: 'cred_reader' } } } },
    } as never, {
      functionArtifact: async () => {
        if (failAt === 'artifact') throw error;
        return { source, inputs: {}, input_schema: { type: 'object' }, output_schema: { type: 'object' }, operation: null };
      },
      request,
    } as never, {} as never);
    expect(JSON.stringify(result)).not.toContain('sensitive');
    return { result, request };
  };

  it.each([[403, 'release.not_allowed'], [409, 'secret.not_set']] as const)(
    'identifies the connection and safe vault code on %i', async (status, code) => {
      const { result, request } = await execute(new InternalError(status, undefined, code, undefined, 'sensitive'));
      expect(request).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: 'failed', function: { failure: 'connection_unavailable' },
        summary: expect.stringContaining(`cred_reader (${code})`), logs: [expect.stringContaining(`cred_reader (${code})`)] });
    });

  it('reports a removed built-in pin as a terminal failure before execution', async () => {
    const { result, request } = await execute(new InternalError(403, undefined, 'sandbox.function_environment_retired'), 'sandbox-ctl');
    expect(request).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'failed', function: { failure: 'environment_retired' },
      summary: 'Function Environment builtin:python version 7 is no longer available.' });
  });

  it('keeps vault outages and artifact errors retryable, apart from sandbox errors', async () => {
    const error = new Error('sensitive');
    const outage = await execute(error);
    expect(outage.result).toMatchObject({ function: { failure: 'transient' }, summary: expect.stringContaining('cred_reader') });
    expect((await execute(new InternalError(503, undefined, 'release.gateway_unavailable', undefined, 'sensitive'))).result.function?.failure)
      .toBe('transient');
    expect((await execute(error, 'artifact')).result.function?.failure).toBe('transient');
    expect((await execute(new InternalError(409, undefined, 'function.source_mismatch'), 'artifact')).result.function?.failure)
      .toBe('execution_failed');
    expect((await execute(error, 'sandbox-ctl')).result.function?.failure).toBe('sandbox_unavailable');
  });
});
