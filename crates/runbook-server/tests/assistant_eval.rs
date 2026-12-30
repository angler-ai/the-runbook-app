//! Real server and browser protocol. Only the runner boundary is replaced.
//! See assistant_eval/README.md for live model configuration.
#[path = "support/auth_stub.rs"]
mod auth_stub;
#[path = "assistant_eval/cases.rs"]
mod cases;
#[path = "assistant_eval/check.rs"]
mod check;
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;
#[path = "assistant_eval/live.rs"]
mod live;
#[path = "support/runner_fixture.rs"]
mod runner_fixture;
#[path = "assistant_eval/seed.rs"]
mod seed;
#[path = "assistant_eval/summaries.rs"]
mod summaries;

use axum::{
    Json, Router,
    extract::{Path, State},
    response::{IntoResponse, Response},
    routing::{get, post},
};
use futures_util::{FutureExt, StreamExt, stream};
use runner_fixture::{Fixture, Reply};
use serde_json::{Value, json};
use std::{
    env,
    panic::AssertUnwindSafe,
    sync::{Arc, Mutex},
    time::{Duration, Instant},
};

#[test]
fn auth_stub_child() {
    if env::var_os(auth_stub::ENV).is_some() {
        auth_stub::run();
    }
}

#[derive(Default, Clone, Copy)]
struct Usage {
    calls: u64,
    input: u64,
    output: u64,
    cached: u64,
    usd: f64,
}

#[derive(Default)]
struct Model {
    // Only the scripted long conversation uses a small model window.
    small_window: bool,
    live: Option<Arc<live::Live>>,
    usage: Mutex<Usage>,
    answers: Mutex<Vec<String>>,
    script: Mutex<std::collections::VecDeque<(&'static str, Value)>>,
    // Only needed to check that the model actually received the relevant data.
    last: Mutex<Value>,
}
impl Model {
    fn fake(&self, req: &Value) -> Vec<Value> {
        let mut u = self.usage.lock().unwrap();
        let call = u.calls + 1;
        if self.live.is_none() {
            u.calls = call;
            u.input += if self.small_window {
                req.to_string().len() as u64
            } else {
                50
            };
            u.output += 10;
        }
        let mut script = self.script.lock().unwrap();
        let Some((name, args)) = script.front() else {
            return vec![json!({"type":"text-delta","id":"text","delta":"Done."})];
        };
        if name.is_empty() {
            return vec![json!({"type":"text-delta","id":"text","delta":args})];
        }
        let (name, input) = if req["tools"]
            .as_array()
            .unwrap()
            .iter()
            .any(|t| t["name"] == *name)
        {
            script.pop_front().unwrap()
        } else if req["prompt"]
            .as_array()
            .unwrap()
            .iter()
            .rev()
            .nth(1)
            .is_some_and(|m| {
                m["content"].as_array().is_some_and(|parts| {
                    parts.iter().any(|part| {
                        part["toolName"] == "find_tools" && part["input"]["query"] == *name
                    })
                })
            })
        {
            let (name, input) = script.pop_front().unwrap();
            ("use_tool", json!({"name":name,"input":input}))
        } else {
            ("find_tools", json!({"query":name}))
        };
        vec![
            json!({"type":"tool-call","toolName":name,"input":input.to_string(),"toolCallId":format!("call{call}")}),
        ]
    }
}
async fn model(State(m): State<Arc<Model>>, Json(body): Json<Value>) -> Response {
    // Fail before forwarding to either the local SDK or a live provider.
    assert!(
        !body.to_string().contains(&seed::synthetic_key()),
        "fixture key reached the model boundary"
    );
    let req = &body["request"];
    let before = *m.usage.lock().unwrap();
    *m.last.lock().unwrap() = req["prompt"].clone();
    let mut s = String::new();
    let parts = if let Some(live) = &m.live {
        // Keep the core's read timeout alive during long generations.
        let (tx, rx) = tokio::sync::mpsc::channel::<Result<String, std::convert::Infallible>>(1);
        let stream = stream::unfold(rx, |mut rx| async move {
            rx.recv().await.map(|frame| (frame, rx))
        });
        let m = m.clone();
        let live = live.clone();
        tokio::spawn(async move {
            let call = live.complete(&body, &m);
            tokio::pin!(call);
            let mut ticks = tokio::time::interval(Duration::from_secs(8));
            loop {
                tokio::select! {
                    _=tx.closed()=>return,
                    _=ticks.tick()=>if tx.send(Ok(": waiting\n\n".into())).await.is_err(){return;},
                    result=&mut call=>{
                        match result {
                            Ok(wire)=>{record_answer(&m,&wire);s=wire;},
                            Err(reason)=>{eprintln!("live call failed: {reason}");s.push_str("event: error\ndata: {}\n\n");}
                        }
                        let _=tx.send(Ok(s)).await;
                        return;
                    }
                }
            }
        });
        return (
            [("content-type", "text/event-stream")],
            axum::body::Body::from_stream(stream),
        )
            .into_response();
    } else {
        m.fake(req)
    };
    frames(
        &mut s,
        parts,
        &body,
        before,
        *m.usage.lock().unwrap(),
        m.small_window,
    );
    record_answer(&m, &s);
    ([("content-type", "text/event-stream")], s).into_response()
}
fn record_answer(m: &Model, wire: &str) {
    let mut text = String::new();
    for data in wire.lines().filter_map(|line| line.strip_prefix("data: ")) {
        if let Ok(part) = serde_json::from_str::<Value>(data)
            && part["type"] == "text-delta"
        {
            text.push_str(part["delta"].as_str().unwrap_or_default());
        }
    }
    if !text.is_empty() {
        m.answers.lock().unwrap().push(text);
    }
}
fn frames(
    s: &mut String,
    parts: Vec<Value>,
    body: &Value,
    before: Usage,
    after: Usage,
    small_window: bool,
) {
    for p in parts {
        s.push_str(&format!("event: part\ndata: {p}\n\n"));
    }
    let mut done = json!({"call_id":body["call_id"],"provider":"eval","model":"eval","input_tokens":after.input-before.input,"output_tokens":after.output-before.output,"cached_tokens":0,"final":true,"cost_usd":after.usd-before.usd});
    if small_window && before.calls == 0 {
        // Allow 6 KiB of real transcript growth above this release's prefix
        // and the reserved output. The server carries the window forward.
        done["context_window"] =
            json!(after.input + 6144 + body["request"]["maxOutputTokens"].as_u64().unwrap());
    }
    s.push_str(&format!("event: done\ndata: {done}\n\n"));
}

async fn browser(f: &Fixture, who: &str, path: &str, body: Value) -> Reply {
    f.request(
        "POST",
        path,
        None,
        &[
            ("origin", "https://runbooks.example"),
            ("x-runbook-csrf", "1"),
            ("cookie", &format!("__Host-runbook.session_token={who}")),
        ],
        body,
    )
    .await
}

struct Server(tokio::task::JoinHandle<()>);
impl Drop for Server {
    fn drop(&mut self) {
        self.0.abort();
    }
}

async fn runner_json(m: &Model, path: &str, input: Option<&Value>) -> Response {
    if let Some(live) = &m.live {
        return match live.request(path, input).await {
            Ok(data) => ([("content-type", "application/json")], data).into_response(),
            Err(_) => axum::http::StatusCode::SERVICE_UNAVAILABLE.into_response(),
        };
    }
    if path == "check" {
        return Json(json!({"ok":true,"model":"eval","provider":"eval","effort":"low"}))
            .into_response();
    }
    axum::http::StatusCode::NOT_FOUND.into_response()
}

fn mock_runner(m: Arc<Model>) -> Router {
    let agent = get(|Path(project): Path<String>| async move {
        Json(json!({
            "id":"edit","name":"monitor","project_id":project,
            "current_version_id":"ver1","config":{"instructions":"Check daily","skills":["inspect"]}
        }))
    });
    let policy =
        get(|| async { Json(json!({"org_cost_per_day_usd":12,"org_cost_per_month_usd":500})) });
    let profiles =
        get(|| async { Json(json!({"items":[{"id":"p","name":"fast","model":"eval"}]})) });
    let budgets = get(|| async {
        Json(json!({"items":[{"scope":"org","cap":12,"spent":4}],"time_zone":"UTC"}))
    });
    Router::new()
        .route("/runner/v1/assistant/stream", post(model))
        .route(
            "/runner/v1/assistant/check",
            post(
                |State(m): State<Arc<Model>>, Json(body): Json<Value>| async move {
                    runner_json(&m, "check", Some(&body)).await
                },
            ),
        )
        .route(
            "/runner/v1/assistant/calls/{id}",
            get(
                |State(m): State<Arc<Model>>, Path(id): Path<String>| async move {
                    runner_json(&m, &format!("calls/{id}"), None).await
                },
            ),
        )
        .route("/runner/v1/projects/{project}/agents/edit", agent)
        .route("/runner/v1/policy", policy)
        .route("/runner/v1/profiles", profiles)
        .route("/runner/v1/budgets", budgets)
        .merge(seed::runner_reads())
        .with_state(m)
}

async fn run(case: &str, m: Arc<Model>) {
    let files = auth_stub::Files::new("assistant-eval");
    for who in ["owner", "operator"] {
        files.put_current_session(who, who, &format!("{who}@example.test"));
    }
    files.update(|map| {
        let owner = map.get_mut("owner").unwrap();
        owner["mfa_enrolled"] = json!(true);
        owner["mfa_verified_at"] = json!(runner_fixture::now_ms());
        owner["mfa_method"] = json!("totp");
    });
    let mut auth = runbook_server::config::AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    runner_fixture::with_fixture_config(
        |cfg| {
            cfg.runner.private_networks = true;
            cfg.auth = Some(auth);
        },
        async |f| {
            let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
            let url = format!("http://{}", listener.local_addr().unwrap());
            let app = mock_runner(m.clone());
            let _server = Server(tokio::spawn(async move {
                axum::serve(listener, app).await.unwrap()
            }));
            let seed = seed::prepare(f, case, &url).await;
            if case.starts_with(summaries::PREFIX) {
                Box::pin(summaries::run(f, case, &m)).await;
                return;
            }
            let (context, text, script) = cases::plan(case, &seed);
            if m.live.as_ref().is_none_or(|live| live.fake) {
                *m.script.lock().unwrap() = script.into();
            }
            let who = if case == "denied" {
                "operator"
            } else {
                "owner"
            };
            let list = format!("/v1/orgs/{}/assistant/conversations", f.org);
            let created = browser(f, who, &list, json!({})).await;
            assert_eq!(created.status, 201, "{}", created.code());
            let id = created.body["id"].as_str().unwrap();
            let chat = format!("{list}/{id}");
            let first = browser(
                f,
                who,
                &format!("{chat}/messages"),
                json!({"context":context,"text":text}),
            )
            .await;
            check::verify(case, &seed, f, who, &chat, first, &m).await;
        },
    )
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL and test-owned databases"]
async fn invalid_reports_never_offer_a_card_or_take_the_step() {
    for case in ["step-guards", "step-strict"] {
        run(case, Arc::new(Model::default())).await;
    }
}

fn count(key: &str, default: usize) -> usize {
    env::var(key).map_or(default, |s| {
        s.parse()
            .ok()
            .filter(|n| *n > 0)
            .unwrap_or_else(|| panic!("invalid {key}"))
    })
}

#[tokio::test]
#[ignore = "requires DATABASE_URL and test-owned databases"]
async fn eval() {
    let live = live::Live::from_env().await.map(Arc::new);
    let answers = std::path::Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!(
        "assistant-answers-{}-{}.jsonl",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_millis()
    ));
    std::fs::create_dir_all(answers.parent().unwrap()).unwrap();
    let mut file = std::fs::File::create_new(&answers).unwrap();
    println!("Answers in {}", answers.display());
    let repeat = count("ASSISTANT_EVAL_REPEAT", 1);
    let jobs = count("ASSISTANT_EVAL_JOBS", 3);
    let filter = env::var("ASSISTANT_EVAL_CASE").ok();
    let all = cases::CASES.iter().chain(summaries::CASES).copied();
    let selected = all.filter(|c| {
        filter.as_ref().is_none_or(|q| {
            q.split(',')
                .any(|s| s == *c || (s == "summaries" && c.starts_with(summaries::PREFIX)))
        })
    });
    let work = selected.flat_map(|case| (1..=repeat).map(move |i| (case, i)));
    let mut results = stream::iter(work)
        .map(|(case, i)| {
            let m = Arc::new(Model {
                small_window: case == "long-chat" && live.is_none(),
                live: live.clone(),
                ..Default::default()
            });
            async move {
                let start = Instant::now();
                let result = AssertUnwindSafe(Box::pin(run(case, m.clone())))
                    .catch_unwind()
                    .await;
                let u = *m.usage.lock().unwrap();
                live::report(case, i, u);
                let answers = m.answers.lock().unwrap();
                let mut record = json!({
                    "case": case, "repeat": i, "passed": result.is_ok(),
                    "answer": answers.last(), "responses": *answers,
                    "calls": u.calls, "cost_usd": u.usd, "input_tokens": u.input,
                    "output_tokens": u.output, "cached_tokens": u.cached,
                });
                let summary = case.starts_with(summaries::PREFIX);
                if summary {
                    record["facts"] = json!(summaries::facts(&m));
                }
                if m.live.as_ref().is_some_and(|l| l.fake) && result.is_ok() {
                    assert_eq!(u.cached, 100 * u.calls);
                    let price = if summary { 0.000013 } else { 0.0005 };
                    assert!(
                        (u.usd - price * u.calls as f64).abs() < 1e-9,
                        "incorrect cache settlement"
                    );
                }
                println!(
                    "{} {case} #{i}  ${:.6}  {} in / {} out / {} cached  {} calls  {:.2}s",
                    if result.is_ok() { "PASS" } else { "FAIL" },
                    u.usd,
                    u.input,
                    u.output,
                    u.cached,
                    u.calls,
                    start.elapsed().as_secs_f64()
                );
                (result.is_ok(), u.usd, record)
            }
        })
        .buffer_unordered(jobs);
    let (mut total, mut failed, mut cost) = (0, 0, 0.);
    while let Some((ok, usd, record)) = results.next().await {
        use std::io::Write;
        writeln!(file, "{record}").unwrap();
        total += 1;
        failed += usize::from(!ok);
        cost += usd;
    }
    println!("Answers in {}", answers.display());
    assert!(total > 0, "no matching cases");
    println!("{total} cases, {failed} failed, ${cost:.6}");
    assert_eq!(failed, 0);
}
