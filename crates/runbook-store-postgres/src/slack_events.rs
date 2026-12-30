//! Durable thread order and a lease whose ownership is checked by the same
//! transaction that inserts the execution. Never hold SQL locks across Slack IO.
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    rows::{db, decode},
    schedules::Index,
};
use runbook_core::{
    StoreError, catalog::TenantScope, slack_apps::SlackAppRecord, slack_events::Incoming,
    start::StartRecord,
};
use runbook_engine::SlackMessage;
use runbook_model::{ExecutionId, RunbookId};
use tokio_postgres::{Client, Row};
const INVALID: StoreError = StoreError::Backend("slack.invalid_row");
const STALE: StoreError = StoreError::InvalidBatch("slack.stale");
pub(crate) async fn now(c: &Client) -> Result<i64, StoreError> {
    Ok(c.query_one(
        "SELECT floor(extract(epoch FROM clock_timestamp())*1000)::bigint",
        &[],
    )
    .await
    .map_err(db)?
    .get(0))
}

// A thread remembers the publication that opened it. Only its owning
// runbook can continue the conversation, even if another takes the channel.
async fn owns_thread(
    c: &Client,
    org: &str,
    project: &str,
    runbook: &str,
    followed: Option<&str>,
) -> Result<bool, StoreError> {
    Ok(c.query_opt("SELECT 1 FROM runbook.runbook_version WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND version_id=$4",
        &[&org,&project,&runbook,&followed]).await.map_err(db)?.is_some())
}

pub(crate) async fn accept(
    c: &Client,
    a: &SlackAppRecord,
    event: Incoming,
) -> Result<bool, StoreError> {
    let at = now(c).await?;
    let org = a.org_id.as_str();
    let Incoming::Message {
        event_id,
        message: m,
        stop,
    } = event
    else {
        if let Incoming::Delete { channel, ts } = event {
            // Lock in the same order as claim and start. If lookup is
            // in flight, revoke the batch so its other messages can retry.
            let args: [&(dyn tokio_postgres::types::ToSql + Sync); 4] =
                [&a.id, &org, &channel, &ts];
            if c.query_opt(
                "SELECT 1 FROM runbook.slack_thread t JOIN runbook.slack_message m
                  USING(app_id,channel,thread_ts)
                 WHERE m.app_id=$1 AND m.org_id=$2 AND m.channel=$3 AND m.ts=$4
                   AND m.state='waiting' FOR UPDATE OF t",
                &args,
            )
            .await
            .map_err(db)?
            .is_none()
            {
                return Ok(false);
            }
            if let Some(row) = c
                .query_opt(
                    "UPDATE runbook.slack_message SET state='dropped',body=NULL
                 WHERE app_id=$1 AND org_id=$2 AND channel=$3 AND ts=$4 AND state='waiting'
                 RETURNING claim_id",
                    &args,
                )
                .await
                .map_err(db)?
                && let Some(claim) = row.get::<_, Option<&str>>(0)
            {
                c.execute(
                    "UPDATE runbook.slack_thread SET claim_id=NULL,lease_until=0 WHERE claim_id=$1",
                    &[&claim],
                )
                .await
                .map_err(db)?;
                c.execute(
                    "UPDATE runbook.slack_message SET claim_id=NULL WHERE claim_id=$1 AND state='waiting'",
                    &[&claim],
                ).await.map_err(db)?;
            }
        }
        return Ok(false);
    };
    let key: [&(dyn tokio_postgres::types::ToSql + Sync); 3] = [&a.id, &m.channel, &m.thread_ts];
    let follow = !stop && !m.mentioned && m.channel_kind != "im";
    if !follow && !stop {
        c.execute(
            "INSERT INTO runbook.slack_thread(app_id,channel,thread_ts,touched)
        VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
            &[&a.id, &m.channel, &m.thread_ts, &at],
        )
        .await
        .map_err(db)?;
    }
    let Some(thread) = c
        .query_opt(
            "SELECT followed_until,followed_version,active_execution
    FROM runbook.slack_thread WHERE app_id=$1 AND channel=$2 AND thread_ts=$3 FOR UPDATE",
            &key,
        )
        .await
        .map_err(db)?
    else {
        return Ok(false);
    };
    if follow && (!a.follow_ups || thread.get::<_, i64>(0) <= at) {
        return Ok(false);
    }
    let active: Option<String> = thread.get(2);
    if stop && active.is_none() {
        return Ok(false);
    }
    let rows = c
        .query(
            "SELECT DISTINCT ON (r.runbook_id)
            r.project_id,r.runbook_id,v.version_id,v.trigger_index
    FROM runbook.runbook r JOIN runbook.runbook_version v USING(org_id,project_id,runbook_id)
    WHERE r.org_id=$1 AND NOT r.archived AND v.number IS NOT NULL
    ORDER BY r.runbook_id,v.number DESC",
            &[&org],
        )
        .await
        .map_err(db)?;
    for row in rows {
        let project: &str = row.get(0);
        let version: &str = row.get(2);
        if a.projects
            .as_ref()
            .is_some_and(|ids| !ids.iter().any(|p| p.as_str() == project))
        {
            continue;
        }
        let Some(meta) = row.get::<_, Option<&str>>(3) else {
            continue;
        };
        let index: Index = decode(meta)?;
        let Some(route) = index.slack.iter().find(|r| r.matches_message(&a.slug, &m)) else {
            continue;
        };
        if follow
            && (!route.follows()
                || !owns_thread(c, org, project, row.get(1), thread.get(1)).await?)
        {
            return Ok(false);
        }
        let target = if stop { active.as_deref() } else { None };
        // A replacement runbook must never authorize a stop for a previous route.
        if let Some(active) = target
            && c.query_opt(
                "SELECT 1 FROM runbook.slack_message WHERE execution_id=$1 AND app_id=$2
             AND org_id=$3 AND project_id=$4 AND runbook_id=$5",
                &[&active, &a.id, &org, &project, &row.get::<_, &str>(1)],
            )
            .await
            .map_err(db)?
            .is_none()
        {
            return Ok(false);
        }
        let due = if follow { at + 5000 } else { at };
        let inserted = c
            .execute(
                "INSERT INTO runbook.slack_message
        (org_id,project_id,runbook_id,version_id,app_id,event_id,channel,channel_kind,
         thread_ts,ts,sender,body,mentioned,follow_ups,stop_execution,received,not_before)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)
        ON CONFLICT DO NOTHING",
                &[
                    &org,
                    &project,
                    &row.get::<_, &str>(1),
                    &version,
                    &a.id,
                    &event_id,
                    &m.channel,
                    &m.channel_kind,
                    &m.thread_ts,
                    &m.ts,
                    &m.user,
                    &m.text,
                    &m.mentioned,
                    &route.follows(),
                    &target,
                    &at,
                    &due,
                ],
            )
            .await
            .map_err(db)?;
        if inserted == 0 {
            return Ok(false);
        }
        if !follow && !stop {
            c.execute(
                "INSERT INTO runbook.slack_reply(seq)
                SELECT seq FROM runbook.slack_message WHERE app_id=$1 AND event_id=$2",
                &[&a.id, &event_id],
            )
            .await
            .map_err(db)?;
        }
        if !stop {
            c.execute(
                "UPDATE runbook.slack_message SET not_before=least(received+30000,$4)
           WHERE app_id=$1 AND channel=$2 AND thread_ts=$3 AND state='waiting'
                AND NOT mentioned AND channel_kind<>'im'
                AND stop_execution IS NULL AND claim_id IS NULL AND retries=0",
                &[&a.id, &m.channel, &m.thread_ts, &due],
            )
            .await
            .map_err(db)?;
        }
        c.execute(
            "UPDATE runbook.slack_app SET last_event_at_ms=greatest(last_event_at_ms,$3)
        WHERE id=$1 AND org_id=$2",
            &[&a.id, &org, &at],
        )
        .await
        .map_err(db)?;
        return Ok(true);
    }
    Ok(false)
}

pub struct Job {
    pub scope: TenantScope,
    pub runbook: RunbookId,
    pub app_id: String,
    pub messages: Vec<SlackMessage>,
    pub received: i64,
    pub remaining_ms: u64,
    pub claim: ExecutionId,
    pub stop: Option<ExecutionId>,
}
fn message(r: &Row) -> SlackMessage {
    SlackMessage {
        channel: r.get("channel"),
        channel_kind: r.get("channel_kind"),
        user: r.get("sender"),
        ts: r.get("ts"),
        thread_ts: r.get("thread_ts"),
        text: r.get("body"),
        mentioned: r.get("mentioned"),
        ..Default::default()
    }
}
const CLAIM_THREAD: &str = "
    SELECT t.app_id,t.channel,t.thread_ts,m.stop_execution
    FROM runbook.slack_message m JOIN runbook.slack_thread t USING(app_id,channel,thread_ts)
    WHERE m.state='waiting' AND m.not_before<=$1 AND t.lease_until<=$1
      AND (m.stop_execution IS NOT NULL OR NOT EXISTS(
        SELECT 1 FROM runbook.execution e
        WHERE e.execution_id=t.active_execution AND e.completed_at_ms IS NULL))
      AND (m.stop_execution IS NOT NULL OR NOT EXISTS(
        SELECT FROM runbook.slack_message prior JOIN runbook.slack_reply r USING(seq)
        WHERE prior.execution_id=t.active_execution AND NOT r.done))
      AND NOT EXISTS(
        SELECT 1 FROM runbook.slack_message earlier
        WHERE (earlier.app_id,earlier.channel,earlier.thread_ts)=(m.app_id,m.channel,m.thread_ts)
        AND earlier.state='waiting' AND earlier.seq<m.seq
        AND (m.stop_execution IS NULL OR earlier.stop_execution IS NOT NULL))
    ORDER BY (m.stop_execution IS NOT NULL) DESC,m.seq LIMIT 1 FOR UPDATE OF t SKIP LOCKED";

impl PostgresExecutionStore {
    /// The service queue is global. Every job carries the tenant chosen at intake.
    pub async fn claim_slack(&self, claim: ExecutionId) -> Result<Option<Job>, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let at = now(c).await?;
            // Select an eligible head from the partial waiting index. A stop
            // may pass ordinary messages blocked by the active execution.
            let Some(t) = c.query_opt(CLAIM_THREAD, &[&at]).await.map_err(db)? else {
                return Ok(None);
            };
            let app_id: String = t.get(0);
            let channel: &str = t.get(1);
            let thread: &str = t.get(2);
            let stop: Option<&str> = t.get(3);
            let rows = c
                .query(
                    "SELECT * FROM runbook.slack_message WHERE app_id=$1 AND channel=$2
                AND thread_ts=$3 AND state='waiting' AND stop_execution IS NOT DISTINCT FROM $4
                ORDER BY seq LIMIT 100 FOR UPDATE",
                    &[&app_id, &channel, &thread, &stop],
                )
                .await
                .map_err(db)?;
            let Some(first) = rows.first() else {
                return Ok(None);
            };
            if first.get::<_, i64>("not_before") > at {
                return Ok(None);
            }
            let mut messages = vec![];
            let mut ids = vec![];
            let version = first.get::<_, &str>("version_id");
            for r in &rows {
                if r.get::<_, &str>("version_id") != version {
                    break;
                }
                let m = message(r);
                let end = stop.is_some() || m.mentioned || m.channel_kind == "im";
                messages.push(m);
                ids.push(r.get::<_, i64>("seq"));
                if end {
                    break;
                }
            }
            c.execute(
                "UPDATE runbook.slack_thread SET claim_id=$4,lease_until=$5,
                claim_count=$6,touched=$7
                WHERE app_id=$1 AND channel=$2 AND thread_ts=$3",
                &[
                    &app_id,
                    &channel,
                    &thread,
                    &claim.as_str(),
                    &(at + 120000),
                    &(ids.len() as i32),
                    &at,
                ],
            )
            .await
            .map_err(db)?;
            c.execute(
                "UPDATE runbook.slack_message SET claim_id=$1,first_attempt=coalesce(first_attempt,$3) WHERE seq=ANY($2)",
                &[&claim.as_str(), &ids,&at],
            )
            .await
            .map_err(db)?;
            Ok(Some(Job {
                scope: TenantScope {
                    org_id: first
                        .get::<_, &str>("org_id")
                        .parse()
                        .map_err(|_| INVALID)?,
                    project_id: first
                        .get::<_, &str>("project_id")
                        .parse()
                        .map_err(|_| INVALID)?,
                },
                runbook: first
                    .get::<_, &str>("runbook_id")
                    .parse()
                    .map_err(|_| INVALID)?,
                app_id,
                messages,
                received: first.get("received"),
                remaining_ms: if first.get::<_,i32>("retries")==0 {100000} else {(first.get::<_,Option<i64>>("first_attempt").unwrap_or(at)+120000-at).clamp(0,100000) as u64},
                claim,
                stop: stop.map(str::parse).transpose().map_err(|_| INVALID)?,
            }))
        })
        .await
    }
    pub async fn retry_slack(&self, claim: &ExecutionId, delay: u64) -> Result<bool, StoreError> {
        self.transaction(READ_COMMITTED,async |c|{
            let at = now(c).await?;
            let id = claim.as_str();
            if c.query_opt(
                "SELECT 1 FROM runbook.slack_thread WHERE claim_id=$1 FOR UPDATE",
                &[&id],
            )
            .await
            .map_err(db)?
            .is_none()
            {
                return Ok(false);
            }
            let row=c.query_one("SELECT max(retries),min(first_attempt) FROM runbook.slack_message WHERE claim_id=$1 AND state='waiting'",&[&id]).await.map_err(db)?;
            let Some(attempt) = row.get::<_, Option<i32>>(0) else {
                return Ok(false);
            };
            let due = at + 1000 * (delay.min(121) as i64).max(if attempt == 0 { 5 } else { 15 });
            if attempt >= 2 || due >= row.get::<_, i64>(1) + 120000 {
                return Ok(false);
            }
            c.execute("UPDATE runbook.slack_message SET retries=retries+1,claim_id=NULL,not_before=$2 WHERE claim_id=$1 AND state='waiting'",&[&id,&due]).await.map_err(db)?;
            c.execute(
                "UPDATE runbook.slack_thread SET claim_id=NULL,lease_until=0 WHERE claim_id=$1",
                &[&id],
            )
            .await
            .map_err(db)?;
            Ok(true)
        }).await
    }
    pub async fn drop_slack(&self, claim: &ExecutionId) -> Result<bool, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            if c.execute(
                "UPDATE runbook.slack_thread SET claim_id=NULL,lease_until=0 WHERE claim_id=$1",
                &[&claim.as_str()],
            )
            .await
            .map_err(db)?
                == 0
            {
                return Ok(false);
            }
            let count = c
                .execute(
                    "UPDATE runbook.slack_message SET state='dropped',body=NULL
                WHERE claim_id=$1 AND state='waiting'",
                    &[&claim.as_str()],
                )
                .await
                .map_err(db)?;
            Ok(count > 0)
        })
        .await
    }
    pub async fn purge_slack(&self) -> Result<bool, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let at = now(c).await?;
            let cutoff = at - 30 * 86400000;
            // Silent messages only need a rate key until their start stops counting.
            let cleared = c.execute(
                "UPDATE runbook.slack_message SET rate_key=NULL WHERE seq IN
                 (SELECT seq FROM runbook.slack_message WHERE rate_key IS NOT NULL AND started_at<=$1 LIMIT 1000)",
                &[&(at - 3600000)],
            ).await.map_err(db)?;
            let deleted = c
                .execute(
                    "DELETE FROM runbook.slack_message WHERE seq IN
                (SELECT seq FROM runbook.slack_message WHERE received<$1 LIMIT 1000)",
                    &[&cutoff],
                )
                .await
                .map_err(db)?;
            // Feedback has no timestamp of its own. Its lifetime is the message's.
            // A voter holds a key-share lock on that message until commit.
            let feedback = c
                .execute(
                    "DELETE FROM runbook.slack_feedback WHERE (org_id,execution_id,slack_user) IN
                 (SELECT f.org_id,f.execution_id,f.slack_user FROM runbook.slack_feedback f
                  WHERE NOT EXISTS (SELECT FROM runbook.slack_message m
                    WHERE m.execution_id=f.execution_id AND m.org_id=f.org_id) LIMIT 1000)",
                    &[],
                )
                .await
                .map_err(db)?;
            c.execute(
                "DELETE FROM runbook.slack_thread t WHERE touched<$1 AND NOT EXISTS
                (SELECT FROM runbook.slack_message m WHERE (m.app_id,m.channel,m.thread_ts)
                 =(t.app_id,t.channel,t.thread_ts))",
                &[&cutoff],
            )
            .await
            .map_err(db)?;
            Ok(deleted < 1000 && feedback < 1000 && cleared < 1000)
        })
        .await
    }
}

/// Called after the shared runbook lock and before quota/admission. The
/// owner of this claim alone may commit. All changes roll back on refusal.
pub(crate) async fn fence(
    c: &Client,
    scope: &TenantScope,
    record: &StartRecord,
    id: &ExecutionId,
) -> Result<(), StoreError> {
    let claim = id.as_str();
    let org = scope.org_id.as_str();
    let project = scope.project_id.as_str();
    let at = now(c).await?;
    let t = c
        .query_opt(
            "SELECT app_id,channel,thread_ts,claim_count,followed_until,followed_version
        FROM runbook.slack_thread WHERE claim_id=$1 AND lease_until>$2 FOR UPDATE",
            &[&claim, &at],
        )
        .await
        .map_err(db)?
        .ok_or(STALE)?;
    let app: &str = t.get(0);
    // Recheck publication under the runbook lock. Repin the whole
    // authorized batch, or only its final mention if following was disabled.
    let route = c
        .query_opt(
            "SELECT v.trigger_index,a.slug,v.version_id=$4 FROM runbook.project p
         JOIN runbook.slack_app a ON a.org_id=p.org_id AND a.id=$5
         JOIN runbook.runbook_version v ON v.org_id=p.org_id AND v.project_id=p.project_id
         WHERE p.org_id=$1 AND p.project_id=$2 AND NOT p.archived AND v.runbook_id=$3
         AND v.number IS NOT NULL ORDER BY v.number DESC LIMIT 1 FOR SHARE OF p",
            &[
                &org,
                &project,
                &record.runbook_id.as_str(),
                &record.version_id.as_str(),
                &app,
            ],
        )
        .await
        .map_err(db)?
        .ok_or(STALE)?;
    if !route.get::<_, bool>(2) {
        return Err(STALE);
    }
    let index: Index = decode(route.get::<_, Option<&str>>(0).ok_or(STALE)?)?;
    let message_row = c
        .query_opt(
            "SELECT * FROM runbook.slack_message WHERE claim_id=$1 AND state='waiting'
         ORDER BY seq DESC LIMIT 1",
            &[&claim],
        )
        .await
        .map_err(db)?
        .ok_or(STALE)?;
    let last_message = message(&message_row);
    let follows = index
        .slack
        .iter()
        .find(|r| r.matches_message(route.get(1), &last_message))
        .ok_or(STALE)?
        .follows();
    let dropped = c
        .execute(
            "UPDATE runbook.slack_message SET state='dropped',body=NULL
        WHERE claim_id=$1 AND state='waiting' AND NOT mentioned AND channel_kind<>'im' AND NOT $2",
            &[&claim, &follows],
        )
        .await
        .map_err(db)?;
    c.execute(
        "UPDATE runbook.slack_message SET version_id=$2,follow_ups=$6
        WHERE claim_id=$1 AND state='waiting' AND stop_execution IS NULL
        AND org_id=$3 AND project_id=$4 AND runbook_id=$5",
        &[
            &claim,
            &record.version_id.as_str(),
            &org,
            &project,
            &record.runbook_id.as_str(),
            &follows,
        ],
    )
    .await
    .map_err(db)?;
    let rows = c
        .query(
            "SELECT seq,sender,mentioned,channel_kind,follow_ups FROM runbook.slack_message
        WHERE claim_id=$1 AND state='waiting' AND org_id=$2 AND project_id=$3
          AND runbook_id=$4 AND version_id=$5 AND stop_execution IS NULL
        ORDER BY seq FOR UPDATE",
            &[
                &claim,
                &org,
                &project,
                &record.runbook_id.as_str(),
                &record.version_id.as_str(),
            ],
        )
        .await
        .map_err(db)?;
    if rows.len() + dropped as usize != t.get::<_, i32>(3) as usize {
        return Err(STALE);
    }
    let last = rows.last().ok_or(STALE)?;
    let mention: bool = last.get(2);
    let follow = !mention && last.get::<_, &str>(3) != "im";
    let includes_follow = follow || rows.len() > 1;
    if includes_follow
        && (t.get::<_, i64>(4) <= at
            || !owns_thread(c, org, project, record.runbook_id.as_str(), t.get(5)).await?)
    {
        return Err(STALE);
    }
    // Per-app serialization and a separate READ COMMITTED count make the
    // last available slot exclusive even across different threads/workers.
    let allowed = c
        .query_opt(
            "SELECT follow_ups FROM runbook.slack_app
        WHERE id=$1 AND org_id=$2 AND NOT disabled AND (projects IS NULL OR $3=ANY(projects))
        FOR UPDATE",
            &[&app, &org, &project],
        )
        .await
        .map_err(db)?
        .ok_or(STALE)?
        .get::<_, bool>(0);
    if includes_follow && !allowed {
        return Err(STALE);
    }
    let senders: Vec<&str> = rows.iter().map(|r| r.get(1)).collect();
    if c.query_opt(
        "SELECT 1 FROM runbook.slack_message
        WHERE app_id=$1 AND started_at>$3 AND (sender=ANY($2) OR rate_key IN
            (SELECT sha256(convert_to($1||'/'||s,'UTF8')) FROM unnest($2::text[]) s))
        GROUP BY coalesce(rate_key,sha256(convert_to(app_id||'/'||sender,'UTF8'))) HAVING count(DISTINCT claim_id)>=20 LIMIT 1",
        &[&app, &senders, &(at - 3600000)],
    )
    .await
    .map_err(db)?
    .is_some()
        || (follow
            && c.query_one(
                "SELECT count(*) FROM runbook.slack_message
          WHERE app_id=$1 AND channel=$2 AND thread_ts=$3 AND state='started'
          AND NOT mentioned AND started_at>$4",
                &[
                    &app,
                    &t.get::<_, &str>(1),
                    &t.get::<_, &str>(2),
                    &(at - 86400000),
                ],
            )
            .await
            .map_err(db)?
            .get::<_, i64>(0)
                >= 60)
    {
        return Err(StoreError::InvalidBatch("slack.rate_limit"));
    }
    // Keep the window's original expiry until an answer is delivered.
    // Delivery extends it only when the message and thread versions match.
    let start_follow = allowed && last.get::<_, bool>(4) && mention;
    c.execute(
        "UPDATE runbook.slack_thread SET active_execution=$1,lease_until=0,claim_id=NULL,
        followed_until=CASE WHEN $2 THEN $3 ELSE followed_until END,
        followed_version=CASE WHEN $2 OR $5 THEN $4 ELSE followed_version END WHERE claim_id=$1",
        &[
            &claim,
            &start_follow,
            &(at + 86400000),
            &record.version_id.as_str(),
            &includes_follow,
        ],
    )
    .await
    .map_err(db)?;
    c.execute(
        "UPDATE runbook.slack_message SET started_at=$3,body=NULL,
        state=CASE WHEN seq=$2 THEN 'started' ELSE 'dropped' END,
        execution_id=CASE WHEN seq=$2 THEN $1 END WHERE claim_id=$1 AND state='waiting'",
        &[&claim, &last.get::<_, i64>(0), &at],
    )
    .await
    .map_err(db)?;
    c.execute(
        "INSERT INTO runbook.slack_reply(seq) VALUES ($1)
        ON CONFLICT(seq) DO UPDATE SET due=least(runbook.slack_reply.due,$2)
        WHERE runbook.slack_reply.due<=$2+1000",
        &[&last.get::<_, i64>(0), &at],
    )
    .await
    .map_err(db)?;
    Ok(())
}
