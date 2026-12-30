//! B2a.4 RunStore on PostgreSQL: complete per-run export slices, atomic
//! deletion leaving only a tombstone, and UTC-day finished listing.
use crate::{
    PostgresExecutionStore, catalog,
    execution::{Head, READ_COMMITTED, SNAPSHOT_READ, read_stored},
    rows::{connection, db, decode, encode, uint},
};
use runbook_core::{
    StoreError, WriteStage,
    blob::BlobKey,
    catalog::{Admission, RunCatalogSlice, TenantScope},
    retention::{ExecutionSlice, RunStore, Tombstone, WorkState},
    work_queue::WorkLease,
};
use runbook_model::{ExecutionId, ExecutionStatus, RunbookId};
use tokio_postgres::Client;

fn finished(status: ExecutionStatus) -> bool {
    matches!(
        status,
        ExecutionStatus::Succeeded | ExecutionStatus::Failed | ExecutionStatus::Cancelled
    )
}

/// Tombstoned executions reject commits and admissions from then on.
pub(crate) async fn tombstoned(c: &Client, id: &ExecutionId) -> Result<bool, StoreError> {
    c.query_one(
        "SELECT EXISTS (SELECT 1 FROM runbook.tombstone WHERE execution_id = $1)",
        &[&id.as_str()],
    )
    .await
    .map(|row| row.get(0))
    .map_err(db)
}

/// Head row for this tenant inside the caller's transaction, as in load().
async fn scoped_head(
    c: &Client,
    scope: &TenantScope,
    id: &ExecutionId,
) -> Result<Head, StoreError> {
    let row = c
        .query_opt(
            "SELECT e.revision, e.projection FROM runbook.execution e \
             JOIN runbook.execution_owner o USING (execution_id) \
             WHERE e.execution_id = $1 AND o.org_id = $2 AND o.project_id = $3",
            &[
                &id.as_str(),
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
            ],
        )
        .await
        .map_err(db)?
        .ok_or(StoreError::NotFound)?;
    Ok(Head {
        revision: uint(row.get(0))?,
        projection: decode(row.get(1))?,
    })
}

/// One run's complete slice inside the caller's snapshot, open or finished
/// (the D3 project archive exports open runs; B2.4 retention refuses them).
pub(crate) async fn read_slice(
    c: &Client,
    scope: &TenantScope,
    id: &ExecutionId,
) -> Result<ExecutionSlice, StoreError> {
    if catalog::owner(c, id).await?.as_ref() != Some(scope) {
        return Err(StoreError::NotFound);
    }
    let run = read_stored(c, scoped_head(c, scope, id).await?).await?;
    let summary = c
        .query_opt(
            "SELECT body FROM runbook.run_summary WHERE execution_id = $1",
            &[&id.as_str()],
        )
        .await
        .map_err(db)?
        .map(|row| decode(row.get(0)))
        .transpose()?;
    let mut assignments = Vec::new();
    for row in c
        .query(
            "SELECT body FROM runbook.assignment \
             WHERE execution_id = $1 ORDER BY ordinal",
            &[&id.as_str()],
        )
        .await
        .map_err(db)?
    {
        assignments.push(decode(row.get(0))?);
    }
    let admission = c
        .query_opt(
            "SELECT request, state, admitted_at_ms FROM runbook.admission WHERE execution_id = $1",
            &[&id.as_str()],
        )
        .await
        .map_err(db)?
        .map(|row| {
            Ok((
                decode(row.get(0))?,
                Admission {
                    execution_id: id.clone(),
                    state: catalog::state_of(row.get(1))?,
                    admitted_at_ms: row.get(2),
                },
            ))
        })
        .transpose()?;
    let mut work = Vec::new();
    for row in c
        .query(
            "SELECT body, acknowledged FROM runbook.work_lease \
             WHERE org_id = $1 AND project_id = $2 AND execution_id = $3",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &id.as_str(),
            ],
        )
        .await
        .map_err(db)?
    {
        let lease: WorkLease = decode(row.get(0))?;
        work.push(WorkState {
            lease,
            acknowledged: row.get(1),
        });
    }
    work.sort_by(|a, b| a.lease.id.cmp(&b.lease.id));
    let mut blob_keys = Vec::new();
    for row in c
        .query(
            "SELECT name FROM runbook.blob \
             WHERE org_id = $1 AND project_id = $2 AND execution_id = $3",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &id.as_str(),
            ],
        )
        .await
        .map_err(db)?
    {
        blob_keys.push(BlobKey::Execution {
            execution_id: id.clone(),
            name: row.get(0),
        });
    }
    blob_keys.sort();
    Ok(ExecutionSlice {
        discussion: crate::comments::export(c, id).await?,
        scope: scope.clone(),
        actor_replays: crate::actor_replay::export(c, id).await?,
        run,
        catalog: RunCatalogSlice {
            summary,
            assignments,
            admission,
        },
        work,
        blob_keys,
    })
}

/// A run's tombstone, if any: the tombstone itself when it is in `scope`,
/// NotFound when another tenant's.
async fn existing_tombstone(
    c: &Client,
    scope: &TenantScope,
    id: &ExecutionId,
) -> Result<Option<Result<Tombstone, StoreError>>, StoreError> {
    let Some(row) = c
        .query_opt(
            "SELECT body FROM runbook.tombstone WHERE execution_id = $1",
            &[&id.as_str()],
        )
        .await
        .map_err(db)?
    else {
        return Ok(None);
    };
    let existing: Tombstone = decode(row.get(0))?;
    Ok(Some(if &existing.scope == scope {
        Ok(existing)
    } else {
        Err(StoreError::NotFound)
    }))
}

impl RunStore for PostgresExecutionStore {
    async fn export_execution(&self, id: &ExecutionId) -> Result<ExecutionSlice, StoreError> {
        self.transaction(SNAPSHOT_READ, async |c| {
            if crate::draft_test::check(c, id).await? {
                return Err(StoreError::InvalidBatch("test.report_unavailable"));
            }
            if c.query_opt(
                "SELECT FROM runbook.slack_undecided WHERE execution_id=$1",
                &[&id.as_str()],
            )
            .await
            .map_err(db)?
            .is_some()
            {
                return Err(StoreError::InvalidBatch("store.execution_open"));
            }
            let slice = read_slice(c, &self.scope, id).await?;
            if !finished(slice.run.projection.status) {
                return Err(StoreError::InvalidBatch("store.execution_open"));
            }
            Ok(slice)
        })
        .await
    }

    async fn delete_execution(
        &self,
        id: &ExecutionId,
        reason: &str,
    ) -> Result<Tombstone, StoreError> {
        if reason.trim().is_empty() {
            return Err(StoreError::InvalidBatch("store.deletion_reason_required"));
        }
        // Fetch immutable input before locking the head. Missing or slow
        // object storage must not prevent a person from deleting a run.
        let silent = reason == crate::slack_replies::SILENT_REASON;
        let retention = reason == runbook_core::archives::RETENTION_REASON;
        let seed = if retention {
            None
        } else {
            tokio::time::timeout(std::time::Duration::from_secs(5), self.analytics_seed(id))
                .await
                .ok()
                .and_then(Result::ok)
        };
        let mut conn = self.pool.get().await.map_err(connection)?;
        conn.begin(READ_COMMITTED).await.map_err(db)?;
        let result = async {
            let c = conn.client();
            if let Some(existing) = existing_tombstone(c, &self.scope, id).await? {
                // A single-run deletion of a run retention already deleted
                // takes it out of its file too (never a silent no-op).
                if let Ok(tombstone) = &existing
                    && tombstone.reason == runbook_core::archives::RETENTION_REASON
                    && !retention && !silent
                {
                    // A concurrent single-run deletion that took the
                    // tombstone first: return its tombstone, as a repeat
                    // deletion does.
                    return match crate::archives::purge_retained(c, &self.scope, id, reason).await?
                    {
                        Some(tombstone) => Ok(tombstone),
                        None => existing_tombstone(c, &self.scope, id)
                            .await?
                            .unwrap_or(Err(StoreError::NotFound)),
                    };
                }
                return existing;
            }
            if catalog::owner(c, id).await?.as_ref() != Some(&self.scope) {
                return Err(StoreError::NotFound);
            }
            // Lock the head so a concurrent commit cannot interleave.
            let Some(head) = self.lock_head(c, id).await? else {
                // F38: a concurrent deletion won while this one waited; its
                // tombstone is committed now, so return it as memory does.
                return match existing_tombstone(c, &self.scope, id).await? {
                    Some(existing) => existing,
                    None => Err(StoreError::NotFound),
                };
            };
            let test=c.query_opt("SELECT expires_at_ms<=extract(epoch FROM clock_timestamp())*1000 FROM runbook.draft_test WHERE execution_id=$1 FOR UPDATE",&[&id.as_str()]).await.map_err(db)?;
            let expiry=reason=="test.expired"&&test.as_ref().is_some_and(|r|r.get::<_,bool>(0));
            if reason=="test.expired"&&!expiry{return Err(StoreError::NotFound);}
            if !expiry && !finished(head.projection.status) {
                return Err(StoreError::InvalidBatch("store.execution_open"));
            }
            // ARC2: retention deletes live detail only while the run's file
            // is current and holds this revision (rechecked here, under the
            // head lock, not from the job's earlier snapshot).
            if test.is_some(){
                self.settle_test_costs(c,id,head.projection.sequence,seed.ok_or(StoreError::Backend("test.cost_unavailable"))?).await?;
                catalog::release_admission(c,&self.scope,id).await?;
            }else if let Some(seed) = seed {
                self.refresh_before_delete(c, id, head.projection.sequence, seed).await?;
            }
            if silent {
                // Ordinary manual deletes tolerate a failed analytics refresh.
                // An automatic cleanup must keep the last cost and token totals.
                if crate::slack_replies::protected(c, &self.scope, id).await?
                    || crate::slack_replies::delivering(c, &self.scope, id).await? || c.query_opt("SELECT 1 FROM runbook.slack_silent p
                    JOIN runbook.analytics_run a USING(execution_id)
                    WHERE p.execution_id=$1 AND a.org_id=$2 AND a.sequence=$3
                      AND NOT EXISTS (SELECT FROM runbook.archive_run WHERE execution_id=$1)
                    FOR UPDATE OF p", &[&id.as_str(), &self.scope.org_id.as_str(), &crate::rows::int(head.projection.sequence)?])
                    .await.map_err(db)?.is_none() {
                    return Err(StoreError::InvalidBatch("slack.cleanup_not_ready"));
                }
                c.execute("DELETE FROM runbook.run_metric WHERE org_id=$1 AND execution_id=$2",
                    &[&self.scope.org_id.as_str(), &id.as_str()]).await.map_err(db)?;
                c.execute("UPDATE runbook.slack_message SET body=NULL,sender='',
                    rate_key=CASE WHEN started_at > extract(epoch FROM statement_timestamp())*1000-3600000
                        THEN sha256(convert_to(app_id||'/'||sender,'UTF8')) END
                    WHERE claim_id=$1 AND started_at IS NOT NULL", &[&id.as_str()]).await.map_err(db)?;
                c.execute("INSERT INTO runbook.org_audit(org_id,project_id,action,target_kind,target_id)
                    VALUES($1,$2,'slack.silent_removed','execution',$3)",
                    &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&id.as_str()]).await.map_err(db)?;
            }
            if retention
                && (!crate::archives::archived_current(c, &self.scope, id, head.revision).await?
                    // A 0.5.0 worker may have drained the queue before the
                    // membership repair pass has had a chance to refill it.
                    || c.query_opt("SELECT 1 FROM runbook.execution_start x
                      LEFT JOIN runbook.analytics_due d USING(execution_id)
                      LEFT JOIN runbook.analytics_run a ON a.org_id=$3 AND a.execution_id=$1
                      WHERE x.execution_id=$1 AND (d.failures<$2 OR
                        (d.execution_id IS NULL AND (a.membership_sequence IS DISTINCT FROM a.sequence
                         OR EXISTS(SELECT FROM runbook.run_metric m WHERE m.role='pending' AND m.org_id=$3 AND m.execution_id=$1))))",
                      &[&id.as_str(), &crate::analytics::PARKED, &self.scope.org_id.as_str()]).await.map_err(db)?.is_some())
            {
                return Err(StoreError::InvalidBatch("archive.not_current"));
            }
            if let Some(row) = c
                .query_opt(
                    "SELECT state, queue_order FROM runbook.admission \
                     WHERE execution_id = $1 FOR UPDATE",
                    &[&id.as_str()],
                )
                .await
                .map_err(db)?
            {
                if catalog::state_of(row.get(0))? != runbook_core::catalog::AdmissionState::Released
                {
                    return Err(StoreError::InvalidBatch("catalog.admission_not_released"));
                }
                if row.get::<_, Option<i64>>(1).is_some() {
                    return Err(StoreError::InvalidBatch(
                        "catalog.released_admission_queued",
                    ));
                }
            }
            let deleted_at_ms: i64 = c
                .query_one(
                    "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint",
                    &[],
                )
                .await
                .map_err(db)?
                .get(0);
            let tombstone = Tombstone {
                scope: self.scope.clone(),
                execution_id: id.clone(),
                runbook_id: head.projection.runbook_id.clone(),
                deleted_at_ms,
                reason: reason.into(),
            };
            // F46: step-run IDs outlive the run, like its tombstone.
            c.execute(
                "INSERT INTO runbook.step_run_tombstone \
                 (step_run_id, execution_id, org_id, project_id) \
                 SELECT step_run_id, execution_id, org_id, project_id \
                 FROM runbook.step_run_index WHERE execution_id = $1 \
                 ON CONFLICT DO NOTHING",
                &[&id.as_str()],
            )
            .await
            .map_err(db)?;
            // PRD §14: retention deletes only the live copy; the run's
            // uploads (blob rows without a name) follow its archive file, so
            // they move to the runbook and outlive the run's owner row.
            if retention {
                // Their bytes keep counting toward storage until the file
                // expires (the evidence rows go with the run below).
                c.execute(
                    &format!(
                        "INSERT INTO runbook.retained_evidence \
                         (evidence_id, org_id, project_id, execution_id, counted_bytes) \
                         SELECT evidence_id, org_id, project_id, execution_id, {} \
                         FROM runbook.evidence WHERE execution_id = $1 AND state <> 'rejected' \
                         ON CONFLICT DO NOTHING",
                        crate::uploads::COUNTED_BYTES
                    ),
                    &[&id.as_str()],
                )
                .await
                .map_err(db)?;
                c.execute(
                    "UPDATE runbook.blob SET execution_id = NULL, runbook_id = $4 \
                     WHERE org_id = $1 AND project_id = $2 AND execution_id = $3 \
                     AND name IS NULL AND hash IS NULL",
                    &[
                        &self.scope.org_id.as_str(),
                        &self.scope.project_id.as_str(),
                        &id.as_str(),
                        &head.projection.runbook_id.as_str(),
                    ],
                )
                .await
                .map_err(db)?;
            }
            // Every run-owned family, by run-owned keys; the shared blob
            // namespace and sibling runs are untouched.
            for sql in [
                "DELETE FROM runbook.work_lease \
                 WHERE org_id = $1 AND project_id = $2 AND execution_id = $3",
                "DELETE FROM runbook.blob \
                 WHERE org_id = $1 AND project_id = $2 AND execution_id = $3",
            ] {
                c.execute(
                    sql,
                    &[
                        &self.scope.org_id.as_str(),
                        &self.scope.project_id.as_str(),
                        &id.as_str(),
                    ],
                )
                .await
                .map_err(db)?;
            }
            for table in [
                "claim_log",
                "start_replay",
                "execution_start",
                "start_idempotency",
                "admission",
                "assignment",
                "run_summary",
                "execution_derived_outbox",
                "execution_outbox",
                "execution_idempotency",
                "actor_replay",
                "step_run_index",
                "execution_claim",
                "execution_timer",
                "execution_timer_history",
                "execution_event",
                "execution",
                "evidence",
                "execution_owner",
                "email_delivery",
            ] {
                c.execute(
                    &format!("DELETE FROM runbook.{table} WHERE execution_id = $1"),
                    &[&id.as_str()],
                )
                .await
                .map_err(db)?;
            }
            if test.is_some(){
                c.execute("DELETE FROM runbook.admission_pool p WHERE p.org_id=$1 AND p.project_id=$2 AND p.key LIKE 'test/%' AND NOT EXISTS(SELECT FROM runbook.admission a WHERE a.org_id=p.org_id AND a.project_id=p.project_id AND a.key=p.key)",&[&self.scope.org_id.as_str(),&self.scope.project_id.as_str()]).await.map_err(db)?;
            }
            crate::webhooks::delete_run_rows(c, &self.scope, id).await?;
            // ARC2: retention keeps the summary row (the archive is the
            // copy); any other deletion takes the run out of its file.
            if !silent {
                crate::archives::on_deletion(c, id.as_str(), reason).await?;
            }
            self.checkpoint(WriteStage::RunDeletion)?;
            c.execute(
                "INSERT INTO runbook.tombstone (execution_id, org_id, project_id, body) \
                 VALUES ($1, $2, $3, $4)",
                &[
                    &id.as_str(),
                    &self.scope.org_id.as_str(),
                    &self.scope.project_id.as_str(),
                    &encode(&tombstone)?,
                ],
            )
            .await
            .map_err(db)?;
            Ok(tombstone)
        }
        .await;
        crate::execution::finish(&mut conn, result).await
    }

    async fn tombstone(&self, id: &ExecutionId) -> Result<Option<Tombstone>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .query_opt(
                "SELECT body FROM runbook.tombstone \
                 WHERE execution_id = $1 AND org_id = $2 AND project_id = $3",
                &[
                    &id.as_str(),
                    &self.scope.org_id.as_str(),
                    &self.scope.project_id.as_str(),
                ],
            )
            .await
            .map_err(db)?
            .map(|row| decode(row.get(0)))
            .transpose()
    }

    async fn finished_on(
        &self,
        runbook: &RunbookId,
        utc_day: i64,
    ) -> Result<Vec<ExecutionId>, StoreError> {
        let start = utc_day
            .checked_mul(86_400_000)
            .ok_or(StoreError::InvalidBatch("store.day_overflow"))?;
        let end = start
            .checked_add(86_400_000)
            .ok_or(StoreError::InvalidBatch("store.day_overflow"))?;
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .query(
                "SELECT e.execution_id FROM runbook.execution e \
                 JOIN runbook.execution_owner o USING (execution_id) \
                 WHERE o.org_id = $1 AND o.project_id = $2 AND e.runbook_id = $3 \
                 AND NOT EXISTS(SELECT FROM runbook.draft_test t WHERE t.execution_id=e.execution_id)
                 AND NOT EXISTS(SELECT FROM runbook.slack_undecided u WHERE u.execution_id=e.execution_id) AND e.status IN ('succeeded', 'failed', 'cancelled') \
                 AND e.completed_at_ms >= $4 AND e.completed_at_ms < $5 \
                 ORDER BY e.completed_at_ms, e.execution_id",
                &[
                    &self.scope.org_id.as_str(),
                    &self.scope.project_id.as_str(),
                    &runbook.as_str(),
                    &start,
                    &end,
                ],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|row| {
                row.get::<_, &str>(0)
                    .parse()
                    .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))
            })
            .collect()
    }
}
