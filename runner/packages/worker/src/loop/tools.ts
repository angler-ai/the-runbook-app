import type { ExecRequest, ExecResponse } from '@runbook/runner-shared/contracts/internal';
import { InternalError, type workerClients } from '../clients.ts';
import { StepStopped } from './limits.ts';
import type { ExecutionContext } from '@runbook/runner-shared/agent/claim';
import { arg, runbookTools, stringSchema, type AgentTool } from '@runbook/runner-shared/agent/runbook-tools';

export { runbookTools, type AgentTool };
export { mcpTools } from '@runbook/runner-shared/agent/mcp-tools';

type Clients = ReturnType<typeof workerClients>;

const SEARCH = String.raw`
const fs = require('node:fs');
const [operation, pattern] = process.argv.slice(1);
const escape = (text) => Array.from(text, (c) => '\\^$+?.()|{}[]'.includes(c) ? '\\' + c : c).join('');
const glob = operation === 'glob' ? new RegExp('^' + pattern.split('**').map((part) =>
  part.split('*').map(escape).join('[^/]*')).join('.*') + '$') : null;
const matches = [];
let visited = 0;
function scan(directory, prefix = '') {
  for (const item of fs.readdirSync(directory, {withFileTypes: true})) {
    if (++visited > 10000 || matches.length >= 200) return;
    const rel = prefix + item.name;
    const path = directory + '/' + item.name;
    if (item.isDirectory()) { scan(path, rel + '/'); continue; }
    if (!item.isFile() || rel === '.runbook-ca.pem') continue;
    if (glob) { if (glob.test(rel)) matches.push(rel); continue; }
    try {
      const fd = fs.openSync(path, fs.constants.O_RDONLY | fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK);
      try {
        const stat = fs.fstatSync(fd);
        if (!stat.isFile() || stat.size > 65536) continue;
        const buf = Buffer.alloc(stat.size);
        const size = fs.readSync(fd, buf, 0, buf.length, 0);
        const lines = buf.subarray(0, size).toString('utf8').split('\n');
        for (const [index, line] of lines.entries()) {
          if (matches.length === 200) break;
          if (line.includes(pattern)) matches.push(rel + ':' + (index + 1) + ':' + line.slice(0, 500));
        }
      } finally { fs.closeSync(fd); }
    } catch {}
  }
}
scan('/workspace');
process.stdout.write(matches.join('\n'));
`;

export function workspaceTools(clients: Clients, ctx: ExecutionContext, id: string, timeoutMs: number, sanitizeRead?: (content: string) => Promise<unknown>): AgentTool[] {
  const base = `/internal/sandboxes/${id}`;
  function filePath(path: string) {
    const parts = path.replace(/^\/workspace\//, '').split('/');
    if (parts.some((part) => !part || part === '.' || part === '..' || /[\\\0]/.test(part))) throw new Error('invalid workspace path');
    return `${base}/files/${parts.map(encodeURIComponent).join('/')}`;
  }
  async function sandboxRequest<T>(path: string, options: Parameters<Clients['request']>[2]) {
    try {
      return await clients.request<T>('sandbox-ctl', path, options);
    } catch (error) {
      if (error instanceof InternalError && error.code === 'sandbox.gone') throw new StepStopped('sandbox_gone');
      throw error;
    }
  }
  const exec = (argv: string[], signal: AbortSignal) => sandboxRequest<ExecResponse>(`${base}/exec`, {
    body: { argv, cwd: '/workspace', timeout_s: Math.min(timeoutMs / 1000, 300) } satisfies ExecRequest,
    capability: ctx.capability(), signal, timeoutMs: timeoutMs + 1000,
  });
  const read = (path: string, signal: AbortSignal) => sandboxRequest<{ content: string; redacted?: boolean }>(filePath(path), {
    method: 'GET', capability: ctx.capability(), signal,
  });
  const write = (path: string, content: string, signal: AbortSignal) => sandboxRequest<void>(filePath(path), {
    method: 'PUT', body: { content }, capability: ctx.capability(), signal,
  });
  return [{
    name: 'shell', description: 'Run a shell command in /workspace. If the network proxy answers 403, curl -v shows which Runbook setting blocks the host. Report it.',
    schema: stringSchema(['command']), call: (args, signal) => exec(['/bin/sh', '-c', arg(args, 'command')], signal),
  }, {
    name: 'read', description: 'Read a text file from /workspace',
    schema: stringSchema(['path']),
    async call(args, signal) {
      const { content } = await read(arg(args, 'path'), signal);
      return { content };
    },
  }, {
    name: 'write', description: 'Write a text file in /workspace',
    schema: stringSchema(['path', 'content']),
    async call(args, signal) {
      await write(arg(args, 'path'), arg(args, 'content'), signal);
      return { ok: true };
    },
  }, {
    name: 'edit', description: 'Replace one exact occurrence of old_text with new_text in a workspace file',
    schema: stringSchema(['path', 'old_text', 'new_text']),
    async call(args, signal) {
      const path = arg(args, 'path');
      const from = arg(args, 'old_text');
      const to = arg(args, 'new_text');
      const { content, redacted } = await read(path, signal);
      if (redacted || (sanitizeRead && await sanitizeRead(content) !== content)) {
        throw new Error('cannot edit redacted content');
      }
      const first = content.indexOf(from);
      if (!from || first < 0 || content.indexOf(from, first + 1) >= 0) throw new Error('replacement must match once');
      await write(path, content.slice(0, first) + to + content.slice(first + from.length), signal);
      return { ok: true };
    },
  }, ...['glob', 'grep'].map((name): AgentTool => ({
    name, description: name === 'glob' ? 'List workspace paths matching a glob using * or **' : 'Find lines containing literal text',
    schema: stringSchema(['pattern']),
    async call(args, signal) {
      const pattern = arg(args, 'pattern');
      if (!pattern || pattern.length > 1024) throw new Error('invalid search pattern');
      return exec(['/usr/local/bin/node', '-e', SEARCH, name, pattern], signal);
    },
  }))];
}
