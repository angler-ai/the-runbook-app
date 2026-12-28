//! Project function-library commands.
use crate::agent::Env;
use crate::api::{ApiClient, ApiError, Reply, Request};
use crate::cliutil::{Exit, OK, api_failed_json, print_json, usage};
use clap::{Args, Subcommand};
use runbook_model::function::MAX_LIBRARY_SOURCE_BYTES;
use serde_json::json;
use std::path::PathBuf;

#[derive(Subcommand, Debug)]
pub enum FunctionCommands {
    #[command(flatten)]
    Control(crate::control::Function),
    #[command(about = "Upload a .py or .ts file as a project function")]
    Push(PushArgs),
    #[command(about = "List the current project function versions")]
    List(ProjectArgs),
    #[command(
        about = "Read a project function's source",
        disable_version_flag = true
    )]
    Get(GetArgs),
    #[command(about = "List immutable versions of a project function")]
    Versions(VersionsArgs),
    #[command(about = "List runbook versions that use a project function")]
    Usage(NamedArgs),
    #[command(subcommand, about = "Read function webhook invocations")]
    Invocation(InvocationCommands),
}

#[derive(Args, Debug)]
pub struct ProjectArgs {
    #[arg(
        long,
        env = "RUNBOOK_PROJECT",
        help = "Project ID or slug (default: default)"
    )]
    project: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    json: bool,
}

#[derive(Subcommand, Debug)]
pub enum InvocationCommands {
    #[command(about = "List invocations for a project")]
    List(InvocationList),
    #[command(about = "Read an invocation and its attempts")]
    Get(InvocationGet),
}

#[derive(Args, Debug)]
pub struct InvocationList {
    #[command(flatten)]
    project: ProjectArgs,
    #[arg(long)]
    function: Option<String>,
    #[arg(long)]
    subscription: Option<String>,
    #[arg(long)]
    status: Option<String>,
    #[arg(long)]
    cursor: Option<String>,
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=100))]
    limit: Option<u32>,
}

#[derive(Args, Debug)]
pub struct InvocationGet {
    id: String,
    #[command(flatten)]
    project: ProjectArgs,
}

#[derive(Args, Debug)]
pub struct NamedArgs {
    name: String,
    #[command(flatten)]
    project: ProjectArgs,
}

#[derive(Args, Debug)]
pub struct GetArgs {
    #[command(flatten)]
    function: NamedArgs,
    #[arg(
        id = "function_version",
        long = "version",
        value_name = "VERSION",
        value_parser = clap::value_parser!(u32).range(1..),
        help = "Read an immutable version"
    )]
    version: Option<u32>,
}

#[derive(Args, Debug)]
pub struct VersionsArgs {
    #[command(flatten)]
    function: NamedArgs,
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..), help = "Read versions older than this number")]
    before: Option<u32>,
    #[arg(long, value_parser = clap::value_parser!(u32).range(1..=100), help = "Page size (default: 50)")]
    limit: Option<u32>,
}

#[derive(Args, Debug)]
pub struct PushArgs {
    #[arg(help = "Local .py or .ts file")]
    file: PathBuf,
    #[command(flatten)]
    project: ProjectArgs,
}

impl FunctionCommands {
    fn project(&self) -> &ProjectArgs {
        match self {
            Self::Control(_) => unreachable!(),
            Self::Push(a) => &a.project,
            Self::List(a) => a,
            Self::Get(a) => &a.function.project,
            Self::Versions(a) => &a.function.project,
            Self::Usage(a) => &a.project,
            Self::Invocation(InvocationCommands::List(a)) => &a.project,
            Self::Invocation(InvocationCommands::Get(a)) => &a.project,
        }
    }

    pub fn is_json(&self) -> bool {
        if let Self::Control(c) = self {
            return c.0.json;
        }
        self.project().json
    }
}

pub fn handle(env: &Env, command: FunctionCommands) -> i32 {
    run(env, command).unwrap_or_else(|exit| exit)
}

fn run(env: &Env, command: FunctionCommands) -> Exit<i32> {
    if let FunctionCommands::Control(c) = command {
        return c.0.run(env);
    }
    let project = command.project().project.as_deref().unwrap_or("default");
    crate::selector::validate_project_ref(project).map_err(usage)?;
    let path = format!("/v1/projects/{project}/functions");
    let json = command.is_json();
    let client = crate::cliutil::client(env)?;
    if let FunctionCommands::Invocation(invocation) = &command {
        return read_invocation(&client, project, invocation, json);
    }
    let get = |path: &str, query: &[(String, String)]| {
        client
            .send(&Request {
                method: "GET",
                path,
                query,
                ..Default::default()
            })
            .map_err(|e| api_failed_json(e, json))
    };

    let reply = match &command {
        FunctionCommands::Push(a) => {
            if let Some(store) = &env.store {
                store.refuse_inside(&a.file).map_err(usage)?;
            }
            push(&client, &path, a)?
        }
        FunctionCommands::List(_) => get(&path, &[])?,
        FunctionCommands::Get(a) => {
            let path = named(&path, &a.function.name)?;
            let path = a
                .version
                .map_or_else(|| path.clone(), |v| format!("{path}/versions/{v}"));
            get(&path, &[])?
        }
        FunctionCommands::Versions(a) => {
            let query = [("before", a.before), ("limit", a.limit)]
                .into_iter()
                .filter_map(|(key, n)| Some((key.to_owned(), n?.to_string())))
                .collect::<Vec<_>>();
            get(
                &format!("{}/versions", named(&path, &a.function.name)?),
                &query,
            )?
        }
        FunctionCommands::Control(_) | FunctionCommands::Invocation(_) => unreachable!(),
        FunctionCommands::Usage(a) => get(&format!("{}/usage", named(&path, &a.name)?), &[])?,
    };
    let body = &reply.body;
    if json {
        print_json(body);
    } else {
        match command {
            FunctionCommands::Control(_) | FunctionCommands::Invocation(_) => unreachable!(),
            FunctionCommands::Get(_) => {
                print!(
                    "{}",
                    body["source"]
                        .as_str()
                        .ok_or_else(|| usage("missing function source in response"))?
                );
            }
            FunctionCommands::Push(_) => {
                print_version(body);
            }
            FunctionCommands::List(_)
            | FunctionCommands::Versions(_)
            | FunctionCommands::Usage(_) => {
                let items = body["items"]
                    .as_array()
                    .ok_or_else(|| usage("missing items in function response"))?;
                for item in items {
                    if matches!(command, FunctionCommands::Usage(_)) {
                        println!(
                            "{}  {}  {}",
                            item["runbook_id"].as_str().unwrap_or(""),
                            item["version_id"].as_str().unwrap_or(""),
                            item["node_id"].as_str().unwrap_or("")
                        );
                    } else {
                        print_version(item);
                    }
                }
                if let Some(before) = body["next_before"].as_u64() {
                    println!("Next page: --before {before}");
                }
            }
        }
    }
    Ok(OK)
}

fn read_invocation(
    client: &ApiClient,
    project: &str,
    command: &InvocationCommands,
    json_out: bool,
) -> Exit<i32> {
    if !crate::webhooks::function_webhook_capability(client)? {
        return Err(usage(
            "This server does not support function webhook invocations",
        ));
    }
    let base = format!("/v1/projects/{project}/function-invocations");
    let body = match command {
        InvocationCommands::Get(args) => {
            if args.id.len() != 30
                || !args.id.starts_with("inv_")
                || !args
                    .id
                    .bytes()
                    .all(|c| c.is_ascii_alphanumeric() || c == b'_')
            {
                return Err(usage("invalid invocation ID"));
            }
            client.get_json(&format!("{base}/{}", args.id))
        }
        InvocationCommands::List(args) => {
            let limit = args.limit.map(|n| n.to_string());
            let query = [
                ("function", args.function.as_deref()),
                ("subscription", args.subscription.as_deref()),
                ("status", args.status.as_deref()),
                ("cursor", args.cursor.as_deref()),
                ("limit", limit.as_deref()),
            ]
            .into_iter()
            .filter_map(|(key, value)| Some((key, value?)))
            .collect::<Vec<_>>();
            client.get_json_query(&base, &query)
        }
    }
    .map_err(|e| api_failed_json(e, json_out))?;
    if json_out {
        print_json(&body);
    } else {
        let print = |row: &serde_json::Value| {
            println!(
                "{}  {}  {}{}",
                row["id"].as_str().unwrap_or(""),
                row["status"].as_str().unwrap_or(""),
                row["function_name"].as_str().unwrap_or(""),
                match row["delivery"]["failure"].as_str() {
                    Some("connection_unavailable") =>
                        "  connection_unavailable (vault release failed)",
                    Some("sandbox_unavailable") =>
                        "  sandbox_unavailable (sandbox controller failed)",
                    Some("vault_unavailable") => "  vault_unavailable (vault did not answer)",
                    Some("artifact_unavailable") =>
                        "  artifact_unavailable (function source fetch failed)",
                    Some("sandbox_lost") => "  sandbox_lost (sandbox stopped during the run)",
                    _ => "",
                }
            )
        };
        match command {
            InvocationCommands::Get(_) => print(&body),
            InvocationCommands::List(_) => {
                for row in body["items"].as_array().into_iter().flatten() {
                    print(row);
                }
                if let Some(cursor) = body["next_cursor"].as_str() {
                    println!("Next page: --cursor {cursor}");
                }
            }
        }
    }
    Ok(OK)
}

fn named(path: &str, name: &str) -> Exit<String> {
    if matches!(name, "." | "..") || !runbook_core::function_store::valid_identity(name) {
        return Err(usage("invalid function name"));
    }
    Ok(format!("{path}/{name}"))
}

fn print_version(item: &serde_json::Value) {
    let entry = &item["entry"];
    println!(
        "{}  v{}  {}",
        entry["name"].as_str().unwrap_or(""),
        entry["version"]["version"].as_u64().unwrap_or_default(),
        entry["version"]["digest"].as_str().unwrap_or(""),
    );
}

fn push(client: &ApiClient, path: &str, a: &PushArgs) -> Exit<Reply> {
    let file = a
        .file
        .file_name()
        .and_then(|f| f.to_str())
        .ok_or_else(|| usage("invalid function filename"))?;
    let (_, name, _) = runbook_spec::functions::function_path(file)
        .ok_or_else(|| usage("expected a .py or .ts function file"))?;
    let head = named(path, name)?;
    let source = crate::sync::read_regular_file(&a.file, MAX_LIBRARY_SOURCE_BYTES)
        .and_then(|bytes| String::from_utf8(bytes).map_err(|_| "expected UTF-8 source".into()))
        .map_err(|e| usage(format!("{}: {e}", a.file.display())))?;
    let body = json!({"path":file, "source":source});
    let etag = match client.send(&Request {
        method: "GET",
        path: &head,
        ..Default::default()
    }) {
        Ok(reply) => Some(
            reply
                .etag
                .ok_or_else(|| usage("missing function head ETag in response"))?,
        ),
        Err(ApiError::Problem {
            status: 404,
            ref code,
            ..
        }) if code == "resource.not_found" => None,
        Err(e) => return Err(api_failed_json(e, a.project.json)),
    };
    // The exact upload and CAS token identify this write across retries.
    let key = runbook_core::git_sync::git_digest(
        &serde_json::to_vec(&(path, &body, &etag)).expect("serializable function upload"),
    );
    client
        .send(&Request {
            method: "POST",
            path,
            body: Some(&body),
            idempotency_key: Some(&key),
            if_match: etag.as_deref(),
            ..Default::default()
        })
        .map_err(|e| api_failed_json(e, a.project.json))
}
