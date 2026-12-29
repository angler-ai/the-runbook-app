//! A single synchronous storage transaction; deliberately Rc-backed and non-Send.
use super::*;
use crate::blob::BlobKey;
use crate::work_queue::{LeaseRecord, WorkId};
mod actor_replay;
mod archives;
mod credentials;
mod functions;
mod operation_receipts;

pub(crate) use functions::MemoryFunctions;
mod io;
mod memory_entries;
mod pending;
mod portable;
mod retention;
mod uploads;
use crate::catalog::{
    Admission, AdmitRequest, Assignment, CatalogStore, DraftRevision, RunSummary, TenantScope,
    data::CatalogData,
};
use crate::session::{ExecutionSession, SessionStore};
use runbook_model::ExecutionId;
use std::{
    cell::{Cell, RefCell},
    collections::BTreeMap,
    rc::Rc,
};
#[derive(Clone, Default)]
struct Database {
    runs: BTreeMap<ExecutionId, StoredExecution>,
    discussions: BTreeMap<ExecutionId, crate::comments::Discussion>,
    actor_replays: BTreeMap<(ExecutionId, String, i64), IdempotencyRecord>,
    tombstones: BTreeMap<ExecutionId, crate::retention::Tombstone>,
    owners: BTreeMap<ExecutionId, TenantScope>,
    catalog: CatalogData,
    git: memory_git::GitData,
    receipts: operation_receipts::MemoryReceipts,

    work_leases: BTreeMap<(TenantScope, WorkId), LeaseRecord>,
    starts: BTreeMap<ExecutionId, crate::start::StartRecord>,
    credential_families:
        BTreeMap<String, (TenantScope, crate::execution_credentials::CredentialFamily)>,
    exec_credentials:
        BTreeMap<runbook_model::TokenId, crate::execution_credentials::ExecutionCredentialRecord>,
    claim_logs: BTreeMap<(TenantScope, ExecutionId, runbook_model::StepRunId), Vec<String>>,
    start_replays: BTreeMap<(TenantScope, String), (crate::start::StartReplay, i64)>,
    blobs: BTreeMap<(TenantScope, BlobKey), Vec<Vec<u8>>>,
    /// C1 project-level webhook outbox (`runbook.published`).
    project_outbox: BTreeMap<(TenantScope, String), crate::webhooks::ProjectEvent>,
    /// MEM1 runbook memory (entries with their revisions).
    memory: crate::memory_entries::data::MemoryData,
    /// UP1 evidence upload slots, by ID (tenant-filtered on every read).
    evidence: BTreeMap<runbook_model::EvidenceId, crate::uploads::EvidenceRecord>,
    /// ARC1 daily archive index: one row per (tenant, runbook, day) file.
    archives:
        BTreeMap<(TenantScope, runbook_model::RunbookId, i64), crate::archives::ArchiveRecord>,
    /// ARC2 summary rows: where each archived run lives, kept after
    /// retention deletes its live detail.
    archived_runs: BTreeMap<ExecutionId, (TenantScope, crate::archives::ArchivedRun)>,
    /// ARC2 failure backoff per day: (attempts, next attempt at).
    archive_backoff: BTreeMap<(TenantScope, runbook_model::RunbookId, i64), (u32, i64)>,
    /// ARC2 file membership: every run a file lists, until the file goes.
    archive_members: BTreeMap<ExecutionId, (TenantScope, runbook_model::RunbookId, i64)>,
    /// ARC2 when each stored archive version was put, as (put sequence,
    /// store time): the store sweeps only versions put before the named one,
    /// or older than the grace period.
    archive_versions: BTreeMap<(TenantScope, BlobKey), (u64, i64)>,
    archive_put_seq: u64,
    /// ARC2 evidence of runs retention deleted: still counted toward
    /// storage until the file expires or a single-run deletion (PRD §14).
    retained_evidence: BTreeMap<runbook_model::EvidenceId, crate::uploads::EvidenceRecord>,
    /// CF6 starts counted per (organization, `YYYY-MM`).
    usage: BTreeMap<(runbook_model::OrganizationId, String), u64>,
    /// CF6 which month each counted start was counted in (for its refund).
    quota_reservations: BTreeMap<ExecutionId, (runbook_model::OrganizationId, String)>,
}
#[derive(Clone)]
pub struct MemoryExecutionStore {
    database: Rc<RefCell<Database>>,
    fail: Rc<Cell<Option<WriteStage>>>,
    scope: TenantScope,
    clock: Rc<Cell<i64>>,
    /// Test seam (ARC2): runs once, before the next archive-file put.
    archive_put_hook: ArchivePutHook,
    /// CF6 quota limits (configuration; none by default).
    quota: crate::quotas::QuotaLimits,
    /// CF13 review round 1: the run budget ([`crate::run_budget`]).
    run_budget: u64,
}
type ArchivePutHook = Rc<RefCell<Option<Box<dyn FnOnce()>>>>;
impl MemoryExecutionStore {
    /// Test seam: run `hook` once, just before the next put of an archive
    /// file, outside any transaction (so it may call this store). Lets a
    /// test interleave a deletion or a second writer inside a rewrite.
    pub fn before_next_archive_put(&self, hook: impl FnOnce() + 'static) {
        *self.archive_put_hook.borrow_mut() = Some(Box::new(hook));
    }
    pub fn new(scope: TenantScope, projection: ExecutionProjection, now_ms: i64) -> Self {
        let store = Self {
            database: Default::default(),
            fail: Default::default(),
            scope: scope.clone(),
            clock: Rc::new(Cell::new(now_ms)),
            archive_put_hook: Default::default(),
            quota: Default::default(),
            run_budget: crate::run_budget::DEFAULT_MAX_RUN_BYTES,
        };
        store
            .database
            .borrow_mut()
            .catalog
            .claim_execution(&scope, &projection.execution_id)
            .expect("fresh catalog");
        store
            .database
            .borrow_mut()
            .owners
            .insert(projection.execution_id.clone(), scope);
        store.database.borrow_mut().runs.insert(
            projection.execution_id.clone(),
            StoredExecution {
                revision: 0,
                projection,
                events: vec![],
                timers: Default::default(),
                timer_history: Default::default(),
                outbox: Default::default(),
                idempotency: Default::default(),
                claims: Default::default(),
                derived_outbox: Default::default(),
            },
        );
        store
    }
    /// Retry only a recorded outbox entry, never a caller-invented derived row.
    pub fn redeliver_derived(&self, id: &ExecutionId, sequence: u64) -> Result<(), StoreError> {
        self.transaction(|db| {
            if db.owners.get(id) != Some(&self.scope) {
                return Err(StoreError::NotFound);
            }
            let update = db
                .runs
                .get(id)
                .and_then(|r| r.derived_outbox.get(&sequence))
                .cloned()
                .ok_or(StoreError::NotFound)?;
            memory_entries::apply_derived_memory(&mut db.memory, &self.scope, &update)?;
            db.catalog
                .apply_derived(&self.scope, update, self.clock.get())
        })
    }
    pub fn scoped(&self, scope: TenantScope) -> Self {
        Self {
            scope,
            ..self.clone()
        }
    }
    /// CF6: the same storage with `limits` in force.
    pub fn with_quota(&self, limits: crate::quotas::QuotaLimits) -> Self {
        Self {
            quota: limits,
            ..self.clone()
        }
    }
    /// CF13 review round 1: the same storage with run budget `bytes`.
    pub fn with_run_budget(&self, bytes: u64) -> Self {
        Self {
            run_budget: bytes,
            ..self.clone()
        }
    }
    pub fn backend_time_ms(&self) -> i64 {
        self.clock.get()
    }
    pub fn set_time(&self, now_ms: i64) {
        self.clock.set(now_ms)
    }
    pub fn fail_after_events(&self) {
        self.fail.set(Some(WriteStage::Events));
    }
    pub fn fail_after(&self, stage: WriteStage) {
        self.fail.set(Some(stage));
    }
    fn checkpoint(&self, stage: WriteStage) -> Result<(), StoreError> {
        if self.fail.get() == Some(stage) {
            self.fail.set(None);
            Err(StoreError::Backend("injected"))
        } else {
            Ok(())
        }
    }
    /// No await inside this closure, matching a synchronous DO transaction.
    fn transaction<T>(
        &self,
        action: impl FnOnce(&mut Database) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut committed = self.database.borrow_mut();
        let mut staged = committed.clone();
        let result = action(&mut staged)?;
        *committed = staged;
        Ok(result)
    }
}
impl ExecutionStore for MemoryExecutionStore {
    async fn load(&self, id: &ExecutionId) -> Result<StoredExecution, StoreError> {
        let db = self.database.borrow();
        if db.owners.get(id) != Some(&self.scope) {
            return Err(StoreError::NotFound);
        }
        db.runs.get(id).cloned().ok_or(StoreError::NotFound)
    }
    async fn commit(&self, batch: ExecutionCommit) -> Result<CommitResult, StoreError> {
        let now = self.clock.get();
        self.transaction(|db| self.commit_in(db, batch, now))
    }
}

impl MemoryExecutionStore {
    /// One execution commit inside an open transaction (LANG3 applies
    /// prepared cancellations inside the start transaction), at transaction
    /// time `now`: the store clock, or a session's begin time (CF2 fix 2:
    /// the clock may move between begin and commit, as on Postgres).
    fn commit_in(
        &self,
        db: &mut Database,
        batch: ExecutionCommit,
        now: i64,
    ) -> Result<CommitResult, StoreError> {
        if db.tombstones.contains_key(&batch.execution_id) {
            return Err(StoreError::NotFound);
        }
        if db
            .owners
            .get(&batch.execution_id)
            .is_some_and(|scope| scope != &self.scope)
        {
            return Err(StoreError::NotFound);
        }
        let previous = db.runs.get(&batch.execution_id);
        if previous.map_or(0, |run| run.revision) != batch.expected_sequence {
            return Ok(CommitResult::Conflict);
        }
        if batch.claims.iter().any(|claim| {
            claim.action == crate::ClaimAction::Claim
                && batch.projection.steps.iter().any(|step| {
                    step.step_run_id == claim.step_run_id
                        && step
                            .runner
                            .as_ref()
                            .is_some_and(|runner| runner.function.is_some())
                })
        }) {
            return Err(StoreError::InvalidBatch("function.admission_unavailable"));
        }
        let sequence = batch.validate()?;
        if batch.events.is_empty() && previous.is_none_or(|r| r.projection != batch.projection) {
            return Err(StoreError::InvalidBatch("store.replay_projection_changed"));
        }
        if let Some(previous) = previous {
            if previous.projection.runbook_id != batch.projection.runbook_id
                || previous.projection.version_id != batch.projection.version_id
                || previous.projection.compiled_hash != batch.projection.compiled_hash
            {
                return Err(StoreError::InvalidBatch("store.pinned_version_changed"));
            }
            if batch
                .outbox
                .iter()
                .any(|intent| previous.outbox.contains_key(&intent.event_id))
            {
                return Err(StoreError::InvalidBatch("store.duplicate_outbox"));
            }
        }
        for change in &batch.timers {
            if let TimerChange::Upsert(timer) = change
                && let Some(prior) = previous.and_then(|r| {
                    r.timer_history
                        .get(&timer.key)
                        .or_else(|| r.timers.get(&timer.key))
                })
                && (timer.generation < prior.generation
                    || (timer.generation == prior.generation
                        && previous.and_then(|r| r.timers.get(&timer.key)) != Some(timer)))
            {
                return Err(StoreError::InvalidBatch("store.timer_generation_reused"));
            }
        }
        for claim in &batch.claims {
            let generation = previous
                .and_then(|r| r.claims.get(&claim.step_run_id))
                .map_or(0, |r| r.generation);
            if generation != claim.expected_generation {
                return Ok(CommitResult::Conflict);
            }
        }
        if batch
            .idempotency
            .iter()
            .any(|r| previous.is_some_and(|p| p.idempotency.contains_key(&r.key)))
        {
            return Err(StoreError::InvalidBatch("store.idempotency_conflict"));
        }
        for write in &batch.credentials {
            crate::store::memory::credentials::precheck(db, &self.scope, write)?;
        }
        db.catalog
            .claim_execution(&self.scope, &batch.execution_id)?;
        db.owners
            .insert(batch.execution_id.clone(), self.scope.clone());
        for write in batch.credentials.clone() {
            crate::store::memory::credentials::apply(db, write);
        }
        self.checkpoint(WriteStage::Credentials)?;
        for row in &batch.idempotency {
            if crate::actor::replay_record_parts(row)?.is_some() {
                actor_replay::write(db, row.clone(), now)?;
            }
        }
        let run = db
            .runs
            .entry(batch.execution_id.clone())
            .or_insert_with(|| StoredExecution {
                revision: 0,
                projection: batch.projection.clone(),
                events: vec![],
                timers: Default::default(),
                timer_history: Default::default(),
                outbox: Default::default(),
                idempotency: Default::default(),
                claims: Default::default(),
                derived_outbox: Default::default(),
            });
        let appended = !batch.events.is_empty();
        for (sr, line) in batch
            .events
            .iter()
            .filter_map(crate::grants::system_failure_log)
        {
            db.claim_logs
                .entry((self.scope.clone(), batch.execution_id.clone(), sr.clone()))
                .or_default()
                .push(line.to_owned());
        }
        run.events.extend(batch.events);
        self.checkpoint(WriteStage::Events)?;
        run.projection = batch.projection;
        self.checkpoint(WriteStage::Projection)?;
        for change in batch.timers {
            match change {
                TimerChange::Upsert(timer) => {
                    run.timer_history.insert(timer.key.clone(), timer.clone());
                    run.timers.insert(timer.key.clone(), timer);
                }
                TimerChange::Delete { key, .. } => {
                    if let Some(prior) = run.timers.get(&key) {
                        run.timer_history.insert(key.clone(), prior.clone());
                    }
                    run.timers.remove(&key);
                }
            }
        }
        self.checkpoint(WriteStage::Timers)?;
        for intent in batch.outbox {
            run.outbox.insert(intent.event_id.clone(), intent);
        }
        self.checkpoint(WriteStage::Outbox)?;
        for row in batch.idempotency {
            if crate::actor::replay_record_parts(&row)?.is_none() {
                run.idempotency.insert(row.key.clone(), row);
            }
        }
        self.checkpoint(WriteStage::Idempotency)?;
        for row in batch.claims {
            run.claims.insert(row.step_run_id.clone(), row);
        }
        self.checkpoint(WriteStage::Claims)?;
        for update in batch.derived_outbox {
            memory_entries::apply_derived_memory(&mut db.memory, &self.scope, &update)?;
            db.catalog
                .apply_derived(&self.scope, update.clone(), self.clock.get())?;
            run.derived_outbox.insert(update.summary.sequence, update);
        }
        self.checkpoint(WriteStage::DerivedRows)?;
        let closed_at = matches!(
            run.projection.status,
            runbook_model::ExecutionStatus::Succeeded
                | runbook_model::ExecutionStatus::Failed
                | runbook_model::ExecutionStatus::Cancelled
        )
        .then(|| run.events.last().map_or(0, |event| event.at_ms));
        run.revision = sequence;
        // ARC1: new events on a run already in a daily file (an amendment)
        // make that file stale in this same transaction.
        if appended {
            archives::mark_run_stale(db, &batch.execution_id);
        }
        if let Some(closed_at) = closed_at {
            crate::store::memory::credentials::revoke_all(db, &batch.execution_id, closed_at);
        }
        Ok(CommitResult::Committed(sequence))
    }
}

impl CatalogStore for MemoryExecutionStore {
    async fn read_draft(&self, key: &str) -> Result<Option<DraftRevision>, StoreError> {
        Ok(self.database.borrow().catalog.read_draft(&self.scope, key))
    }
    async fn replace_draft(
        &self,
        key: &str,
        expected: u64,
        source: String,
    ) -> Result<CommitResult, StoreError> {
        self.transaction(|db| db.catalog.replace_draft(&self.scope, key, expected, source))
    }
    async fn list_runs(&self) -> Result<Vec<RunSummary>, StoreError> {
        Ok(self.database.borrow().catalog.list_runs(&self.scope))
    }
    async fn get_run(&self, id: &ExecutionId) -> Result<Option<RunSummary>, StoreError> {
        Ok(self.database.borrow().catalog.get_run(&self.scope, id))
    }
    async fn list_assignments(&self) -> Result<Vec<Assignment>, StoreError> {
        Ok(self.database.borrow().catalog.list_assignments(&self.scope))
    }
    async fn admission_pool(&self, key: &str) -> Result<crate::concurrency::PoolView, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .admission_pool(&self.scope, key))
    }
    async fn admit(&self, request: AdmitRequest) -> Result<Admission, StoreError> {
        self.transaction(|db| {
            if db.tombstones.contains_key(&request.execution_id) {
                return Err(StoreError::NotFound);
            }
            db.catalog.admit(&self.scope, request, self.clock.get())
        })
    }
    async fn admission(&self, id: &ExecutionId) -> Result<Option<Admission>, StoreError> {
        Ok(self.database.borrow().catalog.admission(&self.scope, id))
    }
    async fn create_runbook(
        &self,
        record: crate::catalog::RunbookRecord,
        source: String,
    ) -> Result<runbook_model::DraftView, StoreError> {
        self.transaction(|db| db.catalog.create_runbook(&self.scope, record, source))
    }
    async fn read_runbook(
        &self,
        id: &runbook_model::RunbookId,
    ) -> Result<Option<crate::catalog::RunbookRecord>, StoreError> {
        Ok(self.database.borrow().catalog.read_runbook(&self.scope, id))
    }
    async fn get_draft(
        &self,
        id: &runbook_model::RunbookId,
    ) -> Result<Option<runbook_model::DraftView>, StoreError> {
        Ok(self.database.borrow().catalog.get_draft(&self.scope, id))
    }
    async fn save_draft(
        &self,
        id: &runbook_model::RunbookId,
        expected_revision: u64,
        source: String,
    ) -> Result<CommitResult, StoreError> {
        self.transaction(|db| {
            db.catalog
                .save_draft(&self.scope, id, expected_revision, source)
        })
    }
    async fn publish_revision(
        &self,
        id: &runbook_model::RunbookId,
        expected_revision: u64,
        prepared: crate::publish::PreparedPublication,
    ) -> Result<runbook_model::PublishedVersionView, StoreError> {
        let now = self.clock.get();
        let fresh = prepared.version_id.clone();
        self.transaction(|db| {
            let view = db
                .catalog
                .publish_revision(&self.scope, id, expected_revision, prepared)?;
            // A semantic duplicate returns the existing version: nothing new
            // was published, so no event.
            if view.runbook_version_id == fresh {
                let slug = db
                    .catalog
                    .read_runbook(&self.scope, id)
                    .ok_or(StoreError::NotFound)?
                    .slug;
                let event = crate::webhooks::published_event(id, &slug, &view, now);
                db.project_outbox
                    .insert((self.scope.clone(), event.event_id.clone()), event);
            }
            Ok(view)
        })
    }
    async fn publish_git(
        &self,
        id: &runbook_model::RunbookId,
        prepared: crate::publish::PreparedPublication,
        branch: Option<String>,
        commit_sha: Option<String>,
    ) -> Result<runbook_model::PublishedVersionView, StoreError> {
        let now = self.clock.get();
        let fresh = prepared.version_id.clone();
        self.transaction(|db| {
            let view = db
                .catalog
                .publish_git(&self.scope, id, prepared, branch, commit_sha)?;
            if view.runbook_version_id == fresh {
                let slug = db
                    .catalog
                    .read_runbook(&self.scope, id)
                    .ok_or(StoreError::NotFound)?
                    .slug;
                let event = crate::webhooks::published_event(id, &slug, &view, now);
                db.project_outbox
                    .insert((self.scope.clone(), event.event_id.clone()), event);
            }
            Ok(view)
        })
    }
    async fn archive_git(&self, id: &runbook_model::RunbookId) -> Result<(), StoreError> {
        self.transaction(|db| db.catalog.archive_git(&self.scope, id))
    }
    async fn detach_git(&self, id: &runbook_model::RunbookId) -> Result<(), StoreError> {
        self.transaction(|db| db.catalog.detach_git(&self.scope, id))
    }
    async fn create_preview(
        &self,
        id: &runbook_model::RunbookId,
        prepared: crate::publish::PreparedPublication,
        branch: Option<String>,
        commit_sha: Option<String>,
    ) -> Result<runbook_model::VersionView, StoreError> {
        self.transaction(|db| {
            db.catalog
                .create_preview(&self.scope, id, prepared, branch, commit_sha)
        })
    }
    async fn resolve_version(
        &self,
        id: &runbook_model::RunbookId,
        selector: Option<runbook_model::VersionSelector>,
    ) -> Result<runbook_model::VersionView, StoreError> {
        self.database
            .borrow()
            .catalog
            .resolve_version(&self.scope, id, selector)
    }
    async fn archive_function_library(
        &self,
        pins: &[runbook_model::function::FunctionVersionPin],
    ) -> Result<Option<crate::portable::PortableFunctionLibrary>, StoreError> {
        self.database
            .borrow()
            .catalog
            .functions
            .get(&self.scope)
            .ok_or(StoreError::NotFound)?
            .archived_library(pins)
            .map(Some)
    }

    async fn version_record(
        &self,
        runbook_id: &runbook_model::RunbookId,
        version_id: &runbook_model::VersionId,
    ) -> Result<Option<crate::catalog::VersionRecord>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .version_record(&self.scope, runbook_id, version_id))
    }
    async fn list_versions(
        &self,
        id: &runbook_model::RunbookId,
    ) -> Result<Vec<runbook_model::PublishedVersionView>, StoreError> {
        self.database
            .borrow()
            .catalog
            .list_versions(&self.scope, id)
    }
    async fn list_previews(
        &self,
        id: &runbook_model::RunbookId,
    ) -> Result<Vec<runbook_model::VersionView>, StoreError> {
        self.database
            .borrow()
            .catalog
            .list_previews(&self.scope, id)
    }
    async fn record_skill_version(
        &self,
        version: crate::catalog::SkillVersion,
    ) -> Result<crate::catalog::SkillVersion, StoreError> {
        self.transaction(|db| Ok(db.catalog.record_skill_version(&self.scope, version)))
    }
    async fn skill_version(
        &self,
        hash: &[u8; 32],
    ) -> Result<Option<crate::catalog::SkillVersion>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .skill_version(&self.scope, hash))
    }
    async fn latest_skills(&self) -> Result<Vec<crate::catalog::SkillVersion>, StoreError> {
        Ok(self.database.borrow().catalog.latest_skills(&self.scope))
    }
    async fn execution_project(
        &self,
        org_id: &runbook_model::OrganizationId,
        id: &ExecutionId,
    ) -> Result<Option<runbook_model::ProjectId>, StoreError> {
        Ok(self
            .database
            .borrow()
            .owners
            .get(id)
            .filter(|scope| &scope.org_id == org_id)
            .map(|scope| scope.project_id.clone()))
    }
    async fn tombstone_project(
        &self,
        org_id: &runbook_model::OrganizationId,
        id: &ExecutionId,
    ) -> Result<Option<runbook_model::ProjectId>, StoreError> {
        Ok(self
            .database
            .borrow()
            .tombstones
            .get(id)
            .filter(|t| &t.scope.org_id == org_id)
            .map(|t| t.scope.project_id.clone()))
    }
    async fn search_runs(
        &self,
        filters: crate::search::RunFilters,
        cursor: Option<String>,
        limit: usize,
    ) -> Result<crate::search::RunPage, StoreError> {
        self.database
            .borrow()
            .catalog
            .search_runs(&self.scope, filters, cursor, limit)
    }
    async fn versions_pinning_skill(
        &self,
        hash: &[u8; 32],
    ) -> Result<Vec<(runbook_model::RunbookId, crate::catalog::VersionRecord)>, StoreError> {
        Ok(self
            .database
            .borrow()
            .catalog
            .versions_pinning_skill(&self.scope, hash))
    }
}
/// Immutable read snapshot with store-supplied time; commit still CASes live state.
pub struct MemorySession {
    store: MemoryExecutionStore,
    snapshot: StoredExecution,
    at_ms: i64,
    consumed: Cell<bool>,
}
impl ExecutionSession for MemorySession {
    fn transaction_time_ms(&self) -> i64 {
        self.at_ms
    }
    async fn actor_replay(&self, prefix: &str) -> Result<Option<IdempotencyRecord>, StoreError> {
        if self.consumed.get() {
            return Err(StoreError::InvalidBatch("store.session_closed"));
        }
        let db = self.store.database.borrow();
        let id = &self.snapshot.projection.execution_id;
        if db.owners.get(id) != Some(&self.store.scope) {
            return Err(StoreError::NotFound);
        }
        Ok(actor_replay::lookup(&db, id, prefix, self.at_ms))
    }
}
impl SessionStore for MemoryExecutionStore {
    type Session = MemorySession;
    fn run_budget(&self) -> u64 {
        self.run_budget
    }
    async fn begin(&self, id: &ExecutionId) -> Result<Self::Session, StoreError> {
        Ok(MemorySession {
            store: self.clone(),
            snapshot: self.load(id).await?,
            at_ms: self.clock.get(),
            consumed: Cell::new(false),
        })
    }
}
impl ExecutionStore for MemorySession {
    async fn load(&self, id: &ExecutionId) -> Result<StoredExecution, StoreError> {
        if id != &self.snapshot.projection.execution_id {
            return Err(StoreError::NotFound);
        }
        if self.consumed.get() {
            return Err(StoreError::InvalidBatch("store.session_closed"));
        }
        Ok(self.snapshot.clone())
    }
    async fn commit(&self, batch: ExecutionCommit) -> Result<CommitResult, StoreError> {
        if self.consumed.replace(true) {
            return Err(StoreError::InvalidBatch("store.session_closed"));
        }
        if batch.execution_id != self.snapshot.projection.execution_id {
            return Err(StoreError::NotFound);
        }
        if batch.expected_sequence != self.snapshot.revision {
            return Ok(CommitResult::Conflict);
        }
        batch.check_transaction_time(self.at_ms, self.snapshot.projection.completed_at_ms)?;
        let at_ms = self.at_ms;
        self.store
            .transaction(|db| self.store.commit_in(db, batch, at_ms))
    }
}

impl crate::start::StartStore for MemoryExecutionStore {
    async fn commit_start(
        &self,
        commit: crate::start::StartCommit,
    ) -> Result<crate::start::StartOutcome, StoreError> {
        let now = self.clock.get();
        self.transaction(|db| {
            if let Some(replay) = &commit.replay {
                let key = (self.scope.clone(), replay.key.clone());
                if db
                    .start_replays
                    .get(&key)
                    .is_some_and(|(_, created)| now - *created >= crate::start::REPLAY_RETENTION_MS)
                {
                    db.start_replays.remove(&key);
                }
                if let Some((saved, _)) = db.start_replays.get(&key) {
                    if saved.principal != replay.principal
                        || saved.request_hash != replay.request_hash
                    {
                        return Err(StoreError::InvalidBatch("request.idempotency_key_reused"));
                    }
                    return Ok(saved.outcome.clone());
                }
            }
            if db
                .catalog
                .read_runbook(&self.scope, &commit.record.runbook_id)
                .ok_or(StoreError::NotFound)?
                .archived
            {
                return Err(StoreError::InvalidBatch("runbook.archived"));
            }
            let id = &commit.projection.execution_id;
            if db.tombstones.contains_key(id) {
                return Err(StoreError::NotFound);
            }
            if db.owners.get(id).is_some_and(|scope| scope != &self.scope) {
                return Err(StoreError::NotFound);
            }
            if db.runs.contains_key(id) {
                return Err(StoreError::InvalidBatch("store.execution_exists"));
            }
            // CF6: count the start in its month, refusing it past the limit
            // (the transaction rolls the count back if anything later fails).
            quota::reserve(db, &self.quota, &self.scope, id, now)?;
            db.catalog.claim_execution(&self.scope, id)?;
            db.owners.insert(id.clone(), self.scope.clone());
            db.runs.insert(
                id.clone(),
                StoredExecution {
                    revision: 0,
                    projection: commit.projection.clone(),
                    events: vec![],
                    timers: Default::default(),
                    timer_history: Default::default(),
                    outbox: Default::default(),
                    idempotency: Default::default(),
                    claims: Default::default(),
                    derived_outbox: Default::default(),
                },
            );
            db.starts.insert(id.clone(), commit.record.clone());
            let admission = match &commit.admission {
                Some(request) => {
                    // LANG3: the core resolves the conflict policy against
                    // the pool. A preempting start releases the evicted
                    // waiters, applies the prepared cancellations (a holder
                    // keeps its slot until it closes) and is admitted first
                    // in line, all in this transaction.
                    let view = db.catalog.admission_pool(&self.scope, &request.key);
                    let resolution = crate::concurrency::resolve(
                        commit.on_conflict.as_ref(),
                        request.limit,
                        &view,
                    )?;
                    let first =
                        matches!(resolution, crate::concurrency::Resolution::Preempt { .. });
                    if let crate::concurrency::Resolution::Preempt { waiters } = &resolution {
                        for waiter in waiters {
                            db.catalog.release_admission(&self.scope, waiter, now);
                            // An evicted waiter was cancelled while queued.
                            quota::refund(db, waiter);
                        }
                        if let Some(crate::concurrency::OnConflict::CancelPrevious {
                            commits,
                            ..
                        }) = &commit.on_conflict
                        {
                            for batch in commits {
                                if self.commit_in(db, batch.clone(), now)? == CommitResult::Conflict
                                {
                                    return Err(StoreError::InvalidBatch(
                                        crate::concurrency::STALE_CODE,
                                    ));
                                }
                            }
                        }
                    }
                    Some(
                        db.catalog
                            .admit_pooled_at(&self.scope, request.clone(), now, first)?,
                    )
                }
                None => None,
            };
            if let Some(intent) =
                crate::start::queued_outbox(id, &commit.record, admission.as_ref(), now)
                && let Some(run) = db.runs.get_mut(id)
            {
                run.outbox.insert(intent.event_id.clone(), intent);
            }
            let mut derived = commit.derived.clone();
            derived.summary.created_at_ms = now;
            db.catalog.apply_derived(&self.scope, derived, now)?;
            let outcome = crate::start::StartOutcome {
                execution_id: id.clone(),
                runbook_version_id: commit.record.version_id.clone(),
                runbook_version: commit.record.version,
                admission,
            };
            if let Some(mut replay) = commit.replay.clone() {
                replay.outcome = outcome.clone();
                db.start_replays
                    .insert((self.scope.clone(), replay.key.clone()), (replay, now));
            }
            Ok(outcome)
        })
    }
    async fn start_record(
        &self,
        id: &ExecutionId,
    ) -> Result<Option<crate::start::StartRecord>, StoreError> {
        let db = self.database.borrow();
        if db.owners.get(id) != Some(&self.scope) {
            return Ok(None);
        }
        Ok(db.starts.get(id).cloned())
    }
    async fn find_replay(
        &self,
        idempotency_key: &str,
    ) -> Result<Option<crate::start::StartReplay>, StoreError> {
        let now = self.clock.get();
        self.transaction(|db| {
            let key = (self.scope.clone(), idempotency_key.to_owned());
            match db.start_replays.get(&key) {
                Some((_, created)) if now - *created >= crate::start::REPLAY_RETENTION_MS => {
                    db.start_replays.remove(&key);
                    Ok(None)
                }
                other => Ok(other.map(|(replay, _)| replay.clone())),
            }
        })
    }
    async fn cancel_queued(
        &self,
        id: &ExecutionId,
        replay: Option<&crate::actor::Replay>,
    ) -> Result<bool, StoreError> {
        self.transaction(|db| {
            if db.owners.get(id) != Some(&self.scope) {
                return Err(StoreError::NotFound);
            }
            let now = self.clock.get();
            if let Some(replay) = replay
                && let Some(value) = replay.lookup(
                    "cancel_queued",
                    actor_replay::lookup(db, id, &replay.prefix("cancel_queued")?, now).iter(),
                    now,
                )?
            {
                return Ok(value);
            }
            let value = db.catalog.cancel_queued(&self.scope, id);
            if value {
                // CF6: a run cancelled while queued never counts.
                quota::refund(db, id);
            }
            if let Some(replay) = replay {
                let row = replay.record("cancel_queued", id, now, value)?;
                actor_replay::write(db, row, now)?;
                self.checkpoint(WriteStage::Idempotency)?;
            }
            Ok(value)
        })
    }
}

impl crate::execution_credentials::ExecutionCredentialStore for MemoryExecutionStore {
    async fn credential_family(
        &self,
        family_id: &str,
    ) -> Result<Option<crate::execution_credentials::CredentialFamily>, StoreError> {
        Ok(self
            .database
            .borrow()
            .credential_families
            .get(family_id)
            .filter(|(scope, _)| scope == &self.scope)
            .map(|(_, family)| family.clone()))
    }
    async fn credential_by_hash(
        &self,
        hash: &crate::credentials::SecretHash,
    ) -> Result<Option<crate::execution_credentials::ExecutionCredentialRecord>, StoreError> {
        Ok(self
            .database
            .borrow()
            .exec_credentials
            .values()
            .find(|record| {
                &record.hash == hash
                    && record.org_id == self.scope.org_id
                    && record.project_id == self.scope.project_id
            })
            .cloned())
    }
    async fn credential_by_id(
        &self,
        token_id: &runbook_model::TokenId,
    ) -> Result<Option<crate::execution_credentials::ExecutionCredentialRecord>, StoreError> {
        Ok(self
            .database
            .borrow()
            .exec_credentials
            .get(token_id)
            .filter(|record| {
                record.org_id == self.scope.org_id && record.project_id == self.scope.project_id
            })
            .cloned())
    }
    async fn family_by_idempotency_key(
        &self,
        execution_id: &ExecutionId,
        key: &str,
    ) -> Result<Option<crate::execution_credentials::CredentialFamily>, StoreError> {
        Ok(self
            .database
            .borrow()
            .credential_families
            .values()
            .find(|(scope, family)| {
                scope == &self.scope
                    && &family.execution_id == execution_id
                    && family.idempotency_key == key
            })
            .map(|(_, family)| family.clone()))
    }
}

mod step_lookup;

impl crate::webhooks::ProjectOutbox for MemoryExecutionStore {
    async fn pending_project_events(
        &self,
        limit: usize,
    ) -> Result<Vec<crate::webhooks::ProjectEvent>, StoreError> {
        let db = self.database.borrow();
        let mut events: Vec<_> = db
            .project_outbox
            .iter()
            .filter(|((scope, _), _)| *scope == self.scope)
            .map(|(_, event)| event.clone())
            .collect();
        events.sort_by(|a, b| (a.at_ms, &a.event_id).cmp(&(b.at_ms, &b.event_id)));
        events.truncate(limit);
        Ok(events)
    }
    async fn ack_project_event(&self, event_id: &str) -> Result<(), StoreError> {
        self.transaction(|db| {
            db.project_outbox
                .remove(&(self.scope.clone(), event_id.to_owned()));
            Ok(())
        })
    }
}

/// CF6 quotas on the memory adapter.
mod quota {
    use super::{Database, MemoryExecutionStore};
    use crate::{
        StoreError,
        catalog::TenantScope,
        quotas::{MONTHLY_CODE, OrgUsage, QuotaLimits, QuotaStore, has_room, month_of},
    };
    use runbook_model::{ExecutionId, ExecutionStatus, OrganizationId};

    pub(super) fn reserve(
        db: &mut Database,
        limits: &QuotaLimits,
        scope: &TenantScope,
        id: &ExecutionId,
        now: i64,
    ) -> Result<(), StoreError> {
        if db.quota_reservations.contains_key(id) {
            return Ok(());
        }
        let key = (scope.org_id.clone(), month_of(now));
        let used = db.usage.get(&key).copied().unwrap_or(0);
        if !has_room(limits, used) {
            return Err(StoreError::InvalidBatch(MONTHLY_CODE));
        }
        db.usage.insert(key.clone(), used + 1);
        db.quota_reservations.insert(id.clone(), key);
        Ok(())
    }

    pub(super) fn refund(db: &mut Database, id: &ExecutionId) {
        if let Some(key) = db.quota_reservations.remove(id)
            && let Some(used) = db.usage.get_mut(&key)
        {
            *used = used.saturating_sub(1);
        }
    }

    impl QuotaStore for MemoryExecutionStore {
        async fn org_usage(&self, org: &OrganizationId) -> Result<OrgUsage, StoreError> {
            if org != &self.scope.org_id {
                return Err(StoreError::NotFound);
            }
            let month = month_of(self.clock.get());
            let db = self.database.borrow();
            let running = db
                .runs
                .iter()
                .filter(|(id, run)| {
                    db.owners.get(*id).is_some_and(|s| &s.org_id == org)
                        && !matches!(
                            run.projection.status,
                            ExecutionStatus::Queued
                                | ExecutionStatus::Succeeded
                                | ExecutionStatus::Failed
                                | ExecutionStatus::Cancelled
                        )
                })
                .count();
            Ok(OrgUsage {
                executions_started: db
                    .usage
                    .get(&(org.clone(), month.clone()))
                    .copied()
                    .unwrap_or(0),
                month,
                running: running as u64,
                limits: self.quota,
            })
        }
    }
}

mod memory_git {
    use super::*;
    use crate::{
        authoring::{
            AuthoringCommand, AuthoringFactory, AuthoringStore, draft_response, skill_view,
            sync_response,
        },
        catalog::{RunbookOrigin, RunbookRecord, SkillVersion, VersionRecord},
        directory::{DirectoryError, DirectoryStore, memory::MemoryDirectory},
        directory_operations::{RequestReplay, StoredResponse},
        git_sync::{storage::*, *},
        publish_proposals::*,
    };
    use runbook_model::*;

    type ReplayKey = (String, String, String);

    #[derive(Clone, Default)]
    struct GitProject {
        batches: BTreeMap<GitBatchId, Batch>,
        items: BTreeMap<GitBatchId, Vec<Item>>,
        snapshots: BTreeMap<(GitBatchId, GitItemId), Vec<u8>>,
        dependencies: BTreeMap<GitBatchId, GitDependencies>,
        proposals: BTreeMap<GitProposalId, Proposal>,
        intents: IntentMap,
        replay: BTreeMap<ReplayKey, (String, Receipt)>,
        anchors: BTreeMap<RunbookId, (GitImportAnchor, String)>,
        detached: std::collections::BTreeSet<RunbookId>,
        authoring_replay: BTreeMap<ReplayKey, (String, StoredResponse)>,
        publish_policy: PublishPolicy,
        publish_proposals: BTreeMap<String, PublishProposal>,
    }

    #[derive(Clone, Default)]
    pub(super) struct GitData {
        projects: BTreeMap<TenantScope, GitProject>,
        policies: BTreeMap<OrganizationId, GitPublishPolicyView>,
        audit: Vec<(OrganizationId, Option<ProjectId>, GitMutationContext, Audit)>,
    }

    /// The memory authoring adapter shares the execution catalog and the
    /// directory used for authorization. No await separates mutation from
    /// the revision fence in these Rc-backed adapters.
    #[derive(Clone)]
    pub struct MemoryAuthoring {
        store: MemoryExecutionStore,
        directory: MemoryDirectory,
    }

    pub struct MemoryAuthoringCatalog {
        pub(super) store: MemoryExecutionStore,
        directory: MemoryDirectory,
    }

    impl MemoryAuthoring {
        pub fn new(store: MemoryExecutionStore, directory: MemoryDirectory) -> Self {
            Self { store, directory }
        }
    }

    async fn fence(
        directory: &MemoryDirectory,
        org: &OrganizationId,
        revision: u64,
    ) -> GitResult<crate::directory::DirectorySnapshot> {
        let snapshot = directory.snapshot(org).await.map_err(|error| match error {
            DirectoryError::NotFound => GitStoreError::NotFound,
            _ => GitStoreError::Unavailable,
        })?;
        if snapshot.revision != revision {
            return Err(GitStoreError::DirectoryChanged);
        }
        Ok(snapshot)
    }

    async fn fence_project(
        directory: &MemoryDirectory,
        scope: &TenantScope,
        revision: u64,
    ) -> GitResult<()> {
        let snapshot = fence(directory, &scope.org_id, revision).await?;
        if !snapshot.projects.contains_key(&scope.project_id) {
            return Err(GitStoreError::NotFound);
        }
        if snapshot.archived_projects.contains(&scope.project_id) {
            return Err(GitStoreError::Conflict("project.archived"));
        }
        Ok(())
    }

    impl AuthoringFactory for MemoryAuthoring {
        type Store = MemoryAuthoringCatalog;
        fn scoped(&self, scope: TenantScope) -> Self::Store {
            MemoryAuthoringCatalog {
                store: self.store.scoped(scope),
                directory: self.directory.clone(),
            }
        }
        async fn project_for_runbook(
            &self,
            org: &OrganizationId,
            id: &RunbookId,
        ) -> Result<Option<ProjectId>, StoreError> {
            let snapshot = self
                .directory
                .snapshot(org)
                .await
                .map_err(|_| StoreError::NotFound)?;
            let db = self.store.database.borrow();
            Ok(snapshot
                .projects
                .keys()
                .find(|project| {
                    db.catalog
                        .read_runbook(
                            &TenantScope {
                                org_id: org.clone(),
                                project_id: (*project).clone(),
                            },
                            id,
                        )
                        .is_some()
                })
                .cloned())
        }
    }

    fn key(replay: &RequestReplay) -> ReplayKey {
        (
            replay.principal.clone(),
            replay.operation.clone(),
            replay.key.clone(),
        )
    }

    fn publish_review(
        db: &mut Database,
        scope: &TenantScope,
        git: &mut GitProject,
        now: i64,
        command: PublishCommand,
    ) -> Result<StoredResponse, StoreError> {
        match command {
            PublishCommand::SetPolicy {
                expected,
                mode,
                independent_review,
                user,
                ..
            } => {
                if expected != git.publish_policy.revision {
                    return Err(StoreError::InvalidBatch("publish.policy_changed"));
                }
                git.publish_policy = PublishPolicy {
                    agent_publish: mode,
                    revision: expected + 1,
                    changed_by: Some(user),
                    changed_at_ms: Some(now),
                    independent_review,
                };
                Ok(response(
                    200,
                    &git.publish_policy,
                    Some(git.publish_policy.etag()),
                ))
            }
            PublishCommand::Confirm {
                intent,
                prepared,
                review,
                proposal,
            } => {
                if intent.publish_policy_revision != git.publish_policy.revision {
                    return Err(StoreError::InvalidBatch("function.review_stale"));
                }
                let Some((id, url)) = proposal else {
                    let mut prepared = prepared;
                    prepared.publication = Some((intent.publisher(), now));
                    let version = publish_review_version(db, scope, now, &intent, *prepared)?;
                    supersede(git, &intent.runbook_id, now);
                    return Ok(response(201, version, None));
                };
                if let Some(pins) = crate::function_store::publication_functions(
                    &prepared.source,
                    &prepared.snapshot,
                )? {
                    let functions = db
                        .catalog
                        .functions
                        .get(scope)
                        .ok_or(StoreError::InvalidBatch("function.policy_changed"))?;
                    functions.check_publication(prepared.function_policy_revision, &pins)?;
                }
                let draft = db
                    .catalog
                    .get_draft(scope, &intent.runbook_id)
                    .ok_or(StoreError::NotFound)?;
                if draft.revision.get() != intent.draft_revision {
                    return Err(StoreError::InvalidBatch("catalog.draft_conflict"));
                }
                if memory_base(db, scope, &intent.runbook_id) != intent.base_version_id {
                    return Err(StoreError::InvalidBatch("function.review_stale"));
                }
                if let Some(row) = git.publish_proposals.values().find(|row| {
                    row.status.live(row.expires_at, now) == ProposalStatus::Open
                        && row.intent.credential == intent.credential
                        && row.intent.runbook_id == intent.runbook_id
                        && row.intent.draft_revision == intent.draft_revision
                        && row.intent.review_digest == intent.review_digest
                }) {
                    return Ok(row.accepted());
                }
                let counted: Vec<_> = db
                    .git
                    .projects
                    .iter()
                    .filter(|(other, _)| other.org_id == scope.org_id)
                    .flat_map(|(_, project)| project.publish_proposals.values())
                    .chain(git.publish_proposals.values())
                    .filter(|row| {
                        row.status.live(row.expires_at, now) == ProposalStatus::Open
                            && row.intent.credential == intent.credential
                            && row.intent.runbook_id != intent.runbook_id
                    })
                    .map(|row| row.expires_at)
                    .collect();
                if counted.len() as i64 >= MAX_OPEN_PER_CREDENTIAL {
                    let oldest = counted.into_iter().min().expect("counted proposals");
                    let seconds = oldest.saturating_sub(now).saturating_add(999) / 1000;
                    return Ok(response(
                        429,
                        serde_json::json!({"code":"publish.rate_limited","retry_after":seconds}),
                        None,
                    ));
                }
                supersede(git, &intent.runbook_id, now);
                let row = PublishProposal {
                    proposal_id: id.clone(),
                    status: ProposalStatus::Open,
                    intent: *intent,
                    created_at: now,
                    expires_at: now.saturating_add(PROPOSAL_TTL_MS),
                    review,
                    review_url: url,
                    slack_notification_failed: false,
                    decided_at: None,
                    approver: None,
                    result_version_id: None,
                };
                let answer = row.accepted();
                git.publish_proposals.insert(id, row);
                Ok(answer)
            }
            PublishCommand::Withdraw {
                id,
                credential,
                approver,
            } => {
                let row = git
                    .publish_proposals
                    .get_mut(&id)
                    .filter(|row| row.intent.credential == credential || approver.is_some())
                    .ok_or(StoreError::NotFound)?;
                match row.status.live(row.expires_at, now) {
                    ProposalStatus::Withdrawn => {}
                    ProposalStatus::Open => {
                        row.status = ProposalStatus::Withdrawn;
                        row.decided_at = Some(now);
                        row.approver = approver;
                    }
                    _ => {
                        return Ok(response(
                            409,
                            serde_json::json!({"code":"publish.proposal_closed"}),
                            None,
                        ));
                    }
                }
                Ok(response(
                    200,
                    serde_json::json!({"status":"withdrawn"}),
                    None,
                ))
            }
            PublishCommand::Decide {
                id,
                digest,
                user,
                decision,
                ..
            } => {
                let row = git
                    .publish_proposals
                    .get_mut(&id)
                    .ok_or(StoreError::NotFound)?;
                row.status = row.status.live(row.expires_at, now);
                if row.status != ProposalStatus::Open {
                    let code = if row.status == ProposalStatus::Stale
                        && !matches!(decision, ProposalDecision::Reject { .. })
                    {
                        "publish.proposal_stale"
                    } else {
                        "publish.proposal_closed"
                    };
                    return Ok(response(409, serde_json::json!({"code":code}), None));
                }
                if row.intent.review_digest != digest {
                    return Err(StoreError::InvalidBatch("publish.proposal_stale"));
                }
                row.approver = Some(user);
                row.decided_at = Some(now);
                let failure = match decision {
                    ProposalDecision::Reject { .. } => {
                        row.status = ProposalStatus::Rejected;
                        return Ok(response(
                            200,
                            serde_json::json!({"status":"rejected"}),
                            None,
                        ));
                    }
                    ProposalDecision::Stale { code } => code,
                    ProposalDecision::Approve(prepared)
                        if row.intent.publish_policy_revision == git.publish_policy.revision
                            && row.intent.snapshot_digest == prepared.snapshot_digest =>
                    {
                        let mut prepared = prepared;
                        prepared.publication =
                            row.approver.as_ref().map(|u| (format!("human:{u}"), now));
                        match publish_review_version(db, scope, now, &row.intent, *prepared) {
                            Ok(version) => {
                                row.status = ProposalStatus::Approved;
                                row.result_version_id = Some(version.runbook_version_id.clone());
                                let runbook = row.intent.runbook_id.clone();
                                supersede(git, &runbook, now);
                                return Ok(response(
                                    200,
                                    serde_json::json!({"status":"approved","version":version}),
                                    None,
                                ));
                            }
                            Err(StoreError::InvalidBatch(code)) => code.into(),
                            Err(error) => return Err(error),
                        }
                    }
                    ProposalDecision::Approve(_) => "publish.review_changed".into(),
                };
                row.status = ProposalStatus::Stale;
                Ok(response(
                    409,
                    serde_json::json!({"code":"publish.proposal_stale","reason_code":failure}),
                    None,
                ))
            }
        }
    }

    fn supersede(git: &mut GitProject, runbook: &RunbookId, now: i64) {
        for row in git.publish_proposals.values_mut() {
            if &row.intent.runbook_id == runbook
                && row.status.live(row.expires_at, now) == ProposalStatus::Open
            {
                row.status = ProposalStatus::Stale;
                row.decided_at = Some(now);
            }
        }
    }

    fn memory_base(db: &Database, scope: &TenantScope, id: &RunbookId) -> Option<VersionId> {
        db.catalog
            .resolve_version(scope, id, None)
            .ok()
            .map(|version| version.runbook_version_id)
    }

    fn publish_review_version(
        db: &mut Database,
        scope: &TenantScope,
        now: i64,
        intent: &PublishIntent,
        prepared: crate::publish::PreparedPublication,
    ) -> Result<PublishedVersionView, StoreError> {
        if memory_base(db, scope, &intent.runbook_id) != intent.base_version_id {
            return Err(StoreError::InvalidBatch("function.review_stale"));
        }
        let fresh = prepared.version_id.clone();
        let view = db.catalog.publish_revision(
            scope,
            &intent.runbook_id,
            intent.draft_revision,
            prepared,
        )?;
        if view.runbook_version_id == fresh {
            outbox(db, scope, &intent.runbook_id, &view, now)?;
        }
        Ok(view)
    }

    impl AuthoringStore for MemoryAuthoringCatalog {
        type Catalog = MemoryExecutionStore;

        fn functions(&self) -> Option<&impl crate::function_store::FunctionStore> {
            Some(&self.store)
        }
        fn catalog(&self) -> &Self::Catalog {
            &self.store
        }

        async fn catalog_runbooks(&self) -> Result<Vec<RunbookRecord>, StoreError> {
            Ok(self
                .store
                .database
                .borrow()
                .catalog
                .catalog_records(&self.store.scope)
                .cloned()
                .collect())
        }

        async fn archive_stamp(&self, id: &RunbookId) -> Result<Option<(String, i64)>, StoreError> {
            let s = &self.store;
            Ok(s.database
                .borrow()
                .git
                .audit
                .iter()
                .rev()
                .find(|(org, project, _, a)| {
                    org == &s.scope.org_id
                        && project.as_ref() == Some(&s.scope.project_id)
                        && a.runbook_id.as_ref() == Some(id)
                        && a.details
                            .as_ref()
                            .is_some_and(|d| d["event"] == "runbook.archived")
                })
                .map(|(_, _, ctx, _)| (format!("{}:{}", ctx.actor.kind, ctx.actor.id), ctx.now_ms)))
        }
        async fn version_data(
            &self,
            id: &RunbookId,
            selector: Option<VersionSelector>,
        ) -> Result<VersionRecord, StoreError> {
            let view = self.store.resolve_version(id, selector).await?;
            self.store
                .version_record(id, &view.runbook_version_id)
                .await?
                .ok_or(StoreError::NotFound)
        }

        async fn skill_versions(&self) -> Result<Vec<SkillVersion>, StoreError> {
            Ok(self
                .store
                .database
                .borrow()
                .catalog
                .portable_rows(&self.store.scope)
                .skills)
        }

        async fn publish_policy(&self) -> Result<PublishPolicy, StoreError> {
            Ok(self
                .store
                .database
                .borrow()
                .git
                .projects
                .get(&self.store.scope)
                .map(|git| git.publish_policy.clone())
                .unwrap_or_default())
        }

        async fn publish_proposals(
            &self,
            query: ProposalQuery,
        ) -> Result<Vec<PublishProposal>, StoreError> {
            let db = self.store.database.borrow();
            let mut proposals: Vec<_> = db
                .git
                .projects
                .get(&self.store.scope)
                .into_iter()
                .flat_map(|git| git.publish_proposals.values())
                .filter_map(|proposal| {
                    let status = proposal
                        .status
                        .live(proposal.expires_at, self.store.clock.get());
                    if query
                        .id
                        .as_ref()
                        .is_some_and(|id| id != &proposal.proposal_id)
                        || query
                            .owner
                            .as_ref()
                            .is_some_and(|owner| owner != &proposal.intent.credential.key())
                        || query.status.is_some_and(|filter| filter != status)
                        || query.before.as_ref().is_some_and(|(ms, id)| {
                            (proposal.created_at, &proposal.proposal_id) >= (*ms, id)
                        })
                    {
                        return None;
                    }
                    Some(PublishProposal {
                        status,
                        ..proposal.clone()
                    })
                })
                .collect();
            proposals.sort_by(|a, b| {
                (b.created_at, &b.proposal_id).cmp(&(a.created_at, &a.proposal_id))
            });
            proposals.truncate(query.limit as usize);
            Ok(proposals)
        }

        async fn commit_authoring(
            &self,
            revision: u64,
            replay: Option<RequestReplay>,
            command: AuthoringCommand,
        ) -> Result<StoredResponse, StoreError> {
            let scope = &self.store.scope;
            fence_project(&self.directory, scope, revision)
                .await
                .map_err(|error| match error {
                    GitStoreError::NotFound => StoreError::NotFound,
                    _ => StoreError::InvalidBatch("directory.concurrent_change"),
                })?;
            self.store.transaction(|db| {
                let mut git = db.git.projects.remove(scope).unwrap_or_default();
                if let Some(r) = &replay
                    && let Some((digest, response)) = git.authoring_replay.get(&key(r))
                {
                    if digest != &payload_digest(r) {
                        return Err(StoreError::InvalidBatch("request.idempotency_key_reused"));
                    }
                    // The cloned transaction must retain the existing Git state.
                    let response = response.clone();
                    db.git.projects.insert(scope.clone(), git);
                    return Ok(response);
                }
                let now = self.store.clock.get();
                let result = match command {
                    AuthoringCommand::PublishReview(command) => {
                        publish_review(db, scope, &mut git, now, *command)?
                    }
                    AuthoringCommand::Archive { actor,
                        runbook_id,
                        archived,
                    } => {
                        if db.catalog.set_archived(scope, &runbook_id, archived)? {
                            let (kind,id)=actor.split_once(':').unwrap_or(("principal",&actor));
                            let event=if archived {"runbook.archived"}else{"runbook.restored"};
                            db.git.audit.push((scope.org_id.clone(),Some(scope.project_id.clone()),GitMutationContext{directory_revision:revision, actor:GitActor{kind:kind.into(),id:id.into()},now_ms:now},Audit{details:Some(serde_json::json!({"event":event,"actor":{"kind":kind,"id":id},"runbook_id":runbook_id,"old":{"archived":!archived},"new":{"archived":archived}})),runbook_id:Some(runbook_id),..Audit::new("policy_changed")}));
                        }
                        StoredResponse {
                            status: 200,
                            body: serde_json::json!({"archived":archived}),
                            etag: None,
                        }
                    }
                    AuthoringCommand::Create {
                        record,
                        source,
                        diagnostics,
                    } => draft_response(
                        db.catalog.create_runbook(scope, record, source)?,
                        diagnostics,
                        201,
                    ),
                    AuthoringCommand::Save {
                        runbook_id,
                        revision,
                        source,
                        diagnostics,
                    } => {
                        let result =
                            db.catalog
                                .save_draft(scope, &runbook_id, revision, source.clone())?;
                        match result {
                            CommitResult::Conflict => {
                                return Err(StoreError::InvalidBatch("catalog.draft_conflict"));
                            }
                            CommitResult::Committed(next) => draft_response(
                                crate::publish::draft_view(runbook_id, source, next),
                                diagnostics,
                                200,
                            ),
                        }
                    }
                    AuthoringCommand::Publish {
                        runbook_id,
                        revision,
                        prepared,
                    } => {
                        let mut prepared=prepared;prepared.publication=replay.as_ref().map(|r|(r.principal.clone(),now));let fresh = prepared.version_id.clone();
                        let view =
                            db.catalog
                                .publish_revision(scope, &runbook_id, revision, *prepared)?;
                        supersede(&mut git, &runbook_id, now);
                        if view.runbook_version_id == fresh {
                            outbox(db, scope, &runbook_id, &view, now)?;
                            let detached = git.detached.contains(&runbook_id)
                                || historically_detached(db, scope, &runbook_id);
                            if detached {
                                let actor = replay
                                    .as_ref()
                                    .map_or_else(|| "local".into(), |r| r.principal.clone());
                                db.git.audit.push((
                                    scope.org_id.clone(),
                                    Some(scope.project_id.clone()),
                                    GitMutationContext {
                                        directory_revision: revision,
                                        actor: GitActor {
                                            kind: "principal".into(),
                                            id: actor,
                                        },
                                        now_ms: now,
                                    },
                                    Audit {
                                        runbook_id: Some(runbook_id),
                                        ..Audit::new("detached_published")
                                    },
                                ));
                            }
                        }
                        response(201, view, None)
                    }
                    AuthoringCommand::Skill { version, expected_head } => {
                        let name = version.name.clone();
                        if let Some(expected) = expected_head {
                            let current = db.catalog.latest_skills(scope).iter().find(|s| s.name == name)
                                .map(|s| crate::authoring::hex(&s.hash));
                            if expected != crate::authoring::skill_tag(current.as_deref()) {
                                return Err(StoreError::InvalidBatch("skill.head_changed"));
                            }
                        }
                        let version = db.catalog.record_skill_version(scope, version);
                        let latest = db
                            .catalog
                            .latest_skills(scope)
                            .iter()
                            .find(|s| s.name == name)
                            .is_some_and(|s| s.hash == version.hash);
                        response(201, skill_view(version, latest), None)
                    }
                    AuthoringCommand::Sync {
                        ops,
                        archive,
                        branch,
                        commit_sha,
                    } => {
                        let mut published = Vec::new();
                        for op in &ops {
                            if let Some(record) = &op.create {
                                db.catalog.create_runbook(
                                    scope,
                                    record.clone(),
                                    op.prepared.source.clone(),
                                )?;
                            }
                            let mut prepared=(*op.prepared).clone();prepared.publication=replay.as_ref().map(|r|(r.principal.clone(),now));let view = db.catalog.publish_git(
                                scope,
                                &op.runbook_id,
                                prepared,
                                branch.clone(),
                                commit_sha.clone(),
                            )?;
                            if view.runbook_version_id == op.prepared.version_id {
                                outbox(db, scope, &op.runbook_id, &view, now)?;
                            }
                            published.push(view);
                        }
                        for (_, id) in &archive {
                            db.catalog.archive_git(scope, id)?;
                        }
                        sync_response(&ops, &published, &archive, branch, commit_sha)
                    }
                };
                if let Some(r) = replay
                    && result.status != 429
                {
                    git.authoring_replay
                        .insert(key(&r), (payload_digest(&r), result.clone()));
                }
                db.git.projects.insert(scope.clone(), git);
                Ok(result)
            })
        }
    }

    fn historically_detached(db: &Database, scope: &TenantScope, id: &RunbookId) -> bool {
        db.catalog
            .list_versions(scope, id)
            .unwrap_or_default()
            .iter()
            .any(|view| {
                db.catalog
                    .version_record(scope, id, &view.runbook_version_id)
                    .is_some_and(|version| version.branch.is_some() || version.commit_sha.is_some())
            })
    }

    fn outbox(
        db: &mut Database,
        scope: &TenantScope,
        id: &RunbookId,
        view: &PublishedVersionView,
        now: i64,
    ) -> Result<(), StoreError> {
        let record = db
            .catalog
            .read_runbook(scope, id)
            .ok_or(StoreError::NotFound)?;
        let event = crate::webhooks::published_event(id, &record.slug, view, now);
        db.project_outbox
            .insert((scope.clone(), event.event_id.clone()), event);
        Ok(())
    }

    impl GitSyncFactory for MemoryAuthoring {}

    impl GitPolicyStore for MemoryAuthoring {
        async fn git_policy(&self, org: &OrganizationId) -> GitResult<GitPublishPolicyView> {
            Ok(self
                .store
                .database
                .borrow()
                .git
                .policies
                .get(org)
                .copied()
                .unwrap_or_default())
        }
        async fn set_git_policy(
            &self,
            org: &OrganizationId,
            context: GitMutationContext,
            expected: u64,
            mode: GitPublishMode,
        ) -> GitResult<GitPublishPolicyView> {
            fence(&self.directory, org, context.directory_revision).await?;
            let mut db = self.store.database.borrow_mut();
            let policy = db.git.policies.entry(org.clone()).or_default();
            if policy.revision != expected {
                return Err(GitStoreError::PreconditionFailed);
            }
            *policy = GitPublishPolicyView {
                mode,
                revision: expected.checked_add(1).ok_or(GitStoreError::Unavailable)?,
            };
            let result = *policy;
            db.git.audit.push((
                org.clone(),
                None,
                context,
                Audit {
                    disposition: Some(label(&mode)),
                    details: Some(serde_json::json!({"revision": result.revision})),
                    ..Audit::new("policy_changed")
                },
            ));
            Ok(result)
        }
    }

    impl GitProject {
        fn project(&self, db: &Database, scope: &TenantScope) -> GitResult<Project> {
            let mut catalog = Catalog::new();
            for record in db.catalog.catalog_records(scope) {
                let id = &record.runbook_id;
                let draft = db
                    .catalog
                    .get_draft(scope, id)
                    .ok_or(GitStoreError::Unavailable)?;
                let version = db
                    .catalog
                    .resolve_version(scope, id, None)
                    .ok()
                    .map(|v| v.runbook_version_id);
                let facts = GitCatalogFacts {
                    runbook_id: id.clone(),
                    version_id: version,
                    origin: record.origin,
                    archived: record.archived,
                    draft_revision: u64::from(draft.revision),
                    draft_digest: git_digest(draft.source.as_bytes()),
                    last_import: self.anchors.get(id).map(|(anchor, _)| anchor.clone()),
                };
                catalog.insert(
                    record.slug.clone(),
                    CatalogRow {
                        record: record.clone(),
                        facts,
                        detached: self.detached.contains(id)
                            || record.origin == RunbookOrigin::Ui
                                && historically_detached(db, scope, id),
                    },
                );
            }
            Ok(Project {
                batches: self.batches.clone(),
                proposals: self.proposals.clone(),
                intents: self.intents.clone(),
                catalog,
                policy: db
                    .git
                    .policies
                    .get(&scope.org_id)
                    .copied()
                    .unwrap_or_default(),
            })
        }

        fn items(&self, id: &GitBatchId) -> GitResult<&[Item]> {
            self.items
                .get(id)
                .map(Vec::as_slice)
                .ok_or(GitStoreError::NotFound)
        }

        fn result(&self, receipt: Receipt, project: &ProjectId) -> GitResult<GitCommitResult> {
            Ok(GitCommitResult::Committed(match receipt {
                Receipt::Push(id) => self
                    .batches
                    .get(&id)
                    .ok_or(GitStoreError::NotFound)?
                    .response(project, self.items(&id)?),
                Receipt::Response(response) => response,
            }))
        }

        fn dependency_heads_changed(
            db: &Database,
            scope: &TenantScope,
            candidates: &GitDependencies,
        ) -> bool {
            let function_state = db.catalog.functions.get(scope);
            if candidates.function_policy_revision.is_some_and(|revision| {
                function_state.is_none_or(|f| !f.policy.enabled || f.policy.revision != revision)
            }) {
                return true;
            }
            let skills = db.catalog.latest_skills(scope);
            candidates.functions.values().any(|candidate| {
                function_state
                    .and_then(|f| f.head(&candidate.entry.name))
                    .map(|v| &v.entry.version)
                    != candidate.expected_head.as_ref()
            }) || candidates.skills.values().any(|candidate| {
                skills
                    .iter()
                    .find(|skill| skill.name == candidate.version.name)
                    .map(|v| v.hash)
                    != candidate.expected_head
            })
        }

        fn promote(
            &mut self,
            db: &mut Database,
            scope: &TenantScope,
            batch: &Batch,
            context: &GitMutationContext,
        ) -> Result<(), StoreError> {
            let now = context.now_ms;
            let candidates = self.dependencies.get(&batch.batch_id);
            if let Some(candidates) = candidates {
                if Self::dependency_heads_changed(db, scope, candidates) {
                    return Err(StoreError::InvalidBatch("git_sync.dependency_head_changed"));
                }
                for candidate in candidates.functions.values() {
                    let mut candidate = candidate.clone();
                    candidate.origin = crate::function_store::FunctionOrigin::Git {
                        batch_id: batch.batch_id.clone(),
                        commit: batch.commit_sha.clone(),
                    };
                    db.catalog
                        .functions
                        .entry(scope.clone())
                        .or_default()
                        .install(candidate, now)?;
                }
                for candidate in candidates.skills.values() {
                    for bytes in candidate.files.values() {
                        let key = snapshot_key(crate::portable::sha256(bytes));
                        db.blobs.entry((scope.clone(), key)).or_insert_with(|| {
                            bytes
                                .chunks(crate::blob::BLOB_CHUNK_BYTES)
                                .map(<[u8]>::to_vec)
                                .collect()
                        });
                    }
                    db.catalog.promote_skill(scope, candidate.version.clone());
                }
            }
            let items = self
                .items
                .get_mut(&batch.batch_id)
                .ok_or(StoreError::NotFound)?;
            review_items_complete(batch, items)
                .map_err(|_| StoreError::Backend("git_sync.incomplete_plan"))?;
            for item in items {
                let id = &item.planned_runbook_id;
                if item.action == GitSyncAction::Archive {
                    db.catalog.archive_git(scope, id)?;
                    continue;
                }
                let source = item.source_ref.clone().ok_or(StoreError::NotFound)?;
                let mut p = item
                    .prepared(source.clone())
                    .map_err(|_| StoreError::Backend("git_sync.invalid_item"))?;
                let bytes = self
                    .snapshots
                    .get(&(batch.batch_id.clone(), item.item_id.clone()))
                    .ok_or(StoreError::NotFound)?;
                if crate::portable::sha256(bytes) != p.snapshot_digest
                    || bytes.len() as u64 != p.snapshot_size
                {
                    return Err(StoreError::Backend("git_sync.invalid_snapshot"));
                }
                p.publication = Some((format!("{}:{}", context.actor.kind, context.actor.id), now));
                p.snapshot = bytes.clone();
                p.function_policy_revision = candidates.and_then(|c| c.function_policy_revision);
                if item.action == GitSyncAction::Create {
                    db.catalog.create_runbook(
                        scope,
                        RunbookRecord {
                            runbook_id: id.clone(),
                            slug: item.slug.clone(),
                            origin: RunbookOrigin::Git,
                            archived: false,
                        },
                        source.clone(),
                    )?;
                }
                let refresh = item
                    .expected_catalog
                    .as_ref()
                    .is_none_or(|f| refresh_draft(&f.draft_digest, item));
                let fresh = p.version_id.clone();
                let digest = p.snapshot_digest;
                let view = db.catalog.publish_git_guarded(
                    scope,
                    id,
                    p,
                    (batch.branch.clone(), batch.commit_sha.clone()),
                    refresh,
                )?;
                if view.runbook_version_id == fresh {
                    db.blobs
                        .entry((scope.clone(), snapshot_key(digest)))
                        .or_insert_with(|| vec![bytes.clone()]);

                    outbox(db, scope, id, &view, now)?;
                }
                let anchor = item
                    .anchor(batch)
                    .map_err(|_| StoreError::Backend("git_sync.invalid_anchor"))?;
                self.anchors.insert(id.clone(), (anchor, source));
                self.detached.remove(id);
                item.published_version_id = Some(view.runbook_version_id);
                item.published_version_number = Some(view.runbook_version.get());
            }
            Ok(())
        }
    }

    impl MemoryAuthoringCatalog {
        fn git_read<T>(
            &self,
            read: impl FnOnce(&Database, &GitProject, &TenantScope) -> GitResult<T>,
        ) -> GitResult<T> {
            let scope = &self.store.scope;
            let db = self.store.database.borrow();
            let empty = GitProject::default();
            read(&db, db.git.projects.get(scope).unwrap_or(&empty), scope)
        }
    }

    impl GitSyncStore for MemoryAuthoringCatalog {
        async fn git_catalog_facts(&self, id: &RunbookId) -> GitResult<GitCatalogFacts> {
            self.git_read(|db, g, scope| Ok(g.project(db, scope)?.row(id)?.facts.clone()))
        }
        async fn git_import_source(&self, anchor: &GitImportAnchor) -> GitResult<String> {
            self.git_read(|_, g, _| {
                g.anchors
                    .values()
                    .find(|(a, _)| a.source_digest == anchor.source_digest)
                    .map(|(_, s)| s.clone())
                    .ok_or(GitStoreError::NotFound)
            })
        }
        async fn git_status(&self, query: &GitStatusQuery) -> GitResult<GitStatusView> {
            self.git_read(|db, g, scope| g.project(db, scope)?.status(query, scope))
        }
        async fn git_reviews(&self, page: &GitPage) -> GitResult<DirectoryPage<GitReviewSummary>> {
            self.git_read(|db, g, scope| g.project(db, scope)?.reviews(scope, page))
        }
        async fn git_review(&self, id: &GitBatchId) -> GitResult<GitReviewView> {
            self.git_read(|db, g, scope| {
                let batch = g.batches.get(id).ok_or(GitStoreError::NotFound)?;
                let mut view = batch.view(&scope.project_id, g.items(id)?);
                view.review = g.project(db, scope)?.summary(batch, &scope.project_id);
                Ok(view)
            })
        }
        async fn git_review_item(
            &self,
            id: &GitBatchId,
            slug: &str,
        ) -> GitResult<GitReviewItemView> {
            self.git_read(|_, g, _| {
                let batch = g.batches.get(id).ok_or(GitStoreError::NotFound)?;
                let item = g
                    .items(id)?
                    .iter()
                    .find(|item| item.slug == slug)
                    .ok_or(GitStoreError::NotFound)?;
                if batch.baseline_ref.is_none() {
                    return Err(GitStoreError::BodiesExpired);
                }
                Ok(item.detail(
                    batch.state,
                    item.baseline_source_ref.clone(),
                    item.source_ref.clone(),
                ))
            })
        }
        async fn git_proposal(
            &self,
            runbook: &RunbookId,
            id: &GitProposalId,
        ) -> GitResult<GitProposalWork> {
            self.git_read(|db, g, scope| {
                let record = db
                    .catalog
                    .read_runbook(scope, runbook)
                    .ok_or(GitStoreError::NotFound)?;
                let p = g
                    .proposals
                    .get(id)
                    .filter(|p| &p.runbook_id == runbook)
                    .ok_or(GitStoreError::NotFound)?;
                let proposal = p.view(&record.slug);
                let body = ProposalBody::decode(
                    p.source_ref.clone().ok_or(GitStoreError::BodiesExpired)?,
                    &proposal.source_digest,
                )?;
                Ok(GitProposalWork {
                    proposal,
                    source: body.source,
                    dependencies: body.dependencies,
                })
            })
        }
        async fn git_proposals(
            &self,
            target: &GitTarget,
            page: &GitPage,
        ) -> GitResult<DirectoryPage<GitProposalWork>> {
            self.git_read(|db, g, scope| {
                let page = g.project(db, scope)?.proposals(scope, target, page)?;
                let items = page
                    .items
                    .into_iter()
                    .map(|proposal| {
                        let source = g
                            .proposals
                            .get(&proposal.proposal_id)
                            .and_then(|p| p.source_ref.clone())
                            .ok_or(GitStoreError::BodiesExpired)?;
                        let body = ProposalBody::decode(source, &proposal.source_digest)?;
                        Ok(GitProposalWork {
                            proposal,
                            source: body.source,
                            dependencies: body.dependencies,
                        })
                    })
                    .collect::<GitResult<_>>()?;
                Ok(DirectoryPage {
                    items,
                    next_cursor: page.next_cursor,
                })
            })
        }
        async fn commit_git(
            &self,
            context: GitMutationContext,
            replay: RequestReplay,
            command: GitProjectCommand,
        ) -> GitResult<GitCommitResult> {
            self.commit_git_in(context, replay, command, None).await
        }
        async fn commit_git_dependencies(
            &self,
            context: GitMutationContext,
            mut replay: RequestReplay,
            mut command: GitProjectCommand,
            dependencies: GitDependencies,
        ) -> GitResult<GitCommitResult> {
            dependencies.bind(&mut command, &mut replay)?;
            self.commit_git_in(context, replay, command, Some(dependencies))
                .await
        }
        async fn git_review_dependencies(
            &self,
            id: &GitBatchId,
        ) -> GitResult<Option<GitDependencies>> {
            self.git_read(|_, g, _| Ok(g.dependencies.get(id).cloned()))
        }
    }

    impl MemoryAuthoringCatalog {
        async fn commit_git_in(
            &self,
            context: GitMutationContext,
            replay: RequestReplay,
            command: GitProjectCommand,
            candidates: Option<GitDependencies>,
        ) -> GitResult<GitCommitResult> {
            let scope = &self.store.scope;
            let variables = if command.may_check_review_dependencies() {
                use crate::directory_operations::DirectoryOperations;
                Some(
                    self.directory
                        .project_variables(&scope.org_id, &scope.project_id)
                        .await
                        .map_err(|_| GitStoreError::Unavailable)?
                        .variables,
                )
            } else {
                None
            };
            fence_project(&self.directory, scope, context.directory_revision).await?;
            let fail = Cell::new(GitStoreError::Unavailable);
            let rollback = |error| {
                fail.set(error);
                StoreError::Backend("git_sync.rollback")
            };
            self.store
                .transaction(|db| {
                    let mut git = db.git.projects.remove(scope).unwrap_or_default();
                    let prior = git
                        .replay
                        .get(&key(&replay))
                        .map(|(digest, receipt)| {
                            if digest != &payload_digest(&replay) {
                                return Err(GitStoreError::IdempotencyKeyReused);
                            }
                            Ok(receipt.clone())
                        })
                        .transpose()
                        .map_err(rollback)?;
                    let dependencies_changed = |batch: &Batch| {
                        let mut skills = db.catalog.latest_skills(scope);
                        if let Some(candidates) = git.dependencies.get(&batch.batch_id) {
                            if GitProject::dependency_heads_changed(db, scope, candidates) {
                                return Ok(true);
                            }
                            for candidate in candidates.skills.values() {
                                skills.retain(|skill| skill.name != candidate.version.name);
                                skills.push(candidate.version.clone());
                            }
                        }
                        let dependencies =
                            ReviewDependencies::new(variables.clone().unwrap_or_default(), skills)?;
                        for item in git.items[&batch.batch_id]
                            .iter()
                            .filter(|item| item.action != GitSyncAction::Archive)
                        {
                            let snapshot = git
                                .snapshots
                                .get(&(batch.batch_id.clone(), item.item_id.clone()))
                                .ok_or(GitStoreError::Unavailable)?;
                            if !dependencies.matches(snapshot)? {
                                return Ok(true);
                            }
                        }
                        Ok(false)
                    };
                    let mut m = match (&prior, command) {
                        (
                            Some(Receipt::Push(batch)),
                            GitProjectCommand::Submit { submission, .. },
                        ) if !submission.merge_observations.is_empty() => git
                            .project(db, scope)
                            .map_err(rollback)?
                            .observe_replay(&submission, batch, context.now_ms),
                        (Some(receipt), _) => {
                            let result = git.result(receipt.clone(), &scope.project_id);
                            db.git.projects.insert(scope.clone(), git);
                            return Ok(result);
                        }
                        (None, command) => {
                            let project = git.project(db, scope).map_err(rollback)?;
                            let dependencies_changed = project
                                .pending_dependency_check(&command)
                                .map(dependencies_changed)
                                .transpose()
                                .map_err(rollback)?
                                .unwrap_or(false);
                            project
                                .plan(&context, command, &scope.project_id, dependencies_changed)
                                .map_err(rollback)?
                        }
                    };
                    if let Effect::Promote(batch) = &m.effect
                        && git
                            .dependencies
                            .get(&batch.batch_id)
                            .is_some_and(|candidate| !candidate.blockers.is_empty())
                    {
                        return Err(rollback(GitStoreError::Conflict(
                            "function.git_review_requires_pins",
                        )));
                    }
                    if let Effect::Promote(batch) = &m.effect
                        && dependencies_changed(batch).map_err(rollback)?
                    {
                        m = Mutation::stale_decision(
                            &git.batches[&batch.batch_id],
                            GitSupersedeCause::CatalogChanged,
                            context.now_ms,
                        );
                    }
                    for b in m.batches {
                        git.batches.insert(b.batch_id.clone(), b);
                    }
                    match m.effect {
                        Effect::None => {}
                        Effect::Stage(batch, plan) => {
                            if let Some(candidates) = candidates {
                                candidates.validate_plan(&plan).map_err(rollback)?;
                                if GitProject::dependency_heads_changed(db, scope, &candidates) {
                                    return Err(rollback(GitStoreError::Conflict(
                                        "git_sync.dependency_head_changed",
                                    )));
                                }
                                git.dependencies.insert(batch.batch_id.clone(), candidates);
                            } else if batch
                                .manifest_ref
                                .as_ref()
                                .is_some_and(|m| m.dependency_digest.is_some())
                                || plan
                                    .items
                                    .iter()
                                    .filter_map(|i| i.publication.as_ref())
                                    .any(|p| {
                                        runbook_spec::parse(&p.source)
                                            .is_ok_and(|s| s.function_feature_path().is_some())
                                    })
                            {
                                return Err(rollback(GitStoreError::Invalid(
                                    "git_sync.dependencies_required",
                                )));
                            }

                            let mut items = Vec::new();
                            for item in &plan.items {
                                if let Some(p) = &item.publication {
                                    if crate::portable::sha256(&p.snapshot) != p.snapshot_digest
                                        || p.snapshot.len() as u64 != p.snapshot_size
                                    {
                                        return Err(rollback(GitStoreError::Unavailable));
                                    }
                                    git.snapshots.insert(
                                        (batch.batch_id.clone(), item.item_id.clone()),
                                        p.snapshot.clone(),
                                    );
                                }
                                items.push(Item::new(
                                    &batch,
                                    item,
                                    item.publication.as_ref().map(|p| p.source.clone()),
                                    item.baseline_source.clone(),
                                ));
                            }
                            git.items.insert(batch.batch_id.clone(), items);
                            if batch.state != GitSyncState::Pending {
                                git.promote(db, scope, &batch, &context)?;
                            }
                        }
                        Effect::Promote(batch) => git.promote(db, scope, &batch, &context)?,
                        Effect::Detach(id) => {
                            db.catalog.detach_git(scope, &id)?;
                            git.detached.insert(id);
                        }
                        Effect::ProposalSource(id, source) => {
                            let p = m
                                .proposals
                                .iter_mut()
                                .find(|p| p.proposal_id == id)
                                .ok_or(StoreError::NotFound)?;
                            p.source_ref = Some(source.encode().map_err(rollback)?);
                        }
                    }
                    for p in m.proposals {
                        git.proposals.insert(p.proposal_id.clone(), p);
                    }
                    for audit in m.audit {
                        if audit.action == "delivery_intent"
                            && let (Some(id), Some(details)) = (&audit.proposal_id, &audit.details)
                        {
                            let intent: GitDeliveryRevision =
                                serde_json::from_value(details.clone())
                                    .map_err(|_| StoreError::Backend("git_sync.invalid_intent"))?;
                            git.intents
                                .insert((id.clone(), intent.revision), intent.source_digest);
                        }
                        db.git.audit.push((
                            scope.org_id.clone(),
                            Some(scope.project_id.clone()),
                            context.clone(),
                            audit,
                        ));
                    }
                    self.store.checkpoint(WriteStage::Events)?;
                    if prior.is_none()
                        && let Some(receipt) = &m.receipt
                    {
                        git.replay
                            .insert(key(&replay), (payload_digest(&replay), receipt.clone()));
                    }
                    let result = if let Some(error) = m.conflict {
                        Err(error)
                    } else if let Some(receipt) = prior.or(m.receipt) {
                        git.result(receipt, &scope.project_id)
                    } else {
                        Ok(GitCommitResult::PlanRequired)
                    };
                    db.git.projects.insert(scope.clone(), git);
                    Ok(result)
                })
                .map_err(|_| fail.get())?
        }
    }

    impl GitRetentionStore for MemoryAuthoring {
        async fn expire_git_bodies(
            &self,
            now_ms: i64,
            limit: std::num::NonZeroU32,
        ) -> GitResult<u32> {
            let mut db = self.store.database.borrow_mut();
            let mut count = 0;
            for g in db.git.projects.values_mut() {
                for b in g.batches.values_mut().filter(|b| {
                    b.bodies_expire_at_ms
                        .is_some_and(|deadline| deadline <= now_ms)
                }) {
                    if count == limit.get() {
                        return Ok(count);
                    }
                    b.bodies_expire_at_ms = None;
                    b.manifest_ref = None;
                    b.baseline_ref = None;
                    g.dependencies.remove(&b.batch_id);
                    if let Some(items) = g.items.get_mut(&b.batch_id) {
                        for item in items {
                            g.snapshots
                                .remove(&(b.batch_id.clone(), item.item_id.clone()));
                            item.source_ref = None;
                            item.baseline_source_ref = None;
                            item.pins = None;
                            item.expected_catalog = None;
                        }
                    }
                    count += 1;
                }
                for p in g.proposals.values_mut().filter(|p| {
                    p.bodies_expire_at_ms
                        .is_some_and(|deadline| deadline <= now_ms)
                }) {
                    if count == limit.get() {
                        return Ok(count);
                    }
                    p.bodies_expire_at_ms = None;
                    p.source_ref = None;
                    count += 1;
                }
            }
            Ok(count)
        }
    }
}

pub use memory_git::{MemoryAuthoring, MemoryAuthoringCatalog};
