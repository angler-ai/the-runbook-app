use crate::agent::Env;
use crate::api::ApiError;
use crate::cliutil::{OK, api_failed_404, print_json, text, usage};
use crate::host::CliBackend;
use clap::Subcommand;
use runbook_mcp::{
    backend::{Backend, BackendError},
    ops,
};
use serde_json::json;

#[derive(Debug, Subcommand)]
pub enum DocsCommands {
    #[command(about = "Search the connected server's documentation")]
    Search {
        #[arg(help = "Search terms")]
        query: String,
        #[arg(long, help = "Output response as JSON")]
        json: bool,
    },
    #[command(about = "Read a documentation page or section as Markdown")]
    Read {
        #[arg(help = "Page path from search, such as reference/cli")]
        path: String,
        #[arg(long, help = "Heading text, case-insensitive")]
        section: Option<String>,
        #[arg(long, help = "Output response as JSON")]
        json: bool,
    },
}

impl DocsCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Search { json, .. } | Self::Read { json, .. } => *json,
        }
    }
}

pub fn handle(env: &Env, command: DocsCommands) -> i32 {
    let json = command.json();
    let call = match &command {
        DocsCommands::Search { query, .. } => ops::search_docs_call(query),
        DocsCommands::Read { path, section, .. } => ops::read_doc_call(path, section.as_deref()),
    };
    let body = match CliBackend::new(env.clone()).call(call) {
        Ok(reply) => reply.body,
        Err(BackendError::Usage(message)) => {
            if json {
                print_json(&json!({"error":{"message":message}}));
            }
            return usage(message);
        }
        Err(BackendError::Problem {
            status,
            code,
            message,
        }) => {
            return api_failed_404(
                ApiError::Problem {
                    status,
                    code,
                    message,
                    missing_scope: None,
                    retry_after: None,
                },
                json,
            );
        }
        Err(error) => return api_failed_404(ApiError::Transport(error.to_string()), json),
    };
    if json {
        print_json(&body);
    } else {
        match command {
            DocsCommands::Read { .. } => print!("{}", text(&body, "markdown")),
            DocsCommands::Search { .. } => {
                for hit in body["items"].as_array().into_iter().flatten() {
                    println!(
                        "{} — {}\n  {}",
                        text(hit, "path"),
                        text(hit, "title"),
                        text(hit, "snippet")
                    );
                }
            }
        }
    }
    OK
}
