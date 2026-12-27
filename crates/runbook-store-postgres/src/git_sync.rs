//! Git lifecycle, catalog and durable replay share one native transaction.
use super::{PostgresAuthoring, PostgresAuthoringCatalog};
use crate::{
    PostgresExecutionStore, execution::READ_COMMITTED, publish::lock_project_catalog, rows::db,
};
use runbook_core::{
    StoreError,
    catalog::{RunbookOrigin, RunbookRecord, TenantScope},
    directory_operations::RequestReplay,
    git_sync::{storage::*, *},
};
use runbook_model::*;
use std::num::NonZeroU32;
use tokio_postgres::Client;

fn unavailable(_: impl std::fmt::Debug) -> GitStoreError {
    GitStoreError::Unavailable
}

fn sql_params(sql: &str) -> String {
    let mut parts = sql.split('?');
    let mut out = parts.next().unwrap_or_default().to_owned();
    for (i, rest) in parts.enumerate() {
        out.push_str(&format!("${}::text{rest}", i + 1));
    }
    out
}

struct Pg<'a> {
    c: &'a Client,
    scope: &'a TenantScope,
}

impl Pg<'_> {
    fn args(&self) -> rows::TextRow {
        vec![
            Some(self.scope.org_id.to_string()),
            Some(self.scope.project_id.to_string()),
        ]
    }

    async fn query(&self, sql: &str, args: rows::TextRow) -> GitResult<Vec<tokio_postgres::Row>> {
        use tokio_postgres::types::ToSql;
        let params: Vec<&(dyn ToSql + Sync)> = args.iter().map(|value| value as _).collect();
        self.c
            .query(&sql_params(sql), &params)
            .await
            .map_err(unavailable)
    }

    async fn write(&self, sql: &str, args: rows::TextRow) -> GitResult<()> {
        use tokio_postgres::types::ToSql;
        let params: Vec<&(dyn ToSql + Sync)> = args.iter().map(|value| value as _).collect();
        self.c
            .execute(&sql_params(sql), &params)
            .await
            .map_err(unavailable)?;
        Ok(())
    }

    async fn select<T: serde::de::DeserializeOwned>(
        &self,
        layout: &rows::RowLayout,
        filter: &str,
        extra: rows::TextRow,
    ) -> GitResult<Vec<T>> {
        let sql = format!(
            "SELECT {} FROM runbook.{} WHERE org_id=? AND project_id=? {filter}",
            layout.select(),
            layout.table
        );
        let mut args = self.args();
        args.extend(extra);
        self.query(&sql, args)
            .await?
            .into_iter()
            .map(|row| layout.decode((0..row.len()).map(|i| row.get(i)).collect()))
            .collect()
    }

    async fn upsert(
        &self,
        layout: &rows::RowLayout,
        value: &impl serde::Serialize,
    ) -> GitResult<()> {
        self.write(
            &layout.upsert("runbook."),
            layout.encode(value, self.scope)?,
        )
        .await
    }

    async fn items(&self, id: &GitBatchId) -> GitResult<Vec<Item>> {
        self.select(
            &rows::ITEM,
            "AND batch_id=? ORDER BY slug",
            vec![Some(id.to_string())],
        )
        .await
    }

    async fn review_dependencies(
        &self,
        candidates: Option<&GitDependencies>,
    ) -> GitResult<ReviewDependencies> {
        let variables = self
            .query(
                "SELECT body FROM runbook.project_variables WHERE org_id=? AND project_id=?",
                self.args(),
            )
            .await?
            .pop()
            .map(|row| serde_json::from_str(row.get(0)))
            .transpose()
            .map_err(unavailable)?
            .unwrap_or_default();
        let mut skills: Vec<_> = self
            .query(
                &format!(
                    "SELECT DISTINCT ON (name) {} FROM runbook.skill_version
             WHERE org_id=? AND project_id=? ORDER BY name, seq DESC",
                    crate::skills::COLUMNS
                ),
                self.args(),
            )
            .await?
            .iter()
            .map(crate::skills::skill_of)
            .collect::<Result<_, _>>()
            .map_err(unavailable)?;
        if let Some(candidates) = candidates {
            for candidate in candidates.skills.values() {
                skills.retain(|skill| skill.name != candidate.version.name);
                skills.push(candidate.version.clone());
            }
        }
        ReviewDependencies::new(variables, skills)
    }

    async fn candidates(&self, batch: &GitBatchId) -> GitResult<Option<GitDependencies>> {
        let mut args = self.args();
        args.push(Some(batch.to_string()));
        let Some(metadata) = self
            .query(
                "SELECT d.body FROM runbook.git_sync_dependencies d
            JOIN runbook.git_sync_batch b USING (org_id,project_id,batch_id)
            WHERE d.org_id=? AND d.project_id=? AND d.batch_id=? AND b.baseline_ref IS NOT NULL",
                args.clone(),
            )
            .await?
            .pop()
        else {
            return Ok(None);
        };
        let mut candidates: GitDependencies =
            crate::rows::decode(metadata.get(0)).map_err(unavailable)?;
        let blobs: std::collections::BTreeMap<String, Vec<u8>> = self.query(
            "SELECT digest,source FROM runbook.git_sync_dependency_blob WHERE org_id=? AND project_id=? AND batch_id=?",args
        ).await?.iter().map(|r| (r.get(0),r.get(1))).collect();
        for upload in candidates.functions.values_mut() {
            let digest = &upload.entry.version.digest;
            let bytes = blobs.get(digest).ok_or(GitStoreError::Unavailable)?;
            upload.source = runbook_core::function_store::verified_source(bytes.clone(), digest)
                .map_err(unavailable)?;
        }
        for upload in candidates.skills.values_mut() {
            for file in &upload.version.manifest.entries {
                let bytes = blobs.get(&file.sha256).ok_or(GitStoreError::Unavailable)?;
                if git_digest(bytes) != file.sha256 || bytes.len() as u64 != file.size {
                    return Err(GitStoreError::Unavailable);
                }
                upload.files.insert(file.path.clone(), bytes.clone());
            }
        }
        Ok(Some(candidates))
    }

    async fn stage_candidates(
        &self,
        batch: &GitBatchId,
        mut candidates: GitDependencies,
    ) -> GitResult<()> {
        let mut blobs = std::collections::BTreeMap::new();
        for upload in candidates.functions.values_mut() {
            let source = std::mem::take(&mut upload.source);
            blobs.insert(upload.entry.version.digest.clone(), source.into_bytes());
        }
        for upload in candidates.skills.values_mut() {
            for bytes in std::mem::take(&mut upload.files).into_values() {
                blobs.insert(git_digest(&bytes), bytes);
            }
        }
        let mut args = self.args();
        args.push(Some(batch.to_string()));
        args.push(Some(crate::rows::encode(&candidates).map_err(unavailable)?));
        self.write("INSERT INTO runbook.git_sync_dependencies (org_id,project_id,batch_id,body) VALUES (?,?,?,?)",args).await?;
        for (digest, bytes) in blobs {
            self.c.execute("INSERT INTO runbook.git_sync_dependency_blob (org_id,project_id,batch_id,digest,source) VALUES ($1,$2,$3,$4,$5)",
                &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&batch.as_str(),&digest,&bytes])
                .await.map_err(unavailable)?;
        }
        Ok(())
    }

    async fn candidate_heads_changed(&self, candidates: &GitDependencies) -> GitResult<bool> {
        if let Some(revision) = candidates.function_policy_revision {
            let live = crate::functions::policy(self.c, self.scope)
                .await
                .map_err(unavailable)?;
            if live.revision != revision {
                return Ok(true);
            }
        }
        for candidate in candidates.functions.values() {
            let head = crate::functions::head(self.c, self.scope, &candidate.entry.name)
                .await
                .map_err(unavailable)?;
            if head.map(|v| v.entry.version) != candidate.expected_head {
                return Ok(true);
            }
        }
        for candidate in candidates.skills.values() {
            let mut args = self.args();
            args.push(Some(candidate.version.name.clone()));
            let head = self.query("SELECT hash FROM runbook.skill_version WHERE org_id=? AND project_id=? AND name=? ORDER BY seq DESC LIMIT 1", args)
                .await?.pop().map(|r| r.get::<_, Vec<u8>>(0));
            if head.as_deref() != candidate.expected_head.as_ref().map(|h| h.as_slice()) {
                return Ok(true);
            }
        }
        Ok(false)
    }

    async fn dependencies_changed(&self, batch: &Batch, items: &[Item]) -> GitResult<bool> {
        let candidates = self.candidates(&batch.batch_id).await?;
        if let Some(candidates) = &candidates
            && self.candidate_heads_changed(candidates).await?
        {
            return Ok(true);
        }
        let dependencies = self.review_dependencies(candidates.as_ref()).await?;
        for item in items
            .iter()
            .filter(|item| item.action != GitSyncAction::Archive)
        {
            let snapshot = self.review_snapshot(item).await?;
            if !dependencies.matches(&snapshot)? {
                return Ok(true);
            }
            if candidates
                .as_ref()
                .is_some_and(|candidates| candidates.runtime_review)
            {
                let live = crate::functions::policy(self.c, self.scope)
                    .await
                    .map_err(unavailable)?;
                match crate::functions::check_runtime_snapshot(self.c, self.scope, &live, &snapshot)
                    .await
                {
                    Ok(()) => {}
                    Err(StoreError::InvalidBatch("function.review_stale")) => return Ok(true),
                    Err(StoreError::InvalidBatch(code)) => {
                        return Err(GitStoreError::Conflict(code));
                    }
                    Err(e) => return Err(unavailable(e)),
                }
            }
        }
        Ok(false)
    }

    async fn install_candidates(
        &self,
        store: &PostgresExecutionStore,
        batch: &Batch,
        candidates: &GitDependencies,
        now_ms: i64,
    ) -> GitResult<()> {
        if self.candidate_heads_changed(candidates).await? {
            return Err(GitStoreError::Conflict("git_sync.dependency_head_changed"));
        }
        for candidate in candidates.functions.values() {
            let mut candidate = candidate.clone();
            candidate.origin = runbook_core::function_store::FunctionOrigin::Git {
                batch_id: batch.batch_id.clone(),
                commit: batch.commit_sha.clone(),
            };
            crate::functions::install(self.c, self.scope, &candidate, now_ms)
                .await
                .map_err(unavailable)?;
        }
        for candidate in candidates.skills.values() {
            for bytes in candidate.files.values() {
                let key = snapshot_key(runbook_core::portable::sha256(bytes));
                crate::blob::insert_blob(self.c, self.scope, &key, bytes)
                    .await
                    .map_err(unavailable)?;
            }
            let version = &candidate.version;
            store
                .record_skill_in(self.c, version.clone())
                .await
                .map_err(unavailable)?;
            if !store
                .is_latest_skill_in(self.c, version)
                .await
                .map_err(unavailable)?
            {
                self.c.execute("UPDATE runbook.skill_version SET seq=DEFAULT WHERE org_id=$1 AND project_id=$2 AND name=$3 AND hash=$4",
                    &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&version.name,&version.hash.as_slice()])
                    .await.map_err(unavailable)?;
            }
        }
        Ok(())
    }

    async fn review_snapshot(&self, item: &Item) -> GitResult<Vec<u8>> {
        let key = crate::rows::encode(&review_snapshot_key(item)?).map_err(unavailable)?;
        crate::blob::read_bytes(self.c, self.scope, &key)
            .await
            .map_err(unavailable)?
            .ok_or(GitStoreError::Unavailable)
    }

    async fn batch(&self, id: &GitBatchId) -> GitResult<Batch> {
        self.select(&rows::BATCH, "AND batch_id=?", vec![Some(id.to_string())])
            .await?
            .pop()
            .ok_or(GitStoreError::NotFound)
    }

    async fn catalog(&self, lock: bool, id: Option<&RunbookId>) -> GitResult<Catalog> {
        let lock = if lock { " FOR UPDATE OF r" } else { "" };
        // Lock the rows before reading version/draft facts. A concurrent publisher
        // can finish while the lock query waits, so take a fresh statement snapshot.
        if !lock.is_empty() {
            self.query(&format!("SELECT r.runbook_id FROM runbook.runbook r WHERE r.org_id=? AND r.project_id=? ORDER BY r.runbook_id{lock}"),
                self.args()).await?;
        }
        let mut args = self.args();
        let filter = if let Some(id) = id {
            args.push(Some(id.to_string()));
            " AND r.runbook_id=?"
        } else {
            ""
        };
        let rows = self
            .query(
                &format!(
                    "SELECT r.runbook_id,r.slug,r.origin,r.archived,r.draft_revision,
             encode(sha256(r.draft_source),'hex'),r.git_import_anchor,r.git_detached,
             (SELECT v.version_id FROM runbook.runbook_version v WHERE v.runbook_id=r.runbook_id
              AND v.number IS NOT NULL ORDER BY v.number DESC LIMIT 1)
             FROM runbook.runbook r WHERE r.org_id=? AND r.project_id=?{filter}"
                ),
                args,
            )
            .await?;
        rows.into_iter()
            .map(|row| {
                let id: RunbookId = row.get::<_, &str>(0).parse().map_err(unavailable)?;
                let slug: String = row.get(1);
                let origin = crate::publish::origin_of(row.get(2)).map_err(unavailable)?;
                let archived = row.get(3);
                let version_id = row
                    .get::<_, Option<&str>>(8)
                    .map(str::parse)
                    .transpose()
                    .map_err(unavailable)?;
                Ok((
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
                            version_id,
                            draft_revision: u64::try_from(row.get::<_, i64>(4))
                                .map_err(unavailable)?,
                            draft_digest: row.get(5),
                            last_import: row
                                .get::<_, Option<&str>>(6)
                                .map(serde_json::from_str)
                                .transpose()
                                .map_err(unavailable)?,
                        },
                        detached: row.get::<_, bool>(7),
                    },
                ))
            })
            .collect()
    }

    async fn project(&self, command: Option<&GitProjectCommand>) -> GitResult<Project> {
        let policy = policy(self.c, &self.scope.org_id).await?;
        let catalog = self.catalog(command.is_some(), None).await?;
        let batches: Vec<Batch> = self
            .select(
                &rows::BATCH,
                &CURRENT_BATCHES.replace("{schema}", "runbook."),
                batch_lookup(command).into(),
            )
            .await?;
        let proposals: Vec<Proposal> = self
            .select(&rows::PROPOSAL, "AND terminal_at_ms IS NULL", vec![])
            .await?;
        let mut intents = IntentMap::new();
        if command.is_some() {
            for row in self
                .query(
                    "SELECT proposal_id,details FROM runbook.git_audit
                WHERE org_id=? AND project_id=? AND action='delivery_intent'",
                    self.args(),
                )
                .await?
            {
                let id = row.get::<_, &str>(0).parse().map_err(unavailable)?;
                let delivery: GitDeliveryRevision =
                    serde_json::from_str(row.get(1)).map_err(unavailable)?;
                intents.insert((id, delivery.revision), delivery.source_digest);
            }
        }
        Ok(Project {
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
        })
    }

    async fn receipt(&self, request: &RequestReplay) -> GitResult<Option<Receipt>> {
        let mut args = self.args();
        args.extend([
            Some(request.principal.clone()),
            Some(request.operation.clone()),
            Some(request.key.clone()),
        ]);
        let row = self
            .query(
                "SELECT receipt_payload_digest,receipt_result FROM runbook.git_audit
            WHERE org_id=? AND project_id=? AND action='replay_receipt' AND receipt_principal=?
            AND receipt_operation=? AND receipt_key=?",
                args,
            )
            .await?
            .pop();
        row.map(|row| {
            if row.get::<_, &str>(0) != payload_digest(request) {
                return Err(GitStoreError::IdempotencyKeyReused);
            }
            serde_json::from_str(row.get(1)).map_err(unavailable)
        })
        .transpose()
    }

    async fn result(&self, receipt: Receipt) -> GitResult<GitCommitResult> {
        let response = match receipt {
            Receipt::Response(response) => response,
            Receipt::Push(id) => self
                .batch(&id)
                .await?
                .response(&self.scope.project_id, &self.items(&id).await?),
        };
        Ok(GitCommitResult::Committed(response))
    }

    async fn write_receipt(
        &self,
        context: &GitMutationContext,
        replay: &RequestReplay,
        receipt: &Receipt,
    ) -> GitResult<()> {
        let mut args = self.args();
        args.extend([
            Some(context.actor.kind.clone()),
            Some(context.actor.id.clone()),
            Some(replay.principal.clone()),
            Some(replay.operation.clone()),
            Some(replay.key.clone()),
            Some(payload_digest(replay)),
            Some(serde_json::to_string(receipt).map_err(unavailable)?),
            Some(context.now_ms.to_string()),
        ]);
        self.write("INSERT INTO runbook.git_audit (org_id,project_id,actor_kind,actor_id,action,
            receipt_principal,receipt_operation,receipt_key,receipt_payload_digest,receipt_result,occurred_at_ms)
            VALUES (?,?,?,?,'replay_receipt',?,?,?,?,?,CAST(? AS BIGINT))",args).await
    }

    async fn audit(&self, context: &GitMutationContext, audit: Audit) -> GitResult<()> {
        let mut args = self.args();
        args.extend([
            Some(context.actor.kind.clone()),
            Some(context.actor.id.clone()),
            Some(audit.action.into()),
            audit.batch_id.map(|id| id.to_string()),
            audit.proposal_id.map(|id| id.to_string()),
            audit.runbook_id.map(|id| id.to_string()),
            audit.commit_sha,
            audit.branch,
            audit.disposition,
            audit.reason,
            audit.details.map(|v| v.to_string()),
            Some(context.now_ms.to_string()),
        ]);
        self.write(
            "INSERT INTO runbook.git_audit (org_id,project_id,actor_kind,actor_id,action,batch_id,
            proposal_id,runbook_id,commit_sha,branch,disposition,reason,details,occurred_at_ms)
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,CAST(? AS BIGINT))",
            args,
        )
        .await
    }

    async fn promote(
        &self,
        store: &PostgresExecutionStore,
        batch: &Batch,
        mut items: Vec<Item>,
        context: &GitMutationContext,
    ) -> GitResult<()> {
        review_items_complete(batch, &items)?;
        validate_intake_size(
            items.len(),
            0,
            items
                .iter()
                .filter_map(|item| item.source_ref.as_ref().map(String::len)),
        )?;
        let candidates = self.candidates(&batch.batch_id).await?;
        if let Some(candidates) = &candidates {
            self.install_candidates(
                store,
                batch,
                candidates,
                crate::functions::now(self.c).await.map_err(unavailable)?,
            )
            .await?;
        }
        for item in &mut items {
            let id = &item.planned_runbook_id;
            if item.action == GitSyncAction::Archive {
                store
                    .archive_git_in(self.c, id)
                    .await
                    .map_err(unavailable)?;
                continue;
            }
            let mut prepared =
                item.prepared(item.source_ref.clone().ok_or(GitStoreError::Unavailable)?)?;
            let bytes = self.review_snapshot(item).await?;
            if runbook_core::portable::sha256(&bytes) != prepared.snapshot_digest
                || bytes.len() as u64 != prepared.snapshot_size
            {
                return Err(GitStoreError::Unavailable);
            }
            prepared.publication = Some((
                format!("{}:{}", context.actor.kind, context.actor.id),
                context.now_ms,
            ));
            prepared.snapshot = bytes.clone();
            prepared.function_policy_revision =
                candidates.as_ref().and_then(|c| c.function_policy_revision);
            if item.action == GitSyncAction::Create {
                store
                    .create_runbook_in(
                        self.c,
                        RunbookRecord {
                            runbook_id: id.clone(),
                            slug: item.slug.clone(),
                            origin: RunbookOrigin::Git,
                            archived: false,
                        },
                        prepared.source.clone(),
                    )
                    .await
                    .map_err(unavailable)?;
            }
            let refresh = item
                .expected_catalog
                .as_ref()
                .is_none_or(|facts| refresh_draft(&facts.draft_digest, item));
            let anchor = item.anchor(batch)?;
            let fresh = prepared.version_id.clone();
            let digest = prepared.snapshot_digest;
            let view = store
                .publish_git_guarded_in(
                    self.c,
                    id,
                    prepared,
                    (batch.branch.clone(), batch.commit_sha.clone()),
                    Some((&anchor, refresh)),
                )
                .await
                .map_err(|e| match e {
                    StoreError::InvalidBatch(
                        code @ ("slack_trigger.overlap" | "slack_app.unavailable"),
                    ) => GitStoreError::Conflict(code),
                    _ => GitStoreError::Unavailable,
                })?;
            if view.runbook_version_id == fresh {
                crate::blob::insert_blob(self.c, self.scope, &snapshot_key(digest), &bytes)
                    .await
                    .map_err(unavailable)?;
            }
            item.published_version_id = Some(view.runbook_version_id);
            item.published_version_number = Some(view.runbook_version.get());
            self.upsert(&rows::ITEM, item).await?;
        }
        Ok(())
    }
}

async fn policy(c: &Client, org: &OrganizationId) -> GitResult<GitPublishPolicyView> {
    let row = c
        .query_opt(
            "SELECT mode,revision FROM runbook.git_publish_policy WHERE org_id=$1",
            &[&org.as_str()],
        )
        .await
        .map_err(unavailable)?;
    row.map(|row| {
        Ok(GitPublishPolicyView {
            mode: match row.get::<_, &str>(0) {
                "required" => GitPublishMode::Required,
                "off" => GitPublishMode::Off,
                _ => return Err(GitStoreError::Unavailable),
            },
            revision: u64::try_from(row.get::<_, i64>(1)).map_err(unavailable)?,
        })
    })
    .transpose()
    .map(|p| p.unwrap_or_default())
}

async fn authorize(c: &Client, org: &OrganizationId, revision: u64) -> GitResult<()> {
    let row = c
        .query_opt(
            "SELECT revision FROM runbook.directory_revision WHERE org_id=$1 FOR UPDATE",
            &[&org.as_str()],
        )
        .await
        .map_err(unavailable)?
        .ok_or(GitStoreError::NotFound)?;
    if u64::try_from(row.get::<_, i64>(0)).map_err(unavailable)? != revision {
        return Err(GitStoreError::DirectoryChanged);
    }
    Ok(())
}

impl GitSyncFactory for PostgresAuthoring {}

impl GitPolicyStore for PostgresAuthoring {
    async fn git_policy(&self, org: &OrganizationId) -> GitResult<GitPublishPolicyView> {
        let c = self.pool.get().await.map_err(unavailable)?;
        policy(c.client(), org).await
    }

    async fn set_git_policy(
        &self,
        org: &OrganizationId,
        context: GitMutationContext,
        expected_revision: u64,
        mode: GitPublishMode,
    ) -> GitResult<GitPublishPolicyView> {
        let mut conn = self.pool.get().await.map_err(unavailable)?;
        conn.begin(READ_COMMITTED).await.map_err(unavailable)?;
        let c = conn.client();
        let result = async {
            authorize(c, org, context.directory_revision).await?;
            let current = policy(c, org).await?;
            if current.revision != expected_revision { return Err(GitStoreError::PreconditionFailed) }
            let revision = i64::try_from(current.revision + 1).map_err(unavailable)?;
            c.execute("INSERT INTO runbook.git_publish_policy(org_id,mode,revision,changed_by,changed_at_ms)
                VALUES ($1,$2,$3,$4,$5) ON CONFLICT(org_id) DO UPDATE SET mode=excluded.mode,revision=excluded.revision,
                changed_by=excluded.changed_by,changed_at_ms=excluded.changed_at_ms",
                &[&org.as_str(),&label(&mode),&revision,&context.actor.id,&context.now_ms]).await.map_err(unavailable)?;
            c.execute("INSERT INTO runbook.git_audit(org_id,actor_kind,actor_id,action,disposition,occurred_at_ms,details)
                VALUES($1,$2,$3,'policy_changed',$4,$5,$6)",
                &[&org.as_str(),&context.actor.kind,&context.actor.id,&label(&mode),&context.now_ms,
                    &serde_json::json!({"revision": revision}).to_string()]).await.map_err(unavailable)?;
            Ok(GitPublishPolicyView { mode, revision: revision as u64 })
        }.await;
        if result.is_ok() {
            conn.commit().await.map_err(unavailable)?;
        } else {
            conn.rollback().await;
        }
        result
    }
}

impl PostgresAuthoringCatalog {
    async fn read_git<T>(&self, read: impl AsyncFnOnce(Pg<'_>) -> GitResult<T>) -> GitResult<T> {
        self.store
            .transaction(crate::execution::SNAPSHOT_READ, async |c| {
                Ok(read(Pg {
                    c,
                    scope: &self.store.scope,
                })
                .await)
            })
            .await
            .map_err(unavailable)?
    }
}

impl GitSyncStore for PostgresAuthoringCatalog {
    async fn git_catalog_facts(&self, id: &RunbookId) -> GitResult<GitCatalogFacts> {
        self.read_git(async |pg| {
            pg.catalog(false, Some(id))
                .await?
                .into_values()
                .find(|r| &r.facts.runbook_id == id)
                .map(|r| r.facts)
                .ok_or(GitStoreError::NotFound)
        })
        .await
    }
    async fn git_folder_baseline(
        &self,
        ids: &[RunbookId],
    ) -> GitResult<std::collections::BTreeMap<RunbookId, GitBaselineEntry>> {
        if ids.is_empty() {
            return Ok(std::collections::BTreeMap::new());
        }
        self.read_git(async |pg| {
            let mut facts: std::collections::BTreeMap<_, _> = pg.catalog(false, None).await?
                .into_values().map(|row| (row.facts.runbook_id.clone(), row.facts)).collect();
            let selected: Vec<_> = ids.iter()
                .map(|id| facts.remove(id).ok_or(GitStoreError::Conflict(git_error::BASE_CHANGED)))
                .collect::<GitResult<_>>()?;
            let mut args = pg.args();
            args.push(Some(serde_json::to_string(&selected.iter()
                .map(|facts| (&facts.runbook_id, &facts.version_id, facts.draft_revision as i64))
                .collect::<Vec<_>>()).map_err(unavailable)?));
            let rows = pg.query(
                "WITH scoped AS (SELECT * FROM runbook.runbook WHERE org_id=? AND project_id=?)
                 SELECT r.runbook_id, v.semantic_hash, v.source, r.draft_source, imported.source_ref
                 FROM scoped r JOIN json_array_elements((?)::json) j ON r.runbook_id=j->>0
                 LEFT JOIN runbook.runbook_version v ON v.runbook_id=r.runbook_id AND v.version_id=j->>1
                 LEFT JOIN LATERAL (
                    SELECT i.source_ref FROM runbook.git_sync_item i
                    WHERE i.org_id=r.org_id AND i.project_id=r.project_id
                      AND i.raw_digest=(r.git_import_anchor::json->>'source_digest')
                      AND i.source_ref IS NOT NULL LIMIT 1
                 ) imported ON r.git_import_anchor IS NOT NULL
                 WHERE r.draft_revision=(j->>2)::bigint AND v.version_id IS NOT DISTINCT FROM j->>1",
                args,
            ).await?;
            let mut rows: std::collections::BTreeMap<_, _> = rows.into_iter()
                .map(|row| Ok((row.get::<_, &str>(0).parse::<RunbookId>().map_err(unavailable)?, row)))
                .collect::<GitResult<_>>()?;
            let mut baseline = std::collections::BTreeMap::new();
            for facts in selected {
                let row = rows.remove(&facts.runbook_id)
                    .ok_or(GitStoreError::Conflict(git_error::BASE_CHANGED))?;
                let semantic_hash = row.get::<_, Option<Vec<u8>>>(1)
                    .map(|hash| hash.try_into().map_err(unavailable)).transpose()?;
                let source = if let Some(anchor) = &facts.last_import {
                    let source: String = row.get::<_, Option<String>>(4).ok_or(GitStoreError::Unavailable)?;
                    if git_digest(source.as_bytes()) != anchor.source_digest {
                        return Err(GitStoreError::Unavailable);
                    }
                    source
                } else if let Some(source) = row.get(2) {
                    source
                } else {
                    crate::publish::decode_draft_source(row.get(3)).map_err(unavailable)?
                };
                baseline.insert(facts.runbook_id.clone(), GitBaselineEntry { facts, semantic_hash, source });
            }
            Ok(baseline)
        }).await
    }

    async fn git_import_source(&self, anchor: &GitImportAnchor) -> GitResult<String> {
        self.read_git(async |pg| {
            let mut args = pg.args();
            args.push(Some(anchor.source_digest.clone()));
            let row = pg.query("SELECT source_ref FROM runbook.git_sync_item WHERE org_id=? AND project_id=? AND raw_digest=? AND source_ref IS NOT NULL LIMIT 1",args).await?
                .pop().ok_or(GitStoreError::NotFound)?;
            let source: String = row.get(0);
            if git_digest(source.as_bytes()) != anchor.source_digest { return Err(GitStoreError::Unavailable) }
            Ok(source)
        }).await
    }
    async fn git_status(&self, query: &GitStatusQuery) -> GitResult<GitStatusView> {
        self.read_git(async |pg| pg.project(None).await?.status(query, pg.scope))
            .await
    }
    async fn git_reviews(&self, page: &GitPage) -> GitResult<DirectoryPage<GitReviewSummary>> {
        self.read_git(async |pg| {
            let cutoff = review_cutoff(pg.scope,page)?;
            let batches: Vec<Batch> = pg.select(&rows::BATCH, "AND (state='pending' OR revision>1)
                AND acceptance_order<CAST(? AS BIGINT) ORDER BY acceptance_order DESC LIMIT CAST(? AS BIGINT)",
                vec![Some(cutoff.to_string()),Some((page.limit.get().min(100)+1).to_string())]).await?;
            let project = Project {
                batches: batches.into_iter().map(|b|(b.batch_id.clone(),b)).collect(),
                catalog: pg.catalog(false, None).await?,
                policy: policy(pg.c,&pg.scope.org_id).await?,
                ..Project::default()
            };
            project.reviews(pg.scope,page)
        }).await
    }
    async fn git_review(&self, id: &GitBatchId) -> GitResult<GitReviewView> {
        self.read_git(async |pg| {
            let b = pg.batch(id).await?;
            let mut view = b.view(&pg.scope.project_id, &pg.items(id).await?);
            view.review.supersede_cause = view.review.supersede_cause.or(stale(
                &b,
                policy(pg.c, &pg.scope.org_id).await?,
                &pg.catalog(false, None).await?,
            ));
            Ok(view)
        })
        .await
    }
    async fn git_review_item(&self, id: &GitBatchId, slug: &str) -> GitResult<GitReviewItemView> {
        self.read_git(async |pg| {
            let b = pg.batch(id).await?;
            let item: Item = pg
                .select(
                    &rows::ITEM,
                    "AND batch_id=? AND slug=?",
                    vec![Some(id.to_string()), Some(slug.into())],
                )
                .await?
                .pop()
                .ok_or(GitStoreError::NotFound)?;
            if b.baseline_ref.is_none() {
                return Err(GitStoreError::BodiesExpired);
            }
            Ok(item.detail(
                b.state,
                item.baseline_source_ref.clone(),
                item.source_ref.clone(),
            ))
        })
        .await
    }
    async fn git_proposal(
        &self,
        runbook_id: &RunbookId,
        id: &GitProposalId,
    ) -> GitResult<GitProposalWork> {
        self.read_git(async |pg| {
            let p: Proposal = pg
                .select(
                    &rows::PROPOSAL,
                    "AND proposal_id=? AND runbook_id=?",
                    vec![Some(id.to_string()), Some(runbook_id.to_string())],
                )
                .await?
                .pop()
                .ok_or(GitStoreError::NotFound)?;
            let slug = pg
                .catalog(false, None)
                .await?
                .into_values()
                .find(|r| &r.record.runbook_id == runbook_id)
                .ok_or(GitStoreError::NotFound)?
                .record
                .slug;
            let proposal = p.view(&slug);
            let body = ProposalBody::decode(
                p.source_ref.ok_or(GitStoreError::BodiesExpired)?,
                &proposal.source_digest,
            )?;
            Ok(GitProposalWork {
                proposal,
                source: body.source,
                dependencies: body.dependencies,
            })
        })
        .await
    }
    async fn git_proposals(
        &self,
        target: &GitTarget,
        page: &GitPage,
    ) -> GitResult<DirectoryPage<GitProposalWork>> {
        self.read_git(async |pg| {
            let project = pg.project(None).await?;
            let page = project.proposals(pg.scope, target, page)?;
            Ok(DirectoryPage {
                items: page
                    .items
                    .into_iter()
                    .map(|proposal| {
                        let source = project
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
                    .collect::<GitResult<_>>()?,
                next_cursor: page.next_cursor,
            })
        })
        .await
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
        batch: &GitBatchId,
    ) -> GitResult<Option<GitDependencies>> {
        self.read_git(async |pg| pg.candidates(batch).await).await
    }
}

impl PostgresAuthoringCatalog {
    async fn commit_git_in(
        &self,
        context: GitMutationContext,
        replay: RequestReplay,
        command: GitProjectCommand,
        dependencies: Option<GitDependencies>,
    ) -> GitResult<GitCommitResult> {
        let store = &self.store;
        // Nested result distinguishes a stale review that was committed from
        // failures that must roll the entire transaction back.
        let error = std::cell::Cell::new(GitStoreError::Unavailable);
        let rollback = |e| {
            error.set(e);
            StoreError::Backend("git_sync.rollback")
        };
        store.transaction(READ_COMMITTED, async |c| {
            let pg = Pg { c, scope: &store.scope };
            authorize(c,&store.scope.org_id,context.directory_revision).await.map_err(rollback)?;
            let active = c.query_opt("SELECT archived FROM runbook.project WHERE org_id=$1 AND project_id=$2 FOR UPDATE",
                &[&store.scope.org_id.as_str(),&store.scope.project_id.as_str()]).await.map_err(db)?;
            match active.map(|r| r.get::<_,bool>(0)) {
                None => return Err(rollback(GitStoreError::NotFound)),
                Some(true) => return Err(rollback(GitStoreError::Conflict("project.archived"))),
                Some(false) => {}
            }
            lock_project_catalog(c,&store.scope).await?;
            if let Some(receipt) = pg.receipt(&replay).await.map_err(rollback)? {
                // A replay may carry newly recovered merge observations.
                if let (Receipt::Push(batch), GitProjectCommand::Submit { submission, .. }) = (&receipt, &command)
                    && !submission.merge_observations.is_empty() {
                    let mut project = pg.project(Some(&command)).await.map_err(rollback)?;
                    if !project.batches.contains_key(batch) {
                        project.batches.insert(batch.clone(), pg.batch(batch).await.map_err(rollback)?);
                    }
                    let m = project.observe_replay(submission, batch, context.now_ms);
                    for proposal in m.proposals { pg.upsert(&rows::PROPOSAL,&proposal).await.map_err(rollback)?; }
                    for audit in m.audit { pg.audit(&context,audit).await.map_err(rollback)?; }
                }
                return Ok(pg.result(receipt).await);
            }
            let mut project = pg.project(Some(&command)).await.map_err(rollback)?;
            let selected = match &command {
                GitProjectCommand::Propose(write) => Some(&write.proposal_id),
                GitProjectCommand::Report { proposal_id, .. } | GitProjectCommand::CancelProposal { proposal_id, .. } => Some(proposal_id),
                _ => None,
            };
            if let Some(id) = selected
                && !project.proposals.contains_key(id) {
                let found: Vec<Proposal> = pg.select(&rows::PROPOSAL,"AND proposal_id=?",vec![Some(id.to_string())]).await.map_err(rollback)?;
                project.proposals.extend(found.into_iter().map(|p| (p.proposal_id.clone(),p)));
            }
            let dependencies_changed = if let Some(batch) = project.pending_dependency_check(&command) {
                let unresolved = pg.candidates(&batch.batch_id).await.map_err(rollback)?
                    .is_some_and(|candidate| !candidate.blockers.is_empty());
                if unresolved {
                    matches!(&command, GitProjectCommand::Submit { submission, .. }
                        if submission.retry_batch_id.as_ref() == Some(&batch.batch_id))
                } else {
                    let items = pg.items(&batch.batch_id).await.map_err(rollback)?;
                    pg.dependencies_changed(batch,&items).await.map_err(rollback)?
                }
            } else {
                false
            };
            let mut m = project.plan(&context, command, &store.scope.project_id, dependencies_changed).map_err(rollback)?;
            let mut approval_items = Vec::new();
            if let Effect::Promote(batch) = &m.effect {
                if pg.candidates(&batch.batch_id).await.map_err(rollback)?
                    .is_some_and(|candidate| !candidate.blockers.is_empty()) {
                    return Err(rollback(GitStoreError::Conflict("function.git_review_requires_pins")));
                }
                approval_items = pg.items(&batch.batch_id).await.map_err(rollback)?;
                if pg.dependencies_changed(batch,&approval_items).await.map_err(rollback)? {
                    m = Mutation::stale_decision(&project.batches[&batch.batch_id], GitSupersedeCause::CatalogChanged, context.now_ms);
                }
            }
            for batch in &m.batches { pg.upsert(&rows::BATCH,batch).await.map_err(rollback)?; }
            match m.effect {
                Effect::None => {}
                Effect::Stage(batch, plan) => {
                    if let Some(dependencies) = dependencies {
                        dependencies.validate_plan(&plan).map_err(rollback)?;
                        if pg.candidate_heads_changed(&dependencies).await.map_err(rollback)? {
                            return Err(rollback(GitStoreError::Conflict("git_sync.dependency_head_changed")));
                        }
                        pg.stage_candidates(&batch.batch_id,dependencies).await.map_err(rollback)?;
                    } else if batch.manifest_ref.as_ref().is_some_and(|m| m.dependency_digest.is_some())
                        || plan.items.iter().filter_map(|i| i.publication.as_ref()).any(|p| {
                            runbook_core::function_store::is_function_publication(&p.source)
                        }) {
                        return Err(rollback(GitStoreError::Invalid("git_sync.dependencies_required")));
                    }

                    let mut items = Vec::with_capacity(plan.items.len());
                    for planned in &plan.items {
                        let publication = planned.publication.as_deref();
                        let item = Item::new(&batch, planned, publication.map(|p|p.source.clone()), planned.baseline_source.clone());
                        if let Some(p) = publication.filter(|p| !p.snapshot.is_empty()) {
                            if runbook_core::portable::sha256(&p.snapshot) != p.snapshot_digest || p.snapshot.len() as u64 != p.snapshot_size {
                                return Err(rollback(GitStoreError::Unavailable));
                            }
                            let key = review_snapshot_key(&item).map_err(rollback)?;
                            if !crate::blob::insert_blob(c,&store.scope,&key,&p.snapshot).await? {
                                return Err(rollback(GitStoreError::Unavailable));
                            }
                        }
                        items.push(item);
                    }
                    if batch.state == GitSyncState::Pending {
                        for item in &items { pg.upsert(&rows::ITEM,item).await.map_err(rollback)?; }
                    } else {
                        pg.promote(store,&batch,items,&context).await.map_err(rollback)?;
                    }
                }
                Effect::Promote(batch) => {
                    pg.promote(store,&batch,approval_items,&context).await.map_err(rollback)?;
                }
                Effect::Detach(id) => {
                    let mut args = pg.args();
                    args.push(Some(id.to_string()));
                    pg.write("UPDATE runbook.runbook SET origin='ui',git_detached=TRUE WHERE org_id=? AND project_id=? AND runbook_id=?",args).await.map_err(rollback)?;
                }
                Effect::ProposalSource(id, source) => {
                    let p = m.proposals.iter_mut().find(|p| p.proposal_id == id).ok_or_else(|| rollback(GitStoreError::Unavailable))?;
                    p.source_ref = Some(source.encode().map_err(rollback)?);
                }
            }
            for proposal in m.proposals { pg.upsert(&rows::PROPOSAL,&proposal).await.map_err(rollback)?; }
            for audit in m.audit { pg.audit(&context,audit).await.map_err(rollback)?; }
            if self.fail.replace(false) { return Err(rollback(GitStoreError::Unavailable)); }
            if let Some(conflict) = m.conflict { return Ok(Err(conflict)); }
            let Some(receipt) = m.receipt else { return Ok(Ok(GitCommitResult::PlanRequired)); };
            pg.write_receipt(&context,&replay,&receipt).await.map_err(rollback)?;
            Ok(pg.result(receipt).await)
        }).await.map_err(|_| error.get())?
    }
}

impl GitRetentionStore for PostgresAuthoring {
    async fn expire_git_bodies(&self, now_ms: i64, limit: NonZeroU32) -> GitResult<u32> {
        let c = self.pool.get().await.map_err(unavailable)?;
        expire_bodies(c.client(), now_ms, limit).await
    }
}

pub(crate) async fn expire_bodies(c: &Client, now_ms: i64, limit: NonZeroU32) -> GitResult<u32> {
    // Keep the anchor's raw bytes after the review itself expires. A
    // later sweep releases the pin as soon as no anchor refers to it.
    let row = c.query_one(
            "WITH due AS (
                SELECT org_id,project_id,batch_id FROM runbook.git_sync_batch
                WHERE bodies_expire_at_ms <= $1 AND baseline_ref IS NOT NULL
                ORDER BY bodies_expire_at_ms LIMIT $2 FOR UPDATE SKIP LOCKED
             ), dependencies AS (
                DELETE FROM runbook.git_sync_dependencies d USING due
                WHERE (d.org_id,d.project_id,d.batch_id)=(due.org_id,due.project_id,due.batch_id)
             ), snapshots AS (
                DELETE FROM runbook.blob blob USING runbook.git_sync_item i,due
                WHERE (i.org_id,i.project_id,i.batch_id)=(due.org_id,due.project_id,due.batch_id)
                  AND (blob.org_id,blob.project_id)=(i.org_id,i.project_id)
                  AND blob.hash=sha256(convert_to('git-review-snapshot-v1/'||i.batch_id||'/'||i.item_id||'/'||i.snapshot_digest,'UTF8'))
             ), items AS (
                UPDATE runbook.git_sync_item i SET baseline_source_ref=NULL,pins=NULL,expected_catalog=NULL,
                source_ref=CASE WHEN EXISTS (SELECT 1 FROM runbook.runbook r WHERE r.org_id=i.org_id AND r.project_id=i.project_id
                    AND r.git_import_anchor::jsonb->>'source_digest'=i.raw_digest) THEN i.source_ref ELSE NULL END
                FROM due WHERE (i.org_id,i.project_id,i.batch_id)=(due.org_id,due.project_id,due.batch_id)
             ), batches AS (
                UPDATE runbook.git_sync_batch b SET manifest_ref=NULL,baseline_ref=NULL,bodies_expire_at_ms=NULL FROM due
                WHERE (b.org_id,b.project_id,b.batch_id)=(due.org_id,due.project_id,due.batch_id) RETURNING 1
             ), proposals_due AS (
                SELECT org_id,project_id,proposal_id FROM runbook.git_proposal
                WHERE bodies_expire_at_ms <= $1 AND source_ref IS NOT NULL
                ORDER BY bodies_expire_at_ms LIMIT GREATEST(0,$2-(SELECT count(*) FROM due)) FOR UPDATE SKIP LOCKED
             ), proposals AS (
                UPDATE runbook.git_proposal p SET source_ref=NULL,bodies_expire_at_ms=NULL FROM proposals_due
                WHERE (p.org_id,p.project_id,p.proposal_id)=(proposals_due.org_id,proposals_due.project_id,proposals_due.proposal_id) RETURNING 1
             ) SELECT (SELECT count(*) FROM batches)+(SELECT count(*) FROM proposals)",
             &[&now_ms,&i64::from(limit.get())]).await.map_err(unavailable)?;
    c.execute(
        "WITH obsolete AS (
            SELECT i.org_id,i.project_id,i.batch_id,i.slug FROM runbook.git_sync_item i
            JOIN runbook.git_sync_batch b USING (org_id,project_id,batch_id)
            WHERE b.baseline_ref IS NULL AND i.source_ref IS NOT NULL
              AND NOT EXISTS (SELECT 1 FROM runbook.runbook r WHERE r.org_id=i.org_id AND r.project_id=i.project_id
                    AND r.git_import_anchor::jsonb->>'source_digest'=i.raw_digest)
            ORDER BY b.acceptance_order LIMIT $1 FOR UPDATE OF i SKIP LOCKED
         ) UPDATE runbook.git_sync_item i SET source_ref=NULL FROM obsolete o
           WHERE (i.org_id,i.project_id,i.batch_id,i.slug)=(o.org_id,o.project_id,o.batch_id,o.slug)",
        &[&i64::from(limit.get())],
    ).await.map_err(unavailable)?;
    u32::try_from(row.get::<_, i64>(0)).map_err(unavailable)
}
