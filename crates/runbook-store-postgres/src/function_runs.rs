//! Read through the original tenant-owned records. No parallel evidence store.
use crate::{
    PostgresExecutionStore,
    rows::{connection, db, decode},
};
use runbook_core::StoreError;
use runbook_model::function_runs::*;
use serde_json::Value;

impl PostgresExecutionStore {
    pub async fn function_runs(
        &self,
        q: FunctionRunQuery,
    ) -> Result<Vec<FunctionRunDetail>, StoreError> {
        let mut conn = self.pool.get().await.map_err(connection)?;
        // A long history must not hold a connection. SET LOCAL ends on rollback.
        conn.begin("BEGIN READ ONLY; SET LOCAL statement_timeout = '10s'")
            .await
            .map_err(db)?;
        let org = self.scope.org_id.as_str();
        let project = self.scope.project_id.as_str();
        let limit = if q.id.is_some() {
            1
        } else {
            MAX_FUNCTION_RUNS as i64 + 1
        };
        let rows = conn
            .client()
            .query(
                include_str!("function_runs.sql"),
                &[
                    &org,
                    &project,
                    &q.function_id,
                    &q.name,
                    &q.webhooks,
                    &q.draft_actor.as_ref().map(|u| u.as_str()),
                    &q.since,
                    &q.status,
                    &q.version,
                    &q.runbook,
                    &q.id,
                    &limit,
                ],
            )
            .await;
        conn.rollback().await;
        drop(conn);
        let rows = rows.map_err(db)?;
        if rows.is_empty()
            && let Some((step, _)) = q.id.as_deref().and_then(|s| s.split_once('-'))
            && let Ok(step) = step.parse()
            && self
                .expired_step_run(&self.scope.org_id, &step)
                .await?
                .is_some_and(|(_, p)| p == self.scope.project_id)
        {
            return Err(StoreError::InvalidBatch("execution.history_expired"));
        }
        rows.into_iter()
            .map(|row| {
                let invalid = |_| StoreError::Backend("postgres.invalid_stored_id");
                let run = FunctionRun {
                    id: row.get("id"),
                    at_ms: row.get("at_ms"),
                    version: row.get("version"),
                    source: row.get("source"),
                    status: row.get("status"),
                    attempt: row.get("attempt"),
                    exit_code: row.get("exit_code"),
                    duration_ms: row.get::<_, Option<i64>>("duration_ms").filter(|d| *d >= 0),
                    execution_id: row
                        .get::<_, Option<&str>>("execution_id")
                        .map(str::parse)
                        .transpose()
                        .map_err(invalid)?,
                    runbook_id: row.get("runbook_id"),
                    runbook: row.get("runbook"),
                    step_run_id: row
                        .get::<_, Option<&str>>("step_run_id")
                        .map(str::parse)
                        .transpose()
                        .map_err(invalid)?,
                    step: row.get("step"),
                };
                let mut outcome: Value = row
                    .get::<_, Option<&str>>("outcome")
                    .map(decode)
                    .transpose()?
                    .unwrap_or_default();
                Ok(FunctionRunDetail {
                    run,
                    inputs: row
                        .get::<_, Option<&str>>("inputs")
                        .map(decode)
                        .transpose()?
                        .unwrap_or_default(),
                    outputs: outcome
                        .get_mut("outputs")
                        .map(Value::take)
                        .unwrap_or_default(),
                    logs_truncated: false,
                    logs: outcome
                        .get("logs")
                        .and_then(Value::as_array)
                        .into_iter()
                        .flatten()
                        .filter_map(Value::as_str)
                        .map(str::to_owned)
                        .collect(),
                })
            })
            .collect()
    }
}
