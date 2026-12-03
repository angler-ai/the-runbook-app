export type {
  Tool,
  ToolSnapshot as Snapshot,
  PinnedTools,
  PinToolsInput,
  ToolDrift,
  ToolConnection,
} from '../../../../runner/packages/shared/src/contracts/catalog.ts';
import type { Budget } from '../../../../runner/packages/shared/src/contracts/budgets.ts';
import type {
  Environment as SharedEnvironment,
  EnvironmentBudgets,
} from '../../../../runner/packages/shared/src/contracts/environments.ts';
export type { ManagedAgentsEnvironmentState } from '../../../../runner/packages/shared/src/contracts/environments.ts';

export type AgentToolCall = {
  id: string;
  archived?: true;
  archived_at?: string;
  server_id: string | null;
  tool: string;
  error?: string | null;
  step_run_id: string;
  created_at: string;
};

export type ToolLabel = 'read' | 'write' | 'destructive';
export type EgressRule = { host: string; label: 'read' | 'write' };
export type Share = { projects: 'all' | 'none' | string[] };
export type Named = { id: string; name: string };
export type Project = { id: string; title: string; slug: string };
export type Connection = Named & {
  url: string;
  transport: 'streamable-http' | 'sse';
  credential_id?: string | null;
  sharing: Share;
  /** Design §6.6: where the server's credential lives. */
  storage?: 'runbook' | 'anthropic_vault';
  pinned_snapshot_id?: string | null;
  pinned_tool_count?: number;
  tool_labels?: Record<string, ToolLabel>;
  never_allowed?: string[];
  drift?: boolean;
};
export type { Budget };
export type Environment = Omit<SharedEnvironment, 'egress'> & { egress: EgressRule[] | null };
export type Limits = EnvironmentBudgets;
export type EnvironmentInput = {
  name: string;
  description?: string;
  /** Null clears a stored key when the sandbox switches back to cloud (the server drops nulls). */
  environment_key_credential_id?: string | null;
} & Partial<
  Pick<
    Environment,
    | 'image'
    | 'setup'
    | 'setup_timeout_s'
    | 'env'
    | 'credential_env'
    | 'size'
    | 'timeout_s'
    | 'egress'
    | 'budgets'
    | 'sandbox'
  >
>;

/** Display label for a provider type (runner-api catalog). */
export function providerKindLabel(type: string | undefined) {
  if (type === 'anthropic-api') return 'Claude API';
  if (type === 'anthropic-google-cloud') return 'Claude on Google Cloud';
  return undefined;
}

/** The Anthropic provider types that run only on the Anthropic runner. */
export const ANTHROPIC_PROVIDER_TYPES = ['anthropic-api', 'anthropic-google-cloud'] as const;

export function isAnthropicProviderType(type: string | undefined) {
  return (ANTHROPIC_PROVIDER_TYPES as readonly string[]).includes(type ?? '');
}
export type BudgetOverview = { time_zone: string; items: Budget[]; next_cursor?: string | null };

export function sharedWith(share: Share | undefined, project: string) {
  return (
    share?.projects === 'all' ||
    (Array.isArray(share?.projects) && share.projects.includes(project))
  );
}
