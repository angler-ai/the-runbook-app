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
    let mut out = BTreeMap::<String, String>::new();
    for (k, v) in serde_urlencoded::from_str::<Vec<(String, String)>>(raw).ok()? {
        if v.contains('\0') {
            return None;
        }
        if let Some(old) = out.get_mut(&k) {
            if !FILTERS.contains(&k.as_str()) {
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
    let series = r.path.ends_with("/series");
    let breakdown = r.path.ends_with("/breakdown");
    let mut q = AnalyticsQuery::default();
    for (k, v) in &r.query {
        match k.as_str() {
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
    if r.method != "GET" {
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
        || !caller.scopes.contains(&Scope::ExecutionsRead)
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
