mod support;

use serde_json::json;
use support::*;

#[test]
fn push_updates_with_the_current_head_etag() {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join("work.ts");
    std::fs::write(&file, "// TypeScript\n").unwrap();
    let (host, server) = serve(vec![
        with_etag(200, json!({}), "\"old\""),
        reply(
            201,
            json!({"entry":{"name":"work","version":{"version":2}}}),
        ),
    ]);
    let output = cli(
        &host,
        home.path(),
        &[
            "function",
            "push",
            file.to_str().unwrap(),
            "--project",
            "ops",
            "--json",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    assert!(output.status.success(), "{}", err(&output));
    let seen = server.join().unwrap();
    assert_eq!(
        request_line(&seen[0]),
        "GET /v1/projects/ops/functions/work HTTP/1.1"
    );
    assert_eq!(
        request_line(&seen[1]),
        "POST /v1/projects/ops/functions HTTP/1.1"
    );
    assert_eq!(header(&seen[1], "If-Match"), Some("\"old\""));
    assert!(header(&seen[1], "Idempotency-Key").is_some());
    assert_eq!(
        body_of(&seen[1]),
        json!({"path":"work.ts","source":"// TypeScript\n"})
    );
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap()["entry"]["version"]["version"],
        2
    );
}

#[test]
fn versions_supports_keyset_paging() {
    let home = tempfile::tempdir().unwrap();
    let page = json!({"items":[],"next_before":3});
    let (host, server) = serve(vec![reply(200, page.clone())]);
    let output = cli(
        &host,
        home.path(),
        &[
            "function", "versions", "work", "--before", "5", "--limit", "2", "--json",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    assert!(output.status.success(), "{}", err(&output));
    let seen = server.join().unwrap();
    let line = request_line(&seen[0]);
    assert!(line.starts_with("GET /v1/projects/default/functions/work/versions?"));
    assert!(line.contains("before=5"));
    assert!(line.contains("limit=2"));
    assert_eq!(
        serde_json::from_slice::<serde_json::Value>(&output.stdout).unwrap(),
        page
    );
}

#[test]
fn get_prints_exact_immutable_source() {
    let home = tempfile::tempdir().unwrap();
    let source = "# source\n\n";
    let (host, server) = serve(vec![reply(200, json!({"source":source}))]);
    let output = cli(
        &host,
        home.path(),
        &["function", "get", "work", "--version", "1"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    assert!(output.status.success(), "{}", err(&output));
    assert_eq!(out(&output), source);
    let seen = server.join().unwrap();
    assert_eq!(
        request_line(&seen[0]),
        "GET /v1/projects/default/functions/work/versions/1 HTTP/1.1"
    );
}
