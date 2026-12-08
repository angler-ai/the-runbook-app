use super::*;
use crate::{
    function_store::{
        FunctionUsage, FunctionVersion, MAX_FUNCTIONS, MAX_LIBRARY_BYTES, publication_functions,
        valid_identity,
    },
    operation_receipts::{MAX_OPERATION_RECEIPTS, OperationReceipt},
};
use runbook_model::function::MAX_LIBRARY_SOURCE_BYTES;
use runbook_spec::functions::{function_path, source_digest};

pub(super) const FILE: &str = "function_library.ndjson";

/// Ordinary project archives contain immutable library bodies. Published pins
/// are reconstructed from the compiled snapshots on import.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct PortableFunctionLibrary {
    pub versions: Vec<FunctionVersion>,
    pub blobs: BTreeMap<String, String>,
    /// The portable archive omitted receipt history or an existing import fence.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub receipts_omitted: bool,
}

/// Sensitive backup data, supplied only to trusted native backup/restore
/// callers. Persist it separately under storage encryption and access control.
#[derive(Clone, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct ProtectedReceiptBackup {
    pub scope: TenantScope,
    pub secret: Option<[u8; 32]>,
    /// A backup made after an unreconciled portable move carries that block
    /// forward even when the protected sidecar itself is present.
    #[serde(default)]
    pub writes_blocked: bool,
    pub receipts: Vec<OperationReceipt>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub invocation_receipts: Vec<crate::operation_receipts::invocation::InvocationReceipt>,
}

impl ProtectedReceiptBackup {
    pub fn validate(&self, data: &ProjectData) -> Result<(), PortableError> {
        let runbooks: BTreeSet<_> = data
            .rows
            .runbooks
            .iter()
            .map(|r| &r.record.runbook_id)
            .collect();
        if self.scope != data.scope
            || (self.receipts.len() + self.invocation_receipts.len()) as u64
                > MAX_OPERATION_RECEIPTS
            || ((!self.receipts.is_empty() || !self.invocation_receipts.is_empty())
                && self.secret.is_none())
            || self
                .invocation_receipts
                .iter()
                .any(|r| r.revision == 0 || r.revision == u64::MAX)
            || self.receipts.iter().any(|r| {
                !runbooks.contains(&r.id.runbook_id) || r.revision == 0 || r.revision == u64::MAX
            })
        {
            return Err(PortableError::archive("archive.invalid_receipt_backup"));
        }
        unique(self.receipts.iter().map(|r| &r.id))?;
        unique(self.invocation_receipts.iter().map(|r| &r.id))
    }
}

impl PortableFunctionLibrary {
    pub fn validate(&self) -> Result<(), PortableError> {
        let invalid = || PortableError::archive("archive.invalid_function_library");
        let mut names = BTreeMap::new();
        let mut identities = BTreeMap::new();
        let mut versions = BTreeSet::new();
        let mut live = BTreeSet::new();
        if self.blobs.values().map(|s| s.len() as u64).sum::<u64>() > MAX_LIBRARY_BYTES {
            return Err(invalid());
        }
        for row in &self.versions {
            let entry = &row.entry;
            let pin = &entry.version;
            let source = self.blobs.get(&pin.digest).ok_or_else(invalid)?;
            if !live.contains(&pin.digest) && source_digest(source) != pin.digest {
                return Err(invalid());
            }
            live.insert(&pin.digest);
            if !valid_identity(&entry.name)
                || !valid_identity(&pin.function_id)
                || pin.version == 0
                || pin.version == u32::MAX
                || !versions.insert((&pin.function_id, pin.version))
                || source.is_empty()
                || source.len() > MAX_LIBRARY_SOURCE_BYTES
                || source.len() as u64 != row.size
                || entry.reference.as_deref().is_some_and(|p| {
                    !function_path(p).is_some_and(|(canonical, _, family)| {
                        canonical == p && family == entry.family
                    })
                })
                || entry.profiles.is_empty()
                || entry
                    .profiles
                    .iter()
                    .any(|profile| profile.family() != entry.family)
                || names
                    .insert(&entry.name, (&pin.function_id, entry.family))
                    .is_some_and(|prior| prior != (&pin.function_id, entry.family))
                || identities
                    .insert(&pin.function_id, &entry.name)
                    .is_some_and(|prior| prior != &entry.name)
            {
                return Err(invalid());
            }
        }
        if names.len() > MAX_FUNCTIONS || live.len() != self.blobs.len() {
            return Err(invalid());
        }
        Ok(())
    }
}

/// A portable restore needs an operator decision when historical
/// deduplication state is missing or a snapshot can execute keyed work.
pub fn needs_receipt_reconciliation(rows: &StoreRows) -> Result<bool, PortableError> {
    if rows
        .functions
        .as_ref()
        .is_some_and(|library| library.receipts_omitted)
    {
        return Ok(true);
    }
    let blobs: BTreeMap<_, _> = rows.blobs.iter().map(|b| (&b.key, &b.bytes)).collect();
    for row in &rows.versions {
        if !crate::function_store::is_function_publication(&row.version.source) {
            continue;
        }
        let key = BlobKey::Shared {
            hash: row.version.snapshot_digest,
        };
        let snapshot = blobs
            .get(&key)
            .and_then(|bytes| runbook_spec::restore(bytes).ok())
            .ok_or(PortableError::archive("archive.missing_function_snapshot"))?;
        if snapshot
            .ir()
            .function_feature_tasks()
            .any(|(_, task)| task.idempotency_key.is_some())
        {
            return Ok(true);
        }
    }
    Ok(false)
}

/// Derive published/preview reference rows from archived snapshots. A pin
/// without its exact matching immutable version makes the archive invalid.
pub fn archived_function_pins(
    rows: &StoreRows,
) -> Result<Vec<(bool, FunctionUsage)>, PortableError> {
    let library = rows.functions.as_ref();
    let versions: BTreeMap<_, _> = library
        .into_iter()
        .flat_map(|lib| &lib.versions)
        .map(|v| {
            (
                (
                    v.entry.version.function_id.as_str(),
                    v.entry.version.version,
                ),
                v.entry.version.digest.as_str(),
            )
        })
        .collect();
    let usage = snapshot_function_pins(rows)?;
    for (_, usage) in &usage {
        let pin = &usage.pin;
        if versions.get(&(pin.function_id.as_str(), pin.version)) != Some(&pin.digest.as_str()) {
            return Err(PortableError::archive("archive.missing_function_version"));
        }
    }
    Ok(usage)
}

pub(crate) fn snapshot_function_pins(
    rows: &StoreRows,
) -> Result<Vec<(bool, FunctionUsage)>, PortableError> {
    let mut usage = Vec::new();
    let blobs: BTreeMap<_, _> = rows.blobs.iter().map(|b| (&b.key, &b.bytes)).collect();
    for row in &rows.versions {
        if !crate::function_store::is_function_publication(&row.version.source) {
            continue;
        }
        let key = BlobKey::Shared {
            hash: row.version.snapshot_digest,
        };
        let bytes = blobs
            .get(&key)
            .ok_or(PortableError::archive("archive.missing_function_snapshot"))?;
        let pins = publication_functions(&row.version.source, bytes)?.unwrap_or_default();
        for (node_id, pin) in pins {
            usage.push((
                row.version.number.is_some(),
                FunctionUsage {
                    runbook_id: row.runbook_id.clone(),
                    version_id: row.version.version_id.clone(),
                    node_id,
                    pin,
                },
            ));
        }
    }
    Ok(usage)
}
