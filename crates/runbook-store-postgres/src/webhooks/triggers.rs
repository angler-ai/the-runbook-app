//! Webhook trigger policy and signing secrets (migration 0068).
use super::*;
use runbook_core::{
    trigger_security::{
        NewSigningSecret, ROTATION_OVERLAP_MS, TriggerPolicy, TriggerSigning,
        URL_TOKEN_NOTE_INTERVAL_MS,
    },
    webhooks::{PreviousSecret, SealedSecret},
};
use runbook_model::RunbookId;

pub(super) async fn policy(c: &Client, scope: &TenantScope) -> Result<TriggerPolicy, StoreError> {
    let (org, project) = tenant(scope);
    let Some(row) = c
        .query_opt(
            "SELECT url_tokens, changed_by, changed_at_ms, url_token_used_at_ms \
             FROM runbook.project_trigger_policy WHERE org_id = $1 AND project_id = $2",
            &[&org, &project],
        )
        .await
        .map_err(db)?
    else {
        return Ok(TriggerPolicy::default());
    };
    Ok(TriggerPolicy {
        url_tokens: row.get(0),
        changed_by: row.get(1),
        changed_at_ms: row.get(2),
        url_token_used_at_ms: row.get(3),
    })
}

pub(super) async fn set_policy(
    c: &Client,
    scope: &TenantScope,
    url_tokens: bool,
    actor: &str,
    at_ms: i64,
) -> Result<TriggerPolicy, StoreError> {
    let (org, project) = tenant(scope);
    c.execute(
        "INSERT INTO runbook.project_trigger_policy \
             (org_id, project_id, url_tokens, changed_by, changed_at_ms) \
         VALUES ($1, $2, $3, $4, $5) ON CONFLICT (org_id, project_id) DO UPDATE \
         SET url_tokens = excluded.url_tokens, changed_by = excluded.changed_by, \
             changed_at_ms = excluded.changed_at_ms",
        &[&org, &project, &url_tokens, &actor, &at_ms],
    )
    .await
    .map_err(db)?;
    policy(c, scope).await
}

/// Only a project whose policy allows URL tokens accepts one, so a row
/// exists; the update is a no-op inside the interval.
pub(super) async fn note_url_token_use(
    c: &Client,
    scope: &TenantScope,
    at_ms: i64,
) -> Result<(), StoreError> {
    let (org, project) = tenant(scope);
    c.execute(
        "UPDATE runbook.project_trigger_policy SET url_token_used_at_ms = $3::bigint \
         WHERE org_id = $1 AND project_id = $2 \
           AND (url_token_used_at_ms IS NULL OR url_token_used_at_ms <= $3::bigint - $4::bigint)",
        &[&org, &project, &at_ms, &URL_TOKEN_NOTE_INTERVAL_MS],
    )
    .await
    .map_err(db)?;
    Ok(())
}

pub(super) async fn signing(
    c: &Client,
    scope: &TenantScope,
    runbook: &RunbookId,
) -> Result<Vec<TriggerSigning>, StoreError> {
    let (org, project) = tenant(scope);
    c.query(
        "SELECT trigger_id, secret, previous_secret, previous_expires_at_ms, rotated_at_ms, \
                rotated_by \
         FROM runbook.webhook_trigger_signing \
         WHERE org_id = $1 AND project_id = $2 AND runbook_id = $3 ORDER BY trigger_id",
        &[&org, &project, &runbook.as_str()],
    )
    .await
    .map_err(db)?
    .into_iter()
    .map(|row| {
        let previous_secret: Option<String> = row.get(2);
        let previous_expires_at_ms: Option<i64> = row.get(3);
        Ok(TriggerSigning {
            runbook_id: runbook.clone(),
            trigger_id: row.get(0),
            secret: SealedSecret(row.get(1)),
            previous: previous_secret
                .zip(previous_expires_at_ms)
                .map(|(sealed, expires_at_ms)| PreviousSecret {
                    sealed: SealedSecret(sealed),
                    expires_at_ms,
                }),
            rotated_at_ms: row.get(4),
            rotated_by: row.get(5),
        })
    })
    .collect()
}

/// One statement: the row lock taken by the upsert makes a concurrent
/// rotation wait, and the `SET` reads the secret stored at that moment, so
/// the replaced secret is always the one this write displaces.
pub(super) async fn rotate_signing(
    c: &Client,
    scope: &TenantScope,
    issue: NewSigningSecret,
) -> Result<TriggerSigning, StoreError> {
    let (org, project) = tenant(scope);
    let row = c
        .query_one(
            "INSERT INTO runbook.webhook_trigger_signing AS s \
                 (org_id, project_id, runbook_id, trigger_id, secret, previous_secret, \
                  previous_expires_at_ms, rotated_at_ms, rotated_by) \
             VALUES ($1, $2, $3, $4, $5, NULL, NULL, $6, $7) \
             ON CONFLICT (org_id, project_id, runbook_id, trigger_id) DO UPDATE \
             SET previous_secret = s.secret, \
                 previous_expires_at_ms = excluded.rotated_at_ms + $8::bigint, \
                 secret = excluded.secret, rotated_at_ms = excluded.rotated_at_ms, \
                 rotated_by = excluded.rotated_by \
             RETURNING previous_secret, previous_expires_at_ms",
            &[
                &org,
                &project,
                &issue.runbook_id.as_str(),
                &issue.trigger_id,
                &issue.secret.0,
                &issue.at_ms,
                &issue.by,
                &ROTATION_OVERLAP_MS,
            ],
        )
        .await
        .map_err(db)?;
    let previous_secret: Option<String> = row.get(0);
    let previous_expires_at_ms: Option<i64> = row.get(1);
    Ok(TriggerSigning {
        previous: previous_secret
            .zip(previous_expires_at_ms)
            .map(|(sealed, expires_at_ms)| PreviousSecret {
                sealed: SealedSecret(sealed),
                expires_at_ms,
            }),
        runbook_id: issue.runbook_id,
        trigger_id: issue.trigger_id,
        secret: issue.secret,
        rotated_at_ms: issue.at_ms,
        rotated_by: issue.by,
    })
}

pub(super) async fn delete_signing(
    c: &Client,
    scope: &TenantScope,
    runbook: &RunbookId,
    trigger: &str,
) -> Result<bool, StoreError> {
    let (org, project) = tenant(scope);
    Ok(c.execute(
        "DELETE FROM runbook.webhook_trigger_signing \
             WHERE org_id = $1 AND project_id = $2 AND runbook_id = $3 AND trigger_id = $4",
        &[&org, &project, &runbook.as_str(), &trigger],
    )
    .await
    .map_err(db)?
        == 1)
}
