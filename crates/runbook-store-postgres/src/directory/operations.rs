use super::*;
use runbook_core::directory_operations::*;

fn db<T>(_: T) -> DirectoryError {
    DirectoryError::Backend("postgres.directory_operation")
}
impl DirectoryOperations for PostgresDirectory {
    async fn agent_creators(
        &self,
        org: &OrganizationId,
        targets: &[String],
    ) -> Result<BTreeMap<String, UserId>, DirectoryError> {
        let conn = self.pool.get().await.map_err(db)?;
        let rows = conn
            .client()
            .query(
                "SELECT target_id,actor_id FROM runbook.org_audit
             WHERE org_id=$1 AND target_id=ANY($2) AND actor_kind='agent'
               AND action IN ('project.created','team.created') AND actor_id IS NOT NULL",
                &[&org.as_str(), &targets],
            )
            .await
            .map_err(db)?;
        rows.into_iter()
            .map(|row| Ok((row.get(0), parse(row.get(1))?)))
            .collect()
    }
    async fn audit_page(
        &self,
        org: &OrganizationId,
        q: &runbook_model::AuditQuery,
    ) -> Result<(runbook_model::AuditPage, i64), DirectoryError> {
        let mut conn = self.pool.get().await.map_err(db)?;
        conn.begin(crate::execution::SNAPSHOT_READ)
            .await
            .map_err(db)?;
        let result = audit::page(conn.client(), org, q).await;
        finish(&mut conn, result).await
    }
    async fn audit_import(
        &self,
        install: Option<&runbook_model::RunnerInstallId>,
        batch: Option<serde_json::Value>,
    ) -> Result<String, DirectoryError> {
        let mut conn = self.pool.get().await.map_err(db)?;
        conn.begin(crate::execution::READ_COMMITTED)
            .await
            .map_err(db)?;
        let result = audit::import(conn.client(), install, batch).await;
        finish(&mut conn, result).await
    }
    async fn session_cutoff(
        &self,
        org: &OrganizationId,
        user: &UserId,
    ) -> Result<Option<i64>, DirectoryError> {
        let conn = self.pool.get().await.map_err(db)?;
        Ok(conn
            .client()
            .query_opt(
                "SELECT cutoff_ms FROM runbook.session_cutoff WHERE org_id=$1 AND user_id=$2",
                &[&org.as_str(), &user.as_str()],
            )
            .await
            .map_err(db)?
            .map(|r| r.get(0)))
    }
    async fn owned_items(
        &self,
        org: &OrganizationId,
        user: &UserId,
    ) -> Result<Vec<runbook_model::OffboardingItem>, DirectoryError> {
        let conn = self.pool.get().await.map_err(db)?;
        let rows = conn
            .client()
            .query(include_str!("owned.sql"), &[&org.as_str(), &user.as_str()])
            .await
            .map_err(db)?;
        let mut items = rows
            .into_iter()
            .map(|r| runbook_model::OffboardingItem {
                kind: r.get(0),
                id: r.get(1),
                project: r.get(2),
                label: r.get(3),
                references: r.get(4),
                revision: r.get(5),
                expires_at_ms: r.get(6),
            })
            .collect();
        drafts::add(conn.client(), org, user, &mut items).await?;
        Ok(items)
    }
    async fn lookup_replay(
        &self,
        org: &OrganizationId,
        expected_revision: u64,
        replay: &RequestReplay,
    ) -> Result<ReplayResult, DirectoryError> {
        let mut c = self.pool.get().await.map_err(db)?;
        c.begin(READ_COMMITTED).await.map_err(db)?;
        let result =
            async {
                let row = c.client().query_opt(
                "SELECT revision FROM runbook.directory_revision WHERE org_id=$1 FOR UPDATE",
                &[&org.as_str()],
            ).await.map_err(db)?.ok_or(DirectoryError::NotFound)?;
                if uint(row.get(0))? != expected_revision {
                    return Ok(ReplayResult::Conflict);
                }
                let now = time(c.client()).await?;
                lookup(c.client(), org.as_str(), replay, now).await
            }
            .await;
        // Read-only probe: release the revision lock on every outcome.
        c.rollback().await;
        result
    }

    async fn current_time_ms(&self) -> Result<i64, DirectoryError> {
        let c = self.pool.get().await.map_err(db)?;
        time(c.client()).await
    }
    async fn project_variables(
        &self,
        org: &OrganizationId,
        project: &ProjectId,
    ) -> Result<VariablesRecord, DirectoryError> {
        let c = self.pool.get().await.map_err(db)?;
        if !project_in_org(c.client(), org.as_str(), project).await? {
            return Err(DirectoryError::NotFound);
        }
        let row=c.client().query_opt("SELECT body,revision FROM runbook.project_variables WHERE org_id=$1 AND project_id=$2",&[&org.as_str(),&project.as_str()]).await.map_err(db)?;
        row.map(|r| {
            Ok(VariablesRecord {
                variables: serde_json::from_str(r.get(0)).map_err(db)?,
                revision: uint(r.get(1))?,
            })
        })
        .transpose()
        .map(|v| v.unwrap_or_default())
    }
    async fn apply_operation(
        &self,
        operation: DirectoryOperation,
    ) -> Result<OperationResult, DirectoryError> {
        let mut c = self.pool.get().await.map_err(db)?;
        c.begin(READ_COMMITTED).await.map_err(db)?;
        let result = apply(c.client(), operation).await;
        match result {
            Ok(
                OperationResult::Conflict
                | OperationResult::KeyReused
                | OperationResult::VariablesConflict,
            ) => {
                c.rollback().await;
                result
            }
            _ => finish(&mut c, result).await,
        }
    }
}
async fn time(c: &Client) -> Result<i64, DirectoryError> {
    Ok(c.query_one(
        "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint",
        &[],
    )
    .await
    .map_err(db)?
    .get(0))
}
async fn apply(c: &Client, op: DirectoryOperation) -> Result<OperationResult, DirectoryError> {
    let org = op.commit.org_id.as_str();
    let old: i64 = c
        .query_opt(
            "SELECT revision FROM runbook.directory_revision WHERE org_id=$1 FOR UPDATE",
            &[&org],
        )
        .await
        .map_err(db)?
        .ok_or(DirectoryError::NotFound)?
        .get(0);
    if uint(old)? != op.commit.expected_revision {
        return Ok(OperationResult::Conflict);
    }
    let now = time(c).await?;
    if let Some(r) = &op.replay {
        match lookup(c, org, r, now).await? {
            ReplayResult::Applied(response) => return Ok(OperationResult::Applied(response)),
            ReplayResult::KeyReused => return Ok(OperationResult::KeyReused),
            ReplayResult::Missing => {}
            ReplayResult::Conflict => return Ok(OperationResult::Conflict),
        }
    }

    if let Some((actor, kind, credential)) = &op.actor {
        c.query_one(
            "SELECT set_config('runbook.directory_actor',$1,true),set_config('runbook.actor_kind',$2,true),set_config('runbook.credential_kind',$3,true)",
            &[&actor.as_ref().map_or("",|id| id.as_str()),kind,credential],
        )
        .await
        .map_err(db)?;
    }
    if op.commit.mutations.is_empty() {
        if op.variables.is_none() {
            return Err(DirectoryError::Invalid("empty operation"));
        }
        let next = old.checked_add(1).ok_or(DirectoryError::RevisionOverflow)?;
        c.execute(
            "UPDATE runbook.directory_revision SET revision=$2 WHERE org_id=$1",
            &[&org, &next],
        )
        .await
        .map_err(db)?;
    } else if super::apply(c, op.commit.clone()).await? == CommitResult::Conflict {
        return Ok(OperationResult::Conflict);
    }
    // Project creation is already recorded by activity_project.
    if let Some((Some(actor), "agent", credential)) = &op.actor {
        for mutation in &op.commit.mutations {
            if let DirectoryMutation::CreateTeam(team) = mutation {
                c.execute("INSERT INTO runbook.org_audit(org_id,actor_kind,actor_id,credential_kind,action,target_kind,target_id) VALUES($1,'agent',$2,$3,'team.created','team',$4)",&[&org,&actor.as_str(),credential,&team.id.as_str()]).await.map_err(db)?;
            }
        }
    }
    if let Some(v) = &op.variables {
        if !project_in_org(c, org, &v.project_id).await? {
            return Err(DirectoryError::NotFound);
        }
        let old = c
            .query_opt(
                "SELECT revision FROM runbook.project_variables WHERE org_id=$1 AND project_id=$2",
                &[&org, &v.project_id.as_str()],
            )
            .await
            .map_err(db)?
            .map_or(0, |r| r.get::<_, i64>(0));
        if uint(old)? != v.expected_revision {
            return Ok(OperationResult::VariablesConflict);
        }
        let next = old.checked_add(1).ok_or(DirectoryError::RevisionOverflow)?;
        let body = serde_json::to_string(&v.variables).map_err(db)?;
        c.execute("INSERT INTO runbook.project_variables(org_id,project_id,body,revision) VALUES($1,$2,$3,$4) ON CONFLICT(project_id) DO UPDATE SET body=EXCLUDED.body,revision=EXCLUDED.revision WHERE runbook.project_variables.org_id=EXCLUDED.org_id",&[&org,&v.project_id.as_str(),&body,&next]).await.map_err(db)?;
    }
    if let Some(r) = &op.replay {
        c.execute(
            "DELETE FROM runbook.directory_request WHERE org_id=$1 AND expires_at<=$2",
            &[&org, &now],
        )
        .await
        .map_err(db)?;
        let payload = serde_json::to_string(&r.payload).map_err(db)?;
        let response = serde_json::to_string(&op.response).map_err(db)?;
        c.execute("INSERT INTO runbook.directory_request(org_id,principal,operation,key,payload,response,expires_at) VALUES($1,$2,$3,$4,$5,$6,$7)",&[&org,&r.principal,&r.operation,&r.key,&payload,&response,&now.saturating_add(86_400_000)]).await.map_err(db)?;
    }
    Ok(OperationResult::Applied(op.response))
}

pub(crate) async fn lookup(
    c: &Client,
    org: &str,
    r: &RequestReplay,
    now: i64,
) -> Result<ReplayResult, DirectoryError> {
    let row = c.query_opt(
        "SELECT payload,response FROM runbook.directory_request WHERE org_id=$1 AND principal=$2 AND operation=$3 AND key=$4 AND expires_at>$5",
        &[&org, &r.principal, &r.operation, &r.key, &now],
    ).await.map_err(db)?;
    if let Some(row) = row {
        let payload: serde_json::Value = serde_json::from_str(row.get(0)).map_err(db)?;
        return Ok(if payload == r.payload {
            ReplayResult::Applied(serde_json::from_str(row.get(1)).map_err(db)?)
        } else {
            ReplayResult::KeyReused
        });
    }
    Ok(ReplayResult::Missing)
}
