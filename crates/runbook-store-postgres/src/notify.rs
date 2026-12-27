//! NOTIFY1 on PostgreSQL: preferences and the email outbox. Claims lock
//! due rows with FOR UPDATE SKIP LOCKED and bump the generation that
//! fences completion, on the database clock, like webhook deliveries.
use crate::{
    DatabaseConfig,
    execution::{READ_COMMITTED, finish},
    pool::Pool,
    rows::{connection, db, int, uint},
};
use runbook_core::{
    StoreError,
    notify::{
        EmailCompletion, EmailLease, EmailPreference, EmailRecord, EmailState, NotifyStore,
        ProjectSlackSettings,
    },
};
use runbook_model::UserId;
use std::rc::Rc;
use tokio_postgres::{Client, Row};

fn slack_settings(row: Row) -> ProjectSlackSettings {
    ProjectSlackSettings {
        target: row.get(0),
        muted_events: row.get::<_, Option<Vec<String>>>(2).unwrap_or_default(),
        notify_run_started: row.get(1),
    }
}

const NOW_MS: &str = "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint";
const COLUMNS: &str = "id, org_id, user_id, email, kind, execution_id, event_id, subject, \
     text_body, html_body, state, attempts, next_attempt_at_ms, created_at_ms, sent_at_ms, failure";

#[derive(Clone)]
pub struct PostgresNotify {
    pool: Rc<Pool>,
}
impl PostgresNotify {
    pub fn new(config: DatabaseConfig) -> Self {
        Self {
            pool: Pool::new(config),
        }
    }
    pub async fn backfill_org_audit(&self) -> Result<(), StoreError> {
        self.transaction(backfill_audit).await
    }
    pub async fn prune_org_audit(&self) -> Result<(), StoreError> {
        self.transaction(async |c| {
            c.batch_execute("SET LOCAL runbook.pruning='on'").await.map_err(db)?;
            c.execute("DELETE FROM runbook.org_audit WHERE id IN (
                SELECT id FROM runbook.org_audit WHERE occurred_at < statement_timestamp()-interval '400 days'
                ORDER BY occurred_at LIMIT 1000 FOR UPDATE SKIP LOCKED)",&[]).await.map_err(db)?;
            Ok(())
        }).await
    }
    /// Bound cleanup work per sweep and leave the audit trail intact.
    pub async fn sweep_alerts(&self) -> Result<(), StoreError> {
        self.transaction(backfill_audit).await?;
        self.prune_org_audit().await?;
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();

        c.execute(
            "DELETE FROM runbook.slack_claim WHERE ctid IN (
            SELECT ctid FROM runbook.slack_claim WHERE created_at < now()-interval '30 days'
            ORDER BY created_at LIMIT 10000 FOR UPDATE SKIP LOCKED)",
            &[],
        )
        .await
        .map_err(db)?;
        c.execute("DELETE FROM runbook.trigger_state WHERE ctid IN (
            SELECT t.ctid FROM runbook.trigger_state t WHERE NOT EXISTS (
                SELECT 1 FROM runbook.runbook r WHERE r.org_id=t.org_id AND r.project_id=t.project_id AND r.runbook_id=t.runbook_id)
            LIMIT 10000 FOR UPDATE SKIP LOCKED)",&[]).await.map_err(db)?;
        Ok(())
    }
    async fn transaction<T>(
        &self,
        body: impl AsyncFnOnce(&Client) -> Result<T, StoreError>,
    ) -> Result<T, StoreError> {
        let mut conn = self.pool.get().await.map_err(connection)?;
        conn.begin(READ_COMMITTED).await.map_err(db)?;
        let result = body(conn.client()).await;
        finish(&mut conn, result).await
    }
}

fn parse_id<T: std::str::FromStr>(text: &str) -> Result<T, StoreError> {
    text.parse()
        .map_err(|_| StoreError::Backend("postgres.invalid_row"))
}

async fn now_ms(c: &Client) -> Result<i64, StoreError> {
    c.query_one(NOW_MS, &[]).await.map(|r| r.get(0)).map_err(db)
}

fn preference_name(preference: EmailPreference) -> &'static str {
    match preference {
        EmailPreference::All => "all",
        EmailPreference::ApprovalsOnly => "approvals_only",
        EmailPreference::DailySummary => "daily_summary",
        EmailPreference::None => "none",
    }
}
fn parse_preference(name: &str) -> Result<EmailPreference, StoreError> {
    match name {
        "all" => Ok(EmailPreference::All),
        "approvals_only" => Ok(EmailPreference::ApprovalsOnly),
        "daily_summary" => Ok(EmailPreference::DailySummary),
        "none" => Ok(EmailPreference::None),
        _ => Err(StoreError::Backend("postgres.invalid_email_preference")),
    }
}
fn state_name(state: EmailState) -> &'static str {
    match state {
        EmailState::Pending => "pending",
        EmailState::Digest => "digest",
        EmailState::Sent => "sent",
        EmailState::Failed => "failed",
    }
}
fn parse_state(name: &str) -> Result<EmailState, StoreError> {
    match name {
        "pending" => Ok(EmailState::Pending),
        "digest" => Ok(EmailState::Digest),
        "sent" => Ok(EmailState::Sent),
        "failed" => Ok(EmailState::Failed),
        _ => Err(StoreError::Backend("postgres.invalid_email_state")),
    }
}

fn record(row: &Row) -> Result<EmailRecord, StoreError> {
    Ok(EmailRecord {
        id: row.get(0),
        org_id: parse_id(row.get(1))?,
        user_id: row.get::<_, Option<&str>>(2).map(parse_id).transpose()?,
        email: row.get(3),
        kind: row.get(4),
        execution_id: row.get::<_, Option<&str>>(5).map(parse_id).transpose()?,
        event_id: row.get(6),
        subject: row.get(7),
        text: row.get(8),
        html: row.get(9),
        state: parse_state(row.get(10))?,
        attempts: u32::try_from(row.get::<_, i32>(11))
            .map_err(|_| StoreError::Backend("postgres.negative_counter"))?,
        next_attempt_at_ms: row.get(12),
        created_at_ms: row.get(13),
        sent_at_ms: row.get(14),
        failure: row.get(15),
        digest: row
            .get::<_, Option<&str>>(18)
            .map(crate::rows::decode)
            .transpose()?,
        read_projects: row.get::<_, Option<Vec<String>>>(17).unwrap_or_default(),
    })
}

async fn claim(
    c: &Client,
    state: EmailState,
    limit: usize,
    lease_ms: u64,
    before_ms: Option<i64>,
) -> Result<Vec<EmailLease>, StoreError> {
    if lease_ms == 0 {
        return Err(StoreError::InvalidBatch("notify.invalid_lease"));
    }
    let now = now_ms(c).await?;
    let deadline = now
        .checked_add(
            i64::try_from(lease_ms)
                .map_err(|_| StoreError::InvalidBatch("notify.lease_overflow"))?,
        )
        .ok_or(StoreError::InvalidBatch("notify.lease_overflow"))?;
    let due = if before_ms.is_some() {
        "AND created_at_ms < $4"
    } else {
        "AND next_attempt_at_ms <= $3"
    };
    let sql = format!(
        "SELECT {COLUMNS}, generation, read_projects, digest_content FROM runbook.email_delivery \
         WHERE state = $1 {due} AND (lease_until_ms IS NULL OR lease_until_ms <= $3) \
         ORDER BY created_at_ms, id LIMIT $2 FOR UPDATE SKIP LOCKED"
    );
    let rows = if let Some(before) = before_ms {
        c.query(
            &sql,
            &[&state_name(state), &int(limit as u64)?, &now, &before],
        )
        .await
        .map_err(db)?
    } else {
        c.query(&sql, &[&state_name(state), &int(limit as u64)?, &now])
            .await
            .map_err(db)?
    };
    let mut leases = vec![];
    for row in &rows {
        let mut record = record(row)?;
        let mut ids: Vec<_> = record
            .digest
            .iter()
            .flat_map(|d| d.mentions.iter().map(|(_, id)| id.clone()))
            .collect();
        if record.kind == "comment.mentioned" {
            ids.push(record.event_id.clone());
        }
        if !ids.is_empty() {
            let valid:Vec<String>=c.query("SELECT event_id FROM runbook.comment_mention WHERE event_id=ANY($1) AND user_id=$2",&[&ids,&record.user_id.as_ref().map(|u|u.as_str())]).await.map_err(db)?.iter().map(|r|r.get(0)).collect();
            if let Some(digest) = &mut record.digest {
                digest.retain_mentions(&valid);
            } else if valid.is_empty() {
                c.execute("UPDATE runbook.email_delivery SET state='failed',failure='notify.mention_removed' WHERE id=$1",&[&record.id]).await.map_err(db)?;
                continue;
            }
        }
        // Recheck on every attempt, including already assembled digests.
        if !record.read_projects.is_empty()
            && matches!(
                record.kind.as_str(),
                "comment.mentioned" | "execution.completed" | "trigger.failed" | "daily_summary"
            )
        {
            let allowed:Vec<String>=c.query_one("SELECT ARRAY(
                SELECT DISTINCT p.id FROM unnest($3::text[]) AS p(id) WHERE EXISTS (
                SELECT 1 FROM runbook.org_user u
                LEFT JOIN runbook.email_preference e ON e.user_id=u.user_id
                WHERE u.org_id=$1 AND u.user_id=$2 AND u.active
                AND EXISTS (SELECT 1 FROM runbook.verified_email v WHERE v.user_id=u.user_id AND v.email=$4)
                AND COALESCE(e.preference,'all') IN ('all','daily_summary')
                AND (u.org_role IN ('owner','admin') OR EXISTS (
                        SELECT 1 FROM runbook.project_member m WHERE m.org_id=u.org_id AND m.project_id=p.id AND m.user_id=u.user_id))))",
                &[&record.org_id.as_str(),&record.user_id.as_ref().map(|id|id.as_str()),&record.read_projects,&record.email]).await.map_err(db)?.get(0);
            if !record.restrict_projects(&allowed) {
                c.execute("UPDATE runbook.email_delivery SET state='failed',failure='notify.access_changed' WHERE id=$1",&[&record.id]).await.map_err(db)?;
                continue;
            }
        }
        let generation = uint(row.get(16))? + 1;
        c.execute(
            "UPDATE runbook.email_delivery SET generation = $2, lease_until_ms = $3 WHERE id = $1",
            &[&record.id, &int(generation)?, &deadline],
        )
        .await
        .map_err(db)?;
        leases.push(EmailLease {
            record,
            generation,
            claimed_at_ms: now,
        });
    }
    Ok(leases)
}

use runbook_core::{
    catalog::TenantScope,
    triggers::{TriggerChange, TriggerState},
};

pub(crate) async fn lock_trigger_state<T: Default + serde::de::DeserializeOwned>(
    c: &Client,
    scope: &TenantScope,
    rb: &str,
    key: &str,
) -> Result<T, StoreError> {
    let params: &[&(dyn tokio_postgres::types::ToSql + Sync)] = &[
        &scope.org_id.as_str(),
        &scope.project_id.as_str(),
        &rb,
        &key,
    ];
    c.execute(
        "INSERT INTO runbook.trigger_state(org_id,project_id,runbook_id,trigger_key,body)
         VALUES($1,$2,$3,$4,'') ON CONFLICT DO NOTHING",
        params,
    )
    .await
    .map_err(db)?;
    let row = c
        .query_one(
            "SELECT body FROM runbook.trigger_state
         WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND trigger_key=$4 FOR UPDATE",
            params,
        )
        .await
        .map_err(db)?;
    decode_trigger_state(row.get(0))
}

fn decode_trigger_state<T: Default + serde::de::DeserializeOwned>(
    body: Option<&str>,
) -> Result<T, StoreError> {
    match body {
        None | Some("") => Ok(T::default()),
        Some(body) => {
            serde_json::from_str(body).map_err(|_| StoreError::Backend("trigger.invalid_state"))
        }
    }
}
impl NotifyStore for PostgresNotify {
    async fn trigger_list(
        &self,
        scope: &TenantScope,
        slug: Option<&str>,
        changed: Option<(&str, &str)>,
    ) -> Result<Vec<runbook_model::TriggerStatus>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        crate::schedules::list(conn.client(), scope, slug, changed).await
    }
    async fn pause_state(
        &self,
        scope: &TenantScope,
        rb: &str,
        key: &str,
    ) -> Result<runbook_core::triggers::PauseState, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        // Read both cutoffs together, including runbooks with no manual pause.
        let row = conn
            .client()
            .query_opt(
                "SELECT r.restored_at_ms, t.body FROM runbook.runbook r
             LEFT JOIN runbook.trigger_state t
               ON (t.org_id,t.project_id,t.runbook_id)=(r.org_id,r.project_id,r.runbook_id)
              AND t.trigger_key=$4
             WHERE r.org_id=$1 AND r.project_id=$2 AND r.runbook_id=$3",
                &[
                    &scope.org_id.as_str(),
                    &scope.project_id.as_str(),
                    &rb,
                    &key,
                ],
            )
            .await
            .map_err(db)?;
        let Some(row) = row else {
            return Ok(Default::default());
        };
        let pause: runbook_core::triggers::PauseState = decode_trigger_state(row.get(1))?;
        Ok(pause.after_restore(row.get(0)))
    }
    async fn change_trigger(
        &self,
        scope: &TenantScope,
        rb: &str,
        key: &str,
        mut change: TriggerChange,
    ) -> Result<bool, StoreError> {
        self.transaction(async |c| {
            let mut state: TriggerState = lock_trigger_state(c, scope, rb, key).await?;
            let org = scope.org_id.as_str();
            let project = scope.project_id.as_str();
            if let TriggerChange::Pause {
                actor,
                paused,
                at_ms,
            } = &mut change
            {
                if *paused == state.paused {
                    return Ok(false);
                }
                *at_ms = now_ms(c).await?;
                c.execute(
                    "INSERT INTO runbook.schedule_audit
                     (org_id, project_id, runbook_id, trigger_key, actor, paused, at_ms)
                     VALUES ($1,$2,$3,$4,$5,$6,$7)",
                    &[&org, &project, &rb, &key, actor, paused, at_ms],
                )
                .await
                .map_err(db)?;
            }
            let before = state.history.first().cloned();
            let attempt = matches!(change, TriggerChange::Attempt(_));
            let alert = state.apply(change);
            if attempt && state.history.first() == before.as_ref() {
                return Ok(false);
            }
            let body = serde_json::to_string(&state)
                .map_err(|_| StoreError::Backend("trigger.invalid_state"))?;
            c.execute(
                "UPDATE runbook.trigger_state SET body=$5
                 WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND trigger_key=$4",
                &[&org, &project, &rb, &key, &body],
            )
            .await
            .map_err(db)?;
            Ok(alert)
        })
        .await
    }
    async fn notify_time_ms(&self) -> Result<i64, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        now_ms(conn.client()).await
    }
    async fn email_preference(
        &self,
        user_id: &UserId,
    ) -> Result<Option<(EmailPreference, Option<String>)>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .query_opt(
                "SELECT preference, token_salt FROM runbook.email_preference WHERE user_id = $1",
                &[&user_id.as_str()],
            )
            .await
            .map_err(db)?
            .map(|row| Ok((parse_preference(row.get(0))?, row.get(1))))
            .transpose()
    }
    async fn set_email_preference(
        &self,
        user_id: &UserId,
        preference: EmailPreference,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            c.execute(
                "INSERT INTO runbook.email_preference (user_id, preference) VALUES ($1, $2) \
                 ON CONFLICT (user_id) DO UPDATE SET preference = EXCLUDED.preference",
                &[&user_id.as_str(), &preference_name(preference)],
            )
            .await
            .map_err(db)?;
            Ok(())
        })
        .await
    }
    async fn ensure_unsubscribe_salt(
        &self,
        user_id: &UserId,
        candidate: String,
    ) -> Result<String, StoreError> {
        self.transaction(async |c| {
            let row = c
                .query_one(
                    "INSERT INTO runbook.email_preference (user_id, preference, token_salt) \
                     VALUES ($1, 'all', $2) \
                     ON CONFLICT (user_id) DO UPDATE SET token_salt = COALESCE(runbook.email_preference.token_salt, EXCLUDED.token_salt) \
                     RETURNING token_salt",
                    &[&user_id.as_str(), &candidate],
                )
                .await
                .map_err(db)?;
            Ok(row.get(0))
        })
        .await
    }
    async fn record_emails(&self, records: Vec<EmailRecord>) -> Result<usize, StoreError> {
        self.transaction(async |c| {
            let mut inserted = 0;
            for record in &records {
                inserted += c
                    .execute(
                        "INSERT INTO runbook.email_delivery (id, org_id, user_id, email, kind, execution_id, event_id, subject, text_body, html_body, state, attempts, next_attempt_at_ms, created_at_ms, sent_at_ms, failure, read_projects, digest_content) \
                         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18) \
                         ON CONFLICT (event_id, user_id) DO NOTHING",
                        &[
                            &record.id,
                            &record.org_id.as_str(),
                            &record.user_id.as_ref().map(|id| id.as_str()),
                            &record.email,
                            &record.kind,
                            &record.execution_id.as_ref().map(|id| id.as_str()),
                            &record.event_id,
                            &record.subject,
                            &record.text,
                            &record.html,
                            &state_name(record.state),
                            &i32::try_from(record.attempts)
                                .map_err(|_| StoreError::Backend("postgres.invalid_count"))?,
                            &record.next_attempt_at_ms,
                            &record.created_at_ms,
                            &record.sent_at_ms,
                            &record.failure,&record.read_projects,&record.digest.as_ref().map(crate::rows::encode).transpose()?,
                        ],
                    )
                    .await
                    .map_err(db)? as usize;
            }
            Ok(inserted)
        })
        .await
    }
    async fn claim_emails(
        &self,
        limit: usize,
        lease_ms: u64,
    ) -> Result<Vec<EmailLease>, StoreError> {
        self.transaction(async |c| claim(c, EmailState::Pending, limit, lease_ms, None).await)
            .await
    }
    async fn complete_email(
        &self,
        id: &str,
        generation: u64,
        completion: EmailCompletion,
    ) -> Result<(), StoreError> {
        self.transaction(async |c| {
            let now = now_ms(c).await?;
            let (state, sent_at, next) = if completion.sent {
                (EmailState::Sent, Some(now), None)
            } else if let Some(next) = completion.next_attempt_at_ms {
                (EmailState::Pending, None, Some(next))
            } else {
                (EmailState::Failed, None, None)
            };
            let changed = c
                .execute(
                    "UPDATE runbook.email_delivery SET state = $2, attempts = attempts + 1, \
                     next_attempt_at_ms = COALESCE($3, next_attempt_at_ms), sent_at_ms = $4, failure = $5, lease_until_ms = NULL \
                     WHERE id = $1 AND generation = $6 AND lease_until_ms > $7",
                    &[
                        &id,
                        &state_name(state),
                        &next,
                        &sent_at,
                        &completion.failure,
                        &int(generation)?,
                        &now,
                    ],
                )
                .await
                .map_err(db)?;
            if changed == 0 {
                return Err(StoreError::InvalidBatch("notify.stale_lease"));
            }
            Ok(())
        })
        .await
    }
    async fn claim_digest(
        &self,
        before_ms: i64,
        limit: usize,
        lease_ms: u64,
    ) -> Result<Vec<EmailLease>, StoreError> {
        self.transaction(async |c| {
            claim(c, EmailState::Digest, limit, lease_ms, Some(before_ms)).await
        })
        .await
    }
    async fn slack_settings(
        &self,
        scope: &runbook_core::catalog::TenantScope,
    ) -> Result<Option<ProjectSlackSettings>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let row = conn
            .client()
            .query_opt(
                "SELECT url, COALESCE(notify_run_started, false), muted_events FROM runbook.project_slack WHERE org_id = $1 AND project_id = $2",
                &[&scope.org_id.as_str(), &scope.project_id.as_str()],
            )
            .await
            .map_err(db)?;
        Ok(row.map(slack_settings))
    }
    async fn claim_slack(
        &self,
        scope: &runbook_core::catalog::TenantScope,
        event: &str,
    ) -> Result<bool, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        Ok(conn.client().execute("INSERT INTO runbook.slack_claim(org_id,project_id,event_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING",&[&scope.org_id.as_str(),&scope.project_id.as_str(),&event]).await.map_err(db)?==1)
    }
    async fn save_slack_events(
        &self,
        scope: &runbook_core::catalog::TenantScope,
        target: Option<String>,
        notify_run_started: Option<bool>,
        muted: Option<Vec<String>>,
    ) -> Result<Option<ProjectSlackSettings>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        let org = scope.org_id.as_str();
        let project = scope.project_id.as_str();
        let row = if let Some(target) = &target {
            c.query_opt(
                "INSERT INTO runbook.project_slack (org_id, project_id, url, notify_run_started, muted_events)
                 VALUES ($1, $2, $3, COALESCE($4, false),$5)
                 ON CONFLICT (org_id, project_id) DO UPDATE SET url = EXCLUDED.url,
                     notify_run_started = COALESCE($4, project_slack.notify_run_started, false), muted_events=COALESCE($5,project_slack.muted_events)
                 RETURNING url, notify_run_started, muted_events",
                &[&org, &project, target, &notify_run_started,&muted],
            ).await
        } else {
            c.query_opt(
                "UPDATE runbook.project_slack SET notify_run_started = COALESCE($3, notify_run_started, false), muted_events=COALESCE($4,muted_events)
                 WHERE org_id = $1 AND project_id = $2 RETURNING url, notify_run_started, muted_events",
                &[&org, &project, &notify_run_started,&muted],
            ).await
        }.map_err(db)?;
        Ok(row.map(slack_settings))
    }
    async fn remove_slack_settings(
        &self,
        scope: &runbook_core::catalog::TenantScope,
    ) -> Result<(), StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .execute(
                "DELETE FROM runbook.project_slack WHERE org_id = $1 AND project_id = $2",
                &[&scope.org_id.as_str(), &scope.project_id.as_str()],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
    async fn mark_digested(&self, ids: Vec<(String, u64)>, at_ms: i64) -> Result<(), StoreError> {
        self.transaction(async |c| {
            for (id, generation) in &ids {
                let changed = c
                    .execute(
                        "UPDATE runbook.email_delivery SET state = 'sent', sent_at_ms = $2, lease_until_ms = NULL \
                         WHERE id = $1 AND generation = $3",
                        &[id, &at_ms, &int(*generation)?],
                    )
                    .await
                    .map_err(db)?;
                if changed == 0 {
                    return Err(StoreError::InvalidBatch("notify.stale_lease"));
                }
            }
            Ok(())
        })
        .await
    }
}

// Scan a bounded physical range of each append-only source. AFTER INSERT
// already covers concurrent inserts, including reuse of older heap pages.
async fn backfill_audit(c: &Client) -> Result<(), StoreError> {
    for table in [
        "git_audit",
        "org_security_audit",
        "owner_recovery_audit",
        "cli_signin_audit",
        "schedule_audit",
        "runner_group_access_audit",
        "runner_vault_identity_audit",
        "runner_join_token_audit",
        "function_webhook_audit",
        "function_invocation_read_audit",
        "runner_config_policy_audit",
    ] {
        let source = format!("backfill:{table}");
        let name = format!("runbook.{table}");
        if c.query_one("SELECT to_regclass($1::text) IS NULL", &[&name])
            .await
            .map_err(db)?
            .get::<_, bool>(0)
        {
            continue;
        }
        c.execute("INSERT INTO runbook.audit_import(source,position) VALUES($1,'0') ON CONFLICT DO NOTHING",&[&source]).await.map_err(db)?;
        let Some(row)=c.query_opt("SELECT position::bigint FROM runbook.audit_import WHERE source=$1 AND NOT complete FOR UPDATE SKIP LOCKED",&[&source]).await.map_err(db)? else{continue};
        let first: i64 = row.get(0);
        if table == "runner_config_policy_audit" {
            // F can be installed after this migration. Read by its (org,revision)
            // primary key, including new revisions after historical import.
            c.query("SELECT runbook.project_audit('runner_config_policy_audit',to_jsonb(r),r.revision::text)
      FROM runbook.runner_config_policy_audit r WHERE NOT EXISTS (
        SELECT FROM runbook.org_audit a WHERE a.org_id=r.org_id AND a.source='runner_config_policy_audit' AND a.source_key=r.revision::text)
      AND r.occurred_at_ms>extract(epoch FROM now()-interval '400 days')*1000 ORDER BY org_id,revision LIMIT 200",&[]).await.map_err(db)?;
            continue;
        }
        let end = first + 8;
        // Only compile-time table names enter SQL. Each batch is eight heap pages.
        c.query(&format!("SELECT runbook.project_audit('{table}',to_jsonb(a),a.xmin::text||':'||a.ctid::text)
    FROM {name} a WHERE ctid >= '({first},0)'::tid AND ctid < '({end},0)'::tid"),&[]).await.map_err(db)?;
        c.execute("UPDATE runbook.audit_import SET position=$2::bigint::text,imported_at=clock_timestamp(),
      complete=($2*current_setting('block_size')::bigint>=pg_relation_size($3::text::regclass)) WHERE source=$1",&[&source,&end,&name]).await.map_err(db)?;
    }
    Ok(())
}
