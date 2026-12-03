// The self-hosted sandbox's exec route (design §6.3): the sandbox worker
// (`anthropic-sandbox`) runs a session's built-in tool calls through the
// coordinator that owns the session, which proxies them to sandbox-ctl with
// the claim's capability. The worker never holds a capability, and only the
// replica that owns a session (and created or took over its sandbox) answers
// for it: any other replica says 404, so the worker looks the owner up again.
import type { ExecRequest, ExecResponse } from '@runbook/runner-shared/contracts/internal';
import { HttpError, type Route } from '@runbook/runner-shared/http';
import type { SandboxExecRequest } from './sandbox-worker/exec-contract.ts';
import type { InternalRequest } from './types.ts';

// The contract the sandbox worker sends is shared with it in `sandbox-worker/exec-contract.ts`.
export type { SandboxExecRequest, SandboxExecResponse } from './sandbox-worker/exec-contract.ts';

interface ExecEntry {
  sandboxId: string;
  capability(): string;
  ended: boolean;
  forget?: ReturnType<typeof setTimeout>;
}

/** How long an ended session's sandbox answers 409 (not 404) before it is forgotten. */
const ENDED_TTL_MS = 5 * 60_000;
const MAX_EXEC_MS = 15 * 60_000;

/** The sessions this replica owns that have a sandbox, by Managed Agents session ID. */
export class ExecRegistry {
  private readonly entries = new Map<string, ExecEntry>();

  track(sessionId: string, sandboxId: string, capability: () => string): void {
    const current = this.entries.get(sessionId);
    if (current && current.sandboxId === sandboxId) return;
    clearTimeout(current?.forget);
    this.entries.set(sessionId, { sandboxId, capability, ended: false });
  }

  /** The session ended: refuse its calls for a while, then forget it. */
  end(sessionId: string): void {
    const entry = this.entries.get(sessionId);
    if (!entry || entry.ended) return;
    entry.ended = true;
    entry.forget = setTimeout(() => {
      if (this.entries.get(sessionId) === entry) this.entries.delete(sessionId);
    }, ENDED_TTL_MS);
    entry.forget.unref?.();
  }

  /** This replica no longer owns the session. */
  drop(sessionId: string): void {
    clearTimeout(this.entries.get(sessionId)?.forget);
    this.entries.delete(sessionId);
  }

  get(sessionId: string): ExecEntry | undefined {
    return this.entries.get(sessionId);
  }

  clear(): void {
    for (const entry of this.entries.values()) clearTimeout(entry.forget);
    this.entries.clear();
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const invalid = () => new HttpError(422, 'anthropic.invalid_exec', 'invalid sandbox execution request');

/** A workspace path as sandbox-ctl's file route takes it (relative to /workspace, each part encoded). */
function filePath(sandboxId: string, path: string): string {
  const parts = path.replace(/^\/workspace\//, '').split('/');
  if (path.length > 1024 || parts.some((part) => !part || part === '.' || part === '..' || /[\\\0]/.test(part))) throw invalid();
  return `/internal/sandboxes/${sandboxId}/files/${parts.map(encodeURIComponent).join('/')}`;
}

function parse(body: unknown): SandboxExecRequest {
  if (!isRecord(body)) throw invalid();
  if (body.op === 'exec' && isRecord(body.body) && Array.isArray(body.body.argv)) {
    return { op: 'exec', body: body.body as unknown as ExecRequest };
  }
  if (body.op === 'read' && typeof body.path === 'string') return { op: 'read', path: body.path };
  if (body.op === 'write' && typeof body.path === 'string' && typeof body.content === 'string') {
    return { op: 'write', path: body.path, content: body.content };
  }
  throw invalid();
}

/** sandbox-ctl's refusal, passed on with its status and code (never a value). */
function passOn(error: unknown): never {
  const { status, code } = (error ?? {}) as { status?: unknown; code?: unknown };
  if (typeof status === 'number' && status >= 400 && status < 600) {
    throw new HttpError(status, typeof code === 'string' ? code : 'sandbox.unavailable', 'sandbox request failed');
  }
  throw new HttpError(503, 'sandbox.unavailable', 'sandbox unavailable');
}

export function execRoute(registry: ExecRegistry, request: InternalRequest): Route {
  return {
    method: 'POST', path: '/internal/anthropic/exec/{session_id}', callers: ['anthropic-sandbox'], maxBodyBytes: 2 * 1024 * 1024,
    async handle(ctx) {
      const entry = registry.get(ctx.params.session_id ?? '');
      if (!entry) throw new HttpError(404, 'anthropic.unknown_session', 'this coordinator does not own the session');
      if (entry.ended) throw new HttpError(409, 'anthropic.session_ended', 'the session ended');
      const call = parse(ctx.body);
      const base = `/internal/sandboxes/${entry.sandboxId}`;
      const capability = entry.capability();
      const signal = ctx.request?.signal;
      try {
        if (call.op === 'exec') {
          const timeoutS = Number(call.body.timeout_s);
          const timeoutMs = Number.isFinite(timeoutS) && timeoutS > 0 ? Math.min(timeoutS * 1000 + 5_000, MAX_EXEC_MS) : 60_000;
          return { body: await request<ExecResponse>('sandbox-ctl', `${base}/exec`,
            { body: call.body, capability, timeoutMs, ...(signal && { signal }) }) };
        }
        if (call.op === 'read') {
          return { body: await request<{ content: string; redacted?: boolean }>('sandbox-ctl', filePath(entry.sandboxId, call.path),
            { method: 'GET', capability, timeoutMs: 30_000, ...(signal && { signal }) }) };
        }
        await request<void>('sandbox-ctl', filePath(entry.sandboxId, call.path),
          { method: 'PUT', body: { content: call.content }, capability, timeoutMs: 30_000, ...(signal && { signal }) });
        return { status: 204 };
      } catch (error) {
        if (error instanceof HttpError) throw error;
        passOn(error);
      }
    },
  };
}
