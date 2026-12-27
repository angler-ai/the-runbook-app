//! Claims and their tickets commit together. The queue is a small live set:
//! existing claim leases are authoritative, including extensions and releases.
use crate::{functions::now, rows::db};
use runbook_core::{ExecutionCommit, StoreError, catalog::TenantScope};
use tokio_postgres::Client;

pub(crate) const WAIT: StoreError = StoreError::InvalidBatch("function.capacity");

pub(crate) async fn lock(c: &Client) -> Result<bool, StoreError> {
    if !c
        .query_one("SELECT EXISTS(SELECT FROM runbook.function_capacity)", &[])
        .await
        .map_err(db)?
        .get::<_, bool>(0)
    {
        return Ok(false);
    }
    c.query_one("SELECT pg_advisory_xact_lock(731998124592::bigint)", &[])
        .await
        .map_err(db)?;
    Ok(true)
}

pub(crate) async fn step(
    c: &Client,
    scope: &TenantScope,
    batch: &ExecutionCommit,
) -> Result<bool, StoreError> {
    let claim = batch
        .claims
        .iter()
        .find(|claim| claim.action == runbook_core::ClaimAction::Claim)
        .ok_or(StoreError::InvalidBatch("receipt.claim_conflict"))?;
    admit(
        c,
        scope,
        claim.step_run_id.as_str(),
        Some(batch.execution_id.as_str()),
    )
    .await
}

pub(crate) async fn admit(
    c: &Client,
    scope: &TenantScope,
    id: &str,
    execution: Option<&str>,
) -> Result<bool, StoreError> {
    if !lock(c).await? {
        return Ok(true);
    }
    let at = now(c).await?;
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    // Retire abandoned polling tickets, never a live lease. Only this
    // installation-wide capacity calculation spans multiple tenant pairs.
    c.execute("DELETE FROM runbook.function_queue q WHERE
 (NOT active AND (seen_ms<$1-8000::bigint OR
 CASE WHEN q.execution_id IS NOT NULL THEN NOT EXISTS (
 SELECT FROM runbook.runner_ready_steps r WHERE r.step_run_id=q.work_id AND r.execution_id=q.execution_id
 AND r.org_id=q.org_id AND r.project_id=q.project_id)
 ELSE NOT EXISTS (SELECT FROM runbook.function_invocation i JOIN runbook.webhook_delivery d USING(delivery_id)
 JOIN runbook.webhook_subscription s ON s.subscription_id=i.subscription_id
 WHERE i.invocation_id=q.work_id AND i.org_id=q.org_id AND i.project_id=q.project_id
 AND i.claim_id IS NULL AND i.deadline_at_ms>$1 AND d.state='pending' AND d.next_attempt_at_ms<=$1
 AND s.body::jsonb->>'enabled'='true'
 AND s.body::jsonb #>> '{target,authorization_generation}'=i.authorization_generation::text) END)) OR
 (active AND NOT EXISTS(SELECT FROM runbook.execution_claim c JOIN runbook.execution_owner o USING(execution_id)
 WHERE c.execution_id=q.execution_id AND c.step_run_id=q.work_id AND o.org_id=q.org_id AND o.project_id=q.project_id
 AND NOT c.released AND c.lease_deadline_at_ms>$1)
 AND NOT EXISTS(SELECT FROM runbook.function_invocation i WHERE i.invocation_id=q.work_id AND i.org_id=q.org_id
 AND i.project_id=q.project_id AND i.lease_until_ms>$1))",&[&at]).await.map_err(db)?;
    c.execute("INSERT INTO runbook.function_queue(org_id,project_id,work_id,execution_id,seen_ms)
 VALUES($1,$2,$3,$4,$5) ON CONFLICT(org_id,project_id,work_id) DO UPDATE SET seen_ms=excluded.seen_ms",
 &[&org,&project,&id,&execution,&at]).await.map_err(db)?;
    // Skip full projects so their waiters cannot block unrelated work.
    let updated=c.execute("WITH used AS (SELECT org_id,project_id,count(*) n FROM runbook.function_queue WHERE active GROUP BY 1,2),
 ranked AS (SELECT q.ticket,row_number() OVER(PARTITION BY q.org_id,q.project_id ORDER BY q.ticket) AS position,
 p.slots-coalesce(u.n,0) AS free FROM runbook.function_queue q LEFT JOIN used u USING(org_id,project_id)
 LEFT JOIN runbook.function_capacity p USING(org_id,project_id) WHERE NOT q.active),
 eligible AS (SELECT ticket FROM ranked WHERE free IS NULL OR position<=free ORDER BY ticket
 LIMIT (SELECT greatest(g.slots-coalesce((SELECT sum(n) FROM used),0),0)::bigint FROM runbook.function_capacity g WHERE g.org_id=''))
 UPDATE runbook.function_queue SET active=true WHERE org_id=$1 AND project_id=$2 AND work_id=$3 AND ticket IN (SELECT ticket FROM eligible)",
 &[&org,&project,&id]).await.map_err(db)?;
    Ok(updated == 1)
}

/// A missing target means installation scope. A missing change reads the
/// current value, while an explicit null clears the ceiling.
pub async fn limit(
    config: &crate::DatabaseConfig,
    target: Option<(&TenantScope, &runbook_model::UserId)>,
    change: Option<Option<i32>>,
) -> Result<Option<i32>, StoreError> {
    use crate::{
        execution::{READ_COMMITTED, finish},
        pool::Pool,
        rows::connection,
    };
    let mut conn = Pool::new(config.clone()).get().await.map_err(connection)?;
    conn.begin(READ_COMMITTED).await.map_err(db)?;
    let result=async {
        let c=conn.client();
        let (org,project)=target.map_or(("",""),|(s,_)|(s.org_id.as_str(),s.project_id.as_str()));
        if change.is_some() {
            c.query_one("SELECT pg_advisory_xact_lock(731998124592::bigint)", &[]).await.map_err(db)?;
        }
        let before=c.query_opt("SELECT slots FROM runbook.function_capacity WHERE org_id=$1 AND project_id=$2",&[&org,&project]).await.map_err(db)?.map(|r|r.get::<_,i32>(0));
        let Some(after)=change else {return Ok(before)};
        if let Some(slots)=after {
            c.execute("INSERT INTO runbook.function_capacity VALUES ($1,$2,$3) ON CONFLICT(org_id,project_id) DO UPDATE SET slots=excluded.slots",&[&org,&project,&slots]).await.map_err(db)?;
        } else {
            c.execute("DELETE FROM runbook.function_capacity WHERE org_id=$1 AND project_id=$2",&[&org,&project]).await.map_err(db)?;
        }
        if let Some((scope,user))=target {
            crate::publish_proposals::audit(c,scope,now(c).await?,"project.function_capacity_changed",serde_json::json!({
                "before":before,"after":after,"actor":{"kind":"human","user_id":user}
            })).await?;
        }
        Ok(after)
    }.await;
    finish(&mut conn, result).await
}
