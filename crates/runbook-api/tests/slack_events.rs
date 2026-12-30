#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{request, router, run};
use runbook_api::http::{Headers, decode};
use serde_json::{Value, json};

#[test]
fn signed_events_are_scoped_deduplicated_and_private() {
    let r = router(false);
    let b = &r.backends;
    let owner = run(b.seed());
    b.sealing.set(true);
    let id = "sla_00000000000000000000000001";
    let base = "/v1/orgs/org_00000000000000000000000001/slack-apps";
    let path = format!("/v1/slack/apps/{id}/events");
    let browser = fake_backends::owner_browser(b);
    let save = |method: &str, path: &str, body: Value| {
        let mut req = request(method, path, Some(&owner), body);
        req.credential = Some(runbook_api::Credential::Session(browser.clone()));
        run(r.handle(req))
    };
    let send = |p: &Value, ts: &str, secret: &str| {
        let raw = p.to_string();
        let sig = runbook_core::webhooks::hmac_sha256(
            secret.as_bytes(),
            &[b"v0:", ts.as_bytes(), b":", raw.as_bytes()],
        );
        let mut h = Headers::new();
        h.push("content-type", "application/json");
        h.push("x-slack-request-timestamp", ts);
        h.push(
            "x-slack-signature",
            format!(
                "v0={}",
                sig.iter().map(|v| format!("{v:02x}")).collect::<String>()
            ),
        );
        let result = run(r.handle(
            decode(
                "POST",
                &path,
                None,
                &h,
                raw.as_bytes(),
                None,
                "req_test",
                "00000000000000000000000001".into(),
            )
            .unwrap(),
        ));
        assert!(!format!("{result:?}").contains("private-message"));
        result
    };
    let mut p = json!({"type":"event_callback","team_id":"T1","api_app_id":"A1","event_id":"Ev1","event":{"type":"app_mention","user":"U2","channel":"C1","ts":"10.1","text":"<@U1> private-message"}});
    let challenge = json!({"type":"url_verification","challenge":"xyz"});
    assert_eq!(send(&challenge, "1", "secret").status, 401);
    let mut app = json!({"id":id,"name":"Help","slug":"help","api_app_id":"A1","follow_ups":true});
    assert_eq!(save("POST", base, app.clone()).status, 422);
    app["signing_secret"] = json!("secret");
    let pending = save("POST", base, app.clone());
    assert_eq!(pending.status, 201);
    assert_eq!(pending.body["disabled"], true);
    assert_eq!(send(&challenge, "1", "wrong").status, 401);
    assert_eq!(send(&challenge, "1", "secret").body["challenge"], "xyz");
    assert_eq!(send(&p, "1", "secret").status, 401);
    assert!(b.slack.borrow().events.is_empty());
    app["signing_secret"] = Value::Null;
    app["bot_token"] = json!("xoxb-org");
    let saved = save("PUT", &format!("{base}/{id}"), app);
    assert_eq!(saved.body["disabled"], false);
    for (ts, key) in [("1", "other"), ("-359", "secret"), ("-299", "secret")] {
        assert_eq!(send(&p, ts, key).status, 401);
    }
    for field in ["api_app_id", "team_id"] {
        let mut wrong = p.clone();
        wrong[field] = json!("other");
        assert_eq!(send(&wrong, "1", "secret").status, 401);
    }
    assert!(b.slack.borrow().events.is_empty());
    let mut link = p.clone();
    link["event"] = json!({"type":"link_shared","user":"U2","channel":"C1","message_ts":"1.2","links":[{"url":"https://example.org/x/exe_00000000000000000000000001"}]});
    assert_eq!(send(&link, "1", "wrong").status, 401);
    for field in ["team_id", "api_app_id"] {
        let mut wrong = link.clone();
        wrong[field] = json!("other");
        assert_eq!(send(&wrong, "1", "secret").status, 401);
    }
    assert_eq!(b.slack.borrow().cards, 0);
    assert_eq!(send(&link, "1", "secret").status, 200);
    assert_eq!(b.slack.borrow().cards, 1);
    assert_eq!(
        send(
            &json!({"type":"url_verification","challenge":"xyz"}),
            "1",
            "secret"
        )
        .body["challenge"],
        "xyz"
    );
    for _ in 0..3 {
        assert_eq!(send(&p, "1", "secret").status, 200);
    }
    p["event_id"] = json!("Ev2");
    p["event"]["type"] = json!("message");
    p["event"]["channel_type"] = json!("channel");
    assert_eq!(send(&p, "1", "secret").status, 200);
    assert_eq!(b.slack.borrow().events.len(), 1);
    p["event"]["thread_ts"] = json!("10.1");
    p["event"]["ts"] = json!("10.2");
    p["event"]["text"] = json!("private-message");
    assert_eq!(send(&p, "1", "secret").status, 200);
    assert_eq!(b.slack.borrow().events.len(), 1);

    // Edits cannot replace queued text, nor may bot messages or messages
    // directed at another person enter a follow-up batch.
    for event in [
        json!({"type":"message","subtype":"message_changed","channel":"C1","ts":"11.1","user":"U2","text":"<@U1> changed"}),
        json!({"type":"message","channel":"C1","ts":"11.2","user":"U2","thread_ts":"10.1","text":"<@U3> hello"}),
        json!({"type":"message","bot_id":"B2","channel":"C1","user":"U2","ts":"11.3","text":"<@U1> hello"}),
    ] {
        assert!(
            runbook_core::slack_events::parse(
                &b.slack.borrow().saved[0].0,
                &json!({"event":event,"type":"event_callback","event_id":"Ev3"})
            )
            .is_none()
        );
    }
    p["event"] = json!({"type":"message","channel":"D1","channel_type":"im","user":"U2","ts":"11.4","text":"hello"});
    assert_eq!(send(&p, "1", "secret").status, 200);
    assert_eq!(b.slack.borrow().events.len(), 2);
}
