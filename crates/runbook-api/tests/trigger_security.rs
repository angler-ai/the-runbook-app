//! through the router: signed trigger calls, the URL token
//! policy, trigger-bound service tokens and the trigger settings routes.
//! Starting a run is the fake executions backend's `599 fake.started`, so a
//! call that gets that far passed every check.
#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{Fake, request, router, run};
use runbook_api::{Request, http::Headers, problem::Response, router::Router};
use runbook_core::{catalog::TenantScope, triggers::PublishedVersion, webhooks::signature_header};
use serde_json::{Value, json};
use std::rc::Rc;

const NOW_MS: i64 = 10_000_000;
const NOW_S: i64 = NOW_MS / 1000;

fn id(prefix: &str) -> String {
    format!("{prefix}_{:026}", 1)
}
fn call_path(trigger: &str) -> String {
    format!(
        "/v1/projects/{}/runbooks/{}/triggers/{trigger}",
        id("prj"),
        id("rb")
    )
}
fn signing_path(trigger: &str) -> String {
    format!(
        "/v1/projects/api/runbooks/{}/triggers/{trigger}/signing-secret",
        id("rb")
    )
}
fn code(r: &Response) -> Option<&str> {
    r.body["code"].as_str()
}

/// Org 1's owner token, a published runbook with webhook triggers `alert`
/// and `other`, a working sealer, and both clocks at `NOW_MS`.
fn setup() -> (Router<Fake>, String) {
    let router = router(true);
    let owner = run(router.backends.seed());
    router.backends.directory.set_time_ms(NOW_MS);
    router.backends.webhooks.set_time(NOW_MS);
    router.backends.sealing.set(true);
    let triggers: runbook_spec::ir::Triggers =
        serde_json::from_value(json!({"webhook": [{"id": "alert"}, {"id": "other"}]})).unwrap();
    *router.backends.executions.triggers.borrow_mut() = Some((
        PublishedVersion {
            scope: TenantScope {
                org_id: id("org").parse().unwrap(),
                project_id: id("prj").parse().unwrap(),
            },
            runbook_id: id("rb").parse().unwrap(),
            version_id: id("rbv").parse().unwrap(),
            number: 1.try_into().unwrap(),
            snapshot_digest: [0; 32],
        },
        Rc::new(triggers),
    ));
    (router, owner)
}

fn issue_secret(router: &Router<Fake>, owner: &str, trigger: &str, key: &str) -> Response {
    let mut r = request("POST", &signing_path(trigger), Some(owner), Value::Null);
    r.idempotency_key = Some(key.into());
    run(router.handle(r))
}

/// A trigger call as the HTTP host decodes it.
fn signed_call(
    trigger: &str,
    body: &[u8],
    timestamp: Option<&str>,
    signature: Option<&str>,
) -> Request {
    let mut headers = Headers::new();
    headers.push("content-type", "application/json");
    if let Some(t) = timestamp {
        headers.push("runbook-timestamp", t);
    }
    if let Some(s) = signature {
        headers.push("runbook-signature", s);
    }
    runbook_api::http::decode(
        "POST",
        &call_path(trigger),
        None,
        &headers,
        body,
        None,
        "req_test",
        "00000000000000000000000002".into(),
    )
    .unwrap_or_else(|r| panic!("decode: {}", r.body))
}

fn sign(secret: &str, at_s: i64, body: &[u8]) -> String {
    signature_header(&[secret], at_s, body)
}

#[test]
fn a_signed_call_starts_once_and_its_replay_starts_nothing_new() {
    let (router, owner) = setup();
    let issued = issue_secret(&router, &owner, "alert", "k1");
    assert_eq!(issued.status, 200, "{}", issued.body);
    let secret = issued.body["secret"].as_str().unwrap().to_owned();
    assert!(secret.starts_with("whsec_"), "{secret}");
    assert_eq!(issued.body["trigger"]["path"], call_path("alert"));

    let body = br#"{"severity":"high"}"#;
    let ts = NOW_S.to_string();
    let call = || {
        run(router.handle(signed_call(
            "alert",
            body,
            Some(&ts),
            Some(&sign(&secret, NOW_S, body)),
        )))
    };
    let first = call();
    assert_eq!(
        (first.status, code(&first)),
        (599, Some("fake.started")),
        "{}",
        first.body
    );
    let started = router.backends.executions.started.borrow()[0].clone();
    assert_eq!(started.principal, "webhook:alert");
    // The same timestamp and body is the same occasion.
    let again = call();
    assert_eq!(code(&again), Some("fake.duplicate"), "{}", again.body);
}

#[test]
fn a_bad_stale_or_unconfigured_signature_is_refused() {
    let (router, owner) = setup();
    let body = br#"{}"#;
    let ts = NOW_S.to_string();
    // No secret issued yet.
    let none = run(router.handle(signed_call(
        "alert",
        body,
        Some(&ts),
        Some(&sign("whsec_x", NOW_S, body)),
    )));
    assert_eq!(
        (none.status, code(&none)),
        (401, Some("trigger.invalid_signature"))
    );

    let secret = issue_secret(&router, &owner, "alert", "k1").body["secret"]
        .as_str()
        .unwrap()
        .to_owned();
    let wrong = run(router.handle(signed_call(
        "alert",
        body,
        Some(&ts),
        Some(&sign("whsec_wrong", NOW_S, body)),
    )));
    assert_eq!(
        (wrong.status, code(&wrong)),
        (401, Some("trigger.invalid_signature"))
    );

    let tampered = run(router.handle(signed_call(
        "alert",
        br#"{"x":1}"#,
        Some(&ts),
        Some(&sign(&secret, NOW_S, body)),
    )));
    assert_eq!(code(&tampered), Some("trigger.invalid_signature"));

    let old = NOW_S - 301;
    let stale = run(router.handle(signed_call(
        "alert",
        body,
        Some(&old.to_string()),
        Some(&sign(&secret, old, body)),
    )));
    assert_eq!(
        (stale.status, code(&stale)),
        (401, Some("trigger.signature_expired"))
    );

    let no_timestamp = run(router.handle(signed_call(
        "alert",
        body,
        None,
        Some(&sign(&secret, NOW_S, body)),
    )));
    assert_eq!(code(&no_timestamp), Some("trigger.invalid_signature"));

    // `alert`'s secret doesn't sign `other`.
    let other = run(router.handle(signed_call(
        "other",
        body,
        Some(&ts),
        Some(&sign(&secret, NOW_S, body)),
    )));
    assert_eq!(code(&other), Some("trigger.invalid_signature"));
    assert!(router.backends.executions.started.borrow().is_empty());
}

#[test]
fn a_signed_replay_with_a_new_idempotency_key_returns_the_first_run() {
    let (router, owner) = setup();
    let secret = issue_secret(&router, &owner, "alert", "k1").body["secret"]
        .as_str()
        .unwrap()
        .to_owned();
    let body = br#"{"severity":"high"}"#;
    let ts = NOW_S.to_string();
    let signature = sign(&secret, NOW_S, body);
    let call = |key: &str| {
        let mut r = signed_call("alert", body, Some(&ts), Some(&signature));
        r.idempotency_key = Some(key.into());
        run(router.handle(r))
    };
    let first = call("key-1");
    assert_eq!(code(&first), Some("fake.started"), "{}", first.body);
    // The header is not signed, so a new value is not a new occasion.
    for key in ["key-2", "key-3"] {
        let replay = call(key);
        assert_eq!(code(&replay), Some("fake.duplicate"), "{}", replay.body);
    }
    assert_eq!(router.backends.executions.started.borrow().len(), 1);
}

/// Before the signature verifies, a missing project, runbook, trigger or
/// secret answers like a wrong signature on a real trigger, so an unsigned
/// caller learns nothing about which IDs exist.
#[test]
fn an_unverified_signed_call_cannot_tell_missing_ids_from_real_ones() {
    let (router, owner) = setup();
    let secret = issue_secret(&router, &owner, "alert", "k1").body["secret"]
        .as_str()
        .unwrap()
        .to_owned();
    let body = br#"{}"#;
    let send = |path: String, at_s: i64, secret: &str| {
        let mut r = signed_call(
            "alert",
            body,
            Some(&at_s.to_string()),
            Some(&sign(secret, at_s, body)),
        );
        r.path = path;
        run(router.handle(r))
    };
    let real = call_path("alert");
    let missing = [
        // A slug: a signed call names the project by its ID.
        format!("/v1/projects/api/runbooks/{}/triggers/alert", id("rb")),
        format!(
            "/v1/projects/prj_{:026}/runbooks/{}/triggers/alert",
            9,
            id("rb")
        ),
        format!(
            "/v1/projects/{}/runbooks/rb_{:026}/triggers/alert",
            id("prj"),
            9
        ),
        format!(
            "/v1/projects/{}/runbooks/{}/triggers/nope",
            id("prj"),
            id("rb")
        ),
        // A real trigger without a secret.
        call_path("other"),
    ];
    let wrong = send(real.clone(), NOW_S, "whsec_wrong");
    assert_eq!(
        (wrong.status, code(&wrong)),
        (401, Some("trigger.invalid_signature"))
    );
    let stale_at = NOW_S - 301;
    let stale = send(real, stale_at, &secret);
    assert_eq!(
        (stale.status, code(&stale)),
        (401, Some("trigger.signature_expired"))
    );
    for path in missing {
        let r = send(path.clone(), NOW_S, &secret);
        assert_eq!(
            (r.status, code(&r), &r.body["errors"]),
            (wrong.status, code(&wrong), &wrong.body["errors"]),
            "{path}"
        );
        let r = send(path.clone(), stale_at, &secret);
        assert_eq!((r.status, code(&r)), (stale.status, code(&stale)), "{path}");
    }
    assert!(router.backends.executions.started.borrow().is_empty());

    // A caller whose signature verifies hears why the trigger is gone: its
    // secret outlives its removal from the latest version.
    let only_other: runbook_spec::ir::Triggers =
        serde_json::from_value(json!({"webhook": [{"id": "other"}]})).unwrap();
    router
        .backends
        .executions
        .triggers
        .borrow_mut()
        .as_mut()
        .unwrap()
        .1 = Rc::new(only_other);
    let removed = send(call_path("alert"), NOW_S, &secret);
    assert_eq!(
        (removed.status, code(&removed)),
        (404, Some("trigger.not_found")),
        "{}",
        removed.body
    );
}

#[test]
fn rotation_keeps_the_previous_secret_for_a_day_and_a_replayed_issue_is_409() {
    let (router, owner) = setup();
    let old = issue_secret(&router, &owner, "alert", "k1").body["secret"]
        .as_str()
        .unwrap()
        .to_owned();
    let replay = issue_secret(&router, &owner, "alert", "k1");
    assert_eq!(
        (replay.status, code(&replay)),
        (409, Some("webhooks.secret_already_issued"))
    );
    let rotated = issue_secret(&router, &owner, "alert", "k2");
    assert_eq!(rotated.status, 200, "{}", rotated.body);
    let new = rotated.body["secret"].as_str().unwrap().to_owned();
    assert_ne!(old, new);
    assert_eq!(
        rotated.body["trigger"]["signing"]["previous_secret_expires_at_ms"],
        NOW_MS + 86_400_000
    );
    for (n, secret) in [(1u8, &old), (2, &new)] {
        let body = format!(r#"{{"n":{n}}}"#);
        let call = signed_call(
            "alert",
            body.as_bytes(),
            Some(&NOW_S.to_string()),
            Some(&sign(secret, NOW_S, body.as_bytes())),
        );
        let r = run(router.handle(call));
        assert_eq!(code(&r), Some("fake.started"), "{}", r.body);
    }
    // A day later only the new secret verifies.
    let later = NOW_MS + 86_400_001;
    router.backends.directory.set_time_ms(later);
    let at = later / 1000;
    let body = br#"{"late":true}"#;
    let refused = run(router.handle(signed_call(
        "alert",
        body,
        Some(&at.to_string()),
        Some(&sign(&old, at, body)),
    )));
    assert_eq!(code(&refused), Some("trigger.invalid_signature"));
    let accepted = run(router.handle(signed_call(
        "alert",
        body,
        Some(&at.to_string()),
        Some(&sign(&new, at, body)),
    )));
    assert_eq!(code(&accepted), Some("fake.started"));
}

#[test]
fn list_and_delete_show_and_remove_signing_secrets() {
    let (router, owner) = setup();
    let list = |router: &Router<Fake>| {
        run(router.handle(request(
            "GET",
            &format!("/v1/projects/api/runbooks/{}/triggers", id("rb")),
            Some(&owner),
            Value::Null,
        )))
    };
    let before = list(&router);
    assert_eq!(before.status, 200, "{}", before.body);
    assert_eq!(before.body["items"][0]["id"], "alert");
    assert!(before.body["items"][0]["signing"].is_null());
    issue_secret(&router, &owner, "alert", "k1");
    let after = list(&router);
    assert_eq!(
        after.body["items"][0]["signing"]["rotated_by"],
        format!("human:{}", id("usr"))
    );
    assert!(
        !after.body.to_string().contains("whsec_"),
        "views never carry the secret"
    );

    let unknown = issue_secret(&router, &owner, "nope", "k2");
    assert_eq!(
        (unknown.status, code(&unknown)),
        (404, Some("trigger.not_found"))
    );

    let delete = || {
        run(router.handle(request(
            "DELETE",
            &signing_path("alert"),
            Some(&owner),
            Value::Null,
        )))
    };
    assert_eq!(delete().status, 204);
    assert_eq!(delete().status, 404);
    assert!(list(&router).body["items"][0]["signing"].is_null());
}

#[test]
fn issuing_a_secret_needs_a_sealer() {
    let (router, owner) = setup();
    router.backends.sealing.set(false);
    let r = issue_secret(&router, &owner, "alert", "k1");
    assert_eq!((r.status, code(&r)), (503, Some("webhooks.not_configured")));
}

#[test]
fn a_url_token_is_refused_until_the_project_allows_it() {
    let (router, owner) = setup();
    let url_call = || {
        let mut r = request("POST", &call_path("alert"), None, json!({}));
        r.query.insert("token".into(), owner.clone());
        run(router.handle(r))
    };
    let refused = url_call();
    assert_eq!(
        (refused.status, code(&refused)),
        (403, Some("trigger.url_token_refused"))
    );

    let policy = run(router.handle(request(
        "PUT",
        "/v1/projects/api/trigger-policy",
        Some(&owner),
        json!({"url_tokens": true}),
    )));
    assert_eq!(policy.status, 200, "{}", policy.body);
    assert_eq!(policy.body["url_tokens"], true);
    assert_eq!(policy.body["changed_by"], format!("human:{}", id("usr")));

    let allowed = url_call();
    assert_eq!(code(&allowed), Some("fake.started"), "{}", allowed.body);
    let read = run(router.handle(request(
        "GET",
        "/v1/projects/api/trigger-policy",
        Some(&owner),
        Value::Null,
    )));
    assert_eq!(read.body["url_token_used_at_ms"], NOW_MS);

    let unknown_field = run(router.handle(request(
        "PUT",
        "/v1/projects/api/trigger-policy",
        Some(&owner),
        json!({"url_tokens": false, "extra": 1}),
    )));
    assert_eq!(unknown_field.status, 422);
}

#[test]
fn a_bearer_token_still_starts_a_trigger_without_a_signature() {
    let (router, owner) = setup();
    let r = run(router.handle(request(
        "POST",
        &call_path("alert"),
        Some(&owner),
        json!({}),
    )));
    assert_eq!(code(&r), Some("fake.started"), "{}", r.body);
    let none = run(router.handle(request("POST", &call_path("alert"), None, json!({}))));
    assert_eq!((none.status, code(&none)), (401, Some("auth.required")));
}

fn trigger_token(router: &Router<Fake>, owner: &str, trigger: Value) -> Response {
    let mut create = request(
        "POST",
        "/v1/tokens",
        Some(owner),
        json!({
            "kind": "service",
            "name": "pager",
            "scopes": ["executions:start"],
            "projects": ["api"],
            "role": "operator",
            "trigger": trigger,
        }),
    );
    create.idempotency_key = Some(format!("trigger-token-{trigger}"));
    run(router.handle(create))
}

#[test]
fn a_trigger_bound_token_starts_its_trigger_and_nothing_else() {
    let (router, owner) = setup();
    let created = trigger_token(
        &router,
        &owner,
        json!({"runbook": id("rb"), "trigger": "alert"}),
    );
    assert_eq!(created.status, 201, "{}", created.body);
    assert_eq!(created.body["token"]["trigger"]["trigger"], "alert");
    assert_eq!(created.body["token"]["trigger"]["runbook_id"], id("rb"));
    let token = created.body["secret"].as_str().unwrap().to_owned();

    let own = run(router.handle(request(
        "POST",
        &call_path("alert"),
        Some(&token),
        json!({}),
    )));
    assert_eq!(code(&own), Some("fake.started"), "{}", own.body);

    let other = run(router.handle(request(
        "POST",
        &call_path("other"),
        Some(&token),
        json!({}),
    )));
    assert_eq!(
        (other.status, code(&other)),
        (403, Some("auth.forbidden")),
        "{}",
        other.body
    );

    let start = run(router.handle(request(
        "POST",
        "/v1/projects/api/executions",
        Some(&token),
        json!({"runbook": id("rb")}),
    )));
    assert_eq!(start.status, 403, "{}", start.body);

    let read = run(router.handle(request(
        "GET",
        "/v1/projects/api/runbooks",
        Some(&token),
        Value::Null,
    )));
    assert_eq!(read.status, 403, "{}", read.body);
}

#[test]
fn a_trigger_bound_token_is_service_only_start_only_and_needs_the_trigger() {
    let (router, owner) = setup();
    let unknown = trigger_token(
        &router,
        &owner,
        json!({"runbook": id("rb"), "trigger": "nope"}),
    );
    assert_eq!(
        (unknown.status, code(&unknown)),
        (422, Some("tokens.trigger_not_found")),
        "{}",
        unknown.body
    );

    let mut wide = request(
        "POST",
        "/v1/tokens",
        Some(&owner),
        json!({
            "kind": "service",
            "name": "pager",
            "scopes": ["executions:start", "executions:read"],
            "projects": ["api"],
            "role": "operator",
            "trigger": {"runbook": id("rb"), "trigger": "alert"},
        }),
    );
    wide.idempotency_key = Some("wide".into());
    let wide = run(router.handle(wide));
    assert_eq!(wide.status, 422, "{}", wide.body);

    let mut personal = request(
        "POST",
        "/v1/tokens",
        Some(&owner),
        json!({"name": "me", "trigger": {"runbook": id("rb"), "trigger": "alert"}}),
    );
    personal.idempotency_key = Some("personal".into());
    let personal = run(router.handle(personal));
    assert_eq!(personal.status, 422, "{}", personal.body);
}
