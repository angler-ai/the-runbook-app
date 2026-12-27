//! Native-only function catalog. Every head writer shares Git's catalog lock.
use crate::{
    PostgresAuthoringCatalog, PostgresExecutionStore,
    execution::{READ_COMMITTED, SNAPSHOT_READ},
    publish::lock_project_catalog,
    rows::{connection, db, decode, encode},
};
use runbook_core::{
    StoreError, catalog::TenantScope, function_store::*, start::REPLAY_RETENTION_MS,
};
use runbook_model::function::FunctionVersionPin;
use tokio_postgres::Client;

pub(crate) async fn now(c: &Client) -> Result<i64, StoreError> {
    Ok(c.query_one(
        "SELECT floor(extract(epoch FROM clock_timestamp()) * 1000)::bigint",
        &[],
    )
    .await
    .map_err(db)?
    .get(0))
}

pub(crate) async fn policy(c: &Client, scope: &TenantScope) -> Result<FunctionPolicy, StoreError> {
    Ok(c.query_opt(
        "SELECT body FROM runbook.function_policy WHERE org_id=$1 AND project_id=$2",
        &[&scope.org_id.as_str(), &scope.project_id.as_str()],
    )
    .await
    .map_err(db)?
    .map(|row| decode(row.get(0)))
    .transpose()?
    .unwrap_or_default())
}

pub(crate) async fn write_policy(
    c: &Client,
    scope: &TenantScope,
    policy: &FunctionPolicy,
) -> Result<(), StoreError> {
    c.execute(
        "INSERT INTO runbook.function_policy (org_id,project_id,body) VALUES ($1,$2,$3)
        ON CONFLICT (org_id,project_id) DO UPDATE SET body=EXCLUDED.body",
        &[
            &scope.org_id.as_str(),
            &scope.project_id.as_str(),
            &encode(policy)?,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

const HEAD_QUERY: &str = "SELECT v.body FROM runbook.function_head h
    JOIN runbook.function_version v USING (org_id,project_id,function_id,ordinal)
    WHERE h.org_id=$1 AND h.project_id=$2";

pub(crate) async fn head(
    c: &Client,
    scope: &TenantScope,
    name: &str,
) -> Result<Option<FunctionVersion>, StoreError> {
    c.query_opt(
        &format!("{HEAD_QUERY} AND h.name=$3"),
        &[&scope.org_id.as_str(), &scope.project_id.as_str(), &name],
    )
    .await
    .map_err(db)?
    .map(|row| decode(row.get(0)))
    .transpose()
}

pub(crate) async fn insert_blob(
    c: &Client,
    scope: &TenantScope,
    digest: &str,
    source: &str,
    now_ms: i64,
) -> Result<(), StoreError> {
    c.execute(
        "INSERT INTO runbook.function_blob (org_id,project_id,digest,source,created_at_ms)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING",
        &[
            &scope.org_id.as_str(),
            &scope.project_id.as_str(),
            &digest,
            &source.as_bytes(),
            &now_ms,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn install(
    c: &Client,
    scope: &TenantScope,
    upload: &FunctionUpload,
    now_ms: i64,
) -> Result<FunctionVersion, StoreError> {
    let old = head(c, scope, &upload.entry.name).await?;
    let version = prepare_function_version(upload, old.as_ref(), now_ms)?;
    if old.as_ref() == Some(&version) {
        return Ok(version);
    }
    let pin = &version.entry.version;
    if old.is_none() {
        let count: i64 = c
            .query_one(
                "SELECT count(*) FROM runbook.function_head WHERE org_id=$1 AND project_id=$2",
                &[&scope.org_id.as_str(), &scope.project_id.as_str()],
            )
            .await
            .map_err(db)?
            .get(0);
        if count >= MAX_FUNCTIONS as i64 {
            return Err(StoreError::InvalidBatch("function.name_quota"));
        }
    }
    let size: i64 = c.query_one("SELECT COALESCE(sum(octet_length(source)),0) FROM runbook.function_blob WHERE org_id=$1 AND project_id=$2 AND digest<>$3",
        &[&scope.org_id.as_str(),&scope.project_id.as_str(),&pin.digest]).await.map_err(db)?.get(0);
    if size as u64 + version.size > MAX_LIBRARY_BYTES {
        return Err(StoreError::InvalidBatch("function.source_quota"));
    }
    insert_blob(c, scope, &pin.digest, &upload.source, now_ms).await?;
    write_version(c, scope, &version).await?;
    Ok(version)
}

pub(crate) async fn write_version(
    c: &Client,
    scope: &TenantScope,
    version: &FunctionVersion,
) -> Result<(), StoreError> {
    let pin = &version.entry.version;
    let ordinal = i64::from(pin.version);
    c.execute("INSERT INTO runbook.function_head (org_id,project_id,name,function_id,ordinal)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (org_id,project_id,name) DO UPDATE SET ordinal=EXCLUDED.ordinal",
        &[&scope.org_id.as_str(),&scope.project_id.as_str(),&version.entry.name,&pin.function_id,&ordinal]).await.map_err(db)?;
    c.execute("INSERT INTO runbook.function_version (org_id,project_id,function_id,ordinal,digest,created_at_ms,body)
        VALUES ($1,$2,$3,$4,$5,$6,$7)",
        &[&scope.org_id.as_str(),&scope.project_id.as_str(),&pin.function_id,&ordinal,&pin.digest,&version.created_at_ms,&encode(version)?]).await.map_err(db)?;
    Ok(())
}

async fn upload_replay(
    c: &Client,
    scope: &TenantScope,
    replay: &FunctionReplay,
    now_ms: i64,
) -> Result<Option<FunctionVersion>, StoreError> {
    let row = c
        .query_opt(
            "SELECT r.fingerprint,v.body FROM runbook.function_replay r
        JOIN runbook.function_version v USING (org_id,project_id,function_id,ordinal)
        WHERE r.org_id=$1 AND r.project_id=$2 AND replay_key=$3 AND expires_at_ms>$4",
            &[
                &scope.org_id.as_str(),
                &scope.project_id.as_str(),
                &replay.key,
                &now_ms,
            ],
        )
        .await
        .map_err(db)?;
    let Some(row) = row else { return Ok(None) };
    if row.get::<_, &[u8]>(0) != replay.fingerprint {
        return Err(StoreError::InvalidBatch("function.replay_conflict"));
    }
    decode(row.get(1)).map(Some)
}

impl FunctionStore for PostgresExecutionStore {
    async fn function_policy(&self) -> Result<FunctionPolicy, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        policy(conn.client(), &self.scope).await
    }

    async fn set_function_policy(
        &self,
        expected_revision: u64,
        mut next: FunctionPolicy,
    ) -> Result<FunctionPolicy, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            let old = policy(c, &self.scope).await?;
            next.revision = next_policy_revision(&old, expected_revision)?;
            next.changed_at_ms = Some(now(c).await?);
            write_policy(c, &self.scope, &next).await?;
            Ok(next)
        })
        .await
    }

    async fn reconcile_imported_receipts(
        &self,
        expected_revision: u64,
        actor: runbook_model::UserId,
        reason: &str,
    ) -> Result<FunctionPolicy, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock_project_catalog(c, scope).await?;
            let mut next = policy(c, scope).await?;
            let revision = next_policy_revision(&next, expected_revision)?;
            if !next.writes_blocked {
                return Ok(next);
            }
            let now_ms = now(c).await?;
            next.revision = revision;
            next.writes_blocked = false;
            next.changed_at_ms = Some(now_ms);
            next.changed_by = Some(actor.clone());
            c.execute(
                "INSERT INTO runbook.receipt_import_reconciliation
                 (org_id, project_id, policy_revision, actor_id, reason, occurred_at_ms)
                 VALUES ($1,$2,$3,$4,$5,$6)",
                &[
                    &scope.org_id.as_str(),
                    &scope.project_id.as_str(),
                    &(revision as i64),
                    &actor.as_str(),
                    &reason,
                    &now_ms,
                ],
            )
            .await
            .map_err(db)?;
            write_policy(c, scope, &next).await?;
            Ok(next)
        })
        .await
    }

    async fn function_upload_replay(
        &self,
        replay: &FunctionReplay,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        validate_replay(replay)?;
        let conn = self.pool.get().await.map_err(connection)?;
        let c = conn.client();
        upload_replay(c, &self.scope, replay, now(c).await?).await
    }

    async fn put_function(
        &self,
        upload: FunctionUpload,
        replay: &FunctionReplay,
    ) -> Result<FunctionVersion, StoreError> {
        validate_replay(replay)?;
        self.transaction(READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            let scope = &self.scope;
            let now_ms = now(c).await?;
            if let Some(version) = upload_replay(c, scope, replay, now_ms).await? {
                return Ok(version);
            }
            let version = install(c, scope, &upload, now_ms).await?;
            let pin = &version.entry.version;
            c.execute("INSERT INTO runbook.function_replay (org_id,project_id,replay_key,fingerprint,function_id,ordinal,expires_at_ms)
                VALUES ($1,$2,$3,$4,$5,$6,$7) ON CONFLICT (org_id,project_id,replay_key) DO UPDATE SET
                fingerprint=EXCLUDED.fingerprint,function_id=EXCLUDED.function_id,ordinal=EXCLUDED.ordinal,expires_at_ms=EXCLUDED.expires_at_ms",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&replay.key,&replay.fingerprint.as_slice(),&pin.function_id,&i64::from(pin.version),&(now_ms+REPLAY_RETENTION_MS)]).await.map_err(db)?;
            Ok(version)
        }).await
    }

    async fn function_heads(&self) -> Result<Vec<FunctionVersion>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client()
            .query(
                &format!("{HEAD_QUERY} ORDER BY h.name"),
                &[&self.scope.org_id.as_str(), &self.scope.project_id.as_str()],
            )
            .await
            .map_err(db)?
            .iter()
            .map(|r| decode(r.get(0)))
            .collect()
    }
    async fn function_versions(
        &self,
        name: &str,
        before: Option<u32>,
        limit: u32,
    ) -> Result<Vec<FunctionVersion>, StoreError> {
        let scope = &self.scope;
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client().query("SELECT v.body FROM runbook.function_version v
            JOIN runbook.function_head h USING (org_id,project_id,function_id)
            WHERE h.org_id=$1 AND h.project_id=$2 AND h.name=$3 AND v.ordinal<$4 ORDER BY v.ordinal DESC LIMIT $5",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&name,&i64::from(before.unwrap_or(u32::MAX)),&i64::from(limit.min(500))])
            .await.map_err(db)?.iter().map(|r|decode(r.get(0))).collect()
    }
    async fn function_version_by_id(
        &self,
        function_id: &str,
        version: u32,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client().query_opt("SELECT body FROM runbook.function_version WHERE org_id=$1 AND project_id=$2 AND function_id=$3 AND ordinal=$4",
            &[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&function_id,&i64::from(version)])
            .await.map_err(db)?.map(|r|decode(r.get(0))).transpose()
    }
    async fn function_source(
        &self,
        pin: &FunctionVersionPin,
    ) -> Result<Option<String>, StoreError> {
        let scope = &self.scope;
        let conn = self.pool.get().await.map_err(connection)?;
        conn.client().query_opt("SELECT b.source FROM runbook.function_version v
            JOIN runbook.function_blob b USING (org_id,project_id,digest)
            WHERE v.org_id=$1 AND v.project_id=$2 AND v.function_id=$3 AND v.ordinal=$4 AND v.digest=$5",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&pin.function_id,&i64::from(pin.version),&pin.digest])
            .await.map_err(db)?.map(|r|verified_source(r.get(0), &pin.digest)).transpose()
    }
    async fn function_usage(&self, function_id: &str) -> Result<Vec<FunctionUsage>, StoreError> {
        usage(self, function_id).await
    }
    async fn expire_function_versions(
        &self,
        before_ms: i64,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            lock_project_catalog(c,scope).await?;
            let now_ms = now(c).await?;
            c.execute("DELETE FROM runbook.function_replay WHERE org_id=$1 AND project_id=$2 AND expires_at_ms<=$3",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&now_ms]).await.map_err(db)?;
            let removed = c.execute("DELETE FROM runbook.function_version v WHERE (org_id,project_id,function_id,ordinal) IN (
                SELECT v.org_id,v.project_id,v.function_id,v.ordinal FROM runbook.function_version v
                JOIN runbook.function_head h USING (org_id,project_id,function_id)
                WHERE v.org_id=$1 AND v.project_id=$2 AND v.created_at_ms<$3 AND v.ordinal<>h.ordinal
                AND NOT EXISTS (SELECT 1 FROM runbook.function_pin p WHERE (p.org_id,p.project_id,p.function_id,p.ordinal)=(v.org_id,v.project_id,v.function_id,v.ordinal))
                AND NOT EXISTS (SELECT 1 FROM runbook.function_invocation i WHERE (i.org_id,i.project_id,i.function_id,i.ordinal)
                    =(v.org_id,v.project_id,v.function_id,v.ordinal))
                AND NOT EXISTS (SELECT 1 FROM runbook.webhook_subscription s WHERE s.org_id=v.org_id AND s.project_id=v.project_id
                    AND s.body::jsonb #>> '{target,version,function_id}'=v.function_id
                    AND s.body::jsonb #>> '{target,version,version}'=v.ordinal::text)
                AND NOT EXISTS (SELECT 1 FROM runbook.function_replay r WHERE (r.org_id,r.project_id,r.function_id,r.ordinal)=(v.org_id,v.project_id,v.function_id,v.ordinal))
                ORDER BY v.created_at_ms,v.function_id,v.ordinal LIMIT $4)",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&before_ms,&i64::from(limit)]).await.map_err(db)?;
            c.execute("DELETE FROM runbook.function_blob WHERE (org_id,project_id,digest) IN (
                SELECT b.org_id,b.project_id,b.digest FROM runbook.function_blob b
                WHERE b.org_id=$1 AND b.project_id=$2 AND b.created_at_ms<$3
                AND NOT EXISTS (SELECT 1 FROM runbook.function_version v WHERE (v.org_id,v.project_id,v.digest)=(b.org_id,b.project_id,b.digest))
                ORDER BY b.created_at_ms,b.digest LIMIT $4)",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&before_ms,&i64::from(limit)]).await.map_err(db)?;
            Ok(removed)
        }).await
    }
}

async fn usage(
    store: &PostgresExecutionStore,
    function_id: &str,
) -> Result<Vec<FunctionUsage>, StoreError> {
    store.transaction(SNAPSHOT_READ, async |c| {
        let scope = &store.scope;
        c.query("SELECT p.runbook_id,p.version_id,p.node_id,p.ordinal,v.digest FROM runbook.function_pin p
            JOIN runbook.function_version v USING (org_id,project_id,function_id,ordinal)
            JOIN runbook.runbook_version r ON (r.org_id,r.project_id,r.runbook_id,r.version_id)=(p.org_id,p.project_id,p.runbook_id,p.version_id)
            WHERE p.org_id=$1 AND p.project_id=$2 AND p.function_id=$3 AND r.number IS NOT NULL
            ORDER BY p.runbook_id,p.version_id,p.node_id", &[&scope.org_id.as_str(),&scope.project_id.as_str(),&function_id])
            .await.map_err(db)?.iter().map(|r|Ok(FunctionUsage {
                runbook_id: r.get::<_, &str>(0).parse().map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?, version_id:r.get::<_, &str>(1).parse().map_err(|_| StoreError::Backend("postgres.invalid_stored_id"))?, node_id:r.get(2),
                pin: FunctionVersionPin {function_id:function_id.into(),version:r.get::<_,i64>(3) as u32,digest:r.get(4)},
            })).collect()
    }).await
}

impl FunctionStore for PostgresAuthoringCatalog {
    async fn function_policy(&self) -> Result<FunctionPolicy, StoreError> {
        self.store.function_policy().await
    }
    async fn set_function_policy(
        &self,
        expected_revision: u64,
        policy: FunctionPolicy,
    ) -> Result<FunctionPolicy, StoreError> {
        self.store
            .set_function_policy(expected_revision, policy)
            .await
    }
    async fn reconcile_imported_receipts(
        &self,
        expected_revision: u64,
        actor: runbook_model::UserId,
        reason: &str,
    ) -> Result<FunctionPolicy, StoreError> {
        self.store
            .reconcile_imported_receipts(expected_revision, actor, reason)
            .await
    }
    async fn function_upload_replay(
        &self,
        replay: &FunctionReplay,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        self.store.function_upload_replay(replay).await
    }

    async fn put_function(
        &self,
        upload: FunctionUpload,
        replay: &FunctionReplay,
    ) -> Result<FunctionVersion, StoreError> {
        self.store.put_function(upload, replay).await
    }
    async fn function_heads(&self) -> Result<Vec<FunctionVersion>, StoreError> {
        self.store.function_heads().await
    }
    async fn function_versions(
        &self,
        name: &str,
        before: Option<u32>,
        limit: u32,
    ) -> Result<Vec<FunctionVersion>, StoreError> {
        self.store.function_versions(name, before, limit).await
    }
    async fn function_source(
        &self,
        pin: &FunctionVersionPin,
    ) -> Result<Option<String>, StoreError> {
        self.store.function_source(pin).await
    }
    async fn function_version_by_id(
        &self,
        function_id: &str,
        version: u32,
    ) -> Result<Option<FunctionVersion>, StoreError> {
        self.store
            .function_version_by_id(function_id, version)
            .await
    }
    async fn function_usage(&self, id: &str) -> Result<Vec<FunctionUsage>, StoreError> {
        self.store.function_usage(id).await
    }
    async fn expire_function_versions(
        &self,
        before_ms: i64,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.store.expire_function_versions(before_ms, limit).await
    }
}

pub(crate) async fn lock_function_runner(
    c: &Client,
    scope: &TenantScope,
) -> Result<(), StoreError> {
    // Heartbeats first update the install, before replacing worker facts.
    c.query_opt(
        "SELECT id FROM runbook.runner_installs WHERE org_id=$1 FOR SHARE",
        &[&scope.org_id.as_str()],
    )
    .await
    .map_err(db)?;
    c.query(
        "SELECT id FROM runbook.runner_groups WHERE org_id=$1 ORDER BY id FOR SHARE",
        &[&scope.org_id.as_str()],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn verify_function_worker(
    c: &Client,
    scope: &TenantScope,
    pin: &runbook_model::function::FunctionExecutionPin,
    worker: &runbook_model::RunnerId,
    claim_heartbeat: Option<i64>,
) -> Result<(), StoreError> {
    lock_project_catalog(c, scope).await?;
    let live = policy(c, scope).await?;
    if !live.enabled
        || live.group_id.as_deref() != Some(&pin.group_id)
        || live.writes_blocked
            && pin
                .connections
                .values()
                .any(|binding| binding.permits_mutation)
    {
        return Err(StoreError::InvalidBatch("function.policy_changed"));
    }
    lock_function_runner(c, scope).await?;
    let now_ms = now(c).await?;
    let mut registry = crate::runners::registry_status(c, &scope.org_id, now_ms)
        .await
        .map_err(|_| StoreError::Backend("runner.unavailable"))?;
    if let Some(at) = claim_heartbeat {
        runbook_core::function_admission::count_claim_heartbeat(&mut registry, worker, at, now_ms);
    }
    runbook_core::function_admission::check_worker(
        &registry,
        &scope.project_id,
        worker,
        pin,
        now_ms,
    )
    .map_err(|reason| StoreError::InvalidBatch(reason.code()))?;
    let bindings = runbook_core::function_admission::group_bindings(
        &registry,
        &scope.project_id,
        &pin.group_id,
        now_ms,
    );
    if !runbook_core::function_admission::check_bindings(pin, &bindings) {
        return Err(StoreError::InvalidBatch("function.binding_changed"));
    }
    Ok(())
}

pub(crate) async fn check_publication(
    c: &Client,
    scope: &TenantScope,
    prepared: &runbook_core::publish::PreparedPublication,
) -> Result<(), StoreError> {
    let Some(pins) = publication_functions(&prepared.source, &prepared.snapshot)? else {
        return Ok(());
    };
    lock_project_catalog(c, scope).await?;
    let live = policy(c, scope).await?;
    if !live.enabled || Some(live.revision) != prepared.function_policy_revision {
        return Err(StoreError::InvalidBatch("function.policy_changed"));
    }
    let checked_heads = prepared
        .function_review
        .as_ref()
        .into_iter()
        .flat_map(|review| &review.heads);
    for pin in pins.values().chain(checked_heads) {
        if !c.query_one("SELECT EXISTS (
            SELECT 1 FROM runbook.function_head h JOIN runbook.function_version v USING (org_id,project_id,function_id,ordinal)
            WHERE h.org_id=$1 AND h.project_id=$2 AND h.function_id=$3 AND h.ordinal=$4 AND v.digest=$5)",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&pin.function_id,&i64::from(pin.version),&pin.digest])
            .await.map_err(db)?.get::<_, bool>(0) {
            return Err(StoreError::InvalidBatch("function.head_changed"));
        }
    }
    if prepared.function_review.is_some() {
        check_runtime_snapshot(c, scope, &live, &prepared.snapshot).await?;
    }
    Ok(())
}

pub(crate) async fn check_runtime_snapshot(
    c: &Client,
    scope: &TenantScope,
    live: &FunctionPolicy,
    snapshot: &[u8],
) -> Result<(), StoreError> {
    let compiled = runbook_spec::restore(snapshot)
        .map_err(|_| StoreError::InvalidBatch("function.invalid_snapshot"))?;
    lock_function_runner(c, scope).await?;
    let now_ms = now(c).await?;
    let registry = crate::runners::registry_status(c, &scope.org_id, now_ms)
        .await
        .map_err(|_| StoreError::Backend("runner.unavailable"))?;
    let defaults = runbook_core::function_admission::runtime_defaults();
    for (_, task) in compiled.ir().function_feature_tasks() {
        let step = task
            .function
            .as_ref()
            .ok_or(StoreError::InvalidBatch("function.review_stale"))?;
        let pin = step
            .execution
            .as_ref()
            .ok_or(StoreError::InvalidBatch("function.review_stale"))?;
        let profile = step
            .runtime
            .select(defaults)
            .ok_or(StoreError::InvalidBatch("function.review_stale"))?;
        let resolved = runbook_core::function_admission::resolve_environment(
            &registry,
            &scope.project_id,
            live.group_id.as_deref(),
            profile,
            step.environment.as_deref(),
            now_ms,
        )
        .map_err(|reason| StoreError::InvalidBatch(reason.code()))?;
        let bindings = runbook_core::function_admission::group_bindings(
            &registry,
            &scope.project_id,
            &pin.group_id,
            now_ms,
        );
        if resolved.pin != pin.environment
            || !runbook_core::function_admission::check_bindings(pin, &bindings)
            || step.binding_rules.iter().any(|(name, rules)| {
                bindings.get(name).is_none_or(|live| {
                    !runbook_core::function_admission::same_rules(rules, &live.rules)
                })
            })
        {
            return Err(StoreError::InvalidBatch("function.review_stale"));
        }
    }
    Ok(())
}

pub(crate) async fn write_pins(
    c: &Client,
    scope: &TenantScope,
    id: &runbook_model::RunbookId,
    version: &runbook_model::VersionId,
    pins: std::collections::BTreeMap<String, FunctionVersionPin>,
) -> Result<(), StoreError> {
    for (node, pin) in pins {
        c.execute("INSERT INTO runbook.function_pin (org_id,project_id,version_id,runbook_id,node_id,function_id,ordinal)
            SELECT $1,$2,$3,$4,$5,function_id,ordinal FROM runbook.function_version
            WHERE org_id=$1 AND project_id=$2 AND function_id=$6 AND ordinal=$7 AND digest=$8",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&version.as_str(),&id.as_str(),&node,&pin.function_id,&i64::from(pin.version),&pin.digest])
            .await.map_err(db).and_then(|n| if n == 1 { Ok(()) } else { Err(StoreError::InvalidBatch("function.missing_pin")) })?;
    }
    Ok(())
}

pub(crate) async fn export_library(
    c: &Client,
    scope: &TenantScope,
) -> Result<Option<runbook_core::portable::PortableFunctionLibrary>, StoreError> {
    let tenant: [&(dyn tokio_postgres::types::ToSql + Sync); 2] =
        [&scope.org_id.as_str(), &scope.project_id.as_str()];
    let versions = c.query("SELECT body FROM runbook.function_version WHERE org_id=$1 AND project_id=$2 ORDER BY function_id,ordinal",&tenant)
        .await.map_err(db)?.iter().map(|r|decode(r.get(0))).collect::<Result<Vec<_>,_>>()?;
    if versions.is_empty() {
        return Ok(None);
    }
    let mut blobs = std::collections::BTreeMap::new();
    for row in c.query("SELECT digest,source FROM runbook.function_blob b WHERE org_id=$1 AND project_id=$2
        AND EXISTS (SELECT 1 FROM runbook.function_version v WHERE (v.org_id,v.project_id,v.digest)=(b.org_id,b.project_id,b.digest))",&tenant).await.map_err(db)? {
        let digest: String = row.get(0);
        let source = verified_source(row.get(1),&digest)?;
        blobs.insert(digest,source);
    }
    Ok(Some(runbook_core::portable::PortableFunctionLibrary {
        receipts_omitted: false,
        versions,
        blobs,
    }))
}

impl PostgresExecutionStore {
    /// Remove expired draft inputs and then results according to project
    /// retention. Empty rows continue to count toward today's start/compute
    /// quotas until the UTC accounting day closes.
    pub async fn sweep_function_draft_tests(
        &self,
        now_ms: i64,
        results_before_ms: Option<i64>,
        limit: u32,
    ) -> Result<u64, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            let scope = &self.scope;
            let day_start_ms = now_ms.div_euclid(86_400_000) * 86_400_000;
            let changed = c
                .execute(
                    "WITH due AS (
                SELECT id FROM runbook.function_draft_test
                WHERE org_id=$1 AND project_id=$2 AND (
                    (expires_at_ms<=$3 AND payload IS NOT NULL)
                    OR (requested_at_ms<$4 AND result IS NOT NULL))
                ORDER BY expires_at_ms,id LIMIT $5 FOR UPDATE SKIP LOCKED
            ) UPDATE runbook.function_draft_test t
                SET payload=CASE WHEN expires_at_ms<=$3 THEN NULL ELSE payload END,
                    result=CASE WHEN requested_at_ms<$4 THEN NULL ELSE result END
                FROM due WHERE t.org_id=$1 AND t.project_id=$2 AND t.id=due.id",
                    &[
                        &scope.org_id.as_str(),
                        &scope.project_id.as_str(),
                        &now_ms,
                        &results_before_ms,
                        &i64::from(limit),
                    ],
                )
                .await
                .map_err(db)?;
            let removed = c
                .execute(
                    "WITH due AS (
                SELECT id FROM runbook.function_draft_test
                WHERE org_id=$1 AND project_id=$2 AND payload IS NULL AND result IS NULL
                    AND requested_at_ms<$3 AND expires_at_ms<=$4
                ORDER BY expires_at_ms,id LIMIT $5 FOR UPDATE SKIP LOCKED
            ) DELETE FROM runbook.function_draft_test t USING due
                WHERE t.org_id=$1 AND t.project_id=$2 AND t.id=due.id",
                    &[
                        &scope.org_id.as_str(),
                        &scope.project_id.as_str(),
                        &day_start_ms,
                        &now_ms,
                        &i64::from(limit),
                    ],
                )
                .await
                .map_err(db)?;
            Ok(changed + removed)
        })
        .await
    }
}

pub(crate) async fn archive_library(
    c: &Client,
    scope: &TenantScope,
    pins: &[FunctionVersionPin],
) -> Result<runbook_core::portable::PortableFunctionLibrary, StoreError> {
    let mut library = runbook_core::portable::PortableFunctionLibrary::default();
    let mut versions = std::collections::BTreeMap::new();
    for pin in pins {
        if let std::collections::btree_map::Entry::Vacant(entry) =
            versions.entry((&pin.function_id, pin.version))
        {
            let row = c.query_opt("SELECT v.body,b.source FROM runbook.function_version v
                JOIN runbook.function_blob b USING (org_id,project_id,digest)
                WHERE v.org_id=$1 AND v.project_id=$2 AND function_id=$3 AND ordinal=$4 AND v.digest=$5",
                &[&scope.org_id.as_str(),&scope.project_id.as_str(),&pin.function_id,&i64::from(pin.version),&pin.digest])
                .await.map_err(db)?.ok_or(StoreError::NotFound)?;
            entry.insert(decode(row.get(0))?);
            if !library.blobs.contains_key(&pin.digest) {
                library.blobs.insert(
                    pin.digest.clone(),
                    verified_source(row.get(1), &pin.digest)?,
                );
            }
        }
    }
    library.versions = versions.into_values().collect();
    Ok(library)
}
