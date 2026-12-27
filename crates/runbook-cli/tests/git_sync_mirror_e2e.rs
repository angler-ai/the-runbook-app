//! A real `trb_gsy_` token driving `runbook sync pull --each-project`
//! against the real server on an owned PostgreSQL database, with explicit
//! coverage and with all-projects coverage.
//!
//! Ignored by default: needs DATABASE_URL and creates/drops its own
//! `rb_test_` database.
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;

use runbook_server::config::ServerConfig;
use runbook_store_postgres::PostgresStore;
use serde_json::{Value, json};
use std::panic::AssertUnwindSafe;
use std::process::{Command, Output, Stdio};
use std::time::{Duration, Instant};

const SOURCE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: demo, title: Demo}\nspec:\n  steps:\n    - id: work\n      title: Do work\n";

struct Stack {
    host: String,
    owner: String,
}

async fn stack(db: &database::TestDatabase) -> Stack {
    let mut store = PostgresStore::connect(db.config()).await.unwrap();
    store.migrate().await.unwrap();
    drop(store);
    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .unwrap()
        .local_addr()
        .unwrap()
        .port();
    let host = format!("http://127.0.0.1:{port}");
    let config =
        ServerConfig::new(db.config().clone(), &host, &format!("127.0.0.1:{port}")).unwrap();
    let issued = runbook_server::bootstrap::run(&config, &Default::default())
        .await
        .unwrap();
    let mut bytes = vec![];
    issued.write_once(&mut bytes).unwrap();
    let issued: Value = serde_json::from_slice(&bytes).unwrap();
    std::thread::spawn(move || {
        tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(runbook_server::http::serve(config))
    });
    let deadline = Instant::now() + Duration::from_secs(30);
    while ureq::get(&format!("{host}/v1/meta")).call().is_err() {
        assert!(Instant::now() < deadline, "server did not start");
        std::thread::sleep(Duration::from_millis(50));
    }
    Stack {
        host,
        owner: issued["pat"].as_str().unwrap().into(),
    }
}

fn with_stack(body: impl FnOnce(&Stack, &database::TestDatabase)) {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    let mut db = runtime
        .block_on(database::TestDatabase::create_from_env())
        .unwrap();
    let stack = runtime.block_on(stack(&db));
    let result = std::panic::catch_unwind(AssertUnwindSafe(|| body(&stack, &db)));
    runtime.block_on(db.finish(result));
}

fn api(stack: &Stack, method: &str, path: &str, body: Option<Value>, key: &str) -> (u16, Value) {
    let url = format!("{}{path}", stack.host);
    let mut request = match method {
        "GET" => ureq::get(&url),
        _ => ureq::post(&url),
    };
    request = request
        .set("Authorization", &format!("Bearer {}", stack.owner))
        .set("Idempotency-Key", key);
    let response = match body {
        Some(body) => request.send_json(body),
        None => request.call(),
    };
    match response {
        Ok(response) => {
            let status = response.status();
            (status, response.into_json().unwrap_or(Value::Null))
        }
        Err(ureq::Error::Status(status, response)) => {
            (status, response.into_json().unwrap_or(Value::Null))
        }
        Err(error) => panic!("{method} {path}: {error}"),
    }
}

fn cli(host: &str, token: &str, args: &[&str]) -> Output {
    let home = tempfile::tempdir().unwrap();
    let output = Command::new(env!("CARGO_BIN_EXE_runbook"))
        .args(["--host", host])
        .args(args)
        .env_remove("RUNBOOK_HOST")
        .env("RUNBOOK_TOKEN", token)
        .env("XDG_CONFIG_HOME", home.path())
        .env("HOME", home.path())
        .stdin(Stdio::null())
        .output()
        .unwrap();
    drop(home);
    output
}

fn show(o: &Output) -> String {
    format!(
        "exit {:?}\nstdout: {}\nstderr: {}",
        o.status.code(),
        String::from_utf8_lossy(&o.stdout),
        String::from_utf8_lossy(&o.stderr)
    )
}

/// Publish `demo` into `project` with the owner's CLI.
fn publish(stack: &Stack, project: &str) {
    let home = tempfile::tempdir().unwrap();
    let file = home.path().join("demo.yaml");
    std::fs::write(&file, SOURCE).unwrap();
    for args in [
        vec![
            "push",
            file.to_str().unwrap(),
            "--draft",
            "--project",
            project,
            "--json",
        ],
        vec!["publish", "demo", "--project", project],
    ] {
        let o = Command::new(env!("CARGO_BIN_EXE_runbook"))
            .args(["--host", &stack.host])
            .args(&args)
            .env_remove("RUNBOOK_HOST")
            .env("RUNBOOK_TOKEN", &stack.owner)
            .env("XDG_CONFIG_HOME", home.path())
            .env("HOME", home.path())
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(o.status.code(), Some(0), "{args:?}: {}", show(&o));
    }
}

fn issue_token(stack: &Stack, body: Value, key: &str) -> String {
    let (status, created) = api(stack, "POST", "/v1/tokens", Some(body), key);
    assert_eq!(status, 201, "{created}");
    let secret = created["secret"].as_str().unwrap().to_owned();
    assert!(secret.starts_with("trb_gsy_"), "{secret}");
    secret
}

#[test]
#[ignore = "requires DATABASE_URL; owned databases only"]
fn git_sync_token_pulls_each_project_from_the_real_server() {
    with_stack(|stack, _db| {
        let (status, me) = api(stack, "GET", "/v1/me", None, "me");
        assert_eq!(status, 200, "{me}");
        let org = me["org"]["id"].as_str().unwrap().to_owned();
        let (status, created) = api(
            stack,
            "POST",
            &format!("/v1/orgs/{org}/projects"),
            Some(json!({"title": "Web", "slug": "web"})),
            "create-web",
        );
        assert_eq!(status, 201, "{created}");
        publish(stack, "default");
        publish(stack, "web");

        let explicit = issue_token(
            stack,
            json!({"kind": "git_sync", "name": "explicit", "projects": ["default"]}),
            "issue-explicit",
        );
        let all = issue_token(
            stack,
            json!({"kind": "git_sync", "name": "all", "all_projects": true}),
            "issue-all",
        );

        // Explicit coverage mirrors only its own project.
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("mirror");
        let o = cli(
            &stack.host,
            &explicit,
            &["sync", "pull", mirror.to_str().unwrap(), "--each-project"],
        );
        assert_eq!(o.status.code(), Some(0), "{}", show(&o));
        assert!(mirror.join("default/demo.yaml").exists());
        assert!(!mirror.join("web/demo.yaml").exists());

        // All-projects coverage mirrors both, including the project that
        // was created before the token but outside the explicit list.
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("mirror");
        let o = cli(
            &stack.host,
            &all,
            &["sync", "pull", mirror.to_str().unwrap(), "--each-project"],
        );
        assert_eq!(o.status.code(), Some(0), "{}", show(&o));
        assert!(mirror.join("default/demo.yaml").exists());
        assert!(mirror.join("web/demo.yaml").exists());
        assert_eq!(
            std::fs::read_to_string(mirror.join("web/demo.yaml")).unwrap(),
            SOURCE
        );
    });
}

const FN_SOURCE: &str =
    "\"\"\"runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n\"\"\"\nprint('work')\n";
const SKILL_MD: &str = "---\nname: check\ndescription: Check the result\n---\nCheck this.\n";
const DEMO2: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: demo2, title: Demo two}\nspec:\n  functions: {work: ./functions/work.py}\n  skills: {check: ./skills/check}\n  steps:\n    - id: work\n      title: Do work\n      skill: check\n";

#[test]
#[ignore = "requires DATABASE_URL; owned databases only"]
fn git_sync_pull_mirrors_function_and_skill_files_from_postgres() {
    // The Git function upload syntax-checks with a trusted interpreter.
    // CI jobs that run function validation set it; elsewhere use a local
    // Python 3.13 framework install if there is one, or skip.
    if std::env::var_os("RUNBOOK_FUNCTION_PYTHON313").is_none() {
        let local = "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3";
        if !std::path::Path::new(local).exists() {
            eprintln!("Skipping Git sync mirror e2e: RUNBOOK_FUNCTION_PYTHON313 is unset");
            return;
        }
        unsafe {
            std::env::set_var("RUNBOOK_FUNCTION_PYTHON313", local);
        }
    }
    with_stack(|stack, db| {
        // Seed one library function through the Postgres function store.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            use runbook_core::{
                authoring::{AuthoringFactory, AuthoringStore},
                catalog::TenantScope,
                function_store::{
                    FunctionOrigin, FunctionPolicy, FunctionReplay, FunctionStore, FunctionUpload,
                },
            };
            use runbook_model::function::{FunctionVersionPin, RuntimeFamily, RuntimeProfile};
            use runbook_spec::functions::{FunctionContract, FunctionLibraryEntry, source_digest};
            let (status, me) = api(stack, "GET", "/v1/me", None, "me-deps");
            assert_eq!(status, 200, "{me}");
            let org = me["org"]["id"].as_str().unwrap().to_owned();
            let (status, projects) = api(
                stack,
                "GET",
                &format!("/v1/orgs/{org}/projects"),
                None,
                "projects-deps",
            );
            assert_eq!(status, 200, "{projects}");
            let project_id = projects["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["slug"] == "default")
                .unwrap()["id"]
                .as_str()
                .unwrap()
                .to_owned();
            let factory = runbook_store_postgres::PostgresAuthoring::new(db.config().clone());
            let store = factory.scoped(TenantScope {
                org_id: org.parse().unwrap(),
                project_id: project_id.parse().unwrap(),
            });
            let functions = store.functions().expect("function store");
            functions
                .set_function_policy(
                    0,
                    FunctionPolicy {
                        enabled: true,
                        ..Default::default()
                    },
                )
                .await
                .unwrap();
            functions
                .put_function(
                    FunctionUpload {
                        expected_head: None,
                        entry: FunctionLibraryEntry {
                            name: "work".into(),
                            reference: Some("functions/work.py".into()),
                            family: RuntimeFamily::Python,
                            contract: FunctionContract {
                                inputs: runbook_spec::parse_declarations(&json!({})).unwrap(),
                                outputs: runbook_spec::parse_declarations(&json!({})).unwrap(),
                                connections: vec![],
                            },
                            profiles: [RuntimeProfile::Python313].into(),
                            version: FunctionVersionPin {
                                function_id: "fn_work".into(),
                                version: 1,
                                digest: source_digest(FN_SOURCE),
                            },
                        },
                        source: FN_SOURCE.into(),
                        author: runbook_model::ActorRef::System,
                        origin: FunctionOrigin::Cli,
                    },
                    &FunctionReplay {
                        key: "seed-work".into(),
                        fingerprint: [0; 32],
                    },
                )
                .await
                .unwrap();
        });

        // Upload the skill through the CLI.
        let home = tempfile::tempdir().unwrap();
        let skill_dir = home.path().join("skills/check");
        std::fs::create_dir_all(&skill_dir).unwrap();
        std::fs::write(skill_dir.join("SKILL.md"), SKILL_MD).unwrap();
        let o = Command::new(env!("CARGO_BIN_EXE_runbook"))
            .args(["--host", &stack.host])
            .args([
                "skill",
                "push",
                skill_dir.to_str().unwrap(),
                "--project",
                "default",
            ])
            .env_remove("RUNBOOK_HOST")
            .env("RUNBOOK_TOKEN", &stack.owner)
            .env("XDG_CONFIG_HOME", home.path())
            .env("HOME", home.path())
            .stdin(Stdio::null())
            .output()
            .unwrap();
        assert_eq!(o.status.code(), Some(0), "skill push: {}", show(&o));

        // Publish a runbook declaring both dependencies through a Git push
        // approved in-process; the HTTP server shares the same database.
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        runtime.block_on(async {
            use base64::Engine;
            use runbook_api::authoring::{AuthoringLimits, AuthoringService};
            use runbook_core::{
                credentials::{CredentialStore, secret_hash},
                directory::DirectoryStore,
                git_sync::{GitMutationContext, GitPolicyStore},
                skills::{SkillFile, build_bundle},
            };
            let (status, me) = api(stack, "GET", "/v1/me", None, "me-publish");
            assert_eq!(status, 200, "{me}");
            let org: runbook_model::OrganizationId =
                me["org"]["id"].as_str().unwrap().parse().unwrap();
            let directory = runbook_store_postgres::PostgresDirectory::new(db.config().clone());
            let credentials = runbook_store_postgres::PostgresCredentials::new(db.config().clone());
            let factory = runbook_store_postgres::PostgresAuthoring::new(db.config().clone());
            factory
                .set_git_policy(
                    &org,
                    GitMutationContext {
                        directory_revision: directory.snapshot(&org).await.unwrap().revision,
                        actor: runbook_model::GitActor { kind: "human".into(), id: "fixture".into() },
                        now_ms: 1,
                    },
                    0,
                    runbook_model::GitPublishMode::Off,
                )
                .await
                .unwrap();
            let service = AuthoringService::new(
                directory,
                credentials.clone(),
                factory,
                AuthoringLimits::default(),
            )
            .with_function_registry(runbook_core::runners::no_install());
            let skill = SkillFile { path: "SKILL.md".into(), content: SKILL_MD.as_bytes().to_vec() };
            let bundle = build_bundle(std::slice::from_ref(&skill), 100_000).unwrap();
            let skill_digest = runbook_core::authoring::hex(&bundle.hash);
            let request = |method: &str, path: String, body: Value, n: u32, key: &str| {
                runbook_api::Request {
                    method: method.into(),
                    path,
                    body,
                    query: Default::default(),
                    credential: Some(runbook_api::Credential::Bearer(stack.owner.clone())),
                    idempotency_key: Some(key.into()),
                    if_match: None,
                    client_ip: None,
                    request_id: format!("req_{n:026}"),
                    new_id: format!("{n:026}"),
                }
            };
            let pushed = service
                .handle_git(&request(
                    "POST",
                    "/v1/projects/default/sync".into(),
                    json!({
                        "files": [{"path": "demo2.yaml", "source": DEMO2}],
                        "dependencies": [
                            {"kind": "function", "path": "functions/work.py", "source": FN_SOURCE,
                             "digest": runbook_spec::functions::source_digest(FN_SOURCE)},
                            {"kind": "skill", "path": "skills/check", "digest": skill_digest,
                             "files": [{"path": "SKILL.md", "content": base64::engine::general_purpose::STANDARD.encode(SKILL_MD)}]},
                        ],
                    }),
                    50,
                    "push-demo2",
                ))
                .await;
            assert_eq!(pushed.status, 200, "{:?}", pushed.body);
            assert_eq!(pushed.body["state"], "pending", "{:?}", pushed.body);
            let batch = pushed.body["batch_id"].as_str().unwrap().to_owned();
            let review = service
                .handle_git(&request(
                    "GET",
                    format!("/v1/projects/default/git/reviews/{batch}"),
                    Value::Null,
                    51,
                    "review-demo2",
                ))
                .await;
            assert_eq!(review.status, 200, "{:?}", review.body);
            let principal = credentials
                .find_by_hash(&secret_hash(&stack.owner))
                .await
                .unwrap()
                .unwrap();
            let mut approve = request(
                "POST",
                format!("/v1/projects/default/git/reviews/{batch}/decision"),
                json!({"decision": "approve", "reason": null}),
                52,
                "approve-demo2",
            );
            approve.if_match = review.etag.clone();
            approve.credential = Some(runbook_api::Credential::Session(runbook_api::ResolvedSession {
                auth_user_id: "git-reviewer".into(),
                email: "git-review@example.test".into(),
                email_verified: true,
                name: None,
                picture_url: None,
                session_id: "git-review-session".into(), issued_at_ms: None, publication_session_id: None,
                expires_at_ms: i64::MAX,
                mfa_verified_at: None,
                mfa_method: None,
                mfa_enrolled: None,
                principal: Some(Box::new(principal)),
                scopes: None,
            }));
            let approved = service.handle_git(&approve).await;
            assert_eq!(approved.status, 200, "{:?}", approved.body);
            assert_eq!(approved.body["state"], "published", "{:?}", approved.body);
        });

        let all = issue_token(
            stack,
            json!({"kind": "git_sync", "name": "all-deps", "all_projects": true}),
            "issue-all-deps",
        );
        let dir = tempfile::tempdir().unwrap();
        let mirror = dir.path().join("mirror");
        let o = cli(
            &stack.host,
            &all,
            &["sync", "pull", mirror.to_str().unwrap(), "--each-project"],
        );
        assert_eq!(o.status.code(), Some(0), "{}", show(&o));
        assert_eq!(
            std::fs::read_to_string(mirror.join("default/functions/work.py")).unwrap(),
            FN_SOURCE
        );
        assert_eq!(
            std::fs::read_to_string(mirror.join("default/skills/check/SKILL.md")).unwrap(),
            SKILL_MD
        );
        assert!(mirror.join("default/demo2.yaml").exists());
    });
}
