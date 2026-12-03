import { foreground } from '@runbook/runner-shared/workspace-shell';
import { betaAgentToolset20260401 } from '@anthropic-ai/sdk/tools/agent-toolset/node';
import type { BetaRunnableTool } from '@anthropic-ai/sdk/lib/tools/BetaRunnableTool';
import { createHash } from 'node:crypto';
import { posix } from 'node:path';
import type { ExecResponse, SandboxExec, SandboxExecRequest } from './exec-contract.ts';

const WORKSPACE = '/workspace';
const NODE = '/usr/local/bin/node';

// Edit must be a single sandbox call: reading via the coordinator may return
// redacted text, which must never be written back into the original file.
const EDIT = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { file, before, after, all } = JSON.parse(fs.readFileSync(0, 'utf8'));
const target = fs.realpathSync(file);
if (!target.startsWith(fs.realpathSync('.') + '/')) throw Error('path outside workspace');
const stat = fs.statSync(target);
if (!stat.isFile() || stat.size > 1024 * 1024) throw Error('expected a regular file under 1 MiB');
const data = fs.readFileSync(target, 'utf8');
const first = data.indexOf(before);
if (first < 0) throw Error('old_string was not found');
if (!all && data.includes(before, first + before.length)) throw Error('old_string is not unique');
const updated = all ? data.replaceAll(before, () => after) : data.replace(before, () => after);
const temp = path.join(path.dirname(target), '.runbook-edit-' + randomUUID());
try {
  fs.writeFileSync(temp, updated, { flag: 'wx', mode: stat.mode & 0o777 });
  fs.renameSync(temp, target);
} finally {
  fs.rmSync(temp, { force: true });
}
process.stdout.write('File edited');
`;

const GLOB = String.raw`
const fs = require('node:fs');
const path = require('node:path');
const [pattern, dir] = process.argv.slice(1);
const workspace = fs.realpathSync('.');
const root = fs.realpathSync(dir);
if (root !== workspace && !root.startsWith(workspace + '/')) throw Error('path outside workspace');
const files = [];
for (const match of fs.globSync(pattern, { cwd: root, withFileTypes: true })) {
  if (!match.isFile()) continue;
  const real = fs.realpathSync(path.join(match.parentPath, match.name));
  if (real.startsWith(root + '/')) files.push([path.relative(workspace, real), fs.statSync(real).mtimeMs]);
}
files.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]));
process.stdout.write(files.map(([file]) => file).join('\n'));
`;

function string(input: Record<string, unknown>, key: string, empty = false): string {
  const value = input[key];
  if (typeof value !== 'string' || (!empty && !value)) throw new Error(`invalid ${key}`);
  return value;
}

function workspacePath(value: string): string {
  if (value.includes('\0')) throw new Error('invalid file path');
  const path = posix.relative(WORKSPACE, posix.resolve(WORKSPACE, value));
  if (path === '..' || path.startsWith('../')) throw new Error('path outside workspace');
  return path || '.';
}

type Run = (input: Record<string, unknown>, exec: (request: SandboxExecRequest) => Promise<unknown>, sessionId: string) => Promise<string>;

const runs: Record<string, Run> = {
  async bash(input, exec, sessionId) {
    const restart = input.restart === true;
    const restartOnly = restart && (input.command === undefined || input.command === '');
    const command = restartOnly ? '' : string(input, 'command');
    const state = '/runbook-results/bash-' + createHash('sha256').update(sessionId).digest('hex');
    const reset = '/bin/rm -f -- "$1" "$1.next" || exit\n';
    const script = restartOnly ? reset : (restart ? reset + foreground : foreground);
    const ms = typeof input.timeout_ms === 'number' && Number.isSafeInteger(input.timeout_ms) && input.timeout_ms > 0
      ? Math.min(input.timeout_ms, 295_000) : 295_000;
    const result = await exec({ op: 'exec', body: {
      argv: ['/bin/bash', '-c', script, 'runbook-bash', state, command], cwd: WORKSPACE, timeout_s: ms / 1000, return_partial: true,
    } }) as ExecResponse;
    const output = [result.stdout, result.stderr, result.truncated && '[output truncated]',
      result.stdout_redacted && '[stdout redacted]'].filter(Boolean).join('\n');
    if (result.timed_out) throw new Error(output ? `bash timed out\n${output}` : 'bash timed out');
    if (result.exit_code !== 0) throw new Error(`bash exited with code ${result.exit_code}\n${output}`);
    return output || (restartOnly ? 'bash session restarted' : '');
  },
  async read(input, exec) {
    const path = workspacePath(string(input, 'file_path'));
    const range = input.view_range;
    if (range !== undefined && (!Array.isArray(range) || (range.length !== 0 && range.length !== 2) ||
        !range.every((value: unknown) => Number.isSafeInteger(value)))) {
      throw new Error('view_range must be [start_line, end_line]');
    }
    const { content } = await exec({ op: 'read', path }) as { content: string };
    if (!Array.isArray(range) || range.length === 0) return content;
    const [start, end] = range as [number, number];
    return content.split('\n').slice(Math.max(0, start - 1), end > 0 ? end : undefined).join('\n');
  },
  async write(input, exec) {
    const path = workspacePath(string(input, 'file_path'));
    const content = string(input, 'content', true);
    await exec({ op: 'write', path, content });
    return `wrote ${Buffer.byteLength(content)} bytes to ${path}`;
  },
  async edit(input, exec) {
    const stdin = JSON.stringify({ file: workspacePath(string(input, 'file_path')), before: string(input, 'old_string'),
      after: string(input, 'new_string', true), all: input.replace_all === true });
    return commandOutput(exec, [NODE, '-e', EDIT], { stdin });
  },
  async glob(input, exec) {
    const pattern = string(input, 'pattern');
    if (posix.isAbsolute(pattern) || /(?:^|[/,{])\.\.(?:$|[/,}])/.test(pattern)) throw new Error('invalid glob pattern');
    const path = input.path === undefined ? '.' : workspacePath(string(input, 'path'));
    return commandOutput(exec, [NODE, '-e', GLOB, '--', pattern, path]);
  },
  async grep(input, exec) {
    const path = input.path === undefined ? '.' : workspacePath(string(input, 'path'));
    const pattern = string(input, 'pattern');
    return commandOutput(exec, ['rg', '--no-config', '-n', '--no-heading', '-e', pattern, '--', path], { noMatch: true });
  },
};

async function commandOutput(exec: (request: SandboxExecRequest) => Promise<unknown>, argv: string[],
  { stdin, noMatch }: { stdin?: string; noMatch?: boolean } = {}): Promise<string> {
  const result = await exec({ op: 'exec', body: { argv, cwd: WORKSPACE, timeout_s: 30, ...(stdin !== undefined && { stdin }) } }) as ExecResponse;
  if (result.exit_code === 1 && noMatch && !result.timed_out) return 'No matches found';
  if (result.exit_code !== 0 || result.timed_out) throw new Error(result.stderr || 'sandbox command failed');
  return result.stdout;
}

export function sandboxToolset(exec: SandboxExec): BetaRunnableTool[] {
  // The factories only construct definitions. Copy their schemas and parser
  // without retaining their local executors or local resource cleanup hooks.
  return betaAgentToolset20260401({ workdir: WORKSPACE }).map((tool) => {
    if (!('input_schema' in tool)) throw new Error('unexpected SDK agent tool definition');
    return {
      type: 'custom',
      name: tool.name,
      description: tool.description,
      input_schema: tool.input_schema,
      parse: tool.parse,
      async run(input: Record<string, unknown>, context) {
        // SDK 1.16 supplies a session/thread key on dispatched agent calls.
        const thread = context as (typeof context & { _sessionThread?: { key: string } });
        const sessionId = thread?._sessionThread?.key.split('/', 1)[0];
        if (!sessionId || !context) throw new Error('sandbox tools require a session');
        if (context.toolUse.type === 'agent.custom_tool_use') throw new Error('sandbox tool is built-in only');
        context.signal?.throwIfAborted();
        const run = runs[tool.name];
        if (!run) throw new Error('unknown sandbox tool');
        return run(input, (request) => exec(sessionId, request, context.signal ?? undefined), sessionId);
      },
    };
  });
}
