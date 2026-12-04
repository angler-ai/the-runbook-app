import type { ExecResponse } from '@runbook/runner-shared/contracts/internal';
import { FUNCTION_LIMITS, type FunctionRuntime } from '@runbook/runner-shared/contracts/function';
import { HttpError } from '@runbook/runner-shared/http';

export interface FunctionSandboxTemplate { source: string; runtime: FunctionRuntime }
export const runtimeFamily = (runtime: FunctionRuntime) => runtime.profile.startsWith('python@') ? 'python' : 'node';

export function sourceArguments(kind: 'docker' | 'kube', { source, runtime }: FunctionSandboxTemplate) {
  const encoded = Buffer.from(source).toString('base64');
  return ['function-stage', kind, runtimeFamily(runtime), ...(encoded.match(/.{1,16384}/g) ?? [''])];
}

export function functionPacket(runtime: FunctionRuntime, stdin: string, timeoutMs: number,
  listener?: { proxy_url: string; listener_secret: string }) {
  return { argv: [runtimeFamily(runtime), runtime.interpreter_path, runtime.release], stdin, timeout_s: timeoutMs / 1000,
    ...(listener && { proxy_url: listener.proxy_url, listener_secret: listener.listener_secret }) };
}

export function encodePacket(packet: object): Buffer {
  const body = Buffer.from(JSON.stringify(packet));
  const length = Buffer.alloc(4);
  length.writeUInt32BE(body.length);
  return Buffer.concat([length, body]);
}

export function functionOutput() {
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  const streams = { 1: { limit: FUNCTION_LIMITS.stdout as number, chunks: stdout },
    2: { limit: FUNCTION_LIMITS.stderr as number, chunks: stderr } };
  return {
    push(channel: 1 | 2, bytes: Buffer) {
      const stream = streams[channel];
      stream.limit -= bytes.length;
      if (stream.limit < 0) throw new HttpError(422, 'sandbox.function_output_limit', 'function output limit exceeded');
      stream.chunks.push(Buffer.from(bytes));
    },
    finish(exit_code: number): ExecResponse {
      if (exit_code === 126) throw new HttpError(422, 'sandbox.function_runtime_mismatch', 'interpreter did not match the pinned release');
      if (exit_code === 127) throw new HttpError(422, 'sandbox.function_output_limit', 'function output limit exceeded');
      if (exit_code === 124) return { exit_code, stdout: '', stderr: '', timed_out: true };
      let output = '';
      if (exit_code === 0 || exit_code === 75) {
        try {
          output = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(Buffer.concat(stdout));
        } catch {
          // A successful exit with invalid UTF-8 has no valid JSON result.
        }
      }
      return { exit_code, stdout: output, stderr: Buffer.concat(stderr).toString('utf8') };
    },
  };
}
