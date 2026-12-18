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
fn push_prints_each_runbooks_publish_warnings() {
    let home = tempfile::tempdir().unwrap();
    let dir = folder(&[(
        "alpha.yaml",
        "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: alpha, title: A}\nspec:\n  steps: [{id: a, title: A}]\n",
    )]);
    let (host, server) = serve(vec![reply(
        200,
        json!({"dry_run":true,"runbooks":[{"action":"update","slug":"alpha","path":"alpha.yaml",
            "warnings":[{"code":"spec.skippable_output_read","path":"/spec/outputs/x","line":7,"column":5,
                "message":"This reads steps.a.outputs, but step `a` may be skipped."}]}]}),
    )]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "push", dir.path().to_str().unwrap(), "--dry-run"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(
        out(&o).contains(
            "    warning:7:5: spec.skippable_output_read /spec/outputs/x This reads steps.a.outputs"
        ),
        "{}",
        out(&o)
    );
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

const MIRROR_YAML: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: alpha, title: A}\nspec:\n  functions: {work: ./functions/work.py}\n  skills: {check: ./skills/check}\n  steps: [{id: w, title: W, skill: check}]\n";
const SKILL_HASH: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";

fn b64(text: &str) -> String {
    use base64::Engine;
    base64::engine::general_purpose::STANDARD.encode(text)
}

fn mirror_replies(function_source: &str) -> Vec<support::Reply> {
    vec![
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 1}
            ], "next_cursor": null}),
        ),
        reply(
            200,
            json!({"source": MIRROR_YAML, "runbook_version": 1, "dependencies": {
                "functions": [{"path": "./functions/work.py", "name": "work", "version": 2, "digest": runbook_spec::functions::source_digest(function_source)}],
                "skills": [{"path": "./skills/check", "name": "check", "hash": SKILL_HASH}]
            }}),
        ),
        reply(200, json!({"source": function_source})),
        reply(
            200,
            json!({"name": "check", "files": [
                {"path": "SKILL.md", "content": b64("---\nname: check\ndescription: Check the result\n---\n")},
                {"path": "references/body.txt", "content": b64("body\n")}
            ]}),
        ),
    ]
}

#[test]
fn pull_writes_pinned_function_and_skill_dependencies() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(request_line(&seen[2]).starts_with("GET /v1/projects/ops/functions/work/versions/2"));
    assert!(request_line(&seen[3]).starts_with("GET /v1/projects/ops/skills/"));
    assert_eq!(
        std::fs::read_to_string(target.join("alpha.yaml")).unwrap(),
        MIRROR_YAML
    );
    assert_eq!(
        std::fs::read_to_string(target.join("functions/work.py")).unwrap(),
        "# pinned work\n"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("skills/check/SKILL.md")).unwrap(),
        "---\nname: check\ndescription: Check the result\n---\n"
    );
    assert_eq!(
        std::fs::read_to_string(target.join("skills/check/references/body.txt")).unwrap(),
        "body\n"
    );
}

#[test]
fn pull_then_push_dry_run_round_trips() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    // Push the pulled mirror straight back as a dry run.
    let (host, server) = serve(vec![
        reply(200, json!({"capabilities":{"functions":true}})),
        reply(
            200,
            json!({"dry_run":true,"runbooks":[{"slug":"alpha","action":"unchanged"}]}),
        ),
    ]);
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "push",
            target.to_str().unwrap(),
            "--project",
            "ops",
            "--dry-run",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    let seen = server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let body = body_of(&seen[1]);
    assert_eq!(body["dry_run"], true);
    let paths: Vec<&str> = body["files"]
        .as_array()
        .unwrap()
        .iter()
        .map(|f| f["path"].as_str().unwrap())
        .collect();
    assert!(paths.iter().any(|p| p.ends_with("alpha.yaml")), "{paths:?}");
    let dependencies = body["dependencies"].as_array().unwrap();
    assert!(
        dependencies
            .iter()
            .any(|d| d["path"] == "functions/work.py" && d["kind"] == "function"),
        "{dependencies:?}"
    );
    assert!(
        dependencies
            .iter()
            .any(|d| d["path"] == "skills/check" && d["kind"] == "skill"),
        "{dependencies:?}"
    );
}

#[test]
fn pull_pin_conflict_names_both_runbooks_and_writes_nothing() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let beta_yaml = MIRROR_YAML.replace("id: alpha", "id: beta");
    let (host, server) = serve(vec![
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 1},
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ5", "slug": "beta", "origin": "ui", "archived": false, "latest_version": 1}
            ], "next_cursor": null}),
        ),
        reply(
            200,
            json!({"source": MIRROR_YAML, "runbook_version": 1, "dependencies": {
                "functions": [{"path": "./functions/work.py", "name": "work", "version": 2, "digest": runbook_spec::functions::source_digest("# version two\n")}],
                "skills": []
            }}),
        ),
        reply(200, json!({"source": "# version two\n"})),
        reply(
            200,
            json!({"source": beta_yaml, "runbook_version": 1, "dependencies": {
                "functions": [{"path": "./functions/work.py", "name": "work", "version": 3, "digest": runbook_spec::functions::source_digest("# version three\n")}],
                "skills": []
            }}),
        ),
        reply(200, json!({"source": "# version three\n"})),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", out(&o));
    let message = format!("{}{}", out(&o), err(&o));
    assert!(
        message.contains("pin conflict at 'functions/work.py'"),
        "{message}"
    );
    assert!(
        message.contains("alpha v1") && message.contains("beta v1"),
        "{message}"
    );
    assert!(
        message.contains("work v2") && message.contains("work v3"),
        "{message}"
    );
    assert!(!target.join("alpha.yaml").exists());
    assert!(!target.join("functions/work.py").exists());
}

#[test]
fn pull_is_deterministic_and_prune_removes_stale_files() {
    let pull_into = |target: &std::path::Path| {
        let home = tempfile::tempdir().unwrap();
        let (host, server) = serve(mirror_replies("# pinned work\n"));
        let o = cli(
            &host,
            home.path(),
            &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        server.join().unwrap();
        assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    };
    let first = tempfile::tempdir().unwrap();
    let second = tempfile::tempdir().unwrap();
    pull_into(&first.path().join("ops"));
    pull_into(&second.path().join("ops"));
    let snapshot = |root: &std::path::Path| -> Vec<(String, Vec<u8>)> {
        let mut out = vec![];
        fn walk(root: &std::path::Path, dir: &std::path::Path, out: &mut Vec<(String, Vec<u8>)>) {
            for entry in std::fs::read_dir(dir).unwrap() {
                let path = entry.unwrap().path();
                if path.is_dir() {
                    walk(root, &path, out);
                } else {
                    out.push((
                        path.strip_prefix(root)
                            .unwrap()
                            .to_string_lossy()
                            .into_owned(),
                        std::fs::read(&path).unwrap(),
                    ));
                }
            }
        }
        walk(root, root, &mut out);
        out.sort();
        out
    };
    assert_eq!(
        snapshot(&first.path().join("ops")),
        snapshot(&second.path().join("ops"))
    );
    // A stale file survives a plain pull and disappears with --prune
    // once a previous pull's manifest recorded it.
    let target = first.path().join("ops");
    std::fs::write(target.join("stale.yaml"), "old").unwrap();
    pull_into(&target);
    assert!(target.join("stale.yaml").exists());
    let manifest_path = target.join(".runbook-mirror.json");
    let mut manifest: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    manifest["files"]
        .as_array_mut()
        .unwrap()
        .push("stale.yaml".into());
    std::fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "pull",
            target.to_str().unwrap(),
            "--project",
            "ops",
            "--prune",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!target.join("stale.yaml").exists());
    assert!(target.join("alpha.yaml").exists());
}

#[test]
fn pull_rejects_traversal_git_and_case_colliding_paths() {
    let run_pull = |replies: Vec<support::Reply>| -> (std::process::Output, tempfile::TempDir, std::path::PathBuf) {
        let home = tempfile::tempdir().unwrap();
        let dir = tempfile::tempdir().unwrap();
        let target = dir.path().join("ops");
        let (host, server) = serve(replies);
        let o = cli(
            &host,
            home.path(),
            &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
            &[("RUNBOOK_TOKEN", PAT)],
        );
        server.join().unwrap();
        (o, dir, target)
    };
    let list = || {
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 1}
            ], "next_cursor": null}),
        )
    };
    let version = |deps: serde_json::Value| {
        reply(
            200,
            json!({"source": MIRROR_YAML, "runbook_version": 1, "dependencies": deps}),
        )
    };
    // A function path escaping the project folder.
    let (o, dir, target) = run_pull(vec![
        list(),
        version(json!({
            "functions": [{"path": "../../.github/workflows/x.yml", "name": "work", "version": 1, "digest": "abc"}],
            "skills": []
        })),
    ]);
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!dir.path().join(".github").exists());
    assert!(!target.join("alpha.yaml").exists());
    // A skill file landing in .git.
    let (o, _dir, target) = run_pull(vec![
        list(),
        version(json!({
            "functions": [],
            "skills": [{"path": "./skills/check", "name": "check", "hash": SKILL_HASH}]
        })),
        reply(
            200,
            json!({"name": "check", "files": [
                {"path": "../../.git/hooks/x", "content": b64("evil")}
            ]}),
        ),
    ]);
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!target.join(".git").exists());
    assert!(!target.join("alpha.yaml").exists());
    // Two paths that differ only by case.
    let digest = runbook_spec::functions::source_digest("# x\n");
    let (o, _dir, target) = run_pull(vec![
        list(),
        version(json!({
            "functions": [
                {"path": "./functions/work.py", "name": "work", "version": 1, "digest": digest},
                {"path": "./Functions/Work.py", "name": "work", "version": 1, "digest": digest}
            ],
            "skills": []
        })),
        reply(200, json!({"source": "# x\n"})),
    ]);
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    let message = format!("{}{}", out(&o), err(&o));
    assert!(message.contains("differ only by case"), "{message}");
    assert!(!target.join("alpha.yaml").exists());
}

#[test]
fn pull_fails_on_function_digest_mismatch() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let wrong = runbook_spec::functions::source_digest("# other\n");
    let (host, server) = serve(vec![
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 1}
            ], "next_cursor": null}),
        ),
        reply(
            200,
            json!({"source": MIRROR_YAML, "runbook_version": 1, "dependencies": {
                "functions": [{"path": "./functions/work.py", "name": "work", "version": 2, "digest": wrong}],
                "skills": []
            }}),
        ),
        reply(200, json!({"source": "# pinned work\n"})),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(format!("{}{}", out(&o), err(&o)).contains("digest does not match"));
    assert!(!target.join("functions/work.py").exists());
}

#[cfg(unix)]
#[test]
fn prune_respects_manifest_git_and_symlinks() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    // First run, no manifest: refuse and keep the foreign file.
    std::fs::create_dir_all(&target).unwrap();
    std::fs::write(target.join("mine.txt"), "keep").unwrap();
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "pull",
            target.to_str().unwrap(),
            "--project",
            "ops",
            "--prune",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(format!("{}{}", out(&o), err(&o)).contains("refusing to prune"));
    assert_eq!(
        std::fs::read_to_string(target.join("mine.txt")).unwrap(),
        "keep"
    );
    std::fs::remove_file(target.join("mine.txt")).unwrap();

    // A normal pull writes the manifest.
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(target.join(".runbook-mirror.json").exists());

    // Record a stale file, a .git file and a path through a symlink.
    std::fs::write(target.join("stale.yaml"), "old").unwrap();
    std::fs::create_dir_all(target.join(".git/hooks")).unwrap();
    std::fs::write(target.join(".git/hooks/keep"), "hook").unwrap();
    let outside = tempfile::tempdir().unwrap();
    std::fs::write(outside.path().join("victim.txt"), "outside").unwrap();
    std::os::unix::fs::symlink(outside.path(), target.join("linked")).unwrap();
    let manifest_path = target.join(".runbook-mirror.json");
    let mut manifest: serde_json::Value =
        serde_json::from_str(&std::fs::read_to_string(&manifest_path).unwrap()).unwrap();
    manifest["files"]
        .as_array_mut()
        .unwrap()
        .extend(["stale.yaml".into(), "linked/victim.txt".into()]);
    std::fs::write(&manifest_path, serde_json::to_string(&manifest).unwrap()).unwrap();

    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &[
            "sync",
            "pull",
            target.to_str().unwrap(),
            "--project",
            "ops",
            "--prune",
        ],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!target.join("stale.yaml").exists());
    assert_eq!(
        std::fs::read_to_string(target.join(".git/hooks/keep")).unwrap(),
        "hook"
    );
    assert_eq!(
        std::fs::read_to_string(outside.path().join("victim.txt")).unwrap(),
        "outside"
    );
}

#[cfg(unix)]
#[test]
fn pull_rejects_symlinked_project_folder_and_manifest() {
    // Project folder itself is a symlink: never write through it.
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let real = dir.path().join("real");
    std::fs::create_dir_all(&real).unwrap();
    let target = dir.path().join("ops");
    std::os::unix::fs::symlink(&real, &target).unwrap();
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(format!("{}{}", out(&o), err(&o)).contains("through a symlink"));
    assert!(!real.join("alpha.yaml").exists());

    // A symlinked manifest is refused, and its target is never written.
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    let outside = dir.path().join("outside.json");
    std::fs::write(&outside, "original").unwrap();
    std::fs::remove_file(target.join(".runbook-mirror.json")).unwrap();
    std::os::unix::fs::symlink(&outside, target.join(".runbook-mirror.json")).unwrap();
    let (host, server) = serve(mirror_replies("# pinned work\n"));
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(std::fs::read_to_string(&outside).unwrap(), "original");
}

#[test]
fn pull_carry_forward_keeps_earlier_files_prunable() {
    let pull_with = |replies: Vec<support::Reply>, target: &std::path::Path, extra: &[&str]| {
        let home = tempfile::tempdir().unwrap();
        let (host, server) = serve(replies);
        let mut args = vec!["sync", "pull", target.to_str().unwrap(), "--project", "ops"];
        args.extend_from_slice(extra);
        let o = cli(&host, home.path(), &args, &[("RUNBOOK_TOKEN", PAT)]);
        server.join().unwrap();
        o
    };
    let empty_list = || reply(200, json!({"items": [], "next_cursor": null}));
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let o = pull_with(mirror_replies("# pinned work\n"), &target, &[]);
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(target.join("alpha.yaml").exists());
    // The runbook vanishes from the catalog. A plain pull leaves the file
    // and keeps it in the manifest; a later --prune can still remove it.
    let o = pull_with(vec![empty_list()], &target, &[]);
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(target.join("alpha.yaml").exists());
    let manifest: serde_json::Value = serde_json::from_str(
        &std::fs::read_to_string(target.join(".runbook-mirror.json")).unwrap(),
    )
    .unwrap();
    assert!(
        manifest["files"]
            .as_array()
            .unwrap()
            .iter()
            .any(|f| f == "alpha.yaml"),
        "{manifest}"
    );
    let o = pull_with(vec![empty_list()], &target, &["--prune"]);
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(!target.join("alpha.yaml").exists());
}

#[test]
fn pull_rejects_case_colliding_directories() {
    let home = tempfile::tempdir().unwrap();
    let dir = tempfile::tempdir().unwrap();
    let target = dir.path().join("ops");
    let digest = runbook_spec::functions::source_digest("# x\n");
    let (host, server) = serve(vec![
        reply(
            200,
            json!({"items": [
                {"runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4", "slug": "alpha", "origin": "ui", "archived": false, "latest_version": 1}
            ], "next_cursor": null}),
        ),
        reply(
            200,
            json!({"source": MIRROR_YAML, "runbook_version": 1, "dependencies": {
                "functions": [
                    {"path": "./Functions/work.py", "name": "work", "version": 1, "digest": digest},
                    {"path": "./functions/other.py", "name": "other", "version": 1, "digest": digest}
                ],
                "skills": []
            }}),
        ),
        reply(200, json!({"source": "# x\n"})),
        reply(200, json!({"source": "# x\n"})),
    ]);
    let o = cli(
        &host,
        home.path(),
        &["sync", "pull", target.to_str().unwrap(), "--project", "ops"],
        &[("RUNBOOK_TOKEN", PAT)],
    );
    server.join().unwrap();
    assert_ne!(o.status.code(), Some(0), "{}", err(&o));
    assert!(format!("{}{}", out(&o), err(&o)).contains("differ only by case"));
    assert!(!target.join("alpha.yaml").exists());
}
