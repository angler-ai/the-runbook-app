mod support;
use futures_util::FutureExt;
use runbook_store_postgres::PostgresStore;
use std::panic::AssertUnwindSafe;
use support::database::TestDatabase;

#[tokio::test]
#[ignore = "requires DATABASE_URL"]
async fn audit_is_append_only_and_expires() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_audit(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn check_audit(db: &TestDatabase) {
    let mut store = PostgresStore::connect(db.config()).await.unwrap();
    store.migrate().await.unwrap();
    let c = store.client();
    c.batch_execute("INSERT INTO runbook.org_audit(org_id,action,occurred_at) VALUES ('org_a','member.suspended',now()-interval '401 days'), ('org_b','member.activated',now())").await.unwrap();
    for sql in [
        "UPDATE runbook.org_audit SET action='x'",
        "DELETE FROM runbook.org_audit",
        "TRUNCATE runbook.org_audit",
    ] {
        assert!(c.batch_execute(sql).await.is_err());
    }
    runbook_store_postgres::PostgresNotify::new(db.config().clone())
        .prune_org_audit()
        .await
        .unwrap();
    assert_eq!(
        c.query_one("SELECT org_id FROM runbook.org_audit", &[])
            .await
            .unwrap()
            .get::<_, String>(0),
        "org_b"
    );
}

use runbook_core::{
    CommitResult, credentials::*, directory::*, directory_operations::DirectoryOperations,
    identity::OrgAction,
};
use runbook_store_conformance::directory::{org, user};
use runbook_store_postgres::{PostgresCredentials, PostgresDirectory};

#[tokio::test]
#[ignore = "requires DATABASE_URL"]
async fn concurrent_owners_and_live_credentials() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_owner_race(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn check_owner_race(db: &TestDatabase) {
    let mut store = PostgresStore::connect(db.config()).await.unwrap();
    store.migrate().await.unwrap();
    let a = PostgresDirectory::new(db.config().clone());
    let b = PostgresDirectory::new(db.config().clone());
    let credentials = PostgresCredentials::new(db.config().clone());
    let person = |n| {
        DirectoryMutation::CreateUser(UserRecord {
            id: user(n),
            name: format!("Person {n}"),
            active: true,
            role: OrgRole::Owner,
        })
    };
    let commit = |expected_revision, mutations| DirectoryCommit {
        org_id: org(1),
        expected_revision,
        mutations,
    };
    a.commit(commit(
        0,
        vec![
            DirectoryMutation::CreateOrganization {
                title: "Example".into(),
            },
            person(1),
            person(2),
        ],
    ))
    .await
    .unwrap();
    let mut token = runbook_store_conformance::credentials::record(1);
    token.projects = None;
    token.scopes.insert(Scope::ProjectAdmin);
    credentials.insert(token.clone()).await.unwrap();
    let allowed = |s: &DirectorySnapshot| {
        authorize_organization(&token, s, 1, OrgAction::ManageMemberships).is_ok()
    };
    assert!(allowed(&a.snapshot(&org(1)).await.unwrap()));
    use runbook_core::auth_links::{AuthLinkStore, InvitationRecord, InvitationState};
    let invite = |n| InvitationRecord {
        id: format!("inv_{n:026}").parse().unwrap(),
        org_id: org(1),
        email: format!("new{n}@example.test"),
        role: OrgRole::Owner,
        projects: vec![],
        invited_by: user(n),
        created_at_ms: 1,
        expires_at_ms: i64::MAX,
        state: InvitationState::Pending,
        accepted_by: None,
        closed_at_ms: None,
        name: None,
    };
    a.create_invitation(&org(1), invite(1)).await.unwrap();
    b.create_invitation(&org(1), invite(2)).await.unwrap();
    let demote = |n| {
        commit(
            1,
            vec![DirectoryMutation::SetOrgRole {
                user_id: user(n),
                role: OrgRole::Member,
            }],
        )
    };
    let (left, right) = tokio::join!(a.commit(demote(1)), b.commit(demote(2)));
    let results = [left.unwrap(), right.unwrap()];
    assert!(
        results.contains(&CommitResult::Committed(2)) && results.contains(&CommitResult::Conflict)
    );
    let snapshot = a.snapshot(&org(1)).await.unwrap();
    let owner = if allowed(&snapshot) { 1 } else { 2 };
    assert_eq!(
        snapshot
            .users
            .values()
            .filter(|u| u.role == OrgRole::Owner)
            .count(),
        1
    );
    let invitations = a.list_invitations(&org(1)).await.unwrap();
    assert_eq!(
        invitations
            .iter()
            .filter(|i| i.state == InvitationState::Pending)
            .count(),
        1
    );
    assert!(
        invitations
            .iter()
            .any(|i| i.invited_by == user(owner) && i.state == InvitationState::Pending)
    );
    assert!(
        a.create_invitation(&org(1), invite(3 - owner))
            .await
            .is_err()
    );
    assert!(
        a.revoke_invitation_as(&org(1), &invite(owner).id, 100, &user(owner))
            .await
            .unwrap()
    );
    let deactivate = |n| DirectoryMutation::SetUserActive {
        user_id: user(n),
        active: false,
    };
    assert_eq!(
        a.commit(commit(2, vec![deactivate(owner)])).await,
        Err(DirectoryError::Invalid("last owner"))
    );
    assert!(
        a.session_cutoff(&org(1), &user(owner))
            .await
            .unwrap()
            .is_none()
    );
    if owner == 1 {
        a.commit(commit(
            2,
            vec![
                DirectoryMutation::SetOrgRole {
                    user_id: user(2),
                    role: OrgRole::Owner,
                },
                DirectoryMutation::SetOrgRole {
                    user_id: user(1),
                    role: OrgRole::Member,
                },
            ],
        ))
        .await
        .unwrap();
    }
    let current = b.snapshot(&org(1)).await.unwrap();
    assert!(!allowed(&current));
    assert_eq!(
        credentials.find_by_hash(&token.hash).await.unwrap(),
        Some(token.clone())
    );
    // Legacy payloads may contain a JSON-escaped null in a display name.
    store.client().execute(r#"UPDATE runbook.credential SET payload=(payload::jsonb || '{"management":{"name":"old"}}')::text WHERE id=$1"#,&[&token.id.as_str()]).await.unwrap();
    store.client().execute(r#"UPDATE runbook.credential SET payload=replace(payload,'old','old\u0000name') WHERE id=$1"#,&[&token.id.as_str()]).await.unwrap();
    b.owned_items(&org(1), &user(1)).await.unwrap();
    let mut other = runbook_store_conformance::credentials::record(2);
    other.org_id = org(1);
    other.projects = None;
    other.expires_at = Some(i64::MAX);
    let meta = issuance::TokenMetadata::default();
    let (suspended, issued) = tokio::join!(
        a.commit(commit(current.revision, vec![deactivate(1)])),
        credentials.insert_issued(&other, &meta)
    );
    suspended.unwrap();
    let stored = credentials.find_by_hash(&other.hash).await.unwrap();
    if issued.is_ok() {
        assert!(stored.unwrap().revoked_at.is_some())
    } else {
        assert!(stored.is_none())
    }
    assert!(credentials.insert_issued(&other, &meta).await.is_err());
    assert!(
        credentials
            .find_by_hash(&token.hash)
            .await
            .unwrap()
            .unwrap()
            .revoked_at
            .is_some()
    );
    assert!(b.session_cutoff(&org(1), &user(1)).await.unwrap().is_some());
    assert!(b.owned_items(&org(1), &user(1)).await.unwrap().is_empty());
    let c = store.client();
    c.execute("INSERT INTO runbook.project(project_id,org_id,slug,title) VALUES('prj_00000000000000000000000001',$1,'api','API')",&[&org(1).as_str()]).await.unwrap();
    let source = format!(
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {{id: deploy, owners: [user:{}]}}\nspec: {{steps: []}}",
        user(1)
    );
    c.execute("INSERT INTO runbook.runbook(org_id,project_id,runbook_id,slug,origin,archived,draft_source,draft_revision) VALUES($1,'prj_00000000000000000000000001','rb_00000000000000000000000001','deploy','ui',false,$2,1)",&[&org(1).as_str(),&source.as_bytes()]).await.unwrap();
    assert_eq!(
        b.owned_items(&org(1), &user(1)).await.unwrap()[0].kind,
        "draft"
    );
    assert!(b.owned_items(&org(1), &user(2)).await.unwrap().is_empty());
    c.execute("INSERT INTO runbook.project_member(org_id,project_id,user_id,role) VALUES($1,'prj_00000000000000000000000001',$2,'unknown-provider-secret')",&[&org(1).as_str(),&user(1).as_str()]).await.unwrap();
    assert!(
        c.query(
            "SELECT FROM runbook.org_audit WHERE new_value='unknown-provider-secret'",
            &[]
        )
        .await
        .unwrap()
        .is_empty()
    );
    c.execute(
        "DELETE FROM runbook.project_member WHERE org_id=$1",
        &[&org(1).as_str()],
    )
    .await
    .unwrap();
    assert_eq!(
        c.query_one(
            "SELECT count(*) FROM runbook.org_audit WHERE action='member.suspended'",
            &[]
        )
        .await
        .unwrap()
        .get::<_, i64>(0),
        1
    );
    c.batch_execute("ALTER TABLE runbook.org_audit ADD CONSTRAINT test_failure CHECK(action <> 'member.activated') NOT VALID").await.unwrap();
    let activate = DirectoryMutation::SetUserActive {
        user_id: user(1),
        active: true,
    };
    assert!(
        a.commit(commit(current.revision + 1, vec![activate]))
            .await
            .is_err()
    );
    assert!(!a.snapshot(&org(1)).await.unwrap().users[&user(1)].active);
    // A legacy writer without the transaction flag must still succeed.
    c.batch_execute("SET runbook.strict_audit='off'")
        .await
        .unwrap();
    c.execute(
        "UPDATE runbook.org_user SET active=true WHERE org_id=$1 AND user_id=$2",
        &[&org(1).as_str(), &user(1).as_str()],
    )
    .await
    .unwrap();
}

#[tokio::test]
#[ignore = "requires DATABASE_URL"]
async fn audit_sources_overlap_and_unknown_shapes_are_safe() {
    let mut db = TestDatabase::create_from_env().await.unwrap();
    let result=AssertUnwindSafe(async{
 let mut store=PostgresStore::connect(db.config()).await.unwrap();
 store.migrate().await.unwrap();
 let c=store.client();
 let id=org(1);
 let org_id=id.as_str();
 c.execute("INSERT INTO runbook.organization(org_id,title) VALUES($1,'Org')",&[&org_id]).await.unwrap();
 c.execute("INSERT INTO runbook.org_security_audit(org_id,actor,policy,occurred_at_ms) VALUES($1,'invalid','provider secret', (extract(epoch from now())*1000)::bigint)",&[&org_id]).await.unwrap();
 for details in ["invalid secret",r#"{"event":"unknown-secret"}"#,r#"{"event":"project.function_capacity_changed","token":"secret"}"#]{
 c.execute("INSERT INTO runbook.git_audit(org_id,actor_kind,actor_id,action,disposition,details,occurred_at_ms) VALUES ($1,'service','secret','published','app_publish',$2,(extract(epoch from now())*1000)::bigint)",&[&org_id,&details]).await.unwrap();
 }
 let notify=runbook_store_postgres::PostgresNotify::new(db.config().clone());
 notify.sweep_alerts().await.unwrap();
 let d=PostgresDirectory::new(db.config().clone());
 let q=runbook_model::AuditQuery{limit:10,export:true,..Default::default()};
 let (page,n)=d.audit_page(&id,&q).await.unwrap();
 assert_eq!(n,4);
 assert_eq!(page.items.iter().filter(|i|i.action=="audit.other").count(),2);
 assert!(page.items.iter().any(|i|i.action=="project.function_capacity_changed"));
 assert!(!serde_json::to_string(&page).unwrap().contains("secret"));
 let row=&page.items[0];
 let q=runbook_model::AuditQuery{before:Some((row.at.clone(),row.id.parse().unwrap())),limit:10,..Default::default()};
 assert_eq!(d.audit_page(&id,&q).await.unwrap().0.items.len(),3);
 assert!(d.audit_page(&org(2),&q).await.unwrap().0.items.is_empty());
 assert_eq!(d.audit_import(None,Some(serde_json::json!({"after":"","items":[],"next":"1"}))).await.unwrap(),"1");
 // Runner actions keep their real names. Anything that is not a name is dropped.
 let install:runbook_model::RunnerInstallId="ri_00000000000000000000000001".parse().unwrap();
 c.execute("INSERT INTO runbook.runner_installs(id,org_id,url,version,contract_version,directory_token_hash,release_token_hash,join_token_hash,created_at_ms) VALUES($1,$2,'https://runner.test','0.6.0',1,'a','b','c',1)",&[&install.as_str(),&org_id]).await.unwrap();
 let now:i64=c.query_one("SELECT (extract(epoch FROM now())*1000)::bigint",&[]).await.unwrap().get(0);
 let items:Vec<_>=["credential.secret_set","runner.secret_in_response","Leaked secret value"].iter().enumerate()
   .map(|(i,action)|serde_json::json!({"id":i.to_string(),"at_ms":now,"action":action,"actor":null,"kind":"agent"})).collect();
 d.audit_import(Some(&install),Some(serde_json::json!({"after":"","items":items,"next":"3"}))).await.unwrap();
 let q=runbook_model::AuditQuery{limit:10,..Default::default()};
 let mut seen:Vec<_>=d.audit_page(&id,&q).await.unwrap().0.items.into_iter().map(|i|i.action).filter(|a|a.starts_with("runner.")).collect();
 seen.sort();
 assert_eq!(seen,["runner.credential.secret_set","runner.other","runner.secret_in_response"]);
 }).catch_unwind().await;
    db.finish(result).await;
}
