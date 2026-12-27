//! Human organization administrators only. Both outputs use the same filter.
use crate::{
    Credential, Request,
    backends::Backends,
    directory::match_path,
    problem::{Attachment, Response},
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use runbook_core::{
    credentials::authorize_organization, directory::DirectoryStore,
    directory_operations::DirectoryOperations, identity::OrgAction,
};
use runbook_model::{AuditEntry, AuditQuery};
use serde_json::json;
use sha2::{Digest, Sha256};

pub fn recognizes(path: &str) -> bool {
    ["/v1/orgs/{org}/audit", "/v1/orgs/{org}/audit.csv"]
        .iter()
        .any(|p| match_path(p, path).is_some())
}
fn parse(r: &Request) -> Option<(AuditQuery, String)> {
    let mut q = AuditQuery {
        export: r.path.ends_with(".csv"),
        limit: 50,
        ..Default::default()
    };
    if q.export {
        q.limit = 10000;
    }
    for (k, v) in &r.query {
        if v.len() > 512 || v.is_empty() {
            return None;
        }
        match k.as_str() {
            "actor" => q.actor = Some(v.clone()),
            "project" => q.project = Some(v.clone()),
            "action" => q.action = Some(v.clone()),
            "from" => q.from = Some(v.clone()),
            "until" => q.until = Some(v.clone()),
            "limit" if !q.export => q.limit = v.parse().ok().filter(|n| (1..=100).contains(n))?,
            "cursor" if !q.export => (),
            _ => return None,
        }
    }
    if !q.valid_dates() {
        return None;
    }
    let binding = URL_SAFE_NO_PAD.encode(Sha256::digest(
        json!([r.path, q.actor, q.action, q.project, q.from, q.until]).to_string(),
    ));
    if let Some(value) = r.query.get("cursor") {
        let (bound, at, id): (String, String, i64) =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(value).ok()?).ok()?;
        if bound != binding || !valid_timestamp(&at) || id <= 0 {
            return None;
        }
        q.before = Some((at, id));
    }
    Some((q, binding))
}
fn valid_timestamp(s: &str) -> bool {
    let Some((day, time)) = s.split_once('T') else {
        return false;
    };
    let dates = AuditQuery {
        from: Some(day.into()),
        ..Default::default()
    };
    dates.valid_dates()
        && time.len() == 16
        && time.is_ascii()
        && time.ends_with('Z')
        && time.as_bytes()[8] == b'.'
        && time[9..15].bytes().all(|b| b.is_ascii_digit())
        && time[0..8]
            .split(':')
            .zip([24, 60, 60])
            .filter(|(part, n)| part.len() == 2 && part.parse::<u8>().is_ok_and(|v| v < *n))
            .count()
            == 3
}
fn cell(out: &mut String, v: &str) {
    out.push('"');
    if v.starts_with(char::is_control) || v.trim_start().starts_with(['=', '+', '-', '@']) {
        out.push('\'')
    }
    for c in v.chars() {
        if c == '"' {
            out.push('"')
        }
        out.push(if c.is_control() { ' ' } else { c })
    }
    out.push('"');
}
fn csv(rows: &[AuditEntry]) -> Option<Vec<u8>> {
    let mut out = String::new();
    let mut line = |values: [&str; 10]| {
        for (i, v) in values.iter().enumerate() {
            if i > 0 {
                out.push(',')
            }
            cell(&mut out, v)
        }
        out.push_str("\r\n");
        (out.len() <= 5 * 1024 * 1024).then_some(())
    };
    line([
        "When (UTC)",
        "Person",
        "Actor kind",
        "Credential kind",
        "Project",
        "Action",
        "Target kind",
        "Target",
        "Before",
        "After",
    ])?;
    for r in rows {
        line([
            &r.at,
            r.actor_id.as_deref().unwrap_or(""),
            &r.actor_kind,
            r.credential_kind.as_deref().unwrap_or(""),
            r.project_id.as_deref().unwrap_or(""),
            &r.action,
            &r.target_kind,
            r.target_id.as_deref().unwrap_or(""),
            r.old_value.as_deref().unwrap_or(""),
            r.new_value.as_deref().unwrap_or(""),
        ])?;
    }
    Some(out.into_bytes())
}
pub async fn handle<B: Backends>(b: &B, r: Request) -> Response {
    let fail = |status, code| Response::error(status, code, &r.request_id);
    if r.method != "GET" {
        return fail(405, "request.method_not_allowed");
    }
    let Some(Credential::Session(s)) = &r.credential else {
        return fail(
            if r.credential.is_none() { 401 } else { 403 },
            "auth.forbidden",
        );
    };
    let Some(record) = s.principal.as_deref().filter(|_| s.scopes.is_none()) else {
        return fail(403, "auth.forbidden");
    };
    let org = &record.org_id;
    if r.path.split('/').nth(3) != Some(org.as_str()) {
        return fail(404, "resource.not_found");
    }
    let d = b.directory();
    let storage = || fail(503, "storage.unavailable");
    let Ok(now) = d.current_time_ms().await else {
        return storage();
    };
    let Ok(snapshot) = d.snapshot(org).await else {
        return storage();
    };
    if authorize_organization(record, &snapshot, now, OrgAction::ManageMemberships).is_err() {
        return fail(403, "auth.forbidden");
    }
    let Some((q, binding)) = parse(&r) else {
        return fail(400, "request.invalid_query");
    };
    // Import one bounded page on demand. Outages leave the last success visible.
    if q.before.is_none()
        && let Ok(after) = d.audit_import(None, None).await
        && let Ok(Some(batch)) = b.auth_internal("audit", json!({"after":after})).await
    {
        let _ = d.audit_import(None, Some(batch)).await;
    }
    let Ok((mut page, count)) = d.audit_page(org, &q).await else {
        return storage();
    };
    if q.export {
        if count <= 10000
            && let Some(bytes) = csv(&page.items)
        {
            return Response::attachment(
                200,
                Attachment {
                    content_type: "text/csv; charset=utf-8",
                    filename: "organization-audit.csv".into(),
                    bytes,
                    inline: false,
                },
                &r.request_id,
            );
        }
        let mut error = fail(413, "audit.export_too_large");
        error.body["detail"] = json!(format!(
            "{count} matching rows. Narrow your filters to fit 10,000 rows and 5 MiB."
        ));
        return error;
    }
    if page.items.len() > q.limit {
        page.items.truncate(q.limit);
        if let Some(row) = page.items.last() {
            page.next_cursor = Some(URL_SAFE_NO_PAD.encode(
                json!([binding, row.at, row.id.parse::<i64>().unwrap_or_default()]).to_string(),
            ));
        }
    }
    Response::json(200, json!(page), &r.request_id)
}
#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn spreadsheet_cells_are_inert() {
        for v in ["=SUM(A1)", " +1", "-2", " @x", "\tformula", "\r\n=1"] {
            let mut s = String::new();
            cell(&mut s, v);
            assert!(s.starts_with("\"'"));
            assert!(!s.contains(['\t', '\r', '\n']));
        }
        let mut s = String::new();
        cell(&mut s, "a,\"b");
        assert_eq!(s, "\"a,\"\"b\"");
        assert!(valid_timestamp("2026-12-26T00:00:00.000123Z"));
        assert!(!valid_timestamp("2026-12-26T24:00:00.000123Z"));
    }
}
