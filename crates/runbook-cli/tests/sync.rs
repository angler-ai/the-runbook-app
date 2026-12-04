//! `runbook sync push` / `pull` (2026-11-17) against a scripted fake server.
mod support;
use serde_json::json;
use support::*;

const ALPHA: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: alpha, title: A}\nspec:\n  steps:\n    - {id: w, title: W}\n";

fn folder(files: &[(&str, &str)]) -> tempfile::TempDir {
    let dir = tempfile::tempdir().unwrap();
    for (name, source) in files {
        let path = dir.path().join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, source).unwrap();
    }
    dir
}

#[test]
fn push_sends_the_folder_with_its_commit_and_prints_each_action() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[
        ("alpha.yaml", ALPHA),
        ("notes.md", "not a runbook"),
        ("beta.yml", ALPHA),
    ]);
    let (host, server) = serve(vec![reply(
        200,
        json!({"dry_run": false, "commit_sha": "abc", "branch": "main", "runbooks": [
            {"path": "x/alpha.yaml", "slug": "alpha", "runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "action": "create", "runbook_version": 1, "runbook_version_id": "rbv_01JABCDEFGHJKMNPQRSTVWXYZ6"},
            {"slug": "old", "runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ5", "action": "archive"}
        ]}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "push",
            dir.path().to_str().unwrap(),
            "--project",
            "ops",
            "--commit",
            "abc",
            "--branch",
            "main",
            "--prune",
            "--idempotency-key",
            "k",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(request_line(&seen[0]).starts_with("POST /v1/projects/ops/sync"));
    assert_eq!(header(&seen[0], "Idempotency-Key"), Some("k-ops"));
    let body = body_of(&seen[0]);
    assert_eq!(body["commit_sha"], "abc");
    assert_eq!(body["branch"], "main");
    assert_eq!(body["prune"], true);
    assert_eq!(body["dry_run"], false);
    let files = body["files"].as_array().unwrap();
    assert_eq!(files.len(), 2, "only .yaml and .yml files: {body}");
    assert!(files[0]["path"].as_str().unwrap().ends_with("alpha.yaml"));
    assert_eq!(files[0]["source"], ALPHA);
    let text = out(&o);
    assert!(text.contains("ops: 2 runbooks"), "{text}");
    assert!(text.contains("create    alpha v1"), "{text}");
    assert!(text.contains("archive   old"), "{text}");
}

#[test]
fn a_refused_batch_lists_each_files_errors_and_exits_2() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[("alpha.yaml", ALPHA)]);
    let (host, server) = serve(vec![reply(
        422,
        json!({"code": "sync.invalid", "status": 422, "files": [
            {"path": "runbooks/alpha.yaml", "errors": [
                {"path": "/spec/steps/0/type", "code": "spec.unknown_key", "message": "unknown key", "line": 7, "column": 7}
            ]}
        ]}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "push",
            dir.path().to_str().unwrap(),
            "--project",
            "ops",
            "--dry-run",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(2));
    assert_eq!(body_of(&seen[0])["dry_run"], true);
    let e = err(&o);
    assert!(e.contains("nothing was published"), "{e}");
    assert!(
        e.contains("runbooks/alpha.yaml:7:7: spec.unknown_key /spec/steps/0/type unknown key"),
        "{e}"
    );
}

#[test]
fn each_project_pushes_every_project_folder() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[
        ("app/alpha.yaml", ALPHA),
        ("data/alpha.yaml", ALPHA),
        ("README.md", "x"),
    ]);
    let ok = || reply(200, json!({"dry_run": true, "runbooks": []}));
    let (host, server) = serve(vec![ok(), ok()]);
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "push",
            dir.path().to_str().unwrap(),
            "--each-project",
            "--dry-run",
        ],
        &[
            ("RUNBOOK_TOKEN", PAT),
            ("RUNBOOK_PROJECT", "ignored"),
            ("RUNBOOK_TOKEN_APP", "trb_svc_app"),
        ],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(request_line(&seen[0]).starts_with("POST /v1/projects/app/sync"));
    assert!(request_line(&seen[1]).starts_with("POST /v1/projects/data/sync"));
    // Each project's own token when set (a service token is per project).
    assert_eq!(
        header(&seen[0], "Authorization"),
        Some("Bearer trb_svc_app")
    );
    assert_eq!(
        header(&seen[1], "Authorization"),
        Some(&*format!("Bearer {PAT}"))
    );
}

#[test]
fn pull_writes_each_published_runbook() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let (host, server) = serve(vec![
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 3},
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ5", "slug": "draft-only", "origin": "ui", "archived": false},
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ6", "slug": "gone", "origin": "git", "archived": true, "latest_version": 1}
            ], "next_cursor": null}),
        ),
        reply(200, json!({"source": ALPHA, "runbook_version": 3})),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(
        request_line(&seen[1])
            .starts_with("GET /v1/runbooks/rb_01JABCDEFGHJKMNPQRSTVWXYZ4/versions/3")
    );
    assert_eq!(
        std::fs::read_to_string(target.join("alpha.yaml")).unwrap(),
        ALPHA
    );
    assert!(!target.join("gone.yaml").exists());
    assert!(
        err(&o).contains("skipped ops/draft-only: never published"),
        "{}",
        err(&o)
    );
}

#[test]
fn review_receipts_report_pending_and_terminal_states() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[("alpha.yaml", ALPHA)]);
    let link = "/projects/ops/git/reviews/gsb_01JABCDEFGHJKMNPQRSTVWXYZ4";
    let (host, server) = serve(
        [
            "pending",
            "unchanged",
            "published",
            "rejected",
            "superseded",
            "pending",
        ]
        .map(|state| {
            reply(
                200,
                json!({"state": state, "review_url": link, "runbooks": []}),
            )
        })
        .to_vec(),
    );
    for (label, code) in [
        ("Accepted for review", 0),
        ("Unchanged", 0),
        ("Published", 0),
        ("Rejected", 1),
        ("Superseded", 1),
    ] {
        let result = cli(
            &host,
            home.path(),
            &[
                "sync",
                "push",
                dir.path().to_str().unwrap(),
                "--project",
                "ops",
            ],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        assert_eq!(result.status.code(), Some(code), "{}", err(&result));
        assert!(out(&result).contains(label), "{}", out(&result));
        assert!(out(&result).contains(link));
    }
    let result = cli(
        &host,
        home.path(),
        &[
            "sync",
            "push",
            dir.path().to_str().unwrap(),
            "--project",
            "ops",
            "--json",
            "--retry-batch",
            "gsb_01JABCDEFGHJKMNPQRSTVWXYZ4",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    assert_eq!(result.status.code(), Some(0), "{}", err(&result));
    let result: serde_json::Value = serde_json::from_str(&out(&result)).unwrap();
    assert_eq!(result["projects"][0]["body"]["state"], "pending");
    assert_eq!(result["projects"][0]["body"]["review_url"], link);
    let seen = server.join().unwrap();
    assert_eq!(
        body_of(&seen[5])["retry_batch_id"],
        "gsb_01JABCDEFGHJKMNPQRSTVWXYZ4"
    );
    assert_ne!(
        header(&seen[0], "Idempotency-Key"),
        header(&seen[5], "Idempotency-Key")
    );
}

const FUNCTION_BATCH: &str = "apiVersion: therunbook.app/v1
kind: Runbook
metadata: {id: alpha, title: A}
spec:
  functions: {py: ./functions/work.py, ts: functions/write.ts}
  steps: [{id: w, title: W}]
";

#[test]
fn native_dry_run_uploads_exact_dependency_bytes_in_one_request() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[
        ("alpha.yaml", FUNCTION_BATCH),
        ("functions/work.py", "# Python\n"),
        ("functions/write.ts", "// TypeScript\n"),
        ("functions/ignored.py", "# unrelated\n"),
    ]);
    let (host, server) = serve(vec![
        reply(200, json!({"capabilities":{"functions":true}})),
        reply(
            200,
            json!({"dry_run":true,"blockers":[{"code":"function.no_runner"}]}),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "push", dir.path().to_str().unwrap(), "--dry-run"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(request_line(&seen[0]), "GET /v1/meta HTTP/1.1");
    assert_eq!(seen.len(), 2);
    let body = body_of(&seen[1]);
    assert_eq!(body["dry_run"], true);
    assert_eq!(
        body["dependencies"],
        json!([
            {"kind":"function", "path":"functions/work.py", "source":"# Python\n",
             "digest":runbook_spec::functions::source_digest("# Python\n")},
            {"kind":"function", "path":"functions/write.ts", "source":"// TypeScript\n",
             "digest":runbook_spec::functions::source_digest("// TypeScript\n")},
        ])
    );
    assert!(out(&o).contains("Validation passed"), "{}", out(&o));
    assert!(out(&o).contains("function.no_runner"), "{}", out(&o));
}

#[test]
fn cloudflare_rejects_a_submitted_function_file_before_push() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[("alpha.yaml", ALPHA), ("work.ts", "// Function")]);
    let (host, server) = serve(vec![reply(
        200,
        json!({"capabilities":{"functions":false}}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "push", dir.path().to_str().unwrap(), "--dry-run"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(request_line(&seen[0]), "GET /v1/meta HTTP/1.1");
    assert_eq!(o.status.code(), Some(2));
    assert!(err(&o).contains("self-hosted PostgreSQL"), "{}", err(&o));
}

const SKILL_SOURCE: &str = "apiVersion: therunbook.app/v1
kind: Runbook
metadata: {id: alpha, title: A}
spec:
  skills: {local: ./skills/check, unrelated: ./skills/missing}
  steps:
    - {id: work, title: Work, skill: 'skill://pre-uploaded'}
  finally:
    - {id: cleanup, title: Cleanup, skill: local}
";
const SKILL_MD: &str = "---\nname: check\ndescription: Check the result\n---\n";

#[test]
fn native_sync_sends_only_used_local_skills_and_preserves_dependency_only_changes() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[
        ("alpha.yaml", SKILL_SOURCE),
        ("skills/check/SKILL.md", SKILL_MD),
        ("skills/check/references/body.txt", "initial"),
    ]);
    let read_manifest = || {
        let (host, server) = serve(vec![
            reply(200, json!({"capabilities":{"functions":true}})),
            reply(200, json!({"state":"pending"})),
        ]);
        let o = cli(
            &host,
            home.path(),
            &["sync", "push", dir.path().to_str().unwrap(), "--json"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        let seen = server.join().unwrap();
        assert!(o.status.success(), "{}", err(&o));
        assert_eq!(seen.len(), 2);
        assert!(request_line(&seen[1]).starts_with("POST /v1/projects/default/sync "));
        body_of(&seen[1])
    };
    let initial = read_manifest();
    std::fs::write(
        dir.path().join("skills/check/references/body.txt"),
        "edited",
    )
    .unwrap();
    let edited = read_manifest();
    assert_eq!(initial["files"], edited["files"]);
    for manifest in [&initial, &edited] {
        let dependencies = manifest["dependencies"].as_array().unwrap();
        assert_eq!(dependencies.len(), 1);
        assert_eq!(dependencies[0]["path"], "skills/check");
        assert_eq!(dependencies[0]["kind"], "skill");
        assert_eq!(dependencies[0]["files"].as_array().unwrap().len(), 2);
    }
    assert_ne!(
        initial["dependencies"][0]["digest"],
        edited["dependencies"][0]["digest"]
    );
}

#[test]
fn yaml_only_sync_uses_pre_uploaded_skill_resolution_without_collecting_local_files() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[("alpha.yaml", SKILL_SOURCE)]);
    for meta in [json!({"capabilities":{"functions":false}}), json!({})] {
        let (host, server) = serve(vec![
            reply(200, meta),
            reply(200, json!({"dry_run":true,"runbooks":[]})),
        ]);
        let o = cli(
            &host,
            home.path(),
            &["sync", "push", dir.path().to_str().unwrap(), "--dry-run"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        let seen = server.join().unwrap();
        assert!(o.status.success(), "{}", err(&o));
        assert_eq!(seen.len(), 2);
        assert!(body_of(&seen[1]).get("dependencies").is_none());
    }
}
