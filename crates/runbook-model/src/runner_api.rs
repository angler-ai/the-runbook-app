//! The runner's core API (runner design §12, plan §Shared contracts).
use crate::*;

/// Stored delegation preference. No runner may act on it without negotiation.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentConfig {
    #[default]
    Propose,
    NonWidening,
    Auto,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerConfigPolicy {
    pub agent_config: AgentConfig,
    pub revision: i64,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct SetRunnerConfigPolicy {
    pub agent_config: AgentConfig,
}

/// One published Ed25519 key (RFC 8037).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Jwk {
    /// Always `OKP`.
    pub kty: String,
    /// Always `Ed25519`.
    pub crv: String,
    /// The base64url public key.
    pub x: String,
    pub kid: String,
    /// Always `sig`.
    #[serde(rename = "use")]
    pub key_use: String,
    /// Always `EdDSA`.
    pub alg: String,
}
/// `GET /.well-known/jwks.json`: the keys that sign runner grants
/// (`rb-grant+jwt`) and user assertions (`rb-user+jwt`), current and
/// retired in the last 24 hours.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct Jwks {
    pub keys: Vec<Jwk>,
}

/// The runner contract versions this server accepts at registration.
pub const RUNNER_CONTRACT_VERSIONS: &[u32] = &[1, 2, 3, 4];
/// Heartbeat protocol for decision-capable components with read-only enforcement.
pub const RUNNER_DECISION_CONTRACT: u32 = 1;

/// `POST /v1/orgs/{org}/runner/bootstrap-tokens`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerBootstrapRequest {
    /// The runner API's URL, set by the operator. The token registers only
    /// a runner at this URL.
    pub url: String,
}
/// The bootstrap token, shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerBootstrapView {
    pub token: String,
    /// Epoch milliseconds.
    pub expires_at: i64,
}
/// `POST /v1/runner-installs/register` with the bootstrap token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerRegisterRequest {
    pub url: String,
    /// The runner's release (same numbering as the server).
    pub version: String,
    /// The runner contract version (see `RUNNER_CONTRACT_VERSIONS`).
    pub contract_version: u32,
    /// Base64url raw Ed25519 key, obtained from the vault through a trusted channel.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_identity_key: Option<String>,
}
/// The install's tokens, shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerRegisteredView {
    pub install_id: RunnerInstallId,
    /// `runner:directory` (runner-api).
    pub directory_token: String,
    /// `runner:release` (vault).
    pub release_token: String,
    /// Joins runners to the install.
    pub join_token: String,
}
/// The runner implementation bound to a runner and its group.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunnerKind {
    #[default]
    Native,
    Anthropic,
}
impl RunnerKind {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Native => "native",
            Self::Anthropic => "anthropic",
        }
    }
}
impl std::str::FromStr for RunnerKind {
    type Err = ();
    fn from_str(value: &str) -> Result<Self, Self::Err> {
        match value {
            "native" => Ok(Self::Native),
            "anthropic" => Ok(Self::Anthropic),
            _ => Err(()),
        }
    }
}

/// A newly issued single-use join token, shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerJoinTokenView {
    pub join_token: String,
    /// RFC 3339.
    pub expires_at: String,
}

/// `POST /v1/runner-installs/{ri}/runners` with the join token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerJoinRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub kind: Option<RunnerKind>,
    pub name: String,
    pub group_id: RunnerGroupId,
    pub group_name: String,
    pub version: String,
}
/// The runner's claim token, shown once.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerJoinedView {
    pub runner_id: RunnerId,
    /// `runner:claim`, for this runner's group only.
    pub claim_token: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerGroupRef {
    pub id: RunnerGroupId,
    pub name: String,
}
/// An independently observed upper bound. Never refreshes the function probe.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct FunctionRestrictions {
    #[serde(default)]
    pub withdrawn: bool,
    #[serde(default)]
    pub withdraw_invocations: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environments: Option<Vec<function::FunctionEnvironmentPin>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub bindings: Option<BTreeMap<ProjectId, BTreeMap<String, function::FunctionConnectionPin>>>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub enum FunctionProbeError {
    #[serde(rename = "projects_100")]
    Projects,
    #[serde(rename = "bindings_100")]
    Bindings,
    #[serde(rename = "capability_256_kib")]
    CapabilitySize,
}

/// How a Kubernetes runner separates sandboxes from their node.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum SandboxIsolation {
    /// Each sandbox has its own gVisor kernel.
    Gvisor,
    /// Sandboxes are ordinary containers that share the node's kernel.
    Standard,
}
impl SandboxIsolation {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Gvisor => "gvisor",
            Self::Standard => "standard",
        }
    }
}
/// Shown with the runner status while any runner uses `standard` isolation.
pub const STANDARD_ISOLATION_WARNING: &str = "Sandboxes run without gVisor and share the node's kernel. Code that escapes a sandbox can take over its node. Run sandboxes on separate nodes.";

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerHeartbeatEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function_restrictions: Option<FunctionRestrictions>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function_error: Option<FunctionProbeError>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub functions: Option<crate::function::FunctionRunnerCapability>,
    pub id: RunnerId,
    /// The runner's own state, e.g. `ready`, `draining`, `frozen`.
    pub status: String,
    pub running: u32,
    pub capacity: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_contract: Option<u32>,
    /// The runner's release. When present it replaces the version recorded at join, so an
    /// upgraded runner reports its new version; older runners omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    /// Kubernetes only. Docker runners and older runners omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_isolation: Option<SandboxIsolation>,
}
/// `POST /v1/runner-installs/{ri}/heartbeat` with the directory token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerHeartbeatRequest {
    /// This install accepts signed, digest-bound configuration reviews.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub config_review_v1: Option<bool>,
    #[serde(default)]
    pub groups: Vec<RunnerGroupRef>,
    /// The install's release. When present it replaces the version recorded at registration;
    /// older runners omit it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub version: Option<String>,
    #[serde(default)]
    pub runners: Vec<RunnerHeartbeatEntry>,
}
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunnerInstallStatus {
    Online,
    Offline,
    /// No runner is registered.
    None,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerGroupView {
    pub kind: RunnerKind,
    pub id: RunnerGroupId,
    pub name: String,
    /// The group serves every project in the organization, including ones
    /// created later (the default for a group created when its first
    /// runner joins). False: only `projects`.
    #[serde(default)]
    pub all_projects: bool,
    /// The projects allowed on this group. With `all_projects`, every
    /// current project in the organization.
    pub projects: Vec<ProjectId>,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function_error: Option<FunctionProbeError>,
    /// Internal probe times, independent of agent and decision liveness.
    #[serde(skip)]
    pub function_seen_at: Option<i64>,
    #[serde(skip)]
    pub function_inactive_since: Option<i64>,
    #[serde(skip)]
    pub function_catalog_since: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub functions: Option<crate::function::FunctionRunnerCapability>,
    pub kind: RunnerKind,
    pub id: RunnerId,
    pub name: String,
    pub group_id: RunnerGroupId,
    pub version: String,
    pub status: String,
    pub running: u32,
    pub capacity: u32,
    /// The supported decision contract advertised in the last heartbeat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision_contract: Option<u32>,
    /// How this runner's sandboxes are isolated, as last reported. Absent for
    /// Docker runners, Anthropic runners and older releases. Self-hosted
    /// Anthropic sandboxes use the native runner's.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub sandbox_isolation: Option<SandboxIsolation>,
    /// Epoch milliseconds.
    pub last_heartbeat_at: Option<i64>,
}
/// `GET /v1/runner-installs/{ri}/groups` with the install's directory token.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerGroupRegistryView {
    pub install_id: RunnerInstallId,
    pub groups: Vec<RunnerGroupView>,
}

/// `GET /v1/orgs/{org}/runner`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerStatusView {
    pub install_id: Option<RunnerInstallId>,
    pub status: RunnerInstallStatus,
    pub version: Option<String>,
    pub contract_version: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub vault_identity_key: Option<String>,
    pub groups: Vec<RunnerGroupView>,
    pub runners: Vec<RunnerView>,
    /// Ready runner steps awaiting a claim across the installation's groups.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub queued_steps: Option<u64>,
    /// Plain warnings about how the installation is set up.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub warnings: Vec<String>,
    /// Epoch milliseconds.
    pub last_heartbeat_at: Option<i64>,
}
pub const APPLY_GROUP_PROJECTS: &str =
    "/v1/runner-installs/{ri}/group-project-proposals/{proposal}/apply";

/// Request-bound browser approval assertion, relayed by this runner installation.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerGroupProjectsApprovalRequest {
    pub assertion: String,
}

/// `PUT /v1/orgs/{org}/runner/vault-identity` (human organization owner).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerVaultIdentityRequest {
    pub public_key: String,
}

/// `PUT /v1/orgs/{org}/runner/groups/{g}/projects`: `{"all": true}` makes
/// the group serve every project in the organization, including ones
/// created later; `{"project_ids": [...]}` (with `"all": false` or no
/// `all`) only those listed. Exactly one of the two.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerGroupProjectsRequest {
    /// Every project in the organization.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub all: bool,
    /// The full list of allowed projects, when `all` is false.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub project_ids: Option<Vec<ProjectId>>,
}

/// What a tool, credential or host lets a step do (runner design §6.5).
/// Unlabeled tools and credentials are `destructive`; unlabeled hosts `read`.
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum RunnerLabel {
    Read,
    Write,
    Destructive,
}
impl RunnerLabel {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Read => "read",
            Self::Write => "write",
            Self::Destructive => "destructive",
        }
    }
}
/// How a released credential reaches a step (runner design §7.6).
#[derive(
    Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum Delivery {
    Model,
    Mcp,
    Proxy,
    Token,
}
impl Delivery {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Model => "model",
            Self::Mcp => "mcp",
            Self::Proxy => "proxy",
            Self::Token => "token",
        }
    }
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AgentCeilingCredential {
    pub id: String,
    pub name: String,
    pub delivery: Vec<Delivery>,
    pub label: RunnerLabel,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AgentCeilingTool {
    pub server_id: String,
    pub name: String,
    pub label: RunnerLabel,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AgentCeilingHost {
    pub host: String,
    pub label: RunnerLabel,
}
/// The most an agent version allows a step (runner design §6.3): allowed
/// model profiles, limits, and what it can reach with its labels. Not
/// secret.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AgentCeiling {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub runner_kind: Option<RunnerKind>,
    pub profiles: Vec<String>,
    /// Configured provider model IDs keyed by profile name.
    #[serde(default, skip_serializing_if = "std::collections::BTreeMap::is_empty")]
    pub profile_models: std::collections::BTreeMap<String, String>,
    pub max_cost_usd: f64,
    pub max_tokens: u64,
    pub timeout_s: u64,
    #[serde(default)]
    pub credentials: Vec<AgentCeilingCredential>,
    #[serde(default)]
    pub tools: Vec<AgentCeilingTool>,
    #[serde(default)]
    pub hosts: Vec<AgentCeilingHost>,
    /// Anthropic runner §6.6: the Anthropic vaults the agent's project can
    /// use (its own and linked ones), with their credential keys, so
    /// publish can check a runbook's `vaults`. Sent for Anthropic agents;
    /// left out (by older runners or native agents) publish checks only
    /// the names' syntax and the runner checks them when it claims.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub anthropic_vaults: Option<Vec<AnthropicVaultEntry>>,
}
/// One Anthropic vault in an agent's project: its name and the key of each
/// credential it holds (an MCP server URL or an environment variable's
/// `secret_name`). Two vaults a runbook selects can't share a key. Not
/// secret.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct AnthropicVaultEntry {
    pub name: String,
    #[serde(default)]
    pub keys: Vec<String>,
}
/// The most vaults a runbook may select (`spec.vaults`).
pub const MAX_RUNBOOK_VAULTS: usize = 8;
/// A vault name: 1 to 40 lowercase ASCII letters, digits or `-`.
pub fn valid_vault_name(name: &str) -> bool {
    (1..=40).contains(&name.len())
        && name
            .bytes()
            .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit() || b == b'-')
}
/// The vault an Anthropic step uses when its runbook selects none.
pub const DEFAULT_VAULT: &str = "default";
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum AgentStatus {
    Active,
    Paused,
    Archived,
}
/// `PUT /v1/runner-installs/{ri}/agents/{agent_id}`: one runner agent's
/// current version, synced by the runner. `(project, name)` is unique.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct AgentDirectoryEntry {
    pub agent_id: String,
    pub name: String,
    pub project_id: ProjectId,
    pub group_id: RunnerGroupId,
    pub status: AgentStatus,
    pub version_id: String,
    pub ceiling: AgentCeiling,
}
/// The agent name that keeps a step open to external agents.
pub const EXTERNAL_AGENT: &str = "external";

/// The kind of grant: a step's capability, or one credential's release.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum GrantKind {
    Capability,
    Credential,
}
/// `POST /v1/step-runs/{sr}/grants` (release token): a grant bound to the
/// runner's live claim of the step.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GrantRequest {
    pub kind: GrantKind,
    pub claim_id: ClaimId,
    pub generation: u64,
    pub runner_id: RunnerId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_id: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub credential_version: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub delivery: Option<Delivery>,
}
/// A signed grant (`typ: rb-grant+jwt`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct GrantView {
    pub grant: String,
    /// Epoch milliseconds: the lease deadline (the JWT's `exp`, in seconds).
    pub expires_at: i64,
}
/// `POST /v1/step-runs/{sr}/grants/revoked`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct GrantRevokedRequest {
    pub credential_id: String,
    pub reason: String,
}
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerWaitingItem {
    pub step_run_id: StepRunId,
    /// `agent_paused`, `agent_outside_ceiling`, `runner_offline` or
    /// `limit:<level>`.
    pub reason: String,
    /// Optional words for people, shown on the run page after "Waiting:"
    /// (for example "project ops is at its 5 concurrent steps"). At most
    /// 200 characters; never a secret.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}
/// `POST /v1/runner-installs/{ri}/waiting`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerWaitingRequest {
    pub items: Vec<RunnerWaitingItem>,
}
/// The events a runner reports for org webhooks.
pub const RUNNER_EVENT_KINDS: &[&str] = &[
    "runner.budget_threshold",
    "runner.probe_succeeded",
    "runner.secret_in_response",
    "runner.binding_mismatch",
    "credential.reconnect_required",
    "credential.oauth_expiring",
    "credential.oauth_refresh_failing",
    "runner.release_denied",
];
/// `POST /v1/runner-installs/{ri}/events`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerEventRequest {
    pub kind: String,
    #[serde(default)]
    pub data: serde_json::Value,
}
/// `POST /v1/runner-installs/{ri}/cost-adjustments`: the runner's ledger
/// changed a claim's cost after the claim reported it (B8). The core keeps
/// the highest `version` per claim and applies `total_usd`; `delta_usd` is
/// informational. See docs/architecture/runner-cost-adjustments.md.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct RunnerCostAdjustmentRequest {
    /// The step run (`sr_…`) whose claim's cost changed.
    #[schemars(length(min = 1, max = 64))]
    pub step_run_id: String,
    pub runner_id: RunnerId,
    pub claim_kind: RunnerCostClaimKind,
    /// The task claim, or for a decision the lease ID.
    pub claim_id: ClaimId,
    /// The ledger reservation whose charge changed.
    #[schemars(length(min = 1, max = 128))]
    pub reservation_id: String,
    /// How much this change moved the claim's total: a signed decimal
    /// string with at most six places.
    #[schemars(regex(pattern = r"^-?[0-9]{1,13}(\.[0-9]{1,6})?$"))]
    pub delta_usd: String,
    /// The claim's corrected model-plus-compute total, a decimal string.
    #[schemars(regex(pattern = r"^[0-9]{1,13}(\.[0-9]{1,6})?$"))]
    pub total_usd: String,
    /// Increases by one with each correction to the claim; 0 is the
    /// claim's original cost report.
    #[schemars(range(min = 1))]
    pub version: u32,
}
/// `task` for a step claim, `decision` for an approval's decision lease.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunnerCostClaimKind {
    Task,
    Decision,
}
/// Payload of the runner directory's internal decision ledger event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerDecisionCost {
    pub step_run_id: StepRunId,
    pub lease_id: ClaimId,
    pub cost: StepCost,
}
/// Payload of the runner directory's internal task ledger event.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerTaskCost {
    pub step_run_id: StepRunId,
    pub claim_id: ClaimId,
    pub runner_id: RunnerId,
    pub cost: StepCost,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ReadyStepView {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function: Option<crate::function::FunctionExecutionPin>,
    #[serde(default)]
    pub kind: RunnerWorkKind,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub decision: Option<ReadyDecision>,
    pub step_run_id: StepRunId,
    pub execution_id: ExecutionId,
    pub project_id: ProjectId,
    pub agent_id: String,
    /// Epoch milliseconds.
    pub ready_at: i64,
    pub max_cost_usd: Option<f64>,
}
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum RunnerWorkKind {
    #[default]
    Step,
    Decision,
    Function,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
pub struct ReadyDecision {
    pub prompt: String,
    pub options: Vec<ApprovalOption>,
    pub model_profile: Option<String>,
    pub max_tokens: Option<u64>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ClaimedDecisionRead {
    Decision {
        step_run_id: StepRunId,
        decision: ReadyDecision,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerDecideRequest {
    pub option: String,
    pub comment: String,
    pub evidence: Vec<String>,
    /// Legacy input. The core uses the model pinned when it claimed the approval.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Legacy input. Decision costs come from the runner ledger.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<StepCost>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerAbstainRequest {
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
    /// Legacy input. Decision costs come from the runner ledger.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub cost: Option<StepCost>,
}

/// `GET /v1/runner-installs/{ri}/ready?group={g}&limit={n}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, JsonSchema)]
pub struct ReadyStepPage {
    pub items: Vec<ReadyStepView>,
    pub next_cursor: Option<String>,
}

const fn route(
    method: &'static str,
    path: &'static str,
    request: Option<&'static str>,
    response: Option<&'static str>,
    status: u16,
) -> PublicRoute {
    PublicRoute {
        method,
        path,
        request,
        response,
        status,
    }
}

/// A runner can submit a proposal for human review from its live claim.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct RunnerMemoryProposal {
    pub title: String,
    pub body_markdown: MemoryBody,
    #[serde(default)]
    pub tags: Vec<String>,
}

/// The immutable folder hash and main instructions of a project skill.
#[derive(Clone, Debug, Deserialize, Serialize, JsonSchema)]
pub struct RunnerSkillPin {
    pub name: String,
    pub hash: String,
    pub body: String,
}

pub const RUNNER_ROUTES: &[PublicRoute] = &[
    route(
        "GET",
        "/v1/orgs/{org}/runner/config-policy",
        None,
        Some("RunnerConfigPolicy"),
        200,
    ),
    route(
        "PUT",
        "/v1/orgs/{org}/runner/config-policy",
        Some("SetRunnerConfigPolicy"),
        Some("RunnerConfigPolicy"),
        200,
    ),
    route(
        "POST",
        "/v1/runner/decisions/{lease}/decide",
        Some("RunnerDecideRequest"),
        Some("DecisionRecord"),
        200,
    ),
    route(
        "POST",
        "/v1/runner/decisions/{lease}/abstain",
        Some("RunnerAbstainRequest"),
        Some("ApprovalAgentNote"),
        200,
    ),
    route("GET", "/.well-known/jwks.json", None, Some("Jwks"), 200),
    route(
        "POST",
        "/v1/orgs/{org}/runner/bootstrap-tokens",
        Some("RunnerBootstrapRequest"),
        Some("RunnerBootstrapView"),
        201,
    ),
    route(
        "POST",
        "/v1/orgs/{org}/runner/join-tokens",
        None,
        Some("RunnerJoinTokenView"),
        201,
    ),
    route(
        "GET",
        "/v1/orgs/{org}/runner",
        None,
        Some("RunnerStatusView"),
        200,
    ),
    route(
        "PUT",
        "/v1/orgs/{org}/runner/groups/{g}/projects",
        Some("RunnerGroupProjectsRequest"),
        None,
        204,
    ),
    route(
        "PUT",
        "/v1/orgs/{org}/runner/vault-identity",
        Some("RunnerVaultIdentityRequest"),
        None,
        204,
    ),
    route(
        "POST",
        "/v1/runner-installs/register",
        Some("RunnerRegisterRequest"),
        Some("RunnerRegisteredView"),
        201,
    ),
    route(
        "POST",
        "/v1/runner-installs/{ri}/runners",
        Some("RunnerJoinRequest"),
        Some("RunnerJoinedView"),
        201,
    ),
    route(
        "POST",
        APPLY_GROUP_PROJECTS,
        Some("RunnerGroupProjectsApprovalRequest"),
        None,
        204,
    ),
    route(
        "POST",
        "/v1/runner-installs/{ri}/heartbeat",
        Some("RunnerHeartbeatRequest"),
        None,
        204,
    ),
    route(
        "PUT",
        "/v1/runner-installs/{ri}/agents/{agent_id}",
        Some("AgentDirectoryEntry"),
        None,
        204,
    ),
    route(
        "DELETE",
        "/v1/runner-installs/{ri}/agents/{agent_id}",
        None,
        None,
        204,
    ),
    route(
        "POST",
        "/v1/runner-installs/{ri}/waiting",
        Some("RunnerWaitingRequest"),
        None,
        204,
    ),
    route(
        "POST",
        "/v1/runner-installs/{ri}/events",
        Some("RunnerEventRequest"),
        None,
        204,
    ),
    route(
        "POST",
        "/v1/runner-installs/{ri}/cost-adjustments",
        Some("RunnerCostAdjustmentRequest"),
        None,
        204,
    ),
    route(
        "GET",
        "/v1/runner-installs/{ri}/groups",
        None,
        Some("RunnerGroupRegistryView"),
        200,
    ),
    route(
        "GET",
        "/v1/runner-installs/{ri}/ready",
        None,
        Some("ReadyStepPage"),
        200,
    ),
    route(
        "GET",
        "/v1/runner-installs/{ri}/projects/{project_id}/skills/{name}",
        None,
        Some("RunnerSkillPin"),
        200,
    ),
    route("GET", "/v1/step-runs/{sr}/context/run", None, None, 200),
    route("GET", "/v1/step-runs/{sr}/context/step", None, None, 200),
    route("GET", "/v1/step-runs/{sr}/context/runs", None, None, 200),
    route(
        "GET",
        "/v1/step-runs/{sr}/context/past-run",
        None,
        None,
        200,
    ),
    route("GET", "/v1/step-runs/{sr}/context/memory", None, None, 200),
    route(
        "POST",
        "/v1/step-runs/{sr}/context/memory",
        Some("RunnerMemoryProposal"),
        None,
        201,
    ),
    route(
        "POST",
        "/v1/step-runs/{sr}/grants",
        Some("GrantRequest"),
        Some("GrantView"),
        200,
    ),
    route(
        "POST",
        "/v1/step-runs/{sr}/grants/revoked",
        Some("GrantRevokedRequest"),
        None,
        204,
    ),
    route(
        "GET",
        "/v1/runner/oauth/callback/{credential_id}",
        None,
        None,
        303,
    ),
    route("GET", RUNNER_PROXY_PATH, None, None, 200),
    route("POST", RUNNER_PROXY_PATH, None, None, 200),
    route("PUT", RUNNER_PROXY_PATH, None, None, 200),
    route("PATCH", RUNNER_PROXY_PATH, None, None, 200),
    route("DELETE", RUNNER_PROXY_PATH, None, None, 200),
];
/// R0-5: the proxy to the org's runner.
pub const RUNNER_PROXY_PATH: &str = "/v1/runners/{ri}/proxy/{*path}";
