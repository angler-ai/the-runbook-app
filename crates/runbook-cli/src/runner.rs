use crate::agent::Env;
use crate::api::{ApiClient, Reply, Request};
use crate::cliutil::{Exit, OK, api_failed, client, fail, idempotency_key, print_json, usage};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD as B64};
use clap::{Args, Subcommand};
use hpke::{
    Deserializable, Kem, OpModeS, Serializable, aead::AesGcm256, kdf::HkdfSha256,
    kem::X25519HkdfSha256, setup_sender,
};
use runbook_mcp::ops::runner_segment;
use serde::Deserialize;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::io::{self, IsTerminal, Read};
use std::path::PathBuf;
use zeroize::Zeroizing;

mod config;
mod doctor;
mod kubernetes;
mod reads;
pub(crate) mod secrets;
use config::{CatalogCommand, GroupCommand, McpServerCommand, PolicyCommand, VaultCommand};
use reads::{BudgetScope, EnvironmentCommand, ProposalCommand, UsageLevel, UsagePeriod};

const INFO: &str = "runbook-runner/seal/v1";
const MAX_SECRET: usize = 64 * 1024;

#[derive(Args, Debug)]
pub struct RunnerArgs {
    #[arg(
        long,
        global = true,
        help = "Organization ID (defaults to the only visible organization)"
    )]
    org: Option<String>,
    #[arg(long, global = true, help = "Runner install ID for proxied operations")]
    install: Option<String>,
    #[arg(
        long,
        global = true,
        help = "Output JSON (including tokens issued by bootstrap and join-token)"
    )]
    pub json: bool,
    #[command(subcommand)]
    command: RunnerCommand,
}

impl RunnerArgs {
    pub fn is_local(&self) -> bool {
        matches!(self.command, RunnerCommand::Secrets(_))
    }

    pub fn checks_version(&self) -> bool {
        matches!(self.command, RunnerCommand::Doctor)
    }

    pub fn handle_local(self) -> i32 {
        let RunnerCommand::Secrets(command) = self.command else {
            unreachable!("handle_local requires a local runner command");
        };
        command.run(self.json).unwrap_or_else(|exit| exit)
    }
}

#[derive(Subcommand, Debug)]
enum RunnerCommand {
    /// Read runner onboarding progress.
    SetupProgress,
    /// Read available runner presets.
    Presets,
    /// Read the transcript of a step run.
    Transcript {
        step_run_id: String,
        /// Resume after the last seq of a full 1000-row page.
        #[arg(long, default_value_t = 0)]
        after: u64,
    },
    #[command(subcommand, about = "Read the organization agent configuration policy")]
    ConfigPolicy(ConfigPolicyCommand),
    /// Check runner setup using the API and report who can fix each finding.
    Doctor,
    #[command(subcommand, about = "Plan and generate local process secret files")]
    Secrets(secrets::SecretsCommand),
    #[command(about = "Issue a one-time runner bootstrap token")]
    Bootstrap {
        #[arg(long, help = "Runner API HTTPS base URL")]
        url: String,
    },
    #[command(about = "Issue a single-use runner join token")]
    JoinToken,
    #[command(about = "Show the organization's runner installation status")]
    Status,
    #[command(about = "Register or replace the vault identity as an organization owner")]
    VaultIdentity {
        #[arg(long, help = "Base64url Ed25519 public key printed by the vault")]
        public_key: String,
    },
    #[command(subcommand, about = "Manage runner credential metadata and secrets")]
    Credential(CredentialCommand),
    #[command(
        subcommand,
        about = "Manage model providers. Enter API keys with runner credential set."
    )]
    Provider(CatalogCommand),
    #[command(subcommand, about = "Manage model profiles")]
    Profile(CatalogCommand),
    #[command(
        subcommand,
        about = "Manage upstream MCP servers and trusted tool snapshots"
    )]
    McpServer(McpServerCommand),
    #[command(
        subcommand,
        about = "Manage Anthropic vaults: project vaults and linked Claude Console vaults"
    )]
    Vault(VaultCommand),
    #[command(subcommand, about = "Manage runner policy and budgets")]
    Policy(PolicyCommand),
    #[command(
        subcommand,
        about = "Manage runner groups, limits and allowed projects"
    )]
    Group(GroupCommand),
    #[command(
        subcommand,
        about = "List, show and reject change proposals (approving needs the web app)"
    )]
    Proposal(ProposalCommand),
    #[command(
        subcommand,
        about = "Read sandbox environments (changing them needs the web app)"
    )]
    Environment(EnvironmentCommand),
    #[command(about = "Show budgets with their spend, caps and blocked steps (every page)")]
    Budgets {
        #[arg(long, value_enum, help = "Only budgets of this scope")]
        scope: Option<BudgetScope>,
        #[arg(long, help = "Only budgets that are blocking steps")]
        blocked: bool,
    },
    #[command(about = "Show model and compute usage for a day or month")]
    Usage {
        #[arg(long, value_enum, default_value = "project", help = "Group usage by")]
        level: UsageLevel,
        #[arg(long, value_enum, default_value = "day", help = "Day or month")]
        period: UsagePeriod,
        #[arg(
            long,
            help = "A date in the period, YYYY-MM-DD (default: today in UTC)"
        )]
        date: Option<String>,
    },
    #[command(about = "Export the runner audit log, every page (org owners and admins)")]
    Audit,
    /// Replace the profiles an agent is allowed to use.
    AgentProfiles {
        agent: String,
        #[arg(long, env = "RUNBOOK_PROJECT")]
        project: String,
        #[arg(long, help = "JSON file containing a profiles array of profile IDs")]
        file: PathBuf,
    },
}

#[derive(Subcommand, Debug)]
enum ConfigPolicyCommand {
    Get,
}
#[derive(Subcommand, Debug)]
enum CredentialPolicyCommand {
    Set {
        credential: String,
        #[arg(long)]
        file: std::path::PathBuf,
    },
}
#[derive(Subcommand, Debug)]
enum CredentialCommand {
    /// Replace only the request policy. A binding change requires secret entry again.
    #[command(subcommand)]
    Policy(CredentialPolicyCommand),
    /// Permanently delete a credential and free its name. Requires a person.
    Delete {
        credential: String,
        #[arg(long, required = true)]
        yes: bool,
    },
    #[command(about = "List the runner credentials you can see (metadata only)")]
    List,
    #[command(
        about = "Create runner credential metadata from JSON",
        long_about = "Create runner credential metadata from JSON: name, type, config, groups, sharing and optional label (never the secret; enter it afterwards with `runbook runner credential set`).\n\nAnthropic vault storage (mcp-bearer, mcp-oauth, secret, api-key): add \"storage\": \"anthropic_vault\", \"provider_id\" (a Claude API or Claude on Google Cloud provider), optional \"vault_name\" (default \"default\"), and \"sharing\": {\"projects\": [one project ID]}. secret and api-key also need \"secret_name\" (the environment variable name; not available in self-hosted sandboxes) and may set \"inject_body\". The secret you then set is written to the Anthropic vault; Runbook keeps no copy.\n\nTypes:\n  api-key         A key the gateway sets as a declared header on requests to the bound hosts\n  model-provider  A model provider's API key, added by the gateway's model endpoint\n  mcp-bearer      A bearer token the gateway adds when it calls the MCP server\n  mcp-oauth       An organization OAuth connection to an MCP server, managed by the vault\n  secret          A generic secret the gateway substitutes into requests to declared hosts (or, if a project admin allows it, puts in the sandbox environment)\n  aws-keys        An IAM user access key for the AWS CLI: config {\"regions\": [\"us-east-1\"], \"services\": [\"logs\", \"ec2\"]}. The gateway signs each request. Set the field `keys`: a terminal asks for both halves; --file and stdin take {\"access_key_id\": \"...\", \"secret_access_key\": \"...\"}"
    )]
    Create {
        #[arg(long, help = "JSON file containing metadata only")]
        file: std::path::PathBuf,
    },
    #[command(
        about = "Seal a secret from a file, stdin or a hidden prompt and store it in the vault"
    )]
    Set {
        credential: String,
        field: String,
        #[arg(
            long,
            help = "Read the UTF-8 secret from this file, preserving final newlines"
        )]
        file: Option<PathBuf>,
        #[arg(
            long,
            help = "Expected SHA-256 hex fingerprint of the vault ingest key"
        )]
        pin: Option<String>,
        #[arg(
            long,
            help = "Expected base64url SHA-256 hash of the credential destination binding"
        )]
        binding_pin: Option<String>,
        #[arg(
            long,
            conflicts_with = "binding_pin",
            help = "Local JSON file with the expected type, config and groups"
        )]
        expected_config: Option<PathBuf>,
    },
    #[command(about = "Revoke a runner credential")]
    Revoke { credential: String },
    /// Show a credential, including OAuth connection status.
    Status { credential: String },
    /// Discover the issuer and endpoints for an OAuth credential.
    Discover { credential: String },
    /// Confirm the displayed OAuth endpoints and register the client once.
    Confirm {
        credential: String,
        #[arg(long)]
        binding_pin: Option<String>,
        #[arg(
            long,
            help = "Retry an ambiguous client registration (the provider may retain the old registration)"
        )]
        reset_registration: bool,
    },
    /// Connect or reconnect an OAuth credential in a browser.
    Connect {
        credential: String,
        #[arg(long)]
        binding_pin: Option<String>,
    },
    /// Disconnect an OAuth credential and revoke the provider grant.
    Disconnect { credential: String },
    /// List credential types and their secret field names.
    Types,
    /// Test a stored credential against its configured destination.
    Test { credential: String },
    /// Set the credential's access label.
    Label {
        credential: String,
        label: CredentialLabel,
    },
    /// Replace project sharing from JSON containing sharing.projects.
    Share {
        credential: String,
        #[arg(long)]
        file: PathBuf,
    },
}

#[derive(clap::ValueEnum, Clone, Debug)]
enum CredentialLabel {
    Read,
    Write,
    Destructive,
}

#[derive(Args, Debug)]
pub struct AgentsArgs {
    #[arg(
        long,
        global = true,
        help = "Organization ID (defaults to the only visible organization)"
    )]
    org: Option<String>,
    #[arg(long, global = true, help = "Runner install ID")]
    install: Option<String>,
    #[arg(long, global = true, env = "RUNBOOK_PROJECT", help = "Project ID")]
    project: Option<String>,
    #[arg(long, global = true, help = "Output JSON")]
    pub json: bool,
    #[command(subcommand)]
    command: AgentCommand,
}

#[derive(Subcommand, Debug)]
enum AgentCommand {
    #[command(about = "List the project's runner agents")]
    List,
    #[command(about = "Show a runner agent")]
    Get { agent: String },
    #[command(about = "Create a runner agent from JSON")]
    Create {
        #[arg(long, help = "JSON file containing the agent configuration")]
        file: std::path::PathBuf,
    },
    #[command(about = "Update a runner agent from a JSON patch")]
    Update {
        agent: String,
        #[arg(long, help = "JSON file containing the agent fields to change")]
        file: std::path::PathBuf,
    },
    #[command(about = "Pause a runner agent")]
    Pause { agent: String },
    #[command(about = "Delete a runner agent")]
    Delete { agent: String },
    #[command(about = "List a runner agent's configuration versions")]
    Versions { agent: String },
    #[command(about = "List a runner agent's audit entries, every page (project admins)")]
    Audit { agent: String },
    #[command(about = "Show a runner agent's activity over the last 24 hours")]
    Activity { agent: String },
    #[command(about = "List a runner agent's tool calls")]
    ToolCalls {
        agent: String,
        #[arg(long = "step-run", help = "Only calls made for this step run")]
        step_run: Option<String>,
    },
    #[command(about = "List the MCP tools the project's agents can be given")]
    McpTools,
}

fn segment(value: &str) -> Exit<&str> {
    runner_segment(value).map_err(|e| usage(e.to_string()))
}

fn install(api: &ApiClient, org: Option<&str>, id: Option<&str>) -> Exit<String> {
    if let Some(id) = id {
        return crate::cliutil::parse_id::<runbook_model::RunnerInstallId>(id, "runner install");
    }
    let org = match org {
        Some(org) => crate::admin::resolve_org(api, Some(org))?,
        None => {
            // Runner-only tokens can identify their own org via /me without
            // the directory scopes required by /v1/orgs.
            let me = api.get_json("/v1/me").map_err(api_failed)?;
            me["org"]["id"]
                .as_str()
                .ok_or_else(|| fail("the credential did not identify its organization"))?
                .to_owned()
        }
    };
    let status = api
        .get_json(&format!("/v1/orgs/{org}/runner"))
        .map_err(|error| api_failed(error.with_scope("runner:read")))?;
    status["install_id"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| fail("no runner is registered"))
}

fn proxy(
    api: &ApiClient,
    install: &str,
    method: &str,
    suffix: &str,
    body: Option<&Value>,
) -> Exit<Value> {
    proxy_reply(api, install, method, suffix, body).map(proposal_result)
}

fn proposal_result(reply: crate::api::Reply) -> Value {
    let mut body = reply.body;
    if reply.status == 202
        && body["expires_at"].is_string()
        && let Some(id) = body["id"].as_str()
    {
        let message = format!("Filed as proposal {id}. A person must approve it in the browser.");
        body["proposal_id"] = json!(id);
        body["message"] = json!(message);
    }
    body
}

fn proxy_reply(
    api: &ApiClient,
    install: &str,
    method: &str,
    suffix: &str,
    body: Option<&Value>,
) -> Exit<Reply> {
    let path = format!("/v1/runners/{}/proxy/runner/v1/{suffix}", segment(install)?);
    let key = if method != "GET" {
        Some(idempotency_key(&None)?)
    } else {
        None
    };
    let send = |if_match: Option<&str>| {
        api.send(&Request {
            method,
            path: &path,
            query: &[],
            body,
            idempotency_key: key.as_deref(),
            if_match,
        })
    };
    let result = match send(None) {
        Err(error @ crate::api::ApiError::Problem { status: 428, .. }) if method != "GET" => {
            let target = path
                .strip_suffix("/pause")
                .or_else(|| path.strip_suffix("/pin"))
                .unwrap_or(&path);
            api.send(&Request {
                method: "GET",
                path: target,
                query: &[],
                body: None,
                idempotency_key: None,
                if_match: None,
            })
            .and_then(|reply| reply.etag.ok_or(error))
            .and_then(|tag| send(Some(&tag)))
        }
        result => result,
    };
    result.map_err(|error| {
        let scope = if method == "GET" {
            "runner:read"
        } else {
            "runner:admin"
        };
        api_failed(error.with_scope(scope))
    })
}

fn file_json(path: &std::path::Path) -> Exit<Value> {
    let bytes =
        std::fs::read(path).map_err(|e| usage(format!("cannot read {}: {e}", path.display())))?;
    let value: Value =
        serde_json::from_slice(&bytes).map_err(|e| usage(format!("invalid JSON: {e}")))?;
    if !value.is_object() {
        return Err(usage("expected a JSON object"));
    }
    Ok(value)
}

fn display(value: &Value, as_json: bool) {
    if as_json || !value.is_null() {
        print_json(value);
    }
}

pub fn handle_runner(env: &Env, args: RunnerArgs) -> i32 {
    run_runner(env, args).unwrap_or_else(|exit| exit)
}

fn run_runner(env: &Env, args: RunnerArgs) -> Exit<i32> {
    if args.is_local() {
        return Ok(args.handle_local());
    }
    if matches!(args.command, RunnerCommand::Doctor) {
        return Ok(doctor::run(
            env,
            args.org.as_deref(),
            args.install.as_deref(),
            args.json,
        ));
    }
    let api = client(env)?;
    let org = args.org.as_deref();
    let result = match args.command {
        RunnerCommand::Doctor | RunnerCommand::Secrets(_) => unreachable!(),
        RunnerCommand::SetupProgress => proxy(
            &api,
            &install(&api, org, args.install.as_deref())?,
            "GET",
            "setup-progress",
            None,
        )?,
        RunnerCommand::Presets => proxy(
            &api,
            &install(&api, org, args.install.as_deref())?,
            "GET",
            "presets",
            None,
        )?,
        RunnerCommand::Transcript { step_run_id, after } => proxy(
            &api,
            &install(&api, org, args.install.as_deref())?,
            "GET",
            &format!("transcripts/{}?after={after}", segment(&step_run_id)?),
            None,
        )?,
        RunnerCommand::Bootstrap { url } => {
            let org = crate::admin::resolve_org(&api, org)?;
            let reply = api
                .post_json(
                    &format!("/v1/orgs/{org}/runner/bootstrap-tokens"),
                    &idempotency_key(&None)?,
                    &json!({"url":url}),
                )
                .map_err(|error| api_failed(error.with_scope("runner:admin")))?;
            if !args.json {
                println!(
                    "{}",
                    reply["token"]
                        .as_str()
                        .ok_or_else(|| fail("missing bootstrap token"))?
                );
                return Ok(OK);
            }
            reply
        }
        RunnerCommand::JoinToken => {
            let org = crate::admin::resolve_org(&api, org)?;
            let reply = api
                .post_json(
                    &format!("/v1/orgs/{org}/runner/join-tokens"),
                    &idempotency_key(&None)?,
                    &json!({}),
                )
                .map_err(|error| api_failed(error.with_scope("runner:admin")))?;
            if !args.json {
                let token: runbook_model::RunnerJoinTokenView = serde_json::from_value(reply)
                    .map_err(|_| fail("invalid runner join-token response"))?;
                println!(
                    "Join token: {}\nExpires at: {}",
                    token.join_token, token.expires_at
                );
                return Ok(OK);
            }
            reply
        }
        RunnerCommand::ConfigPolicy(ConfigPolicyCommand::Get) => {
            let org = crate::admin::resolve_org(&api, org)?;
            api.get_json(&format!("/v1/orgs/{org}/runner/config-policy"))
                .map_err(api_failed)?
        }
        RunnerCommand::Status => {
            let org = crate::admin::resolve_org(&api, org)?;
            let mut status = api
                .get_json(&format!("/v1/orgs/{org}/runner"))
                .map_err(|error| api_failed(error.with_scope("runner:read")))?;
            if let Some(key) = status["vault_identity_key"].as_str() {
                let raw = B64
                    .decode(key)
                    .map_err(|_| fail("invalid core vault identity"))?;
                status["vault_identity_fingerprint"] = json!(format!("{:x}", Sha256::digest(raw)));
            }
            status
        }
        RunnerCommand::VaultIdentity { public_key } => {
            let org = crate::admin::resolve_org(&api, org)?;
            let body = json!({ "public_key": public_key });
            api.send(&Request {
                method: "PUT",
                path: &format!("/v1/orgs/{org}/runner/vault-identity"),
                query: &[],
                body: Some(&body),
                idempotency_key: None,
                if_match: None,
            })
            .map_err(api_failed)?
            .body
        }
        RunnerCommand::Provider(command) => command.run(
            &api,
            &install(&api, org, args.install.as_deref())?,
            "providers",
        )?,
        RunnerCommand::Profile(command) => command.run(
            &api,
            &install(&api, org, args.install.as_deref())?,
            "profiles",
        )?,
        RunnerCommand::McpServer(command) => {
            command.run(&api, &install(&api, org, args.install.as_deref())?)?
        }
        RunnerCommand::Policy(command) => {
            command.run(&api, &install(&api, org, args.install.as_deref())?)?
        }
        RunnerCommand::Vault(command) => {
            command.run(&api, &install(&api, org, args.install.as_deref())?)?
        }
        RunnerCommand::Group(command) => command.run(&api, org, args.install.as_deref())?,
        RunnerCommand::Proposal(command) => {
            let install = install(&api, org, args.install.as_deref())?;
            reads::proposals(&api, &install, command, args.json)?;
            return Ok(OK);
        }
        RunnerCommand::Environment(command) => {
            let install = install(&api, org, args.install.as_deref())?;
            reads::environments(&api, &install, command, args.json)?;
            return Ok(OK);
        }
        RunnerCommand::Budgets { scope, blocked } => {
            let install = install(&api, org, args.install.as_deref())?;
            reads::budgets(&api, &install, scope, blocked, args.json)?;
            return Ok(OK);
        }
        RunnerCommand::Usage {
            level,
            period,
            date,
        } => {
            let install = install(&api, org, args.install.as_deref())?;
            reads::usage_report(&api, &install, level, period, date.as_deref(), args.json)?;
            return Ok(OK);
        }
        RunnerCommand::Audit => {
            let install = install(&api, org, args.install.as_deref())?;
            reads::audit(&api, &install, args.json)?;
            return Ok(OK);
        }
        RunnerCommand::AgentProfiles {
            agent,
            project,
            file,
        } => config::agent_profiles(
            &api,
            &install(&api, org, args.install.as_deref())?,
            &project,
            &agent,
            file,
        )?,
        RunnerCommand::Credential(command) => {
            let install = install(&api, org, args.install.as_deref())?;
            match command {
                CredentialCommand::List => {
                    reads::credentials(&api, &install, args.json)?;
                    return Ok(OK);
                }
                CredentialCommand::Status { credential } => proxy(
                    &api,
                    &install,
                    "GET",
                    &format!("credentials/{}", segment(&credential)?),
                    None,
                )?,
                CredentialCommand::Discover { credential } => {
                    let id = segment(&credential)?;
                    oauth_discovery(&api, &install, id)?
                }
                CredentialCommand::Confirm {
                    credential,
                    binding_pin,
                    reset_registration,
                } => {
                    let id = segment(&credential)?;
                    let candidate = oauth_discovery(&api, &install, id)?;
                    let digest = bound_text(&candidate["binding_hash"]).map_err(fail)?;
                    if let Some(pin) = binding_pin {
                        if digest != pin {
                            return Err(fail("OAuth destination does not match --binding-pin"));
                        }
                    } else {
                        eprintln!("{}", candidate["config"]);
                        eprintln!("Binding SHA-256 {digest}");
                        eprintln!("Confirm these OAuth endpoints? [y/N]");
                        let mut answer = String::new();
                        if !io::stdin().is_terminal()
                            || io::stdin().read_line(&mut answer).is_err()
                            || !matches!(answer.trim(), "y" | "Y" | "yes" | "Yes")
                        {
                            return Err(fail("OAuth endpoints were not confirmed"));
                        }
                    }
                    proxy(
                        &api,
                        &install,
                        "POST",
                        &format!("credentials/{id}/oauth-confirm"),
                        Some(
                            &json!({ "binding_hash": digest, "reset_registration": reset_registration }),
                        ),
                    )?
                }
                CredentialCommand::Connect {
                    credential,
                    binding_pin,
                } => oauth_connect(
                    &api,
                    &crate::admin::resolve_org(&api, org)?,
                    &install,
                    segment(&credential)?,
                    binding_pin.as_deref(),
                )?,
                CredentialCommand::Disconnect { credential } => {
                    let id = segment(&credential)?;
                    let response = proxy(
                        &api,
                        &install,
                        "POST",
                        &format!("credentials/{id}/disconnect"),
                        Some(&json!({})),
                    )?;
                    if response["pending_purge"] == true {
                        let seconds = response["access_token_remaining_ms"]
                            .as_u64()
                            .unwrap_or(0)
                            .div_ceil(1000);
                        eprintln!(
                            "Pending gateway purge. Released access may last up to {seconds} more seconds."
                        );
                    } else if response["revoked"] == false {
                        eprintln!("Disconnected locally. Revoke the grant at the provider.");
                    }
                    response
                }
                CredentialCommand::Types => {
                    proxy(&api, &install, "GET", "credentials?presets=true", None)?
                }
                CredentialCommand::Test { credential } => proxy(
                    &api,
                    &install,
                    "POST",
                    &format!("credentials/{}/test", segment(&credential)?),
                    Some(&json!({})),
                )?,
                CredentialCommand::Label { credential, label } => {
                    let label = match label {
                        CredentialLabel::Read => "read",
                        CredentialLabel::Write => "write",
                        CredentialLabel::Destructive => "destructive",
                    };
                    proxy(
                        &api,
                        &install,
                        "PATCH",
                        &format!("credentials/{}", segment(&credential)?),
                        Some(&json!({"label": label})),
                    )?
                }
                CredentialCommand::Share { credential, file } => {
                    let change = file_json(&file)?;
                    let projects = &change["sharing"]["projects"];
                    runbook_mcp::ops::check_runner_sharing(projects)
                        .map_err(|error| usage(error.to_string()))?;
                    proxy(
                        &api,
                        &install,
                        "PATCH",
                        &format!("credentials/{}", segment(&credential)?),
                        Some(&json!({"sharing": {"projects": projects}})),
                    )?
                }
                CredentialCommand::Create { file } => {
                    let expected = file_json(&file)?;
                    runbook_mcp::ops::check_runner_metadata("credentials", &expected)
                        .map_err(|error| usage(error.to_string()))?;
                    let reply =
                        proxy_reply(&api, &install, "POST", "credentials", Some(&expected))?;
                    if reply.status == 202 {
                        let proposal_id = reply.body["id"]
                            .as_str()
                            .ok_or_else(|| fail("missing credential proposal ID"))?;
                        json!({
                            "proposal_id": proposal_id, "expires_at": reply.body["expires_at"],
                            "message": format!("Filed as proposal {proposal_id}. A person must approve it in the browser."),
                        })
                    } else {
                        let org = crate::admin::resolve_org(&api, org)?;
                        let anchor = core_vault_identity(&api, &org, &install)?;
                        verify_credential_receipt(&reply.body, &expected, &anchor, &org, &install)
                            .map_err(fail)?;
                        reply.body
                    }
                }
                CredentialCommand::Policy(CredentialPolicyCommand::Set { credential, file }) => {
                    let policy = file_json(&file)?;
                    if !policy.is_object() {
                        return Err(usage("request policy must be a JSON object"));
                    }
                    proxy(
                        &api,
                        &install,
                        "PATCH",
                        &format!("credentials/{}", segment(&credential)?),
                        Some(&json!({"request_policy":policy})),
                    )?
                }
                CredentialCommand::Delete { credential, yes } => {
                    if !yes {
                        return Err(usage("pass --yes to permanently delete this credential"));
                    }
                    proxy(
                        &api,
                        &install,
                        "DELETE",
                        &format!("credentials/{}", segment(&credential)?),
                        None,
                    )?;
                    json!({"deleted":true,"id":credential})
                }
                CredentialCommand::Revoke { credential } => {
                    let credential = segment(&credential)?;
                    proxy(
                        &api,
                        &install,
                        "POST",
                        &format!("credentials/{credential}/revoke"),
                        Some(&json!({})),
                    )?
                }
                CredentialCommand::Set {
                    credential,
                    field,
                    file,
                    pin,
                    binding_pin,
                    expected_config,
                } => {
                    let binding_pin = if let Some(path) = expected_config {
                        let file = std::fs::File::open(path)
                            .map_err(|_| fail("cannot open --expected-config"))?;
                        let expected: Value = serde_json::from_reader(file.take(64 * 1024))
                            .map_err(|_| fail("invalid --expected-config JSON"))?;
                        let binding = destination_binding(&expected).map_err(fail)?;
                        Some(destination_hash(&expected["type"], &binding).map_err(fail)?)
                    } else {
                        binding_pin
                    };
                    let org = crate::admin::resolve_org(&api, org)?;
                    set_credential(
                        &api,
                        &install,
                        &org,
                        &credential,
                        &field,
                        CredentialSetInput {
                            pin: pin.as_deref(),
                            binding_pin: binding_pin.as_deref(),
                            file: file.as_deref(),
                        },
                    )?
                }
            }
        }
    };
    display(&result, args.json);
    Ok(OK)
}

pub fn handle_agents(env: &Env, args: AgentsArgs) -> i32 {
    run_agents(env, args).unwrap_or_else(|exit| exit)
}

fn run_agents(env: &Env, args: AgentsArgs) -> Exit<i32> {
    let api = client(env)?;
    let install = install(&api, args.org.as_deref(), args.install.as_deref())?;
    let project = crate::cliutil::parse_id::<runbook_model::ProjectId>(
        args.project
            .as_deref()
            .ok_or_else(|| usage("pass --project <project_id>"))?,
        "project",
    )?;
    let path = format!("projects/{project}/agents");
    let agent_path = |agent: &str| -> Exit<String> { Ok(format!("{path}/{}", segment(agent)?)) };
    let (method, suffix, body) = match args.command {
        AgentCommand::List => {
            let page = proxy(&api, &install, "GET", &path, None)?;
            reads::print_items(
                page["items"].as_array().cloned().unwrap_or_default(),
                &["id", "name", "status", "version", "group_id"],
                args.json,
            );
            return Ok(OK);
        }
        AgentCommand::Get { agent } => ("GET", agent_path(&agent)?, None),
        AgentCommand::Create { file } => ("POST", path.clone(), Some(file_json(&file)?)),
        AgentCommand::Update { agent, file } => {
            ("PATCH", agent_path(&agent)?, Some(file_json(&file)?))
        }
        AgentCommand::Pause { agent } => (
            "POST",
            format!("{}/pause", agent_path(&agent)?),
            Some(json!({})),
        ),
        AgentCommand::Delete { agent } => {
            let suffix = agent_path(&agent)?;
            proxy(&api, &install, "DELETE", &suffix, None)?;
            if args.json {
                print_json(&json!({"deleted": true, "id": agent}));
            } else {
                println!("deleted {agent}");
            }
            return Ok(OK);
        }
        AgentCommand::Versions { agent } => {
            let page = proxy(
                &api,
                &install,
                "GET",
                &format!("{}/versions", agent_path(&agent)?),
                None,
            )?;
            reads::print_items(
                page["items"].as_array().cloned().unwrap_or_default(),
                &["version", "id", "created_at", "run_count"],
                args.json,
            );
            return Ok(OK);
        }
        AgentCommand::Audit { agent } => {
            let (items, _) =
                reads::audit_pages(&api, &install, &format!("{}/audit", agent_path(&agent)?))?;
            reads::print_items(items, &["seq", "at", "action", "resource_id"], args.json);
            return Ok(OK);
        }
        AgentCommand::Activity { agent } => {
            ("GET", format!("{}/activity", agent_path(&agent)?), None)
        }
        AgentCommand::ToolCalls { agent, step_run } => {
            let mut suffix = format!("{}/tool-calls", agent_path(&agent)?);
            if let Some(step_run) = step_run {
                let step_run = crate::agent::parse_step(&step_run)?;
                suffix.push_str(&format!("?step_run_id={step_run}"));
            }
            ("GET", suffix, None)
        }
        AgentCommand::McpTools => ("GET", format!("projects/{project}/mcp-tools"), None),
    };
    display(
        &proxy(&api, &install, method, &suffix, body.as_ref())?,
        args.json,
    );
    Ok(OK)
}

#[derive(Deserialize)]
struct IngestKey {
    ingest_key_id: String,
    public_key: String,
    expires_at: String,
    org_id: Option<String>,
    install_id: Option<String>,
    identity_signature: Option<String>,
}

#[derive(serde::Serialize)]
struct SealBinding<'a> {
    org_id: &'a str,
    credential_id: &'a str,
    field: &'a str,
    expected_version: u64,
    binding_hash: &'a str,
    ingest_key_id: &'a str,
    expires_at: i64,
}

type X25519 = X25519HkdfSha256;
type PublicKey = <X25519 as Kem>::PublicKey;

fn checked_key(key: &IngestKey, pin: Option<&str>) -> Result<PublicKey, &'static str> {
    let expires_at = chrono::DateTime::parse_from_rfc3339(&key.expires_at)
        .map_err(|_| "invalid vault ingest key expiry")?;
    if expires_at <= chrono::Utc::now() {
        return Err("the vault ingest key has expired");
    }
    let raw = B64
        .decode(&key.public_key)
        .map_err(|_| "invalid vault ingest key encoding")?;
    let fingerprint = format!("{:x}", Sha256::digest(&raw));
    if pin.is_some_and(|pin| !pin.eq_ignore_ascii_case(&fingerprint)) {
        return Err("vault ingest key fingerprint does not match --pin");
    }
    PublicKey::from_bytes(&raw).map_err(|_| "invalid vault ingest public key")
}

fn seal(key: &PublicKey, binding: &SealBinding<'_>, value: &[u8]) -> Result<String, &'static str> {
    if value.is_empty() || value.len() > MAX_SECRET {
        return Err("secret must contain 1 byte to 64 KiB");
    }
    let version = binding.expected_version.to_string();
    let expiry = binding.expires_at.to_string();
    let mut aad = Vec::new();
    for part in [
        INFO,
        binding.org_id,
        binding.credential_id,
        binding.field,
        &version,
        binding.binding_hash,
        binding.ingest_key_id,
        &expiry,
    ] {
        let length = u32::try_from(part.len()).map_err(|_| "seal binding is too large")?;
        aad.extend_from_slice(&length.to_be_bytes());
        aad.extend_from_slice(part.as_bytes());
    }
    let (enc, mut sender) = setup_sender::<AesGcm256, HkdfSha256, X25519, _>(
        &OpModeS::Base,
        key,
        INFO.as_bytes(),
        &mut rand_core::OsRng,
    )
    .map_err(|_| "could not initialize HPKE sealing")?;
    let ct = sender
        .seal(value, &aad)
        .map_err(|_| "could not seal the secret")?;
    #[derive(serde::Serialize)]
    struct Blob<'a> {
        v: u8,
        #[serde(flatten)]
        binding: &'a SealBinding<'a>,
        enc: String,
        ct: String,
    }
    let blob = Blob {
        v: 1,
        binding,
        enc: B64.encode(enc.to_bytes()),
        ct: B64.encode(ct),
    };
    serde_json::to_vec(&blob)
        .map(|bytes| B64.encode(bytes))
        .map_err(|_| "could not encode sealed secret")
}

fn verify_ingest_identity(
    key: &IngestKey,
    anchor: &str,
    org: &str,
    install: &str,
) -> Result<(), &'static str> {
    const INVALID: &str = "could not verify the vault identity for secret entry";
    if key.org_id.as_deref() != Some(org) || key.install_id.as_deref() != Some(install) {
        return Err(INVALID);
    }
    verify_vault_signature(
        anchor,
        key.identity_signature.as_deref().ok_or(INVALID)?,
        [
            "runbook-runner/ingest-key/v1",
            org,
            install,
            &key.ingest_key_id,
            &key.public_key,
            &key.expires_at,
        ],
    )
    .map_err(|_| INVALID)
}

fn verify_vault_signature<const N: usize>(
    anchor: &str,
    signature: &str,
    fields: [&str; N],
) -> Result<(), ()> {
    runbook_core::signing::verify_vault_statement(anchor, signature, &fields)
        .then_some(())
        .ok_or(())
}

fn verify_credential_receipt(
    reply: &Value,
    expected: &Value,
    anchor: &str,
    org: &str,
    install: &str,
) -> Result<(), &'static str> {
    const INVALID: &str = "could not verify the vault credential receipt";
    let id = reply["id"]
        .as_str()
        .filter(|id| runner_segment(id).is_ok())
        .ok_or(INVALID)?;
    let name = expected["name"].as_str().ok_or(INVALID)?;
    let label = expected["label"]
        .as_str()
        .unwrap_or(if expected["type"] == "model-provider" {
            "read"
        } else {
            "destructive"
        });
    let mut destination = expected.clone();
    if destination["groups"].is_null() {
        destination["groups"] = json!("all");
    }
    let binding = destination_binding(&destination).map_err(|_| INVALID)?;
    let binding_hash = destination_hash(&expected["type"], &binding).map_err(|_| INVALID)?;
    let projects = match &expected["sharing"] {
        Value::Null => json!("none"),
        sharing => sharing["projects"].clone(),
    };
    verify_vault_signature(
        anchor,
        reply["creation_receipt"].as_str().ok_or(INVALID)?,
        [
            "runbook-runner/credential-create/v1",
            org,
            install,
            id,
            name,
            &binding_hash,
            label,
            &projects.to_string(),
        ],
    )
    .map_err(|_| INVALID)
}

fn core_vault_identity(api: &ApiClient, org: &str, install: &str) -> Exit<String> {
    let status = api
        .get_json(&format!("/v1/orgs/{org}/runner"))
        .map_err(api_failed)?;
    if status["install_id"].as_str() != Some(install) {
        return Err(fail(
            "core runner status does not match the requested install",
        ));
    }
    status["vault_identity_key"]
        .as_str()
        .map(str::to_owned)
        .ok_or_else(|| fail("the core has no registered vault identity"))
}

/// Written straight into a buffer that is large enough and wiped on drop, so
/// no other copy of the keys stays in memory.
fn aws_keys_json(access_key_id: &str, secret_access_key: &str) -> Exit<Zeroizing<Vec<u8>>> {
    #[derive(serde::Serialize)]
    struct Keys<'a> {
        access_key_id: &'a str,
        secret_access_key: &'a str,
    }
    // A JSON escape takes at most six bytes for one.
    let size = 64 + 6 * (access_key_id.len() + secret_access_key.len());
    let mut json = Zeroizing::new(Vec::with_capacity(size));
    serde_json::to_writer(
        &mut *json,
        &Keys {
            access_key_id,
            secret_access_key,
        },
    )
    .map_err(|_| fail("cannot read secret prompt"))?;
    Ok(json)
}

/// Both halves of an AWS access key, as the one JSON value the vault stores.
fn read_aws_keys() -> Exit<Zeroizing<Vec<u8>>> {
    let prompt = |label: &str| {
        rpassword::prompt_password(label)
            .map(Zeroizing::new)
            .map_err(|_| fail("cannot read secret prompt"))
    };
    let access_key_id = prompt("Access key ID: ")?;
    let secret_access_key = prompt("Secret access key: ")?;
    aws_keys_json(access_key_id.trim(), secret_access_key.trim())
}

fn read_secret(kind: &Value) -> Exit<Zeroizing<Vec<u8>>> {
    if io::stdin().is_terminal() {
        if kind == "aws-keys" {
            return read_aws_keys();
        }
        let value = rpassword::prompt_password("Secret: ")
            .map_err(|_| fail("cannot read secret prompt"))?;
        return Ok(Zeroizing::new(value.into_bytes()));
    }
    let mut bytes = Zeroizing::new(Vec::new());
    io::stdin()
        .take((MAX_SECRET + 3) as u64)
        .read_to_end(&mut bytes)
        .map_err(|_| fail("cannot read secret from stdin"))?;
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
        if bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
    }
    Ok(bytes)
}

const BAD_DESTINATION: &str = "invalid credential destination";

fn bound_text(value: &Value) -> Result<&str, &'static str> {
    value
        .as_str()
        .filter(|value| !value.is_empty())
        .ok_or(BAD_DESTINATION)
}

fn bound_endpoint(value: &Value, allow_http: bool) -> Result<String, &'static str> {
    let url = url::Url::parse(bound_text(value)?.trim()).map_err(|_| BAD_DESTINATION)?;
    if !(url.scheme() == "https" || allow_http && url.scheme() == "http")
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some_and(|query| !query.is_empty())
        || url.fragment().is_some_and(|fragment| !fragment.is_empty())
    {
        return Err(BAD_DESTINATION);
    }
    Ok(format!(
        "{}{}",
        url.origin().ascii_serialization(),
        url.path().trim_end_matches('/')
    ))
}

/// The `aws-keys` services and their hosts: `id`, the host's first labels, and
/// the one region it exists in, `global` when the host has no region, or
/// nothing. Mirrors `aws-services.ts`; the binding vectors cover every row.
const AWS_SERVICES: &[(&str, &str, &str)] = &[
    ("logs", "logs", ""),
    ("cloudwatch", "monitoring", ""),
    ("ecs", "ecs", ""),
    ("ec2", "ec2", ""),
    ("rds", "rds", ""),
    ("lambda", "lambda", ""),
    ("elasticloadbalancing", "elasticloadbalancing", ""),
    ("sqs", "sqs", ""),
    ("sns", "sns", ""),
    ("tagging", "tagging", ""),
    ("acm", "acm", ""),
    ("application-autoscaling", "application-autoscaling", ""),
    ("autoscaling", "autoscaling", ""),
    ("batch", "batch", ""),
    ("ce", "ce", "us-east-1"),
    ("cloudformation", "cloudformation", ""),
    ("cloudfront", "cloudfront", "global"),
    ("cloudtrail", "cloudtrail", ""),
    ("codebuild", "codebuild", ""),
    ("codedeploy", "codedeploy", ""),
    ("codepipeline", "codepipeline", ""),
    ("config", "config", ""),
    ("dynamodb", "dynamodb", ""),
    ("ecr", "api.ecr", ""),
    ("eks", "eks", ""),
    ("elasticache", "elasticache", ""),
    ("elasticfilesystem", "elasticfilesystem", ""),
    ("es", "es", ""),
    ("events", "events", ""),
    ("iam", "iam", "global"),
    ("kms", "kms", ""),
    ("organizations", "organizations", "us-east-1"),
    ("redshift", "redshift", ""),
    ("route53", "route53", "global"),
    ("secretsmanager", "secretsmanager", ""),
    ("servicequotas", "servicequotas", ""),
    ("ssm", "ssm", ""),
    ("states", "states", ""),
    ("sts", "sts", ""),
    ("wafv2", "wafv2", ""),
    ("xray", "xray", ""),
];

fn aws_names(value: &Value, max: usize) -> Result<Vec<&str>, &'static str> {
    let names = value
        .as_array()
        .filter(|names| (1..=max).contains(&names.len()))
        .ok_or(BAD_DESTINATION)?;
    let mut names = names
        .iter()
        .map(bound_text)
        .collect::<Result<Vec<_>, _>>()?;
    names.sort_unstable();
    names.dedup();
    Ok(names)
}

/// Exact hosts only. The vault refuses regions and services it doesn't know.
fn aws_binding(config: &Value, groups: Value) -> Result<Value, &'static str> {
    let known = |key: &String| key == "regions" || key == "services";
    if !config
        .as_object()
        .is_some_and(|config| config.keys().all(known))
    {
        return Err(BAD_DESTINATION);
    }
    let regions = aws_names(&config["regions"], 10)?;
    let region_text = |region: &&str| {
        region
            .bytes()
            .all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit() || byte == b'-')
    };
    if !regions.iter().all(region_text) {
        return Err(BAD_DESTINATION);
    }
    let services = aws_names(&config["services"], AWS_SERVICES.len())?;
    let mut hosts = Vec::new();
    for service in &services {
        let (_, host, only) = AWS_SERVICES
            .iter()
            .find(|(id, ..)| id == service)
            .ok_or(BAD_DESTINATION)?;
        for region in &regions {
            hosts.push(match *only {
                "global" => format!("{host}.amazonaws.com"),
                "" => format!("{host}.{region}.amazonaws.com"),
                only => format!("{host}.{only}.amazonaws.com"),
            });
        }
    }
    hosts.sort_unstable();
    hosts.dedup();
    Ok(json!({
        "type": "aws-keys", "regions": regions, "services": services, "hosts": hosts, "groups": groups,
    }))
}

fn destination_binding(metadata: &Value) -> Result<Value, &'static str> {
    let kind = bound_text(&metadata["type"])?;
    let config = &metadata["config"];
    let groups = if metadata["groups"] == "all" {
        json!("all")
    } else {
        let mut groups = metadata["groups"]
            .as_array()
            .ok_or(BAD_DESTINATION)?
            .iter()
            .map(bound_text)
            .collect::<Result<Vec<_>, _>>()?;
        groups.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        groups.dedup();
        json!(groups)
    };
    if config.get("auth_placement").is_some() && kind != "api-key" {
        return Err(BAD_DESTINATION);
    }
    let mut binding = match kind {
        "api-key" | "secret" => {
            let hosts = bound_hosts(config, kind == "secret")?;
            let mut binding = json!({ "hosts": hosts, "groups": groups });
            if let Some(placement) = config.get("auth_placement") {
                if !placement.is_object()
                    || placement["kind"] != "json_body"
                    || ["header_name", "header_format", "test"]
                        .iter()
                        .any(|field| config.get(field).is_some())
                {
                    return Err(BAD_DESTINATION);
                }
                binding["auth_placement"] = placement.clone();
                binding["request_policy"] = bound_policy(config)?.clone();
            } else {
                binding["test"] = bound_test(&config["test"])?;
                if kind == "api-key" {
                    binding["header_name"] =
                        json!(bound_text(&config["header_name"])?.to_lowercase());
                    binding["header_format"] = json!(bound_text(&config["header_format"])?);
                }
                if config.get("request_policy").is_some() {
                    binding["request_policy"] = bound_policy(config)?.clone();
                    if kind == "secret" {
                        binding["header_name"] =
                            json!(bound_text_or(&config["header_name"], "authorization")?);
                        binding["header_format"] =
                            json!(bound_text_or(&config["header_format"], "Bearer {}")?);
                    }
                } else if kind == "secret"
                    && (config.get("header_name").is_some()
                        || config.get("header_format").is_some())
                {
                    return Err(BAD_DESTINATION);
                }
            }
            Ok(binding)
        }
        "google-identity" => google_identity_binding(config, groups),
        "aws-keys" => aws_binding(config, groups),
        "model-provider" => {
            let provider = bound_text(&config["provider"])?;
            let (header, format) = match provider {
                "anthropic" => ("x-api-key", "{}"),
                "google" => ("x-goog-api-key", "{}"),
                "azure-openai" => ("api-key", "{}"),
                "openai" | "openai-compatible" | "vertex-gemini" => ("authorization", "Bearer {}"),
                _ => return Err(BAD_DESTINATION),
            };
            Ok(json!({
                "provider": provider, "endpoint": bound_endpoint(&config["endpoint"], provider == "openai-compatible")?,
                "header_name": header, "header_format": format, "groups": groups,
            }))
        }
        "mcp-oauth" => oauth_binding(config, groups),
        "mcp-bearer" => Ok(json!({
            "url": bound_endpoint(&config["url"], false)?, "header_name": "authorization",
            "header_format": "Bearer {}", "groups": groups,
        })),
        _ => Err(BAD_DESTINATION),
    }?;
    if let Some(source) = config.get("secret_source") {
        if !matches!(kind, "api-key" | "secret" | "model-provider" | "mcp-bearer") {
            return Err(BAD_DESTINATION);
        }
        binding["secret_source"] = bound_secret_source(source)?;
    }
    Ok(binding)
}

fn bound_hosts(config: &Value, allow_empty: bool) -> Result<Vec<String>, &'static str> {
    let hosts = match config.get("hosts") {
        None if allow_empty => return Ok(Vec::new()),
        Some(value) => value.as_array().ok_or(BAD_DESTINATION)?,
        None => return Err(BAD_DESTINATION),
    };
    if !allow_empty && hosts.is_empty() {
        return Err(BAD_DESTINATION);
    }
    let mut hosts = hosts
        .iter()
        .map(|value| {
            let normalized = bound_text(value)?.trim().to_lowercase();
            Ok(normalized
                .strip_suffix('.')
                .unwrap_or(&normalized)
                .to_owned())
        })
        .collect::<Result<Vec<_>, &'static str>>()?;
    hosts.sort_unstable();
    hosts.dedup();
    Ok(hosts)
}

fn bound_text_or<'a>(value: &'a Value, default: &'a str) -> Result<&'a str, &'static str> {
    if value.is_null() {
        Ok(default)
    } else {
        bound_text(value)
    }
}

fn bound_test(test: &Value) -> Result<Value, &'static str> {
    let method = bound_text_or(&test["method"], "GET")?;
    if !matches!(method, "GET" | "HEAD") {
        return Err(BAD_DESTINATION);
    }
    Ok(json!({ "method": method, "path": bound_text_or(&test["path"], "/")? }))
}

// The vault validates the policy and includes the complete object in the binding.
fn bound_policy(config: &Value) -> Result<&Value, &'static str> {
    let policy = &config["request_policy"];
    if !policy.is_object() {
        return Err(BAD_DESTINATION);
    }
    Ok(policy)
}

fn bound_secret_source(source: &Value) -> Result<Value, &'static str> {
    if !source.as_object().is_some_and(|source| source.len() == 3)
        || source["type"] != "gcp-secret-manager"
    {
        return Err(BAD_DESTINATION);
    }
    let resource = bound_text(&source["resource"])?;
    let version = match &source["version"] {
        Value::Number(number) => {
            let number = number.as_f64().ok_or(BAD_DESTINATION)?;
            if number.fract() != 0.0 || !(1.0..=9_007_199_254_740_991.0).contains(&number) {
                return Err(BAD_DESTINATION);
            }
            format!("{number:.0}")
        }
        value => bound_text(value)?.to_owned(),
    };
    if version != "latest"
        && (version.len() > 19
            || version.starts_with('0')
            || !version.bytes().all(|b| b.is_ascii_digit()))
    {
        return Err(BAD_DESTINATION);
    }
    Ok(json!({ "type": "gcp-secret-manager", "resource": resource, "version": version }))
}

fn google_identity_binding(config: &Value, groups: Value) -> Result<Value, &'static str> {
    let mode = bound_text(&config["mode"])?;
    let mut binding = json!({
        "type": "google-identity",
        "mode": mode,
        "service_account": bound_text(&config["service_account"])?,
        "header_name": "authorization",
        "header_format": "Bearer {}",
        "groups": groups,
    });
    match mode {
        "access_token" => {
            let mut scopes = config["scopes"]
                .as_array()
                .ok_or(BAD_DESTINATION)?
                .iter()
                .map(bound_text)
                .collect::<Result<Vec<_>, _>>()?;
            scopes.sort_unstable();
            binding["scopes"] = json!(scopes);
        }
        "id_token" => binding["audience"] = json!(bound_text(&config["audience"])?),
        _ => return Err(BAD_DESTINATION),
    }
    if let Some(url) = config.get("url") {
        if mode != "id_token"
            || ["hosts", "test", "request_policy"]
                .iter()
                .any(|field| config.get(field).is_some())
        {
            return Err(BAD_DESTINATION);
        }
        binding["url"] = json!(bound_endpoint(url, false)?);
    } else {
        binding["hosts"] = json!(bound_hosts(config, false)?);
        binding["request_policy"] = bound_policy(config)?.clone();
        if let Some(test) = config.get("test") {
            binding["test"] = bound_test(test)?;
        }
    }
    Ok(binding)
}

fn oauth_url(value: &Value) -> Result<&str, &'static str> {
    let raw = bound_text(value)?;
    let url = url::Url::parse(raw).map_err(|_| BAD_DESTINATION)?;
    if raw != raw.trim()
        || raw.contains('\\')
        || raw.chars().any(char::is_control)
        || url.scheme() != "https"
        || !url.username().is_empty()
        || url.password().is_some()
        || url.fragment().is_some()
    {
        return Err(BAD_DESTINATION);
    }
    Ok(raw)
}

fn oauth_binding(config: &Value, groups: Value) -> Result<Value, &'static str> {
    let mode = bound_text(&config["registration_mode"])?;
    if !matches!(mode, "dynamic" | "pre-registered") {
        return Err(BAD_DESTINATION);
    }
    let mut scopes = Vec::new();
    if let Some(values) = config.get("scopes") {
        scopes = values
            .as_array()
            .ok_or(BAD_DESTINATION)?
            .iter()
            .map(bound_text)
            .collect::<Result<Vec<_>, _>>()?;
        scopes.sort_by(|left, right| left.encode_utf16().cmp(right.encode_utf16()));
        scopes.dedup();
    }
    let extras = config
        .get("extra_parameters")
        .cloned()
        .unwrap_or_else(|| json!({}));
    if !extras.as_object().is_some_and(|extras| {
        extras.iter().all(|(key, value)| {
            matches!(key.as_str(), "prompt" | "access_type" | "login_hint") && value.is_string()
        })
    }) {
        return Err(BAD_DESTINATION);
    }
    let mut binding = json!({
        "url": oauth_url(&config["url"])?,
        "registration_mode": mode,
        "client_id": config["client_id"],
        "token_endpoint_auth_method": config["token_endpoint_auth_method"],
        "scopes": scopes,
        "extra_parameters": extras,
        "groups": groups,
    });
    if config.get("issuer").is_some() {
        for name in [
            "resource",
            "issuer",
            "authorization_endpoint",
            "token_endpoint",
            "redirect_uri",
        ] {
            binding[name] = json!(oauth_url(&config[name])?);
        }
        for name in ["revocation_endpoint", "registration_endpoint"] {
            binding[name] = if config[name].is_null() {
                Value::Null
            } else {
                json!(oauth_url(&config[name])?)
            };
        }
        binding["iss_supported"] = json!(config["iss_supported"].as_bool().ok_or(BAD_DESTINATION)?);
    }
    Ok(binding)
}

fn oauth_discovery(api: &ApiClient, install: &str, id: &str) -> Exit<Value> {
    let mut candidate = proxy(
        api,
        install,
        "POST",
        &format!("credentials/{id}/oauth-discover"),
        Some(&json!({})),
    )?;
    let metadata = json!({ "type": "mcp-oauth", "config": candidate["config"], "groups": candidate["groups"] });
    let binding = destination_binding(&metadata).map_err(fail)?;
    candidate["binding_hash"] = json!(destination_hash(&metadata["type"], &binding).map_err(fail)?);
    Ok(candidate)
}

fn oauth_connect(
    api: &ApiClient,
    org: &str,
    install: &str,
    id: &str,
    pin: Option<&str>,
) -> Exit<Value> {
    let path = format!("credentials/{id}");
    let credential = proxy(api, install, "GET", &path, None)?;
    if credential["type"] != "mcp-oauth" || !credential["config"]["issuer"].is_string() {
        return Err(fail("discover and confirm the OAuth endpoints first"));
    }
    let binding = destination_binding(&credential).map_err(fail)?;
    let digest = destination_hash(&credential["type"], &binding).map_err(fail)?;
    if pin.is_some_and(|pin| pin != digest) {
        return Err(fail("OAuth destination does not match --binding-pin"));
    }
    let caller = api.get_json("/v1/me").map_err(api_failed)?;
    if caller["credential"]["actor_kind"] != "human" {
        return Err(fail(
            "OAuth connect requires a human organization administrator",
        ));
    }
    let user = segment(bound_text(&caller["user"]["id"]).map_err(fail)?)?;
    let origin = url::Url::parse(&api.host)
        .map_err(|_| fail("invalid Runbook origin"))?
        .origin()
        .ascii_serialization();
    if binding["redirect_uri"] != format!("{origin}/v1/runner/oauth/callback/{id}") {
        return Err(fail(
            "OAuth redirect URI does not match this Runbook origin",
        ));
    }
    let identity = core_vault_identity(api, org, install)?;
    let identity = segment(&identity)?;
    let mut handoff_bytes = [0u8; 32];
    getrandom::fill(&mut handoff_bytes).map_err(|_| fail("cannot generate an OAuth handoff"))?;
    let handoff_id = B64.encode(handoff_bytes);
    let handoff = format!(
        "{origin}/settings/organization/runner?tab=credentials#oauth-connect={id}.{digest}.{user}.{identity}.{handoff_id}"
    );
    eprintln!("OAuth destination {binding}");
    eprintln!("Binding SHA-256 {digest}");
    eprintln!("After provider consent, review and confirm the account in the browser.");
    eprintln!("Open this URL in a browser signed in as the same Runbook user:\n{handoff}");
    let baseline = &credential["oauth_status"]["connect_attempt_at"];
    let mut until = std::time::Instant::now() + std::time::Duration::from_secs(600);
    let mut launched = false;
    while std::time::Instant::now() < until {
        std::thread::sleep(std::time::Duration::from_secs(2));
        if !launched {
            let reply = proxy(
                api,
                install,
                "POST",
                &format!("{path}/oauth-confirm"),
                Some(&json!({ "binding_hash": digest, "authorization_handoff": handoff_id })),
            )?;
            let Some(proof) = reply.get("authorization") else {
                continue;
            };
            let url =
                verified_authorization(proof, identity, org, install, id, &digest, &handoff_id)
                    .map_err(fail)?;
            eprintln!("Open this verified authorization URL in the same browser:\n{url}");
            launched = true;
            until = std::time::Instant::now() + std::time::Duration::from_secs(600);
        }
        let current = proxy(api, install, "GET", &path, None)?;
        let state = &current["oauth_status"];
        if &state["connect_attempt_at"] != baseline {
            match state["connect_result"].as_str() {
                Some("connected") if state["connect_test"].is_string() => return Ok(state.clone()),
                Some(
                    "denied" | "invalid_callback" | "exchange_failed" | "reconnect_required"
                    | "expired",
                ) => {
                    return Err(fail("OAuth authorization did not complete"));
                }
                _ => {}
            }
        }
    }
    Err(fail("timed out waiting for browser OAuth authorization"))
}

fn verified_authorization<'a>(
    proof: &'a Value,
    identity: &str,
    org: &str,
    install: &str,
    id: &str,
    binding: &str,
    handoff: &str,
) -> Result<&'a str, &'static str> {
    const BAD: &str = "could not verify the signed vault authorization";
    let text = |name: &str| proof[name].as_str().ok_or(BAD);
    let expires = proof["expires_at_ms"].as_u64().ok_or(BAD)?;
    let now = std::time::UNIX_EPOCH
        .elapsed()
        .map_err(|_| BAD)?
        .as_millis();
    let url = text("authorization_url")?;
    oauth_url(&proof["authorization_url"]).map_err(|_| BAD)?;
    verify_vault_signature(
        identity,
        text("identity_signature")?,
        [
            "runbook-runner/oauth-start/v1",
            org,
            install,
            id,
            binding,
            url,
            text("nonce_hash")?,
            text("session_hash")?,
            text("request_id")?,
            &expires.to_string(),
            handoff,
        ],
    )
    .map_err(|_| BAD)?;
    if u128::from(expires) <= now || u128::from(expires) > now + 720_000 {
        return Err(
            "the signed OAuth proof is outside the accepted time window. Check the vault and client clocks",
        );
    }
    Ok(url)
}

fn destination_hash(kind: &Value, binding: &Value) -> Result<String, &'static str> {
    // Match RFC 8785: UTF-16 member order and ECMAScript number formatting.
    // Request policies can contain arbitrary JSON objects in body templates.
    fn write_canonical(value: &Value, output: &mut String) -> Result<(), &'static str> {
        match value {
            Value::Object(object) => {
                let mut members = object.iter().collect::<Vec<_>>();
                members
                    .sort_by(|(left, _), (right, _)| left.encode_utf16().cmp(right.encode_utf16()));
                output.push('{');
                for (index, (key, value)) in members.into_iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    output.push_str(&json!(key).to_string());
                    output.push(':');
                    write_canonical(value, output)?;
                }
                output.push('}');
            }
            Value::Array(values) => {
                output.push('[');
                for (index, value) in values.iter().enumerate() {
                    if index > 0 {
                        output.push(',');
                    }
                    write_canonical(value, output)?;
                }
                output.push(']');
            }
            Value::Number(number) => {
                let number = number
                    .as_f64()
                    .filter(|number| number.is_finite())
                    .ok_or(BAD_DESTINATION)?;
                output.push_str(ryu_js::Buffer::new().format_finite(number));
            }
            _ => output.push_str(&value.to_string()),
        }
        Ok(())
    }
    let mut document = String::new();
    write_canonical(&json!({ "binding": binding, "type": kind }), &mut document)?;
    Ok(B64.encode(Sha256::digest(document)))
}

struct CredentialSetInput<'a> {
    pin: Option<&'a str>,
    binding_pin: Option<&'a str>,
    file: Option<&'a std::path::Path>,
}

fn set_credential(
    api: &ApiClient,
    install: &str,
    org: &str,
    credential: &str,
    field: &str,
    input: CredentialSetInput<'_>,
) -> Exit<Value> {
    let CredentialSetInput {
        pin,
        binding_pin,
        file,
    } = input;
    let interactive = io::stdin().is_terminal();
    if !interactive && binding_pin.is_none() {
        return Err(fail(
            "non-interactive credential rotation requires --binding-pin or --expected-config",
        ));
    }
    let credential = segment(credential)?;
    let field = segment(field)?;
    let path = format!("credentials/{credential}");
    let metadata = proxy(api, install, "GET", &path, None)?;
    let destination = destination_binding(&metadata).map_err(fail)?;
    let binding_hash = destination_hash(&metadata["type"], &destination).map_err(fail)?;
    if binding_pin.is_some_and(|pin| pin != binding_hash) {
        return Err(fail("credential destination does not match --binding-pin"));
    }
    let expected_version = match metadata["secret_meta"][field].get("version") {
        Some(value) => value
            .as_u64()
            .ok_or_else(|| fail("invalid credential field version"))?,
        None => 0,
    };
    let ingest: IngestKey = serde_json::from_value(proxy(api, install, "GET", "ingest-key", None)?)
        .map_err(|_| fail("invalid vault ingest key response"))?;
    if pin.is_none() {
        let anchor = core_vault_identity(api, org, install)?;
        verify_ingest_identity(&ingest, &anchor, org, install).map_err(fail)?;
    }
    let key = checked_key(&ingest, pin).map_err(fail)?;
    eprintln!("Credential destination: {destination}");
    eprintln!("Destination binding hash: {binding_hash}");
    if interactive {
        eprintln!("Confirm this destination by typing 'yes':");
        let mut confirmation = String::new();
        io::stdin()
            .read_line(&mut confirmation)
            .map_err(|_| fail("cannot read destination confirmation"))?;
        if confirmation.trim() != "yes" {
            return Err(fail("credential destination was not confirmed"));
        }
    }
    let value = if let Some(path) = file {
        let mut bytes = Zeroizing::new(Vec::new());
        std::fs::File::open(path)
            .and_then(|file| file.take((MAX_SECRET + 1) as u64).read_to_end(&mut bytes))
            .map_err(|_| fail("cannot read secret from --file"))?;
        bytes
    } else {
        read_secret(&metadata["type"])?
    };
    if metadata["type"] == "secret" && value.len() > 16 * 1024 {
        return Err(fail("a generic secret must be at most 16 KiB"));
    }
    std::str::from_utf8(&value).map_err(|_| fail("secret must be UTF-8"))?;
    let binding = SealBinding {
        org_id: org,
        credential_id: credential,
        field,
        expected_version,
        binding_hash: &binding_hash,
        ingest_key_id: &ingest.ingest_key_id,
        expires_at: chrono::Utc::now().timestamp() + 600,
    };
    let blob = seal(&key, &binding, &value).map_err(fail)?;
    drop(value);
    proxy(
        api,
        install,
        "POST",
        &format!("{path}/secrets/{field}"),
        Some(&json!({"blob":blob})),
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn aws_keys_are_written_without_growing_the_buffer() {
        // Six bytes per escaped character is the worst case.
        let (id, secret) = ("AKIAEXAMPLE", "\u{1}".repeat(500));
        let json = aws_keys_json(id, &secret).ok().unwrap();
        assert_eq!(json.capacity(), 64 + 6 * (id.len() + secret.len()));
        assert_eq!(
            serde_json::from_slice::<Value>(&json).unwrap(),
            json!({"access_key_id": id, "secret_access_key": secret})
        );
    }

    #[test]
    fn cli_accepts_sixty_seconds_of_vault_clock_skew_for_its_signed_handoff() {
        use ed25519_dalek::{Signer, SigningKey};
        let identity = SigningKey::from_bytes(&[7; 32]);
        let anchor = B64.encode(identity.verifying_key().to_bytes());
        let url = "https://auth.example/authorize?code_challenge=fixture";
        let expires = (std::time::UNIX_EPOCH.elapsed().unwrap().as_millis() as u64) + 660_000;
        let expires_text = expires.to_string();
        let mut statement = Vec::new();
        for field in [
            "runbook-runner/oauth-start/v1",
            "org",
            "install",
            "credential",
            "binding",
            url,
            "nonce-hash",
            "session-hash",
            "request",
            &expires_text,
            "handoff",
        ] {
            statement.extend((field.len() as u32).to_be_bytes());
            statement.extend(field.as_bytes());
        }
        let mut proof = json!({"authorization_url": url, "expires_at_ms": expires, "nonce_hash": "nonce-hash",
            "session_hash": "session-hash", "request_id": "request",
            "identity_signature": B64.encode(identity.sign(&statement).to_bytes())});
        let verify = |proof: &Value, handoff: &str| {
            verified_authorization(
                proof,
                &anchor,
                "org",
                "install",
                "credential",
                "binding",
                handoff,
            )
            .map(str::to_owned)
        };
        assert_eq!(verify(&proof, "handoff").unwrap(), url);
        assert!(verify(&proof, "different-handoff").is_err());
        proof["authorization_url"] = json!("https://auth.example/authorize?code_challenge=changed");
        assert!(verify(&proof, "handoff").is_err());
    }

    #[test]
    fn creation_receipt_authenticates_the_credential_id() {
        use ed25519_dalek::{Signer, SigningKey};
        let identity = SigningKey::from_bytes(&[7; 32]);
        let anchor = B64.encode(identity.verifying_key().to_bytes());
        let expected = json!({
            "name": "new", "type": "mcp-bearer", "groups": "all", "config": {"url": "https://mcp.example"}
        });
        let binding_hash =
            destination_hash(&expected["type"], &destination_binding(&expected).unwrap()).unwrap();
        let mut signed = Vec::new();
        for field in [
            "runbook-runner/credential-create/v1",
            "org",
            "install",
            "new-id",
            "new",
            &binding_hash,
            "destructive",
            "\"none\"",
        ] {
            signed.extend_from_slice(&(field.len() as u32).to_be_bytes());
            signed.extend_from_slice(field.as_bytes());
        }
        let mut reply = json!({ "id": "new-id", "creation_receipt": B64.encode(identity.sign(&signed).to_bytes()) });
        assert_eq!(
            verify_credential_receipt(&reply, &expected, &anchor, "org", "install"),
            Ok(())
        );
        reply["id"] = json!("another-id");
        assert!(verify_credential_receipt(&reply, &expected, &anchor, "org", "install").is_err());
    }

    #[test]
    fn destination_binding_matches_vault_vectors() {
        let vectors: Vec<Value> =
            serde_json::from_str(include_str!("../../../api/runner-binding-vectors.json")).unwrap();
        for fixture in vectors {
            let binding = destination_binding(&fixture).unwrap();
            assert_eq!(binding, fixture["binding"]);
            assert_eq!(
                destination_hash(&fixture["type"], &binding).unwrap(),
                fixture["hash"]
            );
        }
    }
}
