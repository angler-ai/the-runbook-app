//! Exercise live grants, actor attribution and revocation against the real router and PostgreSQL.
use super::*;

async fn browser_setting(s: &Stack, org: &str, enabled: bool, fresh: bool) -> (u16, Value) {
    session(
        s,
        HttpCall::write(
            "PUT",
            format!("/v1/orgs/{org}/agent-actions"),
            json!({"agent_everyday_actions":enabled}),
            "key",
        ),
        fresh,
        None,
    )
    .await
}

async fn session(s: &Stack, call: HttpCall, fresh: bool, scopes: Option<&str>) -> (u16, Value) {
    session_with_formats(s, call, fresh, scopes, true).await
}
async fn session_with_formats(
    s: &Stack,
    call: HttpCall,
    fresh: bool,
    scopes: Option<&str>,
    enabled: bool,
) -> (u16, Value) {
    use runbook_api::{Credential, Request, ResolvedSession, router::Router, session::MfaMethod};
    use runbook_server::backends::{PostgresBackends, router_config};
    let config = ServerConfig::new(s.database.clone(), &s.host, "127.0.0.1:8080").unwrap();
    let mut router = Router::new(
        PostgresBackends::new(
            &config,
            std::sync::Arc::new(tokio::sync::Semaphore::new(1)),
            None,
        ),
        router_config(&config),
    );
    router.config.authoring.v07_formats = enabled;
    let now = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .unwrap()
        .as_millis() as i64;
    let response = router
        .handle(Request {
            method: call.method.into(),
            path: call.path,
            query: Default::default(),
            credential: Some(Credential::Session(ResolvedSession {
                auth_user_id: "setting-owner".into(),
                email: "owner@example.test".into(),
                email_verified: true,
                name: None,
                picture_url: None,
                session_id: "setting-owner-session".into(),
                issued_at_ms: None,
                publication_session_id: None,
                expires_at_ms: now + 60000,
                mfa_enrolled: Some(true),
                mfa_verified_at: fresh.then_some(now),
                mfa_method: fresh.then_some(MfaMethod::Totp),
                principal: None,
                scopes: scopes.map(String::from),
            })),
            idempotency_key: call.idempotency_key,
            body: call.body.unwrap_or(Value::Null),
            request_id: format!("req_{SUFFIX}0"),
            new_id: format!("{SUFFIX}{}", u8::from(scopes.is_none())),
            if_match: None,
            client_ip: None,
        })
        .await;
    (response.status, response.body)
}

pub(super) fn check(
    s: &Stack,
    runtime: &tokio::runtime::Runtime,
    tokens: &[String],
    base: &Value,
    owner: &str,
) {
    use runbook_core::{
        auth_links::{AuthLinkStore, LinkRequest},
        directory::{DirectoryCommit, DirectoryMutation, DirectoryStore},
    };
    let [human, agent, limited, _] = tokens else {
        panic!()
    };
    let field = |k: &str| base[k].as_str().unwrap();
    let org = field("org");
    let rb = field("runbook");
    let dir = runbook_store_postgres::PostgresDirectory::new(s.database.clone());
    let oid = org.parse().unwrap();
    let email = String::from("owner@example.test");
    runtime.block_on(async {
        let snapshot = dir.snapshot(&oid).await.unwrap();
        dir.commit(DirectoryCommit {
            org_id: oid.clone(),
            expected_revision: snapshot.revision,
            mutations: vec![DirectoryMutation::BindVerifiedEmail {
                user_id: owner.parse().unwrap(),
                email: email.clone(),
            }],
        })
        .await
        .unwrap();
        dir.link_identity(
            &oid,
            LinkRequest {
                auth_user_id: "setting-owner".into(),
                verified_email: email,
                user_id: owner.parse().unwrap(),
                name: "Owner".into(),
                invitation: None,
                now_ms: 1,
            },
        )
        .await
        .unwrap();
    });
    let path = format!("/v1/orgs/{org}/agent-actions");
    let comments = format!("/v1/executions/{}/comments", field("execution_id"));
    let comment = post(&comments, json!({"body":"Agent note"}));
    let change = |id: &str, method, rev| {
        let mut call = HttpCall::write(
            method,
            format!("{comments}/{id}"),
            json!({"body":"Edited"}),
            "key",
        );
        call.if_match = Some(format!("\"{rev}\""));
        if method == "DELETE" {
            call.body = None;
        }
        call
    };
    let test = || {
        let mut c = post(
            format!("/v1/runbooks/{rb}/test-runs"),
            json!({"inputs":{"service":"api"}}),
        );
        c.if_match = Some(format!("\"draft-{rb}-1\""));
        c
    };
    let create = |resource: &str| {
        post(
            format!("/v1/orgs/{org}/{resource}"),
            json!({"slug":"everyday","title":"Everyday"}),
        )
    };
    let reassign = post(
        format!("/v1/step-runs/{}/reassign", field("step_run_id")),
        json!({"to":format!("user:{owner}"),"revision":1}),
    );
    let denied = |token: &str, c: &HttpCall| {
        assert_eq!(
            status(&send(s, token, c)),
            (403, "auth.forbidden"),
            "{} {}",
            c.method,
            c.path
        )
    };
    let rollback =
        |call, scopes| runtime.block_on(session_with_formats(s, call, true, scopes, false));
    let setting = |enabled: bool| {
        HttpCall::write(
            "PUT",
            &path,
            json!({"agent_everyday_actions":enabled}),
            "key",
        )
    };
    let blocked = rollback(setting(true), None);
    assert_eq!(status(&blocked), (422, "agent_actions.formats_disabled"));
    assert!(
        blocked.1["detail"]
            .as_str()
            .unwrap()
            .contains("RUNBOOK_ENABLE_V07_FORMATS=1 on every server")
    );
    let mut id = field("comment_id").to_string();
    let mut stdio = StdioServer::start(&s.host, agent);
    let mut remote = Http {
        url: format!("{}/mcp", s.host),
        token: agent.clone(),
        version: None,
    };
    for (i, on) in [false, true, false].into_iter().enumerate() {
        if i == 0 {
            assert_eq!(
                status(&runtime.block_on(browser_setting(s, org, true, false))),
                (403, "auth.mfa_step_up")
            );
        } else {
            let result = if on {
                runtime.block_on(browser_setting(s, org, true, true))
            } else {
                rollback(setting(false), None)
            };
            assert_eq!(result.0, 200, "{:?}", status(&result));
        }
        for transport in [&mut stdio as &mut dyn Transport, &mut remote] {
            check_tools(transport, base, on);
        }
        for user in [human, agent] {
            assert_eq!(
                ok(s, user, HttpCall::get(&path)),
                json!({"agent_everyday_actions":on})
            );
            assert_eq!(
                send(
                    s,
                    user,
                    &HttpCall::write("PUT", &path, json!({"agent_everyday_actions":!on}), "key")
                )
                .0,
                403
            );
        }
        assert_eq!(
            ok(s, agent, HttpCall::get("/v1/me"))["agent_everyday_actions"]
                .as_bool()
                .unwrap_or(false),
            on
        );
        for c in [
            comment.clone(),
            test(),
            reassign.clone(),
            create("projects"),
            create("teams"),
            change(&id, "PATCH", 1),
            change(&id, "DELETE", 1),
        ] {
            assert_eq!(send(s, limited, &c).0, 403);
            if !on {
                denied(agent, &c);
            }
        }
        let oauth = runtime.block_on(session(s, comment.clone(), true, Some("executions:read")));
        if on {
            let scopes = Some("executions:read");
            let (me_status, me) = rollback(HttpCall::get("/v1/me"), scopes);
            assert_eq!(me_status, 200);
            assert!(!me["agent_everyday_actions"].as_bool().unwrap_or(false));
            assert_eq!(
                Caller::from_identity(Ok(runbook_mcp::backend::HttpReply {
                    body: me,
                    etag: None
                })),
                Caller::Agent
            );
            assert_eq!(
                rollback(HttpCall::get(&path), scopes).1["agent_everyday_actions"],
                false
            );
            assert_eq!(rollback(comment.clone(), scopes).0, 403);
            assert_eq!(rollback(comment.clone(), None).0, 201);
            assert_eq!(oauth.0, 201, "{:?}", status(&oauth));
            assert_eq!(oauth.1["agent"], true);
            ok(
                s,
                agent,
                change(oauth.1["id"].as_str().unwrap(), "DELETE", 1),
            );
            let settings =
                HttpCall::write("PUT", &path, json!({"agent_everyday_actions":false}), "key");
            assert_eq!(
                runtime
                    .block_on(session(s, settings, true, Some("project:admin")))
                    .0,
                403
            );
        } else {
            assert_eq!(status(&oauth), (403, "auth.forbidden"));
            continue;
        }
        denied(agent, &change(&id, "PATCH", 1));
        denied(agent, &change(&id, "DELETE", 1));
        denied(
            agent,
            &post(format!("/v1/orgs/{org}/users"), json!({"name":"Bad"})),
        );
        assert_eq!(
            status(&send(s, agent, &reassign)),
            (409, "step.assignment_changed")
        );
        for resource in ["projects", "teams"] {
            assert_eq!(ok(s, agent, create(resource))["agent_sponsor"], owner);
        }
        assert_eq!(ok(s, agent, test())["created_by"], format!("agent:{owner}"));
        let row = ok(s, agent, comment.clone());
        assert_eq!(row["author"], owner);
        assert_eq!(row["agent"], true);
        let cid = row["id"].as_str().unwrap();
        role_matrix(s, runtime, base, agent, owner, cid);
        denied(human, &change(cid, "PATCH", 1));
        assert_eq!(ok(s, agent, change(cid, "PATCH", 2))["agent"], true);
        ok(s, agent, change(cid, "DELETE", 3));
        id = ok(s, agent, comment.clone())["id"].as_str().unwrap().into();
    }
    let db = runtime
        .block_on(PostgresStore::connect(&s.database))
        .unwrap();
    assert_eq!(runtime.block_on(db.client().query_one("SELECT count(*) FROM runbook.org_audit WHERE org_id=$1 AND actor_id=$2 AND action='agent_everyday_actions.changed'",&[&org,&owner])).unwrap().get::<_,i64>(0),2);
}

fn role_matrix(
    s: &Stack,
    runtime: &tokio::runtime::Runtime,
    base: &Value,
    agent: &str,
    owner: &str,
    agent_comment: &str,
) {
    use runbook_core::directory::{
        DirectoryCommit, DirectoryMutation as Mutation, DirectoryStore, OrgRole,
    };
    use runbook_model::ProjectRole;
    let field = |k: &str| base[k].as_str().unwrap();
    let org = field("org");
    let other = field("user_id");
    let project = field("project");
    let exe = field("execution_id");
    let id = other.parse::<runbook_model::UserId>().unwrap();
    let p = project.parse::<runbook_model::ProjectId>().unwrap();
    let oid = org.parse::<runbook_model::OrganizationId>().unwrap();
    let dir = runbook_store_postgres::PostgresDirectory::new(s.database.clone());
    let commit = |mutations| {
        runtime.block_on(async {
            dir.commit(DirectoryCommit {
                org_id: oid.clone(),
                expected_revision: dir.snapshot(&oid).await.unwrap().revision,
                mutations,
            })
            .await
            .unwrap();
        })
    };
    let grant = |role| {
        commit(vec![Mutation::GrantProjectRole {
            user_id: id.clone(),
            project_id: p.clone(),
            role,
        }])
    };
    let db = PostgresCredentials::new(s.database.clone());
    let fixture = |n, kind, principal, projects| {
        runtime.block_on(async {
            let mut r = db.find_by_hash(&secret_hash(agent)).await.unwrap().unwrap();
            r.kind = kind;
            r.principal = principal;
            r.projects = projects;
            r.id = format!("tok_{SUFFIX}{n}").parse().unwrap();
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).unwrap();
            let secret = encode_secret(kind, bytes);
            r.hash = secret_hash(&secret);
            db.insert(r).await.unwrap();
            secret
        })
    };
    let user = |user_id| CredentialPrincipal::User {
        user_id,
        actor: ActorKind::Agent,
    };
    let editor = fixture(4, TokenKind::Personal, user(id.clone()), None);
    let restricted = fixture(
        5,
        TokenKind::Personal,
        user(owner.parse().unwrap()),
        Some([p.clone()].into()),
    );
    let service = fixture(
        6,
        TokenKind::Service,
        CredentialPrincipal::Service {
            project_id: p.clone(),
            role: ProjectRole::Admin,
        },
        None,
    );
    let git = fixture(
        7,
        TokenKind::GitSync,
        CredentialPrincipal::GitSync {
            coverage: GitSyncCoverage::All,
        },
        None,
    );
    let pair = ok(
        s,
        &s.owner,
        post(
            format!("/v1/executions/{exe}/tokens"),
            json!({"session_id":"execution"}),
        ),
    );
    let execution = pair["access_token"].as_str().unwrap();
    let comments = format!("/v1/executions/{exe}/comments");
    let add = post(&comments, json!({"body":"Second sponsor"}));
    let mut edit = HttpCall::write(
        "PATCH",
        format!("{comments}/{agent_comment}"),
        json!({"body":"changed"}),
        "test",
    );
    edit.if_match = Some("\"1\"".into());
    let mut delete = edit.clone();
    delete.method = "DELETE";
    delete.body = None;
    let mut draft = post(
        format!("/v1/runbooks/{}/test-runs", field("runbook")),
        json!({"inputs":{"service":"api"}}),
    );
    draft.if_match = Some(format!("\"draft-{}-1\"", field("runbook")));
    let resources = ["teams", "projects"].map(|kind| {
        post(
            format!("/v1/orgs/{org}/{kind}"),
            json!({"slug":"another-agent","title":"Another agent"}),
        )
    });
    let member = post(
        format!("/v1/orgs/{org}/teams/{}/members", field("team")),
        json!({"user_id":other}),
    );
    let reassign = post(
        format!("/v1/step-runs/{}/reassign", field("step_run_id")),
        json!({"to":format!("user:{owner}"),"revision":1}),
    );
    for token in [service.as_str(), git.as_str(), execution] {
        for c in [
            &add,
            &edit,
            &delete,
            &draft,
            &reassign,
            &member,
            &resources[0],
            &resources[1],
        ] {
            assert!(matches!(send(s, token, c).0, 401 | 403 | 404), "{}", c.path);
        }
    }
    for c in &resources {
        assert_eq!(send(s, &restricted, c).0, 403);
    }
    ok(s, &restricted, add.clone());
    // Even using a different credential, the same sponsor’s agents own this row.
    assert_eq!(ok(s, &restricted, edit.clone())["agent"], true);
    grant(ProjectRole::Viewer);
    ok(s, &editor, add.clone());
    for c in [
        &edit,
        &delete,
        &draft,
        &reassign,
        &resources[0],
        &resources[1],
    ] {
        assert_eq!(send(s, &editor, c).0, 403, "{}", c.path);
    }
    grant(ProjectRole::Editor);
    ok(s, &editor, draft.clone());
    for c in &resources {
        assert_eq!(send(s, &editor, c).0, 403);
    }
    let team = field("team").parse::<runbook_model::TeamId>().unwrap();
    commit(vec![
        Mutation::AddTeamMember {
            team_id: team.clone(),
            user_id: owner.parse().unwrap(),
        },
        Mutation::AddTeamMember {
            team_id: team.clone(),
            user_id: id.clone(),
        },
    ]);
    check_routing(s, agent, &editor, other, owner);
    commit(vec![
        Mutation::RemoveTeamMember {
            team_id: team.clone(),
            user_id: owner.parse().unwrap(),
        },
        Mutation::RemoveTeamMember {
            team_id: team,
            user_id: id.clone(),
        },
        Mutation::SetOrgRole {
            user_id: id.clone(),
            role: OrgRole::Admin,
        },
    ]);
    for c in [&edit, &delete, &member] {
        assert_eq!(send(s, &editor, c).0, 403);
    }
    for c in resources {
        let body = ok(s, &editor, c.clone());
        assert_eq!(body["agent_sponsor"], other);
        let list = ok(s, &s.owner, HttpCall::get(&c.path));
        assert!(
            list["items"]
                .as_array()
                .unwrap()
                .iter()
                .any(|r| r["id"] == body["id"] && r["agent_sponsor"] == other)
        );
    }
    commit(vec![Mutation::SetUserActive {
        user_id: id.clone(),
        active: false,
    }]);
    for c in [&add, &draft, &reassign] {
        assert_eq!(send(s, &editor, c).0, 401);
    }
    commit(vec![
        Mutation::SetUserActive {
            user_id: id.clone(),
            active: true,
        },
        Mutation::SetOrgRole {
            user_id: id.clone(),
            role: OrgRole::Member,
        },
        Mutation::RevokeProjectRole {
            project_id: p.clone(),
            user_id: id.clone(),
        },
    ]);
}

fn check_routing(s: &Stack, agent: &str, editor: &str, other: &str, owner: &str) {
    for independent in [false, true] {
        let slug = if independent {
            "independent"
        } else {
            "routing"
        };
        let rule = if independent {
            ", exclude_completers_of: [work]"
        } else {
            ""
        };
        let spec = format!(
            r#"apiVersion: therunbook.app/v1
kind: Runbook
metadata: {{id: {slug}, title: Routing}}
spec:
  steps:
    - {{id: work, title: Work, actor: human, assignee: "user:{owner}"}}
    - id: gate
      approval: {{prompt: "Proceed?", options: [go, stop], approvers: {{teams: [parity]}}{rule}}}
"#
        );
        publish_named(s, &spec, slug);
        let start = ok(
            s,
            &s.owner,
            post("/v1/projects/default/executions", json!({"runbook":slug})),
        );
        let exe = start["id"].as_str().unwrap();
        let section = |idx: usize| {
            let deadline = Instant::now() + Duration::from_secs(10);
            loop {
                let doc = ok(
                    s,
                    &s.owner,
                    HttpCall::get(format!("/v1/executions/{exe}/document")),
                );
                if doc["sections"][idx]["routing"]["revision"].is_number() {
                    break doc["sections"][idx].clone();
                }
                assert!(Instant::now() < deadline, "{doc}");
                std::thread::sleep(Duration::from_millis(30));
            }
        };
        let route = |step: &Value, to: &str| {
            post(
                format!(
                    "/v1/step-runs/{}/reassign",
                    step["step_run_id"].as_str().unwrap()
                ),
                json!({"to":format!("user:{to}"),"revision":step["routing"]["revision"]}),
            )
        };
        let work = section(0);
        let change = ok(s, editor, route(&work, other));
        assert_eq!(change["agent"], true);
        assert_eq!(change["by"], other);
        assert_eq!(section(0)["routing"]["history"][0], change);
        ok(s, agent, route(&section(0), owner));
        let sr = work["step_run_id"].as_str().unwrap();
        let claim = ok(
            s,
            &s.owner,
            post(
                format!("/v1/step-runs/{sr}/claim"),
                json!({"session_id":"human"}),
            ),
        );
        ok(
            s,
            &s.owner,
            post(
                format!("/v1/step-runs/{sr}/report"),
                json!({"step_run_id":sr,"claim":claim,"status":"succeeded"}),
            ),
        );
        let gate = section(1);
        for token in [agent, editor] {
            assert_eq!(
                status(&send(s, token, &route(&gate, owner))),
                (403, "auth.forbidden")
            );
        }
        if independent {
            assert!(
                !gate["routing"]["choices"]
                    .as_array()
                    .unwrap()
                    .iter()
                    .any(|c| c["id"] == format!("user:{owner}"))
            );
        }
    }
}

fn check_tools(transport: &mut dyn Transport, base: &Value, on: bool) {
    let result = transport
        .send(&request(100, "tools/list", json!({})))
        .unwrap();
    let defs = result["result"]["tools"].as_array().unwrap();
    eprintln!(
        "Agent everyday={on}: {} tools {} bytes",
        defs.len(),
        serde_json::to_vec(&result["result"]).unwrap().len()
    );
    let has = |name: &str| defs.iter().any(|d| d["name"] == name);
    assert!(has("get_agent_actions"));
    for name in [
        "create_project",
        "create_team",
        "change_run_comment",
        "reassign_step",
        "test_runbook_draft",
        "check_runbook_draft_test",
    ] {
        assert_eq!(has(name), on, "{name}");
    }
    for name in [
        "create_user",
        "add_team_member",
        "add_project_member",
        "create_invitation",
        "get_org_security",
        "set_agent_actions",
    ] {
        assert!(!has(name));
    }
    let result = transport
        .send(&tool(
            101,
            "get_agent_actions",
            json!({"org_id":base["org"]}),
        ))
        .unwrap();
    assert_eq!(result["result"]["isError"], false, "{result}");
    assert!(
        result["result"]
            .to_string()
            .contains("agent_everyday_actions")
    );
    let added = transport
        .send(&tool(
            102,
            "change_run_comment",
            json!({"execution_id":base["execution_id"],"action":"add","body":"Transport"}),
        ))
        .unwrap();
    assert_eq!(added["result"]["isError"], !on, "{added}");
    if !on {
        let msg = added["result"].to_string();
        assert!(
            msg.contains("agent_everyday_actions") && msg.contains("organization owner"),
            "{msg}"
        );
    }
}
