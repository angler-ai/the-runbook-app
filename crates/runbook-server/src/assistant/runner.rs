//! A cancellable, single HTTP exchange. Only DNS vetting uses the blocking pool.
use super::*;
use runbook_api::runner_proxy::{ASSERTION_HEADER, sign_user};
use runbook_core::{
    runners::RunnerStore,
    signing::{USER_ASSERTION_TTL_S, UserAssertionClaims, body_hash},
    webhooks::TargetPolicy,
};
use std::collections::BTreeMap;

pub enum Endpoint<'a> {
    Check,
    Stream(&'a str),
    /// One model call for a page summary, under that summary's lease.
    Summary(&'a str),
    Lookup(&'a str),
}
pub async fn request(
    b: &PostgresBackends,
    s: &Store,
    runner: &str,
    endpoint: Endpoint<'_>,
    body: Value,
) -> Result<reqwest::Response> {
    let org = s.org.parse().map_err(|_| MISSING)?;
    let record = b
        .runners()
        .install_of(&org)
        .await
        .map_err(|_| UNAVAILABLE)?
        .filter(|i| i.id.as_str() == runner)
        .ok_or(MISSING)?;
    let (method, path) = match endpoint {
        Endpoint::Lookup(id) => ("GET", format!("/runner/v1/assistant/calls/{id}")),
        Endpoint::Check => ("POST", "/runner/v1/assistant/check".into()),
        Endpoint::Stream(_) | Endpoint::Summary(_) => {
            ("POST", "/runner/v1/assistant/stream".into())
        }
    };
    let url = format!("{}{path}", record.url.trim_end_matches('/'));
    let config = b.runner.clone();
    let client = tokio::task::spawn_blocking(move || client(config, &record.url))
        .await
        .map_err(|_| UNAVAILABLE)??;
    let body = if body.is_null() {
        vec![]
    } else {
        serde_json::to_vec(&body).map_err(|_| INVALID)?
    };
    let at = b.wall_clock_ms() / 1000;
    let role = if matches!(endpoint, Endpoint::Lookup(_)) {
        "member".to_owned()
    } else {
        let snapshot = b
            .directory()
            .snapshot(&org)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let user = snapshot
            .users
            .get(&s.user.parse().map_err(|_| DENIED)?)
            .filter(|u| u.active)
            .ok_or(DENIED)?;
        serde_json::to_value(user.role)
            .ok()
            .and_then(|v| v.as_str().map(str::to_owned))
            .ok_or(DENIED)?
    };
    let claims = UserAssertionClaims {
        config_review: None,
        session_hash: None,
        fresh_mfa: None,
        group_projects_approval: None,
        iss: b.origin(),
        aud: format!("runner:{runner}"),
        jti: uuid()?.replace('-', ""),
        iat: at,
        exp: at + USER_ASSERTION_TTL_S,
        org_id: s.org.clone(),
        user_id: s.user.clone(),
        principal: "human".into(),
        sponsor_id: None,
        org_role: role,
        project_roles: BTreeMap::new(),
        scopes: vec!["runner:read".into()],
        htm: method.into(),
        htu: path,
        bh: body_hash(&body),
    };
    let assertion = sign_user(b, &claims).await.map_err(|_| UNAVAILABLE)?;
    // DNS and signing can take time. Recheck the turn after both complete.
    let live = match endpoint {
        Endpoint::Stream(lease) => s.live(lease).await?,
        Endpoint::Summary(lease) => s.summary_live(lease).await?,
        Endpoint::Check | Endpoint::Lookup(_) => true,
    };
    if !live {
        return Err(MISSING);
    }
    let response = client
        .request(
            if method == "GET" {
                reqwest::Method::GET
            } else {
                reqwest::Method::POST
            },
            url,
        )
        .header(ASSERTION_HEADER, assertion)
        .header("content-type", "application/json")
        .header(
            "accept",
            if matches!(endpoint, Endpoint::Stream(_) | Endpoint::Summary(_)) {
                "text/event-stream"
            } else {
                "application/json"
            },
        )
        .body(body)
        .send()
        .await
        .map_err(|_| MODEL)?;
    if matches!(endpoint, Endpoint::Lookup(_)) && response.status().as_u16() == 404 {
        return Err(Error(404, "assistant.call_not_found"));
    }
    if !response.status().is_success() {
        let problem = json_body(response).await?;
        return Err(failure(problem.get("error").unwrap_or(&problem)));
    }
    Ok(response)
}
fn failure(value: &Value) -> Error {
    match value["code"].as_str() {
        Some("assistant.budget_reached") => Error(429, "assistant.budget_reached"),
        Some("assistant.busy") => BUSY,
        Some("assistant.profile_unavailable") => PROFILE,
        Some("assistant.request_invalid") => Error(400, "assistant.request_invalid"),
        Some("assistant.context_length") => Error(400, "assistant.context_length"),
        Some("assistant.model_unavailable") => Error(503, "assistant.model_unavailable"),
        _ => MODEL,
    }
}
fn client(config: crate::config::RunnerConfig, base: &str) -> Result<reqwest::Client> {
    let allow_private = config.private_networks
        && config.private_url.as_ref().is_none_or(|pin| {
            base == pin
                || base
                    .strip_prefix(pin)
                    .is_some_and(|rest| rest.starts_with('/'))
        });
    runbook_core::runners::validate_url(base, allow_private).map_err(|_| DENIED)?;
    let target = url::Url::parse(base).map_err(|_| INVALID)?;
    let addrs = crate::webhooks::vet(
        base,
        TargetPolicy {
            allow_private,
            allow_link_local: false,
        },
        &config
            .resolver
            .unwrap_or_else(crate::webhooks::system_resolver),
    )
    .map_err(|_| UNAVAILABLE)?;
    let mut builder = reqwest::Client::builder()
        .no_proxy()
        .redirect(reqwest::redirect::Policy::none())
        .retry(reqwest::retry::never())
        .http1_only()
        .resolve_to_addrs(target.host_str().ok_or(INVALID)?, &addrs)
        .connect_timeout(Duration::from_secs(10))
        .read_timeout(Duration::from_secs(30));
    if let Some(pem) = config.client_cert_pem {
        builder = builder.tls_backend_preconfigured(
            (*crate::runner_proxy::client_tls(&pem).map_err(|_| UNAVAILABLE)?).clone(),
        );
    }
    builder.build().map_err(|_| UNAVAILABLE)
}
pub async fn json_body(mut r: reqwest::Response) -> Result<Value> {
    let mut bytes = vec![];
    while let Some(chunk) = r.chunk().await.map_err(|_| MODEL)? {
        if bytes.len() + chunk.len() > 65536 {
            return Err(MODEL);
        }
        bytes.extend_from_slice(&chunk);
    }
    serde_json::from_slice(&bytes).map_err(|_| MODEL)
}

#[derive(Default)]
struct Parts {
    content: Vec<Value>,
    ids: BTreeMap<String, usize>,
    text: String,
    truncated: bool,
}
impl Parts {
    fn part(&mut self, p: &Value) -> Result<Option<String>> {
        let kind = p["type"].as_str().ok_or(MODEL)?;
        let mut delta = None;
        let index = match kind {
            "text-start" | "reasoning-start" | "text-delta" | "reasoning-delta" | "text-end"
            | "reasoning-end" => {
                let id = format!(
                    "{}:{}",
                    kind.split('-').next().unwrap(),
                    p["id"].as_str().unwrap_or_default()
                );
                let idx = *self.ids.entry(id).or_insert_with(|| {
                    self.content
                        .push(json!({"type":kind.split('-').next().unwrap(),"text":""}));
                    self.content.len() - 1
                });
                if kind.ends_with("-delta") {
                    let d = p["delta"].as_str().ok_or(MODEL)?;
                    if kind == "text-delta" {
                        self.text.push_str(d);
                        delta = Some(d.to_string());
                    }
                    if let Value::String(s) = &mut self.content[idx]["text"] {
                        s.push_str(d);
                    }
                }
                idx
            }
            "tool-call" if p["providerExecuted"] != true => {
                let input = match p["input"].as_str() {
                    Some(s) => serde_json::from_str(s).map_err(|_| MODEL)?,
                    None => p["input"].clone(),
                };
                let id = p["toolCallId"]
                    .as_str()
                    .filter(|s| !s.trim().is_empty())
                    .ok_or(MODEL)?;
                if !input.is_object()
                    || p["toolName"].as_str().is_none_or(|s| {
                        s.is_empty()
                            || s.len() > 128
                            || !s.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'_')
                    })
                    || self.content.iter().any(|v| v["toolCallId"] == id)
                {
                    return Err(MODEL);
                }
                self.content.push(json!({"type":"tool-call","toolCallId":p["toolCallId"].as_str().ok_or(MODEL)?,"toolName":p["toolName"].as_str().ok_or(MODEL)?,"input":input}));
                self.content.len() - 1
            }
            "finish" => {
                match p["finishReason"]["unified"]
                    .as_str()
                    .or_else(|| p["finishReason"].as_str())
                {
                    Some("length") => self.truncated = true,
                    Some("stop" | "tool-calls") => (),
                    _ => return Err(MODEL),
                }
                return Ok(None);
            }
            "error" => return Err(MODEL),
            _ => return Ok(None),
        };
        if let Some(meta) = p
            .get("providerMetadata")
            .or_else(|| p.get("providerOptions"))
        {
            if !meta.is_object() {
                return Err(MODEL);
            }
            let opts = &mut self.content[index]["providerOptions"];
            if let (Some(old), Some(add)) = (opts.as_object_mut(), meta.as_object()) {
                old.extend(add.clone())
            } else {
                *opts = meta.clone();
            }
        }
        Ok(delta)
    }
}
fn context_usage(
    done: &Value,
    request_bytes: u64,
    limits: assistant::Limits,
) -> Option<assistant::ContextUsage> {
    let window = limits.context_window;
    Some(assistant::ContextUsage {
        used: done["input_tokens"]
            .as_u64()?
            .saturating_add(done["output_tokens"].as_u64()?),
        window,
        max_output_tokens: limits.max_output_tokens,
        request_bytes,
    })
}
// Retain reported model and charge even if the stream is interrupted
// after a delta or ends with a rejected request.
#[derive(Default)]
pub struct Progress {
    pub text: String,
    pub model: Option<String>,
    pub turn_usd: f64,
    /// The spending limit a refused call reached, as the runner names it.
    pub budget: Option<String>,
}
/// A limit that allows nothing refuses every call before it is recorded.
pub fn closed_limit(settings: &AssistantSettings) -> Option<&'static str> {
    [
        (settings.user_day_usd, "assistant_user:day"),
        (settings.org_day_usd, "assistant:day"),
        (settings.org_month_usd, "assistant:month"),
    ]
    .into_iter()
    .find_map(|(usd, limit)| (usd < 0.000001).then_some(limit))
}
pub struct Reply {
    pub usage: Option<assistant::ContextUsage>,
    pub content: Vec<Value>,
    pub text: String,
    pub cost: f64,
}
pub async fn read(
    mut response: reqwest::Response,
    tx: Option<&Frames>,
    s: &Store,
    id: &str,
    request_bytes: u64,
    limits: &mut assistant::Limits,
    progress: &mut Progress,
) -> Result<Reply> {
    let mut parts = Parts::default();
    let mut started = false;
    let mut buffer = vec![];
    let mut event = String::new();
    let mut data = String::new();
    let mut failed = None;
    let mut size = 0;
    while let Some(chunk) = response.chunk().await.map_err(|_| MODEL)? {
        size += chunk.len();
        if size > 8 * 1024 * 1024 {
            return Err(MODEL);
        }
        for byte in chunk {
            if byte != b'\n' {
                buffer.push(byte);
                continue;
            }
            let line = std::str::from_utf8(&buffer)
                .map_err(|_| MODEL)?
                .trim_end_matches('\r');
            if let Some(name) = line.strip_prefix("event:") {
                event = name.trim().into();
            } else if let Some(value) = line.strip_prefix("data:") {
                data.push_str(value.trim_start());
                data.push('\n');
            } else if line.is_empty() && !data.is_empty() {
                let v: Value = serde_json::from_str(&data).map_err(|_| MODEL)?;
                match event.as_str() {
                    "part" => {
                        // Transport metadata can precede a provider rejection.
                        started |= matches!(
                            v["type"].as_str(),
                            Some(
                                "text-delta" | "reasoning-delta" | "tool-input-delta" | "tool-call"
                            )
                        );
                        if v["type"] == "response-metadata"
                            && let Some(model) = v["modelId"].as_str()
                        {
                            progress.model = Some(model.to_owned());
                        }
                        match parts.part(&v) {
                            Ok(Some(d)) => {
                                progress.text.push_str(&d);
                                if let Some(tx) = tx {
                                    emit(tx, "text", json!({"delta":d})).await?;
                                }
                            }
                            Ok(None) => (),
                            Err(e) => failed = Some(e),
                        }
                    }
                    "error" => {
                        let mut e = failure(&v);
                        progress.budget = v["budget"]
                            .as_str()
                            .filter(|b| {
                                b.len() <= 64
                                    && b.bytes()
                                        .all(|c| c.is_ascii_lowercase() || b"_:".contains(&c))
                            })
                            .map(str::to_owned);
                        if started && e.0 == 400 {
                            e.0 = 502;
                        }
                        failed = Some(e);
                    }
                    "done" if v["call_id"] == id => {
                        let cost = v["cost_usd"].as_f64().ok_or(MODEL)?;
                        if let Some(model) = v["model"].as_str() {
                            progress.model = Some(model.to_owned());
                        }
                        progress.turn_usd += cost;
                        assistant::settle(&s.config, &v).await?;
                        limits.update(&v);
                        if parts.truncated || v["finish_reason"] == "length" {
                            return Err(Error(502, "assistant.length"));
                        }
                        if let Some(e) = failed {
                            return Err(e);
                        }
                        for part in &mut parts.content {
                            if part["type"] == "text" {
                                part["text"] =
                                    json!(links::markdown(part["text"].as_str().ok_or(MODEL)?));
                            }
                        }
                        parts.content.retain(|p| {
                            p["type"] == "tool-call"
                                || p["text"].as_str().is_some_and(|s| !s.trim().is_empty())
                        });
                        if !parts.content.iter().any(|p| p["type"] != "reasoning") {
                            return Err(MODEL);
                        }
                        return Ok(Reply {
                            usage: context_usage(&v, request_bytes, *limits),
                            content: parts.content,
                            text: links::markdown(&parts.text),
                            cost,
                        });
                    }
                    _ => return Err(MODEL),
                }
                data.clear();
                event.clear();
            }
            buffer.clear();
        }
    }
    Err(failed.unwrap_or(MODEL))
}

#[test]
fn signed_reasoning_survives_round_trip() {
    let mut p = Parts::default();
    for part in [
        json!({"type":"reasoning-start","id":"r"}),
        json!({"type":"reasoning-delta","id":"r","delta":"reason"}),
        json!({"type":"reasoning-end","id":"r","providerMetadata":{"anthropic":{"signature":"signed"}}}),
    ] {
        assert!(p.part(&part).unwrap().is_none())
    }
    assert_eq!(
        p.content[0],
        json!({"type":"reasoning","text":"reason","providerOptions":{"anthropic":{"signature":"signed"}}})
    );
    assert!(p.text.is_empty());
}

#[test]
fn profile_limits_are_independent_and_done_overrides_check() {
    let mut limits = assistant::Limits::default();
    limits.update(&json!({"max_output_tokens":7500}));
    assert_eq!(limits.output(), 7500);
    let done = json!({"input_tokens":32,"output_tokens":8,"max_output_tokens":64000});
    limits.update(&done);
    let usage = context_usage(&done, 122, limits).unwrap();
    assert_eq!(usage.window, None);
    assert_eq!(usage.max_output_tokens, Some(64000));
    assert_eq!(limits.output(), 32000);
    limits.update(&json!({"context_window":65000}));
    assert_eq!(
        context_usage(&done, 122, limits).unwrap().window,
        Some(65000)
    );
}
