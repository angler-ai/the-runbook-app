//! Postgres row-level probes for ready indexing, claims and release grants.
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;
#[path = "support/runner_fixture.rs"]
mod runner_fixture;
use runbook_core::signing::{GRANT_TYP, GrantClaims, Jwks, verify};
use runner_fixture::{Fixture, Registered, now_ms, with_fixture};
use serde_json::{Value, json};

const URL: &str = "https://runner.example";

fn agent(f: &Fixture, reg: &Registered, version: &str, max_cost: f64) -> Value {
    json!({
        "agent_id": "agt_1", "name": "deploy-checker", "project_id": f.project, "group_id": reg.group,
        "status": "active", "version_id": version,
        "ceiling": {"profiles": ["fast", "deep"], "max_cost_usd": max_cost, "max_tokens": 200000,
            "timeout_s": 900,
            "credentials": [
                {"id": "cred_dd", "name": "datadog-readonly", "delivery": ["proxy"], "label": "read"},
                {"id": "cred_gh", "name": "github-write", "delivery": ["proxy", "token"], "label": "write"},
                {"id": "cred_model", "name": "model-key", "delivery": ["model"], "label": "read"}
            ],
            "tools": [{"server_id": "mcp_1", "name": "query-metrics", "label": "read"}],
            "hosts": [{"host": "api.datadoghq.com", "label": "read"}]}
    })
}
async fn sync(f: &Fixture, reg: &Registered, body: Value) {
    let put = f
        .call(
            "PUT",
            &format!("/v1/runner-installs/{}/agents/agt_1", reg.install),
            &reg.directory,
            body,
        )
        .await;
    assert_eq!(put.status, 204, "{}", put.body);
}

struct Run {
    reg: Registered,
    exe: String,
    check: String,
}
/// A registered runner with one ready agent step.
async fn setup(f: &Fixture) -> Run {
    setup_model(f, "deep", json!({})).await
}

async fn setup_model(f: &Fixture, model: &str, inputs: Value) -> Run {
    let reg = f.register_runner(URL).await;
    f.allow_project(&reg).await;
    sync(f, &reg, agent(f, &reg, "v1", 1.0)).await;
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
        "metadata":{"id":"checks","title":"Checks"},
        "spec":{"inputs":inputs,"steps":[{"id":"check","title":"Check","actor":"agent",
            "connections":["datadog-readonly"],
            "agent":{"name":"deploy-checker","model":model,"max_cost_usd":0.5}}]}});
    let published = f.publish(&f.token, &source.to_string()).await;
    assert_eq!(published.status, 201, "{}", published.body);
    let exe = f
        .start(&f.token, published.body["__runbook_id"].as_str().unwrap())
        .await;
    let view = execution(f, &exe).await;
    let id = |path: &str| {
        view["steps"]
            .as_array()
            .unwrap()
            .iter()
            .find(|s| s["path"] == path)
            .unwrap_or_else(|| panic!("{path}: {view}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    Run {
        check: id("check"),
        reg,
        exe,
    }
}
async fn execution(f: &Fixture, exe: &str) -> Value {
    let view = f
        .call(
            "GET",
            &format!("/v1/executions/{exe}"),
            &f.token,
            Value::Null,
        )
        .await;
    assert_eq!(view.status, 200, "{}", view.body);
    view.body
}
async fn step(f: &Fixture, run: &Run, path: &str) -> Value {
    execution(f, &run.exe).await["steps"]
        .as_array()
        .unwrap()
        .iter()
        .find(|s| s["path"] == path)
        .unwrap()
        .clone()
}
async fn claim(f: &Fixture, token: &str, sr: &str) -> runner_fixture::Reply {
    f.call(
        "POST",
        &format!("/v1/step-runs/{sr}/claim"),
        token,
        json!({"session_id": "s1", "actor": {"kind": "agent", "agent_name": "deploy-checker"}}),
    )
    .await
}
async fn grant(
    f: &Fixture,
    run: &Run,
    sr: &str,
    claimed: &Value,
    extra: Value,
) -> runner_fixture::Reply {
    let mut body = json!({
        "kind": "capability", "claim_id": claimed["id"], "generation": claimed["generation"],
        "runner_id": run.reg.runner,
    });
    for (k, v) in extra.as_object().unwrap() {
        body[k] = v.clone();
    }
    f.call(
        "POST",
        &format!("/v1/step-runs/{sr}/grants"),
        &run.reg.release,
        body,
    )
    .await
}
async fn jwks(f: &Fixture) -> Jwks {
    let reply = f
        .request("GET", "/.well-known/jwks.json", None, &[], Value::Null)
        .await;
    serde_json::from_value(reply.body).unwrap()
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn ready_pages_across_postgres_rows_with_tied_timestamps() {
    with_fixture(async |f| {
        let run = setup(f).await;
        let sql = f.sql().await;
        sql.client().execute(
            "INSERT INTO runbook.runner_ready_steps
             SELECT 'sr_' || lpad(n::text, 26, '0'), execution_id, org_id, project_id, agent_id, 0, NULL
             FROM runbook.runner_ready_steps CROSS JOIN generate_series(1, 100) n WHERE step_run_id = $1",
            &[&run.check],
        ).await.unwrap();
        let path = format!("/v1/runner-installs/{}/ready?group={}&limit=100&project={}", run.reg.install, run.reg.group, f.project);
        let first = f.call("GET", &path, &run.reg.directory, Value::Null).await;
        assert_eq!(first.status, 200, "{}", first.body);
        assert_eq!(first.body["items"].as_array().unwrap().len(), 100);
        let cursor = first.body["next_cursor"].as_str().expect("another page");
        let next = f.call("GET", &format!("{path}&cursor={cursor}"), &run.reg.directory, Value::Null).await;
        assert_eq!(next.status, 200, "{}", next.body);
        assert_eq!(next.body["items"].as_array().unwrap().len(), 1);
        assert_eq!(next.body["items"][0]["step_run_id"], run.check);
        assert_eq!(next.body["next_cursor"], Value::Null);
        let status = f.call("GET", &format!("/v1/orgs/{}/runner", f.org), &run.reg.admin, Value::Null).await;
        assert_eq!(status.status, 200, "{}", status.body);
        assert_eq!(status.body["queued_steps"], 101);

        let foreign = f.call("GET", &format!("/v1/runner-installs/{}/ready?group={}&project=prj_00000000000000000000000099",
            run.reg.install, run.reg.group), &run.reg.directory, Value::Null).await;
        assert_eq!(foreign.status, 200, "{}", foreign.body);
        assert_eq!(foreign.body["items"], json!([]));
    }).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn grant_exp_equals_lease_deadline() {
    with_fixture(async |f| {
        let run = setup(f).await;
        let before = now_ms();
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        let granted = grant(f, &run, &run.check, &claimed.body, json!({})).await;
        assert_eq!(granted.status, 200, "{}", granted.body);
        let expires_at = granted.body["expires_at"].as_i64().unwrap();
        let claims: GrantClaims = verify(
            &jwks(f).await,
            granted.body["grant"].as_str().unwrap(),
            GRANT_TYP,
            now_ms() / 1000,
        )
        .unwrap();
        assert_eq!(claims.exp, expires_at / 1000);
        // The lease is ten minutes from the claim.
        let lease = expires_at - before;
        assert!((540_000..=660_000).contains(&lease), "{lease}");
        let deadline: i64 = f
            .sql()
            .await
            .client()
            .query_one(
                "SELECT (body::jsonb ->> 'lease_deadline_at_ms')::bigint FROM runbook.execution_claim WHERE step_run_id = $1",
                &[&run.check],
            )
            .await
            .map(|row| row.get(0))
            .unwrap();
        assert_eq!(deadline, expires_at);
        assert_eq!(claims.aud, format!("runner:{}", run.reg.runner));
        assert_eq!(claims.sub, run.check);
        assert_eq!(claims.group_id, run.reg.group);
        assert_eq!(claims.project_id, f.project.as_str());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn model_expression_is_recorded_and_fenced_by_the_capability() {
    with_fixture(async |f| {
        let run = setup_model(
            f,
            "${{ inputs.profile }}",
            json!({"profile": {"type": "enum", "options": ["fast", "deep"], "default": "fast"}}),
        )
        .await;
        assert!(step(f, &run, "check").await["runner"]["model"].is_null());
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        let issued = grant(f, &run, &run.check, &claimed.body, json!({})).await;
        assert_eq!(issued.status, 200, "{}", issued.body);
        let claims: GrantClaims = verify(
            &jwks(f).await,
            issued.body["grant"].as_str().unwrap(),
            GRANT_TYP,
            now_ms() / 1000,
        )
        .unwrap();
        assert_eq!(claims.model_profile.as_deref(), Some("fast"));
        assert_eq!(step(f, &run, "check").await["runner"]["model"], "fast");
        let detail = f
            .call(
                "GET",
                &format!("/v1/step-runs/{}", run.check),
                &run.reg.claim,
                Value::Null,
            )
            .await;
        assert_eq!(detail.status, 200, "{}", detail.body);
        assert_eq!(detail.body["runner_limits"]["model"], "fast");
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn disallowed_model_expression_fails_the_step_without_issuing_a_claim() {
    with_fixture(async |f| {
        let run = setup_model(
            f,
            "${{ inputs.profile }}",
            json!({"profile": {"type": "string", "default": "unsupported"}}),
        )
        .await;
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(
            claimed.code(),
            "agent.model_not_allowed",
            "{}",
            claimed.body
        );
        let view = step(f, &run, "check").await;
        assert_eq!(view["status"], "failed");
        let summary = view["summary"].as_str().unwrap();
        assert!(summary.contains("agent.model_not_allowed"), "{summary}");
        assert!(
            summary.contains("unsupported") && summary.contains("fast, deep"),
            "{summary}"
        );
        assert!(view["runner"]["model"].is_null());
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn release_events_record_delivery_mode() {
    with_fixture(async |f| {
        let run = setup(f).await;
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        let granted = grant(
            f,
            &run,
            &run.check,
            &claimed.body,
            json!({"kind": "credential", "credential_id": "cred_dd", "credential_version": 7, "delivery": "proxy"}),
        )
        .await;
        assert_eq!(granted.status, 200, "{}", granted.body);
        let view = step(f, &run, "check").await;
        let release = &view["runner"]["releases"][0];
        assert_eq!(release["credential_id"], "cred_dd");
        assert_eq!(release["credential_version"], 7);
        assert_eq!(release["delivery"], "proxy");
        assert_eq!(release["runner_id"], run.reg.runner.as_str());
        let revoked = f
            .call(
                "POST",
                &format!("/v1/step-runs/{}/grants/revoked", run.check),
                &run.reg.release,
                json!({"credential_id": "cred_dd", "reason": "lease_ended"}),
            )
            .await;
        assert_eq!(revoked.status, 204, "{}", revoked.body);
        let view = step(f, &run, "check").await;
        assert_eq!(view["runner"]["releases"][0]["revoked"], "lease_ended");
        // The record holds no secret material: only IDs and modes.
        let sql = f.sql().await;
        let rows = sql
            .client()
            .query(
                "SELECT body FROM runbook.execution_event WHERE execution_id = $1",
                &[&run.exe],
            )
            .await
            .unwrap();
        let events: Vec<String> = rows.iter().map(|r| r.get::<_, String>(0)).collect();
        let joined = events.join("\n");
        assert!(joined.contains("CredentialReleased"), "{joined}");
        assert!(joined.contains("CredentialRevoked"));
        assert!(joined.contains("\"delivery\":\"proxy\""));
    })
    .await;
}

/// The run's stored events of one kind.
async fn event_count(f: &Fixture, exe: &str, kind: &str) -> usize {
    f.sql()
        .await
        .client()
        .query(
            "SELECT body FROM runbook.execution_event WHERE execution_id = $1",
            &[&exe],
        )
        .await
        .unwrap()
        .iter()
        .filter(|r| r.get::<_, String>(0).contains(&format!("\"{kind}\"")))
        .count()
}

/// Review L11: renewing a credential grant records its release once per
/// claim, credential, version and delivery mode.
#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn renewals_record_one_release_per_claim() {
    with_fixture(async |f| {
        let run = setup(f).await;
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        let credential = |version: u64| {
            json!({"kind": "credential", "credential_id": "cred_dd", "credential_version": version, "delivery": "proxy"})
        };
        for _ in 0..3 {
            let granted = grant(f, &run, &run.check, &claimed.body, credential(1)).await;
            assert_eq!(granted.status, 200, "{}", granted.body);
        }
        assert_eq!(event_count(f, &run.exe, "CredentialReleased").await, 1);
        let view = step(f, &run, "check").await;
        assert_eq!(
            view["runner"]["releases"].as_array().unwrap().len(),
            1,
            "{view}"
        );
        // Another version is another release.
        let granted = grant(f, &run, &run.check, &claimed.body, credential(2)).await;
        assert_eq!(granted.status, 200, "{}", granted.body);
        assert_eq!(event_count(f, &run.exe, "CredentialReleased").await, 2);
        // Once revoked, asking again is a new release.
        let revoked = f
            .call(
                "POST",
                &format!("/v1/step-runs/{}/grants/revoked", run.check),
                &run.reg.release,
                json!({"credential_id": "cred_dd", "reason": "credential.revoked"}),
            )
            .await;
        assert_eq!(revoked.status, 204, "{}", revoked.body);
        let granted = grant(f, &run, &run.check, &claimed.body, credential(2)).await;
        assert_eq!(granted.status, 200, "{}", granted.body);
        assert_eq!(event_count(f, &run.exe, "CredentialReleased").await, 3);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn sampled_runner_claim_links_trace_in_authenticated_run_view() {
    use opentelemetry_sdk::trace::{Sampler, SdkTracerProvider};
    let provider = SdkTracerProvider::builder()
        .with_sampler(Sampler::ParentBased(Box::new(Sampler::AlwaysOff)))
        .build();
    opentelemetry::global::set_tracer_provider(provider);
    with_fixture(async |f| {
        let run = setup(f).await;
        let meta = f.request("GET", "/v1/meta", None, &[], Value::Null).await;
        assert_eq!(meta.status, 200);
        assert!(meta.body.get("trace_project").is_none());
        assert_eq!(
            meta.body["runner_contract_version"],
            json!(runbook_model::RUNNER_CONTRACT_VERSIONS.last()),
        );
        let trace = "9bb2e80dd128474db24a5cebdc6358de";
        let parent = format!("00-{trace}-1178a72115434811-01");
        let claimed = f
            .request(
                "POST",
                &format!("/v1/step-runs/{}/claim", run.check),
                Some(&run.reg.claim),
                &[("traceparent", &parent)],
                json!({"session_id": "s1", "actor": {"kind": "agent", "agent_name": "deploy-checker"}}),
            )
            .await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        let view = step(f, &run, "check").await;
        assert_eq!(view["runner"]["trace_id"], trace);
        let path = format!("/v1/executions/{}/report", run.exe);
        let report = f.request("GET", &path, None, &[], Value::Null).await;
        assert_eq!(report.status, 401);
        assert!(report.body.get("trace_project").is_none());
        let report = f.request("GET", &path, Some(&f.token), &[], Value::Null).await;
        assert_eq!(report.status, 200, "{}", report.body);
        assert_eq!(report.body["trace_project"], json!(std::env::var("GOOGLE_CLOUD_PROJECT").ok()));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn anthropic_runner_claims_only_anthropic_agents() {
    with_fixture(async |f| {
        let run = setup(f).await;
        let group = "rg_0000000000000000000000ANTH";
        let join = f.call(
            "POST", &format!("/v1/runner-installs/{}/runners", run.reg.install),
            &run.reg.join,
            json!({"name":"anthropic", "group_id":group, "group_name":"Anthropic", "version":"0.1.0", "kind":"anthropic"}),
        ).await;
        assert_eq!(join.status, 201, "{}", join.code());
        let anthropic_token = join.body["claim_token"].as_str().unwrap();
        let allow = f.call(
            "PUT", &format!("/v1/orgs/{}/runner/groups/{group}/projects", f.org),
            &run.reg.admin, json!({"project_ids":[f.project]}),
        ).await;
        assert_eq!(allow.status, 204, "{}", allow.code());

        let mut entry = agent(f, &run.reg, "v2", 1.0);
        entry["group_id"] = json!(group);
        sync(f, &run.reg, entry.clone()).await;
        let wrong_kind = claim(f, anthropic_token, &run.check).await;
        assert_eq!(wrong_kind.code(), "claim.wrong_runner");

        entry["ceiling"]["runner_kind"] = json!("anthropic");
        sync(f, &run.reg, entry).await;
        let wrong_group = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(wrong_group.code(), "claim.wrong_runner");
        let claimed = claim(f, anthropic_token, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.code());
    }).await;
}

/// Publish an approval while its assigned agent is native.
async fn setup_decision(f: &Fixture) -> Run {
    let reg = f.register_runner(URL).await;
    f.allow_project(&reg).await;
    let mut entry = agent(f, &reg, "v1", 1.0);
    entry["ceiling"]["profile_models"] = json!({"deep": "review-model"});
    sync(f, &reg, entry).await;
    let team = f
        .call(
            "POST",
            &format!("/v1/orgs/{}/teams", f.org),
            &f.token,
            json!({"slug":"reviewers", "title":"Reviewers"}),
        )
        .await;
    assert_eq!(team.status, 201, "{}", team.code());
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
    "metadata":{"id":"runner-review","title":"Runner review"},
    "spec":{"steps":[{"id":"review","approval":{
        "prompt":"Ship?", "options":["ship","hold"], "approvers":{"teams":["reviewers"]},
        "allow_agents":true, "agent":{"name":"deploy-checker","model":"deep"}
    }}]}});
    let published = f.publish(&f.token, &source.to_string()).await;
    assert_eq!(published.status, 201, "{}", published.body);
    let exe = f
        .start(&f.token, published.body["__runbook_id"].as_str().unwrap())
        .await;
    let view = execution(f, &exe).await;
    let check = view["steps"][0]["id"].as_str().unwrap().to_owned();
    Run { reg, exe, check }
}

async fn advertise_decisions(f: &Fixture, reg: &Registered, runner: &str) {
    let heartbeat = f.call(
        "POST", &format!("/v1/runner-installs/{}/heartbeat", reg.install), &reg.directory,
        json!({"runners":[{"id": runner, "status":"ready", "capacity":1, "running":0, "decision_contract":1}]}),
    ).await;
    assert_eq!(heartbeat.status, 204, "{}", heartbeat.code());
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn anthropic_runner_claims_decision_with_contract() {
    with_fixture(async |f| {
        let run = setup_decision(f).await;
        let group = "rg_0000000000000000000000ANTH";
        let joined = f.call(
            "POST", &format!("/v1/runner-installs/{}/runners", run.reg.install), &run.reg.join,
            json!({"name":"anthropic", "group_id":group, "group_name":"Anthropic", "version":"0.1.0", "kind":"anthropic"}),
        ).await;
        assert_eq!(joined.status, 201, "{}", joined.code());
        advertise_decisions(f, &run.reg, joined.body["runner_id"].as_str().unwrap()).await;
        let allowed = f.call(
            "PUT", &format!("/v1/orgs/{}/runner/groups/{group}/projects", f.org),
            &run.reg.admin, json!({"project_ids":[f.project]}),
        ).await;
        assert_eq!(allowed.status, 204, "{}", allowed.code());
        let mut updated = agent(f, &run.reg, "v2", 1.0);
        updated["group_id"] = json!(group);
        updated["ceiling"]["profile_models"] = json!({"deep":"review-model"});
        updated["ceiling"]["runner_kind"] = json!("anthropic");
        sync(f, &run.reg, updated).await;
        let token = joined.body["claim_token"].as_str().unwrap();
        let claimed = claim(f, token, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.code());
        let initial = grant(f, &run, &run.check, &claimed.body, json!({"runner_id":joined.body["runner_id"]})).await;
        assert_eq!(initial.status, 200, "{}", initial.code());
        let renewal = grant(f, &run, &run.check, &claimed.body, json!({"runner_id":joined.body["runner_id"]})).await;
        assert_eq!(renewal.status, 200, "{}", renewal.code());
        let signed = jwks(f).await;
        for response in [initial, renewal] {
            let claims: GrantClaims = verify(
                &signed,
                response.body["grant"].as_str().unwrap(),
                GRANT_TYP,
                now_ms() / 1000,
            )
            .unwrap();
            assert_eq!(claims.reach, Some(runbook_model::RunnerLabel::Read));
            assert_eq!(claims.model_id.as_deref(), Some("review-model"));
        }
    }).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn runner_without_decision_contract_still_refused() {
    with_fixture(async |f| {
        let run = setup_decision(f).await;
        let denied = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(
            (denied.status, denied.code()),
            (409, "runner.decision_unsupported")
        );
    })
    .await;
}

/// The lease ending keeps its fixed code and names the admin and reason.
#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn admin_release_of_a_decision_lease_records_who_and_why() {
    with_fixture(async |f| {
        let run = setup_decision(f).await;
        advertise_decisions(f, &run.reg, &run.reg.runner).await;
        let claimed = claim(f, &run.reg.claim, &run.check).await;
        assert_eq!(claimed.status, 200, "{}", claimed.code());
        let path = format!("/v1/step-runs/{}/release", run.check);
        let mut stale = claimed.body.clone();
        stale["generation"] = json!(99);
        let conflict = f
            .call(
                "POST",
                &path,
                &f.token,
                json!({"reason":"Stale preview","expected_claim":stale}),
            )
            .await;
        assert_eq!(conflict.status, 409, "{}", conflict.body);
        let released = f
            .call(
                "POST",
                &path,
                &f.token,
                json!({"reason":"The agent is stuck","expected_claim":claimed.body}),
            )
            .await;
        assert_eq!(released.status, 200, "{}", released.body);
        let me = f.call("GET", "/v1/me", &f.token, Value::Null).await;
        let rows = f
            .sql()
            .await
            .client()
            .query(
                "SELECT body FROM runbook.execution_event WHERE execution_id = $1",
                &[&run.exe],
            )
            .await
            .unwrap();
        let ended = rows
            .iter()
            .map(|r| serde_json::from_str::<Value>(r.get(0)).unwrap())
            .find(|e| e["event"]["type"] == "DecisionLeaseEnded")
            .unwrap();
        assert_eq!(ended["event"]["reason"], "admin_released", "{ended}");
        assert_eq!(ended["event"]["note"], "The agent is stuck", "{ended}");
        assert!(ended["event"]["released_by"].is_string(), "{ended}");
        assert_eq!(
            ended["event"]["released_by"], me.body["user"]["id"],
            "{}",
            me.body
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn grant_renewal_refuses_agent_kind_change_mid_lease() {
    for decision in [false, true] {
        with_fixture(async |f| {
            let run = if decision {
                setup_decision(f).await
            } else {
                setup(f).await
            };
            if decision {
                advertise_decisions(f, &run.reg, &run.reg.runner).await;
            }
            let claimed = claim(f, &run.reg.claim, &run.check).await;
            assert_eq!(claimed.status, 200, "{}", claimed.code());
            let issued = grant(f, &run, &run.check, &claimed.body, json!({})).await;
            assert_eq!(issued.status, 200, "{}", issued.code());

            let mut updated = agent(f, &run.reg, "v2", 1.0);
            updated["ceiling"]["profile_models"] = json!({"deep":"review-model"});
            updated["ceiling"]["runner_kind"] = json!("anthropic");
            sync(f, &run.reg, updated).await;
            let denied = grant(f, &run, &run.check, &claimed.body, json!({})).await;
            assert_eq!((denied.status, denied.code()), (403, "grant.not_allowed"));
        })
        .await;
    }
}

/// Anthropic runner §6.6: a runbook (with `vaults`, when given) whose one
/// step targets `deploy-checker` on an Anthropic runner (or the native one
/// when `anthropic` is false). Returns the claimed step's runner view and
/// the claims of a capability grant for it.
async fn claimed_view(f: &Fixture, anthropic: bool, vaults: Option<Value>) -> (Value, GrantClaims) {
    let reg = f.register_runner(URL).await;
    f.allow_project(&reg).await;
    let mut entry = agent(f, &reg, "v1", 1.0);
    let mut token = reg.claim.clone();
    let mut runner = reg.runner.clone();
    if anthropic {
        let group = "rg_0000000000000000000000ANTH";
        let joined = f.call(
            "POST", &format!("/v1/runner-installs/{}/runners", reg.install), &reg.join,
            json!({"name":"anthropic", "group_id":group, "group_name":"Anthropic", "version":"0.1.0", "kind":"anthropic"}),
        ).await;
        assert_eq!(joined.status, 201, "{}", joined.code());
        token = joined.body["claim_token"].as_str().unwrap().to_owned();
        runner = joined.body["runner_id"].as_str().unwrap().to_owned();
        let allowed = f
            .call(
                "PUT",
                &format!("/v1/orgs/{}/runner/groups/{group}/projects", f.org),
                &reg.admin,
                json!({"project_ids":[f.project]}),
            )
            .await;
        assert_eq!(allowed.status, 204, "{}", allowed.code());
        entry["group_id"] = json!(group);
        entry["ceiling"]["runner_kind"] = json!("anthropic");
        entry["ceiling"]["anthropic_vaults"] = json!([
            {"name": "default", "keys": ["https://mcp.example.com/mcp"]},
            {"name": "marketing-prod", "keys": ["ADS_TOKEN"]}
        ]);
    }
    sync(f, &reg, entry).await;
    let mut spec = json!({"steps":[{"id":"check","title":"Check","actor":"agent",
        "agent":{"name":"deploy-checker"}}]});
    if let Some(vaults) = vaults {
        spec["vaults"] = vaults;
    }
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
        "metadata":{"id":"vaults","title":"Vaults"}, "spec": spec});
    let published = f.publish(&f.token, &source.to_string()).await;
    assert_eq!(published.status, 201, "{}", published.body);
    let exe = f
        .start(&f.token, published.body["__runbook_id"].as_str().unwrap())
        .await;
    let sr = execution(f, &exe).await["steps"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let claimed = claim(f, &token, &sr).await;
    assert_eq!(claimed.status, 200, "{}", claimed.code());
    let view = f
        .call("GET", &format!("/v1/step-runs/{sr}"), &token, Value::Null)
        .await;
    assert_eq!(view.status, 200, "{}", view.body);
    let granted = f
        .call(
            "POST",
            &format!("/v1/step-runs/{sr}/grants"),
            &reg.release,
            json!({"kind": "capability", "claim_id": claimed.body["id"],
                "generation": claimed.body["generation"], "runner_id": runner}),
        )
        .await;
    assert_eq!(granted.status, 200, "{}", granted.body);
    let claims: GrantClaims = verify(
        &jwks(f).await,
        granted.body["grant"].as_str().unwrap(),
        GRANT_TYP,
        now_ms() / 1000,
    )
    .unwrap();
    (view.body, claims)
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn anthropic_step_view_carries_runbook_vaults() {
    with_fixture(async |f| {
        let (view, _) = claimed_view(f, true, Some(json!(["marketing-prod", "default"]))).await;
        assert_eq!(
            view["anthropic_vaults"],
            json!(["marketing-prod", "default"])
        );
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn default_vault_when_omitted() {
    with_fixture(async |f| {
        let (view, _) = claimed_view(f, true, None).await;
        assert_eq!(view["anthropic_vaults"], json!(["default"]));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn native_step_view_has_no_vaults() {
    with_fixture(async |f| {
        let (view, _) = claimed_view(f, false, Some(json!(["marketing-prod"]))).await;
        assert!(view.get("anthropic_vaults").is_none(), "{view}");
        assert!(view.get("runner_limits").is_some(), "{view}");
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn anthropic_grant_carries_runbook_vaults() {
    with_fixture(async |f| {
        let (_, claims) = claimed_view(f, true, Some(json!(["marketing-prod", "default"]))).await;
        assert_eq!(
            claims.anthropic_vaults,
            Some(vec!["marketing-prod".to_owned(), "default".to_owned()])
        );
    })
    .await;
    with_fixture(async |f| {
        let (_, claims) = claimed_view(f, true, None).await;
        assert_eq!(claims.anthropic_vaults, Some(vec!["default".to_owned()]));
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn native_grant_has_no_vaults() {
    with_fixture(async |f| {
        let (_, claims) = claimed_view(f, false, Some(json!(["marketing-prod"]))).await;
        assert_eq!(claims.anthropic_vaults, None);
    })
    .await;
}

/// A claimed one-step run whose agent is `deploy-checker` on an Anthropic
/// runner (or the native one): the registration, the agent entry as synced,
/// the step, the claiming token and runner, and the claim.
async fn claimed_step(
    f: &Fixture,
    anthropic: bool,
) -> (Registered, Value, String, String, String, Value) {
    let reg = f.register_runner(URL).await;
    f.allow_project(&reg).await;
    let mut entry = agent(f, &reg, "v1", 1.0);
    let mut token = reg.claim.clone();
    let mut runner = reg.runner.clone();
    if anthropic {
        let group = "rg_0000000000000000000000ANTH";
        let joined = f.call(
            "POST", &format!("/v1/runner-installs/{}/runners", reg.install), &reg.join,
            json!({"name":"anthropic", "group_id":group, "group_name":"Anthropic", "version":"0.1.0", "kind":"anthropic"}),
        ).await;
        assert_eq!(joined.status, 201, "{}", joined.code());
        token = joined.body["claim_token"].as_str().unwrap().to_owned();
        runner = joined.body["runner_id"].as_str().unwrap().to_owned();
        entry["group_id"] = json!(group);
        entry["ceiling"]["runner_kind"] = json!("anthropic");
    }
    sync(f, &reg, entry.clone()).await;
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
        "metadata":{"id":"vaults","title":"Vaults"},
        "spec":{"steps":[{"id":"check","title":"Check","actor":"agent","agent":{"name":"deploy-checker"}}]}});
    let published = f.publish(&f.token, &source.to_string()).await;
    assert_eq!(published.status, 201, "{}", published.body);
    let exe = f
        .start(&f.token, published.body["__runbook_id"].as_str().unwrap())
        .await;
    let sr = execution(f, &exe).await["steps"][0]["id"]
        .as_str()
        .unwrap()
        .to_owned();
    let claimed = claim(f, &token, &sr).await;
    assert_eq!(claimed.status, 200, "{}", claimed.code());
    (reg, entry, sr, token, runner, claimed.body)
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn step_read_and_grant_agree_on_anthropic() {
    with_fixture(async |f| {
        let (reg, mut entry, sr, token, runner, claimed) = claimed_step(f, true).await;
        let read = async || {
            let view = f
                .call("GET", &format!("/v1/step-runs/{sr}"), &token, Value::Null)
                .await;
            assert_eq!(view.status, 200, "{}", view.body);
            view.body
        };
        let grant = async || {
            f.call(
                "POST",
                &format!("/v1/step-runs/{sr}/grants"),
                &reg.release,
                json!({"kind": "capability", "claim_id": claimed["id"],
                    "generation": claimed["generation"], "runner_id": runner}),
            )
            .await
        };
        assert_eq!(read().await["anthropic_vaults"], json!(["default"]));
        assert_eq!(grant().await.status, 200);
        // Paused mid-claim: the grant refuses the agent, and the read no
        // longer calls the step an Anthropic one.
        entry["status"] = json!("paused");
        entry["version_id"] = json!("v2");
        sync(f, &reg, entry).await;
        let refused = grant().await;
        assert_eq!((refused.status, refused.code()), (403, "grant.not_allowed"));
        let view = read().await;
        assert!(view.get("anthropic_vaults").is_none(), "{view}");
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn native_step_read_unaffected_by_vault_lookup_error() {
    with_fixture(async |f| {
        let (_, _, sr, token, _, _) = claimed_step(f, false).await;
        // A native runner's read never looks its agent up: with the agent
        // directory locked, the read still answers at once.
        let sql = f.sql().await;
        sql.client()
            .batch_execute("BEGIN; LOCK TABLE runbook.runner_agents IN ACCESS EXCLUSIVE MODE")
            .await
            .unwrap();
        let view = tokio::time::timeout(
            std::time::Duration::from_secs(5),
            f.call("GET", &format!("/v1/step-runs/{sr}"), &token, Value::Null),
        )
        .await;
        sql.client().batch_execute("ROLLBACK").await.unwrap();
        let view = view.expect("the native step read waited on the agent directory");
        assert_eq!(view.status, 200, "{}", view.body);
        assert!(view.body.get("anthropic_vaults").is_none(), "{}", view.body);
        assert!(view.body.get("runner_limits").is_some(), "{}", view.body);
    })
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn anthropic_step_read_survives_vault_lookup_error() {
    with_fixture(async |f| {
        let (_, _, sr, token, _, _) = claimed_step(f, true).await;
        let sql = f.sql().await;
        sql.client()
            .batch_execute("ALTER TABLE runbook.runner_agents RENAME TO runner_agents_hidden")
            .await
            .unwrap();
        let view = f
            .call("GET", &format!("/v1/step-runs/{sr}"), &token, Value::Null)
            .await;
        sql.client()
            .batch_execute("ALTER TABLE runbook.runner_agents_hidden RENAME TO runner_agents")
            .await
            .unwrap();
        assert_eq!(view.status, 200, "{}", view.body);
        assert!(view.body.get("anthropic_vaults").is_none(), "{}", view.body);
    })
    .await;
}

/// Run the real listener and vault receipt client against an HTTP fixture
/// backed by the same PostgreSQL database as the execution.
async fn receipt_gateway(
    f: &Fixture,
    reg: &Registered,
    step: &str,
    claim: &Value,
    binding: &Value,
    mode: &str,
) -> Value {
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let base = format!("http://{}", listener.local_addr().unwrap());
    let app = f.app.clone();
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let stdin = json!({"baseUrl":base,"issuer":f.config.origin,"releaseToken":reg.release,"claimToken":reg.claim,
        "runner":reg.runner,"group":reg.group,"step":step,"claim":claim,"binding":binding,"mode":mode});
    let output = tokio::task::spawn_blocking(move || {
        use std::{
            io::Write,
            process::{Command, Stdio},
        };
        let mut child = Command::new("node")
            .args([
                "--conditions=development",
                "packages/gateway/test/fixtures/postgres-receipt.ts",
            ])
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../runner"))
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .unwrap();
        child
            .stdin
            .take()
            .unwrap()
            .write_all(stdin.to_string().as_bytes())
            .unwrap();
        child.wait_with_output().unwrap()
    })
    .await
    .unwrap();
    server.abort();
    assert!(
        output.status.success(),
        "{mode}: {}\n{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    );
    serde_json::from_str(
        String::from_utf8_lossy(&output.stdout)
            .lines()
            .last()
            .unwrap(),
    )
    .unwrap()
}

#[test]
#[ignore = "requires DATABASE_URL and a trusted Node 26 validator (RUNBOOK_FUNCTION_NODE26)"]
fn function_publish_review_requires_current_runtime_and_environment_pins() {
    // This fixture calls the same router on its own thread for browser
    // requests. Give it the stack used by the server's request executor.
    std::thread::Builder::new()
        .stack_size(8 << 20)
        .spawn(|| {
            tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
                .unwrap()
                .block_on(function_publish_review_scenario());
        })
        .unwrap()
        .join()
        .unwrap();
}

async fn function_publish_review_scenario() {
    use runbook_api::{Credential, Request, ResolvedSession, router::Router};
    use runbook_core::{
        auth_links::{AuthLinkStore, LinkRequest},
        catalog::TenantScope,
        directory::{DirectoryCommit, DirectoryMutation, DirectoryStore},
        function_store::{FunctionPolicy, FunctionStore},
    };
    use runbook_server::backends::{PostgresBackends, router_config};
    use runbook_store_postgres::{PostgresDirectory, PostgresExecutionStore};

    let Some(node) = std::env::var_os("RUNBOOK_FUNCTION_NODE26").filter(|path| !path.is_empty())
    else {
        eprintln!(
            "Skipping function publish review: set RUNBOOK_FUNCTION_NODE26 to a trusted Node 26 executable"
        );
        return;
    };
    let release = std::process::Command::new(&node)
        .arg("--version")
        .output()
        .unwrap();
    assert!(release.status.success());
    let release = String::from_utf8(release.stdout).unwrap();
    let release = release.trim().trim_start_matches('v');
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        let scope = TenantScope {org_id:f.org.clone(),project_id:f.project.clone()};
        let store = PostgresExecutionStore::new(f.config.database.clone(), scope);
        store.set_function_policy(0, FunctionPolicy {
            enabled:true, group_id:Some(reg.group.clone()), ..Default::default()
        }).await.unwrap();
        let email = "function-review@example.test";
        let directory = PostgresDirectory::new(f.config.database.clone());
        let revision = directory.snapshot(&f.org).await.unwrap().revision;
        directory.commit(DirectoryCommit {org_id:f.org.clone(),expected_revision:revision,
            mutations:vec![DirectoryMutation::BindVerifiedEmail {user_id:f.user.clone(),email:email.into()}],
        }).await.unwrap();
        directory.link_identity(&f.org, LinkRequest {
            auth_user_id:"author".into(), verified_email:email.into(), user_id:f.user.clone(),
            name:"Author".into(), invitation:None, now_ms:now_ms(),
        }).await.unwrap();
        // The owned database also hosts the real auth service. Test grant
        // liveness here and exercise actual OAuth refresh in the auth suite.
        let database: String = f.sql().await.client().query_one("SELECT current_database()", &[]).await.unwrap().get(0);
        assert!(database.starts_with("rb_test_"));
        let db_url = std::env::var("DATABASE_URL").unwrap();
        let (base, query) = db_url.split_once('?').map_or((db_url.as_str(), String::new()), |(base, query)| (base, format!("?{query}")));
        let (base, _) = base.rsplit_once('/').unwrap();
        let bundle = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../auth/dist/server.mjs");
        let capture = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("{database}-auth-codes"));
        let mut auth_config = runbook_server::config::AuthConfig::new(vec![
            node.to_string_lossy().into_owned(), bundle.to_string_lossy().into_owned(),
        ]);
        auth_config.child_env = vec![
            ("DATABASE_URL".into(), format!("{base}/{database}{query}")),
            ("RUNBOOK_AUTH_SECRET".into(), "test-only-auth-secret-long-enough-for-the-service".into()),
            ("RUNBOOK_AUTH_METHODS".into(), "email".into()),
            ("RUNBOOK_AUTH_EMAIL_TRANSPORT".into(), "capture".into()),
            ("RUNBOOK_AUTH_CAPTURE_FILE".into(), capture.display().to_string()),
        ];
        let origin = "http://127.0.0.1:1";
        let child = runbook_server::auth_child::AuthChild::start(&auth_config, origin, origin).unwrap();
        tokio::time::timeout(std::time::Duration::from_secs(10), async {
            while !child.ready() {
                tokio::time::sleep(std::time::Duration::from_millis(25)).await;
            }
        }).await.expect("test auth service became ready");
        let auth_session = runbook_server::session::Sessions::new(child, auth_config, origin);
        let auth_db = f.sql().await;
        auth_db.client().execute(r#"INSERT INTO auth."user"(id,name,email,email_verified) VALUES ('author','Author',$1,true)"#,
            &[&email]).await.unwrap();
        auth_db.client().batch_execute(
            r#"INSERT INTO auth.oauth_client(id,client_id,redirect_uris) VALUES ('client','client','{}');
             INSERT INTO auth.oauth_consent(id,client_id,user_id,scopes,created_at,updated_at)
                VALUES ('fixture-consent','client','author','{runbooks:publish}', now(), now());
             INSERT INTO auth.oauth_access_token(id,client_id,user_id,scopes,expires_at)
                VALUES ('fixture-access-942','client','author','{runbooks:publish}', now()-interval '1 hour');"#
        ).await.unwrap();
        drop(auth_db);
        let router = Router::new(
            PostgresBackends::new(&f.config, std::sync::Arc::new(tokio::sync::Semaphore::new(1)), Some(auth_session)),
            router_config(&f.config),
        );
        sync(f, &reg, agent(f, &reg, "v1", 1.0)).await;
        let gateway = std::env::var_os("RUNBOOK_TEST_GATEWAY_RECEIPTS").is_some();
        let digest = std::env::var("RUNNER_TEST_FUNCTION_NODE_IMAGE").ok().filter(|_| gateway)
            .and_then(|image| image.rsplit_once('@').map(|(_, digest)| digest.to_owned()))
            .unwrap_or_else(|| format!("sha256:{}", "b".repeat(64)));
        let binding = json!({
            "hosts":["slack.com"],"header_name":"authorization","header_format":"Bearer {}",
            "request_policy":{"version":1,"max_requests":4,"routes":[{
                "effect":"destructive","id":"destructive","method":"POST","path":"/api/chat.postMessage",
                "parameters":{"text":{"type":"string","max_length":100}},
                "body":{"channel":"incident-channel","thread_ts":"1234.5","reply_broadcast":false,"text":{"$parameter":"text"}},
            }]}
        });
        let write_binding = binding.clone();
        let binding_hash = runbook_core::git_sync::git_digest(json!({"binding":binding,"type":"api-key"}).to_string().as_bytes());
        let reply_script = r#"
import { readFileSync } from 'node:fs';
import { request, record_receipt } from '/runbook-trusted/function/runbook-http.mjs';
const { operation } = JSON.parse(readFileSync(0, 'utf8'));
let ref = operation.provider_ref;
if (!ref) {
  const response = await request('mutate','POST','https://slack.com/api/chat.postMessage',{json:{text:'checked'}});
  const body = response.json();
  if (response.status !== 200 || !body.ok) throw Error('provider did not confirm');
  ref = `incident-channel:${body.ts}`;
  await record_receipt(response.exchange_id, ref);
}
console.log(JSON.stringify({outputs:{message_ref:ref}}));
"#;
        let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"native-function","title":"Native function"},
            "spec":{
                "inputs":{"request_id":{"type":"string","default":"normal"}},
                "triggers":{"webhook":[{"id":"alert","payload":{"request_id":{"type":"string","required":true}},
                    "inputs":{"request_id":"${{ payload.request_id }}"},"dedupe":"${{ payload.request_id }}"}]},
                "steps":[{"id":"measure","environment":"tools","retry":{"max_attempts":3,"backoff":"1s","on":["transient"]},
                    "run":{"runtime":"node@26","script":"console.log(JSON.stringify({outputs:{}}));"}},
                {"id":"investigate","actor":"agent","agent":{"name":"deploy-checker","max_cost_usd":0.5}},
                {"id":"gate","approval":{"prompt":"Apply the change?","options":["ship","hold"],
                "approves":["ship"],"approvers":{"users":[f.user]}}},
                {"id":"check","environment":"tools","idempotency_key":"reply-${{ inputs.request_id }}",
                    "connections":["inspect","mutate"],"destructive":true,
                    "outputs":{"message_ref":{"type":"string"}},
                    "run":{"runtime":"node@26","script":reply_script}}]}});
        let created = f.call("POST", &format!("/v1/projects/{}/runbooks", f.project), &f.token,
            json!({"source":source.to_string()})).await;
        assert_eq!(created.status,201,"{}",created.body);
        assert_eq!(created.body["diagnostics"],json!([]));
        let id = created.body["runbook_id"].as_str().unwrap();
        let etag = created.headers["etag"].clone();
        let prepare = format!("/v1/runbooks/{id}/publish-review");
        let confirm = format!("{prepare}/confirm");
        let beat = async |version, variant: &str, status: &str| {
            let image = if variant == "b" { digest.clone() } else { format!("sha256:{}",variant.repeat(64)) };
            let pin = json!({"environment_id":"builtin:tools-node","environment_version":version,
                "profile":"node@26","release":release,"image_digest":image});
            let environments = if status == "retired" { json!([]) } else { json!([pin]) };
            let catalog_status = if status == "narrowed" { "available" } else { status };
            let binding = |name: &str, digest: &str, effect: &str| json!({
                "pin":{"connection_id":name,"fingerprint":digest.repeat(64),"privilege":effect,"permits_mutation":effect!="read"},
                "rules":{"request_policy":{"routes":[{"id":effect,"effect":effect}]}}
            });
            let response = f.call("POST", &format!("/v1/runner-installs/{}/heartbeat",reg.install), &reg.directory,
                json!({"groups":[],"runners":[{"id":reg.runner,"status":"ready","capacity":1,"running":0,
                    "functions":{"protocol_version":1,"environments":environments,"catalog":[{"pin":pin,"name":"tools","status":catalog_status,
                        "default":status == "deprecated","removal_at":(status == "deprecated").then_some("2028-01-01")}],
                        "bindings":{(f.project.as_str()):{"inspect":binding("credential-inspect", "d", "read"),
                            "mutate":if status == "narrowed" { binding("credential-mutate", "f", "read") }
                                else { json!({"pin":{"connection_id":"credential-mutate","fingerprint":binding_hash,
                                    "privilege":"destructive","permits_mutation":true},"rules":write_binding}) }}}}}]})).await;
            assert_eq!(response.status,204,"{}",response.body);
        };
        let missing = f.request("POST",&prepare,Some(&f.token),&[("if-match",&etag)],json!({})).await;
        assert_eq!(missing.status,200,"{}",missing.body);
        assert!(missing.body["review_token"].is_null());
        assert!(missing.body["blockers"].as_array().unwrap().iter().any(|blocker| blocker["code"] == "spec.function_runner_unavailable"));

        let missing_connection = missing.body["blockers"].as_array().unwrap().iter()
            .find(|b| b["connection"] == "inspect").unwrap();
        assert_eq!(missing_connection["code"], "function.binding_unavailable");
        assert_eq!(missing_connection["step_id"], "check");
        assert!(missing_connection["message"].as_str().unwrap().contains("inspect"));
        beat(1,"a","retired").await;
        let retired = f.request("POST",&prepare,Some(&f.token),&[("if-match",&etag)],json!({})).await;
        assert!(retired.body["review_token"].is_null());
        assert!(retired.body["blockers"].as_array().unwrap().iter().all(|blocker| blocker["code"] == "spec.function_image_retired"));

        let other_browser_user = f.member("Second administrator", Some("admin")).await;
        let other_email = "other-function-review@example.test";
        let revision = directory.snapshot(&f.org).await.unwrap().revision;
        directory.commit(DirectoryCommit {
            org_id: f.org.clone(), expected_revision: revision,
            mutations: vec![DirectoryMutation::BindVerifiedEmail {
                user_id: other_browser_user.clone(), email: other_email.into(),
            }],
        }).await.unwrap();
        directory.link_identity(&f.org, LinkRequest {
            user_id: other_browser_user, auth_user_id: "other-reviewer".into(),
            verified_email: other_email.into(), name: "Second administrator".into(),
            invitation: None, now_ms: now_ms(),
        }).await.unwrap();
        let browser_at = async |method: &str, path: &str, body: Value, fresh: bool, n:i64,etag:&String| {
            router.handle(Request {
                method:method.into(), path:path.into(), query:Default::default(),
                credential:Some(Credential::Session(ResolvedSession {
                    auth_user_id:if n == 929 { "other-reviewer" } else { "author" }.into(),
                    email:if n == 929 { other_email } else { email }.into(), email_verified:true, name:None,
                    picture_url:None, session_id:if fresh { "function-review-rotated" } else { "function-review-session" }.into(),
                    issued_at_ms: None, publication_session_id: fresh.then(|| "function-review-session".into()), expires_at_ms:now_ms()+60_000,
                    mfa_verified_at:fresh.then(now_ms),
                    mfa_method:fresh.then_some(runbook_api::session::MfaMethod::Passkey),
                    mfa_enrolled:Some(fresh || n == 928), principal:None, scopes:None,
                })),
                idempotency_key:Some(format!("confirm-{n}")), body,
                request_id:format!("req_{n:026}"), new_id:format!("{n:026}"),
                if_match:Some(if method == "PUT" { "\"publish-policy-0\"".into() } else { etag.clone() }),
                client_ip:None,
            }).await
        };
        let browser=async |method:&str,path:&str,body:Value,fresh:bool,n:i64| browser_at(method,path,body,fresh,n,&etag).await;
        let browser_review = async || browser("POST", &prepare, json!({}), false, 919).await;
        let confirm_with = async |token: &Value, n:i64| {
            browser("POST", &confirm, json!({"review_token":token}), false, n).await
        };
        beat(1,"a","available").await;
        if runbook_server::v06_formats_enabled() {
            let mut preview=source.clone();
            preview["metadata"]["id"]=json!("preview");
            preview["spec"]["triggers"]=json!({"slack":[{"id":"ask","app":"help","on":["direct_message"],"channels":"any","inputs":{"request_id":"${{ message.text }}"},"reply":"Received"}]});
            preview["spec"]["steps"]=json!([{"id":"group","steps":[source["spec"]["steps"][1],source["spec"]["steps"][0]]},{"id":"decide","approval":{"prompt":"Proceed?","options":["ship","hold"],"approvers":{"users":[f.user]}}}]);
            let book=f.call("POST",&format!("/v1/projects/{}/runbooks", f.project),&f.token,json!({"source":preview.to_string()})).await;
            assert_eq!(book.status,201,"{}",book.body);
            let rb=book.body["runbook_id"].as_str().unwrap();
            let etag=&book.headers["etag"];
            let start=browser_at("POST",&format!("/v1/runbooks/{rb}/test-runs"),json!({}),false,530,etag).await;
            assert_eq!(start.status,201,"{}",start.body);
            let exe=start.body["id"].as_str().unwrap();
            let mut drain=runbook_server::drain::Drainer::new(f.config.clone(),Default::default());
            drain.drain_once().await.unwrap();
            for suffix in ["","/document"] {
                let r=f.call("GET",&format!("/v1/executions/{exe}{suffix}"),&f.token,Value::Null).await;
                assert_eq!(r.status,200,"{suffix} {}",r.body);
            }
        }
        let reviewed = browser_review().await;
        assert!(reviewed.body["review_token"].is_string(),"{}",reviewed.body);
        let same_family = confirm_with(&reviewed.body["review_token"], 929).await;
        assert_eq!(same_family.body["code"], "function.review_stale", "{}", same_family.body);
        beat(1,"a","retired").await;
        let mfa_before_admission = confirm_with(&reviewed.body["review_token"], 928).await;
        assert_eq!(mfa_before_admission.body["code"], "auth.mfa_step_up", "{}", mfa_before_admission.body);
        beat(1,"b","available").await;
        let stale = confirm_with(&reviewed.body["review_token"], 920).await;
        assert_eq!((stale.status,stale.body["code"].as_str()), (409,Some("function.review_stale")));

        let reviewed = browser_review().await;
        assert!(reviewed.body["review_token"].is_string(),"{}",reviewed.body);
        beat(2,"b","available").await;
        let stale = confirm_with(&reviewed.body["review_token"], 921).await;
        assert_eq!((stale.status,stale.body["code"].as_str()), (409,Some("function.review_stale")));

        use runbook_core::credentials::{ActorKind, CredentialPrincipal, CredentialRecord, CredentialStore,
            Scope, TokenKind, encode_secret, secret_hash};
        use runbook_model::ProjectRole;
        let agent_pat = f.pat(&f.user, ActorKind::Agent, &[Scope::RunbooksPublish]).await;
        let other_pat = f.pat(&f.user, ActorKind::Human, &[Scope::RunbooksPublish]).await;
        let read_only = f.pat(&f.user, ActorKind::Human, &[Scope::RunbooksRead]).await;
        let inbox = format!("/v1/projects/{}/publish-proposals", f.project);
        let headless_review = async |pat: &str| {
            f.request("POST", &prepare, Some(pat), &[("if-match", &etag)], json!({})).await
        };
        let headless_confirm = async |pat: &str, token: &Value, key: &str| {
            f.request("POST", &confirm, Some(pat), &[("if-match", &etag), ("idempotency-key", key)],
                json!({"review_token":token})).await
        };
        let denied = headless_review(&read_only).await;
        assert_eq!((denied.status, denied.code()), (403, "auth.scope_missing"));
        let editor = f.member("Editor", Some("editor")).await;
        let editor_pat = f.pat(&editor, ActorKind::Human, &[Scope::RunbooksPublish]).await;
        let denied = headless_review(&editor_pat).await;
        assert_eq!((denied.status, denied.code()), (403, "function.publish_forbidden"));
        let agent_review = headless_review(&agent_pat).await;
        assert_eq!(agent_review.body["classification"], "destructive");
        assert_eq!(agent_review.body["disposition"], "proposal");
        let seal = &agent_review.body["review_token"];
        assert_eq!(confirm_with(seal, 930).await.body["code"], "function.review_stale");
        assert_eq!(headless_confirm(&other_pat, seal, "wrong-credential").await.code(), "function.review_stale");
        use runbook_core::notify::NotifyStore;
        runbook_store_postgres::PostgresNotify::new(f.config.database.clone())
            .save_slack_settings(&TenantScope {org_id:f.org.clone(),project_id:f.project.clone()},
                Some(runbook_core::slack::SlackTarget::Channel("C12345678".into()).stored()), None).await.unwrap();
        let proposed = headless_confirm(&agent_pat, seal, "proposal-key").await;
        assert_eq!(proposed.status, 202, "{}", proposed.body);
        let proposal_id = proposed.body["proposal_id"].as_str().unwrap();
        assert_eq!(proposed.body["review_url"], format!("https://runbooks.example/p/{}/publish-proposals/{proposal_id}", f.project));
        assert_eq!(headless_confirm(&agent_pat, seal, "proposal-key-2").await.body, proposed.body);
        use runbook_store_postgres::publish_proposals::{claim_slack, finish_slack, prune_reviews};
        let path = format!("{inbox}/{proposal_id}");
        let waiting=browser("GET","/v1/me/publication-reviews",Value::Null,false,3015).await;
        assert_eq!(waiting.status,200,"{}",waiting.body);
        let listed=waiting.body["items"].as_array().unwrap();
        assert_eq!(listed.len(),1,"{}",waiting.body);
        assert_eq!(listed[0]["proposal_id"],proposal_id);
        assert!(listed[0].get("review").is_none());
        assert!(listed[0].get("source").is_none());
        let denied=f.call("GET","/v1/me/publication-reviews",&agent_pat,Value::Null).await;
        assert_eq!(denied.status,403,"{}",denied.body);
        for attempt in 1..=3 {
            let mut intents = claim_slack(&store, 10).await.unwrap();
            assert_eq!(intents.len(), 1);
            let claim = intents.pop().unwrap();
            assert_eq!(claim.attempt, attempt);
            assert_eq!(claim.intent.review_url, proposed.body["review_url"].as_str().unwrap());
            let notification = serde_json::to_value(&claim.intent).unwrap();
            assert_eq!(notification["runbook"], "native-function");
            assert!(notification.get("review").is_none() && notification.get("credential").is_none());
            assert!(claim_slack(&store, 10).await.unwrap().is_empty(), "leased attempt");
            finish_slack(&store, &claim, false).await.unwrap();
            assert!(claim_slack(&store, 10).await.unwrap().is_empty(), "backoff or exhausted");
            f.sql().await.client().execute(
                "UPDATE runbook.publish_slack_intent SET next_attempt_at_ms=0 WHERE proposal_id=$1",
                &[&proposal_id],
            ).await.unwrap();
        }
        assert!(claim_slack(&store, 10).await.unwrap().is_empty(), "bounded attempts");
        let own = f.call("GET", &path, &agent_pat, Value::Null).await;
        assert_eq!(own.status, 200, "{}", own.body);
        assert_eq!(own.body["status"], "open");
        assert_eq!(own.body["slack_notification_failed"], true);
        assert_eq!(f.call("GET", &path, &other_pat, Value::Null).await.status, 404);
        let approve = format!("{path}/approve");
        let approval = json!({"review_digest":own.body["review_digest"]});
        assert_eq!(browser("POST", &approve, approval.clone(), false, 931).await.body["code"], "auth.mfa_step_up");
        assert_eq!(f.call("POST", &approve, &other_pat, approval.clone()).await.code(), "auth.browser_session_required");

        let withdraw = format!("{path}/withdraw");
        assert_eq!(f.call("POST", &withdraw, &other_pat, Value::Null).await.status, 404);
        let other_project = runbook_core::directory::ProjectRecord {
            id: "prj_00000000000000000000000999".parse().unwrap(),
            org_id: f.org.clone(), slug: "other-project".into(), title: "Other project".into(),
        };
        let directory = runbook_store_postgres::PostgresDirectory::new(f.config.database.clone());
        directory.commit(DirectoryCommit {
            org_id: f.org.clone(), expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
            mutations: vec![DirectoryMutation::CreateProject(other_project.clone())],
        }).await.unwrap();
        let foreign = format!("/v1/projects/{}/publish-proposals/{proposal_id}/withdraw", other_project.id);
        assert_eq!(f.call("POST", &foreign, &agent_pat, Value::Null).await.status, 404);
        let withdrawn = f.call("POST", &withdraw, &agent_pat, Value::Null).await;
        assert_eq!(withdrawn.body, json!({"status":"withdrawn"}));
        assert_eq!(f.call("POST", &withdraw, &agent_pat, Value::Null).await.body, withdrawn.body);
        assert_eq!(f.call("GET", &path, &agent_pat, Value::Null).await.body["status"], "withdrawn");
        let superseded = headless_confirm(&agent_pat, seal, "to-be-superseded").await;
        assert_eq!(superseded.status, 202, "{}", superseded.body);
        let superseded_id = superseded.body["proposal_id"].as_str().unwrap();
        let sent = claim_slack(&store, 10).await.unwrap().pop().unwrap();
        assert_eq!(sent.proposal_id, superseded_id);
        finish_slack(&store, &sent, true).await.unwrap();
        let remaining: i64 = f.sql().await.client().query_one(
            "SELECT count(*) FROM runbook.publish_slack_intent WHERE proposal_id=$1",
            &[&superseded_id],
        ).await.unwrap().get(0);
        assert_eq!(remaining, 0);

        let revoked_review = headless_review(&other_pat).await;
        let revoked_proposal = headless_confirm(&other_pat, &revoked_review.body["review_token"], "revoke-proposal").await;
        assert_eq!(revoked_proposal.status, 202, "{}", revoked_proposal.body);
        let superseded_path = format!("{inbox}/{superseded_id}");
        assert_eq!(f.call("GET", &superseded_path, &agent_pat, Value::Null).await.body["status"], "stale");
        let audit: String = f.sql().await.client().query_one(
            "SELECT details FROM runbook.git_audit WHERE proposal_id=$1 AND disposition='app_publish'
             AND action='proposal_superseded'",
            &[&superseded_id],
        ).await.unwrap().get(0);
        assert_eq!(serde_json::from_str::<Value>(&audit).unwrap()["stale_code"], "publish.proposal_superseded");
        let revoked = format!("{inbox}/{}", revoked_proposal.body["proposal_id"].as_str().unwrap());
        let revoked_detail = browser("GET", &revoked, Value::Null, false, 932).await;
        let credentials = runbook_store_postgres::PostgresCredentials::new(f.config.database.clone());
        let record = credentials.find_by_hash(&secret_hash(&other_pat)).await.unwrap().unwrap();
        credentials.revoke(&f.org, &record.id, now_ms()).await.unwrap();
        let revoked_approve = browser("POST", &format!("{revoked}/approve"),
            json!({"review_digest":revoked_detail.body["review_digest"]}), true, 933).await;
        assert_eq!(revoked_approve.body["code"], "publish.proposal_stale");

        let service = encode_secret(TokenKind::Service, [77; 32]);
        credentials.insert(CredentialRecord {
            id:format!("tok_{:026}", 77).parse().unwrap(), kind:TokenKind::Service, hash:secret_hash(&service),
            principal:CredentialPrincipal::Service { project_id:f.project.clone(), role:ProjectRole::Admin },
            org_id:f.org.clone(), scopes:[Scope::RunbooksPublish].into_iter().collect(),
            projects:Some([f.project.clone()].into_iter().collect()), expires_at:None,
            revoked_at:None, last_used_at:None,
        }).await.unwrap();
        let expiry_review = headless_review(&service).await;
        let expiring = headless_confirm(&service, &expiry_review.body["review_token"], "expire-proposal").await;
        assert_eq!(expiring.status, 202, "{}", expiring.body);
        let expiring_id = expiring.body["proposal_id"].as_str().unwrap();
        let sql = f.sql().await;
        sql.client().execute("UPDATE runbook.publish_proposal SET expires_at_ms=created_at_ms
            WHERE org_id=$1 AND project_id=$2 AND proposal_id=$3",
            &[&f.org.as_str(), &f.project.as_str(), &expiring_id]).await.unwrap();
        drop(sql);
        let expired_path = format!("{inbox}/{expiring_id}");
        let expired = f.call("GET", &expired_path, &service, Value::Null).await;
        assert_eq!(expired.body["status"], "expired");
        let closed = browser("POST", &format!("{expired_path}/reject"),
            json!({"review_digest":expired.body["review_digest"]}), true, 939).await;
        assert_eq!(closed.body["code"], "publish.proposal_closed");

        let oauth = async |path: &str, scopes: &str, body: Value, n: i64| {
            router.handle(Request {
                method:if path.contains("/publish-proposals/") { "GET" } else { "POST" }.into(), path:path.into(), query:Default::default(),
                credential:Some(Credential::Session(ResolvedSession {
                    auth_user_id:"author".into(), email:email.into(), email_verified:true,
                    name:None, picture_url:None, session_id:format!("oauth:fixture-access-{n}"),
                    issued_at_ms: None, publication_session_id:Some("fixture-consent".into()), expires_at_ms:now_ms()+60_000,
                    mfa_verified_at:None, mfa_method:None, mfa_enrolled:Some(false),
                    principal:None, scopes:Some(scopes.into()),
                })),
                idempotency_key:Some(format!("oauth-{n}")), body,
                request_id:format!("req_{n:026}"), new_id:format!("{n:026}"),
                if_match:Some(etag.clone()), client_ip:None,
            }).await
        };
        assert_eq!(oauth(&prepare, "runbooks:read", json!({}), 940).await.body["code"], "auth.scope_missing");
        let oauth_review = oauth(&prepare, "runbooks:publish", json!({}), 941).await;
        assert_eq!(oauth_review.body["disposition"], "proposal");
        let oauth_proposal = oauth(&confirm, "runbooks:publish",
            json!({"review_token":oauth_review.body["review_token"]}), 942).await;
        assert_eq!(oauth_proposal.status, 202, "{}", oauth_proposal.body);
        let reject_path = format!("{inbox}/{}", oauth_proposal.body["proposal_id"].as_str().unwrap());
        let detail = browser("GET", &reject_path, Value::Null, false, 943).await;
        let reject_body = json!({"review_digest":detail.body["review_digest"],"reason":"Do not widen this release"});
        let rejected = browser("POST", &format!("{reject_path}/reject"), reject_body.clone(), true, 944).await;
        assert_eq!(rejected.body, json!({"status":"rejected"}));
        assert_eq!(browser("POST", &format!("{reject_path}/reject"), reject_body, true, 944).await.body, rejected.body);
        let replay_payloads = f.sql().await.client().query(
            "SELECT payload FROM runbook.directory_request WHERE operation LIKE 'publish.proposal:%'
             OR operation LIKE 'function.publish:%'",
            &[],
        ).await.unwrap();
        assert!(!replay_payloads.is_empty());
        assert!(replay_payloads.iter().all(|row| {
            let payload: &str = row.get(0);
            let body = serde_json::from_str::<Value>(payload).unwrap();
            body.as_object().is_some_and(|fields| fields.len() == 1)
                && body["sha256"].as_str().is_some_and(|hash| hash.len() == 64)
        }));



        let submit_oauth = async |n: i64| {
            let reviewed = oauth(&prepare, "runbooks:publish", json!({}), n).await;
            let reply = oauth(&confirm, "runbooks:publish", json!({"review_token":reviewed.body["review_token"]}), n+1).await;
            assert_eq!(reply.status, 202, "{}", reply.body);
            format!("{inbox}/{}", reply.body["proposal_id"].as_str().unwrap())
        };
        let no_consent = submit_oauth(951).await;
        f.sql().await.client().execute("UPDATE auth.oauth_consent SET scopes='{}' WHERE id='fixture-consent'", &[]).await.unwrap();
        let stale = browser("POST", &format!("{no_consent}/approve"), approval.clone(), true, 953).await;
        assert_eq!(stale.body["reason_code"], "auth.invalid_credential");
        assert_eq!(browser("GET", &no_consent, Value::Null, false, 954).await.body["status"], "stale");
        f.sql().await.client().execute("UPDATE auth.oauth_consent SET scopes='{runbooks:publish}' WHERE id='fixture-consent'", &[]).await.unwrap();

        let retry_path = submit_oauth(955).await;
        let refreshed_owner = oauth(&retry_path, "runbooks:publish", Value::Null, 957).await;
        assert_eq!(refreshed_owner.body["status"], "open", "{}", refreshed_owner.body);
        let approve = format!("{retry_path}/approve");
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET last_heartbeat_at_ms=0",
            &[],
        ).await.unwrap();
        let unavailable = browser("POST", &approve, approval.clone(), true, 934).await;
        assert_eq!(unavailable.body["code"], "spec.function_runner_unavailable", "{}", unavailable.body);
        assert_eq!(oauth(&retry_path, "runbooks:publish", Value::Null, 958).await.body["status"], "open");
        beat(2, "b", "deprecated").await;
        // The core upgraded between review and approval. Only the private commitment changed.
        assert_eq!(f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_capability=jsonb_set(function_capability::jsonb,
                ARRAY['bindings',$1,'inspect','rules','_comparison'], '{\"version\":1}'::jsonb)::text WHERE id=$2",
            &[&f.project.as_str(), &reg.runner],
        ).await.unwrap(), 1);
        let (first, second) = tokio::join!(
            Box::pin(browser("POST", &approve, approval.clone(), true, 934)),
            Box::pin(browser("POST", &approve, approval.clone(), true, 935)),
        );
        assert!(matches!((first.status, second.status), (200,409) | (409,200)), "{} {}", first.body, second.body);
        let (winning_id, winning_body) = if first.status == 200 { (934, first.body) } else { (935, second.body) };
        assert_eq!(winning_body["status"], "approved");
        beat(2, "b", "available").await;
        assert_eq!(browser("POST", &approve, approval, true, winning_id).await.body, winning_body);
        assert_eq!(headless_confirm(&agent_pat, seal, "proposal-key").await.body, proposed.body);
        assert_eq!(headless_confirm(&agent_pat, &json!("other-seal"), "proposal-key").await.code(), "request.idempotency_key_reused");

        let reviewed = browser_review().await;
        assert!(reviewed.body["review_token"].is_string(),"{}",reviewed.body);
        let published = confirm_with(&reviewed.body["review_token"], 922).await;
        assert_eq!(published.status,201,"{}",published.body);
        assert_eq!(published.body["runbook_version_id"], winning_body["version"]["runbook_version_id"]);
        let rotated = browser("POST", &confirm, json!({"review_token":reviewed.body["review_token"]}), true, 922).await;
        assert_eq!(rotated.body, published.body, "the exact confirm replays across MFA rotation");
        let policy_path = format!("/v1/projects/{}/publish-policy", f.project);
        let policy_body = json!({"agent_publish":"non_widening"});
        assert_eq!(f.call("GET", &policy_path, &f.token, Value::Null).await.body["revision"], 0);
        assert_eq!(browser("PUT", &policy_path, policy_body.clone(), false, 936).await.body["code"], "auth.mfa_step_up");
        let changed = browser("PUT", &policy_path, policy_body.clone(), true, 937).await;
        assert_eq!(changed.status, 200, "{}", changed.body);
        assert_eq!(changed.body["revision"], 1);
        assert_eq!(browser("PUT", &policy_path, policy_body, true, 938).await.body["code"], "publish.policy_changed");
        let renewed = f.request("POST",&prepare,Some(&f.token),&[("if-match",&etag)],json!({})).await;
        assert_eq!(renewed.body["disposition"], "direct");
        let limited_pat = f.pat(&f.user, ActorKind::Agent, &[Scope::RunbooksPublish]).await;
        let limited_review = headless_review(&limited_pat).await;
        let limited_record = credentials.find_by_hash(&secret_hash(&limited_pat)).await.unwrap().unwrap();
        let key = format!("publish-review:{}:token:{}", f.org, limited_record.id);
        for _ in 1..30 {
            let result = runbook_store_postgres::rate_limit_hit(
                &f.config.database, &key, 60_000, 30, std::time::Duration::from_secs(2),
            ).await.unwrap();
            assert!(result.is_ok());
        }
        let limited = headless_confirm(&limited_pat, &limited_review.body["review_token"], "limited-confirm").await;
        assert_eq!(limited.code(), "publish.rate_limited", "{}", limited.body);
        let no_op = headless_confirm(&f.token, &renewed.body["review_token"], "noop-function-publish").await;
        assert_eq!(no_op.status, 201, "{}", no_op.body);
        assert_eq!(no_op.body["runbook_version_id"], published.body["runbook_version_id"]);
        let comparison = &renewed.body["functions"][1];
        assert_eq!(comparison["before"]["connections"]["inspect"]["rules"]["request_policy"]["routes"][0]["id"], "read");
        assert_eq!(comparison["before"]["connections"], comparison["after"]["connections"]);

        // Repeat a real file push after the built-in image rotates. Only the
        // environment update should appear in the second reach review.
        let script = "/* runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n*/\nconsole.log(JSON.stringify({outputs:{}}));";
        let push=async || f.call("POST",&format!("/v1/projects/{}/functions",f.project),&f.token,
            json!({"path":"functions/measure.ts","source":script})).await;
        assert_eq!(push().await.status,201);
        let source=json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"push-check","title":"Push check"},
            "spec":{"functions":{"measure":"./functions/measure.ts"},
                "steps":[{"id":"measure","environment":"tools","run":{"function":"measure","runtime":"node@26"}}]}});
        let file=f.call("POST",&format!("/v1/projects/{}/runbooks",f.project),&f.token,json!({"source":source.to_string()})).await;
        assert_eq!(file.status,201,"{}",file.body);
        let path=format!("/v1/runbooks/{}/publish-review",file.body["runbook_id"].as_str().unwrap());
        let review=async |n|browser_at("POST",&path,json!({}),false,n,&file.headers["etag"]).await;
        let first=review(3011).await;
        assert!(first.body["review_token"].is_string(),"{}",first.body);
        let result=browser_at("POST",&format!("{path}/confirm"),json!({"review_token":first.body["review_token"]}),true,3012,&file.headers["etag"]).await;
        assert_eq!(result.status,201,"{}",result.body);
        assert_eq!(review(3013).await.body["reasons"],json!([]));
        beat(3,"c","available").await;
        let repeated=push().await;
        assert!((200..300).contains(&repeated.status),"{}",repeated.body);
        let update=review(3014).await;
        assert_eq!(update.body["reasons"][0]["code"],"function.environment_updated","{}",update.body);
        assert_eq!(update.body["reasons"].as_array().unwrap().len(),1);
        assert_eq!(update.body["disposition"],"direct");
        beat(2,"b","available").await;

        let find_step = |view: Value, node: &str| {
            view["steps"].as_array().unwrap().iter().find(|step| step["path"] == node)
                .unwrap_or_else(|| panic!("missing {node}: {view}"))["id"].as_str().unwrap().to_owned()
        };
        let native_claim = async |step: &str, name: &str| {
            // Model the runner's periodic heartbeat while the fixture waits for claim expiry.
            beat(2, "b", "available").await;
            f.call("POST", &format!("/v1/step-runs/{step}/claim"), &reg.claim,
                json!({"session_id":name,"actor":{"kind":"agent","agent_name":name},"function_protocol_version":1})).await
        };
        let report_success = async |step: &str, claim: &Value, function: bool, outputs: Value| {
            let mut body = json!({"step_run_id":step,"claim":claim,"status":"succeeded","outputs":outputs,"logs":[],"evidence":[]});
            if function {
                body["function"] = json!({"protocol_version":1,"exit_code":0});
                body["cost"] = json!({"compute_usd":0});
            }
            f.call("POST", &format!("/v1/step-runs/{step}/report"), &reg.claim, body).await
        };
        let runs = format!("/v1/projects/{}/functions/measure/runs",f.project);
        let mut ids=vec![];
        for n in 0..2 {
            let run=f.start(&f.token,"push-check").await;
            let step = find_step(execution(f,&run).await,"measure");
            let claimed=native_claim(&step,"library").await;
            assert_eq!(claimed.status,200,"{}",claimed.body);
            let report = f.call("POST",&format!("/v1/step-runs/{step}/report"),&reg.claim,
                json!({"step_run_id":step,"claim":claimed.body,"status":if n==0 {"succeeded"}else{"failed"},
                "outputs":{},"logs":["password=hunter2"],"function":{"protocol_version":1,"exit_code":n}})).await;
            assert_eq!(report.status,200,"{}",report.body);
            ids.push(run);
        }
        let page=f.call("GET",&format!("{runs}?limit=1&range=24h&runbook=push-check&version=1"),&f.token,Value::Null).await;
        assert_eq!(page.status,200,"{}",page.body);
        let row=&page.body["items"][0];
        assert_eq!(row["execution_id"],ids[1]);
        assert_eq!(row["exit_code"],1);
        assert!(row["duration_ms"].is_number());
        assert_eq!(page.body["metrics"][0]["runs"],2);
        assert_eq!(page.body["metrics"][0]["failure_rate"],0.5);
        let cursor=page.body["next_cursor"].as_str().unwrap();
        let older=f.call("GET",&format!("{runs}?cursor={cursor}"),&f.token,Value::Null).await;
        assert_eq!(older.body["items"][0]["exit_code"],0,"{}",older.body);
        let detail_path=format!("{runs}/{}",row["id"].as_str().unwrap());
        let detail=f.call("GET",&detail_path,&f.token,Value::Null).await;
        assert_eq!(detail.body["inputs"],json!({}),"{}",detail.body);
        assert!(!detail.body.to_string().contains("hunter2"));
        assert_eq!(detail.body["logs"].as_array().unwrap().len(),1);
        // The same step inside a loop and a foreach is still this function's run.
        let sql=f.sql().await;
        for (from,to) in [("measure","again#2.measure"),("again#2.measure","each[\\\"a\\\"].measure"),("each[\\\"a\\\"].measure","measure")] {
            let changed=sql.client().execute("UPDATE runbook.execution SET projection=replace(projection,$2,$3) WHERE execution_id=$1",
                &[&ids[1],&format!("\"path\":\"{from}\""),&format!("\"path\":\"{to}\"")]).await.unwrap();
            assert_eq!(changed,1);
            let nested=f.call("GET",&format!("{runs}?limit=1"),&f.token,Value::Null).await;
            assert_eq!(nested.body["items"][0]["execution_id"],ids[1],"{to}: {}",nested.body);
            assert_eq!(nested.body["items"][0]["step"],to.replace("\\\"","\""));
        }
        let catalog=f.pat(&f.user,runbook_core::credentials::ActorKind::Human,&[runbook_core::credentials::Scope::RunbooksRead]).await;
        for path in [&runs,&detail_path] {
            let denied=f.call("GET",path,&catalog,Value::Null).await;
            assert_eq!(denied.status,403);
            assert!(!denied.body.to_string().contains("push-check"));
        }
        let bad_filter=f.call("GET",&format!("{runs}?limit=101"),&f.token,Value::Null).await;
        assert_eq!(bad_filter.status,400);
        let old_run=f.start(&f.token,"push-check").await;
        let old_step=find_step(execution(f,&old_run).await,"measure");
        let old_claim=native_claim(&old_step,"old-runner").await;
        let old_report=f.call("POST",&format!("/v1/step-runs/{old_step}/report"),&reg.claim,
            json!({"step_run_id":old_step,"claim":old_claim.body,"status":"succeeded","outputs":{},
                "logs":[],"evidence":[],"function":{"protocol_version":1}})).await;
        assert_eq!(old_report.status,200,"{}",old_report.body);
        let successes=f.call("GET",&format!("{runs}?status=succeeded"),&f.token,Value::Null).await;
        assert_eq!(successes.body["items"][0]["exit_code"],Value::Null);
        assert_eq!(successes.body["metrics"][0]["exit_codes"],json!({"0":1,"unknown":1}));
        use runbook_core::retention::RunStore;
        store.delete_execution(&ids[1].parse().unwrap(),"remove function evidence").await.unwrap();
        let expired=f.call("GET",&detail_path,&f.token,Value::Null).await;
        assert_eq!(expired.status,410,"{}",expired.body);
        assert_eq!(expired.code(),"execution.history_expired");
        let after=f.call("GET",&format!("{runs}?status=failed"),&f.token,Value::Null).await;
        assert_eq!(after.body["metrics"],json!([]));
        let choose = async |exe: &str, option: &str| {
            for (node, function) in [("measure", true), ("investigate", false)] {
                let sr = find_step(execution(f, exe).await, node);
                let claimed = native_claim(&sr, node).await;
                assert_eq!(claimed.status,200,"{}",claimed.body);
                let reported = report_success(&sr,&claimed.body,function,json!({})).await;
                assert_eq!(reported.status,200,"{}",reported.body);
            }
            let gate = find_step(execution(f, exe).await, "gate");
            let decision = f.call("POST", &format!("/v1/step-runs/{gate}/decisions"), &f.token,
                json!({"option":option})).await;
            assert_eq!(decision.status, 200, "{}", decision.body);
            find_step(execution(f, exe).await, "check")
        };
        let webhook = async |key: &str| {
            let reply = f.call("POST", &format!("/v1/projects/{}/runbooks/native-function/triggers/alert", f.project),
                &f.token, json!({"request_id":key})).await;
            assert!(matches!(reply.status,200 | 201),"{}",reply.body);
            let execution_id = reply.body["execution"]["id"].as_str().unwrap();
            tokio::time::timeout(std::time::Duration::from_secs(15), async {
                loop {
                    f.drain().await;
                    if execution(f, execution_id).await["status"] != "queued" {
                        break;
                    }
                    tokio::time::sleep(std::time::Duration::from_millis(50)).await;
                }
            }).await.expect("inbound webhook source stays queued");
            execution_id.to_owned()
        };
        // Capacity waits have no lease to expire, and the next claim can
        // run as soon as the previous one commits its report.
        f.sql().await.client().batch_execute("INSERT INTO runbook.function_capacity VALUES ('','',1)").await.unwrap();
        let left=webhook("capacity-a").await;
        let right=webhook("capacity-b").await;
        let holder=find_step(execution(f,&left).await,"measure");
        let waiter=find_step(execution(f,&right).await,"measure");
        let claim_holder=async || f.request("POST",&format!("/v1/step-runs/{holder}/claim"),Some(&reg.claim),
            &[("idempotency-key","capacity-holder")],json!({"session_id":"capacity-holder","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        let held=claim_holder().await;
        assert_eq!(claim_holder().await.body,held.body);
        assert_eq!(held.status,200,"{}",held.body);
        assert_eq!(native_claim(&waiter,"capacity-wait").await.code(),"function.capacity");
        assert_eq!(event_count(f,&right,"StepClaimed").await,0);
        assert_eq!(event_count(f,&right,"StepWaiting").await,1);
        assert_eq!(report_success(&holder,&held.body,true,json!({})).await.status,200);
        let resumed=native_claim(&waiter,"capacity-resume").await;
        assert_eq!(resumed.status,200,"{}",resumed.body);
        assert_eq!(report_success(&waiter,&resumed.body,true,json!({})).await.status,200);
        f.sql().await.client().batch_execute("DELETE FROM runbook.function_capacity").await.unwrap();
        // The environment can vanish between admission and sandbox creation.
        // The same claim may still report failure, but never success.
        let retired_run = webhook("retired").await;
        let retired_step = find_step(execution(f, &retired_run).await, "measure");
        let claimed = native_claim(&retired_step, "retired").await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        beat(2, "b", "retired").await;
        let success = report_success(&retired_step, &claimed.body, true, json!({})).await;
        assert_eq!(success.code(), "spec.function_image_retired");
        let failed = f.call("POST", &format!("/v1/step-runs/{retired_step}/report"), &reg.claim,
            json!({"step_run_id":retired_step,"claim":claimed.body,"status":"failed","outputs":{},
                "logs":[],"evidence":[],"function":{"protocol_version":1,"failure":"environment_retired"}})).await;
        assert_eq!(failed.status, 200, "{}", failed.body);
        let retired = &execution(f, &retired_run).await["steps"][0];
        assert_eq!(retired["status"], "failed");
        assert_eq!(retired["summary"], "Function Environment builtin:tools-node version 2 is no longer available.");
        beat(2, "b", "available").await;
        // A version already absent at poll time must reach claim admission
        // to fail terminally without a lease, grant or sandbox.
        let removed_run = webhook("removed").await;
        let removed_step = find_step(execution(f, &removed_run).await, "measure");
        beat(2, "b", "retired").await;
        let explicit = f.call("GET", &format!("/v1/runner-installs/{}/ready?group={}&function_protocol_version=1", reg.install,reg.group),
            &reg.directory, Value::Null).await;
        assert!(explicit.body["items"].as_array().unwrap().iter().any(|item| item["step_run_id"] == removed_step));
        beat(3, "c", "available").await;
        let transient = f.call("GET", &format!("/v1/runner-installs/{}/ready?group={}&function_protocol_version=1", reg.install,reg.group),
            &reg.directory, Value::Null).await;
        assert!(!transient.body["items"].as_array().unwrap().iter().any(|item| item["step_run_id"] == removed_step));
        let deferred = f.call("POST", &format!("/v1/step-runs/{removed_step}/claim"), &reg.claim,
            json!({"session_id":"transient","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        assert_eq!(deferred.code(), "spec.function_runner_unavailable");
        assert_eq!(execution(f, &removed_run).await["steps"][0]["status"], "ready");
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_catalog_since_ms=function_seen_at_ms-61000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        beat(3, "c", "available").await;
        f.sql().await.client().execute(
            "INSERT INTO runbook.runner_runners
             (id,install_id,group_id,org_id,name,version,claim_token_hash,status,created_at_ms,last_heartbeat_at_ms)
             SELECT 'rn_00000000000000000000000009', install_id,group_id,org_id,'gone',version,'gone','offline',
                    last_heartbeat_at_ms-700000,last_heartbeat_at_ms-601000 FROM runbook.runner_runners WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let ready = f.call("GET", &format!("/v1/runner-installs/{}/ready?group={}&function_protocol_version=1", reg.install,reg.group),
            &reg.directory, Value::Null).await;
        assert!(ready.body["items"].as_array().unwrap().iter().any(|item| item["step_run_id"] == removed_step));
        let refused = f.call("POST", &format!("/v1/step-runs/{removed_step}/claim"), &reg.claim,
            json!({"session_id":"removed","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        assert_eq!(refused.code(), "spec.function_image_retired", "{}", refused.body);
        let removed = &execution(f, &removed_run).await["steps"][0];
        assert_eq!(removed["status"], "failed");
        assert_eq!(removed["summary"], retired["summary"]);
        assert_eq!(event_count(f, &removed_run, "StepClaimed").await, 0);
        beat(2, "b", "available").await;
        let exe = webhook("normal").await;
        assert_eq!(webhook("normal").await, exe);
        let step = choose(&exe, "ship").await;
        let run_view = execution(f, &exe).await;
        assert_eq!(run_view["steps"][3]["function"]["environment"], json!({
            "environment_id":"builtin:tools-node","environment_version":2,"profile":"node@26",
            "release":release,"image_digest":digest
        }));
        let old_runner = f.call("POST",&format!("/v1/step-runs/{step}/claim"),&reg.claim,
            json!({"session_id":"old","actor":{"kind":"agent","agent_name":"old-worker"}})).await;
        assert_eq!(old_runner.code(),"claim.function_protocol_required");
        let new_runner = f.call("POST",&format!("/v1/step-runs/{step}/claim"),&reg.claim,
            json!({"session_id":"new","actor":{"kind":"agent","agent_name":"new-worker"},"function_protocol_version":1})).await;
        assert_eq!(new_runner.status,200,"{}",new_runner.body);
        let second = f.start(&f.token,id).await;
        let waiting_step = choose(&second, "ship").await;
        let waiting = native_claim(&waiting_step, "waiting").await;
        assert_eq!(waiting.code(), "receipt.waiting", "{}", waiting.body);
        assert_eq!(execution(f, &second).await["steps"][3]["status"], "ready");
        let artifact = f.call("GET",&format!("/v1/step-runs/{step}/function-artifact?claim_id={}&generation={}",
            new_runner.body["id"].as_str().unwrap(),new_runner.body["generation"]),&reg.claim, Value::Null).await;
        assert_eq!(artifact.status,200,"{}",artifact.body);
        assert_eq!(artifact.body["source"],reply_script);
        assert!(artifact.body["operation"]["reference"].is_string());
        // A cold sandbox can outlast the installation advertisement while
        // the worker continues heartbeating this exact claim.
        let grant_path = format!("/v1/step-runs/{step}/grants");
        let cap_request = json!({"kind":"capability","claim_id":new_runner.body["id"],
            "generation":new_runner.body["generation"],"runner_id":reg.runner});
        let mut credential = cap_request.clone();
        credential["kind"] = json!("credential");
        credential["credential_id"] = json!("credential-inspect");
        credential["credential_version"] = json!(1);
        credential["delivery"] = json!("proxy");
        // A restarted installation can reach core before its first successful probe.
        let partial_beat = async || {
            let incomplete = f.call("POST", &format!("/v1/runner-installs/{}/heartbeat",reg.install), &reg.directory,
                json!({"runners":[{"id":reg.runner,"status":"ready","capacity":1,"running":1}]})).await;
            assert_eq!(incomplete.status,204);
        };
        partial_beat().await;
        let initial = f.call("POST", &grant_path, &reg.release, credential.clone()).await;
        assert_eq!(initial.status, 200, "{}", initial.body);
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET last_heartbeat_at_ms=last_heartbeat_at_ms-120000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let dispatch = f.call("POST", &grant_path, &reg.release, cap_request.clone()).await;
        assert_eq!(dispatch.status, 200, "{}", dispatch.body);
        let heartbeat = f.call("POST", &format!("/v1/step-runs/{step}/heartbeat"), &reg.claim,
            json!({"claim":new_runner.body})).await;
        assert_eq!(heartbeat.status, 200, "{}", heartbeat.body);
        // A partitioned runner-api can no longer probe this worker. Its
        // independent lease is still live even after core marks it offline.
        let missed = f.call("POST", &format!("/v1/runner-installs/{}/heartbeat", reg.install), &reg.directory,
            json!({"runners":[{"id":reg.runner,"status":"offline","capacity":1,"running":1}]})).await;
        assert_eq!(missed.status, 204);
        let renewed = f.call("POST", &grant_path, &reg.release, credential).await;
        let status = f.call("GET", &format!("/v1/orgs/{}/runner", f.org), &reg.admin, Value::Null).await;
        assert_eq!(status.body["runners"][0]["status"], "offline");
        assert_eq!(renewed.status, 200, "{}", renewed.body);
        assert_eq!(event_count(f, &exe, "CredentialReleased").await, 1);
        let mut stale = cap_request.clone();
        stale["generation"] = json!(99);
        assert_ne!(f.call("POST", &grant_path, &reg.release, stale).await.status, 200);
        let send_path = format!("/v1/step-runs/{step}/function-receipt/send");
        let send_body = json!({"claim":new_runner.body,"connection":"mutate","route":"destructive",
            "request_fingerprint":"a".repeat(64)});
        // A successful directory read can withdraw the binding even while
        // the worker's function probe fails and the claim is heartbeating.
        let withdrawn = f.call("POST",&format!("/v1/runner-installs/{}/heartbeat",reg.install), &reg.directory,
            json!({"runners":[{"id":reg.runner,"status":"ready","capacity":1,"running":1,
                "function_restrictions":{"bindings":{}}}]})).await;
        assert_eq!(withdrawn.status,204);
        assert_eq!(f.call("POST", &grant_path, &reg.release, cap_request.clone()).await.code(),"function.binding_changed");
        beat(2, "b", "available").await;
        // Partial beats cannot refresh the function observation indefinitely,
        // even while both the general heartbeat and the lease are current.
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_seen_at_ms=function_seen_at_ms-601000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        partial_beat().await;
        let expired = f.call("POST", &grant_path, &reg.release, cap_request.clone()).await;
        assert_eq!(expired.code(), "spec.function_runner_unavailable", "{}", expired.body);
        beat(2, "b", "narrowed").await;
        assert_eq!(f.call("POST", &grant_path, &reg.release, cap_request).await.code(), "function.binding_changed");
        let narrowed = f.call("POST", &send_path, &reg.release, send_body.clone()).await;
        assert_eq!(narrowed.code(), "function.binding_changed", "{}", narrowed.body);
        beat(2, "b", "available").await;
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_seen_at_ms=function_seen_at_ms-120000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let sent = f.call("POST", &send_path, &reg.release, send_body).await;
        assert_eq!(sent.status, 200, "{}", sent.body);
        let confirm_path = format!("/v1/step-runs/{step}/function-receipt/confirm");
        let confirmation = json!({"claim":new_runner.body,"exchange_id":sent.body["exchange_id"],"provider_ref":"test-operation"});
        let recorded = f.call("POST", &confirm_path, &reg.release, confirmation.clone()).await;
        assert_eq!(recorded.status, 200, "{}", recorded.body);
        let replay = f.call("POST", &confirm_path, &reg.release, confirmation.clone()).await;
        assert_eq!(replay.status, 200, "{}", replay.body);
        let mut changed = confirmation;
        changed["provider_ref"] = json!("unrelated-operation");
        assert_eq!(f.call("POST", &confirm_path, &reg.release, changed).await.status, 409);
        let report = f.call("POST", &format!("/v1/step-runs/{step}/report"), &reg.claim,
            json!({"step_run_id":step, "claim":new_runner.body, "status":"succeeded",
                "outputs":{},"summary":"","logs":[],"evidence":[],
                "function":{"protocol_version":1,"exit_code":0}})).await;
        assert_eq!(report.status,200,"{}",report.body);
        let revoked = f.call("POST", &format!("{grant_path}/revoked"), &reg.release,
            json!({"credential_id":"credential-inspect","reason":"claim.ended"})).await;
        assert_eq!(revoked.status, 204, "{}", revoked.body);
        assert_eq!(event_count(f, &exe, "CredentialRevoked").await, 1);
        let receipts = f.call("GET",&format!("/v1/projects/{}/function-receipts",f.project), &f.token, Value::Null).await;
        assert_eq!(receipts.status,200,"{}",receipts.body);
        assert_eq!(receipts.body["items"][0]["state"],"completed");
        beat(2, "b", "available").await;
        let step = waiting_step;
        let replayed = f.call("POST",&format!("/v1/step-runs/{step}/claim"),&reg.claim,
            json!({"session_id":"replay","actor":{"kind":"agent","agent_name":"replay-worker"},"function_protocol_version":1})).await;
        assert_eq!(replayed.code(),"receipt.replayed","{}",replayed.body);
        let view = execution(f,&second).await;
        assert_eq!(view["steps"][3]["status"],"succeeded");

        // The native function reported zero and the agent omitted cost.
        // Recreate an old worker's same-sequence facts and empty queue.
        let refresh = async || runbook_store_postgres::analytics::refresh(&f.config.database,None,100).await.unwrap();
        refresh().await;
        let db = f.sql().await;
        let sql = db.client();
        for marker in ["NULL", "sequence-1"] {
            sql.batch_execute(&format!("UPDATE runbook.analytics_run SET membership_sequence={marker};
                DELETE FROM runbook.analytics_cost; DELETE FROM runbook.analytics_due")).await.unwrap();
            assert!(refresh().await.refreshed > 0);
            let rows = sql.query("SELECT step_id,runner_group_id,agent_id,model_micro_usd+compute_micro_usd
                FROM runbook.analytics_cost WHERE execution_id=$1 ORDER BY step_id",&[&second]).await.unwrap();
            assert_eq!(rows.len(),2);
            assert_eq!(rows[0].get::<_,String>(2),"agt_1");
            assert_eq!(rows[1].get::<_,String>(0),"measure");
            for row in rows {
                assert_eq!(row.get::<_,String>(1),reg.group);
                assert_eq!(row.get::<_,i64>(3),0);
            }
        }
        drop(db);

        // A new claimant cannot resolve the original owner's unknown outcome.
        let saved: String = f.sql().await.client().query_one(
            "SELECT body FROM runbook.operation_receipt WHERE runbook_id=$1", &[&id]).await.unwrap().get(0);
        for (code, change) in [
            ("receipt.result_expired", json!({"expires_at_ms":null})),
            ("receipt.outcome_unknown", json!({"state":"outcome_unknown","expires_at_ms":null})),
        ] {
            f.sql().await.client().execute("UPDATE runbook.operation_receipt
                SET body=($1::text::jsonb || $2::text::jsonb)::text WHERE runbook_id=$3",
                &[&saved,&change.to_string(),&id]).await.unwrap();
            let rejected = f.start(&f.token,id).await;
            let step = choose(&rejected,"ship").await;
            let refused = native_claim(&step,"refused").await;
            assert_eq!(refused.code(),code,"{}",refused.body);
            let view = execution(f,&rejected).await;
            assert_eq!(view["steps"][3]["status"],"failed");
            assert!(view["steps"][3]["summary"].as_str().unwrap().starts_with(code));
        }
        f.sql().await.client().execute("UPDATE runbook.operation_receipt SET body=$1 WHERE runbook_id=$2",
            &[&saved,&id]).await.unwrap();

        // Simulate a receipt saved by an earlier version of this function.
        let original: String = f.sql().await.client().query_one(
            "UPDATE runbook.operation_receipt SET body=jsonb_set(body::jsonb,'{fingerprint}',$1::text::jsonb)::text
             WHERE runbook_id=$2 RETURNING body", &[&json!(vec![0;32]).to_string(), &id]).await.unwrap().get(0);
        let conflict = f.start(&f.token, id).await;
        let step = choose(&conflict, "ship").await;
        let refused = native_claim(&step, "different-work").await;
        assert_eq!(refused.code(), "receipt.fingerprint_conflict", "{}", refused.body);
        let view = execution(f, &conflict).await;
        let failed = &view["steps"][3];
        assert_eq!(failed["status"], "failed", "{failed}");
        assert_eq!(failed["attempt"],1);
        assert!(failed["claim"].is_null());
        assert_eq!(event_count(f, &conflict, "StepClaimed").await, 2);
        assert_eq!(event_count(f, &conflict, "FunctionSendStarted").await, 0);
        assert!(failed["summary"].as_str().unwrap().starts_with(
            "receipt.fingerprint_conflict: Key already used for different work. Start a new run"));
        let log = f.call("GET", &format!("/v1/step-runs/{step}/logs"), &f.token, Value::Null).await;
        assert_eq!(log.body["lines"][0]["line"], failed["summary"], "{}", log.body);
        assert_eq!(f.sql().await.client().query_one(
            "SELECT body FROM runbook.operation_receipt WHERE runbook_id=$1", &[&id]).await.unwrap().get::<_,String>(0), original);

        let held = f.start(&f.token, id).await;
        let step = choose(&held, "hold").await;
        let denied = f.call("POST", &format!("/v1/step-runs/{step}/claim"), &reg.claim,
            json!({"session_id":"held","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        assert_eq!(denied.code(), "claim.approval_missing", "{}", denied.body);

        let release = async |step: &str, claim: &Value| {
            let reply = f.call("POST", &format!("/v1/step-runs/{step}/release"), &reg.claim, json!({"claim":claim})).await;
            assert_eq!(reply.status,200,"{}",reply.body);
        };
        // A claim lost before any send is retaken, up to the per-attempt
        // bound; the next claim then fails the step at once.
        let capped_exe = webhook("claim-limit").await;
        let capped_step = choose(&capped_exe, "ship").await;
        for n in 0..runbook_core::grants::FUNCTION_CLAIMS_PER_ATTEMPT {
            let lost = native_claim(&capped_step, &format!("lost-{n}")).await;
            assert_eq!(lost.status, 200, "{}", lost.body);
            release(&capped_step, &lost.body).await;
        }
        let blocked = native_claim(&capped_step, "claim-limit").await;
        assert_eq!(blocked.code(), "function.claim_limit", "{}", blocked.body);
        let capped_view = execution(f, &capped_exe).await;
        assert_eq!(capped_view["steps"][3]["status"], "failed", "{capped_view}");
        assert!(capped_view["steps"][3]["summary"].as_str().unwrap()
            .starts_with("function.claim_limit: "), "{capped_view}");

        // Exit 75 crosses the API as FunctionTransientReported: the step is
        // retried after its backoff, and the new attempt has a deadline its
        // capability is granted against. A transient failure the
        // worker reports without exit 75 is not the author's and is final.
        let transient_exe = webhook("transient").await;
        let measure = find_step(execution(f, &transient_exe).await, "measure");
        let transient_report = |claim: &Value, function: Value| json!({"step_run_id":measure,"claim":claim,
            "status":"failed","summary":"try later","outputs":{},"logs":[],"evidence":[],"function":function});
        let first = native_claim(&measure, "transient-1").await;
        assert_eq!(first.status, 200, "{}", first.body);
        let reported = f.call("POST", &format!("/v1/step-runs/{measure}/report"), &reg.claim, transient_report(&first.body,
            json!({"protocol_version":1,"failure":"transient","exit_code":75}))).await;
        assert_eq!(reported.status, 200, "{}", reported.body);
        assert_eq!(execution(f, &transient_exe).await["steps"][0]["status"], "waiting");
        tokio::time::sleep(std::time::Duration::from_millis(1_100)).await;
        f.drain().await;
        let retried = &execution(f, &transient_exe).await["steps"][0];
        assert_eq!((&retried["status"], &retried["attempt"]), (&json!("ready"), &json!(2)), "{retried}");
        let second = native_claim(&measure, "transient-2").await;
        assert_eq!(second.status, 200, "{}", second.body);
        let granted = f.call("POST", &format!("/v1/step-runs/{measure}/grants"), &reg.release,
            json!({"kind":"capability","claim_id":second.body["id"],"generation":second.body["generation"],
                "runner_id":reg.runner})).await;
        assert_eq!(granted.status, 200, "{}", granted.body);
        let platform = f.call("POST", &format!("/v1/step-runs/{measure}/report"), &reg.claim, transient_report(&second.body,
            json!({"protocol_version":1,"failure":"transient"}))).await;
        assert_eq!(platform.status, 200, "{}", platform.body);
        let ended = &execution(f, &transient_exe).await["steps"][0];
        assert_eq!((&ended["status"], &ended["attempt"]), (&json!("failed"), &json!(2)), "{ended}");
        let send = async |step: &str, claim: &Value| {
            f.call("POST", &format!("/v1/step-runs/{step}/function-receipt/send"), &reg.release,
                json!({"claim":claim,"connection":"mutate","route":"destructive",
                    "request_fingerprint":"a".repeat(64)})).await
        };
        // A reserved operation that never sent, and one the operator cleared,
        // must both transfer to a fresh run under the same authored key.
        let continue_write = async |exe: &str, step: &str, claim: &Value| {
            let failed = f.call("POST", &format!("/v1/step-runs/{step}/report"), &reg.claim,
                json!({"step_run_id":step,"claim":claim,"status":"failed","outputs":{},
                    "logs":[],"evidence":[],"function":{"protocol_version":1,"failure":"process_exit"}})).await;
            assert_eq!(failed.status,200,"{}",failed.body);
            let preview = f.call("GET",&format!("/v1/executions/{exe}/continuation"), &f.token, Value::Null).await;
            assert_eq!(preview.status,200,"{}",preview.body);
            assert_eq!(preview.body["repeat_writes"],json!(["check"]));
            let continued = f.call("POST",&format!("/v1/executions/{exe}/continue"), &f.token,
                json!({"source_sequence":preview.body["source_sequence"]})).await;
            assert_eq!(continued.status,201,"{}",continued.body);
            let next = continued.body["id"].as_str().unwrap();
            f.drain().await;
            let gate = find_step(execution(f,next).await,"gate");
            let decision = f.call("POST",&format!("/v1/step-runs/{gate}/decisions"),&f.token,
                json!({"option":"ship"})).await;
            assert_eq!(decision.status,200,"{}",decision.body);
            let retry = find_step(execution(f,next).await,"check");
            let writer = native_claim(&retry,"continued-write").await;
            assert_eq!(writer.status,200,"{}",writer.body);
            let exchange = send(&retry,&writer.body).await;
            assert_eq!(exchange.status,200,"{}",exchange.body);
            assert_eq!(send(&retry,&writer.body).await.status,409);
            assert_eq!(event_count(f,next,"FunctionSendStarted").await,1);
            let confirmed = f.call("POST",&format!("/v1/step-runs/{retry}/function-receipt/confirm"),&reg.release,
                json!({"claim":writer.body,"exchange_id":exchange.body["exchange_id"],"provider_ref":"incident-channel:1234.6"})).await;
            assert_eq!(confirmed.status,200,"{}",confirmed.body);
            let done = report_success(&retry,&writer.body,true,json!({"message_ref":"incident-channel:1234.6"})).await;
            assert_eq!(done.status,200,"{}",done.body);
            assert_eq!(execution(f,next).await["status"],"succeeded");
        };
        if runbook_server::v06_formats_enabled() {
            let exe = webhook("never-sent").await;
            let step = choose(&exe,"ship").await;
            let writer = native_claim(&step,"reserved").await;
            assert_eq!(writer.status,200,"{}",writer.body);
            continue_write(&exe,&step,&writer.body).await;
            assert_eq!(event_count(f,&exe,"FunctionSendStarted").await,0);
        }
        for (index, applied) in [true, false].into_iter().enumerate() {
            let crash_exe = webhook(if applied { "ambiguous" } else { "verified-absent" }).await;
            let crash_step = choose(&crash_exe,"ship").await;
            let first = native_claim(&crash_step, "forward").await;
            assert_eq!(first.status,200,"{}",first.body);
            assert_eq!(send(&crash_step, &first.body).await.status, 200);
            let failure = json!({"step_run_id":crash_step,"claim":first.body,"status":"failed",
                "outputs":{},"logs":[],"evidence":[],"function":{"protocol_version":1,"failure":"process_exit"}});
            let reported = f.call("POST",&format!("/v1/step-runs/{crash_step}/report"),&reg.claim,failure).await;
            assert_eq!(reported.code(),"receipt.outcome_unknown","{}",reported.body);
            let refused = native_claim(&crash_step,"retry-after-send").await;
            assert_eq!(refused.code(),"receipt.outcome_unknown","{}",refused.body);
            let listing = format!("/v1/projects/{}/function-receipts", f.project);
            let list = f.call("GET",&format!("{listing}?execution_id={crash_exe}&step_run_id={crash_step}&state=outcome_unknown&limit=1"),&f.token,Value::Null).await;
            assert_eq!(list.status, 200, "{}", list.body);
            assert!(list.body["next_cursor"].is_null());
            let unknown = &list.body["items"][0];
            assert_eq!(unknown["step_run_id"], crash_step);
            assert_eq!(unknown["state"], "outcome_unknown");
            assert_eq!(execution(f, &crash_exe).await["steps"][3]["status"], "waiting");

            if applied {
                tokio::time::sleep(std::time::Duration::from_millis(
                    runbook_model::function::DEFAULT_FUNCTION_TIMEOUT_MS + 50,
                )).await;
                f.drain().await;
                assert_eq!(execution(f, &crash_exe).await["steps"][3]["status"], "waiting");
            }

            let resolve = |n, etag: &str| Request {
                method:"POST".into(),path:format!("{listing}/{}/resolve", unknown["id"].as_str().unwrap()),
                query:Default::default(),credential:Some(Credential::Session(ResolvedSession {
                    auth_user_id:"author".into(),email:email.into(),email_verified:true,name:None,picture_url:None,
                    session_id:"function-review-session".into(), issued_at_ms: None, publication_session_id: None,expires_at_ms:now_ms()+60_000,mfa_verified_at:None,mfa_method:None,
                    mfa_enrolled:Some(false),principal:None,scopes:None,
                })),idempotency_key:Some(format!("operator-confirmation-{index}")),
                body:if applied {
                    json!({"action":"applied","reason":"Verified channel and timestamp against the provider history.","provider_ref":"incident-channel:1234.6"})
                } else {
                    json!({"action":"no_effect_verified","reason":"Provider verified that the first write had no effect."})
                },
                request_id:format!("req_{n:026}"),new_id:format!("{n:026}"),if_match:Some(etag.into()),client_ip:None,
            };
            assert_eq!(router.handle(resolve(940 + index * 2,"\"receipt-1\"")).await.status,412);
            let recorded = router.handle(resolve(941 + index * 2,unknown["etag"].as_str().unwrap())).await;
            assert_eq!(recorded.status,200,"{}",recorded.body);
            let recovered = native_claim(&crash_step,"operator-recovery").await;
            assert_eq!(recovered.status,200,"{}",recovered.body);
            let receipt_state = {
                use runbook_core::ExecutionStore;
                store.load(&crash_exe.parse().unwrap()).await.unwrap()
            };
            assert!(receipt_state.events.iter().any(|event| matches!(&event.event,
                runbook_engine::Event::FunctionRecoveryClaimed { claim_id, .. }
                    if recovered.body["id"] == claim_id.as_str()
            )));
            if !applied && runbook_server::v06_formats_enabled() {
                continue_write(&crash_exe,&crash_step,&recovered.body).await;
                continue;
            }
            let resend = send(&crash_step, &recovered.body).await;
            if applied {
                assert_eq!(resend.status, 409, "{}", resend.body);
            } else {
                assert_eq!(resend.status, 200, "{}", resend.body);
                assert_eq!(send(&crash_step, &recovered.body).await.status, 409);
                let confirmation = f.call("POST", &format!("/v1/step-runs/{crash_step}/function-receipt/confirm"), &reg.release,
                    json!({"claim":recovered.body,"exchange_id":resend.body["exchange_id"],"provider_ref":"incident-channel:1234.6"})).await;
                assert_eq!(confirmation.status, 200, "{}", confirmation.body);
            }
            let recovered_report = report_success(&crash_step,&recovered.body,true,json!({"message_ref":"incident-channel:1234.6"})).await;
            assert_eq!(recovered_report.status,200,"{}",recovered_report.body);
            assert_eq!(execution(f, &crash_exe).await["steps"][3]["status"], "succeeded");
        }

        if gateway {
            let confirmed_exe = webhook("confirmed").await;
            let confirmed_step = choose(&confirmed_exe,"ship").await;
            let writer = native_claim(&confirmed_step,"writer").await;
            assert_eq!(writer.status,200,"{}",writer.body);
            let wrote = receipt_gateway(f,&reg,&confirmed_step,&writer.body,&binding,"confirmed").await;
            assert_eq!(wrote["sent"],1);
            release(&confirmed_step,&writer.body).await;
            let recovering = native_claim(&confirmed_step,"recover-confirmed").await;
            assert_eq!(recovering.status,200,"{}",recovering.body);
            let replay = receipt_gateway(f,&reg,&confirmed_step,&recovering.body,&binding,"recovery").await;
            assert_eq!(replay["sent"],0);
            assert_eq!(replay["outputs"],wrote["outputs"]);
            assert_eq!(report_success(&confirmed_step,&recovering.body,true,replay["outputs"].clone()).await.status,200);
        }

        beat(3, "b", "available").await;
        let revoked_grant = submit_oauth(961).await;
        let detail = browser("GET", &revoked_grant, Value::Null, false, 963).await;
        f.sql().await.client().execute("DELETE FROM auth.oauth_consent WHERE id='fixture-consent'", &[]).await.unwrap();
        let stale = browser("POST", &format!("{revoked_grant}/approve"),
            json!({"review_digest":detail.body["review_digest"]}), true, 964).await;
        assert_eq!(stale.body["reason_code"], "auth.invalid_credential","status {} code {}",stale.status,stale.body["code"]);
        assert_eq!(browser("GET", &revoked_grant, Value::Null, false, 965).await.body["status"], "stale");
        let next = headless_review(&agent_pat).await;
        let cap_db = f.sql().await;
        let cap_anchor = proposal_id;
        let cap_ids = cap_db.client().query(
            "INSERT INTO runbook.runbook(org_id,project_id,runbook_id,slug,origin,archived,draft_source,draft_revision)
             SELECT org_id,project_id,'rb_' || lpad((900+n)::text,26,'0'),'cap-fixture-' || n,origin,false,draft_source,draft_revision
             FROM runbook.runbook CROSS JOIN generate_series(1,11) n WHERE runbook_id=$1
             ORDER BY n RETURNING runbook_id",
            &[&id],
        ).await.unwrap();
        let now = now_ms();
        for (index, runbook) in cap_ids.iter().enumerate() {
            let runbook: &str = runbook.get(0);
            let expiry = if index == 10 { now - 1 } else { now + 72_000_000 + 60_000 * index as i64 };
            cap_db.client().execute(
                "INSERT INTO runbook.publish_proposal(org_id,project_id,proposal_id,runbook_id,draft_revision,
                 credential_key,review_digest,status,created_at_ms,expires_at_ms,intent,review,review_url)
                 SELECT org_id,project_id,'pp_cap_' || $3, $3,draft_revision,credential_key,review_digest,'open',$4,$5,intent,review,review_url
                 FROM runbook.publish_proposal WHERE org_id=$1 AND proposal_id=$2",
                &[&f.org.as_str(), &cap_anchor, &runbook, &(now - 1000), &expiry],
            ).await.unwrap();
        }
        let capped = headless_confirm(&agent_pat, &next.body["review_token"], "superseded-by-publish").await;
        assert_eq!(capped.status, 429, "{}", capped.body);
        let retry_after = capped.headers["retry-after"].parse::<u64>().unwrap();
        assert!((71_995..=72_000).contains(&retry_after), "{retry_after}");
        assert_eq!(capped.body["retry_after"], retry_after);
        let oldest: &str = cap_ids[0].get(0);
        cap_db.client().execute(
            "UPDATE runbook.publish_proposal SET expires_at_ms=$2 WHERE runbook_id=$1",
            &[&oldest, &now],
        ).await.unwrap();
        drop(cap_db);
        let pending = headless_confirm(&agent_pat, &next.body["review_token"], "superseded-by-publish").await;
        assert_eq!(pending.status, 202, "{}", pending.body);
        let reviewed = browser_review().await;
        let direct = confirm_with(&reviewed.body["review_token"], 990).await;
        assert_eq!(direct.status, 201, "{}", direct.body);
        let pending_id = pending.body["proposal_id"].as_str().unwrap();
        let pending_path = format!("{inbox}/{pending_id}");
        assert_eq!(f.call("GET", &pending_path, &agent_pat, Value::Null).await.body["status"], "stale");

        f.sql().await.client().execute(
            "UPDATE runbook.publish_proposal SET decided_at_ms=0 WHERE proposal_id=$1",
            &[&pending_id],
        ).await.unwrap();
        prune_reviews(&store, 10).await.unwrap();
        let pruned = f.call("GET", &pending_path, &agent_pat, Value::Null).await;
        assert!(pruned.body["review"]["after_source"].is_null());
        assert_eq!(pruned.body["review"]["artifacts"], json!({}));
        assert_eq!(pruned.body["status"], "stale");
        beat(2, "b", "available").await;

        let test = async |body: Value, n: i64| router.handle(Request {
            method:"POST".into(), path:format!("/v1/projects/{}/function-tests", f.project), query:Default::default(),
            credential:Some(Credential::Session(ResolvedSession {
                auth_user_id:"author".into(), email:email.into(), email_verified:true, name:None,
                picture_url:None, session_id:"function-review-session".into(), issued_at_ms: None, publication_session_id: None, expires_at_ms:now_ms()+60_000,
                mfa_verified_at:None, mfa_method:None, mfa_enrolled:Some(false), principal:None, scopes:None,
            })),
            idempotency_key:Some(format!("test-{n}")), body, request_id:format!("req_{n:026}"),
            new_id:format!("{n:026}"), if_match:None, client_ip:None,
        }).await;
        let mut draft = json!({"source":"console.log(JSON.stringify({outputs:{}}));",
            "runtime":"node@26","environment":"tools","inputs":{},"preview":true,
            "contract":{"inputs":{},"outputs":{},"connections":["inspect","mutate"]},
            "connections":{"inspect":"d".repeat(64),"mutate":binding_hash}});
        beat(2, "b", "available").await;
        let preview = test(draft.clone(), 923).await;
        assert_eq!(preview.status, 200, "{}", preview.body);
        assert_eq!(preview.body["eligible_connections"], json!(["inspect"]));
        assert_eq!(preview.body["excluded_connections"], json!(["mutate"]));
        draft["connections"]["inspect"] = json!("c".repeat(64));
        draft["preview"] = json!(false);
        let stale = test(draft.clone(), 924).await;
        assert_eq!((stale.status,stale.body["code"].as_str()), (409,Some("function.binding_changed")));

        // Use the same auth tables as the browser session service.
        let sql = f.sql().await;
        let auth = sql.client();
        auth.execute("INSERT INTO auth.session(id,user_id,token,expires_at,updated_at) VALUES ('function-review-session','author','fixture-session', now()+interval '1 minute',now())",
            &[]).await.unwrap();

        // Standalone tests have no execution. Their owner alone can read
        // the result, and even the owner cannot recover discarded inputs.
        let private=test(json!({"path":"functions/measure.ts","source":script,"runtime":"node@26",
            "environment":"tools","inputs":{},"connections":{}}), 1202).await;
        assert_eq!(private.status,202,"{}",private.body);
        let draft_id=private.body["id"].as_str().unwrap();
        let draft_path=format!("{runs}/{draft_id}");
        let queued=browser("GET",&draft_path,Value::Null,false,1203).await;
        assert_eq!(queued.body["inputs"],json!({}),"{}",queued.body);
        assert_eq!(queued.body["run"]["status"],"queued","{}",queued.body);
        assert_eq!(browser("GET",&draft_path,Value::Null,false,929).await.status,404);
        assert_eq!(f.call("GET",&draft_path,&f.token,Value::Null).await.status,404);
        let claim=f.call("POST",&format!("/v1/step-runs/{draft_id}/claim"),&reg.claim,json!({"session_id":"draft2","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        assert_eq!(claim.status,200,"{}",claim.body);
        let done=f.call("POST",&format!("/v1/step-runs/{draft_id}/report"),&reg.claim,json!({"claim":claim.body,"step_run_id":draft_id,"status":"succeeded","outputs":{},"logs":[],"evidence":[],"function":{"protocol_version":1,"exit_code":0}})).await;
        assert_eq!(done.status,200,"{}",done.body);
        let result=browser("GET",&draft_path,Value::Null,false,1204).await;
        assert_eq!(result.body["run"]["source"],"draft","{}",result.body);
        assert_eq!(result.body["run"]["exit_code"],0);
        assert!(result.body["inputs"].is_null());
        assert_eq!(result.body["outputs"],json!({}));

        draft["connections"]["inspect"] = json!("d".repeat(64));
        let queued = test(draft.clone(), 926).await;
        assert_eq!(queued.status, 202, "{}", queued.body);
        let test_step = queued.body["id"].as_str().unwrap();
        let ready = f.call("GET", &format!("/v1/runner-installs/{}/ready?group={}&function_protocol_version=1", reg.install,reg.group),
            &reg.directory, Value::Null).await;
        assert!(ready.body["items"].as_array().unwrap().iter().any(|item| item["step_run_id"] == test_step));
        let claimed = f.call("POST", &format!("/v1/step-runs/{test_step}/claim"), &reg.claim,
            json!({"session_id":"draft","actor":{"kind":"agent","agent_name":"worker"},"function_protocol_version":1})).await;
        assert_eq!(claimed.status,200,"{}",claimed.body);
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_seen_at_ms=function_seen_at_ms-120000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let run = Run { reg, exe, check:step };
        // A long fixed allocation does not establish recent liveness.
        let set_allocation = async |ms: i64| {
            auth.execute("UPDATE runbook.function_draft_test SET payload=jsonb_set(payload::jsonb,
                '{allocation_ms}', to_jsonb($2::bigint))::text WHERE id=$1", &[&test_step,&ms]).await.unwrap();
        };
        set_allocation(180_000).await;
        assert_eq!(grant(f, &run, test_step, &claimed.body, json!({})).await.code(), "spec.function_runner_unavailable");
        set_allocation(30_000).await;
        let issued = grant(f, &run, test_step, &claimed.body, json!({})).await;
        assert_eq!(issued.status,200,"{}",issued.body);
        let jwt = issued.body["grant"].as_str().unwrap();
        use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
        let claims: Value = serde_json::from_slice(&URL_SAFE_NO_PAD.decode(jwt.split('.').nth(1).unwrap()).unwrap()).unwrap();
        assert_eq!(claims["function"]["purpose"]["kind"],"draft_test");
        assert!(claims.get("reach").is_none(), "function purpose carries draft read-only reach");
        assert!(claims.get("operation").is_none());
        assert_eq!(claims["connections"], json!(["credential-inspect"]));
        if gateway {
            assert_eq!(receipt_gateway(f,&run.reg,test_step,&claimed.body,&binding,"draft").await["draft"],true);
        }
        let denied = f.call("POST", &format!("/v1/step-runs/{test_step}/function-receipt/send"),
            &run.reg.release, json!({"claim":claimed.body})).await;
        assert_eq!(denied.status,403,"{}",denied.body);
        let finished = f.call("POST", &format!("/v1/step-runs/{test_step}/report"), &run.reg.claim,
            json!({"claim":claimed.body,"step_run_id":test_step,"status":"succeeded",
                "outputs":{},"logs":[],"evidence":[],"function":{"protocol_version":1,"exit_code":0},"cost":{"compute_usd":0.001}})).await;
        assert_eq!(finished.status,200,"{}",finished.body);
        let saved = store.function_test_result(&f.user,test_step).await.unwrap();
        assert_eq!(saved["cost"]["compute_usd"],0.001);
        drop(sql);
        store.set_function_policy(1, FunctionPolicy::default()).await.unwrap();
        let disabled = test(draft, 925).await;
        assert_eq!((disabled.status,disabled.body["code"].as_str()), (409,Some("function.beta_disabled")));
        let ordinary = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"native-function","title":"Native function"},
            "spec":{"steps":[{"id":"investigate","actor":"agent","agent":{"name":"deploy-checker"}}]}});
        let saved = f.request("PATCH", &format!("/v1/runbooks/{id}/draft"), Some(&f.token),
            &[("if-match",&etag)], json!({"source":ordinary.to_string()})).await;
        assert_eq!(saved.status, 200, "{}", saved.body);
        let next_etag = &saved.headers["etag"];
        let unnecessary = f.request("POST", &prepare, Some(&agent_pat),
            &[("if-match",next_etag)], json!({})).await;
        assert_eq!(unnecessary.code(), "function.review_not_required");
        let direct = f.request("POST", &format!("/v1/runbooks/{id}/versions"), Some(&agent_pat),
            &[("if-match",next_etag)], json!({})).await;
        assert_eq!(direct.status, 201, "{}", direct.body);
        assert_eq!(headless_confirm(&agent_pat, seal, "proposal-key").await.body, proposed.body,
            "an exact replay survives draft and published head advancement");

    }).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn function_authoring_without_a_runner_and_keyed_agent_review() {
    use runbook_api::{Credential, Request, ResolvedSession, router::Router};
    use runbook_core::{
        auth_links::{AuthLinkStore, LinkRequest},
        catalog::TenantScope,
        directory::{DirectoryCommit, DirectoryMutation, DirectoryStore},
        function_store::{FunctionPolicy, FunctionStore},
    };
    use runbook_server::backends::{PostgresBackends, router_config};
    use runbook_store_postgres::{PostgresDirectory, PostgresExecutionStore};

    if std::env::var_os("RUNBOOK_FUNCTION_NODE26").is_none() {
        eprintln!("Skipping function authoring: RUNBOOK_FUNCTION_NODE26 is unset");
        return;
    }
    with_fixture(async |f| {
        let scope = TenantScope { org_id: f.org.clone(), project_id: f.project.clone() };
        let store = PostgresExecutionStore::new(f.config.database.clone(), scope);
        store.set_function_policy(0, FunctionPolicy { enabled:true, ..Default::default() }).await.unwrap();
        let script = "/* runbook-function:v1\ninputs: {}\noutputs: {}\nconnections: []\n*/\nconsole.log(JSON.stringify({outputs:{}}));";
        let library = format!("/v1/projects/{}/functions",f.project);
        let uploaded = f.call("POST",&library,&f.token,json!({"path":"functions/check.ts","source":script})).await;
        assert_eq!(uploaded.status,201,"{}",uploaded.body);
        let fetched = f.call("GET",&format!("{library}/check"),&f.token,Value::Null).await;
        assert_eq!(fetched.body["source"],script);

        let yaml = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"without-runner","title":"Without runner"},
            "spec":{"functions":{"check":"./functions/check.ts"},
                "steps":[{"id":"check","run":{"function":"check","runtime":"node@26"}}]}});
        let create = async |source: Value| f.call("POST",&format!("/v1/projects/{}/runbooks",f.project),&f.token,
            json!({"source":source.to_string()})).await;
        let draft = create(yaml).await;
        assert_eq!(draft.status,201,"{}",draft.body);
        assert_eq!(draft.body["diagnostics"],json!([]));
        let review = async |draft: &runner_fixture::Reply| {
            let id = draft.body["runbook_id"].as_str().unwrap();
            f.request("POST",&format!("/v1/runbooks/{id}/publish-review"),Some(&f.token),
                &[("if-match",&draft.headers["etag"])],json!({})).await
        };
        let blocked = review(&draft).await;
        assert_eq!(blocked.body["blockers"][0]["next_action"],"attach_native_runner");
        assert!(blocked.body["review_token"].is_null());

        let email = "no-runner@example.test";
        let directory = PostgresDirectory::new(f.config.database.clone());
        let revision = directory.snapshot(&f.org).await.unwrap().revision;
        directory.commit(DirectoryCommit { org_id:f.org.clone(),expected_revision:revision,
            mutations:vec![DirectoryMutation::BindVerifiedEmail {user_id:f.user.clone(),email:email.into()}],
        }).await.unwrap();
        directory.link_identity(&f.org, LinkRequest { auth_user_id:"author".into(), verified_email:email.into(),
            user_id:f.user.clone(),name:"Author".into(),invitation:None,now_ms:now_ms() }).await.unwrap();
        let router = Router::new(
            PostgresBackends::new(&f.config, std::sync::Arc::new(tokio::sync::Semaphore::new(1)), None),
            router_config(&f.config),
        );
        let test = router.handle(Request {
            method:"POST".into(),path:format!("/v1/projects/{}/function-tests",f.project),query:Default::default(),
            credential:Some(Credential::Session(ResolvedSession {
                auth_user_id:"author".into(),email:email.into(),email_verified:true,name:None,picture_url:None,
                session_id:"no-runner-authoring".into(), issued_at_ms: None, publication_session_id: None,expires_at_ms:now_ms()+60_000,mfa_verified_at:None,mfa_method:None,
                mfa_enrolled:Some(false),principal:None,scopes:None,
            })),
            idempotency_key:Some("test-without-runner".into()),if_match:None,client_ip:None,
            request_id:"req_00000000000000000000000973".into(),new_id:"00000000000000000000000973".into(),
            body:json!({"source":script,"path":"functions/check.ts","runtime":"node@26","inputs":{},"connections":{},"preview":true}),
        }).await;
        assert_eq!(test.body["code"],"spec.function_runner_unavailable","{}",test.body);

        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        sync(f,&reg,agent(f,&reg,"v1",1.0)).await;
        let keyed = create(json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"opaque-agent","title":"Opaque agent"},
            "spec":{"steps":[{"id":"write","actor":"agent","agent":{"name":"deploy-checker"},
                "connections":["github-write"],"idempotency_key":"change"}]}})).await;
        assert_eq!(keyed.status,201,"{}",keyed.body);
        let refused = review(&keyed).await;
        let diagnostics = refused.body["blockers"].as_array().unwrap();
        assert!(diagnostics.iter().any(|item| item["code"] == "spec.keyed_agent_unavailable"
            && item["message"].as_str().is_some_and(|message| message.contains("receipt gate"))));
        assert!(refused.body["review_token"].is_null());
    }).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn webhook_review_requires_current_head_same_principal_and_fresh_mfa() {
    use runbook_api::{Credential, Request, ResolvedSession, router::Router, session::MfaMethod};
    use runbook_core::{
        auth_links::{AuthLinkStore, LinkRequest},
        catalog::TenantScope,
        directory::{DirectoryCommit, DirectoryMutation, DirectoryStore},
        function_store::{
            FunctionOrigin, FunctionPolicy, FunctionReplay, FunctionStore, FunctionUpload,
        },
    };
    use runbook_model::{
        ActorRef,
        function::{FunctionVersionPin, RuntimeFamily, RuntimeProfile},
    };
    use runbook_server::backends::{PostgresBackends, router_config};
    use runbook_spec::functions::{FunctionLibraryEntry, parse_typescript_contract, source_digest};
    use runbook_store_postgres::{PostgresDirectory, PostgresExecutionStore};

    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        let store = PostgresExecutionStore::new(f.config.database.clone(), TenantScope {
            org_id: f.org.clone(), project_id: f.project.clone(),
        });
        store.set_function_policy(0, FunctionPolicy {
            enabled: true, group_id: Some(reg.group.clone()), ..Default::default()
        }).await.unwrap();
        let pin = json!({"environment_id":"node-webhook","environment_version":1,"profile":"node@26",
            "release":"26.8.1","image_digest":format!("sha256:{}", "a".repeat(64))});
        let heartbeat = f.call("POST", &format!("/v1/runner-installs/{}/heartbeat", reg.install), &reg.directory,
            json!({"groups":[],"runners":[{"id":reg.runner,"status":"ready","capacity":1,"running":0,
                "functions":{"protocol_version":1,"invocation_protocol_version":1,
                    "bindings":{(f.project.as_str()):{"pagerduty-events":{
                        "pin":{"connection_id":"pager","fingerprint":"a".repeat(64),"privilege":"read","permits_mutation":false},
                        "rules":{"request_policy":{"routes":[{"id":"lookup","effect":"read"}]}}
                    }}},
                    "environments":[pin],"catalog":[{"pin":pin,"name":"node@26","status":"available"}]}}]})).await;
        assert_eq!(heartbeat.status, 204, "{}", heartbeat.body);

        let directory = PostgresDirectory::new(f.config.database.clone());
        let other = f.member("Other reviewer", Some("admin")).await;
        for (user, who) in [(&f.user, "owner"), (&other, "other")] {
            let email = format!("{who}@example.test");
            let revision = directory.snapshot(&f.org).await.unwrap().revision;
            directory.commit(DirectoryCommit {
                org_id: f.org.clone(), expected_revision: revision,
                mutations: vec![DirectoryMutation::BindVerifiedEmail { user_id: user.clone(), email: email.clone() }],
            }).await.unwrap();
            directory.link_identity(&f.org, LinkRequest {
                auth_user_id: who.into(), verified_email: email, user_id: user.clone(),
                name: who.into(), invitation: None, now_ms: now_ms(),
            }).await.unwrap();
        }

        let docs = include_str!("../../../site/src/content/docs/webhooks/page-on-call.mdx");
        let python = docs.split_once("```python\n").unwrap().1;
        let contract = python.strip_prefix("\"\"\"").unwrap().split_once("\"\"\"").unwrap().0;
        let upload = async |ordinal: u32, expected_head: Option<FunctionVersionPin>| {
            let source = format!("/* {contract}*/\nconsole.log(JSON.stringify({{outputs:{{action:'v{ordinal}'}}}}));");
            let entry = FunctionLibraryEntry {
                name: "page-oncall".into(), reference: Some("page-oncall.ts".into()),
                family: RuntimeFamily::Node, profiles: [RuntimeProfile::Node26].into(),
                contract: parse_typescript_contract(&source).unwrap(),
                version: FunctionVersionPin {
                    function_id: "fn_00000000000000000000000001".into(), version: ordinal,
                    digest: source_digest(&source),
                },
            };
            let replay = FunctionReplay { key: format!("publish-{ordinal}"), fingerprint: [ordinal as u8; 32] };
            store.put_function(FunctionUpload {
                expected_head, entry, source, author: ActorRef::Human { user_id: f.user.clone() }, origin: FunctionOrigin::App,
            }, &replay).await.unwrap().entry.version
        };
        let first = upload(1, None).await;
        let root = format!("/v1/projects/{}/webhook-targets", f.project);
        let prepare = async || f.call("POST", &format!("{root}/function-review"), &f.token, json!({
            "function_name":"page-oncall","name":"Page on-call","events":["execution.completed"],
            "statuses":["failed"],"read_source_execution":true
        })).await;
        let router = Router::new(PostgresBackends::new(&f.config,
            std::sync::Arc::new(tokio::sync::Semaphore::new(1)), None), router_config(&f.config));
        let confirm = async |review: &Value, who: &str, fresh: bool, n: i64, revision: Option<String>, action: Option<&str>| {
            router.handle(Request {
                method: "POST".into(),
                path: format!("{root}/function-review/confirm"),
                query: Default::default(),
                credential: Some(Credential::Session(ResolvedSession {
                    auth_user_id: who.into(), email: format!("{who}@example.test"), email_verified: true,
                    name: None, picture_url: None, session_id: format!("review-{who}"), issued_at_ms: None, publication_session_id: None,
                    expires_at_ms: now_ms() + 60_000, mfa_enrolled: Some(true),
                    mfa_verified_at: fresh.then(now_ms), mfa_method: fresh.then_some(MfaMethod::Totp),
                    principal: None, scopes: None,
                })),
                idempotency_key: Some(format!("confirm-{n}")), body: json!({"review_id":review,"operation":action}),
                request_id: format!("req_{n:026}"), new_id: format!("{n:026}"), if_match: revision, client_ip: None,
            }).await
        };

        let reviewed = prepare().await;
        assert_eq!(reviewed.status, 200, "{}", reviewed.body);
        assert_eq!(reviewed.body["target"]["statuses"], json!(["failed"]));
        assert_eq!(reviewed.body["target"]["read_source_execution"], true);
        let reviewed_id = &reviewed.body["id"];
        let mfa = confirm(reviewed_id, "owner", false, 701, None, None).await;
        assert_eq!(mfa.body["code"], "auth.mfa_step_up", "{}", mfa.body);
        let foreign = confirm(reviewed_id, "other", true, 702, None, None).await;
        assert_eq!(foreign.status, 404, "{}", foreign.body);
        let second = upload(2, Some(first)).await;
        let stale = confirm(reviewed_id, "owner", true, 703, None, None).await;
        assert_eq!(stale.body["code"], "function.review_stale", "{}", stale.body);
        let next = prepare().await;
        assert_eq!(next.status, 200, "{}", next.body);
        let applied = confirm(&next.body["id"], "owner", true, 704, None, None).await;
        assert_eq!(applied.status, 201, "{}", applied.body);
        assert_eq!(applied.body["version"]["version"], 2);
        let replay = confirm(&next.body["id"], "owner", true, 704, None, None).await;
        assert_eq!(replay.body, applied.body);
        upload(3, Some(second)).await;
        let target = f.call("GET", &format!("{root}/{}", applied.body["id"].as_str().unwrap()), &f.token, Value::Null).await;
        assert_eq!(target.body["version"]["version"], 2);
        assert_eq!(target.body["update_available"], true);

        let runbook = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"webhook-source","title":"Webhook source"},
            "spec":{"inputs":{"details":{"type":"list","items":{"type":"string"},"required":true}},
                "steps":[{"id":"fail","end":{"status":"failed"}}]}});
        let published = f.publish(&f.token, &runbook.to_string()).await;
        assert_eq!(published.status, 201, "{}", published.body);
        let started = f.call("POST", &format!("/v1/projects/{}/executions", f.project), &f.token,
            json!({"runbook":published.body["__runbook_id"],"inputs":{"details":vec!["a".repeat(65_500); 4]}})).await;
        assert_eq!(started.status, 201, "{}", started.body);
        let execution_id = started.body["id"].as_str().unwrap();
        f.drain().await;
        let ready = format!("/v1/runner-installs/{}/function-invocations", reg.install);
        let allowed = format!("{ready}?protocol=1&group={}", reg.group);
        let denied = f.call("GET", &allowed, &reg.directory, Value::Null).await;
        assert_eq!(denied.status, 403, "{}", denied.body);
        let wrong_group = f.call("GET", &format!("{ready}?protocol=1&group=foreign"), &reg.claim, Value::Null).await;
        assert_eq!(wrong_group.status, 403, "{}", wrong_group.body);
        let listed = f.call("GET", &allowed, &reg.claim, Value::Null).await;
        assert_eq!(listed.status, 200, "{}", listed.body);
        let id = listed.body["items"][0]["invocation_id"].as_str().unwrap();
        let path = format!("/v1/function-invocations/{id}");
        let claimed = f.call("POST", &format!("{path}/claim"), &reg.claim,
            json!({"invocation_protocol_version":1})).await;
        assert_eq!(claimed.status, 200, "{}", claimed.body);
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_seen_at_ms=function_seen_at_ms-120000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let artifact_query = |claim: &Value| format!(
            "claim_id={}&generation={}",
            claim["id"].as_str().unwrap(),
            claim["generation"].as_u64().unwrap(),
        );
        // A future lease from clock skew is not a fresh heartbeat.
        let shift_lease = async |delta: i64| {
            f.sql().await.client().execute("UPDATE runbook.function_invocation SET lease_until_ms=lease_until_ms+$2
                WHERE invocation_id=$1",&[&id,&delta]).await.unwrap();
        };
        shift_lease(120_000).await;
        let skewed = f.call("GET", &format!("{path}/function-artifact?{}", artifact_query(&claimed.body)),
            &reg.claim, Value::Null).await;
        assert_eq!(skewed.code(), "spec.function_runner_unavailable");
        shift_lease(-120_000).await;
        let artifact = f.call("GET", &format!("{path}/function-artifact?{}", artifact_query(&claimed.body)),
            &reg.claim, Value::Null).await;
        assert_eq!(artifact.status, 200, "{}", artifact.body);
        assert_eq!(artifact.body["inputs"]["event"]["runbook_slug"], "webhook-source");
        assert_eq!(artifact.body["inputs"]["event"]["execution_id"], execution_id);
        let source = format!("{path}/source-execution");
        let payload = json!({"action":"detail","runner_id":reg.runner,
            "claim":{"id":claimed.body["id"],"generation":claimed.body["generation"]}});
        let mut forbidden_read = payload.clone();
        forbidden_read["execution_id"] = json!("exe_00000000000000000000000002");
        let denied = f.call("POST", &source, &reg.release, forbidden_read).await;
        assert_eq!(denied.status, 403);
        let first_page = f.call("POST", &source, &reg.release, payload.clone()).await;
        assert_eq!(first_page.status, 200, "{}", first_page.body["code"]);
        assert!(first_page.body["continuation"].is_string());
        let mut continuation = payload.clone();
        continuation["continuation"] = first_page.body["continuation"].clone();
        let worker = runbook_server::http::Worker::start(f.config.clone()).unwrap();
        let replica = Fixture {
            app: runbook_server::http::router(worker.client()),
            config: f.config.clone(),
            worker,
            token: f.token.clone(),
            org: f.org.clone(),
            user: f.user.clone(),
            project: f.project.clone(),
        };
        let next = replica.call("POST", &source, &reg.release, continuation).await;
        assert_eq!(next.status, 200, "{}", next.body["code"]);
        assert!(next.body["continuation"].is_null());
        use base64::{Engine, engine::general_purpose::STANDARD};
        let mut full = STANDARD.decode(first_page.body["data_base64"].as_str().unwrap()).unwrap();
        full.extend(STANDARD.decode(next.body["data_base64"].as_str().unwrap()).unwrap());
        let detail: Value = serde_json::from_slice(&full).unwrap();
        assert_eq!(detail["id"], execution_id);
        assert_eq!(detail["inputs"]["details"].as_array().unwrap().len(), 4);

        let unknown = f.call("POST", &format!("/v1/runner-installs/{}/events", reg.install), &reg.directory,
            json!({"kind":"runner.budget_threshold","data":{
                "runner_id":reg.runner, "step_run_id":"inv_00000000000000000000000099",
            }})).await;
        assert_eq!(unknown.code(), "function.invocation_origin_invalid");

        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET function_seen_at_ms=function_seen_at_ms+120000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        let report = f.call("POST", &format!("{path}/report"), &reg.claim,
            json!({"status":"succeeded","claim":payload["claim"],"outputs":{"action":"checked"},
                "function":{"protocol_version":1}})).await;
        assert_eq!(report.status, 200, "{}", report.body);
        let history = format!("/v1/projects/{}/function-invocations/{id}", f.project);
        let finished = f.call("GET", &history, &f.token, Value::Null).await;
        assert_eq!(finished.body["status"], "succeeded", "{}", finished.body);
        let runs = format!("/v1/projects/{}/functions/page-oncall/runs", f.project);
        let page = f.call("GET", &runs, &f.token, Value::Null).await;
        assert_eq!(page.status, 200, "{}", page.body);
        let row = &page.body["items"][0];
        assert_eq!(row["source"],"webhook");
        assert_eq!(row["execution_id"],execution_id);
        assert_eq!(row["runbook"],"webhook-source");
        let filtered=f.call("GET",&format!("{runs}?runbook=webhook-source"),&f.token,Value::Null).await;
        assert_eq!(filtered.body["items"],page.body["items"]);
        assert!(row["duration_ms"].is_number());
        assert_eq!(row["status"],"succeeded");
        assert_eq!(row["exit_code"],Value::Null);
        assert_eq!(page.body["metrics"][0]["runs"],1);
        let detail = f.call("GET",&format!("{runs}/{}",row["id"].as_str().unwrap()),&f.token,Value::Null).await;
        assert_eq!(detail.body["outputs"]["action"],"checked","{}",detail.body);
        assert_eq!(detail.body["inputs"]["event"]["execution_id"],execution_id);
        use runbook_core::credentials::ActorKind;
        let viewer=f.pat(&f.user,ActorKind::Agent,&[Scope::RunbooksRead, Scope::ExecutionsRead]).await;
        let hidden=f.call("GET",&runs,&viewer,Value::Null).await;
        assert_eq!(hidden.body["items"],json!([]),"{}",hidden.body);
        assert_eq!(hidden.body["metrics"],json!([]));
        assert_eq!(f.call("GET",&format!("{runs}/{}",row["id"].as_str().unwrap()),&viewer,Value::Null).await.status,404);
        let delivery = finished.body["delivery"]["id"].as_str().unwrap();
        let original = &finished.body["delivery"]["event_id"];
        let target_id = applied.body["id"].as_str().unwrap();
        // Simulate a target persisted by a legacy replica during a rolling upgrade.
        assert_eq!(f.sql().await.client().execute(
            r#"UPDATE runbook.webhook_subscription SET body=jsonb_set(body::jsonb,
                '{target,binding_rules,pagerduty-events,_comparison}', '{"version":1}'::jsonb)::text
                WHERE subscription_id=$1 AND body::jsonb #> '{target,binding_rules,pagerduty-events}' IS NOT NULL"#,
            &[&target_id],
        ).await.unwrap(), 1);
        let reviewed_target = f.call("GET", &format!("{root}/{target_id}"), &f.token, Value::Null).await;
        assert!(reviewed_target.body["binding_rules"]["pagerduty-events"]["request_policy"].is_object());
        assert!(!reviewed_target.body.to_string().contains("_comparison"));
        let revision = reviewed_target.headers["etag"].clone();
        let pending = f.request("POST", &format!("{root}/{target_id}/deliveries/{delivery}/redeliver"),
            Some(&f.token), &[("if-match",&revision)], json!({})).await;
        assert_eq!(pending.status, 200, "{}", pending.body);
        let unaware = confirm(&pending.body["id"], "owner", true, 706, Some(revision.clone()), None).await;
        assert_eq!(unaware.body["code"], "webhooks.review_operation_required");
        let replayed = confirm(&pending.body["id"], "owner", true, 706, Some(revision), Some("redeliver")).await;
        assert_eq!(pending.body["operation"], "redeliver");
        assert_eq!(pending.body["redelivery"]["delivery_id"], delivery);
        assert_eq!(pending.body["redelivery"]["event_id"], *original);
        assert_eq!(pending.body["redelivery"]["event_type"], "execution.completed");
        assert_eq!(pending.body["redelivery"]["status"], "failed");
        assert_eq!(pending.body["redelivery"]["execution_id"], execution_id);
        assert_eq!(replayed.status, 202, "{}", replayed.body);
        assert_eq!(replayed.body["event_id"], *original);
        assert_eq!(replayed.body["redelivery_of"], delivery);
        assert_ne!(replayed.body["invocation_id"], id);

        let second_id = replayed.body["invocation_id"].as_str().unwrap();
        let second = format!("/v1/function-invocations/{second_id}");
        let invalid = f.call("POST", &format!("{second}/claim"), &reg.claim,
            json!({"invocation_protocol_version":1})).await;
        assert_eq!(invalid.status, 200, "{}", invalid.body);
        f.sql().await.client().execute(
            "UPDATE runbook.function_invocation
             SET body=(body::jsonb #- '{event,created_at}')::text WHERE invocation_id=$1",
            &[&second_id],
        ).await.unwrap();
        let artifact = f.call("GET", &format!("{second}/function-artifact?{}", artifact_query(&invalid.body)),
            &reg.claim, Value::Null).await;
        assert_eq!(artifact.code(), "function.invalid_input", "{}", artifact.body);
        let history = format!("/v1/projects/{}/function-invocations/{second_id}", f.project);
        let finished = f.call("GET", &history, &f.token, Value::Null).await;
        assert_eq!(finished.body["status"], "failed", "{}", finished.body);
        assert_eq!(finished.body["delivery"]["failure"], "function.invalid_input");

        use runbook_core::{credentials::{CredentialPrincipal, CredentialRecord, CredentialStore, Scope, TokenKind, encode_secret, secret_hash},
            webhooks::{FunctionWebhookChange, WebhookReplay, WebhookStore}};
        use runbook_store_postgres::{PostgresCredentials, PostgresWebhooks};
        let target_id = target_id.parse().unwrap();
        let scope = TenantScope { org_id: f.org.clone(), project_id: f.project.clone() };
        let webhooks = PostgresWebhooks::new(f.config.database.clone());
        let current = webhooks.get_subscription(&scope, &target_id).await.unwrap().unwrap();
        let mut changed = current.clone();
        if let runbook_core::webhooks::SubscriptionTarget::Function(target) = &mut changed.target {
            target.execution.environment.image_digest = format!("sha256:{}", "d".repeat(64));
        }
        let fence = webhooks.confirm_function_target(&scope, FunctionWebhookChange {
            subscription: changed, previous_revision: Some(current.revision), policy_revision: 1,
            selected_head: false, replay: WebhookReplay { key: "fenced".into(), request_hash:[0;32],
                response: Value::Null, created_at_ms: now_ms() }, actor:f.user.clone(),
        }).await;
        assert_eq!(fence.unwrap_err(), runbook_core::StoreError::InvalidBatch("function.review_stale"));

        let secret = encode_secret(TokenKind::Service, [91; 32]);
        PostgresCredentials::new(f.config.database.clone()).insert(CredentialRecord {
            id: "tok_00000000000000000000000091".parse().unwrap(), kind: TokenKind::Service,
            hash: secret_hash(&secret), principal: CredentialPrincipal::Service { project_id: f.project.clone(),
                role: runbook_model::ProjectRole::Admin }, org_id:f.org.clone(), scopes:[Scope::WebhooksManage].into(),
            projects:None, expires_at:None, revoked_at:None, last_used_at:None,
        }).await.unwrap();
        let target_path = format!("{root}/{target_id}");
        let revision = format!("\"webhook-{}\"",current.revision);
        let enable = f.request("PATCH", &target_path, Some(&secret), &[("if-match",&revision)], json!({"enabled":true})).await;
        assert_eq!(enable.code(), "webhooks.protected_operation_required");
        let stop = f.request("PATCH", &target_path, Some(&secret), &[("if-match",&revision)], json!({"enabled":false})).await;
        assert_eq!(stop.status, 200, "{}", stop.body);
        let delete = f.request("DELETE", &target_path, Some(&secret), &[("if-match",&stop.headers["etag"])], Value::Null).await;
        assert_eq!(delete.status, 204, "{}", delete.body);
        assert_eq!(f.call("GET", &target_path, &f.token, Value::Null).await.status,404);




    }).await;
}
#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn parallel_credential_grants_all_record_in_one_execution() {
    runner_fixture::with_fixture_config(
        |c| c.database = c.database.clone().with_pool_size(20),
        async |f| {
            let reg = f.register_runner(URL).await;
            f.allow_project(&reg).await;
            sync(f, &reg, agent(f, &reg, "v1", 1.0)).await;
            let steps: Vec<_> = (0..8)
                .map(|i| {
                    json!({
                        "id":format!("check{i}"),"title":"Check","actor":"agent",
                        "connections":["datadog-readonly"],
                        "agent":{"name":"deploy-checker","model":"deep","max_cost_usd":0.5}
                    })
                })
                .collect();
            let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"checks","title":"Checks"},
            "spec":{"steps":[{"id":"all","parallel":steps}]}});
            let published = f.publish(&f.token, &source.to_string()).await;
            assert_eq!(published.status, 201, "{}", published.body);
            let exe = f
                .start(&f.token, published.body["__runbook_id"].as_str().unwrap())
                .await;
            let view = execution(f, &exe).await;
            let run = Run {
                reg,
                exe,
                check: String::new(),
            };
            let mut claims = Vec::new();
            for step in view["steps"]
                .as_array()
                .unwrap()
                .iter()
                .filter(|s| s["status"] == "ready" && s["path"] != "all")
            {
                let id = step["id"].as_str().unwrap();
                let claimed = claim(f, &run.reg.claim, id).await;
                assert_eq!(claimed.status, 200, "{}", claimed.body);
                claims.push((id, claimed.body));
            }
            assert_eq!(claims.len(), 8, "{view}");
            // Each HTTP worker admits two simultaneous runner requests.
            let replicas: Vec<_> = (0..4)
                .map(|_| {
                    use runbook_server::http::{Worker, router};
                    let worker = Worker::start(f.config.clone()).unwrap();
                    Fixture {
                        app: router(worker.client()),
                        worker,
                        config: f.config.clone(),
                        token: f.token.clone(),
                        org: f.org.clone(),
                        user: f.user.clone(),
                        project: f.project.clone(),
                    }
                })
                .collect();
            let grants =
                futures_util::future::join_all(claims.iter().enumerate().map(|(i, (id, body))| {
                    grant(
                        &replicas[i % replicas.len()],
                        &run,
                        id,
                        body,
                        json!({"kind":"credential","credential_id":"cred_dd",
                "credential_version":1,"delivery":"proxy"}),
                    )
                }))
                .await;
            for reply in grants {
                assert_eq!(reply.status, 200, "{}", reply.body);
            }
            assert_eq!(event_count(f, &run.exe, "CredentialReleased").await, 8);
        },
    )
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn heartbeat_restrictions_only_remove_capability_and_surface_limits() {
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        let beat = async |extra: Value| {
            let mut entry = json!({"id":reg.runner,"status":"ready","capacity":1,"running":0});
            entry.as_object_mut().unwrap().extend(extra.as_object().unwrap().clone());
            let reply = f.call("POST",&format!("/v1/runner-installs/{}/heartbeat",reg.install), &reg.directory,
                 json!({"runners":[entry]})).await;
            assert_eq!(reply.status,204,"{}",reply.body);
        };
        let pin = json!({"environment_id":"builtin:node@26","environment_version":1,"profile":"node@26",
              "release":"26.8.1","image_digest":format!("sha256:{}","a".repeat(64))});
        let binding = json!({"connection_id":"reader","privilege":"read","permits_mutation":false,"fingerprint":"a".repeat(64)});
        beat(json!({"decision_contract":1,"functions":{"protocol_version":1,"environments":[pin],
            "bindings":{(f.project.as_str()):{"read":{"pin":binding,"rules":{}}}}}})).await;
        let stored = async || {
            let row = f.sql().await.client().query_one("SELECT function_capability,function_seen_at_ms FROM runbook.runner_runners WHERE id=$1", &[&reg.runner]).await.unwrap();
            (row.get::<_, Option<String>>(0).map(|raw| serde_json::from_str::<Value>(&raw).unwrap()),row.get::<_,Option<i64>>(1))
        };
        let status = async || f.call("GET",&format!("/v1/orgs/{}/runner",f.org),&reg.admin,Value::Null).await.body;
        let (_, seen) = stored().await;
        let before = status().await;
        beat(json!({"status":"unobserved","function_restrictions":{"bindings":{}}})).await;
        let after = status().await;
        assert_eq!(after["runners"][0]["status"],"ready");
        assert_eq!(after["runners"][0]["last_heartbeat_at"],before["runners"][0]["last_heartbeat_at"]);
        // Even repeated failures on one replica must yield to another
        // replica's successful observation, without refreshing its timestamp.
        for _ in 0..2 {
            beat(json!({"status":"offline"})).await;
            let current = status().await;
            assert_eq!(current["runners"][0]["status"], "ready");
            assert_eq!(current["runners"][0]["decision_contract"], 1);
            assert_eq!(current["runners"][0]["last_heartbeat_at"], before["runners"][0]["last_heartbeat_at"]);
        }
        f.sql().await.client().execute(
            "UPDATE runbook.runner_runners SET last_heartbeat_at_ms=last_heartbeat_at_ms-61000 WHERE id=$1",
            &[&reg.runner],
        ).await.unwrap();
        beat(json!({"status":"unobserved"})).await;
        let offline = status().await;
        assert_eq!(offline["runners"][0]["status"], "offline");
        assert!(offline["runners"][0]["decision_contract"].is_null());
        let (cap, at) = stored().await;
        assert_eq!(at,seen);
        let cap = cap.unwrap();
        assert!(cap.get("bindings").is_none());
        assert_eq!(cap["environments"][0],pin);
        beat(json!({"function_restrictions":{"environments":[], "bindings":{(f.project.as_str()):{"read":binding}}}})).await;
        let cap = stored().await.0.unwrap();
        assert_eq!(cap["environments"],json!([]));
        assert!(cap.get("bindings").is_none());
        beat(json!({"function_restrictions":{"withdrawn":true}})).await;
        assert_eq!(stored().await,(None,None));
        beat(json!({"function_error":"bindings_100"})).await;
        assert_eq!(status().await["runners"][0]["function_error"],"bindings_100");
        beat(json!({})).await;
        assert!(status().await["runners"][0].get("function_error").is_none());
    }).await;
}

#[tokio::test]
#[ignore = "private PostgreSQL and release switch"]
async fn draft_test_rejects_write_host_before_committing() {
    if !runbook_server::v06_formats_enabled() {
        return;
    }
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        let mut entry = agent(f, &reg, "v1", 1.0);
        entry["ceiling"]["hosts"] = json!([{"host":"query.example.org","label":"write"}]);
        entry["ceiling"]["credentials"] = json!([]);
        sync(f, &reg, entry).await;
        let source = json!({
            "apiVersion":"therunbook.app/v1","kind":"Runbook","metadata":{"id":"query","title":"Query"},
            "spec":{"steps":[{"id":"group","steps":[
                {"id":"inspect","actor":"agent","agent":{"name":"deploy-checker","max_cost_usd":0.5}}
            ]}]}
        });
        let book = f.call("POST", &format!("/v1/projects/{}/runbooks", f.project),
            &f.token, json!({"source":source.to_string()})).await;
        let rb = book.body["runbook_id"].as_str().unwrap();
        let r = f.request("POST", &format!("/v1/runbooks/{rb}/test-runs"), Some(&f.token),
            &[("if-match", &book.headers["etag"]), ("idempotency-key", "preview")], json!({})).await;
        assert_eq!(r.status, 422, "{}", r.body);
        assert_eq!(r.code(), "test.write_connection");
        let detail = r.body["detail"].as_str().unwrap();
        assert!(detail.contains("deploy-checker") && detail.contains("query.example.org"));
        let count = f.sql().await.client()
            .query_one("SELECT count(*) FROM runbook.draft_test", &[]).await.unwrap();
        assert_eq!(count.get::<_, i64>(0), 0);
    }).await;
}

#[tokio::test]
#[ignore = "private PostgreSQL and release switch"]
async fn draft_test_check_names_blocked_steps_before_the_start() {
    if !runbook_server::v06_formats_enabled() {
        return;
    }
    with_fixture(async |f| {
        let reg = f.register_runner(URL).await;
        f.allow_project(&reg).await;
        let mut entry = agent(f, &reg, "v1", 1.0);
        entry["ceiling"]["hosts"] = json!([]);
        entry["ceiling"]["credentials"] =
            json!([{"id":"secret","name":"warehouse","label":"write","delivery":["proxy"]}]);
        sync(f, &reg, entry).await;
        let source = |step: Value| json!({
            "apiVersion":"therunbook.app/v1","kind":"Runbook","metadata":{"id":"query","title":"Query"},
            "spec":{"steps":[{"id":"look","title":"Look","actor":"human"},{"id":"group","steps":[step]}]}
        }).to_string();
        let agent_step = json!({"id":"load","title":"Load rows","actor":"agent",
            "agent":{"name":"deploy-checker","max_cost_usd":0.5}});
        let book = f.call("POST", &format!("/v1/projects/{}/runbooks", f.project),
            &f.token, json!({"source":source(agent_step)})).await;
        assert_eq!(book.status, 201, "{}", book.body);
        let rb = book.body["runbook_id"].as_str().unwrap();
        let path = format!("/v1/runbooks/{rb}/test-runs");
        let check = f.call("GET", &path, &f.token, Value::Null).await;
        assert_eq!(check.status, 200, "{}", check.body);
        assert_eq!(check.body, json!({"revision":1,"blocked_steps":[{
            "step_id":"load","title":"Load rows","code":"test.write_connection",
            "message":"This step needs write access."
        }]}));
        // The check starts nothing, and the steps before the blocked one can still be tested.
        let count = f.sql().await.client()
            .query_one("SELECT count(*) FROM runbook.draft_test", &[]).await.unwrap();
        assert_eq!(count.get::<_, i64>(0), 0);
        let start = f.request("POST", &path, Some(&f.token),
            &[("if-match", &book.headers["etag"]), ("idempotency-key", "start")], json!({})).await;
        assert_eq!(start.status, 201, "{}", start.body);

        let human = json!({"id":"load","title":"Load rows","actor":"human"});
        let saved = f.request("PATCH", &format!("/v1/runbooks/{rb}/draft"), Some(&f.token),
            &[("if-match", &book.headers["etag"])], json!({"source":source(human)})).await;
        assert_eq!(saved.status, 200, "{}", saved.body);
        let check = f.call("GET", &path, &f.token, Value::Null).await;
        assert_eq!(check.body, json!({"revision":2,"blocked_steps":[]}));
    }).await;
}

#[tokio::test]
#[ignore = "private PostgreSQL"]
async fn drafts_with_a_skill_path_outside_the_project_are_not_saved() {
    with_fixture(async |f| {
        let source = |path: &str| json!({
            "apiVersion":"therunbook.app/v1","kind":"Runbook","metadata":{"id":"query","title":"Query"},
            "spec":{"skills":{"check":path},"steps":[{"id":"look","title":"Look","actor":"human"}]}
        }).to_string();
        let create = format!("/v1/projects/{}/runbooks", f.project);
        let refused = |r: &crate::runner_fixture::Reply| {
            assert_eq!(r.status, 422, "{}", r.body);
            assert_eq!(r.code(), "spec.skill_path");
            let message = r.body["errors"][0]["message"].as_str().unwrap();
            assert!(message.contains("../other/skills/x"), "{message}");
        };
        refused(&f.call("POST", &create, &f.token, json!({"source":source("../other/skills/x")})).await);
        let book = f.call("POST", &create, &f.token, json!({"source":source("./skills/x")})).await;
        assert_eq!(book.status, 201, "{}", book.body);
        let draft = format!("/v1/runbooks/{}/draft", book.body["runbook_id"].as_str().unwrap());
        refused(&f.request("PATCH", &draft, Some(&f.token), &[("if-match", &book.headers["etag"])],
            json!({"source":source("../other/skills/x")})).await);
        let kept = f.call("GET", &draft, &f.token, Value::Null).await;
        assert_eq!(kept.body["revision"], 1);
    }).await;
}
