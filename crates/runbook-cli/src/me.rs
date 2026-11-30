//! `runbook me tasks` against `/v1/me/tasks` (PRD §10), `me update` and
//! `me email-preferences` against `/v1/me` and `/v1/me/email-preferences`.
use crate::agent::Env;
use crate::api::{ApiError, Request};
use crate::cliutil::{Exit, OK, api_failed, client, print_json, text};
use clap::{Args, Subcommand, ValueEnum};
use serde_json::{Value, json};

#[derive(Subcommand, Debug)]
pub enum MeCommands {
    #[command(about = "List open tasks and approvals for the current user")]
    Tasks(MeTasksArgs),
    #[command(about = "Change your display name")]
    Update(MeUpdateArgs),
    #[command(
        name = "email-preferences",
        about = "Show or set how much notification email you get"
    )]
    EmailPreferences(MeEmailArgs),
}

impl MeCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Tasks(a) => a.json,
            Self::Update(a) => a.json,
            Self::EmailPreferences(a) => a.json,
        }
    }
}

#[derive(Args, Debug)]
pub struct MeUpdateArgs {
    #[arg(long, help = "Display name (1 to 100 characters)")]
    pub name: String,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum EmailPreference {
    All,
    ApprovalsOnly,
    DailySummary,
    None,
}

#[derive(Args, Debug)]
pub struct MeEmailArgs {
    #[arg(long, value_enum, help = "Set the preference (default: show it)")]
    pub set: Option<EmailPreference>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct MeTasksArgs {
    #[arg(long, help = "Filter by item kind: approval, human_task")]
    pub kind: Option<String>,
    #[arg(long, help = "Page limit (1-100)")]
    pub limit: Option<usize>,
    #[arg(long, help = "Pagination cursor")]
    pub cursor: Option<String>,
    #[arg(
        long,
        conflicts_with_all = ["limit", "cursor"],
        help = "Read every page (--json prints the combined items)"
    )]
    pub all: bool,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

pub fn handle_me(env: &Env, command: MeCommands) -> i32 {
    let run = || -> Exit<i32> {
        match command {
            MeCommands::Tasks(a) => {
                let client = client(env)?;
                let mut query = Vec::new();
                if let Some(kind) = &a.kind {
                    query.push(("kind", kind.as_str()));
                }
                let limit_str;
                if let Some(limit) = a.limit {
                    limit_str = limit.to_string();
                    query.push(("limit", limit_str.as_str()));
                }
                if let Some(cursor) = &a.cursor {
                    query.push(("cursor", cursor.as_str()));
                }
                let page = if a.all {
                    query.push(("limit", "100"));
                    json!({ "items": crate::cliutil::list_all_query(&client, "/v1/me/tasks", &query)? })
                } else {
                    client
                        .get_json_query("/v1/me/tasks", &query)
                        .map_err(|e| match &e {
                            ApiError::Problem { status: 404, .. } => 4,
                            _ => api_failed(e),
                        })?
                };
                if a.json {
                    print_json(&page);
                    return Ok(OK);
                }
                for t in page["items"].as_array().into_iter().flatten() {
                    let id = if !text(t, "step_run_id").is_empty() {
                        text(t, "step_run_id")
                    } else {
                        text(t, "id")
                    };
                    let kind = text(t, "kind");
                    let path = text(t, "path");
                    let title = text(t, "title");
                    if !path.is_empty() {
                        println!("{id}  {kind}  {path}  {title}");
                    } else {
                        println!("{id}  {kind}  {title}");
                    }
                }
                if let Some(next) = page
                    .get("next_cursor")
                    .and_then(Value::as_str)
                    .filter(|s| !s.is_empty())
                {
                    println!("next: {next}");
                }
                Ok(OK)
            }
            MeCommands::Update(a) => {
                let client = client(env)?;
                let body = json!({"name": a.name});
                let me = client
                    .send(&Request {
                        method: "PATCH",
                        path: "/v1/me",
                        body: Some(&body),
                        ..Default::default()
                    })
                    .map_err(api_failed)?
                    .body;
                if a.json {
                    print_json(&me);
                } else {
                    println!("{}  {}", text(&me, "id"), text(&me, "name"));
                }
                Ok(OK)
            }
            MeCommands::EmailPreferences(a) => {
                let client = client(env)?;
                let view = match a.set {
                    None => client
                        .get_json("/v1/me/email-preferences")
                        .map_err(api_failed)?,
                    Some(preference) => {
                        let preference = match preference {
                            EmailPreference::All => "all",
                            EmailPreference::ApprovalsOnly => "approvals_only",
                            EmailPreference::DailySummary => "daily_summary",
                            EmailPreference::None => "none",
                        };
                        let body = json!({"preference": preference});
                        client
                            .send(&Request {
                                method: "PUT",
                                path: "/v1/me/email-preferences",
                                body: Some(&body),
                                ..Default::default()
                            })
                            .map_err(api_failed)?
                            .body
                    }
                };
                if a.json {
                    print_json(&view);
                } else {
                    println!("{}", text(&view, "preference"));
                }
                Ok(OK)
            }
        }
    };
    run().unwrap_or_else(|code| code)
}
