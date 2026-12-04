//! Outbound delivery against scripted HTTP and real local Git objects.
mod support;

#[test]
fn proposals_help_exposes_the_ci_command() {
    let result = std::process::Command::new(env!("CARGO_BIN_EXE_runbook"))
        .args(["sync", "proposals", "--help"])
        .output()
        .unwrap();
    assert!(result.status.success(), "{}", support::err(&result));
    for flag in [
        "--project",
        "--each-project",
        "--branch",
        "--repository-key",
        "--json",
    ] {
        assert!(support::out(&result).contains(flag));
    }
}

#[cfg(unix)]
mod delivery {
    use super::support::*;
    use runbook_core::git_sync::git_digest;
    use serde_json::{Value, json};
    use std::fs;
    use std::os::unix::fs::{PermissionsExt, symlink};
    use std::path::{Path, PathBuf};
    use std::process::{Command, Output};
    use std::sync::{Arc, Mutex};

    const ID: &str = "gsp_01JABCDEFGHJKMNPQRSTVWXYZ4";
    const BRANCH: &str = "runbook/proposal/gsp_01JABCDEFGHJKMNPQRSTVWXYZ4";
    const KEY: &str = "github.com/example/runbooks";
    const LINK: &str = "https://github.com/example/runbooks/pull/23";
    const SOURCE: &str = "metadata: {id: alpha, title: Proposed}\n";
    const EDIT: &str = "metadata: {id: alpha, title: Revised}\n";
    const BASE: &str = "metadata: {id: alpha, title: Original}\n";

    fn checked(result: Output) -> String {
        assert!(result.status.success(), "{}", err(&result));
        out(&result).trim_end().into()
    }

    fn git(path: &Path, args: &[&str]) -> String {
        checked(
            Command::new("git")
                .arg("-C")
                .arg(path)
                .args(args)
                .output()
                .unwrap(),
        )
    }

    struct Repo {
        temp: tempfile::TempDir,
        checkout: PathBuf,
        bare: PathBuf,
        bin: PathBuf,
    }

    impl Repo {
        fn new() -> Self {
            let temp = tempfile::tempdir().unwrap();
            let checkout = temp.path().join("checkout");
            let bare = temp.path().join("bare");
            let bin = temp.path().join("bin");
            fs::create_dir(&checkout).unwrap();
            fs::create_dir(&bare).unwrap();
            fs::create_dir(&bin).unwrap();
            git(&bare, &["init", "--bare", "-b", "main"]);
            git(&checkout, &["init", "-b", "main"]);
            git(&checkout, &["config", "user.name", "Fixture"]);
            git(
                &checkout,
                &["config", "user.email", "fixture@example.invalid"],
            );
            git(&checkout, &["config", "commit.gpgsign", "false"]);
            git(
                &checkout,
                &["remote", "add", "origin", &format!("https://{KEY}.git")],
            );
            let repo = Self {
                temp,
                checkout,
                bare,
                bin,
            };
            repo.write("runbooks/app/README.md", "project");
            repo.commit_main("Initialize repository");
            repo.test_tools();
            repo
        }

        fn script(&self, name: &str, content: &str) {
            let path = self.bin.join(name);
            fs::write(&path, content).unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o755)).unwrap();
        }

        fn test_tools(&self) {
            // The real CLI validates a canonical HTTPS remote. Replace its
            // transport only in the test subprocess, retaining real Git
            // refs, object storage, ancestry, and non-force push semantics.
            self.script("git", r#"#!/bin/bash
set -eu
network=no
for arg; do
  case "$arg" in
    ls-remote|fetch|push) network=yes;;
    --get-url) network=no;;
  esac
done
if [[ "$network" == yes ]]; then
  args=()
  for arg; do
    case "$arg" in
      remote.*.url=https://github.com/example/runbooks.git|remote.*.pushurl=https://github.com/example/runbooks.git)
        arg="${arg%=*}=file://$TEST_BARE";;
    esac
    args+=("$arg")
  done
  GIT_ALLOW_PROTOCOL=file exec "$TEST_GIT" "${args[@]}"
fi
exec "$TEST_GIT" "$@"
"#);
            self.script("gh", r#"#!/bin/bash
set -eu
[[ "$GH_TOKEN" == test-repository-token ]]
[[ "$1 $2 $3 $4" == 'api --hostname github.com --method' ]]
method="$5"
endpoint="$6"
shift 6
printf '%s %s\n' "$method" "$endpoint" >> "$TEST_ROOT/gh-calls"
branch=runbook/proposal/gsp_01JABCDEFGHJKMNPQRSTVWXYZ4
mode="$(cat "$TEST_ROOT/gh-mode" 2>/dev/null || true)"
case "$endpoint" in
  repos/example/runbooks/pulls/23) format=single;;
  repos/example/runbooks/pulls) format=list;;
  *) exit 1;;
esac
if [[ "$method" == POST ]]; then
  [[ "$mode" != fail-create ]] || exit 1
  [[ "$*" == *"head=$branch"* && "$*" == *"base=main"* ]]
  : > "$TEST_ROOT/pr"
  format=single
elif [[ "$format" == list && ! -f "$TEST_ROOT/pr" ]]; then
  [[ "$*" == *"head=example:$branch"* && "$*" == *'state=all'* ]]
  echo '[]'
  exit 0
fi
sha="$("$TEST_GIT" -C "$TEST_BARE" rev-parse "refs/heads/$branch")"
state=open
merged=null
merge_sha=null
base=main
case "$mode" in
  closed) state=closed;;
  wrong-target) base=elsewhere;;
  merged)
    state=closed
    merged='"2026-12-04T00:00:00Z"'
    merge_sha="\"$(cat "$TEST_ROOT/merge-sha")\"";;
esac
if [[ "$format" == list ]]; then printf '['; fi
printf '{"number":23,"html_url":"https://github.com/example/runbooks/pull/23","state":"%s","merged_at":%s,"merge_commit_sha":%s,"head":{"ref":"%s","sha":"%s","repo":{"full_name":"example/runbooks"}},"base":{"ref":"%s","sha":"%s","repo":{"full_name":"example/runbooks"}}}' "$state" "$merged" "$merge_sha" "$branch" "$sha" "$base" "$sha"
if [[ "$format" == list ]]; then printf ']'; fi
"#);
        }

        fn write(&self, path: &str, body: &str) {
            let path = self.checkout.join(path);
            fs::create_dir_all(path.parent().unwrap()).unwrap();
            fs::write(path, body).unwrap();
        }

        fn commit_main(&self, message: &str) -> String {
            git(&self.checkout, &["add", "."]);
            git(&self.checkout, &["commit", "-m", message]);
            git(
                &self.checkout,
                &["push", self.bare.to_str().unwrap(), "main"],
            );
            git(&self.checkout, &["rev-parse", "HEAD"])
        }

        fn head(&self) -> Option<String> {
            let result = Command::new("git")
                .arg("-C")
                .arg(&self.bare)
                .args(["rev-parse", "--verify", BRANCH])
                .output()
                .unwrap();
            result.status.success().then(|| out(&result).trim().into())
        }

        fn mode(&self, mode: &str) {
            fs::write(self.temp.path().join("gh-mode"), mode).unwrap();
        }

        fn pr_creations(&self) -> usize {
            fs::read_to_string(self.temp.path().join("gh-calls"))
                .unwrap()
                .lines()
                .filter(|line| line.starts_with("POST "))
                .count()
        }

        fn command(&self, host: &str, command: &str, dir: &str, flags: &[&str]) -> Output {
            let path = format!("{}:{}", self.bin.display(), std::env::var("PATH").unwrap());
            let git = checked(Command::new("which").arg("git").output().unwrap());
            let dir = self.checkout.join(dir);
            let mut args = vec!["sync", command, dir.to_str().unwrap()];
            args.extend_from_slice(flags);
            cli(
                host,
                self.temp.path(),
                &args,
                &[
                    ("RUNBOOK_TOKEN", PAT),
                    ("RUNBOOK_TOKEN_APP", "trb_svc_app"),
                    ("RUNBOOK_TOKEN_DATA", "trb_svc_data"),
                    ("GITHUB_REPOSITORY", "example/runbooks"),
                    ("GITHUB_SHA", ""),
                    ("GITHUB_HEAD_REF", ""),
                    ("GH_TOKEN", ""),
                    ("GITHUB_TOKEN", "test-repository-token"),
                    ("TEST_ROOT", self.temp.path().to_str().unwrap()),
                    ("TEST_BARE", self.bare.to_str().unwrap()),
                    ("TEST_GIT", &git),
                    ("PATH", &path),
                ],
            )
        }

        fn deliver(&self, host: &str) -> Output {
            self.command(
                host,
                "proposals",
                "runbooks/app",
                &["--project", "app", "--branch", "main", "--json"],
            )
        }
    }

    fn target(folder: &str) -> Value {
        json!({"repository_key": KEY, "branch": "main", "folder": folder})
    }

    struct State {
        work: Value,
        refuse_delivery: bool,
    }

    impl State {
        fn new(base: Option<(&str, &str)>) -> Self {
            let target = target("runbooks/app");
            let anchor = base.map(|(sha, source)| {
                json!({
                    "path": "alpha.yaml", "branch": "main", "commit_sha": sha,
                    "target": target, "source_digest": git_digest(source.as_bytes()),
                })
            });
            Self {
                work: json!({
                    "proposal": {
                        "proposal_id": ID, "runbook_id": "rb_01JABCDEFGHJKMNPQRSTVWXYZ4",
                        "slug": "alpha", "target": target, "state": "open",
                        "revision": 1, "row_revision": 1, "source_digest": git_digest(SOURCE.as_bytes()),
                        "author": {"kind": "human", "id": "fixture"}, "summary": "Add Alpha",
                        "delivery_due": true, "created_at_ms": 0, "updated_at_ms": 0,
                        "git_base": anchor,
                    },
                    "source": SOURCE,
                }),
                refuse_delivery: false,
            }
        }

        fn edit(&mut self) {
            self.work["source"] = json!(EDIT);
            let p = &mut self.work["proposal"];
            p["revision"] = json!(2);
            p["row_revision"] = json!(p["row_revision"].as_u64().unwrap() + 1);
            p["source_digest"] = json!(git_digest(EDIT.as_bytes()));
            p["delivery_due"] = json!(true);
        }

        fn answer(&mut self, request: &str) -> Answer {
            let line = request_line(request);
            if line.starts_with("GET /v1/projects/app/git/proposals?") {
                assert!(line.contains("folder=runbooks%2Fapp"));
                assert_eq!(header(request, "Authorization"), Some("Bearer trb_svc_app"));
                return answer(200, json!({"items": [self.work], "next_cursor": null}));
            }
            if line.starts_with("POST /v1/projects/app/sync ") {
                return answer(200, json!({"state": "pending", "runbooks": []}));
            }
            assert!(
                line.starts_with(&format!("POST /v1/projects/app/git/proposals/{ID}/report ")),
                "{line}"
            );
            let body = body_of(request);
            let p = &mut self.work["proposal"];
            let row = p["row_revision"].as_u64().unwrap();
            assert_eq!(
                header(request, "If-Match"),
                Some(format!("\"git-proposal-{ID}-{row}\"").as_str())
            );
            assert_eq!(header(request, "Idempotency-Key").unwrap().len(), 64);
            assert_eq!(header(request, "Authorization"), Some("Bearer trb_svc_app"));
            assert_eq!(body["target"], p["target"]);
            assert_eq!(body["revision"], p["revision"]);
            match body["report"]["kind"].as_str().unwrap() {
                "intent" => p["delivery_intent"] = body["report"]["delivery"].clone(),
                "delivered" if self.refuse_delivery => {
                    self.refuse_delivery = false;
                    return answer(503, json!({"code":"git_sync.unavailable"}));
                }
                "delivered" => {
                    p["receipt"] = body["report"]["receipt"].clone();
                    p["state"] = json!("pr_opened");
                    p["delivery_due"] = json!(false);
                }
                "closed" => p["state"] = json!("closed"),
                "failed" => p["delivery_error"] = body["report"]["message"].clone(),
                kind => panic!("unexpected report {kind}"),
            }
            p["row_revision"] = json!(row + 1);
            Answer {
                status: 200,
                headers: vec![("ETag".into(), format!("\"git-proposal-{ID}-{}\"", row + 1))],
                body: p.clone(),
            }
        }
    }

    fn server(
        state: State,
    ) -> (
        String,
        Arc<Mutex<State>>,
        std::thread::JoinHandle<Vec<String>>,
    ) {
        let state = Arc::new(Mutex::new(state));
        let owned = Arc::clone(&state);
        let (host, worker) = serve_by(move |request| owned.lock().unwrap().answer(request));
        (host, state, worker)
    }

    fn project_result(output: &Output) -> Value {
        serde_json::from_str::<Value>(&out(output))
            .unwrap_or_else(|e| panic!("{e}: {}", err(output)))["projects"][0]
            .clone()
    }

    fn delivered(output: &Output) {
        assert!(output.status.success(), "{}\n{}", out(output), err(output));
        assert_eq!(
            project_result(output)["proposals"][0]["pull_request"]["url"],
            LINK
        );
        assert!(!out(output).contains("test-repository-token"));
        assert!(!err(output).contains("test-repository-token"));
    }

    #[test]
    fn opens_then_updates_same_pr_with_newer_base_and_exact_source() {
        let repo = Repo::new();
        let (host, state, worker) = server(State::new(None));
        delivered(&repo.deliver(&host));
        let first = repo.head().unwrap();
        assert_eq!(
            git(
                &repo.bare,
                &["show", &format!("{first}:runbooks/app/alpha.yaml")]
            ),
            SOURCE.trim_end()
        );
        repo.write("runbooks/app/README.md", "advanced base");
        let base = repo.commit_main("Advance base");
        state.lock().unwrap().edit();
        delivered(&repo.deliver(&host));
        let latest = repo.head().unwrap();
        assert_eq!(
            git(&repo.bare, &["show", "-s", "--format=%P", &latest]),
            format!("{first} {base}")
        );
        assert_eq!(
            git(
                &repo.bare,
                &["show", &format!("{latest}:runbooks/app/alpha.yaml")]
            ),
            EDIT.trim_end()
        );
        assert_eq!(
            git(
                &repo.bare,
                &["show", &format!("{latest}:runbooks/app/README.md")]
            ),
            "advanced base"
        );
        assert_eq!(git(&repo.bare, &["rev-parse", "main"]), base);
        assert_eq!(repo.pr_creations(), 1);
        assert!(!repo.checkout.join("runbooks/app/alpha.yaml").exists());
        assert_eq!(
            git(&repo.checkout, &["worktree", "list", "--porcelain"])
                .matches("worktree ")
                .count(),
            1
        );
        let seen = worker.join().unwrap();
        assert_eq!(
            seen.iter()
                .filter(|r| body_of(r)["report"]["kind"] == "intent")
                .count(),
            2
        );
    }

    #[test]
    fn finds_pushed_branch_and_pr_after_create_and_report_failures() {
        let repo = Repo::new();
        let mut state = State::new(None);
        state.refuse_delivery = true;
        let (host, state, worker) = server(state);
        repo.mode("fail-create");
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1), "{}", err(&failed));
        let head = repo.head().unwrap();
        repo.mode("");
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1), "{}", err(&failed));
        assert!(repo.temp.path().join("pr").is_file());
        delivered(&repo.deliver(&host));
        assert_eq!(repo.head().unwrap(), head);
        assert_eq!(repo.pr_creations(), 2); // Only the failed call and the successful creation.
        assert_eq!(
            state.lock().unwrap().work["proposal"]["receipt"]["head_sha"],
            head
        );
        let seen = worker.join().unwrap();
        assert_eq!(
            seen.iter()
                .filter(|r| body_of(r)["report"]["kind"] == "intent")
                .count(),
            1
        );
    }

    #[test]
    fn attachments_commit_exact_paths_and_conflict_if_the_protected_file_changes() {
        let repo = Repo::new();
        repo.write("runbooks/app/functions/reply.py", "previous");
        let base = repo.commit_main("Add shared function");
        let mut fixture = State::new(None);
        fixture.work["dependencies"] = json!([
            {"path":"functions/reply.py","base_digest":git_digest(b"previous"),"content":"cHJvcG9zZWQ="},
            {"path":"skills/shared/SKILL.md","base_digest":null,"content":"bmV3IHNraWxs"}
        ]);
        let (host, state, worker) = server(fixture);
        delivered(&repo.deliver(&host));
        let head = repo.head().unwrap();
        let paths = git(
            &repo.bare,
            &["diff-tree", "--name-only", "-r", &base, &head],
        );
        assert_eq!(
            paths,
            "runbooks/app/alpha.yaml\nrunbooks/app/functions/reply.py\nrunbooks/app/skills/shared/SKILL.md"
        );
        assert_eq!(
            git(
                &repo.bare,
                &["show", &format!("{head}:runbooks/app/functions/reply.py")]
            ),
            "proposed"
        );
        repo.write("runbooks/app/functions/reply.py", "concurrent edit");
        repo.commit_main("Edit shared function on protected branch");
        state.lock().unwrap().edit();
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1));
        assert_eq!(
            project_result(&failed)["proposals"][0]["error"]["code"],
            "git_sync.base_changed"
        );
        assert_eq!(repo.head().as_deref(), Some(head.as_str()));
        worker.join().unwrap();
    }

    #[test]
    fn reconciliation_refuses_a_squash_merge_with_different_attachment_bytes() {
        let repo = Repo::new();
        let mut fixture = State::new(None);
        fixture.work["dependencies"] = json!([
            {"path":"functions/reply.py","base_digest":null,"content":"cHJvcG9zZWQ="}
        ]);
        let (host, _, worker) = server(fixture);
        delivered(&repo.deliver(&host));
        git(
            &repo.checkout,
            &["fetch", repo.bare.to_str().unwrap(), BRANCH],
        );
        git(&repo.checkout, &["merge", "--squash", "FETCH_HEAD"]);
        repo.write("runbooks/app/functions/reply.py", "changed during merge");
        let merge = repo.commit_main("Squash with different function source");
        fs::write(repo.temp.path().join("merge-sha"), &merge).unwrap();
        repo.mode("merged");
        let response = repo.command(
            &host,
            "push",
            "runbooks/app",
            &[
                "--project",
                "app",
                "--branch",
                "main",
                "--repository-key",
                KEY,
                "--reconcile-proposals",
            ],
        );
        assert!(response.status.success(), "{}", err(&response));
        let requests = worker.join().unwrap();
        assert!(
            body_of(requests.last().unwrap())
                .get("merge_observations")
                .is_none()
        );
        assert!(
            err(&response).contains("Protected branch"),
            "{}",
            err(&response)
        );
    }

    #[test]
    fn reconciles_squash_merge_at_merge_sha_after_a_later_file_change() {
        assert_squash_reconciles(false);
    }

    #[test]
    fn reconciles_squash_merge_after_losing_the_pr_receipt() {
        assert_squash_reconciles(true);
    }

    fn assert_squash_reconciles(lost_report: bool) {
        let repo = Repo::new();
        let mut fixture = State::new(None);
        fixture.refuse_delivery = lost_report;
        let (host, state, worker) = server(fixture);
        let first = repo.deliver(&host);
        if lost_report {
            assert_eq!(first.status.code(), Some(1));
            assert!(state.lock().unwrap().work["proposal"]["receipt"].is_null());
        } else {
            delivered(&first);
        }
        let proposal_head = repo.head().unwrap();
        git(
            &repo.checkout,
            &["fetch", repo.bare.to_str().unwrap(), BRANCH],
        );
        git(&repo.checkout, &["merge", "--squash", "FETCH_HEAD"]);
        let merge = repo.commit_main("Squash Runbook PR");
        assert_ne!(proposal_head, merge);
        repo.write(
            "runbooks/app/alpha.yaml",
            "metadata: {id: alpha, title: Later}\n",
        );
        let tip = repo.commit_main("Later source edit");
        fs::write(repo.temp.path().join("merge-sha"), &merge).unwrap();
        repo.mode("merged");
        state.lock().unwrap().edit();
        let awaiting = repo.deliver(&host);
        assert_eq!(
            project_result(&awaiting)["proposals"][0]["state"],
            "awaiting_merge_observation"
        );
        assert_eq!(repo.head().unwrap(), proposal_head);
        let response = repo.command(
            &host,
            "push",
            "runbooks/app",
            &[
                "--project",
                "app",
                "--branch",
                "main",
                "--repository-key",
                KEY,
                "--reconcile-proposals",
                "--json",
            ],
        );
        assert!(response.status.success(), "{}", err(&response));
        let requests = worker.join().unwrap();
        let body = body_of(requests.last().unwrap());
        assert_eq!(body["commit_sha"], tip);
        assert_eq!(body["target"], target("runbooks/app"));
        assert_eq!(body["files"][0]["path"], "alpha.yaml");
        let observation = &body["merge_observations"][0];
        assert_eq!(observation["merge_sha"], merge);
        assert_eq!(observation["receipt"]["head_sha"], proposal_head);
        assert_eq!(observation["receipt"]["delivered"]["revision"], 1);
    }

    #[test]
    fn reports_closed_pr_without_reopening_it() {
        let repo = Repo::new();
        let (host, state, worker) = server(State::new(None));
        delivered(&repo.deliver(&host));
        let head = repo.head().unwrap();
        repo.mode("closed");
        let response = repo.deliver(&host);
        assert!(response.status.success(), "{}", err(&response));
        assert_eq!(project_result(&response)["proposals"][0]["state"], "closed");
        assert_eq!(state.lock().unwrap().work["proposal"]["state"], "closed");
        assert_eq!(repo.head().unwrap(), head);
        assert_eq!(repo.pr_creations(), 1);
        worker.join().unwrap();
    }

    #[test]
    fn rejects_wrong_pr_target_or_foreign_branch_head() {
        let repo = Repo::new();
        let (host, state, worker) = server(State::new(None));
        delivered(&repo.deliver(&host));
        let head = repo.head().unwrap();
        state.lock().unwrap().edit();
        repo.mode("wrong-target");
        let wrong = repo.deliver(&host);
        assert_eq!(wrong.status.code(), Some(1));
        assert_eq!(
            project_result(&wrong)["proposals"][0]["error"]["code"],
            "git_sync.target_conflict"
        );
        assert_eq!(repo.head().unwrap(), head);
        repo.mode("");
        git(
            &repo.checkout,
            &["fetch", repo.bare.to_str().unwrap(), BRANCH],
        );
        let foreign = git(
            &repo.checkout,
            &[
                "commit-tree",
                "FETCH_HEAD^{tree}",
                "-p",
                &head,
                "-m",
                "Foreign commit",
            ],
        );
        git(
            &repo.checkout,
            &[
                "push",
                repo.bare.to_str().unwrap(),
                &format!("{foreign}:refs/heads/{BRANCH}"),
            ],
        );
        let conflict = repo.deliver(&host);
        assert_eq!(conflict.status.code(), Some(1));
        assert_eq!(
            project_result(&conflict)["proposals"][0]["error"]["code"],
            "git_sync.delivery_conflict"
        );
        assert_eq!(repo.head().unwrap(), foreign);
        worker.join().unwrap();
    }

    #[test]
    fn rejects_managed_base_drift_and_recovers_a_byte_identical_rename() {
        let repo = Repo::new();
        repo.write("runbooks/app/alpha.yaml", BASE);
        let base = repo.commit_main("Import Alpha");
        repo.write("runbooks/app/alpha.yaml", EDIT);
        repo.commit_main("Edit upstream");
        let (host, _, worker) = server(State::new(Some((&base, BASE))));
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1));
        assert_eq!(
            project_result(&failed)["proposals"][0]["error"]["code"],
            "git_sync.base_changed"
        );
        assert!(repo.head().is_none());
        fs::remove_file(repo.checkout.join("runbooks/app/alpha.yaml")).unwrap();
        repo.write("runbooks/app/renamed.yml", BASE);
        repo.commit_main("Rename and restore exact source");
        delivered(&repo.deliver(&host));
        assert_eq!(
            git(
                &repo.bare,
                &["show", &format!("{BRANCH}:runbooks/app/renamed.yml")]
            ),
            SOURCE.trim_end()
        );
        assert_eq!(
            git(
                &repo.bare,
                &["ls-tree", "--name-only", BRANCH, "runbooks/app/alpha.yaml"]
            ),
            ""
        );
        worker.join().unwrap();
    }

    #[test]
    fn refuses_symlinked_checkout_folder_and_git_tree_entries() {
        let repo = Repo::new();
        let outside = repo.temp.path().join("outside");
        fs::write(&outside, "outside").unwrap();
        let link = repo.checkout.join("runbooks/app/alpha.yaml");
        symlink(&outside, &link).unwrap();
        repo.commit_main("Symlink in protected branch");
        // The local checkout looks clean of symlinks, but the fetched tree does not.
        fs::remove_file(&link).unwrap();
        let (host, _, worker) = server(State::new(None));
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1));
        assert_eq!(
            project_result(&failed)["proposals"][0]["error"]["code"],
            "git_sync.base_changed"
        );
        assert!(repo.head().is_none());
        fs::remove_dir_all(repo.checkout.join("runbooks/app")).unwrap();
        symlink(repo.temp.path(), repo.checkout.join("runbooks/app")).unwrap();
        let failed = repo.deliver(&host);
        assert_eq!(failed.status.code(), Some(1));
        assert_eq!(
            project_result(&failed)["error"]["code"],
            "git_sync.target_conflict"
        );
        assert_eq!(fs::read_to_string(outside).unwrap(), "outside");
        let requests = worker.join().unwrap();
        assert_eq!(requests.len(), 2);
    }

    #[test]
    fn pages_project_work_with_distinct_tokens_and_rejects_oversized_pages() {
        let repo = Repo::new();
        repo.write("runbooks/data/README.md", "data project");
        let too_many = vec![State::new(None).work; 21];
        let (host, worker) = serve(vec![
            reply(
                200,
                json!({"items": [State::new(None).work], "next_cursor": "next"}),
            ),
            problem(409, "git_sync.delivery_conflict"),
            reply(200, json!({"items": [], "next_cursor": null})),
            reply(200, json!({"items": too_many, "next_cursor": null})),
        ]);
        // Force the first proposal to fail safely before writing Git.
        let outside = repo.temp.path().join("outside");
        fs::write(&outside, "outside").unwrap();
        symlink(&outside, repo.checkout.join("runbooks/app/outside.yaml")).unwrap();
        repo.commit_main("Protect a symlinked YAML");
        fs::remove_file(repo.checkout.join("runbooks/app/outside.yaml")).unwrap();
        let response = repo.command(
            &host,
            "proposals",
            "runbooks",
            &["--each-project", "--branch", "main", "--json"],
        );
        assert_eq!(response.status.code(), Some(1));
        let requests = worker.join().unwrap();
        assert_eq!(requests.len(), 4);
        for request in &requests[..3] {
            assert_eq!(header(request, "Authorization"), Some("Bearer trb_svc_app"));
        }
        assert!(request_line(&requests[2]).contains("cursor=next"));
        assert_eq!(
            header(&requests[3], "Authorization"),
            Some("Bearer trb_svc_data")
        );
        assert!(out(&response).contains("invalid proposal page size"));
        assert!(repo.head().is_none());
    }

    #[test]
    fn target_bearing_sync_reads_yaml_and_dependencies_at_the_submitted_commit() {
        let repo = Repo::new();
        let yaml = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: alpha, title: A}\nspec:\n  functions: {check: ./functions/check.py}\n  steps: [{id: work, title: Work}]\n";
        repo.write("runbooks/app/alpha.yaml", yaml);
        repo.write("runbooks/app/functions/check.py", "# reviewed");
        let commit = repo.commit_main("Reviewed ref");
        repo.write("runbooks/app/alpha.yaml", "dirty YAML");
        repo.write("runbooks/app/functions/check.py", "# dirty");
        let (host, worker) = serve(vec![
            reply(200, json!({"capabilities":{"functions":true}})),
            reply(200, json!({"state":"pending"})),
        ]);
        let result = repo.command(
            &host,
            "push",
            "runbooks/app",
            &[
                "--project",
                "app",
                "--branch",
                "main",
                "--repository-key",
                KEY,
            ],
        );
        assert!(result.status.success(), "{}", err(&result));
        let seen = worker.join().unwrap();
        assert_eq!(seen.len(), 2);
        let body = body_of(&seen[1]);
        assert_eq!(body["commit_sha"], commit);
        assert_eq!(body["files"][0]["source"], yaml);
        assert_eq!(body["dependencies"][0]["source"], "# reviewed");
    }

    #[test]
    fn target_bearing_dry_run_preserves_legacy_request_and_does_no_lookup() {
        let repo = Repo::new();
        repo.write("runbooks/app/alpha.yml", BASE);
        let (host, worker) = serve(vec![reply(200, json!({"dry_run": true, "runbooks": []}))]);
        let result = repo.command(
            &host,
            "push",
            "runbooks/app",
            &[
                "--project",
                "app",
                "--dry-run",
                "--repository-key",
                KEY,
                "--reconcile-proposals",
                "--json",
            ],
        );
        assert!(result.status.success(), "{}", err(&result));
        let seen = worker.join().unwrap();
        assert_eq!(seen.len(), 1);
        let body = body_of(&seen[0]);
        assert_eq!(body["dry_run"], true);
        assert!(body.get("target").is_none());
        assert!(body.get("merge_observations").is_none());
        assert!(
            body["files"][0]["path"]
                .as_str()
                .unwrap()
                .ends_with("runbooks/app/alpha.yml")
        );
    }
}
