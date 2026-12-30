//! Short transactions only. The turn lease is data, never a checked-out connection.
use crate::{
    DatabaseConfig,
    pool::{Conn, Pool},
    rows::{connection, db, decode, encode},
};
use runbook_core::StoreError;
use runbook_model::assistant_api::{
    AssistantSettings, AssistantUsage, AssistantUserUsage, SummaryView,
};
use serde_json::{Value, json};
type Result<T> = std::result::Result<T, StoreError>;
#[derive(Clone)]
pub struct Store {
    pub config: DatabaseConfig,
    pub org: String,
    pub user: String,
    pub id: String,
}
#[derive(Default, Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct Limits {
    pub context_window: Option<u64>,
    pub max_output_tokens: Option<u64>,
}
impl Limits {
    pub fn update(&mut self, report: &Value) {
        for (key, value) in [
            ("context_window", &mut self.context_window),
            ("max_output_tokens", &mut self.max_output_tokens),
        ] {
            if let Some(n) = report[key].as_u64().filter(|n| *n > 0) {
                *value = Some(n);
            }
        }
    }
    pub fn output(self) -> u64 {
        self.max_output_tokens.unwrap_or(32_000).min(32_000)
    }
}
pub struct Config {
    pub limits: Limits,
    pub revision: i64,
    pub settings: AssistantSettings,
    pub model: Option<String>,
}
#[derive(Clone, Copy, serde::Serialize, serde::Deserialize)]
pub struct ContextUsage {
    pub used: u64,
    pub window: Option<u64>,
    pub request_bytes: u64,
    #[serde(default)]
    pub max_output_tokens: Option<u64>,
}
pub struct Turn {
    pub usage: Option<ContextUsage>,
    pub context: Value,
    pub prefix: Option<String>,
    pub prompt: Vec<Value>,
    pub action: Option<(Value, Value)>,
}
pub enum Admission {
    Missing,
    Busy,
    Changed,
    Replay(Value),
    Ready(Turn),
}

const ACTION: &str = "proposal || jsonb_strip_nulls(jsonb_build_object('status',CASE WHEN status='pending' AND
             created_at<=now()-interval '24 hours' THEN 'expired' ELSE status END,'result',result))";
async fn connect(config: &DatabaseConfig) -> Result<Conn> {
    Pool::new(config.clone()).get().await.map_err(connection)
}
impl Store {
    async fn conn(&self) -> Result<Conn> {
        connect(&self.config).await
    }
    pub async fn settings(&self) -> Result<Config> {
        let row = self
            .conn()
            .await?
            .client()
            .query_opt(
                "SELECT revision,(settings-'limits')::text,model,(settings->'limits')::text
             FROM runbook.assistant_settings
             WHERE org_id=$1",
                &[&self.org],
            )
            .await
            .map_err(db)?;
        Ok(match row {
            Some(r) => Config {
                limits: r
                    .get::<_, Option<&str>>(3)
                    .map(decode)
                    .transpose()?
                    .unwrap_or_default(),
                revision: r.get(0),
                settings: decode(r.get(1))?,
                model: r.get(2),
            },
            None => Config {
                revision: 0,
                limits: Limits::default(),
                model: None,
                settings: AssistantSettings {
                    effort: None,
                    enabled: false,
                    runner_id: String::new(),
                    runner_group_id: String::new(),
                    profile_id: String::new(),
                    instructions: String::new(),
                    org_day_usd: 20.,
                    org_month_usd: 200.,
                    user_day_usd: 5.,
                    summaries: Default::default(),
                },
            },
        })
    }
    pub async fn configure(
        &self,
        settings: &AssistantSettings,
        model: &str,
        revision: i64,
    ) -> Result<bool> {
        self.configure_with_limits(settings, model, revision, Limits::default())
            .await
    }
    pub async fn configure_with_limits(
        &self,
        settings: &AssistantSettings,
        model: &str,
        revision: i64,
        limits: Limits,
    ) -> Result<bool> {
        let previous = self.settings().await?;
        if previous.revision != revision {
            return Ok(false);
        }
        let audit = |settings: &AssistantSettings, model: Option<&str>| {
            let mut fields = json!(settings);
            fields.as_object_mut().unwrap().remove("instructions");
            fields["model"] = json!(model);
            fields
        };
        let before = audit(&previous.settings, previous.model.as_deref());
        let mut after = audit(settings, Some(model));
        after["instructions_changed"] =
            json!(settings.instructions != previous.settings.instructions);
        let mut persisted = json!(settings);
        persisted["limits"] = json!(limits);
        let mut conn = self.conn().await?;
        conn.begin("BEGIN").await.map_err(db)?;
        let c = conn.client();
        let n = c
            .execute(
                "INSERT INTO runbook.assistant_settings(org_id,settings,model,revision)
             VALUES($1,$2::text::jsonb,$3,1)
             ON CONFLICT(org_id) DO UPDATE
             SET settings=excluded.settings,model=$3,revision=$4::bigint+1
             WHERE assistant_settings.revision=$4",
                &[&self.org, &encode(&persisted)?, &model, &revision],
            )
            .await
            .map_err(db)?;
        if n == 0 {
            conn.rollback().await;
            return Ok(false);
        }
        c.execute(
            "UPDATE runbook.assistant_conversation
             SET stopped=true,lease=NULL,deadline=NULL
             WHERE org_id=$1 AND lease IS NOT NULL",
            &[&self.org],
        )
        .await
        .map_err(db)?;
        c.execute(
            "UPDATE runbook.summary SET lease=NULL,deadline=NULL
             WHERE org_id=$1 AND lease IS NOT NULL",
            &[&self.org],
        )
        .await
        .map_err(db)?;
        c.execute(
            "INSERT INTO runbook.org_audit(org_id,actor_kind,actor_id,action,old_value,new_value)
             VALUES($1,'person',$2,'assistant.settings_changed',$3,$4)",
            &[&self.org, &self.user, &encode(&before)?, &encode(&after)?],
        )
        .await
        .map_err(db)?;
        conn.commit().await.map_err(db)?;
        Ok(true)
    }
    pub async fn usage(&self, from: &str, to: &str, admin: bool) -> Result<Value> {
        let rows = self
            .conn()
            .await?
            .client()
            .query(
                "SELECT user_id,count(*),sum((outcome->>'cost_usd')::float8),
             count(*) FILTER (WHERE source='summary'),
             coalesce(sum((outcome->>'cost_usd')::float8) FILTER (WHERE source='summary'),0)
             FROM runbook.assistant_call
             WHERE org_id=$1 AND ($2 OR user_id=$3) AND dispatched>=($4::text::date::timestamp AT
             TIME ZONE 'UTC') AND dispatched<(($5::text::date+1)::timestamp AT TIME ZONE 'UTC') AND
             outcome ? 'cost_usd' AND outcome->>'status' IS DISTINCT FROM 'released'
             AND ((outcome->>'cost_usd')::numeric > 0 OR (outcome->>'input_tokens')::numeric > 0
                  OR (outcome->>'output_tokens')::numeric > 0 OR (outcome->>'cached_tokens')::numeric > 0)
             GROUP BY user_id
             ORDER BY user_id",
                &[&self.org, &admin, &self.user, &from, &to],
            )
            .await
            .map_err(db)?;
        let mut total = AssistantUsage {
            from: from.into(),
            to: to.into(),
            calls: 0,
            cost_usd: 0.,
            summary_calls: 0,
            summaries_usd: 0.,
            users: vec![],
        };
        for r in rows {
            let user = AssistantUserUsage {
                user_id: r.get(0),
                calls: r.get(1),
                cost_usd: r.get(2),
                summary_calls: r.get(3),
                summaries_usd: r.get(4),
            };
            total.calls += user.calls;
            total.cost_usd += user.cost_usd;
            total.summary_calls += user.summary_calls;
            total.summaries_usd += user.summaries_usd;
            total.users.push(user);
        }
        Ok(json!(total))
    }
    pub async fn create(&self, profile: &str) -> Result<()> {
        self.conn()
            .await?
            .client()
            .execute(
                "INSERT INTO runbook.assistant_conversation(org_id,user_id,id,profile)
             VALUES($1,$2,$3,$4)",
                &[&self.org, &self.user, &self.id, &profile],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
    pub async fn list(&self) -> Result<Value> {
        let rows = self
            .conn()
            .await?
            .client()
            .query(
                "SELECT
             json_build_object('id',id,'title',title,
             'created_at',created_at,'updated_at',updated_at)::text
             FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND updated_at>now()-interval '90 days'
             ORDER BY updated_at DESC",
                &[&self.org, &self.user],
            )
            .await
            .map_err(db)?;
        let items = rows
            .iter()
            .map(|r| decode(r.get(0)))
            .collect::<Result<Vec<Value>>>()?;
        Ok(json!({"items":items}))
    }
    pub async fn owned(&self) -> Result<bool> {
        let conn = self.conn().await?;
        Ok(conn
            .client()
            .query_opt(
                "SELECT 1 FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND id=$3 AND updated_at>now()-interval '90 days'",
                &[&self.org, &self.user, &self.id],
            )
            .await
            .map_err(db)?
            .is_some())
    }
    pub async fn get(&self) -> Result<Option<Value>> {
        let conn = self.conn().await?;
        let c = conn.client();
        let Some(row) = c
            .query_opt(
                "SELECT
             json_build_object('id',id,'title',title,
             'created_at',created_at,'updated_at',updated_at)::text, context_usage::text
             FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND id=$3 AND updated_at>now()-interval '90 days'",
                &[&self.org, &self.user, &self.id],
            )
            .await
            .map_err(db)?
        else {
            return Ok(None);
        };
        let mut result: Value = decode(row.get(0))?;
        if let Some(raw) = row.get::<_, Option<&str>>(1) {
            let usage: ContextUsage = decode(raw)?;
            if let Some(window) = usage.window {
                result["context_fraction"] = json!((usage.used as f64 / window as f64).min(1.0));
            }
        }
        let mut actions = std::collections::HashMap::<String, Value>::new();
        for row in c
            .query(
                &format!(
                    "SELECT id, ({ACTION})::text FROM runbook.assistant_action
             WHERE conversation_id=$1"
                ),
                &[&self.id],
            )
            .await
            .map_err(db)?
        {
            actions.insert(row.get(0), decode(row.get(1))?);
        }
        let mut messages = vec![];
        for r in c
            .query(
                "SELECT (message || jsonb_build_object('id',id::text))::text
             FROM runbook.assistant_message
             WHERE conversation_id=$1 AND message IS NOT NULL
             ORDER BY id",
                &[&self.id],
            )
            .await
            .map_err(db)?
        {
            let mut message: Value = decode(r.get(0))?;
            if let Some(blocks) = message["blocks"].as_array_mut() {
                for block in blocks {
                    if let Some(id) = block["action"]["id"].as_str()
                        && let Some(action) = actions.remove(id)
                    {
                        block["action"] = action;
                    }
                }
            }
            messages.push(message);
        }
        result["messages"] = Value::Array(messages);
        Ok(Some(result))
    }
    pub async fn delete(&self) -> Result<bool> {
        Ok(self
            .conn()
            .await?
            .client()
            .execute(
                "DELETE
             FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND id=$3",
                &[&self.org, &self.user, &self.id],
            )
            .await
            .map_err(db)?
            == 1)
    }
    pub async fn stop(&self) -> Result<bool> {
        Ok(self
            .conn()
            .await?
            .client()
            .execute(
                "UPDATE runbook.assistant_conversation
             SET stopped=true,lease=NULL,deadline=NULL
             WHERE org_id=$1 AND user_id=$2 AND id=$3",
                &[&self.org, &self.user, &self.id],
            )
            .await
            .map_err(db)?
            == 1)
    }
    pub async fn live(&self, lease: &str) -> Result<bool> {
        Ok(self
            .conn()
            .await?
            .client()
            .query_opt(
                "SELECT 1
             FROM runbook.assistant_conversation
             WHERE id=$1 AND lease=$2 AND NOT stopped AND deadline>now()",
                &[&self.id, &lease],
            )
            .await
            .map_err(db)?
            .is_some())
    }
    pub async fn heartbeat(&self, lease: &str) -> Result<bool> {
        Ok(self
            .conn()
            .await?
            .client()
            .execute(
                "UPDATE runbook.assistant_conversation SET deadline=now()+interval '15 seconds'
             WHERE id=$1 AND lease=$2 AND deadline>now() AND NOT stopped",
                &[&self.id, &lease],
            )
            .await
            .map_err(db)?
            == 1)
    }
    // A partial reply is visible to the person but never part of a model prompt.
    pub async fn partial(
        &self,
        lease: &str,
        text: &str,
        termination: &str,
        model: Option<&str>,
    ) -> Result<()> {
        let mut message = json!({"role":"assistant","termination":termination,"blocks":[{"type":"text","text":text}]});
        if let Some(model) = model {
            message["model"] = json!(model);
        }
        self.conn().await?.client().execute(
            "INSERT INTO runbook.assistant_message(conversation_id,message,prompt)
             SELECT id,$3::text::jsonb,'[]' FROM runbook.assistant_conversation
             WHERE id=$1 AND (lease=$2 OR (lease IS NULL AND stopped)) AND user_id=$4 AND org_id=$5",
            &[&self.id,&lease,&encode(&message)?,&self.user,&self.org]).await.map_err(db)?;
        Ok(())
    }
    pub async fn end(&self, lease: &str) -> Result<()> {
        self.conn()
            .await?
            .client()
            .execute(
                "UPDATE runbook.assistant_conversation
             SET lease=NULL,deadline=NULL
             WHERE id=$1 AND lease=$2",
                &[&self.id, &lease],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
    // Serialize admission per person across all processes. Claim the action before
    // any external effect. A crash leaves a non-retryable, unknown outcome.
    pub async fn begin(
        &self,
        lease: &str,
        profile: &str,
        revision: i64,
        decision: Option<(&str, bool)>,
    ) -> Result<Admission> {
        let mut conn = self.conn().await?;
        conn.begin("BEGIN").await.map_err(db)?;
        let out = self
            .admit(conn.client(), lease, profile, revision, decision)
            .await?;
        conn.commit().await.map_err(db)?;
        Ok(out)
    }
    async fn admit(
        &self,
        c: &tokio_postgres::Client,
        lease: &str,
        profile: &str,
        revision: i64,
        decision: Option<(&str, bool)>,
    ) -> Result<Admission> {
        let Some(settings) = c
            .query_opt(
                "SELECT revision
             FROM runbook.assistant_settings
             WHERE org_id=$1 AND settings->>'enabled'='true' FOR SHARE",
                &[&self.org],
            )
            .await
            .map_err(db)?
        else {
            return Ok(Admission::Missing);
        };
        if settings.get::<_, i64>(0) != revision {
            return Ok(Admission::Changed);
        }
        c.query_one(
            "SELECT 1
             FROM runbook.org_user
             WHERE org_id=$1 AND user_id=$2 AND active FOR UPDATE",
            &[&self.org, &self.user],
        )
        .await
        .map_err(db)?;
        let Some(r) = c
            .query_opt(
                "SELECT coalesce(deadline>now(),false),context::text,tools->>0,context_usage::text
             FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND id=$3
             AND updated_at>now()-interval '90 days' FOR UPDATE",
                &[&self.org, &self.user, &self.id],
            )
            .await
            .map_err(db)?
        else {
            return Ok(Admission::Missing);
        };
        let mut action = None;
        if let Some((id, confirm)) = decision {
            let Some(row) = c
                .query_opt(
                    &format!(
                        "SELECT ({ACTION})::text,arguments::text
             FROM runbook.assistant_action
             WHERE conversation_id=$1 AND id=$2 FOR UPDATE"
                    ),
                    &[&self.id, &id],
                )
                .await
                .map_err(db)?
            else {
                return Ok(Admission::Missing);
            };
            let mut a: Value = decode(row.get(0))?;
            if a["status"] != "pending" {
                return Ok(Admission::Replay(a));
            }
            a["status"] = json!(if confirm { "running" } else { "dismissed" });
            action = Some((a, decode(row.get(1))?));
        }
        if r.get::<_, bool>(0)
            || c.query_one(
                "SELECT count(*)
             FROM runbook.assistant_conversation
             WHERE org_id=$1 AND user_id=$2 AND deadline>now()",
                &[&self.org, &self.user],
            )
            .await
            .map_err(db)?
            .get::<_, i64>(0)
                >= 3
        {
            return Ok(Admission::Busy);
        }
        if let Some((a, _)) = &action {
            c.execute(
                "UPDATE runbook.assistant_action
             SET status=$2,claimed_at=now()
             WHERE id=$1",
                &[&a["id"].as_str(), &a["status"].as_str()],
            )
            .await
            .map_err(db)?;
            if a["status"] == "running" {
                c.execute(
                    "INSERT INTO
             runbook.org_audit(org_id,actor_kind,actor_id,target_kind,target_id,action,new_value)
             VALUES($1,'person',$2,'assistant_action',$3,'assistant.confirmed',$4)",
                    &[
                        &self.org,
                        &self.user,
                        &a["id"].as_str(),
                        &a["tool"].as_str(),
                    ],
                )
                .await
                .map_err(db)?;
            }
        } else {
            c.execute(
                "UPDATE runbook.assistant_action
             SET status='expired'
             WHERE conversation_id=$1 AND status='pending'",
                &[&self.id],
            )
            .await
            .map_err(db)?;
        }
        c.execute(
            "UPDATE runbook.assistant_conversation
             SET profile=$3,lease=$2,deadline=now()+interval '15 seconds',stopped=false,updated_at=now()
             WHERE id=$1",
            &[&self.id, &lease,&profile],
        )
        .await
        .map_err(db)?;
        let mut prompt = vec![];
        for row in c
            .query(
                "SELECT prompt::text
             FROM runbook.assistant_message
             WHERE conversation_id=$1 AND prompt <> '[]'::jsonb
             ORDER BY id",
                &[&self.id],
            )
            .await
            .map_err(db)?
        {
            prompt.extend(decode::<Vec<Value>>(row.get(0))?);
        }
        Ok(Admission::Ready(Turn {
            usage: r.get::<_, Option<&str>>(3).map(decode).transpose()?,
            context: decode(r.get(1))?,
            prefix: r.get(2),
            prompt,
            action,
        }))
    }
    pub async fn finish_action(&self, a: &Value, card: Option<&Value>) -> Result<()> {
        // This write is independent of the generation lease. A retry after
        // a lost commit acknowledgement cannot insert a second card.
        let message = card
            .map(|value| {
                encode(&json!({"role":"assistant","blocks":[{"type":"card","card":value}]}))
            })
            .transpose()?;
        self.conn()
            .await?
            .client()
            .execute(
                "WITH finished AS (
                 UPDATE runbook.assistant_action SET status=$2,result=$3::text::jsonb
                 WHERE id=$1 AND conversation_id=$4 AND status='running' RETURNING conversation_id
             ) INSERT INTO runbook.assistant_message(conversation_id,message,prompt)
             SELECT conversation_id,$5::text::jsonb,'[]' FROM finished WHERE $5::text IS NOT NULL",
                &[
                    &a["id"].as_str(),
                    &a["status"].as_str(),
                    &encode(&a["result"])?,
                    &self.id,
                    &message,
                ],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
    // Replace only the model's replay log. Keep visible messages and action
    // references intact. The lease and all prompt rows change atomically.
    pub async fn checkpoint(&self, lease: &str, prompt: &[Value]) -> Result<()> {
        let mut conn = self.conn().await?;
        conn.begin("BEGIN").await.map_err(db)?;
        let c = conn.client();
        c.query_one(
            "UPDATE runbook.assistant_conversation SET context_usage=NULL
            WHERE id=$1 AND lease=$2 AND NOT stopped AND deadline>now() RETURNING id",
            &[&self.id, &lease],
        )
        .await
        .map_err(db)?;
        c.execute(
            "UPDATE runbook.assistant_message SET prompt='[]'
            WHERE conversation_id=$1 AND prompt <> '[]'::jsonb",
            &[&self.id],
        )
        .await
        .map_err(db)?;
        c.execute(
            "INSERT INTO runbook.assistant_message(conversation_id,prompt)
            VALUES($1,$2::text::jsonb)",
            &[&self.id, &encode(&prompt)?],
        )
        .await
        .map_err(db)?;
        conn.commit().await.map_err(db)?;
        Ok(())
    }
    // The first entry of the legacy loaded tool list now holds a digest.
    // A list from an older server will cause a safe replay reset.
    pub async fn append(
        &self,
        lease: &str,
        mut message: Value,
        prompt: &[Value],
        prefix: &str,
        actions: &[(Value, Value)],
        usage: Option<ContextUsage>,
    ) -> Result<()> {
        let context = message
            .as_object_mut()
            .and_then(|m| m.remove("context"))
            .map(|v| encode(&v))
            .transpose()?;
        let title = if message["role"] == "user" {
            message["blocks"][0]["text"].as_str()
        } else {
            None
        };
        let mut conn = self.conn().await?;
        conn.begin("BEGIN").await.map_err(db)?;
        let c = conn.client();
        c.query_one(
            "UPDATE runbook.assistant_conversation
             SET updated_at=now(),tools=jsonb_build_array($3::text),context_usage=$6::text::jsonb,
             context=coalesce($4::text::jsonb,context),title=CASE
             WHEN title='New conversation' THEN coalesce(left($5,80),title) ELSE title END
             WHERE id=$1 AND lease=$2 AND NOT stopped AND deadline>now()
             RETURNING id",
            &[
                &self.id,
                &lease,
                &prefix,
                &context,
                &title,
                &usage.map(|u| encode(&u)).transpose()?,
            ],
        )
        .await
        .map_err(db)?;
        c.execute(
            "INSERT INTO runbook.assistant_message(conversation_id,message,prompt)
             VALUES($1,NULLIF($2::text::jsonb,'null'::jsonb),$3::text::jsonb)",
            &[&self.id, &encode(&message)?, &encode(&prompt)?],
        )
        .await
        .map_err(db)?;
        for (a, args) in actions {
            c.execute(
                "INSERT INTO runbook.assistant_action(id,conversation_id,proposal,arguments)
             VALUES($1,$2,$3::text::jsonb,$4::text::jsonb)",
                &[&a["id"].as_str(), &self.id, &encode(a)?, &encode(args)?],
            )
            .await
            .map_err(db)?;
        }
        conn.commit().await.map_err(db)
    }
    pub async fn record_call(
        &self,
        id: &str,
        runner: &str,
        group: &str,
        project: &str,
        source: &str,
    ) -> Result<()> {
        self.conn()
            .await?
            .client()
            .execute(
                "INSERT INTO runbook.assistant_call(
             id,org_id,user_id,runner_id,group_id,project_id,source)
             VALUES($1,$2,$3,$4,$5,$6,$7)",
                &[
                    &id, &self.org, &self.user, &runner, &group, &project, &source,
                ],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
}
/// One person's summary of one page. `subject` names the page, `key` also
/// covers what the summary was written from.
pub struct SummaryKey {
    pub subject: String,
    pub key: String,
    pub project: Option<String>,
    pub runbook: Option<String>,
    pub execution: Option<String>,
}
pub struct SavedSummary {
    pub view: SummaryView,
    pub profile: String,
}
pub enum SummaryClaim {
    /// Another request is writing this summary.
    Wait,
    /// This person already has the most summaries under way.
    Busy,
    Ready,
}
impl Store {
    pub async fn has_summary(&self, subject: &str) -> Result<bool> {
        let conn = self.conn().await?;
        Ok(conn
            .client()
            .query_opt(
                "SELECT 1 FROM runbook.summary WHERE org_id=$1 AND user_id=$2 AND subject=$3
             AND view IS NOT NULL AND expires_at>now() LIMIT 1",
                &[&self.org, &self.user, &subject],
            )
            .await
            .map_err(db)?
            .is_some())
    }
    /// A saved summary that has not expired.
    pub async fn summary(&self, key: &SummaryKey) -> Result<Option<SavedSummary>> {
        let conn = self.conn().await?;
        conn.client()
            .query_opt(
                "SELECT view::text,profile FROM runbook.summary
             WHERE org_id=$1 AND user_id=$2 AND subject=$3 AND key=$4
             AND view IS NOT NULL AND expires_at>now()",
                &[&self.org, &self.user, &key.subject, &key.key],
            )
            .await
            .map_err(db)?
            .map(|r| {
                Ok(SavedSummary {
                    view: decode(r.get(0))?,
                    profile: r.get(1),
                })
            })
            .transpose()
    }
    /// Claim the right to write a summary, across all processes. The saved
    /// one stays in place until a new one succeeds.
    pub async fn claim_summary(&self, key: &SummaryKey, lease: &str) -> Result<SummaryClaim> {
        let mut conn = self.conn().await?;
        conn.begin("BEGIN").await.map_err(db)?;
        let c = conn.client();
        c.query_one(
            "SELECT 1 FROM runbook.org_user
             WHERE org_id=$1 AND user_id=$2 AND active FOR UPDATE",
            &[&self.org, &self.user],
        )
        .await
        .map_err(db)?;
        let running = c
            .query_one(
                "SELECT count(*),count(*) FILTER (WHERE subject=$3 AND key=$4)
             FROM runbook.summary WHERE org_id=$1 AND user_id=$2 AND deadline>now()",
                &[&self.org, &self.user, &key.subject, &key.key],
            )
            .await
            .map_err(db)?;
        let claim = if running.get::<_, i64>(1) > 0 {
            SummaryClaim::Wait
        } else if running.get::<_, i64>(0) >= 3 {
            SummaryClaim::Busy
        } else {
            c.execute(
                "INSERT INTO runbook.summary(org_id,user_id,subject,key,project_id,runbook_id,
             execution_id,lease,deadline)
             VALUES($1,$2,$3,$4,$5,$6,$7,$8,now()+interval '45 seconds')
             ON CONFLICT(org_id,user_id,subject,key) DO UPDATE
             SET lease=excluded.lease,deadline=excluded.deadline,problem=NULL",
                &[
                    &self.org,
                    &self.user,
                    &key.subject,
                    &key.key,
                    &key.project,
                    &key.runbook,
                    &key.execution,
                    &lease,
                ],
            )
            .await
            .map_err(db)?;
            SummaryClaim::Ready
        };
        conn.commit().await.map_err(db)?;
        Ok(claim)
    }
    pub async fn summary_live(&self, lease: &str) -> Result<bool> {
        let conn = self.conn().await?;
        Ok(conn
            .client()
            .query_opt(
                "SELECT 1 FROM runbook.summary
             WHERE org_id=$1 AND user_id=$2 AND lease=$3 AND deadline>now()",
                &[&self.org, &self.user, &lease],
            )
            .await
            .map_err(db)?
            .is_some())
    }
    /// Replace the saved summary. False when the lease was lost.
    pub async fn save_summary(
        &self,
        key: &SummaryKey,
        lease: &str,
        view: &SummaryView,
        profile: &str,
    ) -> Result<bool> {
        Ok(self
            .conn()
            .await?
            .client()
            .execute(
                "UPDATE runbook.summary SET view=$6::text::jsonb,profile=$7,
             expires_at=to_timestamp($8::bigint/1000.0),lease=NULL,deadline=NULL
             WHERE org_id=$1 AND user_id=$2 AND subject=$3 AND key=$4 AND lease=$5",
                &[
                    &self.org,
                    &self.user,
                    &key.subject,
                    &key.key,
                    &lease,
                    &encode(view)?,
                    &profile,
                    &view.expires_at_ms,
                ],
            )
            .await
            .map_err(db)?
            == 1)
    }
    /// End a failed attempt, keeping any earlier summary. Requests that
    /// waited for it report the same problem.
    pub async fn fail_summary(&self, key: &SummaryKey, lease: &str, problem: &Value) -> Result<()> {
        self.conn()
            .await?
            .client()
            .execute(
                "UPDATE runbook.summary SET problem=$6::text::jsonb,lease=NULL,deadline=NULL
             WHERE org_id=$1 AND user_id=$2 AND subject=$3 AND key=$4 AND lease=$5",
                &[
                    &self.org,
                    &self.user,
                    &key.subject,
                    &key.key,
                    &lease,
                    &encode(problem)?,
                ],
            )
            .await
            .map_err(db)?;
        Ok(())
    }
    /// The outcome of the attempt another request is making: None while it
    /// runs, then its problem or null.
    pub async fn summary_outcome(&self, key: &SummaryKey) -> Result<Option<Value>> {
        let conn = self.conn().await?;
        let row = conn
            .client()
            .query_opt(
                "SELECT coalesce(deadline>now(),false),problem::text FROM runbook.summary
             WHERE org_id=$1 AND user_id=$2 AND subject=$3 AND key=$4",
                &[&self.org, &self.user, &key.subject, &key.key],
            )
            .await
            .map_err(db)?;
        Ok(match row {
            Some(r) if r.get(0) => None,
            Some(r) => Some(
                r.get::<_, Option<&str>>(1)
                    .map(decode)
                    .transpose()?
                    .unwrap_or_default(),
            ),
            None => Some(Value::Null),
        })
    }
}
pub async fn settle(config: &DatabaseConfig, done: &Value) -> Result<()> {
    // A settled reservation can still have provisional usage. Leave it open
    // for the sweeper until the runner reports the final charge.
    if done["final"] != true {
        return Ok(());
    }
    let conn = connect(config).await?;
    conn.client()
        .execute(
            "WITH claimed AS (
            UPDATE runbook.assistant_call SET outcome=$2::text::jsonb
            WHERE id=$1 AND outcome IS NULL RETURNING *
         )
         INSERT INTO runbook.analytics_cost(
            org_id,source_key,source,project_id,runner_id,runner_group_id,at_ms,model,
            model_micro_usd,input_tokens,output_tokens,cached_tokens
         )
         SELECT org_id,'assistant:'||id,source,project_id,runner_id,group_id,
            (extract(epoch FROM dispatched)*1000)::bigint,outcome->>'model',
            round((outcome->>'cost_usd')::numeric*1000000)::bigint,
            (outcome->>'input_tokens')::numeric,(outcome->>'output_tokens')::numeric,
            (outcome->>'cached_tokens')::numeric
         FROM claimed WHERE outcome->>'status' IS DISTINCT FROM 'released'
         ON CONFLICT DO NOTHING",
            &[&done["call_id"].as_str(), &encode(done)?],
        )
        .await
        .map_err(db)?;
    Ok(())
}
pub struct OpenCall {
    pub expired: bool,
    pub org: String,
    pub user: String,
    pub runner: String,
    pub id: String,
}
pub async fn sweep(config: &DatabaseConfig) -> Result<Vec<OpenCall>> {
    let conn = connect(config).await?;
    let c = conn.client();
    c.execute(
        "DELETE
             FROM runbook.assistant_conversation
             WHERE updated_at<=now()-interval '90 days'",
        &[],
    )
    .await
    .map_err(db)?;
    c.execute(
        "DELETE FROM runbook.summary
             WHERE expires_at<=now() AND (deadline IS NULL OR deadline<=now())",
        &[],
    )
    .await
    .map_err(db)?;
    c.execute(
        "UPDATE runbook.assistant_action
             SET status='failed', result=jsonb_build_object('text','Outcome unknown. Check the full page before trying again.')
             WHERE status='running' AND claimed_at<now()-interval '10 minutes'",
        &[],
    )
    .await
    .map_err(db)?;
    c.execute(
        "DELETE FROM runbook.assistant_call WHERE dispatched<=now()-interval '90 days'",
        &[],
    )
    .await
    .map_err(db)?;
    c.execute(
        "UPDATE runbook.assistant_call SET outcome=jsonb_build_object('status','unknown')
        WHERE outcome IS NULL AND dispatched<=now()-interval '24 hours'",
        &[],
    )
    .await
    .map_err(db)?;
    Ok(c.query(
        "WITH due AS (SELECT id
             FROM runbook.assistant_call
             WHERE outcome IS NULL AND retry_at<=now()
             ORDER BY (dispatched > now()-interval '30 minutes') DESC, retry_at LIMIT 100 FOR UPDATE SKIP LOCKED) UPDATE runbook.assistant_call a
             SET retry_at=now()+interval '5 minutes'
             FROM due
             WHERE a.id=due.id
             RETURNING org_id,user_id,runner_id,a.id,dispatched<=now()-interval '15 minutes'" ,
        &[],
    )
    .await
    .map_err(db)?
    .into_iter()
    .map(|r| OpenCall {
        org: r.get(0),
        user: r.get(1),
        runner: r.get(2),
        id: r.get(3),
        expired:r.get(4),
    })
    .collect())
}
