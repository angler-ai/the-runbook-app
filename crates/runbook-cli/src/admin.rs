//! C2 pilot administration (PRD §10): `org list|security`,
//! `user create|deactivate|reactivate|list`, `project create|list|update`,
//! `project member add|remove|list`, `project var …`, `project slack …`,
//! `team create|list`, `team member add|remove|list` and
//! `invitation list|create|revoke`, mapped onto the B4.2 directory routes.
//! Every list reads all pages.
//!
//! Directory routes are organization-scoped. `--org` selects one; without
//! it the CLI reads `GET /v1/orgs` and uses the only organization the
//! credential sees (the pilot has one). Project and team arguments take an
//! ID or a slug; a slug is resolved through the directory list. POSTs carry
//! an `Idempotency-Key`; the directory routes need no `If-Match` revision.
use crate::agent::Env;
use crate::api::{ApiClient, Request};
use crate::cliutil::{
    Exit, OK, api_failed, client, fail, idempotency_key, parse_id, print_json, text, usage,
};
use clap::{Args, Subcommand, ValueEnum};
use runbook_model::{InvitationId, OrganizationId, ProjectId, TeamId, UserId};
use serde_json::{Value, json};
use std::io::Read as _;

#[derive(Subcommand, Debug)]
pub enum UserCommands {
    #[command(flatten)]
    Control(crate::control::User),
    #[command(about = "Create a user in the organization")]
    Create(UserCreateArgs),
    #[command(about = "Deactivate a user")]
    Deactivate(UserDeactivateArgs),
    #[command(about = "Reactivate a deactivated user")]
    Reactivate(UserDeactivateArgs),
    #[command(name = "list", about = "List users in the organization")]
    List(UserListArgs),
}

impl UserCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Control(c) => c.0.json,
            Self::Create(a) => a.common.json,
            Self::Deactivate(a) | Self::Reactivate(a) => a.common.json,
            Self::List(a) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum OrgCommands {
    #[command(flatten)]
    Control(crate::control::Org),
    #[command(about = "List the organizations this credential can see")]
    List(JsonArgs),
    #[command(about = "Show the organization's sign-in security policy (owners only)")]
    Security(OrgArgs),
}

impl OrgCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Control(c) => c.0.json,
            Self::List(a) => a.json,
            Self::Security(a) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum InvitationCommands {
    #[command(about = "List the organization's invitations")]
    List(OrgArgs),
    #[command(about = "Invite an email address to the organization")]
    Create(InvitationCreateArgs),
    #[command(about = "Revoke a pending invitation")]
    Revoke(InvitationRevokeArgs),
}

impl InvitationCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::List(a) => a.json,
            Self::Create(a) => a.common.json,
            Self::Revoke(a) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum ProjectCommands {
    #[command(flatten)]
    Control(crate::control::Project),
    #[command(about = "Create a project")]
    Create(SlugTitleArgs),
    #[command(
        name = "list",
        about = "List the projects you can see in the organization"
    )]
    List(ProjectListArgs),
    #[command(about = "Rename, archive or restore a project, or set its default runner agent")]
    Update(ProjectUpdateArgs),
    #[command(subcommand, about = "Grant or revoke project roles")]
    Member(ProjectMemberCommands),
    #[command(subcommand, about = "Read and change project variables")]
    Var(ProjectVarCommands),
    #[command(subcommand, about = "Read the project's headless publishing policy")]
    PublishPolicy(ProjectPublishPolicyCommands),
    #[command(subcommand, about = "List or withdraw publication proposals")]
    PublishProposals(ProjectPublishProposalCommands),
    #[command(subcommand, about = "Show or change the project's Slack notifications")]
    Slack(ProjectSlackCommands),
}

impl ProjectCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Control(c) => c.0.json,
            Self::Create(a) => a.common.json,
            Self::List(a) => a.json,
            Self::Update(a) => a.json,
            Self::Member(ProjectMemberCommands::Add(a)) => a.common.json,
            Self::Member(ProjectMemberCommands::Remove(a)) => a.json,
            Self::Member(ProjectMemberCommands::List(a)) => a.json,
            Self::Var(c) => c.json(),
            Self::Slack(c) => c.json(),
            Self::PublishPolicy(ProjectPublishPolicyCommands::Get(a)) => a.json,
            Self::PublishProposals(ProjectPublishProposalCommands::List(a)) => a.json,
            Self::PublishProposals(ProjectPublishProposalCommands::Withdraw(a)) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum ProjectVarCommands {
    #[command(about = "List the project's variables with their declarations and values")]
    List(ProjectRefArgs),
    #[command(about = "Show one project variable")]
    Get(ProjectVarArgs),
    #[command(about = "Create or change one project variable")]
    Set(ProjectVarSetArgs),
    #[command(about = "Remove one project variable")]
    Unset(ProjectVarArgs),
    #[command(about = "Replace every project variable from a JSON file")]
    Replace(ProjectVarReplaceArgs),
}

impl ProjectVarCommands {
    fn json(&self) -> bool {
        match self {
            Self::List(a) => a.json,
            Self::Get(a) | Self::Unset(a) => a.json,
            Self::Set(a) => a.json,
            Self::Replace(a) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum ProjectPublishPolicyCommands {
    #[command(about = "Show how headless function publications are handled")]
    Get(ProjectPublishPolicyArgs),
}

#[derive(Args, Debug)]
pub struct ProjectPublishPolicyArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Subcommand, Debug)]
pub enum ProjectPublishProposalCommands {
    #[command(about = "List visible publication proposals")]
    List(PublishProposalListArgs),
    #[command(about = "Withdraw an open publication proposal")]
    Withdraw(PublishProposalWithdrawArgs),
}

#[derive(Args, Debug)]
pub struct PublishProposalListArgs {
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct PublishProposalWithdrawArgs {
    #[arg(help = "Publication proposal ID")]
    pub id: String,
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Subcommand, Debug)]
pub enum ProjectSlackCommands {
    #[command(about = "Show whether Slack notifications are set up")]
    Get(ProjectRefArgs),
    #[command(
        about = "Post to a Slack channel or an incoming webhook (the URL is read from stdin)"
    )]
    Set(ProjectSlackSetArgs),
    #[command(about = "Stop posting the project's notifications to Slack")]
    Remove(ProjectRefArgs),
}

impl ProjectSlackCommands {
    fn json(&self) -> bool {
        match self {
            Self::Get(a) | Self::Remove(a) => a.json,
            Self::Set(a) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum ProjectMemberCommands {
    #[command(about = "Grant a user a project role")]
    Add(ProjectMemberAddArgs),
    #[command(about = "Revoke a user's project role")]
    Remove(MemberRemoveArgs),
    #[command(name = "list", about = "List project members")]
    List(ProjectMemberListArgs),
}

#[derive(Subcommand, Debug)]
pub enum TeamCommands {
    #[command(about = "Create a team")]
    Create(SlugTitleArgs),
    #[command(name = "list", about = "List teams in the organization")]
    List(TeamListArgs),
    #[command(subcommand, about = "Add, remove or list team members")]
    Member(TeamMemberCommands),
}

impl TeamCommands {
    pub fn json(&self) -> bool {
        match self {
            Self::Create(a) => a.common.json,
            Self::List(a) => a.json,
            Self::Member(TeamMemberCommands::Add(a)) => a.common.json,
            Self::Member(TeamMemberCommands::Remove(a)) => a.json,
            Self::Member(TeamMemberCommands::List(a)) => a.json,
        }
    }
}

#[derive(Subcommand, Debug)]
pub enum TeamMemberCommands {
    #[command(about = "Add a user to a team")]
    Add(TeamMemberAddArgs),
    #[command(about = "Remove a user from a team")]
    Remove(MemberRemoveArgs),
    #[command(name = "list", about = "List a team's members")]
    List(TeamMemberListArgs),
}

#[derive(Args, Debug)]
pub struct SearchArgs {
    #[arg(help = "Text to search for")]
    pub query: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct JsonArgs {
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct OrgArgs {
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct TeamMemberListArgs {
    #[arg(help = "Team ID or slug")]
    pub team: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum OrgRoleArg {
    Member,
    Admin,
    Owner,
}

#[derive(Args, Debug)]
pub struct InvitationCreateArgs {
    #[arg(long, help = "Email address to invite")]
    pub email: String,
    #[arg(long, value_enum, default_value_t = OrgRoleArg::Member, help = "Organization role")]
    pub role: OrgRoleArg,
    #[arg(
        long = "project",
        value_name = "PROJECT=ROLE",
        help = "Grant a project role on sign-in, e.g. ops=operator (repeatable)"
    )]
    pub projects: Vec<String>,
    #[arg(long, help = "The invitee's display name")]
    pub name: Option<String>,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Args, Debug)]
pub struct InvitationRevokeArgs {
    #[arg(help = "Invitation ID (inv_…)")]
    pub invitation: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectRefArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectUpdateArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "New display name (1 to 100 characters)")]
    pub title: Option<String>,
    #[arg(
        long,
        conflicts_with = "restore",
        help = "Archive the project (org owners and admins): it is hidden and read-only"
    )]
    pub archive: bool,
    #[arg(long, help = "Restore an archived project (org owners and admins)")]
    pub restore: bool,
    #[arg(
        long = "default-agent",
        value_name = "NAME",
        conflicts_with = "clear_default_agent",
        help = "Runner agent that unnamed agent steps target in runbooks published from now on (`external` keeps them open to external agents)"
    )]
    pub default_agent: Option<String>,
    #[arg(long = "clear-default-agent", help = "Clear the default runner agent")]
    pub clear_default_agent: bool,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectVarArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(help = "Variable name")]
    pub name: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectVarSetArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(help = "Variable name")]
    pub name: String,
    #[arg(
        help = "Value. Text that parses as JSON is stored as JSON (42, true, [\"a\"]); anything else is stored as a string"
    )]
    pub value: String,
    #[arg(long, help = "Store the value as a string even if it parses as JSON")]
    pub string: bool,
    #[arg(
        long,
        value_name = "JSON",
        help = "The variable's declaration, e.g. {\"type\":\"string\"} (default: the existing one, or the value's type)"
    )]
    pub declaration: Option<String>,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectVarReplaceArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(
        long,
        help = "JSON file with `declarations` and `values` objects (as `project var list --json` prints)"
    )]
    pub file: std::path::PathBuf,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectSlackSetArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(
        long,
        conflicts_with = "webhook_url_stdin",
        help = "Slack channel ID (C… or G…); needs the server's Slack app"
    )]
    pub channel: Option<String>,
    #[arg(
        long = "webhook-url-stdin",
        help = "Read a Slack incoming-webhook URL (https://hooks.slack.com/…) from stdin"
    )]
    pub webhook_url_stdin: bool,
    #[arg(
        long = "notify-run-started",
        value_name = "BOOL",
        help = "Also post when a run starts (true or false; default: unchanged)"
    )]
    pub notify_run_started: Option<bool>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct UserListArgs {
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectListArgs {
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct TeamListArgs {
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct ProjectMemberListArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct Common {
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long = "idempotency-key", help = "Idempotency key")]
    pub idempotency_key: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct UserCreateArgs {
    #[arg(long, help = "Display name")]
    pub name: String,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Args, Debug)]
pub struct UserDeactivateArgs {
    #[arg(help = "User ID (usr_…)")]
    pub user: String,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Args, Debug)]
pub struct SlugTitleArgs {
    #[arg(long, help = "Slug (lowercase kebab-case)")]
    pub slug: String,
    #[arg(long, help = "Title")]
    pub title: String,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Clone, Copy, Debug, ValueEnum)]
pub enum RoleArg {
    Viewer,
    Operator,
    Editor,
    Admin,
}

impl RoleArg {
    fn as_str(self) -> &'static str {
        match self {
            RoleArg::Viewer => "viewer",
            RoleArg::Operator => "operator",
            RoleArg::Editor => "editor",
            RoleArg::Admin => "admin",
        }
    }
}

#[derive(Args, Debug)]
pub struct ProjectMemberAddArgs {
    #[arg(help = "Project ID or slug")]
    pub project: String,
    #[arg(help = "User ID (usr_…)")]
    pub user: String,
    #[arg(long, value_enum, default_value_t = RoleArg::Viewer, help = "Project role")]
    pub role: RoleArg,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Args, Debug)]
pub struct TeamMemberAddArgs {
    #[arg(help = "Team ID or slug")]
    pub team: String,
    #[arg(help = "User ID (usr_…)")]
    pub user: String,
    #[command(flatten)]
    pub common: Common,
}

#[derive(Args, Debug)]
pub struct MemberRemoveArgs {
    #[arg(help = "Project or team ID or slug")]
    pub group: String,
    #[arg(help = "User ID (usr_…)")]
    pub user: String,
    #[arg(long, help = "Organization ID (default: the only one visible)")]
    pub org: Option<String>,
    #[arg(long, help = "Output response as JSON")]
    pub json: bool,
}

pub fn handle_user(env: &Env, command: UserCommands) -> i32 {
    let run = || -> Exit<i32> {
        match command {
            UserCommands::Control(c) => c.0.run(env),
            UserCommands::Create(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let user = client
                    .post_json(
                        &format!("/v1/orgs/{org}/users"),
                        &key,
                        &json!({"name": a.name}),
                    )
                    .map_err(api_failed)?;
                emit(a.common.json, &user, || {
                    format!("created user {} {}", text(&user, "id"), text(&user, "name"))
                })
            }
            UserCommands::Deactivate(a) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let user = client
                    .patch_json(
                        &format!("/v1/orgs/{org}/users/{user_id}"),
                        &key,
                        &json!({"active": false}),
                    )
                    .map_err(api_failed)?;
                emit(a.common.json, &user, || format!("deactivated {user_id}"))
            }
            UserCommands::Reactivate(a) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let user = client
                    .patch_json(
                        &format!("/v1/orgs/{org}/users/{user_id}"),
                        &key,
                        &json!({"active": true}),
                    )
                    .map_err(api_failed)?;
                emit(a.common.json, &user, || format!("reactivated {user_id}"))
            }
            UserCommands::List(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                let items = list_all(&client, &format!("/v1/orgs/{org}/users"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for u in &items {
                    let active = if u["active"].as_bool() == Some(true) {
                        "active"
                    } else {
                        "inactive"
                    };
                    println!(
                        "{}  {}  {}  {}",
                        text(u, "id"),
                        text(u, "name"),
                        text(u, "role"),
                        active
                    );
                }
                Ok(OK)
            }
        }
    };
    run().unwrap_or_else(|code| code)
}

fn creation_error(mut error: crate::api::ApiError, json: bool) -> i32 {
    if let crate::api::ApiError::Problem {
        status: 403,
        code,
        message,
        ..
    } = &mut error
        && code == "auth.forbidden"
    {
        *message="Creation requires an organization-wide credential with project:admin and an owner or admin role. For agents, every server needs RUNBOOK_ENABLE_V07_FORMATS=1 and an organization owner must enable agent_everyday_actions in the browser.".into();
    }
    crate::cliutil::api_failed_json(error, json)
}

pub fn handle_project(env: &Env, command: ProjectCommands) -> i32 {
    let run = || -> Exit<i32> {
        match command {
            ProjectCommands::Control(c) => c.0.run(env),
            ProjectCommands::Create(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let project = client
                    .post_json(
                        &format!("/v1/orgs/{org}/projects"),
                        &key,
                        &json!({"slug": a.slug, "title": a.title}),
                    )
                    .map_err(|e| creation_error(e, a.common.json))?;
                emit(a.common.json, &project, || {
                    format!(
                        "created project {} {}",
                        text(&project, "id"),
                        text(&project, "slug")
                    )
                })
            }
            ProjectCommands::List(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                // Every page: an organization has few projects, and a
                // listing that stops at the first page hides some.
                let items = list_all(&client, &format!("/v1/orgs/{org}/projects"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for p in &items {
                    let archived = p.get("archived").and_then(Value::as_bool) == Some(true);
                    println!(
                        "{}  {}  {}{}",
                        text(p, "id"),
                        text(p, "slug"),
                        text(p, "title"),
                        if archived { "  (archived)" } else { "" }
                    );
                }
                Ok(OK)
            }
            ProjectCommands::Member(ProjectMemberCommands::Add(a)) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let project = resolve_project(&client, a.common.org.as_deref(), &a.project)?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let role = a.role.as_str();
                let member = client
                    .post_json(
                        &format!("/v1/projects/{project}/members"),
                        &key,
                        &json!({"user_id": user_id, "role": role}),
                    )
                    .map_err(api_failed)?;
                emit(a.common.json, &member, || {
                    format!("added {user_id} to {project} as {role}")
                })
            }
            ProjectCommands::Member(ProjectMemberCommands::Remove(a)) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let project = resolve_project(&client, a.org.as_deref(), &a.group)?;
                client
                    .delete(&format!("/v1/projects/{project}/members/{user_id}"))
                    .map_err(api_failed)?;
                emit(
                    a.json,
                    &json!({"removed": true, "project_id": project, "user_id": user_id}),
                    || format!("removed {user_id} from {project}"),
                )
            }
            ProjectCommands::Member(ProjectMemberCommands::List(a)) => {
                let client = client(env)?;
                let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
                let items = list_all(&client, &format!("/v1/projects/{project}/members"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for m in &items {
                    println!("{}  {}", text(m, "user_id"), text(m, "role"));
                }
                Ok(OK)
            }
            ProjectCommands::Update(a) => project_update(env, a),
            ProjectCommands::Var(command) => project_var(env, command),
            ProjectCommands::Slack(command) => project_slack(env, command),
            ProjectCommands::PublishProposals(ProjectPublishProposalCommands::List(a)) => {
                crate::selector::validate_project_ref(&a.project).map_err(usage)?;
                let items = list_all(
                    &client(env)?,
                    &format!("/v1/projects/{}/publish-proposals", a.project),
                )?;
                if a.json {
                    print_json(&json!({"items":items}));
                } else {
                    for item in items {
                        println!(
                            "{}  {}  {}  {}",
                            text(&item, "proposal_id"),
                            text(&item, "status"),
                            text(&item, "runbook_slug"),
                            text(&item, "review_url")
                        );
                    }
                }
                Ok(OK)
            }
            ProjectCommands::PublishProposals(ProjectPublishProposalCommands::Withdraw(a)) => {
                crate::selector::validate_project_ref(&a.project).map_err(usage)?;
                if !a.id.strip_prefix("pp_").is_some_and(|suffix| {
                    !suffix.is_empty()
                        && suffix.len() <= 61
                        && suffix.bytes().all(|b| b.is_ascii_alphanumeric())
                }) {
                    return Err(usage("invalid publication proposal ID"));
                }
                let path = format!(
                    "/v1/projects/{}/publish-proposals/{}/withdraw",
                    a.project, a.id
                );
                let view = client(env)?
                    .send(&Request {
                        method: "POST",
                        path: &path,
                        ..Default::default()
                    })
                    .map_err(api_failed)?
                    .body;
                emit(a.json, &view, || format!("Withdrew {}", a.id))
            }
            ProjectCommands::PublishPolicy(ProjectPublishPolicyCommands::Get(a)) => {
                crate::selector::validate_project_ref(&a.project).map_err(usage)?;
                let path = format!("/v1/projects/{}/publish-policy", a.project);
                let view = client(env)?.get_json(&path).map_err(api_failed)?;
                emit(a.json, &view, || {
                    format!(
                        "{} (revision {})",
                        view["agent_publish"].as_str().unwrap_or_default(),
                        view["revision"]
                    )
                })
            }
        }
    };
    run().unwrap_or_else(|code| code)
}

pub fn handle_team(env: &Env, command: TeamCommands) -> i32 {
    let run = || -> Exit<i32> {
        match command {
            TeamCommands::Create(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let team = client
                    .post_json(
                        &format!("/v1/orgs/{org}/teams"),
                        &key,
                        &json!({"slug": a.slug, "title": a.title}),
                    )
                    .map_err(|e| creation_error(e, a.common.json))?;
                emit(a.common.json, &team, || {
                    format!("created team {} {}", text(&team, "id"), text(&team, "slug"))
                })
            }
            TeamCommands::List(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                let items = list_all(&client, &format!("/v1/orgs/{org}/teams"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for t in &items {
                    println!(
                        "{}  {}  {}",
                        text(t, "id"),
                        text(t, "slug"),
                        text(t, "title")
                    );
                }
                Ok(OK)
            }
            TeamCommands::Member(TeamMemberCommands::List(a)) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                let team = resolve_team(&client, &org, &a.team)?;
                let items = list_all(&client, &format!("/v1/orgs/{org}/teams/{team}/members"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for m in &items {
                    println!("{}", text(m, "user_id"));
                }
                Ok(OK)
            }
            TeamCommands::Member(TeamMemberCommands::Add(a)) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let team = resolve_team(&client, &org, &a.team)?;
                let key = idempotency_key(&a.common.idempotency_key)?;
                let member = client
                    .post_json(
                        &format!("/v1/orgs/{org}/teams/{team}/members"),
                        &key,
                        &json!({"user_id": user_id}),
                    )
                    .map_err(api_failed)?;
                emit(a.common.json, &member, || {
                    format!("added {user_id} to {team}")
                })
            }
            TeamCommands::Member(TeamMemberCommands::Remove(a)) => {
                let user_id = parse_id::<UserId>(&a.user, "user")?;
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                let team = resolve_team(&client, &org, &a.group)?;
                client
                    .delete(&format!("/v1/orgs/{org}/teams/{team}/members/{user_id}"))
                    .map_err(api_failed)?;
                emit(
                    a.json,
                    &json!({"removed": true, "team_id": team, "user_id": user_id}),
                    || format!("removed {user_id} from {team}"),
                )
            }
        }
    };
    run().unwrap_or_else(|code| code)
}

pub fn handle_org(env: &Env, command: OrgCommands) -> i32 {
    let run = || -> Exit<i32> {
        match command {
            OrgCommands::Control(c) => c.0.run(env),
            OrgCommands::List(a) => {
                let client = client(env)?;
                let items = list_all(&client, "/v1/orgs")?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for o in &items {
                    println!("{}  {}", text(o, "id"), text(o, "title"));
                }
                Ok(OK)
            }
            OrgCommands::Security(a) => {
                let client = client(env)?;
                let org = resolve_org(&client, a.org.as_deref())?;
                let policy = client
                    .get_json(&format!("/v1/orgs/{org}/security"))
                    .map_err(api_failed)?;
                if a.json {
                    print_json(&policy);
                } else {
                    print_fields(&policy);
                }
                Ok(OK)
            }
        }
    };
    run().unwrap_or_else(|code| code)
}

/// SEARCH2: one search across the runbooks, runs, open steps, memory and
/// skills of every project the credential can read (at most 8 of each).
pub fn handle_search(env: &Env, a: SearchArgs) -> i32 {
    let run = || -> Exit<i32> {
        let client = client(env)?;
        let org = resolve_org(&client, a.org.as_deref())?;
        let found = client
            .get_json_query(
                &format!("/v1/orgs/{org}/search"),
                &[("q", a.query.as_str())],
            )
            .map_err(api_failed)?;
        if a.json {
            print_json(&found);
            return Ok(OK);
        }
        let kinds = [
            ("runbooks", "runbook", "runbook_id", "title"),
            ("runs", "run", "id", "title"),
            ("steps", "step", "step_run_id", "title"),
            ("memory", "memory", "memory_id", "title"),
            ("skills", "skill", "hash", "name"),
        ];
        for (key, kind, id, title) in kinds {
            for hit in found[key].as_array().into_iter().flatten() {
                println!(
                    "{kind}  {}  {}  {}",
                    text(hit, "project_slug"),
                    text(hit, id),
                    text(hit, title)
                );
            }
        }
        Ok(OK)
    };
    run().unwrap_or_else(|code| code)
}

pub fn handle_invitation(env: &Env, command: InvitationCommands) -> i32 {
    let run = || -> Exit<i32> {
        let client = client(env)?;
        match command {
            InvitationCommands::List(a) => {
                let org = resolve_org(&client, a.org.as_deref())?;
                let items = list_all(&client, &format!("/v1/orgs/{org}/invitations"))?;
                if a.json {
                    print_json(&json!({ "items": items }));
                    return Ok(OK);
                }
                for i in &items {
                    println!(
                        "{}  {}  {}  {}",
                        text(i, "id"),
                        text(i, "email"),
                        text(i, "role"),
                        text(i, "state")
                    );
                }
                Ok(OK)
            }
            InvitationCommands::Create(a) => {
                let org = resolve_org(&client, a.common.org.as_deref())?;
                let mut projects = vec![];
                for grant in &a.projects {
                    let (project, role) = grant.split_once('=').ok_or_else(|| {
                        usage(format!("--project takes PROJECT=ROLE, not '{grant}'"))
                    })?;
                    let role = RoleArg::from_str(role, true)
                        .map_err(|_| usage(format!("unknown project role '{role}'")))?;
                    projects.push(json!({"project": project, "role": role.as_str()}));
                }
                let role = match a.role {
                    OrgRoleArg::Member => "member",
                    OrgRoleArg::Admin => "admin",
                    OrgRoleArg::Owner => "owner",
                };
                let mut body = json!({"email": a.email, "role": role, "projects": projects});
                if let Some(name) = &a.name {
                    body["name"] = json!(name);
                }
                let key = idempotency_key(&a.common.idempotency_key)?;
                let invitation = client
                    .post_json(&format!("/v1/orgs/{org}/invitations"), &key, &body)
                    .map_err(api_failed)?;
                emit(a.common.json, &invitation, || {
                    format!(
                        "invited {} as {} ({})",
                        text(&invitation, "email"),
                        text(&invitation, "role"),
                        text(&invitation, "id")
                    )
                })
            }
            InvitationCommands::Revoke(a) => {
                let id = parse_id::<InvitationId>(&a.invitation, "invitation")?;
                let org = resolve_org(&client, a.org.as_deref())?;
                client
                    .delete(&format!("/v1/orgs/{org}/invitations/{id}"))
                    .map_err(api_failed)?;
                emit(a.json, &json!({"revoked": true, "id": id}), || {
                    format!("revoked {id}")
                })
            }
        }
    };
    run().unwrap_or_else(|code| code)
}

/// `PATCH /v1/projects/{p}`: title, archived and default agent. The route
/// takes a project ID or slug.
fn project_update(env: &Env, a: ProjectUpdateArgs) -> Exit<i32> {
    crate::selector::validate_project_ref(&a.project).map_err(usage)?;
    let mut body = serde_json::Map::new();
    if let Some(title) = &a.title {
        body.insert("title".into(), json!(title));
    }
    if a.archive {
        body.insert("archived".into(), json!(true));
    }
    if a.restore {
        body.insert("archived".into(), json!(false));
    }
    if let Some(agent) = &a.default_agent {
        body.insert("default_agent".into(), json!(agent));
    }
    if a.clear_default_agent {
        body.insert("default_agent".into(), Value::Null);
    }
    if body.is_empty() {
        return Err(usage(
            "nothing to change: pass --title, --archive, --restore, --default-agent or --clear-default-agent",
        ));
    }
    let client = client(env)?;
    let body = Value::Object(body);
    let project = client
        .send(&Request {
            method: "PATCH",
            path: &format!("/v1/projects/{}", a.project),
            body: Some(&body),
            ..Default::default()
        })
        .map_err(api_failed)?
        .body;
    emit(a.json, &project, || {
        let archived = if project["archived"] == true {
            "  (archived)"
        } else {
            ""
        };
        format!(
            "{}  {}  {}{archived}",
            text(&project, "id"),
            text(&project, "slug"),
            text(&project, "title")
        )
    })
}

fn var_name(name: &str) -> Exit<&str> {
    let ok = !name.is_empty()
        && name.len() <= 128
        && name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'_' || b == b'-');
    if ok {
        Ok(name)
    } else {
        Err(usage(format!("invalid variable name: '{name}'")))
    }
}

/// The project's variables and the `ETag` a change must send (`If-Match`).
fn read_vars(client: &ApiClient, project: &str) -> Exit<(Value, String)> {
    let reply = client
        .send(&Request {
            method: "GET",
            path: &format!("/v1/projects/{project}/vars"),
            ..Default::default()
        })
        .map_err(api_failed)?;
    let etag = reply
        .etag
        .ok_or_else(|| fail("the server did not return the variables' revision"))?;
    Ok((reply.body, etag))
}

/// A declaration for a new variable from its value's JSON type.
fn inferred_declaration(value: &Value) -> Exit<Value> {
    let kind = match value {
        Value::String(_) => "string",
        Value::Bool(_) => "boolean",
        Value::Number(n) if n.is_i64() || n.is_u64() => "integer",
        Value::Number(_) => "number",
        _ => {
            return Err(usage(
                "a list or object variable needs --declaration (e.g. {\"type\":\"list\",\"items\":{\"type\":\"string\"}})",
            ));
        }
    };
    Ok(json!({ "type": kind }))
}

fn project_var(env: &Env, command: ProjectVarCommands) -> Exit<i32> {
    let client = client(env)?;
    match command {
        ProjectVarCommands::List(a) => {
            let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
            let (vars, _) = read_vars(&client, &project)?;
            if a.json {
                print_json(&vars);
                return Ok(OK);
            }
            let declarations = vars["declarations"]
                .as_object()
                .cloned()
                .unwrap_or_default();
            for (name, declaration) in &declarations {
                println!(
                    "{name}  {}  {}",
                    text(declaration, "type"),
                    vars["values"].get(name).unwrap_or(&Value::Null)
                );
            }
            Ok(OK)
        }
        ProjectVarCommands::Get(a) => {
            let name = var_name(&a.name)?;
            let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
            let var = client
                .get_json(&format!("/v1/projects/{project}/vars/{name}"))
                .map_err(api_failed)?;
            emit(a.json, &var, || var["value"].to_string())
        }
        ProjectVarCommands::Set(a) => {
            let name = var_name(&a.name)?;
            let value = if a.string {
                json!(a.value)
            } else {
                serde_json::from_str(&a.value).unwrap_or_else(|_| json!(a.value))
            };
            let given = a
                .declaration
                .as_deref()
                .map(|d| {
                    serde_json::from_str::<Value>(d)
                        .ok()
                        .filter(Value::is_object)
                        .ok_or_else(|| usage("--declaration must be a JSON object"))
                })
                .transpose()?;
            let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
            let (vars, etag) = read_vars(&client, &project)?;
            let declaration = match given {
                Some(d) => d,
                None => match vars["declarations"].get(name) {
                    Some(existing) => existing.clone(),
                    None => inferred_declaration(&value)?,
                },
            };
            let body = json!({"declaration": declaration, "value": value});
            let var = client
                .send(&Request {
                    method: "PUT",
                    path: &format!("/v1/projects/{project}/vars/{name}"),
                    body: Some(&body),
                    if_match: Some(&etag),
                    ..Default::default()
                })
                .map_err(api_failed)?
                .body;
            emit(a.json, &var, || format!("set {name} on {project}"))
        }
        ProjectVarCommands::Unset(a) => {
            let name = var_name(&a.name)?;
            let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
            let (_, etag) = read_vars(&client, &project)?;
            client
                .send(&Request {
                    method: "DELETE",
                    path: &format!("/v1/projects/{project}/vars/{name}"),
                    if_match: Some(&etag),
                    ..Default::default()
                })
                .map_err(api_failed)?;
            emit(
                a.json,
                &json!({"removed": true, "project_id": project, "name": name}),
                || format!("removed {name} from {project}"),
            )
        }
        ProjectVarCommands::Replace(a) => {
            let bytes = std::fs::read(&a.file)
                .map_err(|e| usage(format!("cannot read {}: {e}", a.file.display())))?;
            let file: Value =
                serde_json::from_slice(&bytes).map_err(|e| usage(format!("invalid JSON: {e}")))?;
            let body = json!({
                "declarations": file.get("declarations").cloned().unwrap_or_else(|| json!({})),
                "values": file.get("values").cloned().unwrap_or_else(|| json!({})),
            });
            if !body["declarations"].is_object() || !body["values"].is_object() {
                return Err(usage("`declarations` and `values` must be JSON objects"));
            }
            let project = resolve_project(&client, a.org.as_deref(), &a.project)?;
            let (_, etag) = read_vars(&client, &project)?;
            let vars = client
                .send(&Request {
                    method: "PUT",
                    path: &format!("/v1/projects/{project}/vars"),
                    body: Some(&body),
                    if_match: Some(&etag),
                    ..Default::default()
                })
                .map_err(api_failed)?
                .body;
            emit(a.json, &vars, || {
                format!(
                    "replaced the variables of {project} ({} declared)",
                    vars["declarations"].as_object().map_or(0, |d| d.len())
                )
            })
        }
    }
}

fn project_slack(env: &Env, command: ProjectSlackCommands) -> Exit<i32> {
    let client = client(env)?;
    let path = |project: &str| -> Exit<String> {
        crate::selector::validate_project_ref(project).map_err(usage)?;
        Ok(format!("/v1/projects/{project}/slack"))
    };
    match command {
        ProjectSlackCommands::Get(a) => {
            let view = client.get_json(&path(&a.project)?).map_err(api_failed)?;
            if a.json {
                print_json(&view);
            } else {
                print_fields(&view);
            }
            Ok(OK)
        }
        ProjectSlackCommands::Set(a) => {
            let mut body = serde_json::Map::new();
            if let Some(channel) = &a.channel {
                body.insert("channel".into(), json!(channel));
            }
            if a.webhook_url_stdin {
                let mut url = String::new();
                std::io::stdin()
                    .take(4096)
                    .read_to_string(&mut url)
                    .map_err(|e| usage(format!("cannot read the webhook URL from stdin: {e}")))?;
                body.insert("url".into(), json!(url.trim()));
            }
            if let Some(notify) = a.notify_run_started {
                body.insert("notify_run_started".into(), json!(notify));
            }
            if body.is_empty() {
                return Err(usage(
                    "nothing to change: pass --channel, --webhook-url-stdin or --notify-run-started",
                ));
            }
            let body = Value::Object(body);
            let view = client
                .send(&Request {
                    method: "PUT",
                    path: &path(&a.project)?,
                    body: Some(&body),
                    ..Default::default()
                })
                .map_err(api_failed)?
                .body;
            if a.json {
                print_json(&view);
            } else {
                print_fields(&view);
            }
            Ok(OK)
        }
        ProjectSlackCommands::Remove(a) => {
            client.delete(&path(&a.project)?).map_err(api_failed)?;
            emit(
                a.json,
                &json!({"removed": true, "project": a.project}),
                || format!("removed Slack notifications from {}", a.project),
            )
        }
    }
}

/// A flat object as `key: value` lines.
fn print_fields(value: &Value) {
    match value.as_object() {
        Some(map) => {
            for (key, value) in map {
                match value {
                    Value::String(s) => println!("{key}: {s}"),
                    other => println!("{key}: {other}"),
                }
            }
        }
        None => println!("{value}"),
    }
}

fn emit(json: bool, value: &Value, human: impl FnOnce() -> String) -> Exit<i32> {
    if json {
        print_json(value);
    } else {
        println!("{}", human());
    }
    Ok(OK)
}

/// `--org`, or the single organization the credential can see.
pub fn resolve_org(client: &ApiClient, given: Option<&str>) -> Exit<String> {
    if let Some(org) = given {
        return parse_id::<OrganizationId>(org, "organization");
    }
    let page = match client.get_json("/v1/orgs") {
        Ok(page) => page,
        // A credential without a directory scope (e.g. only runner:read and
        // runner:admin) may not list organizations, but `/v1/me` names its
        // own, which is the only one it can act in.
        Err(crate::api::ApiError::Problem { status: 403, .. }) => {
            let me = client.get_json("/v1/me").map_err(api_failed)?;
            return me["org"]["id"]
                .as_str()
                .map(str::to_owned)
                .ok_or_else(|| fail("no organization is visible to this credential"));
        }
        Err(e) => return Err(api_failed(e)),
    };
    let ids: Vec<&str> = page
        .get("items")
        .and_then(Value::as_array)
        .into_iter()
        .flatten()
        .filter_map(|o| o.get("id").and_then(Value::as_str))
        .collect();
    match ids.as_slice() {
        [one] => Ok((*one).to_string()),
        [] => Err(fail("no organization is visible to this credential")),
        _ => Err(usage(
            "this credential sees several organizations; pass --org <org_id>",
        )),
    }
}

/// Every item of a cursor-paginated directory list.
pub(crate) fn list_all(client: &ApiClient, path: &str) -> Exit<Vec<Value>> {
    let mut items = vec![];
    let mut cursor: Option<String> = None;
    loop {
        let query: Vec<(&str, &str)> = cursor.iter().map(|c| ("cursor", c.as_str())).collect();
        let page = client.get_json_query(path, &query).map_err(api_failed)?;
        items.extend(
            page.get("items")
                .and_then(Value::as_array)
                .cloned()
                .unwrap_or_default(),
        );
        match page.get("next_cursor").and_then(Value::as_str) {
            Some(next) if !next.is_empty() => cursor = Some(next.to_string()),
            _ => return Ok(items),
        }
    }
}

fn find_slug(items: &[Value], slug: &str, what: &str) -> Exit<String> {
    items
        .iter()
        .find(|v| v.get("slug").and_then(Value::as_str) == Some(slug))
        .and_then(|v| v.get("id").and_then(Value::as_str))
        .map(str::to_owned)
        .ok_or_else(|| fail(format!("{what} '{slug}' not found")))
}

pub(crate) fn resolve_project(client: &ApiClient, org: Option<&str>, text: &str) -> Exit<String> {
    if let Ok(id) = text.parse::<ProjectId>() {
        return Ok(id.to_string());
    }
    crate::selector::validate_project_ref(text).map_err(usage)?;
    let org = resolve_org(client, org)?;
    let items = list_all(client, &format!("/v1/orgs/{org}/projects"))?;
    find_slug(&items, text, "project")
}

fn resolve_team(client: &ApiClient, org: &str, text: &str) -> Exit<String> {
    if let Ok(id) = text.parse::<TeamId>() {
        return Ok(id.to_string());
    }
    crate::selector::validate_project_ref(text)
        .map_err(|_| usage(format!("invalid team ID or slug: '{text}'")))?;
    let items = list_all(client, &format!("/v1/orgs/{org}/teams"))?;
    find_slug(&items, text, "team")
}
