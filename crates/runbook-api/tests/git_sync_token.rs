//! A real `trb_gsy_` token through the router: issuance, the allowlisted
//! reads, coverage errors, and the deny matrix over every other family.
#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{request, router, run};
use runbook_core::directory::{DirectoryCommit, DirectoryMutation, DirectoryStore, ProjectRecord};
use serde_json::{Value, json};

fn org() -> String {
    format!("org_{:026}", 1)
}
fn project(n: u8) -> String {
    format!("prj_{n:026}")
}

fn code(r: &runbook_api::problem::Response) -> Option<&str> {
    r.body["code"].as_str()
}

/// Seed org 1 with a second project, then issue a Git sync token through
/// `POST /v1/tokens` with the seeded owner's personal token.
fn issued(
    all_projects: bool,
) -> (
    runbook_api::router::Router<fake_backends::Fake>,
    String,
    String,
) {
    let router = router(true);
    let owner = run(router.backends.seed());
    run(router.backends.directory.commit(DirectoryCommit {
        org_id: org().parse().unwrap(),
        expected_revision: 1,
        mutations: vec![DirectoryMutation::CreateProject(ProjectRecord {
            id: project(2).parse().unwrap(),
            org_id: org().parse().unwrap(),
            slug: "web".into(),
            title: "Web".into(),
        })],
    }))
    .unwrap();
    let mut create = request(
        "POST",
        "/v1/tokens",
        Some(&owner),
        json!({
            "kind": "git_sync",
            "name": "mirror",
            "projects": if all_projects { Value::Null } else { json!(["api"]) },
            "all_projects": all_projects,
        }),
    );
    create.idempotency_key = Some("git-sync-test-key".into());
    let created = run(router.handle(create));
    assert_eq!(created.status, 201, "{}", created.body);
    let secret = created.body["secret"].as_str().unwrap().to_owned();
    assert!(secret.starts_with("trb_gsy_"), "{secret}");
    (router, owner, secret)
}

#[test]
fn git_sync_expiry_requires_explicit_opt_out() {
    let router = router(true);
    let owner = run(router.backends.seed());
    let create = |key: &str, body| {
        let mut r = request("POST", "/v1/tokens", Some(&owner), body);
        r.idempotency_key = Some(key.into());
        run(router.handle(r))
    };
    for (key, body) in [
        ("personal", json!({"never_expires":true})),
        (
            "service",
            json!({"kind":"service","projects":["api"],"scopes":["runbooks:read"],"role":"viewer","never_expires":true}),
        ),
        (
            "both",
            json!({"kind":"git_sync","all_projects":true,"never_expires":true,"expires_at_ms":4_000_000_000_000_i64}),
        ),
    ] {
        let r = create(key, body);
        assert_eq!((r.status, code(&r)), (422, Some("request.invalid")));
    }
    for (key, body) in [
        ("omitted", json!({"kind":"git_sync","all_projects":true})),
        (
            "null",
            json!({"kind":"git_sync","all_projects":true,"expires_at_ms":null}),
        ),
    ] {
        let r = create(key, body);
        assert_eq!(r.status, 201);
        let token = &r.body["token"];
        assert_eq!(
            token["expires_at_ms"].as_i64().unwrap() - token["created_at_ms"].as_i64().unwrap(),
            180 * 86_400_000_i64
        );
    }
    let r = create(
        "never",
        json!({"kind":"git_sync","all_projects":true,"never_expires":true}),
    );
    assert_eq!(r.status, 201);
    let token = &r.body["token"];
    assert_eq!(token.get("expires_at_ms"), Some(&Value::Null));
    let me = run(router.handle(request(
        "GET",
        "/v1/me",
        r.body["secret"].as_str(),
        json!(null),
    )));
    assert_eq!(me.status, 200);
    assert_eq!(
        me.body["credential"].get("expires_at_ms"),
        Some(&Value::Null)
    );
    let page = run(router.handle(request("GET", "/v1/tokens", Some(&owner), json!(null))));
    assert_eq!(page.status, 200);
    assert!(
        page.body["items"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["id"] == token["id"] && t.get("expires_at_ms") == Some(&Value::Null))
    );
}

#[test]
fn me_projects_and_meta_accept_a_real_git_sync_token() {
    let (router, _owner, secret) = issued(false);
    let me = run(router.handle(request("GET", "/v1/me", Some(&secret), json!(null))));
    assert_eq!(me.status, 200, "{}", me.body);
    assert_eq!(me.body["org"]["id"], org());
    assert_eq!(me.body["credential"]["kind"], "git_sync");

    let projects = run(router.handle(request(
        "GET",
        &format!("/v1/orgs/{}/projects", org()),
        Some(&secret),
        json!(null),
    )));
    assert_eq!(projects.status, 200, "{}", projects.body);
    let slugs: Vec<&str> = projects.body["items"]
        .as_array()
        .unwrap()
        .iter()
        .map(|p| p["slug"].as_str().unwrap())
        .collect();
    assert_eq!(slugs, ["api"], "explicit coverage lists only its projects");

    let meta = run(router.handle(request("GET", "/v1/meta", Some(&secret), json!(null))));
    assert_eq!(meta.status, 200, "{}", meta.body);
}

#[test]
fn all_projects_token_lists_every_project() {
    let (router, _owner, secret) = issued(true);
    let projects = run(router.handle(request(
        "GET",
        &format!("/v1/orgs/{}/projects", org()),
        Some(&secret),
        json!(null),
    )));
    assert_eq!(projects.status, 200, "{}", projects.body);
    assert_eq!(projects.body["items"].as_array().unwrap().len(), 2);
}

#[test]
fn uncovered_project_answers_the_stable_coverage_code() {
    let (router, _owner, secret) = issued(false);
    let r = run(router.handle(request(
        "GET",
        "/v1/projects/web/runbooks",
        Some(&secret),
        json!(null),
    )));
    assert_eq!(r.status, 403, "{}", r.body);
    assert_eq!(code(&r), Some("tokens.project_not_covered"));
}

#[test]
fn trigger_query_token_rejects_git_sync_tokens() {
    let router = router(true);
    let secret = runbook_core::credentials::encode_secret(
        runbook_core::credentials::TokenKind::GitSync,
        [9; 32],
    );
    let mut r = request(
        "POST",
        "/v1/projects/api/runbooks/demo/triggers/alert",
        None,
        json!({}),
    );
    r.query.insert("token".into(), secret);
    let response = run(router.handle(r));
    assert_eq!(
        (response.status, code(&response)),
        (403, Some("auth.forbidden")),
        "{}",
        response.body
    );
}

#[test]
fn deny_matrix_rejects_every_other_route_family() {
    let (router, _owner, secret) = issued(true);
    for (method, path, body) in [
        (
            "POST",
            "/v1/projects/api/sync".to_string(),
            json!({"dry_run": false, "files": []}),
        ),
        (
            "POST",
            "/v1/projects/api/git/reviews/b/decision".to_string(),
            json!({}),
        ),
        (
            "GET",
            "/v1/projects/api/git/proposals".to_string(),
            json!(null),
        ),
        (
            "GET",
            "/v1/projects/api/git/status".to_string(),
            json!(null),
        ),
        ("GET", "/v1/webhook-targets".to_string(), json!(null)),
        ("POST", "/v1/webhook-targets".to_string(), json!({})),
        ("GET", "/v1/function-invocations".to_string(), json!(null)),
        ("GET", "/v1/runners".to_string(), json!(null)),
        (
            "GET",
            "/v1/executions/exe_00000000000000000000000001".to_string(),
            json!(null),
        ),
        ("POST", "/v1/executions".to_string(), json!({})),
        (
            "GET",
            "/v1/executions/exe_00000000000000000000000001/events".to_string(),
            json!(null),
        ),
        ("POST", "/v1/uploads".to_string(), json!({})),
        ("GET", "/v1/archives".to_string(), json!(null)),
        ("GET", "/v1/tokens".to_string(), json!(null)),
        (
            "POST",
            "/v1/tokens".to_string(),
            json!({"kind": "personal"}),
        ),
        ("POST", "/mcp".to_string(), json!({})),
        (
            "GET",
            "/v1/runbooks/rb_00000000000000000000000001/draft".to_string(),
            json!(null),
        ),
        ("POST", "/v1/projects/api/skills".to_string(), json!({})),
        ("POST", "/v1/projects/api/functions".to_string(), json!({})),
        (
            "GET",
            "/v1/orgs/org_00000000000000000000000001/git-publish-policy".to_string(),
            json!(null),
        ),
    ] {
        let r = run(router.handle(request(method, &path, Some(&secret), body)));
        assert_eq!(
            (r.status, code(&r)),
            (403, Some("auth.forbidden")),
            "{method} {path}: {}",
            r.body
        );
    }
    // The one write-shaped route the token may use: a sync dry run passes
    // the router gate (the fake authoring backend then answers its own
    // error, which is not the gate's 403).
    let dry = run(router.handle(request(
        "POST",
        "/v1/projects/api/sync",
        Some(&secret),
        json!({"dry_run": true, "files": []}),
    )));
    assert_ne!(
        (dry.status, code(&dry)),
        (403, Some("auth.forbidden")),
        "dry run must pass the gate: {}",
        dry.body
    );
}
