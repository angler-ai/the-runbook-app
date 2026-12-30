//! `runbook summary`: a short summary of one page, for the caller alone.
use crate::{
    admin,
    agent::Env,
    api::{ApiError, Request},
    cliutil::*,
};
use clap::{Args, Subcommand};
use runbook_mcp::ops;
use serde_json::{Value, json};

#[derive(Args, Debug)]
pub struct Common {
    #[arg(long, help = "Always write a new summary")]
    pub refresh: bool,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Subcommand, Debug)]
pub enum SummaryCommands {
    #[command(about = "Summarize a run")]
    Run {
        #[arg(help = "Execution ID (exe_...)")]
        id: String,
        #[command(flatten)]
        common: Common,
    },
    #[command(about = "Summarize a runbook and its recent runs")]
    Runbook {
        #[arg(help = "Runbook ID (rb_...), or its slug with --project")]
        id: String,
        #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
        project: Option<String>,
        #[command(flatten)]
        common: Common,
    },
    #[command(about = "Summarize what needs you across projects")]
    Home {
        #[command(flatten)]
        common: Common,
    },
    #[command(about = "Summarize a project")]
    Project {
        #[arg(env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
        id: String,
        #[command(flatten)]
        common: Common,
    },
    #[command(about = "Summarize the analytics page (organization admins)")]
    Analytics {
        #[command(flatten)]
        filters: Box<Filters>,
        #[command(flatten)]
        common: Common,
    },
}

#[derive(Args, Debug)]
pub struct Filters {
    #[arg(long, help = "First day, YYYY-MM-DD (default: 29 days before --to)")]
    pub from: Option<String>,
    #[arg(long, help = "Last day, inclusive (default: today in UTC)")]
    pub to: Option<String>,
    #[arg(long, help = "IANA time zone (default: UTC)")]
    pub tz: Option<String>,
    #[arg(long, help = "Project ID; repeat for several")]
    pub project: Vec<String>,
    #[arg(long, help = "Runbook ID; repeat for several")]
    pub runbook: Vec<String>,
    #[arg(long, help = "Runner group ID; repeat for several")]
    pub runner_group: Vec<String>,
    #[arg(long, help = "Agent name; repeat for several")]
    pub agent: Vec<String>,
    #[arg(long, help = "Model; repeat for several")]
    pub model: Vec<String>,
    #[arg(long, help = "Run status; repeat for several")]
    pub status: Vec<String>,
    #[arg(long, help = "How runs started; repeat for several")]
    pub start_kind: Vec<String>,
}
impl Filters {
    fn subject(self, today: chrono::NaiveDate) -> Exit<Value> {
        let to = self.to.unwrap_or_else(|| today.to_string());
        let from = match self.from {
            Some(from) => from,
            None => to
                .parse::<chrono::NaiveDate>()
                .ok()
                .and_then(|day| day.checked_sub_days(chrono::Days::new(29)))
                .ok_or_else(|| usage("--to must be a date: YYYY-MM-DD"))?
                .to_string(),
        };
        let mut filters = json!({
            "from": from, "to": to, "project": self.project, "runbook": self.runbook,
            "runner_group": self.runner_group, "agent": self.agent, "model": self.model,
            "status": self.status, "start_kind": self.start_kind,
        });
        if let Some(tz) = self.tz {
            filters["tz"] = json!(tz);
        }
        Ok(json!({"kind": "analytics", "filters": filters}))
    }
}

impl SummaryCommands {
    fn common(&self) -> &Common {
        match self {
            Self::Run { common, .. }
            | Self::Runbook { common, .. }
            | Self::Home { common }
            | Self::Project { common, .. }
            | Self::Analytics { common, .. } => common,
        }
    }
    pub fn json(&self) -> bool {
        self.common().json
    }
}

pub fn handle(env: &Env, command: SummaryCommands) -> i32 {
    run(env, command).unwrap_or_else(|code| code)
}

fn run(env: &Env, command: SummaryCommands) -> Exit<i32> {
    let api = client(env)?;
    let org = admin::resolve_org(&api, command.common().org.as_deref())?;
    let (refresh, json) = (command.common().refresh, command.json());
    let subject = match command {
        SummaryCommands::Run { id, .. } => {
            let id = parse_id::<runbook_model::ExecutionId>(&id, "execution")?;
            json!({"kind": "run", "id": id})
        }
        SummaryCommands::Runbook { id, project, .. } => {
            let id = resolve_runbook_id(env, &id, project.as_deref(), "summary", json)?;
            json!({"kind": "runbook", "id": id})
        }
        SummaryCommands::Home { .. } => json!({"kind": "home"}),
        SummaryCommands::Project { id, .. } => {
            json!({"kind": "project", "project_id": admin::resolve_project(&api, Some(&org), &id)?})
        }
        SummaryCommands::Analytics { filters, .. } => {
            filters.subject(chrono::Utc::now().date_naive())?
        }
    };
    let call = ops::summarize_call(&org, subject, refresh);
    let reply = api
        .send(&Request {
            method: call.method,
            path: &call.path,
            query: &call.query,
            body: call.body.as_ref(),
            idempotency_key: None,
            if_match: None,
        })
        .map_err(|mut e| {
            if let ApiError::Problem { code, message, .. } = &mut e
                && let Some(hint) = ops::summary_hint(code)
            {
                *message = hint.into();
            }
            api_failed_json(e, json)
        })?;
    if json {
        print_json(&reply.body);
    } else {
        println!("{}", describe(&reply.body));
    }
    Ok(OK)
}

/// The text, then when and by which model it was written.
fn describe(view: &Value) -> String {
    let at = view["created_at_ms"]
        .as_i64()
        .and_then(chrono::DateTime::from_timestamp_millis)
        .map(|t| t.format("%Y-%m-%d %H:%M UTC").to_string())
        .unwrap_or_default();
    let mut text = format!(
        "{}\n\nWritten {at} by {}.",
        view["text"].as_str().unwrap_or_default(),
        view["model"].as_str().unwrap_or_default()
    );
    if view["truncated"] == true {
        text.push_str(" Part of the page was left out because of its size.");
    }
    text
}

#[test]
fn analytics_defaults_to_the_last_30_days() {
    let filters = |from: Option<&str>, to: Option<&str>| Filters {
        from: from.map(str::to_owned),
        to: to.map(str::to_owned),
        tz: None,
        project: vec![],
        runbook: vec![],
        runner_group: vec![],
        agent: vec![],
        model: vec!["m".into()],
        status: vec![],
        start_kind: vec![],
    };
    let today = "2026-12-29".parse().unwrap();
    let subject = filters(None, None).subject(today).unwrap();
    assert_eq!(subject["filters"]["from"], "2026-11-30");
    assert_eq!(subject["filters"]["to"], "2026-12-29");
    assert_eq!(subject["filters"]["model"], json!(["m"]));
    assert!(subject["filters"].get("tz").is_none());
    let subject = filters(None, Some("2026-01-30")).subject(today).unwrap();
    assert_eq!(subject["filters"]["from"], "2026-01-01");
    assert!(filters(None, Some("soon")).subject(today).is_err());
}

#[test]
fn text_says_when_it_was_written_and_what_is_missing() {
    let view = json!({"text":"All good.","created_at_ms":0,"model":"m","truncated":true});
    assert_eq!(
        describe(&view),
        "All good.\n\nWritten 1970-01-01 00:00 UTC by m. Part of the page was left out because of its size."
    );
}
