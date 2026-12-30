// Shapes the Anthropic runner shares with runner-api's internal routes
// (Task 3: `/internal/anthropic/*`, `/internal/runners/{id}/state`). The
// names follow the Task 3 interface; where Task 3 left an inner shape open
// (the agent's resolved config, list replies, the audit route) it is pinned
// here and called out in the comments.
import type { RunnerStep } from '@runbook/runner-shared/agent/step';
import type { ClaudeEffort } from '@runbook/runner-shared/claude-settings';
import type { AgentCeiling } from '@runbook/runner-shared/contracts/core';
import type { EnvironmentConfig } from '@runbook/runner-shared/contracts/environments';

/** A runner failure with a fixed code (never carries a secret). */
export class AnthropicRunnerError extends Error {
  readonly code: string;
  constructor(code: string, message: string) {
    super(message);
    this.name = 'AnthropicRunnerError';
    this.code = code;
  }
}

export type AnthropicProviderType = 'anthropic-api' | 'anthropic-google-cloud';
export type AnthropicSandbox = 'cloud' | 'self_hosted';

/** A model profile, resolved by runner-api (name, model ID, effort). */
export interface AnthropicProfile {
  name: string;
  model: string;
  effort?: ClaudeEffort;
}

/**
 * The agent version's config as the Anthropic runner needs it. runner-api
 * resolves it from the stored agent config: the default profile is the
 * agent's first profile, `hosts` is the agent ceiling's hosts (its effective
 * egress: the agent's override, else its environment's).
 */
export interface AnthropicAgentConfig {
  instructions: string;
  default_profile: AnthropicProfile;
  hosts: AgentCeiling['hosts'];
}

/** `EnvironmentConfig` plus the fields Task 3 adds for the Anthropic group. */
export type AnthropicEnvironmentConfig = EnvironmentConfig & {
  sandbox?: AnthropicSandbox;
  environment_key_credential_id?: string;
};

/**
 * `POST /internal/anthropic/step` `{step_run_id, claim_id, capability, profile?}` reply. The
 * capability proves the claim and carries the grant's narrowing (the pinned
 * profile, deadline, token limit and connections), as for the native worker's
 * step view; `profile` is the step's `runner_limits.model`.
 */
export interface AnthropicStep {
  /** Profile/provider revision used to fence success against concurrent edits. */
  profile_verification?: string;
  step: RunnerStep;
  agent: {
    agent_id: string;
    version_id: string;
    name: string;
    config: AnthropicAgentConfig;
    /** The `config_hash` recorded for this agent version and provider, or null before its first sync. */
    config_hash: string | null;
  };
  environment: {
    id: string;
    version_id: string;
    sandbox: AnthropicSandbox;
    config: AnthropicEnvironmentConfig;
    /** The `config_hash` recorded for this environment version and provider, or null before its first sync. */
    config_hash: string | null;
    /**
     * What a cloud sandbox may reach for this step: the agent's hosts, narrowed by the step's grant
     * (`agent.network`) when it narrows; `unrestricted` only when the org policy allows it and the step
     * doesn't narrow. runner-api looks the recorded environment up by the hash of this config.
     */
    network: { unrestricted: boolean; hosts: AgentCeiling['hosts'] };
  };
  provider: {
    id: string;
    type: AnthropicProviderType;
    project_id?: string;
    workspace_id?: string;
    credential_id?: string;
    /** A Claude API endpoint other than the public one. */
    endpoint?: string;
  };
  /**
   * The Managed Agents IDs for this agent version and environment version on
   * this provider. For an agent version not yet synced, `ma_agent_id` (and
   * `ma_version`) come from the agent's latest synced version, because there
   * is one Managed Agents agent per Runbook agent.
   */
  mapping: {
    ma_agent_id?: string;
    ma_version?: number;
    ma_environment_id?: string;
    /** An earlier version's queue, available for a new self-hosted mapping. */
    previous_self_hosted_environment_id?: string;
    environment_key_bound?: boolean;
    /**
     * The key bound to this queue exists but can't be released for this step:
     * its credential isn't shared with the Anthropic group by name (`group`),
     * or isn't active (`inactive`). Environment keys are shared with no project.
     */
    environment_key_problem?: EnvironmentKeyProblem;
  };
  policy: { web_tools: boolean; cloud_unrestricted_network: boolean };
  /**
   * Design §6.6: the vaults the session attaches (`vault_ids` is fixed at
   * session create): the step project's Runbook-owned vaults on this provider
   * (and the one for every project), then the agent's linked vaults.
   */
  vault_ids: string[];
  /**
   * MCP servers with Anthropic vault storage the agent allows and this step may
   * use: declared on the Managed Agents agent as `{type: "url", name, url}` with
   * an `mcp_toolset` enabling exactly `tools`, called through Anthropic's MCP
   * proxy, not as custom tools.
   */
  mcp_vault_servers: AnthropicVaultMcpServer[];
  /**
   * The agent's vault-server ceiling: every Anthropic-vault MCP server and tool
   * the agent's config allows on this provider, at its label's policy, with no
   * grant or runbook-vault filter. Declared on the Managed Agents agent, so its
   * config hash is one per Runbook agent version and provider; each session is
   * then narrowed to `mcp_vault_servers`.
   */
  agent_vault_servers: AnthropicAgentVaultServer[];
  /**
   * Design §6.6 Limits: the agent's credentials stored in an Anthropic vault as
   * `environment_variable` (`secret` / `api-key`), which a self-hosted sandbox
   * can't use. A self-hosted step with any fails before its session
   * (`anthropic.vault_env_unsupported_self_hosted`). IDs only.
   */
  vault_env_credentials: string[];
  /**
   * The step's `aws-keys` credentials when its sandbox is Anthropic's cloud,
   * which never passes the gateway that signs for them. A step with any fails
   * before its session (`anthropic.aws_keys_unsupported_cloud`). IDs only.
   */
  unsigned_aws_credentials?: string[];
}

/** An MCP server reached through Anthropic's MCP proxy, its credential in one of the session's vaults. */
export interface AnthropicVaultMcpServer {
  name: string;
  url: string;
  /**
   * The tools this step may call, with their Managed Agents permission policy:
   * read-labelled tools `always_allow`; write and destructive ones `always_ask`.
   */
  tools: { name: string; permission: 'always_allow' | 'always_ask' }[];
  /**
   * How the coordinator answers `always_ask` (`user.tool_confirmation`): allow
   * when true (the step may write, the MCP gateway's check) and the tool is in
   * `tools`; deny otherwise, with the reason.
   */
  write_allowed: boolean;
}

/** A vault MCP server as the agent declares it (its ceiling: no step's write check). */
export type AnthropicAgentVaultServer = Omit<AnthropicVaultMcpServer, 'write_allowed'>;

export type EnvironmentKeyProblem = 'group' | 'inactive';

/**
 * `GET /internal/anthropic/environments/pending` row: a self-hosted Runbook
 * environment an active agent of this runner's group runs in on a Claude API
 * provider (resolved as `anthropic_self_hosted_queue_releases` resolves it),
 * whose Managed Agents queue is missing (`ma_environment_id` null) or has no
 * key bound yet (it may have been archived meanwhile).
 */
export interface PendingEnvironment {
  environment_id: string;
  /** The agent-pinned version the queue is recorded against. */
  environment_version_id: string;
  provider_id: string;
  ma_environment_id: string | null;
}

/**
 * `POST /internal/anthropic/environments/{environment_version_id}/claim` body:
 * this replica creates the environment's queue on this provider, replacing
 * `expected_ma_environment_id` (null: there is none). Of replicas racing,
 * exactly one wins until the queue is recorded or the claim goes stale.
 */
export interface ClaimEnvironmentBody {
  provider_id: string;
  expected_ma_environment_id: string | null;
}

/** `PUT /internal/anthropic/agents/{agent_version_id}` body. */
export interface RecordAgentBody {
  provider_id: string;
  ma_agent_id: string;
  ma_version: number;
  config_hash: string;
}

/** `PUT /internal/anthropic/environments/{environment_version_id}` body. */
export interface RecordEnvironmentBody {
  provider_id: string;
  ma_environment_id: string;
  config_hash: string;
  requires_environment_key?: boolean;
  replaces_ma_environment_id?: string;
}

export type AnthropicSessionStatus = 'starting' | 'running' | 'ended' | 'orphaned';

/**
 * `PUT /internal/anthropic/sessions/{step_run_id}` body; one row of
 * `anthropic_sessions`. A row is one claim's session: the core reuses a step
 * run's ID when it retries the step or claims it again, and each claim starts
 * its own session, so rows are keyed by step run and claim.
 */
export interface AnthropicSessionRow {
  step_run_id: string;
  claim_id: string;
  /** The claim's generation (a reattaching replica asks the vault for the claim's capability with it). */
  generation: number;
  session_id: string;
  provider_id: string;
  ma_agent_id: string;
  ma_version: number;
  ma_environment_id: string;
  /** host:port of the owning coordinator replica. */
  owner: string;
  status: AnthropicSessionStatus;
  last_event_id: string | null;
  budget_cents: number;
  list_cost_cents: number | null;
  sandbox_id: string | null;
  /** The ledger hold the session's budget came from, so another replica can settle it after a reattach. */
  reservation_id: string | null;
  created_at_ms: number;
  ended_at_ms: number | null;
}

/** A session taken over through `claim-owner`: its row plus the claim's live slot (null once released). */
export type ClaimedSession = AnthropicSessionRow & { slot_id: string | null };

/** A finished session past retention, and whether our transcript copy (live or archived) exists. */
export type ExpiredSession = AnthropicSessionRow & { transcript_copy: boolean };

/**
 * `POST /internal/anthropic/sessions/{step_run_id}/claim-owner` body: take a
 * live session over from `expected_owner` once it has been silent for
 * `stale_after_ms`. Of replicas racing, exactly one wins; the others get 409
 * `anthropic.owner_conflict`. Session PUTs by a non-owner get 409 `anthropic.not_owner`.
 */
export interface ClaimOwnerBody {
  /** The claim whose session (row) is taken over. */
  claim_id: string;
  owner: string;
  expected_owner: string;
  stale_after_ms: number;
}

/**
 * `POST /internal/anthropic/sessions/{step_run_id}/supersede` body: a new
 * claim of the step (with a live slot) takes over every live session of the
 * step's older claims, to stop them before it starts its own.
 */
export interface SupersedeBody {
  claim_id: string;
  owner: string;
}

/** A session's settlement through its row (`POST …/sessions/{step_run_id}/settle`). */
export interface SettleSessionBody {
  claim_id: string;
  actual_usd: number;
  usage: Record<string, number>;
}

/** `GET /internal/anthropic/sessions/by-session/{session_id}` reply. */
export interface SessionLookup {
  step_run_id: string;
  owner: string;
  status: AnthropicSessionStatus;
  sandbox_id?: string;
}

/** `POST /internal/runners/{id}/state` body. */
export interface RunnerState {
  decision_contract?: number;
  status: string;
  running: number;
  capacity: number;
}

/**
 * An audit entry from the Anthropic runner. runner-api fills the actor (the
 * calling process), group and runner, and appends it to the hash-chained log.
 * `detail` holds IDs, versions and fixed codes only, never a secret.
 */
export interface AnthropicAuditEvent {
  action: string;
  resource_type: string;
  resource_id: string | null;
  detail: Record<string, unknown>;
}

/** The runner-api internal routes the Anthropic runner calls. */
export interface AnthropicApi {
  step(stepRunId: string, claimId: string, capability: string, profile?: string): Promise<AnthropicStep>;
  verifyModel(stepRunId: string, claimId: string, capability: string, profile: string, verification: string): Promise<void>;
  recordAgent(versionId: string, body: RecordAgentBody): Promise<void>;
  recordEnvironment(versionId: string, body: RecordEnvironmentBody): Promise<void>;
  /** Self-hosted environments whose queue must be created (or checked) before anyone can paste its key. */
  pendingEnvironments(): Promise<PendingEnvironment[]>;
  /** Claims the creation of a queue: the claim's ID, or null when another replica holds it or the queue changed. */
  claimEnvironment(versionId: string, body: ClaimEnvironmentBody): Promise<string | null>;
  /** Gives a creation claim back after the creation failed (best effort). */
  releaseEnvironmentClaim(versionId: string, providerId: string, claimId: string): Promise<void>;
  putSession(row: AnthropicSessionRow): Promise<void>;
  /** Takes a stale session over; resolves to the row (now owned by `body.owner`), rejects with 409 if another replica won. */
  claimOwner(stepRunId: string, body: ClaimOwnerBody): Promise<ClaimedSession>;
  /** Takes over the step's older claims' live sessions, to stop them before this claim starts its own. */
  supersedeSessions(stepRunId: string, body: SupersedeBody): Promise<ClaimedSession[]>;
  /** Marks a finished session (one claim's) as deleted at Anthropic (retention); it leaves the `expired` list. */
  markDeleted(stepRunId: string, claimId: string): Promise<void>;
  staleSessions(olderThanMs: number): Promise<AnthropicSessionRow[]>;
  sessionBySession(sessionId: string, signal?: AbortSignal): Promise<SessionLookup | null>;
  /** One page (by session ID, after `afterSessionId`) of finished sessions past retention. */
  expiredSessions(olderThanMs: number, afterSessionId?: string): Promise<ExpiredSession[]>;
  /**
   * Settles a session's hold through its row (`POST …/sessions/{step_run_id}/settle`): a reattached
   * session's, or one whose hold the ledger closed at the full reservation when its slot was released
   * first (reconciled to the real cost).
   */
  settleSession(stepRunId: string, body: SettleSessionBody): Promise<void>;
  reportState(runnerId: string, state: RunnerState): Promise<void>;
  audit(event: AnthropicAuditEvent): Promise<void>;
}

export type InternalProcess = 'api' | 'vault' | 'gateway' | 'sandbox-ctl';

export interface InternalRequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'DELETE';
  body?: unknown;
  signal?: AbortSignal;
  capability?: string;
  ignoreMissing?: boolean;
  timeoutMs?: number;
}

/** The worker's `workerClients(...).request` shape: 204, or 404 with `ignoreMissing`, resolve to undefined. */
export type InternalRequest = <T>(process: InternalProcess, route: string, options?: InternalRequestOptions) => Promise<T>;
