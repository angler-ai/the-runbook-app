use super::*;

type Api = AuthoringService<
    runbook_core::directory::memory::MemoryDirectory,
    runbook_core::credentials::memory::MemoryCredentials,
    runbook_core::store::memory::MemoryAuthoring,
>;

const GSY: &str = "gsy-secret";

fn gsy_secret() -> String {
    encode_secret(TokenKind::GitSync, [9; 32])
}

fn bearer(method: &str, path: &str, body: Value, n: u32, secret: &str) -> Request {
    Request {
        method: method.into(),
        path: path.into(),
        body,
        query: Default::default(),
        credential: Some(runbook_api::Credential::Bearer(secret.into())),
        idempotency_key: None,
        if_match: None,
        client_ip: None,
        request_id: format!("req_{n:026}"),
        new_id: format!("{n:026}"),
    }
}

async fn api_with_token() -> (Api, String) {
    let directory = runbook_core::directory::memory::MemoryDirectory::default();
    let credentials = runbook_core::credentials::memory::MemoryCredentials::default();
    let owner: UserId = "usr_00000000000000000000000001".parse().unwrap();
    directory
        .commit(DirectoryCommit {
            org_id: org(),
            expected_revision: 0,
            mutations: [
                DirectoryMutation::CreateOrganization {
                    title: "Git sync token test".into(),
                },
                DirectoryMutation::CreateUser(UserRecord {
                    id: owner.clone(),
                    name: "Owner".into(),
                    active: true,
                    role: OrgRole::Owner,
                }),
                DirectoryMutation::CreateProject(ProjectRecord {
                    id: project(1),
                    org_id: org(),
                    slug: "project-1".into(),
                    title: "One".into(),
                }),
            ]
            .into(),
        })
        .await
        .unwrap();
    credentials
        .insert(CredentialRecord {
            id: format!("tok_{:026}", 1).parse().unwrap(),
            kind: TokenKind::Personal,
            hash: secret_hash(&token(1)),
            principal: CredentialPrincipal::User {
                user_id: owner.clone(),
                actor: runbook_core::credentials::ActorKind::Human,
            },
            org_id: org(),
            scopes: [
                Scope::RunbooksRead,
                Scope::RunbooksWrite,
                Scope::RunbooksPublish,
                Scope::SkillsRead,
                Scope::SkillsWrite,
                Scope::TokensManage,
            ]
            .into(),
            projects: None,
            expires_at: Some(i64::MAX),
            revoked_at: None,
            last_used_at: None,
        })
        .await
        .unwrap();
    let secret = gsy_secret();
    credentials
        .insert(CredentialRecord {
            id: format!("tok_{:026}", 7).parse().unwrap(),
            kind: TokenKind::GitSync,
            hash: secret_hash(&secret),
            principal: CredentialPrincipal::GitSync {
                coverage: GitSyncCoverage::Projects([project(1)].into()),
            },
            org_id: org(),
            scopes: [Scope::RunbooksRead, Scope::SkillsRead].into(),
            projects: None,
            expires_at: Some(i64::MAX),
            revoked_at: None,
            last_used_at: None,
        })
        .await
        .unwrap();
    let _ = GSY;
    let scope = TenantScope {
        org_id: org(),
        project_id: project(1),
    };
    let projection = runbook_core::store::ExecutionProjection {
        execution_id: "exe_00000000000000000000000001".parse().unwrap(),
        runbook_id: "rb_00000000000000000000000001".parse().unwrap(),
        version_id: "rbv_00000000000000000000000001".parse().unwrap(),
        compiled_hash: [7; 32],
        engine_version: runbook_engine::ENGINE_VERSION,
        sequence: 0,
        status: runbook_model::ExecutionStatus::Queued,
        phase: runbook_engine::ExecutionPhase::Ordinary,
        completed_at_ms: None,
        result: Value::Null,
        outputs: Default::default(),
        steps: vec![],
    };
    let store = runbook_core::store::memory::MemoryExecutionStore::new(scope, projection, 0);
    (
        AuthoringService::new(
            directory.clone(),
            credentials,
            runbook_core::store::memory::MemoryAuthoring::new(store, directory),
            AuthoringLimits::default(),
        ),
        secret,
    )
}

/// Publish `demo` as version 1 with the owner token; return its ID.
async fn publish_demo(api: &Api) -> String {
    let mut create = bearer(
        "POST",
        "/v1/projects/project-1/runbooks",
        json!({"source": source("demo")}),
        10,
        &token(1),
    );
    create.idempotency_key = Some("create-demo".into());
    let created = api.handle(create).await;
    assert_eq!(created.status, 201, "{:?}", created.body);
    let rb = created.body["runbook_id"].as_str().unwrap().to_owned();
    let mut publish = bearer(
        "POST",
        &format!("/v1/runbooks/{rb}/versions"),
        json!({}),
        11,
        &token(1),
    );
    publish.idempotency_key = Some("publish-demo".into());
    publish.if_match = created.etag.clone();
    let published = api.handle(publish).await;
    assert_eq!(published.status, 201, "{:?}", published.body);
    rb
}

#[tokio::test]
async fn git_sync_token_reads_published_versions_and_dry_runs() {
    let (api, secret) = api_with_token().await;
    let rb = publish_demo(&api).await;

    let list = api
        .handle(bearer(
            "GET",
            "/v1/projects/project-1/runbooks",
            Value::Null,
            20,
            &secret,
        ))
        .await;
    assert_eq!(list.status, 200, "{:?}", list.body);

    let version = api
        .handle(bearer(
            "GET",
            &format!("/v1/runbooks/{rb}/versions/1"),
            Value::Null,
            21,
            &secret,
        ))
        .await;
    assert_eq!(version.status, 200, "{:?}", version.body);
    assert!(version.body["source"].as_str().unwrap().contains("demo"));
    // No dependency payload unless the mirror asks for it.
    assert!(version.body.get("dependencies").is_none());

    let mut with_deps = bearer(
        "GET",
        &format!("/v1/runbooks/{rb}/versions/1"),
        Value::Null,
        22,
        &secret,
    );
    with_deps.query.insert("dependencies".into(), "true".into());
    let version = api.handle(with_deps).await;
    assert_eq!(version.status, 200, "{:?}", version.body);

    // A dry run is the one write-shaped call the token may make.
    let mut dry = bearer(
        "POST",
        "/v1/projects/project-1/sync",
        json!({"files": [{"path": "demo.yaml", "source": source("demo")}], "dry_run": true}),
        23,
        &secret,
    );
    dry.idempotency_key = Some("dry-1".into());
    let dry = api.handle(dry).await;
    assert_eq!(dry.status, 200, "{:?}", dry.body);

    // A real push is refused.
    let mut push = bearer(
        "POST",
        "/v1/projects/project-1/sync",
        json!({"files": [{"path": "demo.yaml", "source": source("demo")}], "dry_run": false}),
        24,
        &secret,
    );
    push.idempotency_key = Some("push-1".into());
    let push = api.handle(push).await;
    assert_eq!(push.status, 403, "{:?}", push.body);
}

#[tokio::test]
async fn git_sync_token_cannot_read_preview_versions() {
    let (api, secret) = api_with_token().await;
    let rb = publish_demo(&api).await;
    // Add an unpublished preview of the same runbook through the catalog.
    let store = api.factory.scoped(TenantScope {
        org_id: org(),
        project_id: project(1),
    });
    let catalog = store.catalog();
    let prepared = runbook_core::publish::prepare(
        "demo",
        &source("demo"),
        &Default::default(),
        format!("rbv_{:026}", 30).parse().unwrap(),
    )
    .unwrap();
    runbook_core::publish::publish_preview(
        catalog,
        catalog,
        &rb.parse().unwrap(),
        prepared,
        Some("feature".into()),
        Some("commit".into()),
    )
    .await
    .unwrap();
    let preview_id = format!("rbv_{:026}", 30);
    let as_owner = api
        .handle(bearer(
            "GET",
            &format!("/v1/runbooks/{rb}/versions/{preview_id}"),
            Value::Null,
            30,
            &token(1),
        ))
        .await;
    assert_eq!(as_owner.status, 200, "{:?}", as_owner.body);
    let as_token = api
        .handle(bearer(
            "GET",
            &format!("/v1/runbooks/{rb}/versions/{preview_id}"),
            Value::Null,
            31,
            &secret,
        ))
        .await;
    assert_eq!(as_token.status, 404, "{:?}", as_token.body);
}

#[tokio::test]
async fn git_sync_pull_exports_an_unused_function_alias_at_its_head() {
    use runbook_core::git_sync::{GitMutationContext, GitPolicyStore};
    use runbook_spec::functions::source_digest;

    // The Git function upload syntax-checks with a trusted interpreter.
    // CI jobs that run function validation set it; elsewhere use a local
    // Python 3.13 framework install if there is one, or skip.
    if std::env::var_os("RUNBOOK_FUNCTION_PYTHON313").is_none() {
        let local = "/Library/Frameworks/Python.framework/Versions/3.13/bin/python3";
        if !std::path::Path::new(local).exists() {
            eprintln!("Skipping unused-alias export: RUNBOOK_FUNCTION_PYTHON313 is unset");
            return;
        }
        unsafe {
            std::env::set_var("RUNBOOK_FUNCTION_PYTHON313", local);
        }
    }
    let (api, secret) = api_with_token().await;
    api.factory
        .set_git_policy(
            &org(),
            GitMutationContext {
                directory_revision: api.directory.snapshot(&org()).await.unwrap().revision,
                actor: runbook_model::GitActor {
                    kind: "human".into(),
                    id: "fixture".into(),
                },
                now_ms: 1,
            },
            0,
            runbook_model::GitPublishMode::Off,
        )
        .await
        .unwrap();
    let api = api.with_function_registry(runbook_core::runners::no_install());
    {
        use runbook_core::function_store::{FunctionPolicy, FunctionStore};
        let store = api.factory.scoped(TenantScope {
            org_id: org(),
            project_id: project(1),
        });
        store
            .functions()
            .expect("function store")
            .set_function_policy(
                0,
                FunctionPolicy {
                    enabled: true,
                    ..Default::default()
                },
            )
            .await
            .unwrap();
    }

    // The runbook declares a function alias no step uses. Unused aliases
    // are valid, so the mirror must not fail on the missing pin.
    let fn_source = "\"\"\"runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n\"\"\"\nprint('hi')\n";
    let yaml = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: demo, title: Demo}\nspec:\n  functions: {unused: ./functions/unused.py}\n  steps:\n    - id: work\n      title: Do work\n";
    let mut push = bearer(
        "POST",
        "/v1/projects/project-1/sync",
        json!({
            "files": [{"path": "demo.yaml", "source": yaml}],
            "dependencies": [{
                "kind": "function",
                "path": "functions/unused.py",
                "source": fn_source,
                "digest": source_digest(fn_source),
            }],
        }),
        40,
        &token(1),
    );
    push.idempotency_key = Some("push-unused-alias".into());
    let push = api.handle_git(&push).await;
    assert_eq!(push.status, 200, "{:?}", push.body);
    // A function-bearing batch waits for a human function publisher even
    // with the Git policy off.
    assert_eq!(push.body["state"], "pending", "{:?}", push.body);
    let batch = push.body["batch_id"].as_str().unwrap().to_owned();
    let review = api
        .handle_git(&bearer(
            "GET",
            &format!("/v1/projects/project-1/git/reviews/{batch}"),
            Value::Null,
            42,
            &token(1),
        ))
        .await;
    assert_eq!(review.status, 200, "{:?}", review.body);
    let principal = api
        .credentials
        .find_by_hash(&secret_hash(&token(1)))
        .await
        .unwrap()
        .unwrap();
    let mut approve = bearer(
        "POST",
        &format!("/v1/projects/project-1/git/reviews/{batch}/decision"),
        json!({"decision": "approve", "reason": null}),
        43,
        &token(1),
    );
    approve.idempotency_key = Some("approve-unused-alias".into());
    approve.if_match = review.etag.clone();
    approve.credential = Some(runbook_api::Credential::Session(
        runbook_api::ResolvedSession {
            auth_user_id: "git-reviewer".into(),
            email: "git-review@example.test".into(),
            email_verified: true,
            name: None,
            picture_url: None,
            session_id: "git-review-session".into(),
            issued_at_ms: None,
            publication_session_id: None,
            expires_at_ms: i64::MAX,
            mfa_verified_at: None,
            mfa_method: None,
            mfa_enrolled: None,
            principal: Some(Box::new(principal)),
            scopes: None,
        },
    ));
    let approved = api.handle_git(&approve).await;
    assert_eq!(approved.status, 200, "{:?}", approved.body);
    assert_eq!(approved.body["state"], "published", "{:?}", approved.body);
    let list = api
        .handle(bearer(
            "GET",
            "/v1/projects/project-1/runbooks",
            Value::Null,
            44,
            &token(1),
        ))
        .await;
    assert_eq!(list.status, 200, "{:?}", list.body);
    let rb = list.body["items"][0]["runbook_id"]
        .as_str()
        .unwrap()
        .to_owned();

    // The mirror read succeeds and exports the unused alias at its head.
    let mut read = bearer(
        "GET",
        &format!("/v1/runbooks/{rb}/versions/1"),
        Value::Null,
        41,
        &secret,
    );
    read.query.insert("dependencies".into(), "true".into());
    let read = api.handle(read).await;
    assert_eq!(read.status, 200, "{:?}", read.body);
    let functions = read.body["dependencies"]["functions"].as_array().unwrap();
    assert_eq!(functions.len(), 1, "{}", read.body);
    assert_eq!(functions[0]["path"], "./functions/unused.py");
    assert_eq!(functions[0]["name"], "unused");
    assert_eq!(functions[0]["version"], 1);
}
