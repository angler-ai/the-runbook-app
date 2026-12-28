//! Project trigger status and controls on published schedules.
use crate::{Request, backends::Backends, problem::Response};
use runbook_core::{
    catalog::TenantScope,
    credentials::{Scope, authorize},
    directory::DirectoryStore,
    directory_operations::DirectoryOperations,
    notify::NotifyStore,
    triggers::{TriggerChange, published_triggers},
};
use runbook_model::{ScheduleChange, TriggerStatusList};
use runbook_spec::cron::{Cron, time_zone};

pub const PATH: &str = "/v1/projects/{p}/schedules";
type Failure = (u16, &'static str);
const UNAVAILABLE: Failure = (503, "storage.unavailable");
const MISSING: Failure = (404, "resource.not_found");

pub async fn handle<B: Backends>(b: &B, r: Request) -> Response {
    match dispatch(b, &r).await {
        Ok(list) => Response::json(200, serde_json::json!(list), &r.request_id),
        Err((status, code)) => Response::error(status, code, &r.request_id),
    }
}
async fn dispatch<B: Backends>(b: &B, r: &Request) -> Result<TriggerStatusList, Failure> {
    let params = crate::directory::match_path(PATH, &r.path).ok_or(MISSING)?;
    let record = r
        .credential_record(&b.credentials())
        .await
        .map_err(|e| e.status())?;
    let directory = b.directory();
    let now = directory.current_time_ms().await.map_err(|_| UNAVAILABLE)?;
    let snapshot = directory
        .snapshot(&record.org_id)
        .await
        .map_err(|_| UNAVAILABLE)?;
    let project = snapshot
        .projects
        .values()
        .find(|p| p.slug == params["p"] || p.id.as_str() == params["p"])
        .ok_or(MISSING)?;
    let scope = TenantScope {
        org_id: record.org_id.clone(),
        project_id: project.id.clone(),
    };
    let auth = |permission| {
        authorize(&record, &snapshot, now, &project.id, permission)
            .map_err(|_| (403, "auth.forbidden"))
    };
    auth(Scope::RunbooksRead)?;
    auth(Scope::ExecutionsRead)?;
    let store = b.execution(scope.clone());
    let notify = b.notify();
    let can_edit = auth(Scope::RunbooksWrite).is_ok();
    let mut changed = None;
    if r.method == "PUT" {
        let actor = crate::authoring::principal_key(auth(Scope::RunbooksWrite)?);
        let change: ScheduleChange =
            serde_json::from_value(r.body.clone()).map_err(|_| (422, "schedule.invalid"))?;
        let rb = change.runbook_id.parse().map_err(|_| MISSING)?;
        let (_, triggers) = published_triggers(&store, &scope, &rb)
            .await
            .map_err(|_| UNAVAILABLE)?
            .ok_or(MISSING)?;
        let kind = if triggers.schedule.iter().any(|s| s.id == change.trigger_id) {
            "schedule"
        } else if triggers.slack.iter().any(|s| s.id == change.trigger_id) {
            "slack"
        } else {
            return Err(MISSING);
        };
        notify
            .change_trigger(
                &scope,
                rb.as_str(),
                &format!("{kind}:{}", change.trigger_id),
                TriggerChange::Pause {
                    actor,
                    paused: change.paused,
                    at_ms: now,
                },
            )
            .await
            .map_err(|_| UNAVAILABLE)?;
        changed = Some(change);
    } else if r.method != "GET" {
        return Err((405, "request.method_not_allowed"));
    }
    let slug = r
        .query
        .get("runbook")
        .map(String::as_str)
        .filter(|_| changed.is_none());
    let mut items = notify
        .trigger_list(
            &scope,
            slug,
            changed
                .as_ref()
                .map(|c| (c.runbook_id.as_str(), c.trigger_id.as_str())),
        )
        .await
        .map_err(|_| UNAVAILABLE)?;
    for row in &mut items {
        let kind = if row.schedule {
            "schedule"
        } else if row.slack == Some(true) {
            "slack"
        } else {
            "webhook"
        };
        for item in &mut row.history {
            item.explanation = item.code.as_deref().map(|code| {
                crate::triggers::failure_message(
                    &format!("{kind}:{}", row.trigger_id),
                    &row.runbook_title,
                    code,
                )
            });
        }
        if !row.paused {
            row.next_at_ms = row.cron.as_deref().and_then(|cron| {
                Cron::parse(cron)?.next_tick(time_zone(row.timezone.as_deref()?)?, now)
            });
        }
        row.changed_by = row.changed_by.take().map(|actor| {
            actor
                .strip_prefix("human:")
                .and_then(|id| id.parse::<runbook_model::UserId>().ok())
                .and_then(|id| snapshot.users.get(&id))
                .map(|u| u.name.clone())
                .unwrap_or(actor)
        });
    }
    Ok(TriggerStatusList { items, can_edit })
}
