use crate::Error;
use sha2::{Digest, Sha256};
use tokio_postgres::{Client, GenericClient};

const MIGRATIONS: &[&str] = &[
    include_str!("../migrations/0001_history.sql"),
    include_str!("../migrations/0002_execution_catalog.sql"),
    include_str!("../migrations/0003_directory.sql"),
    include_str!("../migrations/0004_directory_member_org.sql"),
    include_str!("../migrations/0005_work_lease.sql"),
    include_str!("../migrations/0006_org_roles.sql"),
    include_str!("../migrations/0007_blobs_tombstones.sql"),
    include_str!("../migrations/0008_credentials.sql"),
    include_str!("../migrations/0009_catalog_publication.sql"),
    include_str!("../migrations/0010_skills.sql"),
    include_str!("../migrations/0011_instance_bootstrap.sql"),
    include_str!("../migrations/0012_run_search.sql"),
    include_str!("../migrations/0013_directory_api.sql"),
    include_str!("../migrations/0014_start_admission.sql"),
    include_str!("../migrations/0015_draft_source_bytes.sql"),
    include_str!("../migrations/0016_owner_recovery_audit.sql"),
    include_str!("../migrations/0017_claims.sql"),
    include_str!("../migrations/0018_start_replay_retention.sql"),
    include_str!("../migrations/0019_execution_credentials.sql"),
    include_str!("../migrations/0020_actor_replay_step_index.sql"),
    include_str!("../migrations/0021_webhooks.sql"),
    include_str!("../migrations/0022_webhook_follow_ups.sql"),
    include_str!("../migrations/0023_review_indexes.sql"),
    include_str!("../migrations/0024_step_run_tombstone.sql"),
    include_str!("../migrations/0025_inbox_index.sql"),
    include_str!("../migrations/0026_memory.sql"),
    include_str!("../migrations/0027_auth_links_invitations_device.sql"),
    include_str!("../migrations/0028_uploads.sql"),
    include_str!("../migrations/0029_archives_retention.sql"),
    include_str!("../migrations/0030_quotas_usage.sql"),
    include_str!("../migrations/0031_rate_limits.sql"),
    include_str!("../migrations/0032_run_summary_runbook_indexes.sql"),
    include_str!("../migrations/0033_runbook_listing_order.sql"),
    include_str!("../migrations/0034_blob_objects.sql"),
    include_str!("../migrations/0035_notify.sql"),
    include_str!("../migrations/0036_project_slack.sql"),
    include_str!("../migrations/0037_pictures_invitation_name.sql"),
    include_str!("../migrations/0038_project_archived.sql"),
    include_str!("../migrations/0039_signing_keys.sql"),
    include_str!("../migrations/0040_runners.sql"),
    include_str!("../migrations/0041_agent_directory.sql"),
    include_str!("../migrations/0042_runner_ready.sql"),
    include_str!("../migrations/0043_vault_identity.sql"),
    include_str!("../migrations/0044_vault_identity_audit.sql"),
    include_str!("../migrations/0045_org_security.sql"),
    include_str!("../migrations/0046_runner_decisions.sql"),
    include_str!("../migrations/0047_runner_decision_contract.sql"),
    include_str!("../migrations/0048_project_slack_run_started.sql"),
    include_str!("../migrations/0049_runner_kind.sql"),
    include_str!("../migrations/0050_runner_group_all_projects.sql"),
    include_str!("../migrations/0051_git_sync.sql"),
    include_str!("../migrations/0052_runner_group_proposals.sql"),
    include_str!("../migrations/0053_runner_group_proposal_intents.sql"),
    include_str!("../migrations/0054_functions.sql"),
    include_str!("../migrations/0055_function_admission.sql"),
    include_str!("../migrations/0056_git_dependencies.sql"),
    include_str!("../migrations/0057_operation_receipts.sql"),
    include_str!("../migrations/0058_function_reference_indexes.sql"),
    include_str!("../migrations/0059_receipt_import_reconciliation.sql"),
    include_str!("../migrations/0060_invocation_receipts.sql"),
    include_str!("../migrations/0061_function_webhooks.sql"),
    include_str!("../migrations/0062_function_webhook_reviews.sql"),
    include_str!("../migrations/0063_local_enrollment.sql"),
    include_str!("../migrations/0064_cli_signin.sql"),
    include_str!("../migrations/0065_publish_proposals.sql"),
    include_str!("../migrations/0066_function_observations.sql"),
    include_str!("../migrations/0067_function_probe_error.sql"),
    include_str!("../migrations/0068_trigger_security.sql"),
    include_str!("../migrations/0069_analytics.sql"),
    include_str!("../migrations/0070_analytics_membership.sql"),
    include_str!("../migrations/0071_alerts.sql"),
    include_str!("../migrations/0072_report_search.sql"),
    include_str!("../migrations/0073_function_capacity.sql"),
    include_str!("../migrations/0074_cost_reports.sql"),
    include_str!("../migrations/0075_runbook_restore.sql"),
    include_str!("../migrations/0076_publication_history.sql"),
    include_str!("../migrations/0077_runner_config.sql"),
    include_str!("../migrations/0078_config_cleanup.sql"),
    include_str!("../migrations/0079_runner_review_support.sql"),
    include_str!("../migrations/0080_org_audit.sql"),
    include_str!("../migrations/0081_audit_sources.sql"),
    include_str!("../migrations/0082_metrics.sql"),
    include_str!("../migrations/0083_continuations.sql"),
    include_str!("../migrations/0084_discussion.sql"),
    include_str!("../migrations/0085_draft_test.sql"),
    include_str!("../migrations/0086_slack_apps.sql"),
    include_str!("../migrations/0087_slack_messages.sql"),
    include_str!("../migrations/0088_slack_replies.sql"),
    include_str!("../migrations/0089_run_metrics.sql"),
    include_str!("../migrations/0090_agent_everyday_actions.sql"),
    include_str!("../migrations/0091_function_runs.sql"),
    include_str!("../migrations/0092_assistant.sql"),
    include_str!("../migrations/0093_silent_slack.sql"),
    include_str!("../migrations/0094_summary.sql"),
    include_str!("../migrations/0095_runner_sandbox_isolation.sql"),
];
/// UPD1: the schema this code migrates to (its last migration's number).
pub const SCHEMA_VERSION: u32 = MIGRATIONS.len() as u32;
// Database-wide migration lock, held by PostgreSQL until transaction end.
const MIGRATION_LOCK: i64 = 0x72756e626f6f6b;

pub(crate) async fn run(
    client: &mut Client,
    allow_newer: bool,
    observer: Option<&crate::DatabaseConfig>,
) -> Result<u32, Error> {
    for attempt in 0.. {
        let transaction = client.transaction().await?;
        match apply(&transaction, allow_newer, observer).await {
            Ok(version) => {
                transaction.commit().await?;
                return Ok(version);
            }
            Err(e) => {
                transaction.rollback().await?;
                retry(attempt, e).await?;
            }
        }
    }
    unreachable!()
}

pub(crate) async fn retry(attempt: u32, error: Error) -> Result<(), Error> {
    if attempt >= 3 || error.0 != "postgres.migration_lock_timeout" {
        return Err(error);
    }
    tokio::time::sleep(std::time::Duration::from_millis(250 << attempt)).await;
    Ok(())
}

fn migration_error(error: tokio_postgres::Error) -> Error {
    if error.code() == Some(&tokio_postgres::error::SqlState::LOCK_NOT_AVAILABLE) {
        Error("postgres.migration_lock_timeout")
    } else {
        error.into()
    }
}

/// Caller owns the transaction. The migration lock stays held until commit,
/// including all initial directory/credential writes during local bootstrap.
/// Returns the database's schema version afterwards: this code's, or (only
/// with `allow_newer`) a newer release's.
pub(crate) async fn apply(
    transaction: &impl GenericClient,
    allow_newer: bool,
    observer: Option<&crate::DatabaseConfig>,
) -> Result<u32, Error> {
    let Some(config) = observer else {
        return migrate(transaction, allow_newer).await;
    };
    let pid: i32 = transaction
        .query_one("SELECT pg_backend_pid()", &[])
        .await?
        .get(0);
    let mut blockers = Vec::new();
    // The wait disappears before rollback. Poll independently, dropping the
    // observer immediately on completion even when its connection is slow.
    let result = tokio::select! {
        result=migrate(transaction,allow_newer)=>result,
        ()=sample(config,pid,&mut blockers)=>unreachable!(),
    };
    if matches!(&result, Err(Error("postgres.migration_lock_timeout"))) {
        for entry in blockers {
            eprintln!("{entry}");
        }
    }
    result
}

async fn sample(config: &crate::DatabaseConfig, pid: i32, blockers: &mut Vec<serde_json::Value>) {
    let delay = std::time::Duration::from_millis(250);
    tokio::time::sleep(delay).await;
    let Ok(observer) = crate::PostgresStore::connect(config).await else {
        return std::future::pending().await;
    };
    loop {
        if let Ok(rows) = observer
            .client()
            .query(
                "SELECT w.relation::regclass::text,b.application_name,
                    (1000*extract(epoch FROM clock_timestamp()-b.xact_start))::bigint
             FROM pg_locks w
             CROSS JOIN LATERAL unnest(pg_blocking_pids(w.pid)) p(pid)
             JOIN pg_stat_activity b ON b.pid=p.pid
             WHERE w.pid=$1 AND NOT w.granted AND w.locktype='relation'
               AND w.database=(SELECT oid FROM pg_database WHERE datname=current_database())",
                &[&pid],
            )
            .await
        {
            *blockers = rows
                .iter()
                .map(|row| {
                    serde_json::json!({
                        "relation":row.get::<_,String>(0),
                        "application_name":row.get::<_,Option<String>>(1),
                        "transaction_age_ms":row.get::<_,Option<i64>>(2)
                    })
                })
                .collect();
        }
        tokio::time::sleep(delay).await;
    }
}

async fn migrate(transaction: &impl GenericClient, allow_newer: bool) -> Result<u32, Error> {
    transaction
        .query_one("SELECT pg_advisory_xact_lock($1)", &[&MIGRATION_LOCK])
        .await?;
    transaction
        .batch_execute("SET LOCAL lock_timeout='2s'")
        .await?;
    transaction
        .batch_execute(MIGRATIONS[0])
        .await
        .map_err(migration_error)?;
    let history = transaction
        .query(
            "SELECT version, checksum FROM runbook.schema_migration ORDER BY version",
            &[],
        )
        .await
        .map_err(migration_error)?;
    let applied = verify(&history)?;
    if applied > MIGRATIONS.len() {
        return newer(applied, allow_newer);
    }
    for (index, sql) in MIGRATIONS.iter().enumerate().skip(applied) {
        transaction
            .batch_execute(sql)
            .await
            .map_err(migration_error)?;
        transaction
            .execute(
                "INSERT INTO runbook.schema_migration(version, checksum) VALUES ($1,$2)",
                &[&(index as i32 + 1), &digest(sql)],
            )
            .await
            .map_err(migration_error)?;
    }
    Ok(SCHEMA_VERSION)
}
fn digest(sql: &str) -> String {
    format!("{:x}", Sha256::digest(sql.as_bytes()))
}
/// The history must number 1, 2, … without gaps, and every file this code
/// knows must carry its checksum. Rows past this code's last file are a
/// newer release's (UPD1); the caller decides about those. Returns the
/// number of rows.
fn verify(history: &[tokio_postgres::Row]) -> Result<usize, Error> {
    for (index, row) in history.iter().enumerate() {
        let version: i32 = row.get(0);
        let checksum: String = row.get(1);
        if version != index as i32 + 1
            || MIGRATIONS
                .get(index)
                .is_some_and(|sql| checksum != digest(sql))
        {
            return Err(Error("postgres.migration_history_mismatch"));
        }
    }
    Ok(history.len())
}
/// UPD1: a newer release migrated this database. Refused unless the operator
/// allows it (`RUNBOOK_ALLOW_NEWER_SCHEMA`): never served silently.
fn newer(applied: usize, allow_newer: bool) -> Result<u32, Error> {
    if allow_newer {
        Ok(applied as u32)
    } else {
        Err(Error("postgres.schema_newer_than_code"))
    }
}

/// Read-only version and checksum check: doctor never performs migrations.
/// Returns the database's schema version.
pub(crate) async fn check(client: &Client, allow_newer: bool) -> Result<u32, Error> {
    let history: Option<String> = client
        .query_one("SELECT to_regclass('runbook.schema_migration')::text", &[])
        .await?
        .get(0);
    if history.is_none() {
        return Err(Error("postgres.schema_out_of_date"));
    }
    let rows = client
        .query(
            "SELECT version, checksum FROM runbook.schema_migration ORDER BY version",
            &[],
        )
        .await?;
    let applied = verify(&rows)?;
    if applied < MIGRATIONS.len() {
        return Err(Error("postgres.schema_out_of_date"));
    }
    if applied > MIGRATIONS.len() {
        return newer(applied, allow_newer);
    }
    Ok(SCHEMA_VERSION)
}
#[cfg(test)]
mod tests {
    /// R16: filename numbers must equal 1-based list positions, so the
    /// list can never drift from the assigned migration numbers again.
    #[test]
    fn migration_filenames_match_list_positions() {
        let source = include_str!("migrate.rs");
        let listed: Vec<&str> = source
            .lines()
            .filter(|line| line.trim().starts_with("include_str!(\"../migrations/"))
            .filter_map(|line| line.split('"').nth(1))
            .collect();
        assert_eq!(listed.len(), super::MIGRATIONS.len());
        // A file added without listing it (or listed without its file) must
        // not slip through: the directory is the migration set.
        let directory = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
        let mut files: Vec<String> = std::fs::read_dir(directory)
            .expect("migrations directory is readable")
            .map(|entry| {
                entry
                    .expect("migration entry")
                    .file_name()
                    .to_string_lossy()
                    .into_owned()
            })
            .filter(|name| name.ends_with(".sql"))
            .collect();
        files.sort();
        let listed_names: Vec<&str> = listed
            .iter()
            .map(|path| path.rsplit('/').next().unwrap())
            .collect();
        assert_eq!(
            listed_names,
            files.iter().map(String::as_str).collect::<Vec<_>>(),
            "every migration file must be listed once, in number order"
        );
        // A T0-reserved number whose package has not landed on this branch
        // may be skipped (packages build in parallel; the integrator merges
        // in number order, closing the gap). Nothing else may be skipped.
        let reserved = |n: usize| RESERVED.iter().any(|r| r[..4].parse() == Ok(n));
        let mut expected = 1;
        for path in listed {
            let name = path.rsplit('/').next().unwrap();
            let number: usize = name[..4].parse().expect("four-digit migration prefix");
            while number > expected && reserved(expected) {
                expected += 1;
            }
            assert_eq!(number, expected, "migration {name} out of position");
            expected += 1;
        }
    }

    /// Numbers reserved at the T0 contract freeze (plan 2026-11-12 §1) for the
    /// packages that own them. They are not in `MIGRATIONS`: an applied migration's
    /// checksum is permanent, so an empty placeholder would make every database
    /// that ran it refuse the real file (`postgres.migration_history_mismatch`).
    /// A package appends its file under exactly this name, in number order; the
    /// test below refuses any other name for these numbers.
    const RESERVED: &[&str] = &[
        "0026_memory.sql",                        // MEM2
        "0027_auth_links_invitations_device.sql", // AUTH2
        "0028_uploads.sql",                       // UP1
    ];

    /// T0 reservations: reserved numbers follow the last unreserved one in
    /// ascending order (a package removes its entry when its file lands, as
    /// ARC2 did for 0029), and a listed migration with a reserved number
    /// carries the reserved name.
    #[test]
    fn reserved_migration_numbers_keep_their_names() {
        let first: usize = RESERVED[0][..4].parse().unwrap();
        assert_eq!(first, 26, "reservations start after 0025_inbox_index");
        for pair in RESERVED.windows(2) {
            let (a, b): (usize, usize) =
                (pair[0][..4].parse().unwrap(), pair[1][..4].parse().unwrap());
            assert!(a < b, "{} and {} are out of order", pair[0], pair[1]);
        }
        let source = include_str!("migrate.rs");
        for path in source
            .lines()
            .filter(|line| line.trim().starts_with("include_str!(\"../migrations/"))
            .filter_map(|line| line.split('"').nth(1))
        {
            let name = path.rsplit('/').next().unwrap();
            if let Some(reserved) = RESERVED.iter().find(|r| r[..4] == name[..4]) {
                assert_eq!(
                    &name, reserved,
                    "migration {name} uses a reserved number under another name"
                );
            }
        }
    }
}
