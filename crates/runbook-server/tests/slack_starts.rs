include!("support/slack.rs");
use runbook_server::slack_starts::{Access, conversation};
#[tokio::test]
async fn lookup_failures_and_non_members_never_pass() {
    for bad in [
        "",
        "is_bot",
        "is_restricted",
        "is_ultra_restricted",
        "is_stranger",
        "wrong_team",
        "shared",
        "guest_member",
        "group",
        "lookup",
    ] {
        let mut cache = Access::default();
        let m = runbook_engine::SlackMessage {
            user: "U2".into(),
            channel: "C1".into(),
            channel_kind: "channel".into(),
            ..Default::default()
        };
        assert_eq!(
            cache
                .permits(&Fake { bad }, "fake", "T1", &m, &["S1".into()])
                .await
                .unwrap_or(false),
            bad.is_empty(),
            "{bad}"
        );
    }
}
#[tokio::test]
async fn newest_history_includes_previous_reply() {
    let m = runbook_engine::SlackMessage {
        ts: "25.1".into(),
        thread_ts: "1.1".into(),
        channel: "C1".into(),
        ..Default::default()
    };
    let text = conversation(&Fake { bad: "" }, "fake", "U1", &m)
        .await
        .unwrap();
    assert_eq!(text.lines().count(), 20);
    assert!(text.starts_with("person: line 5\n"));
    assert!(text.ends_with("assistant: line 24"));
    // A queued question sees the app's later replies, not later messages.
    let earlier = runbook_engine::SlackMessage {
        ts: "20.1".into(),
        ..m
    };
    let text = conversation(&Fake { bad: "" }, "fake", "U1", &earlier)
        .await
        .unwrap();
    assert!(
        text.contains("person: line 19\nassistant: line 24"),
        "{text}"
    );
}
#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn one_start_across_workers_quiet_window_and_retention() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        let c = admin.client();
        let mut a = worker(&config);
        let mut b = worker(&config);
        let http = Fake { bad: "" };
        assert!(!store.accept(&app, event(2, 1, false)).await.unwrap());
        assert_eq!(
            c.query_one("SELECT count(*) FROM runbook.slack_message", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
        assert!(store.accept(&app, event(1, 1, true)).await.unwrap());
        assert!(!store.accept(&app, event(1, 1, true)).await.unwrap());
        let dead = store
            .claim_slack("exe_00000000000000000000000001".parse().unwrap())
            .await
            .unwrap()
            .unwrap();
        c.batch_execute("UPDATE runbook.slack_thread SET lease_until=0")
            .await
            .unwrap();
        let (first, second) = tokio::join!(a.slack_pass_with(&http), b.slack_pass_with(&http));
        assert_eq!(first.unwrap().started + second.unwrap().started, 1);
        assert!(!store.drop_slack(&dead.claim).await.unwrap());
        for n in 2..=4 {
            assert!(store.accept(&app, event(n, 1, false)).await.unwrap())
        }
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 0);
        assert!(store.accept(&app, event(5, 1, true)).await.unwrap());
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 0);
        c.batch_execute("UPDATE runbook.slack_reply SET done=true; UPDATE runbook.execution SET completed_at_ms=1")
            .await
            .unwrap();
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 1);
        let body: String = c
            .query_one(
                "SELECT body FROM runbook.execution_start s
        JOIN runbook.slack_thread t ON t.active_execution=s.execution_id",
                &[],
            )
            .await
            .unwrap()
            .get(0);
        let start: runbook_core::start::StartRecord = serde_json::from_str(&body).unwrap();
        assert_eq!(
            start.context.inputs["question"],
            "private 2\nprivate 3\nprivate 4\nprivate 5"
        );
        assert_eq!(start.context.title.as_deref(), Some("Slack request"));
        assert!(
            start.context.inputs["history"]
                .as_str()
                .unwrap()
                .contains("assistant: line 24")
        );
        c.batch_execute("UPDATE runbook.slack_reply SET done=true; UPDATE runbook.execution SET completed_at_ms=1")
            .await
            .unwrap();
        for n in 6..9 {
            store.accept(&app, event(n, 1, false)).await.unwrap();
        }
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 0);
        c.batch_execute("UPDATE runbook.slack_message SET not_before=0")
            .await
            .unwrap();
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 1);
        // A deletion during lookup invalidates the batch. The surviving
        // mention must still run, even if the old worker later refuses it.
        c.batch_execute("UPDATE runbook.slack_reply SET done=true; UPDATE runbook.execution SET completed_at_ms=1")
            .await
            .unwrap();
        assert!(store.accept(&app, event(9, 1, false)).await.unwrap());
        assert!(store.accept(&app, event(10, 1, true)).await.unwrap());
        let old = store
            .claim_slack("exe_00000000000000000000000002".parse().unwrap())
            .await
            .unwrap()
            .unwrap();
        assert_eq!(old.messages.len(), 2);
        store
            .accept(
                &app,
                Incoming::Delete {
                    channel: "C1".into(),
                    ts: "9.1".into(),
                },
            )
            .await
            .unwrap();
        assert!(!store.drop_slack(&old.claim).await.unwrap());
        assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 1);
        assert_eq!(
            c.query_one(
                "SELECT count(*) FROM runbook.slack_message WHERE body IS NOT NULL",
                &[]
            )
            .await
            .unwrap()
            .get::<_, i64>(0),
            0
        );
        c.batch_execute("UPDATE runbook.slack_message SET received=0")
            .await
            .unwrap();
        store.purge_slack().await.unwrap();
        assert_eq!(
            c.query_one("SELECT count(*) FROM runbook.slack_message", &[])
                .await
                .unwrap()
                .get::<_, i64>(0),
            0
        );
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn cancelled_or_removed_and_paused_routes_cannot_start() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(check_stop_and_pause(&db))
        .catch_unwind()
        .await;
    db.finish(result).await;
}

async fn check_stop_and_pause(db: &database::TestDatabase) {
    let (config, admin, store, app) = seed(db).await;
    let c = admin.client();
    let mut a = worker(&config);
    let http = Capture {
        bad: "",
        replies: Default::default(),
    };
    store.accept(&app, event(1, 1, true)).await.unwrap();
    assert_eq!(a.slack_pass_with(&http).await.unwrap().started, 1);
    let payload = json!({"type":"event_callback","event_id":"EvStop","event":{
       "type":"agent_session_stopped","thread_ts":"1.1","event_ts":"2.1","user":"U2","channel":"C1"
    }});
    let stop = runbook_core::slack_events::parse(&app, &payload).unwrap();
    assert!(store.accept(&app, stop).await.unwrap());
    assert_eq!(a.slack_pass_with(&http).await.unwrap().cancelled, 1);
    c.batch_execute(
        "UPDATE runbook.trigger_state SET body='{\"paused\":true}'
         WHERE trigger_key='slack:ask'",
    )
    .await
    .unwrap();
    store.accept(&app, event(3, 3, true)).await.unwrap();
    assert_eq!(a.slack_pass_with(&http).await.unwrap().dropped, 1);
    assert_eq!(http.replies.borrow()[0], "This Slack trigger is paused.");
    c.batch_execute("UPDATE runbook.trigger_state SET body=''")
        .await
        .unwrap();
    store.accept(&app, event(4, 4, true)).await.unwrap();
    let rb = "rb_00000000000000000000000001".parse().unwrap();
    let replacement = "metadata: {id: timed}\nspec: {steps: [{id: only, title: Only}]}\n";
    store.save_draft(&rb, 1, replacement.into()).await.unwrap();
    let prepared = prepare(
        "timed",
        replacement,
        &Default::default(),
        "rbv_00000000000000000000000002".parse().unwrap(),
    )
    .unwrap();
    publish_draft(&store, &store, &rb, 2, prepared)
        .await
        .unwrap();
    assert_eq!(a.slack_pass_with(&http).await.unwrap().dropped, 1);
    assert_eq!(
        c.query_one("SELECT count(*) FROM runbook.execution", &[])
            .await
            .unwrap()
            .get::<_, i64>(0),
        1
    );
}

#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn rate_limits_survive_competing_workers() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        let c = admin.client();
        let mut a = worker(&config);
        let mut b = worker(&config);
        let http = Capture {
            bad: "",
            replies: Default::default(),
        };
        for n in 1..=22 {
            store.accept(&app, event(n, n, true)).await.unwrap();
        }
        let (first, second) = tokio::join!(a.slack_pass_with(&http), b.slack_pass_with(&http));
        let n = first.unwrap().started
            + second.unwrap().started
            + a.slack_pass_with(&http).await.unwrap().started;
        assert_eq!(n, 20);
        assert_eq!(
            http.replies.borrow()[0],
            "You reached the hourly question limit. Please try again later."
        );
        c.batch_execute(
            "UPDATE runbook.slack_reply SET done=true; UPDATE runbook.execution SET completed_at_ms=1;
      INSERT INTO runbook.slack_message
        (org_id,project_id,runbook_id,version_id,app_id,event_id,channel,channel_kind,
         thread_ts,ts,sender,mentioned,follow_ups,received,not_before,state,started_at)
      SELECT org_id,project_id,runbook_id,version_id,app_id,'old'||i,channel,channel_kind,
         thread_ts,'old'||i,'U3',false,true,received,not_before,'started',started_at
      FROM runbook.slack_message CROSS JOIN generate_series(1,60) i WHERE ts='1.1';
      UPDATE runbook.slack_message SET started_at=started_at-4000000 WHERE sender='U2'",
        )
        .await
        .unwrap();
        assert!(store.accept(&app, event(30, 1, false)).await.unwrap());
        c.batch_execute("UPDATE runbook.slack_message SET not_before=0")
            .await
            .unwrap();
        assert_eq!(b.slack_pass_with(&http).await.unwrap().dropped, 1);
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

struct Capture {
    bad: &'static str,
    replies: std::cell::RefCell<Vec<String>>,
}
impl SlackTransport for Capture {
    async fn post_slack(&self, _: &str, _: &str) -> Result<(), String> {
        unreachable!()
    }
    async fn slack_api(
        &self,
        token: &str,
        method: &str,
        query: &[(&str, &str)],
        body: Option<&Value>,
    ) -> Result<Value, String> {
        if method == "chat.postEphemeral" {
            let body = body.unwrap();
            assert_eq!(body["user"], "U2");
            self.replies
                .borrow_mut()
                .push(body["text"].as_str().unwrap().to_owned());
            return Ok(json!({"ok":true}));
        }
        Fake { bad: self.bad }
            .slack_api(token, method, query, body)
            .await
    }
}
#[tokio::test]
#[ignore = "requires private DATABASE_URL"]
async fn refusals_are_private_and_textless_mentions_get_guidance() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (mut config, admin, store, app) = seed(&db).await;
        for (i, bad) in [
            "is_restricted",
            "is_ultra_restricted",
            "is_stranger",
            "wrong_team",
            "is_bot",
            "shared",
            "guest_member",
            "group",
            "",
        ]
        .into_iter()
        .enumerate()
        {
            // Each case supplies a different workspace directory.
            config.slack_access = Default::default();
            let http = Capture {
                bad,
                replies: Default::default(),
            };
            let mut incoming = event(i + 1, i + 1, true);
            if bad.is_empty()
                && let Incoming::Message { message, .. } = &mut incoming
            {
                message.text.clear()
            }
            assert!(store.accept(&app, incoming).await.unwrap());
            let mut drain = worker(&config);
            let stats = drain.slack_pass_with(&http).await.unwrap();
            assert_eq!(stats.started, 0, "{bad}");
            assert_eq!(stats.dropped, 1);
            let replies = http.replies.into_inner();
            assert_eq!(replies.len(), 1);
            assert!(!replies[0].contains("private "));
            if bad.is_empty() {
                assert_eq!(replies[0], "I can only read text.");
            }
        }
        let count: i64 = admin
            .client()
            .query_one("SELECT count(*) FROM runbook.execution", &[])
            .await
            .unwrap()
            .get(0);
        assert_eq!(count, 0);
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
async fn thousand_members_take_five_workspace_pages() {
    #[derive(Default)]
    struct Many(std::cell::RefCell<Vec<String>>);
    impl SlackTransport for Many {
        async fn post_slack(&self, _: &str, _: &str) -> Result<(), String> {
            unreachable!()
        }
        async fn slack_api(
            &self,
            t: &str,
            method: &str,
            q: &[(&str, &str)],
            body: Option<&Value>,
        ) -> Result<Value, String> {
            self.0.borrow_mut().push(method.to_owned());
            if matches!(method, "users.list" | "conversations.members") {
                assert!(q.contains(&("limit", "200")));
                let n = q
                    .iter()
                    .find(|x| x.0 == "cursor")
                    .map_or(0, |x| x.1.parse::<usize>().unwrap());
                let items:Vec<_>=(n..n+200).map(|i| if method=="users.list"{
                    json!({"id":format!("U{i}"),"team_id":"T1","is_bot":false,"is_restricted":false,"is_ultra_restricted":false,"deleted":false})
                }else{json!(format!("U{i}"))}).collect();
                return Ok(
                    json!({"members":items,"response_metadata":{"next_cursor":if n==800{String::new()}else{(n+200).to_string()}}}),
                );
            }
            Fake { bad: "" }.slack_api(t, method, q, body).await
        }
    }
    let mut cache = Access::default();
    let http = Many::default();
    let m = runbook_engine::SlackMessage {
        user: "U2".into(),
        channel: "C1".into(),
        channel_kind: "channel".into(),
        ..Default::default()
    };
    for _ in 0..2 {
        assert!(cache.permits(&http, "fake", "T1", &m, &[]).await.unwrap());
    }
    assert_eq!(http.0.borrow().len(), 11);
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn temporary_access_errors_back_off_without_denial() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        for (i, bad) in ["rate", "partial", "lookup"].into_iter().enumerate() {
            let http = Capture {
                bad,
                replies: Default::default(),
            };
            let mut d = worker(&config);
            store.accept(&app, event(i + 1, i + 1, true)).await.unwrap();
            for _ in 0..2 {
                assert_eq!(d.slack_pass_with(&http).await.unwrap().dropped, 0);
                assert!(http.replies.borrow().is_empty());
                let delay: i64 = admin
                    .client()
                    .query_one(
                        "SELECT not_before-received FROM runbook.slack_message WHERE state='waiting'",
                        &[],
                    )
                    .await
                    .unwrap()
                    .get(0);
                assert!(delay >= if bad == "rate" { 27000 } else { 1000 });
                admin
                    .client()
                    .batch_execute("UPDATE runbook.slack_message SET not_before=0")
                    .await
                    .unwrap();
            }
            assert_eq!(d.slack_pass_with(&http).await.unwrap().dropped, 1);
            assert_eq!(
                &*http.replies.borrow(),
                &["Slack didn't respond in time. Please try again."]
            );
        }
    }).catch_unwind().await;
    db.finish(result).await;
}
#[tokio::test]
#[ignore = "private Postgres"]
async fn queued_mention_uses_new_matching_version() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        store.accept(&app, event(1, 1, true)).await.unwrap();
        let rb = "rb_00000000000000000000000001".parse().unwrap();
        let replacement = SPEC.replace("reply: ok", "reply: newer");
        store.save_draft(&rb, 1, replacement.clone()).await.unwrap();
        let id = "rbv_00000000000000000000000002";
        let prepared = prepare(
            "timed",
            &replacement,
            &Default::default(),
            id.parse().unwrap(),
        )
        .unwrap();
        publish_draft(&store, &store, &rb, 2, prepared)
            .await
            .unwrap();
        assert_eq!(
            worker(&config)
                .slack_pass_with(&Fake { bad: "" })
                .await
                .unwrap()
                .started,
            1
        );
        assert_eq!(
            admin
                .client()
                .query_one("SELECT version_id FROM runbook.slack_message", &[])
                .await
                .unwrap()
                .get::<_, String>(0),
            id
        );
    })
    .catch_unwind()
    .await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn unreadable_token_does_not_block_other_apps() {
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let result = AssertUnwindSafe(async {
        let (config, admin, store, app) = seed(&db).await;
        store.accept(&app, event(1, 1, true)).await.unwrap();
        admin.client().batch_execute("INSERT INTO runbook.slack_app(id,org_id,slug,name,team_id,api_app_id,bot_user_id,sealed_token,sealed_signing)
     SELECT 'sla_broken',org_id,'broken',name,team_id,'A2',bot_user_id,'corrupt',sealed_signing FROM runbook.slack_app;
     UPDATE runbook.slack_message SET app_id='sla_broken';UPDATE runbook.slack_thread SET app_id='sla_broken'").await.unwrap();
        store.accept(&app, event(2, 2, true)).await.unwrap();
        let stats = worker(&config)
            .slack_pass_with(&Fake { bad: "" })
            .await
            .unwrap();
        assert_eq!((stats.dropped, stats.started), (1, 1));
        assert_eq!(
            store.get("sla_broken").await.unwrap().unwrap().last_error,
            Some(SlackAppError::InvalidAuth)
        );
    }).catch_unwind().await;
    db.finish(result).await;
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn follow_ups_recheck_publication_at_receipt_and_start() {
    for follows in [true, false] {
        let mut db = database::TestDatabase::create_from_env().await.unwrap();
        let check = async {
            let (config, admin, store, app) = seed(&db).await;
            let mut worker = worker(&config);
            let http = Fake { bad: "" };
            assert!(store.accept(&app, event(1, 1, true)).await.unwrap());
            assert_eq!(worker.slack_pass_with(&http).await.unwrap().started, 1);
            let stop = json!({"type":"event_callback","event_id":"EvStop","event":{
                "type":"agent_session_stopped","thread_ts":"1.1","event_ts":"9.1","user":"U2","channel":"C1"
            }});
            for n in 2..=3 {
                assert!(store.accept(&app, event(n, 1, false)).await.unwrap());
            }
            let rb = "rb_00000000000000000000000001".parse().unwrap();
            let replacement = SPEC
                .replace("reply: ok", "reply: newer")
                .replace("follow_ups: true", &format!("follow_ups: {follows}"));
            store.save_draft(&rb, 1, replacement.clone()).await.unwrap();
            let id = "rbv_00000000000000000000000002";
            let prepared = prepare(
                "timed",
                &replacement,
                &Default::default(),
                id.parse().unwrap(),
            )
            .unwrap();
            publish_draft(&store, &store, &rb, 2, prepared)
                .await
                .unwrap();
            assert!(
                store
                    .accept(
                        &app,
                        runbook_core::slack_events::parse(&app, &stop).unwrap()
                    )
                    .await
                    .unwrap()
            );
            assert_eq!(worker.slack_pass_with(&http).await.unwrap().cancelled, 1);
            assert_eq!(
                store.accept(&app, event(4, 1, false)).await.unwrap(),
                follows
            );
            let c = admin.client();
            c.batch_execute("UPDATE runbook.slack_reply SET done=true; UPDATE runbook.execution SET completed_at_ms=1; UPDATE runbook.slack_message SET not_before=0").await.unwrap();
            assert_eq!(
                worker.slack_pass_with(&http).await.unwrap().started,
                if follows { 1 } else { 0 }
            );
            if follows {
                let row = c.query_one("SELECT s.body FROM runbook.execution_start s JOIN runbook.slack_thread t ON t.active_execution=s.execution_id", &[]).await.unwrap();
                let start: runbook_core::start::StartRecord =
                    serde_json::from_str(row.get(0)).unwrap();
                assert_eq!(start.context.inputs["question"], "private 2\nprivate 3");
                assert_eq!(start.version_id.as_str(), id);
                // Delivery extends the 24-hour window only for this version.
                let followed: String = c
                    .query_one("SELECT followed_version FROM runbook.slack_thread", &[])
                    .await
                    .unwrap()
                    .get(0);
                assert_eq!(followed, id);
            }
            // A followed version outside this runbook cannot grant access.
            c.batch_execute(
                "UPDATE runbook.slack_thread SET followed_version='rbv_00000000000000000000000009'",
            )
            .await
            .unwrap();
            assert!(!store.accept(&app, event(5, 1, false)).await.unwrap());
        };
        let result = AssertUnwindSafe(check).catch_unwind().await;
        db.finish(result).await;
    }
}

#[tokio::test]
#[ignore = "private Postgres"]
async fn work_objects_recheck_access_and_expose_only_run_metadata() {
    use runbook_server::slack_cards::present;
    struct Cards(
        &'static str,
        std::cell::RefCell<Vec<(String, Value)>>,
        std::cell::Cell<usize>,
    );
    impl SlackTransport for Cards {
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
            if matches!(m, "chat.unfurl" | "entity.presentDetails") {
                self.1
                    .borrow_mut()
                    .push((m.to_string(), v.unwrap().clone()));
                return Ok(json!({}));
            }
            if matches!(m, "users.list" | "conversations.members") {
                self.2.set(self.2.get() + 1);
            }
            let mut result = Fake { bad: self.0 }.slack_api(t, m, q, v).await?;
            if m == "conversations.info" {
                result["channel"]["is_member"] = json!(self.0 != "absent");
            }
            Ok(result)
        }
    }
    let mut db = database::TestDatabase::create_from_env().await.unwrap();
    let check = async {
        let (config, admin, store, app) = seed(&db).await;
        store.accept(&app, event(1, 1, true)).await.unwrap();
        assert_eq!(
            worker(&config)
                .slack_pass_with(&Fake { bad: "" })
                .await
                .unwrap()
                .started,
            1
        );
        let id = admin
            .client()
            .query_one("SELECT active_execution FROM runbook.slack_thread", &[])
            .await
            .unwrap()
            .get::<_, String>(0);
        let origin = "https://instance.example";
        let url = format!("{origin}/x/{id}");
        let link = json!({"type":"link_shared","channel":"C1","message_ts":"1.1","user":"U2","links":[{"url":url}]});
        let panel = json!({"type":"entity_details_requested","channel":"C1","user":"U2","entity_url":url,"external_ref":{"id":id},"trigger_id":"open"});
        let http = Cards("", Default::default(), Default::default());
        let cache = &config.slack_access;
        for e in [&link, &panel] {
            present(cache, &store, &http, &app, "token", origin, e).await;
            for denied in [
                "absent",
                "shared",
                "is_restricted",
                "guest_member",
                "wrong_team",
                "lookup",
            ] {
                let bad = Cards(denied, Default::default(), Default::default());
                let cold = Default::default();
                let cache = if matches!(denied, "absent" | "shared") {
                    cache
                } else {
                    &cold
                };
                present(cache, &store, &bad, &app, "token", origin, e).await;
                assert!(bad.1.borrow().is_empty());
            }
        }
        // Both events reused the lists already checked by the start pass.
        assert_eq!(http.2.get(), 0);
        let other = store.scoped(TenantScope {
            org_id: "org_00000000000000000000000002".parse().unwrap(),
            ..scope()
        });
        present(cache, &other, &http, &app, "token", origin, &panel).await;
        let mut composer = link.clone();
        composer["source"] = json!("composer");
        present(cache, &store, &http, &app, "token", origin, &composer).await;
        present(
            cache,
            &store,
            &http,
            &app,
            "token",
            "https://wrong.example",
            &link,
        )
        .await;
        let mut forged = panel.clone();
        forged["external_ref"]["id"] = json!("other");
        present(cache, &store, &http, &app, "token", origin, &forged).await;
        let mut missing = link.clone();
        missing["links"][0]["url"] = json!(format!("{origin}/x/exe_00000000000000000000000001"));
        present(cache, &store, &http, &app, "token", origin, &missing).await;
        // Publications made before the trigger index existed still have source.
        admin
            .client()
            .batch_execute("UPDATE runbook.runbook_version SET trigger_index=NULL")
            .await
            .unwrap();
        assert_eq!(
            store
                .slack_run_card(&app.id, &id.parse().unwrap())
                .await
                .unwrap()
                .unwrap()
                .runbook,
            "Timed"
        );
        admin
            .client()
            .batch_execute("UPDATE runbook.slack_app SET projects=ARRAY[]::text[]")
            .await
            .unwrap();
        present(cache, &store, &http, &app, "token", origin, &panel).await;
        let calls = http.1.borrow();
        assert_eq!(calls.len(), 2);
        assert_eq!(calls[0].0, "chat.unfurl");
        let card = &calls[0].1["metadata"]["entities"][0];
        assert_eq!(card["app_unfurl_url"], url);
        assert_eq!(card["entity_type"], "slack#/entities/item");
        assert_eq!(card["external_ref"]["id"], id);
        let payload = &card["entity_payload"];
        assert_eq!(payload["attributes"]["title"]["text"], "Timed");
        assert!(payload.get("fields").is_none());
        let fields = payload["custom_fields"].as_array().unwrap();
        assert_eq!(fields.len(), 4);
        assert_eq!(fields[1]["value"], "API");
        assert!(!calls[0].1.to_string().contains("Slack request"));
        assert!(!calls[0].1.to_string().contains("private"));
        // Slack flexpane metadata: “the entities array is removed” and
        // “the app_unfurl_url parameter is not included”.
        assert_eq!(calls[1].0, "entity.presentDetails");
        assert_eq!(calls[1].1["trigger_id"], "open");
        let details = &calls[1].1["metadata"];
        assert!(details.get("app_unfurl_url").is_none());
        assert_eq!(
            details["entity_payload"]["attributes"],
            payload["attributes"]
        );
    };
    let result = AssertUnwindSafe(check).catch_unwind().await;
    db.finish(result).await;
}
