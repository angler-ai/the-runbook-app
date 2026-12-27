//! Discussion uses its own revision. Serialize changes with run deletion and archive installation.
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    rows::{db, decode, encode, int, uint},
};
use runbook_core::{
    StoreError as E,
    comments::{Discussion, Mutation},
    identity::{ProjectAction, project_access},
};
use runbook_model::*;
use tokio_postgres::Client;

pub(crate) async fn revision(c: &Client, id: &ExecutionId) -> Result<u64, E> {
    uint(
        c.query_one(
            "SELECT coalesce((SELECT revision FROM runbook.discussion WHERE execution_id=$1),0)",
            &[&id.as_str()],
        )
        .await
        .map_err(db)?
        .get(0),
    )
}
pub(crate) async fn export(c: &Client, id: &ExecutionId) -> Result<Discussion, E> {
    Ok(Discussion{revision:revision(c,id).await?,comments:c.query("SELECT body FROM runbook.run_comment WHERE execution_id=$1 ORDER BY created_at_ms,id",&[&id.as_str()]).await.map_err(db)?.iter().map(|r|decode(r.get(0))).collect::<Result<_,_>>()?})
}
async fn insert(c: &Client, row: &RunComment) -> Result<(), E> {
    c.execute(
        "INSERT INTO runbook.run_comment VALUES ($1,$2,$3,$4,$5)",
        &[
            &row.id,
            &row.execution_id.as_str(),
            &row.content.step_run_id.as_ref().map(|s| s.as_str()),
            &row.created_at_ms,
            &encode(row)?,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}
pub(crate) async fn restore(c: &Client, id: &ExecutionId, d: &Discussion) -> Result<(), E> {
    if !d.empty() {
        c.execute(
            "INSERT INTO runbook.discussion VALUES ($1,$2)",
            &[&id.as_str(), &int(d.revision)?],
        )
        .await
        .map_err(db)?;
        for row in &d.comments {
            insert(c, row).await?;
        }
    }
    Ok(())
}
async fn find(c: &Client, id: &ExecutionId, key: &str) -> Result<RunComment, E> {
    decode(
        c.query_opt(
            "SELECT body FROM runbook.run_comment WHERE execution_id=$1 AND id=$2",
            &[&id.as_str(), &key],
        )
        .await
        .map_err(db)?
        .ok_or(E::NotFound)?
        .get(0),
    )
}
impl PostgresExecutionStore {
    pub async fn discussion(
        &self,
        id: &ExecutionId,
        actor: Option<(&UserId, runbook_core::credentials::ActorKind)>,
        step: Option<&StepRunId>,
        cursor: Option<&str>,
        runner: bool,
        mutation: Option<Mutation>,
    ) -> Result<CommentResult, E> {
        self.transaction(
            if mutation.is_some() {
                READ_COMMITTED
            } else {
                crate::execution::SNAPSHOT_READ
            },
            async |c| {
                self.discussion_in(c, id, actor, step, cursor, runner, mutation)
                    .await
            },
        )
        .await
    }
    #[allow(clippy::too_many_arguments)]
    async fn discussion_in(
        &self,
        c: &Client,
        id: &ExecutionId,
        actor: Option<(&UserId, runbook_core::credentials::ActorKind)>,
        step: Option<&StepRunId>,
        cursor: Option<&str>,
        runner: bool,
        mutation: Option<Mutation>,
    ) -> Result<CommentResult, E> {
        let agent = matches!(
            actor,
            Some((_, runbook_core::credentials::ActorKind::Agent))
        );
        let actor = actor.map(|(user, _)| user);
        let Some(change) = mutation else {
            let (time, key) = if let Some(cursor) = cursor {
                let (t, k) = cursor
                    .split_once(':')
                    .ok_or(E::InvalidBatch("request.invalid"))?;
                (
                    t.parse::<i64>()
                        .map_err(|_| E::InvalidBatch("request.invalid"))?,
                    k,
                )
            } else {
                (i64::MIN, "")
            };
            let access = c
                .query_opt(
                    include_str!("comment_access.sql"),
                    &[
                        &id.as_str(),
                        &self.scope.org_id.as_str(),
                        &self.scope.project_id.as_str(),
                        &step.map(|s| s.as_str()),
                        &actor.map(|u| u.as_str()),
                    ],
                )
                .await
                .map_err(db)?
                .ok_or(E::NotFound)?;
            if access.get::<_, Option<bool>>(1) == Some(true) {
                return Err(E::InvalidBatch("test.expired"));
            }
            let choices: Option<&str> = access.get(3);
            let mut page = CommentPage {
                revision: uint(access.get(0))?,
                can_moderate: !agent && access.get(2),
                can_post: choices.is_some(),
                recipients: choices.map(decode).transpose()?.unwrap_or_default(),
                total: 0,
                next_cursor: None,
                untrusted_comments: vec![],
            };
            if page.revision == 0 {
                return Ok(CommentResult::Page(page));
            }
            let mut rows:Vec<RunComment>=c.query("SELECT body FROM runbook.run_comment WHERE execution_id=$1 AND (step_run_id IS NOT DISTINCT FROM $2::text OR ($3 AND step_run_id IS NULL)) AND (created_at_ms,id)>($4,$5) ORDER BY created_at_ms,id LIMIT 51",&[&id.as_str(),&step.map(|s|s.as_str()),&runner,&time,&key]).await.map_err(db)?.iter().map(|r|decode(r.get(0))).collect::<Result<_,_>>()?;
            let next_cursor = if rows.len() > 50 {
                rows.pop();
                Some(format!("{}:{}", rows[49].created_at_ms, rows[49].id))
            } else {
                None
            };
            page.untrusted_comments = rows;
            page.next_cursor = next_cursor;
            page.total = uint(
                c.query_one(
                    "SELECT count(*) FROM runbook.run_comment WHERE execution_id=$1",
                    &[&id.as_str()],
                )
                .await
                .map_err(db)?
                .get(0),
            )?;
            return Ok(CommentResult::Page(page));
        };
        let head = self.lock_head(c, id).await?.ok_or(E::NotFound)?;
        let test = crate::draft_test::check(c, id).await?;
        let valid = |s: &StepRunId| head.projection.steps.iter().any(|p| &p.step_run_id == s);
        let project = &self.scope.project_id;
        c.query_opt(
            "SELECT revision FROM runbook.directory_revision WHERE org_id=$1 FOR SHARE",
            &[&self.scope.org_id.as_str()],
        )
        .await
        .map_err(db)?;
        let directory = crate::directory::snapshot_in(c, &self.scope.org_id)
            .await
            .map_err(|_| E::Backend("directory.unavailable"))?;
        let access = |u: &UserId, a| project_access(&directory, project, u, a);
        let admin = !agent && actor.is_some_and(|u| access(u, ProjectAction::Manage));
        let can_post = (!agent || directory.agent_everyday_actions)
            && actor.is_some_and(|u| access(u, ProjectAction::Read))
            && !directory.archived_projects.contains(project);
        let user = actor
            .filter(|_| can_post)
            .ok_or(E::InvalidBatch("auth.forbidden"))?;
        let now: i64 = c
            .query_one(
                "SELECT (extract(epoch from clock_timestamp())*1000)::bigint",
                &[],
            )
            .await
            .map_err(db)?
            .get(0);
        let run = id.as_str();
        let rev:i64=c.query_one("INSERT INTO runbook.discussion VALUES($1,1) ON CONFLICT(execution_id) DO UPDATE SET revision=runbook.discussion.revision+1 RETURNING revision",&[&run]).await.map_err(db)?.get(0);
        let (row, old) = match change {
            Mutation::Create {
                id: cid,
                key,
                hash,
                input,
            } => {
                if let Some(saved)=c.query_opt("SELECT request_hash,comment_id FROM runbook.comment_request WHERE execution_id=$1 AND request_key=$2",&[&run,&key]).await.map_err(db)?{
                        if saved.get::<_,Vec<u8>>(0)!=hash{return Err(E::InvalidBatch("request.idempotency_key_reused"));}
                        c.execute("UPDATE runbook.discussion SET revision=revision-1 WHERE execution_id=$1",&[&run]).await.map_err(db)?;
                        return Ok(CommentResult::Row(Some(find(c,id,saved.get(1)).await?)));
                    }
                c.execute(
                    "INSERT INTO runbook.comment_request VALUES($1,$2,$3,$4)",
                    &[&run, &key, &&hash[..], &cid],
                )
                .await
                .map_err(db)?;
                (
                    RunComment {
                        id: cid,
                        execution_id: id.clone(),
                        author: user.clone(),
                        agent,
                        created_at_ms: now,
                        edited_at_ms: None,
                        revision: 1,
                        content: input,
                    },
                    vec![],
                )
            }
            Mutation::Edit {
                id: ref cid,
                expected,
                ..
            }
            | Mutation::Delete {
                id: ref cid,
                expected,
            } => {
                let mut row = find(c, id, cid).await?;
                if !(row.agent == agent && &row.author == user
                    || admin && matches!(change, Mutation::Delete { .. }))
                {
                    return Err(E::InvalidBatch("auth.forbidden"));
                }
                if row.revision != expected {
                    return Err(E::InvalidBatch("comment.changed"));
                }
                let Mutation::Edit { input, .. } = change else {
                    c.execute("DELETE FROM runbook.run_comment WHERE id=$1", &[&cid])
                        .await
                        .map_err(db)?;
                    crate::archives::mark_run_stale(c, run).await?;
                    return Ok(CommentResult::Row(None));
                };
                if input.step_run_id != row.content.step_run_id {
                    return Err(E::NotFound);
                }
                row.revision += 1;
                row.edited_at_ms = Some(now);
                let previous = row.content.mentions;
                row.content = input;
                (row, previous)
            }
        };
        let mut row = row;
        if row.content.step_run_id.as_ref().is_some_and(|s| !valid(s)) {
            return Err(E::NotFound);
        }
        row.content = runbook_core::comments::sanitize(row.content).map_err(E::InvalidBatch)?;
        if row.revision == 1 {
            insert(c, &row).await?;
        } else {
            c.execute(
                "UPDATE runbook.run_comment SET body=$2 WHERE id=$1",
                &[&row.id, &encode(&row)?],
            )
            .await
            .map_err(db)?;
            for u in old.iter().filter(|u| !row.content.mentions.contains(u)) {
                c.execute(
                    "DELETE FROM runbook.comment_mention WHERE comment_id=$1 AND user_id=$2",
                    &[&row.id, &u.as_str()],
                )
                .await
                .map_err(db)?;
            }
        }
        for u in &row.content.mentions {
            if !access(u, ProjectAction::Read) {
                return Err(E::InvalidBatch("comment.invalid_mention"));
            }
            if !test && u != user && !old.contains(u) {
                c.execute("INSERT INTO runbook.comment_mention(event_id,comment_id,user_id) VALUES($1,$2,$3)",&[&format!("mention:{}:{rev}:{u}",row.id),&row.id,&u.as_str()]).await.map_err(db)?;
            }
        }
        crate::archives::mark_run_stale(c, run).await?;
        Ok(CommentResult::Row(Some(row)))
    }
}
pub enum CommentResult {
    Page(CommentPage),
    Row(Option<RunComment>),
}

impl PostgresExecutionStore {
    /// Reserve before decoding so even an unreadable row yields to later work.
    pub async fn mentions(
        &self,
        limit: usize,
    ) -> Result<Vec<Result<runbook_engine::NotificationIntent, E>>, E> {
        self.transaction(READ_COMMITTED,async |c|{
            let rows=c.query("WITH due AS (
                SELECT m.event_id,r.body FROM runbook.comment_mention m
                JOIN runbook.run_comment r ON r.id=m.comment_id JOIN runbook.execution_owner o USING(execution_id)
                WHERE NOT m.delivered AND (m.retry_at IS NULL OR m.retry_at<=now()) AND o.org_id=$1 AND o.project_id=$2
                ORDER BY m.comment_id LIMIT $3 FOR UPDATE OF m SKIP LOCKED)
                UPDATE runbook.comment_mention m SET retry_at=now()+interval '1 minute'
                FROM due WHERE m.event_id=due.event_id RETURNING m.event_id,m.user_id,due.body",
                &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&int(limit as u64)?]).await.map_err(db)?;
            Ok(rows.into_iter().map(|r|{
            let row:RunComment=decode(r.get(2))?;
            let mut link=format!("/x/{}",row.execution_id);
            if let Some(step)=&row.content.step_run_id{link.push_str(&format!("?step={step}"));}
            Ok(runbook_engine::NotificationIntent{event_id:r.get(0),kind:"comment.mentioned".into(),execution_id:row.execution_id,sequence:0,at_ms:row.edited_at_ms.unwrap_or(row.created_at_ms),step_run_ids:row.content.step_run_id.into_iter().collect(),recipients:vec![RecipientRef::User(r.get::<_,&str>(1).parse().map_err(|_|E::NotFound)?)],reason:row.agent.then(||format!("agent:{}",row.author)),link,ready_steps:vec![],params:None,function_context:None,detail:None})
            }).collect())
        }).await
    }
    pub async fn ack_mention(&self, event: &str) -> Result<(), E> {
        self.transaction(READ_COMMITTED,async |c|{
        c.execute("UPDATE runbook.comment_mention m SET delivered=true FROM runbook.run_comment r JOIN runbook.execution_owner o USING(execution_id) WHERE m.comment_id=r.id AND m.event_id=$1 AND o.org_id=$2 AND o.project_id=$3",&[&event,&self.scope.org_id.as_str(),&self.scope.project_id.as_str()]).await.map_err(db)?;
        Ok(())
    }).await
    }
}
