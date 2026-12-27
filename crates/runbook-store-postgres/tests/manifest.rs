mod support;
use futures_util::FutureExt;
use runbook_store_postgres::PostgresStore;
use std::panic::AssertUnwindSafe;
use std::path::Path;
use support::database::TestDatabase;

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

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn runner_config_upgrade_allows_live_group_grants() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let mut store = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&store, 70).await;
        let legacy = PostgresStore::connect(db.config()).await.unwrap();
        legacy.client().batch_execute(
            "INSERT INTO runbook.organization (org_id,title) VALUES ('org','Legacy');
             INSERT INTO runbook.runner_installs
               (id,org_id,url,version,contract_version,directory_token_hash,release_token_hash,join_token_hash,created_at_ms)
               VALUES ('i','org','https://runner.example','0.5.2',4,'d','r','j',1);
             INSERT INTO runbook.runner_groups(id,install_id,org_id,name) VALUES ('g','i','org','group');"
        ).await.unwrap();
        legacy.client().batch_execute(
            "BEGIN;
             SELECT id FROM runbook.runner_groups WHERE id='g' FOR UPDATE;
             UPDATE runbook.runner_groups SET all_projects=false WHERE id='g';
             INSERT INTO runbook.runner_group_projects VALUES ('g','p');"
        ).await.unwrap();
        store.client().batch_execute("SET lock_timeout='500ms'").await.unwrap();
        store.migrate().await.unwrap();
        legacy.client().batch_execute(
            "INSERT INTO runbook.runner_group_access_audit
                (group_id,org_id,actor,all_projects,project_ids,occurred_at_ms,proposal_id)
             VALUES ('g','org','admin',false,'[\"p\"]',1,'old'); COMMIT;"
        ).await.unwrap();
        assert_eq!(store.client().query_one(
            "SELECT project_id FROM runbook.runner_group_projects WHERE group_id='g'", &[]
        ).await.unwrap().get::<_,String>(0), "p");
    }).catch_unwind().await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL"]
async fn upgrade_retries_a_blocked_column_addition() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let mut store = PostgresStore::connect(db.config()).await.unwrap();
        apply_migration_prefix(&store, 70).await;
        let reader = PostgresStore::connect(db.config()).await.unwrap();
        reader
            .client()
            .batch_execute("BEGIN; SET LOCAL application_name='upgrade-reader'; SELECT FROM runbook.execution_start /* secret-query-sentinel */")
            .await
            .unwrap();
        let (version, ()) = tokio::join!(store.migrate(), async {
            tokio::time::sleep(std::time::Duration::from_millis(2400)).await;
            reader.client().batch_execute("ROLLBACK").await.unwrap();
        });
        assert_eq!(version.unwrap(), runbook_store_postgres::SCHEMA_VERSION);
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}
