//! Private staging and a single generation for native draft tests.
use crate::{
    PostgresExecutionStore, functions,
    publish::lock_project_catalog,
    rows::{connection, db},
};
use runbook_core::{
    StoreError,
    catalog::TenantScope,
    function_admission::{DraftFunctionTest, DraftTestState, DraftTestUpdate},
};
use runbook_model::{UserId, function::*};
use serde_json::{Value, json};
use tokio_postgres::{Client, Row};

fn encode(value: &impl serde::Serialize) -> Result<String, StoreError> {
    serde_json::to_string(value).map_err(|_| StoreError::Backend("postgres.encode_failed"))
}
fn decode<T: serde::de::DeserializeOwned>(value: &str) -> Result<T, StoreError> {
    serde_json::from_str(value).map_err(|_| StoreError::Backend("postgres.decode_failed"))
}
fn state(row: &Row) -> Result<DraftTestState, StoreError> {
    decode(
        row.get::<_, Option<&str>>("result")
            .ok_or(StoreError::Backend("function.test_state_missing"))?,
    )
}
async fn clock(c: &Client) -> Result<i64, StoreError> {
    c.query_one(
        "SELECT (extract(epoch from clock_timestamp())*1000)::bigint",
        &[],
    )
    .await
    .map(|row| row.get(0))
    .map_err(db)
}

async fn live_session(c: &Client, draft: &DraftFunctionTest) -> Result<bool, StoreError> {
    c.query_one(
        r#"SELECT EXISTS(SELECT 1 FROM auth.session s JOIN auth."user" u ON u.id=s.user_id
          WHERE s.id=$1 AND s.user_id=$2 AND s.expires_at>clock_timestamp()
            AND s.mfa_generation=u.mfa_generation AND u.email_verified)"#,
        &[&draft.session_id, &draft.auth_user_id],
    )
    .await
    .map(|row| row.get(0))
    .map_err(db)
}

fn view(row: &Row, test: DraftTestState, now: i64) -> Value {
    let expires: i64 = row.get("expires_at_ms");
    let mut result = test.outcome.unwrap_or_else(|| {
        if expires <= now
            || test
                .claim
                .as_ref()
                .is_some_and(|claim| claim.deadline_ms <= now)
        {
            json!({"status":"expired"})
        } else if test.claim.is_some() {
            json!({"status":"running"})
        } else {
            json!({"status":"queued"})
        }
    });
    result["id"] = json!(row.get::<_, &str>("id"));
    result["code_digest"] = json!(test.code_digest);
    result["expires_at_ms"] = json!(expires);
    result["excluded_connections"] = json!(test.excluded_connections);
    result
}

impl PostgresExecutionStore {
    pub async fn queue_function_test(&self, draft: DraftFunctionTest) -> Result<Value, StoreError> {
        self.transaction(crate::execution::READ_COMMITTED, async |c| {
            let scope = &self.scope;
            // Serialize only admission counters within this org. The order is
            // stable across projects and no catalog writer takes the quota lock.
            c.execute("SELECT pg_advisory_xact_lock(hashtextextended($1, 0))",
                &[&format!("function-admission/{}", scope.org_id)]).await.map_err(db)?;
            lock_project_catalog(c, scope).await?;
            let now = clock(c).await?;
            let policy = functions::policy(c, scope).await?;
            if !policy.enabled || policy.revision != draft.policy_revision
                || policy.group_id.as_deref() != Some(&draft.execution.group_id) {
                return Err(StoreError::InvalidBatch("function.policy_changed"));
            }
            if !live_session(c, &draft).await? {
                return Err(StoreError::InvalidBatch("auth.session_expired"));
            }
            if draft.expires_at_ms <= now {
                return Err(StoreError::InvalidBatch("function.test_expired"));
            }
            if let Some(row) = c.query_opt("SELECT id,actor_id,expires_at_ms,result FROM runbook.function_draft_test
                WHERE org_id=$1 AND project_id=$2 AND id=$3",
                &[&scope.org_id.as_str(), &scope.project_id.as_str(), &draft.id]).await.map_err(db)? {
                let current = state(&row)?;
                if row.get::<_, &str>("actor_id") != draft.actor.as_str()
                    || current.request_fingerprint != draft.request_fingerprint {
                    return Err(StoreError::InvalidBatch("request.idempotency_key_reused"));
                }
                return Ok(view(&row, current, now));
            }
            c.execute("UPDATE runbook.function_draft_test SET payload=NULL WHERE org_id=$1
                AND expires_at_ms<=$2 AND payload IS NOT NULL", &[&scope.org_id.as_str(), &now]).await.map_err(db)?;
            // Cap queued submissions separately. Actual starts, concurrent
            // sandboxes and measured compute share the runner ledger with
            // published work. A queued draft has not consumed compute.
            let row = c.query_one("SELECT
                count(*) FILTER (WHERE payload IS NOT NULL AND expires_at_ms>$3),
                count(*) FILTER (WHERE project_id=$2 AND payload IS NOT NULL AND expires_at_ms>$3),
                count(*) FILTER (WHERE project_id=$2 AND requested_at_ms>$4)
                FROM runbook.function_draft_test WHERE org_id=$1
                    AND (expires_at_ms>$3 OR requested_at_ms>$4)",
                &[&scope.org_id.as_str(), &scope.project_id.as_str(), &now, &now.saturating_sub(86_400_000)])
                .await.map_err(db)?;
            if row.get::<_, i64>(0) >= i64::from(DEFAULT_FUNCTION_ORG_CONCURRENCY)
                || row.get::<_, i64>(1) >= i64::from(DEFAULT_FUNCTION_PROJECT_CONCURRENCY)
                || row.get::<_, i64>(2) >= i64::from(DEFAULT_FUNCTION_DAILY_ADMISSIONS)
 {
                return Err(StoreError::InvalidBatch("function.test_quota"));
            }
            let next = DraftTestState {
                request_fingerprint: draft.request_fingerprint.clone(), code_digest: draft.code_digest.clone(),
                excluded_connections: draft.excluded_connections.clone(), claim: None, outcome: None,
            };
            let row = c.query_one("INSERT INTO runbook.function_draft_test
                (org_id,project_id,id,actor_id,policy_revision,group_id,requested_at_ms,expires_at_ms,allocation_ms,payload,result,function_name)
                VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12) RETURNING id,expires_at_ms",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&draft.id,&draft.actor.as_str(),
                &crate::rows::int(draft.policy_revision)?,&draft.execution.group_id,&now,&draft.expires_at_ms,
                &draft.allocation_ms,&encode(&draft)?,&encode(&next)?,&draft.function_name]).await.map_err(db)?;
            Ok(view(&row, next, now))
        }).await
    }

    pub async fn function_test_result(
        &self,
        actor: &UserId,
        id: &str,
    ) -> Result<Value, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let row = c
            .query_opt(
                "SELECT id,expires_at_ms,result FROM runbook.function_draft_test
            WHERE org_id=$1 AND project_id=$2 AND id=$3 AND actor_id=$4",
                &[
                    &self.scope.org_id.as_str(),
                    &self.scope.project_id.as_str(),
                    &id,
                    &actor.as_str(),
                ],
            )
            .await
            .map_err(db)?
            .ok_or(StoreError::NotFound)?;
        Ok(view(&row, state(&row)?, clock(c).await?))
    }

    pub async fn load_function_test(
        &self,
        id: &str,
    ) -> Result<Option<(TenantScope, DraftFunctionTest, DraftTestState)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let row = c
            .query_opt(
                "SELECT project_id,payload,result FROM runbook.function_draft_test
            WHERE org_id=$1 AND id=$2 AND payload IS NOT NULL
                AND expires_at_ms>(extract(epoch from clock_timestamp())*1000)::bigint",
                &[&self.scope.org_id.as_str(), &id],
            )
            .await
            .map_err(db)?;
        let Some(row) = row else { return Ok(None) };
        let scope = TenantScope {
            org_id: self.scope.org_id.clone(),
            project_id: row
                .get::<_, &str>("project_id")
                .parse()
                .map_err(|_| StoreError::Backend("catalog.invalid_project"))?,
        };
        let draft = decode(row.get("payload"))?;
        if !live_session(c, &draft).await? {
            return Ok(None);
        }
        Ok(Some((scope, draft, state(&row)?)))
    }

    pub async fn update_function_test(
        &self,
        draft: &DraftFunctionTest,
        update: DraftTestUpdate,
    ) -> Result<Value, StoreError> {
        self.transaction(crate::execution::READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            let policy = functions::policy(c, &self.scope).await?;
            if !policy.enabled || policy.revision != draft.policy_revision
                || policy.group_id.as_deref() != Some(&draft.execution.group_id) {
                return Err(StoreError::InvalidBatch("function.policy_changed"));
            }
            if !live_session(c, draft).await? {
                return Err(StoreError::InvalidBatch("auth.session_expired"));
            }
            let now = clock(c).await?;
            let row = c.query_opt("SELECT id,expires_at_ms,result FROM runbook.function_draft_test
                WHERE org_id=$1 AND project_id=$2 AND id=$3 AND payload IS NOT NULL AND expires_at_ms>$4 FOR UPDATE",
                &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&draft.id,&now]).await.map_err(db)?
                .ok_or(StoreError::NotFound)?;
            let mut current = state(&row)?;
            match update {
                DraftTestUpdate::Claim(claim) if current.claim.is_none() && claim.deadline_ms > now => {
                    functions::verify_function_worker(c, &self.scope, &draft.execution, &claim.worker, None).await?;
                    current.claim = Some(claim);
                }
                DraftTestUpdate::Claim(claim) if current.claim.as_ref() == Some(&claim) => {
                    return Ok(json!(claim.binding));
                }
                DraftTestUpdate::Finish(claim, outcome) if current.claim.as_ref() == Some(&claim) && claim.deadline_ms > now => {
                    current.outcome = Some(outcome);
                }
                _ => return Err(StoreError::InvalidBatch("function.test_claim_moved")),
            }
            c.execute("UPDATE runbook.function_draft_test SET result=$4, payload=CASE WHEN $5 THEN NULL ELSE payload END
                WHERE org_id=$1 AND project_id=$2 AND id=$3",
                &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&draft.id,&encode(&current)?,&current.outcome.is_some()]).await.map_err(db)?;
            if current.outcome.is_some() {
                return Ok(json!({}));
            }
            Ok(json!(current.claim.expect("saved claim").binding))
        }).await
    }
}
