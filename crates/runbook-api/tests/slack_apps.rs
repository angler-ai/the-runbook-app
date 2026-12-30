#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{request, router, run};
use runbook_core::{
    credentials::{ActorKind, CredentialPrincipal},
    directory::{DirectoryCommit, DirectoryMutation, DirectoryStore, OrgRole, UserRecord},
};
use serde_json::{Value, json};
const PATH: &str = "/v1/orgs/org_00000000000000000000000001/slack-apps";
fn body() -> Value {
    json!({"slug":"help","name":"Help","api_app_id":"A1","bot_token":"xoxb-test-private","signing_secret":"private-signing"})
}

#[test]
fn only_org_admins() {
    let r = router(false);
    let owner = run(r.backends.seed());
    let mut record = run(runbook_api::bearer_record(&owner, &r.backends.credentials)).unwrap();
    let user_id = "usr_00000000000000000000000002"
        .parse::<runbook_model::UserId>()
        .unwrap();
    run(r.backends.directory.commit(DirectoryCommit {
        org_id: record.org_id.clone(),
        expected_revision: 1,
        mutations: vec![DirectoryMutation::CreateUser(UserRecord {
            id: user_id.clone(),
            name: "Member".into(),
            active: true,
            role: OrgRole::Member,
        })],
    }))
    .unwrap();
    record.principal = CredentialPrincipal::User {
        user_id,
        actor: ActorKind::Human,
    };
    for (method, suffix) in [
        ("GET", ""),
        ("POST", ""),
        ("PUT", "/sla_a"),
        ("DELETE", "/sla_a"),
        ("GET", "/sla_a/manifest"),
        ("POST", "/sla_a/test"),
    ] {
        let mut q = request(method, &format!("{PATH}{suffix}"), None, body());
        q.credential = Some(runbook_api::Credential::ResolvedBearer(
            owner.clone(),
            Box::new(record.clone()),
        ));
        assert_eq!(run(r.handle(q)).status, 403);
    }
}
#[test]
fn app_lifecycle_and_manifest() {
    let r = router(false);
    let owner = run(r.backends.seed());
    r.backends.sealing.set(true);
    let browser = fake_backends::owner_browser(&r.backends);
    let call = |method: &str, suffix: &str, data: Value| {
        let result = {
            let mut req = request(method, &format!("{PATH}{suffix}"), None, data);
            req.credential = Some(runbook_api::Credential::Session(browser.clone()));
            run(r.handle(req))
        };
        let printed = format!("{result:?}");
        assert!(!printed.contains("xoxb-test-private") && !printed.contains("private-signing"));
        result
    };
    let created = call("POST", "", body());
    assert_eq!(created.status, 201, "{}", created.body);
    let summary = run(r.handle(request("GET", PATH, Some(&owner), Value::Null)));
    let id = created.body["id"].as_str().unwrap();
    assert_eq!(
        summary.body,
        json!({"items":[{"id":id,"name":"Help","slug":"help","projects":null,"enabled":true}]})
    );
    assert!(id.starts_with("sla_"));
    let path = format!("/{id}");
    assert_eq!(created.body["team_id"], "T1");
    assert_eq!(created.body["bot_user_id"], "U1");
    assert_eq!(created.body["redact_contacts"], true);
    let mut duplicate = body();
    duplicate["slug"] = json!("other");
    let result = call("POST", "", duplicate);
    assert_eq!(result.status, 409);
    assert_eq!(result.body["code"], "slack_app.exists");
    assert_eq!(call("GET", "", Value::Null).body["items"][0], created.body);
    assert_eq!(call("GET", &path, Value::Null).body, created.body);
    let manifest = || call("GET", &format!("{path}/manifest"), Value::Null).body;
    let m = manifest();
    assert!(m["features"]["agent_view"]["agent_description"].is_string());
    assert!(m["features"].get("assistant_view").is_none());
    assert_eq!(
        m["settings"]["event_subscriptions"]["bot_events"],
        json!(["app_mention", "message.im", "agent_session_stopped"])
    );
    assert_eq!(
        m["oauth_config"]["scopes"]["bot"],
        json!([
            "app_mentions:read",
            "chat:write",
            "im:history",
            "channels:history",
            "groups:history",
            "channels:read",
            "groups:read",
            "users:read",
            "reactions:write",
            "usergroups:read"
        ])
    );
    assert!(
        m["settings"]["event_subscriptions"]["request_url"]
            .as_str()
            .unwrap()
            .ends_with(&format!("/v1/slack/apps/{id}/events"))
    );
    let mut edit = body();
    edit.as_object_mut()
        .unwrap()
        .retain(|k, _| k != "bot_token" && k != "signing_secret");
    edit["follow_ups"] = json!(true);
    assert_eq!(call("PUT", &path, edit).status, 200);
    assert_eq!(
        manifest()["settings"]["event_subscriptions"]["bot_events"],
        json!([
            "app_mention",
            "message.im",
            "agent_session_stopped",
            "message.channels",
            "message.groups"
        ])
    );
    assert_eq!(
        call("POST", &format!("{path}/test"), Value::Null).body["events_received"],
        false
    );
    assert_eq!(call("DELETE", &path, Value::Null).status, 204);
    assert_eq!(call("GET", &path, Value::Null).status, 404);
}

#[test]
fn no_provider_error_or_inaccessible_runbook_in_responses() {
    let r = router(false);
    run(r.backends.seed());
    r.backends.sealing.set(true);
    let browser = fake_backends::owner_browser(&r.backends);
    let call = |method: &str, suffix: &str, data: Value| {
        let mut req = request(method, &format!("{PATH}{suffix}"), None, data);
        req.credential = Some(runbook_api::Credential::Session(browser.clone()));
        run(r.handle(req))
    };
    r.backends.slack.borrow_mut().auth_error =
        Some("xoxb-test-private private-signing person@example.org".into());
    let error = call("POST", "", body());
    assert_eq!(error.status, 422);
    assert!(
        !format!("{error:?}").contains("private") && !format!("{error:?}").contains("example.org")
    );
    r.backends.slack.borrow_mut().auth_error = None;
    let preview = call(
        "POST",
        "/manifest",
        json!({"name":"Help","follow_ups":false}),
    );
    assert!(!preview.body["manifest"].to_string().contains("request_url"));
    let mut create = body();
    create["id"] = preview.body["id"].clone();
    let saved = call("POST", "", create);
    assert_eq!(saved.status, 201);
    assert_eq!(saved.body["id"], preview.body["id"]);
    r.backends.slack.borrow_mut().used_by = vec![
        (format!("prj_{:026}", 1).parse().unwrap(), "visible".into()),
        (
            format!("prj_{:026}", 2).parse().unwrap(),
            "confidential".into(),
        ),
    ];
    let response = call(
        "DELETE",
        &format!("/{}", saved.body["id"].as_str().unwrap()),
        Value::Null,
    );
    assert_eq!(response.status, 409);
    assert_eq!(response.body["code"], "slack_app.in_use");
    assert_eq!(response.body["runbooks"], json!(["visible"]));
    assert!(!format!("{response:?}").contains("confidential"));
}

#[test]
fn human_admin_login_can_read_summaries_only() {
    use runbook_core::credentials::Scope;
    let r = router(false);
    let owner = run(r.backends.seed());
    let mut record = run(runbook_api::bearer_record(&owner, &r.backends.credentials)).unwrap();
    let read = |record| {
        let mut q = request("GET", PATH, None, Value::Null);
        q.credential = Some(runbook_api::Credential::ResolvedBearer(
            owner.clone(),
            Box::new(record),
        ));
        run(r.handle(q))
    };
    assert_eq!(
        run(r.handle(request("POST", PATH, Some(&owner), body()))).body["code"],
        "auth.browser_session_required"
    );
    record.scopes = [Scope::RunbooksRead].into();
    assert_eq!(read(record.clone()).status, 200);
    record.projects = Some([format!("prj_{:026}", 1).parse().unwrap()].into());
    assert_eq!(read(record.clone()).status, 403);
    record.projects = None;
    if let CredentialPrincipal::User { actor, .. } = &mut record.principal {
        *actor = ActorKind::Agent;
    }
    assert_eq!(read(record).status, 403);
}
