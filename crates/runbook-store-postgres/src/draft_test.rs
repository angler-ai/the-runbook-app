//! Private drafts are never catalog versions. Seal and start share the same commit.
use crate::{
    PostgresExecutionStore,
    rows::{connection, db, encode, int},
};
use runbook_core::{StoreError as E, blob::BlobKey, retention::RunStore, start::StartCommit};
use runbook_model::ExecutionId;
use tokio_postgres::Client;

pub(crate) async fn check(c: &Client, id: &ExecutionId) -> Result<bool, E> {
    match c.query_opt("SELECT expires_at_ms <= extract(epoch FROM clock_timestamp())*1000 FROM runbook.draft_test WHERE execution_id=$1",&[&id.as_str()]).await.map_err(db)?{
        None=>Ok(false),
        Some(r) if r.get::<_,bool>(0)=>Err(E::InvalidBatch("test.expired")),
        Some(_)=>Ok(true)
    }
}
impl PostgresExecutionStore {
    pub(crate) async fn test_snapshot(&self, c: &Client, key: &BlobKey) -> Result<Vec<u8>, E> {
        let BlobKey::Shared { hash } = key else {
            return Err(E::NotFound);
        };
        Ok(c.query_opt("SELECT snapshot FROM runbook.draft_test WHERE org_id=$1 AND project_id=$2 AND snapshot_digest=$3 AND snapshot IS NOT NULL LIMIT 1",&[&self.scope.org_id.as_str(),&self.scope.project_id.as_str(),&&hash[..]]).await.map_err(db)?.ok_or(E::NotFound)?.get(0))
    }
    pub(crate) async fn seal(
        &self,
        c: &Client,
        commit: &mut StartCommit,
        now: i64,
    ) -> Result<(), E> {
        let id = &commit.projection.execution_id;
        let record = &mut commit.record;
        let Some(test) = &mut record.draft_test else {
            return Ok(());
        };
        let org = self.scope.org_id.as_str();
        let project = self.scope.project_id.as_str();
        let seal = if test.root == *id {
            let seal = self
                .test_seal
                .as_ref()
                .ok_or(E::InvalidBatch("test.invalid_seal"))?;
            if record.version_id != seal.version_id
                || record.snapshot_digest != seal.snapshot_digest
                || record.semantic_hash != seal.semantic_hash
            {
                return Err(E::InvalidBatch("test.invalid_seal"));
            }
            if c.query_opt("SELECT 1 FROM runbook.runbook WHERE org_id=$1 AND project_id=$2 AND runbook_id=$3 AND draft_revision=$4 AND draft_source=$5 AND NOT archived FOR SHARE",&[&org,&project,&record.runbook_id.as_str(),&int(test.revision)?,&seal.source.as_bytes()]).await.map_err(db)?.is_none(){return Err(E::InvalidBatch("draft.revision_changed"));}
            test.expires_at_ms = now + 604800000;
            record.context.limits.hard_deadline_at_ms = Some(test.expires_at_ms);
            Some(seal)
        } else {
            let parent = record
                .context
                .parent
                .as_ref()
                .ok_or(E::InvalidBatch("test.invalid_seal"))?;
            if c.query_opt("SELECT 1 FROM runbook.draft_test WHERE execution_id=$1 AND root_id=$2 AND expires_at_ms=$3 AND expires_at_ms>$4 AND org_id=$5 AND project_id=$6 FOR SHARE",&[&parent.execution_id.as_str(),&test.root.as_str(),&test.expires_at_ms,&now,&org,&project]).await.map_err(db)?.is_none(){return Err(E::InvalidBatch("test.expired"));}
            None
        };
        let functions = seal
            .map(|s| runbook_core::function_store::publication_functions(&s.source, &s.snapshot))
            .transpose()?
            .flatten();
        c.execute("INSERT INTO runbook.draft_test(execution_id,org_id,project_id,root_id,expires_at_ms,version_id,snapshot_digest,snapshot,source,pins,function_pins) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)",&[&id.as_str(),&org,&project,&test.root.as_str(),&test.expires_at_ms,&record.version_id.as_str(),&&record.snapshot_digest[..],&seal.map(|s|&s.snapshot),&seal.map(|s|&s.source),&seal.map(|s|encode(&s.pins)).transpose()?,&functions.as_ref().map(encode).transpose()?]).await.map_err(db)?;
        Ok(())
    }
    pub async fn expire_tests(&self, limit: usize) -> Result<usize, E> {
        // A short reservation survives a failed settlement or a worker crash.
        let rows = self
            .pool
            .get()
            .await
            .map_err(connection)?
            .client()
            .query(
                "WITH due AS (SELECT execution_id FROM runbook.draft_test
             WHERE org_id=$1 AND project_id=$2 AND expires_at_ms<=extract(epoch FROM now())*1000
             AND (retry_at IS NULL OR retry_at<=now())
             ORDER BY expires_at_ms,execution_id LIMIT $3 FOR UPDATE SKIP LOCKED)
             UPDATE runbook.draft_test t SET retry_at=now()+interval '1 minute'
             FROM due WHERE t.execution_id=due.execution_id RETURNING t.execution_id",
                &[
                    &self.scope.org_id.as_str(),
                    &self.scope.project_id.as_str(),
                    &int(limit as u64)?,
                ],
            )
            .await
            .map_err(db)?;
        let mut failure = None;
        for row in &rows {
            let result = match row.get::<_, &str>(0).parse() {
                Ok(id) => self.delete_execution(&id, "test.expired").await.map(|_| ()),
                Err(_) => Err(E::NotFound),
            };
            if let Err(error) = result {
                failure = Some(error);
            }
        }
        failure.map_or(Ok(rows.len()), Err)
    }
}
