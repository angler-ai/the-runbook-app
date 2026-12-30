//! Immutable series identity, live declarations, and terminal run values.
//! No foreign keys on live tables: the analytics worker also retires deleted owners.
use crate::{
    DatabaseConfig,
    pool::Pool,
    rows::{connection, db, decode, encode, label},
};
use runbook_core::{
    StoreError,
    analytics::{MetricDefinition, MetricFact, RunFact},
    catalog::TenantScope,
};
use runbook_model::{RunbookId, run_metrics::MetricsQuery};
use serde_json::{Value, json};
use tokio_postgres::Client;

pub(crate) async fn publish(
    c: &Client,
    scope: &TenantScope,
    id: &RunbookId,
    number: u32,
    defs: &[MetricDefinition],
) -> Result<(), StoreError> {
    if defs.is_empty() {
        return Ok(());
    }
    c.execute(
        "INSERT INTO runbook.run_metric (role,org_id) VALUES ('owner',$1) ON CONFLICT DO NOTHING",
        &[&scope.org_id.as_str()],
    )
    .await
    .map_err(db)?;
    c.execute("INSERT INTO runbook.run_metric AS m(role,org_id,project_id,runbook_id,version,series,step_id,output,kind,unit,title,options)
 SELECT 'definition',$1,$2,$3,$4,series,step_id,output,kind,unit,title,options
 FROM jsonb_populate_recordset(NULL::runbook.run_metric,$5::text::jsonb)
 ON CONFLICT (org_id,project_id,runbook_id,series) WHERE role='definition'
 DO UPDATE SET version=excluded.version,title=excluded.title,options=excluded.options WHERE excluded.version>=m.version",
 &[&scope.org_id.as_str(),&scope.project_id.as_str(),&id.as_str(),&i64::from(number),&encode(&defs)?]).await.map_err(db)?;
    Ok(())
}

// Only marked versions enqueue pending rows at start. Rotate through the due
// prefix, including long-running executions, without touching ordinary history.
// Never overwrite an analytics lease or retry. A successful terminal save
// removes the marker, even when the step produced no values.
pub(super) async fn repair(c: &Client, limit: i64) -> Result<(), StoreError> {
    // An owner row is present only in organizations publishing metrics. Check
    // a bounded prefix each minute rather than scanning the values for orphans.
    let removed = c.query(r#"WITH picked AS (
 SELECT org_id FROM runbook.run_metric WHERE role='owner'
 AND at_ms<=floor(extract(epoch FROM statement_timestamp())*1000)::bigint
 ORDER BY at_ms,org_id LIMIT $1 FOR UPDATE SKIP LOCKED
 ), live AS (
 UPDATE runbook.run_metric m SET at_ms=floor(extract(epoch FROM statement_timestamp())*1000)::bigint+60000
 FROM picked p WHERE m.role='owner' AND m.org_id=p.org_id AND EXISTS
 (SELECT FROM runbook.organization o WHERE o.org_id=p.org_id COLLATE "default") RETURNING m.org_id
 )
 SELECT org_id FROM picked EXCEPT SELECT org_id FROM live"#,&[&limit]).await.map_err(db)?;
    // The normal path never plans a join against every value in the org.
    // If cleanup is interrupted the owner marker is still due.
    for row in removed {
        c.execute(
            "DELETE FROM runbook.run_metric WHERE org_id=$1 AND NOT EXISTS
            (SELECT FROM runbook.organization WHERE org_id=$1)",
            &[&row.get::<_, &str>(0)],
        )
        .await
        .map_err(db)?;
    }
    c.execute(r#"WITH picked AS (
 SELECT org_id,project_id,execution_id FROM runbook.run_metric WHERE role='pending'
 AND at_ms<=floor(extract(epoch FROM statement_timestamp())*1000)::bigint
 ORDER BY at_ms,org_id LIMIT $1 FOR UPDATE SKIP LOCKED
 ), live AS MATERIALIZED (
 SELECT s.execution_id,o.org_id,o.project_id,s.sequence,s.completed_at_ms FROM picked p
 JOIN runbook.execution_owner o ON o.execution_id=p.execution_id COLLATE "default" AND o.org_id=p.org_id AND o.project_id=p.project_id
 JOIN runbook.run_summary s ON s.execution_id=o.execution_id
 ), queued AS (
 INSERT INTO runbook.analytics_due(execution_id,org_id,project_id,sequence,due_ms)
 SELECT execution_id,org_id,project_id,sequence,0 FROM live WHERE completed_at_ms IS NOT NULL ON CONFLICT DO NOTHING
 ), rotated AS (
 UPDATE runbook.run_metric m SET at_ms=floor(extract(epoch FROM statement_timestamp())*1000)::bigint+60000
 FROM live l WHERE m.role='pending' AND m.execution_id=l.execution_id AND m.org_id=l.org_id
 )
 DELETE FROM runbook.run_metric m USING picked p WHERE m.role='pending' AND m.org_id=p.org_id AND m.execution_id=p.execution_id
 AND NOT EXISTS(SELECT FROM live WHERE live.execution_id=p.execution_id AND live.org_id=p.org_id)"#,&[&limit]).await.map_err(db)?;
    Ok(())
}
pub(super) async fn save(
    c: &Client,
    run: &RunFact,
    metrics: &[MetricFact],
) -> Result<(), StoreError> {
    let org = run.scope.tenant.org_id.as_str();
    let id = run.execution_id.as_str();
    for role in ["pending", "value"] {
        c.execute(&format!("DELETE FROM runbook.run_metric WHERE role='{role}' AND org_id=$1 AND execution_id=$2"),&[&org,&id]).await.map_err(db)?;
    }
    // A refresh may have read the event stream before silent cleanup and
    // waited for its analytics_run lock. Never republish the deleted outputs.
    if !metrics.is_empty()
        && c.query_opt(
            "SELECT 1 FROM runbook.tombstone WHERE execution_id=$1 AND body::jsonb->>'reason'=$2",
            &[&id, &crate::slack_replies::SILENT_REASON],
        )
        .await
        .map_err(db)?
        .is_none()
    {
        c.execute("INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,version,status,series,step_id,step_run_id,output,kind,unit,at_ms,value)
 SELECT 'value',$1,$2,$3,$4,$5,$6,series,step_id,step_run_id,output,kind,unit,at_ms,value
 FROM jsonb_populate_recordset(NULL::runbook.run_metric,$7::text::jsonb)",
 &[&org,&run.scope.tenant.project_id.as_str(),&run.scope.runbook_id.as_str(),&id,&run.scope.version.map(i64::from),&label(&run.status)?,&encode(&metrics)?]).await.map_err(db)?;
    }
    Ok(())
}

mod read;
pub use read::query;
