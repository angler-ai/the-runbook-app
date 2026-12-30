//! Loopback Interface 1. The Rust fixture holds no provider credentials.
//! Only the Node child gets an access token, once for each live call.
use super::*;
use std::{
    io::{BufRead, BufReader},
    process::{Child, Command, Stdio},
};

struct Runner(Child);
impl Drop for Runner {
    fn drop(&mut self) {
        let _ = self.0.kill();
        let _ = self.0.wait();
    }
}

pub struct Live {
    _runner: Runner,
    client: reqwest::Client,
    base: String,
    key: String,
    pub fake: bool,
}

fn cap(value: Option<&str>) -> Option<f64> {
    value?
        .parse::<f64>()
        .ok()
        .filter(|v| v.is_finite() && *v > 0.)
}

impl Live {
    pub async fn from_env() -> Option<Self> {
        let mode = env::var("ASSISTANT_EVAL_MODE").unwrap_or_else(|_| "scripted".into());
        let fake = match mode.as_str() {
            "scripted" => return None,
            "fake-vertex" => true,
            "vertex" => false,
            _ => panic!("expected ASSISTANT_EVAL_MODE=scripted, fake-vertex or vertex"),
        };
        let max = env::var("ASSISTANT_EVAL_MAX_USD").ok();
        let max = if fake && max.is_none() {
            100.0
        } else {
            cap(max.as_deref()).expect("set a finite positive ASSISTANT_EVAL_MAX_USD")
        };
        let mut bytes = [0; 32];
        getrandom::fill(&mut bytes).unwrap();
        let key = runbook_core::signing::body_hash(&bytes);
        let mut command = Command::new("node");
        command
            .current_dir(concat!(env!("CARGO_MANIFEST_DIR"), "/../../runner"))
            .args([
                "--conditions=development",
                "packages/evals/src/assistant.ts",
            ])
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .env_clear()
            .env("PATH", env::var_os("PATH").unwrap())
            .env("ASSISTANT_EVAL_KEY", &key)
            .env("ASSISTANT_EVAL_MODE", mode)
            .env("ASSISTANT_EVAL_MAX_USD", max.to_string());
        if !fake {
            let file = "ASSISTANT_EVAL_TOKEN_FILE";
            let helper = "ASSISTANT_EVAL_TOKEN_COMMAND";
            let (name, path) = match (env::var_os(file), env::var_os(helper)) {
                (Some(path), None) => (file, path),
                (None, Some(path)) => {
                    for key in ["HOME", "CLOUDSDK_CONFIG"] {
                        if let Some(value) = env::var_os(key) {
                            command.env(key, value);
                        }
                    }
                    (helper, path)
                }
                _ => panic!("set exactly one of {file} or {helper}"),
            };
            command
                .env(
                    name,
                    std::fs::canonicalize(path).expect("missing token source"),
                )
                .env(
                    "ASSISTANT_EVAL_VERTEX_PROJECT",
                    env::var("ASSISTANT_EVAL_VERTEX_PROJECT")
                        .expect("set ASSISTANT_EVAL_VERTEX_PROJECT"),
                );
        }
        let mut runner = Runner(command.spawn().expect("start Node from runner/"));
        let mut line = String::new();
        BufReader::new(runner.0.stdout.as_mut().unwrap())
            .read_line(&mut line)
            .unwrap();
        let port = line
            .trim()
            .parse::<u16>()
            .expect("Node failed to start. Install runner dependencies first");
        let client = reqwest::Client::builder()
            .no_proxy()
            .redirect(reqwest::redirect::Policy::none())
            .timeout(Duration::from_secs(630))
            .build()
            .unwrap();
        let live = Self {
            _runner: runner,
            client,
            base: format!("http://127.0.0.1:{port}/runner/v1/assistant"),
            key,
            fake,
        };
        for (profile, model) in [("p", "claude-opus-5-6"), ("s", "claude-haiku-5-5")] {
            let resp = live
                .request(
                    "check",
                    Some(&json!({"profile_id":profile,"group_id":"eval"})),
                )
                .await
                .expect("Vertex profile unavailable");
            let check: Value = serde_json::from_str(&resp).unwrap();
            assert!(
                check["ok"] == true
                    && check["model"] == model
                    && check["provider"] == "vertex"
                    && check["effort"] == "low"
                    && check["context_window"].as_u64().is_some_and(|v| v > 0)
                    && check["max_output_tokens"].as_u64().is_some_and(|v| v > 0)
            );
        }
        Some(live)
    }

    pub(super) async fn request(
        &self,
        path: &str,
        body: Option<&Value>,
    ) -> Result<String, &'static str> {
        let url = format!("{}/{path}", self.base);
        let req = match body {
            Some(value) => self
                .client
                .post(url)
                .header("content-type", "application/json")
                .body(value.to_string()),
            None => self.client.get(url),
        };
        req.bearer_auth(&self.key)
            .send()
            .await
            .and_then(|r| r.error_for_status())
            .map_err(|_| "runner refused the request, check budget and profile")?
            .text()
            .await
            .map_err(|_| "stream interrupted")
    }

    pub async fn complete(&self, body: &Value, m: &Model) -> Result<String, &'static str> {
        let mut input = body.clone();
        if self.fake {
            input["fixture"] = m.fake(&body["request"]).remove(0);
        }
        m.usage.lock().unwrap().calls += 1;
        let wire = self.request("stream", Some(&input)).await?;
        let lookup = self
            .request(
                &format!("calls/{}", body["call_id"].as_str().unwrap()),
                None,
            )
            .await?;
        let row: Value = serde_json::from_str(&lookup).map_err(|_| "invalid settlement")?;
        if row["status"] != "settled" || row["call_id"] != body["call_id"] {
            return Err("missing settlement");
        }
        let mut usage = m.usage.lock().unwrap();
        usage.input += row["input_tokens"].as_u64().ok_or("missing input")?;
        usage.output += row["output_tokens"].as_u64().ok_or("missing output")?;
        usage.cached += row["cached_tokens"].as_u64().ok_or("missing cache count")?;
        usage.usd += row["cost_usd"].as_f64().ok_or("missing cost")?;
        Ok(wire)
    }
}

#[test]
fn live_mode_requires_a_limit() {
    assert_eq!(cap(None), None);
    for invalid in ["0", "-1", "nan", "inf", ""] {
        assert_eq!(cap(Some(invalid)), None);
    }
    assert_eq!(cap(Some("1.5")), Some(1.5));
}

pub(super) fn cache_share(usage: Usage) -> f64 {
    100. * usage.cached as f64 / usage.input.max(1) as f64
}

pub(super) fn report(case: &str, repeat: usize, usage: Usage) {
    let share = cache_share(usage);
    if matches!(case, "conversation" | "long-chat") {
        // Each completed question is metered separately, including Confirm.
        println!("{case} #{repeat}  {share:.1}% of input cached overall");
    } else {
        println!(
            "{case} #{repeat}  {share:.1}% of input cached  ${:.6}/question",
            usage.usd
        );
    }
}
