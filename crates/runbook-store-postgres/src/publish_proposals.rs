//! Publication proposal transitions share the app authoring transaction.
use crate::{
    PostgresExecutionStore,
    rows::{db, decode, encode, int, uint},
};
use runbook_core::{
    StoreError,
    catalog::TenantScope,
    credentials::{ActorKind, CredentialPrincipal, CredentialRecord},
    directory_operations::StoredResponse,
    publish_proposals::*,
};
use serde_json::{Value, json};
use tokio_postgres::{Client, Row};

const COLUMNS: &str = "proposal_id,status,created_at_ms,expires_at_ms,decided_at_ms,approver,result_version_id,intent::text,slack_notification_failed";

pub(crate) async fn policy(c: &Client, scope: &TenantScope) -> Result<PublishPolicy, StoreError> {
    let row = c.query_opt(
        "SELECT agent_publish,revision,changed_by,changed_at_ms,independent_review FROM runbook.project_publish_policy
         WHERE org_id=$1 AND project_id=$2",
        &[&scope.org_id.as_str(), &scope.project_id.as_str()],
    ).await.map_err(db)?;
    let Some(row) = row else {
        return Ok(PublishPolicy::default());
    };
    Ok(PublishPolicy {
        agent_publish: label(row.get(0))?,
        revision: uint(row.get(1))?,
        changed_by: parse_optional(Some(row.get(2)))?,
        changed_at_ms: Some(row.get(3)),
        independent_review: row.get(4),
    })
}

fn parse_optional<T: std::str::FromStr>(value: Option<&str>) -> Result<Option<T>, StoreError> {
    value
        .map(|s| {
            s.parse()
                .map_err(|_| StoreError::Backend("publish.invalid_stored_id"))
        })
        .transpose()
}

fn label<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, StoreError> {
    serde_json::from_value(json!(value)).map_err(|_| StoreError::Backend("publish.invalid_label"))
}

fn proposal(row: Row, now: i64) -> Result<PublishProposal, StoreError> {
    let expires_at = row.get(3);
    Ok(PublishProposal {
        proposal_id: row.get(0),
        status: label::<ProposalStatus>(row.get(1))?.live(expires_at, now),
        created_at: row.get(2),
        expires_at,
        decided_at: row.get(4),
        approver: parse_optional(row.get(5))?,
        result_version_id: parse_optional(row.get(6))?,
        intent: decode(row.get(7))?,
        slack_notification_failed: row.get(8),
        review: decode(row.get(9))?,
        review_url: row.get(10),
    })
}

pub(crate) async fn list(
    c: &Client,
    scope: &TenantScope,
    q: ProposalQuery,
) -> Result<Vec<PublishProposal>, StoreError> {
    let now = now(c).await?;
    let (before_ms, before_id) = q
        .before
        .map(|(ms, id)| (Some(ms), Some(id)))
        .unwrap_or_default();
    let rows = c.query(&format!(
        "SELECT {COLUMNS}, CASE WHEN $3::text IS NULL THEN '{{}}' ELSE review END, review_url
         FROM runbook.publish_proposal
         WHERE org_id=$1 AND project_id=$2
         AND ($3::text IS NULL OR proposal_id=$3)
         AND ($4::text IS NULL OR credential_key=$4)
         AND ($5::text IS NULL OR CASE WHEN status='open' AND expires_at_ms <= $6 THEN 'expired' ELSE status END=$5)
         AND ($7::bigint IS NULL OR (created_at_ms,proposal_id) < ($7,$8::text))
         ORDER BY created_at_ms DESC,proposal_id DESC LIMIT $9"),
        &[&scope.org_id.as_str(), &scope.project_id.as_str(), &q.id, &q.owner,
          &q.status.map(ProposalStatus::label), &now, &before_ms, &before_id, &i64::from(q.limit)],
    ).await.map_err(db)?;
    rows.into_iter().map(|row| proposal(row, now)).collect()
}

pub(crate) async fn now(c: &Client) -> Result<i64, StoreError> {
    Ok(c.query_one(
        "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint",
        &[],
    )
    .await
    .map_err(db)?
    .get(0))
}

pub(crate) async fn audit(
    c: &Client,
    scope: &TenantScope,
    now: i64,
    action: &str,
    mut detail: Value,
) -> Result<(), StoreError> {
    // App and Git publication share the publication audit log. The full
    // app event name distinguishes app decisions from Git workflow events.
    let category = match action {
        "runbook.archived"
        | "runbook.restored"
        | "project.function_capacity_changed"
        | "project.publish_policy_changed" => "policy_changed",
        "runbook.publish_applied" => "published",
        "runbook.publish_proposed" => "proposal_created",
        "runbook.publish_approved" => "approved",
        "runbook.publish_rejected" => "rejected",
        "runbook.publish_stale" => "proposal_superseded",
        "runbook.publish_withdrawn" => "proposal_closed",
        _ => return Err(StoreError::Backend("publish.invalid_audit_action")),
    };
    detail["event"] = json!(action);
    let actor = &detail["actor"];
    let principal = &detail["principal"];
    let actor_kind = actor["kind"]
        .as_str()
        .or(principal["User"]["actor"].as_str())
        .unwrap_or(if principal.get("Service").is_some() {
            "service"
        } else {
            "system"
        });
    let actor_id = actor["user_id"]
        .as_str()
        .or(actor["id"].as_str())
        .or(principal["User"]["user_id"].as_str())
        .or(detail["credential"]["id"].as_str())
        .unwrap_or("publication");
    c.execute(
        "INSERT INTO runbook.git_audit(org_id,project_id,action,occurred_at_ms,actor_kind,actor_id,runbook_id,proposal_id,disposition,details)
         VALUES($1,$2,$3,$4,$5,$6,$7,$8,'app_publish',$9)",
        &[
            &scope.org_id.as_str(), &scope.project_id.as_str(), &category, &now, &actor_kind, &actor_id,
            &detail["runbook_id"].as_str(), &detail["proposal_id"].as_str(), &encode(&detail)?,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn supersede(
    c: &Client,
    scope: &TenantScope,
    runbook: &runbook_model::RunbookId,
    keep: Option<&str>,
    now: i64,
) -> Result<(), StoreError> {
    let changed = c
        .query(
            "UPDATE runbook.publish_proposal SET status='stale',decided_at_ms=$4
         WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND status='open'
         AND expires_at_ms > $4 AND ($5::text IS NULL OR proposal_id<>$5)
         RETURNING proposal_id,intent::text",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &runbook.as_str(),
                &now,
                &keep,
            ],
        )
        .await
        .map_err(db)?;
    for row in changed {
        let id: &str = row.get(0);
        let intent: PublishIntent = decode(row.get(1))?;
        let mut detail = intent.audit(Some(id), &Value::Null);
        detail["stale_code"] = json!("publish.proposal_superseded");
        detail["actor"] = json!({"kind":"system","id":"publication"});
        audit(c, scope, now, "runbook.publish_stale", detail).await?;
    }
    Ok(())
}

fn reply(status: u16, body: Value) -> StoredResponse {
    StoredResponse {
        status,
        etag: None,
        body,
    }
}

async fn lock_submitter(
    c: &Client,
    scope: &TenantScope,
    intent: &PublishIntent,
    now: i64,
) -> Result<bool, StoreError> {
    let SubmitterCredential::Token { id } = &intent.credential else {
        return Ok(true);
    };
    let row = c
        .query_opt(
            "SELECT payload,revoked_at FROM runbook.credential WHERE org_id=$1 AND id=$2 FOR SHARE",
            &[&scope.org_id.as_str(), &id.as_str()],
        )
        .await
        .map_err(db)?;
    let Some(row) = row else { return Ok(false) };
    let record: CredentialRecord = decode(row.get(0))?;
    Ok(row.get::<_, Option<i64>>(1).is_none()
        && record.expires_at.is_none_or(|expiry| expiry > now)
        && record.principal == intent.proposer)
}

pub(crate) async fn commit(
    c: &Client,
    store: &PostgresExecutionStore,
    now: i64,
    command: PublishCommand,
) -> Result<StoredResponse, StoreError> {
    let scope = &store.scope;
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    match command {
        PublishCommand::SetPolicy {
            expected,
            mode,
            independent_review,
            user,
            actor_credential,
        } => {
            let previous = policy(c, scope).await?;
            if expected != previous.revision {
                return Err(StoreError::InvalidBatch("publish.policy_changed"));
            }
            let next = PublishPolicy {
                agent_publish: mode,
                revision: expected + 1,
                changed_by: Some(user),
                changed_at_ms: Some(now),
                independent_review,
            };
            let label = json!(mode);
            c.execute(
                "INSERT INTO runbook.project_publish_policy(org_id,project_id,agent_publish,revision,changed_by,changed_at_ms,independent_review)
                 VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(org_id,project_id) DO UPDATE
                 SET agent_publish=excluded.agent_publish,revision=excluded.revision,changed_by=excluded.changed_by,changed_at_ms=excluded.changed_at_ms,independent_review=excluded.independent_review",
                &[&org, &project, &label.as_str(), &int(next.revision)?, &next.changed_by.as_ref().map(|id| id.as_str()), &now, &independent_review],
            ).await.map_err(db)?;
            audit(c, scope, now, "project.publish_policy_changed", json!({
                "before": previous.agent_publish, "after": mode, "revision": next.revision,
                "independent_review": {"before": previous.independent_review, "after": independent_review},
                "actor": {"kind":"human","user_id":next.changed_by,"credential":actor_credential},
            })).await?;
            Ok(StoredResponse {
                status: 200,
                etag: Some(next.etag()),
                body: json!(next),
            })
        }
        PublishCommand::Confirm {
            intent,
            prepared,
            review,
            proposal,
        } => {
            if policy(c, scope).await?.revision != intent.publish_policy_revision {
                return Err(StoreError::InvalidBatch("function.review_stale"));
            }
            if !lock_submitter(c, scope, &intent, now).await? {
                return Err(StoreError::InvalidBatch("auth.invalid_credential"));
            }
            if let Some((id, url)) = proposal {
                store
                    .check_publish_in(c, &intent.runbook_id, intent.draft_revision, &prepared)
                    .await?;
                return queue(c, scope, now, *intent, review, id, url).await;
            }
            let mut prepared = prepared;
            prepared.publication = Some((intent.publisher(), now));
            let new_version = prepared.version_id.clone();
            let published = store
                .publish_in(
                    c,
                    &intent.runbook_id,
                    intent.draft_revision,
                    *prepared,
                    None,
                )
                .await?;
            if published.runbook_version_id == new_version {
                let (kind, actor) = match &intent.proposer {
                    CredentialPrincipal::User {
                        user_id,
                        actor: ActorKind::Human,
                    } => ("human", user_id.as_str()),
                    CredentialPrincipal::User {
                        user_id,
                        actor: ActorKind::Agent,
                    } => ("agent", user_id.as_str()),
                    _ => (
                        "service",
                        match &intent.credential {
                            SubmitterCredential::Token { id } => id.as_str(),
                            _ => return Err(StoreError::Backend("publish.invalid_principal")),
                        },
                    ),
                };
                crate::authoring::record_detached_publish(
                    c,
                    scope,
                    &intent.runbook_id,
                    now,
                    kind,
                    actor,
                )
                .await?;
            }
            let mut detail = intent.audit(None, &review);
            detail["result_version_id"] = json!(published.runbook_version_id);
            audit(c, scope, now, "runbook.publish_applied", detail).await?;
            Ok(reply(201, json!(published)))
        }
        PublishCommand::Withdraw {
            id,
            credential,
            approver,
        } => {
            let row = c
                .query_opt(
                    &format!(
                        "SELECT {COLUMNS},review,review_url FROM runbook.publish_proposal
                 WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3
                 AND (credential_key=$4 OR $5) FOR UPDATE"
                    ),
                    &[&org, &project, &id, &credential.key(), &approver.is_some()],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?;
            let proposal = proposal(row, now)?;
            match proposal.status {
                ProposalStatus::Withdrawn => return Ok(reply(200, json!({"status":"withdrawn"}))),
                ProposalStatus::Open => {}
                _ => return Ok(reply(409, json!({"code":"publish.proposal_closed"}))),
            }
            c.execute(
                "UPDATE runbook.publish_proposal SET status='withdrawn',decided_at_ms=$4,approver=$5
                 WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3",
                &[&org, &project, &id, &now, &approver.as_ref().map(|user| user.as_str())],
            ).await.map_err(db)?;
            let mut detail = proposal.intent.audit(Some(&id), &proposal.review);
            if let Some(user) = approver {
                detail["actor"] = json!({"kind":"human","user_id":user,"credential":credential});
            }
            audit(c, scope, now, "runbook.publish_withdrawn", detail).await?;
            Ok(reply(200, json!({"status":"withdrawn"})))
        }
        PublishCommand::Decide {
            id,
            digest,
            user,
            actor_credential,
            decision,
        } => {
            let row = c
                .query_opt(
                    &format!(
                        "SELECT {COLUMNS},review,review_url FROM runbook.publish_proposal
                 WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3 FOR UPDATE"
                    ),
                    &[&org, &project, &id],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?;
            let proposal = proposal(row, now)?;
            if proposal.status != ProposalStatus::Open {
                if proposal.status == ProposalStatus::Expired {
                    c.execute(
                        "UPDATE runbook.publish_proposal SET status='expired'
                         WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3 AND status='open'",
                        &[&org, &project, &id],
                    )
                    .await
                    .map_err(db)?;
                }
                let code = if proposal.status == ProposalStatus::Stale
                    && !matches!(decision, ProposalDecision::Reject { .. })
                {
                    "publish.proposal_stale"
                } else {
                    "publish.proposal_closed"
                };
                return Ok(reply(409, json!({"code":code})));
            }
            if proposal.intent.review_digest != digest {
                return Err(StoreError::InvalidBatch("publish.proposal_stale"));
            }
            let intent = &proposal.intent;
            let mut detail = intent.audit(Some(&id), &proposal.review);
            detail["approver"] = json!(user);
            detail["actor"] = json!({"kind":"human","user_id":user,"credential":actor_credential});
            let (status, response, action, result) = match decision {
                ProposalDecision::Reject { reason } => {
                    detail["reason"] = json!(reason);
                    (
                        "rejected",
                        reply(200, json!({"status":"rejected"})),
                        "runbook.publish_rejected",
                        None,
                    )
                }
                decision => {
                    let result = match decision {
                        ProposalDecision::Stale { code } => Err(code),
                        ProposalDecision::Approve(mut prepared) => {
                            prepared.publication = Some((format!("human:{user}"), now));
                            if intent.snapshot_digest != prepared.snapshot_digest
                                || policy(c, scope).await?.revision
                                    != intent.publish_policy_revision
                                || !lock_submitter(c, scope, intent, now).await?
                            {
                                Err("publish.review_changed".into())
                            } else {
                                let new_version = prepared.version_id.clone();
                                match store
                                    .publish_in(
                                        c,
                                        &intent.runbook_id,
                                        intent.draft_revision,
                                        *prepared,
                                        Some(&id),
                                    )
                                    .await
                                {
                                    Ok(version) => {
                                        if version.runbook_version_id == new_version {
                                            crate::authoring::record_detached_publish(
                                                c,
                                                scope,
                                                &intent.runbook_id,
                                                now,
                                                "human",
                                                user.as_str(),
                                            )
                                            .await?;
                                        }
                                        Ok(version)
                                    }
                                    Err(StoreError::InvalidBatch(code))
                                        if matches!(
                                            code,
                                            "catalog.draft_conflict"
                                                | "runbook.git_managed"
                                                | "function.head_changed"
                                                | "function.policy_changed"
                                                | "function.binding_changed"
                                                | "function.review_stale"
                                                | "spec.function_image_retired"
                                        ) =>
                                    {
                                        Err(code.into())
                                    }
                                    Err(e) => return Err(e),
                                }
                            }
                        }
                        ProposalDecision::Reject { .. } => unreachable!(),
                    };
                    match result {
                        Ok(version) => {
                            detail["result_version_id"] = json!(version.runbook_version_id);
                            (
                                "approved",
                                reply(200, json!({"status":"approved","version":version})),
                                "runbook.publish_approved",
                                Some(version.runbook_version_id),
                            )
                        }
                        Err(code) => {
                            detail["stale_code"] = json!(code);
                            (
                                "stale",
                                reply(
                                    409,
                                    json!({"code":"publish.proposal_stale","reason_code":code}),
                                ),
                                "runbook.publish_stale",
                                None,
                            )
                        }
                    }
                }
            };
            c.execute(
                "UPDATE runbook.publish_proposal SET status=$4,decided_at_ms=$5,approver=$6,result_version_id=$7
                 WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3",
                &[&org, &project, &id, &status, &now, &user.as_str(), &result.as_ref().map(|id| id.as_str())],
            ).await.map_err(db)?;
            audit(c, scope, now, action, detail).await?;
            Ok(response)
        }
    }
}

async fn queue(
    c: &Client,
    scope: &TenantScope,
    now: i64,
    intent: PublishIntent,
    review: Value,
    id: String,
    url: String,
) -> Result<StoredResponse, StoreError> {
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let credential = intent.credential.key();
    let runbook = intent.runbook_id.as_str();
    let revision = int(intent.draft_revision)?;
    c.execute(
        "UPDATE runbook.publish_proposal SET status='expired'
         WHERE org_id=$1 AND status='open' AND expires_at_ms <= $2
         AND runbook_id=$3",
        &[&org, &now, &runbook],
    )
    .await
    .map_err(db)?;
    if let Some(row) = c.query_opt(&format!(
        "SELECT {COLUMNS},review,review_url FROM runbook.publish_proposal WHERE org_id=$1 AND project_id=$2
         AND credential_key=$3 AND runbook_id=$4 AND draft_revision=$5 AND review_digest=$6 AND status='open'"),
        &[&org, &project, &credential, &runbook, &revision, &intent.review_digest],
    ).await.map_err(db)? {
        return Ok(proposal(row, now)?.accepted());
    }
    let counted = c
        .query_one(
            "SELECT count(*), min(expires_at_ms) FROM runbook.publish_proposal
         WHERE org_id=$1 AND credential_key=$2 AND status='open' AND expires_at_ms > $3
         AND runbook_id<>$4",
            &[&org, &credential, &now, &runbook],
        )
        .await
        .map_err(db)?;
    if counted.get::<_, i64>(0) >= MAX_OPEN_PER_CREDENTIAL {
        let oldest: i64 = counted.get(1);
        let seconds = oldest.saturating_sub(now).saturating_add(999) / 1000;
        return Ok(reply(
            429,
            json!({"code":"publish.rate_limited","retry_after":seconds}),
        ));
    }
    supersede(c, scope, &intent.runbook_id, None, now).await?;
    let expires = now.saturating_add(PROPOSAL_TTL_MS);
    c.execute(
        "INSERT INTO runbook.publish_proposal(org_id,project_id,proposal_id,runbook_id,draft_revision,
         credential_key,review_digest,status,created_at_ms,expires_at_ms,intent,review,review_url)
         VALUES($1,$2,$3,$4,$5,$6,$7,'open',$8,$9,$10::text::jsonb,$11,$12)",
        &[&org, &project, &id, &runbook, &revision, &credential, &intent.review_digest,
          &now, &expires, &encode(&intent)?, &encode(&review)?, &url],
    ).await.map_err(db)?;
    let detail = intent.audit(Some(&id), &review);
    audit(c, scope, now, "runbook.publish_proposed", detail).await?;
    let notification = PublishSlackIntent {
        runbook: intent.runbook_slug.clone(),
        draft_revision: intent.draft_revision,
        classification: intent.classification,
        sponsor: match &intent.proposer {
            CredentialPrincipal::User { user_id, .. } => Some(user_id.clone()),
            _ => None,
        },
        expires_at: expires,
        review_url: url.clone(),
    };
    c.execute(
        "INSERT INTO runbook.publish_slack_intent(org_id,project_id,proposal_id,body)
         SELECT $1,$2,$3,$4::text::jsonb WHERE EXISTS
         (SELECT 1 FROM runbook.project_slack WHERE org_id=$1 AND project_id=$2 AND url IS NOT NULL)",
        &[&org, &project, &id, &encode(&notification)?],
    ).await.map_err(db)?;
    Ok(PublishProposal {
        proposal_id: id,
        intent,
        review,
        review_url: url,
        status: ProposalStatus::Open,
        created_at: now,
        expires_at: expires,
        decided_at: None,
        approver: None,
        result_version_id: None,
        slack_notification_failed: false,
    }
    .accepted())
}

const SLACK_ATTEMPTS: i32 = 3;
const SLACK_LEASE_MS: i64 = 120_000;

pub struct ClaimedPublishSlack {
    pub proposal_id: String,
    pub attempt: i32,
    pub intent: PublishSlackIntent,
}

/// Lease available intents without holding a database connection through HTTP.
pub async fn claim_slack(
    store: &PostgresExecutionStore,
    limit: usize,
) -> Result<Vec<ClaimedPublishSlack>, StoreError> {
    let scope = &store.scope;
    let conn = store.pool.get().await.map_err(crate::rows::connection)?;
    let c = conn.client();
    let now = now(c).await?;
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let limit = i64::try_from(limit).unwrap_or(i64::MAX);
    // A worker may have died after claiming the final attempt.
    c.execute(
        "UPDATE runbook.publish_proposal p SET slack_notification_failed=true
         FROM runbook.publish_slack_intent i
         WHERE p.org_id=$1 AND p.project_id=$2 AND p.status='open' AND p.expires_at_ms > $3
         AND (p.org_id,p.project_id,p.proposal_id)=(i.org_id,i.project_id,i.proposal_id)
         AND i.attempts=$4 AND i.next_attempt_at_ms <= $3 AND NOT p.slack_notification_failed",
        &[&org, &project, &now, &SLACK_ATTEMPTS],
    )
    .await
    .map_err(db)?;
    let rows = c.query(
        "UPDATE runbook.publish_slack_intent i SET attempts=i.attempts+1,next_attempt_at_ms=$6
         WHERE i.org_id=$1 AND i.project_id=$2 AND i.proposal_id IN (
            SELECT ready.proposal_id FROM runbook.publish_slack_intent ready
            JOIN runbook.publish_proposal p USING(org_id,project_id,proposal_id)
            WHERE ready.org_id=$1 AND ready.project_id=$2 AND ready.attempts<$4
            AND ready.next_attempt_at_ms <= $3 AND p.status='open' AND p.expires_at_ms > $3
            ORDER BY ready.next_attempt_at_ms,ready.proposal_id LIMIT $5 FOR UPDATE OF ready SKIP LOCKED
         ) RETURNING i.proposal_id,i.attempts,i.body::text",
        &[&org, &project, &now, &SLACK_ATTEMPTS, &limit, &now.saturating_add(SLACK_LEASE_MS)],
    ).await.map_err(db)?;
    rows.into_iter()
        .map(|row| {
            Ok(ClaimedPublishSlack {
                proposal_id: row.get(0),
                attempt: row.get(1),
                intent: decode(row.get(2))?,
            })
        })
        .collect()
}

pub async fn finish_slack(
    store: &PostgresExecutionStore,
    claim: &ClaimedPublishSlack,
    sent: bool,
) -> Result<(), StoreError> {
    let scope = &store.scope;
    let conn = store.pool.get().await.map_err(crate::rows::connection)?;
    let c = conn.client();
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let id = &claim.proposal_id;
    let attempt = claim.attempt;
    if sent {
        c.execute(
            "WITH sent AS (
               DELETE FROM runbook.publish_slack_intent
               WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3 AND attempts=$4 RETURNING proposal_id
             )
             UPDATE runbook.publish_proposal SET slack_notification_failed=false
             WHERE org_id=$1 AND project_id=$2 AND proposal_id IN (SELECT proposal_id FROM sent)
             AND slack_notification_failed",
            &[&org, &project, id, &attempt],
        )
        .await
        .map_err(db)?;
    } else if attempt < SLACK_ATTEMPTS {
        let retry_at = now(c).await?.saturating_add(15_000 * i64::from(attempt));
        c.execute(
            "UPDATE runbook.publish_slack_intent SET next_attempt_at_ms=$5
             WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3 AND attempts=$4",
            &[&org, &project, id, &attempt, &retry_at],
        )
        .await
        .map_err(db)?;
    } else {
        c.execute(
            "UPDATE runbook.publish_proposal p SET slack_notification_failed=true
             WHERE p.org_id=$1 AND p.project_id=$2 AND p.proposal_id=$3 AND EXISTS (
                 SELECT 1 FROM runbook.publish_slack_intent i
                 WHERE (i.org_id,i.project_id,i.proposal_id)=(p.org_id,p.project_id,p.proposal_id)
                 AND i.attempts=$4
             )",
            &[&org, &project, id, &attempt],
        )
        .await
        .map_err(db)?;
    }
    Ok(())
}

pub async fn prune_reviews(store: &PostgresExecutionStore, limit: usize) -> Result<(), StoreError> {
    let scope = &store.scope;
    store.transaction(crate::execution::READ_COMMITTED, async |c| {
        let cutoff = now(c).await?.saturating_sub(30 * PROPOSAL_TTL_MS);
        c.execute(
            "WITH pruned AS (
               UPDATE runbook.publish_proposal SET review=(review::jsonb || jsonb_build_object('before_source', NULL, 'after_source', NULL, 'artifacts', '{}'::jsonb))::text,review_pruned=true
               WHERE org_id=$1 AND project_id=$2 AND proposal_id IN (
                 SELECT proposal_id FROM runbook.publish_proposal WHERE org_id=$1 AND project_id=$2
                 AND COALESCE(decided_at_ms,expires_at_ms) <= $3 AND NOT review_pruned
                 ORDER BY COALESCE(decided_at_ms,expires_at_ms),proposal_id LIMIT $4 FOR UPDATE SKIP LOCKED
               ) RETURNING proposal_id
             )
             DELETE FROM runbook.publish_slack_intent WHERE org_id=$1 AND project_id=$2
             AND proposal_id IN (SELECT proposal_id FROM pruned)",
            &[&scope.org_id.as_str(), &scope.project_id.as_str(), &cutoff, &i64::try_from(limit).unwrap_or(i64::MAX)],
        ).await.map_err(db)?;
        Ok(())
    }).await
}
