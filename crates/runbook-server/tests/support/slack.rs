use runbook_core::slack::SlackTransport;

use serde_json::{Value, json};
struct Fake {
    bad: &'static str,
}
impl SlackTransport for Fake {
    async fn post_slack(&self, _: &str, _: &str) -> Result<(), String> {
        unreachable!()
    }
    async fn slack_api(
        &self,
        _: &str,
        method: &str,
        query: &[(&str, &str)],
        _: Option<&Value>,
    ) -> Result<Value, String> {
        let arg = |k: &str| query.iter().find(|(key, _)| *key == k).map(|x| x.1);
        match method {
            "users.list" if self.bad == "rate" => Err("slack_429:27".into()),
            "users.list" if self.bad == "partial" => Ok(json!({"members":[],"has_more":true})),
            "users.list" => Ok(json!({"members":[]})),
            "users.info" => {
                if self.bad == "lookup" {
                    return Err("private".into());
                }
                let mut user = json!({"profile":{"display_name":"Sa\nm"},"id":arg("user"),"team_id":"T1","is_bot":false,"is_restricted":false,"is_ultra_restricted":false,"deleted":false});
                if self.bad == "wrong_team" {
                    user["team_id"] = json!("T2");
                }
                if self.bad == "guest_member" && arg("user") == Some("U3") {
                    user["is_restricted"] = json!(true);
                }
                if self.bad.starts_with("is_") {
                    user[self.bad] = json!(true);
                }
                Ok(json!({"user":user}))
            }
            "conversations.info" => Ok(
                json!({"channel":{"id":"C1","is_ext_shared":self.bad=="shared","is_shared":false,"is_org_shared":false}}),
            ),
            "conversations.members" => Ok(json!({"members":["U2","U3"]})),
            "usergroups.users.list" => {
                Ok(json!({"users":if self.bad=="group"{vec![]}else{vec!["U2"]}}))
            }
            "conversations.replies" => {
                let first = arg("cursor").is_none();
                let items: Vec<Value> = (if first { 1..20 } else { 20..25 })
                    .map(|i| {
                        let author = if i == 24 { "U1" } else { "U2" };
                        json!({"ts":format!("{i}.1"),"user":author,"text":format!("line {i}")})
                    })
                    .collect();
                Ok(
                    json!({"messages":items,"response_metadata":{"next_cursor":if first{"next"}else{""}}}),
                )
            }
            _ => Err("unexpected".into()),
        }
    }
}
#[path = "../../../runbook-store-postgres/tests/support/database.rs"]
mod database;
use futures_util::FutureExt;
use runbook_core::{
    catalog::{CatalogStore, RunbookOrigin, RunbookRecord, TenantScope},
    directory::{DirectoryCommit, DirectoryMutation, DirectoryStore, ProjectRecord},
    publish::{prepare, publish_draft},
    slack_apps::*,
    slack_events::Incoming,
    webhooks::SecretSealer,
};
use runbook_model::RunbookId;
use runbook_server::{
    config::ServerConfig,
    drain::{DrainSettings, Drainer},
};
use runbook_store_postgres::{PostgresDirectory, PostgresExecutionStore, PostgresStore};
use std::{panic::AssertUnwindSafe, time::Duration};

fn scope() -> TenantScope {
    TenantScope {
        org_id: "org_00000000000000000000000001".parse().unwrap(),
        project_id: "prj_00000000000000000000000001".parse().unwrap(),
    }
}
const SPEC: &str = r#"metadata: {id: timed}
spec:
  inputs:
    question: {type: string}
    history: {type: string}
  triggers:
    slack:
      - id: ask
        app: help
        on: [mention, direct_message]
        follow_ups: true
        user_groups: [S1]
        inputs: {question: "${{ message.text }}", history: "${{ message.conversation }}"}
        reply: ok
  steps: [{id: only, title: Only}]
"#;
fn app_actor(user: &runbook_model::UserId) -> SlackAppActor<'_> {
    SlackAppActor { user, session: true }
}
async fn seed(
    db: &database::TestDatabase,
) -> (
    ServerConfig,
    PostgresStore,
    PostgresExecutionStore,
    SlackAppRecord,
) {
    let mut admin = PostgresStore::connect(db.config()).await.unwrap();
    admin.migrate().await.unwrap();
    let directory = PostgresDirectory::new(db.config().clone());
    directory
        .commit(DirectoryCommit {
            org_id: scope().org_id,
            expected_revision: 0,
            mutations: vec![
                DirectoryMutation::CreateOrganization {
                    title: "Org".into(),
                },
                DirectoryMutation::CreateProject(ProjectRecord {
                    id: scope().project_id,
                    org_id: scope().org_id,
                    slug: "api".into(),
                    title: "API".into(),
                }),
            ],
        })
        .await
        .unwrap();
    let store = PostgresExecutionStore::new(db.config().clone(), scope());
    let sealer = runbook_server::webhooks::AeadSealer::new(&[7; 32]);
    let app = SlackAppRecord {
        id: "sla_test".into(),
        org_id: scope().org_id,
        slug: "help".into(),
        name: "Help".into(),
        team_id: "T1".into(),
        api_app_id: "A1".into(),
        bot_user_id: "U1".into(),
        projects: None,
        redact_contacts: true,
        follow_ups: true,
        disabled: false,
        last_event_at_ms: None,
        last_error: None,
    };
    store
        .save(app_actor(&"usr_00000000000000000000000001".parse().unwrap()),
            &app,
            true,
            Some(sealer.seal(&token_context(&app.id), "test").unwrap()),
            Some(sealer.seal(&signing_context(&app.id), "sign").unwrap()),
        )
        .await
        .unwrap();
    let rb: RunbookId = "rb_00000000000000000000000001".parse().unwrap();
    store
        .create_runbook(
            RunbookRecord {
                runbook_id: rb.clone(),
                slug: "timed".into(),
                origin: RunbookOrigin::Ui,
                archived: false,
            },
            SPEC.into(),
        )
        .await
        .unwrap();
    let prepared = prepare(
        "timed",
        SPEC,
        &Default::default(),
        "rbv_00000000000000000000000001".parse().unwrap(),
    )
    .unwrap();
    publish_draft(&store, &store, &rb, 1, prepared)
        .await
        .unwrap();

    let mut config = ServerConfig::new(
        db.config().clone(),
        "https://instance.example",
        "127.0.0.1:0",
    )
    .unwrap();
    config.webhooks.secret_key = Some([7; 32]);
    (config, admin, store, app)
}
fn event(n: usize, thread: usize, mention: bool) -> Incoming {
    Incoming::Message {
        event_id: format!("Ev{n}"),
        stop: false,
        message: Box::new(runbook_engine::SlackMessage {
            channel: "C1".into(),
            channel_kind: "channel".into(),
            user: "U2".into(),
            ts: format!("{n}.1"),
            thread_ts: format!("{thread}.1"),
            mentioned: mention,
            text: format!("private {n}"),
            ..Default::default()
        }),
    }
}
fn worker(config: &ServerConfig) -> Drainer {
    Drainer::new(
        config.clone(),
        DrainSettings {
            batch: 16,
            lease_ms: 30000,
            idle: Duration::from_secs(1),
        },
    )
}
