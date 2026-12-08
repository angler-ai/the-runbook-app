use super::{lock, secret, write_secret};
use crate::{
    PostgresExecutionStore,
    execution::READ_COMMITTED,
    functions::{now, policy},
    publish::lock_project_catalog,
    rows::{db, decode, encode},
};
use runbook_core::{
    StoreError,
    catalog::TenantScope,
    operation_receipts::{
        MAX_OPERATION_RECEIPTS, ReceiptAction,
        invocation::{
            InvocationOwner, InvocationReceipt, InvocationReceiptId, InvocationReservation,
            InvocationReservationOutcome,
        },
    },
};
use tokio_postgres::Client;

pub(crate) async fn read(
    c: &Client,
    scope: &TenantScope,
    id: &InvocationReceiptId,
) -> Result<Option<InvocationReceipt>, StoreError> {
    c.query_opt(
        "SELECT body FROM runbook.invocation_receipt WHERE org_id=$1 AND project_id=$2 AND subscription_id=$3 AND key_hmac=$4",
        &[&scope.org_id.as_str(), &scope.project_id.as_str(), &id.subscription_id.as_str(), &id.key_hmac.as_slice()],
    ).await.map_err(db)?.map(|row| decode(row.get(0))).transpose()
}

pub(crate) async fn write(
    c: &Client,
    scope: &TenantScope,
    receipt: &InvocationReceipt,
) -> Result<(), StoreError> {
    c.execute(
        "INSERT INTO runbook.invocation_receipt (org_id,project_id,subscription_id,key_hmac,body,expires_at_ms)
         VALUES ($1,$2,$3,$4,$5,$6) ON CONFLICT (org_id,project_id,subscription_id,key_hmac)
         DO UPDATE SET body=EXCLUDED.body,expires_at_ms=EXCLUDED.expires_at_ms",
        &[
            &scope.org_id.as_str(),
            &scope.project_id.as_str(),
            &receipt.id.subscription_id.as_str(),
            &receipt.id.key_hmac.as_slice(),
            &encode(receipt)?,
            &receipt.expires_at_ms,
        ],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(crate) async fn live_key(
    c: &Client,
    scope: &TenantScope,
    owner: &InvocationOwner,
    at_ms: i64,
) -> Result<Option<(String, String)>, StoreError> {
    c.query_opt(
        "SELECT i.subscription_id, d.event_id FROM runbook.function_invocation i
          JOIN runbook.webhook_delivery d USING(delivery_id)
          JOIN runbook.webhook_subscription s ON s.subscription_id=i.subscription_id
          WHERE i.org_id=$1 AND i.project_id=$2 AND i.invocation_id=$3 AND i.claim_id=$4 AND i.runner_id=$5
            AND i.claim_generation=$6 AND i.lease_until_ms>$7 AND d.state='pending'
            AND s.body::jsonb->>'enabled'='true'
            AND s.body::jsonb #>> '{target,authorization_generation}'=i.authorization_generation::text",
        &[&scope.org_id.as_str(),&scope.project_id.as_str(),&owner.invocation_id,&owner.claim_id.as_str(),
          &owner.runner_id,&crate::rows::int(owner.generation)?,&at_ms],
    ).await.map_err(db).map(|row| row.map(|row| (row.get(0), row.get(1))))
}

const STALE: StoreError = StoreError::InvalidBatch("receipt.stale_claim");

impl PostgresExecutionStore {
    pub async fn reserve_invocation_receipt(
        &self,
        request: &InvocationReservation,
    ) -> Result<InvocationReservationOutcome, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
        lock(c, &self.scope).await?;
        let at_ms = now(c).await?;
        if live_key(c, &self.scope, &request.owner, at_ms).await?.as_ref() !=
            Some(&(request.subscription_id.to_string(), request.event_id.clone())) { return Err(STALE); }
        let previous = secret(c, &self.scope).await?;
        let key = previous.unwrap_or(request.initial_secret);
        let id = request.id(&key)?;
        let (receipt,outcome) = if let Some(mut receipt) = read(c, &self.scope, &id).await? {
            let active = if let Some(owner) = &receipt.owner {
                live_key(c,&self.scope,owner,at_ms).await?.is_some()
            } else { false };
            let outcome = receipt.reserve_invocation(request,active,at_ms)?;
            (receipt,outcome)
        } else {
            let count: i64 = c.query_one(
                "SELECT (SELECT count(*) FROM runbook.operation_receipt WHERE org_id=$1 AND project_id=$2)
                      + (SELECT count(*) FROM runbook.invocation_receipt WHERE org_id=$1 AND project_id=$2)",
                &[&self.scope.org_id.as_str(), &self.scope.project_id.as_str()],
            ).await.map_err(db)?.get(0);
            if count as u64 >= MAX_OPERATION_RECEIPTS { return Err(StoreError::InvalidBatch("receipt.quota")); }
            if previous.is_none() { write_secret(c,&self.scope,&key).await?; }
            let receipt = InvocationReceipt::new_invocation(id,request,at_ms);
            let outcome = InvocationReservationOutcome::Execute(receipt.clone());
            (receipt,outcome)
        };
        write(c,&self.scope,&receipt).await?;
        Ok(outcome)
        }).await
    }

    pub async fn advance_invocation_receipt(
        &self,
        id: &InvocationReceiptId,
        owner: &InvocationOwner,
        revision: u64,
        action: ReceiptAction,
    ) -> Result<InvocationReceipt, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            lock_project_catalog(c, &self.scope).await?;
            if policy(c, &self.scope).await?.writes_blocked {
                return Err(StoreError::InvalidBatch("receipt.reconciliation_required"));
            }
            lock(c, &self.scope).await?;
            let at_ms = now(c).await?;
            if live_key(c, &self.scope, owner, at_ms).await?.is_none() {
                return Err(STALE);
            }
            if matches!(action, ReceiptAction::Send { .. })
                && policy(c, &self.scope).await?.writes_blocked
            {
                return Err(StoreError::InvalidBatch("receipt.reconciliation_required"));
            }
            let mut receipt = read(c, &self.scope, id)
                .await?
                .ok_or(StoreError::NotFound)?;
            receipt.advance(owner, revision, action, at_ms)?;
            write(c, &self.scope, &receipt).await?;
            Ok(receipt)
        })
        .await
    }

    pub async fn complete_invocation_receipt(
        &self,
        id: &InvocationReceiptId,
        owner: &InvocationOwner,
        revision: u64,
        outputs: runbook_model::Data,
    ) -> Result<InvocationReceipt, StoreError> {
        self.transaction(READ_COMMITTED, async |c| {
            lock(c, &self.scope).await?;
            let now_ms = now(c).await?;
            if live_key(c, &self.scope, owner, now_ms).await?.is_none() {
                return Err(STALE);
            }
            let mut receipt = read(c, &self.scope, id)
                .await?
                .ok_or(StoreError::NotFound)?;
            receipt.complete_invocation(owner, revision, outputs, now_ms)?;
            write(c, &self.scope, &receipt).await?;
            Ok(receipt)
        })
        .await
    }
}
