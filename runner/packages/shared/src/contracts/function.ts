import { createHash } from 'node:crypto';
import type { SandboxStartGrant } from './internal.ts';

import { FUNCTION_LIMIT_CEILINGS, FUNCTION_LIMIT_DEFAULTS, FUNCTION_PROTOCOL,
  type FunctionClaimCapability, type FunctionLimits, type FunctionEnvironmentPin, type FunctionRuntime,
} from './function-types.ts';

export * from './function-types.ts';
export const FUNCTION_LIMITS = {
  source: 128 * 1024, stdin: 64 * 1024, stdout: 64 * 1024, stderr: 32 * 1024,
  timeoutMs: 300_000, defaultTimeoutMs: 30_000, vcpu: 1, gib: 0.5, pids: 32, scratchMiB: 32,
  // Waiting for a sandbox (a cold node, scheduling) has its own bound and does
  // not spend the step's run time; the core's signed deadline still caps both.
  provisionMs: 300_000,
} as const;
export const FUNCTION_RESOURCES = { vcpu: FUNCTION_LIMITS.vcpu, gib: FUNCTION_LIMITS.gib };
export const GKE_FUNCTION_RESOURCES = { ...FUNCTION_RESOURCES, vcpu: 0.5 };
export const FUNCTION_SENTINEL = 'function';

export type FunctionSandboxRequest = SandboxStartGrant & { source: string; stdin: string };
export interface FunctionSandboxEnvironment {
  image: string;
  runtime: FunctionRuntime;
  timeout_s: number;
  vcpu: number;
  egress: { host: string; label: 'read' | 'write' }[] | null;
}
export type FunctionFailure = 'transient' | 'invalid_output' | 'invalid_input' | 'artifact_digest_mismatch' |
  'capability_mismatch' | 'policy_denied' | 'process_exit' | 'output_limit' | 'timeout' | 'redaction_failed' | 'environment_unavailable' |
  'environment_retired' | 'runtime_mismatch' | 'quota_exhausted' | 'execution_failed' | 'connection_unavailable' | 'sandbox_unavailable' |
  'artifact_unavailable' | 'vault_unavailable' | 'sandbox_lost' | 'output_redacted';
export interface FunctionFinish {
  protocol_version: typeof FUNCTION_PROTOCOL;
  failure?: FunctionFailure;
  exit_code?: number;
}
export interface FunctionHttpRequest {
  connection: string; method: string; url: string; headers?: Record<string, string[]>; body_base64?: string;
}
export interface FunctionHttpResponse {
  status: number; headers: Record<string, string[]>; body_base64: string; exchange_id?: string;
}
export interface FunctionRecordReceipt { exchange_id: string; provider_ref: string }

export const hexDigest = /^[0-9a-f]{64}$/;
export const imageDigest = /^sha256:[0-9a-f]{64}$/;
export const pinnedImage = /^[a-z0-9][a-z0-9./:_-]*@sha256:[a-f0-9]{64}$/;
export const wellFormedUtf8 = (value: string) => Buffer.from(value).toString('utf8') === value;
export const sourceDigest = (source: string) => createHash('sha256').update(source).digest('hex');
export const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 256;

export function validRelease(profile: unknown, release: unknown): boolean {
  if (typeof release !== 'string' || !/^\d{1,4}\.\d{1,4}\.\d{1,4}$/.test(release)) return false;
  const [major, minor] = release.split('.').map(Number);
  switch (profile) {
    case 'python@3.12': return major === 3 && minor === 12;
    case 'python@3.13': return major === 3 && minor === 13;
    case 'node@24': return major === 24 && minor! >= 12;
    case 'node@26': return major === 26;
    default: return false;
  }
}

export function validRuntime(value: unknown): value is FunctionRuntime {
  return record(value) && validRelease(value.profile, value.release) && typeof value.interpreter_path === 'string' &&
    /^\/(?:[a-zA-Z0-9_+-]+\/)*[a-zA-Z0-9_.+-]+$/.test(value.interpreter_path) &&
    value.interpreter_path.length <= 256 && !['.', '..'].includes(value.interpreter_path.split('/').at(-1)!);
}

export function validEnvironmentPin(value: unknown): value is FunctionEnvironmentPin {
  return record(value) && text(value.environment_id) && Number.isSafeInteger(value.environment_version) &&
    Number(value.environment_version) > 0 && validRelease(value.profile, value.release) &&
    typeof value.image_digest === 'string' && imageDigest.test(value.image_digest);
}

export function sameEnvironment(left: FunctionEnvironmentPin, right: FunctionEnvironmentPin) {
  return left.environment_id === right.environment_id && left.environment_version === right.environment_version &&
    left.profile === right.profile && left.release === right.release && left.image_digest === right.image_digest;
}

export function validFunctionClaim(value: unknown): value is FunctionClaimCapability {
  if (!record(value) || value.protocol_version !== FUNCTION_PROTOCOL || !text(value.project_id) || !text(value.claim_id) ||
      !Number.isSafeInteger(value.generation) || Number(value.generation) < 0 ||
      !Number.isSafeInteger(value.deadline_ms) || typeof value.code_digest !== 'string' || !hexDigest.test(value.code_digest) ||
      !record(value.purpose) || !record(value.execution)) return false;
  const { purpose, execution } = value;
  const draft = purpose.kind === 'draft_test';
  if (draft ? typeof purpose.draft_digest !== 'string' || !hexDigest.test(purpose.draft_digest)
    : purpose.kind === 'invocation' ? !text(purpose.invocation_id)
    : purpose.kind !== 'published' || !text(purpose.version_id)) return false;
  if (!text(execution.group_id) || !validEnvironmentPin(execution.environment) || !record(execution.connections) ||
    (execution.environment_name !== undefined && !text(execution.environment_name))) return false;
  const bindings = Object.entries(execution.connections);
  return bindings.length <= 8 && bindings.every(([name, binding]) =>
    text(name) && record(binding) && text(binding.connection_id) && typeof binding.fingerprint === 'string' &&
    hexDigest.test(binding.fingerprint) && typeof binding.permits_mutation === 'boolean' &&
    (binding.privilege === 'read' ? !binding.permits_mutation : !draft && (binding.privilege === 'write' || (purpose.kind !== 'invocation' && binding.privilege === 'destructive'))));
}

export function validProcessInput(value: unknown): boolean {
  if (!record(value) || Object.keys(value).length !== 2 || !record(value.inputs)) return false;
  const op = value.operation;
  return op === null || (record(op) && Object.keys(op).every((key) => key === 'reference' || key === 'provider_ref') &&
    text(op.reference) && (op.provider_ref === undefined ||
      (typeof op.provider_ref === 'string' && Buffer.byteLength(op.provider_ref) <= 512)));
}

export function validFunctionLimits(value: unknown): value is Partial<FunctionLimits> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, limit]) => Object.hasOwn(FUNCTION_LIMIT_CEILINGS, key) &&
      Number.isSafeInteger(limit) && limit >= 1 && limit <= FUNCTION_LIMIT_CEILINGS[key as keyof FunctionLimits]);
}

/** The defaults, overridden by each valid layer in turn (policy, then group). */
export function functionLimits(...layers: unknown[]): FunctionLimits {
  const limits = { ...FUNCTION_LIMIT_DEFAULTS };
  for (const layer of layers) {
    if (!layer || typeof layer !== 'object') continue;
    for (const key of Object.keys(limits) as (keyof FunctionLimits)[]) {
      const value = (layer as Record<string, unknown>)[key];
      if (validFunctionLimits({ [key]: value })) limits[key] = value as number;
    }
  }
  return limits;
}
