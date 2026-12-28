use super::{file_json, proxy, segment};
use crate::api::{ApiClient, Request};
use crate::cliutil::{Exit, api_failed, parse_id, usage};
use clap::Subcommand;
use runbook_model::{ProjectId, RunnerGroupId, RunnerGroupProjectsRequest};
use serde_json::{Value, json};
use std::path::PathBuf;

#[derive(Subcommand, Debug)]
pub(super) enum CatalogCommand {
    /// List catalog entries.
    List,
    /// Show one catalog entry.
    Get { id: String },
    /// Create an entry from public JSON configuration.
    Create {
        #[arg(long)]
        file: PathBuf,
    },
    /// Patch an entry from public JSON configuration.
    Update {
        id: String,
        #[arg(long)]
        file: PathBuf,
    },
    /// Delete a catalog entry.
    Delete { id: String },
}

impl CatalogCommand {
    pub(super) fn run(self, api: &ApiClient, install: &str, resource: &str) -> Exit<Value> {
        let (method, path, body) = match self {
            Self::List => ("GET", resource.into(), None),
            Self::Get { id } => ("GET", format!("{resource}/{}", segment(&id)?), None),
            Self::Create { file } => ("POST", resource.into(), Some(file_json(&file)?)),
            Self::Update { id, file } => (
                "PATCH",
                format!("{resource}/{}", segment(&id)?),
                Some(file_json(&file)?),
            ),
            Self::Delete { id } => ("DELETE", format!("{resource}/{}", segment(&id)?), None),
        };
        if let Some(body) = &body {
            runbook_mcp::ops::check_runner_metadata(resource, body)
                .map_err(|error| usage(error.to_string()))?;
        }
        proxy(api, install, method, &path, body.as_ref())
    }
}

#[derive(Subcommand, Debug)]
pub(super) enum McpServerCommand {
    #[command(flatten)]
    Catalog(CatalogCommand),
    /// Discover tools on the configured upstream MCP server.
    Discover { id: String },
    /// Pin a previously discovered tool snapshot.
    Pin { id: String, snapshot_id: String },
    /// List the server's tools in its pinned snapshot, with their labels.
    Tools { id: String },
    /// Compare the server's live tools with the pinned snapshot.
    Drift { id: String },
    /// Replace tool labels from JSON containing a tool_labels map.
    LabelTools {
        id: String,
        #[arg(long)]
        file: PathBuf,
    },
}

impl McpServerCommand {
    pub(super) fn run(self, api: &ApiClient, install: &str) -> Exit<Value> {
        let (method, id, suffix, body) = match self {
            Self::Catalog(command) => return command.run(api, install, "mcp-servers"),
            Self::Tools { id } => {
                let path = format!("mcp-servers/{}/tools", segment(&id)?);
                return proxy(api, install, "GET", &path, None);
            }
            Self::Drift { id } => {
                let path = format!("mcp-servers/{}/drift", segment(&id)?);
                return proxy(api, install, "GET", &path, None);
            }
            Self::Discover { id } => ("POST", id, "/discover", json!({})),
            Self::Pin { id, snapshot_id } => (
                "POST",
                id,
                "/pin",
                json!({"snapshot_id": segment(&snapshot_id)?}),
            ),
            Self::LabelTools { id, file } => {
                let change = file_json(&file)?;
                let labels = &change["tool_labels"];
                runbook_mcp::ops::check_runner_tool_labels(labels)
                    .map_err(|error| usage(error.to_string()))?;
                ("PATCH", id, "", json!({"tool_labels": labels}))
            }
        };
        proxy(
            api,
            install,
            method,
            &format!("mcp-servers/{}{suffix}", segment(&id)?),
            Some(&body),
        )
    }
}

#[derive(Subcommand, Debug)]
pub(super) enum PolicyCommand {
    /// Show runner policy and budgets.
    Get,
    /// Update policy, budgets and per-project limits from JSON.
    Update {
        #[arg(long)]
        file: PathBuf,
    },
}

impl PolicyCommand {
    pub(super) fn run(self, api: &ApiClient, install: &str) -> Exit<Value> {
        match self {
            Self::Get => proxy(api, install, "GET", "policy", None),
            Self::Update { file } => proxy(api, install, "PUT", "policy", Some(&file_json(&file)?)),
        }
    }
}

#[derive(Subcommand, Debug)]
pub(super) enum GroupCommand {
    /// Create a runner group from a public JSON configuration file.
    Create {
        #[arg(long)]
        file: PathBuf,
    },
    /// Remove a group.
    Delete {
        group: String,
        #[arg(long, required = true)]
        yes: bool,
    },
    /// List runner groups.
    List,
    /// Show a runner group.
    Get { group: String },
    /// Modify group configuration, limits and budgets from JSON.
    Update {
        group: String,
        #[arg(long)]
        file: PathBuf,
    },
    /// Set which projects the group serves: every project in the
    /// organization (`--all`, the default for a new group), or the list in
    /// a JSON file with project_ids (or {"all": true}).
    Projects {
        group: String,
        #[arg(long, required_unless_present = "all", conflicts_with = "all")]
        file: Option<PathBuf>,
        /// Make the group available to every project, including new ones.
        #[arg(long)]
        all: bool,
    },
}

impl GroupCommand {
    pub(super) fn run(
        self,
        api: &ApiClient,
        org: Option<&str>,
        install: Option<&str>,
    ) -> Exit<Value> {
        if let Self::Projects { group, file, all } = self {
            let group = parse_id::<RunnerGroupId>(&group, "runner group")?;
            let projects: RunnerGroupProjectsRequest = match file {
                Some(file) => serde_json::from_value(file_json(&file)?).map_err(|_| {
                    usage("expected project_ids with an array of project IDs, or \"all\": true")
                })?,
                None => RunnerGroupProjectsRequest {
                    all,
                    project_ids: None,
                },
            };
            if projects.all == projects.project_ids.is_some() {
                return Err(usage(
                    "give either project_ids with an array of project IDs, or \"all\": true",
                ));
            }
            let org = crate::admin::resolve_org(api, org)?;
            if let Some(install) = install {
                let status = super::install(api, Some(&org), None)?;
                if status != install {
                    return Err(usage("--install does not match the organization's runner"));
                }
            }
            let body = json!(projects);
            return api
                .send(&Request {
                    method: "PUT",
                    path: &format!("/v1/orgs/{org}/runner/groups/{group}/projects"),
                    query: &[],
                    body: Some(&body),
                    idempotency_key: None,
                    if_match: None,
                })
                .map(super::proposal_result)
                .map_err(api_failed);
        }
        let install = super::install(api, org, install)?;
        match self {
            Self::List => proxy(api, &install, "GET", "groups", None),
            Self::Create { file } => {
                let body = file_json(&file)?;
                runbook_mcp::ops::check_runner_metadata("groups", &body)
                    .map_err(|e| usage(e.to_string()))?;
                proxy(api, &install, "POST", "groups", Some(&body))
            }
            Self::Delete { group, .. } => proxy(
                api,
                &install,
                "DELETE",
                &format!("groups/{}", segment(&group)?),
                None,
            ),
            Self::Get { group } => proxy(
                api,
                &install,
                "GET",
                &format!("groups/{}", segment(&group)?),
                None,
            ),
            Self::Update { group, file } => {
                let body = file_json(&file)?;
                runbook_mcp::ops::check_runner_metadata("groups", &body)
                    .map_err(|error| usage(error.to_string()))?;
                proxy(
                    api,
                    &install,
                    "PATCH",
                    &format!("groups/{}", segment(&group)?),
                    Some(&body),
                )
            }
            Self::Projects { .. } => unreachable!(),
        }
    }
}

pub(super) fn agent_profiles(
    api: &ApiClient,
    install: &str,
    project: &str,
    agent: &str,
    file: PathBuf,
) -> Exit<Value> {
    let project = parse_id::<ProjectId>(project, "project")?;
    let agent = segment(agent)?;
    let change = file_json(&file)?;
    let profiles: Vec<String> = serde_json::from_value(change["profiles"].clone())
        .map_err(|_| usage("expected profiles with an array of profile IDs"))?;
    for id in &profiles {
        segment(id)?;
    }
    proxy(
        api,
        install,
        "PATCH",
        &format!("projects/{project}/agents/{agent}"),
        Some(&json!({"profiles": profiles})),
    )
}

/// Anthropic vaults (design §6.6): each project's named vaults, and Claude
/// Console vaults an org owner links and shares with projects. Metadata only.
#[derive(Subcommand, Debug)]
pub(super) enum VaultCommand {
    /// List a provider's vaults: project vaults, linked and linkable Console vaults (metadata only).
    List {
        #[arg(long, help = "Claude API or Claude on Google Cloud provider ID")]
        provider: String,
    },
    /// Add a named vault to a project (`default` is created on first use).
    Create {
        name: String,
        #[arg(long, help = "Claude API or Claude on Google Cloud provider ID")]
        provider: String,
        #[arg(long, help = "Project that owns the vault")]
        project: String,
    },
    /// Rename a project vault or a linked vault (`default` keeps its name, and a linked vault can't take it).
    Rename { vault: String, name: String },
    /// Archive an empty project vault (revoke its credentials first).
    Archive { vault: String },
    /// Link a vault made in the Claude Console, name it (not `default`) and share it with projects (org owners). Link it again to refresh its metadata.
    Link {
        /// The Console vault's ID (vlt_…), from `runbook runner vault list`.
        vault: String,
        /// The name runbooks select it by. Not `default`, which is each project's own vault.
        name: String,
        #[arg(long, help = "Claude API or Claude on Google Cloud provider ID")]
        provider: String,
        #[arg(
            long = "project",
            required = true,
            help = "A project that may use it (repeat)"
        )]
        projects: Vec<String>,
    },
    /// Replace the projects that may use a linked vault (org owners).
    Share {
        vault: String,
        #[arg(
            long = "project",
            required = true,
            help = "A project that may use it (repeat)"
        )]
        projects: Vec<String>,
    },
    /// Unlink a linked vault. Nothing at Anthropic changes.
    Unlink { vault: String },
    /// Check a runbook's vault selection for a project: unknown names and shared keys.
    Conflicts {
        #[arg(long, help = "Project ID")]
        project: String,
        #[arg(long, help = "Comma-separated vault names (the runbook's vaults list)")]
        names: String,
    },
}

impl VaultCommand {
    pub(super) fn run(self, api: &ApiClient, install: &str) -> Exit<Value> {
        let name = |value: &str, linked: bool| -> Exit<String> {
            runbook_mcp::ops::check_vault_name(value, linked)
                .map(str::to_owned)
                .map_err(|error| usage(error.to_string()))
        };
        let projects = |values: &[String]| -> Exit<Vec<String>> {
            values
                .iter()
                .map(|project| segment(project).map(str::to_owned))
                .collect()
        };
        let vault = |id: &str| -> Exit<String> { Ok(format!("anthropic/vaults/{}", segment(id)?)) };
        let (method, path, body) = match self {
            Self::List { provider } => (
                "GET",
                format!("anthropic/vaults?provider_id={}", segment(&provider)?),
                None,
            ),
            Self::Create {
                name: vault_name,
                provider,
                project,
            } => (
                "POST",
                "anthropic/vaults".into(),
                Some(json!({
                    "provider_id": segment(&provider)?,
                    "project_id": segment(&project)?,
                    "name": name(&vault_name, false)?,
                })),
            ),
            Self::Rename {
                vault: id,
                name: new,
            } => (
                "PATCH",
                vault(&id)?,
                Some(json!({"name": name(&new, false)?})),
            ),
            Self::Archive { vault: id } | Self::Unlink { vault: id } => {
                ("DELETE", vault(&id)?, None)
            }
            Self::Link {
                vault: id,
                name: vault_name,
                provider,
                projects: shared,
            } => (
                "POST",
                "anthropic/vaults/link".into(),
                Some(json!({
                    "provider_id": segment(&provider)?,
                    "vault_id": segment(&id)?,
                    "name": name(&vault_name, true)?,
                    "projects": projects(&shared)?,
                })),
            ),
            Self::Share {
                vault: id,
                projects: shared,
            } => (
                "PATCH",
                vault(&id)?,
                Some(json!({"projects": projects(&shared)?})),
            ),
            Self::Conflicts { project, names } => {
                let names = names
                    .split(',')
                    .map(|value| name(value.trim(), false))
                    .collect::<Exit<Vec<_>>>()?;
                if names.len() > 32 {
                    return Err(usage("at most 32 vault names"));
                }
                (
                    "GET",
                    format!(
                        "anthropic/vaults/conflicts?project_id={}&names={}",
                        segment(&project)?,
                        names.join(",")
                    ),
                    None,
                )
            }
        };
        proxy(api, install, method, &path, body.as_ref())
    }
}
