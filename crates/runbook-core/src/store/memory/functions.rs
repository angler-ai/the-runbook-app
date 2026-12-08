use super::*;
use crate::{function_store::*, start::REPLAY_RETENTION_MS};
use runbook_model::{RunbookId, VersionId, function::FunctionVersionPin};
use std::collections::BTreeSet;

#[derive(Clone, Default)]
pub(crate) struct MemoryFunctions {
    pub(super) policy: FunctionPolicy,
    pub(super) library: BTreeMap<String, BTreeMap<u32, FunctionVersion>>,
    blobs: BTreeMap<String, String>,
    usage: Vec<(bool, FunctionUsage)>,
    replays: BTreeMap<String, (FunctionReplay, FunctionVersionPin, i64)>,
}

impl MemoryFunctions {
    pub(super) fn portable_export(&self) -> Option<crate::portable::PortableFunctionLibrary> {
        let mut versions: Vec<_> = self
            .library
            .values()
            .flat_map(|v| v.values())
            .cloned()
            .collect();
        if versions.is_empty() {
            return None;
        }
        versions.sort_by(|a, b| {
            (&a.entry.version.function_id, a.entry.version.version)
                .cmp(&(&b.entry.version.function_id, b.entry.version.version))
        });
        Some(crate::portable::PortableFunctionLibrary {
            receipts_omitted: false,
            versions,
            blobs: self.blobs.clone(),
        })
    }

    pub(super) fn archived_library(
        &self,
        pins: &[FunctionVersionPin],
    ) -> Result<crate::portable::PortableFunctionLibrary, StoreError> {
        let mut library = crate::portable::PortableFunctionLibrary::default();
        let mut seen = BTreeSet::new();
        for pin in pins {
            if seen.insert((&pin.function_id, pin.version)) {
                let version = self.find(pin).ok_or(StoreError::NotFound)?;
                let source = self.blobs.get(&pin.digest).ok_or(StoreError::NotFound)?;
                library.versions.push(version.clone());
                library.blobs.insert(pin.digest.clone(), source.clone());
            }
        }
        library.versions.sort_by(|a, b| {
            (&a.entry.version.function_id, a.entry.version.version)
                .cmp(&(&b.entry.version.function_id, b.entry.version.version))
        });
        Ok(library)
    }

    pub(super) fn portable_import(
        rows: &crate::portable::StoreRows,
        writes_blocked: bool,
    ) -> Result<Self, crate::portable::PortableError> {
        let mut functions = Self {
            policy: FunctionPolicy {
                writes_blocked,
                ..Default::default()
            },
            usage: crate::portable::archived_function_pins(rows)?,
            ..Self::default()
        };
        if let Some(library) = &rows.functions {
            functions.blobs.clone_from(&library.blobs);
            for version in &library.versions {
                functions
                    .library
                    .entry(version.entry.name.clone())
                    .or_default()
                    .insert(version.entry.version.version, version.clone());
            }
        }
        Ok(functions)
    }

    pub(super) fn head(&self, name: &str) -> Option<&FunctionVersion> {
        self.library
            .get(name)?
            .last_key_value()
            .map(|(_, head)| head)
    }
    pub(super) fn install(
        &mut self,
        upload: FunctionUpload,
        now_ms: i64,
    ) -> Result<FunctionVersion, StoreError> {
        let old = self.head(&upload.entry.name);
        let version = prepare_function_version(&upload, old, now_ms)?;
        if old == Some(&version) {
            return Ok(version);
        }
        let pin = &version.entry.version;
        if old.is_none() {
            if self.library.len() >= MAX_FUNCTIONS {
                return Err(StoreError::InvalidBatch("function.name_quota"));
            }
            if self.library.values().any(|versions| {
                versions
                    .values()
                    .next()
                    .is_some_and(|v| v.entry.version.function_id == pin.function_id)
            }) {
                return Err(StoreError::InvalidBatch("function.id_conflict"));
            }
        }
        if !self.blobs.contains_key(&pin.digest) {
            let size: u64 = self.blobs.values().map(|source| source.len() as u64).sum();
            if size + version.size > MAX_LIBRARY_BYTES {
                return Err(StoreError::InvalidBatch("function.source_quota"));
            }
            self.blobs.insert(pin.digest.clone(), upload.source);
        }
        self.library
            .entry(version.entry.name.clone())
            .or_default()
            .insert(pin.version, version.clone());
        Ok(version)
    }
    fn find(&self, pin: &FunctionVersionPin) -> Option<&FunctionVersion> {
        self.library
            .values()
            .filter_map(|versions| versions.get(&pin.version))
            .find(|v| v.entry.version == *pin)
    }
    pub(crate) fn check_publication(
        &self,
        revision: Option<u64>,
        pins: &BTreeMap<String, FunctionVersionPin>,
    ) -> Result<(), StoreError> {
        if !self.policy.enabled || Some(self.policy.revision) != revision {
            return Err(StoreError::InvalidBatch("function.policy_changed"));
        }
        if pins.values().any(|pin| {
            !self.library.values().any(|versions| {
                versions
                    .last_key_value()
                    .is_some_and(|(_, v)| v.entry.version == *pin)
            })
        }) {
            return Err(StoreError::InvalidBatch("function.head_changed"));
        }
        Ok(())
    }
    pub(crate) fn pin(
        &mut self,
        runbook: &RunbookId,
        version: &VersionId,
        pins: BTreeMap<String, FunctionVersionPin>,
        numbered: bool,
    ) {
        self.usage.extend(pins.into_iter().map(|(node_id, pin)| {
            (
                numbered,
                FunctionUsage {
                    runbook_id: runbook.clone(),
                    version_id: version.clone(),
                    node_id,
                    pin,
                },
            )
        }));
    }
    fn expire(&mut self, now_ms: i64, before_ms: i64, limit: u32) -> u64 {
        self.replays.retain(|_, (_, _, expires)| *expires > now_ms);
        let pinned: BTreeSet<_> = self
            .usage
            .iter()
            .map(|(_, u)| (&u.pin.function_id, u.pin.version))
            .chain(
                self.replays
                    .values()
                    .map(|(_, pin, _)| (&pin.function_id, pin.version)),
            )
            .collect();
        let mut candidates = Vec::new();
        for (name, versions) in &self.library {
            let Some((head, _)) = versions.last_key_value() else {
                continue;
            };
            for (ordinal, v) in versions.range(..head) {
                if v.created_at_ms < before_ms
                    && !pinned.contains(&(&v.entry.version.function_id, *ordinal))
                {
                    candidates.push((
                        v.created_at_ms,
                        v.entry.version.function_id.clone(),
                        *ordinal,
                        name.clone(),
                    ));
                }
            }
        }
        candidates.sort_unstable();
        candidates.truncate(limit as usize);
        for (_, _, ordinal, name) in &candidates {
            self.library
                .get_mut(name)
                .expect("collected from library")
                .remove(ordinal);
        }
        let live: BTreeSet<_> = self
            .library
            .values()
            .flat_map(|vs| vs.values().map(|v| &v.entry.version.digest))
            .collect();
        self.blobs.retain(|digest, _| live.contains(digest));
        candidates.len() as u64
    }
}

impl FunctionStore for MemoryExecutionStore {
    async fn function_policy(&self) -> Result<FunctionPolicy, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .map(|f| f.policy.clone())
            .unwrap_or_default())
    }
    async fn set_function_policy(
        &self,
        expected_revision: u64,
        mut policy: FunctionPolicy,
    ) -> Result<FunctionPolicy, StoreError> {
        self.transaction(|db| {
            let data = db.catalog.functions.entry(self.scope.clone()).or_default();
            policy.revision = next_policy_revision(&data.policy, expected_revision)?;
            policy.changed_at_ms = Some(self.clock.get());
            data.policy = policy.clone();
            Ok(policy)
        })
    }
    async fn put_function(
        &self,
        upload: FunctionUpload,
        replay: &FunctionReplay,
    ) -> Result<FunctionVersion, StoreError> {
        validate_replay(replay)?;
        self.transaction(|db| {
            let data = db.catalog.functions.entry(self.scope.clone()).or_default();
            let now = self.clock.get();
            if let Some((last, pin, expires)) = data.replays.get(&replay.key)
                && now < *expires
            {
                if last != replay {
                    return Err(StoreError::InvalidBatch("function.replay_conflict"));
                }
                return data
                    .find(pin)
                    .cloned()
                    .ok_or(StoreError::Backend("function.missing_replay"));
            }
            let version = data.install(upload, now)?;
            data.replays.insert(
                replay.key.clone(),
                (
                    replay.clone(),
                    version.entry.version.clone(),
                    now.saturating_add(REPLAY_RETENTION_MS),
                ),
            );
            Ok(version)
        })
    }
    async fn function_heads(&self) -> Result<Vec<FunctionVersion>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .into_iter()
            .flat_map(|data| {
                data.library
                    .values()
                    .filter_map(|versions| versions.last_key_value().map(|(_, v)| v.clone()))
            })
            .collect())
    }
    async fn function_versions(
        &self,
        name: &str,
        before: Option<u32>,
        limit: u32,
    ) -> Result<Vec<FunctionVersion>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .and_then(|data| data.library.get(name))
            .into_iter()
            .flat_map(|versions| {
                versions
                    .range(..before.unwrap_or(u32::MAX))
                    .rev()
                    .map(|(_, v)| v)
            })
            .take(limit.min(500) as usize)
            .cloned()
            .collect())
    }
    async fn function_source(
        &self,
        pin: &FunctionVersionPin,
    ) -> Result<Option<String>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .and_then(|data| data.find(pin).and_then(|_| data.blobs.get(&pin.digest)))
            .cloned())
    }
    async fn function_version_by_id(
        &self,
        function_id: &str,
        version: u32,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .and_then(|data| {
                data.library
                    .values()
                    .filter_map(|versions| versions.get(&version))
                    .find(|v| v.entry.version.function_id == function_id)
                    .cloned()
            }))
    }
    async fn function_usage(&self, id: &str) -> Result<Vec<FunctionUsage>, StoreError> {
        let mut usage: Vec<_> = self
            .database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .into_iter()
            .flat_map(|data| {
                data.usage
                    .iter()
                    .filter(|(numbered, u)| *numbered && u.pin.function_id == id)
                    .map(|(_, u)| u.clone())
            })
            .collect();
        usage.sort_by(|a, b| {
            (&a.runbook_id, &a.version_id, &a.node_id).cmp(&(
                &b.runbook_id,
                &b.version_id,
                &b.node_id,
            ))
        });
        Ok(usage)
    }
    async fn expire_function_versions(
        &self,
        before_ms: i64,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.transaction(|db| {
            Ok(db
                .catalog
                .functions
                .entry(self.scope.clone())
                .or_default()
                .expire(self.clock.get(), before_ms, limit))
        })
    }
}
impl FunctionStore for super::memory_git::MemoryAuthoringCatalog {
    async fn function_policy(&self) -> Result<FunctionPolicy, StoreError> {
        self.store.function_policy().await
    }
    async fn set_function_policy(
        &self,
        expected_revision: u64,
        policy: FunctionPolicy,
    ) -> Result<FunctionPolicy, StoreError> {
        self.store
            .set_function_policy(expected_revision, policy)
            .await
    }
    async fn put_function(
        &self,
        upload: FunctionUpload,
        replay: &FunctionReplay,
    ) -> Result<FunctionVersion, StoreError> {
        self.store.put_function(upload, replay).await
    }
    async fn function_heads(&self) -> Result<Vec<FunctionVersion>, StoreError> {
        self.store.function_heads().await
    }
    async fn function_versions(
        &self,
        name: &str,
        before: Option<u32>,
        limit: u32,
    ) -> Result<Vec<FunctionVersion>, StoreError> {
        self.store.function_versions(name, before, limit).await
    }
    async fn function_source(
        &self,
        pin: &FunctionVersionPin,
    ) -> Result<Option<String>, StoreError> {
        self.store.function_source(pin).await
    }
    async fn function_version_by_id(
        &self,
        function_id: &str,
        version: u32,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        self.store
            .function_version_by_id(function_id, version)
            .await
    }
    async fn function_usage(&self, id: &str) -> Result<Vec<FunctionUsage>, StoreError> {
        self.store.function_usage(id).await
    }
    async fn expire_function_versions(
        &self,
        before_ms: i64,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.store.expire_function_versions(before_ms, limit).await
    }
}
