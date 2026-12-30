//! Silent thread replies are disposable only after the runner has accounted
//! for their cost and removed the live detail or handed it to retention.
use crate::{Error, backends::PostgresBackends, drain::Drainer};
use runbook_api::{
    backends::{Backends, org_store},
    runner_proxy::{ASSERTION_HEADER, RunnerHttpRequest, sign_user},
};
use runbook_core::{
    retention::RunStore,
    runners::RunnerStore,
    signing::{USER_ASSERTION_TTL_S, UserAssertionClaims, body_hash},
};
use runbook_store_postgres::slack_replies::{Readiness, SILENT_REASON, SilentRun};
use serde_json::{Value, json};
use std::sync::Arc;

const PATH: &str = "/runner/v1/internal/slack-silent/v2";
const STORAGE: Error = Error("slack.storage_unavailable");

#[derive(Debug, PartialEq, Eq)]
pub enum Purge {
    Purged,
    Archived,
    Kept,
    Unsupported,
    Retry,
}

fn response(status: u16, body: &[u8]) -> Purge {
    let Ok(reply) = serde_json::from_slice::<Value>(body) else {
        return Purge::Retry;
    };
    match (status, reply["result"].as_str()) {
        (200, Some("kept")) => Purge::Kept,
        (200, Some("purged")) => Purge::Purged,
        (200, Some("archived")) => Purge::Archived,
        (404, _) if reply["error"]["code"] == "route.not_found" => Purge::Unsupported,
        // 0.8.0 checks agent writes before looking up a route when review is enabled.
        (409, _) if reply["error"]["code"] == "runner.config_review_upgrade_required" => {
            Purge::Unsupported
        }
        _ => Purge::Retry,
    }
}

async fn request(b: &PostgresBackends, job: &SilentRun) -> Option<Purge> {
    let Some(install) = &job.install else {
        return Some(Purge::Unsupported);
    };
    let record = b.runners().install_of(&job.scope.org_id).await.ok()??;
    if record.id.as_str() != install {
        // A replacement installation cannot confirm deletion on the old one.
        return Some(Purge::Unsupported);
    }
    let body = serde_json::to_vec(&json!({
        "execution_id": job.execution, "project_id": job.scope.project_id
    }))
    .ok()?;
    let at = b.wall_clock_ms() / 1000;
    let mut nonce = [0; 16];
    getrandom::fill(&mut nonce).ok()?;
    let claims = UserAssertionClaims {
        config_review: None,
        session_hash: None,
        fresh_mfa: None,
        group_projects_approval: None,
        iss: b.origin(),
        aud: format!("runner:{install}"),
        jti: format!("{:032x}", u128::from_be_bytes(nonce)),
        iat: at,
        exp: at + USER_ASSERTION_TTL_S,
        org_id: job.scope.org_id.to_string(),
        user_id: "system:slack-retention".into(),
        principal: "agent".into(),
        sponsor_id: None,
        org_role: "member".into(),
        project_roles: Default::default(),
        scopes: vec![],
        htm: "POST".into(),
        htu: PATH.into(),
        bh: body_hash(&body),
    };
    let assertion = sign_user(b, &claims).await.ok()?;
    let reply = b
        .runner_fetch(RunnerHttpRequest {
            url: format!("{}{PATH}", record.url.trim_end_matches('/')),
            method: "POST".into(),
            headers: vec![
                (ASSERTION_HEADER.into(), assertion),
                ("content-type".into(), "application/json".into()),
            ],
            body,
        })
        .await
        .ok()?;
    Some(response(reply.status, &reply.body))
}

impl Drainer {
    pub(crate) async fn slack_silent_pass(&self) -> Result<usize, Error> {
        let b = PostgresBackends::new(&self.config, Arc::new(tokio::sync::Semaphore::new(1)), None);
        self.slack_silent_with(async |job| request(&b, job).await.unwrap_or(Purge::Retry))
            .await
    }

    pub async fn slack_silent_with(
        &self,
        purge: impl AsyncFn(&SilentRun) -> Purge,
    ) -> Result<usize, Error> {
        let b = PostgresBackends::new(&self.config, Arc::new(tokio::sync::Semaphore::new(1)), None);
        let queue = org_store(
            &b,
            &"org_00000000000000000000000000"
                .parse()
                .map_err(|_| STORAGE)?,
        );
        let mut removed = 0;
        for _ in 0..self.settings.batch {
            let Some(job) = queue.claim_silent().await.map_err(|_| STORAGE)? else {
                break;
            };
            let id = &job.execution;
            let store = b.execution(job.scope.clone());
            let result = if job.give_up {
                crate::log::warning(
                    "slack",
                    &format!("Giving up silent cleanup for {id} after expiry or archival"),
                );
                Purge::Kept
            } else {
                match store.prepare_silent(id).await {
                    Ok(Readiness::Ready) => purge(&job).await,
                    Ok(Readiness::Keep) => Purge::Kept,
                    Ok(Readiness::Retry) | Err(_) => Purge::Retry,
                }
            };
            match result {
                Purge::Kept | Purge::Unsupported => {
                    if result == Purge::Unsupported {
                        crate::log::warning(
                            "slack",
                            &format!(
                                "Giving up silent cleanup for {id} because the runner does not support it"
                            ),
                        );
                    }
                    queue.keep_silent(id).await.map_err(|_| STORAGE)?
                }
                Purge::Purged | Purge::Archived
                    if store.delete_execution(id, SILENT_REASON).await.is_ok() =>
                {
                    removed += 1
                }
                _ => crate::log::warning("slack", &format!("Will retry silent cleanup for {id}")),
            }
        }
        Ok(removed)
    }
}

#[test]
fn only_a_confirmed_purge_or_archive_allows_deletion() {
    assert_eq!(response(200, br#"{"result":"archived"}"#), Purge::Archived);
    assert_eq!(response(200, br#"{"result":"kept"}"#), Purge::Kept);
    assert_eq!(response(200, br#"{"result":"purged"}"#), Purge::Purged);
    assert_eq!(
        response(404, br#"{"error":{"code":"route.not_found"}}"#),
        Purge::Unsupported
    );
    assert_eq!(
        response(
            409,
            br#"{"error":{"code":"runner.config_review_upgrade_required"}}"#
        ),
        Purge::Unsupported
    );
    assert_eq!(response(404, b""), Purge::Retry);
    assert_eq!(response(503, br#"{"result":"purged"}"#), Purge::Retry);
    assert_eq!(response(200, br#"{"result":"busy"}"#), Purge::Retry);
}
