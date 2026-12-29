include!("support/slack.rs");

#[derive(Default)]
struct Slack {
    reacted: std::cell::RefCell<Vec<String>>,
    status: std::cell::RefCell<Vec<String>>,
    posts: std::cell::RefCell<Vec<Value>>,
    reject: bool,
    reject_rich: bool,
    legacy_eyes: bool,
    timeout_status: bool,
    status_error: &'static str,
    lose_ack: std::cell::Cell<bool>,
    clear_error: std::cell::Cell<&'static str>,
    block_error: std::cell::Cell<&'static str>,
    calls: std::cell::RefCell<Vec<String>>,
    error: std::cell::Cell<&'static str>,
}
impl SlackTransport for Slack {
    async fn post_slack(&self, _: &str, _: &str) -> Result<(), String> {
        unreachable!()
    }
    async fn slack_api(
        &self,
        t: &str,
        m: &str,
        q: &[(&str, &str)],
        v: Option<&Value>,
    ) -> Result<Value, String> {
        self.calls
            .borrow_mut()
            .push(if m == "agents.sessions.setStatus" {
                v.unwrap()["status"].as_str().unwrap().into()
            } else {
                m.into()
            });
        match m {
            "agents.sessions.setStatus" => {
                let v = v.unwrap();
                assert_eq!(v["channel_id"], "C1");
                if v["status"] == "active" && !self.clear_error.get().is_empty() {
                    return Err(self.clear_error.get().into());
                }
                if v["status"] != "active" && self.timeout_status {
                    return Err("slack_unreachable".into());
                }
                if !self.status_error.is_empty() {
                    return Err(self.status_error.into());
                }
                if self.reject {
                    return Err("slack_missing_scope".into());
                }
                self.status
                    .borrow_mut()
                    .push(v["status"].as_str().unwrap().into());
            }
            "reactions.add" | "reactions.remove" => {
                let v = v.unwrap();
                assert_eq!(
                    v["name"],
                    if self.legacy_eyes {
                        "eyes"
                    } else {
                        "robot_face"
                    }
                );
                self.status.borrow_mut().push(m.into());
                self.reacted
                    .borrow_mut()
                    .push(v["timestamp"].as_str().unwrap().into());
            }
            "chat.postMessage" => {
                if self.reject_rich && v.unwrap()["blocks"][0]["type"] == "markdown" {
                    return Err("slack_msg_blocks_too_long".into());
                }
                if v.unwrap().get("blocks").is_some() && !self.block_error.get().is_empty() {
                    return Err(self.block_error.get().into());
                }
                let err = self.error.get();
                if !err.is_empty() {
                    return Err(err.into());
                }
                self.posts.borrow_mut().push(v.unwrap().clone());
                if self.lose_ack.replace(false) {
                    return Err("slack_unreachable".into());
                }
                return Ok(json!({"ts":"99.1"}));
            }
            "conversations.replies" => {
                // Slack markdown blocks “ignore block_id and don't retain it”.
                if !q.contains(&("include_all_metadata", "true")) {
                    let messages: Vec<_> = self.posts.borrow().iter().enumerate().map(|(i, post)| {
                        json!({"user":"U1","ts":format!("99.{i}"),"text":post["text"]})
                    }).collect();
                    return Ok(json!({"messages":messages}));
                }
                let messages: Vec<_> = self
                    .posts
                    .borrow()
                    .iter()
                    .map(|m| {
                        if m["metadata"].is_null() {
                            m.clone()
                        } else {
                            json!({"metadata":m["metadata"]})
                        }
                    })
                    .collect();
                return Ok(json!({"messages":messages}));
            }
            _ => return Fake { bad: "" }.slack_api(t, m, q, v).await,
        }
        Ok(json!({}))
    }
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn queued_indicator_always_reacts_and_clears_on_delete() {
    for reject in [true, false] {
        let mut db = database::TestDatabase::create_from_env().await.unwrap();
        let result = AssertUnwindSafe(async {
            let (config, admin, store, app) = seed(&db).await;
            let mut d = worker(&config);
            let http = Slack {
                reject,
                ..Default::default()
            };
            store.accept(&app, event(1, 1, true)).await.unwrap();
            d.slack_reply_pass_with(&http).await.unwrap();
            store
                .accept(
                    &app,
                    Incoming::Delete {
                        channel: "C1".into(),
                        ts: "1.1".into(),
                    },
                )
                .await
                .unwrap();
            admin
                .client()
                .batch_execute("UPDATE runbook.slack_reply SET due=0")
                .await
                .unwrap();
            d.slack_reply_pass_with(&http).await.unwrap();
            assert_eq!(
                *http.status.borrow(),
                if reject {
                    vec!["reactions.add"]
                } else {
                    vec!["processing", "reactions.add", "active"]
                }
            );
            assert!(http.posts.borrow().is_empty());
        })
        .catch_unwind()
        .await;
        db.finish(result).await;
    }
}
#[tokio::test]
#[ignore = "private Postgres"]
async fn a_reply_marks_the_main_message_unless_the_status_is_refused() {
    for reject in [true, false] {
        let mut db = database::TestDatabase::create_from_env().await.unwrap();
        let result = AssertUnwindSafe(async {
            let (config, admin, store, app) = seed(&db).await;
            let mut d = worker(&config);
            let http = Slack {
                reject,
                ..Default::default()
            };
            // A mention inside a thread that someone else started.
            store.accept(&app, event(2, 1, true)).await.unwrap();
            d.slack_reply_pass_with(&http).await.unwrap();
            let ts = "2.1".into();
            let channel = "C1".into();
            store
                .accept(&app, Incoming::Delete { channel, ts })
                .await
                .unwrap();
            for _ in 0..2 {
                admin
                    .client()
                    .batch_execute("UPDATE runbook.slack_reply SET due=0")
                    .await
                    .unwrap();
                d.slack_reply_pass_with(&http).await.unwrap();
            }
            if reject {
                assert_eq!(*http.reacted.borrow(), ["2.1", "2.1"]);
                assert_eq!(*http.status.borrow(), ["reactions.add", "reactions.remove"]);
            } else {
                assert_eq!(*http.reacted.borrow(), ["1.1"]);
                assert_eq!(
                    *http.status.borrow(),
                    ["processing", "reactions.add", "active"]
                );
            }
        })
        .catch_unwind()
        .await;
        db.finish(result).await;
    }
}
#[tokio::test]
#[ignore = "private Postgres"]
async fn cancellation_is_delivered_once_after_lost_ack() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_delivery(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn check_delivery(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    let mut d = worker(&config);
    let mut other = worker(&config);
    let http = Slack::default();
    store.accept(&app, event(1, 1, true)).await.unwrap();
    d.slack_reply_pass_with(&http).await.unwrap();
    d.slack_pass_with(&http).await.unwrap();
    let stop=runbook_core::slack_events::parse(&app,&json!({"type":"event_callback","event_id":"EvStop","event":{"type":"agent_session_stopped","thread_ts":"1.1","event_ts":"2.1","user":"U2","channel":"C1"}})).unwrap();
    store.accept(&app, stop).await.unwrap();
    assert_eq!(d.slack_pass_with(&http).await.unwrap().cancelled, 1);
    let c = admin.client();
    c.batch_execute("UPDATE runbook.slack_reply SET due=0")
        .await
        .unwrap();
    store.accept(&app, event(3, 1, true)).await.unwrap();
    assert_eq!(other.slack_pass_with(&http).await.unwrap().started, 0);
    http.error.set("slack_429:28");
    d.slack_reply_pass_with(&http).await.unwrap();
    let delayed=c.query_one("SELECT due-floor(extract(epoch FROM clock_timestamp())*1000)::bigint FROM runbook.slack_reply WHERE seq=1",&[]).await.unwrap().get::<_,i64>(0);
    assert!(delayed > 25000);
    assert!(!http.calls.borrow().iter().any(|s| s == "active"));
    http.error.set("");
    c.batch_execute("UPDATE runbook.slack_reply SET due=0 WHERE seq=1")
        .await
        .unwrap();
    let (a, b) = tokio::join!(
        d.slack_reply_pass_with(&http),
        other.slack_reply_pass_with(&http)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(http.posts.borrow().len(), 1);
    assert!(
        http.posts.borrow()[0]["text"]
            .as_str()
            .unwrap()
            .starts_with("Stopped.")
    );
    // Simulate a pre-upgrade bot post with only the original section marker.
    let marker = http.posts.borrow()[0]["client_msg_id"].clone();
    http.posts.borrow_mut()[0] = json!({"blocks":[{"block_id":marker}]});
    c.batch_execute(
        "UPDATE runbook.slack_reply SET due=0,done=false,part=0,progress=(progress::jsonb-'delivered'-'rich'-'sections')::text,uncertain=true WHERE seq=1",
    )
    .await
    .unwrap();
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(http.posts.borrow().len(), 1);
    assert!(http.status.borrow().iter().any(|entry| entry == "active"));
    assert!(
        !http
            .status
            .borrow()
            .iter()
            .any(|entry| entry == "reactions.remove")
    );
    assert_eq!(other.slack_pass_with(&http).await.unwrap().started, 1);
    for (code, want) in [
        ("slack_token_revoked", SlackAppError::TokenRevoked),
        ("slack_not_in_channel", SlackAppError::NotInChannel),
        ("slack_is_archived", SlackAppError::ChannelNotFound),
        ("slack_thread_not_found", SlackAppError::ChannelNotFound),
    ] {
        http.error.set(code);
        c.batch_execute("UPDATE runbook.slack_reply SET due=0,done=false,part=0,progress=(progress::jsonb-'delivered')::text,uncertain=false,failed=false WHERE seq=1").await.unwrap();
        assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().dropped, 1);
        assert_eq!(
            store.get(&app.id).await.unwrap().unwrap().last_error,
            Some(want)
        );
        assert!(
            c.query_one(
                "SELECT done AND failed FROM runbook.slack_reply WHERE seq=1",
                &[]
            )
            .await
            .unwrap()
            .get::<_, bool>(0)
        );
    }
}

async fn republish(store: &PostgresExecutionStore, spec: &str) {
    let rb = "rb_00000000000000000000000001".parse().unwrap();
    store.save_draft(&rb, 1, spec.to_string()).await.unwrap();
    let prepared = prepare(
        "timed",
        spec,
        &Default::default(),
        "rbv_00000000000000000000000002".parse().unwrap(),
    )
    .unwrap();
    publish_draft(store, store, &rb, 2, prepared).await.unwrap();
}
#[tokio::test]
#[ignore = "private Postgres"]
async fn successful_reply_and_feedback_are_unique() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_success(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn check_success(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    republish(
        &store,
        &SPEC.replace("title: Only", "title: Only, if: '${{ false }}'"),
    )
    .await;
    let mut d = worker(&config);
    let http = Slack::default();
    store.interaction(&app.id, None).await.unwrap();
    store.accept(&app, event(1, 1, true)).await.unwrap();
    assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
    Box::pin(d.drain_once()).await.unwrap();
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(http.posts.borrow().len(), 1);
    let id = http.posts.borrow()[0]["blocks"][1]["elements"][0]["value"]
        .as_str()
        .unwrap()
        .parse::<runbook_model::ExecutionId>()
        .unwrap();
    assert_eq!(http.posts.borrow()[0]["text"], "ok");
    assert_eq!(http.posts.borrow()[0]["blocks"][0]["type"], "markdown");
    assert_eq!(
        http.posts.borrow()[0]["metadata"]["event_type"],
        "runbook_reply"
    );
    for (app_id, positive) in [("other", false), (&*app.id, true), (&*app.id, false)] {
        assert_eq!(
            store
                .interaction(
                    app_id,
                    Some(Feedback {
                        user: "U5",
                        channel: "C1",
                        execution: id.clone(),
                        positive
                    })
                )
                .await
                .unwrap(),
            app_id == app.id
        );
    }
    assert_eq!(
        store.slack_feedback(&id).await.unwrap(),
        runbook_model::SlackFeedback::counts(0, 1)
    );
    let c = admin.client();
    store.purge_slack().await.unwrap();
    assert_eq!(
        store.slack_feedback(&id).await.unwrap(),
        runbook_model::SlackFeedback::counts(0, 1)
    );
    store.accept(&app, event(2, 1, false)).await.unwrap();
    c.batch_execute("UPDATE runbook.slack_message SET not_before=0")
        .await
        .unwrap();
    assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(
        *http.status.borrow(),
        ["processing", "reactions.add", "active"]
    );
    c.batch_execute("UPDATE runbook.slack_message SET received=0 WHERE seq=1")
        .await
        .unwrap();
    store.purge_slack().await.unwrap();
    assert_eq!(
        store.slack_feedback(&id).await.unwrap(),
        runbook_model::SlackFeedback::counts(0, 0)
    );
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn removing_an_app_still_clears_its_indicator() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async  {
        let (config, admin, store, app) = seed(&db).await;
        let mut d = worker(&config);
        let http = Slack::default();
        store.accept(&app, event(1, 1, true)).await.unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        admin.client().batch_execute("UPDATE runbook.slack_reply SET due=0,progress=jsonb_set(progress::jsonb,'{refreshed}','0')::text").await.unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        republish(
            &store,
            "metadata: {id: timed}\nspec: {steps: [{id: only, title: Only}]}\n",
        )
        .await;
        assert!(store.delete(app_actor(&"usr_00000000000000000000000001".parse().unwrap()), &app.id).await.unwrap().is_empty());
        d.slack_reply_pass_with(&http).await.unwrap();
        assert_eq!(
            *http.status.borrow(),
            [
                "processing",
                "reactions.add",
                "processing",
                "active"
            ]
        );
        assert!(
            admin
                .client()
                .query_one(
                    "SELECT done AND cleanup_token IS NULL FROM runbook.slack_reply",
                    &[]
                )
                .await
                .unwrap()
                .get::<_, bool>(0)
        );
    }).catch_unwind().await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn approvals_suspend_and_use_buttons_only_after_interaction() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_gate(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn check_gate(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    let team: runbook_model::TeamId = "team_00000000000000000000000001".parse().unwrap();
    PostgresDirectory::new(db.config().clone())
        .commit(DirectoryCommit {
            org_id: scope().org_id,
            expected_revision: 1,
            mutations: vec![DirectoryMutation::CreateTeam(
                runbook_core::directory::TeamRecord {
                    id: team.clone(),
                    org_id: scope().org_id,
                    slug: "oncall".into(),
                    title: "Oncall".into(),
                },
            )],
        })
        .await
        .unwrap();
    let rb = "rb_00000000000000000000000001".parse().unwrap();
    let spec = SPEC
        .replace(
            "title: Only",
            "approval: {prompt: Go?, options: [keep], approvers: {teams: [oncall]}, min: 1}",
        )
        .replace("Go?", "\"Go?\"");
    store.save_draft(&rb, 1, spec.clone()).await.unwrap();
    let context = runbook_spec::CompileContext {
        teams: [("oncall".into(), team)].into(),
        ..Default::default()
    };
    let prepared = prepare(
        "timed",
        &spec,
        &context,
        "rbv_00000000000000000000000002".parse().unwrap(),
    )
    .unwrap();
    publish_draft(&store, &store, &rb, 2, prepared)
        .await
        .unwrap();
    let mut d = worker(&config);
    let http = Slack::default();
    for n in 1..=2 {
        if n == 2 {
            store.interaction(&app.id, None).await.unwrap();
        }
        store.accept(&app, event(n, n, true)).await.unwrap();
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        for _ in 0..3 {
            Box::pin(d.drain_once()).await.unwrap();
        }
        admin
            .client()
            .batch_execute("UPDATE runbook.slack_reply SET due=0")
            .await
            .unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        assert_eq!(http.status.borrow().last().unwrap(), "suspended");
        assert_eq!(http.posts.borrow().len(), n);
        assert_eq!(
            http.posts.borrow()[n - 1]["blocks"][1]["elements"][0]["action_id"].is_string(),
            n == 2
        );
    }
}

async fn finished(db: &database::TestDatabase) -> (Drainer, PostgresStore) {
    let (config, admin, store, app) = seed(db).await;
    republish(
        &store,
        &SPEC.replace("title: Only", "title: Only, if: '${{ false }}'"),
    )
    .await;
    let mut d = worker(&config);
    store.accept(&app, event(1, 1, true)).await.unwrap();
    assert_eq!(
        d.slack_pass_with(&Slack::default()).await.unwrap().started,
        1
    );
    Box::pin(d.drain_once()).await.unwrap();
    (d, admin)
}

async fn wake(admin: &PostgresStore) {
    admin
        .client()
        .batch_execute("UPDATE runbook.slack_reply SET due=0")
        .await
        .unwrap();
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn outage_is_bounded_by_elapsed_time_and_honors_retry_after() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(outage(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn outage(db: &database::TestDatabase) {
    let (mut d, admin) = finished(db).await;
    let http = Slack::default();
    http.error.set("slack_429:400");
    assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().dropped, 0);
    let c = admin.client();
    let delay=c.query_one("SELECT due-floor(extract(epoch FROM clock_timestamp())*1000)::bigint FROM runbook.slack_reply",&[]).await.unwrap().get::<_,i64>(0);
    assert!((395000..=400000).contains(&delay));
    http.error.set("slack_unreachable");
    for _ in 0..8 {
        wake(&admin).await;
        assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().dropped, 0);
    }
    assert!(!http.calls.borrow().iter().any(|s| s == "active"));
    let attempts = http
        .calls
        .borrow()
        .iter()
        .filter(|s| *s == "chat.postMessage")
        .count();
    assert_eq!(attempts, 9);
    let delay = c.query_one("SELECT due-floor(extract(epoch FROM clock_timestamp())*1000)::bigint FROM runbook.slack_reply",&[]).await.unwrap().get::<_,i64>(0);
    assert!((55000..=60000).contains(&delay));
    // A successful indicator refresh resets backoff without extending the deadline.
    c.batch_execute("UPDATE runbook.slack_reply SET due=0,progress=jsonb_set(progress::jsonb,'{refreshed}','0')::text").await.unwrap();
    http.error.set("slack_429:9999");
    let since = || {
        c.query_one(
            "SELECT (progress::jsonb->>'retry_since')::bigint FROM runbook.slack_reply",
            &[],
        )
    };
    let first = since().await.unwrap().get::<_, i64>(0);
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(since().await.unwrap().get::<_, i64>(0), first);
    assert!(
        c.query_one(
            "SELECT due=$1 AND (progress::jsonb->>'attempts')::int=1 FROM runbook.slack_reply",
            &[&(first + 900000)]
        )
        .await
        .unwrap()
        .get::<_, bool>(0)
    );
    c.batch_execute("UPDATE runbook.slack_reply SET due=0,progress=jsonb_set(progress::jsonb,'{retry_since}','1')::text").await.unwrap();
    assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().dropped, 1);
    assert_eq!(
        http.calls
            .borrow()
            .iter()
            .filter(|s| *s == "chat.postMessage")
            .count(),
        attempts + 1
    );
    assert_eq!(http.calls.borrow().last().unwrap(), "active");
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn indicator_cleanup_survives_uncertain_status_and_does_not_lose_delivery() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(cleanup(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn cleanup(db: &database::TestDatabase) {
    let (mut d, admin) = finished(db).await;
    let http = Slack {
        timeout_status: true,
        ..Default::default()
    };
    http.clear_error.set("slack_unreachable");
    d.slack_reply_pass_with(&http).await.unwrap();
    let calls = http.calls.borrow().clone();
    assert!(calls.starts_with(&[
        "processing".into(),
        "reactions.add".into(),
        "chat.postMessage".into()
    ]));
    assert!(!calls.iter().any(|s| s == "reactions.remove"));
    assert!(calls.iter().any(|s| s == "active"));
    let c = admin.client();
    assert!(
        c.query_one(
            "SELECT NOT done AND NOT failed AND part=1 FROM runbook.slack_reply",
            &[]
        )
        .await
        .unwrap()
        .get::<_, bool>(0)
    );
    wake(&admin).await;
    http.clear_error.set("slack_token_revoked");
    let stats = d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!((stats.dropped, stats.delivered), (0, 1));
    assert!(
        c.query_one(
            "SELECT done AND NOT failed AND part=1 FROM runbook.slack_reply",
            &[]
        )
        .await
        .unwrap()
        .get::<_, bool>(0)
    );
    assert_eq!(http.posts.borrow().len(), 1);
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn malformed_blocks_get_one_plain_run_link() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(plain(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn plain(db: &database::TestDatabase) {
    let (mut d, _admin) = finished(db).await;
    let http = Slack::default();
    http.block_error.set("slack_new_format_rejection");
    assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().delivered, 1);
    assert_eq!(
        http.calls
            .borrow()
            .iter()
            .filter(|s| *s == "chat.postMessage")
            .count(),
        3
    );
    let posts = http.posts.borrow();
    assert_eq!(posts.len(), 1);
    assert!(posts[0].get("blocks").is_none());
    assert!(
        posts[0]["text"]
            .as_str()
            .unwrap()
            .contains("https://instance.example/x/exe_")
    );
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn rejection_of_plain_fallback_stops_immediately() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (mut d, _admin) = finished(&db).await;
        let http = Slack::default();
        http.block_error.set("slack_msg_too_long");
        http.error.set("slack_invalid_arguments");
        assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().dropped, 1);
        assert_eq!(
            http.calls
                .borrow()
                .iter()
                .filter(|s| *s == "chat.postMessage")
                .count(),
            3
        );
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn unchanged_active_runs_need_no_replay_but_refresh_indicators() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(polling(&db)).catch_unwind().await;
    db.finish(result).await;
}
async fn polling(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    let c = admin.client();
    let mut d = worker(&config);
    let http = Slack::default();
    for batch in 0..5 {
        for i in 1..=10 {
            let n = batch * 10 + i;
            store.accept(&app, event(n, n, true)).await.unwrap();
        }
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 10);
        d.slack_reply_pass_with(&http).await.unwrap();
        assert_eq!(c.query_one("SELECT count(*) FROM runbook.slack_reply WHERE (progress::jsonb->>'sequence')::bigint=0 AND progress::jsonb->>'retry_since' IS NULL",&[]).await.unwrap().get::<_,i64>(0),10);
        for _ in 0..10 {
            Box::pin(d.drain_once()).await.unwrap();
            if c.query_one(
                "SELECT count(*) FROM runbook.execution WHERE status='queued'",
                &[],
            )
            .await
            .unwrap()
            .get::<_, i64>(0)
                == 0
            {
                break;
            }
        }
        wake(&admin).await;
        c.batch_execute("UPDATE runbook.slack_message SET started_at=0")
            .await
            .unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
    }
    assert_eq!(
        c.query_one(
            "SELECT count(*) FROM runbook.execution WHERE status='running'",
            &[]
        )
        .await
        .unwrap()
        .get::<_, i64>(0),
        50
    );
    assert_eq!(http.status.borrow().len(), 100);
    wake(&admin).await;
    let generations = || {
        c.query_one(
            "SELECT sum(generation)::bigint FROM runbook.slack_reply",
            &[],
        )
    };
    let before = generations().await.unwrap().get::<_, i64>(0);
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(generations().await.unwrap().get::<_, i64>(0), before);
    c.batch_execute("UPDATE runbook.slack_reply SET progress=jsonb_set(progress::jsonb,'{refreshed}','0')::text WHERE seq=1").await.unwrap();
    d.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(http.status.borrow().len(), 101);
}

// The browser passes the saved draft to this test. It also runs on its own
// against the checked-in copy when the PostgreSQL suite runs.
#[tokio::test]
#[ignore = "private Postgres"]
async fn browser_slack_agent_mention() {
    use runbook_core::{
        actor::{ActorPrincipal, begin_actor},
        claims::{claim_step, report_step},
    };
    use runbook_model::{ActorRef, ClaimRequest, ExecutionId, ReportRequest, ReportStatus};

    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        let directory = PostgresDirectory::new(db.config().clone());
        let sample = include_str!("../../../scripts/dev/review-runbooks/slack-agent.yaml");
        let draft = std::env::var("SLACK_BROWSER_DRAFT").unwrap_or_else(|_| sample.into());
        assert_eq!(draft, sample);
        // Use the fixture's slug and let a local agent claim the two tasks
        // without installing a runner. Keep every expression and output.
        let source = draft
            .replace("id: slack-agent", "id: timed")
            .replace("      agent: { name: quick-help }\n", "")
            .replace("      agent: { name: research }\n", "");
        republish(&store, &source).await;
        let http = Slack::default();
        let mut d = worker(&config);
        let mention = || {
            runbook_core::slack_events::parse(
                &app,
                &json!({"type":"event_callback","event_id":"Ev1","event":{
                    "type":"app_mention","ts":"1.1","user":"U2","channel":"C1",
                    "text":"<@U1> What is a rollback?"
                }}),
            )
            .unwrap()
        };
        assert!(store.accept(&app, mention()).await.unwrap());
        assert!(!store.accept(&app, mention()).await.unwrap());
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        // The Slack pass enqueues the run. Drain it to open the first claim.
        Box::pin(d.drain_once()).await.unwrap();
        let id: ExecutionId = admin
            .client()
            .query_one("SELECT active_execution FROM runbook.slack_thread", &[])
            .await
            .unwrap()
            .get::<_, &str>(0)
            .parse()
            .unwrap();
        let agent = ActorPrincipal {
            principal: "service:runner".into(),
            actor: ActorRef::Agent {
                principal_id: "runner".into(),
                session_id: "s1".into(),
                name: "quick-help".into(),
                model: None,
                service_attribution: None,
            },
            credential_ref: "svc-1".into(),
        };
        let work = begin_actor(&store, &directory, scope(), &id).await.unwrap();
        assert_eq!(work.record.context.inputs["follow_up"], false);
        let step = work.runtime.state.steps[0].id.clone().unwrap();
        let claim = claim_step(
            work,
            &agent,
            &step,
            &ClaimRequest {
                take_over: false,
                session_id: "s1".into(),
                actor: None,
            },
            "clm_00000000000000000000000001".parse().unwrap(),
            None,
        )
        .await
        .unwrap();
        // Even an incorrect silence decision must produce a real reply.
        let work = begin_actor(&store, &directory, scope(), &id).await.unwrap();
        report_step(
            work,
            &agent,
            &ReportRequest {
                step_run_id: step,
                claim,
                status: ReportStatus::Succeeded,
                verdict: None,
                outputs: [("action".into(), json!("none"))].into(),
                summary: None,
                evidence: vec![],
                logs: vec![],
                cost: None,
            },
            None,
        )
        .await
        .unwrap();
        Box::pin(d.drain_once()).await.unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        let posts = http.posts.borrow();
        assert_eq!(posts.len(), 1);
        assert_eq!(posts[0]["thread_ts"], "1.1");
        assert_eq!(posts[0]["text"], "Could you rephrase your question?");
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn status_channel_errors_fall_back_but_invalid_credentials_stop_delivery() {
    for error in [
        "slack_channel_not_found",
        "slack_not_in_channel",
        "slack_token_revoked",
        "slack_invalid_auth",
    ] {
        let mut db = database::TestDatabase::create_from_env().await.unwrap();
        let result = AssertUnwindSafe(async {
            let (mut d, _admin) = Box::pin(finished(&db)).await;
            let http = Slack {
                status_error: error,
                ..Default::default()
            };
            let stats = d.slack_reply_pass_with(&http).await.unwrap();
            if error.ends_with("channel") || error.ends_with("not_found") {
                assert_eq!((stats.dropped, stats.delivered), (0, 1));
                assert_eq!(*http.status.borrow(), ["reactions.add"]);
                assert_eq!(http.posts.borrow()[0]["text"], "ok");
            } else {
                assert_eq!(stats.dropped, 1);
                assert!(http.posts.borrow().is_empty());
            }
        })
        .catch_unwind()
        .await;
        db.finish(result).await;
    }
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn delayed_mention_notifies_once_across_workers_and_still_answers() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(Box::pin(delayed(&db)))
        .catch_unwind()
        .await;
    db.finish(result).await;
}
async fn delayed(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    republish(
        &store,
        &SPEC.replace("title: Only", "title: Only, if: '${{ false }}'"),
    )
    .await;
    let mut first = worker(&config);
    let mut second = worker(&config);
    let http = Slack::default();
    store.accept(&app, event(1, 1, true)).await.unwrap();
    assert_eq!(first.slack_pass_with(&http).await.unwrap().started, 1);
    store.accept(&app, event(2, 1, true)).await.unwrap();
    first.slack_reply_pass_with(&http).await.unwrap();
    assert!(http.posts.borrow().is_empty());
    let c = admin.client();
    let earlier: String = c
        .query_one(
            "SELECT execution_id FROM runbook.slack_message WHERE seq=1",
            &[],
        )
        .await
        .unwrap()
        .get(0);
    c.batch_execute("UPDATE runbook.slack_message SET received=received-600000 WHERE seq=2")
        .await
        .unwrap();
    wake(&admin).await;
    http.lose_ack.set(true);
    let (a, b) = tokio::join!(
        first.slack_reply_pass_with(&http),
        second.slack_reply_pass_with(&http)
    );
    a.unwrap();
    b.unwrap();
    assert_eq!(http.posts.borrow().len(), 1);
    let mut restarted = worker(&config);
    for _ in 0..2 {
        wake(&admin).await;
        restarted.slack_reply_pass_with(&http).await.unwrap();
    }
    assert_eq!(http.posts.borrow().len(), 1);
    let text = http.posts.borrow()[0]["text"].as_str().unwrap().to_string();
    assert!(text.contains("waiting") && text.contains(&earlier));
    assert_eq!(http.status.borrow().last().unwrap(), "active");
    Box::pin(restarted.drain_once()).await.unwrap();
    wake(&admin).await;
    restarted.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(restarted.slack_pass_with(&http).await.unwrap().started, 1);
    Box::pin(restarted.drain_once()).await.unwrap();
    wake(&admin).await;
    restarted.slack_reply_pass_with(&http).await.unwrap();
    assert_eq!(
        http.posts
            .borrow()
            .iter()
            .map(|post| post["text"].clone())
            .collect::<Vec<_>>(),
        [json!(text), json!("ok"), json!("ok")]
    );
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn waiting_notice_does_not_link_to_a_silent_follow_up() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(Box::pin(async {
        let (config, admin, store, app) = seed(&db).await;
        republish(
            &store,
            &SPEC.replace("title: Only", "title: Only, if: '${{ false }}'"),
        )
        .await;
        let mut d = worker(&config);
        let http = Slack::default();
        store.accept(&app, event(1, 1, true)).await.unwrap();
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        Box::pin(d.drain_once()).await.unwrap();
        d.slack_reply_pass_with(&http).await.unwrap();
        assert_eq!(http.posts.borrow().len(), 1);
        store.accept(&app, event(2, 1, false)).await.unwrap();
        admin
            .client()
            .batch_execute("UPDATE runbook.slack_message SET not_before=0")
            .await
            .unwrap();
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        store.accept(&app, event(3, 1, true)).await.unwrap();
        admin
            .client()
            .batch_execute("UPDATE runbook.slack_message SET received=received-600000 WHERE seq=3")
            .await
            .unwrap();
        http.block_error.set("slack_invalid_blocks");
        d.slack_reply_pass_with(&http).await.unwrap();
        assert_eq!(http.posts.borrow().len(), 2);
        assert_eq!(
            http.posts.borrow()[1]["text"],
            "I’m waiting for the earlier request to finish."
        );
    }))
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn metadata_reconciles_all_formats_after_lost_ack() {
    for mode in ["markdown", "section", "plain"] {
        let mut db = database::TestDatabase::create_from_env().await.unwrap();
        let result = AssertUnwindSafe(async {
            let (mut d, admin) = finished(&db).await;
            let http = Slack {
                reject_rich: mode == "section",
                ..Default::default()
            };
            if mode == "plain" {
                http.block_error.set("slack_invalid_blocks");
            }
            http.lose_ack.set(true);
            d.slack_reply_pass_with(&http).await.unwrap();
            let progress: String = admin
                .client()
                .query_one("SELECT progress FROM runbook.slack_reply", &[])
                .await
                .unwrap()
                .get(0);
            let saved: Value = serde_json::from_str(&progress).unwrap();
            assert_eq!(saved["plain"], mode == "plain");
            assert_eq!(saved["sections"], mode != "markdown");
            assert_eq!(saved["rich"], true);
            let post = http.posts.borrow()[0].clone();
            assert_eq!(
                post["metadata"]["event_payload"]["id"],
                post["client_msg_id"]
            );
            assert_eq!(post["blocks"][0]["type"].as_str().unwrap_or("plain"), mode);
            if mode == "section" {
                assert_eq!(post["blocks"][0]["block_id"], post["client_msg_id"]);
            }
            wake(&admin).await;
            assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().delivered, 1);
            assert_eq!(http.posts.borrow().len(), 1);
        })
        .catch_unwind()
        .await;
        db.finish(result).await;
    }
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn old_partial_answer_finishes_with_original_boundaries() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let check = async {
        let (config, admin, store, app) = seed(&db).await;
        let text = format!("{} tail", "item ".repeat(900));
        let old = runbook_core::slack_format::slack_messages(&text, "", true);
        assert_eq!(old.len(), 2);
        republish(
            &store,
            &SPEC
                .replace("title: Only", "title: Only, if: '${{ false }}'")
                .replace("reply: ok", &format!("reply: '{text}'")),
        )
        .await;
        let mut d = worker(&config);
        let http = Slack {
            legacy_eyes: true,
            ..Default::default()
        };
        store.accept(&app, event(2, 1, true)).await.unwrap();
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        Box::pin(d.drain_once()).await.unwrap();
        admin.client().batch_execute(r#"UPDATE runbook.slack_reply SET part=1,due=0,progress='{"status":"processing","refreshed":0,"attempts":0,"approvals":[],"visible":true,"eyes":true,"redaction":true}'"#).await.unwrap();
        assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().delivered, 1);
        assert_eq!(http.posts.borrow().len(), 1);
        assert_eq!(http.posts.borrow()[0]["text"], old[1]);
        assert_eq!(*http.reacted.borrow(), ["2.1"]);
        assert!(http.status.borrow().iter().any(|s| s == "reactions.remove"));
    };
    let result = AssertUnwindSafe(check).catch_unwind().await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn transient_status_failure_allows_refresh_without_marking_the_reply() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let check = async {
        let (config, admin, store, app) = seed(&db).await;
        let mut d = worker(&config);
        store.accept(&app, event(2, 1, true)).await.unwrap();
        for status_error in ["slack_429:60", "slack_503", "slack_unreachable", ""] {
            let http = Slack {
                status_error,
                ..Default::default()
            };
            admin
                .client()
                .batch_execute("UPDATE runbook.slack_reply SET due=0, refresh=true")
                .await
                .unwrap();
            d.slack_reply_pass_with(&http).await.unwrap();
            assert!(
                http.calls.borrow().iter().any(|s| s == "processing"),
                "{status_error}"
            );
            assert!(!http.reacted.borrow().iter().any(|s| s == "2.1"));
        }
    };
    db.finish(AssertUnwindSafe(check).catch_unwind().await)
        .await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn follow_up_reads_the_delivered_answer_and_chart_table() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let check = async {
        let (config, _, store, app) = seed(&db).await;
        let chart = r#"```chart
{"type":"pie","title":"Orders","segments":[{"label":"a@example.com","value":42}]}
```"#;
        let text = format!("{}\n{chart}\nAnswer ends here", "a".repeat(5000));
        republish(
            &store,
            &SPEC
                .replace("title: Only", "title: Only, if: '${{ false }}'")
                .replace("reply: ok", &format!("reply: {}", json!(text))),
        )
        .await;
        let mut d = worker(&config);
        let http = Slack::default();
        store.accept(&app, event(1, 1, true)).await.unwrap();
        assert_eq!(d.slack_pass_with(&http).await.unwrap().started, 1);
        Box::pin(d.drain_once()).await.unwrap();
        assert_eq!(d.slack_reply_pass_with(&http).await.unwrap().delivered, 1);
        assert_eq!(
            http.posts.borrow()[0]["blocks"][1]["type"],
            "data_visualization"
        );
        let Incoming::Message { message, .. } = event(2, 1, true) else {
            unreachable!()
        };
        let history = runbook_server::slack_starts::conversation(&http, "fake", "U1", &message)
            .await
            .unwrap();
        assert!(history.starts_with("assistant: ") && history.ends_with("Answer ends here"));
        assert!(history.contains("Orders") && history.contains("| 42 |"));
        assert!(!history.contains("example.com") && history.contains("email removed"));
    };
    let result = AssertUnwindSafe(check).catch_unwind().await;
    db.finish(result).await;
}
