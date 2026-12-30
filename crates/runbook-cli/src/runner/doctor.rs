use crate::agent::Env;
use crate::api::{ApiClient, ApiError};
use crate::cliutil::{ERROR, OK, list_all_query, print_json};
use runbook_core::runners::HEARTBEAT_STALE_MS;
use runbook_model::{OrganizationId, ProjectId, RUNNER_DECISION_CONTRACT, RunnerInstallId};
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;

const ADMIN: &str = "infrastructure admin";
const PERSON: &str = "person";
const AGENT: &str = "agent";

#[derive(Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "lowercase")]
enum Status {
    Ok,
    Warn,
    Fail,
}

#[derive(Serialize)]
struct Finding {
    status: Status,
    check: String,
    detail: String,
    fix: &'static str,
    owner: &'static str,
}

#[derive(Default)]
struct Report(Vec<Finding>);

impl Report {
    fn add(
        &mut self,
        status: Status,
        check: impl Into<String>,
        detail: impl Into<String>,
        fix: &'static str,
        owner: &'static str,
    ) {
        self.0.push(Finding {
            status,
            check: check.into(),
            detail: detail.into(),
            fix: if status == Status::Ok {
                "No action needed."
            } else {
                fix
            },
            owner,
        });
    }

    fn success(
        &mut self,
        ok: bool,
        check: impl Into<String>,
        detail: impl Into<String>,
        fix: &'static str,
        owner: &'static str,
    ) {
        self.add(
            if ok { Status::Ok } else { Status::Fail },
            check,
            detail,
            fix,
            owner,
        );
    }

    fn read(
        &mut self,
        result: Result<Value, ApiError>,
        check: &str,
        fix: &'static str,
        owner: &'static str,
    ) -> Option<Value> {
        match result {
            Ok(value) => Some(value),
            Err(error) => {
                self.add(
                    Status::Fail,
                    check,
                    error.code().unwrap_or("API request failed"),
                    fix,
                    owner,
                );
                None
            }
        }
    }

    fn output(self, as_json: bool) -> i32 {
        if as_json {
            print_json(&json!({"findings": self.0}));
        } else {
            for finding in &self.0 {
                let status = match finding.status {
                    Status::Ok => "ok",
                    Status::Warn => "warn",
                    Status::Fail => "fail",
                };
                println!(
                    "{status:4}  {} — {}\n      {}: {}",
                    finding.check, finding.detail, finding.owner, finding.fix
                );
            }
        }
        if self.0.iter().any(|finding| finding.status == Status::Fail) {
            ERROR
        } else {
            OK
        }
    }
}

pub(super) fn run(env: &Env, org: Option<&str>, install: Option<&str>, as_json: bool) -> i32 {
    let mut report = Report::default();
    let cli = env!("CARGO_PKG_VERSION");
    let meta = crate::version::server_meta(&env.host);
    let version = meta.as_ref().ok().and_then(|meta| meta["version"].as_str());
    report.success(
        version == Some(cli),
        "CLI and server versions",
        format!("CLI {cli}, server {}", version.unwrap_or("unknown")),
        "Use the CLI release that matches the server, and check that /v1/meta is reachable.",
        ADMIN,
    );
    inspect(&mut report, env, org, install);
    report.output(as_json)
}

fn inspect(report: &mut Report, env: &Env, org: Option<&str>, install: Option<&str>) {
    let Some(token) = &env.token else {
        report.add(
            Status::Fail,
            "Login scopes",
            "No credential found",
            "Sign in with runbook login --runner.",
            PERSON,
        );
        return;
    };
    let api = ApiClient::new(env.host.clone(), token.clone());
    let Some(me) = report.read(
        api.get_json("/v1/me"),
        "Login scopes",
        "Sign in with runbook login --runner and verify the host.",
        PERSON,
    ) else {
        return;
    };
    let scopes = me["credential"]["scopes"].as_array();
    let missing: Vec<_> = ["runner:read", "runner:admin"]
        .into_iter()
        .filter(|scope| !scopes.is_some_and(|scopes| scopes.iter().any(|s| s == scope)))
        .collect();
    report.success(
        missing.is_empty(),
        "Login scopes",
        if missing.is_empty() {
            "runner:read and runner:admin granted".into()
        } else {
            format!("Missing {}", missing.join(", "))
        },
        "Sign in with runbook login --runner and approve both scopes.",
        PERSON,
    );

    let Some(org) = org
        .or_else(|| me["org"]["id"].as_str())
        .and_then(|id| id.parse::<OrganizationId>().ok())
    else {
        report.add(
            Status::Fail,
            "Runner installation",
            "No valid organization ID",
            "Pass the organization ID with --org.",
            PERSON,
        );
        return;
    };
    let Some(status) = report.read(
        api.get_json(&format!("/v1/orgs/{org}/runner")),
        "Runner installation",
        "Verify the organization and sign in with runbook login --runner.",
        PERSON,
    ) else {
        return;
    };
    let online = status["status"] == "online";
    let version = status["version"].as_str().unwrap_or("unknown");
    report.success(
        online,
        "Runner installation",
        format!(
            "{} (version {version})",
            status["status"].as_str().unwrap_or("unknown")
        ),
        "Register the install and restore runner-api heartbeats.",
        ADMIN,
    );
    let Some(registered) = status["install_id"]
        .as_str()
        .and_then(|id| id.parse::<RunnerInstallId>().ok())
    else {
        if online {
            report.add(
                Status::Fail,
                "Runner installation ID",
                "No valid installation ID",
                "Check the server's runner registration.",
                ADMIN,
            );
        }
        return;
    };
    if install.is_some_and(|value| value != registered.as_str()) {
        report.add(
            Status::Fail,
            "Runner installation ID",
            "--install differs from the organization's registered installation",
            "Select the registered installation or omit --install.",
            PERSON,
        );
        return;
    }

    for warning in status["warnings"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
    {
        report.add(
            Status::Warn,
            "Sandbox isolation",
            warning,
            "Use nodes with gVisor and set runner.sandbox.isolation to gvisor, or keep sandboxes on separate nodes.",
            ADMIN,
        );
    }
    let mut kinds = BTreeSet::new();
    let now = chrono::Utc::now().timestamp_millis();
    let runners = status["runners"].as_array().map_or(&[][..], Vec::as_slice);
    if runners.is_empty() {
        report.add(
            Status::Fail,
            "Registered runners",
            "No runners found",
            "Join at least one runner and start its processes.",
            ADMIN,
        );
    }
    for runner in runners {
        let kind = runner["kind"].as_str().unwrap_or("unknown");
        kinds.insert(kind);
        let id = runner["id"].as_str().unwrap_or("unknown");
        let runner_status = runner["status"].as_str().unwrap_or("unknown");
        let runner_version = runner["version"].as_str().unwrap_or("unknown");
        let recent = runner["last_heartbeat_at"]
            .as_i64()
            .is_some_and(|at| now.saturating_sub(at) < HEARTBEAT_STALE_MS);
        report.success(
            online && recent && matches!(runner_status, "ready" | "online" | "busy"),
            format!("Runner {id}"),
            format!(
                "{kind}, {runner_status}, version {runner_version}{}",
                if recent {
                    ""
                } else {
                    ", heartbeat missing or stale"
                }
            ),
            "Check the runner process and restore its heartbeat.",
            ADMIN,
        );
        if version != "unknown" && runner_version != version {
            report.add(
                Status::Fail,
                format!("Runner {id} version"),
                format!("{runner_version} differs from install version {version}"),
                "Deploy the same runner release to every process.",
                ADMIN,
            );
        }
        if online
            && recent
            && matches!(kind, "native" | "anthropic")
            && matches!(runner_status, "ready" | "online" | "busy")
        {
            let supported =
                runner["decision_contract"].as_u64() == Some(u64::from(RUNNER_DECISION_CONTRACT));
            report.add(
                if supported { Status::Ok } else { Status::Warn },
                format!("Runner {id} decisions"),
                if supported {
                    "Decision contract advertised"
                } else {
                    "Runner does not advertise a supported decision contract"
                },
                "Check the decision health of the runner and its dependencies.",
                ADMIN,
            );
        }
    }
    if !online {
        return;
    }

    let proxy = |resource: &str| {
        api.get_json(&format!(
            "/v1/runners/{registered}/proxy/runner/v1/{resource}"
        ))
    };
    let providers = catalog(report, proxy("providers"), "providers");
    let profiles = catalog(report, proxy("profiles"), "profiles");
    if let (Some(providers), Some(profiles)) = (providers, profiles) {
        for kind in kinds {
            let ids: BTreeSet<_> = providers
                .iter()
                .filter(|provider| {
                    let anthropic = matches!(
                        provider["type"].as_str(),
                        Some("anthropic-api" | "anthropic-google-cloud")
                    );
                    matches!(kind, "native" | "anthropic") && anthropic == (kind == "anthropic")
                })
                .filter_map(|p| p["id"].as_str())
                .collect();
            let count = profiles
                .iter()
                .filter(|profile| {
                    profile["provider_id"]
                        .as_str()
                        .is_some_and(|id| ids.contains(id))
                })
                .count();
            report.success(!ids.is_empty() && count > 0, format!("{kind} providers and profiles"),
                format!("{} visible providers, {count} visible profiles", ids.len()),
                "Configure a provider and profile for the runner kind and share them with its projects.", PERSON);
        }
    }

    if let Some(proposals) = catalog(report, proxy("proposals"), "proposals") {
        let count = proposals
            .iter()
            .filter(|proposal| proposal["status"] == "open")
            .count();
        let limited = proposals.len() >= 1000;
        let status = if count == 0 && !limited {
            Status::Ok
        } else {
            Status::Warn
        };
        let count = if limited {
            format!("at least {count}")
        } else {
            count.to_string()
        };
        report.add(
            status,
            "Pending proposals",
            format!("{count} visible pending proposals"),
            "Review pending proposals in the web app.",
            PERSON,
        );
    }
    check_anthropic_agents(report, &api, org, &status, proxy);
}

fn catalog(
    report: &mut Report,
    response: Result<Value, ApiError>,
    resource: &str,
) -> Option<Vec<Value>> {
    let mut page = report.read(
        response,
        resource,
        "Check runner API connectivity and the credential's access.",
        PERSON,
    )?;
    let Value::Array(items) = page["items"].take() else {
        report.add(
            Status::Fail,
            resource,
            "Invalid list response",
            "Check that the runner API is compatible with the server.",
            ADMIN,
        );
        return None;
    };
    Some(items)
}

fn check_anthropic_agents(
    report: &mut Report,
    api: &ApiClient,
    org: OrganizationId,
    status: &Value,
    proxy: impl Fn(&str) -> Result<Value, ApiError>,
) {
    let groups: Vec<_> = status["groups"]
        .as_array()
        .into_iter()
        .flatten()
        .filter(|group| group["kind"] == "anthropic")
        .collect();
    if groups.is_empty() {
        return;
    }

    let mut projects: BTreeSet<ProjectId> = groups
        .iter()
        .flat_map(|group| {
            group["projects"]
                .as_array()
                .into_iter()
                .flatten()
                .filter_map(|id| id.as_str()?.parse().ok())
        })
        .collect();
    let mut complete = true;
    if groups.iter().any(|group| group["all_projects"] == true) {
        match list_all_query(api, &format!("/v1/orgs/{org}/projects"), &[]) {
            Ok(items) => projects.extend(
                items
                    .iter()
                    .filter_map(|project| project["id"].as_str()?.parse::<ProjectId>().ok()),
            ),
            Err(_) => {
                complete = false;
                report.add(Status::Warn, "Anthropic projects", "Could not list visible organization projects",
                    "Use a credential with project directory access to check agents in all visible projects.", PERSON);
            }
        }
    }
    let project_count = projects.len();
    let mut missing = 0;
    for project in projects {
        let Some(agents) = catalog(
            report,
            proxy(&format!("projects/{project}/agents")),
            &format!("Agents in {project}"),
        ) else {
            complete = false;
            continue;
        };
        if agents.len() >= 1000 {
            complete = false;
            report.add(
                Status::Warn,
                format!("Agents in {project}"),
                "Runner API list may be truncated",
                "Inspect the remaining Anthropic agent configurations in the web app.",
                PERSON,
            );
        }
        for agent in agents {
            if groups.iter().any(|group| group["id"] == agent["group_id"])
                && agent["status"] != "deleted"
                && !agent["config"]["limits"]["max_cost_usd"]
                    .as_f64()
                    .is_some_and(|cost| cost >= 0.0)
            {
                missing += 1;
                let id = agent["id"].as_str().unwrap_or("unknown");
                report.add(Status::Fail, format!("Anthropic agent {id}"), "Missing limits.max_cost_usd",
                    "Propose an agent update that sets limits.max_cost_usd for a person to approve.", AGENT);
            }
        }
    }
    if missing == 0 && complete {
        report.add(
            Status::Ok,
            "Anthropic agent cost limits",
            format!("No missing limits in {project_count} visible projects"),
            "",
            AGENT,
        );
    }
}
