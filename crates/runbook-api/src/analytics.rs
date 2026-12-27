//! Admin-only reads over organization facts.
use crate::{Request, backends::Backends, directory::match_path, problem::Response};
use runbook_core::directory_operations::DirectoryOperations;
use runbook_core::{
    credentials::{CredentialPrincipal, Scope, authorize_directory_read},
    directory::{DirectoryStore, OrgRole},
};
use runbook_model::{OrganizationId, analytics_api::*};
use std::collections::BTreeMap;

pub(crate) fn recognizes(path: &str) -> bool {
    ROUTES.iter().any(|r| match_path(r.path, path).is_some())
}

/// The shared request map has one string per key. Retain every occurrence
/// on these routes with a separator forbidden in PostgreSQL text.
pub(crate) fn decode_query(raw: &str) -> Option<BTreeMap<String, String>> {
    decode_filters(raw, &FILTERS)
}
pub(crate) fn decode_filters(raw: &str, filters: &[&str]) -> Option<BTreeMap<String, String>> {
    let mut out = BTreeMap::<String, String>::new();
    for (k, v) in serde_urlencoded::from_str::<Vec<(String, String)>>(raw).ok()? {
        if v.contains('\0') {
            return None;
        }
        if let Some(old) = out.get_mut(&k) {
            if !filters.contains(&k.as_str()) {
                return None;
            }
            old.push('\0');
            old.push_str(&v);
        } else {
            out.insert(k, v);
        }
    }
    Some(out)
}
fn parse(r: &Request) -> Option<AnalyticsQuery> {
    let runs = r.path.ends_with("/runs");
    let series = r.path.ends_with("/series") || (runs && r.query.contains_key("bucket"));
    let breakdown = r.path.ends_with("/breakdown") || (runs && r.query.contains_key("by"));
    let mut q = AnalyticsQuery::default();
    if runs {
        if series && breakdown
            || series != r.query.contains_key("date")
            || (breakdown || r.query.contains_key("split")) != r.query.contains_key("key")
        {
            return None;
        }
        q.drill = Some(Drill {
            key: r.query.get("key").cloned(),
            date: r.query.get("date").cloned(),
            before: r.query.get("before").cloned(),
        });
    }
    for (k, v) in &r.query {
        match k.as_str() {
            "key" | "date" | "before" if runs => (),
            "from" => q.from = v.clone(),
            "to" => q.to = v.clone(),
            "tz" if runbook_spec::cron::time_zone(v).is_some() => q.tz = v.clone(),
            "bucket" if series && matches!(v.as_str(), "day" | "month") => {
                q.bucket = Some(v.clone())
            }
            "split" if series && DIMENSIONS[..5].contains(&v.as_str()) => q.split = Some(v.clone()),
            "by" if breakdown && DIMENSIONS.contains(&v.as_str()) => q.by = Some(v.clone()),
            "sort" if breakdown && SORTS.contains(&v.as_str()) => q.sort = v.clone(),
            "order" if breakdown && matches!(v.as_str(), "asc" | "desc") => q.asc = v == "asc",
            "limit" if breakdown => q.limit = v.parse().ok().filter(|n| (1..=1000).contains(n))?,
            name => {
                let idx = FILTERS.iter().position(|f| *f == name)?;
                for value in v.split('\0') {
                    if value.is_empty()
                        || match name {
                            "status" => !STATUSES.contains(&value),
                            "start_kind" => !START_KINDS.contains(&value),
                            "project" => value.parse::<runbook_model::ProjectId>().is_err(),
                            "runbook" => value.parse::<runbook_model::RunbookId>().is_err(),
                            "runner_group" => {
                                value.parse::<runbook_model::RunnerGroupId>().is_err()
                            }
                            _ => false,
                        }
                    {
                        return None;
                    }
                    q.filters[idx].push(value.to_owned());
                }
            }
        }
    }
    (series == q.bucket.is_some() && breakdown == q.by.is_some() && q.valid_dates()).then_some(q)
}

pub async fn handle<B: Backends>(b: &B, r: Request) -> Response {
    let id = &r.request_id;
    let err = |status, code| Response::error(status, code, id);
    let delivery = r.path.ends_with("/delivery");
    let capacity = r.path.ends_with("/function-capacity");
    if r.method != "GET" && !((delivery || capacity) && r.method == "PUT") {
        return err(405, "request.method_not_allowed");
    }
    let Ok(org) = ROUTES
        .iter()
        .find_map(|p| match_path(p.path, &r.path))
        .and_then(|mut p| p.remove("org"))
        .unwrap_or_default()
        .parse::<OrganizationId>()
    else {
        return err(404, "resource.not_found");
    };
    let caller = match r.credential_record(&b.credentials()).await {
        Ok(c) => c,
        Err(e) => {
            let (s, c) = e.status();
            return err(s, c);
        }
    };
    if org != caller.org_id {
        return err(404, "resource.not_found");
    }
    let directory = b.directory();
    let (Ok(snapshot), Ok(now)) = (
        directory.snapshot(&org).await,
        directory.current_time_ms().await,
    ) else {
        return err(503, "storage.unavailable");
    };
    let CredentialPrincipal::User { user_id, .. } = &caller.principal else {
        return err(403, "auth.forbidden");
    };
    if caller.projects.is_some()
        || !caller.scopes.contains(&if capacity {
            Scope::ProjectAdmin
        } else {
            Scope::ExecutionsRead
        })
        || !snapshot
            .users
            .get(user_id)
            .is_some_and(|u| u.active && matches!(u.role, OrgRole::Owner | OrgRole::Admin))
    {
        return err(403, "auth.forbidden");
    }
    if authorize_directory_read(&caller, &snapshot, now).is_err() {
        return err(401, "auth.invalid_credential");
    }
    if capacity {
        if !r.is_browser_session() {
            return err(403, "auth.forbidden");
        }
        let Some(project_id) = match_path(ROUTES[6].path, &r.path)
            .and_then(|p| p.get("project")?.parse::<runbook_model::ProjectId>().ok())
            .filter(|p| snapshot.projects.contains_key(p))
        else {
            return err(404, "resource.not_found");
        };
        let change = if r.method == "PUT" {
            let Ok(s) = serde_json::from_value::<FunctionCapacity>(r.body.clone()) else {
                return err(422, "request.invalid");
            };
            if r.body.get("slots").is_none() || s.slots.is_some_and(|n| n < 1) {
                return err(422, "request.invalid");
            }
            Some(s.slots)
        } else {
            None
        };
        return match b
            .function_limit(
                &runbook_core::catalog::TenantScope {
                    org_id: org,
                    project_id,
                },
                user_id,
                change,
            )
            .await
        {
            Ok(slots) => Response::json(200, serde_json::json!(FunctionCapacity { slots }), id),
            Err(_) => err(503, "storage.unavailable"),
        };
    }
    if delivery {
        if !r.is_browser_session() {
            return err(403, "auth.forbidden");
        }
        let update = if r.method == "PUT" {
            let Ok(s) = serde_json::from_value::<CostReportSettings>(r.body.clone()) else {
                return err(422, "request.invalid");
            };
            if !matches!(s.cadence.as_str(), "off" | "daily" | "weekly")
                || runbook_spec::cron::time_zone(&s.tz).is_none()
                || !(0.01..=10000.).contains(&s.multiplier)
                || !(0.0..=1e12).contains(&s.minimum_usd)
                || (!s.channel.is_empty() && !runbook_core::slack::valid_channel(&s.channel))
            {
                return err(422, "request.invalid");
            }
            if !s.channel.is_empty() && b.slack_app().is_none() {
                return err(409, "slack.app_not_configured");
            }
            Some(s)
        } else {
            None
        };
        return match b.report_settings(&org, update).await {
            Ok(settings) => Response::json(200, serde_json::json!(settings), id),
            Err(_) => err(503, "storage.unavailable"),
        };
    }
    let Some(q) = parse(&r) else {
        return err(422, "request.invalid");
    };
    match b.analytics(&org, q).await {
        Ok(body) => Response::json(200, body, id),
        Err(runbook_core::StoreError::InvalidBatch("analytics.invalid_zone")) => {
            err(422, "request.invalid")
        }
        Err(runbook_core::StoreError::Backend("analytics.query_timeout")) => {
            err(503, "analytics.query_timeout")
        }
        Err(_) => err(503, "storage.unavailable"),
    }
}
