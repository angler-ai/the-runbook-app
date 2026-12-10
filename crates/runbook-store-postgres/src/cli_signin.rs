//! The locally issued owner grant. Transaction locks and time are database-local.
use crate::{Error, PostgresStore};
use runbook_core::credentials::SecretHash;
use runbook_model::{OrganizationId, UserId};
use serde::Serialize;
use tokio_postgres::Row;

#[derive(Serialize)]
pub struct CliSigninOwner {
    pub grant_id: String,
    pub org_id: OrganizationId,
    pub user_id: UserId,
    pub email: String,
}

fn owner(row: Row) -> Result<CliSigninOwner, Error> {
    let parse_error = |_| Error("signin_link.invalid_owner");
    Ok(CliSigninOwner {
        grant_id: row.get(0),
        org_id: row.get::<_, &str>(1).parse().map_err(parse_error)?,
        user_id: row
            .get::<_, &str>(2)
            .parse()
            .map_err(|_| Error("signin_link.invalid_owner"))?,
        email: row.get(3),
    })
}

impl PostgresStore {
    pub async fn issue_cli_signin(
        mut self,
        grant: &str,
        hash: &SecretHash,
        email: &str,
    ) -> Result<bool, Error> {
        let tx = self.client.transaction().await?;
        // Serialize all issue/redeem operations against the permanent marker.
        tx.query_opt(
            "SELECT singleton FROM runbook.instance_bootstrap FOR UPDATE",
            &[],
        )
        .await?;
        let issued = tx.execute(
            "WITH chosen AS (
                SELECT b.org_id, b.user_id, v.email, clock_timestamp() AS now
                FROM runbook.instance_bootstrap b JOIN runbook.org_user o USING (org_id, user_id)
                JOIN runbook.verified_email v USING (user_id)
                WHERE o.active AND o.org_role = 'owner' AND v.email = $3 FOR UPDATE OF o, v
             ), issued AS (
                INSERT INTO runbook.cli_signin_grant (grant_id, token_hash, org_id, user_id, email, issued_at, expires_at)
                SELECT $1, $2, org_id, user_id, email, now, now + interval '15 minutes' FROM chosen
                ON CONFLICT (singleton) DO UPDATE SET grant_id = EXCLUDED.grant_id, token_hash = EXCLUDED.token_hash,
                org_id = EXCLUDED.org_id, user_id = EXCLUDED.user_id, email = EXCLUDED.email,
                issued_at = EXCLUDED.issued_at, expires_at = EXCLUDED.expires_at, consumed_at = NULL
                RETURNING grant_id, org_id, user_id, issued_at
             )
             INSERT INTO runbook.cli_signin_audit (grant_id, org_id, user_id, action, source, occurred_at)
             SELECT grant_id, org_id, user_id, 'issued', 'local_cli', issued_at FROM issued",
            &[&grant, &hash.as_bytes().as_slice(), &email],
        ).await? == 1;
        tx.commit().await?;
        Ok(issued)
    }

    pub async fn redeem_cli_signin(
        mut self,
        hash: &SecretHash,
    ) -> Result<Option<CliSigninOwner>, Error> {
        let tx = self.client.transaction().await?;
        tx.query_opt(
            "SELECT singleton FROM runbook.instance_bootstrap FOR UPDATE",
            &[],
        )
        .await?;
        let row = tx.query_opt(
            "WITH valid AS (
                SELECT g.grant_id FROM runbook.cli_signin_grant g
                JOIN runbook.instance_bootstrap b USING (org_id, user_id)
                JOIN runbook.org_user o USING (org_id, user_id)
                JOIN runbook.verified_email v USING (user_id, email)
                WHERE g.token_hash = $1 AND g.consumed_at IS NULL AND o.active AND o.org_role = 'owner'
                FOR UPDATE OF g, o, v
             ), redeemed AS (
                UPDATE runbook.cli_signin_grant g SET consumed_at = clock_timestamp()
                FROM valid WHERE g.grant_id = valid.grant_id AND g.expires_at > clock_timestamp()
                RETURNING g.grant_id, g.org_id, g.user_id, g.email, g.consumed_at
             ), audited AS (
                INSERT INTO runbook.cli_signin_audit (grant_id, org_id, user_id, action, source, occurred_at)
                SELECT grant_id, org_id, user_id, 'redeemed', 'auth_child', consumed_at FROM redeemed
             )
             SELECT grant_id, org_id, user_id, email FROM redeemed",
            &[&hash.as_bytes().as_slice()],
        ).await?;
        tx.commit().await?;
        row.map(owner).transpose()
    }

    pub async fn consumed_cli_signin(
        &self,
        grant_id: &str,
    ) -> Result<Option<CliSigninOwner>, Error> {
        self.client().query_opt(
            "SELECT g.grant_id, g.org_id, g.user_id, g.email FROM runbook.cli_signin_grant g
             JOIN runbook.instance_bootstrap b USING (org_id, user_id)
             JOIN runbook.org_user o USING (org_id, user_id)
             JOIN runbook.verified_email v USING (user_id, email)
             WHERE g.grant_id = $1 AND g.consumed_at IS NOT NULL AND g.expires_at > clock_timestamp()
             AND o.active AND o.org_role = 'owner'",
            &[&grant_id],
        ).await?.map(owner).transpose()
    }
}
