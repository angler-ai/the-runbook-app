import { workerFailure } from '../src/main.ts';
import { InternalError } from '../src/clients.ts';
import { CoreError } from '@runbook/runner-shared/core-client';
import { afterEach, expect, it, vi } from 'vitest';
import { admissionLoop, RunnerShutdown } from '@runbook/runner-shared/agent/admission';
import { runClaim } from '@runbook/runner-shared/agent/claim';

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

it('checks admission at startup, on a wake, and every thirty seconds', async () => {
  vi.useFakeTimers();
  const admit = vi.fn(async () => ({ items: [{ step_run_id: 'step', slot_id: 'slot' }] }));
  const run = vi.fn(async () => false);
  const worker = admissionLoop(1, admit, run, () => undefined);
  await vi.advanceTimersByTimeAsync(0);
  expect(admit).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(29_999);
  expect(admit).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  expect(admit).toHaveBeenCalledTimes(2);
  worker.wake();
  await vi.advanceTimersByTimeAsync(0);
  expect(admit).toHaveBeenCalledTimes(3);
  expect(admit).toHaveBeenCalledWith(1);
  expect(run).toHaveBeenCalledWith({ step_run_id: 'step', slot_id: 'slot' }, expect.any(AbortSignal));
  await worker.close();
});

it('coalesces wake requests during an admission outage and backs off with jitter', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const admit = vi.fn()
    .mockRejectedValueOnce(new Error('core unavailable'))
    .mockRejectedValueOnce(new Error('core unavailable'))
    .mockResolvedValue({ items: [] });
  const failure = vi.fn();
  const worker = admissionLoop(1, admit, async () => false, failure);
  try {
    await vi.advanceTimersByTimeAsync(0);
    expect(failure).toHaveBeenCalledWith(expect.objectContaining({ message: 'core unavailable' }));
    for (let i = 0; i < 10; i++) worker.wake();
    await vi.advanceTimersByTimeAsync(1499);
    expect(admit).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(admit).toHaveBeenCalledTimes(2);
    worker.wake();
    await vi.advanceTimersByTimeAsync(2999);
    expect(admit).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(1);
    expect(admit).toHaveBeenCalledTimes(3);
  } finally {
    await worker.close();
  }
});

it('drains on close: stops admitting and lets running work finish', async () => {
  const admit = vi.fn(async () => ({ items: [{ step_run_id: 'step', slot_id: 'slot' }] }));
  let finish!: () => void;
  let signal!: AbortSignal;
  const run = vi.fn((_item: unknown, shutdown: AbortSignal) => {
    signal = shutdown;
    return new Promise<boolean>((resolve) => { finish = () => resolve(true); });
  });
  const worker = admissionLoop(2, admit, run, () => undefined);
  await vi.waitFor(() => expect(run).toHaveBeenCalledTimes(1));
  admit.mockResolvedValue({ items: [] });
  const closed = worker.close({ graceMs: 60_000 });
  worker.wake();
  await new Promise((resolve) => setTimeout(resolve, 10));
  expect(admit).toHaveBeenCalledTimes(1);
  expect(signal.aborted).toBe(false);
  expect(worker.running()).toBe(1);
  finish();
  await closed;
  expect(signal.aborted).toBe(true);
  expect(admit).toHaveBeenCalledTimes(1);
});

it('stops work that outlives the drain grace with a shutdown reason', async () => {
  vi.useFakeTimers();
  const admit = vi.fn(async () => ({ items: [{ step_run_id: 'step', slot_id: 'slot' }] }));
  let signal!: AbortSignal;
  const run = vi.fn((_item: unknown, shutdown: AbortSignal) => {
    signal = shutdown;
    return new Promise<boolean>((resolve) => shutdown.addEventListener('abort', () => resolve(false), { once: true }));
  });
  const expired = vi.fn();
  const worker = admissionLoop(1, admit, run, () => undefined);
  await vi.advanceTimersByTimeAsync(0);
  const closed = worker.close({ graceMs: 5_000, onGraceExpired: expired });
  await vi.advanceTimersByTimeAsync(4_999);
  expect(signal.aborted).toBe(false);
  await vi.advanceTimersByTimeAsync(1);
  await closed;
  expect(expired).toHaveBeenCalledExactlyOnceWith(1);
  expect(signal.reason).toBeInstanceOf(RunnerShutdown);
  expect(signal.reason).toMatchObject({ code: 'runner.shutdown' });
});

it('hands back a slot admitted while the loop is stopping without starting it', async () => {
  let answer!: (value: { items: { step_run_id: string; slot_id: string }[] }) => void;
  const admit = vi.fn(() => new Promise<{ items: { step_run_id: string; slot_id: string }[] }>((resolve) => { answer = resolve; }));
  const signals: AbortSignal[] = [];
  const run = vi.fn(async (_item: unknown, shutdown: AbortSignal) => { signals.push(shutdown); return false; });
  const worker = admissionLoop(1, admit, run, () => undefined);
  await vi.waitFor(() => expect(admit).toHaveBeenCalledTimes(1));
  const closed = worker.close({ graceMs: 60_000 });
  answer({ items: [{ step_run_id: 'late', slot_id: 'late-slot' }] });
  await closed;
  expect(run).toHaveBeenCalledTimes(1);
  expect(signals[0]!.aborted).toBe(true);
});

it('logs why a claim was handed back when the runner shuts down mid-step', async () => {
  const f = fixture();
  const logs = vi.fn(async (_step: string, _claim: unknown, lines: string[]) => { f.calls.push(`core.logs:${lines.join()}`); });
  const shutdown = new AbortController();
  const running = runClaim({ step_run_id: 'step', slot_id: 'slot' }, { ...f.deps, logs }, shutdown.signal);
  await vi.waitFor(() => expect(f.calls).toContain('vault.capability'));
  shutdown.abort(new RunnerShutdown());
  await expect(running).resolves.toBe(false);
  const logged = f.calls.findIndex((call) => call.startsWith('core.logs:runner.shutdown: '));
  expect(logged).toBeGreaterThan(-1);
  expect(f.calls.indexOf('core.release')).toBeGreaterThan(logged);
  expect(f.calls.at(-1)).toBe('slot.release');
});

it('does not write a shutdown log when a claim ends for another reason', async () => {
  const f = fixture(true);
  const logs = vi.fn(async () => undefined);
  await expect(runClaim({ step_run_id: 'step', slot_id: 'slot' }, { ...f.deps, logs }, new AbortController().signal)).resolves.toBe(false);
  expect(logs).not.toHaveBeenCalled();
});

function fixture(refused = false) {
  const calls: string[] = [];
  let sandboxRunning = false;
  const release = vi.fn(async () => { expect(sandboxRunning).toBe(false); calls.push('slot.release'); });
  const refresh = vi.fn(async () => { calls.push('slot.heartbeat'); });
  const heartbeat = vi.fn(async () => {
    calls.push('core.heartbeat');
    if (heartbeat.mock.calls.length === 2) throw new CoreError(409, 'claim.stale_generation');
  });
  const deps: Parameters<typeof runClaim>[1] = {
    claim: async () => {
      calls.push('core.claim');
      if (refused) throw new Error('already claimed');
      return { id: 'claim', generation: 1 };
    },
    heartbeat, refresh, release,
    capability: async () => { calls.push('vault.capability'); return { token: 'fixture-grant', expiresAt: Date.now() + 600_000 }; },
    renewSandbox: async () => { calls.push('sandbox.renew'); },
    destroySandbox: async () => { sandboxRunning = false; calls.push('sandbox.destroy'); },
    report: async () => { calls.push('core.report'); },
    abandon: async () => { calls.push('core.release'); },
    async execute(ctx) {
      sandboxRunning = true;
      ctx.registerSandbox('sandbox');
      ctx.sandboxStarted();
      await new Promise<void>((resolve) => ctx.signal.addEventListener('abort', () => resolve(), { once: true }));
      calls.push('loop.aborted');
      return { status: 'failed', evidence: [], logs: [], outputs: {} };
    },
    heartbeatMs: 1000,
  };
  const run = () => runClaim({ step_run_id: 'step', slot_id: 'slot' }, deps, new AbortController().signal);
  return { calls, run, release, refresh, deps, heartbeat };
}

it('retries a transient slot release error', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.claim = async () => { throw new Error('claim unavailable'); };
  f.release.mockRejectedValueOnce(new Error('scheduler restarting'));
  const running = f.run();
  const assertion = expect(running).resolves.toBe(false);
  await vi.advanceTimersByTimeAsync(1000);
  await assertion;
  expect(f.release).toHaveBeenCalledTimes(2);
});

it('failed_claim_releases_slot', async () => {
  const f = fixture(true);
  await expect(f.run()).resolves.toBe(false);
  expect(f.calls).toEqual(['core.claim', 'slot.release']);
});

it('heartbeats the same claim throughout a two-minute function start before renewing the listener', async () => {
  vi.useFakeTimers();
  const { deps } = fixture();
  const claim = { id: 'claim', generation: 1 };
  const heartbeat = vi.fn(async () => {});
  const renew = vi.fn(async () => {});
  let issued = 0;
  const deadline = Date.now() + 300_000;
  const running = runClaim({ step_run_id: 'step', slot_id: 'slot', kind: 'function' }, {
    ...deps, heartbeat, heartbeatMs: 10_000, renewSandbox: renew,
    capability: async () => ({ token: `token-${++issued}`, expiresAt: deadline }),
    async execute(ctx) {
      ctx.registerSandbox('sandbox');
      await new Promise((resolve) => setTimeout(resolve, 120_000));
      ctx.sandboxStarted();
      await new Promise((resolve) => setTimeout(resolve, 11_000));
      return { status: 'succeeded', outputs: {}, evidence: [], logs: [], function: { protocol_version: 1, exit_code: 0 } };
    },
  }, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(119_999);
  expect(heartbeat).toHaveBeenCalledTimes(11);
  expect(heartbeat).toHaveBeenLastCalledWith('step', claim, expect.any(AbortSignal));
  expect(renew).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(11_001);
  await expect(running).resolves.toBe(true);
  expect(renew).toHaveBeenLastCalledWith('sandbox', 'token-14', expect.any(AbortSignal));
});

it('heartbeats_while_running_and_stops_on_lease_loss', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const running = f.run();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.calls).toContain('sandbox.renew');
  await vi.advanceTimersByTimeAsync(1000);
  await expect(running).resolves.toBe(false);
  expect(f.calls).toEqual([
    'core.claim', 'vault.capability', 'slot.heartbeat', 'core.heartbeat', 'vault.capability',
    'slot.heartbeat', 'sandbox.renew', 'core.heartbeat', 'loop.aborted', 'sandbox.destroy', 'slot.release',
  ]);
  await vi.advanceTimersByTimeAsync(60_000);
  expect(f.refresh).toHaveBeenCalledTimes(2);
});

it('stops a held step and releases its claim when the gateway loses the listener', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.renewSandbox = async () => {
    throw Object.assign(new Error('sandbox unavailable'), { code: 'sandbox.gone' });
  };
  const running = f.run();
  try {
    await vi.advanceTimersByTimeAsync(1000);
    expect(f.calls.slice(-4)).toEqual(['loop.aborted', 'sandbox.destroy', 'core.release', 'slot.release']);
    expect(f.calls).not.toContain('core.report');
    expect(f.heartbeat).toHaveBeenCalledOnce();
  } finally {
    await vi.advanceTimersByTimeAsync(1000);
    await running;
  }
});

it('cost_reported_on_step_report after sandbox removal', async () => {
  const calls: string[] = [];
  const { workerClients } = await import('../src/clients.ts');
  const { loadConfig } = await import('@runbook/runner-shared/config');
  const token = 't'.repeat(32);
  const config = loadConfig('worker', {
    RUNNER_ROLE: 'worker', RUNNER_ID: 'r', RUNNER_GROUP_ID: 'g', CORE_URL: 'https://core.fixture',
    CORE_CLAIM_TOKEN: token, RUNNER_DATABASE_URL: 'postgres://localhost/runbook',
    API_URL: 'https://api.fixture', VAULT_URL: 'https://vault.fixture', GATEWAY_URL: 'https://gateway.fixture',
    SANDBOX_CTL_URL: 'https://sandbox.fixture', RUNNER_TOKEN_API_WORKER: token, RUNNER_TOKEN_WORKER_API: token,
    RUNNER_TOKEN_WORKER_VAULT: token, RUNNER_TOKEN_WORKER_GATEWAY: token, RUNNER_TOKEN_WORKER_SANDBOXCTL: token,
  });
  const expected = { model_usd: 0.1, compute_usd: 0.02, input_tokens: 30, output_tokens: 10, cached_tokens: 4 };
  let report: unknown;
  const fetcher: typeof fetch = async (input, init) => {
    const req = new Request(input, init);
    const path = new URL(req.url).pathname;
    calls.push(path);
    if (path.endsWith('/claim')) {
      expect(req.headers.get('idempotency-key')).toBeTruthy();
      expect(await req.json()).toMatchObject({ actor: { kind: 'agent', agent_name: 'r' } });
      return Response.json({ id: 'held', generation: 2 });
    }
    if (path.endsWith('/capability')) return Response.json({ capability: 'grant', expires_at: new Date(Date.now() + 600_000).toISOString() });
    if (path.endsWith('/cost')) return Response.json(expected);
    if (path.endsWith('/report')) report = await req.json();
    return new Response(null, { status: 204 });
  };
  const clients = workerClients(config, fetcher);
  expect(await runClaim({ step_run_id: 'step', slot_id: 'slot' }, {
    ...clients,
    async execute(ctx) {
      ctx.registerSandbox('sandbox');
      ctx.sandboxStarted();
      return { status: 'succeeded', evidence: [], logs: [], outputs: {} };
    },
  }, new AbortController().signal)).toBe(true);
  expect(calls).toEqual([
    '/v1/step-runs/step/claim', '/internal/capability', '/internal/slots/slot/heartbeat',
    '/internal/sandboxes/sandbox', '/internal/slots/slot/cost', '/v1/step-runs/step/report', '/internal/end-claim', '/internal/slots/slot/release',
  ]);
  expect(report).toMatchObject({ cost: expected, claim: { id: 'held', generation: 2 } });
});

it('retries reporting the same completed outcome when cost and first report fail', async () => {
  vi.useFakeTimers();
  const execute = vi.fn(async () => ({
    status: 'succeeded' as const, evidence: [], logs: [], outputs: {},
  }));
  const report = vi.fn<Parameters<typeof runClaim>[1]['report']>()
    .mockRejectedValueOnce(new Error('temporary failure')).mockResolvedValue(undefined);
  const abandon = vi.fn(async () => undefined);
  const release = vi.fn(async () => undefined);
  const shutdown = new AbortController();
  const run = runClaim({ step_run_id: 'step', slot_id: 'slot' }, {
    claim: async () => ({ id: 'held', generation: 1 }),
    heartbeat: async () => undefined, capability: async () => ({ token: 'grant', expiresAt: Date.now() + 600_000 }),
    refresh: async () => undefined, renewSandbox: async () => undefined,
    destroySandbox: async () => undefined,
    cost: async () => { throw new Error('cost unavailable'); },
    execute, report, abandon, release,
  }, shutdown.signal);
  await vi.advanceTimersByTimeAsync(0);
  expect(report).toHaveBeenCalledOnce();
  shutdown.abort();
  await vi.advanceTimersByTimeAsync(2000);
  await expect(run).resolves.toBe(true);
  expect(execute).toHaveBeenCalledTimes(1);
  expect(report).toHaveBeenCalledTimes(2);
  expect(report.mock.calls[0]?.[2]).toEqual(await execute.mock.results[0]?.value);
  expect(report.mock.calls[0]?.[4]).toBeTruthy();
  expect(report.mock.calls[1]?.[4]).toBe(report.mock.calls[0]?.[4]);
  expect(abandon).not.toHaveBeenCalled();
  expect(release).toHaveBeenCalledTimes(1);
});

it('a transient heartbeat failure leaves the claim running until a retry', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.heartbeat.mockReset()
    .mockRejectedValueOnce(new Error('temporarily unavailable'))
    .mockResolvedValueOnce(undefined)
    .mockRejectedValueOnce(new CoreError(409, 'claim.stale_generation'));
  const running = f.run();
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.calls).not.toContain('loop.aborted');
  await vi.advanceTimersByTimeAsync(1000);
  expect(f.refresh).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(1000);
  await expect(running).resolves.toBe(false);
  expect(f.release).toHaveBeenCalledOnce();
});

it('leaves slot release to the reaper when repeated sandbox deletion fails', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.execute = async (ctx) => {
    ctx.registerSandbox('sandbox');
    ctx.sandboxStarted();
    return { status: 'succeeded', evidence: [], logs: [], outputs: {} };
  };
  const failure = vi.fn();
  f.deps.onSandboxTeardownFailure = failure;
  const error = new InternalError(503, undefined, 'sandbox.ledger_unavailable', undefined, 'secret response', 'sandbox-ctl');
  const destroy = vi.fn(async () => { throw error; });
  f.deps.destroySandbox = destroy;
  const running = f.run();
  await vi.advanceTimersByTimeAsync(2000);
  await expect(running).resolves.toBe(true);
  expect(destroy).toHaveBeenCalledTimes(6);
  expect(failure).toHaveBeenCalledWith(error);
  expect(workerFailure(error)).toMatchObject({ code: 'sandbox.ledger_unavailable', status: 503, reason: 'sandbox-ctl request failed with HTTP 503' });
  expect(JSON.stringify(workerFailure(new Error('secret response')))).not.toContain('secret response');
  expect(f.release).not.toHaveBeenCalled();
  expect(f.calls).toContain('core.report');
  expect(f.calls).not.toContain('core.release');
});

it('stops retrying near the last valid lease deadline when the core stays unavailable', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.capability = async () => ({ token: 'grant', expiresAt: Date.now() + 3500 });
  f.heartbeat.mockReset().mockRejectedValue(new Error('temporarily unavailable'));
  const running = f.run();
  await vi.advanceTimersByTimeAsync(2999);
  expect(f.calls).not.toContain('loop.aborted');
  await vi.advanceTimersByTimeAsync(1);
  await expect(running).resolves.toBe(false);
  expect(f.heartbeat).toHaveBeenCalledTimes(2);
  expect(f.release).toHaveBeenCalledOnce();
});

it('reaps a revoked decision lease mid-turn without posting a decision or an abstention', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.finishDecision = vi.fn(async () => undefined);
  const running = runClaim({ kind: 'decision', step_run_id: 'step', slot_id: 'slot' }, f.deps, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(2000);
  await expect(running).resolves.toBe(false);
  expect(f.calls.slice(-4)).toEqual(['core.heartbeat', 'loop.aborted', 'sandbox.destroy', 'slot.release']);
  expect(f.deps.finishDecision).not.toHaveBeenCalled();
  expect(f.calls).not.toContain('core.report');
});

it('treats approval.not_open as a finished race without retrying or sending a task report', async () => {
  const f = fixture();
  f.deps.execute = async (ctx) => {
    expect(ctx.kind).toBe('decision');
    return { status: 'succeeded', evidence: [], logs: [], outputs: {},
      decision: { option: 'hold', comment: 'Evidence [call 1]', evidence: ['[call 1]'] } };
  };
  f.deps.finishDecision = vi.fn(async () => { throw new CoreError(409, 'approval.not_open'); });
  await expect(runClaim({ kind: 'decision', step_run_id: 'step', slot_id: 'slot' }, f.deps, new AbortController().signal))
    .resolves.toBe(true);
  expect(f.deps.finishDecision).toHaveBeenCalledTimes(1);
  expect(f.calls).not.toContain('core.report');
  expect(f.release).toHaveBeenCalledTimes(1);
});

it('records a rejected decision as an abstention on the same lease', async () => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
  const f = fixture();
  f.deps.execute = vi.fn(async () => ({
    status: 'succeeded' as const, evidence: [], logs: [], outputs: {},
    decision: { option: 'hold', comment: 'Evidence', evidence: ['[call 1]'] },
  }));
  const finishDecision = vi.fn<NonNullable<typeof f.deps.finishDecision>>()
    .mockRejectedValueOnce(new CoreError(422, 'approval.invalid_evidence'))
    .mockResolvedValue(undefined);
  f.deps.finishDecision = finishDecision;
  const running = runClaim({ kind: 'decision', step_run_id: 'step', slot_id: 'slot' }, f.deps, new AbortController().signal);
  await vi.advanceTimersByTimeAsync(749);
  expect(finishDecision).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(1);
  await expect(running).resolves.toBe(true);
  expect(finishDecision).toHaveBeenCalledTimes(2);
  expect(finishDecision.mock.calls[1]?.[1]).toEqual(finishDecision.mock.calls[0]?.[1]);
  expect(finishDecision.mock.calls[1]?.[2].decision).toEqual({ reason: 'The runner decision was rejected. Waiting for a person.' });
  expect(finishDecision.mock.calls[1]?.[4]).not.toEqual(finishDecision.mock.calls[0]?.[4]);
  expect(f.deps.execute).toHaveBeenCalledOnce();
});

// Release gate 2026-11-21: a report the core refuses for good (a 422 such as
// evidence.invalid_url) was retried every second forever, holding the claim
// and renewing grants for a step that could never finish.
it('sends one minimal failed report when the core refuses a report for good', async () => {
  vi.useFakeTimers();
  const f = fixture();
  const reports: unknown[] = [];
  f.deps.heartbeat = async () => {};
  f.deps.execute = async () => ({ status: 'succeeded', summary: 'done', outputs: { ok: true },
    evidence: ['http://core.example/transcript'], logs: ['excerpt'] });
  f.deps.report = async (_step, _claim, outcome) => {
    reports.push(outcome);
    if (reports.length === 1) throw new CoreError(422, 'evidence.invalid_url');
  };
  const running = f.run();
  await vi.advanceTimersByTimeAsync(5000);
  await expect(running).resolves.toBe(true);
  expect(reports).toHaveLength(2);
  expect(reports[1]).toEqual({ status: 'failed', summary: 'report_rejected:evidence.invalid_url',
    outputs: {}, evidence: [], logs: [] });
});

it('stops when the minimal failed report is refused too', async () => {
  vi.useFakeTimers();
  const f = fixture();
  f.deps.heartbeat = async () => {};
  f.deps.execute = async () => ({ status: 'failed', outputs: {}, evidence: [], logs: [] });
  const report = vi.fn(async () => { throw new CoreError(422, 'request.invalid'); });
  f.deps.report = report;
  const running = f.run();
  await vi.advanceTimersByTimeAsync(5000);
  await expect(running).resolves.toBe(false);
  expect(report).toHaveBeenCalledTimes(2);
  expect(f.calls).toContain('slot.release');
});

it('releases an ambiguous function claim for operator resolution without sending a fallback report', async () => {
  const { deps, calls } = fixture();
  const report = vi.fn(async () => { throw new CoreError(409, 'receipt.outcome_unknown'); });
  deps.report = report;
  deps.execute = async (ctx) => {
    ctx.registerSandbox('sandbox');
    ctx.sandboxStarted();
    return { status: 'failed', evidence: [], logs: [], outputs: {},
      function: { protocol_version: 1, failure: 'process_exit' } };
  };
  expect(await runClaim({ step_run_id: 'step', slot_id: 'slot', kind: 'function' },
    deps, new AbortController().signal)).toBe(false);
  expect(report).toHaveBeenCalledTimes(1);
  expect(calls.slice(-3)).toEqual(['sandbox.destroy', 'core.release', 'slot.release']);
});

it.each(['sr_step', 'inv_job'])('returns the slot and polls capacity without a failed attempt for %s', async (step) => {
  vi.useFakeTimers();
  const f = fixture();
  const failure = vi.fn();
  const claim = vi.fn().mockRejectedValue(new CoreError(409, 'function.capacity'));
  const worker = admissionLoop(1, async () => ({ items: [{ step_run_id: step, slot_id: 's', kind: 'function' as const }] }),
    (item, signal) => runClaim(item, { ...f.deps, claim, onCapacityWait: worker.capacityWait }, signal), failure);
  await vi.advanceTimersByTimeAsync(4_000);
  expect(claim).toHaveBeenCalledTimes(3);
  expect(f.calls).toEqual(['slot.release', 'slot.release', 'slot.release']);
  expect(failure).not.toHaveBeenCalled();
  await worker.close();
});

function deferred() {
  let resolve = () => {};
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

it('reports a succeeded function while its sandbox closes, and keeps the slot until it has', async () => {
  const f = fixture();
  const gone = deferred();
  const ended = deferred();
  const cost = vi.fn(async () => ({}) as never);
  const reported = deferred();
  let timings: Record<string, number> | undefined;
  const running = runClaim({ step_run_id: 'step', slot_id: 'slot', kind: 'function' }, { ...f.deps, cost,
    destroySandbox: async () => { f.calls.push('sandbox.destroy'); await gone.promise; f.calls.push('sandbox.gone'); },
    endClaim: async () => { f.calls.push('vault.end'); await ended.promise; f.calls.push('vault.ended'); },
    release: async () => { f.calls.push('slot.release'); },
    onReported: () => { f.calls.push('wake'); reported.resolve(); },
    onTimings: (phases) => { timings = phases; },
    async execute(ctx) {
      ctx.registerSandbox('sandbox');
      ctx.sandboxStarted();
      return { status: 'succeeded', outputs: {}, evidence: [], logs: [], function: { protocol_version: 1, exit_code: 0 } };
    },
  }, new AbortController().signal);
  await reported.promise;
  await vi.waitFor(() => expect(f.calls).toContain('vault.end'));
  expect(f.calls.slice(3)).toEqual(['sandbox.destroy', 'core.report', 'wake', 'vault.end']);
  ended.resolve();
  await vi.waitFor(() => expect(f.calls).toContain('vault.ended'));
  expect(f.calls).not.toContain('slot.release');
  gone.resolve();
  await expect(running).resolves.toBe(true);
  expect(f.calls.slice(-2)).toEqual(['sandbox.gone', 'slot.release']);
  // Asking for the cost closes metering; the slot's release sends it instead.
  expect(cost).not.toHaveBeenCalled();
  expect(Object.keys(timings!)).toEqual(['claim_ms', 'execute_ms', 'report_ms', 'close_ms', 'total_ms']);
});

it.each([['function', 'failed', 'step'], ['step', 'succeeded', 'step'],
  ['function', 'succeeded', 'sr_00000000001234567890123456']] as const)(
  'waits for the sandbox to go before it reports a %s that %s as %s', async (kind, status, step) => {
    const f = fixture();
    await expect(runClaim({ step_run_id: step, slot_id: 'slot', kind }, { ...f.deps,
      destroySandbox: async () => { await new Promise((resolve) => setTimeout(resolve, 5)); f.calls.push('sandbox.gone'); },
      release: async () => { f.calls.push('slot.release'); },
      async execute(ctx) {
        ctx.registerSandbox('sandbox');
        return { status, outputs: {}, evidence: [], logs: [] };
      },
    }, new AbortController().signal)).resolves.toBe(true);
    expect(f.calls.slice(-3)).toEqual(['sandbox.gone', 'core.report', 'slot.release']);
  });

it('admits the next step as soon as one is reported', async () => {
  const f = fixture();
  const gone = deferred();
  const queue = [{ step_run_id: 'one', slot_id: 'a', kind: 'function' as const }];
  const admit = vi.fn(async () => ({ items: queue.splice(0) }));
  const started: string[] = [];
  const worker = admissionLoop(2, admit, (item, signal) => runClaim(item, { ...f.deps,
    destroySandbox: () => gone.promise, release: async () => {}, onReported: worker.wake,
    report: async (step) => { if (step === 'one') queue.push({ step_run_id: 'two', slot_id: 'b', kind: 'function' }); },
    async execute(ctx) {
      started.push(ctx.stepRunId);
      ctx.registerSandbox(ctx.stepRunId);
      return { status: 'succeeded', outputs: {}, evidence: [], logs: [] };
    },
  }, signal), () => undefined);
  try {
    await vi.waitFor(() => expect(started).toEqual(['one', 'two']));
    // The first step still occupies the worker.
    expect(admit).toHaveBeenNthCalledWith(2, 1);
  } finally {
    gone.resolve();
    await worker.close();
  }
});
