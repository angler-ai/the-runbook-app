#[path = "support/fake_backends.rs"]
mod fake_backends;
use fake_backends::{router, run};
use runbook_api::{
    Credential,
    http::{Headers, decode},
};
use runbook_core::{
    credentials::{ActorKind, CredentialPrincipal},
    directory::{DirectoryCommit, DirectoryMutation, DirectoryStore, OrgRole, UserRecord},
};

#[test]
fn analytics_checks_role_org_and_repeated_query() {
    let r = router(false);
    let secret = run(r.backends.seed());
    let owner = run(runbook_api::bearer_record(&secret, &r.backends.credentials)).unwrap();
    let member: runbook_model::UserId = "usr_00000000000000000000000002".parse().unwrap();
    run(r.backends.directory.commit(DirectoryCommit {
        org_id: owner.org_id.clone(),
        expected_revision: 1,
        mutations: vec![DirectoryMutation::CreateUser(UserRecord {
            id: member.clone(),
            name: "Member".into(),
            active: true,
            role: OrgRole::Member,
        })],
    }))
    .unwrap();
    let call = |org: &str,
                route: &str,
                params: &str,
                record: runbook_core::credentials::CredentialRecord| {
        let path = format!("/v1/orgs/{org}/analytics/{route}");
        let req = decode(
            "GET",
            &path,
            Some(params),
            &Headers::new(),
            &[],
            Some(Credential::ResolvedBearer(secret.clone(), Box::new(record))),
            "req",
            "id".into(),
        );
        match req {
            Ok(q) => run(r.handle(q)),
            Err(e) => e,
        }
    };
    let valid = "from=2026-03-08&to=2026-11-01&status=failed&status=succeeded";
    let org = owner.org_id.as_str();
    let ok = call(org, "summary", valid, owner.clone());
    assert_eq!(ok.status, 200, "{}", ok.body);
    assert_eq!(
        ok.body["status"],
        serde_json::json!(["failed", "succeeded"])
    );
    assert_eq!(
        call(
            "org_00000000000000000000000002",
            "summary",
            valid,
            owner.clone()
        )
        .status,
        404
    );
    let timed_out = call(
        org,
        "summary",
        &format!("{valid}&model=simulate_timeout"),
        owner.clone(),
    );
    assert_eq!(timed_out.status, 503);
    assert_eq!(timed_out.body["code"], "analytics.query_timeout");
    let zone = call(
        org,
        "summary",
        &format!("{valid}&tz=Pacific/Apia"),
        owner.clone(),
    );
    assert_eq!(zone.status, 422);
    let mut limited = owner.clone();
    limited.projects = Some(Default::default());
    let mut viewer = owner.clone();
    viewer.principal = CredentialPrincipal::User {
        user_id: member,
        actor: ActorKind::Human,
    };
    let project_limit =
        format!("/v1/orgs/{org}/projects/prj_00000000000000000000000001/function-capacity");
    let denied = run(r.handle(fake_backends::request(
        "PUT",
        &project_limit,
        Some(&secret),
        serde_json::json!({"slots":3}),
    )));
    assert_eq!(denied.status, 403);
    for c in [viewer, limited] {
        assert_eq!(call(org, "runs", valid, c.clone()).status, 403);
        assert_eq!(call(org, "summary", valid, c).status, 403)
    }
    for params in [
        "from=2024-01-01&to=2026-01-01",
        "from=2026-02-29&to=2026-04-01",
        "from=2026-09-01&to=2026-03-01",
        "from=2026-03-01&to=2026-04-01&tz=Los_Angeles",
    ] {
        assert_eq!(call(org, "summary", params, owner.clone()).status, 422);
    }
    for (route, bad) in [
        ("summary", "status=bad"),
        ("series", "bucket=hour"),
        ("series", "bucket=day&split=status"),
        ("breakdown", "by=step&sort=label"),
        ("breakdown", "by=model&limit=1001"),
        ("breakdown", "by=bad"),
        ("summary", "other=1"),
    ] {
        assert_eq!(
            call(org, route, &format!("{valid}&{bad}"), owner.clone()).status,
            422
        );
    }
}
