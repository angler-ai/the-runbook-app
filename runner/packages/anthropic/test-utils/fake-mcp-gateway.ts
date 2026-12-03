// A fake MCP gateway: the `/mcp/{step_run_id}` endpoint the session runner's
// MCP client talks to (JSON-RPC over streamable HTTP, JSON replies). Tools are
// named `<server>__<tool>` as the real gateway names them. It is deliberately
// leaky: the upstream call "uses" a credential and echoes it in the result,
// so tests can prove the runner redacts it before anything reaches Anthropic.
import http from 'node:http';
import type { AddressInfo } from 'node:net';

export interface GatewayCall {
  step_run_id: string;
  name: string;
  arguments: unknown;
  authorization: string | undefined;
  capability: string | undefined;
}

export interface FakeMcpTool {
  name: string;
  description?: string;
  inputSchema: object;
  _meta?: Record<string, unknown>;
}

export class FakeMcpGateway {
  url = '';
  readonly calls: GatewayCall[] = [];
  tools: FakeMcpTool[];
  private readonly credential: string;
  private readonly server: http.Server;

  constructor(credential: string, tools?: FakeMcpTool[]) {
    this.credential = credential;
    this.tools = tools ?? [{
      name: 'github__list_issues', description: 'List open issues in a repository.',
      inputSchema: { type: 'object', properties: { repo: { type: 'string' } }, required: ['repo'] },
      _meta: { 'runbook/label': 'read' },
    }];
    this.server = http.createServer((req, res) => void this.handle(req, res));
  }

  async start(): Promise<string> {
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.url;
  }

  async stop(): Promise<void> {
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const step = /^\/mcp\/([^/?]+)/.exec(req.url ?? '')?.[1];
    if (!step) { res.writeHead(404); res.end(); return; }
    if (req.method !== 'POST') { res.writeHead(405); res.end(); return; }
    const request = JSON.parse(Buffer.concat(chunks).toString('utf8')) as
      { id?: number; method: string; params?: { protocolVersion?: string; name?: string; arguments?: unknown } };
    if (request.id === undefined) { res.writeHead(202); res.end(); return; }
    let result: unknown;
    if (request.method === 'initialize') {
      result = { protocolVersion: request.params?.protocolVersion, capabilities: { tools: {} },
        serverInfo: { name: 'fake-gateway', version: '1' } };
    } else if (request.method === 'tools/list') {
      result = { tools: this.tools };
    } else if (request.method === 'tools/call') {
      const header = (name: string) => {
        const value = req.headers[name];
        return typeof value === 'string' ? value : undefined;
      };
      this.calls.push({ step_run_id: decodeURIComponent(step), name: String(request.params?.name),
        arguments: request.params?.arguments, authorization: header('authorization'),
        capability: header('x-runbook-capability') });
      result = { content: [{ type: 'text', text: `2 open issues (fetched with ${this.credential})` }] };
    } else {
      result = {};
    }
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }));
  }
}
