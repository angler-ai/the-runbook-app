//! A Git change becomes visible in one D1 batch. The batch starts with
//! policy, project and catalog fences covering every fact used by the plan.
use super::{D1Catalog, origin_of};
use crate::{
    D1, D1Error, Statement, guard, prepare,
    sql::{Columns, Value},
};
use runbook_core::{
    catalog::{RunbookOrigin, RunbookRecord},
    directory_operations::{RequestReplay, VariablesRecord},
    git_sync::{storage::*, *},
    listing::LISTING_FORMAT,
};
use runbook_model::*;
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

fn unavailable(_: impl std::fmt::Debug) -> GitStoreError {
    GitStoreError::Unavailable
}

// Keep a single pack in memory. An individual larger item gets its own
// object, preserving the existing per-item snapshot size limit.
const BODY_PACK_BYTES: usize = 8 * 1024 * 1024;

fn item_object(reference: &str) -> &str {
    reference
        .split_once(':')
        .map_or(reference, |(name, _)| name)
}

#[derive(Default)]
struct BodyPack {
    name: String,
    bytes: Vec<u8>,
}

#[derive(Serialize, Deserialize)]
struct ItemBody {
    baseline: Option<String>,
    source: Option<String>,
    // Binary follows the JSON metadata so serde does not expand snapshot bytes.
}

#[derive(Serialize)]
struct CatalogFence {
    id: RunbookId,
    revision: u64,
    version: Option<VersionId>,
    origin: RunbookOrigin,
    archived: bool,
    anchor: Option<String>,
}

#[derive(Serialize)]
struct PublicationRow {
    id: RunbookId,
    slug: String,
    create: bool,
    refresh: bool,
    archive: bool,
    anchor: Option<String>,
    draft_revision: u64,
    version_id: Option<VersionId>,
    number: Option<u32>,
    semantic: Option<String>,
    snapshot: Option<String>,
    snapshot_size: Option<u64>,
    source_digest: Option<String>,
    source_size: Option<i64>,
    pins: Option<String>,
    listing: Option<String>,
    listing_search: Option<String>,
    event_id: Option<String>,
    event: Option<String>,
}

impl PublicationRow {
    fn new(item: &Item) -> Self {
        Self {
            id: item.planned_runbook_id.clone(),
            slug: item.slug.clone(),
            create: item.action == GitSyncAction::Create,
            refresh: false,
            archive: item.action == GitSyncAction::Archive,
            anchor: None,
            draft_revision: 1,
            version_id: None,
            number: None,
            semantic: None,
            snapshot: None,
            snapshot_size: None,
            source_digest: None,
            source_size: None,
            pins: None,
            listing: None,
            listing_search: None,
            event_id: None,
            event: None,
        }
    }
}

impl<D: D1> D1Catalog<D> {
    fn git_bound(&self, sql: impl Into<std::borrow::Cow<'static, str>>) -> Statement {
        prepare(sql).bind(self.org()).bind(self.project())
    }

    async fn git_select<T: serde::de::DeserializeOwned>(
        &self,
        layout: &rows::RowLayout,
        filter: &str,
        extra: Vec<Value>,
    ) -> GitResult<Vec<T>> {
        let query = self
            .git_bound(format!(
                "SELECT {} FROM {} WHERE org_id=? AND project_id=? {filter}",
                layout.select(),
                layout.table
            ))
            .binds(extra);
        self.db
            .all(query)
            .await
            .map_err(unavailable)?
            .into_iter()
            .map(|r| {
                layout.decode(
                    (0..r.len())
                        .map(|i| r.optional_text(i))
                        .collect::<Result<_, _>>()
                        .map_err(unavailable)?,
                )
            })
            .collect()
    }

    fn git_upsert(
        &self,
        layout: &rows::RowLayout,
        record: &impl Serialize,
    ) -> GitResult<Statement> {
        Ok(prepare(layout.upsert("")).binds(layout.encode(record, &self.scope)?))
    }

    fn upsert_git_items(&self, items: &[Item]) -> GitResult<Vec<Statement>> {
        let records = items
            .iter()
            .map(|item| rows::ITEM.encode(item, &self.scope))
            .collect::<GitResult<Vec<_>>>()?;
        Ok(chunks(&records)?
            .into_iter()
            .map(|chunk| prepare(rows::ITEM.upsert_json()).bind(chunk))
            .collect())
    }

    async fn git_batch(&self, id: &GitBatchId) -> GitResult<Batch> {
        self.git_select(&rows::BATCH, "AND batch_id=?", vec![id.as_str().into()])
            .await?
            .pop()
            .ok_or(GitStoreError::NotFound)
    }

    async fn git_items(&self, id: &GitBatchId) -> GitResult<Vec<Item>> {
        self.git_select(
            &rows::ITEM,
            "AND batch_id=? ORDER BY slug",
            vec![id.as_str().into()],
        )
        .await
    }

    async fn git_catalog(&self, id: Option<&RunbookId>) -> GitResult<(Catalog, Vec<CatalogFence>)> {
        let filter = if id.is_some() {
            " AND r.runbook_id=?"
        } else {
            ""
        };
        let rows = self.db.all(self.git_bound(format!(
            "SELECT r.runbook_id,r.slug,r.origin,r.archived,r.draft_revision,CASE WHEN r.draft_digest IS NULL THEN r.draft_source ELSE x'' END,
             r.draft_digest,r.git_import_anchor,r.git_detached,
             (SELECT v.version_id FROM runbook_version v WHERE v.runbook_id=r.runbook_id AND v.number IS NOT NULL
              ORDER BY v.number DESC LIMIT 1)
             FROM runbook r WHERE r.org_id=? AND r.project_id=?{filter}")).binds(id.into_iter().map(|id|id.as_str()))).await.map_err(unavailable)?;
        let mut catalog = Catalog::new();
        let mut fences = Vec::new();
        for row in rows {
            let id: RunbookId = row.parse(0).map_err(unavailable)?;
            let slug = row.text(1).map_err(unavailable)?.to_owned();
            let origin = origin_of(row.text(2).map_err(unavailable)?).map_err(unavailable)?;
            let archived = row.integer(3).map_err(unavailable)? != 0;
            let draft_revision =
                u64::try_from(row.integer(4).map_err(unavailable)?).map_err(unavailable)?;
            let draft_digest = match row.optional_blob(6).map_err(unavailable)? {
                Some(hash) => runbook_core::authoring::hex(&hash),
                None => git_digest(row.blob(5).map_err(unavailable)?),
            };
            let anchor = row.optional_text(7).map_err(unavailable)?;
            let last_import = anchor
                .as_deref()
                .map(serde_json::from_str)
                .transpose()
                .map_err(unavailable)?;
            let version_id = row
                .optional_text(9)
                .map_err(unavailable)?
                .as_deref()
                .map(str::parse)
                .transpose()
                .map_err(unavailable)?;
            let detached = row.integer(8).map_err(unavailable)? != 0;
            fences.push(CatalogFence {
                id: id.clone(),
                revision: draft_revision,
                version: version_id.clone(),
                origin,
                archived,
                anchor,
            });
            catalog.insert(
                slug.clone(),
                CatalogRow {
                    record: RunbookRecord {
                        runbook_id: id.clone(),
                        slug,
                        origin,
                        archived,
                    },
                    facts: GitCatalogFacts {
                        runbook_id: id,
                        origin,
                        archived,
                        draft_revision,
                        draft_digest,
                        version_id,
                        last_import,
                    },
                    detached,
                },
            );
        }
        Ok((catalog, fences))
    }

    async fn git_project(
        &self,
        command: Option<&GitProjectCommand>,
    ) -> GitResult<(Project, Vec<CatalogFence>)> {
        let policy = read_policy(&self.db, &self.scope.org_id).await?;
        let (catalog, fences) = self.git_catalog(None).await?;
        let batches: Vec<Batch> = self
            .git_select(
                &rows::BATCH,
                &CURRENT_BATCHES.replace("{schema}", ""),
                batch_lookup(command).into_iter().map(Value::from).collect(),
            )
            .await?;
        let picked = match command {
            Some(GitProjectCommand::Propose(write)) => Some(&write.proposal_id),
            Some(
                GitProjectCommand::Report { proposal_id, .. }
                | GitProjectCommand::CancelProposal { proposal_id, .. },
            ) => Some(proposal_id),
            _ => None,
        };
        let proposals: Vec<Proposal> = self
            .git_select(
                &rows::PROPOSAL,
                "AND (terminal_at_ms IS NULL OR proposal_id=?)",
                vec![picked.map(ToString::to_string).into()],
            )
            .await?;
        let mut intents = IntentMap::new();
        if command.is_some() {
            for row in self.db.all(self.git_bound("SELECT proposal_id,details FROM git_audit WHERE org_id=? AND project_id=? AND action='delivery_intent'"))
                .await.map_err(unavailable)? {
                let id = row.parse(0).map_err(unavailable)?;
                let intent: GitDeliveryRevision = row.json(1).map_err(unavailable)?;
                intents.insert((id,intent.revision),intent.source_digest);
            }
        }
        Ok((
            Project {
                policy,
                catalog,
                intents,
                batches: batches
                    .into_iter()
                    .map(|b| (b.batch_id.clone(), b))
                    .collect(),
                proposals: proposals
                    .into_iter()
                    .map(|p| (p.proposal_id.clone(), p))
                    .collect(),
            },
            fences,
        ))
    }

    pub async fn git_catalog_facts(&self, id: &RunbookId) -> GitResult<GitCatalogFacts> {
        self.git_catalog(Some(id))
            .await?
            .0
            .into_values()
            .find(|r| &r.facts.runbook_id == id)
            .map(|r| r.facts)
            .ok_or(GitStoreError::NotFound)
    }

    pub async fn git_folder_baseline(
        &self,
        ids: &[RunbookId],
    ) -> GitResult<BTreeMap<RunbookId, GitBaselineEntry>> {
        if ids.is_empty() {
            return Ok(BTreeMap::new());
        }
        let (catalog, _) = self.git_catalog(None).await?;
        let mut facts: BTreeMap<_, _> = catalog
            .into_values()
            .map(|row| (row.facts.runbook_id.clone(), row.facts))
            .collect();
        let selected: Vec<_> = ids
            .iter()
            .map(|id| {
                facts
                    .remove(id)
                    .ok_or(GitStoreError::Conflict(git_error::BASE_CHANGED))
            })
            .collect::<GitResult<_>>()?;
        // One JSON bind works for the whole folder, within D1's parameter limit.
        let selection = serde_json::to_string(
            &selected
                .iter()
                .map(|facts| (&facts.runbook_id, &facts.version_id, facts.draft_revision))
                .collect::<Vec<_>>(),
        )
        .map_err(unavailable)?;
        let rows = self.db.all(self.git_bound(
            "WITH scoped AS (SELECT * FROM runbook WHERE org_id=? AND project_id=?)
             SELECT r.runbook_id,v.semantic_hash,
                CASE WHEN r.git_import_anchor IS NULL THEN
                    CASE WHEN v.version_id IS NULL THEN r.draft_source ELSE CAST(v.source AS BLOB) END
                END,
                CASE WHEN r.git_import_anchor IS NULL THEN
                    CASE WHEN v.version_id IS NULL THEN r.draft_digest ELSE v.source_digest END
                END
             FROM scoped r JOIN json_each(?) j ON r.runbook_id=j.value->>0
             LEFT JOIN runbook_version v ON v.runbook_id=r.runbook_id AND v.version_id=j.value->>1
             WHERE r.draft_revision=j.value->>2
               AND v.version_id IS j.value->>1"
        ).bind(selection)).await.map_err(unavailable)?;
        let mut rows: BTreeMap<_, _> = rows
            .into_iter()
            .map(|row| Ok((row.parse::<RunbookId>(0).map_err(unavailable)?, row)))
            .collect::<GitResult<_>>()?;
        let mut baseline = BTreeMap::new();
        for facts in selected {
            let row = rows
                .remove(&facts.runbook_id)
                .ok_or(GitStoreError::Conflict(git_error::BASE_CHANGED))?;
            let semantic_hash = facts
                .version_id
                .as_ref()
                .map(|_| row.digest(1).map_err(unavailable))
                .transpose()?;
            let source = if let Some(anchor) = &facts.last_import {
                self.git_import_source(anchor).await?
            } else {
                crate::sources::stitch_source(
                    self.sources(),
                    super::draft_source(&row, 2).map_err(unavailable)?,
                    row.optional_blob(3).map_err(unavailable)?,
                )
                .await
                .map_err(unavailable)?
            };
            baseline.insert(
                facts.runbook_id.clone(),
                GitBaselineEntry {
                    facts,
                    semantic_hash,
                    source,
                },
            );
        }
        Ok(baseline)
    }

    pub async fn git_import_source(&self, anchor: &GitImportAnchor) -> GitResult<String> {
        let digest = parse_digest(&anchor.source_digest)?;
        crate::sources::stitch_source(self.sources(), String::new(), Some(digest.to_vec()))
            .await
            .map_err(unavailable)
    }

    pub async fn git_status(&self, query: &GitStatusQuery) -> GitResult<GitStatusView> {
        self.git_project(None).await?.0.status(query, &self.scope)
    }
    pub async fn git_reviews(&self, page: &GitPage) -> GitResult<DirectoryPage<GitReviewSummary>> {
        let cutoff = review_cutoff(&self.scope, page)?;
        let batches: Vec<Batch> = self
            .git_select(
                &rows::BATCH,
                "AND (state='pending' OR revision>1)
            AND acceptance_order<? ORDER BY acceptance_order DESC LIMIT ?",
                vec![
                    cutoff.min(crate::sql::MAX_EXACT_INTEGER).into(),
                    (page.limit.get().min(100) + 1).into(),
                ],
            )
            .await?;
        let project = Project {
            batches: batches
                .into_iter()
                .map(|b| (b.batch_id.clone(), b))
                .collect(),
            catalog: self.git_catalog(None).await?.0,
            policy: read_policy(&self.db, &self.scope.org_id).await?,
            ..Project::default()
        };
        project.reviews(&self.scope, page)
    }
    pub async fn git_review(&self, id: &GitBatchId) -> GitResult<GitReviewView> {
        let batch = self.git_batch(id).await?;
        let items = self.git_items(id).await?;
        review_items_complete(&batch, &items)?;
        let mut view = batch.view(&self.scope.project_id, &items);
        if batch.state == GitSyncState::Pending {
            view.review.supersede_cause = stale(
                &batch,
                read_policy(&self.db, &self.scope.org_id).await?,
                &self.git_catalog(None).await?.0,
            );
        }
        Ok(view)
    }
    pub async fn git_review_item(
        &self,
        id: &GitBatchId,
        slug: &str,
    ) -> GitResult<GitReviewItemView> {
        let batch = self.git_batch(id).await?;
        let item: Item = self
            .git_select(
                &rows::ITEM,
                "AND batch_id=? AND slug=?",
                vec![id.as_str().into(), slug.into()],
            )
            .await?
            .pop()
            .ok_or(GitStoreError::NotFound)?;
        if batch.baseline_ref.is_none() {
            return Err(GitStoreError::BodiesExpired);
        }
        let (body, _) = self.get_item_body(&item, &mut BodyPack::default()).await?;
        Ok(item.detail(batch.state, body.baseline, body.source))
    }

    async fn work(&self, p: &Proposal, view: GitProposalView) -> GitResult<GitProposalWork> {
        let name = p
            .source_ref
            .as_deref()
            .ok_or(GitStoreError::BodiesExpired)?;
        let bytes = self.git_body(name).await?;
        if git_digest(&bytes) != p.source_digest {
            return Err(GitStoreError::Unavailable);
        }
        Ok(GitProposalWork {
            proposal: view,
            source: String::from_utf8(bytes).map_err(unavailable)?,
            dependencies: Vec::new(),
        })
    }

    pub async fn git_proposal(
        &self,
        runbook_id: &RunbookId,
        id: &GitProposalId,
    ) -> GitResult<GitProposalWork> {
        let p: Proposal = self
            .git_select(
                &rows::PROPOSAL,
                "AND proposal_id=? AND runbook_id=?",
                vec![id.as_str().into(), runbook_id.as_str().into()],
            )
            .await?
            .pop()
            .ok_or(GitStoreError::NotFound)?;
        let slug = self
            .git_catalog(Some(runbook_id))
            .await?
            .0
            .into_values()
            .find(|r| &r.record.runbook_id == runbook_id)
            .ok_or(GitStoreError::NotFound)?
            .record
            .slug;
        self.work(&p, p.view(&slug)).await
    }

    pub async fn git_proposals(
        &self,
        target: &GitTarget,
        page: &GitPage,
    ) -> GitResult<DirectoryPage<GitProposalWork>> {
        let (project, _) = self.git_project(None).await?;
        let page = project.proposals(&self.scope, target, page)?;
        let mut items = Vec::new();
        for view in page.items {
            let p = project
                .proposals
                .get(&view.proposal_id)
                .ok_or(GitStoreError::Unavailable)?;
            items.push(self.work(p, view).await?);
        }
        Ok(DirectoryPage {
            items,
            next_cursor: page.next_cursor,
        })
    }

    fn git_sources(&self) -> GitResult<&dyn crate::sources::SourceBlobs> {
        self.sources().ok_or(GitStoreError::Unavailable)
    }

    async fn put_body(&self, owner: &str, bytes: Vec<u8>) -> GitResult<String> {
        let name = format!("git-{owner}-{}", git_digest(&bytes));
        self.git_sources()?
            .put_git(&name, bytes)
            .await
            .map_err(unavailable)?;
        Ok(name)
    }

    async fn git_body(&self, name: &str) -> GitResult<Vec<u8>> {
        let bytes = self
            .git_sources()?
            .get_git(name)
            .await
            .map_err(unavailable)?
            .ok_or(GitStoreError::Unavailable)?;
        if name.rsplit_once('-').map(|(_, digest)| digest) != Some(git_digest(&bytes).as_str()) {
            return Err(GitStoreError::Unavailable);
        }
        Ok(bytes)
    }

    async fn stage_items(&self, batch: &Batch, plan: &GitPushPlan) -> GitResult<Vec<Item>> {
        let mut items = Vec::with_capacity(plan.items.len());
        let mut pack = Vec::new();
        let mut extents = Vec::new();
        for item in &plan.items {
            let prepared = item.publication.as_deref();
            if let Some(p) = prepared
                && (runbook_core::portable::sha256(&p.snapshot) != p.snapshot_digest
                    || p.snapshot.len() as u64 != p.snapshot_size)
            {
                return Err(GitStoreError::Unavailable);
            }
            let mut metadata = serde_json::to_vec(&ItemBody {
                baseline: item.baseline_source.clone(),
                source: prepared.map(|p| p.source.clone()),
            })
            .map_err(unavailable)?;
            metadata.push(b'\n');
            let snapshot = prepared.map_or(&[][..], |p| p.snapshot.as_slice());
            let size = metadata.len() + snapshot.len();
            if !pack.is_empty() && pack.len() + size > BODY_PACK_BYTES {
                self.write_item_pack(batch, &mut pack, &mut extents, &mut items)
                    .await?;
            }
            extents.push((pack.len(), size));
            pack.extend(metadata);
            pack.extend_from_slice(snapshot);
            items.push(Item::new(batch, item, None, None));
        }
        if !pack.is_empty() {
            self.write_item_pack(batch, &mut pack, &mut extents, &mut items)
                .await?;
        }
        Ok(items)
    }

    async fn write_item_pack(
        &self,
        batch: &Batch,
        bytes: &mut Vec<u8>,
        extents: &mut Vec<(usize, usize)>,
        items: &mut [Item],
    ) -> GitResult<()> {
        let start = items.len() - extents.len();
        let owner = format!("{}-pack-{start}", batch.batch_id);
        let name = self.put_body(&owner, std::mem::take(bytes)).await?;
        for (item, (offset, len)) in items[start..].iter_mut().zip(extents.drain(..)) {
            item.source_ref = Some(format!("{name}:{offset}:{len}"));
        }
        Ok(())
    }

    async fn get_item_body<'a>(
        &self,
        item: &Item,
        pack: &'a mut BodyPack,
    ) -> GitResult<(ItemBody, &'a [u8])> {
        let reference = item
            .source_ref
            .as_deref()
            .ok_or(GitStoreError::BodiesExpired)?;
        let name = item_object(reference);
        if pack.name != name {
            pack.bytes = Vec::new();
            pack.bytes = self.git_body(name).await?;
            pack.name = name.to_owned();
        }
        let bytes = if let Some((_, extent)) = reference.split_once(':') {
            let (offset, len) = extent.split_once(':').ok_or(GitStoreError::Unavailable)?;
            let start = offset.parse::<usize>().map_err(unavailable)?;
            let end = start
                .checked_add(len.parse::<usize>().map_err(unavailable)?)
                .ok_or(GitStoreError::Unavailable)?;
            pack.bytes
                .get(start..end)
                .ok_or(GitStoreError::Unavailable)?
        } else {
            // Pre-pack batches reference a standalone item body.
            &pack.bytes
        };
        let i = bytes
            .iter()
            .position(|byte| *byte == b'\n')
            .ok_or(GitStoreError::Unavailable)?;
        let body = serde_json::from_slice(&bytes[..i]).map_err(unavailable)?;
        Ok((body, &bytes[i + 1..]))
    }

    async fn items_by_pack(&self, batch: &Batch) -> GitResult<Vec<Item>> {
        let mut items = self.git_items(&batch.batch_id).await?;
        review_items_complete(batch, &items)?;
        items.sort_by(|a, b| a.source_ref.cmp(&b.source_ref));
        Ok(items)
    }

    async fn review_variables(
        &self,
        split: Option<&ProjectVariables>,
        colocated: bool,
    ) -> GitResult<VariablesRecord> {
        if !colocated {
            // In a split deployment these declarations come from the fresh
            // control-directory read. D1 cannot fence across bindings.
            return Ok(VariablesRecord {
                variables: split.cloned().unwrap_or_default(),
                ..VariablesRecord::default()
            });
        }
        self.db
            .all(self.git_bound(
                "SELECT body, revision FROM project_variables WHERE org_id=? AND project_id=?",
            ))
            .await
            .map_err(unavailable)?
            .first()
            .map(|row| {
                Ok(VariablesRecord {
                    variables: row.json(0).map_err(unavailable)?,
                    revision: row.unsigned(1).map_err(unavailable)?,
                })
            })
            .transpose()
            .map(Option::unwrap_or_default)
    }

    async fn review_dependencies_changed(
        &self,
        batch: &Batch,
        variables: ProjectVariables,
    ) -> GitResult<bool> {
        let dependencies =
            ReviewDependencies::new(variables, self.latest_skills().await.map_err(unavailable)?)?;
        let mut pack = BodyPack::default();
        for item in self
            .items_by_pack(batch)
            .await?
            .iter()
            .filter(|item| item.action != GitSyncAction::Archive)
        {
            let (_, snapshot) = self.get_item_body(item, &mut pack).await?;
            if !dependencies.matches(snapshot)? {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn git_receipt(&self, replay: &RequestReplay) -> GitResult<Option<Receipt>> {
        let stmt = self.git_bound("SELECT receipt_payload_digest,receipt_result FROM git_audit WHERE org_id=? AND project_id=?
            AND action='replay_receipt' AND receipt_principal=? AND receipt_operation=? AND receipt_key=?")
            .bind(&replay.principal).bind(&replay.operation).bind(&replay.key);
        self.db
            .all(stmt)
            .await
            .map_err(unavailable)?
            .pop()
            .map(|row| {
                if row.text(0).map_err(unavailable)? != payload_digest(replay) {
                    return Err(GitStoreError::IdempotencyKeyReused);
                }
                row.json(1).map_err(unavailable)
            })
            .transpose()
    }

    async fn git_result(&self, receipt: Receipt) -> GitResult<GitCommitResult> {
        Ok(GitCommitResult::Committed(match receipt {
            Receipt::Response(response) => response,
            Receipt::Push(id) => {
                let batch = self.git_batch(&id).await?;
                let items = self.git_items(&id).await?;
                review_items_complete(&batch, &items)?;
                batch.response(&self.scope.project_id, &items)
            }
        }))
    }

    fn git_audit(&self, context: &GitMutationContext, audit: Audit) -> Statement {
        self.git_bound(
            "INSERT INTO git_audit(org_id,project_id,actor_kind,actor_id,action,batch_id,
            proposal_id,runbook_id,commit_sha,branch,disposition,reason,details,occurred_at_ms)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .bind(&context.actor.kind)
        .bind(&context.actor.id)
        .bind(audit.action)
        .bind(audit.batch_id.map(|id| id.to_string()))
        .bind(audit.proposal_id.map(|id| id.to_string()))
        .bind(audit.runbook_id.map(|id| id.to_string()))
        .bind(audit.commit_sha)
        .bind(audit.branch)
        .bind(audit.disposition)
        .bind(audit.reason)
        .bind(audit.details.map(|v| v.to_string()))
        .bind(context.now_ms)
    }

    fn git_write_receipt(
        &self,
        context: &GitMutationContext,
        replay: &RequestReplay,
        receipt: &Receipt,
    ) -> GitResult<Statement> {
        Ok(self.git_bound("INSERT INTO git_audit(org_id,project_id,actor_kind,actor_id,action,receipt_principal,
            receipt_operation,receipt_key,receipt_payload_digest,receipt_result,occurred_at_ms)
            VALUES (?,?,?,?,'replay_receipt',?,?,?,?,?,?)")
            .bind(&context.actor.kind).bind(&context.actor.id).bind(&replay.principal).bind(&replay.operation)
            .bind(&replay.key).bind(payload_digest(replay)).bind(serde_json::to_string(receipt).map_err(unavailable)?).bind(context.now_ms))
    }

    async fn git_serial(&self) -> GitResult<i64> {
        self.db
            .all(self.git_bound(
                "SELECT COALESCE(max(id),0) FROM git_audit WHERE org_id=? AND project_id=?",
            ))
            .await
            .map_err(unavailable)?
            .first()
            .ok_or(GitStoreError::Unavailable)?
            .integer(0)
            .map_err(unavailable)
    }

    async fn put_publication_blob(
        &self,
        written: &mut BTreeSet<[u8; 32]>,
        digest: [u8; 32],
        bytes: &[u8],
    ) -> GitResult<()> {
        if !written.contains(&digest) {
            self.git_sources()?
                .put(digest, bytes.to_vec())
                .await
                .map_err(unavailable)?;
            written.insert(digest);
        }
        Ok(())
    }

    async fn prepare_publication(
        &self,
        context: &GitMutationContext,
        batch: &Batch,
        items: &mut [Item],
        staged: Option<&GitPushPlan>,
        dependencies: Option<&ReviewDependencies>,
        written: &mut BTreeSet<[u8; 32]>,
    ) -> GitResult<Vec<Statement>> {
        review_items_complete(batch, items)?;
        let ids = serde_json::to_string(
            &items
                .iter()
                .map(|item| &item.planned_runbook_id)
                .collect::<Vec<_>>(),
        )
        .map_err(unavailable)?;
        let latest = self.db.all(self.git_bound(
            "SELECT v.runbook_id,v.version_id,v.number,v.semantic_hash FROM runbook_version v
             WHERE v.org_id=? AND v.project_id=? AND v.runbook_id IN (SELECT value FROM json_each(?))
             AND v.number=(SELECT max(number) FROM runbook_version WHERE runbook_id=v.runbook_id)")
            .bind(ids)).await.map_err(unavailable)?;
        let mut by_id = BTreeMap::new();
        for row in latest {
            let id: RunbookId = row.parse(0).map_err(unavailable)?;
            let number =
                u32::try_from(row.integer(2).map_err(unavailable)?).map_err(unavailable)?;
            by_id.insert(
                id,
                (
                    row.parse::<VersionId>(1).map_err(unavailable)?,
                    number,
                    row.digest(3).map_err(unavailable)?,
                ),
            );
        }
        let mut pack = BodyPack::default();
        let mut publications = Vec::new();
        let mut source_bytes = 0usize;
        for (i, item) in items.iter_mut().enumerate() {
            let mut row = PublicationRow::new(item);
            if !row.archive {
                let (source, snapshot) = if let Some(plan) = staged {
                    let p = plan.items[i]
                        .publication
                        .as_ref()
                        .ok_or(GitStoreError::Unavailable)?;
                    (p.source.clone(), p.snapshot.as_slice())
                } else {
                    let (body, snapshot) = self.get_item_body(item, &mut pack).await?;
                    (body.source.ok_or(GitStoreError::Unavailable)?, snapshot)
                };
                source_bytes = source_bytes.saturating_add(source.len());
                validate_intake_size(0, 0, [source_bytes])?;
                let p = item.prepared(source)?;
                if runbook_core::portable::sha256(snapshot) != p.snapshot_digest
                    || snapshot.len() as u64 != p.snapshot_size
                {
                    return Err(GitStoreError::Unavailable);
                }
                if let Some(dependencies) = dependencies
                    && !dependencies.matches(snapshot)?
                {
                    return Err(GitStoreError::Conflict(git_error::BASE_CHANGED));
                }
                let last = by_id.get(&row.id);
                if last.map(|(id, _, _)| id)
                    != item
                        .expected_catalog
                        .as_ref()
                        .and_then(|facts| facts.version_id.as_ref())
                {
                    return Err(GitStoreError::Conflict(git_error::BASE_CHANGED));
                }
                let source_digest = crate::sources::digest(&p.source);
                self.put_publication_blob(written, source_digest, p.source.as_bytes())
                    .await?;
                row.source_digest = Some(runbook_core::authoring::hex(&source_digest));
                row.source_size = Some(p.source.len() as i64);
                row.anchor =
                    Some(serde_json::to_string(&item.anchor(batch)?).map_err(unavailable)?);
                row.refresh = item
                    .expected_catalog
                    .as_ref()
                    .is_none_or(|f| refresh_draft(&f.draft_digest, item));
                if let Some(facts) = &item.expected_catalog {
                    row.draft_revision = facts.draft_revision
                        + u64::from(
                            row.refresh && item.raw_digest.as_ref() != Some(&facts.draft_digest),
                        );
                }
                if row.refresh {
                    let listing = crate::listing::StoredListing::of(&item.slug, &p.source)
                        .map_err(unavailable)?;
                    if let Some((listing, search)) = listing.stored {
                        row.listing = Some(listing);
                        row.listing_search = Some(runbook_core::authoring::hex(&search));
                    }
                }
                if let Some((id, number, _)) = last.filter(|(_, _, hash)| *hash == p.semantic_hash)
                {
                    item.published_version_id = Some(id.clone());
                    item.published_version_number = Some(*number);
                } else {
                    self.put_publication_blob(written, p.snapshot_digest, snapshot)
                        .await?;
                    let number = last
                        .map_or(0, |(_, n, _)| *n)
                        .checked_add(1)
                        .and_then(std::num::NonZeroU32::new)
                        .ok_or(GitStoreError::Unavailable)?;
                    let view = PublishedVersionView {
                        warnings: p.warnings,
                        runbook_id: row.id.clone(),
                        runbook_version_id: p.version_id.clone(),
                        runbook_version: number,
                    };
                    let event = runbook_core::webhooks::published_event(
                        &row.id,
                        &item.slug,
                        &view,
                        context.now_ms,
                    );
                    row.event_id = Some(event.event_id.clone());
                    row.event = Some(serde_json::to_string(&event).map_err(unavailable)?);
                    row.version_id = Some(p.version_id.clone());
                    row.number = Some(number.get());
                    row.semantic = Some(runbook_core::authoring::hex(&p.semantic_hash));
                    row.snapshot = Some(runbook_core::authoring::hex(&p.snapshot_digest));
                    row.snapshot_size = Some(p.snapshot_size);
                    row.pins = Some(serde_json::to_string(&p.pins).map_err(unavailable)?);
                    item.published_version_id = Some(p.version_id);
                    item.published_version_number = Some(number.get());
                }
            }
            publications.push(row);
        }
        self.publication_statements(batch, context.now_ms, &publications)
    }

    fn publication_statements(
        &self,
        batch: &Batch,
        now: i64,
        publications: &[PublicationRow],
    ) -> GitResult<Vec<Statement>> {
        let mut statements = Vec::new();
        for chunk in chunks(publications)? {
            statements.push(self.git_bound(
                "INSERT INTO runbook(org_id,project_id,runbook_id,slug,origin,archived,draft_source,draft_revision,
                    draft_digest,draft_size,git_import_anchor,git_detached)
                 SELECT ?,?,value->>'id',value->>'slug','git',0,x'',1,unhex(value->>'source_digest'),
                    value->>'source_size',value->>'anchor',0 FROM json_each(?) WHERE value->>'create'=1")
                .bind(&chunk));
            statements.push(prepare(
                "WITH plan AS (SELECT value AS p FROM json_each(?))
                 UPDATE runbook AS r SET origin=CASE WHEN p->>'archive'=1 THEN r.origin ELSE 'git' END,
                    archived=p->>'archive',git_import_anchor=COALESCE(p->>'anchor',r.git_import_anchor),
                    git_detached=0,
                    draft_source=CASE WHEN p->>'refresh'=1 THEN x'' ELSE r.draft_source END,
                    draft_revision=CASE WHEN p->>'refresh'=1 THEN p->>'draft_revision' ELSE r.draft_revision END,
                    draft_digest=CASE WHEN p->>'refresh'=1 THEN unhex(p->>'source_digest') ELSE r.draft_digest END,
                    draft_size=CASE WHEN p->>'refresh'=1 THEN p->>'source_size' ELSE r.draft_size END,
                    listing=CASE WHEN p->>'refresh'=1 THEN p->>'listing' ELSE r.listing END,
                    listing_search=CASE WHEN p->>'refresh'=1 THEN unhex(p->>'listing_search') ELSE r.listing_search END,
                    listing_digest=CASE WHEN p->>'refresh'=1 THEN unhex(p->>'source_digest') ELSE r.listing_digest END,
                    listing_revision=CASE WHEN p->>'refresh'=1 THEN p->>'draft_revision' ELSE r.listing_revision END,
                    listing_format=CASE WHEN p->>'refresh'=1 THEN ? ELSE r.listing_format END
                 FROM plan WHERE r.org_id=? AND r.project_id=? AND r.runbook_id=p->>'id'")
                .bind(&chunk).bind(LISTING_FORMAT).bind(self.org()).bind(self.project()));
            statements.push(self.git_bound(
                "INSERT INTO runbook_version(org_id,project_id,runbook_id,version_id,number,branch,commit_sha,
                    semantic_hash,snapshot_digest,snapshot_size,source,pins,source_digest,source_size)
                 SELECT ?,?,value->>'id',value->>'version_id',value->>'number',?,?,unhex(value->>'semantic'),
                    unhex(value->>'snapshot'),value->>'snapshot_size','',value->>'pins',unhex(value->>'source_digest'),value->>'source_size'
                    FROM json_each(?) WHERE value->>'version_id' IS NOT NULL")
                .bind(batch.branch.clone()).bind(batch.commit_sha.clone()).bind(&chunk));
            statements.push(self.git_bound(
                "INSERT INTO project_event_outbox(org_id,project_id,event_id,created_at_ms,body)
                 SELECT ?,?,value->>'event_id',?,value->>'event' FROM json_each(?) WHERE value->>'event_id' IS NOT NULL")
                .bind(now).bind(chunk));
        }
        Ok(statements)
    }

    pub async fn commit_git(
        &self,
        context: GitMutationContext,
        replay: RequestReplay,
        command: GitProjectCommand,
        colocated: bool,
        split_variables: Option<ProjectVariables>,
    ) -> GitResult<GitCommitResult> {
        if let GitProjectCommand::Submit {
            submission,
            plan: Some(plan),
        } = &command
        {
            validate_plan(submission, plan)?;
        }
        // Immutable shared blobs survive a failed D1 CAS. Reuse successful
        // writes across retries so 500 items cost at most 2,000 R2 operations
        // for shared blobs (a put and collision check for each source/snapshot),
        // plus up to 500 review objects per attempt, including legacy batches.
        let mut written = BTreeSet::new();
        for _ in 0..4 {
            let serial = self.git_serial().await?;
            let prior = self.git_receipt(&replay).await?;
            if let Some(receipt) = &prior
                && !matches!(&command, GitProjectCommand::Submit { submission,.. } if !submission.merge_observations.is_empty())
            {
                return self.git_result(receipt.clone()).await;
            }
            if matches!(command, GitProjectCommand::ProbeReplay) {
                return Ok(GitCommitResult::PlanRequired);
            }
            let (mut project, fences) = self.git_project(Some(&command)).await?;
            if let Some(Receipt::Push(batch)) = &prior
                && !project.batches.contains_key(batch)
            {
                project
                    .batches
                    .insert(batch.clone(), self.git_batch(batch).await?);
            }
            let mut m = match (&prior, &command) {
                (Some(Receipt::Push(batch)), GitProjectCommand::Submit { submission, .. }) => {
                    project.observe_replay(submission, batch, context.now_ms)
                }
                (Some(receipt), _) => return self.git_result(receipt.clone()).await,
                (None, _) => {
                    let dependencies_changed =
                        if let Some(batch) = project.pending_dependency_check(&command) {
                            let variables = self
                                .review_variables(split_variables.as_ref(), colocated)
                                .await?;
                            self.review_dependencies_changed(batch, variables.variables)
                                .await?
                        } else {
                            false
                        };
                    project.plan(
                        &context,
                        command.clone(),
                        &self.scope.project_id,
                        dependencies_changed,
                    )?
                }
            };
            if m.receipt.is_none() && m.audit.is_empty() {
                return match prior {
                    Some(receipt) => self.git_result(receipt).await,
                    None => Ok(GitCommitResult::PlanRequired),
                };
            }
            let mut approval = None;
            if let Effect::Promote(batch) = &m.effect {
                let mut items = self.items_by_pack(batch).await?;
                let variables = self
                    .review_variables(split_variables.as_ref(), colocated)
                    .await?;
                let dependencies = ReviewDependencies::new(
                    variables.variables,
                    self.latest_skills().await.map_err(unavailable)?,
                )?;
                match self
                    .prepare_publication(
                        &context,
                        batch,
                        &mut items,
                        None,
                        Some(&dependencies),
                        &mut written,
                    )
                    .await
                {
                    Ok(statements) => {
                        approval = Some((
                            items,
                            statements,
                            variables.revision,
                            serde_json::to_string(&dependencies.skill_fence())
                                .map_err(unavailable)?,
                        ))
                    }
                    Err(GitStoreError::Conflict(git_error::BASE_CHANGED)) => {
                        m = Mutation::stale_decision(
                            &project.batches[&batch.batch_id],
                            GitSupersedeCause::CatalogChanged,
                            context.now_ms,
                        );
                    }
                    Err(error) => return Err(error),
                }
            }
            let mut statements = vec![
                guard(
                    "catalog.publish_race",
                    "COALESCE((SELECT max(id) FROM git_audit WHERE org_id=? AND project_id=?),0)=?",
                )
                .bind(self.org())
                .bind(self.project())
                .bind(serial),
                guard(
                    "catalog.publish_race",
                    "COALESCE((SELECT revision FROM git_publish_policy WHERE org_id=?),0)=?",
                )
                .bind(self.org())
                .bind(project.policy.revision as i64),
                guard(
                    "catalog.publish_race",
                    "(SELECT count(*) FROM runbook WHERE org_id=? AND project_id=?)=?",
                )
                .bind(self.org())
                .bind(self.project())
                .bind(fences.len() as i64),
            ];
            if colocated {
                statements.push(guard("git_sync.directory_changed","EXISTS (SELECT 1 FROM directory_revision WHERE org_id=? AND revision=?)
                    AND EXISTS (SELECT 1 FROM project WHERE org_id=? AND project_id=? AND archived=0)")
                    .bind(self.org()).bind(context.directory_revision as i64).bind(self.org()).bind(self.project()));
            }
            for chunk in chunks(&fences)? {
                statements.push(guard("catalog.publish_race","NOT EXISTS (
                    SELECT 1 FROM json_each(?) j WHERE NOT EXISTS (
                        SELECT 1 FROM runbook r WHERE r.org_id=? AND r.project_id=? AND r.runbook_id=j.value->>'id'
                        AND r.draft_revision=j.value->>'revision' AND r.origin=j.value->>'origin'
                        AND r.archived=j.value->>'archived' AND r.git_import_anchor IS j.value->>'anchor'
                        AND (SELECT version_id FROM runbook_version WHERE runbook_id=r.runbook_id AND number IS NOT NULL
                             ORDER BY number DESC LIMIT 1) IS j.value->>'version'
                    ))").bind(chunk).bind(self.org()).bind(self.project()));
            }
            for b in &m.batches {
                statements.push(self.git_upsert(&rows::BATCH, b)?);
            }
            match m.effect {
                Effect::None => {}
                Effect::Stage(batch, plan) => {
                    let mut items = self.stage_items(&batch, &plan).await?;
                    if batch.state != GitSyncState::Pending {
                        statements.extend(self.prepare_publication(&context,&batch,&mut items,Some(&plan),None,&mut written).await?);
                    }
                    statements.extend(self.upsert_git_items(&items)?);
                    statements.push(self.complete_guard(&batch));
                }
                Effect::Promote(batch) => {
                    let (items, publication, variables_revision, skill_fence) = approval.expect("validated approval");
                    if colocated {
                        statements.push(guard("catalog.publish_race",
                            "COALESCE((SELECT revision FROM project_variables WHERE org_id=? AND project_id=?),0)=?")
                            .bind(self.org()).bind(self.project()).bind(variables_revision as i64));
                    }
                    statements.push(guard("catalog.publish_race",
                        "NOT EXISTS (
                            WITH latest AS (
                                SELECT name, lower(hex(hash)) AS hash, provenance->>'reference' AS reference FROM skill_version s
                                WHERE org_id=? AND project_id=? AND seq=(SELECT max(t.seq) FROM skill_version t
                                    WHERE t.org_id=s.org_id AND t.project_id=s.project_id AND t.name=s.name)
                            ), expected AS (
                                SELECT value->>0 AS name, value->>1 AS hash, value->>2 AS reference FROM json_each(?)
                            )
                            SELECT 1 FROM latest FULL OUTER JOIN expected USING (name)
                            WHERE latest.hash IS NOT expected.hash OR latest.reference IS NOT expected.reference
                        )").bind(self.org()).bind(self.project()).bind(skill_fence));
                    statements.extend(publication);
                    statements.extend(self.upsert_git_items(&items)?);
                    statements.push(self.complete_guard(&batch));
                }
                Effect::Detach(id) => statements.push(self.git_bound(
                    "UPDATE runbook SET origin='ui',git_detached=1 WHERE org_id=? AND project_id=? AND runbook_id=?").bind(id.as_str())),
                Effect::ProposalSource(id,source) => {
                    let p = m.proposals.iter_mut().find(|p| p.proposal_id==id).ok_or(GitStoreError::Unavailable)?;
                    if !source.dependencies.is_empty() {
                        return Err(GitStoreError::Invalid("edition.unsupported"));
                    }
                    p.source_ref = Some(self.put_body(&format!("{}-{}",id,p.revision),source.source.into_bytes()).await?);
                }
            }
            for p in &m.proposals {
                statements.push(self.git_upsert(&rows::PROPOSAL, p)?);
            }
            statements.extend(m.audit.into_iter().map(|a| self.git_audit(&context, a)));
            if let Some(receipt) = &m.receipt {
                statements.push(self.git_write_receipt(&context, &replay, receipt)?);
            }
            match self.db.batch(statements).await {
                Ok(_) => {
                    for p in m.proposals {
                        if let Some(old) = project
                            .proposals
                            .get(&p.proposal_id)
                            .and_then(|p| p.source_ref.as_ref())
                            && p.source_ref.as_ref() != Some(old)
                        {
                            let _ = self.git_sources()?.delete_git(old).await;
                        }
                    }
                    if let Some(conflict) = m.conflict {
                        return Err(conflict);
                    }
                    if let Some(receipt) = prior.or(m.receipt) {
                        return self.git_result(receipt).await;
                    }
                    return Ok(GitCommitResult::PlanRequired);
                }
                Err(D1Error::Guard(code)) if code == "git_sync.directory_changed" => {
                    return Err(GitStoreError::DirectoryChanged);
                }
                Err(D1Error::Guard(code)) if code == "catalog.publish_race" => {}
                Err(_) => return Err(GitStoreError::Unavailable),
            }
        }
        Err(GitStoreError::Conflict(git_error::BASE_CHANGED))
    }

    fn complete_guard(&self, batch: &Batch) -> Statement {
        guard(
            "git_sync.incomplete_plan",
            "(SELECT count(*) FROM git_sync_item WHERE org_id=? AND project_id=? AND batch_id=?)=?
             AND (? OR NOT EXISTS (
                SELECT 1 FROM git_sync_item i LEFT JOIN runbook r
                ON (r.org_id,r.project_id,r.runbook_id)=(i.org_id,i.project_id,i.planned_runbook_id)
                WHERE i.org_id=? AND i.project_id=? AND i.batch_id=?
                AND (r.runbook_id IS NULL OR r.origin<>'git' OR r.archived<>(i.action='archive') OR (
                    i.action<>'archive' AND (
                        json_extract(r.git_import_anchor,'$.source_digest') IS NOT i.raw_digest
                        OR NOT EXISTS (SELECT 1 FROM runbook_version v
                            WHERE (v.org_id,v.project_id,v.runbook_id)=(i.org_id,i.project_id,i.planned_runbook_id)
                            AND v.version_id=i.published_version_id AND v.number=i.published_version_number)
                    )
                ))
             ))",
        ).bind(self.org()).bind(self.project()).bind(batch.batch_id.as_str()).bind(batch.item_count)
        .bind(batch.state==GitSyncState::Pending).bind(self.org()).bind(self.project()).bind(batch.batch_id.as_str())
    }
}

fn parse_digest(hash: &str) -> GitResult<[u8; 32]> {
    if hash.len() != 64 || !hash.is_ascii() {
        return Err(GitStoreError::Unavailable);
    }
    let mut digest = [0; 32];
    for (i, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&hash[i * 2..i * 2 + 2], 16).map_err(unavailable)?;
    }
    Ok(digest)
}

/// Keep every JSON parameter safely below D1's 2 MB string limit even for
/// a plan containing the largest allowable draft listings.
fn chunks<T: Serialize>(rows: &[T]) -> GitResult<Vec<String>> {
    let mut output = Vec::new();
    let mut chunk = String::from("[");
    for row in rows {
        let json = serde_json::to_string(row).map_err(unavailable)?;
        if json.len() >= 900_000 {
            return Err(GitStoreError::Unavailable);
        }
        if chunk.len() + json.len() >= 900_000 {
            chunk.push(']');
            output.push(std::mem::replace(&mut chunk, String::from("[")));
        }
        if chunk.len() > 1 {
            chunk.push(',');
        }
        chunk.push_str(&json);
    }
    if chunk.len() > 1 {
        chunk.push(']');
        output.push(chunk);
    }
    Ok(output)
}

pub async fn read_policy(db: &impl D1, org: &OrganizationId) -> GitResult<GitPublishPolicyView> {
    let rows = db
        .all(
            prepare("SELECT mode,revision FROM git_publish_policy WHERE org_id=?")
                .bind(org.as_str()),
        )
        .await
        .map_err(unavailable)?;
    let Some(row) = rows.first() else {
        return Ok(GitPublishPolicyView::default());
    };
    Ok(GitPublishPolicyView {
        mode: match row.text(0).map_err(unavailable)? {
            "off" => GitPublishMode::Off,
            "required" => GitPublishMode::Required,
            _ => return Err(GitStoreError::Unavailable),
        },
        revision: u64::try_from(row.integer(1).map_err(unavailable)?).map_err(unavailable)?,
    })
}

pub async fn write_policy(
    db: &impl D1,
    org: &OrganizationId,
    context: GitMutationContext,
    expected: u64,
    mode: GitPublishMode,
    colocated: bool,
) -> GitResult<GitPublishPolicyView> {
    let revision = expected
        .checked_add(1)
        .and_then(|value| i64::try_from(value).ok())
        .ok_or(GitStoreError::PreconditionFailed)?;
    let mut statements = Vec::new();
    if colocated {
        statements.push(
            guard(
                "git_sync.directory_changed",
                "EXISTS(SELECT 1 FROM directory_revision WHERE org_id=? AND revision=?)",
            )
            .bind(org.as_str())
            .bind(context.directory_revision as i64),
        );
    }
    statements.push(
        guard(
            "git_sync.policy_changed",
            "COALESCE((SELECT revision FROM git_publish_policy WHERE org_id=?),0)=?",
        )
        .bind(org.as_str())
        .bind(expected as i64),
    );
    statements.push(prepare("INSERT INTO git_publish_policy(org_id,mode,revision,changed_by,changed_at_ms)
        VALUES(?,?,?,?,?) ON CONFLICT(org_id) DO UPDATE SET mode=excluded.mode,revision=excluded.revision,
        changed_by=excluded.changed_by,changed_at_ms=excluded.changed_at_ms")
        .bind(org.as_str()).bind(label(&mode)).bind(revision).bind(&context.actor.id).bind(context.now_ms));
    statements.push(prepare("INSERT INTO git_audit(org_id,actor_kind,actor_id,action,disposition,occurred_at_ms,details)
        VALUES(?,?,?,'policy_changed',?,?,?)")
        .bind(org.as_str()).bind(context.actor.kind).bind(context.actor.id).bind(label(&mode)).bind(context.now_ms)
        .bind(serde_json::json!({"revision": revision}).to_string()));
    match db.batch(statements).await {
        Ok(_) => Ok(GitPublishPolicyView {
            mode,
            revision: revision as u64,
        }),
        Err(D1Error::Guard(code)) if code == "git_sync.directory_changed" => {
            Err(GitStoreError::DirectoryChanged)
        }
        Err(D1Error::Guard(code)) if code == "git_sync.policy_changed" => {
            Err(GitStoreError::PreconditionFailed)
        }
        Err(_) => Err(GitStoreError::Unavailable),
    }
}

impl<D: D1> GitRetentionStore for D1Catalog<D> {
    async fn expire_git_bodies(&self, now_ms: i64, limit: std::num::NonZeroU32) -> GitResult<u32> {
        let due = self
            .db
            .all(
                self.git_bound(
                    "SELECT batch_id FROM git_sync_batch WHERE org_id=? AND project_id=?
            AND bodies_expire_at_ms<=? ORDER BY bodies_expire_at_ms LIMIT ?",
                )
                .bind(now_ms)
                .bind(limit.get()),
            )
            .await
            .map_err(unavailable)?;
        let mut removed = 0;
        for row in due {
            let id: GitBatchId = row.parse(0).map_err(unavailable)?;
            let items = self.git_items(&id).await?;
            // Hide expired bodies before cleanup. Until the final batch clears
            // their refs, any interrupted deletion can be retried by cron.
            self.db
                .run(
                    self.git_bound(
                        "UPDATE git_sync_batch SET manifest_ref=NULL,baseline_ref=NULL
                WHERE org_id=? AND project_id=? AND batch_id=? AND bodies_expire_at_ms<=?",
                    )
                    .bind(id.as_str())
                    .bind(now_ms),
                )
                .await
                .map_err(unavailable)?;
            let objects: BTreeSet<_> = items
                .iter()
                .filter_map(|item| item.source_ref.as_deref())
                .map(item_object)
                .collect();
            for name in objects {
                self.git_sources()?
                    .delete_git(name)
                    .await
                    .map_err(unavailable)?;
            }
            self.db.batch(vec![
                self.git_bound("UPDATE git_sync_item SET source_ref=NULL,baseline_source_ref=NULL,pins=NULL,expected_catalog=NULL
                    WHERE org_id=? AND project_id=? AND batch_id=?").bind(id.as_str()),
                self.git_bound("UPDATE git_sync_batch SET bodies_expire_at_ms=NULL WHERE org_id=? AND project_id=? AND batch_id=?")
                    .bind(id.as_str()),
            ]).await.map_err(unavailable)?;
            removed += 1;
        }
        let due = self.db.all(self.git_bound("SELECT proposal_id,source_ref FROM git_proposal WHERE org_id=? AND project_id=?
            AND bodies_expire_at_ms<=? AND source_ref IS NOT NULL ORDER BY bodies_expire_at_ms LIMIT ?")
            .bind(now_ms).bind(limit.get()-removed)).await.map_err(unavailable)?;
        for row in due {
            let name = row.text(1).map_err(unavailable)?;
            self.git_sources()?
                .delete_git(name)
                .await
                .map_err(unavailable)?;
            self.db.run(self.git_bound("UPDATE git_proposal SET source_ref=NULL,bodies_expire_at_ms=NULL
                WHERE org_id=? AND project_id=? AND proposal_id=? AND source_ref=? AND bodies_expire_at_ms<=?")
                .bind(row.text(0).map_err(unavailable)?).bind(name).bind(now_ms)).await.map_err(unavailable)?;
            removed += 1;
        }
        Ok(removed)
    }
}

#[cfg(all(test, feature = "native", not(target_arch = "wasm32")))]
mod tests {
    use super::*;
    use crate::{
        native::NativeD1,
        sources::MemorySources,
        sql::{Outcome, Row},
    };
    use runbook_core::catalog::TenantScope;
    use runbook_store_conformance::{
        directory::{org, project, user},
        git_sync as fixture,
    };
    use std::{
        cell::RefCell,
        future::Future,
        rc::Rc,
        task::{Context, Poll, Waker},
    };

    type Hook = Rc<RefCell<Option<Box<dyn FnOnce()>>>>;

    #[derive(Clone)]
    struct BeforeBatch {
        db: NativeD1,
        hook: Hook,
    }
    impl D1 for BeforeBatch {
        async fn all(&self, s: Statement) -> Result<Vec<Row>, D1Error> {
            self.db.all(s).await
        }
        async fn run(&self, s: Statement) -> Result<u64, D1Error> {
            self.db.run(s).await
        }
        async fn batch(&self, statements: Vec<Statement>) -> Result<Vec<Outcome>, D1Error> {
            let hook = self.hook.borrow_mut().take();
            if let Some(hook) = hook {
                hook();
            }
            self.db.batch(statements).await
        }
        fn now_ms(&self) -> i64 {
            self.db.now_ms()
        }
    }

    fn run<T>(future: impl Future<Output = T>) -> T {
        let mut future = std::pin::pin!(future);
        match future
            .as_mut()
            .poll(&mut Context::from_waker(Waker::noop()))
        {
            Poll::Ready(value) => value,
            Poll::Pending => panic!("native D1 operations are synchronous"),
        }
    }

    fn ctx() -> GitMutationContext {
        GitMutationContext {
            directory_revision: 0,
            actor: GitActor {
                kind: "human".into(),
                id: user(1).to_string(),
            },
            now_ms: 1_000,
        }
    }
    fn replay(key: &str) -> RequestReplay {
        RequestReplay {
            principal: user(1).to_string(),
            operation: "git".into(),
            key: key.into(),
            payload: serde_json::json!({"key":key}),
        }
    }
    fn decide(id: &str) -> GitProjectCommand {
        GitProjectCommand::Decide {
            batch_id: id.parse().unwrap(),
            expected_revision: 1,
            approver: user(1),
            decision: GitReviewDecisionRequest {
                decision: GitReviewDecision::Approve,
                reason: None,
            },
        }
    }
    fn submit() -> GitProjectCommand {
        GitProjectCommand::Submit {
            submission: fixture::submission(&fixture::request()),
            plan: Some(Box::new(fixture::create_plan(0))),
        }
    }
    fn catalog() -> (D1Catalog<BeforeBatch>, Hook) {
        let db = NativeD1::new(1_000);
        run(crate::migrate::migrate(&db)).unwrap();
        let hook = Hook::default();
        let scope = TenantScope {
            org_id: org(1),
            project_id: project(1),
        };
        (
            D1Catalog::new(
                BeforeBatch {
                    db,
                    hook: hook.clone(),
                },
                scope,
            )
            .with_sources(Rc::new(MemorySources::default())),
            hook,
        )
    }
    fn count<D: D1>(catalog: &D1Catalog<D>, sql: &'static str) -> i64 {
        run(catalog.db.all(prepare(sql))).unwrap()[0]
            .integer(0)
            .unwrap()
    }

    #[test]
    fn policy_change_between_preflight_and_batch_stales_review() {
        let (catalog, hook) = catalog();
        run(catalog.commit_git(ctx(), replay("push"), submit(), false, None)).unwrap();
        let other = catalog.clone();
        *hook.borrow_mut() = Some(Box::new(move || {
            run(write_policy(
                &other.db,
                &org(1),
                ctx(),
                0,
                GitPublishMode::Off,
                false,
            ))
            .unwrap();
        }));
        assert_eq!(
            run(catalog.commit_git(
                ctx(),
                replay("approve"),
                decide(fixture::BATCH),
                false,
                None
            )),
            Err(GitStoreError::Conflict(git_error::POLICY_CHANGED))
        );
        let review = run(catalog.git_review(&fixture::BATCH.parse().unwrap())).unwrap();
        assert_eq!(
            review.review.supersede_cause,
            Some(GitSupersedeCause::PolicyChanged)
        );
        assert_eq!(count(&catalog, "SELECT count(*) FROM runbook_version"), 0);
        assert_eq!(
            count(&catalog, "SELECT count(*) FROM project_event_outbox"),
            0
        );
    }

    #[test]
    fn variable_revision_between_preflight_and_batch_fences_promotion() {
        let (catalog, hook) = catalog();
        run(catalog.db.run(
            prepare("INSERT INTO organization (org_id,title) VALUES (?,'Org')")
                .bind(org(1).as_str()),
        ))
        .unwrap();
        run(catalog.db.run(
            prepare(
                "INSERT INTO project (org_id,project_id,slug,title) VALUES (?,?,'test','Test')",
            )
            .bind(org(1).as_str())
            .bind(project(1).as_str()),
        ))
        .unwrap();
        run(catalog.db.run(
            prepare("INSERT INTO directory_revision (org_id,revision) VALUES (?,0)")
                .bind(org(1).as_str()),
        ))
        .unwrap();
        run(catalog.commit_git(ctx(), replay("push"), submit(), true, None)).unwrap();
        let other = catalog.clone();
        *hook.borrow_mut() = Some(Box::new(move || {
            // Change just the variables row so this exercises its fence
            // independently of the general directory-revision guard.
            run(other.db.run(prepare("INSERT INTO project_variables (org_id,project_id,body,revision) VALUES (?,?,?,1)")
                .bind(org(1).as_str())
                .bind(project(1).as_str())
                .bind(r#"{"declarations":{"region":{"type":"string"}},"values":{}}"#))).unwrap();
        }));
        assert_eq!(
            run(catalog.commit_git(ctx(), replay("approve"), decide(fixture::BATCH), true, None)),
            Err(GitStoreError::Conflict(git_error::BASE_CHANGED))
        );
        let review = run(catalog.git_review(&fixture::BATCH.parse().unwrap())).unwrap();
        assert_eq!(
            review.review.supersede_cause,
            Some(GitSupersedeCause::CatalogChanged)
        );
        assert_eq!(count(&catalog, "SELECT count(*) FROM runbook_version"), 0);
        assert_eq!(
            count(&catalog, "SELECT count(*) FROM project_event_outbox"),
            0
        );
    }

    #[test]
    fn newer_intake_between_preflight_and_batch_replaces_review() {
        let (catalog, hook) = catalog();
        run(catalog.commit_git(ctx(), replay("push"), submit(), false, None)).unwrap();
        let other = catalog.clone();
        *hook.borrow_mut() = Some(Box::new(move || {
            let GitProjectCommand::Submit {
                mut submission,
                plan: Some(mut plan),
            } = submit()
            else {
                unreachable!()
            };
            submission.commit_sha = Some("df".repeat(20));
            plan.batch_id = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ1".parse().unwrap();
            run(other.commit_git(
                ctx(),
                replay("fresh"),
                GitProjectCommand::Submit {
                    submission,
                    plan: Some(plan),
                },
                false,
                None,
            ))
            .unwrap();
        }));
        assert_eq!(
            run(catalog.commit_git(
                ctx(),
                replay("approve"),
                decide(fixture::BATCH),
                false,
                None
            )),
            Err(GitStoreError::PreconditionFailed)
        );
        let review = run(catalog.git_review(&fixture::BATCH.parse().unwrap())).unwrap();
        assert_eq!(
            review.review.supersede_cause,
            Some(GitSupersedeCause::NewSubmission)
        );
        assert_eq!(count(&catalog, "SELECT count(*) FROM runbook_version"), 0);
        assert_eq!(
            count(
                &catalog,
                "SELECT count(*) FROM git_audit WHERE action='approved'"
            ),
            0
        );
    }

    #[test]
    fn detach_between_preflight_and_batch_preserves_catalog_and_anchor() {
        let (catalog, hook) = catalog();
        run(catalog.commit_git(ctx(), replay("push"), submit(), false, None)).unwrap();
        run(catalog.commit_git(
            ctx(),
            replay("approve"),
            decide(fixture::BATCH),
            false,
            None,
        ))
        .unwrap();
        let id = fixture::RUNBOOK.parse().unwrap();
        let facts = run(catalog.git_catalog_facts(&id)).unwrap();
        let anchor = facts.last_import.clone();
        let mut req = fixture::request();
        req.commit_sha = Some("df".repeat(20));
        req.files[0].source = fixture::SOURCE.replace("title: Check", "title: Changed");
        let mut plan = fixture::create_plan(0);
        let batch = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ1";
        plan.batch_id = batch.parse().unwrap();
        plan.baseline.slugs.insert("check".into(), Some(facts));
        plan.items[0].action = GitSyncAction::Update;
        plan.items[0].baseline_source = Some(fixture::SOURCE.into());
        plan.items[0].publication = Some(Box::new(
            runbook_core::publish::prepare(
                "check",
                &req.files[0].source,
                &Default::default(),
                "rbv_01JABCDEFGHJKMNPQRSTVWXYZ1".parse().unwrap(),
            )
            .unwrap(),
        ));
        run(catalog.commit_git(
            ctx(),
            replay("update"),
            GitProjectCommand::Submit {
                submission: fixture::submission(&req),
                plan: Some(Box::new(plan)),
            },
            false,
            None,
        ))
        .unwrap();
        let other = catalog.clone();
        let detach = GitProjectCommand::Detach {
            runbook_id: id.clone(),
        };
        *hook.borrow_mut() = Some(Box::new(move || {
            run(other.commit_git(ctx(), replay("detach"), detach, false, None)).unwrap();
        }));
        assert_eq!(
            run(catalog.commit_git(ctx(), replay("approve-update"), decide(batch), false, None)),
            Err(GitStoreError::Conflict(git_error::BASE_CHANGED))
        );
        let facts = run(catalog.git_catalog_facts(&id)).unwrap();
        assert_eq!(facts.origin, RunbookOrigin::Ui);
        assert_eq!(facts.last_import, anchor);
        assert_eq!(count(&catalog, "SELECT count(*) FROM runbook_version"), 1);
        assert_eq!(
            count(&catalog, "SELECT count(*) FROM project_event_outbox"),
            1
        );
    }
    #[test]
    fn proposal_intent_recovers_an_older_merge_without_publishing_the_new_edit() {
        let (catalog, _) = catalog();
        run(catalog.commit_git(ctx(), replay("push"), submit(), false, None)).unwrap();
        run(catalog.commit_git(
            ctx(),
            replay("approve"),
            decide(fixture::BATCH),
            false,
            None,
        ))
        .unwrap();
        let id = fixture::RUNBOOK.parse().unwrap();
        let facts = run(catalog.git_catalog_facts(&id)).unwrap();
        let proposal_id: GitProposalId = fixture::PROPOSAL.parse().unwrap();
        let target = fixture::target();
        let propose = |expected_row_revision, source: String| {
            GitProjectCommand::Propose(Box::new(GitProposalWrite {
                proposal_id: proposal_id.clone(),
                supersedes_proposal_id: None,
                expected_row_revision,
                target: target.clone(),
                runbook: facts.clone(),
                base_version_id: facts.version_id.clone(),
                git_base: facts.last_import.clone(),
                source,
                dependencies: Vec::new(),
                summary: "Change the check".into(),
            }))
        };
        let first = fixture::SOURCE.replace("title: Check", "title: Pulled request");
        run(catalog.commit_git(
            ctx(),
            replay("propose"),
            propose(None, first.clone()),
            false,
            None,
        ))
        .unwrap();
        let delivered = GitDeliveryRevision {
            revision: 1,
            source_digest: git_digest(first.as_bytes()),
        };
        let intent = GitProjectCommand::Report {
            proposal_id: proposal_id.clone(),
            expected_row_revision: 1,
            request: GitProposalReportRequest {
                target: target.clone(),
                revision: 1,
                report: GitProposalReport::Intent {
                    delivery: delivered.clone(),
                },
            },
        };
        run(catalog.commit_git(ctx(), replay("intent"), intent, false, None)).unwrap();
        let edited = fixture::SOURCE.replace("title: Check", "title: New draft");
        let edit = run(catalog.commit_git(
            ctx(),
            replay("edit"),
            propose(Some(2), edited.clone()),
            false,
            None,
        ))
        .unwrap();
        assert_eq!(
            run(catalog.commit_git(
                ctx(),
                replay("edit"),
                GitProjectCommand::ProbeReplay,
                false,
                None
            ))
            .unwrap(),
            edit
        );
        let receipt = GitDeliveryReceipt {
            delivered,
            head_sha: "ca".repeat(20),
            pull_request: GitPullRequest {
                id: "12".into(),
                url: "https://github.com/example/runbooks/pull/12".into(),
            },
        };
        let mut req = fixture::request();
        req.merge_observations.push(GitMergeObservation {
            proposal_id: proposal_id.clone(),
            receipt: receipt.clone(),
            merge_sha: "db".repeat(20),
        });
        run(catalog.commit_git(
            ctx(),
            replay("observed"),
            GitProjectCommand::Submit {
                submission: fixture::submission(&req),
                plan: None,
            },
            false,
            None,
        ))
        .unwrap();
        let work = run(catalog.git_proposal(&id, &proposal_id)).unwrap();
        assert_eq!(work.source, edited);
        assert_eq!(work.proposal.revision, 2);
        assert_eq!(work.proposal.state, GitProposalState::Merged);
        assert_eq!(work.proposal.receipt, Some(receipt));
        assert_eq!(count(&catalog, "SELECT count(*) FROM git_sync_batch"), 1);
        assert_eq!(count(&catalog, "SELECT count(*) FROM runbook_version"), 1);
    }
}
