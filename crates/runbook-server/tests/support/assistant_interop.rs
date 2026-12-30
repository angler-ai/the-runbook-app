//! Signed Core HTTP requests against real runner API, vault and gateway.
use super::*;
#[cfg(assistant_interop)]
use std::{
    fs,
    path::{Path, PathBuf},
    process::Command,
};
#[cfg(assistant_interop)]
struct Runner {
    child: std::process::Child,
    dir: PathBuf,
}
#[cfg(assistant_interop)]
impl Drop for Runner {
    fn drop(&mut self) {
        let _ = fs::write(self.dir.join("finish"), "");
        if self.child.try_wait().ok().flatten().is_none() {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
        let _ = fs::remove_dir_all(&self.dir);
    }
}
#[cfg(assistant_interop)]
impl Runner {
    async fn wait(&mut self, name: &str) {
        tokio::time::timeout(Duration::from_secs(30), async {
            while !self.dir.join(name).exists() {
                assert!(
                    self.child.try_wait().unwrap().is_none(),
                    "runner fixture exited early"
                );
                tokio::time::sleep(Duration::from_millis(30)).await;
            }
        })
        .await
        .expect("runner fixture timed out");
    }
}

#[cfg(assistant_interop)]
#[tokio::test]
#[ignore = "requires owned Postgres database and runner dependencies"]
async fn real_runner() {
    let (_files, auth) = owner_auth("interop");
    with_fixture_config(
        |config| {
            config.runner.private_networks = true;
            config.auth = Some(auth);
        },
        exercise,
    )
    .await;
}

pub(super) fn owner_auth(tag: &str) -> (auth_stub::Files, AuthConfig) {
    let files = auth_stub::Files::new(tag);
    files.put_current_session("owner", "owner", "owner@example.test");
    files.update(|map| {
        let a = map.get_mut("owner").unwrap();
        a["mfa_enrolled"] = json!(true);
        a["mfa_verified_at"] = json!(now_ms());
        a["mfa_method"] = json!("totp");
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    (files, auth)
}
pub(super) async fn bind_owner(f: &Fixture) {
    let directory = PostgresDirectory::new(f.config.database.clone());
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
    assert!(
        f.worker
            .client()
            .auth_child()
            .unwrap()
            .wait_ready(Duration::from_secs(20))
    );
}
#[cfg(assistant_interop)]
async fn exercise(f: &Fixture) {
    bind_owner(f).await;
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let port = listener.local_addr().unwrap().port();
    let reg = f.register_runner(&format!("http://127.0.0.1:{port}")).await;
    f.heartbeat(&reg).await;
    let jwks = f
        .request("GET", "/.well-known/jwks.json", None, &[], Value::Null)
        .await
        .body;
    let dir = std::env::temp_dir().join(format!("runbook-interop-{}", reg.install));
    fs::create_dir(&dir).unwrap();
    drop(listener);
    let mut fixture = Runner {
        child: Command::new("node")
            .current_dir(Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runner"))
            .args([
                "node_modules/vitest/vitest.mjs",
                "run",
                "packages/gateway/test/core-interop.test.ts",
            ])
            .env(
                "RUNNER_TEST_DATABASE_URL",
                std::env::var("DATABASE_URL").unwrap(),
            )
            .env("RUNBOOK_INTEROP_DIR", &dir)
            .env(
                "RUNBOOK_INTEROP_CONFIG",
                json!({"port":port,"orgId":f.org,"installId":reg.install,"jwks":jwks}).to_string(),
            )
            .spawn()
            .unwrap(),
        dir,
    };
    fixture.wait("ready").await;
    let base = format!("/v1/orgs/{}/assistant", f.org);
    let configure = async |budget: f64| {
        let get = browser(f, "owner", "GET", &base, Value::Null).await;
        let mut cfg = get.body;
        cfg["enabled"] = json!(true);
        cfg["runner_id"] = json!(reg.install);
        cfg["runner_group_id"] = json!("rg_default");
        cfg["profile_id"] = json!("fast");
        cfg["user_day_usd"] = json!(budget);
        cfg["summaries"]["enabled"] = json!(true);
        cfg["summaries"]["profile_id"] = json!("fast");
        let res = f
            .request(
                "PUT",
                &base,
                None,
                &[
                    ("cookie", "__Host-runbook.session_token=owner"),
                    ("origin", "https://runbooks.example"),
                    ("x-runbook-csrf", "1"),
                    ("if-match", &get.headers["etag"]),
                ],
                cfg,
            )
            .await;
        assert_eq!(res.status, 200, "{}", res.code());
    };
    configure(5.).await;
    let list = format!("{base}/conversations");
    let chat = browser(f, "owner", "POST", &list, json!({})).await;
    let send = format!("{list}/{}/messages", chat.body["id"].as_str().unwrap());
    let ask = async || {
        browser(
            f,
            "owner",
            "POST",
            &send,
            json!({"text":"List projects","context":{"path":"/home"}}),
        )
        .await
        .body
        .to_string()
    };
    let summaries = format!("/v1/orgs/{}/summaries", f.org);
    let home = json!({"subject":{"kind":"home"}});
    let summarize = async || browser(f, "owner", "POST", &summaries, home.clone()).await;
    let answer = ask().await;
    assert!(
        answer.contains("list_projects")
            && answer.contains("Read the project list.")
            && answer.contains("complete"),
        "{answer}"
    );
    configure(0.000001).await;
    assert!(ask().await.contains("assistant.budget_reached"));
    let refused = summarize().await;
    assert_eq!(
        (refused.status, refused.code()),
        (429, "assistant.budget_reached")
    );
    assert_eq!(refused.body["budget"], "assistant_user:day");
    configure(5.).await;
    fs::write(fixture.dir.join("drop"), "").unwrap();
    assert!(ask().await.contains("assistant.model_failed"));
    let db = f.sql().await;
    let sql = db.client();
    let count = async || {
        sql.query_one(
            "SELECT count(*) FROM runbook.analytics_cost WHERE source='assistant'",
            &[],
        )
        .await
        .unwrap()
        .get::<_, i64>(0)
    };
    assert_eq!(count().await, 2);
    let missing = "bbbbbbbb-dddd-4444-aaaa-eeeeeeeeeeee";
    let store = runbook_store_postgres::assistant::Store {
        config: f.config.database.clone(),
        org: f.org.to_string(),
        user: f.user.to_string(),
        id: String::new(),
    };
    store
        .record_call(missing, &reg.install, "rg_default", "", "assistant")
        .await
        .unwrap();
    sql.execute(
        "UPDATE runbook.assistant_call SET dispatched=now()-interval '16 minutes' WHERE id=$1",
        &[&missing],
    )
    .await
    .unwrap();
    sql.batch_execute("UPDATE runbook.assistant_call SET retry_at=now() WHERE outcome IS NULL")
        .await
        .unwrap();
    let backends = runbook_server::backends::PostgresBackends::new(
        &f.config,
        std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
        None,
    );
    runbook_server::sweep_assistant_calls(&backends).await;
    assert_eq!(count().await, 3);
    assert!(sql.query_one("SELECT outcome->>'status'='released' AND (outcome->>'cost_usd')::numeric=0 FROM runbook.assistant_call WHERE id=$1",&[&missing]).await.unwrap().get::<_,bool>(0));
    fs::remove_file(fixture.dir.join("drop")).unwrap();
    let written = summarize().await;
    assert_eq!(written.status, 200, "{}", written.body);
    assert_eq!(written.body["text"], "Two runs need you.");
    assert_eq!(written.body["model"], "claude-opus-5-6");
    assert!(written.body["cost_usd"].as_f64().unwrap() > 0.);
    assert_eq!(summarize().await.body["cached"], true);
    fs::write(fixture.dir.join("disable"), "").unwrap();
    fixture.wait("disabled").await;
    assert!(ask().await.contains("assistant.profile_unavailable"));
    fs::write(fixture.dir.join("finish"), "").unwrap();
    assert!(fixture.child.wait().unwrap().success());
}
