//! Indexed work from changes to live summaries, including runs from older replicas.
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    rows::{connection, db, decode, encode, int, label, uint},
};
use runbook_core::{
    StoreError,
    analytics::{FactScope, RunFacts, run_facts},
    blob::{BlobKey, BlobStore},
    start::{StartRecord, StartStore},
};
use runbook_engine::{EventEnvelope, ExecutionState, apply};
use runbook_model::ExecutionId;
use std::rc::Rc;

// The first failure schedules the first retry. Only a failed final retry
// releases retention. Cap the counter and keep checking daily while live.
const RETRY_MINUTES: [i64; 5] = [1, 5, 30, 120, 360];
pub(crate) const PARKED: i32 = RETRY_MINUTES.len() as i32 + 1;

fn shared_outage(error: &StoreError) -> bool {
    matches!(
        error,
        StoreError::Backend(
            "postgres.connection_failed"
                | "postgres.pool_timeout"
                | "object.not_configured"
                | "object.get_failed"
                | "object.read_failed"
        )
    )
}

// Claim only the indexed prefix. A crashed worker's rows are due again in
// one minute. No lock or connection is held during blob reads or replay.
const CLAIM: &str = "WITH picked AS (
    SELECT execution_id FROM runbook.analytics_due
    WHERE due_ms<=floor(extract(epoch FROM statement_timestamp())*1000)::bigint
    ORDER BY due_ms,execution_id LIMIT $1 FOR UPDATE SKIP LOCKED
), leased AS (
    UPDATE runbook.analytics_due d
    SET due_ms=floor(extract(epoch FROM statement_timestamp())*1000)::bigint+60000
    FROM picked p WHERE d.execution_id=p.execution_id RETURNING d.*
)
SELECT l.execution_id,l.sequence,s.created_at_ms,l.failures,l.org_id,l.project_id,l.due_ms
FROM leased l JOIN runbook.run_summary s USING(execution_id)";

#[derive(Default)]
pub struct Batch {
    /// The claim filled the batch, so more work is probably due.
    pub full: bool,
    pub refreshed: usize,
    pub parked: Vec<(ExecutionId, &'static str)>,
    pub outage: Option<(ExecutionId, &'static str)>,
}

pub fn error_code(error: &StoreError) -> &'static str {
    match error {
        StoreError::NotFound => "analytics.source_missing",
        StoreError::Backend(code) | StoreError::InvalidBatch(code) => code,
    }
}

pub async fn refresh(
    config: &crate::DatabaseConfig,
    objects: Option<std::sync::Arc<runbook_store_objects::ObjectStorage>>,
    limit: usize,
) -> Result<Batch, StoreError> {
    let pool = crate::pool::Pool::new(config.clone());
    let rows = pool
        .get()
        .await
        .map_err(connection)?
        .client()
        .query(CLAIM, &[&int(limit as u64)?])
        .await
        .map_err(db)?;
    let mut batch = Batch {
        full: rows.len() == limit,
        ..Batch::default()
    };
    let mut consecutive = 0;
    for row in rows {
        let scope = runbook_core::catalog::TenantScope {
            org_id: row
                .get::<_, &str>(4)
                .parse()
                .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?,
            project_id: row
                .get::<_, &str>(5)
                .parse()
                .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?,
        };
        let store =
            PostgresExecutionStore::new(config.clone(), scope).with_objects(objects.clone());
        let id: ExecutionId = row
            .get::<_, &str>(0)
            .parse()
            .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?;
        let seq: i64 = row.get(1);
        let failures: i32 = row.get(3);
        let lease: i64 = row.get(6);
        match store.derive_and_save(&id, seq, row.get(2)).await {
            Ok(changed) => {
                batch.refreshed += usize::from(changed);
                consecutive = 0;
            }
            Err(error) => {
                consecutive = if shared_outage(&error) {
                    consecutive + 1
                } else {
                    0
                };
                let delay_ms = RETRY_MINUTES
                    .get(failures as usize)
                    .copied()
                    .unwrap_or(24 * 60)
                    * 60_000;
                let next = (failures + 1).min(PARKED);
                let n = pool.get().await.map_err(connection)?.client().execute(
                    "UPDATE runbook.analytics_due SET failures=$4,
                       due_ms=floor(extract(epoch FROM statement_timestamp())*1000)::bigint+$5::bigint
                     WHERE execution_id=$1 AND failures=$2 AND due_ms=$3 AND org_id=$6 AND project_id=$7",
                    &[&id.as_str(), &failures, &lease, &next, &delay_ms, &store.scope.org_id.as_str(), &store.scope.project_id.as_str()],
                ).await.map_err(db)?;
                if n == 1 && failures == PARKED - 1 {
                    batch.parked.push((id.clone(), error_code(&error)));
                }
                // Unprocessed leases expire without consuming an attempt.
                if consecutive == 3 {
                    batch.outage = Some((id, error_code(&error)));
                    break;
                }
            }
        }
    }
    Ok(batch)
}

pub(crate) struct Seed {
    record: StartRecord,
    compiled: runbook_spec::CompiledRunbook,
}

impl PostgresExecutionStore {
    async fn derive_and_save(
        &self,
        id: &ExecutionId,
        seq: i64,
        created_at_ms: i64,
    ) -> Result<bool, StoreError> {
        let seed = self.analytics_seed(id).await?;
        let rows = self
            .event_rows(self.pool.get().await.map_err(connection)?.client(), id, seq)
            .await?;
        let facts = self.replay_facts(id, seq, created_at_ms, seed, rows)?;
        self.transaction(READ_COMMITTED, async |c| self.save_facts(c, facts).await)
            .await
    }

    pub(crate) async fn analytics_seed(&self, id: &ExecutionId) -> Result<Seed, StoreError> {
        let record: StartRecord = self.start_record(id).await?.ok_or(StoreError::NotFound)?;
        let bytes = self
            .get(&BlobKey::Shared {
                hash: record.snapshot_digest,
            })
            .await?;
        let compiled = runbook_spec::restore(&bytes)
            .map_err(|_| StoreError::Backend("start.snapshot_restore_failed"))?;
        Ok(Seed { record, compiled })
    }

    async fn event_rows(
        &self,
        c: &tokio_postgres::Client,
        id: &ExecutionId,
        seq: i64,
    ) -> Result<Vec<tokio_postgres::Row>, StoreError> {
        // The snapshot may have been fetched before an export, deletion
        // and import reused the same execution ID under another owner.
        c.query(
            "SELECT e.body FROM runbook.execution_event e
             JOIN runbook.execution_owner o USING(execution_id)
             WHERE e.execution_id=$1 AND e.seq<=$2 AND o.org_id=$3 AND o.project_id=$4
             ORDER BY e.seq",
            &[
                &id.as_str(),
                &seq,
                &self.scope.org_id.as_str(),
                &self.scope.project_id.as_str(),
            ],
        )
        .await
        .map_err(db)
    }

    // The person-delete path already holds the head lock. Read the final
    // revision here so a correction cannot race between refresh and deletion.
    pub(crate) async fn refresh_before_delete(
        &self,
        c: &tokio_postgres::Client,
        id: &ExecutionId,
        seq: u64,
        seed: Seed,
    ) -> Result<(), StoreError> {
        c.batch_execute("SAVEPOINT analytics_refresh")
            .await
            .map_err(db)?;
        let result: Result<bool, StoreError> = async {
            let created = c
                .query_one(
                    "SELECT created_at_ms FROM runbook.run_summary WHERE execution_id=$1",
                    &[&id.as_str()],
                )
                .await
                .map_err(db)?
                .get(0);
            let rows = self.event_rows(c, id, int(seq)?).await?;
            let facts = self.replay_facts(id, int(seq)?, created, seed, rows)?;
            self.save_facts(c, facts).await
        }
        .await;
        if result.is_err() {
            c.batch_execute("ROLLBACK TO SAVEPOINT analytics_refresh")
                .await
                .map_err(db)?;
        }
        c.batch_execute("RELEASE SAVEPOINT analytics_refresh")
            .await
            .map_err(db)
    }

    fn replay_facts(
        &self,
        id: &ExecutionId,
        seq: i64,
        created_at_ms: i64,
        seed: Seed,
        rows: Vec<tokio_postgres::Row>,
    ) -> Result<RunFacts, StoreError> {
        let Seed { record, compiled } = seed;
        let mut state = ExecutionState::new(id.clone(), Rc::new(compiled));
        state.created_by = record.context.created_by;
        state.parent = record.context.parent;
        let mut events = Vec::with_capacity(rows.len());
        for row in rows {
            let event: EventEnvelope = decode(row.get(0))?;
            state = apply(&state, &event)
                .map_err(|_| StoreError::Backend("analytics.replay_failed"))?;
            events.push(event);
        }
        if state.sequence != uint(seq)? {
            return Err(StoreError::Backend("analytics.incomplete_log"));
        }
        let scope = FactScope {
            tenant: self.scope.clone(),
            runbook_id: record.runbook_id,
            version: record.version.map(|n| n.get()),
            created_at_ms,
        };
        run_facts(scope, &state, &events)
    }

    async fn save_facts(
        &self,
        c: &tokio_postgres::Client,
        facts: RunFacts,
    ) -> Result<bool, StoreError> {
        let run = facts.run;
        let id = run.execution_id.as_str();
        let org = self.scope.org_id.as_str();
        let project = self.scope.project_id.as_str();
        let rb = run.scope.runbook_id.as_str();
        let steps = encode(&facts.steps)?;
        let costs = encode(&facts.costs)?;
        // The conditional upsert serializes competing replacements. A
        // stale worker cannot delete a newer worker's children.
        let changed=c.execute(
                "INSERT INTO runbook.analytics_run AS a
                 (execution_id,org_id,project_id,runbook_id,version,sequence,status,start_kind,created_at_ms,started_at_ms,completed_at_ms,duration_ms)
                 VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12)
                 ON CONFLICT(org_id,execution_id) DO UPDATE SET
                   sequence=excluded.sequence,status=excluded.status,start_kind=excluded.start_kind,
                   started_at_ms=excluded.started_at_ms,completed_at_ms=excluded.completed_at_ms,
                   duration_ms=excluded.duration_ms,refreshed_ms=excluded.refreshed_ms
                 WHERE a.project_id=excluded.project_id AND a.sequence<excluded.sequence",
                &[&id,&org,&project,&rb,&run.scope.version.map(i64::from),&int(run.sequence)?,&label(&run.status)?,&run.start_kind,
                &run.scope.created_at_ms,&run.started_at_ms,&run.completed_at_ms,&run.duration_ms]).await.map_err(db)?;
        if changed > 0 {
            for table in ["analytics_step", "analytics_cost"] {
                c.execute(
                    &format!("DELETE FROM runbook.{table} WHERE execution_id=$1 AND org_id=$2"),
                    &[&id, &org],
                )
                .await
                .map_err(db)?;
            }
            c.execute("INSERT INTO runbook.analytics_step
                    (org_id,execution_id,step_run_id,step_id,kind,status,attempts,opened_at_ms,finished_at_ms,approval_wait_ms)
                    SELECT $3,$1,step_run_id,step_id,kind,status,attempts,opened_at_ms,finished_at_ms,approval_wait_ms
                    FROM jsonb_populate_recordset(NULL::runbook.analytics_step,$2::text::jsonb)",&[&id,&steps,&org]).await.map_err(db)?;
            c.execute("INSERT INTO runbook.analytics_cost
                    (source_key,execution_id,org_id,project_id,runbook_id,step_run_id,step_id,runner_id,runner_group_id,
                     agent_id,agent_version_id,model,at_ms,model_micro_usd,compute_micro_usd,input_tokens,output_tokens,cached_tokens,source)
                    SELECT x.source_key,$1,$2,$3,$4,x.step_run_id,x.step_id,x.runner_id,coalesce(r.group_id,x.runner_group_id),
                     x.agent_id,x.agent_version_id,x.model,x.at_ms,x.model_micro_usd,x.compute_micro_usd,x.input_tokens,x.output_tokens,x.cached_tokens,'run'
                    FROM jsonb_populate_recordset(NULL::runbook.analytics_cost,$5::text::jsonb) x
                    LEFT JOIN runbook.runner_runners r ON r.id=x.runner_id AND r.org_id=$2",
                    &[&id,&org,&project,&rb,&costs]).await.map_err(db)?;
        }
        // Last, because a commit of the same run waits for this row. A
        // concurrent summary may have advanced while we replayed.
        c.execute("DELETE FROM runbook.analytics_due WHERE execution_id=$1 AND sequence<=$2 AND org_id=$3 AND project_id=$4",
                &[&id,&int(run.sequence)?,&org,&project]).await.map_err(db)?;
        Ok(changed > 0)
    }
}

mod read;
pub use read::query;
