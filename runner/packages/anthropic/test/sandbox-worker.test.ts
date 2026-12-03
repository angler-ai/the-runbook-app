// SDK 1.16.0 builder check: WorkPoller polls and acks with the environment
// key. EnvironmentWorker decodes the URL-safe base64 work secret and prefers
// its sessions_token (falling back to the environment key) for item calls.
// SessionToolRunner accepts that scoped client and uses it to post user.tool_result.
import Anthropic from '@anthropic-ai/sdk';
import { betaAgentToolset20260401 } from '@anthropic-ai/sdk/tools/agent-toolset/node';
import { captureLogs } from '@runbook/runner-shared/log';
import childProcess from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import type { SandboxExec } from '../src/sandbox-worker/exec-contract.ts';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { serveWork, coordinatorRequest } from '../src/sandbox-worker/main.ts';
import { sandboxToolset } from '../src/sandbox-worker/tools.ts';
import { sdkWorkSource } from '../src/sandbox-worker/work-source.ts';
import { FakeManagedAgents, type FakeTurn } from '../test-utils/fake-ma.ts';

let ma: FakeManagedAgents;
let baseURL: string;
beforeEach(async () => {
  ma = new FakeManagedAgents();
  baseURL = await ma.start();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await ma.stop();
});

async function harness(turns: FakeTurn[] = []) {
  const environmentKey = randomUUID();
  const auth: { path: string; method: string; authorization: string | null }[] = [];
  const client = new Anthropic({ baseURL, authToken: environmentKey, logLevel: 'off', maxRetries: 0,
    fetch: (input, init) => {
      auth.push({ path: new URL(String(input)).pathname, method: init?.method ?? '',
        authorization: new Headers(init?.headers).get('authorization') });
      return fetch(input, init);
    } });
  const agent = await client.beta.agents.create({ name: 'test agent', model: 'claude-sonnet-5-5' });
  const environment = await client.beta.environments.create({ name: 'test', config: { type: 'self_hosted' } });
  ma.script('*', turns);
  const session = await client.beta.sessions.create({ agent: agent.id, environment_id: environment.id,
    initial_events: [{ type: 'user.message', content: [{ type: 'text', text: 'test' }] }] });
  const source = sdkWorkSource({ client, environmentId: environment.id, environmentKey, workerId: 'test-worker' });
  const signal = AbortSignal.timeout(5000);
  const item = await source.next(signal);
  if (!item) throw new Error('fake queue did not yield work');
  const sessionBySession = vi.fn(async () => ({
    owner: 'first:8095', step_run_id: 'step', status: 'running' as const,
  }));
  const audit = vi.fn(async () => {});
  const stops = () => ma.requests.filter(({ path }) => path.endsWith('/stop'));
  const results = () => ma.requests.filter(({ method, path }) => method === 'POST' && path.endsWith('/events'));
  return { auth, client, environmentKey, item, session, source, signal, sessionBySession, audit, stops, results };
}

it('serves_builtin_tool_calls_via_exec', async () => {
  const h = await harness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes', view_range: [2, 2] } } }]);
  const requests: unknown[] = [];
  const execAt = coordinatorRequest('fixture-peer-token', async (url, init) => {
    requests.push({ url, headers: init?.headers, body: JSON.parse(String(init?.body)) });
    return Response.json({ content: 'first\nselected\nlast' });
  });
  const served = serveWork(h.item, { ...h, execAt, api: h });
  await vi.waitFor(() => expect(h.results()).toHaveLength(1));
  await h.client.beta.sessions.delete(h.session.id);
  await served;
  expect(requests).toEqual([{ url: `http://first:8095/internal/anthropic/exec/${h.session.id}`,
    headers: { authorization: 'Bearer fixture-peer-token', 'content-type': 'application/json' },
    body: { op: 'read', path: 'notes' } }]);
  expect(h.results()[0]?.body).toMatchObject({ events: [{
    type: 'user.tool_result', is_error: false, content: [{ type: 'text', text: 'selected' }],
  }] });
  const payload = JSON.parse(Buffer.from(h.item.secret, 'base64url').toString('utf8')) as { sessions_token: string };
  expect(h.auth.find(({ method, path }) => method === 'POST' && path.endsWith('/events'))?.authorization)
    .toBe(`Bearer ${payload.sessions_token}`);
  expect(h.auth.find(({ path }) => path.endsWith('/poll'))?.authorization).toBe(`Bearer ${h.environmentKey}`);
  expect(h.auth.find(({ path }) => path.endsWith('/heartbeat'))?.authorization).toBe(`Bearer ${payload.sessions_token}`);
  expect(ma.requests.find(({ path }) => path.includes('/heartbeat?'))?.path).toContain('expected_last_heartbeat=NO_HEARTBEAT');
});

it('foreign_work_is_force_stopped_and_audited', async () => {
  const h = await harness();
  const execAt = vi.fn();
  const lookup = vi.fn(async () => null);
  const started = performance.now();
  const serving = serveWork(h.item, { ...h, execAt, api: { ...h, sessionBySession: lookup }, lookupWindowMs: 600 });
  await vi.waitFor(() => expect(lookup).toHaveBeenCalled());
  expect(h.stops()).toHaveLength(0);
  await serving;
  expect(lookup.mock.calls.length).toBeGreaterThan(1);
  expect(performance.now() - started).toBeGreaterThanOrEqual(550);
  expect(h.stops()).toHaveLength(1);
  expect(h.stops()[0]?.body).toEqual({ force: true });
  expect(h.audit).toHaveBeenCalledWith({ action: 'anthropic.foreign_work', resource_type: 'session',
    resource_id: h.session.id, detail: { environment_id: h.item.environment_id, work_id: h.item.id } });
  expect(execAt).not.toHaveBeenCalled();
});

it('stops_item_at_session_end', async () => {
  const h = await harness();
  await h.client.beta.sessions.delete(h.session.id);
  await serveWork(h.item, { ...h, execAt: vi.fn(), api: h });
  expect(h.stops()).toHaveLength(1);
  expect(h.stops()[0]?.body).toEqual({ force: false });
});

it('secret_and_environment_key_never_logged', async () => {
  const h = await harness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes' } } }]);
  const logs = captureLogs();
  try {
    ma.failNext(/\/events\/stream$/, 403, { type: 'error', error: {
      type: 'permission_error', message: `${h.environmentKey} ${h.item.secret}`,
    } });
    await serveWork(h.item, { ...h, execAt: vi.fn(), api: h });
    expect(logs.text()).toContain('session tool runner failed');
    expect(logs.text()).not.toContain(h.environmentKey);
    expect(logs.text()).not.toContain(h.item.secret);
    expect(h.results()).toHaveLength(0);
  } finally {
    logs.restore();
  }
});

it('bash_never_runs_locally', async () => {
  const h = await harness([{ builtinToolUse: { name: 'bash', input: { command: 'printf remote', timeout_ms: 2000 } } }]);
  const execAt = vi.fn(async () => ({ exit_code: 0, stdout: 'remote', stderr: '' }));
  const spies = [vi.spyOn(childProcess, 'spawn'), vi.spyOn(childProcess, 'exec'), vi.spyOn(childProcess, 'execFile')];
  const served = serveWork(h.item, { ...h, execAt, api: h });
  await vi.waitFor(() => expect(h.results()).toHaveLength(1));
  await h.client.beta.sessions.delete(h.session.id);
  await served;
  expect(execAt).toHaveBeenCalledWith('first:8095', h.session.id, {
    op: 'exec', body: { argv: ['/bin/bash', '-c', expect.any(String), 'runbook-bash', expect.any(String), 'printf remote'], cwd: '/workspace', timeout_s: 2, return_partial: true },
  }, expect.any(AbortSignal));
  for (const spy of spies) expect(spy).not.toHaveBeenCalled();
});

it('retries a stale owner once and reports a second miss as a tool error', async () => {
  const h = await harness([{ builtinToolUse: { name: 'write', input: { file_path: 'notes', content: 'contents' } } }]);
  const urls: string[] = [];
  const execAt = coordinatorRequest('fixture-peer-token', async (url) => {
    urls.push(String(url));
    return Response.json({ error: { code: 'anthropic.unknown_session' } }, { status: 404 });
  });
  h.sessionBySession.mockResolvedValueOnce({ owner: 'first:8095', step_run_id: 'step', status: 'running' });
  h.sessionBySession.mockResolvedValue({ owner: 'second:8095', step_run_id: 'step', status: 'running' });
  const served = serveWork(h.item, { ...h, execAt, api: h });
  await vi.waitFor(() => expect(h.results()).toHaveLength(1));
  await h.client.beta.sessions.delete(h.session.id);
  await served;
  expect(urls.map((url) => new URL(url).hostname)).toEqual(['first', 'second']);
  expect(h.sessionBySession).toHaveBeenCalledTimes(2);
  expect(h.results()[0]?.body).toMatchObject({ events: [{ type: 'user.tool_result', is_error: true }] });
});

it('uses the SDK built-in names and schemas with only remote executors', async () => {
  const exec = vi.fn(async (_session: string, req: { op: string }) => req.op === 'write' ? undefined
    : { exit_code: 0, stdout: 'sandbox output', stderr: '' });
  const toolset = sandboxToolset(exec);
  const schema = (tool: (typeof toolset)[number]) => ({ name: tool.name, schema: 'input_schema' in tool && tool.input_schema });
  expect(toolset.map(schema)).toEqual(betaAgentToolset20260401({ workdir: '/workspace' }).map(schema));
  const inputs = [
    { file_path: 'notes', content: 'content' }, { file_path: 'notes', old_string: 'a', new_string: 'b' },
    { pattern: '**/*.txt' }, { pattern: 'hello' },
  ];
  for (const [i, name] of ['write', 'edit', 'glob', 'grep'].entries()) {
    const tool = toolset.find((t) => t.name === name)!;
    const toolUse = { type: 'tool_use' as const, id: 'call', name, input: inputs[i] };
    const context = { toolUse, toolUseBlock: toolUse, _sessionThread: { key: 'session/' } };
    await tool.run(tool.parse(inputs[i]), context);
  }
  expect(exec.mock.calls.map(([session, req]) => [session, req.op]))
    .toEqual([['session', 'write'], ['session', 'exec'], ['session', 'exec'], ['session', 'exec']]);
});

it('does not execute or stop work after the heartbeat reports another lease holder', async () => {
  const h = await harness([{ builtinToolUse: { name: 'bash', input: { command: 'printf remote' } } }]);
  ma.failNext(/\/heartbeat$/, 412);
  const execAt = vi.fn();
  await serveWork(h.item, { ...h, execAt, api: h });
  expect(execAt).not.toHaveBeenCalled();
  expect(h.stops()).toHaveLength(0);
  expect(h.results()).toHaveLength(0);
});

it('returns a tool error for an ended coordinator session without retrying', async () => {
  const h = await harness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes' } } }]);
  const fetcher = vi.fn(async () => Response.json({ error: { code: 'anthropic.session_ended' } }, { status: 409 }));
  const served = serveWork(h.item, { ...h, execAt: coordinatorRequest('fixture-peer-token', fetcher), api: h });
  await vi.waitFor(() => expect(h.results()).toHaveLength(1));
  await h.client.beta.sessions.delete(h.session.id);
  await served;
  expect(h.results()[0]?.body).toMatchObject({ events: [{ type: 'user.tool_result', is_error: true }] });
  expect(fetcher).toHaveBeenCalledTimes(1);
  expect(h.sessionBySession).toHaveBeenCalledTimes(1);
});

it('keeps bash cwd and exports in the sandbox across calls and clears them on restart', async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'rb-bash-tool-')));
  try {
    await mkdir(join(root, 'sub'));
    const execFile = promisify(childProcess.execFile);
    // Coordinator stub for the test only. Production sends the argv to sandbox-ctl.
    const exec: SandboxExec = async (_session, req) => {
      if (req.op !== 'exec') throw new Error('expected an exec');
      const [file, ...args] = req.body.argv;
      const { stdout, stderr } = await execFile(file!, args.map((arg) =>
        arg.startsWith('/runbook-results/') ? join(root, 'environment') : arg), { cwd: root });
      return { exit_code: 0, stdout, stderr };
    };
    const bash = sandboxToolset(exec).find(({ name }) => name === 'bash')!;
    const run = (input: object) => {
      const toolUse = { type: 'tool_use' as const, id: 'call', name: 'bash', input };
      const context = { toolUse, toolUseBlock: toolUse, _sessionThread: { key: 'session/' } };
      return bash.run(input, context);
    };
    const check = { command: 'pwd; echo "${RUNBOOK_TEST_EXPORT-unset}"' };
    await run({ command: 'cd sub && export RUNBOOK_TEST_EXPORT=1' });
    expect(await run(check)).toBe(`${root}/sub\n1\n`);
    await run({ restart: true });
    expect(await run(check)).toBe(`${root}\nunset\n`);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

it('passes the tool signal to exec and annotates truncated and redacted bash output', async () => {
  const signal = new AbortController().signal;
  const exec = vi.fn(async () => ({ exit_code: 0, stdout: 'result', stderr: '', truncated: true, stdout_redacted: true }));
  const bash = sandboxToolset(exec).find(({ name }) => name === 'bash')!;
  const input = { command: 'printf result' };
  const toolUse = { type: 'tool_use' as const, id: 'call', name: 'bash', input };
  const context = { toolUse, toolUseBlock: toolUse, signal, _sessionThread: { key: 'session/' } };
  expect(await bash.run(input, context)).toContain('[output truncated]');
  expect(await bash.run(input, context)).toContain('[stdout redacted]');
  expect(exec).toHaveBeenCalledWith('session', expect.any(Object), signal);
});

it('logs a value-free warning when a claimed secret has no sessions token', async () => {
  const h = await harness();
  const logs = captureLogs();
  try {
    await h.client.beta.sessions.delete(h.session.id);
    const secret = randomUUID();
    await serveWork({ ...h.item, secret }, { ...h, execAt: vi.fn(), api: h });
    expect(logs.text()).toContain('work secret did not contain a sessions token');
    expect(logs.text()).not.toContain(secret);
  } finally {
    logs.restore();
  }
});

it('waits for a known session row that appears after two seconds', async () => {
  const h = await harness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes' } } }]);
  const began = performance.now();
  const lookup = vi.fn(async () => performance.now() - began >= 2000 ? h.sessionBySession() : null);
  const execAt = vi.fn(async () => ({ content: 'read after the session row arrived' }));
  const serving = serveWork(h.item, { ...h, execAt, api: { ...h, sessionBySession: lookup } });
  try {
    await vi.waitFor(() => expect(h.results()).toHaveLength(1), { timeout: 4500 });
  } finally {
    await h.client.beta.sessions.delete(h.session.id);
    await serving;
  }
  expect(lookup.mock.calls.length).toBeGreaterThan(1);
  expect(h.audit).not.toHaveBeenCalled();
  expect(h.stops().map(({ body }) => body)).toEqual([{ force: false }]);
});

it('checks again at the end of the lookup window before calling work foreign', async () => {
  const h = await harness([{ builtinToolUse: { name: 'read', input: { file_path: 'notes' } } }]);
  let visibleAt: number | undefined;
  const lookup = async () => {
    visibleAt ??= performance.now() + 550;
    return performance.now() >= visibleAt ? h.sessionBySession() : null;
  };
  const execAt = vi.fn(async () => ({ content: 'late row' }));
  const serving = serveWork(h.item, { ...h, execAt, api: { ...h, sessionBySession: lookup }, lookupWindowMs: 600 });
  try {
    await vi.waitFor(() => expect(h.results()).toHaveLength(1), { timeout: 2000 });
  } finally {
    await h.client.beta.sessions.delete(h.session.id);
    await serving;
  }
  expect(h.audit).not.toHaveBeenCalled();
});

it('logs an accurate warning when the final session lookup fails', async () => {
  const h = await harness();
  const logs = captureLogs();
  try {
    const lookup = vi.fn(async (): Promise<null> => { throw new Error('lookup unavailable'); }).mockResolvedValueOnce(null);
    await serveWork(h.item, { ...h, execAt: vi.fn(), api: { ...h, sessionBySession: lookup }, lookupWindowMs: 20 });
    expect(logs.text()).toContain('sandbox session lookup failed');
    expect(logs.text()).not.toContain('session tool runner failed');
    expect(h.audit).not.toHaveBeenCalled();
    expect(h.stops().map(({ body }) => body)).toEqual([{ force: false }]);
  } finally {
    logs.restore();
  }
});
