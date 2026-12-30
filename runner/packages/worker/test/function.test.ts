import { FUNCTION_LIMITS, sourceDigest } from '@runbook/runner-shared/contracts/function';
import { claimExecutor } from '../src/execute.ts';
import { describe, expect, it, vi } from 'vitest';
import { InternalError } from '../src/clients.ts';
import { sandboxIdForClaim } from '@runbook/runner-shared/capability';
import { CoreError } from '@runbook/runner-shared/core-client';
import { parseExact } from '@runbook/runner-shared/exact-json';
import { executeFunction, functionResult } from '../src/function.ts';

describe('function process result', () => {
  const schema = { type: 'object', properties: { count: { type: 'integer' } }, required: ['count'], additionalProperties: false };
  const signal = new AbortController().signal;
  const redact = async (value: unknown) => value;

  it('validates redacted outputs and carries only bounded sanitized stderr', async () => {
    const result = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: 'token' }, schema,
      async (value) => value === 'token' ? '[REDACTED]' : value, signal);
    expect(result).toMatchObject({ status: 'succeeded', outputs: { count: 2 }, logs: ['[REDACTED]'] });
    const invalid = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":"2"}}', stderr: '' }, schema, redact, signal);
    expect(invalid).toMatchObject({ status: 'failed', outputs: {}, function: { failure: 'invalid_output' } });
    const masked = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: '' }, schema,
      async () => ({ count: 'masked' }), signal);
    expect(masked).toMatchObject({ status: 'failed', outputs: {}, function: { failure: 'output_redacted' } });
    // The sandbox controller redacted a credential pattern from stdout before the worker saw it.
    const scrubbed = await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: '', stdout_redacted: true },
      schema, redact, signal);
    expect(scrubbed).toMatchObject({ status: 'failed', outputs: {}, function: { failure: 'output_redacted' },
      summary: expect.stringMatching(/^output_redacted: /) });
    // An older sandbox controller sends no flag: not redacted.
    expect(await functionResult({ exit_code: 0, stdout: '{"outputs":{"count":2}}', stderr: '' }, schema, redact, signal))
      .toMatchObject({ status: 'succeeded' });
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
      return { exit_code: 0, stdout: '{"outputs":{"value":"checked"}}', stderr: 'sensitive' };
    }
    throw new Error('unexpected agent request');
  });
  const execute = claimExecutor(
    { runnerId: 'runner', groupId: 'group' } as never,
    { step, functionArtifact, request } as never,
    { verifyCapability: async () => capability as never },
    'unused-agent-image',
    { redaction: { redact: (value: string) => value.replaceAll('sensitive', '[REDACTED]') } as never },
  );
  const result = await execute({ stepRunId: 'step', kind: 'function', claim: { id: 'claim', generation: 1 },
    signal: new AbortController().signal, capability: () => 'signed',
    registerSandbox: (value) => { id = value; }, sandboxStarted: () => {} });
  expect(step).not.toHaveBeenCalled();
  expect(functionArtifact).toHaveBeenCalledOnce();
  expect(result).toMatchObject({ status: 'succeeded', outputs: { value: 'checked' }, logs: ['[REDACTED]'] });
});

describe('function startup failures', () => {
  const source = 'print(1)';
  const noDelay = [0, 0];
  /** Fails `times` calls to `failAt` with `error`, then answers normally. */
  const claims = {
    sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group',
    function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source),
      deadline_ms: Date.now() + 60_000, execution: { environment: { environment_id: 'builtin:python', environment_version: 7 },
        connections: { reader: { connection_id: 'cred_reader' } } } },
  };
  const execute = async (error: Error, failAt = 'vault', times = Infinity) => {
    let failures = 0;
    const fail = () => {
      if (failures >= times) return false;
      failures += 1;
      return true;
    };
    const request = vi.fn(async (service: string, path: string, init?: { body?: { value?: unknown } }) => {
      if (path.endsWith('/renew')) throw new InternalError(410, undefined, 'sandbox.retry_available');
      if (service === failAt && fail()) throw error;
      if (path === '/internal/functions') return { sandbox_id: sandboxIdForClaim(claims as never) };
      if (path.endsWith('/function')) return { exit_code: 0, stdout: '{"outputs":{}}', stderr: '' };
      if (path === '/internal/claims/redact') return { value: init?.body?.value };
      return {};
    });
    const functionArtifact = vi.fn(async () => {
      if (failAt === 'artifact' && fail()) throw error;
      return { source, inputs: {}, input_schema: { type: 'object' }, output_schema: { type: 'object' }, operation: null };
    });
    const result = await executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed', registerSandbox: vi.fn(),
      sandboxStarted: vi.fn(),
    } as never, claims as never, { functionArtifact, request } as never, { redact: (value: string) => value } as never, noDelay);
    expect(JSON.stringify(result)).not.toContain('sensitive');
    const calls = (service: string) => request.mock.calls.filter(([name]) => name === service).length;
    return { result, request, functionArtifact, calls };
  };

  it.each([[403, 'release.not_allowed'], [409, 'secret.not_set']] as const)(
    'identifies the connection and safe vault code on %i, without retrying', async (status, code) => {
      const { result, request } = await execute(new InternalError(status, undefined, code, undefined, 'sensitive'));
      expect(request).toHaveBeenCalledOnce();
      expect(result).toMatchObject({ status: 'failed', function: { failure: 'connection_unavailable' },
        summary: expect.stringContaining(`cred_reader (${code})`), logs: [expect.stringContaining(`cred_reader (${code})`)] });
    });

  it('releases connections together and names the one refused after the others settle', async () => {
    const names = ['a', 'b', 'c', 'd', 'e'];
    const many = structuredClone(claims) as typeof claims & { function: { execution: { connections: Record<string, { connection_id: string }> } } };
    many.function.execution.connections = Object.fromEntries(names.map((name) => [name, { connection_id: `cred_${name}` }])) as never;
    const open: string[] = [];
    let active = 0;
    let peak = 0;
    const request = vi.fn(async (_service: string, _path: string, init: { body: { credential_id: string } }) => {
      peak = Math.max(peak, ++active);
      const id = init.body.credential_id;
      await new Promise((resolve) => setTimeout(resolve, id === 'cred_b' ? 1 : 10));
      active -= 1;
      if (id === 'cred_b') throw new InternalError(403, undefined, 'release.not_allowed');
      open.push(id);
      return {};
    });
    const result = await executeFunction({ kind: 'function', signal: new AbortController().signal, capability: () => 'signed' } as never,
      many as never, { request, functionArtifact: async () => ({ source, inputs: {}, input_schema: { type: 'object' },
        output_schema: { type: 'object' }, operation: null }) } as never, { redact: (value: string) => value } as never, noDelay);
    expect(result.summary).toContain('cred_b (release.not_allowed)');
    expect(peak).toBe(4);
    expect(open).toEqual(['cred_a', 'cred_c', 'cred_d']);
  });

  it('reports a removed built-in pin as a terminal failure before execution', async () => {
    const { result, request } = await execute(new InternalError(403, undefined, 'sandbox.function_environment_retired'), 'sandbox-ctl');
    expect(request).toHaveBeenCalledTimes(2);
    expect(result).toMatchObject({ status: 'failed', function: { failure: 'environment_retired' },
      summary: 'Function Environment builtin:python version 7 is no longer available.' });
  });

  it('retries a vault outage, an artifact fetch error and a failed sandbox start within the claim', async () => {
    const outage = new InternalError(503, undefined, 'release.gateway_unavailable', undefined, 'sensitive');
    for (const [error, failAt] of [[outage, 'vault'], [new Error('sensitive'), 'artifact'],
      [new InternalError(503, undefined, 'sandbox.unavailable'), 'sandbox-ctl'], [new Error('sensitive'), 'sandbox-ctl']] as const) {
      const run = await execute(error, failAt, 2);
      expect(run.result, failAt).toMatchObject({ status: 'succeeded' });
      const tries = failAt === 'artifact' ? run.functionArtifact.mock.calls.length
        : failAt === 'vault' ? run.calls('vault') : run.request.mock.calls.filter(([, path]) => path === '/internal/functions').length;
      expect(tries, failAt).toBe(3);
    }
  });

  it('names what failed once the platform retries are spent; none of it is the author\'s transient', async () => {
    const vault = await execute(new InternalError(503, undefined, 'release.gateway_unavailable', undefined, 'sensitive'));
    expect(vault.calls('vault')).toBe(3);
    expect(vault.result).toMatchObject({ function: { failure: 'vault_unavailable' },
      summary: 'vault_unavailable: Vault could not release connection cred_reader (release.gateway_unavailable) after 3 tries.' });
    const artifact = await execute(new Error('sensitive'), 'artifact');
    expect(artifact.functionArtifact).toHaveBeenCalledTimes(3);
    expect(artifact.result).toMatchObject({ function: { failure: 'artifact_unavailable' },
      summary: expect.stringMatching(/^artifact_unavailable: The core did not return/) });
    const sandbox = await execute(new Error('sensitive'), 'sandbox-ctl');
    expect(sandbox.result).toMatchObject({ function: { failure: 'sandbox_unavailable' },
      summary: expect.stringMatching(/^sandbox_unavailable: The sandbox controller could not start/) });
    for (const { result } of [vault, artifact, sandbox]) expect(result.function).not.toHaveProperty('exit_code');
  });

  it('does not retry a refusal', async () => {
    const refused = await execute(new CoreError(403, 'claim.moved'), 'artifact');
    expect(refused.functionArtifact).toHaveBeenCalledOnce();
    expect(refused.result).toMatchObject({ function: { failure: 'execution_failed' },
      summary: 'execution_failed: The core refused the function\'s source and inputs (claim.moved).' });
    for (const failure of [new InternalError(503, undefined, 'sandbox.image_missing'), new InternalError(429),
      new InternalError(503, undefined, 'sandbox.unavailable', undefined, 'The cluster could not pull the sandbox image.')]) {
      const run = await execute(failure, 'sandbox-ctl', 1);
      expect(run.calls('sandbox-ctl')).toBe(1);
      expect(run.result.status).toBe('failed');
    }
    const quota = await execute(new InternalError(402, 'project', 'function_quota'), 'sandbox-ctl');
    expect(quota.request.mock.calls.filter(([, path]) => path === '/internal/functions')).toHaveLength(1);
    expect(quota.result).toMatchObject({ function: { failure: 'quota_exhausted' } });
    const used = await execute(new InternalError(409, undefined, 'sandbox.compute_hold_used'), 'sandbox-ctl');
    expect(used.request.mock.calls.filter(([, path]) => path === '/internal/functions')).toHaveLength(1);
    expect(used.result).toMatchObject({ function: { failure: 'sandbox_unavailable' },
      summary: expect.stringContaining('(sandbox.compute_hold_used)') });
  });

  it('reports the original controller failure when a retry finds the hold in use', async () => {
    const request = vi.fn().mockRejectedValueOnce(new InternalError(503, undefined, 'sandbox.unavailable'))
      .mockRejectedValueOnce(new InternalError(410, undefined, 'sandbox.retry_available'))
      .mockRejectedValueOnce(new InternalError(409, undefined, 'sandbox.compute_hold_used'));
    const result = await executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed',
      registerSandbox: vi.fn(), sandboxStarted: vi.fn(),
    } as never, { ...claims, function: { ...claims.function, execution: { connections: {} } } } as never,
    { request, functionArtifact: async () => ({ source, inputs: {}, input_schema: {}, output_schema: {}, operation: null }) } as never,
    { redact: (value: string) => value } as never, noDelay);
    expect(request).toHaveBeenCalledTimes(3);
    expect(result.summary).toContain('(sandbox.unavailable)');
    expect(result.summary).not.toContain('compute_hold_used');
  });

  it('checks a lost create response until connectivity returns and executes the function only once', async () => {
    vi.useFakeTimers();
    const calls: string[] = [];
    const now = Date.now();
    let id = '';
    const request = async (_service: string, path: string) => {
      calls.push(path);
      if (path === '/internal/functions') throw new TypeError('connection reset during start');
      if (path.endsWith('/renew')) {
        if (Date.now() - now < 12_000) throw new TypeError('connection refused');
        return;
      }
      if (path.endsWith('/function')) return { exit_code: 0, stdout: '{"outputs":{}}', stderr: '' };
      throw new Error('unexpected request');
    };
    try {
      const run = executeFunction({
        kind: 'function', signal: new AbortController().signal, capability: () => 'signed',
        registerSandbox: (value: string) => { id = value; }, sandboxStarted: vi.fn(),
      } as never, { ...claims, function: { ...claims.function, deadline_ms: now + 120_000, execution: { connections: {} } } } as never,
      { request, functionArtifact: async () => ({ source, inputs: {}, input_schema: {}, output_schema: {}, operation: null }) } as never,
      { redact: (value: string) => value } as never);
      await vi.advanceTimersByTimeAsync(20_000);
      await expect(run).resolves.toMatchObject({ status: 'succeeded' });
      expect(calls[0]).toBe('/internal/functions');
      expect(calls.length).toBeGreaterThan(4);
      expect(calls.slice(1, -1).every(path => path === `/internal/sandboxes/${id}/renew`)).toBe(true);
      expect(calls.at(-1)).toBe(`/internal/sandboxes/${id}/function`);
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports a sandbox lost while the function ran without retrying it', async () => {
    const request = vi.fn(async (_service: string, path: string) => {
      if (path === '/internal/functions') return { sandbox_id: sandboxIdForClaim(claims) };
      if (path.endsWith('/function')) throw new InternalError(503, undefined, 'sandbox.unavailable');
      return {};
    });
    const claims = {
      sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group',
      function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source), deadline_ms: Date.now() + 10_000,
        execution: { environment: { environment_id: 'builtin:python', environment_version: 7 }, connections: {} } },
    };
    const result = await executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed', registerSandbox: vi.fn(), sandboxStarted: vi.fn(),
    } as never, claims as never, {
      functionArtifact: async () => ({ source, inputs: {}, input_schema: { type: 'object' }, output_schema: { type: 'object' }, operation: null }),
      request,
    } as never, { redact: (value: string) => value } as never, noDelay);
    expect(request.mock.calls.filter(([, path]) => path.endsWith('/function'))).toHaveLength(1);
    expect(result).toMatchObject({ function: { failure: 'sandbox_lost' },
      summary: expect.stringMatching(/^sandbox_lost: .*may have partly run \(sandbox\.unavailable\)\.$/) });
  });
});

describe('function values', () => {
  const source = 'print(1)';
  const big = '1234567890123456789';
  const run = async (stdout: string, options: { connections?: boolean; inputs?: string; gateway?: (value: unknown) => unknown } = {}) => {
    const sent: Record<string, unknown>[] = [];
    const claims = {
      sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group',
      function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source), deadline_ms: Date.now() + 10_000,
        execution: { environment: { environment_id: 'builtin:python', environment_version: 7 },
          connections: options.connections ? { reader: { connection_id: 'cred_reader' } } : {} } },
    };
    const request = vi.fn(async (_service: string, path: string, init: { body?: Record<string, unknown> }) => {
      if (init.body) sent.push(JSON.parse(JSON.stringify(init.body)));
      if (path === '/internal/functions') return { sandbox_id: sandboxIdForClaim(claims as never) };
      if (path.endsWith('/function')) return { exit_code: 0, stdout, stderr: '' };
      if (path === '/internal/claims/redact') {
        // The gateway parses its body with JSON.parse, as the real one does.
        const value = JSON.parse(JSON.stringify(init.body!.value));
        return { value: options.gateway ? options.gateway(value) : value };
      }
      return {};
    });
    // The core gives every integer field 64-bit bounds, which an exact parse reads as bigints.
    const integer = '{"type":"integer","minimum":-9223372036854775808,"maximum":9223372036854775807}';
    const schema = `{"type":"object","properties":{"id":${integer}}}`;
    const artifact = parseExact(`{"source":${JSON.stringify(source)},"inputs":${options.inputs ?? '{}'},` +
      `"input_schema":${schema},"output_schema":${schema},"operation":null}`);
    const result = await executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed', registerSandbox: vi.fn(), sandboxStarted: vi.fn(),
    } as never, claims as never, { functionArtifact: async () => artifact, request } as never,
    { redact: (value: string) => value } as never, [0, 0]);
    return { result, sent, stdin: sent.find((body) => 'stdin' in body)?.stdin as string };
  };

  it('keeps integers past 2^53 exact from the artifact to stdin and from stdout to the report', async () => {
    for (const connections of [false, true]) {
      const { result, stdin } = await run(`{"outputs":{"id":${big}}}`, { connections, inputs: `{"id":${big}}` });
      expect(stdin).toBe(`{"inputs":{"id":${big}},"operation":null}`);
      expect(result.status).toBe('succeeded');
      // The report body is written with JSON.stringify, as the core client does.
      expect(JSON.stringify({ outputs: result.outputs })).toBe(`{"outputs":{"id":${big}}}`);
    }
  });

  it('fails a function whose output the gateway redacted', async () => {
    const { result } = await run('{"outputs":{"id":1,"note":"synthetic released value"}}', {
      connections: true, gateway: (value) => typeof value === 'object' && value !== null && 'note' in value
        ? { ...value, note: '[REDACTED]' } : value,
    });
    expect(result).toMatchObject({ status: 'failed', outputs: {}, function: { failure: 'output_redacted' },
      summary: expect.stringMatching(/^output_redacted: /) });
    expect(JSON.stringify(result)).not.toContain('synthetic released value');
  });

  it('fails a function whose output local redaction changed', async () => {
    const schema = { type: 'object' };
    const result = await functionResult({ exit_code: 0, stdout: '{"outputs":{"token":"sensitive"}}', stderr: '' }, schema,
      async (value) => JSON.parse(JSON.stringify(value).replaceAll('sensitive', '[REDACTED]')), new AbortController().signal);
    expect(result).toMatchObject({ status: 'failed', function: { failure: 'output_redacted' } });
  });
});

it('does not spend the step timeout waiting for a cold sandbox node', async () => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  const source = 'print(1)';
  const timeouts: number[] = [];
  const request = vi.fn(async (_service: string, path: string, options: { timeoutMs?: number; signal: AbortSignal }) => {
    if (options.timeoutMs) timeouts.push(options.timeoutMs);
    if (path === '/internal/functions') {
      // A cold node: the sandbox takes far longer than the 30s step timeout to start.
      await new Promise((resolve) => setTimeout(resolve, 150_000));
      options.signal.throwIfAborted();
      return { sandbox_id: id };
    }
    return { exit_code: 0, stdout: '{"outputs":{}}', stderr: '' };
  });
  let id = '';
  try {
    const running = executeFunction({
      kind: 'function', signal: new AbortController().signal, capability: () => 'signed', sandboxStarted: () => {},
      registerSandbox: (value: string) => { id = value; },
    } as never, {
      sub: 'step', claim_id: 'claim', generation: 1, runner_id: 'runner', group_id: 'group', timeout_ms: 30_000,
      function: { purpose: { kind: 'published' }, code_digest: sourceDigest(source),
        deadline_ms: Date.now() + 600_000, execution: { connections: {} } },
    } as never, {
      functionArtifact: async () => ({ source, inputs: {}, input_schema: { type: 'object' }, output_schema: { type: 'object' }, operation: null }),
      request,
    } as never, { redact: (value: string) => value } as never);
    await vi.advanceTimersByTimeAsync(150_000);
    await expect(running).resolves.toMatchObject({ status: 'succeeded' });
    expect(timeouts[0]).toBe(FUNCTION_LIMITS.provisionMs + 30_000);
  } finally {
    vi.useRealTimers();
  }
});
