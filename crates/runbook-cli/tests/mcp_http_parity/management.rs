//! Exercise the API directly so MCP's local refusal cannot make the test pass.
use super::*;
#[path = "everyday.rs"]
mod everyday;
use runbook_core::{
    catalog::TenantScope,
    credentials::*,
    slack_apps::{SlackAppRecord, SlackAppStore},
    webhooks::SealedSecret,
};
use runbook_mcp::{
    access::{self, Access},
    backend::{Caller, HttpCall},
    control::{EXTRA, ROUTES},
};
use runbook_store_postgres::{PostgresCredentials, PostgresExecutionStore};

const SUFFIX: &str = "01JABCDEFGHJKMNPQRSTVWXYZ";
const APP: &str = "sla_01JABCDEFGHJKMNPQRSTVWXYZ0";
async fn seed(s: &Stack) -> Vec<String> {
    let db = PostgresCredentials::new(s.database.clone());
    let owner = db
        .find_by_hash(&secret_hash(&s.owner))
        .await
        .unwrap()
        .unwrap();
    let store = PostgresExecutionStore::new(
        s.database.clone(),
        TenantScope {
            org_id: owner.org_id.clone(),
            project_id: runbook_api::backends::zero_project(),
        },
    );
    let app:SlackAppRecord=serde_json::from_value(json!({"id":APP,"org_id":owner.org_id,"name":"Parity","slug":"parity","api_app_id":"A0123456789","team_id":"T0123456789","bot_user_id":"U0123456789","redact_contacts":true,"disabled":true,"follow_ups":false})).unwrap();
    let CredentialPrincipal::User { user_id, .. } = &owner.principal else {
        panic!()
    };
    // Deliberately unusable ciphertext. No external Slack request can be made.
    store
        .save(
            runbook_core::slack_apps::SlackAppActor {
                user: user_id,
                session: false,
            },
            &app,
            true,
            Some(SealedSecret("invalid".into())),
            Some(SealedSecret("invalid".into())),
        )
        .await
        .unwrap();
    let mut tokens = vec![];
    for i in 0..4 {
        let mut r = owner.clone();
        let CredentialPrincipal::User { actor, .. } = &mut r.principal else {
            panic!()
        };
        if i == 1 || i == 2 {
            *actor = ActorKind::Agent;
        }
        r.scopes.extend(Scope::RUNNER);
        if i == 3 {
            r.scopes.retain(|scope| *scope == Scope::RunbooksRead);
        }
        if i == 2 {
            r.scopes.clear();
        }
        let secret = encode_secret(TokenKind::Personal, {
            let mut bytes = [0; 32];
            getrandom::fill(&mut bytes).unwrap();
            bytes
        });
        r.hash = secret_hash(&secret);
        r.id = format!("tok_{SUFFIX}{i}").parse().unwrap();
        db.insert(r).await.unwrap();
        tokens.push(secret);
    }
    tokens
}

fn send(s: &Stack, token: &str, c: &HttpCall) -> (u16, Value) {
    let mut req = ureq::request(c.method, &format!("{}{}", s.host, c.path))
        .set("Authorization", &format!("Bearer {token}"));
    for (k, v) in &c.query {
        req = req.query(k, v);
    }
    if let Some(tag) = &c.if_match {
        req = req.set("If-Match", tag);
    }
    if c.method != "GET" {
        req = req.set(
            "Idempotency-Key",
            &format!("parity-{}", getrandom::u64().unwrap()),
        );
    }
    if c.path.contains("/proxy/") {
        req = req.set("X-Runbook-CSRF", "1");
    }
    let result = if let Some(body) = &c.body {
        req.send_json(body)
    } else {
        req.call()
    };
    let response = match result {
        Ok(r) | Err(ureq::Error::Status(_, r)) => r,
        Err(_) => panic!("transport failure"),
    };
    (
        response.status(),
        response.into_json().unwrap_or(Value::Null),
    )
}
fn status((n, v): &(u16, Value)) -> (u16, &str) {
    (*n, v["code"].as_str().unwrap_or(""))
}
fn ok(s: &Stack, t: &str, c: HttpCall) -> Value {
    let r = send(s, t, &c);
    assert!((200..300).contains(&r.0), "{} {:?}", c.path, status(&r));
    r.1
}
fn post(path: impl Into<String>, body: Value) -> HttpCall {
    HttpCall::post(path, body, "fixture")
}
fn catalog(s: &Stack, token: &str, kind: Caller) {
    let mut t = StdioServer::start(&s.host, token);
    let result = t.send(&request(1, "tools/list", json!({}))).unwrap();
    let list = &result["result"]["tools"];
    assert!(
        list == &json!(access::catalog(kind)),
        "{kind:?} catalog mismatch"
    );
    eprintln!(
        "{kind:?}: {} tools {} bytes",
        list.as_array().unwrap().len(),
        serde_json::to_vec(&result["result"]).unwrap().len()
    );
}

#[test]
#[ignore = "requires DATABASE_URL; owned databases only"]
fn management_caller_matrix() {
    // Format gates are process global. Isolate them from other tests.
    if !runbook_server::v06_formats_enabled()
        || std::env::var("RUNBOOK_ENABLE_V07_FORMATS").as_deref() != Ok("1")
    {
        let result = Command::new(std::env::current_exe().unwrap())
            .args([
                "--ignored",
                "--exact",
                "management::management_caller_matrix",
                "--nocapture",
            ])
            .env("RUNBOOK_ENABLE_V06_FORMATS", "1")
            .env("RUNBOOK_ENABLE_V07_FORMATS", "1")
            .status()
            .unwrap();
        assert!(result.success());
        return;
    }
    with_stack(|s| {
        let runtime = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap();
        let tokens = runtime.block_on(seed(s));
        let [human, agent, limited, catalog_only] = tokens.as_slice() else {
            panic!()
        };
        check_function_run_denials(s, catalog_only);
        let me = ok(s, human, HttpCall::get("/v1/me"));
        let other = ok(s, agent, HttpCall::get("/v1/me"));
        assert_eq!(me["user"], other["user"]);
        assert_eq!(me["org"]["role"], "owner");
        assert_eq!(me["credential"]["actor_kind"], "human");
        assert_eq!(other["credential"]["actor_kind"], "agent");
        assert_eq!(me["credential"]["scopes"], other["credential"]["scopes"]);
        catalog(s, human, Caller::Human);
        catalog(s, agent, Caller::Agent);
        let org = me["org"]["id"].as_str().unwrap();
        let mut summary = ok(
            s,
            catalog_only,
            HttpCall::get(format!("/v1/orgs/{org}/slack-apps")),
        );
        let id = summary["items"][0]
            .as_object_mut()
            .and_then(|app| app.remove("id"));
        assert!(
            id.as_ref()
                .and_then(Value::as_str)
                .is_some_and(|id| !id.is_empty()),
            "a summary names the app's ID: {id:?}"
        );
        assert_eq!(
            summary,
            json!({"items":[{"name":"Parity","slug":"parity","projects":null,"enabled":false}]})
        );
        let project =
            ok(s, human, HttpCall::get(format!("/v1/orgs/{org}/projects")))["items"][0]["id"]
                .as_str()
                .unwrap()
                .to_owned();
        publish(
            s,
            &SPEC.replace(
                "  steps:",
                r#"  triggers:
    schedule:
      - {id: daily, cron: "0 2 * * *", inputs: {service: api}}
  steps:"#,
            ),
        );
        let rb =
            ok(s, human, HttpCall::get("/v1/projects/default/runbooks"))["items"][0]["runbook_id"]
                .as_str()
                .unwrap()
                .to_owned();
        runtime.block_on(proposals(s, org, &project, &rb));
        let version = ok(
            s,
            human,
            HttpCall::get(format!("/v1/runbooks/{rb}/versions/latest")),
        )["runbook_version_id"]
            .clone();
        let db = runtime
            .block_on(PostgresStore::connect(&s.database))
            .unwrap();
        // Only the first status and version match. Losing a repeated
        // filter in either transport would make the page disappear.
        runtime
            .block_on(db.client().execute(
                "INSERT INTO runbook.run_metric(role,org_id,project_id,runbook_id,execution_id,
              step_run_id,step_id,output,series,kind,version,status,at_ms,value)
             SELECT 'value',$1,$2,$3,'run'||i,'sr_'||i,'check','latency','latency','integer',
              CASE WHEN i=102 THEN 3 ELSE 1 END,
              CASE WHEN i=103 THEN 'cancelled' ELSE 'succeeded' END,
              (extract(epoch FROM timestamptz '2026-12-01 12:00:00Z')*1000)::bigint+i,to_jsonb(i)
             FROM generate_series(1,103) AS i",
                &[&org, &project, &rb],
            ))
            .unwrap();
        let mut stdio = StdioServer::start(&s.host, agent);
        let mut http = Http {
            url: format!("{}/mcp", s.host),
            token: agent.clone(),
            version: None,
        };
        check_metrics(&mut stdio);
        check_metrics(&mut http);
        let archive = format!("exe_{SUFFIX}9");
        let summary = json!({"execution_id":archive,"runbook_id":rb,"day":1,"folder":format!("{archive}/"),"revision":1,
    "summary":{"version_id":version,"status":"succeeded","title":"Expired","created_by":"fixture","created_at_ms":1,"completed_at_ms":2}});
        runtime.block_on(db.client().execute("INSERT INTO runbook.archive_run(execution_id,org_id,project_id,runbook_id,day,completed_at_ms,body) VALUES($1,$2,$3,$4,1,2,$5)",&[&archive,&org,&project,&rb,&summary.to_string()])).unwrap();
        let mut t = StdioServer::start(&s.host, agent);
        let start = control(
            &t.send(&tool(
                1,
                "start_execution",
                json!({"project":"default","runbook":"parity","inputs":{"service":"api"}}),
            ))
            .unwrap(),
        );
        let exe = start["execution_id"].as_str().unwrap();
        let deadline = Instant::now() + Duration::from_secs(15);
        let sr = loop {
            let brief = control(
                &t.send(&tool(2, "get_next_steps", json!({"execution_id":exe})))
                    .unwrap(),
            );
            if let Some(id) = brief["ready_work"][0]["step_run_id"].as_str() {
                break id.to_owned();
            }
            assert!(Instant::now() < deadline, "{brief}");
            std::thread::sleep(Duration::from_millis(50));
        };
        let team = ok(
            s,
            human,
            post(
                format!("/v1/orgs/{org}/teams"),
                json!({"slug":"parity","title":"Parity"}),
            ),
        );
        let user = ok(
            s,
            human,
            post(format!("/v1/orgs/{org}/users"), json!({"name":"Fixture"})),
        );
        let memory = ok(
            s,
            human,
            post(
                "/v1/projects/default/memory",
                json!({"title":"Test","body_markdown":"Fixture","tags":[]}),
            ),
        );
        let comment = ok(
            s,
            human,
            post(
                format!("/v1/executions/{exe}/comments"),
                json!({"body":"Fixture"}),
            ),
        );
        let invite = ok(
            s,
            human,
            post(
                format!("/v1/orgs/{org}/invitations"),
                json!({"email":"fixture@example.com"}),
            ),
        );
        let base = json!({"org":org,"project":project,"runbook":rb,"execution_id":exe,"step_run_id":sr,"version":version,"team":team["id"],"user_id":user["id"],"memory_id":memory["id"],"comment_id":comment["id"],"invitation_id":invite["id"],"app_id":APP});
        for (key, v) in base.as_object().unwrap() {
            assert!(v.is_string(), "{key}");
        }
        everyday::check(
            s,
            &runtime,
            &tokens,
            &base,
            me["user"]["id"].as_str().unwrap(),
        );
        // Exercise older tools and the two different permission checks
        // behind a single project-update schema.
        for resource in ["teams", "projects"] {
            let create = post(
                format!("/v1/orgs/{org}/{resource}"),
                json!({"slug":"another","title":"Another"}),
            );
            assert_eq!(status(&send(s, agent, &create)), (403, "auth.forbidden"));
            ok(s, human, create);
        }
        for path in [
            format!("/v1/orgs/{org}/invitations"),
            format!("/v1/orgs/{org}/security"),
            "/v1/me/tasks".into(),
        ] {
            let read = HttpCall::get(path);
            assert_eq!(send(s, agent, &read).0, 403, "{}", read.path);
            ok(s, human, read);
        }
        let patch =
            |body| HttpCall::write("PATCH", format!("/v1/projects/{project}"), body, "fixture");
        ok(
            s,
            agent,
            patch(json!({"title":"Renamed","default_agent":null})),
        );
        let restore = patch(json!({"archived":false}));
        assert_eq!(status(&send(s, agent, &restore)), (403, "auth.forbidden"));
        ok(s, human, restore);
        // Exercise the runner first so unrelated HTTP calls cannot exhaust its idle deadline.
        let (url, _runner) = support::serve(vec![support::reply(200, json!({"fixture":true})); 12]);
        let install = runner(s, human, org, &url);
        let mut routes = ROUTES.iter().chain(EXTRA).collect::<Vec<_>>();
        routes.sort_by_key(|r| {
            (
                !r.path.starts_with("/v1/runners/"),
                r.command == "org slack-app delete",
            )
        });
        for r in routes {
            let mut args = base.clone();
            let extra = match r.command {
                "metrics summary" | "metrics values" => {
                    let mut query = metrics_args();
                    if r.command == "metrics values" {
                        query["key"] = json!("latency");
                        query["date"] = json!("2026-12-01");
                    }
                    query
                }
                "run archive" => json!({"execution_id":archive}),
                "org assistant update" => json!({"file":{},"etag":"\"assistant-0\""}),
                "org assistant usage" => json!({"from":"2026-12-01","to":"2026-12-08"}),
                "org assistant get" | "org assistant delete" => json!({"id":"missing"}),
                "spec check" => json!({"file":SPEC}),
                "run continue" => json!({"source_sequence":1}),
                "run comment add" | "run comment edit" | "run comment delete" => {
                    json!({"body":"Updated","revision":1})
                }
                "step reassign" => {
                    json!({"to":format!("user:{}",me["user"]["id"].as_str().unwrap()),"revision":1})
                }
                "run record-result" => json!({"reason":"Timeout","outputs":{}}),
                "run test" => json!({"revision":1,"inputs":{"service":"api"}}),
                cmd if cmd.starts_with("org analytics") => {
                    json!({"from":"2026-12-01","to":"2026-12-08","bucket":"day","by":"project"})
                }
                "org slack-app preview" => json!({"name":"Parity","follow_ups":false}),
                "org slack-app create" | "org slack-app update" => {
                    json!({"file":{"name":"Parity","slug":"parity","api_app_id":"A0123456789"}})
                }
                "schedule pause" | "schedule resume" => json!({"trigger":"daily"}),
                "function receipts get" => json!({"invocation":format!("inv_{SUFFIX}1")}),
                "sync review" | "sync review-item" => {
                    json!({"batch":format!("gsb_{SUFFIX}1"),"slug":"parity"})
                }
                "sync propose" => {
                    json!({"file":{"source":{"kind":"draft"},"summary":"Fixture"},"etag":format!("\"draft-{rb}-1\"")})
                }
                "sync proposal" | "sync cancel-proposal" => {
                    json!({"proposal":format!("gsp_{SUFFIX}1"),"etag":"\"1\""})
                }
                "project proposal" => json!({"proposal":format!("pp_{SUFFIX}1")}),
                "project clear-vars" | "project var replace" => {
                    json!({"revision":99,"declarations":[],"values":{}})
                }
                "runbook archive" => json!({"archived":false}),
                "runbook diff" => json!({"a":version,"b":version}),
                "token revoke" => json!({"id":format!("tok_{SUFFIX}3")}),
                "run revoke-token" => json!({"family":"placeholder"}),
                "invitation create" => json!({"email":"second@example.com"}),
                "user create" => json!({"name":"Another"}),
                "user deactivate" => json!({"active":true}),
                "project member add" => json!({"role":"viewer"}),
                "function usage" => json!({"name":"fixture"}),
                "function runs" | "function run" => {
                    json!({"name":"fixture","run":"inv_hidden-1","version":"1"})
                }
                "sync push" => json!({"change":{"dry_run":true,"files":[]}}),
                "skill push" => {
                    json!({"reference":"./skills/fixture","files":[{"path":"SKILL.md","content":"LS0tCm5hbWU6IGZpeHR1cmUKZGVzY3JpcHRpb246IEEgdGVzdCBmaXh0dXJlCi0tLQojIFRlc3QK"}]})
                }
                _ => json!({}),
            };
            args.as_object_mut()
                .unwrap()
                .extend(extra.as_object().unwrap().clone());
            if r.command.starts_with("run comment") {
                args.as_object_mut().unwrap().remove("step_run_id");
            }
            if r.command == "run comment delete" {
                args["revision"] = json!(2);
            }
            if r.command == "org analytics runs" {
                args.as_object_mut().unwrap().remove("bucket");
                args.as_object_mut().unwrap().remove("by");
            }
            if r.path.starts_with("/v1/runners/") {
                args["install_id"] = json!(install);
                args["credential_id"] = json!("fixture");
                args["proposal"] = json!("cfg_fixture");
                args["etag"] = json!("\"1\"");
                args["review_digest"] = json!("fixture");
            }
            if r.command.starts_with("org analytics") {
                args.as_object_mut().unwrap().remove("project");
                args.as_object_mut().unwrap().remove("runbook");
            }
            let mut c = match r.command {
                "org audit" => HttpCall::get(format!("/v1/orgs/{org}/audit")),
                "org git-publish-policy" => {
                    HttpCall::get(format!("/v1/orgs/{org}/git-publish-policy"))
                }
                "user role" => HttpCall::write(
                    "PUT",
                    format!("/v1/orgs/{org}/users/{}/role", user["id"].as_str().unwrap()),
                    json!({}),
                    "fixture",
                ),
                "user offboarding" => HttpCall::get(format!(
                    "/v1/orgs/{org}/users/{}/offboarding",
                    user["id"].as_str().unwrap()
                )),
                "project function-capacity" => {
                    HttpCall::get(format!("/v1/orgs/{org}/projects/default/function-capacity"))
                }
                "function test" => post("/v1/projects/default/function-tests", json!({})),
                "function receipts resolve" => post(
                    format!("/v1/projects/default/function-receipts/rcp_{SUFFIX}1/resolve"),
                    json!({}),
                ),
                _ => r.request(&args, None).unwrap(),
            };
            if r.command == "sync push" {
                c.body = Some(args["change"].clone());
            }
            let mut results = vec![];
            for token in [limited, agent, human] {
                if r.command == "run revoke-token" && token != limited {
                    let pair = ok(
                        s,
                        token,
                        post(
                            format!("/v1/executions/{exe}/tokens"),
                            json!({"session_id":format!("test-{}",results.len())}),
                        ),
                    );
                    args["family"] = pair["family_id"].clone();
                    c = r.request(&args, None).unwrap();
                }
                if r.command == "project proposal" && token == human {
                    args["proposal"] = json!(format!("pp_{SUFFIX}0"));
                    c = r.request(&args, None).unwrap();
                }
                // These handlers call touch_last_used after scope and actor checks
                // but before loading an optional record. Check that side effect
                // against a no-scope control instead of interpreting a 404 as success.
                let probe = matches!(
                    r.command,
                    "function receipts get"
                        | "sync review"
                        | "sync review-item"
                        | "sync proposal"
                        | "function usage"
                        | "function runs"
                        | "function run"
                );
                let id = format!("tok_{SUFFIX}{}", 2 - results.len());
                if probe {
                    runtime
                        .block_on(db.client().execute(
                            "UPDATE runbook.credential SET last_used_at=NULL WHERE id=$1",
                            &[&id],
                        ))
                        .unwrap();
                }
                results.push(send(s, token, &c));
                if probe {
                    let used = runtime
                        .block_on(db.client().query_one(
                            "SELECT last_used_at IS NOT NULL FROM runbook.credential WHERE id=$1",
                            &[&id],
                        ))
                        .unwrap()
                        .get::<_, bool>(0);
                    assert_eq!(used, token != limited, "{} credential usage", r.command);
                }
            }
            let policy = match r.command {
                "org slack-app create" => Access::Organization,
                "spec check" | "runbook detach" => Access::Any,
                _ => access::access(r.tool).unwrap(),
            };
            let [low, agent, person] = results.as_slice() else {
                unreachable!()
            };
            let allowed = match r.command {
                "org assistant settings" | "org assistant list" => (200, ""),
                "org assistant update" => (403, "auth.mfa_token_replacement_required"),
                cmd if cmd.starts_with("org assistant ") => (404, "resource.not_found"),
                "run archive" => (410, "execution.history_expired"),
                "run continuation" => (422, "continuation.no_failed_step"),
                "run continue" => (409, "continuation.source_changed"),
                "step reassign" => (409, "step.assignment_changed"),
                "run record-result" => (409, "amendment.step_not_finished"),
                "org slack-app create"
                | "org slack-app update"
                | "org slack-app delete"
                | "org slack-app test" => (403, "auth.browser_session_required"),
                "sync propose" => (409, "git_sync.target_conflict"),
                "sync cancel-proposal" => (412, "git_sync.etag_changed"),
                "project test-slack" => (409, "slack.target_required"),
                "project clear-vars" | "project var replace" => (412, "vars.revision_mismatch"),
                "runbook detach" => (409, "runbook.not_git_managed"),
                "runner proposal reject" => (409, "runner.config_review_upgrade_required"),
                "function receipts get"
                | "sync review"
                | "sync review-item"
                | "sync proposal"
                | "function usage"
                | "function runs"
                | "function run" => (404, "resource.not_found"),
                "org git-publish-policy" => (403, "git_sync.browser_required"),
                "function test" | "function receipts resolve" => {
                    (403, "auth.browser_session_required")
                }
                _ if r.method.is_empty() => (403, "auth.forbidden"),
                "run comment add" | "run test" | "invitation create" | "user create"
                | "skill push" => (201, ""),
                "run comment delete"
                | "token revoke"
                | "invitation revoke"
                | "team member remove"
                | "project member remove" => (204, ""),
                _ => (200, ""),
            };
            let expected = match policy {
                Access::Any | Access::Browser => allowed,
                Access::RunnerAdmin => (403, "auth.browser_session_required"),
                _ if r.command == "memory history" => (404, "resource.not_found"),
                _ => (403, "auth.forbidden"),
            };
            assert_eq!(
                policy == Access::Browser,
                r.method.is_empty(),
                "{}",
                r.command
            );
            assert_eq!(status(person), allowed, "{} human", r.command);
            assert_eq!(status(agent), expected, "{} agent", r.command);
            assert_eq!(
                low.0,
                match r.command {
                    "whoami" => 200,
                    "project proposal" => 404,
                    _ => 403,
                },
                "{} control",
                r.command
            );
        }
    });
}

// Detail reads hide other submitters' proposals. Give each PAT its own row.
async fn proposals(s: &Stack, org: &str, project: &str, rb: &str) {
    use runbook_core::{
        publish_proposals::{AgentPublish, PublishIntent, SubmitterCredential},
        publish_reach::{CLASSIFIER_VERSION, Classification},
    };
    let db = PostgresStore::connect(&s.database).await.unwrap();
    let credentials = PostgresCredentials::new(s.database.clone());
    for i in 0..=1 {
        let id = format!("tok_{SUFFIX}{i}").parse().unwrap();
        let proposer = credentials
            .find_by_id(&id)
            .await
            .unwrap()
            .unwrap()
            .principal;
        let intent = PublishIntent {
            runbook_id: rb.parse().unwrap(),
            runbook_slug: "parity".into(),
            draft_revision: 1,
            base_version_id: None,
            publish_policy_revision: 0,
            function_policy_revision: 0,
            classifier_version: CLASSIFIER_VERSION,
            mode: AgentPublish::Propose,
            classification: Classification::Widening,
            review_digest: "fixture".into(),
            snapshot_digest: [0; 32],
            proposer,
            credential: SubmitterCredential::Token { id },
            oauth_proof: None,
        };
        db.client().execute("INSERT INTO runbook.publish_proposal(org_id,project_id,proposal_id,runbook_id,draft_revision,
         credential_key,review_digest,status,created_at_ms,expires_at_ms,intent,review,review_url)
         VALUES($1,$2,$3,$4,1,$5,'fixture','withdrawn',1,2,$6::text::jsonb,'{}','/review')",
         &[&org,&project,&format!("pp_{SUFFIX}{i}"),&rb,&intent.credential.key(),&serde_json::to_string(&intent).unwrap()]).await.unwrap();
    }
}
fn runner(s: &Stack, token: &str, org: &str, url: &str) -> String {
    let boot = ok(
        s,
        token,
        post(
            format!("/v1/orgs/{org}/runner/bootstrap-tokens"),
            json!({"url":url}),
        ),
    );
    let reg = ok(
        s,
        boot["token"].as_str().unwrap(),
        post(
            "/v1/runner-installs/register",
            json!({"url":url,"version":"0.1.0","contract_version":1}),
        ),
    );
    let install = reg["install_id"].as_str().unwrap();
    ok(
        s,
        reg["directory_token"].as_str().unwrap(),
        post(
            format!("/v1/runner-installs/{install}/heartbeat"),
            json!({"groups":[],"runners":[],"config_review_v1":true}),
        ),
    );
    install.to_owned()
}

// A credential that can browse the function library but cannot read
// executions must be refused before the server even resolves the name.
fn check_function_run_denials(s: &Stack, token: &str) {
    let home = tempfile::tempdir().unwrap();
    let mut stdio = StdioServer::start(&s.host, token);
    let mut http = Http {
        url: format!("{}/mcp", s.host),
        token: token.into(),
        version: None,
    };
    for (command, tool_name) in [("runs", "list_function_runs"), ("run", "get_function_run")] {
        let mut args = json!({"project":"default","name":"hidden"});
        let mut cli = Command::new(env!("CARGO_BIN_EXE_runbook"));
        cli.args([
            "--host",
            &s.host,
            "function",
            command,
            "hidden",
            "--project",
            "default",
            "--json",
        ]);
        if command == "run" {
            args["run"] = json!("sr_hidden-1");
            cli.arg("sr_hidden-1");
        }
        let result = cli
            .env_remove("RUNBOOK_HOST")
            .env("RUNBOOK_TOKEN", token)
            .env("HOME", home.path())
            .env("XDG_CONFIG_HOME", home.path())
            .output()
            .unwrap();
        assert!(!result.status.success());
        let output = format!(
            "{}{}",
            String::from_utf8_lossy(&result.stdout),
            String::from_utf8_lossy(&result.stderr)
        );
        assert!(output.contains("auth.scope_missing"), "{output}");
        for transport in [&mut stdio as &mut dyn Transport, &mut http] {
            let result = transport.send(&tool(1, tool_name, args.clone())).unwrap();
            assert_eq!(result["result"]["isError"], true, "{result}");
            assert!(
                result.to_string().contains("auth.scope_missing"),
                "{result}"
            );
        }
    }
}

fn metrics_args() -> Value {
    json!({"from":"2026-12-01","to":"2026-12-08","bucket":"day","tz":"UTC",
           "version":[1,2],"status":["succeeded","failed"]})
}
fn check_metrics(t: &mut dyn Transport) {
    let mut read = |id, args: &Value| {
        let r = t
            .send(&tool(id, "get_runbook_metrics", args.clone()))
            .unwrap();
        assert_eq!(r["result"]["isError"], false, "{r}");
        let text = r["result"]["content"][0]["text"].as_str().unwrap();
        let (_, data) = text.split_once(runbook_mcp::render::DATA_NOTICE).unwrap();
        serde_json::from_str::<Value>(data.trim_start().lines().next().unwrap()).unwrap()
    };
    let mut args = metrics_args();
    args["project"] = json!("default");
    args["runbook"] = json!("parity");
    args["action"] = json!("summary");
    let runs = read(
        4,
        &json!({"project":"default","runbook":"parity","action":"summary","bucket":"run"}),
    );
    assert_eq!(runs["bucket"], "run");
    assert!(runs["end_ms"].is_number());
    let summary = read(1, &args);
    let metric = &summary["metrics"][0];
    assert_eq!(metric["count"], 101);
    args["action"] = json!("values");
    args["key"] = metric["key"].clone();
    args["date"] = metric["points"][0]["date"].clone();
    let first = read(2, &args);
    assert_eq!(first["values"].as_array().unwrap().len(), 100);
    assert_eq!(first["values"][0]["value"], 101);
    args["before"] = first["next"].clone();
    let second = read(3, &args);
    assert_eq!(second["values"].as_array().unwrap().len(), 1);
    assert_eq!(second["values"][0]["value"], 1);
    assert!(second["next"].is_null());
}
