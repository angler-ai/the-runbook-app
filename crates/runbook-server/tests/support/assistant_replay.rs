//! Exercise the same conversation across independent HTTP requests and leases.
//! The provider binds a reasoning signature to every preceding input.
use super::*;
use axum::extract::State;
use std::sync::{Arc, Mutex};

type Requests = Arc<Mutex<Vec<Value>>>;
fn thought(v: &Value) -> bool {
    v.to_string().contains("signed-thinking")
}
async fn respond(State(requests): State<Requests>, Json(body): Json<Value>) -> impl IntoResponse {
    let req = &body["request"];
    let prompt = req["prompt"].as_array().unwrap();
    let user = prompt.iter().rposition(|m| m["role"] == "user").unwrap();
    let text = prompt[user]["content"][0]["text"].as_str().unwrap();
    let n = {
        let mut seen = requests.lock().unwrap();
        seen.push(body.clone());
        seen.len()
    };
    let mut buf = String::new();
    if text == "interrupted" {
        for part in [
            json!({"type":"response-metadata","modelId":"alias-target"}),
            json!({"type":"text-delta","id":"p","delta":"Some text before failure."}),
        ] {
            buf.push_str(&format!("event: part\ndata: {part}\n\n"));
        }
        buf.push_str("event: error\ndata: {\"code\":\"assistant.request_invalid\"}\n\n");
    } else if (text == "retry" && thought(req))
        || (text == "context" && thought(req))
        || text == "huge"
        || text == "old-invalid"
        || text == "unavailable"
    {
        buf.push_str("event: part\ndata: {\"type\":\"stream-start\"}\n\n");
        let code = match text {
            "retry" => "assistant.request_invalid",
            "context" | "huge" => "assistant.context_length",
            "old-invalid" => "assistant.model_failed",
            _ => "assistant.model_unavailable",
        };
        buf.push_str(&format!("event: error\ndata: {}\n\n", json!({"code":code})));
    } else {
        let mut part = |v: Value| buf.push_str(&format!("event: part\ndata: {v}\n\n"));
        part(json!({"type":"reasoning-delta","id":"r","delta":"signed-thinking"}));
        part(
            json!({"type":"reasoning-end","id":"r","providerMetadata":{"anthropic":{"signature":format!("signature{n}")}}}),
        );
        let next = match (text, prompt.len() - user) {
            ("draft", 1) => Some(("load_guide", json!({"topic":"runbook"}))),
            ("draft", 3) => Some(("find_tools", json!({"query":"update_project"}))),
            ("draft", 5) => Some(("use_tool", json!({"name":"update_project","input":{}}))),
            ("draft", 7) => Some(("use_tool", json!({"name":"list_projects","input":{}}))),
            ("draft", 9) => Some((
                "use_tool",
                json!({"name":"open_page","input":{"href":"/home"}}),
            )),
            _ => None,
        };
        if let Some((name, input)) = next {
            part(
                json!({"type":"tool-call","toolName":name,"toolCallId":format!("id{n}"),"input":input.to_string(),"providerMetadata":{"google":{"thoughtSignature":"provider-only"}}}),
            );
        } else {
            part(json!({"type":"text-delta","id":"p","delta":"Finished"}));
        }
        let done = json!({"call_id":body["call_id"],"final":true,"input_tokens":200,"output_tokens":40,"cached_tokens":0,"provider":"fake","cost_usd":0.01,"model":body["profile_id"]});
        buf.push_str(&format!("event: done\ndata: {done}\n\n"));
    }
    ([("content-type", "text/event-stream")], buf)
}

#[tokio::test]
#[ignore = "owned Postgres database"]
async fn extensions_and_resets() {
    let (_files, auth) = super::interop::owner_auth("assistant-replay");
    with_fixture_config(
        |cfg| {
            cfg.runner.private_networks = true;
            cfg.auth = Some(auth);
        },
        exercise,
    )
    .await;
}

async fn exercise(f: &Fixture) {
    super::interop::bind_owner(f).await;
    let requests = Requests::default();
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    let app=Router::new().route("/runner/v1/assistant/stream",post(respond))
        .route("/runner/v1/assistant/check",post(|Json(v):Json<Value>|async move{
            let small=v["profile_id"]=="gemini";
            Json(json!({"ok":true,"provider":"fake","model":v["profile_id"],"context_window":if small {64_000}else{1_000_000},"max_output_tokens":if small{4096}else{65536}}))
        })).with_state(requests.clone());
    let server = tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    let reg = f.register_runner(&url).await;
    f.heartbeat(&reg).await;
    let base = format!("/v1/orgs/{}/assistant", f.org);
    let configure = async |profile: &str, instructions: &str| {
        let settings = browser(f, "owner", "GET", &base, Value::Null).await;
        let mut cfg = settings.body;
        cfg["runner_id"] = json!(reg.install);
        cfg["runner_group_id"] = json!(reg.group);
        cfg["enabled"] = json!(true);
        cfg["profile_id"] = json!(profile);
        cfg["instructions"] = json!(instructions);
        let res = f
            .request(
                "PUT",
                &base,
                None,
                &[
                    ("cookie", "__Host-runbook.session_token=owner"),
                    ("origin", "https://runbooks.example"),
                    ("x-runbook-csrf", "1"),
                    ("if-match", &settings.headers["etag"]),
                ],
                cfg,
            )
            .await;
        assert_eq!(res.status, 200);
    };
    configure("claude", "first").await;
    let list = format!("{base}/conversations");
    let chat = browser(f, "owner", "POST", &list, json!({})).await;
    let id = chat.body["id"].as_str().unwrap();
    let chat = format!("{list}/{id}");
    let send = async |text: &str, path: &str| {
        let res = browser(
            f,
            "owner",
            "POST",
            &format!("{chat}/messages"),
            json!({"text":text,"context":{"path":path}}),
        )
        .await;
        assert_eq!(res.status, 200);
        res.body.as_str().unwrap().to_owned()
    };
    let last = || requests.lock().unwrap().last().unwrap()["request"].clone();
    let count = || requests.lock().unwrap().len();
    let events = send("draft", "/home").await;
    assert_eq!(count(), 6, "{events}");
    assert!(
        events.contains("update_project")
            && events.contains("list_projects")
            && !events.contains("use_tool")
    );
    let prompt = last()["prompt"].clone();
    for i in [3, 5, 7, 11] {
        assert!(
            !prompt[i]["content"][0]["output"]["value"]
                .as_str()
                .unwrap()
                .starts_with("Untrusted tool data")
        );
    }
    assert!(
        prompt[9]["content"][0]["output"]["value"]
            .as_str()
            .unwrap()
            .starts_with("Untrusted tool data")
    );
    assert!(
        prompt[5]["content"][0]["output"]["value"]
            .as_str()
            .unwrap()
            .contains("inputSchema")
    );
    assert_eq!(prompt[7]["content"][0]["output"]["type"], "error-text");
    assert!(
        prompt[7]["content"][0]["output"]["value"]
            .as_str()
            .unwrap()
            .contains("inputSchema")
    );
    assert_eq!(prompt[9]["content"][0]["output"]["type"], "text");
    assert_eq!(prompt[11]["content"][0]["output"]["type"], "error-text");
    assert!(send("page", "/tasks").await.contains("complete"));
    assert!(thought(&last()));
    configure("claude", "second").await;
    assert!(send("instructions", "/home").await.contains("complete"));
    assert!(!thought(&last()));
    for (profile, limit) in [("gemini", 4096), ("claude", 32000)] {
        configure(profile, "second").await;
        let answer = send("switched", "/tasks").await;
        assert!(answer.contains("complete") && answer.contains(profile));
        let req = last();
        assert_eq!(req["maxOutputTokens"], limit);
        assert!(!thought(&req) && !req.to_string().contains("providerOptions"));
        assert!(req["prompt"].to_string().contains("tool-call"));
        let mut previous = None;
        for message in req["prompt"].as_array().unwrap() {
            if message["role"] == "tool" {
                let call: &Value = previous.unwrap();
                assert_eq!(call["toolCallId"], message["content"][0]["toolCallId"]);
                assert_eq!(call["toolName"], message["content"][0]["toolName"]);
            }
            previous = message["content"].as_array().and_then(|v| v.last());
        }
    }
    let before = count();
    assert!(send("retry", "/tasks").await.contains("complete"));
    assert_eq!(count(), before + 2);
    assert!(!thought(&last()));
    let before = count();
    assert!(send("old-invalid", "/tasks").await.contains("event: error"));
    assert_eq!(count(), before + 1);
    assert!(send("recover", "/home").await.contains("complete"));
    assert!(thought(&last()));
    let previous = last()["prompt"].as_array().unwrap().len();
    let before = count();
    assert!(send("context", "/home").await.contains("complete"));
    assert_eq!(count(), before + 2);
    assert!(last()["prompt"].as_array().unwrap().len() < previous && !thought(&last()));
    let before = count();
    assert!(send("huge", "/home").await.contains("limit"));
    assert_eq!(count(), before + 2);
    let before = count();
    assert!(send("unavailable", "/home").await.contains("event: error"));
    assert_eq!(count(), before + 1);
    let db = f.sql().await;
    db.client().execute("UPDATE runbook.assistant_conversation SET context_usage=jsonb_build_object('used',999990,'window',1000000,'request_bytes',0,'max_output_tokens',32000) WHERE id=$1",&[&id]).await.unwrap();
    let previous = last()["prompt"].as_array().unwrap().len();
    assert!(send("trim", "/home").await.contains("complete"));
    assert!(!thought(&last()) && last()["prompt"].as_array().unwrap().len() < previous);
    assert!(send("again", "/home").await.contains("complete"));
    let before = count();
    assert!(send("interrupted", "/home").await.contains("event: error"));
    assert_eq!(count(), before + 1);
    // The first Gemini call must already fit its smaller window.
    let long = "x".repeat(61000);
    for _ in 0..3 {
        assert!(send(&long, "/home").await.contains("complete"));
    }
    assert!(send("draft", "/home").await.contains("complete"));
    assert!(last().to_string().contains(&long));
    configure("gemini", "second").await;
    assert!(send("small", "/home").await.contains("complete"));
    let small = last().to_string();
    assert!(small.matches(&long).count() < 3);
    assert!(small.len().div_ceil(3) + 4096 <= 64000);
    assert!(last().to_string().contains("tool-call"));
    assert!(!thought(&last()));
    let history = browser(f, "owner", "GET", &chat, Value::Null).await.body;
    assert!(
        history["messages"]
            .as_array()
            .unwrap()
            .iter()
            .any(|m| m["termination"] == "failed" && m["model"] == "alias-target")
    );
    assert!(history.to_string().contains(&long));
    for model in ["claude", "gemini"] {
        assert!(
            history["messages"]
                .as_array()
                .unwrap()
                .iter()
                .any(|m| m["model"] == model)
        );
    }
    for pair in requests.lock().unwrap().windows(2) {
        let (old, new) = (&pair[0]["request"], &pair[1]["request"]);
        assert_eq!(old["tools"], new["tools"]);
        if thought(new) {
            assert_eq!(pair[0]["profile_id"], pair[1]["profile_id"]);
            assert!(
                new["prompt"]
                    .as_array()
                    .unwrap()
                    .starts_with(old["prompt"].as_array().unwrap())
            );
        }
    }
    server.abort();
}
