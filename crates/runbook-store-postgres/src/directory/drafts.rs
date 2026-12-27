//! Drafts can be invalid and have no pins. Report only direct, unambiguous
//! recipient references. Do not return draft text or search arbitrary inputs.
use super::*;
use runbook_model::OffboardingItem;
use serde_json::Value;

fn assigned(source: &str, id: &str, name: Option<&str>) -> bool {
    let Ok(spec) = runbook_spec::parse(source) else {
        return false;
    };
    let matches = |value: &Value| {
        value.as_str().is_some_and(|v| {
            let user = v.strip_prefix("user:").unwrap_or(v);
            !v.starts_with("team:") && (user == id || Some(user) == name)
        })
    };
    let root = spec.source_json();
    if root["metadata"]["owners"]
        .as_array()
        .is_some_and(|v| v.iter().any(matches))
    {
        return true;
    }
    let mut bodies = vec![&root["spec"]["steps"], &root["spec"]["finally"]];
    while let Some(body) = bodies.pop() {
        for node in body.as_array().into_iter().flatten() {
            if matches(&node["assignee"])
                || node["approval"]["approvers"]["users"]
                    .as_array()
                    .is_some_and(|v| v.iter().any(matches))
            {
                return true;
            }
            for key in ["steps", "parallel", "catch", "finally"] {
                bodies.push(&node[key]);
            }
            for key in ["loop", "foreach"] {
                bodies.push(&node[key]["steps"]);
            }
            bodies.push(&node["switch"]["default"]["steps"]);
            for case in node["switch"]["cases"].as_array().into_iter().flatten() {
                bodies.push(&case["steps"]);
            }
        }
    }
    false
}

pub(super) async fn add(
    c: &Client,
    org: &OrganizationId,
    user: &UserId,
    items: &mut Vec<OffboardingItem>,
) -> Result<(), DirectoryError> {
    let mut after = String::new();
    loop {
        let rows=c.query("SELECT r.runbook_id,p.slug,r.slug,r.draft_source,
            CASE WHEN NOT EXISTS (SELECT FROM runbook.org_user other WHERE other.org_id=u.org_id AND other.name=u.name AND other.user_id<>u.user_id) THEN u.name END
            FROM runbook.runbook r JOIN runbook.project p USING(org_id,project_id)
            JOIN runbook.org_user u ON u.org_id=r.org_id AND u.user_id=$2
            LEFT JOIN LATERAL (SELECT source,pins FROM runbook.runbook_version
              WHERE org_id=r.org_id AND project_id=r.project_id AND runbook_id=r.runbook_id
              AND number IS NOT NULL ORDER BY number DESC LIMIT 1) v ON true
            WHERE r.org_id=$1 AND r.origin='ui' AND r.runbook_id>$3
              AND r.draft_source IS DISTINCT FROM convert_to(v.source,'UTF8')
              AND NOT EXISTS (SELECT FROM jsonb_each_text(v.pins::jsonb->'users') WHERE value=$2)
            ORDER BY r.runbook_id LIMIT 8",&[&org.as_str(),&user.as_str(),&after]).await.map_err(db)?;
        let last = rows.len() < 8;
        for row in rows {
            after = row.get(0);
            if let Ok(source) = std::str::from_utf8(row.get(3))
                && assigned(source, user.as_str(), row.get(4))
            {
                items.push(OffboardingItem {
                    kind: "draft".into(),
                    id: after.clone(),
                    project: row.get(1),
                    label: row.get(2),
                    references: vec![],
                    revision: None,
                    expires_at_ms: None,
                });
            }
        }
        if last {
            return Ok(());
        }
    }
}
