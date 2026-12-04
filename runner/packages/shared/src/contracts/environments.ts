import type { FunctionRuntime } from './function-types.ts';
import type { CredentialFile, EnvironmentCredential } from '../credential-source.ts';
import type { AgentCeiling } from './core.ts';
import type { SandboxSize } from './internal.ts';

export interface EnvironmentBudgets {
  cost_per_day_usd?: number | null;
  cost_per_month_usd?: number | null;
  concurrency?: number | null;
  max_step_cost_usd?: number | null;
  max_run_cost_usd?: number | null;
  alert_threshold_percent?: number | null;
}

export interface EnvironmentConfig {
  image: string | null;
  setup: string | null;
  setup_timeout_s: number;
  env: Record<string, string>;
  credential_env: Record<string, EnvironmentCredential>;
  size: SandboxSize;
  timeout_s: number;
  egress: AgentCeiling['hosts'] | null;
  budgets: EnvironmentBudgets;
  function_runtime?: FunctionRuntime;
  /**
   * Where the Anthropic runner's built-in tools run: Anthropic's cloud
   * sandbox (the default) or our sandboxes (`self_hosted`). The native runner
   * ignores it.
   */
  sandbox?: 'cloud' | 'self_hosted';
  /** The Claude Console environment key for a self-hosted environment on a Claude API provider (a credential ID). */
  environment_key_credential_id?: string;
  /** The Managed Agents queue this environment key was generated for. */
  environment_key_ma_environment_id?: string;
}

/**
 * A self-hosted environment's Managed Agents queue on one Claude API provider
 * that agents of an Anthropic group use: `creating` until the coordinator has
 * created it, `needs_key` until a key generated for exactly
 * `ma_environment_id` in the Claude Console is bound (and usable), `ready` after.
 */
export interface ManagedAgentsEnvironmentState {
  provider_id: string;
  ma_environment_id: string | null;
  key_bound: boolean;
  /**
   * A key is bound to this queue but can't be released: it isn't shared with
   * an Anthropic group by name (`group`) or isn't active (`inactive`).
   */
  key_problem: 'group' | 'inactive' | null;
  state: 'creating' | 'needs_key' | 'ready';
}

export interface Environment extends EnvironmentConfig {
  /** Managed Agents IDs available for binding a Claude API environment key. */
  managed_agents_environment_ids?: string[];
  /** Per provider, the self-hosted queue's setup state (single-environment reads only; absent when none). */
  managed_agents_environments?: ManagedAgentsEnvironmentState[];
  id: string;
  name: string;
  description: string;
  version: number;
  version_id: string;
  is_default: boolean;
  image_digest: string | null;
  image_approved: boolean;
  created_at: string;
  updated_at: string;
}

export interface SandboxEnvironment {
  image: string | null;
  custom: boolean;
  size: SandboxSize;
  env: Record<string, string>;
  credential_names: string[];
  /**
   * The credential variables, by name. `value` is true only where a project
   * admin turned on the real value for the agent's binding; the gateway
   * still checks that against the egress policy before handing it out.
   * Absent from older runner APIs.
   */
  credential_variables?: SandboxCredentialVariable[];
  setup: string | null;
  setup_timeout_s: number;
}

/** One credential variable, as sandbox-ctl asks the gateway for it. */
export interface SandboxCredentialVariable {
  name: string;
  credential_id: string;
  /** A project admin turned on the real value for this binding. */
  value: boolean;
  /** The placeholder is replaced in requests (a `secret`), not used for a header. */
  substitute: boolean;
  /** Hostless and file-only targets cannot fall back to a placeholder. */
  placeholder?: false;
  file?: CredentialFile;
}
