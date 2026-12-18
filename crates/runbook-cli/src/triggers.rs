//! `runbook trigger …`: a project's webhook trigger policy and
//! each trigger's signing secret, under `webhooks:manage`.
//!
//! The signing secret is printed exactly once, on stdout of
//! `rotate-secret`; a replay of the same key is `409
//! webhooks.secret_already_issued` and prints nothing secret.
use crate::agent::Env;
use crate::api::Request;
use crate::cliutil::{Exit, OK, api_failed, client, idempotency_key, print_json, text, usage};
use clap::{Args, Subcommand, ValueEnum};
use serde_json::{Value, json};

#[derive(Subcommand, Debug)]
pub enum TriggerCommands {
    #[command(about = "List a runbook's webhook triggers and which have a signing secret")]
    List(ListArgs),
    #[command(about = "Show or change whether trigger URLs may carry a token (?token=)")]
    Policy(PolicyArgs),
    #[command(
        name = "rotate-secret",
        about = "Issue or rotate a trigger's signing secret (prints it once)"
    )]
    RotateSecret(SecretArgs),
    #[command(
        name = "remove-secret",
        about = "Remove a trigger's signing secret (signed calls then fail)"
    )]
    RemoveSecret(SecretArgs),
}

impl TriggerCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::List(a) => a.json,
            Self::Policy(a) => a.json,
            Self::RotateSecret(a) | Self::RemoveSecret(a) => a.json,
        }
    }
}

#[derive(Args, Debug)]
pub struct ListArgs {
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Runbook ID or slug")]
    pub runbook: String,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum OnOff {
    On,
    Off,
}

#[derive(Args, Debug)]
pub struct PolicyArgs {
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
    #[arg(
        long = "url-tokens",
        value_enum,
        help = "Accept a token in the trigger URL (a compatibility setting; prefer signing or an Authorization header)"
    )]
    pub url_tokens: Option<OnOff>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct SecretArgs {
    #[arg(help = "Trigger ID (`spec.triggers.webhook[].id`)")]
    pub trigger: String,
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Runbook ID or slug")]
    pub runbook: String,
    #[arg(long = "idempotency-key", help = "Idempotency key")]
    pub idempotency_key: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

pub fn handle_trigger(env: &Env, command: TriggerCommands) -> i32 {
    let result = match command {
        TriggerCommands::List(a) => list(env, a),
        TriggerCommands::Policy(a) => policy(env, a),
        TriggerCommands::RotateSecret(a) => rotate(env, a),
        TriggerCommands::RemoveSecret(a) => remove(env, a),
    };
    result.unwrap_or_else(|code| code)
}

fn segment(value: &str, what: &str) -> Exit<()> {
    if value.is_empty() || value.contains(['/', '?', '#']) {
        return Err(usage(format!("invalid {what} '{value}'")));
    }
    Ok(())
}

fn runbook_path(project: &str, runbook: &str) -> Exit<String> {
    crate::selector::validate_project_ref(project).map_err(usage)?;
    segment(runbook, "runbook")?;
    Ok(format!(
        "/v1/projects/{project}/runbooks/{runbook}/triggers"
    ))
}

fn signing(view: &Value) -> String {
    match view.get("signing").filter(|s| !s.is_null()) {
        Some(s) => format!("signed (rotated by {})", text(s, "rotated_by")),
        None => "unsigned".into(),
    }
}

fn list(env: &Env, a: ListArgs) -> Exit<i32> {
    let page = client(env)?
        .get_json(&runbook_path(&a.project, &a.runbook)?)
        .map_err(api_failed)?;
    if a.json {
        print_json(&page);
        return Ok(OK);
    }
    for t in page["items"].as_array().into_iter().flatten() {
        println!("{}  {}  {}", text(t, "id"), signing(t), text(t, "path"));
    }
    Ok(OK)
}

fn policy(env: &Env, a: PolicyArgs) -> Exit<i32> {
    crate::selector::validate_project_ref(&a.project).map_err(usage)?;
    let path = format!("/v1/projects/{}/trigger-policy", a.project);
    let client = client(env)?;
    let view = match a.url_tokens {
        None => client.get_json(&path).map_err(api_failed)?,
        Some(choice) => {
            let body = json!({"url_tokens": matches!(choice, OnOff::On)});
            client
                .send(&Request {
                    method: "PUT",
                    path: &path,
                    body: Some(&body),
                    ..Default::default()
                })
                .map_err(api_failed)?
                .body
        }
    };
    if a.json {
        print_json(&view);
        return Ok(OK);
    }
    let allowed = view["url_tokens"].as_bool().unwrap_or(false);
    println!(
        "url tokens: {}",
        if allowed { "allowed" } else { "refused" }
    );
    if let Some(at) = view["url_token_used_at_ms"].as_i64() {
        println!("last URL token use: {at} (ms since epoch)");
    }
    Ok(OK)
}

fn rotate(env: &Env, a: SecretArgs) -> Exit<i32> {
    segment(&a.trigger, "trigger")?;
    let path = format!(
        "{}/{}/signing-secret",
        runbook_path(&a.project, &a.runbook)?,
        a.trigger
    );
    let key = idempotency_key(&a.idempotency_key)?;
    let issued = client(env)?
        .post_json(&path, &key, &json!({}))
        .map_err(api_failed)?;
    if a.json {
        print_json(&issued);
        return Ok(OK);
    }
    let Some(secret) = issued.get("secret").and_then(Value::as_str) else {
        eprintln!("error: the response carried no secret");
        return Ok(1);
    };
    let view = &issued["trigger"];
    println!(
        "signing secret for trigger {} ({})",
        text(view, "id"),
        text(view, "path")
    );
    println!("{secret}");
    eprintln!(
        "Store this signing secret now; it is shown only once. Sign calls with Runbook-Timestamp and Runbook-Signature: v1=<hex HMAC-SHA256 of \"{{timestamp}}.{{body}}\">."
    );
    Ok(OK)
}

fn remove(env: &Env, a: SecretArgs) -> Exit<i32> {
    segment(&a.trigger, "trigger")?;
    let path = format!(
        "{}/{}/signing-secret",
        runbook_path(&a.project, &a.runbook)?,
        a.trigger
    );
    client(env)?.delete(&path).map_err(api_failed)?;
    if a.json {
        print_json(&json!({"removed": true, "trigger": a.trigger}));
    } else {
        println!("removed the signing secret of trigger {}", a.trigger);
    }
    Ok(OK)
}
