//! Project-scoped native function storage. Callers validate syntax and authorize
//! actors, reviews and runtime bindings before invoking these ports.
use crate::StoreError;
use runbook_model::function::MAX_LIBRARY_SOURCE_BYTES;

use runbook_model::{ActorRef, RunbookId, UserId, VersionId, function::FunctionVersionPin};
use runbook_spec::functions::{FunctionLibraryEntry, function_path, source_digest};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const MAX_FUNCTIONS: usize = 100;
pub const MAX_LIBRARY_BYTES: u64 = 100 * 1024 * 1024;

/// An absent pin expects a new name. Existing heads compare the complete pin.
/// The caller proposes a stable ID only on creation and supplies validated metadata.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FunctionUpload {
    pub expected_head: Option<FunctionVersionPin>,
    pub entry: FunctionLibraryEntry,
    pub source: String,
    pub author: ActorRef,
    pub origin: FunctionOrigin,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FunctionOrigin {
    App,
    Cli,
    Mcp,
    Git {
        batch_id: runbook_model::GitBatchId,
        commit: Option<String>,
    },
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct FunctionVersion {
    pub entry: FunctionLibraryEntry,
    pub size: u64,
    pub author: ActorRef,
    pub origin: FunctionOrigin,
    pub created_at_ms: i64,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionUsage {
    pub runbook_id: RunbookId,
    pub version_id: VersionId,
    pub node_id: String,
    pub pin: FunctionVersionPin,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct FunctionPolicy {
    pub revision: u64,
    pub enabled: bool,
    pub editors_can_publish: bool,
    pub group_id: Option<String>,
    pub changed_by: Option<UserId>,
    pub changed_at_ms: Option<i64>,
    /// Portable imports without protected receipt state start write-blocked.
    pub writes_blocked: bool,
}

impl FunctionPolicy {
    /// Checked under the project catalog lock before reserving or sending a
    /// keyed operation. Operator reads and post-send evidence remain available.
    pub fn check_operation_admission(&self) -> Result<(), StoreError> {
        if self.writes_blocked {
            return Err(StoreError::InvalidBatch(
                "receipt.import_reconciliation_required",
            ));
        }
        if !self.enabled {
            return Err(StoreError::InvalidBatch("function.policy_disabled"));
        }
        Ok(())
    }
}

/// Project-scoped replay key. Include the authorized principal in its namespace.
/// The fingerprint covers the stable request, independent of generated IDs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct FunctionReplay {
    pub key: String,
    pub fingerprint: [u8; 32],
}

#[allow(async_fn_in_trait)]
pub trait FunctionStore {
    async fn function_policy(&self) -> Result<FunctionPolicy, StoreError>;
    async fn set_function_policy(
        &self,
        expected_revision: u64,
        policy: FunctionPolicy,
    ) -> Result<FunctionPolicy, StoreError>;
    async fn reconcile_imported_receipts(
        &self,
        _expected_revision: u64,
        _actor: UserId,
        _reason: &str,
    ) -> Result<FunctionPolicy, StoreError> {
        Err(StoreError::Backend("function.storage_unavailable"))
    }
    async fn function_upload_replay(
        &self,
        _replay: &FunctionReplay,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        Ok(None)
    }
    async fn put_function(
        &self,
        upload: FunctionUpload,
        replay: &FunctionReplay,
    ) -> Result<FunctionVersion, StoreError>;
    async fn function_heads(&self) -> Result<Vec<FunctionVersion>, StoreError>;
    /// Newest first, exclusive upper bound on the ordinal.
    async fn function_versions(
        &self,
        name: &str,
        before: Option<u32>,
        limit: u32,
    ) -> Result<Vec<FunctionVersion>, StoreError>;
    /// Resolve against the named immutable version, with a digest integrity check.
    async fn function_source(&self, pin: &FunctionVersionPin)
    -> Result<Option<String>, StoreError>;
    /// One immutable version by library ID and ordinal, whether or not it
    /// is still a current head. Mirror pull resolves pins this way, so a
    /// pinned version stays servable after the head moves or is removed.
    async fn function_version_by_id(
        &self,
        _function_id: &str,
        _version: u32,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        Ok(None)
    }
    /// Filter these version links by the reader's runbook permissions at the API.
    async fn function_usage(&self, function_id: &str) -> Result<Vec<FunctionUsage>, StoreError>;
    /// Bound deletion to old non-head versions with no publication, staging or replay references.
    async fn expire_function_versions(&self, before_ms: i64, limit: u32)
    -> Result<u64, StoreError>;
}

pub fn valid_identity(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 128
        && s.bytes()
            .all(|b| b.is_ascii_alphanumeric() || b"_-.".contains(&b))
}

/// Predict the candidate for compile/review. Stores repeat this under their
/// catalog lock and require the candidate pin to agree.
pub fn prepare_function_version(
    upload: &FunctionUpload,
    head: Option<&FunctionVersion>,
    now_ms: i64,
) -> Result<FunctionVersion, StoreError> {
    let entry = &upload.entry;
    if !valid_identity(&entry.name)
        || !valid_identity(&entry.version.function_id)
        || upload.source.is_empty()
        || upload.source.len() > MAX_LIBRARY_SOURCE_BYTES
        || source_digest(&upload.source) != entry.version.digest
        || entry.profiles.is_empty()
        || entry.profiles.iter().any(|p| p.family() != entry.family)
        || entry.reference.as_deref().is_some_and(|p| {
            !function_path(p)
                .is_some_and(|(canonical, _, family)| canonical == p && family == entry.family)
        })
    {
        return Err(StoreError::InvalidBatch("function.invalid_version"));
    }
    if let Some(head) = head
        && head.entry.version.digest == entry.version.digest
    {
        return Ok(head.clone());
    }
    if upload.expected_head.as_ref() != head.map(|h| &h.entry.version) {
        return Err(StoreError::InvalidBatch("function.head_changed"));
    }
    let ordinal = head.map_or(1, |h| h.entry.version.version.saturating_add(1));
    if entry.version.version != ordinal
        || ordinal == u32::MAX
        || head.is_some_and(|h| {
            h.entry.family != entry.family
                || h.entry.version.function_id != entry.version.function_id
        })
    {
        return Err(StoreError::InvalidBatch("function.invalid_version"));
    }
    Ok(FunctionVersion {
        entry: entry.clone(),
        size: upload.source.len() as u64,
        author: upload.author.clone(),
        origin: upload.origin.clone(),
        created_at_ms: now_ms,
    })
}

pub fn is_function_publication(source: &str) -> bool {
    runbook_spec::parse(source).is_ok_and(|spec| spec.function_feature_path().is_some())
}

/// Function pins are derived from the validated snapshot, including nested and
/// cleanup tasks. Legacy source takes the existing fast path.
pub fn publication_functions(
    source: &str,
    snapshot: &[u8],
) -> Result<Option<BTreeMap<String, FunctionVersionPin>>, StoreError> {
    if !is_function_publication(source) {
        return Ok(None);
    }
    let compiled = runbook_spec::restore(snapshot)
        .map_err(|_| StoreError::InvalidBatch("function.invalid_snapshot"))?;
    Ok(Some(
        compiled
            .ir()
            .function_feature_tasks()
            .filter_map(|(node, task)| {
                let runbook_spec::functions::FunctionSource::Library {
                    version: Some(pin), ..
                } = &task.function.as_ref()?.source
                else {
                    return None;
                };
                Some((node.id.clone(), pin.clone()))
            })
            .collect(),
    ))
}

pub fn next_policy_revision(current: &FunctionPolicy, expected: u64) -> Result<u64, StoreError> {
    if current.revision != expected {
        return Err(StoreError::InvalidBatch("function.policy_changed"));
    }
    expected
        .checked_add(1)
        .ok_or(StoreError::InvalidBatch("function.policy_overflow"))
}

pub fn validate_replay(replay: &FunctionReplay) -> Result<(), StoreError> {
    if replay.key.is_empty() || replay.key.len() > 512 || replay.key.chars().any(char::is_control) {
        return Err(StoreError::InvalidBatch("function.invalid_replay_key"));
    }
    Ok(())
}

pub fn verified_source(bytes: Vec<u8>, digest: &str) -> Result<String, StoreError> {
    String::from_utf8(bytes)
        .ok()
        .filter(|s| source_digest(s) == digest)
        .ok_or(StoreError::Backend("function.invalid_stored_source"))
}
