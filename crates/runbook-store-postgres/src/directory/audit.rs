//! Directory audit reads and authenticated, retryable source imports.
use super::*;
use runbook_model::{AuditEntry, AuditPage, AuditQuery, RunnerInstallId};
use serde_json::Value;

pub(super) async fn page(
    c: &Client,
    org: &OrganizationId,
    q: &AuditQuery,
) -> Result<(AuditPage, i64), DirectoryError> {
    let mut out = AuditPage::default();
    let filter=" FROM runbook.org_audit WHERE org_id=$1 AND occurred_at>=now()-interval '400 days'
 AND ($2::text IS NULL OR actor_id=$2) AND ($3::text IS NULL OR action=$3) AND ($4::text IS NULL OR project_id=$4)
 AND ($5::text IS NULL OR occurred_at>=($5::text::date::timestamp AT TIME ZONE 'UTC'))
 AND ($6::text IS NULL OR occurred_at<(($6::text::date+1)::timestamp AT TIME ZONE 'UTC'))";
    let org = org.as_str();
    let mut args: Vec<&(dyn tokio_postgres::types::ToSql + Sync)> =
        vec![&org, &q.actor, &q.action, &q.project, &q.from, &q.until];
    let count: i64 = if q.export {
        c.query_one(&format!("SELECT count(*){filter}"), &args)
            .await
            .map_err(db)?
            .get(0)
    } else {
        0
    };
    if count > 10000 {
        return Ok((out, count));
    }
    let at = q.before.as_ref().map(|b| b.0.as_str());
    let id = q.before.as_ref().map(|b| b.1);
    let limit = (q.limit + 1) as i64;
    args.push(&at);
    args.push(&id);
    args.push(&limit);
    let rows=c.query(&format!("SELECT id::text,to_char(occurred_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"'),project_id,actor_kind,actor_id,credential_kind,action,target_kind,target_id,old_value,new_value
 {filter} AND ($7::text IS NULL OR (occurred_at,org_audit.id)<($7::text::timestamptz,$8::bigint))
 ORDER BY occurred_at DESC,org_audit.id DESC LIMIT $9"),&args).await.map_err(db)?;
    out.items = rows
        .into_iter()
        .map(|r| AuditEntry {
            id: r.get(0),
            at: r.get(1),
            project_id: r.get(2),
            actor_kind: r.get(3),
            actor_id: r.get(4),
            credential_kind: r.get(5),
            action: r.get(6),
            target_kind: r.get(7),
            target_id: r.get(8),
            old_value: r.get(9),
            new_value: r.get(10),
        })
        .collect();
    for row in c.query("SELECT src,to_char(imported_at AT TIME ZONE 'UTC','YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') FROM
 (SELECT 'auth' AS src UNION ALL SELECT 'runner:'||id FROM runbook.runner_installs WHERE org_id=$1) s
 LEFT JOIN runbook.audit_import ON source=src",&[&org]).await.map_err(db)?{
 out.imports.insert(row.get(0),row.get(1));
 }
    Ok((out, count))
}

// The installation comes from the authenticated directory token. Auth IDs
// are joined to verified links locally. Neither source can choose an org.
pub(super) async fn import(
    c: &Client,
    install: Option<&RunnerInstallId>,
    batch: Option<Value>,
) -> Result<String, DirectoryError> {
    let source = install.map_or_else(|| "auth".to_string(), |id| format!("runner:{id}"));
    let old: String = c
        .query_opt(
            "SELECT position FROM runbook.audit_import WHERE source=$1",
            &[&source],
        )
        .await
        .map_err(db)?
        .map(|r| r.get(0))
        .unwrap_or_default();
    let Some(batch) = batch else { return Ok(old) };
    let invalid = DirectoryError::Invalid("audit.batch");
    let Some(items) = batch["items"].as_array().filter(|a| a.len() <= 200) else {
        return Err(invalid);
    };
    let Some(next) = batch["next"].as_str().filter(|s| s.len() <= 128) else {
        return Err(invalid);
    };
    if batch["after"] != old {
        return Ok(old);
    }
    let install = install.map(|x| x.as_str());
    let data = serde_json::to_string(items).map_err(|_| DirectoryError::Invalid("audit.items"))?;
    c.execute(include_str!("import.sql"), &[&source, &install, &data])
        .await
        .map_err(db)?;
    c.execute("INSERT INTO runbook.audit_import(source,position) VALUES($1,$2)
 ON CONFLICT(source) DO UPDATE SET position=$2,imported_at=clock_timestamp() WHERE audit_import.position=$3",&[&source,&next,&old]).await.map_err(db)?;
    Ok(next.into())
}
