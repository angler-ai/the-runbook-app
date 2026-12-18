// Wire shapes also consumed by the browser.
export const FUNCTION_PROTOCOL = 1;
export const SOURCE_READ_CURSOR_BYTES = 91;

export type RuntimeProfile = 'python@3.12' | 'python@3.13' | 'node@24' | 'node@26';
export interface FunctionRuntime {
  profile: RuntimeProfile;
  release: string;
  interpreter_path: string;
}
export interface FunctionEnvironmentPin {
  environment_id: string;
  environment_version: number;
  profile: RuntimeProfile;
  release: string;
  image_digest: string;
}
export interface FunctionConnectionPin {
  connection_id: string;
  fingerprint: string;
  privilege: 'read' | 'write' | 'destructive';
  permits_mutation: boolean;
}
export interface ReviewedFunctionBinding { pin: FunctionConnectionPin; rules: unknown }
export interface FunctionExecutionPin {
  group_id: string;
  environment_name?: string;
  environment: FunctionEnvironmentPin;
  connections: Record<string, FunctionConnectionPin>;
}
export interface FunctionClaimCapability {
  protocol_version: typeof FUNCTION_PROTOCOL;
  project_id: string;
  purpose: { kind: 'published'; version_id: string } | { kind: 'draft_test'; draft_digest: string }
    | { kind: 'invocation'; invocation_id: string };
  claim_id: string;
  generation: number;
  code_digest: string;
  execution: FunctionExecutionPin;
  deadline_ms: number;
}
export interface FunctionOperation { reference: string; provider_ref?: string }
export interface FunctionArtifact {
  source: string;
  inputs: Record<string, unknown>;
  input_schema: object;
  output_schema: object;
  operation: FunctionOperation | null;
}
export interface FunctionCatalogEntry {
  pin: FunctionEnvironmentPin;
  name: string;
  status: 'available' | 'deprecated' | 'missing' | 'retired';
  replacement?: string;
  removal_at?: string;
  default?: boolean;
}
export interface FunctionRunnerCapability {
  invocation_protocol_version?: 1;
  json_body_auth?: true;
  protocol_version: typeof FUNCTION_PROTOCOL;
  environments: FunctionEnvironmentPin[];
  catalog?: FunctionCatalogEntry[];
  bindings?: Record<string, Record<string, ReviewedFunctionBinding>>;
}

/** Per-project daily function quotas and per-step egress limits on managed connections. */
export interface FunctionLimits {
  starts_per_day: number;
  vcpu_seconds_per_day: number;
  egress_requests: number;
  egress_request_timeout_s: number;
  egress_response_bytes: number;
  egress_step_bytes: number;
}
export const FUNCTION_LIMIT_DEFAULTS: FunctionLimits = {
  starts_per_day: 1000, vcpu_seconds_per_day: 5000, egress_requests: 32, egress_request_timeout_s: 15,
  egress_response_bytes: 1024 * 1024, egress_step_bytes: 4 * 1024 * 1024,
};
// The response and timeout ceilings match what the gateway allows unmanaged traffic.
export const FUNCTION_LIMIT_CEILINGS: FunctionLimits = {
  starts_per_day: 100_000, vcpu_seconds_per_day: 1_000_000, egress_requests: 1024, egress_request_timeout_s: 30,
  egress_response_bytes: 8 * 1024 * 1024, egress_step_bytes: 64 * 1024 * 1024,
};
