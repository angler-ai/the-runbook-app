//! v0.1.3 CLI parity: the commands added so every user-facing API
//! capability has a CLI command. Each list reads every page.
mod fake_api;
use fake_api::*;
use serde_json::{Value, json};

const INSTALL: &str = "ri_00000000000000000000000001";
const SR: &str = "sr_01JABCDEFGHJKMNPQRSTVWXYZ9";

fn run(
    replies: Vec<Reply>,
    args: &[&str],
    stdin: Option<&str>,
) -> (std::process::Output, Vec<String>) {
    let home = tempfile::tempdir().unwrap();
    let (host, server) = serve(replies);
    let o = cli(&host, home.path(), args, &token(), stdin);
    (o, server.join().unwrap())
}

fn json_out(o: &std::process::Output) -> Value {
    assert_eq!(o.status.code(), Some(0), "{}", err(o));
    serde_json::from_str(&out(o)).unwrap_or_else(|e| panic!("{e}: {}", out(o)))
}

#[test]
fn org_list_reads_every_page() {
    let (o, seen) = run(
        vec![
            Reply::json(
                200,
                json!({"items":[{"id":ORG,"title":"A"}],"next_cursor":"c2"}),
            ),
            Reply::json(
                200,
                json!({"items":[{"id":"org_2","title":"B"}],"next_cursor":null}),
            ),
        ],
        &["org", "list", "--json"],
        None,
    );
    assert_eq!(json_out(&o)["items"].as_array().unwrap().len(), 2);
    assert_eq!(line(&seen[0]), "GET /v1/orgs");
    assert_eq!(line(&seen[1]), "GET /v1/orgs?cursor=c2");
}

#[test]
fn team_member_list_resolves_the_slug_and_reads_every_page() {
    let (o, seen) = run(
        vec![
            orgs(),
            Reply::json(
                200,
                json!({"items":[{"id":TEAM,"slug":"sre"}],"next_cursor":null}),
            ),
            Reply::json(200, json!({"items":[{"user_id":USR}],"next_cursor":"n"})),
            Reply::json(
                200,
                json!({"items":[{"user_id":"usr_2"}],"next_cursor":null}),
            ),
        ],
        &["team", "member", "list", "sre"],
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(
        out(&o).contains(USR) && out(&o).contains("usr_2"),
        "{}",
        out(&o)
    );
    assert_eq!(
        line(&seen[2]),
        format!("GET /v1/orgs/{ORG}/teams/{TEAM}/members")
    );
    assert_eq!(
        line(&seen[3]),
        format!("GET /v1/orgs/{ORG}/teams/{TEAM}/members?cursor=n")
    );
}

#[test]
fn project_update_archives_and_renames() {
    let view = json!({"id":PRJ,"slug":"ops","title":"Ops","archived":true});
    let (o, seen) = run(
        vec![Reply::json(200, view.clone())],
        &[
            "project",
            "update",
            "ops",
            "--title",
            "Ops",
            "--archive",
            "--json",
        ],
        None,
    );
    assert_eq!(json_out(&o), view);
    assert_eq!(line(&seen[0]), "PATCH /v1/projects/ops");
    assert_eq!(body_of(&seen[0]), json!({"title":"Ops","archived":true}));

    let (o, _) = run(vec![], &["project", "update", "ops"], None);
    assert_eq!(o.status.code(), Some(2));
}

#[test]
fn project_var_set_keeps_the_declaration_and_sends_the_revision() {
    let vars = json!({"declarations":{"region":{"type":"string"}},"values":{"region":"eu"}});
    let (o, seen) = run(
        vec![
            Reply::json(200, vars).header("ETag", "\"vars-3\""),
            Reply::json(200, json!({"declaration":{"type":"string"},"value":"us"})),
        ],
        &["project", "var", "set", PRJ, "region", "us", "--json"],
        None,
    );
    assert_eq!(json_out(&o)["value"], "us");
    assert_eq!(line(&seen[0]), format!("GET /v1/projects/{PRJ}/vars"));
    assert_eq!(
        line(&seen[1]),
        format!("PUT /v1/projects/{PRJ}/vars/region")
    );
    assert_eq!(header(&seen[1], "if-match"), Some("\"vars-3\""));
    assert_eq!(
        body_of(&seen[1]),
        json!({"declaration":{"type":"string"},"value":"us"})
    );

    // A new variable gets its value's type.
    let (o, seen) = run(
        vec![
            Reply::json(200, json!({"declarations":{},"values":{}})).header("ETag", "\"vars-0\""),
            Reply::json(200, json!({})),
        ],
        &["project", "var", "set", PRJ, "replicas", "3", "--json"],
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(
        body_of(&seen[1]),
        json!({"declaration":{"type":"integer"},"value":3})
    );
}

#[test]
fn invitation_create_sends_roles_and_project_grants() {
    let (o, seen) = run(
        vec![
            orgs(),
            Reply::json(
                201,
                json!({"id":"inv_1","email":"a@example.com","role":"admin"}),
            ),
        ],
        &[
            "invitation",
            "create",
            "--email",
            "a@example.com",
            "--role",
            "admin",
            "--project",
            "ops=operator",
            "--json",
        ],
        None,
    );
    assert_eq!(json_out(&o)["id"], "inv_1");
    assert_eq!(line(&seen[1]), format!("POST /v1/orgs/{ORG}/invitations"));
    assert_eq!(
        body_of(&seen[1]),
        json!({"email":"a@example.com","role":"admin","projects":[{"project":"ops","role":"operator"}]})
    );
    assert!(header(&seen[1], "idempotency-key").is_some());
}

#[test]
fn step_logs_read_every_page() {
    let (o, seen) = run(
        vec![
            Reply::json(
                200,
                json!({"lines":[{"seq":1,"line":"one"}],"next_cursor":"1","has_more":true}),
            ),
            Reply::json(
                200,
                json!({"lines":[{"seq":2,"line":"two"}],"next_cursor":"2","has_more":false}),
            ),
        ],
        &["step", "logs", SR],
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(out(&o), "one\ntwo\n");
    assert_eq!(
        line(&seen[0]),
        format!("GET /v1/step-runs/{SR}/logs?cursor=0&limit=1000")
    );
    assert_eq!(
        line(&seen[1]),
        format!("GET /v1/step-runs/{SR}/logs?cursor=1&limit=1000")
    );
}

#[test]
fn versions_list_and_get() {
    let (o, seen) = run(
        vec![Reply::json(
            200,
            json!({"items":[{"runbook_id":RB,"runbook_version_id":"rbv_2","runbook_version":2}],"next_cursor":null}),
        )],
        &["versions", "list", RB, "--json"],
        None,
    );
    assert_eq!(json_out(&o)["items"][0]["runbook_version"], 2);
    assert_eq!(
        line(&seen[0]),
        format!("GET /v1/runbooks/{RB}/versions?limit=100")
    );

    let (o, seen) = run(
        vec![Reply::json(
            200,
            json!({"runbook_version":2,"source":"spec: 1\n"}),
        )],
        &["versions", "get", RB, "2"],
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(out(&o), "spec: 1\n");
    assert_eq!(line(&seen[0]), format!("GET /v1/runbooks/{RB}/versions/2"));
}

#[test]
fn webhook_get_and_run_reads() {
    let (o, seen) = run(
        vec![
            Reply::json(200, json!({"capabilities":{}})),
            Reply::json(
                200,
                json!({"id":WHK,"name":"n","url":"https://x","events":["*"],"enabled":true}),
            ),
        ],
        &["webhook", "get", WHK, "--project", "ops", "--json"],
        None,
    );
    assert_eq!(json_out(&o)["id"], WHK);
    assert_eq!(
        line(&seen[1]),
        format!("GET /v1/projects/ops/webhooks/{WHK}")
    );

    let (o, seen) = run(
        vec![Reply::json(
            200,
            json!({"items":[{"id":"evd_1","name":"a.png"}]}),
        )],
        &["run", "evidence", EXE, "--json"],
        None,
    );
    assert_eq!(json_out(&o)["items"][0]["id"], "evd_1");
    assert_eq!(line(&seen[0]), format!("GET /v1/executions/{EXE}/evidence"));

    let (o, seen) = run(
        vec![Reply::empty(200)],
        &[
            "run",
            "revoke-token",
            EXE,
            "fam_01JABCDEFGHJKMNPQRSTVWXYZ1",
            "--json",
        ],
        None,
    );
    assert_eq!(json_out(&o)["revoked"], true);
    assert_eq!(
        line(&seen[0]),
        format!("DELETE /v1/executions/{EXE}/credentials/fam_01JABCDEFGHJKMNPQRSTVWXYZ1")
    );
}

#[test]
fn search_uses_the_universal_search() {
    let (o, seen) = run(
        vec![
            orgs(),
            Reply::json(
                200,
                json!({"runbooks":[{"project_slug":"ops","runbook_id":RB,"title":"Deploy"}]}),
            ),
        ],
        &["search", "deploy now"],
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert!(
        out(&o).contains(&format!("runbook  ops  {RB}  Deploy")),
        "{}",
        out(&o)
    );
    assert_eq!(
        line(&seen[1]),
        format!("GET /v1/orgs/{ORG}/search?q=deploy+now")
    );
}

#[test]
fn runner_reads_page_and_print_compact_lines() {
    let proxy = |suffix: &str| format!("/v1/runners/{INSTALL}/proxy/runner/v1/{suffix}");
    let runner = |args: &[&'static str]| {
        let mut command = vec!["runner", "--org", ORG, "--install", INSTALL];
        command.extend_from_slice(args);
        command
    };

    let (o, seen) = run(
        vec![Reply::json(
            200,
            json!({"items":[{"id":"cred","name":"Datadog","type":"api-key","label":"read","status":"ready"}]}),
        )],
        &runner(&["credential", "list"]),
        None,
    );
    assert_eq!(o.status.code(), Some(0), "{}", err(&o));
    assert_eq!(out(&o), "cred  Datadog  api-key  read  ready\n");
    assert_eq!(line(&seen[0]), format!("GET {}", proxy("credentials")));
    assert_eq!(header(&seen[0], "x-runbook-csrf"), Some("1"));

    let (o, seen) = run(
        vec![Reply::empty(204)],
        &runner(&["--json", "proposal", "reject", "p1"]),
        None,
    );
    assert_eq!(json_out(&o)["rejected"], true);
    assert_eq!(
        line(&seen[0]),
        format!("POST {}", proxy("proposals/p1/reject"))
    );

    let (o, seen) = run(
        vec![
            Reply::json(200, json!({"items":[{"id":"b1"}],"next_cursor":"Yz"})),
            Reply::json(200, json!({"items":[{"id":"b2"}],"next_cursor":null})),
        ],
        &runner(&["--json", "budgets", "--scope", "project", "--blocked"]),
        None,
    );
    assert_eq!(json_out(&o)["items"].as_array().unwrap().len(), 2);
    assert_eq!(
        line(&seen[0]),
        format!("GET {}", proxy("budgets?scope=project&blocked=1&limit=100"))
    );
    assert_eq!(
        line(&seen[1]),
        format!(
            "GET {}",
            proxy("budgets?scope=project&blocked=1&limit=100&cursor=Yz")
        )
    );

    let full: Vec<Value> = (1..=1000).map(|n| json!({"seq": n.to_string()})).collect();
    let (o, seen) = run(
        vec![
            Reply::json(200, json!({"chain":{"ok":true},"items":full})),
            Reply::json(200, json!({"chain":{"ok":true},"items":[{"seq":"1001"}]})),
            // Pages until one adds nothing, whatever the server's page size.
            Reply::json(200, json!({"chain":{"ok":true},"items":[]})),
        ],
        &runner(&["--json", "audit"]),
        None,
    );
    assert_eq!(json_out(&o)["items"].as_array().unwrap().len(), 1001);
    assert_eq!(line(&seen[1]), format!("GET {}", proxy("audit?after=1000")));
    assert_eq!(line(&seen[2]), format!("GET {}", proxy("audit?after=1001")));
}

#[test]
fn agents_delete_and_versions() {
    let project = "prj_00000000000000000000000001";
    let (o, seen) = run(
        vec![Reply::empty(204)],
        &[
            "agents",
            "--org",
            ORG,
            "--install",
            INSTALL,
            "--project",
            project,
            "--json",
            "delete",
            "a1",
        ],
        None,
    );
    assert_eq!(json_out(&o)["deleted"], true);
    assert_eq!(
        line(&seen[0]),
        format!("DELETE /v1/runners/{INSTALL}/proxy/runner/v1/projects/{project}/agents/a1")
    );
}

#[test]
fn function_webhook_reads_use_the_additive_routes_when_supported() {
    let (o, seen) = run(
        vec![
            Reply::json(
                200,
                json!({"capabilities":{"function_webhook_targets":true}}),
            ),
            Reply::json(
                200,
                json!({"items":[{"id":WHK,"kind":"function","function_name":"page-oncall"}]}),
            ),
        ],
        &["webhook", "list", "--project", "ops", "--json"],
        None,
    );
    assert_eq!(json_out(&o)["items"][0]["kind"], "function");
    assert_eq!(line(&seen[1]), "GET /v1/projects/ops/webhook-targets");
}

#[test]
fn metrics_repeats_filters_and_preserves_the_page_cursor() {
    for action in ["summary", "values"] {
        let mut args = vec![
            "metrics",
            action,
            "parity",
            "--project",
            "default",
            "--from",
            "2026-12-01",
            "--to",
            "2026-12-25",
            "--bucket",
            "month",
            "--tz",
            "UTC",
            "--version",
            "1",
            "--version",
            "2",
            "--status",
            "failed",
            "--status",
            "succeeded",
            "--json",
        ];
        let (suffix, body) = if action == "values" {
            args.extend([
                "--key",
                "latency",
                "--date",
                "2026-12-01",
                "--before",
                "abc+def",
            ]);
            ("/values", json!({"values":[],"next":"more"}))
        } else {
            ("", json!({"bucket":"month","metrics":[]}))
        };
        let (o, seen) = run(vec![Reply::json(200, body.clone())], &args, None);
        assert_eq!(json_out(&o), body);
        assert_eq!(seen.len(), 1);
        let line = seen[0].lines().next().unwrap();
        assert!(
            line.starts_with(&format!(
                "GET /v1/projects/default/runbooks/parity/metrics{suffix}?"
            )),
            "{line}"
        );
        for filter in [
            "version=1",
            "version=2",
            "status=failed",
            "status=succeeded",
            "tz=UTC",
            "from=2026-12-01",
            "to=2026-12-25",
            "bucket=month",
        ] {
            assert!(line.contains(filter), "{line}");
        }
        if action == "values" {
            for filter in ["date=2026-12-01", "key=latency", "before=abc%2Bdef"] {
                assert!(line.contains(filter), "{line}");
            }
        }
    }
}

#[test]
fn run_metrics_use_the_server_window_without_dates() {
    let body = json!({"bucket":"run","end_ms":123456789,"metrics":[]});
    let (o, seen) = run(
        vec![Reply::json(200, body.clone())],
        &[
            "metrics",
            "summary",
            "parity",
            "--project",
            "default",
            "--bucket",
            "run",
            "--json",
        ],
        None,
    );
    assert_eq!(json_out(&o), body);
    assert_eq!(
        line(&seen[0]),
        "GET /v1/projects/default/runbooks/parity/metrics?bucket=run"
    );
}

#[test]
fn slack_list_returns_public_app_summaries() {
    let body = json!({"items":[{"name":"Alerts","slug":"alerts","projects":null,"enabled":true}]});
    let (o, seen) = run(
        vec![orgs(), Reply::json(200, body.clone())],
        &["org", "slack-app", "list", "--json"],
        None,
    );
    assert_eq!(json_out(&o), body);
    assert_eq!(line(&seen[1]), format!("GET /v1/orgs/{ORG}/slack-apps"));
}
