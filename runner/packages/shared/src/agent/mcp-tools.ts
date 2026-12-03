import { createHash } from 'node:crypto';
import { McpError } from '@modelcontextprotocol/sdk/types.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { fetchWithTrace } from '../telemetry.ts';
import { RUNNER_VERSION } from '../version.ts';
import { MCP_ACCESS_BLOCKED, type McpAccessBlocked } from '../contracts/internal.ts';
import type { ExecutionContext } from './claim.ts';
import { OAuthBlocked } from './limits.ts';
import type { AgentTool } from './runbook-tools.ts';

export async function mcpTools(gatewayUrl: string, token: string, ctx: ExecutionContext, initialSignal = ctx.signal, reserved?: Set<string>, readOnly = false,
  rejected?: (releaseId: string, tokenVersion: number, signal: AbortSignal) => Promise<unknown>) {
  async function classify(error: unknown, signal: AbortSignal): Promise<never> {
    if (!(error instanceof McpError) || error.code !== MCP_ACCESS_BLOCKED) throw error;
    const blocked = error.data as McpAccessBlocked | undefined;
    if (blocked?.kind !== 'missing_access' && blocked?.kind !== 'insufficient_scope') throw error;
    if (blocked.kind === 'missing_access' && typeof blocked.release_id === 'string' &&
        typeof blocked.token_version === 'number' && Number.isSafeInteger(blocked.token_version)) {
      await rejected?.(blocked.release_id, blocked.token_version, signal).catch(() => undefined);
    }
    throw new OAuthBlocked(blocked.kind);
  }
  const client = new Client({ name: 'runbook-worker', version: RUNNER_VERSION });
  const transport = new StreamableHTTPClientTransport(new URL(`/mcp/${encodeURIComponent(ctx.stepRunId)}`, gatewayUrl), {
    fetch: async (input, init) => {
      const headers = new Headers(init?.headers);
      headers.set('authorization', `Bearer ${token}`);
      headers.set('x-runbook-capability', ctx.capability());
      const signal = init?.signal ? AbortSignal.any([init.signal, ctx.signal]) : ctx.signal;
      return fetchWithTrace(input, { ...init, headers, signal, redirect: 'error' });
    },
  });
  try {
    await client.connect(transport, { signal: initialSignal });
    const listed = await client.listTools(undefined, { signal: initialSignal });
    const allowed = readOnly ? listed.tools.filter((tool) => tool._meta?.['runbook/label'] === 'read') : listed.tools;
    const pinned = reserved ? [...allowed].sort((a, b) => a.name.localeCompare(b.name, 'en')) : allowed;
    const tools: AgentTool[] = pinned.map((tool) => {
      let name = tool.name;
      if (reserved) {
        name = tool.name.replace(/[^A-Za-z0-9_-]/g, '_').slice(0, 64);
        let collision = 0;
        while (reserved.has(name)) {
          const suffix = createHash('sha256').update(`${tool.name}:${++collision}`).digest('hex').slice(0, 10);
          name = name.slice(0, 53) + '_' + suffix;
        }
        reserved.add(name);
      }
      return {
        name, description: tool.description ?? '', schema: tool.inputSchema,
        source: `MCP ${tool.name}`, parallel: tool._meta?.['runbook/label'] === 'read',
        call: (args, signal, callId) => client.callTool({
          name: tool.name, arguments: args,
          ...(callId && { _meta: { 'runbook/idempotency-key': `${ctx.stepRunId}:${callId}` } }),
        }, undefined, { signal }).catch((error: unknown) => classify(error, signal)),
      };
    });
    return { tools, close: () => client.close() };
  } catch (error) {
    await client.close().catch(() => undefined);
    return classify(error, initialSignal);
  }
}
