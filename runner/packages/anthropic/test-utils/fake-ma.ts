import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { FixtureEvent } from './fixtures.ts';

export type FakePlatform = 'claude-api' | 'google-cloud';
type FakeCustomToolUse = { name: string; input: unknown };

export type FakeTurn =
  | { agentMessage: string }
  | { customToolUse: FakeCustomToolUse }
  | { customToolUses: FakeCustomToolUse[] }
  /** Simulates an unexpected tool event despite the session override. */
  | { unexpectedToolUse: 'agent.tool_use' | 'agent.mcp_tool_use' }
  | { builtinToolUse: { name: 'bash' | 'read' | 'write' | 'edit' | 'glob' | 'grep'; input: unknown } }
  /**
   * A call through Anthropic's MCP proxy (design §6.6), evaluated against the session's tools as the API does:
   * a tool not enabled in its server's `mcp_toolset` is refused (`deny`); `always_allow` runs at once;
   * `always_ask` waits for `user.tool_confirmation`. `result` is what the server answers.
   */
  | { mcpToolUse: { server: string; name: string; input: unknown; result?: string; isError?: boolean } }
  | { usage: { list_cost_cents: number; input_tokens: number; output_tokens: number } }
  /** One model request: `span.model_request_start` then `span.model_request_end` with its usage. */
  | { modelRequest: { output_tokens: number } }
  | { end: 'end_turn' | 'budget_reached' | 'error' };

export interface RecordedRequest {
  method: string;
  path: string;
  headers: Record<string, string>;
  body: unknown;
  /** The label a test gave the request's API key (`keyLabels`), never the key. */
  key?: string;
}

export type FakeEvent = FixtureEvent;

export interface FakeAgent {
  id: string;
  type: 'agent';
  version: number;
  name: string;
  model: unknown;
  description: string | null;
  system: string | null;
  tools: unknown[];
  mcp_servers: unknown[];
  skills: unknown[];
  metadata: Record<string, string>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  execution_identity: { type: string };
  multiagent: unknown;
  versions: FakeAgent[];
  [key: string]: unknown;
}

export interface FakeSession {
  id: string;
  type: 'session';
  agent: { type: 'agent'; id: string; version: number };
  environment_id: string;
  status: 'idle' | 'running' | 'terminated' | 'rescheduling';
  stop_reason: { type: string; event_ids?: string[] } | null;
  budget: unknown;
  metadata: Record<string, string>;
  title: string | null;
  initial_events: unknown[];
  events: FakeEvent[];
  usage: Record<string, unknown>;
  resources: unknown[];
  vault_ids: string[];
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  pending: string[];
  turns: FakeTurn[];
  scripted: boolean;
  /** `agent_with_overrides` at create: the session's own `tools` / `mcp_servers` / `system` / `skills` (full replacements). */
  overrides: { tools?: unknown[]; mcp_servers?: unknown[]; system?: string | null; skills?: unknown[] };
  /** MCP calls waiting on `user.tool_confirmation`, by `agent.mcp_tool_use` event ID. */
  asks: Map<string, { result: string; isError: boolean; server: string; name: string }>;
  [key: string]: unknown;
}

export interface FakeWork {
  id: string;
  type: 'work';
  environment_id: string;
  data: { type: 'session'; id: string } | { type: 'healthcheck'; id: string };
  secret: string | null;
  state: 'queued' | 'starting' | 'active' | 'stopping' | 'stopped';
  metadata: Record<string, string>;
  created_at: string;
  acknowledged_at: string | null;
  started_at: string | null;
  latest_heartbeat_at: string | null;
  last_heartbeat: string | null;
  stop_requested_at: string | null;
  stopped_at: string | null;
  worker_id: string | null;
  [key: string]: unknown;
}

export interface FakeEnvironment {
  id: string;
  type: 'environment';
  name: string;
  description: string | null;
  config: Record<string, unknown>;
  metadata: Record<string, string>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  [key: string]: unknown;
}

export interface FakeVault {
  id: string;
  type: 'vault';
  display_name: string;
  metadata: Record<string, string>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

export interface FakeVaultCredential {
  id: string;
  type: 'vault_credential';
  vault_id: string;
  display_name: string | null;
  metadata: Record<string, string>;
  /** The auth block as stored, secret fields included (write-only: never returned by the fake's API). */
  auth: Record<string, unknown>;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
}

/** Fields a vault credential never returns (design §6.6; Anthropic's write-only secrets). */
const SECRET_FIELDS = new Set(['token', 'access_token', 'refresh_token', 'client_secret', 'secret_value']);
const MAX_ACTIVE_VAULT_CREDENTIALS = 20;

type Json = Record<string, unknown>;
interface Subscriber { res: http.ServerResponse; sessionId: string; sent: number }
interface FailNext { path: RegExp; status: number; body?: unknown; method?: string }

const asRecord = (value: unknown): Json => (
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Json : {}
);
const asArray = (value: unknown): unknown[] => (Array.isArray(value) ? value : []);
const textContent = (text: string) => [{ type: 'text', text }];

export class FakeManagedAgents {
  readonly agents = new Map<string, FakeAgent>();
  readonly sessions = new Map<string, FakeSession>();
  readonly environments = new Map<string, FakeEnvironment>();
  readonly workItems = new Map<string, FakeWork>();
  readonly vaults = new Map<string, FakeVault>();
  readonly vaultCredentials = new Map<string, FakeVaultCredential>();
  readonly requests: RecordedRequest[] = [];
  /** Claude API keys refused with 401 (rotated or revoked). */
  readonly revokedKeys = new Set<string>();
  /** Labels for keys, so tests can tell which key a request used without recording it. */
  readonly keyLabels = new Map<string, string>();
  /**
   * The workspace each Claude API key belongs to (default: the fake's workspace). The live API names it in
   * every response's `anthropic-workspace-id` header and refuses a request whose `anthropic-workspace-id`
   * header names another workspace (403 here: the live refusal for a well-formed foreign ID wasn't observed).
   */
  readonly keyWorkspaces = new Map<string, string>();
  /** When false, responses carry no `anthropic-workspace-id` header (a proxy that drops it). */
  workspaceHeader = true;
  /** Emit the `requires_action` idle this long after an MCP call asks (a reader may see the call before the pause). */
  askIdleDelayMs = 0;
  /** Runs after an agent is read (`GET /v1/agents/{id}`): a test's other writer, landing between a read and an update. */
  onAgentRead: ((agent: FakeAgent) => void) | undefined;
  private readonly platform: FakePlatform;
  private readonly project: string;
  private readonly workspace: string;
  private readonly server: http.Server;
  private readonly scripts = new Map<string, FakeTurn[]>();
  private readonly subscribers = new Set<Subscriber>();
  private readonly failures: FailNext[] = [];
  private readonly drops: { method: string; path: RegExp }[] = [];
  private readonly dropped = new WeakSet<http.ServerResponse>();
  private readonly responseWorkspace = new WeakMap<http.ServerResponse, string>();
  private readonly workers = new Set<string>();
  private readonly leases = new Map<string, { worker_id: string | null; activity_ms: number }>();
  private dropAfter: number | null = null;
  private seq = 0;
  private lastTs = 0;
  private baseURL = '';

  constructor(opts: { platform?: FakePlatform; project?: string; workspace?: string } = {}) {
    this.platform = opts.platform ?? 'claude-api';
    this.project = opts.project ?? 'test-project';
    this.workspace = opts.workspace ?? 'wrkspc_test';
    this.server = http.createServer((req, res) => { void this.handle(req, res); });
  }

  async start(): Promise<string> {
    if (this.baseURL) return this.baseURL;
    await new Promise<void>((resolve) => this.server.listen(0, '127.0.0.1', resolve));
    this.baseURL = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
    return this.baseURL;
  }

  async stop(): Promise<void> {
    for (const sub of this.subscribers) sub.res.end();
    this.subscribers.clear();
    this.server.closeAllConnections();
    await new Promise<void>((resolve) => this.server.close(() => resolve()));
  }

  script(sessionMatcher: string, turns: FakeTurn[]): void {
    this.scripts.set(sessionMatcher, [...turns]);
    if (sessionMatcher !== '*') {
      const session = this.sessions.get(sessionMatcher);
      if (session) { session.turns = [...turns]; session.scripted = true; }
    } else {
      for (const session of this.sessions.values()) {
        if (!session.scripted) session.turns = [...turns];
      }
    }
  }

  dropStreamAfter(events: number): void { this.dropAfter = events; }

  /** Fail the next request to a matching path (with `method`, only that method's). */
  failNext(path: RegExp, status: number, body?: unknown, method?: string): void {
    this.failures.push({ path, status, body, ...(method && { method }) });
  }

  /** Handle the next matching request (method and path), then drop the connection instead of answering: a lost response. */
  dropResponseAfterHandling(method: string, path: RegExp): void {
    this.drops.push({ method, path });
  }

  enqueueWork(sessionId: string): FakeWork {
    const existing = [...this.workItems.values()].find(
      (work) => work.data.type === 'session' && work.data.id === sessionId && work.state !== 'stopped',
    );
    if (existing) return existing;
    const session = this.sessions.get(sessionId);
    const work: FakeWork = {
      id: this.id('work'), type: 'work',
      environment_id: session?.environment_id ?? '',
      data: { type: 'session', id: sessionId },
      secret: Buffer.from(JSON.stringify({
        sessions_token: `fake-session-token-${this.seq + 1}`,
        ...(this.baseURL ? { api_base_url: this.baseURL } : {}),
      })).toString('base64url'),
      state: 'queued', metadata: {},
      created_at: this.now(), acknowledged_at: null, started_at: null,
      latest_heartbeat_at: null, last_heartbeat: null,
      stop_requested_at: null, stopped_at: null, worker_id: null,
    };
    this.workItems.set(work.id, work);
    return work;
  }

  private id(prefix: string): string {
    this.seq += 1;
    return `${prefix}_${String(this.seq).padStart(6, '0')}`;
  }

  private now(): string {
    this.lastTs = Math.max(Date.now(), this.lastTs + 1);
    return new Date(this.lastTs).toISOString();
  }

  private errorBody(status: number, type: string, message: string, details?: unknown): Json {
    const error: Json = { type, message };
    if (details !== undefined) error['details'] = details;
    return { type: 'error', error, request_id: this.id('req') };
  }

  private send(res: http.ServerResponse, status: number, body: unknown): void {
    if (this.dropped.has(res)) { res.socket?.destroy(); return; }
    const workspace = this.responseWorkspace.get(res);
    const extra = workspace ? { 'anthropic-workspace-id': workspace } : {};
    if (body === undefined || status === 204) { res.writeHead(status, extra); res.end(); return; }
    res.writeHead(status, { 'content-type': 'application/json', ...extra });
    res.end(JSON.stringify(body));
  }

  private fail(res: http.ServerResponse, status: number, message: string, details?: unknown): void {
    const type = status === 401 ? 'authentication_error'
      : status === 403 ? 'permission_error'
      : status === 404 ? 'not_found_error' : 'invalid_request_error';
    this.send(res, status, this.errorBody(status, type, message, details));
  }

  private async readBody(req: http.IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(chunk as Buffer);
    const text = Buffer.concat(chunks).toString('utf8').trim();
    if (!text) return {};
    try { return JSON.parse(text) as unknown; } catch { return {}; }
  }

  private checkAuth(req: http.IncomingMessage, pathname: string): { path: string } | { status: number; message: string } {
    if (this.platform === 'google-cloud') {
      if (req.headers['x-api-key']) return { status: 401, message: 'x-api-key is not accepted on Google Cloud' };
      const match = /^\/v1\/projects\/([^/]+)\/locations\/global\/workspaces\/([^/]+)\/invoke(\/.*)$/.exec(pathname);
      if (!match) return { status: 404, message: 'Google Cloud invoke path required' };
      if (match[1] !== this.project || match[2] !== this.workspace) {
        return { status: 404, message: 'project or workspace not found' };
      }
      const auth = req.headers.authorization ?? '';
      if (!auth.startsWith('Bearer ') || auth.length <= 7) return { status: 401, message: 'Authorization: Bearer required' };
      return { path: match[3]! };
    }
    // SDK releases sending anthropic-version 2026-10-21 send the API key as
    // Authorization: Bearer; older clients use x-api-key. Accept either.
    const bearer = req.headers.authorization ?? '';
    if (!req.headers['x-api-key'] && !bearer.startsWith('Bearer ')) {
      return { status: 401, message: 'x-api-key required' };
    }
    return { path: pathname };
  }

  private async handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://fake');
    const rawBody = ['POST', 'PATCH', 'PUT'].includes(req.method ?? '') ? await this.readBody(req) : {};
    const headers: Record<string, string> = {};
    for (const [key, value] of Object.entries(req.headers)) {
      if (typeof value === 'string') {
        headers[key] = key === 'x-api-key' || key === 'authorization' ? '[redacted]' : value;
      }
    }
    const bearer = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : undefined;
    const apiKey = typeof req.headers['x-api-key'] === 'string' ? req.headers['x-api-key'] : bearer;
    const key = apiKey === undefined ? undefined : this.keyLabels.get(apiKey);
    this.requests.push({ method: req.method ?? '', path: url.pathname + url.search, headers, body: rawBody, ...(key && { key }) });
    if (apiKey !== undefined && this.revokedKeys.has(apiKey)) {
      this.send(res, 401, this.errorBody(401, 'authentication_error', 'invalid x-api-key'));
      return;
    }

    const failureIndex = this.failures.findIndex((f) => {
      f.path.lastIndex = 0;
      return (!f.method || f.method === req.method) && f.path.test(url.pathname);
    });
    if (failureIndex >= 0) {
      const [failure] = this.failures.splice(failureIndex, 1);
      this.send(res, failure!.status, failure!.body ?? this.errorBody(failure!.status, 'api_error', 'injected failure'));
      return;
    }

    const auth = this.checkAuth(req, url.pathname);
    if ('status' in auth) { this.fail(res, auth.status, auth.message); return; }
    if (this.platform === 'claude-api') {
      const keyWorkspace = (apiKey !== undefined && this.keyWorkspaces.get(apiKey)) || this.workspace;
      const named = req.headers['anthropic-workspace-id'];
      if (typeof named === 'string' && !/^wrkspc_[A-Za-z0-9]+$/.test(named)) {
        this.fail(res, 400, 'anthropic-workspace-id header must be a valid workspace ID.'); return;
      }
      if (this.workspaceHeader) this.responseWorkspace.set(res, keyWorkspace);
      if (typeof named === 'string' && named !== keyWorkspace) {
        this.fail(res, 403, 'the API key does not belong to the workspace named in anthropic-workspace-id'); return;
      }
      // Models need no beta header (the live API serves them to any key).
      if (req.method === 'GET' && url.pathname === '/v1/models') {
        this.send(res, 200, { data: [{ type: 'model', id: 'claude-haiku-5-5', display_name: 'Claude Haiku 5.5',
          created_at: '2026-01-01T00:00:00Z' }], has_more: false, first_id: 'claude-haiku-5-5', last_id: 'claude-haiku-5-5' });
        return;
      }
    }
    const betaRaw = req.headers['anthropic-beta'] ?? '';
    const beta = Array.isArray(betaRaw) ? betaRaw.join(',') : betaRaw;
    if (!beta.split(',').map((value) => value.trim()).includes('managed-agents-2026-04-01')) {
      this.fail(res, 400, 'anthropic-beta: managed-agents-2026-04-01 required'); return;
    }
    if (this.platform === 'google-cloud' && req.headers['anthropic-workspace-id']) {
      this.fail(res, 400, 'anthropic-workspace-id is not accepted on Google Cloud'); return;
    }
    const path = auth.path;
    const method = req.method ?? 'GET';
    const drop = this.drops.findIndex((d) => d.method === method && d.path.test(path));
    if (drop >= 0) { this.drops.splice(drop, 1); this.dropped.add(res); }
    try {
      this.route(method, path, url, rawBody, req, res);
    } catch {
      this.fail(res, 500, 'fake internal error');
    }
  }

  private route(method: string, path: string, url: URL, body: unknown, req: http.IncomingMessage, res: http.ServerResponse): void {
    const seg = path.split('/').filter(Boolean);
    if (seg[0] !== 'v1') { this.fail(res, 404, 'not found'); return; }
    if (seg[1] === 'agents') { this.agentsRoute(method, seg, res, body); return; }
    if (seg[1] === 'environments') { this.environmentsRoute(method, seg, url, res, body, req); return; }
    if (seg[1] === 'sessions') { this.sessionsRoute(method, seg, url, res, body); return; }
    if (seg[1] === 'vaults') { this.vaultsRoute(method, seg, url, res, body); return; }
    this.fail(res, 404, 'not found');
  }

  /** A credential as the API returns it: secret fields left out, at any depth. */
  private credentialView(credential: FakeVaultCredential): Json {
    const scrub = (value: unknown): unknown => {
      if (Array.isArray(value)) return value.map(scrub);
      if (value === null || typeof value !== 'object') return value;
      return Object.fromEntries(Object.entries(value).filter(([key]) => !SECRET_FIELDS.has(key))
        .map(([key, item]) => [key, scrub(item)]));
    };
    return { ...credential, auth: scrub(credential.auth) };
  }

  /** An MCP server URL as the API stores it: lower-case scheme and host, no default port, no trailing slash. */
  static normalUrl(value: string): string {
    try {
      const url = new URL(value);
      return `${url.protocol}//${url.host}${url.pathname.replace(/\/+$/, '')}${url.search}`;
    } catch {
      return value;
    }
  }

  /** The credential's unique key in its vault: the MCP server URL or the secret name. */
  private static credentialKey(auth: Json): string {
    return auth['type'] === 'environment_variable' ? `env:${String(auth['secret_name'])}`
      : `mcp:${FakeManagedAgents.normalUrl(String(auth['mcp_server_url']))}`;
  }

  private vaultsRoute(method: string, seg: string[], url: URL, res: http.ServerResponse, body: unknown): void {
    if (seg.length === 2 && method === 'POST') {
      const b = asRecord(body);
      if (typeof b['display_name'] !== 'string' || !b['display_name']) { this.fail(res, 400, 'display_name required'); return; }
      const ts = this.now();
      const vault: FakeVault = { id: this.id('vlt'), type: 'vault', display_name: b['display_name'],
        metadata: asRecord(b['metadata']) as Record<string, string>, created_at: ts, updated_at: ts, archived_at: null };
      this.vaults.set(vault.id, vault);
      this.send(res, 200, { ...vault }); return;
    }
    if (seg.length === 2 && method === 'GET') {
      const archived = url.searchParams.get('include_archived') === 'true';
      this.send(res, 200, { data: [...this.vaults.values()].filter((v) => archived || !v.archived_at).map((v) => ({ ...v })),
        next_page: null }); return;
    }
    const vault = this.vaults.get(seg[2] ?? '');
    if (!vault) { this.fail(res, 404, 'vault not found'); return; }
    if (seg.length === 3 && method === 'GET') { this.send(res, 200, { ...vault }); return; }
    if (seg.length === 3 && method === 'POST') {
      const b = asRecord(body);
      if (typeof b['display_name'] === 'string') vault.display_name = b['display_name'];
      // A metadata patch: a string upserts a key, null deletes it.
      for (const [key, value] of Object.entries(asRecord(b['metadata']))) {
        if (value === null) delete vault.metadata[key];
        else if (typeof value === 'string') vault.metadata[key] = value;
      }
      vault.updated_at = this.now();
      this.send(res, 200, { ...vault }); return;
    }
    if (seg.length === 4 && seg[3] === 'archive' && method === 'POST') {
      vault.archived_at = this.now(); vault.updated_at = vault.archived_at;
      this.send(res, 200, { ...vault }); return;
    }
    if (seg[3] !== 'credentials') { this.fail(res, 404, 'not found'); return; }
    const inVault = [...this.vaultCredentials.values()].filter((c) => c.vault_id === vault.id);
    if (seg.length === 4 && method === 'POST') {
      const b = asRecord(body);
      const auth = asRecord(b['auth']);
      const type = auth['type'];
      const valid = type === 'static_bearer' ? typeof auth['token'] === 'string' && typeof auth['mcp_server_url'] === 'string'
        : type === 'mcp_oauth' ? typeof auth['access_token'] === 'string' && typeof auth['mcp_server_url'] === 'string'
        : type === 'environment_variable' ? typeof auth['secret_name'] === 'string' && typeof auth['secret_value'] === 'string' &&
          typeof asRecord(auth['networking'])['type'] === 'string'
        : false;
      if (!valid) { this.fail(res, 400, 'invalid credential auth'); return; }
      const active = inVault.filter((c) => !c.archived_at);
      if (active.some((c) => FakeManagedAgents.credentialKey(c.auth) === FakeManagedAgents.credentialKey(auth))) {
        this.fail(res, 409, 'a credential with this key already exists in the vault'); return;
      }
      if (active.length >= MAX_ACTIVE_VAULT_CREDENTIALS) {
        this.fail(res, 400, `a vault holds at most ${MAX_ACTIVE_VAULT_CREDENTIALS} active credentials`); return;
      }
      const stored: Json = { ...auth };
      // As the live API does (Task 19): the MCP server URL is stored and returned normalized (lower-case scheme and
      // host, no default port, no trailing slash), which is also how it matches servers.
      if (typeof auth['mcp_server_url'] === 'string') stored['mcp_server_url'] = FakeManagedAgents.normalUrl(auth['mcp_server_url']);
      if (type === 'environment_variable') {
        // Omitting injection_location enables both; giving it defaults the omitted fields to false.
        const location = auth['injection_location'] === undefined ? { header: true, body: true }
          : { header: asRecord(auth['injection_location'])['header'] === true, body: asRecord(auth['injection_location'])['body'] === true };
        if (!location.header && !location.body) { this.fail(res, 400, 'at least one injection location is required'); return; }
        stored['injection_location'] = location;
      }
      const ts = this.now();
      const credential: FakeVaultCredential = { id: this.id('vcrd'), type: 'vault_credential', vault_id: vault.id,
        display_name: typeof b['display_name'] === 'string' ? b['display_name'] : null,
        metadata: asRecord(b['metadata']) as Record<string, string>, auth: stored, created_at: ts, updated_at: ts, archived_at: null };
      this.vaultCredentials.set(credential.id, credential);
      this.send(res, 200, this.credentialView(credential)); return;
    }
    if (seg.length === 4 && method === 'GET') {
      const archived = url.searchParams.get('include_archived') === 'true';
      this.send(res, 200, { data: inVault.filter((c) => archived || !c.archived_at).map((c) => this.credentialView(c)),
        next_page: null }); return;
    }
    const credential = inVault.find((c) => c.id === seg[4]);
    if (!credential) { this.fail(res, 404, 'credential not found'); return; }
    if (seg.length === 5 && method === 'GET') { this.send(res, 200, this.credentialView(credential)); return; }
    if (seg.length === 5 && method === 'POST') {
      if (credential.archived_at) { this.fail(res, 400, 'the credential is archived'); return; }
      const b = asRecord(body);
      const auth = asRecord(b['auth']);
      if (b['auth'] !== undefined) {
        if (auth['type'] !== credential.auth['type']) { this.fail(res, 400, 'the credential type cannot change'); return; }
        for (const key of ['mcp_server_url', 'secret_name']) {
          if (key in auth) { this.fail(res, 400, `${key} is immutable`); return; }
        }
        for (const [key, value] of Object.entries(auth)) {
          if (key === 'type' || value === undefined) continue;
          if (key === 'refresh' || key === 'injection_location') {
            credential.auth[key] = { ...asRecord(credential.auth[key]), ...asRecord(value) };
          } else {
            credential.auth[key] = value;
          }
        }
      }
      if (typeof b['display_name'] === 'string') credential.display_name = b['display_name'];
      credential.updated_at = this.now();
      this.send(res, 200, this.credentialView(credential)); return;
    }
    if (seg.length === 6 && seg[5] === 'archive' && method === 'POST') {
      credential.archived_at = this.now(); credential.updated_at = credential.archived_at;
      // Archiving purges the secret.
      for (const key of Object.keys(credential.auth)) if (SECRET_FIELDS.has(key)) delete credential.auth[key];
      const refresh = credential.auth['refresh'];
      if (refresh && typeof refresh === 'object') {
        credential.auth['refresh'] = Object.fromEntries(Object.entries(refresh).filter(([key]) => !SECRET_FIELDS.has(key)));
      }
      this.send(res, 200, this.credentialView(credential)); return;
    }
    this.fail(res, 404, 'not found');
  }

  private agentView(agent: FakeAgent): Json {
    const { versions: _v, ...view } = agent;
    return { ...view };
  }

  private agentsRoute(method: string, seg: string[], res: http.ServerResponse, body: unknown): void {
    if (seg.length === 2 && method === 'POST') {
      const b = asRecord(body);
      const ts = this.now();
      const agent: FakeAgent = {
        id: this.id('agent'), type: 'agent', version: 1,
        name: String(b['name'] ?? ''), model: b['model'] ?? null,
        description: (b['description'] as string | null) ?? null,
        system: (b['system'] as string | null) ?? null,
        tools: asArray(b['tools']), mcp_servers: asArray(b['mcp_servers']),
        skills: asArray(b['skills']), metadata: asRecord(b['metadata']) as Record<string, string>,
        created_at: ts, updated_at: ts, archived_at: null,
        execution_identity: { type: 'service_account' }, multiagent: b['multiagent'] ?? null,
        versions: [],
      };
      agent.versions = [{ ...agent, versions: [] }];
      this.agents.set(agent.id, agent);
      this.send(res, 200, this.agentView(agent)); return;
    }
    if (seg.length === 2 && method === 'GET') {
      this.send(res, 200, { data: [...this.agents.values()].map((a) => this.agentView(a)), next_page: null }); return;
    }
    const agent = this.agents.get(seg[2] ?? '');
    if (!agent) { this.fail(res, 404, 'agent not found'); return; }
    if (seg.length === 3 && method === 'GET') {
      const view = this.agentView(agent);
      this.onAgentRead?.(agent);
      this.send(res, 200, view); return;
    }
    if (seg.length === 3 && method === 'POST') {
      const b = asRecord(body);
      if (typeof b['version'] === 'number' && b['version'] !== agent.version) {
        // Resending the same stale version can't succeed: the client must read again.
        res.setHeader('x-should-retry', 'false');
        this.fail(res, 409, 'agent version conflict'); return;
      }
      for (const key of ['name', 'model', 'description', 'system', 'tools', 'mcp_servers', 'skills', 'metadata', 'multiagent']) {
        if (key in b) (agent as Json)[key] = b[key];
      }
      agent.version += 1;
      agent.updated_at = this.now();
      agent.versions.push({ ...agent, versions: [] });
      this.send(res, 200, this.agentView(agent)); return;
    }
    if (seg.length === 4 && seg[3] === 'archive' && method === 'POST') {
      agent.archived_at = this.now(); agent.updated_at = agent.archived_at;
      this.send(res, 200, this.agentView(agent)); return;
    }
    if (seg.length === 4 && seg[3] === 'versions' && method === 'GET') {
      this.send(res, 200, { data: agent.versions.map((v) => this.agentView(v)), next_page: null }); return;
    }
    this.fail(res, 404, 'not found');
  }

  private envView(env: FakeEnvironment): Json { return { ...env }; }

  private environmentsRoute(method: string, seg: string[], url: URL, res: http.ServerResponse, body: unknown, req: http.IncomingMessage): void {
    // Work routes live under environments.
    if (seg.length >= 4 && seg[3] === 'work') { this.workRoute(method, seg, url, res, body, req); return; }
    if (seg.length === 2 && method === 'POST') {
      const b = asRecord(body);
      const ts = this.now();
      const env: FakeEnvironment = {
        id: this.id('env'), type: 'environment', name: String(b['name'] ?? ''),
        description: (b['description'] as string | null) ?? null,
        config: asRecord(b['config']), metadata: asRecord(b['metadata']) as Record<string, string>,
        created_at: ts, updated_at: ts, archived_at: null,
      };
      if (!env.config['type']) env.config = { type: 'cloud' };
      this.environments.set(env.id, env);
      this.send(res, 200, this.envView(env)); return;
    }
    if (seg.length === 2 && method === 'GET') {
      this.send(res, 200, { data: [...this.environments.values()].map((e) => this.envView(e)), next_page: null }); return;
    }
    const env = this.environments.get(seg[2] ?? '');
    if (!env) { this.fail(res, 404, 'environment not found'); return; }
    if (seg.length === 3 && method === 'GET') { this.send(res, 200, this.envView(env)); return; }
    if (seg.length === 3 && method === 'POST') {
      const b = asRecord(body);
      for (const key of ['name', 'description', 'config', 'metadata']) if (key in b) (env as Json)[key] = b[key];
      env.updated_at = this.now();
      this.send(res, 200, this.envView(env)); return;
    }
    if (seg.length === 3 && method === 'DELETE') { this.environments.delete(env.id); this.send(res, 204, undefined); return; }
    if (seg.length === 4 && seg[3] === 'archive' && method === 'POST') {
      env.archived_at = this.now(); this.send(res, 200, this.envView(env)); return;
    }
    this.fail(res, 404, 'not found');
  }

  private sessionView(session: FakeSession): Json {
    // As the live API: the pinned version's fields, with the session's overrides in their place (seen live in v0.2.1).
    const latest = this.agents.get(session.agent.id);
    const agent = latest?.versions.find((v) => v.version === session.agent.version) ?? latest;
    const { overrides } = session;
    return {
      id: session.id, type: 'session',
      agent: {
        type: 'agent', id: session.agent.id, version: session.agent.version,
        name: agent?.name ?? '', description: agent?.description ?? null,
        model: agent?.model ?? null, system: overrides.system !== undefined ? overrides.system : agent?.system ?? null,
        tools: overrides.tools ?? agent?.tools ?? [], mcp_servers: overrides.mcp_servers ?? agent?.mcp_servers ?? [],
        skills: overrides.skills ?? agent?.skills ?? [], execution_identity: { type: 'service_account' }, multiagent: null,
      },
      environment_id: session.environment_id, status: session.status,
      budget: session.budget, metadata: session.metadata, title: session.title,
      resources: session.resources, vault_ids: session.vault_ids,
      outcome_evaluations: [], stats: {}, usage: session.usage,
      created_at: session.created_at, updated_at: session.updated_at,
      archived_at: session.archived_at,
    };
  }

  private emit(session: FakeSession, event: Json): FakeEvent {
    const full: FakeEvent = { id: this.id('sevt'), processed_at: this.now(), ...event };
    session.events.push(full);
    session.updated_at = full['processed_at'] as string;
    for (const sub of [...this.subscribers]) {
      if (sub.sessionId !== session.id) continue;
      sub.sent += 1;
      sub.res.write(`event: ${String(full['type'])}\ndata: ${JSON.stringify(full)}\n\n`);
      if (this.dropAfter !== null && sub.sent >= this.dropAfter) {
        // One-shot: only the current stream drops; reconnects stream fully.
        this.dropAfter = null;
        this.subscribers.delete(sub);
        sub.res.end();
      }
    }
    return full;
  }

  private setIdle(session: FakeSession, stopReason: { type: string; event_ids?: string[] }): void {
    session.status = 'idle';
    session.stop_reason = stopReason;
    this.emit(session, {
      type: 'session.status_idle', stop_reason: stopReason, stop_details: null,
    });
  }

  /** The session's tools and MCP servers: its overrides, else its pinned agent version's. */
  sessionTools(session: FakeSession): { tools: unknown[]; mcp_servers: unknown[] } {
    const agent = this.agents.get(session.agent.id);
    const version = agent?.versions.find((v) => v.version === session.agent.version) ?? agent;
    return { tools: session.overrides.tools ?? version?.tools ?? [], mcp_servers: session.overrides.mcp_servers ?? version?.mcp_servers ?? [] };
  }

  /** The session's MCP servers whose hosts its `limited` cloud environment doesn't allow, as `"name" (host)`. */
  private blockedMcpServers(envId: string, agentId: string, agentVersion: number, overrides: FakeSession['overrides']): string[] {
    const config = asRecord(this.environments.get(envId)?.config);
    const networking = asRecord(config['networking']);
    if (config['type'] !== 'cloud' || networking['type'] !== 'limited' || networking['allow_mcp_servers'] === true) return [];
    const allowed = asArray(networking['allowed_hosts']).map((host) => String(host).toLowerCase());
    const agent = this.agents.get(agentId);
    const version = agent?.versions.find((v) => v.version === agentVersion) ?? agent;
    return (overrides.mcp_servers ?? version?.mcp_servers ?? []).map(asRecord).flatMap((server) => {
      let host = '';
      try { host = new URL(String(server['url'])).hostname.toLowerCase(); } catch { /* an unparsable URL is blocked */ }
      return allowed.includes(host) ? [] : [`"${String(server['name'])}" (${host})`];
    });
  }

  /** How the API evaluates an MCP call: null when the tool isn't enabled (the call is refused). */
  private mcpPermission(session: FakeSession, server: string, name: string): 'allow' | 'ask' | null {
    const { tools, mcp_servers: servers } = this.sessionTools(session);
    if (!servers.some((entry) => asRecord(entry)['name'] === server)) return null;
    const toolset = tools.map(asRecord).find((tool) => tool['type'] === 'mcp_toolset' && tool['mcp_server_name'] === server);
    if (!toolset) return null;
    const defaults = asRecord(toolset['default_config']);
    const config = asArray(toolset['configs']).map(asRecord).find((item) => item['name'] === name) ?? {};
    const enabled = config['enabled'] ?? defaults['enabled'] ?? true;
    if (enabled !== true) return null;
    const policy = asRecord(config['permission_policy'])['type'] ?? asRecord(defaults['permission_policy'])['type'] ?? 'always_ask';
    return policy === 'always_allow' ? 'allow' : 'ask';
  }

  private runTurns(session: FakeSession): void {
    if (!session.scripted) {
      const scripted = this.scripts.get(session.id) ?? this.scripts.get('*');
      if (scripted) { session.turns = [...scripted]; session.scripted = true; }
    }
    session.status = 'running';
    session.stop_reason = null;
    this.emit(session, { type: 'session.status_running' });
    this.emit(session, { type: 'span.model_request_start' });
    while (session.turns.length > 0) {
      const turn = session.turns.shift()!;
      if ('agentMessage' in turn) {
        this.emit(session, { type: 'agent.message', content: textContent(turn.agentMessage) });
      } else if ('customToolUse' in turn || 'customToolUses' in turn) {
        const uses = 'customToolUses' in turn ? turn.customToolUses : [turn.customToolUse];
        session.pending = uses.map(({ name, input }) => this.emit(session, {
          type: 'agent.custom_tool_use', name, input,
        })['id'] as string);
        this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] });
        return;
      } else if ('unexpectedToolUse' in turn) {
        this.emit(session, { type: turn.unexpectedToolUse, name: 'unexpected', input: {}, evaluated_permission: 'deny' });
      } else if ('builtinToolUse' in turn) {
        // Explicit session overrides fully replace the pinned toolset.
        const toolset = this.sessionTools(session).tools.map(asRecord).find((tool) => tool['type'] === 'agent_toolset_20260401');
        const config = asArray(toolset?.['configs']).map(asRecord).find((tool) => tool['name'] === turn.builtinToolUse.name);
        if (toolset && (config?.['enabled'] ?? asRecord(toolset['default_config'])['enabled']) === false) continue;
        if (!toolset && session.overrides.tools !== undefined) continue;
        const event = this.emit(session, {
          type: 'agent.tool_use', name: turn.builtinToolUse.name,
          input: turn.builtinToolUse.input, evaluated_permission: 'allow', evaluation: { type: 'always_allow' },
        });
        session.pending = [event['id'] as string];
        this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] });
        return;
      } else if ('mcpToolUse' in turn) {
        const { server, name, input, result = 'mcp result', isError = false } = turn.mcpToolUse;
        const permission = this.mcpPermission(session, server, name);
        const event = this.emit(session, {
          type: 'agent.mcp_tool_use', mcp_server_name: server, name, input,
          evaluated_permission: permission ?? 'deny',
          ...(permission && { evaluation: { type: permission === 'allow' ? 'always_allow' : 'always_ask' } }),
        });
        if (permission === 'ask') {
          session.asks.set(event['id'] as string, { result, isError, server, name });
          session.pending = [event['id'] as string];
          if (this.askIdleDelayMs > 0) {
            setTimeout(() => this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] }), this.askIdleDelayMs);
          } else {
            this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] });
          }
          return;
        }
        this.emit(session, { type: 'agent.mcp_tool_result', mcp_tool_use_id: event['id'],
          content: textContent(permission ? result : `The tool ${name} is not enabled for this session.`),
          is_error: permission ? isError : true });
      } else if ('modelRequest' in turn) {
        const start = this.emit(session, { type: 'span.model_request_start' });
        this.emit(session, {
          type: 'span.model_request_end', is_error: false, model_request_start_id: start['id'],
          model_usage: { input_tokens: 0, output_tokens: turn.modelRequest.output_tokens,
            cache_creation_input_tokens: 0, cache_read_input_tokens: 0 },
        });
      } else if ('usage' in turn) {
        session.usage = {
          input_tokens: turn.usage.input_tokens, output_tokens: turn.usage.output_tokens,
          list_cost: { amount: String(turn.usage.list_cost_cents), currency: 'USD' },
        };
        this.emit(session, { type: 'session.usage', usage: { ...session.usage } });
      } else if ('end' in turn) {
        if (turn.end === 'error') {
          this.emit(session, { type: 'session.error', error: { type: 'api_error', message: 'fake session error' } });
          this.setIdle(session, { type: 'end_turn' });
        } else if (turn.end === 'budget_reached') {
          this.emit(session, { type: 'session.usage', usage: { ...session.usage } });
          this.setIdle(session, { type: 'budget_reached' });
        } else {
          this.setIdle(session, { type: 'end_turn' });
        }
        return;
      }
    }
    this.setIdle(session, { type: 'end_turn' });
  }

  private sessionsRoute(method: string, seg: string[], url: URL, res: http.ServerResponse, body: unknown): void {
    if (seg.length === 2 && method === 'POST') {
      const b = asRecord(body);
      const agentRefRaw = b['agent'];
      let agentId = ''; let agentVersion = 0;
      const overrides: FakeSession['overrides'] = {};
      if (typeof agentRefRaw === 'string') {
        const agent = this.agents.get(agentRefRaw);
        if (!agent) { this.fail(res, 404, 'agent not found'); return; }
        agentId = agent.id; agentVersion = agent.version;
      } else {
        const ref = asRecord(agentRefRaw);
        const agent = this.agents.get(String(ref['id'] ?? ''));
        if (!agent) { this.fail(res, 404, 'agent not found'); return; }
        agentId = agent.id;
        agentVersion = typeof ref['version'] === 'number' ? ref['version'] : agent.version;
        if (ref['type'] === 'agent_with_overrides') {
          if ('tools' in ref) overrides.tools = asArray(ref['tools']);
          if ('mcp_servers' in ref) overrides.mcp_servers = asArray(ref['mcp_servers']);
          if ('system' in ref) overrides.system = (ref['system'] as string | null) ?? null;
          if ('skills' in ref) overrides.skills = asArray(ref['skills']);
        }
      }
      const envId = String(b['environment_id'] ?? '');
      if (envId && !this.environments.has(envId)) { this.fail(res, 404, 'environment not found'); return; }
      const metadata = asRecord(b['metadata']);
      if (Object.keys(metadata).length > 8) {
        this.fail(res, 400, 'session metadata has more than 8 keys'); return;
      }
      if (b['budget'] !== undefined && b['budget'] !== null) {
        const budget = asRecord(b['budget']);
        const maxListCost = asRecord(budget['max_list_cost']);
        if (budget['type'] !== 'limit' || typeof maxListCost['amount'] !== 'string' || maxListCost['currency'] !== 'USD') {
          this.fail(res, 400, 'budget must be {type:"limit", max_list_cost:{amount:<string>, currency:"USD"}}'); return;
        }
      }
      // As the live API does (Task 19): a `limited` cloud environment must allow the session's MCP server hosts.
      const blocked = this.blockedMcpServers(envId, agentId, agentVersion, overrides);
      if (blocked.length) {
        this.fail(res, 400, `MCP server host(s) blocked by environment network policy: ${blocked.join(', ')}. ` +
          "Add these hosts to the environment's allowed_hosts, or set allow_mcp_servers=true."); return;
      }
      const ts = this.now();
      const session: FakeSession = {
        id: this.id('sesn'), type: 'session',
        agent: { type: 'agent', id: agentId, version: agentVersion },
        environment_id: envId, status: 'idle', stop_reason: null,
        budget: b['budget'] ?? null,
        metadata: asRecord(b['metadata']) as Record<string, string>,
        title: (b['title'] as string | null) ?? null,
        initial_events: asArray(b['initial_events']),
        events: [], usage: { input_tokens: 0, output_tokens: 0, list_cost: { amount: '0', currency: 'USD' } },
        resources: asArray(b['resources']), vault_ids: asArray(b['vault_ids']) as string[],
        created_at: ts, updated_at: ts, archived_at: null, pending: [], turns: [], scripted: false,
        overrides, asks: new Map(),
      };
      this.sessions.set(session.id, session);
      const env = this.environments.get(envId);
      if (env && asRecord(env.config)['type'] === 'self_hosted') this.enqueueWork(session.id);
      for (const raw of session.initial_events) {
        const ev = asRecord(raw);
        this.emit(session, { ...ev });
      }
      if (session.initial_events.some((e) => asRecord(e)['type'] === 'user.message')) this.runTurns(session);
      this.send(res, 200, this.sessionView(session)); return;
    }
    if (seg.length === 2 && method === 'GET') {
      this.send(res, 200, {
        data: [...this.sessions.values()].map((s) => this.sessionView(s)),
        next_page: null, prev_page: null,
      }); return;
    }
    const session = this.sessions.get(seg[2] ?? '');
    if (!session) { this.fail(res, 404, 'session not found'); return; }
    if (seg.length === 4 && seg[3] === 'events') { this.eventsRoute(method, url, res, body, session); return; }
    if (seg.length === 5 && seg[3] === 'events' && seg[4] === 'stream' && method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache', connection: 'keep-alive' });
      res.flushHeaders();
      const sub: Subscriber = { res, sessionId: session.id, sent: 0 };
      this.subscribers.add(sub);
      res.on('close', () => this.subscribers.delete(sub));
      return;
    }
    if (seg.length === 3 && method === 'GET') { this.send(res, 200, this.sessionView(session)); return; }
    if (seg.length === 3 && method === 'POST') {
      const b = asRecord(body);
      for (const key of ['metadata', 'title', 'budget']) if (key in b) (session as Json)[key] = b[key];
      session.updated_at = this.now();
      this.send(res, 200, this.sessionView(session)); return;
    }
    if (seg.length === 3 && method === 'DELETE') {
      session.status = 'terminated';
      session.stop_reason = null;
      this.emit(session, { type: 'session.status_terminated' });
      this.send(res, 200, { id: session.id, type: 'session_deleted' }); return;
    }
    if (seg.length === 4 && seg[3] === 'archive' && method === 'POST') {
      session.archived_at = this.now();
      this.send(res, 200, this.sessionView(session)); return;
    }
    this.fail(res, 404, 'not found');
  }

  private eventsRoute(method: string, url: URL, res: http.ServerResponse, body: unknown, session: FakeSession): void {
    if (method === 'GET') {
      const afterId = url.searchParams.get('after_id') ?? url.searchParams.get('page');
      const limitRaw = Number(url.searchParams.get('limit') ?? '1000');
      const limit = Number.isFinite(limitRaw) && limitRaw > 0 ? limitRaw : 1000;
      let start = 0;
      if (afterId) {
        const index = session.events.findIndex((e) => e.id === afterId);
        if (index >= 0) start = index + 1;
        else if (/^\d+$/.test(afterId)) start = Number(afterId);
      }
      const data = session.events.slice(start, start + limit);
      const hasMore = start + data.length < session.events.length;
      this.send(res, 200, {
        data, next_page: hasMore ? data[data.length - 1]?.id ?? null : null,
        first_id: data[0]?.id ?? null, last_id: data[data.length - 1]?.id ?? null, has_more: hasMore,
      }); return;
    }
    if (method === 'POST') {
      const events = asArray(asRecord(body)['events']);
      const sent: FakeEvent[] = [];
      for (const raw of events) {
        const ev = asRecord(raw);
        const type = String(ev['type'] ?? '');
        const allowed = ['user.message', 'user.custom_tool_result', 'user.tool_result', 'user.interrupt', 'user.tool_confirmation', 'system.message'];
        if (!allowed.includes(type)) { this.fail(res, 400, `unsupported event type ${type}`); return; }
        if (type === 'user.tool_confirmation') {
          const target = String(ev['tool_use_id'] ?? '');
          if (!session.pending.includes(target) || !session.asks.has(target)) {
            this.fail(res, 400, 'tool_use_id is not awaiting confirmation'); return;
          }
          if (ev['result'] !== 'allow' && ev['result'] !== 'deny') { this.fail(res, 400, 'result must be allow or deny'); return; }
          if (ev['deny_message'] != null && ev['result'] !== 'deny') { this.fail(res, 400, 'deny_message is only allowed with deny'); return; }
        }
        if (type === 'user.interrupt') {
          // As the live API does: each pending tool use is resolved with an error result before the interrupt.
          for (const id of session.pending) {
            this.emit(session, { type: 'agent.tool_result', tool_use_id: id, is_error: true,
              content: textContent('Tool execution was interrupted before completion. Please retry.') });
          }
        }
        // The live API records a tool result's `is_error` as false when it is left out.
        const isResult = type === 'user.custom_tool_result' || type === 'user.tool_result';
        const recorded = this.emit(session, { ...(isResult && { is_error: false }), ...ev });
        sent.push(recorded);
        if (type === 'user.interrupt') {
          session.pending = [];
          session.asks.clear();
          this.setIdle(session, { type: 'end_turn' });
        } else if (type === 'user.custom_tool_result' || type === 'user.tool_result') {
          const target = String(ev['custom_tool_use_id'] ?? ev['tool_use_id'] ?? '');
          session.pending = session.pending.filter((id) => id !== target);
          if (session.pending.length > 0) this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] });
          else this.runTurns(session);
        } else if (type === 'user.tool_confirmation') {
          const target = String(ev['tool_use_id']);
          const ask = session.asks.get(target)!;
          session.asks.delete(target);
          const allowed = ev['result'] === 'allow';
          this.emit(session, { type: 'agent.mcp_tool_result', mcp_tool_use_id: target,
            // As the live API words a denial (Task 19): the tool's qualified name, then the deny message.
            content: textContent(allowed ? ask.result : `Permission to use mcp__${ask.server}__${ask.name} has been rejected.` +
              (ev['deny_message'] != null ? ` Rejection message: ${String(ev['deny_message'])}` : '')),
            is_error: allowed ? ask.isError : true });
          session.pending = session.pending.filter((id) => id !== target);
          if (session.pending.length > 0) this.setIdle(session, { type: 'requires_action', event_ids: [...session.pending] });
          else this.runTurns(session);
        } else if (type === 'user.message') {
          if (session.pending.length === 0) this.runTurns(session);
        }
      }
      this.send(res, 200, { data: sent }); return;
    }
    this.fail(res, 404, 'not found');
  }

  private workView(work: FakeWork): Json { return { ...work }; }

  private workRoute(method: string, seg: string[], url: URL, res: http.ServerResponse, body: unknown, req: http.IncomingMessage): void {
    const envId = seg[2] ?? '';
    if (!this.environments.has(envId)) { this.fail(res, 404, 'environment not found'); return; }
    if (seg.length === 4 && method === 'GET') {
      this.send(res, 200, {
        data: [...this.workItems.values()].filter((w) => w.environment_id === envId).map((w) => this.workView(w)),
        next_page: null,
      }); return;
    }
    if (seg.length === 5 && seg[4] === 'stats' && method === 'GET') {
      const items = [...this.workItems.values()].filter((w) => w.environment_id === envId);
      const queued = items.filter((w) => w.state === 'queued');
      this.send(res, 200, {
        type: 'work_queue_stats', depth: queued.length,
        pending: items.filter((w) => w.state === 'starting' || w.state === 'active').length,
        oldest_queued_at: queued[0]?.created_at ?? null,
        workers_polling: this.workers.size,
      }); return;
    }
    if (seg.length === 5 && seg[4] === 'poll' && method === 'GET') {
      const workerId = req.headers['anthropic-worker-id'];
      if (typeof workerId === 'string' && workerId) this.workers.add(workerId);
      const blockMs = Math.min(Number(url.searchParams.get('block_ms') ?? '0') || 0, 999);
      const reclaimRaw = url.searchParams.get('reclaim_older_than_ms');
      const reclaimMs = reclaimRaw === null ? 5000 : Math.max(0, Number(reclaimRaw) || 0);
      const deadline = Date.now() + blockMs;
      const find = () => [...this.workItems.values()].find((w) => {
        if (w.environment_id !== envId || w.state !== 'queued') return false;
        const lease = this.leases.get(w.id);
        return !lease || Date.now() - lease.activity_ms >= reclaimMs;
      });
      const poll = () => {
        const work = find();
        if (work) {
          work.worker_id = typeof workerId === 'string' ? workerId : null;
          this.leases.set(work.id, { worker_id: work.worker_id, activity_ms: Date.now() });
          this.send(res, 200, this.workView(work)); return;
        }
        if (Date.now() >= deadline) { this.send(res, 204, undefined); return; }
        setTimeout(poll, 5);
      };
      poll(); return;
    }
    const work = this.workItems.get(seg[4] ?? '');
    if (!work || work.environment_id !== envId) { this.fail(res, 404, 'work not found'); return; }
    if (seg.length === 5 && method === 'GET') { this.send(res, 200, this.workView(work)); return; }
    if (seg.length === 5 && method === 'POST') {
      const b = asRecord(body);
      if (b['metadata']) work.metadata = { ...work.metadata, ...(asRecord(b['metadata']) as Record<string, string>) };
      this.send(res, 200, this.workView(work)); return;
    }
    if (seg.length === 6 && seg[5] === 'ack' && method === 'POST') {
      work.state = 'starting';
      work.acknowledged_at = this.now();
      work.started_at = work.acknowledged_at;
      const lease = this.leases.get(work.id);
      if (lease) lease.activity_ms = Date.now();
      this.send(res, 200, this.workView(work)); return;
    }
    if (seg.length === 6 && seg[5] === 'heartbeat' && method === 'POST') {
      const b = asRecord(body);
      const expected = url.searchParams.get('expected_last_heartbeat')
        ?? (typeof b['expected_last_heartbeat'] === 'string' ? b['expected_last_heartbeat'] : null);
      const ttlRaw = Number(url.searchParams.get('desired_ttl_seconds') ?? b['desired_ttl_seconds'] ?? 60);
      const ttl = Number.isFinite(ttlRaw) && ttlRaw > 0 ? ttlRaw : 60;
      if (work.state !== 'stopping' && work.state !== 'stopped') {
        const matches = work.last_heartbeat === null
          ? expected === 'NO_HEARTBEAT' || expected === null
          : expected === work.last_heartbeat;
        if (!matches) {
          this.send(res, 412, this.errorBody(412, 'invalid_request_error', 'heartbeat precondition failed', {
            error_code: 'heartbeat_precondition_failed',
            current_state: {
              last_heartbeat: work.last_heartbeat, lease_extended: false,
              state: work.state, ttl_seconds: ttl,
            },
          })); return;
        }
      }
      work.last_heartbeat = this.now();
      work.latest_heartbeat_at = work.last_heartbeat;
      const lease = this.leases.get(work.id);
      if (lease) lease.activity_ms = Date.now();
      if (work.state === 'queued' || work.state === 'starting') work.state = 'active';
      this.send(res, 200, {
        type: 'work_heartbeat', last_heartbeat: work.last_heartbeat,
        lease_extended: true, state: work.state, ttl_seconds: ttl,
      }); return;
    }
    if (seg.length === 6 && seg[5] === 'stop' && method === 'POST') {
      work.state = 'stopped';
      work.stop_requested_at = this.now();
      work.stopped_at = work.stop_requested_at;
      this.leases.delete(work.id);
      this.send(res, 200, this.workView(work)); return;
    }
    this.fail(res, 404, 'not found');
  }
}
