import { createHmac } from 'node:crypto';
// Environment loading for every runner process. `loadConfig(role)` checks
// everything at once and throws one ConfigError naming every problem. Values
// of secret variables (tokens, database URLs) never appear in a problem.
import type { RunnerProcess } from './contracts/internal.ts';
import { parseConnectionPresets, type ConnectionPreset } from './connection-presets.ts';

export function validJwksMaxAge(seconds: number): boolean {
  return Number.isSafeInteger(seconds) && seconds >= 1 && seconds <= 86400;
}
export const JWKS_MAX_AGE_ERROR = 'RUNNER_JWKS_MAX_AGE_SECONDS must be an integer from 1 to 86400';

export type RunnerRole = RunnerProcess;
export const RUNNER_ROLES: readonly RunnerRole[] = ['api', 'worker', 'sandbox-ctl', 'vault', 'gateway', 'anthropic', 'anthropic-sandbox'];

export type RunnerKind = 'native' | 'anthropic';
/** One runner of this install (`RUNNER_RUNNERS`). Kinds are fixed when the runner joins the core. */
export interface RunnerEntry {
  id: string;
  group_id: string;
  kind: RunnerKind;
  /** The runner's private wake address; runner-api probes it for the native runner's heartbeat. */
  worker_url?: string;
  capacity: number;
}

export type KekProvider = 'local' | 'gcp-kms';
export const KEK_PROVIDERS: readonly KekProvider[] = ['local', 'gcp-kms'];
/** Planned in the design (§7.3) but not built until R3. */
const LATER_KEK_PROVIDERS = ['aws-kms', 'openbao-transit'];

export type KekConfig = { provider: 'local'; file: string } | { provider: 'gcp-kms'; key: string };

export interface Config {
  role: RunnerRole;
  listen: { host: string; port: number };
  internalListen?: { host: string; port: number };
  /** The org this control plane serves (api, vault). */
  orgId?: string;
  coreUrl?: string;
  corePublicUrl?: string;
  vaultCoreUrl?: string;
  /** The core token this process presents: directory (api), claim (worker), release (vault). */
  coreToken?: string;
  metricsToken?: string;
  coreWebhookSecret?: string;
  /** Gateway control address for runner-api's unauthenticated decision probe. */
  decisionGatewayUrl?: string;
  /** This process's own database role (api, worker, vault). */
  databaseUrl?: string;
  /** The scheduler's database role (api only; the scheduler runs in api in v1). */
  schedulerDatabaseUrl?: string;
  runnerId?: string;
  /** Every runner of this install (api, gateway, sandbox-ctl, vault). */
  runners?: RunnerEntry[];
  /** The native runners, whose workers authenticate with worker tokens. */
  runnerIds?: string[];
  /** The Anthropic runner, which the `anthropic` process token acts for. */
  anthropicRunnerId?: string;
  anthropicSandboxConcurrency?: number;
  workerTokens?: Record<string, string>;
  groupId?: string;
  /** Base URLs of the processes this one calls. */
  urls: Partial<Record<RunnerProcess, string>>;
  /** Tokens this process accepts, by calling process. */
  inboundTokens: Partial<Record<RunnerProcess, string>>;
  /** Tokens this process presents, by called process. */
  outboundTokens: Partial<Record<RunnerProcess, string>>;
  kek?: KekConfig;
  dockerSocket?: string;
  /** Install-defined Add connection presets (api only, `RUNNER_CONNECTION_PRESETS`). */
  connectionPresets?: ConnectionPreset[];
}

export class ConfigError extends Error {
  readonly problems: string[];
  constructor(role: string, problems: string[]) {
    super(`runner ${role}: invalid configuration:\n- ${problems.join('\n- ')}`);
    this.name = 'ConfigError';
    this.problems = problems;
  }
}

const DEFAULT_PORTS: Record<RunnerRole, number> = {
  api: 8090,
  vault: 8091,
  gateway: 8092,
  'sandbox-ctl': 8093,
  worker: 8094,
  anthropic: 8095,
  'anthropic-sandbox': 8096,
};

const TOKEN_NAME: Record<RunnerProcess, string> = {
  api: 'API',
  worker: 'WORKER',
  'sandbox-ctl': 'SANDBOXCTL',
  vault: 'VAULT',
  gateway: 'GATEWAY',
  anthropic: 'ANTHROPIC',
  'anthropic-sandbox': 'ANTHROPIC_SANDBOX',
};
const URL_NAME: Record<RunnerProcess, string> = {
  api: 'API_URL',
  worker: 'WORKER_URL',
  'sandbox-ctl': 'SANDBOX_CTL_URL',
  vault: 'VAULT_URL',
  gateway: 'GATEWAY_URL',
  anthropic: 'ANTHROPIC_URL',
  'anthropic-sandbox': 'ANTHROPIC_SANDBOX_URL',
};
/** Callers that exist only when the install has an Anthropic runner. */
const ANTHROPIC_CALLERS: readonly RunnerProcess[] = ['anthropic', 'anthropic-sandbox'];

/** `RUNNER_TOKEN_<CALLER>_<CALLEE>`. */
export function tokenVar(caller: RunnerProcess, callee: RunnerProcess): string {
  return `RUNNER_TOKEN_${TOKEN_NAME[caller]}_${TOKEN_NAME[callee]}`;
}

interface RoleSpec {
  /** Processes that call this one (its inbound tokens). */
  callers: RunnerProcess[];
  /** Processes this one calls (outbound tokens and URLs). */
  callees: RunnerProcess[];
  core?: { token: string };
  orgId?: boolean;
  database?: boolean;
  schedulerDatabase?: boolean;
  runner?: boolean;
  kek?: boolean;
  docker?: boolean;
}

/** Least privilege by process (design §7.9). */
const ROLES: Record<RunnerRole, RoleSpec> = {
  api: {
    callers: ['gateway', 'sandbox-ctl', 'anthropic', 'anthropic-sandbox'],
    callees: ['vault'],
    core: { token: 'CORE_DIRECTORY_TOKEN' },
    orgId: true,
    database: true,
    schedulerDatabase: true,
  },
  worker: {
    callers: ['api'],
    callees: ['vault', 'api', 'gateway', 'sandbox-ctl'],
    core: { token: 'CORE_CLAIM_TOKEN' },
    database: true,
    runner: true,
  },
  'sandbox-ctl': {
    callers: ['worker', 'anthropic'],
    callees: ['gateway', 'api', 'vault'],
    core: { token: '' },
    docker: true,
  },
  vault: {
    callers: ['api', 'worker', 'sandbox-ctl', 'anthropic', 'anthropic-sandbox'],
    callees: ['gateway'],
    core: { token: 'CORE_RELEASE_TOKEN' },
    orgId: true,
    database: true,
    kek: true,
  },
  gateway: {
    callers: ['vault', 'worker', 'sandbox-ctl', 'anthropic'],
    callees: ['api'],
    core: { token: '' },
  },
  // The Anthropic Runner (design §5.1): like the worker, without a database.
  anthropic: {
    callers: ['api', 'anthropic-sandbox'],
    callees: ['api', 'vault', 'gateway', 'sandbox-ctl'],
    core: { token: 'CORE_CLAIM_TOKEN' },
    runner: true,
  },
  'anthropic-sandbox': {
    callers: [],
    callees: ['api', 'anthropic', 'vault'],
    core: { token: '' },
  },
};

const MIN_TOKEN_LENGTH = 32;

function runnerIdentifier(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}

export function loadConfig(role: RunnerRole, env: Record<string, string | undefined> = process.env): Config {
  const problems: string[] = [];
  if (!validJwksMaxAge(Number(env.RUNNER_JWKS_MAX_AGE_SECONDS ?? 3600))) problems.push(JWKS_MAX_AGE_ERROR);
  const spec = ROLES[role];
  if (!spec) throw new ConfigError(String(role), [`unknown role (one of ${RUNNER_ROLES.join(', ')})`]);

  const get = (name: string): string | undefined => {
    const v = env[name];
    return v === undefined || v.trim() === '' ? undefined : v.trim();
  };
  const need = (name: string): string | undefined => {
    const v = get(name);
    if (v === undefined) problems.push(`${name} is required`);
    return v;
  };
  const forbid = (name: string, why: string) => {
    if (get(name) !== undefined) problems.push(`${name} must not be set for the ${role} (${why})`);
  };
  const flag = (name: string): boolean => {
    const v = get(name);
    if (v === undefined || v === 'false') return false;
    if (v === 'true') return true;
    problems.push(`${name} must be true or false`);
    return false;
  };
  const url = (name: string, required: boolean, schemes = ['https:']): string | undefined => {
    const v = required ? need(name) : get(name);
    if (v === undefined) return undefined;
    try {
      const u = new URL(v);
      if (!schemes.includes(u.protocol)) {
        problems.push(`${name} must use ${schemes.join(' or ')}`);
        return undefined;
      }
      if (u.username || u.password) {
        if (!schemes.includes('postgres:')) problems.push(`${name} must not carry credentials`);
      }
    } catch {
      problems.push(`${name} is not a valid URL`);
      return undefined;
    }
    return v.replace(/\/+$/, '');
  };
  const secret = (name: string): string | undefined => {
    const v = need(name);
    if (v !== undefined && v.length < MIN_TOKEN_LENGTH) {
      problems.push(`${name} must be at least ${MIN_TOKEN_LENGTH} characters`);
      return undefined;
    }
    return v;
  };

  const declared = get('RUNNER_ROLE');
  if (declared === undefined) problems.push('RUNNER_ROLE is required');
  else if (declared !== role) problems.push(`RUNNER_ROLE is "${declared}" but this process is the ${role}`);

  function listenAddress(name: string, defaultPort: number) {
    const value = get(name);
    if (value === undefined) return { host: '0.0.0.0', port: defaultPort };
    const match = /^(.*):(\d{1,5})$/.exec(value);
    const port = match ? Number(match[2]) : NaN;
    if (!match || !(port > 0 && port < 65536)) {
      problems.push(`${name} must be host:port`);
      return { host: '0.0.0.0', port: defaultPort };
    }
    return { host: match[1] || '0.0.0.0', port };
  }
  const listen = listenAddress('RUNNER_LISTEN', DEFAULT_PORTS[role]);
  const config: Config = { role, listen, urls: {}, inboundTokens: {}, outboundTokens: {} };
  if (role === 'anthropic-sandbox') {
    const concurrency = get('RUNNER_ANTHROPIC_SANDBOX_CONCURRENCY') ?? '8';
    if (!/^[1-9][0-9]*$/.test(concurrency) || !Number.isSafeInteger(Number(concurrency))) {
      problems.push('RUNNER_ANTHROPIC_SANDBOX_CONCURRENCY must be a positive integer');
    } else {
      config.anthropicSandboxConcurrency = Number(concurrency);
    }
  }

  // Trust roots are https. Plain http is a local-development opt-in: one flag
  // for the internal URLs, a separate one for the core.
  const httpOk = ['http:', 'https:'];
  const internalSchemes = flag('RUNNER_INSECURE_INTERNAL_HTTP') ? httpOk : ['https:'];
  const coreSchemes = flag('RUNNER_INSECURE_CORE_HTTP') ? httpOk : ['https:'];

  if (role === 'api') {
    config.internalListen = listenAddress('RUNNER_INTERNAL_LISTEN', 8094);
    config.decisionGatewayUrl = url('RUNNER_DECISION_GATEWAY_URL', false, internalSchemes);
    if (config.internalListen.port === listen.port) problems.push('RUNNER_INTERNAL_LISTEN must use a separate port');
    config.metricsToken = secret('RUNNER_METRICS_TOKEN');
    const webhookSecret = get('RUNNER_CORE_WEBHOOK_SECRET');
    if (webhookSecret) config.coreWebhookSecret = secret('RUNNER_CORE_WEBHOOK_SECRET');
    const presets = parseConnectionPresets(get('RUNNER_CONNECTION_PRESETS'));
    if ('presets' in presets) config.connectionPresets = presets.presets;
    else problems.push(presets.problem);
  }
  if (spec.orgId) config.orgId = need('RUNNER_ORG_ID');
  config.coreUrl = url('CORE_URL', true, coreSchemes);
  config.corePublicUrl = url('RUNNER_CORE_PUBLIC_URL', false, coreSchemes);
  if (role === 'vault') config.vaultCoreUrl = url('RUNNER_VAULT_CORE_URL', false, internalSchemes);
  else forbid('RUNNER_VAULT_CORE_URL', 'this private core link belongs to the vault');
  if (spec.core?.token) config.coreToken = secret(spec.core.token);
  for (const t of ['CORE_DIRECTORY_TOKEN', 'CORE_CLAIM_TOKEN', 'CORE_RELEASE_TOKEN']) {
    if (t !== spec.core?.token) forbid(t, 'each process holds only its own core token');
  }

  const pg = ['postgres:', 'postgresql:'];
  if (spec.database && !(role === 'worker' && env.RUNNER_SANDBOX_BACKEND === 'kubernetes')) config.databaseUrl = url('RUNNER_DATABASE_URL', true, pg);
  else forbid('RUNNER_DATABASE_URL', 'it has no database access');
  if (spec.schedulerDatabase) config.schedulerDatabaseUrl = url('RUNNER_SCHEDULER_DATABASE_URL', true, pg);
  else forbid('RUNNER_SCHEDULER_DATABASE_URL', 'only runner-api runs the scheduler');

  if (role === 'api' || role === 'gateway' || role === 'sandbox-ctl' || role === 'vault') {
    config.runners = runnerList(role === 'api');
    config.runnerIds = config.runners.filter(({ kind }) => kind === 'native').map(({ id }) => id);
    config.anthropicRunnerId = config.runners.find(({ kind }) => kind === 'anthropic')?.id;
  }

  /**
   * `RUNNER_RUNNERS` (JSON `RunnerEntry[]`), or the older single-kind
   * variables: `RUNNER_ALLOWED_RUNNER_IDS` (native runner IDs) and, for
   * runner-api, `RUNNER_GKE_WORKER_URL` with `RUNNER_INSTALL_WORKER_CAPACITY`.
   */
  function runnerList(heartbeats: boolean): RunnerEntry[] {
    const raw = get('RUNNER_RUNNERS');
    if (raw === undefined) return legacyRunners(heartbeats);
    for (const name of ['RUNNER_ALLOWED_RUNNER_IDS', 'RUNNER_GKE_WORKER_URL', 'RUNNER_INSTALL_WORKER_CAPACITY']) {
      forbid(name, 'RUNNER_RUNNERS replaces it');
    }
    const bad = () => {
      problems.push('RUNNER_RUNNERS must be a JSON list of runners {id, group_id, kind: native|anthropic, worker_url?, ' +
        'capacity}, with unique IDs and worker URLs and at most one anthropic runner');
      return [];
    };
    let parsed: unknown;
    try { parsed = JSON.parse(raw); } catch { return bad(); }
    if (!Array.isArray(parsed) || parsed.length === 0) return bad();
    const entries: RunnerEntry[] = [];
    for (const item of parsed as unknown[]) {
      if (!item || typeof item !== 'object' || Array.isArray(item)) return bad();
      const { id, group_id, kind, worker_url, capacity, ...rest } = item as Record<string, unknown>;
      if (Object.keys(rest).length || !runnerIdentifier(id) || !runnerIdentifier(group_id) ||
          (kind !== 'native' && kind !== 'anthropic') ||
          typeof capacity !== 'number' || !Number.isSafeInteger(capacity) || capacity < 1 || capacity > 10_000 ||
          (worker_url !== undefined && typeof worker_url !== 'string')) return bad();
      const wake = worker_url === undefined ? undefined : internalUrl(worker_url);
      if (worker_url !== undefined && !wake) return bad();
      entries.push({ id, group_id, kind, ...(wake && { worker_url: wake }), capacity });
    }
    const urls = entries.flatMap(({ worker_url }) => worker_url ? [worker_url] : []);
    if (new Set(entries.map(({ id }) => id)).size !== entries.length || new Set(urls).size !== urls.length ||
        entries.filter(({ kind }) => kind === 'anthropic').length > 1) return bad();
    // A group is single-kind (design §5.2).
    const nativeGroups = new Set(entries.filter(({ kind }) => kind === 'native').map(({ group_id }) => group_id));
    if (entries.some(({ kind, group_id }) => kind === 'anthropic' && nativeGroups.has(group_id))) {
      problems.push('RUNNER_RUNNERS must give the anthropic runner its own group, not a native runner\'s');
      return [];
    }
    return entries;
  }
  function legacyRunners(heartbeats: boolean): RunnerEntry[] {
    const ids = need('RUNNER_ALLOWED_RUNNER_IDS')?.split(',').map((id) => id.trim()) ?? [];
    if (ids.some((id) => !runnerIdentifier(id))) {
      problems.push('RUNNER_ALLOWED_RUNNER_IDS must be a comma-separated list of runner IDs');
    }
    const workerUrl = heartbeats ? url('RUNNER_GKE_WORKER_URL', false, ['http:', 'https:']) : undefined;
    let capacity = 0;
    if (workerUrl !== undefined) {
      capacity = Number(get('RUNNER_INSTALL_WORKER_CAPACITY'));
      if (!Number.isSafeInteger(capacity) || capacity < 1) {
        problems.push('RUNNER_INSTALL_WORKER_CAPACITY must be a positive integer when RUNNER_GKE_WORKER_URL is set');
      }
      if (ids.length !== 1) problems.push('RUNNER_GKE_WORKER_URL needs exactly one runner ID (use RUNNER_RUNNERS for more)');
    }
    return ids.map((id) => ({ id, group_id: '', kind: 'native' as const,
      ...(workerUrl !== undefined && ids.length === 1 && { worker_url: workerUrl }), capacity }));
  }
  function internalUrl(value: string): string | undefined {
    try {
      const u = new URL(value);
      if (!internalSchemes.includes(u.protocol) || u.username || u.password || u.search || u.hash) return undefined;
      return value.replace(/\/+$/, '');
    } catch {
      return undefined;
    }
  }
  if (spec.runner) {
    config.runnerId = need('RUNNER_ID');
    config.groupId = need('RUNNER_GROUP_ID');
  }

  const workerMapName = role === 'api' ? 'RUNNER_WORKER_API_TOKENS'
    : role === 'vault' ? 'RUNNER_WORKER_VAULT_TOKENS' : 'RUNNER_WORKER_GATEWAY_TOKENS';
  const usesWorkerMap = role === 'api' || ((role === 'gateway' || role === 'vault') &&
    (Boolean(get(workerMapName)) || (config.runnerIds?.length ?? 0) > 1));
  for (const caller of spec.callers) {
    if (caller === 'worker' && usesWorkerMap) continue;
    // A control plane without an Anthropic runner takes no Anthropic process tokens.
    if (ANTHROPIC_CALLERS.includes(caller) && role !== 'anthropic' && !config.anthropicRunnerId) continue;
    // Cloud-only installs do not deploy a sandbox worker.
    if (role === 'vault' && caller === 'anthropic-sandbox' && !get(tokenVar(caller, role))) continue;
    const v = secret(tokenVar(caller, role));
    if (v) config.inboundTokens[caller] = v;
  }
  if (usesWorkerMap) {
    const name = workerMapName;
    const raw = need(name);
    if (raw) {
      try {
        const tokens = JSON.parse(raw) as Record<string, unknown>;
        if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) throw new Error();
        const entries = Object.entries(tokens);
        const values = Object.values(tokens);
        if (!entries.length || entries.some(([id, value]) => !config.runnerIds?.includes(id) ||
            typeof value !== 'string' || value.length < MIN_TOKEN_LENGTH || !/^\S+$/.test(value)) ||
            config.runnerIds?.some((id) => !Object.hasOwn(tokens, id)) ||
            new Set([...values, ...Object.values(config.inboundTokens)]).size !== values.length + Object.keys(config.inboundTokens).length) {
          throw new Error();
        }
        config.workerTokens = tokens as Record<string, string>;
      } catch {
        problems.push(`${name} must map each installed runner ID to a unique token of at least 32 characters`);
      }
    }
  }
  for (const callee of spec.callees) {
    const v = secret(tokenVar(role, callee));
    if (v) config.outboundTokens[callee] = v;
    const u = url(URL_NAME[callee], true, internalSchemes);
    if (u) config.urls[callee] = u;
  }

  // The two peers already share a unique process token. Derive a distinct
  // reverse-direction credential so it cannot authenticate ledger requests.
  const peer = role === 'gateway' ? config.outboundTokens.api : role === 'api' ? config.inboundTokens.gateway : undefined;
  if (peer) {
    const token = createHmac('sha256',peer).update('runbook.api-to-gateway.assistant.v1').digest('base64url');
    if (role === 'gateway') config.inboundTokens.api = token;
    else if (config.decisionGatewayUrl) {
      config.outboundTokens.gateway = token;
      config.urls.gateway = config.decisionGatewayUrl;
    }
  }

  // The gateway uses this separate peer for live function fences and late
  // identity minting. Old deployments can omit it and keep legacy egress.
  const gatewayVaultToken = 'RUNNER_TOKEN_GATEWAY_VAULT';
  if (get(gatewayVaultToken)) {
    if (role === 'vault') {
      const token = secret(gatewayVaultToken);
      if (token && (Object.values(config.inboundTokens).includes(token) || Object.values(config.workerTokens ?? {}).includes(token))) problems.push(`${gatewayVaultToken} must be unique`);
      else if (token) config.inboundTokens.gateway = token;
    } else if (role === 'gateway') {
      const token = secret(gatewayVaultToken);
      const destination = url('VAULT_URL', true, internalSchemes);
      if (token) config.outboundTokens.vault = token;
      if (destination) config.urls.vault = destination;
    } else forbid(gatewayVaultToken, 'this peer token belongs to gateway and vault');
  }

  const kekVars = ['RUNNER_KEK_PROVIDER', 'RUNNER_KEK_LOCAL_FILE', 'RUNNER_KEK_GCP_KEY'];
  if (spec.kek) {
    const provider = need('RUNNER_KEK_PROVIDER');
    if (provider === 'local') {
      const file = need('RUNNER_KEK_LOCAL_FILE');
      if (file) config.kek = { provider, file };
    } else if (provider === 'gcp-kms') {
      const key = need('RUNNER_KEK_GCP_KEY');
      if (key && !/^projects\/[^/]+\/locations\/[^/]+\/keyRings\/[^/]+\/cryptoKeys\/[^/]+$/.test(key)) {
        problems.push('RUNNER_KEK_GCP_KEY must be projects/…/locations/…/keyRings/…/cryptoKeys/…');
      } else if (key) config.kek = { provider, key };
    } else if (provider !== undefined && LATER_KEK_PROVIDERS.includes(provider)) {
      problems.push(`RUNNER_KEK_PROVIDER "${provider}" is not supported in this release (use ${KEK_PROVIDERS.join(' or ')})`);
    } else if (provider !== undefined) {
      problems.push(
        `RUNNER_KEK_PROVIDER "${provider.slice(0, 32)}" is unknown (one of ${KEK_PROVIDERS.join(', ')})`,
      );
    }
  } else {
    for (const v of kekVars) forbid(v, 'only the vault holds key-encryption keys');
  }

  if (spec.docker) config.dockerSocket = get('RUNNER_DOCKER_SOCKET') ?? '/var/run/docker.sock';
  else forbid('RUNNER_DOCKER_SOCKET', 'only sandbox-ctl owns the container runtime');

  if (problems.length > 0) throw new ConfigError(role, problems);
  return config;
}

/** Narrow an optional field that `loadConfig` already checked for this role. */
export function loadInstallId(env: Record<string, string | undefined> = process.env): string {
  const id = env.RUNNER_INSTALL_ID;
  if (!id || !/^[A-Za-z0-9_-]+$/.test(id)) throw new Error('RUNNER_INSTALL_ID is required');
  return id;
}

export function required<T>(value: T | undefined, name: string): T {
  if (value === undefined) throw new Error(`configuration is missing ${name}`);
  return value;
}
