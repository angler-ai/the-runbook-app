// Shared by the sandbox worker and the coordinator's exec route. The
// coordinator alone holds the capability and the sandbox ID.
import type { ExecRequest, ExecResponse } from '@runbook/runner-shared/contracts/internal';

export type { ExecRequest, ExecResponse } from '@runbook/runner-shared/contracts/internal';
export type SandboxExecRequest =
  | { op: 'exec'; body: ExecRequest }
  | { op: 'read' | 'write'; path: string; content?: string };
export type SandboxExec = (sessionId: string, req: SandboxExecRequest, signal?: AbortSignal) => Promise<unknown>;
/** sandbox-ctl's own replies: `ExecResponse` for exec, the file for read, nothing (204) for write. */
export type SandboxExecResponse = ExecResponse | { content: string; redacted?: boolean } | undefined;
