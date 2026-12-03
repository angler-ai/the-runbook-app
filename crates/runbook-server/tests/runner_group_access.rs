//! Task 16c on Postgres: a runner group serves every project in its
//! organization (the default for a group created at join) or only an
//! explicit list, set by an org admin.
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;
#[path = "support/runner_fixture.rs"]
mod runner_fixture;
use runbook_core::credentials::{ActorKind, Scope};
use runner_fixture::{Fixture, Registered, now_ms, with_fixture};
use serde_json::{Value, json};

const URL: &str = "https://runner.example";

async fn status(f: &Fixture, reg: &Registered) -> Value {
    let status = f
        .call(
            "GET",
            &format!("/v1/orgs/{}/runner", f.org),
            &reg.admin,
            Value::Null,
        )
        .await;
    assert_eq!(status.status, 200, "{}", status.body);
    status.body["groups"]
        .as_array()
        .unwrap()
        .iter()
        .find(|g| g["id"] == reg.group.as_str())
        .unwrap()
        .clone()
}

async fn set_access(f: &Fixture, reg: &Registered, body: Value) -> runner_fixture::Reply {
    f.call(
        "PUT",
        &format!("/v1/orgs/{}/runner/groups/{}/projects", f.org, reg.group),
        &reg.admin,
        body,
    )
    .await
}

async fn project(f: &Fixture, slug: &str) -> String {
    let created = f
        .call(
            "POST",
            &format!("/v1/orgs/{}/projects", f.org),
            &f.token,
            json!({"slug": slug, "title": slug}),
        )
        .await;
    assert_eq!(created.status, 201, "{}", created.body);
    created.body["id"].as_str().unwrap().to_owned()
}

fn agent(reg: &Registered, project: &str, id: &str) -> Value {
    json!({
        "agent_id": id, "name": format!("checker-{id}"), "project_id": project, "group_id": reg.group,
        "status": "active", "version_id": "v1",
        "ceiling": {"profiles": ["fast"], "max_cost_usd": 1.0, "max_tokens": 1000, "timeout_s": 600,
            "credentials": [], "tools": [], "hosts": []}
    })
}

async fn sync(f: &Fixture, reg: &Registered, body: Value) -> runner_fixture::Reply {
    let id = body["agent_id"].as_str().unwrap().to_owned();
    f.call(
        "PUT",
        &format!("/v1/runner-installs/{}/agents/{id}", reg.install),
        &reg.directory,
        body,
    )
    .await
}

/// Publish and start a one-step agent run in `project`; its step run ID.
async fn agent_step(f: &Fixture, project: &str, agent_name: &str) -> String {
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
        "metadata":{"id":"checks","title":"Checks"},
        "spec":{"steps":[{"id":"check","title":"Check","actor":"agent",
            "agent":{"name": agent_name}}]}});
    let created = f
        .call(
            "POST",
            &format!("/v1/projects/{project}/runbooks"),
            &f.token,
            json!({"source": source.to_string()}),
        )
        .await;
    assert_eq!(created.status, 201, "{}", created.body);
    let rb = created.body["runbook_id"].as_str().unwrap().to_owned();
    let draft = f
        .call(
            "GET",
            &format!("/v1/runbooks/{rb}/draft"),
            &f.token,
            Value::Null,
        )
        .await;
    let etag = draft.headers.get("etag").cloned().unwrap_or_default();
    let published = f
        .request(
            "POST",
            &format!("/v1/runbooks/{rb}/versions"),
            Some(&f.token),
            &[("if-match", &etag)],
            json!({}),
        )
        .await;
    assert_eq!(published.status, 201, "{}", published.body);
    let started = f
        .call(
            "POST",
            &format!("/v1/projects/{project}/executions"),
            &f.token,
            json!({"runbook": rb}),
        )
        .await;
    assert_eq!(started.status, 201, "{}", started.body);
    f.drain().await;
    let exe = started.body["id"].as_str().unwrap();
    let view = f
        .call(
            "GET",
            &format!("/v1/executions/{exe}"),
            &f.token,
            Value::Null,
        )
        .await;
    assert_eq!(view.status, 200, "{}", view.body);
    view.body["steps"][0]["id"].as_str().unwrap().to_owned()
}

async fn ready(f: &Fixture, reg: &Registered) -> Vec<String> {
    let ready = f
        .call(
            "GET",
            &format!(
                "/v1/runner-installs/{}/ready?group={}",
                reg.install, reg.group
            ),
            &reg.directory,
            Value::Null,
        )
        .await;
    assert_eq!(ready.status, 200, "{}", ready.body);
    ready.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|item| item["step_run_id"].as_str().unwrap().to_owned())
        .collect()
}

async fn claim(f: &Fixture, reg: &Registered, sr: &str, agent_name: &str) -> runner_fixture::Reply {
    f.call(
        "POST",
        &format!("/v1/step-runs/{sr}/claim"),
        &reg.claim,
        json!({"session_id": "s1", "actor": {"kind": "agent", "agent_name": agent_name}}),
    )
    .await
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn new_group_is_available_to_all_projects() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let second = project(f, "second").await;
        let group = status(f, &reg).await;
        assert_eq!(group["all_projects"], json!(true), "{group}");
        let listed: Vec<&str> = group["projects"]
            .as_array()
            .unwrap()
            .iter()
            .map(|p| p.as_str().unwrap())
            .collect();
        assert!(listed.contains(&f.project.as_str()), "{group}");
        assert!(listed.contains(&second.as_str()), "{group}");
        // The runner's group registry carries the same view.
        let registry = f
            .call(
                "GET",
                &format!("/v1/runner-installs/{}/groups", reg.install),
                &reg.directory,
                Value::Null,
            )
            .await;
        assert_eq!(registry.status, 200, "{}", registry.body);
        assert_eq!(registry.body["groups"][0]["all_projects"], json!(true));
        // A rejoin under the same group does not change its access.
        let narrowed = set_access(f, &reg, json!({"project_ids": [f.project]})).await;
        assert_eq!(narrowed.status, 204, "{}", narrowed.body);
        let rejoined = f
            .call(
                "POST",
                &format!("/v1/runner-installs/{}/runners", reg.install),
                &reg.join,
                json!({"name": "runner-1", "group_id": reg.group, "group_name": "default", "version": "0.1.1"}),
            )
            .await;
        assert_eq!(rejoined.status, 201, "{}", rejoined.body);
        assert_eq!(status(f, &reg).await["all_projects"], json!(false));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn all_projects_group_claims_any_project() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.heartbeat(&reg).await;
        let second = project(f, "second").await;
        let synced = sync(f, &reg, agent(&reg, &second, "agt_2")).await;
        assert_eq!(synced.status, 204, "{}", synced.body);
        let sr = agent_step(f, &second, "checker-agt_2").await;
        assert_eq!(ready(f, &reg).await, vec![sr.clone()]);
        let claimed = claim(f, &reg, &sr, "checker-agt_2").await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn explicit_list_still_restricts() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let second = project(f, "second").await;
        let set = set_access(f, &reg, json!({"all": false, "project_ids": [f.project]})).await;
        assert_eq!(set.status, 204, "{}", set.body);
        let group = status(f, &reg).await;
        assert_eq!(group["all_projects"], json!(false), "{group}");
        assert_eq!(group["projects"], json!([f.project]));
        let refused = sync(f, &reg, agent(&reg, &second, "agt_2")).await;
        assert_eq!(
            (refused.status, refused.code()),
            (403, "directory.project_not_allowed")
        );
        let allowed = sync(f, &reg, agent(&reg, f.project.as_str(), "agt_1")).await;
        assert_eq!(allowed.status, 204, "{}", allowed.body);
        // Both forms at once, or neither, are refused.
        for body in [
            json!({"all": true, "project_ids": [f.project]}),
            json!({}),
            json!({"all": false}),
        ] {
            let invalid = set_access(f, &reg, body.clone()).await;
            assert_eq!(
                (invalid.status, invalid.code()),
                (422, "request.invalid"),
                "{body}"
            );
        }
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn disabling_a_project_stops_new_claims() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.heartbeat(&reg).await;
        let second = project(f, "second").await;
        let synced = sync(f, &reg, agent(&reg, f.project.as_str(), "agt_1")).await;
        assert_eq!(synced.status, 204, "{}", synced.body);
        let sr = agent_step(f, f.project.as_str(), "checker-agt_1").await;
        assert_eq!(ready(f, &reg).await, vec![sr.clone()]);
        // Turn the runner off for the project: every other project stays on.
        let off = set_access(f, &reg, json!({"all": false, "project_ids": [second]})).await;
        assert_eq!(off.status, 204, "{}", off.body);
        assert!(ready(f, &reg).await.is_empty());
        let refused = claim(f, &reg, &sr, "checker-agt_1").await;
        assert_eq!(refused.code(), "claim.wrong_runner", "{}", refused.body);
        // Turned back on (all projects), the waiting step is claimable.
        let on = set_access(f, &reg, json!({"all": true})).await;
        assert_eq!(on.status, 204, "{}", on.body);
        assert_eq!(ready(f, &reg).await, vec![sr.clone()]);
        let claimed = claim(f, &reg, &sr, "checker-agt_1").await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn org_admin_sets_group_projects_with_mfa() {
    use runbook_core::directory::{
        DirectoryCommit, DirectoryMutation, DirectoryStore, MfaRequirement, OrgRole, OrgSecurity,
    };
    use runbook_store_postgres::PostgresDirectory;
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let path = format!("/v1/orgs/{}/runner/groups/{}/projects", f.org, reg.group);
        // A project admin holding runner:admin is not an org admin.
        let member = f.member("Mo Member", Some("admin")).await;
        let member_pat = f
            .pat(&member, ActorKind::Human, &[Scope::RunnerAdmin])
            .await;
        let refused = f
            .call("PUT", &path, &member_pat, json!({"all": true}))
            .await;
        assert_eq!((refused.status, refused.code()), (403, "auth.forbidden"));
        // An org admin (not the owner) may.
        let admin = f.member("Ada Admin", None).await;
        let directory = PostgresDirectory::new(f.config.database.clone());
        directory
            .commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![DirectoryMutation::SetOrgRole {
                    user_id: admin.clone(),
                    role: OrgRole::Admin,
                }],
            })
            .await
            .unwrap();
        let admin_pat = f.pat(&admin, ActorKind::Human, &[Scope::RunnerAdmin]).await;
        let set = f
            .call(
                "PUT",
                &path,
                &admin_pat,
                json!({"project_ids": [f.project]}),
            )
            .await;
        assert_eq!(set.status, 204, "{}", set.body);
        let set = f.call("PUT", &path, &admin_pat, json!({"all": true})).await;
        assert_eq!(set.status, 204, "{}", set.body);
        let sql = f.sql().await;
        let audit: Vec<(String, bool, String)> = sql
            .client()
            .query(
                "SELECT actor, all_projects, project_ids FROM runbook.runner_group_access_audit \
                 WHERE group_id = $1 ORDER BY id",
                &[&reg.group],
            )
            .await
            .unwrap()
            .iter()
            .map(|row| (row.get(0), row.get(1), row.get(2)))
            .collect();
        assert_eq!(
            audit,
            vec![
                (admin.to_string(), false, json!([f.project]).to_string()),
                (admin.to_string(), true, "[]".to_owned()),
            ]
        );
        // Under an MFA requirement a token issued without a fresh second
        // factor is refused: the route is sensitive.
        assert!(runbook_api::mfa::sensitive("PUT", &path));
        directory
            .commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![DirectoryMutation::SetOrgSecurity {
                    policy: OrgSecurity {
                        require_mfa: MfaRequirement::Admins,
                        ..OrgSecurity::default()
                    },
                    actor: f.user.clone(),
                    occurred_at_ms: now_ms(),
                }],
            })
            .await
            .unwrap();
        let denied = f.call("PUT", &path, &admin_pat, json!({"all": true})).await;
        assert_eq!(
            (denied.status, denied.code()),
            (403, "auth.mfa_token_replacement_required")
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn grant_renewal_refused_after_project_turned_off() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.heartbeat(&reg).await;
        let synced = sync(f, &reg, agent(&reg, f.project.as_str(), "agt_1")).await;
        assert_eq!(synced.status, 204, "{}", synced.body);
        let sr = agent_step(f, f.project.as_str(), "checker-agt_1").await;
        let claimed = claim(f, &reg, &sr, "checker-agt_1").await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        let grant = async || {
            f.call(
                "POST",
                &format!("/v1/step-runs/{sr}/grants"),
                &reg.release,
                json!({"kind": "capability", "claim_id": claimed.body["id"],
                    "generation": claimed.body["generation"], "runner_id": reg.runner}),
            )
            .await
        };
        let first = grant().await;
        assert_eq!(first.status, 200, "{}", first.body);
        // Turned off for the project mid-claim: the running step's next
        // renewal is refused.
        let off = set_access(f, &reg, json!({"project_ids": []})).await;
        assert_eq!(off.status, 204, "{}", off.body);
        let renewal = grant().await;
        assert_eq!(
            (renewal.status, renewal.code()),
            (403, "grant.not_allowed"),
            "{}",
            renewal.body
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn another_orgs_group_is_not_found() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        let sql = f.sql().await;
        sql.client()
            .batch_execute(
                "INSERT INTO runbook.runner_installs (id, org_id, url, version, contract_version, \
                 directory_token_hash, release_token_hash, join_token_hash, created_at_ms) \
                 VALUES ('ri_00000000000000000000000099', 'org_00000000000000000000000099', \
                 'https://other.example', '0.1.0', 2, '\\x01', '\\x02', '\\x03', 0); \
                 INSERT INTO runbook.runner_groups (id, install_id, org_id, name) \
                 VALUES ('rg_00000000000000000000000099', 'ri_00000000000000000000000099', \
                 'org_00000000000000000000000099', 'theirs')",
            )
            .await
            .unwrap();
        let foreign = f
            .call(
                "PUT",
                &format!(
                    "/v1/orgs/{}/runner/groups/rg_00000000000000000000000099/projects",
                    f.org
                ),
                &reg.admin,
                json!({"all": true}),
            )
            .await;
        assert_eq!(foreign.status, 404, "{}", foreign.body);
        let untouched: bool = sql
            .client()
            .query_one(
                "SELECT all_projects FROM runbook.runner_groups WHERE id = 'rg_00000000000000000000000099'",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert!(!untouched);
        let audited: i64 = sql
            .client()
            .query_one(
                "SELECT count(*) FROM runbook.runner_group_access_audit \
                 WHERE group_id = 'rg_00000000000000000000000099'",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        assert_eq!(audited, 0);
    })
    .await;
}
