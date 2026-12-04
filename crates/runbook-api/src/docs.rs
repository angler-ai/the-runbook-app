//! The docs embedded in this release, available without a project or scope.
use crate::{Request, backends::Backends, problem::Response};
use runbook_core::{credentials::CredentialPrincipal, directory::DirectoryStore, docs};
use serde_json::{Value, json};

pub const SEARCH: &str = "/v1/docs/search";
pub const READ: &str = "/v1/docs/read";

pub fn recognizes(method: &str, path: &str) -> bool {
    method == "GET" && matches!(path, SEARCH | READ)
}

pub async fn handle<B: Backends>(backends: &B, r: Request) -> Response {
    match dispatch(backends, &r).await {
        Ok(body) => Response::json(200, body, &r.request_id),
        Err((status, code)) => Response::error(status, code, &r.request_id),
    }
}

async fn dispatch<B: Backends>(backends: &B, r: &Request) -> Result<Value, (u16, &'static str)> {
    let directory = backends.directory();
    let (record, _) = crate::me::authenticate::<B>(&backends.credentials(), &directory, r).await?;
    if let CredentialPrincipal::User { user_id, .. } = &record.principal {
        let snapshot = directory
            .snapshot(&record.org_id)
            .await
            .map_err(|_| (503, "storage.unavailable"))?;
        if !snapshot.users.get(user_id).is_some_and(|user| user.active) {
            return Err((403, "auth.forbidden"));
        }
    }
    let invalid = (400, "request.invalid_query");
    let query = |key| r.query.get(key).map(String::as_str);
    if r.path == SEARCH {
        let q = query("q").filter(|q| q.len() <= 1024).ok_or(invalid)?;
        return Ok(json!({"items": docs::search(q)}));
    }
    let path = query("path")
        .filter(|p| !p.trim().is_empty())
        .ok_or(invalid)?;
    let markdown = docs::read(path, query("section")).ok_or((404, "resource.not_found"))?;
    Ok(json!({"markdown": markdown}))
}
