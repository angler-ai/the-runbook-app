mod support;
use futures_util::FutureExt;
use runbook_store_postgres::PostgresStore;
use serde::{Deserialize, Serialize};
use std::panic::AssertUnwindSafe;
use std::path::Path;
use support::database::TestDatabase;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManifestColumn {
    pub name: String,
    pub pg_type: String,
    pub d1_type: String,
    pub nullable: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct ManifestTable {
    pub name: String,
    pub target: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub target_table: Option<String>,
    pub columns: Vec<ManifestColumn>,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct Manifest {
    pub tables: Vec<ManifestTable>,
}

fn map_pg_type_to_d1(data_type: &str, udt_name: &str) -> String {
    match (data_type, udt_name) {
        ("jsonb", _) | (_, "jsonb") => "TEXT".to_string(),
        ("bytea", _) | (_, "bytea") => "BLOB".to_string(),
        ("timestamp with time zone", _) | (_, "timestamptz") => "INTEGER".to_string(),
        ("bigint", _) | (_, "int8") => "INTEGER".to_string(),
        ("integer", _) | (_, "int4") => "INTEGER".to_string(),
        ("smallint", _) | (_, "int2") => "INTEGER".to_string(),
        ("boolean", _) | (_, "bool") => "INTEGER".to_string(),
        ("text", _) | (_, "text") => "TEXT".to_string(),
        ("ARRAY", _) | (_, "_text") => "TEXT".to_string(),
        ("USER-DEFINED", "tsvector") | (_, "tsvector") => "FTS5".to_string(),
        (dt, udt) => panic!("unhandled postgres type: {dt} (udt: {udt})"),
    }
}

fn target_for_table(name: &str) -> (String, Option<String>) {
    match name {
        // ExecutionDO tables
        "execution" => ("do".to_string(), Some("meta".to_string())),
        "execution_event" => ("do".to_string(), Some("event".to_string())),
        "execution_timer" => ("do".to_string(), Some("timer".to_string())),
        "execution_timer_history" => ("do".to_string(), Some("timer_history".to_string())),
        "execution_outbox" => ("do".to_string(), Some("outbox".to_string())),
        "execution_derived_outbox" => ("do".to_string(), Some("derived_outbox".to_string())),
        "execution_idempotency" => ("do".to_string(), Some("idempotency".to_string())),
        "execution_claim" => ("do".to_string(), Some("claim".to_string())),
        "claim_log" => ("do".to_string(), Some("claim_log".to_string())),
        "execution_start" => ("do".to_string(), Some("start_record".to_string())),
        "work_lease" => ("do".to_string(), Some("work_lease".to_string())),
        "credential_family" => ("do".to_string(), Some("credential_family".to_string())),
        "execution_credential" => ("do".to_string(), Some("execution_credential".to_string())),
        "actor_replay" => ("do".to_string(), Some("actor_replay".to_string())),

        // R2 blobs
        "blob" | "blob_chunk" => ("r2".to_string(), None),
        // CF6: one OrgDO per organization (its tables keep these names)
        "usage_monthly" | "quota_reservation" => ("orgdo".to_string(), Some(name.to_string())),
        // HOST1: shared rate-limit windows; the Cloudflare edition keeps
        // them in its LimitsDO.
        "rate_window" => ("limitsdo".to_string(), None),
        // CF11: one WebhookDO per subscription holds its delivery log
        "webhook_delivery" | "webhook_attempt" => ("webhookdo".to_string(), Some(name.to_string())),

        // R0/R0b: the runner's core tables live in D1 under the same names
        // (signing_keys, runner_*, project_runner_settings), so they take the
        // default D1 mapping below.

        // D1 database
        d1_name => ("d1".to_string(), Some(d1_name.to_string())),
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only test-owned databases"]
async fn export_postgres_manifest() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        // Cloudflare's parity fixture is intentionally frozen at 0053.
        // Apply that prefix to a fresh database for a reproducible fixture.
        let store = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&store, 53).await;

        let rows = store
            .client()
            .query(
                "SELECT
                    t.table_name,
                    c.column_name,
                    c.data_type,
                    c.udt_name,
                    c.is_nullable
                 FROM information_schema.tables t
                 JOIN information_schema.columns c
                     ON t.table_schema = c.table_schema AND t.table_name = c.table_name
                 WHERE t.table_schema = 'runbook' AND t.table_type = 'BASE TABLE'
                 ORDER BY t.table_name, c.ordinal_position",
                &[],
            )
            .await
            .unwrap();

        let mut tables_map: std::collections::BTreeMap<String, Vec<ManifestColumn>> =
            std::collections::BTreeMap::new();

        for row in rows {
            let table_name: String = row.get(0);
            let column_name: String = row.get(1);
            let data_type: String = row.get(2);
            let udt_name: String = row.get(3);
            let is_nullable: String = row.get(4);

            let d1_type = map_pg_type_to_d1(&data_type, &udt_name);
            let pg_type = if data_type == "USER-DEFINED" {
                udt_name.clone()
            } else {
                data_type.clone()
            };

            tables_map
                .entry(table_name)
                .or_default()
                .push(ManifestColumn {
                    name: column_name,
                    pg_type,
                    d1_type,
                    nullable: is_nullable == "YES",
                });
        }

        let mut manifest_tables = Vec::new();
        for (table_name, columns) in tables_map {
            let (target, target_table) = target_for_table(&table_name);
            manifest_tables.push(ManifestTable {
                name: table_name,
                target,
                target_table,
                columns,
            });
        }

        let manifest = Manifest {
            tables: manifest_tables,
        };

        let manifest_json = serde_json::to_string_pretty(&manifest).unwrap();

        let manifest_path = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../../cloudflare/migrations/postgres-manifest.json");

        std::fs::write(&manifest_path, &manifest_json)
            .unwrap_or_else(|e| panic!("failed to write manifest to {:?}: {e}", manifest_path));

        println!("Manifest written to {:?}", manifest_path);
        assert!(manifest_path.exists());
    })
    .catch_unwind()
    .await;

    db.finish(result).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only test-owned databases"]
async fn git_sync_upgrades_populated_0050() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let mut store = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&store, 50).await;
        store.client().batch_execute(
            "INSERT INTO runbook.organization (org_id, title) VALUES ('legacy', 'Legacy');
             INSERT INTO runbook.runbook
                 (org_id, project_id, runbook_id, slug, origin, archived, draft_source, draft_revision)
             VALUES ('legacy', 'project', 'old', 'old', 'ui', false, 'draft', 1),
                    ('legacy', 'project', 'app', 'app', 'ui', false, 'draft', 1);
             INSERT INTO runbook.runbook_version
                 (org_id, project_id, runbook_id, version_id, number, commit_sha, semantic_hash,
                  snapshot_digest, snapshot_size, source, pins)
             VALUES ('legacy', 'project', 'old', 'version', 1, 'old-sha',
                     decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 1, 'original', '{}'),
                    ('legacy', 'project', 'app', 'preview', NULL, 'preview-sha',
                     decode(repeat('00',32),'hex'), decode(repeat('00',32),'hex'), 1, 'preview', '{}');"
        ).await.unwrap();

        let latest = runbook_store_postgres::SCHEMA_VERSION;
        assert_eq!(store.migrate().await.unwrap(), latest);
        assert_eq!(store.migrate().await.unwrap(), latest);
        let row = store.client().query_one(
            "SELECT v.number, v.source, v.commit_sha, r.git_detached, r.git_import_anchor
             FROM runbook.runbook_version v JOIN runbook.runbook r USING (runbook_id)
             WHERE v.version_id = 'version'", &[],
        ).await.unwrap();
        assert_eq!(row.get::<_, i32>(0), 1);
        assert_eq!(row.get::<_, String>(1), "original");
        assert_eq!(row.get::<_, String>(2), "old-sha");
        assert!(row.get::<_, bool>(3));
        assert_eq!(row.get::<_, Option<String>>(4), None);
        let app = store.client().query_one(
            "SELECT git_detached FROM runbook.runbook WHERE runbook_id = 'app'", &[],
        ).await.unwrap();
        assert!(!app.get::<_, bool>(0), "preview provenance does not imply detachment");

        store.client().execute(
            "INSERT INTO runbook.organization (org_id, title) VALUES ('new', 'New')", &[],
        ).await.unwrap();
        let policies = store.client().query(
            "SELECT org.org_id, policy.mode, policy.revision
             FROM runbook.organization org
             LEFT JOIN runbook.git_publish_policy policy USING (org_id)
             ORDER BY org.org_id", &[],
        ).await.unwrap();
        assert_eq!(policies.len(), 2);
        assert_eq!(policies[0].get::<_, String>(0), "legacy");
        assert_eq!(policies[0].get::<_, String>(1), "required");
        assert_eq!(policies[0].get::<_, i64>(2), 0);
        assert_eq!(policies[1].get::<_, String>(0), "new");
        assert_eq!(policies[1].get::<_, Option<String>>(1), None);
        assert_eq!(runbook_model::GitPublishPolicyView::default().mode, runbook_model::GitPublishMode::Required);
    }).catch_unwind().await;
    db.finish(result).await;
}

async fn apply_migration_prefix(store: &PostgresStore, count: usize) {
    use sha2::{Digest, Sha256};
    let dir = Path::new(env!("CARGO_MANIFEST_DIR")).join("migrations");
    let mut paths: Vec<_> = dir
        .read_dir()
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .filter(|path| path.extension().is_some_and(|ext| ext == "sql"))
        .collect();
    paths.sort();
    for (index, path) in paths.iter().take(count).enumerate() {
        let sql = std::fs::read_to_string(path).unwrap();
        store.client().batch_execute(&sql).await.unwrap();
        let checksum = format!("{:x}", Sha256::digest(sql.as_bytes()));
        store
            .client()
            .execute(
                "INSERT INTO runbook.schema_migration (version, checksum) VALUES ($1, $2)",
                &[&(index as i32 + 1), &checksum],
            )
            .await
            .unwrap();
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only test-owned databases"]
async fn function_webhooks_upgrade_preserves_0059_webhook_writes() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let mut store = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&store, 59).await;
        let old_insert = "INSERT INTO runbook.webhook_subscription
                 (subscription_id, org_id, project_id, created_at_ms, body)
             VALUES ('target', 'legacy', 'project', 1, '{}');
             INSERT INTO runbook.webhook_event
                 (org_id, project_id, event_id, created_at_ms, body)
             VALUES ('legacy', 'project', 'event', 1, '{}');
             INSERT INTO runbook.webhook_delivery
                 (delivery_id, org_id, project_id, subscription_id, event_id, state, created_at_ms, body)
             VALUES ('delivery', 'legacy', 'project', 'target', 'event', 'pending', 1, '{}');";
        store.client().batch_execute(old_insert).await.unwrap();
        assert_eq!(store.migrate().await.unwrap(), runbook_store_postgres::SCHEMA_VERSION);
        assert_eq!(store.migrate().await.unwrap(), runbook_store_postgres::SCHEMA_VERSION);

        let client = store.client();
        let read = "SELECT d.target_kind, d.body, s.deleted_at_ms
             FROM runbook.webhook_delivery d JOIN runbook.webhook_subscription s USING (subscription_id)
             WHERE d.delivery_id='delivery'";
        let row = client.query_one(read, &[]).await.unwrap();
        assert_eq!(row.get::<_, &str>(0), "url");
        assert_eq!(row.get::<_, &str>(1), "{}");
        assert_eq!(row.get::<_, Option<i64>>(2), None);
        let delete = "DELETE FROM runbook.webhook_subscription WHERE subscription_id='target'";
        client.batch_execute(delete).await.unwrap();
        assert!(client.query_opt(read, &[]).await.unwrap().is_none());
        client.execute("DELETE FROM runbook.webhook_event WHERE event_id='event'", &[]).await.unwrap();

        client.batch_execute(old_insert).await.unwrap();
        let row = client.query_one(read, &[]).await.unwrap();
        assert_eq!(row.get::<_, &str>(0), "url");
        assert_eq!(client.execute(
            "UPDATE runbook.webhook_delivery SET state='delivered', generation=generation+1
             WHERE delivery_id='delivery'", &[],
        ).await.unwrap(), 1);
        client.batch_execute(delete).await.unwrap();
        assert!(client.query_opt(read, &[]).await.unwrap().is_none());
    }).catch_unwind().await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; creates and drops only test-owned databases"]
async fn function_storage_upgrades_populated_0053() {
    use runbook_core::{
        catalog::CatalogStore,
        function_store::{FunctionPolicy, FunctionStore},
    };
    use runbook_store_conformance::{
        functions::{replay, upload},
        scope,
    };
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let mut admin = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&admin,53).await;
        let scope = scope(1);
        let id: runbook_model::RunbookId = "rb_00000000000000000000000001".parse().unwrap();
        admin.client().execute("INSERT INTO runbook.runbook
            (org_id,project_id,runbook_id,slug,origin,archived,draft_source,draft_revision) VALUES ($1,$2,$3,'legacy','ui',false,$4,7)",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&id.as_str(),&b"previous draft".as_slice()]).await.unwrap();
        admin.client().execute("INSERT INTO runbook.runbook_version
            (org_id,project_id,runbook_id,version_id,number,semantic_hash,snapshot_digest,snapshot_size,source,pins)
            VALUES ($1,$2,$3,'rbv_00000000000000000000000001',5,$4,$4,20,'legacy source','{\"skills\":{},\"users\":{},\"teams\":{}}')",
            &[&scope.org_id.as_str(),&scope.project_id.as_str(),&id.as_str(), &[0u8;32].as_slice()]).await.unwrap();
        assert_eq!(admin.migrate().await.unwrap(),runbook_store_postgres::SCHEMA_VERSION);
        let store = runbook_store_postgres::PostgresExecutionStore::new(db.config().clone(),scope);
        let version = "rbv_00000000000000000000000001".parse().unwrap();
        let legacy = store.version_record(&id,&version).await.unwrap().unwrap();
        assert_eq!(legacy.number.unwrap().get(),5);
        assert_eq!(legacy.source,"legacy source");
        let draft = store.get_draft(&id).await.unwrap().unwrap();
        assert_eq!(draft.source,"previous draft");
        assert_eq!(draft.revision.get(),7);
        assert_eq!(store.function_policy().await.unwrap(),FunctionPolicy::default());
        let candidate = upload(1,1,None);
        let version = store.put_function(candidate.clone(),&replay("migrated",1)).await.unwrap();
        assert_eq!(version.entry,candidate.entry);
    }).catch_unwind().await;
    db.finish(result).await;
}
