use super::*;

#[path = "../support/git_authoring.rs"]
mod git_fixture;

type GitApi = AuthoringService<
    runbook_core::directory::memory::MemoryDirectory,
    runbook_core::credentials::memory::MemoryCredentials,
    git_fixture::Factory,
>;

async fn git_api() -> GitApi {
    let directory = runbook_core::directory::memory::MemoryDirectory::default();
    let credentials = runbook_core::credentials::memory::MemoryCredentials::default();
    let owner: UserId = "usr_00000000000000000000000001".parse().unwrap();
    directory
        .commit(DirectoryCommit {
            org_id: org(),
            expected_revision: 0,
            mutations: [
                DirectoryMutation::CreateOrganization {
                    title: "Git test".into(),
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
                DirectoryMutation::CreateProject(ProjectRecord {
                    id: project(2),
                    org_id: org(),
                    slug: "project-2".into(),
                    title: "Two".into(),
                }),
            ]
            .into(),
        })
        .await
        .unwrap();
    for who in 1..=4 {
        credentials
            .insert(CredentialRecord {
                id: format!("tok_{who:026}").parse().unwrap(),
                kind: if who == 2 {
                    TokenKind::Service
                } else {
                    TokenKind::Personal
                },
                hash: secret_hash(&token(who)),
                principal: if who == 2 {
                    CredentialPrincipal::Service {
                        project_id: project(1),
                        role: ProjectRole::Editor,
                    }
                } else {
                    CredentialPrincipal::User {
                        user_id: owner.clone(),
                        actor: if who == 3 {
                            runbook_core::credentials::ActorKind::Agent
                        } else {
                            runbook_core::credentials::ActorKind::Human
                        },
                    }
                },
                org_id: org(),
                scopes: if who == 4 {
                    [Scope::RunbooksRead].into()
                } else {
                    [Scope::RunbooksRead, Scope::RunbooksPublish].into()
                },
                projects: None,
                expires_at: Some(i64::MAX),
                revoked_at: None,
                last_used_at: None,
            })
            .await
            .unwrap();
    }
    AuthoringService::new(
        directory,
        credentials,
        git_fixture::Factory::new(),
        AuthoringLimits::default(),
    )
}

async fn git_session(api: &GitApi, mut r: Request, actor: u8, oauth: bool) -> Request {
    let principal = api
        .credentials
        .find_by_hash(&secret_hash(&token(actor)))
        .await
        .unwrap();
    r.credential = Some(runbook_api::Credential::Session(
        runbook_api::ResolvedSession {
            auth_user_id: "auth-user".into(),
            email: "owner@example.test".into(),
            email_verified: true,
            name: None,
            picture_url: None,
            session_id: "session".into(),
            issued_at_ms: None,
            publication_session_id: None,
            expires_at_ms: i64::MAX,
            mfa_verified_at: None,
            mfa_method: None,
            mfa_enrolled: None,
            principal: principal.map(Box::new),
            scopes: oauth.then(|| "runbooks:publish".into()),
        },
    ));
    r
}

fn git_folder(commit: &str, source: &str) -> Value {
    json!({
        "commit_sha": commit,
        "target": {"repository_key": "github.com/example/runbooks", "branch":"main", "folder":"runbooks/app"},
        "files": [{"path":"demo.yaml","source":source}]
    })
}

fn git_fixture_store(api: &GitApi) -> git_fixture::Store {
    api.factory.scoped(TenantScope {
        org_id: org(),
        project_id: project(1),
    })
}

fn git_push(body: Value, n: u32, key: &str, who: u8) -> Request {
    req(
        "POST",
        "/v1/projects/project-1/sync",
        body,
        n,
        who,
        Some(key),
        None,
    )
}

fn assert_git_schema(schema: &str, body: &Value) {
    let doc = runbook_contract::openapi();
    let root =
        json!({"$ref":format!("#/components/schemas/{schema}"),"components":doc["components"]});
    if let Err(err) = jsonschema::validator_for(&root).unwrap().validate(body) {
        panic!("{schema}: {err}");
    }
}

#[tokio::test]
async fn git_review_keeps_published_selectors_and_triggers_until_browser_approval() {
    use runbook_core::{
        blob::{BlobKey, BlobStore},
        publish::prepare,
        triggers::published_triggers,
    };
    let api = git_api().await;
    let base = source("demo");
    let store = git_fixture_store(&api);
    let first = git_folder("first", &base);
    let a = api
        .handle_git(&git_push(first.clone(), 1, "first", 2))
        .await;
    assert_eq!(a.status, 200, "{:?}", a.body);
    assert_git_schema("SyncView", &a.body);
    assert_eq!(a.body["state"], "pending");
    assert!(a.body["runbooks"][0].get("runbook_version_id").is_none());
    assert!(store.catalog_runbooks().await.unwrap().is_empty());
    let batch = a.body["batch_id"].as_str().unwrap();
    let review = format!("/v1/projects/project-1/git/reviews/{batch}");
    let decide = format!("{review}/decision");
    let read = api
        .handle_git(&req("GET", &review, Value::Null, 2, 4, None, None))
        .await;
    assert_git_schema("GitReviewView", &read.body);
    let etag = read.etag.as_deref();
    let approval = |n, who| {
        req(
            "POST",
            &decide,
            json!({"decision":"approve"}),
            n,
            who,
            Some("approve"),
            etag,
        )
    };
    for denied in [
        approval(3, 1),                                    // human PAT
        approval(4, 2),                                    // service token
        approval(5, 3),                                    // agent PAT
        git_session(&api, approval(6, 1), 1, true).await,  // even an OAuth human record
        git_session(&api, approval(7, 3), 3, false).await, // a session-shaped agent
    ] {
        let out = api.handle_git(&denied).await;
        assert_eq!(out.status, 403, "{:?}", out.body);
        assert_eq!(out.body["code"], git_error::BROWSER_REQUIRED);
    }
    let foreign = format!("/v1/projects/project-2/git/reviews/{batch}");
    assert_eq!(
        api.handle_git(&req("GET", &foreign, Value::Null, 8, 1, None, None))
            .await
            .status,
        404
    );
    let approved = api
        .handle_git(&git_session(&api, approval(9, 1), 1, false).await)
        .await;
    assert_eq!(approved.status, 200, "{:?}", approved.body);
    assert_git_schema("GitReviewSummary", &approved.body);
    assert_eq!(approved.body["state"], "published");
    let replay = api
        .handle_git(&git_session(&api, approval(10, 1), 1, false).await)
        .await;
    assert_eq!(approved.body, replay.body);
    let mut alias = git_push(first, 11, "first", 2);
    alias.path = format!("/v1/projects/{}/sync", project(1));
    let replay = api.handle_git(&alias).await;
    assert_eq!(replay.body["state"], "published");

    let rb = store.catalog_runbooks().await.unwrap()[0]
        .runbook_id
        .clone();
    let previous = store.version_data(&rb, None).await.unwrap();
    let preview = prepare(
        "demo",
        &base,
        &Default::default(),
        "rbv_00000000000000000000000090".parse().unwrap(),
    )
    .unwrap();
    store
        .catalog()
        .put(
            BlobKey::Shared {
                hash: preview.snapshot_digest,
            },
            &preview.snapshot,
        )
        .await
        .unwrap();
    let preview = store
        .catalog()
        .create_preview(&rb, preview, None, None)
        .await
        .unwrap();
    let unchanged = api
        .handle_git(&git_push(
            git_folder("unchanged", &base),
            12,
            "unchanged",
            2,
        ))
        .await;
    assert_eq!(unchanged.body["state"], "unchanged");
    assert!(unchanged.body.get("review_url").is_none());
    let status = api
        .handle_git(&req(
            "GET",
            "/v1/projects/project-1/git/status",
            Value::Null,
            13,
            4,
            None,
            None,
        ))
        .await;
    assert_git_schema("GitStatusView", &status.body);
    assert_eq!(status.body["last_accepted"]["commit_sha"], "unchanged");
    assert_eq!(status.body["last_published"]["commit_sha"], "first");
    assert!(status.body["pending_review"].is_null());

    let raw_only = format!("{base}# reviewed raw source\n");
    let raw_push = git_folder("raw-only", &raw_only);
    let raw = api
        .handle_git(&git_push(raw_push.clone(), 19, "raw", 2))
        .await;
    assert_eq!(raw.body["state"], "pending");
    assert_eq!(raw.body["runbooks"][0]["action"], "unchanged");
    let changed = base.replace(
        "  steps:",
        "  triggers:\n    schedule: [{id: daily, cron: '0 0 * * *', timezone: UTC}]\n  steps:",
    );
    let pending = api
        .handle_git(&git_push(
            git_folder("with-trigger", &changed),
            14,
            "second",
            2,
        ))
        .await;
    assert_eq!(pending.body["state"], "pending", "{:?}", pending.body);
    let superseded = api.handle_git(&git_push(raw_push, 20, "raw", 2)).await;
    assert_eq!(superseded.body["state"], "superseded");
    let batch = pending.body["batch_id"].as_str().unwrap();
    let review = format!("/v1/projects/project-1/git/reviews/{batch}");
    let read = api
        .handle_git(&req("GET", &review, Value::Null, 15, 4, None, None))
        .await;
    let item = read.body["items"][0]["item_id"].as_str().unwrap();
    for selector in [batch, item] {
        let path = format!("/v1/runbooks/{rb}/versions/{selector}");
        assert!(
            api.handle(req("GET", &path, Value::Null, 16, 4, None, None))
                .await
                .status
                >= 400
        );
        assert!(selector.parse::<VersionId>().is_err());
    }
    let exact = api
        .handle_git(&req(
            "GET",
            &format!("{review}/items/demo"),
            Value::Null,
            17,
            4,
            None,
            None,
        ))
        .await;
    assert_git_schema("GitReviewItemView", &exact.body);
    assert_eq!(exact.body["baseline_source"], base);
    assert_eq!(exact.body["proposed_source"], changed);
    let scope = TenantScope {
        org_id: org(),
        project_id: project(1),
    };
    let triggers = published_triggers(store.catalog(), &scope, &rb)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(triggers.0.version_id, previous.version_id);
    assert!(triggers.1.is_empty());
    let current = store
        .version_data(&rb, Some(VersionSelector::Id(previous.version_id.clone())))
        .await
        .unwrap();
    assert_eq!(current.source, base);
    assert_eq!(
        store
            .version_data(&rb, Some(VersionSelector::Number(1.try_into().unwrap())))
            .await
            .unwrap()
            .version_id,
        previous.version_id
    );
    let prepare_start = |version| runbook_core::start::StartCommand {
        execution_id: "exe_00000000000000000000000089".parse().unwrap(),
        runbook_id: rb.clone(),
        version,
        inputs: Default::default(),
        fields: Default::default(),
        project_vars: Default::default(),
        title: None,
        tags: vec![],
        url: String::new(),
        created_by: "human".into(),
        limits: Default::default(),
        idempotency_key: "start".into(),
        principal: "human".into(),
        request_hash: [0; 32],
    };
    for (selector, expected) in [
        (None, &previous.version_id),
        (
            Some(VersionSelector::Number(1.try_into().unwrap())),
            &previous.version_id,
        ),
        (
            Some(VersionSelector::Id(previous.version_id.clone())),
            &previous.version_id,
        ),
        (
            Some(VersionSelector::Id(preview.runbook_version_id.clone())),
            &preview.runbook_version_id,
        ),
    ] {
        let start = runbook_core::start::prepare_start_commit(
            store.catalog(),
            store.catalog(),
            &prepare_start(selector),
        )
        .await
        .unwrap();
        assert_eq!(&start.record.version_id, expected);
    }
    let pinned = store
        .version_data(&rb, Some(VersionSelector::Id(preview.runbook_version_id)))
        .await
        .unwrap();
    assert_eq!(pinned.source, base);
    assert!(
        store
            .version_data(&rb, Some(VersionSelector::Number(2.try_into().unwrap())))
            .await
            .is_err()
    );
    let approve = req(
        "POST",
        &format!("{review}/decision"),
        json!({"decision":"approve"}),
        18,
        1,
        Some("approve"),
        read.etag.as_deref(),
    );
    let approved = api
        .handle_git(&git_session(&api, approve, 1, false).await)
        .await;
    assert_eq!(approved.body["state"], "published", "{:?}", approved.body);
    let triggers = published_triggers(store.catalog(), &scope, &rb)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(triggers.0.number.get(), 2);
    assert_eq!(triggers.1.schedule[0].id, "daily");
}

#[tokio::test]
async fn git_validation_dry_run_rejection_and_policy_off() {
    let api = git_api().await;
    let base = source("demo");
    let policy = format!("/v1/orgs/{}/git-publish-policy", org());
    let get_policy = || req("GET", &policy, Value::Null, 31, 1, None, None);
    assert_eq!(api.handle_git(&get_policy()).await.status, 403);
    let p = api
        .handle_git(&git_session(&api, get_policy(), 1, false).await)
        .await;
    assert_eq!(p.body, json!({"mode":"required","revision":0}));
    assert_git_schema("GitPublishPolicyView", &p.body);

    let mut dry = git_folder("dry", &base);
    dry["dry_run"] = json!(true);
    let dry = api.handle(git_push(dry, 32, "dry", 4)).await;
    assert_eq!(dry.status, 200);
    assert_eq!(dry.body["runbooks"][0]["action"], "create");
    for field in ["state", "batch_id", "review_url"] {
        assert!(dry.body.get(field).is_none());
    }
    let status = || {
        req(
            "GET",
            "/v1/projects/project-1/git/status",
            Value::Null,
            33,
            4,
            None,
            None,
        )
    };
    assert!(api.handle_git(&status()).await.body["last_accepted"].is_null());

    let first = git_folder("valid", &base);
    let valid = api
        .handle_git(&git_push(first.clone(), 34, "valid", 2))
        .await;
    let batch = valid.body["batch_id"].as_str().unwrap();
    let mut bad = git_folder("invalid", &base);
    bad["files"].as_array_mut().unwrap().extend([
        json!({"path":"duplicate.yml","source":base}),
        json!({"path":"broken.yml","source":source("broken").replace("title: Do work", "skill: 'skill://missing'")}),
    ]);
    let failure = api.handle_git(&git_push(bad, 35, "bad", 2)).await;
    assert_eq!(failure.status, 422);
    assert_eq!(failure.body["code"], "sync.invalid");
    assert_eq!(failure.body["files"].as_array().unwrap().len(), 2);
    assert_eq!(
        api.handle_git(&status()).await.body["pending_review"]["position"]["batch_id"],
        batch
    );
    let review = format!("/v1/projects/project-1/git/reviews/{batch}");
    let detail = api
        .handle_git(&req("GET", &review, Value::Null, 36, 4, None, None))
        .await;
    let decide = format!("{review}/decision");
    let reject = |n, reason, key, tag| {
        req(
            "POST",
            &decide,
            json!({"decision":"reject","reason":reason}),
            n,
            1,
            key,
            tag,
        )
    };
    for (n, reason, key, tag, expected) in [
        (
            37,
            "   ".into(),
            Some("reject"),
            detail.etag.as_deref(),
            422,
        ),
        (
            38,
            "文".repeat(501),
            Some("reject"),
            detail.etag.as_deref(),
            422,
        ),
        (39, "needs changes".into(), Some("reject"), None, 428),
        (
            40,
            "needs changes".into(),
            None,
            detail.etag.as_deref(),
            428,
        ),
        (
            41,
            "needs changes".into(),
            Some("reject"),
            Some("\"stale\""),
            412,
        ),
    ] {
        let r = api
            .handle_git(&git_session(&api, reject(n, reason, key, tag), 1, false).await)
            .await;
        assert_eq!(r.status, expected, "{:?}", r.body);
    }
    let rejected = api
        .handle_git(
            &git_session(
                &api,
                reject(
                    42,
                    " needs changes ".into(),
                    Some("reject"),
                    detail.etag.as_deref(),
                ),
                1,
                false,
            )
            .await,
        )
        .await;
    assert_eq!(rejected.body["state"], "rejected");
    assert_eq!(rejected.body["disposition_reason"], "needs changes");
    let replay = api.handle_git(&git_push(first, 43, "valid", 2)).await;
    assert_eq!(replay.body["state"], "rejected");
    assert!(
        replay.body["runbooks"][0]
            .get("runbook_version_id")
            .is_none()
    );
    assert!(
        git_fixture_store(&api)
            .catalog_runbooks()
            .await
            .unwrap()
            .is_empty()
    );

    let set_policy = || {
        req(
            "PUT",
            &policy,
            json!({"mode":"off"}),
            44,
            1,
            None,
            p.etag.as_deref(),
        )
    };
    let update = api
        .handle_git(&git_session(&api, set_policy(), 1, false).await)
        .await;
    assert_eq!(update.body, json!({"mode":"off","revision":1}));
    assert_eq!(
        api.handle_git(&git_session(&api, set_policy(), 1, false).await)
            .await
            .status,
        412
    );
    let published = api
        .handle_git(&git_push(
            git_folder("immediate", &base),
            45,
            "immediate",
            2,
        ))
        .await;
    assert_eq!(published.body["state"], "published");
    assert_eq!(published.body["runbooks"][0]["runbook_version"], 1);
}

#[tokio::test]
async fn git_proposal_source_revision_ci_receipt_and_detach_audit() {
    use runbook_core::git_sync::git_digest;
    let api = git_api().await;
    let policy = format!("/v1/orgs/{}/git-publish-policy", org());
    let off = req(
        "PUT",
        &policy,
        json!({"mode":"off"}),
        60,
        1,
        None,
        Some(&runbook_core::git_sync::git_policy_etag(&org(), 0)),
    );
    assert_eq!(
        api.handle_git(&git_session(&api, off, 1, false).await)
            .await
            .status,
        200
    );
    let base = source("demo");
    let push = api
        .handle_git(&git_push(git_folder("base", &base), 61, "base", 2))
        .await;
    let rb = push.body["runbooks"][0]["runbook_id"].as_str().unwrap();
    let origin = api
        .handle(req(
            "GET",
            &format!("/v1/runbooks/{rb}/versions/1"),
            Value::Null,
            62,
            1,
            None,
            None,
        ))
        .await;
    let source_tag = origin.etag.as_deref().unwrap();
    let proposals = format!("/v1/runbooks/{rb}/git/proposals");
    let changed = base.replace("title: Demo", "title: Proposed");
    let payload =
        json!({"source":{"kind":"managed","source":changed},"summary":"Change the title"});
    let propose = |n, key, tag| req("POST", &proposals, payload.clone(), n, 1, Some(key), tag);
    assert_eq!(
        api.handle_git(&propose(63, "missing", None)).await.status,
        428
    );
    assert_eq!(
        api.handle_git(&propose(64, "stale", Some("\"wrong-source\"")))
            .await
            .status,
        412
    );
    let created = api
        .handle_git(&propose(65, "create", Some(source_tag)))
        .await;
    assert_eq!(created.status, 200, "{:?}", created.body);
    assert_git_schema("GitProposalView", &created.body);
    assert_eq!(created.body["revision"], 1);
    assert_eq!(
        created.body["git_base"]["source_digest"],
        git_digest(base.as_bytes())
    );
    let proposal = created.body["proposal_id"].as_str().unwrap();
    let work_path = "/v1/projects/project-1/git/proposals";
    let work = |who| {
        let mut r = req("GET", work_path, Value::Null, 66, who, None, None);
        r.query.extend([
            (
                "repository_key".into(),
                "github.com/example/runbooks".into(),
            ),
            ("branch".into(), "main".into()),
            ("folder".into(), "runbooks/app".into()),
        ]);
        r
    };
    assert_eq!(api.handle_git(&work(1)).await.status, 403);
    let listed = api.handle_git(&work(2)).await;
    assert_git_schema("DirectoryPage_GitProposalWork", &listed.body);
    assert_eq!(listed.body["items"][0]["source"], changed);
    let mut wrong = work(2);
    wrong.query.insert("branch".into(), "other".into());
    assert_eq!(api.handle_git(&wrong).await.status, 409);

    let report_path = format!("{work_path}/{proposal}/report");
    let target = created.body["target"].clone();
    let digest = git_digest(changed.as_bytes());
    let report = |body, n, key, tag| req("POST", &report_path, body, n, 2, Some(key), tag);
    let intent_body = json!({"target":target,"revision":1,"report":{
        "kind":"intent","delivery":{"revision":1,"source_digest":digest}
    }});
    let intent = api
        .handle_git(&report(
            intent_body.clone(),
            67,
            "intent",
            created.etag.as_deref(),
        ))
        .await;
    assert_eq!(intent.status, 200, "{:?}", intent.body);
    assert_eq!(intent.body["row_revision"], 2);
    let replay = api
        .handle_git(&report(intent_body, 68, "intent", created.etag.as_deref()))
        .await;
    assert_eq!(replay.body, intent.body);

    let mut receipt = json!({"target":target,"revision":1,"report":{
        "kind":"delivered","receipt":{
            "delivered":{"revision":1,"source_digest":digest},
            "head_sha":"c".repeat(40),"pull_request":{"id":"2","url":"https://github.com/evil/runbooks/pull/2"}
        }
    }});
    let invalid = api
        .handle_git(&report(
            receipt.clone(),
            69,
            "invalid",
            intent.etag.as_deref(),
        ))
        .await;
    assert_eq!(invalid.body["code"], git_error::INVALID_REPORT);
    receipt["report"]["receipt"]["pull_request"]["url"] =
        json!("https://github.com/example/runbooks/pull/2");
    let delivered = api
        .handle_git(&report(
            receipt.clone(),
            70,
            "delivery",
            intent.etag.as_deref(),
        ))
        .await;
    assert_eq!(delivered.body["state"], "pr_opened", "{:?}", delivered.body);

    let mut edit = payload;
    edit["proposal_id"] = json!(proposal);
    edit["source"]["source"] = json!(changed.replace("Proposed", "Edited again"));
    let update = |n, key, tag| req("POST", &proposals, edit.clone(), n, 1, Some(key), tag);
    let stale = api
        .handle_git(&update(71, "stale-edit", created.etag.as_deref()))
        .await;
    assert_eq!(stale.status, 412);
    let edited = api
        .handle_git(&update(72, "edit", delivered.etag.as_deref()))
        .await;
    assert_eq!(edited.body["revision"], 2);
    assert_eq!(edited.body["proposal_id"], proposal);
    let stale = api
        .handle_git(&report(
            receipt,
            73,
            "stale-revision",
            edited.etag.as_deref(),
        ))
        .await;
    assert_eq!(stale.status, 409);

    let fail = json!({"target":target,"revision":2,"report":{"kind":"failed","message":"token=should-not-be-returned"}});
    let failed = api
        .handle_git(&report(fail, 74, "failed", edited.etag.as_deref()))
        .await;
    assert_eq!(failed.status, 200);
    assert!(
        !failed.body["delivery_error"]
            .as_str()
            .unwrap()
            .contains("should-not-be-returned")
    );
    assert_eq!(failed.body["state"], "pr_opened");

    let proposal_path = format!("{proposals}/{proposal}");
    let fetched = api
        .handle_git(&req("GET", &proposal_path, Value::Null, 78, 1, None, None))
        .await;
    assert_git_schema("GitProposalWork", &fetched.body);
    assert_eq!(fetched.body["proposal"]["revision"], 2);
    let cancel = req(
        "DELETE",
        &proposal_path,
        Value::Null,
        79,
        1,
        Some("cancel"),
        fetched.etag.as_deref(),
    );
    assert_eq!(api.handle_git(&cancel).await.status, 409);

    let policy_get = req("GET", &policy, Value::Null, 80, 1, None, None);
    let policy_now = api
        .handle_git(&git_session(&api, policy_get, 1, false).await)
        .await;
    let required = req(
        "PUT",
        &policy,
        json!({"mode":"required"}),
        81,
        1,
        None,
        policy_now.etag.as_deref(),
    );
    assert_eq!(
        api.handle_git(&git_session(&api, required, 1, false).await)
            .await
            .status,
        200
    );
    let mut inbound = git_folder(&"d".repeat(40), &changed);
    inbound["merge_observations"] = json!([{
        "proposal_id": proposal,
        "receipt": delivered.body["receipt"],
        "merge_sha": "d".repeat(40),
    }]);
    let denied = api
        .handle_git(&git_push(inbound.clone(), 82, "merge", 1))
        .await;
    assert_eq!(denied.status, 403);
    let staged = api.handle_git(&git_push(inbound, 83, "merge", 2)).await;
    assert_eq!(staged.body["state"], "pending", "{:?}", staged.body);
    let observations = git_fixture_store(&api).observations();
    assert_eq!(observations.len(), 1);
    assert_eq!(observations[0].proposal_id.as_str(), proposal);
    assert_eq!(observations[0].receipt.delivered.revision, 1);
    let detach_path = format!("/v1/runbooks/{rb}/detach");
    let detach = |n| {
        req(
            "POST",
            &detach_path,
            Value::Null,
            n,
            1,
            Some("detach"),
            None,
        )
    };
    let detached = api.handle_git(&detach(75)).await;
    assert_eq!(detached.status, 200, "{:?}", detached.body);
    assert_eq!(api.handle_git(&detach(76)).await.body, detached.body);
    let store = git_fixture_store(&api);
    assert_eq!(store.detach_audit().len(), 1);
    assert_eq!(store.detach_audit()[0].1.kind, "human");
    let status = api
        .handle_git(&req(
            "GET",
            "/v1/projects/project-1/git/status",
            Value::Null,
            77,
            4,
            None,
            None,
        ))
        .await;
    assert_eq!(
        status.body["detached_runbooks"]["items"][0]["last_import"]["source_digest"],
        git_digest(base.as_bytes())
    );
    let kept = store
        .version_data(&rb.parse().unwrap(), None)
        .await
        .unwrap();
    assert_eq!(kept.source, base);
}

#[tokio::test]
async fn git_merge_observations_require_a_target() {
    let api = git_api().await;
    let mut push = git_folder(&"d".repeat(40), &source("demo"));
    push.as_object_mut().unwrap().remove("target");
    push["merge_observations"] = json!([{
        "proposal_id": "gsp_01JABCDEFGHJKMNPQRSTVWXYZ0",
        "receipt": {
            "delivered": {"revision": 1, "source_digest": "a".repeat(64)},
            "head_sha": "b".repeat(40),
            "pull_request": {"id": "1", "url": "https://github.com/example/runbooks/pull/1"}
        },
        "merge_sha": "invalid"
    }]);
    let result = api
        .handle_git(&git_push(push, 99, "invalid-observation", 2))
        .await;
    assert_eq!(result.status, 422, "{:?}", result.body);
    assert_eq!(result.body["code"], "git_sync.invalid_report");
}

#[tokio::test]
async fn git_detach_accepts_legacy_unkeyed_request() {
    let api = git_api().await;
    let policy = format!("/v1/orgs/{}/git-publish-policy", org());
    let set = req(
        "PUT",
        &policy,
        json!({"mode":"off"}),
        90,
        1,
        None,
        Some(&runbook_core::git_sync::git_policy_etag(&org(), 0)),
    );
    let result = api
        .handle_git(&git_session(&api, set, 1, false).await)
        .await;
    assert_eq!(result.status, 200, "{:?}", result.body);
    let push = git_push(git_folder("initial", &source("demo")), 91, "initial", 2);
    let result = api.handle_git(&push).await;
    assert_eq!(result.body["state"], "published");
    let rb = result.body["runbooks"][0]["runbook_id"].as_str().unwrap();
    let detach = req(
        "POST",
        &format!("/v1/runbooks/{rb}/detach"),
        Value::Null,
        92,
        1,
        None,
        None,
    );
    let result = api.handle_git(&detach).await;
    assert_eq!(result.status, 200, "{:?}", result.body);
    assert_eq!(git_fixture_store(&api).detach_audit().len(), 1);
}
