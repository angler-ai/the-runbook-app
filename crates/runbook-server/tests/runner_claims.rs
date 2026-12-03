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
    let reg = f.register_runner(URL).await;
    f.allow_project(&reg).await;
    sync(f, &reg, agent(f, &reg, "v1", 1.0)).await;
    let source = json!({"apiVersion":"therunbook.app/v1","kind":"Runbook",
        "metadata":{"id":"checks","title":"Checks"},
        "spec":{"steps":[{"id":"check","title":"Check","actor":"agent",
            "connections":["datadog-readonly"],
            "agent":{"name":"deploy-checker","model":"deep","max_cost_usd":0.5}}]}});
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
