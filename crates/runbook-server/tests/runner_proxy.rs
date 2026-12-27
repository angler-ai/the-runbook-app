//! R0-5 on Postgres: the hardened proxy to the runner, against a local
//! mock runner that records what reaches it.
#[path = "support/auth_stub.rs"]
mod auth_stub;
#[path = "../../runbook-store-postgres/tests/support/database.rs"]
mod database;
#[path = "support/runner_fixture.rs"]
mod runner_fixture;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use ed25519_dalek::{Signer, SigningKey};
use opentelemetry::{
    Context, global,
    propagation::TextMapPropagator,
    trace::{SpanKind, TraceContextExt, Tracer},
};
use opentelemetry_sdk::{
    error::OTelSdkResult,
    propagation::TraceContextPropagator,
    trace::{Sampler, SdkTracerProvider, SpanData, SpanExporter},
};
use runbook_core::{
    directory::{DirectoryCommit, DirectoryMutation, DirectoryStore},
    signing::{Jwks, USER_TYP, UserAssertionClaims, verify},
};
use runbook_server::config::AuthConfig;
use runbook_store_postgres::PostgresDirectory;
use runner_fixture::{Fixture, Registered, now_ms, with_fixture_config};
use serde_json::{Value, json};

use std::{
    collections::BTreeMap,
    io::{Read, Write},
    net::TcpListener,
    sync::{Arc, Mutex},
    time::Duration,
};

#[derive(Clone, Debug)]
struct Seen {
    target: String,
    body: Vec<u8>,
    headers: BTreeMap<String, String>,
}
#[derive(Clone)]
struct MockRunner {
    port: u16,
    seen: Arc<Mutex<Vec<Seen>>>,
    group_diff: Arc<Mutex<Value>>,
}
impl MockRunner {
    fn start() -> Self {
        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let runner = Self {
            port: listener.local_addr().unwrap().port(),
            seen: Arc::default(),
            group_diff: Arc::new(Mutex::new(json!({"project_ids":[]}))),
        };
        let shared = runner.clone();
        std::thread::spawn(move || {
            for stream in listener.incoming() {
                let Ok(mut stream) = stream else { continue };
                let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                let mut buffer = Vec::new();
                let mut chunk = [0u8; 4096];
                let end = loop {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break None,
                        Ok(n) => buffer.extend_from_slice(&chunk[..n]),
                    }
                    if let Some(i) = buffer.windows(4).position(|w| w == b"\r\n\r\n") {
                        break Some(i);
                    }
                };
                let Some(end) = end else { continue };
                let head = String::from_utf8_lossy(&buffer[..end]).into_owned();
                let mut lines = head.lines();
                let request = lines.next().unwrap_or_default().to_owned();
                let mut parts = request.split(' ');
                parts.next();
                let target = parts.next().unwrap_or_default().to_owned();
                let headers: BTreeMap<String, String> = lines
                    .filter_map(|l| l.split_once(':'))
                    .map(|(k, v)| (k.trim().to_ascii_lowercase(), v.trim().to_owned()))
                    .collect();
                let length: usize = headers
                    .get("content-length")
                    .and_then(|v| v.parse().ok())
                    .unwrap_or(0);
                let mut body = buffer[end + 4..].to_vec();
                while body.len() < length {
                    match stream.read(&mut chunk) {
                        Ok(0) | Err(_) => break,
                        Ok(n) => body.extend_from_slice(&chunk[..n]),
                    }
                }
                let mut status = "200 OK";
                let data = if target == "/runner/v1/config-review/v1/prepare" {
                    let claims: UserAssertionClaims = serde_json::from_slice(
                        &B64.decode(headers["runbook-assertion"].split('.').nth(1).unwrap()).unwrap(),
                    ).unwrap();
                    if claims.config_review.unwrap().target.contains("old-runner") {
                        status = "404 Not Found";
                        json!({"error":{"code":"route.not_found"}})
                    } else {
                        let original = shared.seen.lock().unwrap().iter().find(|seen| seen.target.ends_with("/apply")).map(|seen| {
                            let prior: UserAssertionClaims=serde_json::from_slice(&B64.decode(seen.headers["runbook-assertion"].split('.').nth(1).unwrap()).unwrap()).unwrap();
                            prior.config_review.unwrap().credential_id
                        });
                        json!({"protocol":"config_review_v1","challenge":claims.jti,"credential_id":original})
                    }
                } else if target == "/runner/v1/proposal-requests" {
                    let change: Value = serde_json::from_slice(&body).unwrap();
                    match change["path"].as_str() {
                        Some("/runner/v1/credentials/missing/revoke") => {
                            status = "404 Not Found";
                            json!({"error":{"code":"credential.not_found"}})
                        }
                        Some("/runner/v1/credentials/old-runner/revoke") => {
                            status = "404 Not Found";
                            json!({"error":{"code":"route.not_found"}})
                        }
                        _ => {
                            status = "202 Accepted";
                            let id = if change["body"]["project_ids"].as_array().is_some_and(|ids| !ids.is_empty()) {
                                "second-group-proposal"
                            } else {
                                "group-proposal"
                            };
                            json!({"id":id,"expires_at":"2099-01-01T00:00:00Z"})
                        }
                    }
                } else if target == "/runner/v1/proposals/group-proposal" {
                    let seen = shared.seen.lock().unwrap();
                    let group = seen.iter().filter(|item| item.target == "/runner/v1/proposal-requests")
                        .filter_map(|item| serde_json::from_slice::<Value>(&item.body).ok())
                        .find_map(|item| item["path"].as_str()?.strip_suffix("/projects")?
                            .rsplit('/').next().map(str::to_owned));
                    json!({"id":"group-proposal","kind":"group.projects","status":"open","target_id":group,
                           "diff":*shared.group_diff.lock().unwrap()})
                } else if target == "/runner/v1/credentials/unrestricted"
                    || target == "/runner/v1/credentials/unrestricted/revoke"
                {
                    // Mirror the runner's project-admin browser requirement. The test verifies
                    // the signature and claims against the public core keys as well.
                    let claims: UserAssertionClaims = serde_json::from_slice(
                        &B64.decode(headers["runbook-assertion"].split('.').nth(1).unwrap()).unwrap(),
                    ).unwrap();
                    if claims.principal == "human" && claims.org_role == "member"
                        && claims.session_hash.is_some() && claims.scopes.iter().any(|s| s == "runner:admin")
                        && claims.project_roles.values().any(|role| role == "admin")
                    {
                        status = "204 No Content";
                        Value::Null
                    } else {
                        status = "403 Forbidden";
                        json!({"error":{"code":"auth.denied"}})
                    }
                } else if target.ends_with("/credentials/oauth_fixture/connect") {
                    oauth_start_reply(&headers, &body)
                } else if target == "/runner/v1/oauth/callback/oauth_fixture" {
                    json!({"connected":true,"test":{"ok":true}})
                } else {
                    json!({"ok":true})
                }
                .to_string();
                shared.seen.lock().unwrap().push(Seen {
                    target,
                    headers,
                    body,
                });
                let _ = write!(
                    stream,
                    "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{data}",
                    data.len()
                );
            }
        });
        runner
    }
    fn url(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }
    fn last(&self) -> Seen {
        self.seen
            .lock()
            .unwrap()
            .last()
            .cloned()
            .expect("a request reached the runner")
    }
    fn count(&self) -> usize {
        self.seen.lock().unwrap().len()
    }
}

async fn return_to_core(f: &Fixture, reg: &Registered, headers: &BTreeMap<String, String>) {
    let propagator = TraceContextPropagator::new();
    let mut inbound = http::HeaderMap::new();
    inbound.insert("traceparent", headers["traceparent"].parse().unwrap());
    let parent = propagator.extract_with_context(
        &Context::new(),
        &opentelemetry_http::HeaderExtractor(&inbound),
    );
    let tracer = global::tracer("runner-fixture");
    let server = parent.with_span(
        tracer
            .span_builder("runner.fixture.server")
            .with_kind(SpanKind::Server)
            .start_with_context(&tracer, &parent),
    );
    let client = server.with_span(
        tracer
            .span_builder("runner.fixture.client")
            .with_kind(SpanKind::Client)
            .start_with_context(&tracer, &server),
    );
    let mut carrier = std::collections::HashMap::new();
    propagator.inject_context(&client, &mut carrier);
    let response = f
        .request(
            "GET",
            &format!("/v1/runner-installs/{}/groups", reg.install),
            Some(&reg.directory),
            &[("traceparent", &carrier["traceparent"])],
            Value::Null,
        )
        .await;
    assert_eq!(response.status, 200);
    client.span().end();
    server.span().end();
}

#[derive(Clone, Debug, Default)]
struct TestSpans(Arc<Mutex<Vec<SpanData>>>);

impl SpanExporter for TestSpans {
    async fn export(&self, batch: Vec<SpanData>) -> OTelSdkResult {
        self.0.lock().unwrap().extend(batch);
        Ok(())
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn sampled_trace_round_trips_through_native_runner_proxy() {
    let spans = TestSpans::default();
    let provider = SdkTracerProvider::builder()
        .with_sampler(Sampler::ParentBased(Box::new(Sampler::AlwaysOn)))
        .with_simple_exporter(spans.clone())
        .build();
    global::set_tracer_provider(provider);
    with_fixture_config(
        |config| config.runner.private_networks = true,
        async |f| {
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            let trace_id = "391665d8aa4a13d6a8a5bea9ea3bebff";
            let browser_span = "9012233445566778";
            let traceparent = format!("00-{trace_id}-{browser_span}-01");
            let reply = f
                .request(
                    "GET",
                    &proxy(&reg, "runner/v1/groups"),
                    Some(&reg.admin),
                    &[
                        ("traceparent", &traceparent),
                        ("tracestate", "fixture=not-a-log-field"),
                        CSRF,
                    ],
                    Value::Null,
                )
                .await;
            assert_eq!(reply.status, 200, "{}", reply.body);
            let forwarded = runner.last();
            let forwarded_context = &forwarded.headers["traceparent"];
            let fields: Vec<_> = forwarded_context.split('-').collect();
            let core_trace = fields[1];
            assert_ne!(core_trace, trace_id);
            return_to_core(f, &reg, &forwarded.headers).await;
            let rejected = f
                .request(
                    "GET",
                    &format!("/v1/runner-installs/{}/groups", reg.install),
                    Some(&reg.claim),
                    &[("traceparent", &traceparent)],
                    Value::Null,
                )
                .await;
            assert_eq!(rejected.status, 403);
            {
                let spans = spans.0.lock().unwrap();
                assert!(
                    spans
                        .iter()
                        .all(|span| span.span_context.trace_id().to_string() != trace_id)
                );
                let root = spans
                    .iter()
                    .find(|span| {
                        span.name == "http.server"
                            && span.span_context.trace_id().to_string() == core_trace
                            && span.parent_span_id == opentelemetry::trace::SpanId::INVALID
                    })
                    .unwrap();
                let mut parent = root.span_context.span_id().to_string();
                for name in [
                    "runner.http.client",
                    "runner.fixture.server",
                    "runner.fixture.client",
                    "http.server",
                ] {
                    let span = spans
                        .iter()
                        .find(|span| span.parent_span_id.to_string() == parent && span.name == name)
                        .unwrap_or_else(|| panic!("missing span: {name}"));
                    assert_eq!(span.span_context.trace_id().to_string(), core_trace);
                    assert!(span.span_context.trace_state().header().is_empty());
                    parent = span.span_context.span_id().to_string();
                }
            }

            let dropped = TestSpans::default();
            let disabled_roots = SdkTracerProvider::builder()
                .with_sampler(Sampler::ParentBased(Box::new(Sampler::AlwaysOff)))
                .with_simple_exporter(dropped.clone())
                .build();
            global::set_tracer_provider(disabled_roots);
            let reply = f
                .request(
                    "GET",
                    "/v1/meta",
                    None,
                    &[("traceparent", &traceparent)],
                    Value::Null,
                )
                .await;
            assert_eq!(reply.status, 200);
            // The unauthenticated request must not continue the caller's trace.
            // Other tests in this binary run concurrently against the same
            // global provider, so only spans in that trace are this request's.
            assert!(
                dropped.0.lock().unwrap().iter().all(|span| span
                    .span_context
                    .trace_id()
                    .to_string()
                    != trace_id)
            );
        },
    )
    .await;
}

async fn with_runner(f: impl AsyncFnOnce(&Fixture, &MockRunner, &Registered)) {
    with_fixture_config(
        |config| config.runner.private_networks = true,
        async |fixture| {
            let runner = MockRunner::start();
            let reg = fixture.register_runner(&runner.url()).await;
            fixture.heartbeat(&reg).await;
            f(fixture, &runner, &reg).await;
        },
    )
    .await;
}
fn proxy(reg: &Registered, path: &str) -> String {
    format!("/v1/runners/{}/proxy/{path}", reg.install)
}
fn oauth_start_reply(headers: &BTreeMap<String, String>, body: &[u8]) -> Value {
    let token = &headers["runbook-assertion"];
    let payload = B64.decode(token.split('.').nth(1).unwrap()).unwrap();
    let claims: UserAssertionClaims = serde_json::from_slice(&payload).unwrap();
    let url = format!("https://auth.example/authorize?state={OAUTH_STATE}");
    let nonce_hash = runbook_core::signing::body_hash(OAUTH_NONCE.as_bytes());
    let request: Value = serde_json::from_slice(body).unwrap();
    let expires = now_ms()
        + if request["binding_hash"] == "skewed" {
            780_000
        } else {
            660_000
        };
    let mut statement = Vec::new();
    for field in [
        "runbook-runner/oauth-start/v1",
        &claims.org_id,
        claims.aud.strip_prefix("runner:").unwrap(),
        "oauth_fixture",
        request["binding_hash"].as_str().unwrap(),
        &url,
        &nonce_hash,
        claims.session_hash.as_deref().unwrap(),
        &claims.jti,
        &expires.to_string(),
        "",
    ] {
        statement.extend((field.len() as u32).to_be_bytes());
        statement.extend(field.as_bytes());
    }
    let key = SigningKey::from_bytes(&[7; 32]);
    let signature = B64.encode(key.sign(&statement).to_bytes());
    let reply_url = if request["binding_hash"] == "tampered" {
        format!("{url}&unexpected=1")
    } else {
        url
    };
    json!({"authorization_url":reply_url,"nonce":OAUTH_NONCE,
        "identity_signature":signature,"expires_at_ms":expires,"request_id":claims.jti})
}

const OAUTH_STATE: &str = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";
const OAUTH_NONCE: &str = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB";
const CSRF: (&str, &str) = ("x-runbook-csrf", "1");

async fn assertion(f: &Fixture, seen: &Seen) -> UserAssertionClaims {
    let jwks: Jwks = serde_json::from_value(
        f.request("GET", "/.well-known/jwks.json", None, &[], Value::Null)
            .await
            .body,
    )
    .unwrap();
    verify(
        &jwks,
        &seen.headers["runbook-assertion"],
        USER_TYP,
        now_ms() / 1000,
    )
    .unwrap()
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn path_outside_allow_list_is_404() {
    with_runner(async |f, runner, reg| {
        for path in [
            "runner/v1/secrets",
            "internal/seal",
            "runner/v1/groups/../credentials",
            "runner/v1/policy/extra",
            "runner/v1/groups/%2e%2e",
            "runner/v1/groups/.",
            "runner/v1/groups/%2F",
        ] {
            let reply = f
                .request(
                    "GET",
                    &proxy(reg, path),
                    Some(&reg.admin),
                    &[CSRF],
                    Value::Null,
                )
                .await;
            assert_eq!(reply.status, 404, "{path}: {}", reply.body);
        }
        // A known path with a method it doesn't have.
        let reply = f
            .request(
                "DELETE",
                &proxy(reg, "runner/v1/policy"),
                Some(&reg.admin),
                &[CSRF],
                Value::Null,
            )
            .await;
        assert_eq!(reply.status, 404);
        assert_eq!(runner.count(), 0, "nothing reached the runner");
        let ok = f
            .request(
                "GET",
                &proxy(reg, "runner/v1/groups"),
                Some(&reg.admin),
                &[CSRF],
                Value::Null,
            )
            .await;
        assert_eq!(ok.status, 200, "{}", ok.body);
        assert_eq!(ok.body, json!({"ok": true}));
        assert_eq!(runner.last().target, "/runner/v1/groups");
        // Another install's ID is not found.
        let other = f
            .request(
                "GET",
                "/v1/runners/ri_00000000000000000000000001/proxy/runner/v1/groups",
                Some(&reg.admin),
                &[CSRF],
                Value::Null,
            )
            .await;
        assert_eq!(other.status, 404);
    })
    .await;
}

#[test]
fn auth_stub_child() {
    if std::env::var_os(auth_stub::ENV).is_some() {
        auth_stub::run();
    }
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn hosted_mcp_proxies_runner_reads_with_the_oauth_agent_scope() {
    let files = auth_stub::Files::new("mcp-runner");
    files.put_session("browser", "owner-auth", "owner@example.test");
    let grants = [
        ("trb_oat_runner_read", "runner:read", None),
        (
            "trb_oat_runbooks_read",
            "runbooks:read",
            Some("auth.scope_missing"),
        ),
    ];
    files.update(|sessions| {
        for (token, scope, _) in grants {
            let mut grant = sessions["browser"].clone();
            grant["session_id"] = json!(token);
            grant["scope"] = json!(scope);
            grant["resource"] = json!("https://runbooks.example/mcp");
            sessions.insert(token.into(), grant);
        }
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| {
            config.runner.private_networks = true;
            config.auth = Some(auth);
        },
        async |f| {
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory
                .commit(DirectoryCommit {
                    org_id: f.org.clone(),
                    expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                    mutations: vec![DirectoryMutation::BindVerifiedEmail {
                        user_id: f.user.clone(),
                        email: "owner@example.test".into(),
                    }],
                })
                .await
                .unwrap();
            let client = f.worker.client();
            let child = client.auth_child().unwrap();
            assert!(child.wait_ready(Duration::from_secs(20)));
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;

            for (token, _, expected_error) in grants {
                let reply = f
                    .request(
                        "POST",
                        "/mcp",
                        Some(token),
                        &[("accept", "application/json, text/event-stream")],
                        json!({"jsonrpc":"2.0","id":1,"method":"tools/call","params":{
                            "name":"list_runner_agents",
                            "arguments":{"install_id":reg.install,"project_id":f.project}
                        }}),
                    )
                    .await;
                assert_eq!(reply.status, 200, "{}", reply.body);
                let result = &reply.body["result"];
                let content = result["content"][0]["text"].as_str().unwrap();
                if let Some(code) = expected_error {
                    assert_eq!(result["isError"], true, "{result}");
                    let control: Value =
                        serde_json::from_str(content.lines().next().unwrap()).unwrap();
                    assert_eq!(control["error"]["code"], code);
                } else {
                    assert_eq!(result["isError"], false, "{result}");
                    assert!(
                        content.lines().any(|line| line == r#"{"ok":true}"#),
                        "{result}"
                    );
                    let claims = assertion(f, &runner.last()).await;
                    assert_eq!(claims.principal, "agent");
                    assert_eq!(claims.sponsor_id.as_deref(), Some(f.user.as_str()));
                    assert_eq!(claims.scopes, ["runner:read"]);
                }
            }
            let browser = f
                .request(
                    "GET",
                    &proxy(&reg, "runner/v1/groups"),
                    None,
                    &[("cookie", "__Host-runbook.session_token=browser")],
                    Value::Null,
                )
                .await;
            assert_eq!(browser.status, 403, "{}", browser.body);
            assert_eq!(browser.code(), "auth.csrf");
            assert_eq!(runner.count(), 1);
        },
    )
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn runner_oauth_callback_uses_the_initiating_browser_and_signs_a_fixed_post() {
    let files = auth_stub::Files::new("runner-oauth");
    for browser in ["fresh-browser", "other-browser"] {
        files.put_session(browser, "owner-auth", "owner@example.test");
    }
    files.update(|sessions| {
        sessions.get_mut("other-browser").unwrap()["mfa_enrolled"] = json!(true);
        let fresh = sessions.get_mut("fresh-browser").unwrap();
        fresh["mfa_verified_at"] = json!(now_ms());
        fresh["mfa_method"] = json!("totp");
        fresh["mfa_enrolled"] = json!(true);
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| {
            config.runner.private_networks = true;
            config.auth = Some(auth);
        },
        async |f| {
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory.commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![DirectoryMutation::BindVerifiedEmail {
                    user_id: f.user.clone(), email: "owner@example.test".into(),
                }],
            }).await.unwrap();
            assert!(f.worker.client().auth_child().unwrap().wait_ready(Duration::from_secs(20)));
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            let key = SigningKey::from_bytes(&[7; 32]);
            let identity = f.call("PUT", &format!("/v1/orgs/{}/runner/vault-identity", f.org),
                &f.admin_pat().await, json!({"public_key": B64.encode(key.verifying_key().to_bytes())})).await;
            assert_eq!(identity.status, 204, "{}", identity.body);
            let start = proxy(&reg, "runner/v1/credentials/oauth_fixture/connect");
            let origin = ("origin", "https://runbooks.example");
            let browser = "__Host-runbook.session_token=fresh-browser";
            let other = "__Host-runbook.session_token=other-browser";
            assert_eq!(f.request("POST", &start, None, &[CSRF, origin, ("cookie", other)], json!({"binding_hash":"fixture"}))
                .await.code(), "auth.mfa_step_up");
            let tampered = f.request("POST", &start, None, &[CSRF, origin, ("cookie", browser)],
                json!({"binding_hash":"tampered"})).await;
            assert_eq!(tampered.code(), "runner.bad_response");
            assert!(!tampered.headers.contains_key("set-cookie"));
            let skewed = f.request("POST", &start, None, &[CSRF, origin, ("cookie", browser)],
                json!({"binding_hash":"skewed"})).await;
            assert_eq!(skewed.code(), "runner.oauth_clock_skew");
            assert!(!skewed.headers.contains_key("set-cookie"));
            let launch = f.request("POST", &start, None, &[CSRF, origin, ("cookie", browser)], json!({"binding_hash":"fixture"})).await;
            assert_eq!(launch.status, 200, "{}", launch.body);
            assert!(launch.body.get("nonce").is_none());
            let nonce_cookie = launch.headers["set-cookie"].split(';').next().unwrap();
            assert_eq!(assertion(f, &runner.last()).await.fresh_mfa, Some(true));
            let code = "synthetic-native-callback-marker";
            let callback = format!("/v1/runner/oauth/callback/oauth_fixture?code={code}&state={OAUTH_STATE}&iss=https%3A%2F%2Fauth.example");
            for cookie in [browser.to_owned(), format!("{other}; {nonce_cookie}")] {
                let refusal = f.request("GET", &callback, None, &[("cookie", &cookie)], Value::Null).await;
                assert_eq!(refusal.status, 303);
                assert!(refusal.headers["location"].ends_with(".failed"));
            }
            assert_eq!(runner.count(), 3);
            let response = f.request("GET", &callback, None,
                &[("cookie", &format!("{browser}; {nonce_cookie}"))], Value::Null).await;
            assert_eq!(response.status, 303);
            assert_eq!(response.headers["cache-control"], "no-store");
            assert_eq!(response.headers["referrer-policy"], "no-referrer");
            assert!(response.headers["location"].ends_with(".connected"));
            assert!(response.headers["set-cookie"].contains("Max-Age=0"));
            let forwarded = runner.last();
            assert_eq!(forwarded.target, "/runner/v1/oauth/callback/oauth_fixture");
            assert!(!forwarded.headers.contains_key("cookie"));
            let body: Value = serde_json::from_slice(&forwarded.body).unwrap();
            assert_eq!(body, json!({"code":code,"state":OAUTH_STATE,"iss":"https://auth.example","nonce":OAUTH_NONCE}));
            let claims = assertion(f, &forwarded).await;
            assert_eq!(claims.htm, "POST");
            assert_eq!(claims.htu, forwarded.target);
            assert_eq!(claims.bh, runbook_core::signing::body_hash(&forwarded.body));
            assert_eq!(claims.session_hash.as_deref(), Some(runbook_core::signing::body_hash(b"sess_fresh-browser").as_str()));
            let confirm = proxy(&reg, "runner/v1/credentials/oauth_fixture/oauth-confirm");
            let confirmation = json!({"binding_hash":"fixture","confirm_account":OAUTH_STATE});
            let from_pat = f.request("POST", &confirm, Some(&f.admin_pat().await), &[CSRF, origin], confirmation.clone()).await;
            assert_eq!(from_pat.status, 403);
            let from_browser = f.request("POST", &confirm, None, &[CSRF, origin, ("cookie", browser)], confirmation).await;
            assert_eq!(from_browser.status, 200, "{}", from_browser.body);
            assert_eq!(assertion(f, &runner.last()).await.session_hash, claims.session_hash);
            assert!(!files.log().into_iter().any(|entry| entry.to_string().contains(code)));
        },
    ).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn mfa_blocked_agent_files_changes_and_fresh_browser_can_apply_group_projects() {
    use runbook_core::{
        credentials::{ActorKind, Scope},
        directory::{MfaRequirement, OrgSecurity},
    };

    let files = auth_stub::Files::new("runner-proposals");
    for session in ["fresh-browser", "stale-browser"] {
        files.put_session(session, "owner-auth", "owner@example.test");
    }
    files.put_session("partial-agent", "owner-auth", "owner@example.test");
    files.update(|sessions| {
        sessions.get_mut("partial-agent").unwrap()["scope"] = json!("runner:admin");
        for (session, at) in [
            ("fresh-browser", now_ms()),
            ("stale-browser", now_ms() - 86_400_000),
        ] {
            sessions.get_mut(session).unwrap()["mfa_verified_at"] = json!(at);
            sessions.get_mut(session).unwrap()["mfa_method"] = json!("totp");
            sessions.get_mut(session).unwrap()["mfa_enrolled"] = json!(true);
        }
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| {
            config.runner.private_networks = true;
            config.auth = Some(auth);
        },
        async |f| {
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            let agent = f.pat(&f.user, ActorKind::Agent, &[Scope::RunnerAdmin]).await;
            let person = f.admin_pat().await;
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory.commit(DirectoryCommit {
                org_id: f.org.clone(),
                expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                mutations: vec![
                    DirectoryMutation::BindVerifiedEmail { user_id: f.user.clone(), email: "owner@example.test".into() },
                    DirectoryMutation::SetOrgSecurity {
                        policy: OrgSecurity { require_mfa: MfaRequirement::Admins, ..OrgSecurity::default() },
                        actor: f.user.clone(), occurred_at_ms: now_ms(),
                    },
                ],
            }).await.unwrap();
            assert!(f.worker.client().auth_child().unwrap().wait_ready(Duration::from_secs(20)));

            let groups = format!("/v1/orgs/{}/runner/groups/{}/projects", f.org, reg.group);
            let response = f.call("PUT", &groups, &agent, json!({"project_ids":[]})).await;
            assert_eq!(response.status, 202, "{}", response.body);
            let seen = runner.last();
            assert_eq!(seen.target, "/runner/v1/proposal-requests");
            let claims = assertion(f, &seen).await;
            assert_eq!(claims.principal, "agent");
            assert!(claims.group_projects_approval.is_none());
            assert_eq!(serde_json::from_slice::<Value>(&seen.body).unwrap(), json!({
                "method":"PUT","path":format!("/runner/v1/groups/{}/projects", reg.group),"body":{"project_ids":[]},
            }));
            let status = format!("/v1/orgs/{}/runner", f.org);
            assert_eq!(f.call("GET", &status, &person, Value::Null).await.body["groups"][0]["all_projects"], true);
            assert_eq!(f.call("PUT", &groups, &person, json!({"project_ids":[]})).await.code(),
                "auth.mfa_token_replacement_required");

            let secret = proxy(&reg, "runner/v1/credentials/example/secrets/token");
            assert_eq!(f.request("POST", &secret, Some(&agent), &[CSRF], json!({})).await.status, 403);
            assert_eq!(runner.count(), 1);
            let patch = proxy(&reg, "runner/v1/policy");
            assert_eq!(f.request("PUT", &patch, Some(&agent), &[CSRF], json!({"org_concurrency":1})).await.status, 202);
            assert_eq!(runner.last().target, "/runner/v1/proposal-requests");

            let approve = proxy(&reg, "runner/v1/proposals/group-proposal/approve");
            let origin = ("origin", "https://runbooks.example");
            assert_eq!(f.request("POST", &approve, None,
                &[CSRF, origin, ("cookie", "__Host-runbook.session_token=stale-browser")], json!({}))
                .await.code(), "auth.mfa_step_up");
            assert_eq!(runner.count(), 2);
            let partial = f.request("PUT", &patch, None,
                &[CSRF, origin, ("cookie", "__Host-runbook.session_token=partial-agent")],
                json!({"org_concurrency":1})).await;
            assert_eq!(partial.code(), "auth.mfa_required", "{}", partial.body);
            assert_eq!(runner.count(), 2);

            for (id, status, code) in [
                ("missing", 404, "credential.not_found"),
                ("old-runner", 403, "auth.mfa_token_replacement_required"),
            ] {
                let revoke = proxy(&reg, &format!("runner/v1/credentials/{id}/revoke"));
                let response = f.request("POST", &revoke, Some(&agent), &[CSRF], Value::Null).await;
                let actual = if status == 404 { response.body["error"]["code"].as_str().unwrap_or("") } else { response.code() };
                assert_eq!((response.status, actual), (status, code), "{}", response.body);
            }
            let callback = format!("/v1/runner-installs/{}/group-project-proposals/group-proposal/apply", reg.install);
            assert_eq!(f.call("POST", &callback, &reg.directory, json!({"assertion":seen.headers["runbook-assertion"]})).await.status, 403);

            let browser = ("cookie", "__Host-runbook.session_token=fresh-browser");
            *runner.group_diff.lock().unwrap() = json!({"project_ids":[f.project]});
            let calls = runner.count();
            let refusal = f.request("POST", &approve, None, &[CSRF, origin, browser], json!({})).await;
            assert_eq!(refusal.status, 409, "{}", refusal.body);
            assert_eq!(runner.count(), calls + 1, "core should only read the proposal");
            assert_eq!(f.call("GET", &status, &person, Value::Null).await.body["groups"][0]["all_projects"], true);
            *runner.group_diff.lock().unwrap() = json!({"project_ids":[]});
            assert_eq!(f.request("POST", &approve, None, &[CSRF, origin, browser], json!({})).await.status, 200);
            let seen = runner.last();
            let approval = assertion(f, &seen).await.group_projects_approval.unwrap();
            assert_eq!(approval.group.as_str(), reg.group);
            let apply = json!({"assertion":seen.headers["runbook-assertion"]});
            for _ in 0..2 {
                let response = f.call("POST", &callback, &reg.directory, apply.clone()).await;
                assert_eq!(response.status, 204, "{}", response.body);
            }
            assert_eq!(f.call("GET", &status, &person, Value::Null).await.body["groups"][0]["all_projects"], false);
            let sql = f.sql().await;
            let audit: i64 = sql.client().query_one(
                "SELECT count(*) FROM runbook.runner_group_access_audit WHERE proposal_id = 'group-proposal'",
                &[],
            ).await.unwrap().get(0);
            assert_eq!(audit, 1);
        },
    ).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn unrestricted_credential_revocation_forwards_project_admin_browser_session() {
    use runbook_core::credentials::{ActorKind, Scope};
    let files = auth_stub::Files::new("runner-unrestricted-revoke");
    files.put_session(
        "project-browser",
        "project-auth",
        "project-admin@example.test",
    );
    files.update(|sessions| {
        let session = sessions.get_mut("project-browser").unwrap();
        session["mfa_verified_at"] = json!(now_ms());
        session["mfa_method"] = json!("totp");
        session["mfa_enrolled"] = json!(true);
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| {
            config.runner.private_networks = true;
            config.auth = Some(auth);
        },
        async |f| {
            let user = f.member("Project admin", Some("admin")).await;
            let pat = f.pat(&user, ActorKind::Human, &[Scope::RunnerAdmin]).await;
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory
                .commit(DirectoryCommit {
                    org_id: f.org.clone(),
                    expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                    mutations: vec![DirectoryMutation::BindVerifiedEmail {
                        user_id: user.clone(),
                        email: "project-admin@example.test".into(),
                    }],
                })
                .await
                .unwrap();
            assert!(
                f.worker
                    .client()
                    .auth_child()
                    .unwrap()
                    .wait_ready(Duration::from_secs(20))
            );

            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            for (method, path) in [
                ("POST", "runner/v1/credentials/unrestricted/revoke"),
                ("DELETE", "runner/v1/credentials/unrestricted"),
            ] {
                let target = proxy(&reg, path);
                let denied = f
                    .request(method, &target, Some(&pat), &[CSRF], Value::Null)
                    .await;
                assert_eq!(denied.status, 403, "{}", denied.body);
                assert!(assertion(f, &runner.last()).await.session_hash.is_none());

                let browser = f
                    .request(
                        method,
                        &target,
                        None,
                        &[
                            CSRF,
                            ("origin", "https://runbooks.example"),
                            ("cookie", "__Host-runbook.session_token=project-browser"),
                        ],
                        Value::Null,
                    )
                    .await;
                assert_eq!(browser.status, 204, "{}", browser.body);
                let claims = assertion(f, &runner.last()).await;
                assert_eq!(
                    claims.session_hash,
                    Some(runbook_core::signing::body_hash(b"sess_project-browser"))
                );
                assert_eq!(claims.project_roles[f.project.as_str()], "admin");
                assert_eq!(claims.org_role, "member");
            }
        },
    )
    .await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn agent_proposals_do_not_depend_on_mfa_blocking_the_write() {
    use runbook_core::{
        credentials::{ActorKind, Scope, secret_hash},
        directory::{MfaRequirement, OrgSecurity},
    };
    with_fixture_config(
        |config| config.runner.private_networks = true,
        async |f| {
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            let agent = f.pat(&f.user, ActorKind::Agent, &[Scope::RunnerAdmin]).await;
            f.sql().await.client().execute(
                r#"UPDATE runbook.credential SET payload = jsonb_set(payload::jsonb, '{management}', '{"fresh_mfa_at_issue":true}')::text WHERE secret_hash = $1"#,
                &[&secret_hash(&agent).as_bytes().as_slice()],
            ).await.unwrap();
            let directory = PostgresDirectory::new(f.config.database.clone());
            let group = format!("/v1/orgs/{}/runner/groups/{}/projects", f.org, reg.group);
            for require_mfa in [MfaRequirement::Off, MfaRequirement::Admins] {
                directory.commit(DirectoryCommit {
                    org_id: f.org.clone(),
                    expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                    mutations: vec![DirectoryMutation::SetOrgSecurity {
                        policy: OrgSecurity { require_mfa, ..OrgSecurity::default() },
                        actor: f.user.clone(), occurred_at_ms: now_ms(),
                    }],
                }).await.unwrap();
                for (method, path, body) in [
                    ("POST", "runner/v1/environments", json!({"name":"fixture"})),
                    ("PUT", "runner/v1/environment-registries", json!({"items":["example.org"]})),
                    ("POST", "runner/v1/anthropic/vaults", json!({"name":"fixture"})),
                ] {
                    let response = f.request(method, &proxy(&reg, path), Some(&agent), &[CSRF], body).await;
                    assert_eq!(response.status, 202, "{require_mfa:?} {path} {}", response.body);
                    assert_eq!(runner.last().target, "/runner/v1/proposal-requests");
                }

                let projects = if require_mfa == MfaRequirement::Off { json!({"project_ids":[]}) } else { json!({"project_ids":[f.project]}) };
                let response = f.call("PUT", &group, &agent, projects).await;
                assert_eq!(response.status, 202, "{require_mfa:?} {}", response.body);
                assert_eq!(runner.last().target, "/runner/v1/proposal-requests");

                let pause = proxy(&reg, &format!("runner/v1/projects/{}/agents/fixture/pause", f.project));
                assert_eq!(f.request("POST", &pause, Some(&agent), &[CSRF], Value::Null).await.status, 200);
                assert!(runner.last().target.ends_with("/agents/fixture/pause"));
            }
        },
    ).await;
}

#[tokio::test]
#[ignore = "requires DATABASE_URL; owned databases only"]
async fn config_review_negotiates_before_dispatch_and_never_falls_back() {
    use runbook_core::credentials::{ActorKind, Scope};
    let files = auth_stub::Files::new("config-review");
    files.put_session("fresh", "owner-auth", "owner@example.test");
    files.put_session("exempt", "owner-auth", "owner@example.test");
    files.update(|sessions| {
        sessions.get_mut("exempt").unwrap()["mfa_enrolled"] = json!(false);
        let fresh = sessions.get_mut("fresh").unwrap();
        fresh["mfa_verified_at"] = json!(now_ms());
        fresh["mfa_method"] = json!("totp");
        fresh["mfa_enrolled"] = json!(true);
    });
    let mut auth = AuthConfig::new(auth_stub::command("auth_stub_child"));
    auth.child_env = files.env();
    auth.methods = vec!["email".into()];
    with_fixture_config(
        |config| {
            config.auth = Some(auth);
            config.runner.private_networks = true;
        },
        async |f| {
            let runner = MockRunner::start();
            let reg = f.register_runner(&runner.url()).await;
            f.heartbeat(&reg).await;
            let agent = f
                .pat(&f.user, ActorKind::Agent, &[Scope::RunnerAdmin])
                .await;
            let headers = [CSRF, ("if-match", "\"tag\""), ("idempotency-key", "once")];
            let legacy = proxy(
                &reg,
                &format!("runner/v1/projects/{}/agents/a/pause", f.project),
            );
            assert_eq!(
                f.request("POST", &legacy, Some(&agent), &headers, json!({}))
                    .await
                    .status,
                200
            );
            assert!(runner.last().target.ends_with("/a/pause"));
            let advert = f
                .call(
                    "POST",
                    &format!("/v1/runner-installs/{}/heartbeat", reg.install),
                    &reg.directory,
                    json!({"config_review_v1":true,"runners":[]}),
                )
                .await;
            assert_eq!(advert.status, 204, "{}", advert.body);
            // A heartbeat from an old peer must never re-enable direct writes.
            f.heartbeat(&reg).await;
            let before = runner.count();
            let discovery = f
                .request(
                    "POST",
                    &proxy(&reg, "runner/v1/mcp-servers/s/discover"),
                    Some(&agent),
                    &headers,
                    json!({}),
                )
                .await;
            assert_eq!(discovery.status, 403, "{}", discovery.body);
            assert_eq!(discovery.body["code"], "auth.browser_session_required");
            let url = discovery.body["review_url"].as_str().unwrap();
            assert!(url.contains("://") && url.ends_with("/runner/connections"));
            assert_eq!(runner.count(), before);
            for (name, status) in [("old-runner", 409), ("a", 200)] {
                let path = format!("runner/v1/projects/{}/agents/{name}/pause", f.project);
                let result = f
                    .request(
                        "POST",
                        &proxy(&reg, &path),
                        Some(&agent),
                        &headers,
                        json!({}),
                    )
                    .await;
                assert_eq!(result.status, status, "{}", result.body);
                let last = runner.last();
                let claims = assertion(f, &last).await;
                let review = claims.config_review.unwrap();
                assert_eq!(review.target, format!("/{path}"));
                assert_eq!(review.if_match.as_deref(), Some("\"tag\""));
                assert!(review.credential_id.starts_with("pat:"));
                assert_eq!(review.idempotency_key, "once");
                assert_eq!(review.policy_revision, 0);
                assert_eq!(claims.bh, runbook_core::signing::body_hash(&last.body));
                assert!(
                    last.target
                        .ends_with(if status == 409 { "/prepare" } else { "/apply" })
                );
            }
            assert_eq!(runner.count(), before + 3);
            let approve = proxy(&reg, "runner/v1/proposals/cfg_abc/approve");
            let decision = json!({"review_digest":"reviewed"});
            for pat in [&agent, &reg.admin] {
                let denied = f
                    .request("POST", &approve, Some(pat), &headers, decision.clone())
                    .await;
                assert_eq!(denied.status, 403, "{}", denied.body);
            }
            assert_eq!(runner.count(), before + 3);
            assert!(
                f.worker
                    .client()
                    .auth_child()
                    .unwrap()
                    .wait_ready(Duration::from_secs(20))
            );
            let directory = PostgresDirectory::new(f.config.database.clone());
            directory
                .commit(DirectoryCommit {
                    org_id: f.org.clone(),
                    expected_revision: directory.snapshot(&f.org).await.unwrap().revision,
                    mutations: vec![DirectoryMutation::BindVerifiedEmail {
                        user_id: f.user.clone(),
                        email: "owner@example.test".into(),
                    }],
                })
                .await
                .unwrap();
            let browser = [
                CSRF,
                ("origin", "https://runbooks.example"),
                ("cookie", "__Host-runbook.session_token=fresh"),
                ("idempotency-key", "approve"),
            ];
            let response = f.request("POST", &approve, None, &browser, decision).await;
            assert_eq!(response.status, 200, "{}", response.body);
            let last = runner.last();
            let signed = assertion(f, &last).await;
            assert_eq!(signed.fresh_mfa, Some(true));
            assert!(signed.session_hash.is_some());
            assert_eq!(signed.principal, "human");
            let mut exempt = browser;
            exempt[2].1 = "__Host-runbook.session_token=exempt";
            let result = f
                .request(
                    "POST",
                    &approve,
                    None,
                    &exempt,
                    json!({"review_digest":"reviewed"}),
                )
                .await;
            assert_eq!(result.status, 200, "{}", result.body);
            assert!(
                assertion(f, &runner.last())
                    .await
                    .config_review
                    .unwrap()
                    .mfa_exempt
            );
            let body: Value = serde_json::from_slice(&last.body).unwrap();
            assert_eq!(body["submitter"]["user_id"], json!(f.user));
            assert_eq!(
                body["submitter"]["project_roles"][f.project.to_string()],
                "admin"
            );
            assert!(
                body["submitter"]["credential_id"]
                    .as_str()
                    .unwrap()
                    .starts_with("pat:")
            );
        },
    )
    .await;
}
