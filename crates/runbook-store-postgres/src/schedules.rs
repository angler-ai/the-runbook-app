//! Read published trigger metadata, state and latest run results in three batches.
use crate::rows::{db, decode};
use runbook_core::{StoreError, catalog::TenantScope, triggers::TriggerState};
use runbook_model::TriggerStatus;
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;
use tokio_postgres::Client;

#[derive(Serialize, Deserialize)]
pub(crate) struct Index {
    #[serde(skip)]
    pub(crate) metrics: Vec<runbook_core::analytics::MetricDefinition>,
    pub(crate) title: String,
    schedules: Vec<(String, String, String)>,
    webhooks: Vec<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub(crate) slack: Vec<SlackRoute>,
}

// Exclude input values, payloads and expressions.
pub(crate) fn index(source: &str) -> Option<Index> {
    let ir = runbook_spec::parse(source)
        .and_then(|spec| runbook_spec::normalize(&spec))
        .ok()?;
    Some(Index {
        metrics: ir
            .metric_outputs()
            .filter_map(|(id, name, s)| runbook_core::analytics::MetricDefinition::new(id, name, s))
            .collect(),
        title: ir.metadata.title,
        slack: ir.triggers.slack.iter().map(SlackRoute::from).collect(),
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
        AND ($4 OR trigger_key LIKE 'schedule:%' OR trigger_key LIKE 'slack:%')
        AND ($5::text IS NULL OR split_part(trigger_key,':',2)=$5)",
            &[&org, &project, &ids, &slug.is_some(), &changed.map(|x| x.1)],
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
            .map(|(id, cron, tz)| (id, Some(cron), Some(tz), false));
        let webhooks = meta
            .webhooks
            .into_iter()
            .filter(|_| slug.is_some())
            .map(|id| (id, None, None, false));
        let slack = meta
            .slack
            .into_iter()
            .filter(|r| !r.id.is_empty() && (slug.is_some() || changed.is_some()))
            .map(|r| (r.id, None, None, true));
        for (id, cron, timezone, is_slack) in schedules.chain(webhooks).chain(slack) {
            if changed.is_some_and(|(_, key)| key != id) {
                continue;
            }
            let schedule = cron.is_some();
            let kind = if schedule {
                "schedule"
            } else if is_slack {
                "slack"
            } else {
                "webhook"
            };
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
                slack: is_slack.then_some(true),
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

use runbook_model::{OrganizationId, RunbookId};
use runbook_spec::ir::{SlackOn, SlackTrigger};

#[derive(Clone, Serialize, Deserialize)]
pub(crate) struct SlackRoute {
    #[serde(default)]
    id: String,
    app: String,
    on: std::collections::BTreeSet<SlackOn>,
    channels: Option<Vec<String>>,
    follow_ups: bool,
}
impl From<&SlackTrigger> for SlackRoute {
    fn from(t: &SlackTrigger) -> Self {
        Self {
            id: t.id.clone(),
            app: t.app.clone(),
            on: t.on.clone(),
            channels: t.channels.clone(),
            follow_ups: t.follow_ups,
        }
    }
}
impl SlackRoute {
    pub(crate) fn overlaps(&self, other: &Self) -> bool {
        self.app == other.app
            && !self.on.is_disjoint(&other.on)
            && match (&self.channels, &other.channels) {
                (Some(a), Some(b)) => a.iter().any(|id| b.contains(id)),
                _ => true,
            }
    }
    pub(crate) fn matches_message(&self, slug: &str, m: &runbook_engine::SlackMessage) -> bool {
        self.uses(slug)
            && self.on.contains(if m.channel_kind == "im" {
                &SlackOn::DirectMessage
            } else {
                &SlackOn::Mention
            })
            && self
                .channels
                .as_ref()
                .is_none_or(|ids| ids.contains(&m.channel))
    }
    pub(crate) fn follows(&self) -> bool {
        self.follow_ups
    }
    pub(crate) fn uses(&self, slug: &str) -> bool {
        self.app == slug
    }
}

/// The lock and read are separate statements so READ COMMITTED observes
/// a competing publisher's commit after waiting, even across projects.
pub(crate) async fn lock_slack(c: &Client, org: &OrganizationId) -> Result<(), StoreError> {
    c.execute(
        "SELECT pg_advisory_xact_lock(hashtextextended($1,0))",
        &[&format!("slack-apps/{org}")],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn slack_users(
    c: &Client,
    org: &OrganizationId,
    except: Option<&RunbookId>,
    matches: impl Fn(&SlackRoute) -> bool,
) -> Result<Vec<(runbook_model::ProjectId, String)>, StoreError> {
    let rows = c
        .query(
            "SELECT DISTINCT ON (r.runbook_id) r.project_id,r.slug,v.trigger_index
 FROM runbook.runbook r JOIN runbook.runbook_version v USING(org_id,project_id,runbook_id)
 WHERE r.org_id=$1 AND NOT r.archived AND v.number IS NOT NULL AND r.runbook_id IS DISTINCT FROM $2
 ORDER BY r.runbook_id,v.number DESC",
            &[&org.as_str(), &except.map(RunbookId::as_str)],
        )
        .await
        .map_err(db)?;
    let mut out = vec![];
    for row in rows {
        if let Some(body) = row.get::<_, Option<&str>>(2)
            && decode::<Index>(body)?.slack.iter().any(&matches)
        {
            out.push((
                row.get::<_, &str>(0)
                    .parse()
                    .map_err(|_| StoreError::Backend("catalog.invalid_project"))?,
                row.get(1),
            ));
        }
    }
    Ok(out)
}

pub(crate) async fn slack_issue(
    c: &Client,
    scope: &TenantScope,
    app: &str,
    follow_ups: bool,
) -> Result<Option<runbook_core::authoring::SlackAppIssue>, StoreError> {
    use runbook_core::authoring::SlackAppIssue;
    let row = c
        .query_opt(
            "SELECT disabled,follow_ups,(projects IS NULL OR $3=ANY(projects))
        FROM runbook.slack_app WHERE org_id=$1 AND slug=$2",
            &[&scope.org_id.as_str(), &app, &scope.project_id.as_str()],
        )
        .await
        .map_err(db)?;
    Ok(match row {
        None => Some(SlackAppIssue::Unavailable),
        Some(row) if !row.get::<_, bool>(2) => Some(SlackAppIssue::ProjectNotAllowed),
        Some(row) if row.get::<_, bool>(0) => Some(SlackAppIssue::Disabled),
        Some(row) if follow_ups && !row.get::<_, bool>(1) => Some(SlackAppIssue::FollowUpsOff),
        _ => None,
    })
}

pub(crate) async fn check_slack(
    c: &Client,
    scope: &TenantScope,
    id: &RunbookId,
    routes: &[SlackRoute],
) -> Result<(), StoreError> {
    lock_slack(c, &scope.org_id).await?;
    for route in routes {
        if slack_issue(c, scope, &route.app, route.follow_ups)
            .await?
            .is_some()
        {
            return Err(StoreError::InvalidBatch("slack_app.unavailable"));
        }
    }
    if !slack_users(c, &scope.org_id, Some(id), |r| {
        routes.iter().any(|other| r.overlaps(other))
    })
    .await?
    .is_empty()
    {
        return Err(StoreError::InvalidBatch("slack_trigger.overlap"));
    }
    Ok(())
}

/// Caller holds the runbook lock, so a concurrent publish cannot change the
/// version being restored. check_slack fences app deletion and other routes.
pub(crate) async fn check_restore(
    c: &Client,
    scope: &TenantScope,
    id: &RunbookId,
) -> Result<(), StoreError> {
    let row = c
        .query_opt(
            "SELECT trigger_index FROM runbook.runbook_version
         WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND number IS NOT NULL
         ORDER BY number DESC LIMIT 1",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &id.as_str(),
            ],
        )
        .await
        .map_err(db)?;
    if let Some(row) = row
        && let Some(body) = row.get::<_, Option<&str>>(0)
        && let routes = decode::<Index>(body)?.slack
        && !routes.is_empty()
    {
        check_slack(c, scope, id, &routes).await?;
    }
    Ok(())
}
