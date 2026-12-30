// Shared contracts: routes between runner processes (plan "Runner internal
// routes"). Every call carries `Authorization: Bearer <process token>` (one
// random token per calling process and callee, from the install's generated
// env) on an internal network.
import type { pricedProfile } from '../model-pricing.ts';
import type { components } from '../generated/core-openapi.ts';
import type { Delivery, Label } from './core.ts';
import type { FunctionLimits } from './function-types.ts';

/** `anthropic` is the Anthropic Runner's coordinator; `anthropic-sandbox` its self-hosted sandbox worker. */
export type RunnerProcess = 'api' | 'worker' | 'sandbox-ctl' | 'vault' | 'gateway' | 'anthropic' | 'anthropic-sandbox';

export interface InternalRoute {
  process: RunnerProcess;
  method: 'GET' | 'POST' | 'PUT' | 'DELETE' | 'ALL' | 'CONNECT';
  path: string;
  /** The processes allowed to call it. */
  callers: readonly (RunnerProcess | 'sandbox')[];
}

export const INTERNAL_ROUTES: readonly InternalRoute[] = [
  { process: 'vault', method: 'POST', path: '/internal/assistant/check', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/assistant/stream', callers: ['api'] },
  { process: 'vault', method: 'DELETE', path: '/internal/assistant/{id}', callers: ['api'] },
  { process: 'gateway', method: 'POST', path: '/assistant/stream', callers: ['api'] },
  { process: 'api', method: 'POST', path: '/internal/assistant/reserve', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/assistant/settle', callers: ['gateway'] },
  { process: 'worker', method: 'POST', path: '/internal/wake', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/seal/{credential_id}/{field}', callers: ['api'] },
  { process: 'vault', method: 'GET', path: '/internal/ingest-key', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/vertex/validate', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/capability', callers: ['worker', 'sandbox-ctl', 'anthropic'] },
  { process: 'vault', method: 'POST', path: '/internal/release', callers: ['worker', 'anthropic'] },
  { process: 'vault', method: 'POST', path: '/internal/oauth/rejected', callers: ['worker', 'anthropic'] },
  { process: 'vault', method: 'POST', path: '/internal/end-claim', callers: ['worker', 'anthropic'] },
  { process: 'vault', method: 'POST', path: '/internal/credentials/{credential_id}/revoke', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/credentials/{credential_id}/destroy', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/credentials/{credential_id}/label/{operation}', callers: ['api'] },
  { process: 'gateway', method: 'DELETE', path: '/internal/material/credentials/{credential_id}', callers: ['vault'] },
  { process: 'vault', method: 'POST', path: '/internal/test/{credential_id}', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/mcp/discover', callers: ['api'] },
  { process: 'gateway', method: 'POST', path: '/internal/mcp/discover', callers: ['vault'] },
  { process: 'gateway', method: 'POST', path: '/internal/material', callers: ['vault'] },
  { process: 'gateway', method: 'POST', path: '/internal/material/end-claim', callers: ['vault'] },
  { process: 'gateway', method: 'DELETE', path: '/internal/material/{release_id}', callers: ['vault'] },
  // Not in the plan's table: how the vault asks the gateway to run a
  // connection test with a test release (see the deviations file).
  { process: 'gateway', method: 'POST', path: '/internal/test', callers: ['vault'] },
  { process: 'gateway', method: 'POST', path: '/internal/claims/redact', callers: ['worker', 'anthropic'] },
  { process: 'gateway', method: 'POST', path: '/internal/claims/transcript', callers: ['worker', 'anthropic'] },
  { process: 'gateway', method: 'POST', path: '/model/generate', callers: ['worker'] },
  { process: 'gateway', method: 'ALL', path: '/mcp/{step_run_id}', callers: ['worker', 'anthropic'] },
  { process: 'gateway', method: 'CONNECT', path: '*', callers: ['sandbox'] },
  { process: 'gateway', method: 'POST', path: '/internal/sandboxes', callers: ['sandbox-ctl'] },
  { process: 'gateway', method: 'POST', path: '/internal/sandboxes/{sandbox_id}/renew', callers: ['sandbox-ctl'] },
  { process: 'gateway', method: 'DELETE', path: '/internal/sandboxes/{sandbox_id}', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/admission', callers: ['worker', 'anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/slots/{slot_id}/release', callers: ['worker', 'anthropic'] },
  { process: 'api', method: 'GET', path: '/internal/slots/sandboxes', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/slots/sandbox/{sandbox_id}/release', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/slots/{slot_id}/cost', callers: ['worker', 'anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/slots/{slot_id}/heartbeat', callers: ['worker', 'anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/model/verified', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/egress/charge', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/egress/policy', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/mcp/snapshot', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/mcp/tool-calls', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/transcripts', callers: ['gateway'] },
  { process: 'api', method: 'POST', path: '/internal/ledger/reserve', callers: ['gateway', 'sandbox-ctl', 'anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/ledger/settle', callers: ['gateway', 'sandbox-ctl', 'anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/functions/catalog', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/functions/environment', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/compute/rates', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/sandboxes/{sandbox_id}/meter', callers: ['sandbox-ctl'] },
  { process: 'api', method: 'POST', path: '/internal/compute/probe-alert', callers: ['sandbox-ctl'] },
  { process: 'sandbox-ctl', method: 'GET', path: '/internal/functions/capabilities', callers: ['worker'] },
  { process: 'sandbox-ctl', method: 'POST', path: '/internal/functions', callers: ['worker'] },
  { process: 'sandbox-ctl', method: 'POST', path: '/internal/sandboxes/{id}/function', callers: ['worker'] },
  { process: 'sandbox-ctl', method: 'POST', path: '/internal/sandboxes', callers: ['worker', 'anthropic'] },
  { process: 'sandbox-ctl', method: 'POST', path: '/internal/sandboxes/{id}/renew', callers: ['worker', 'anthropic'] },
  { process: 'sandbox-ctl', method: 'POST', path: '/internal/sandboxes/{id}/exec', callers: ['worker', 'anthropic'] },
  { process: 'sandbox-ctl', method: 'GET', path: '/internal/sandboxes/{id}/files/*', callers: ['worker', 'anthropic'] },
  { process: 'sandbox-ctl', method: 'PUT', path: '/internal/sandboxes/{id}/files/*', callers: ['worker', 'anthropic'] },
  { process: 'sandbox-ctl', method: 'DELETE', path: '/internal/sandboxes/{id}', callers: ['worker', 'anthropic'] },
  // The Anthropic Runner (design §5.3). `anthropic` acts for the install's Anthropic runner.
  { process: 'api', method: 'POST', path: '/internal/anthropic/step', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/model/verified', callers: ['anthropic'] },
  { process: 'api', method: 'PUT', path: '/internal/anthropic/agents/{agent_version_id}', callers: ['anthropic'] },
  { process: 'api', method: 'PUT', path: '/internal/anthropic/environments/{environment_version_id}', callers: ['anthropic'] },
  { process: 'api', method: 'GET', path: '/internal/anthropic/environments/pending', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/environments/{environment_version_id}/claim', callers: ['anthropic'] },
  { process: 'api', method: 'DELETE', path: '/internal/anthropic/environments/{environment_version_id}/claim', callers: ['anthropic'] },
  { process: 'api', method: 'PUT', path: '/internal/anthropic/sessions/{step_run_id}', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/claim-owner', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/supersede', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/deleted', callers: ['anthropic'] },
  { process: 'api', method: 'GET', path: '/internal/anthropic/sessions/stale', callers: ['anthropic'] },
  { process: 'api', method: 'GET', path: '/internal/anthropic/sessions/expired', callers: ['anthropic'] },
  { process: 'api', method: 'GET', path: '/internal/anthropic/sessions/by-session/{session_id}', callers: ['anthropic', 'anthropic-sandbox'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/sessions/{step_run_id}/settle', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/anthropic/audit', callers: ['anthropic'] },
  { process: 'api', method: 'POST', path: '/internal/runners/{runner_id}/state', callers: ['anthropic'] },
  { process: 'vault', method: 'POST', path: '/internal/anthropic/provider-key', callers: ['anthropic'] },
  // Anthropic vault storage (design §6.6): list (metadata and keys), create, link, update, archive or unlink vaults.
  { process: 'vault', method: 'GET', path: '/internal/anthropic/vaults', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/anthropic/vaults', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/anthropic/vaults/link', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/anthropic/vaults/{vault_id}/update', callers: ['api'] },
  { process: 'vault', method: 'POST', path: '/internal/anthropic/vaults/{vault_id}/remove', callers: ['api'] },
  { process: 'anthropic', method: 'POST', path: '/internal/wake', callers: ['api'] },
  { process: 'anthropic', method: 'POST', path: '/internal/anthropic/exec/{session_id}', callers: ['anthropic-sandbox'] },
];

export interface SlotOutcome {
  claim_id: string;
  generation: number;
  status: components['schemas']['ReportStatus'];
  idle_stop: boolean;
}

/** The header that carries a step's capability on the gateway's MCP endpoint. */
export const CAPABILITY_HEADER = 'X-Runbook-Capability';
export const MCP_ACCESS_BLOCKED = -32040;
export interface McpAccessBlocked {
  kind: 'missing_access' | 'insufficient_scope';
  release_id?: string;
  token_version?: number;
}

export interface McpDiscoveryRequest {
  url: string;
  transport: 'streamable-http' | 'sse';
  credential_id?: string;
  release_id?: string;
}

export interface ConnectionLimits { requests: number; response_bytes: number }
export type ConnectionCharge = { connection: string; max_requests: number } | { response_bytes: number };
export const CONNECTION_LIMIT_DEFAULTS = { requests: 32, response_bytes: 4194304 };
export const CONNECTION_LIMIT_CEILINGS = { requests: 200, response_bytes: 33554432 };

export function validConnectionLimits(value: unknown): value is ConnectionLimits {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 2) return false;
  const { requests, response_bytes } = value as ConnectionLimits;
  return Number.isSafeInteger(requests) && requests >= 1 && requests <= CONNECTION_LIMIT_CEILINGS.requests &&
    Number.isSafeInteger(response_bytes) && response_bytes >= 1 && response_bytes <= CONNECTION_LIMIT_CEILINGS.response_bytes;
}

export interface EgressPolicy {
  connectionLimits?: ConnectionLimits;
  destructive: boolean;
  layers: readonly Record<string, 'read' | 'write'>[];
  credentialLabels: Record<string, Label>;
  bindingHashes?: Record<string, string>;
  connectionNames?: Record<string, string>;
  /** Credentials whose real value may go into the sandbox environment (a `secret` with `env_value` on the agent's binding). */
  envValues?: string[];
  /** A function step's egress limits; absent for other steps, which keep the defaults. */
  functionLimits?: FunctionLimits;
}

export const TRANSCRIPT_ROLES = ['system', 'input', 'model', 'tool', 'output'] as const;
export type TranscriptRole = (typeof TRANSCRIPT_ROLES)[number];
export const MAX_TRANSCRIPT_BYTES = 32 * 1024;

export interface ToolCallRecord {
  read_only?: boolean;
  capability: string;
  server_id: string;
  tool: string;
  args_redacted: Record<string, unknown>;
  args_bytes: number;
  result_bytes: number;
  duration_ms: number;
  error?: 'tool_failed' | 'tool_unavailable';
}

// vault

export interface SealRequest {
  /** HPKE blob from `sealSecret` (base64url). */
  blob: string;
}
export interface SealResponse {
  credential_id: string;
  field: string;
  version: number;
  /** Absent for a credential stored in an Anthropic vault (design §6.6): nothing of the value is kept. */
  fingerprint?: string;
  /**
   * An MCP credential stored in an Anthropic vault: whether the vault process
   * listed the server's tools with it (`credentials.anthropic_tools`).
   */
  tools_status?: 'discovered' | 'unknown';
}

export interface IngestKeyResponse {
  ingest_key_id: string;
  /** base64url raw X25519 public key. */
  public_key: string;
  /** RFC 3339. */
  expires_at: string;
  org_id?: string;
  install_id?: string;
  /** Base64url Ed25519 signature from the vault's registered identity. */
  identity_signature?: string;
}

export interface CapabilityRequest {
  step_run_id: string;
  claim_id: string;
  generation: number;
  runner_id: string;
}
export interface CapabilityResponse {
  /** A core grant of kind `capability`. */
  capability: string;
  expires_at: string;
}

export interface ReleaseRequest {
  capability: string;
  credential_id: string;
  delivery: Delivery;
}
/** Material is pushed to the gateway, never returned. */
export interface ReleaseResponse {
  release_id: string;
  material_handle: string;
  expires_at: string;
}

export interface TestRequest {
  credential_id: string;
}
export type TestErrorClass = 'unauthorized' | 'forbidden' | 'unreachable' | 'tls' | 'unexpected-response';
export const TEST_ERROR_CLASSES: readonly TestErrorClass[] = [
  'unauthorized',
  'forbidden',
  'unreachable',
  'tls',
  'unexpected-response',
];
export interface TestResponse {
  ok: boolean;
  error_class?: TestErrorClass;
}

// gateway

/** What a release delivers: the secret fields of one credential version. */
export interface ReleaseMaterial {
  fields: Record<string, string>;
  /** Only the OAuth access token is projected into this shape. */
  mcp_oauth?: { access_token: string; token_version: number; generation: number };
}

export interface ClaimFence {
  sub: string;
  claim_id: string;
  generation: number;
  runner_id: string;
}

export interface MaterialPush {
  assistant?: {
    /** Body hash from the core assertion verified independently by the vault. */
    requestHash: string;
    profile: NonNullable<ReturnType<typeof pricedProfile>>;
  };
  /** Required for live step releases. Absent for vault connection tests and assistant calls. */
  claim_id?: string;
  generation?: number;
  runner_id?: string;
  release_id: string;
  step_run_id: string;
  credential_id: string;
  delivery: Delivery;
  credential_type?: string;
  /** Vault-only test releases distinguish an explicit root path from the legacy default. */
  explicit_test_path?: true;
  /** The credential's destination binding (canonical form; see binding.ts). */
  binding: Record<string, unknown>;
  material: ReleaseMaterial;
  /** RFC 3339; the gateway drops the material then unless pushed again. */
  expires_at: string;
}

/** A connection test the gateway runs with a test release's material. */
export interface GatewayTestRequest {
  release_id: string;
  request: {
    method: 'GET' | 'POST' | 'HEAD';
    url: string;
    headers?: Record<string, string>;
    body?: string;
  };
}
/** The gateway reports only the status or a network failure class. */
export type GatewayTestResponse =
  | { outcome: 'response'; status: number }
  | { outcome: 'unreachable' | 'tls' };

export interface ModelGenerateRequest {
  capability: string;
  profile: string;
  request: Record<string, unknown>;
}

export interface SandboxListenerRequest {
  capability: string;
  sandbox_id: string;
  listen_host?: string;
  function_egress?: { host: string; label: 'read' | 'write' }[] | null;
}
export interface SandboxListenerResponse {
  proxy_url: string;
  listener_secret: string;
  ca_pem: string;
  /** The sandbox's credential variables: placeholders made by the gateway, or a real value where allowed. */
  env?: Record<string, string>;
  /** Set when the step holds an `aws-keys` credential: stand-in keys and settings for the AWS CLI. Never a real value. */
  aws_env?: Record<string, string>;
}

// api (scheduler and ledger)

export interface AdmissionRequest {
  runner_id: string;
  free_slots: number;
}
export interface AdmissionResponse {
  items: { step_run_id: string; slot_id: string; kind?: 'step' | 'decision' | 'function' }[];
}
export interface ReserveRequest {
  concurrent_upper_usd?: number;
  minimum_usd?: number;
  headroom_usd?: number;
  capability: string;
  amount_usd: number;
  kind: 'model' | 'compute';
  /** A worker sandbox start must take a fresh hold. Never replay an existing launch after a controller restart. */
  exclusive_compute?: true;
  function_hold?: { vcpu_seconds: number; gib_seconds: number };
}
// A legacy ledger must reject retries even if the API serving the rates
// probe supported exclusive holds. Stored reservations still use compute.
export type ReserveWireRequest = ReserveRequest | (Omit<ReserveRequest, 'kind'> & { kind: 'compute_retry' });
export interface ReserveResponse {
  amount_usd?: number;
  reservation_id: string;
}
export type BudgetLevel = 'assistant' | 'assistant_user' | 'step' | 'run' | 'agent' | 'project' | 'environment' | 'group' | 'org';
export type BudgetPeriod = 'step' | 'run' | 'day' | 'month';
const budgetLevels: ReadonlySet<string> = new Set<BudgetLevel>(['assistant', 'assistant_user', 'step', 'run', 'agent', 'project', 'environment', 'group', 'org']);
/** 402 body. `level` alone is what releases before 0.3.3 sent. */
export interface ReserveRefused {
  level: BudgetLevel | 'function_quota';
  /** The cap's period: `day` or `month` for shared caps. */
  period?: BudgetPeriod;
}
/**
 * The limiting scope of a budget refusal as it appears in a step's failure
 * reason (`limit:<scope>`): `step`, `run`, or `<level>:<day|month>`, such as
 * `environment:day`. Anything unrecognised is `undefined`, never passed on.
 */
export function budgetScope(refusal: { level?: unknown; period?: unknown } | null | undefined): string | undefined {
  const { level, period } = refusal ?? {};
  if (level === 'function_quota') return level;
  if (typeof level !== 'string' || !budgetLevels.has(level)) return undefined;
  return (period === 'day' || period === 'month') && level !== 'step' && level !== 'run' ? `${level}:${period}` : level;
}
export interface SettleRequest {
  reservation_id: string;
  actual_usd: number;
  usage: Record<string, number>;
  usage_pending?: boolean;
  /**
   * sandbox-ctl: the compute hold went unused because the sandbox never
   * started. The ledger releases it (no charge, no usage, no function start),
   * so a retried creation in the same claim can take a fresh hold. Requires a
   * zero amount and usage. An older ledger ignores it and settles at zero.
   */
  unused?: boolean;
}

// sandbox-ctl

export type SandboxSize = 'small' | 'medium' | 'large';
// On retry the capability travels only in x-runbook-capability, so a
// legacy controller will reject the request before attempting a launch.
export type SandboxStartGrant = { capability: string; retry?: false } | { capability?: never; retry: true };
export type CreateSandboxRequest = SandboxStartGrant & {
  size: SandboxSize;
  image: string;
};
export interface CreateSandboxResponse {
  sandbox_id: string;
}
export interface ExecRequest {
  argv: string[];
  cwd: string;
  timeout_s: number;
  stdin?: string;
  return_partial?: boolean;
}
export interface ExecResponse {
  timed_out?: boolean;
  exit_code: number;
  stdout: string;
  /** The sandbox retained bounded head and tail output. */
  truncated?: boolean;
  /**
   * sandbox-ctl redacted part of stdout (a credential pattern or the
   * transport secret). For a function step the worker then fails the step
   * with `output_redacted`. Absent (an older sandbox-ctl) means not redacted.
   */
  stdout_redacted?: boolean;
  stderr: string;
}

/** The error body every runner route returns. Messages never carry values. */
export interface ErrorBody {
  error: { code: string; message: string };
}
