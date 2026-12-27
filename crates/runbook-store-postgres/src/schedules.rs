//! Read published trigger metadata, state and latest run results in three batches.
use crate::rows::{db, decode};
use runbook_core::{StoreError, catalog::TenantScope, triggers::TriggerState};
use runbook_model::TriggerStatus;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tokio_postgres::Client;

#[derive(Serialize, Deserialize)]
pub(crate) struct Index {
    title: String,
    schedules: Vec<(String, String, String)>,
    webhooks: Vec<String>,
}

// Exclude input values, payloads and expressions.
pub(crate) fn index(source: &str) -> Option<Index> {
    let ir = runbook_spec::parse(source)
        .and_then(|spec| runbook_spec::normalize(&spec))
        .ok()?;
    Some(Index {
        title: ir.metadata.title,
        schedules: ir
            .triggers
            .schedule
            .into_iter()
            .map(|s| (s.id, s.cron, s.timezone))
            .collect(),
        webhooks: ir.triggers.webhook.into_iter().map(|w| w.id).collect(),
    })
}

pub(crate) async fn list(
    c: &Client,
    scope: &TenantScope,
    slug: Option<&str>,
    changed: Option<(&str, &str)>,
) -> Result<Vec<TriggerStatus>, StoreError> {
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let catalog = c
        .query(
            "SELECT DISTINCT ON (r.runbook_id) r.runbook_id,r.slug,v.trigger_index,
        CASE WHEN v.trigger_index IS NULL THEN v.source END
        FROM runbook.runbook r JOIN runbook.runbook_version v USING(org_id,project_id,runbook_id)
        WHERE r.org_id=$1 AND r.project_id=$2 AND NOT r.archived AND v.number IS NOT NULL
        AND ($3::text IS NULL OR r.slug=$3) AND ($4::text IS NULL OR r.runbook_id=$4)
        ORDER BY r.runbook_id,v.number DESC",
            &[&org, &project, &slug, &changed.map(|x| x.0)],
        )
        .await
        .map_err(db)?;
    let ids: Vec<String> = catalog.iter().map(|r| r.get(0)).collect();
    let mut states = BTreeMap::new();
    for r in c
        .query(
            "SELECT runbook_id,trigger_key,body FROM runbook.trigger_state
        WHERE org_id=$1 AND project_id=$2 AND runbook_id=ANY($3) AND body<>''
        AND ($4 OR trigger_key LIKE 'schedule:%') AND ($5::text IS NULL OR trigger_key=$5)",
            &[
                &org,
                &project,
                &ids,
                &slug.is_some(),
                &changed.map(|x| format!("schedule:{}", x.1)),
            ],
        )
        .await
        .map_err(db)?
    {
        states.insert(
            (r.get::<_, String>(0), r.get::<_, String>(1)),
            decode::<TriggerState>(r.get(2))?,
        );
    }
    let runs: Vec<_> = states
        .values()
        .filter_map(|s| s.history.first()?.execution_id.as_deref())
        .collect();
    let mut statuses = BTreeMap::new();
    for r in c
        .query(
            "SELECT r.runbook_id,r.execution_id,r.status FROM runbook.run_summary r
        JOIN runbook.execution_owner o USING(execution_id)
        WHERE o.org_id=$1 AND o.project_id=$2 AND r.execution_id=ANY($3) AND NOT EXISTS(SELECT FROM runbook.draft_test t WHERE t.execution_id=r.execution_id)",
            &[&org, &project, &runs],
        )
        .await
        .map_err(db)?
    {
        statuses.insert(
            (r.get::<_, String>(0), r.get::<_, String>(1)),
            serde_json::from_value(serde_json::Value::String(r.get(2)))
                .map_err(|_| StoreError::Backend("trigger.invalid_status"))?,
        );
    }
    let mut items = vec![];
    for row in catalog {
        let rb: String = row.get(0);
        let meta = match row.get::<_, Option<&str>>(2) {
            Some(body) => decode::<Index>(body)?,
            None => index(row.get(3)).ok_or(StoreError::Backend("trigger.invalid_source"))?,
        };
        let schedules = meta
            .schedules
            .into_iter()
            .map(|(id, cron, tz)| (id, Some(cron), Some(tz)));
        let webhooks = meta
            .webhooks
            .into_iter()
            .filter(|_| slug.is_some())
            .map(|id| (id, None, None));
        for (id, cron, timezone) in schedules.chain(webhooks) {
            if changed.is_some_and(|(_, key)| key != id) {
                continue;
            }
            let schedule = cron.is_some();
            let kind = if schedule { "schedule" } else { "webhook" };
            let state = states
                .remove(&(rb.clone(), format!("{kind}:{id}")))
                .unwrap_or_default();
            let last_run_status = state.history.first().and_then(|a| {
                statuses
                    .get(&(rb.clone(), a.execution_id.clone()?))
                    .copied()
            });
            items.push(TriggerStatus {
                runbook_title: meta.title.clone(),
                last_run_status,
                runbook_id: rb.clone(),
                slug: row.get(1),
                trigger_id: id,
                schedule,
                cron,
                timezone,
                next_at_ms: None,
                paused: state.paused,
                changed_by: state.changed_by,
                changed_at_ms: state.changed_at_ms,
                history: state.history,
            });
        }
    }
    Ok(items)
}
