//! A renewable generation fence. Only the current generation may post or
//! acknowledge. No Slack or object calls take place in a database transaction.
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    rows::{connection, db, decode, encode},
    slack_events::now,
};
use runbook_core::{StoreError, catalog::TenantScope, webhooks::SealedSecret};
use runbook_model::ExecutionId;
use serde::{Deserialize, Serialize};

const WAIT_NOTICE_MS: i64 = 10 * 60 * 1000;
pub const REFRESH_MS: i64 = 50 * 60 * 1000;
pub const RETRY_MS: i64 = 15 * 60 * 1000;

#[derive(Default, Serialize, Deserialize)]
pub struct Progress {
    pub status: String,
    pub refreshed: i64,
    pub attempts: u32,
    pub retry_since: Option<i64>,
    pub sequence: Option<u64>,
    #[serde(default)]
    pub delivered: bool,
    #[serde(default)]
    pub plain: bool,
    #[serde(default)]
    pub sections: bool,
    /// Absent on jobs written before Markdown replies.
    pub rich: Option<bool>,
    pub approvals: Vec<String>,
    pub pending: Option<String>,
    #[serde(default)]
    pub limit_notified: bool,
    #[serde(default)]
    pub wait_notified: bool,
    pub visible: bool,
    /// Only 0.7.2 set eyes. Keep it until cleanup, even across answer checkpoints.
    pub eyes: bool,
    #[serde(default)]
    pub robot: bool,
    /// Slack refused the working status, so only the reaction is used.
    #[serde(default)]
    pub status_refused: bool,
    pub redaction: Option<bool>,
}
pub struct Reply {
    pub scope: TenantScope,
    pub app: String,
    pub channel: String,
    pub thread: String,
    pub ts: String,
    pub sender: String,
    pub execution: Option<ExecutionId>,
    pub waiting: bool,
    pub earlier_link: Option<ExecutionId>,
    pub explicit: bool,
    pub dropped: bool,
    pub interactive: bool,
    pub token: Option<SealedSecret>,
    pub now: i64,
    pub unchanged: bool,
    pub part: i32,
    pub uncertain: bool,
    pub progress: Progress,
    pub done: bool,
    pub failed: bool,
    pub delay: i64,
    seq: i64,
    generation: i64,
}
const INVALID: StoreError = StoreError::Backend("slack.invalid_reply");
impl PostgresExecutionStore {
    pub async fn claim_reply(&self, initial_only: bool) -> Result<Option<Reply>, StoreError> {
        // One atomic statement, including on idle passes. Read the execution
        // head here so unchanged runs need neither a lease nor an event replay.
        let conn = self.pool.get().await.map_err(connection)?;
        let Some(r) = conn.client()
            .query_opt(
                "WITH clock AS (
   SELECT floor(extract(epoch FROM statement_timestamp())*1000)::bigint AS ms
 ), picked AS (
   SELECT r.seq, ms, e.revision=(r.progress::jsonb->>'sequence')::bigint AS unchanged
   FROM runbook.slack_reply r JOIN runbook.slack_message m USING(seq)
   CROSS JOIN clock
   LEFT JOIN runbook.execution e ON e.execution_id=m.execution_id
   LEFT JOIN runbook.slack_app a ON a.org_id=m.org_id AND a.id=m.app_id
   WHERE NOT r.done AND r.due<=ms AND (NOT $1 OR r.due=0)
     AND (r.refresh OR r.uncertain OR m.state<>'started' OR e.revision IS NULL
       OR e.revision IS DISTINCT FROM (r.progress::jsonb->>'sequence')::bigint
       OR r.progress::jsonb->>'retry_since' IS NOT NULL
       OR ((r.progress::jsonb->>'visible')::boolean AND (r.progress::jsonb->>'refreshed')::bigint<=ms-$2)
       OR a.disabled IS DISTINCT FROM false OR (a.projects IS NOT NULL AND NOT m.project_id=ANY(a.projects)))
   ORDER BY r.due,r.seq LIMIT 1 FOR UPDATE OF r SKIP LOCKED
 ), leased AS (
   UPDATE runbook.slack_reply r SET generation=generation+1,due=p.ms+60000
   FROM picked p WHERE r.seq=p.seq RETURNING r.*,p.ms,p.unchanged)
 SELECT l.*,m.org_id,m.project_id,m.app_id,m.channel,m.thread_ts,m.ts,m.sender,m.execution_id,
   m.mentioned OR m.channel_kind='im' AS explicit,m.state='dropped' AS dropped,
   prior.seq IS NOT NULL AS waiting,
   CASE WHEN prior.project_id=m.project_id AND (prior.mentioned OR prior.channel_kind='im'
       OR (pr.progress::jsonb->>'visible')::boolean) THEN prior.execution_id END AS earlier_link,
   i.app_id IS NOT NULL AS interactive,coalesce(a.sealed_token,l.cleanup_token) AS token
 FROM leased l JOIN runbook.slack_message m USING(seq)
 LEFT JOIN runbook.slack_app a ON a.org_id=m.org_id AND a.id=m.app_id
 LEFT JOIN runbook.slack_thread t ON m.state='waiting' AND m.received<=l.ms-$3
   AND (t.app_id,t.channel,t.thread_ts)=(m.app_id,m.channel,m.thread_ts)
 LEFT JOIN runbook.slack_message prior ON prior.execution_id=t.active_execution AND prior.org_id=m.org_id
   AND (prior.app_id,prior.channel,prior.thread_ts)=(m.app_id,m.channel,m.thread_ts)
   AND EXISTS (SELECT FROM runbook.slack_reply r WHERE r.seq=prior.seq AND NOT r.done
               UNION ALL SELECT FROM runbook.execution e WHERE e.execution_id=prior.execution_id AND e.completed_at_ms IS NULL)
 LEFT JOIN runbook.slack_reply pr ON pr.seq=prior.seq
 LEFT JOIN runbook.slack_interactions i ON i.app_id=m.app_id AND i.org_id=m.org_id",
                &[&initial_only, &REFRESH_MS, &WAIT_NOTICE_MS],
            )
            .await
            .map_err(db)?
        else {
            return Ok(None);
        };
        let mut progress: Progress = r
            .get::<_, Option<&str>>("progress")
            .map(decode)
            .transpose()?
            .unwrap_or_default();
        if r.get::<_, bool>("refresh") {
            progress.refreshed = 0;
        }
        Ok(Some(Reply {
            scope: TenantScope {
                org_id: r.get::<_, &str>("org_id").parse().map_err(|_| INVALID)?,
                project_id: r
                    .get::<_, &str>("project_id")
                    .parse()
                    .map_err(|_| INVALID)?,
            },
            app: r.get("app_id"),
            channel: r.get("channel"),
            thread: r.get("thread_ts"),
            ts: r.get("ts"),
            sender: r.get("sender"),
            execution: r
                .get::<_, Option<&str>>("execution_id")
                .map(str::parse)
                .transpose()
                .map_err(|_| INVALID)?,
            waiting: r.get("waiting"),
            earlier_link: r
                .get::<_, Option<&str>>("earlier_link")
                .map(str::parse)
                .transpose()
                .map_err(|_| INVALID)?,
            explicit: r.get("explicit"),
            dropped: r.get("dropped"),
            interactive: r.get("interactive"),
            token: r.get::<_, Option<String>>("token").map(SealedSecret),
            now: r.get("ms"),
            unchanged: r.get::<_, Option<bool>>("unchanged").unwrap_or(false),
            part: r.get("part"),
            uncertain: r.get("uncertain"),
            progress,
            done: false,
            failed: r.get("failed"),
            delay: 1000,
            seq: r.get("seq"),
            generation: r.get("generation"),
        }))
    }
    /// Checkpoint *before* external effects. Releasing a job invalidates the generation.
    pub async fn save_reply(&self, j: &mut Reply, release: bool) -> Result<(), StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let time = now(c).await?;
            // Start at the failure, not the start of a possibly slow request.
            if release && !j.done && j.progress.attempts > 0 {
                j.progress.retry_since.get_or_insert(time);
            }
            let due = if release {
                let requested = time + j.delay;
                j.progress.retry_since.map_or(requested, |since| requested.min(since + RETRY_MS))
            } else { time + 60000 };
            let done = release && j.done;
            if c.execute(
                "UPDATE runbook.slack_reply SET due=$3,refresh=false,part=$4,uncertain=$5,progress=$6,
            done=$7,failed=$8,cleanup_token=CASE WHEN $7 THEN NULL ELSE cleanup_token END,
            generation=generation+$9 WHERE seq=$1 AND generation=$2 AND NOT done",
                &[
                    &j.seq,
                    &j.generation,
                    &due,
                    &j.part,
                    &j.uncertain,
                    &encode(&j.progress)?,
                    &done,
                    &j.failed,
                    &i64::from(release),
                ],
            )
            .await
            .map_err(db)?
                != 1
            {
                return Err(StoreError::InvalidBatch("slack.lost_claim"));
            }
            if done && !j.failed && j.part > 0 {
                c.execute("UPDATE runbook.slack_thread SET followed_until=$4 WHERE app_id=$1 AND channel=$2
           AND thread_ts=$3 AND followed_version=(SELECT version_id FROM runbook.slack_message WHERE seq=$5)",
         &[&j.app,&j.channel,&j.thread,&(time+86400000),&j.seq]).await.map_err(db)?;
            }
            if done {
                // Reassert the status of a second question queued in the same thread.
                c.execute(
                    "UPDATE runbook.slack_reply r SET due=0,refresh=true FROM runbook.slack_message m
         WHERE m.seq=r.seq AND m.app_id=$1 AND m.channel=$2 AND m.thread_ts=$3 AND m.state='waiting'
         AND NOT r.done AND r.due<=$4",
                    &[&j.app, &j.channel, &j.thread, &(time + 1000)],
                )
                .await
                .map_err(db)?;
            }
            Ok(())
        }).await
    }
}

impl PostgresExecutionStore {
    pub async fn slack_feedback(
        &self,
        id: &ExecutionId,
    ) -> Result<Option<runbook_model::SlackFeedback>, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let r = c
                .query_one(
                    "SELECT count(*) FILTER(WHERE positive),count(*) FILTER(WHERE NOT positive)
          FROM runbook.slack_feedback WHERE org_id=$1 AND execution_id=$2",
                    &[&self.scope.org_id.as_str(), &id.as_str()],
                )
                .await
                .map_err(db)?;
            Ok(runbook_model::SlackFeedback::counts(r.get(0), r.get(1)))
        })
        .await
    }
}
