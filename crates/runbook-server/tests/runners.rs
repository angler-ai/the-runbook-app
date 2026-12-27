//! R0-2 on Postgres: the runner registry, runner tokens and runner scopes.
#[path = "support/auth_stub.rs"]
mod auth_stub;
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;
#[path = "support/runner_fixture.rs"]
mod runner_fixture;
use runbook_core::credentials::{ActorKind, Scope, secret_hash};
use runner_fixture::{with_fixture, with_fixture_config};
use serde_json::{Value, json};

const URL: &str = "https://runner.example";

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn bootstrap_requires_org_admin_and_runner_admin_scope() {
    with_fixture(async |f| {
        let path = format!("/v1/orgs/{}/runner/bootstrap-tokens", f.org);
        // The owner's bootstrap PAT has no runner scopes.
        let refused = f.call("POST", &path, &f.token, json!({"url": URL})).await;
        assert_eq!(refused.status, 403, "{}", refused.body);
        assert_eq!(refused.code(), "auth.scope_missing");
        // A member holding runner:admin is not an org admin.
        let member = f.member("Mo Member", Some("admin")).await;
        let member_pat = f
            .pat(
                &member,
                ActorKind::Human,
                &[Scope::RunnerRead, Scope::RunnerAdmin],
            )
            .await;
        let refused = f
            .call("POST", &path, &member_pat, json!({"url": URL}))
            .await;
        assert_eq!(refused.status, 403, "{}", refused.body);
        assert_eq!(refused.code(), "auth.forbidden");
        // An owner's agent-kind token is never an admin of the runner.
        let agent = f
            .pat(&f.user, ActorKind::Agent, &[Scope::RunnerAdmin])
            .await;
        let refused = f.call("POST", &path, &agent, json!({"url": URL})).await;
        assert_eq!(refused.status, 403, "{}", refused.body);
        // Another org's path is not found.
        let admin = f.admin_pat().await;
        let other = f
            .call(
                "POST",
                "/v1/orgs/org_00000000000000000000000099/runner/bootstrap-tokens",
                &admin,
                json!({"url": URL}),
            )
            .await;
        assert_eq!(other.status, 404);
        let created = f.call("POST", &path, &admin, json!({"url": URL})).await;
        assert_eq!(created.status, 201, "{}", created.body);
        let token = created.body["token"].as_str().unwrap();
        assert!(token.starts_with("trb_rbs_"));
        // Only the hash is stored.
        let sql = f.sql().await;
        let stored = sql
            .client()
            .query_one(
                "SELECT token_hash FROM runbook.runner_bootstrap_tokens",
                &[],
            )
            .await
            .unwrap();
        assert_eq!(stored.get::<_, Vec<u8>>(0), secret_hash(token).as_bytes());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn register_once_per_org() {
    with_fixture(async |f| {
        let admin = f.admin_pat().await;
        let path = format!("/v1/orgs/{}/runner/bootstrap-tokens", f.org);
        let boot = f.call("POST", &path, &admin, json!({"url": URL})).await;
        let token = boot.body["token"].as_str().unwrap().to_owned();
        let initial_key = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
        let body = json!({"url": URL, "version": "0.1.0", "contract_version": 1, "vault_identity_key": initial_key});
        // Another URL than the token was made for.
        let wrong = f
            .call(
                "POST",
                "/v1/runner-installs/register",
                &token,
                json!({"url": "https://elsewhere.example", "version": "0.1.0", "contract_version": 1}),
            )
            .await;
        assert_eq!(wrong.status, 403, "{}", wrong.body);
        assert_eq!(wrong.code(), "runner.url_mismatch");
        // An unsupported contract version.
        let old = f
            .call(
                "POST",
                "/v1/runner-installs/register",
                &token,
                json!({"url": URL, "version": "0.0.1", "contract_version": 99}),
            )
            .await;
        assert_eq!(old.status, 422);
        assert_eq!(old.code(), "runner.contract_unsupported");
        let first = f.call("POST", "/v1/runner-installs/register", &token, body.clone()).await;
        assert_eq!(first.status, 201, "{}", first.body);
        for key in ["directory_token", "release_token", "join_token"] {
            assert!(first.body[key].as_str().unwrap().starts_with("trb_r"));
        }
        assert!(first.body["install_id"].as_str().unwrap().starts_with("ri_"));
        let status_path = format!("/v1/orgs/{}/runner", f.org);
        let status = f.call("GET", &status_path, &admin, Value::Null).await;
        assert_eq!(status.body["vault_identity_key"], initial_key);
        let change_path = format!("{status_path}/vault-identity");
        let member = f.member("Member for vault identity", None).await;
        let member_token = f.pat(&member, ActorKind::Human, &[Scope::RunnerAdmin]).await;
        let next_key = "AQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQEBAQE";
        let replacement = json!({"public_key": next_key});
        let denied = f.call("PUT", &change_path, &member_token, replacement.clone()).await;
        assert_eq!(denied.status, 403, "{}", denied.body);
        let accepted = f.call("PUT", &change_path, &admin, replacement).await;
        assert_eq!(accepted.status, 204, "{}", accepted.body);
        let status = f.call("GET", &status_path, &admin, Value::Null).await;
        assert_eq!(status.body["vault_identity_key"], next_key);
        let sql = f.sql().await;
        let records = sql.client().query(
            "SELECT public_key, changed_by FROM runbook.runner_vault_identity_history WHERE install_id = $1 ORDER BY sequence",
            &[&first.body["install_id"].as_str().unwrap()],
        ).await.unwrap();
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].get::<_, &str>(0), initial_key);
        assert_eq!(records[1].get::<_, &str>(0), next_key);
        assert_eq!(records[1].get::<_, &str>(1), f.user.as_str());
        // The bootstrap token is single use.
        let again = f.call("POST", "/v1/runner-installs/register", &token, body.clone()).await;
        assert_eq!(again.status, 401, "{}", again.body);
        // A new bootstrap token is refused while an install exists, and a
        // second registration is refused too.
        let second = f.call("POST", &path, &admin, json!({"url": URL})).await;
        assert_eq!(second.status, 409, "{}", second.body);
        assert_eq!(second.code(), "runner.already_registered");
        let sql = f.sql().await;
        sql.client()
            .execute(
                "INSERT INTO runbook.runner_bootstrap_tokens (token_hash, org_id, url, created_at_ms, expires_at_ms) \
                 VALUES (sha256(convert_to('trb_rbs_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA', 'UTF8')), $1, $2, 0, 9223372036854775807)",
                &[&f.org.as_str(), &URL],
            )
            .await
            .unwrap();
        let dup = f
            .call(
                "POST",
                "/v1/runner-installs/register",
                "trb_rbs_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
                body,
            )
            .await;
        assert_eq!(dup.status, 409, "{}", dup.body);
        assert_eq!(dup.code(), "runner.already_registered");
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn read_only_pat_cannot_admin_runner() {
    with_fixture(async |f| {
        let read_only = f.pat(&f.user, ActorKind::Human, &[Scope::RunnerRead]).await;
        let boot = f
            .call(
                "POST",
                &format!("/v1/orgs/{}/runner/bootstrap-tokens", f.org),
                &read_only,
                json!({"url": URL}),
            )
            .await;
        assert_eq!(boot.status, 403, "{}", boot.body);
        let read = f
            .call(
                "GET",
                &format!("/v1/orgs/{}/runner", f.org),
                &read_only,
                Value::Null,
            )
            .await;
        assert_eq!(read.status, 200, "{}", read.body);
        assert_eq!(read.body["status"], "none");
        // runner:admin does not imply runner:read.
        let admin_only = f
            .pat(&f.user, ActorKind::Human, &[Scope::RunnerAdmin])
            .await;
        let read = f
            .call(
                "GET",
                &format!("/v1/orgs/{}/runner", f.org),
                &admin_only,
                Value::Null,
            )
            .await;
        assert_eq!(read.status, 403);
        // A member reads the runner with runner:read.
        let member = f.member("Rita Reader", None).await;
        let member_pat = f.pat(&member, ActorKind::Human, &[Scope::RunnerRead]).await;
        let read = f
            .call(
                "GET",
                &format!("/v1/orgs/{}/runner", f.org),
                &member_pat,
                Value::Null,
            )
            .await;
        assert_eq!(read.status, 200, "{}", read.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn stale_heartbeat_marks_install_offline() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let path = format!("/v1/orgs/{}/runner", f.org);
        let before = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(before.body["status"], "offline", "never heartbeated");
        f.heartbeat(&reg).await;
        let online = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(online.body["status"], "online");
        let sql = f.sql().await;
        sql.client()
            .execute(
                "UPDATE runbook.runner_installs SET last_heartbeat_at_ms = last_heartbeat_at_ms - 91000",
                &[],
            )
            .await
            .unwrap();
        let stale = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(stale.status, 200);
        assert_eq!(stale.body["status"], "offline", "{}", stale.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn heartbeat_reports_an_upgraded_runner_version() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let path = format!("/v1/orgs/{}/runner", f.org);
        let heartbeat = format!("/v1/runner-installs/{}/heartbeat", reg.install);
        let entry = |version: Value| {
            json!({"id": reg.runner, "status": "ready", "running": 0, "capacity": 1, "version": version})
        };
        // An older runner's heartbeat has no version: the one recorded at join stays.
        f.heartbeat(&reg).await;
        let joined = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(joined.body["version"], "0.1.0", "{}", joined.body);
        assert_eq!(joined.body["runners"][0]["version"], "0.1.0", "{}", joined.body);
        // After an upgrade the heartbeat carries the new release, and the status shows it.
        let beat = f
            .call(
                "POST",
                &heartbeat,
                &reg.directory,
                json!({"groups": [], "version": "0.2.0", "runners": [entry(json!("0.2.0"))]}),
            )
            .await;
        assert_eq!(beat.status, 204, "{}", beat.body);
        assert_eq!(beat.headers["runbook-binding-comparison"], "1");
        let upgraded = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(upgraded.body["version"], "0.2.0", "{}", upgraded.body);
        assert_eq!(upgraded.body["runners"][0]["version"], "0.2.0", "{}", upgraded.body);
        // A version that isn't a release name is refused and changes nothing.
        for bad in [json!(""), json!("0.2.0 beta"), json!("x".repeat(65))] {
            let refused = f
                .call(
                    "POST",
                    &heartbeat,
                    &reg.directory,
                    json!({"groups": [], "runners": [entry(bad.clone())]}),
                )
                .await;
            assert_eq!(refused.status, 422, "{bad}: {}", refused.body);
            let refused = f
                .call("POST", &heartbeat, &reg.directory, json!({"groups": [], "version": bad, "runners": []}))
                .await;
            assert_eq!(refused.status, 422, "{}", refused.body);
        }
        let unchanged = f.call("GET", &path, &reg.admin, Value::Null).await;
        assert_eq!(unchanged.body["runners"][0]["version"], "0.2.0", "{}", unchanged.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn bootstrap_url_rejects_metadata_and_private_hosts() {
    with_fixture(async |f| {
        let admin = f.admin_pat().await;
        let path = format!("/v1/orgs/{}/runner/bootstrap-tokens", f.org);
        for url in [
            "http://169.254.169.254/",
            "https://169.254.169.254/",
            "https://metadata.google.internal/",
            "https://10.0.0.5/",
            "https://127.0.0.1/",
            "https://[fd00:ec2::254]/",
            "http://runner.example/",
            "https://user:pass@runner.example/",
            "ftp://runner.example/",
        ] {
            let reply = f.call("POST", &path, &admin, json!({"url": url})).await;
            assert_eq!(reply.status, 422, "{url}: {}", reply.body);
            assert!(
                reply.code().starts_with("runner.url_"),
                "{url}: {}",
                reply.body
            );
        }
    })
    .await;
    // With private networks allowed, a private runner is accepted; a
    // metadata address never is.
    with_fixture_config(
        |config| config.runner.private_networks = true,
        async |f| {
            let admin = f.admin_pat().await;
            let path = format!("/v1/orgs/{}/runner/bootstrap-tokens", f.org);
            let ok = f
                .call(
                    "POST",
                    &path,
                    &admin,
                    json!({"url": "http://10.0.0.5:8080"}),
                )
                .await;
            assert_eq!(ok.status, 201, "{}", ok.body);
            for url in [
                "http://169.254.169.254/",
                "https://metadata.google.internal/",
            ] {
                let reply = f.call("POST", &path, &admin, json!({"url": url})).await;
                assert_eq!(reply.status, 422, "{url}: {}", reply.body);
            }
        },
    )
    .await;
}

#[path = "../../runbook-store-conformance/src/runners.rs"]
mod runner_store_conformance;

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn runner_registration_and_rejoin_conforms() {
    with_fixture(async |f| {
        let store = runbook_store_postgres::PostgresRunners::new(f.config.database.clone());
        runner_store_conformance::registration_and_rejoin(
            &store,
            runbook_core::catalog::TenantScope {
                org_id: f.org.clone(),
                project_id: f.project.clone(),
            },
        )
        .await;
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn runner_group_project_access_conforms() {
    with_fixture(async |f| {
        let store = runbook_store_postgres::PostgresRunners::new(f.config.database.clone());
        let foreign: runbook_model::ProjectId = "prj_00000000000000000000000099".parse().unwrap();
        f.sql()
            .await
            .client()
            .batch_execute(
                "INSERT INTO runbook.organization (org_id, title) \
                 VALUES ('org_00000000000000000000000099', 'Other'); \
                 INSERT INTO runbook.project (project_id, org_id, slug, title) \
                 VALUES ('prj_00000000000000000000000099', 'org_00000000000000000000000099', 'theirs', 'Theirs')",
            )
            .await
            .unwrap();
        runner_store_conformance::group_project_access(
            &store,
            runbook_core::catalog::TenantScope {
                org_id: f.org.clone(),
                project_id: f.project.clone(),
            },
            &foreign,
        )
        .await;
    })
    .await;
}

#[test]
fn auth_stub_child() {
    if std::env::var_os(auth_stub::ENV).is_some() {
        auth_stub::run();
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn owner_issues_join_token_with_mfa() {
    use runbook_core::directory::{
        DirectoryCommit, DirectoryMutation, DirectoryStore, MfaRequirement, OrgRole, OrgSecurity,
    };
    use runbook_server::config::AuthConfig;
    use runbook_store_postgres::PostgresDirectory;
    use runner_fixture::now_ms;

    let files = auth_stub::Files::new("runner-join-token");
    files.put_session("fresh-browser", "owner-auth", "owner@example.test");
    files.put_session("unverified-browser", "owner-auth", "owner@example.test");
    files.update(|sessions| {
        let fresh = &mut sessions.get_mut("fresh-browser").unwrap();
        fresh["mfa_verified_at"] = json!(now_ms());
        fresh["mfa_method"] = json!("totp");
        fresh["mfa_enrolled"] = json!(true);
        sessions.get_mut("unverified-browser").unwrap()["mfa_enrolled"] = json!(true);
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| config.auth = Some(auth),
        async |f| {
            assert!(f.worker.client().auth_child().unwrap().wait_ready(std::time::Duration::from_secs(20)));
            let reg = f.register_runner(URL).await;
            let path = format!("/v1/orgs/{}/runner/join-tokens", f.org);
            let owner = f.pat(&f.user, ActorKind::Human, &[Scope::RunnerAdmin]).await;
            let admin = f.member("Runner Admin", None).await;
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory.commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![DirectoryMutation::SetOrgRole { user_id: admin.clone(), role: OrgRole::Admin }],
            }).await.unwrap();
            let admin = f.pat(&admin, ActorKind::Human, &[Scope::RunnerAdmin]).await;
            let denied = f.call("POST", &path, &admin, Value::Null).await;
            assert_eq!((denied.status, denied.code()), (403, "auth.forbidden"));

            let before = now_ms();
            let issued = f.call("POST", &path, &owner, Value::Null).await;
            assert_eq!(issued.status, 201, "{}", issued.code());
            let token = issued.body["join_token"].as_str().unwrap();
            assert!(token.starts_with("trb_rjn_"));
            let expires = runbook_api::session::rfc3339_ms(issued.body["expires_at"].as_str().unwrap()).unwrap();
            assert!((before + 3_600_000..=now_ms() + 3_600_000).contains(&expires));
            let sql = f.sql().await;
            let audit: String = sql.client().query_one(
                "SELECT row_to_json(a)::text FROM runbook.runner_join_token_audit a WHERE install_id = $1",
                &[&reg.install],
            ).await.unwrap().get(0);
            let event: Value = serde_json::from_str(&audit).unwrap();
            assert_eq!(event["action"], "runner.join_token_issued");
            assert_eq!(event["actor"], f.user.as_str());
            assert!(!audit.contains(token));

            let join_path = format!("/v1/runner-installs/{}/runners", reg.install);
            let join = json!({"name":"anthropic", "group_id":"rg_0000000000000000000000ANTH",
                "group_name":"Anthropic", "version":"0.1.0", "kind":"anthropic"});
            assert_eq!(f.call("POST", &join_path, token, join.clone()).await.status, 201);
            let used = f.call("POST", &join_path, token, join).await;
            assert_eq!((used.status, used.code()), (401, "auth.invalid_credential"));
            let used_at: Option<i64> = sql.client().query_one(
                "SELECT used_at_ms FROM runbook.runner_join_tokens WHERE install_id = $1",
                &[&reg.install],
            ).await.unwrap().get(0);
            assert!(used_at.is_some());

            let issued = f.call("POST", &path, &owner, Value::Null).await;
            assert_eq!(issued.status, 201, "{}", issued.code());
            let token = issued.body["join_token"].as_str().unwrap();
            sql.client().execute(
                "UPDATE runbook.runner_join_tokens SET expires_at_ms = 0 WHERE token_hash = $1",
                &[&runbook_core::runners::join_token_hash_text(&secret_hash(token))],
            ).await.unwrap();
            let expired = f.call("POST", &join_path, token, Value::Null).await;
            assert_eq!((expired.status, expired.code()), (401, "auth.invalid_credential"));

            directory.commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![
                    DirectoryMutation::BindVerifiedEmail { user_id: f.user.clone(), email: "owner@example.test".into() },
                    DirectoryMutation::SetOrgSecurity {
                        policy: OrgSecurity { require_mfa: MfaRequirement::Admins, ..OrgSecurity::default() },
                        actor: f.user.clone(),
                        occurred_at_ms: now_ms(),
                    },
                ],
            }).await.unwrap();

            let denied = f.call("POST", &path, &owner, Value::Null).await;
            assert_eq!((denied.status, denied.code()), (403, "auth.mfa_token_replacement_required"));
            sql.client().execute(
                r#"UPDATE runbook.credential SET payload = jsonb_set(payload::jsonb, '{management}', '{"fresh_mfa_at_issue":true}')::text WHERE secret_hash = $1"#,
                &[&secret_hash(&owner).as_bytes().as_slice()],
            ).await.unwrap();
            let denied = f.call("POST", &path, &owner, Value::Null).await;
            assert_eq!((denied.status, denied.code()), (403, "auth.mfa_step_up"));

            for (browser, status, code) in [("unverified-browser", 403, "auth.mfa_required"), ("fresh-browser", 201, "")] {
                let cookie = format!("__Host-runbook.session_token={browser}");
                let reply = f.request("POST", &path, None, &[
                    ("origin", "https://runbooks.example"), ("x-runbook-csrf", "1"), ("cookie", &cookie),
                ], Value::Null).await;
                assert_eq!((reply.status, reply.code()), (status, code));
            }
        }
    ).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn config_policy_needs_browser_proof_and_serializes_first_writers() {
    use runbook_server::config::AuthConfig;
    let files = auth_stub::Files::new("runner-config-policy");
    for token in ["fresh", "unenrolled"] {
        files.put_session(token, "owner-auth", "owner@example.test");
    }
    files.update(|sessions| {
        let fresh = sessions.get_mut("fresh").unwrap();
        fresh["mfa_verified_at"] = json!(runner_fixture::now_ms());
        fresh["mfa_method"] = json!("totp");
        fresh["mfa_enrolled"] = json!(true);
        sessions.get_mut("unenrolled").unwrap()["mfa_enrolled"] = json!(false);
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| config.auth = Some(auth),
        async |f| {
            assert!(
                f.worker
                    .client()
                    .auth_child()
                    .unwrap()
                    .wait_ready(std::time::Duration::from_secs(20))
            );
            use runbook_core::directory::{DirectoryCommit, DirectoryMutation, DirectoryStore};
            let directory =
                runbook_store_postgres::PostgresDirectory::new(f.config.database.clone());
            directory
                .commit(DirectoryCommit {
                    org_id: f.org.clone(),
                    expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                    mutations: vec![DirectoryMutation::BindVerifiedEmail {
                        user_id: f.user.clone(),
                        email: "owner@example.test".into(),
                    }],
                })
                .await
                .unwrap();
            let path = format!("/v1/orgs/{}/runner/config-policy", f.org);
            let admin = f.admin_pat().await;
            let member = f.member("Member", Some("admin")).await;
            let pat = f.pat(&member, ActorKind::Human, &[Scope::RunnerRead]).await;
            assert_eq!(f.call("GET", &path, &pat, Value::Null).await.status, 403);
            let first = f.call("GET", &path, &admin, Value::Null).await;
            assert_eq!(first.body, json!({"agent_config":"propose","revision":0}));
            let tag = first.headers["etag"].as_str();
            let body = json!({"agent_config":"auto"});
            for kind in [ActorKind::Agent, ActorKind::Human] {
                let pat = f.pat(&f.user, kind, &[Scope::RunnerAdmin]).await;
                let denied = f
                    .request("PUT", &path, Some(&pat), &[("if-match", tag)], body.clone())
                    .await;
                assert_eq!(
                    (denied.status, denied.code()),
                    (403, "auth.browser_session_required")
                );
            }
            let mut headers = [
                ("origin", "https://runbooks.example"),
                ("x-runbook-csrf", "1"),
                ("cookie", "__Host-runbook.session_token=unenrolled"),
                ("if-match", tag),
            ];
            let denied = f.request("PUT", &path, None, &headers, body.clone()).await;
            assert_eq!((denied.status, denied.code()), (403, "auth.mfa_step_up"));
            headers[2].1 = "__Host-runbook.session_token=fresh";
            assert_eq!(
                f.request("PUT", &path, None, &headers[..3], body.clone())
                    .await
                    .status,
                428
            );
            let weak = format!("W/{tag}");
            headers[3].1 = &weak;
            assert_eq!(
                f.request("PUT", &path, None, &headers, body.clone())
                    .await
                    .status,
                412
            );
            headers[3].1 = tag;
            assert_eq!(
                f.request(
                    "PUT",
                    &path,
                    None,
                    &headers,
                    json!({"agent_config":"auto","revision":0})
                )
                .await
                .status,
                422
            );
            let (a, b) = tokio::join!(
                f.request("PUT", &path, None, &headers, body.clone()),
                f.request("PUT", &path, None, &headers, body.clone())
            );
            let (won, lost) = if a.status == 200 { (a, b) } else { (b, a) };
            assert_eq!(won.body, json!({"agent_config":"auto","revision":1}));
            assert_eq!(
                (lost.status, lost.code()),
                (412, "runner.config_policy_changed")
            );
            let read = f.call("GET", &path, &admin, Value::Null).await;
            assert_eq!(read.body, won.body);
            assert_eq!(read.headers["etag"], won.headers["etag"]);
            headers[3].1 = &read.headers["etag"];
            let changed = f
                .request(
                    "PUT",
                    &path,
                    None,
                    &headers,
                    json!({"agent_config":"non_widening"}),
                )
                .await;
            assert_eq!(
                changed.body,
                json!({"agent_config":"non_widening","revision":2})
            );
            let audit = f
                .sql()
                .await
                .client()
                .query(
                    "SELECT actor,action FROM runbook.runner_config_policy_audit ORDER BY revision",
                    &[],
                )
                .await
                .unwrap();
            assert_eq!(audit.len(), 2);
            for row in audit {
                assert_eq!(row.get::<_, &str>(0), f.user.as_str());
                assert_eq!(row.get::<_, &str>(1), "org.runner_config_policy_changed");
            }
        },
    )
    .await;
}
