//! Write-only secrets are selected separately, never in list or metadata reads.
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    rows::{db, decode, encode, is_unique_violation},
    schedules::{lock_slack, slack_users},
};
use runbook_core::{StoreError, slack_apps::*, webhooks::SealedSecret};
use runbook_model::ProjectId;
use tokio_postgres::{Client, Row};

const COLUMNS: &str = "id,org_id,slug,name,team_id,api_app_id,bot_user_id,
    projects,redact_contacts,follow_ups,disabled,last_event_at_ms,last_error";
const INSERT_APP: &str =
    "INSERT INTO runbook.slack_app (id,org_id,slug,name,team_id,api_app_id,bot_user_id,
     projects,redact_contacts,follow_ups,disabled,sealed_token,sealed_signing)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,coalesce($12,''),$13)";
const UPDATE_APP: &str = "UPDATE runbook.slack_app SET name=$4,projects=$8,redact_contacts=$9,
    follow_ups=$10,disabled=$11,team_id=$5,bot_user_id=$7,
    sealed_token=coalesce($12,sealed_token),sealed_signing=coalesce($13,sealed_signing)
    WHERE id=$1 AND org_id=$2 AND slug=$3 AND api_app_id=$6
      AND ((team_id=$5 AND bot_user_id=$7) OR (team_id='' AND bot_user_id='' AND $12::text IS NOT NULL))";

async fn audit_app(
    c: &Client,
    actor: SlackAppActor<'_>,
    org: &str,
    id: &str,
    action: &str,
    changes: &[&str],
) -> Result<(), StoreError> {
    let credential = if actor.session { "session" } else { "personal" };
    let settings = (!changes.is_empty()).then(|| changes.join(", "));
    c.execute(
        "INSERT INTO runbook.org_audit
        (org_id,actor_id,actor_kind,credential_kind,action,target_kind,target_id,new_value)
        VALUES($1,$2,'person',$3,$4,'slack_app',$5,$6)",
        &[
            &org,
            &actor.user.as_str(),
            &credential,
            &action,
            &id,
            &settings,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

fn record(row: Row) -> Result<SlackAppRecord, StoreError> {
    let invalid = || StoreError::Backend("postgres.invalid_stored_id");
    Ok(SlackAppRecord {
        id: row.get(0),
        org_id: row.get::<_, &str>(1).parse().map_err(|_| invalid())?,
        slug: row.get(2),
        name: row.get(3),
        team_id: row.get(4),
        api_app_id: row.get(5),
        bot_user_id: row.get(6),
        projects: row
            .get::<_, Option<Vec<String>>>(7)
            .map(|ids| {
                ids.iter()
                    .map(|p| p.parse().map_err(|_| invalid()))
                    .collect()
            })
            .transpose()?,
        redact_contacts: row.get(8),
        follow_ups: row.get(9),
        disabled: row.get(10),
        last_event_at_ms: row.get(11),
        last_error: row.get::<_, Option<&str>>(12).map(decode).transpose()?,
    })
}
impl PostgresExecutionStore {
    pub async fn slack_org(
        config: &crate::DatabaseConfig,
        id: &str,
    ) -> Result<Option<runbook_model::OrganizationId>, StoreError> {
        let conn = crate::pool::Pool::new(config.clone())
            .get()
            .await
            .map_err(crate::rows::connection)?;
        conn.client()
            .query_opt("SELECT org_id FROM runbook.slack_app WHERE id=$1", &[&id])
            .await
            .map_err(db)?
            .map(|r| {
                r.get::<_, &str>(0)
                    .parse()
                    .map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))
            })
            .transpose()
    }
    async fn slack_records(
        &self,
        id: Option<&str>,
        slug: Option<&str>,
    ) -> Result<Vec<SlackAppRecord>, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            c.query(
                &format!(
                    "SELECT {COLUMNS} FROM runbook.slack_app
                 WHERE org_id=$1 AND ($2::text IS NULL OR id=$2)
                 AND ($3::text IS NULL OR slug=$3) ORDER BY slug"
                ),
                &[&self.scope.org_id.as_str(), &id, &slug],
            )
            .await
            .map_err(db)?
            .into_iter()
            .map(record)
            .collect()
        })
        .await
    }
}
impl SlackAppStore for PostgresExecutionStore {
    async fn accept(
        &self,
        app: &SlackAppRecord,
        event: runbook_core::slack_events::Incoming,
    ) -> Result<bool, StoreError> {
        if app.disabled || app.bot_user_id.is_empty() {
            return Ok(false);
        }
        if self.scope.org_id != app.org_id {
            return Err(StoreError::NotFound);
        }
        self.transaction(READ_COMMITTED, async |c| {
            crate::slack_events::accept(c, app, event).await
        })
        .await
    }
    async fn interaction(&self, id: &str, vote: Option<Feedback<'_>>) -> Result<bool, StoreError> {
        self.transaction(READ_COMMITTED,async |c|{
            let org = self.scope.org_id.as_str();
            if let Some(v) = vote {
                if c.query_opt("SELECT FROM runbook.slack_message m JOIN runbook.slack_reply r USING(seq)
                          WHERE m.org_id=$1 AND m.app_id=$2 AND m.channel=$3 AND m.execution_id=$4 AND r.part>0 AND NOT r.failed FOR KEY SHARE OF m",
                          &[&org,&id,&v.channel,&v.execution.as_str()]).await.map_err(db)?.is_none(){return Ok(false)}
                c.execute(
                    "INSERT INTO runbook.slack_feedback(org_id,execution_id,slack_user,positive)
                           VALUES($1,$2,$3,$4) ON CONFLICT(org_id,execution_id,slack_user)
                           DO UPDATE SET positive=excluded.positive",
                    &[&org, &v.execution.as_str(), &v.user, &v.positive],
                )
                .await
                .map_err(db)?;
            }
            c.execute("INSERT INTO runbook.slack_interactions(app_id,org_id) VALUES ($1,$2) ON CONFLICT DO NOTHING",&[&id,&org]).await.map_err(db)?;
            Ok(true)
        }).await
    }
    async fn owns_step(&self, app: &str, step: &str) -> Result<bool, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            c.query_opt(
                "SELECT 1 FROM runbook.slack_message m JOIN runbook.step_run_index s
                USING(org_id,project_id,execution_id)
                WHERE m.org_id=$1 AND m.app_id=$2 AND s.step_run_id=$3 AND m.state='started'",
                &[&self.scope.org_id.as_str(), &app, &step],
            )
            .await
            .map(|row| row.is_some())
            .map_err(db)
        })
        .await
    }
    async fn get(&self, id: &str) -> Result<Option<SlackAppRecord>, StoreError> {
        Ok(self.slack_records(Some(id), None).await?.pop())
    }
    async fn by_slug(&self, slug: &str) -> Result<Option<SlackAppRecord>, StoreError> {
        Ok(self.slack_records(None, Some(slug)).await?.pop())
    }
    async fn list(&self) -> Result<Vec<SlackAppRecord>, StoreError> {
        self.slack_records(None, None).await
    }
    async fn save(
        &self,
        actor: SlackAppActor<'_>,
        a: &SlackAppRecord,
        create: bool,
        token: Option<SealedSecret>,
        signing: Option<SealedSecret>,
    ) -> Result<SlackAppRecord, StoreError> {
        if self.scope.org_id != a.org_id {
            return Err(StoreError::NotFound);
        }
        // Empty identity and token are reserved for the disabled setup
        // state. Only a verified token can bind the workspace on update.
        let pending = a.bot_user_id.is_empty();
        if pending != a.team_id.is_empty()
            || (pending && (!a.disabled || token.is_some()))
            || (create && (signing.is_none() || (!pending && token.is_none())))
        {
            return Err(StoreError::InvalidBatch("slack_app.credentials_required"));
        }
        self.transaction(READ_COMMITTED, async |c| {
            lock_slack(c, &a.org_id).await?;
            // Compare metadata under the same organization lock as the write.
            // Credentials are write-only. Record only that some were replaced.
            let before = if create {
                None
            } else {
                Some(record(
                    c.query_opt(
                        &format!(
                            "SELECT {COLUMNS} FROM runbook.slack_app WHERE org_id=$1 AND id=$2"
                        ),
                        &[&a.org_id.as_str(), &a.id],
                    )
                    .await
                    .map_err(db)?
                    .ok_or(StoreError::NotFound)?,
                )?)
            };
            let credentials = token.is_some() || signing.is_some();
            let query = if create { INSERT_APP } else { UPDATE_APP };
            let projects = a
                .projects
                .as_ref()
                .map(|ids| ids.iter().map(ProjectId::as_str).collect::<Vec<_>>());
            let row = c
                .query_opt(
                    &format!("{query} RETURNING {COLUMNS}"),
                    &[
                        &a.id,
                        &a.org_id.as_str(),
                        &a.slug,
                        &a.name,
                        &a.team_id,
                        &a.api_app_id,
                        &a.bot_user_id,
                        &projects,
                        &a.redact_contacts,
                        &a.follow_ups,
                        &a.disabled,
                        &token.map(|s| s.0),
                        &signing.map(|s| s.0),
                    ],
                )
                .await
                .map_err(|e| {
                    if is_unique_violation(&e) {
                        StoreError::InvalidBatch("slack_app.exists")
                    } else {
                        db(e)
                    }
                })?
                .ok_or(StoreError::NotFound)?;
            let saved = record(row)?;
            let mut changes = Vec::new();
            let old = before.as_ref();
            if old.is_none_or(|v| v.name != saved.name) {
                changes.push("name");
            }
            if old.is_none_or(|v| v.projects != saved.projects) {
                changes.push("projects");
            }
            if old.is_none_or(|v| v.redact_contacts != saved.redact_contacts) {
                changes.push("contact redaction");
            }
            if old.is_none_or(|v| v.follow_ups != saved.follow_ups) {
                changes.push("follow-ups");
            }
            if old.is_none_or(|v| v.disabled != saved.disabled) {
                changes.push("disabled");
            }
            if credentials {
                changes.push("credentials replaced");
            }
            let action = if create {
                "slack_app.created"
            } else {
                "slack_app.updated"
            };
            audit_app(c, actor, a.org_id.as_str(), &a.id, action, &changes).await?;
            Ok(saved)
        })
        .await
    }
    async fn delete(
        &self,
        actor: SlackAppActor<'_>,
        id: &str,
    ) -> Result<Vec<(ProjectId, String)>, StoreError> {
        let org = &self.scope.org_id;
        self.transaction(READ_COMMITTED, async |c| {
            lock_slack(c, org).await?;
            let slug: String = c
                .query_opt(
                    "SELECT slug FROM runbook.slack_app WHERE org_id=$1 AND id=$2",
                    &[&org.as_str(), &id],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?
                .get(0);
            let users = slack_users(c, org, None, |route| route.uses(&slug)).await?;
            if users.is_empty() {
                // Retain the sealed token solely for outstanding indicator
                // cleanup. The reply worker wipes it on completion.
                c.execute("UPDATE runbook.slack_reply r SET cleanup_token=a.sealed_token,
                   due=CASE WHEN r.due<=floor(extract(epoch FROM clock_timestamp())*1000)+1000 THEN 0 ELSE r.due END
                   FROM runbook.slack_message m JOIN runbook.slack_app a ON m.app_id=a.id AND m.org_id=a.org_id
                   WHERE r.seq=m.seq AND NOT r.done AND a.org_id=$1 AND a.id=$2 AND r.progress IS NOT NULL",
                   &[&org.as_str(),&id]).await.map_err(db)?;
                c.execute("DELETE FROM runbook.slack_interactions WHERE org_id=$1 AND app_id=$2",&[&org.as_str(),&id]).await.map_err(db)?;

                c.execute(
                    "DELETE FROM runbook.slack_app WHERE org_id=$1 AND id=$2",
                    &[&org.as_str(), &id],
                )
                .await
                .map_err(db)?;
                audit_app(c,actor,org.as_str(),id,"slack_app.deleted",&[]).await?;
            }
            Ok(users)
        })
        .await
    }
    async fn sealed_secrets(&self, id: &str) -> Result<SlackSecrets, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let row = c
                .query_opt(
                    "SELECT sealed_token,sealed_signing FROM runbook.slack_app
                 WHERE org_id=$1 AND id=$2",
                    &[&self.scope.org_id.as_str(), &id],
                )
                .await
                .map_err(db)?
                .ok_or(StoreError::NotFound)?;
            Ok(SlackSecrets {
                token: SealedSecret(row.get(0)),
                signing: SealedSecret(row.get(1)),
            })
        })
        .await
    }
    async fn note_event(&self, id: &str, at_ms: i64) -> Result<(), StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            c.execute(
                "UPDATE runbook.slack_app SET last_event_at_ms=greatest(last_event_at_ms,$3)
                 WHERE org_id=$1 AND id=$2",
                &[&self.scope.org_id.as_str(), &id, &at_ms],
            )
            .await
            .map_err(db)?;
            Ok(())
        })
        .await
    }
    async fn note_error(&self, id: &str, error: Option<SlackAppError>) -> Result<(), StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            c.execute(
                "UPDATE runbook.slack_app SET last_error=$3 WHERE org_id=$1 AND id=$2",
                &[
                    &self.scope.org_id.as_str(),
                    &id,
                    &error.as_ref().map(encode).transpose()?,
                ],
            )
            .await
            .map_err(db)?;
            Ok(())
        })
        .await
    }
}

/// A deliberately narrow projection for Slack. Never select the execution
/// title, step data or event body into the process rendering the card.
pub struct SlackRunCard {
    pub runbook: String,
    pub status: String,
    pub project: String,
    pub started: Option<i64>,
    pub duration: Option<i64>,
}

impl PostgresExecutionStore {
    pub async fn slack_run_card(
        &self,
        app: &str,
        id: &runbook_model::ExecutionId,
    ) -> Result<Option<SlackRunCard>, StoreError> {
        let conn = self.pool.get().await.map_err(crate::rows::connection)?;
        let row = conn.client().query_opt(
            "SELECT v.trigger_index::json->>'title', e.status, p.title,
              (first_event.body::json->>'at_ms')::bigint,
              coalesce(e.completed_at_ms, floor(extract(epoch FROM statement_timestamp())*1000)::bigint),
              CASE WHEN v.trigger_index IS NULL THEN v.source END
            FROM runbook.execution_owner o
            JOIN runbook.execution e USING(execution_id)
            JOIN runbook.project p USING(org_id,project_id)
            JOIN runbook.slack_app a ON a.org_id=o.org_id AND a.id=$2
            JOIN runbook.runbook_version v ON v.org_id=o.org_id AND v.project_id=o.project_id
              AND v.runbook_id=e.runbook_id AND v.version_id=e.projection::json->>'version_id'
            LEFT JOIN runbook.execution_event first_event ON first_event.execution_id=e.execution_id AND first_event.seq=1
            WHERE o.org_id=$1 AND o.execution_id=$3 AND NOT p.archived AND NOT a.disabled
              AND (a.projects IS NULL OR o.project_id=ANY(a.projects))",
            &[&self.scope.org_id.as_str(), &app, &id.as_str()],
        ).await.map_err(db)?;
        Ok(row.and_then(|r| {
            let started: Option<i64> = r.get(3);
            let end: i64 = r.get(4);
            Some(SlackRunCard {
                runbook: r.get::<_, Option<String>>(0).or_else(|| {
                    let source = r.get::<_, Option<&str>>(5)?;
                    crate::schedules::index(source).map(|meta| meta.title)
                })?,
                status: r.get(1),
                project: r.get(2),
                started,
                duration: started.map(|time| end.saturating_sub(time).max(0)),
            })
        }))
    }
}
