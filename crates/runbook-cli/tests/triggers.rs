//! `runbook trigger …` and `token create --trigger` against the
//! trigger security routes.
mod fake_api;
use fake_api::*;
use serde_json::{Value, json};

const SECRET: &str = "whsec_trigger-secret-shown-once";

fn trigger(signed: bool) -> Value {
    let signing = if signed {
        json!({"rotated_at_ms": 5, "rotated_by": USR, "previous_secret_expires_at_ms": null})
    } else {
        Value::Null
    };
    json!({"id": "alert", "path": format!("/v1/projects/{PRJ}/runbooks/{RB}/triggers/alert"), "signing": signing})
}

fn triggers_path() -> String {
    format!("/v1/projects/{PRJ}/runbooks/{RB}/triggers")
}

#[test]
fn list_shows_which_triggers_are_signed() {
    let home = tempfile::tempdir().unwrap();
    let page = json!({"runbook_id": RB, "version": 3, "items": [trigger(true)]});
    let (host, server) = serve(vec![Reply::json(200, page.clone()), Reply::json(200, page)]);
    let o = cli(
        &host,
        home.path(),
        &["trigger", "list", "--project", PRJ, "--runbook", RB],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(out(&o).contains("alert"), "{}", out(&o));
    assert!(
        out(&o).contains(&format!("signed (rotated by {USR})")),
        "{}",
        out(&o)
    );
    let o = cli(
        &host,
        home.path(),
        &[
            "trigger",
            "list",
            "--project",
            PRJ,
            "--runbook",
            RB,
            "--json",
        ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let v: Value = serde_json::from_str(&out(&o)).unwrap();
    assert_eq!(v["items"][0]["id"], "alert");
    let seen = server.join().unwrap();
    assert_eq!(line(&seen[0]), format!("GET {}", triggers_path()));
}

#[test]
fn policy_reads_and_changes_url_token_acceptance() {
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(vec![
        Reply::json(
            200,
            json!({"url_tokens": false, "changed_by": null, "changed_at_ms": null, "url_token_used_at_ms": null}),
        ),
        Reply::json(
            200,
            json!({"url_tokens": true, "changed_by": USR, "changed_at_ms": 9, "url_token_used_at_ms": 7}),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["trigger", "policy", "--project", PRJ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(out(&o).contains("url tokens: refused"), "{}", out(&o));
    let o = cli(
        &host,
        home.path(),
        &["trigger", "policy", "--project", PRJ, "--url-tokens", "on"],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(out(&o).contains("url tokens: allowed"), "{}", out(&o));
    assert!(out(&o).contains("last URL token use: 7"), "{}", out(&o));
    let seen = server.join().unwrap();
    let path = format!("/v1/projects/{PRJ}/trigger-policy");
    assert_eq!(line(&seen[0]), format!("GET {path}"));
    assert_eq!(line(&seen[1]), format!("PUT {path}"));
    assert_eq!(body_of(&seen[1]), json!({"url_tokens": true}));
}

#[test]
fn rotate_secret_prints_the_secret_once_on_stdout() {
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(vec![Reply::json(
        201,
        json!({"trigger": trigger(true), "secret": SECRET}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &[
            "trigger",
            "rotate-secret",
            "alert",
            "--project",
            PRJ,
            "--runbook",
            RB,
            "--idempotency-key",
            "k1",
        ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(out(&o).matches(SECRET).count(), 1, "{}", out(&o));
    assert!(!err(&o).contains(SECRET));
    assert!(err(&o).contains("shown only once"), "{}", err(&o));
    let seen = server.join().unwrap();
    assert_eq!(
        line(&seen[0]),
        format!("POST {}/alert/signing-secret", triggers_path())
    );
    assert_eq!(header(&seen[0], "idempotency-key"), Some("k1"));
}

#[test]
fn remove_secret_deletes_and_bad_trigger_ids_are_usage_errors() {
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(vec![Reply::empty(204)]);
    let o = cli(
        &host,
        home.path(),
        &[
            "trigger",
            "remove-secret",
            "alert",
            "--project",
            PRJ,
            "--runbook",
            RB,
        ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(out(&o).contains("removed the signing secret of trigger alert"));
    let seen = server.join().unwrap();
    assert_eq!(
        line(&seen[0]),
        format!("DELETE {}/alert/signing-secret", triggers_path())
    );

    let o = cli(
        &host,
        home.path(),
        &[
            "trigger",
            "remove-secret",
            "a/b",
            "--project",
            PRJ,
            "--runbook",
            RB,
        ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(2), "{}", err(&o));
    assert!(err(&o).contains("invalid trigger"), "{}", err(&o));
}

#[test]
fn token_create_binds_a_service_token_to_one_trigger() {
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(vec![Reply::json(
        201,
        json!({"id": TOK, "secret": "trb_svc_trigger-secret", "name": "alerts", "actor_kind": "service",
            "projects": [PRJ], "scopes": ["executions:start"],
            "trigger": {"runbook_id": RB, "trigger": "alert"}}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &[
            "token",
            "create",
            "--kind",
            "service",
            "--project",
            PRJ,
            "--scope",
            "executions:start",
            "--trigger",
            &format!("{RB}/alert"),
        ],
        &token(),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let seen = server.join().unwrap();
    let body = body_of(&seen[0]);
    assert_eq!(body["trigger"], json!({"runbook": RB, "trigger": "alert"}));
    assert_eq!(body["scopes"], json!(["executions:start"]));

    for (args, message) in [
        (
            vec![
                "--kind",
                "service",
                "--project",
                PRJ,
                "--scope",
                "executions:start",
                "--trigger",
                "alert",
            ],
            "use RUNBOOK/TRIGGER",
        ),
        (
            vec!["--scope", "executions:start", "--trigger", "rb/alert"],
            "only valid with --kind service",
        ),
    ] {
        let mut full = vec!["token", "create"];
        full.extend(args);
        let o = cli(&host, home.path(), &full, &token(), None);
        assert_eq!(o.status.code(), Some(2), "{}", err(&o));
        assert!(err(&o).contains(message), "{}", err(&o));
    }
}
