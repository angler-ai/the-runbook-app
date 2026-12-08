//! Function v1 wire vocabulary shared by authoring, claims and the native SDK.
use crate::Data;
use schemars::JsonSchema;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

/// Capability key in `MetaView.capabilities`. Absence has the same meaning as false.
pub const FUNCTIONS_CAPABILITY: &str = "functions";
/// Version negotiated in native runner registration, claims and SDK installation.
pub const FUNCTION_PROTOCOL_VERSION: u32 = 1;
pub const MAX_INLINE_SOURCE_BYTES: usize = 32 * 1024;
pub const MAX_LIBRARY_SOURCE_BYTES: usize = 128 * 1024;
pub const MAX_FUNCTION_ALIASES: usize = 32;
pub const MAX_PROJECT_FUNCTIONS: usize = 100;
pub const MAX_PROJECT_SOURCE_BYTES: u64 = 100 * 1024 * 1024;
pub const MAX_GIT_REVIEW_ENTRIES: usize = 500;
pub const MAX_GIT_BATCH_BYTES: usize = 8 * 1024 * 1024;
pub const FUNCTION_VCPU: u32 = 1;
pub const FUNCTION_MEMORY_BYTES: u64 = 512 * 1024 * 1024;
pub const FUNCTION_MAX_PROCESSES: u32 = 32;
pub const FUNCTION_SCRATCH_BYTES: u64 = 32 * 1024 * 1024;
pub const DEFAULT_FUNCTION_TIMEOUT_MS: u64 = 30_000;
pub const MAX_FUNCTION_TIMEOUT_MS: u64 = 300_000;
pub const MAX_FUNCTION_ATTEMPTS: u32 = 3;
pub const MAX_FUNCTION_STDIN_BYTES: usize = 64 * 1024;
pub const MAX_FUNCTION_STDOUT_BYTES: usize = 64 * 1024;
pub const MAX_FUNCTION_STDERR_BYTES: usize = 32 * 1024;
pub const MAX_FUNCTION_CONNECTIONS: usize = 8;
pub const MAX_FUNCTION_REQUESTS: u32 = 32;
pub const MAX_FUNCTION_HTTP_REQUEST_BYTES: usize = 256 * 1024;
pub const MAX_FUNCTION_HTTP_RESPONSE_BYTES: usize = 1024 * 1024;
pub const MAX_FUNCTION_HTTP_AGGREGATE_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_FUNCTION_HTTP_TIMEOUT_MS: u64 = 15_000;
pub const DEFAULT_FUNCTION_PROJECT_CONCURRENCY: u32 = 2;
pub const DEFAULT_FUNCTION_ORG_CONCURRENCY: u32 = 8;
pub const DEFAULT_FUNCTION_DAILY_ADMISSIONS: u32 = 1_000;
pub const DEFAULT_FUNCTION_DAILY_VCPU_SECONDS: u32 = 5_000;
pub const MAX_OPERATION_KEY_BYTES: usize = 128;
pub const MAX_PROVIDER_REF_BYTES: usize = 512;
pub const DEFAULT_RECEIPT_RETENTION_DAYS: u32 = 30;
pub const DEFAULT_PROJECT_RECEIPT_KEYS: u32 = 100_000;
pub const FUNCTION_SUCCESS_EXIT: i32 = 0;
/// Only this exit with a well-formed transient envelope can request a retry.
pub const FUNCTION_TRANSIENT_EXIT: i32 = 75;
pub const FUNCTION_PYTHON_SDK: &str = "runbook_http";
pub const FUNCTION_TYPESCRIPT_SDK: &str = "/runbook-trusted/function/runbook-http.mjs";

/// Source language and runtime family have a one-to-one correspondence in v1.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
#[serde(rename_all = "snake_case")]
pub enum RuntimeFamily {
    /// UTF-8 Python source (`.py`).
    Python,
    /// UTF-8 TypeScript ES module source (`.ts`).
    Node,
}

/// Supported authoring syntax profile. Patch releases are pinned separately.
#[derive(
    Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize, JsonSchema,
)]
pub enum RuntimeProfile {
    #[serde(rename = "python@3.12")]
    Python312,
    #[serde(rename = "python@3.13")]
    Python313,
    #[serde(rename = "node@24")]
    Node24,
    #[serde(rename = "node@26")]
    Node26,
}

impl RuntimeProfile {
    pub const fn family(self) -> RuntimeFamily {
        match self {
            Self::Python312 | Self::Python313 => RuntimeFamily::Python,
            Self::Node24 | Self::Node26 => RuntimeFamily::Node,
        }
    }

    pub const fn as_str(self) -> &'static str {
        match self {
            Self::Python312 => "python@3.12",
            Self::Python313 => "python@3.13",
            Self::Node24 => "node@24",
            Self::Node26 => "node@26",
        }
    }

    pub const fn for_family(family: RuntimeFamily) -> &'static [Self] {
        match family {
            RuntimeFamily::Python => &[Self::Python312, Self::Python313],
            RuntimeFamily::Node => &[Self::Node24, Self::Node26],
        }
    }

    /// Check a full numeric interpreter release. Node 24 requires stable strip-only support.
    pub fn accepts_release(self, release: &str) -> bool {
        let parts: Vec<_> = release.split('.').map(str::parse::<u32>).collect();
        let [Ok(major), Ok(minor), Ok(patch)] = parts[..] else {
            return false;
        };
        match self {
            Self::Python312 => (major, minor) == (3, 12),
            Self::Python313 => (major, minor) == (3, 13),
            Self::Node24 => major == 24 && (minor, patch) >= (12, 0),
            Self::Node26 => major == 26,
        }
    }
}

/// Interpreter metadata on an approved Environment version. The controller
/// uses the approved absolute executable path with fixed flags at launch.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionRuntimeMetadata {
    pub profile: RuntimeProfile,
    pub release: String,
    pub interpreter_path: String,
}

/// Exact interpreter and immutable Environment image accepted during review.
/// Built-in images have Environment IDs and versions too.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionEnvironmentPin {
    pub environment_id: String,
    pub environment_version: u32,
    pub profile: RuntimeProfile,
    pub release: String,
    /// OCI SHA-256 digest with the `sha256:` prefix.
    pub image_digest: String,
}

/// Identifies a physical library version and the complete reviewed UTF-8 source.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionVersionPin {
    pub function_id: String,
    pub version: u32,
    /// Lowercase hexadecimal SHA-256 of header and source together.
    pub digest: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionConnectionPrivilege {
    Read,
    Write,
    Destructive,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionRouteEffect {
    Read,
    Mutation,
}

/// Reviewed binding identity. The fingerprint covers route rules and classification.
/// Secret revision is intentionally independent and is resolved at release.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionConnectionPin {
    pub connection_id: String,
    /// Lowercase hexadecimal SHA-256 of the canonical binding.
    pub fingerprint: String,
    pub privilege: FunctionConnectionPrivilege,
    pub permits_mutation: bool,
}

/// Execution selection for one function node. Core supplies these reviewed facts
/// after authorizing the project, environment and bindings.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionExecutionPin {
    pub group_id: String,
    /// The selected name for a custom Environment. Absent for the built-in.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub environment_name: Option<String>,
    pub environment: FunctionEnvironmentPin,
    /// Keyed by the authored connection name used in SDK calls.
    pub connections: BTreeMap<String, FunctionConnectionPin>,
}

/// Exact images registered by a trusted native runner for function claims.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionRunnerCapability {
    pub protocol_version: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub invocation_protocol_version: Option<u32>,
    pub environments: Vec<FunctionEnvironmentPin>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub catalog: Vec<FunctionEnvironmentRelease>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub bindings: BTreeMap<crate::ProjectId, BTreeMap<String, ReviewedFunctionBinding>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct ReviewedFunctionBinding {
    pub pin: FunctionConnectionPin,
    /// Non-secret canonical delivery, destination and policy rules shown in review.
    pub rules: serde_json::Value,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionEnvironmentRelease {
    pub pin: FunctionEnvironmentPin,
    pub name: String,
    pub status: FunctionImageStatus,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub replacement: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub removal_at: Option<String>,
    #[serde(
        default,
        rename = "default",
        skip_serializing_if = "std::ops::Not::not"
    )]
    pub is_default: bool,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionImageStatus {
    Available,
    Deprecated,
    Missing,
    Retired,
}

/// These purposes must authorize disjoint claim and gateway operations.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum FunctionClaimPurpose {
    Invocation { invocation_id: String },
    Published { version_id: String },
    DraftTest { draft_digest: String },
}

/// Scoped facts to bind to the existing signed lease. `deadline_ms` is Unix time.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionClaimCapability {
    pub protocol_version: u32,
    pub project_id: String,
    pub purpose: FunctionClaimPurpose,
    pub claim_id: String,
    pub generation: u64,
    pub code_digest: String,
    pub execution: FunctionExecutionPin,
    pub deadline_ms: i64,
}

/// The only process stdin message. An unkeyed attempt sends `operation: null`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionProcessInput {
    pub inputs: Data,
    pub operation: Option<FunctionOperation>,
}

/// Only stable, opaque, redacted references reach an attempt.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionOperation {
    pub reference: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub provider_ref: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionProcessOutput {
    pub outputs: Data,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionProcessFailure {
    pub error: FunctionFailure,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionFailure {
    pub code: FunctionFailureCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionFailureCode {
    Transient,
}

/// Attempt-local SDK request. Binary bodies are base64 encoded on the wire.
/// The listener supplies the scoped transport authentication.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionHttpRequest {
    pub connection: String,
    pub method: String,
    pub url: String,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    pub headers: BTreeMap<String, Vec<String>>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub body_base64: Option<String>,
}

/// Non-success upstream statuses also return this envelope.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionHttpResponse {
    pub status: u16,
    pub headers: BTreeMap<String, Vec<String>>,
    pub body_base64: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exchange_id: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionRecordReceipt {
    pub exchange_id: String,
    pub provider_ref: String,
}

/// Failures generated by the attempt listener. An upstream HTTP error remains
/// a response with its original status so the author can interpret it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(deny_unknown_fields)]
pub struct FunctionHttpError {
    pub code: FunctionHttpErrorCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum FunctionHttpErrorCode {
    PolicyDenied,
    Transport,
    LimitExceeded,
}
