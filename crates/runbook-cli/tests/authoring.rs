//! C3 authoring commands (`list`, `get`, `pull`, `push`, `publish`) against a
//! scripted fake server.
mod support;
use serde_json::{Value, json};
use support::*;

const RB: &str = "rb_01JABCDEFGHJKMNPQRSTVWXYZ4";
const OTHER: &str = "rb_01JABCDEFGHJKMNPQRSTVWXYZ5";
const RBV: &str = "rbv_01JABCDEFGHJKMNPQRSTVWXYZ6";
const SOURCE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata:\n  id: post-deploy\n  title: Post deploy\n";

fn tmp() -> tempfile::TempDir {
    tempfile::tempdir().unwrap()
}

fn page(items: Vec<Value>) -> Value {
    json!({"items": items, "next_cursor": null})
}

fn entry(id: &str, slug: &str) -> Value {
    json!({"runbook_id": id, "slug": slug, "origin": "ui", "archived": false})
}

fn draft(revision: u64, source: &str) -> Reply {
    with_etag(
        200,
        json!({"runbook_id": RB, "source": source, "revision": revision}),
        &format!("\"draft-{RB}-{revision}\""),
    )
}

fn published() -> Value {
    json!({"runbook_id": RB, "runbook_version_id": RBV, "runbook_version": 2})
}

fn spec_file(dir: &std::path::Path, source: &str) -> String {
    let path = dir.join("post-deploy.yaml");
    std::fs::write(&path, source).unwrap();
    path.to_string_lossy().into_owned()
}

fn lines(seen: &[String]) -> Vec<String> {
    seen.iter().map(|r| request_line(r).to_owned()).collect()
}

fn is_write(line: &str) -> bool {
    !line.starts_with("GET ")
}

#[test]
fn push_updates_draft_with_if_match_then_publishes() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        problem(428, "request.if_match_required"),
        draft(3, "old"),
        with_etag(
            200,
            json!({"runbook_id": RB, "source": SOURCE, "revision": 4, "diagnostics": []}),
            &format!("\"draft-{RB}-4\""),
        ),
        draft(4, SOURCE),
        problem(422, "function.review_not_required"),
        reply(201, published()),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops", "--idempotency-key", "k1"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let l = lines(&seen);
    assert!(l[0].starts_with("GET /v1/projects/ops/runbooks?limit=100"));
    // The scope probe sends no If-Match, so it can never publish.
    assert!(l[1].starts_with(&format!("POST /v1/runbooks/{RB}/versions")));
    assert_eq!(header(&seen[1], "If-Match"), None);
    assert!(l[3].starts_with(&format!("PATCH /v1/runbooks/{RB}/draft")));
    assert_eq!(
        header(&seen[3], "If-Match"),
        Some(format!("\"draft-{RB}-3\"").as_str())
    );
    assert_eq!(body_of(&seen[3]), json!({"source": SOURCE}));
    assert_eq!(header(&seen[3], "Idempotency-Key"), Some("k1-draft"));
    assert!(l[5].starts_with(&format!("POST /v1/runbooks/{RB}/publish-review")));
    assert!(l[6].starts_with(&format!("POST /v1/runbooks/{RB}/versions")));
    assert_eq!(
        header(&seen[6], "If-Match"),
        Some(format!("\"draft-{RB}-4\"").as_str())
    );
    assert_eq!(header(&seen[6], "Idempotency-Key"), Some("k1-publish"));
    assert_eq!(seen.len(), 7);
    assert!(out(&o).contains("published draft revision 4"));
}

#[test]
fn push_creates_a_new_runbook_then_publishes() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(OTHER, "other")])),
        reply(200, page(vec![entry(OTHER, "other")])),
        problem(428, "request.if_match_required"),
        with_etag(
            201,
            json!({"runbook_id": RB, "source": SOURCE, "revision": 1, "diagnostics": []}),
            &format!("\"draft-{RB}-1\""),
        ),
        draft(1, SOURCE),
        problem(422, "function.review_not_required"),
        reply(201, published()),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops", "--json"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let l = lines(&seen);
    // Publish permission is confirmed in the project before creating.
    assert!(l[2].starts_with(&format!("POST /v1/runbooks/{OTHER}/versions")));
    assert!(l[3].starts_with("POST /v1/projects/ops/runbooks"));
    assert_eq!(body_of(&seen[3]), json!({"source": SOURCE}));
    assert!(l[6].starts_with(&format!("POST /v1/runbooks/{RB}/versions")));
    let printed: Value = serde_json::from_str(&out(&o)).unwrap();
    assert_eq!(printed["created"], true);
    assert_eq!(printed["published"]["runbook_version_id"], RBV);
}

#[test]
fn publishing_push_without_publish_scope_fails_before_changing_anything() {
    for existing in [true, false] {
        let home = tmp();
        let file = spec_file(home.path(), SOURCE);
        let mut script = vec![];
        if existing {
            script.push(reply(200, page(vec![entry(RB, "post-deploy")])));
        } else {
            script.push(reply(200, page(vec![entry(OTHER, "other")])));
            script.push(reply(200, page(vec![entry(OTHER, "other")])));
        }
        let mut denied = problem(403, "auth.scope_missing");
        denied.body["next_action"] = json!("ask_human_to_publish");
        script.push(denied);
        let (host, server) = serve(script);
        let o = cli(
            &host,
            home.path(),
            &["push", &file, "--project", "ops", "--json"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        let seen = server.join().unwrap();
        assert_eq!(o.status.code(), Some(1), "{}", err(&o));
        assert!(err(&o).contains("auth.scope_missing"), "{}", err(&o));
        assert!(err(&o).contains("--draft"), "{}", err(&o));
        let printed: Value = serde_json::from_str(&out(&o)).unwrap();
        assert_eq!(printed["error"]["status"], 403);
        assert_eq!(printed["next_action"], "ask_human_to_publish");
        // Only reads and the precondition-free probe: no draft, no version.
        let l = lines(&seen);
        let writes: Vec<_> = l.iter().filter(|l| is_write(l)).collect();
        assert_eq!(writes.len(), 1, "{l:?}");
        assert!(writes[0].contains("/versions"));
        assert_eq!(header(seen.last().unwrap(), "If-Match"), None);
    }
}

#[test]
fn draft_push_saves_with_if_match_and_never_publishes() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        draft(3, "old"),
        with_etag(
            200,
            json!({"runbook_id": RB, "source": SOURCE, "revision": 4, "diagnostics": []}),
            &format!("\"draft-{RB}-4\""),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &[
            "push",
            &file,
            "--project",
            "ops",
            "--draft",
            "--revision",
            "3",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let l = lines(&seen);
    assert_eq!(l.len(), 3, "{l:?}");
    assert!(l[2].starts_with(&format!("PATCH /v1/runbooks/{RB}/draft")));
    assert_eq!(
        header(&seen[2], "If-Match"),
        Some(format!("\"draft-{RB}-3\"").as_str())
    );
    assert!(!l.iter().any(|l| l.contains("/versions")));
    assert!(out(&o).contains("draft revision 4"));
}

#[test]
fn push_with_a_stale_revision_conflicts_without_writing() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        draft(5, "someone else's edit"),
    ]);
    let o = cli(
        &host,
        home.path(),
        &[
            "push",
            &file,
            "--project",
            "ops",
            "--draft",
            "--revision",
            "3",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert!(err(&o).contains("catalog.draft_conflict"), "{}", err(&o));
    assert!(!lines(&seen).iter().any(|l| is_write(l)));
}

#[test]
fn push_with_draft_problems_saves_but_does_not_publish() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        problem(428, "request.if_match_required"),
        draft(1, "old"),
        with_etag(
            200,
            json!({"runbook_id": RB, "source": SOURCE, "revision": 2,
                   "diagnostics": [{"path": "/steps", "code": "spec.required", "message": "steps is required"}]}),
            &format!("\"draft-{RB}-2\""),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(2), "{}", err(&o));
    assert!(err(&o).contains("spec.required"));
    assert_eq!(seen.len(), 4);
}

#[test]
fn first_runbook_push_checks_project_permission_before_creating() {
    for can_publish in [true, false] {
        let home = tmp();
        let file = spec_file(home.path(), SOURCE);
        let mut script = vec![reply(200, page(vec![])), reply(200, page(vec![]))];
        if can_publish {
            script.extend([
                problem(428, "request.idempotency_key_required"),
                reply(
                    201,
                    json!({"runbook_id": RB, "source": SOURCE, "revision": 1}),
                ),
                draft(1, SOURCE),
                problem(422, "function.review_not_required"),
                reply(201, published()),
            ]);
        } else {
            script.push(problem(403, "auth.scope_missing"));
        }
        let (host, server) = serve(script);
        let output = cli(
            &host,
            home.path(),
            &["push", &file, "--project", "ops", "--json"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        assert_eq!(
            output.status.code(),
            Some(i32::from(!can_publish)),
            "{}",
            err(&output)
        );
        let seen = server.join().unwrap();
        let writes: Vec<_> = seen.iter().filter(|r| is_write(request_line(r))).collect();
        assert_eq!(
            request_line(writes[0]),
            "POST /v1/projects/ops/sync HTTP/1.1"
        );
        assert_eq!(header(writes[0], "Idempotency-Key"), None);
        let printed: Value = serde_json::from_str(&out(&output)).unwrap();
        if can_publish {
            assert_eq!(writes.len(), 4);
            assert_eq!(
                request_line(writes[1]),
                "POST /v1/projects/ops/runbooks HTTP/1.1"
            );
            assert_eq!(printed["created"], true);
            assert_eq!(printed["published"]["runbook_version_id"], RBV);
        } else {
            assert_eq!(writes.len(), 1);
            assert_eq!(printed["error"]["code"], "auth.scope_missing");
        }
    }
}

#[test]
fn draft_push_creates_without_a_scope_probe() {
    let home = tmp();
    let file = spec_file(home.path(), SOURCE);
    let (host, server) = serve(vec![
        reply(200, page(vec![])),
        with_etag(
            201,
            json!({"runbook_id": RB, "source": SOURCE, "revision": 1, "diagnostics": []}),
            &format!("\"draft-{RB}-1\""),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops", "--draft"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(lines(&seen).len(), 2);
    assert!(out(&o).contains("created post-deploy"));
}

#[test]
fn publish_without_scope_asks_a_human() {
    let home = tmp();
    let (host, server) = serve(vec![draft(4, SOURCE), problem(403, "auth.scope_missing")]);
    let o = cli(
        &host,
        home.path(),
        &["publish", RB, "--json"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(1));
    assert_eq!(
        header(&seen[1], "If-Match"),
        Some(format!("\"draft-{RB}-4\"").as_str())
    );
    let printed: Value = serde_json::from_str(&out(&o)).unwrap();
    assert_eq!(printed["next_action"], "ask_human_to_publish");
}

#[test]
fn publish_by_slug_publishes_the_current_draft() {
    let home = tmp();
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        draft(4, SOURCE),
        problem(422, "function.review_not_required"),
        reply(201, published()),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["publish", "post-deploy", "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(body_of(&seen[3]), json!({}));
    assert!(out(&o).contains("published draft revision 4"));
}

#[test]
fn pull_writes_the_draft_source_to_a_file() {
    let home = tmp();
    let target = home.path().join("out.yaml");
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        draft(7, SOURCE),
    ]);
    let o = cli(
        &host,
        home.path(),
        &[
            "pull",
            "post-deploy",
            "--project",
            "ops",
            "-o",
            target.to_str().unwrap(),
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(std::fs::read_to_string(&target).unwrap(), SOURCE);
    assert!(request_line(&seen[1]).starts_with(&format!("GET /v1/runbooks/{RB}/draft")));
    assert!(err(&o).contains("draft revision 7"));
}

#[test]
fn a_slug_without_a_project_is_a_usage_error() {
    let home = tmp();
    let (host, server) = serve(vec![]);
    let o = cli(
        &host,
        home.path(),
        &["get", "post-deploy"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(2));
}

#[test]
fn list_and_get_show_the_catalog() {
    let home = tmp();
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        reply(200, entry(RB, "post-deploy")),
        reply(
            200,
            json!({"runbook_id": RB, "runbook_version_id": RBV, "runbook_version": 2, "source": "secret-ish"}),
        ),
        reply(
            200,
            json!({
                "inputs": {"type": "object", "properties": {"service": {"type": "string"}}},
                "fields": {"type": "object"},
                "steps": [{"id": "smoke", "title": "Smoke tests", "kind": "task", "steps": []}],
                "finally": [],
            }),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["list", "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(out(&o).contains(&format!("{RB}  post-deploy  ui")));
    let o = cli(
        &host,
        home.path(),
        &["get", RB, "--json"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let printed: Value = serde_json::from_str(&out(&o)).unwrap();
    assert_eq!(printed["latest_version"]["runbook_version"], 2);
    assert!(!out(&o).contains("secret-ish"));
    assert!(request_line(&seen[2]).starts_with(&format!("GET /v1/runbooks/{RB}/versions/latest")));
    // CLI3: the input schema and step outline of that version.
    assert!(
        request_line(&seen[3]).starts_with(&format!("GET /v1/runbooks/{RB}/versions/{RBV}/form"))
    );
    assert_eq!(
        printed["input_schema"]["properties"]["service"]["type"],
        "string"
    );
    assert_eq!(
        printed["outline"],
        json!({"steps": [{"id": "smoke", "title": "Smoke tests", "kind": "task", "steps": []}], "finally": []})
    );
}

const TWO_STEPS: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata:\n  id: post-deploy\n  title: Post deploy\nspec:\n  steps:\n    - id: check\n      title: Check\n    - id: again\n      title: Again\n";

#[test]
fn push_warns_when_the_worst_case_is_over_the_servers_step_cap() {
    let home = tmp();
    let file = spec_file(home.path(), TWO_STEPS);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        problem(428, "request.if_match_required"),
        draft(3, "old"),
        with_etag(
            200,
            json!({"runbook_id": RB, "source": TWO_STEPS, "revision": 4, "diagnostics": []}),
            &format!("\"draft-{RB}-4\""),
        ),
        draft(4, TWO_STEPS),
        problem(422, "function.review_not_required"),
        reply(201, published()),
        reply(
            200,
            json!({"edition": "self_hosted", "limits": {"step_runs": 1}}),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops", "--json"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(lines(&seen).last().unwrap().starts_with("GET /v1/meta"));
    assert!(
        err(&o).contains("warning: worst case 2 step runs is over this server's limit of 1"),
        "{}",
        err(&o)
    );
    let out: Value = serde_json::from_slice(&o.stdout).unwrap();
    assert!(
        out["step_cap_warning"]
            .as_str()
            .unwrap()
            .contains("limit of 1")
    );
}

#[test]
fn push_under_the_cap_says_nothing() {
    let home = tmp();
    let file = spec_file(home.path(), TWO_STEPS);
    let (host, server) = serve(vec![
        reply(200, page(vec![entry(RB, "post-deploy")])),
        problem(428, "request.if_match_required"),
        draft(4, TWO_STEPS),
        draft(4, TWO_STEPS),
        problem(422, "function.review_not_required"),
        reply(201, published()),
        reply(
            200,
            json!({"edition": "self_hosted", "limits": {"step_runs": 5}}),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["push", &file, "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!err(&o).contains("warning"), "{}", err(&o));
}

#[test]
fn publish_can_review_or_request_approval_for_the_same_revision() {
    for review_only in [true, false] {
        let home = tmp();
        let review = json!({
            "review_token": "sealed-review",
            "draft_revision": 4,
            "classification": "widening",
            "reasons": [{"code":"function.binding_changed","path":"/spec/steps/0/connections/data"}],
            "disposition": "proposal",
        });
        let proposal = json!({
            "status":"open","proposal_id":"pp_example","expires_at":42,
            "review_url":"https://example.test/p/ops/publish-proposals/pp_example",
        });
        let mut replies = vec![draft(4, SOURCE), reply(200, review)];
        if !review_only {
            replies.push(reply(202, proposal.clone()));
        }
        let (host, server) = serve(replies);
        let mut args = vec![
            "publish",
            RB,
            "--revision",
            "4",
            "--idempotency-key",
            "review-k",
            "--json",
        ];
        if review_only {
            args.push("--review-only");
        }
        let output = cli(&host, home.path(), &args, &[("RUNBOOK_TOKEN", PAT)]);
        let seen = server.join().unwrap();
        assert_eq!(output.status.code(), Some(0), "{}", err(&output));
        let result: Value = serde_json::from_str(&out(&output)).unwrap();
        assert_eq!(result["review"]["classification"], "widening");
        assert_eq!(result["draft_revision"], 4);
        assert_eq!(
            request_line(&seen[1]),
            format!("POST /v1/runbooks/{RB}/publish-review HTTP/1.1")
        );
        assert_eq!(
            header(&seen[1], "If-Match"),
            Some(format!("\"draft-{RB}-4\"").as_str())
        );
        if review_only {
            assert_eq!(seen.len(), 2);
            assert_eq!(result["status"], "reviewed");
        } else {
            assert_eq!(result["status"], "approval_requested");
            assert_eq!(result["review_url"], proposal["review_url"]);
            assert_eq!(
                request_line(&seen[2]),
                format!("POST /v1/runbooks/{RB}/publish-review/confirm HTTP/1.1")
            );
            assert_eq!(header(&seen[2], "Idempotency-Key"), Some("review-k"));
            assert_eq!(body_of(&seen[2]), json!({"review_token":"sealed-review"}));
        }
    }
}

#[test]
fn run_start_interprets_literals_against_the_pinned_published_version() {
    let home = tmp();
    let (host, server) = serve(vec![
        reply(200, entry(RB, "post-deploy")),
        reply(200, published()),
        reply(
            200,
            json!({"inputs":{"properties":{
                "request_id":{"type":"string"},"count":{"type":"integer"},"explicit":{"type":"string"}
            }}}),
        ),
        reply(201, json!({"id":"exe_example","status":"queued"})),
    ]);
    let output = cli(
        &host,
        home.path(),
        &[
            "run",
            "start",
            "post-deploy",
            "--project",
            "ops",
            "--input",
            "request_id=123",
            "--input",
            "count=5",
            "--input-json",
            "explicit=\"null\"",
            "--field",
            "enabled=true",
            "--json",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(output.status.code(), Some(0), "{}", err(&output));
    assert!(request_line(&seen[1]).contains("/versions/latest"));
    assert!(request_line(&seen[2]).contains(&format!("/versions/{RBV}/form")));
    assert_eq!(body_of(&seen[3])["version"], RBV);
    assert_eq!(
        body_of(&seen[3])["inputs"],
        json!({"request_id":"123","count":5,"explicit":"null"})
    );
    assert_eq!(body_of(&seen[3])["fields"], json!({"enabled":true}));
}

#[test]
fn list_hides_archived_without_losing_the_page_cursor() {
    let home = tmp();
    let data = json!({"items":[{"archived":true,"slug":"old"}],"next_cursor":"more"});
    let (host, server) = serve(vec![reply(200, data.clone()), reply(200, data.clone())]);
    for include in [false, true] {
        let mut args = vec!["list", "--project", "ops", "--json"];
        if include {
            args.push("--include-archived");
        }
        let o = cli(&host, home.path(), &args, &[("RUNBOOK_TOKEN", PAT)]);
        assert!(o.status.success(), "{}", err(&o));
        let page: Value = serde_json::from_slice(&o.stdout).unwrap();
        assert_eq!(page["next_cursor"], "more");
        assert_eq!(
            page["items"].as_array().unwrap().len(),
            usize::from(include)
        );
    }
    server.join().unwrap();
}
