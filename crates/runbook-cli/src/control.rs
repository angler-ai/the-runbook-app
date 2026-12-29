//! Attach the shared controls to the existing clap command families. Only
//! fields declared for the selected operation can enter an API request.
use crate::{
    admin,
    agent::Env,
    api::{ApiError, Request},
    cliutil::*,
};
use clap::{Arg, ArgAction, ArgMatches, Command, FromArgMatches, Subcommand};
use runbook_mcp::control::{ROUTES, Route};
use serde_json::{Value, json};
use std::{collections::BTreeSet, path::Path};

#[derive(Debug)]
pub struct Control {
    route: &'static Route,
    args: Value,
    pub json: bool,
}

// Each wrapper flattens just its own children into an existing enum.
macro_rules! group {
    ($name:ident,$prefix:literal) => {
        #[derive(Debug)]
        pub struct $name(pub Control);
        impl FromArgMatches for $name {
            fn from_arg_matches(m: &ArgMatches) -> Result<Self, clap::Error> {
                parse($prefix, m).map(Self)
            }
            fn update_from_arg_matches(&mut self, m: &ArgMatches) -> Result<(), clap::Error> {
                *self = Self::from_arg_matches(m)?;
                Ok(())
            }
        }
        impl Subcommand for $name {
            fn augment_subcommands(cmd: Command) -> Command {
                children(cmd, $prefix)
            }
            fn augment_subcommands_for_update(cmd: Command) -> Command {
                Self::augment_subcommands(cmd)
            }
            fn has_subcommand(name: &str) -> bool {
                ROUTES
                    .iter()
                    .filter_map(|r| r.command.strip_prefix($prefix))
                    .any(|s| s.split_whitespace().next() == Some(name))
            }
        }
    };
}
group!(Spec, "spec ");
group!(Run, "run ");
group!(Step, "step ");
group!(Org, "org ");
group!(User, "user ");
group!(Project, "project ");
group!(Sync, "sync ");
group!(Function, "function ");
group!(Memory, "memory ");
group!(Schedule, "schedule ");
group!(Metrics, "metrics ");
group!(Book, "runbook ");

fn children(mut cmd: Command, prefix: &str) -> Command {
    let mut seen = BTreeSet::new();
    for route in ROUTES {
        let Some(rest) = route.command.strip_prefix(prefix) else {
            continue;
        };
        let name = rest.split_whitespace().next().unwrap();
        if !seen.insert(name) {
            continue;
        }
        let mut child = Command::new(name);
        if name == "rerun-form"
            || matches!(route.tool, "get_runbook_metrics" | "list_function_runs")
        {
            child = child.disable_version_flag(true);
        }
        if name != rest {
            child = children(child.subcommand_required(true), &format!("{prefix}{name} "));
        } else {
            child = child.about(route.help).arg(
                Arg::new("json")
                    .long("json")
                    .action(ArgAction::SetTrue)
                    .help("Output JSON"),
            );
            if route.command == "org agent-actions" {
                child=child.arg(Arg::new("edit").long("edit").action(ArgAction::SetTrue).help("Show the organization settings link for an owner to change this with fresh MFA"));
            }
            if confirm(route) {
                child = child.arg(
                    Arg::new("yes")
                        .long("yes")
                        .action(ArgAction::SetTrue)
                        .required(true)
                        .help("Confirm this change"),
                );
            }
            for (key, required) in route.fields() {
                let mut arg = Arg::new(key).required(required && key != "org");
                let positional = (route.segments().any(|s| s == key)
                    && !matches!(key, "org" | "project"))
                    || key == "user";
                if !positional {
                    let long = match key {
                        "source_sequence" => "source-sequence",
                        "idempotency_key" => "idempotency-key",
                        "step_run_id" => "step-run-id",
                        "execution_id" => "execution-id",
                        "follow_ups" => "follow-ups",
                        "start_kind" => "start-kind",
                        "runner_group" => "runner-group",
                        "proposal_cursor" => "proposal-cursor",
                        "detached_cursor" => "detached-cursor",
                        _ => key,
                    };
                    arg = arg.long(long);
                }
                arg = match key {
                    "csv" => arg.action(ArgAction::SetTrue),
                    "project" if required => arg.env("RUNBOOK_PROJECT"),
                    "inputs" | "fields" | "outputs" => arg.help("JSON object"),
                    "mentions" => arg.help("JSON array of user IDs"),
                    "idempotency_key" => {
                        arg.help("Reuse the same key when retrying the same change")
                    }
                    "file" if route.command == "spec check" => {
                        arg.help("Local runbook source file")
                    }
                    "file" => arg.help("Local JSON request file"),
                    _ => arg,
                };
                if route.tool == "get_runbook_metrics" {
                    arg = match key {
                        "runbook" => arg.help("Runbook slug or ID."),
                        "bucket" if route.command == "metrics summary" => {
                            arg.value_parser(["day", "month", "run"])
                        }
                        "bucket" => arg.value_parser(["day", "month"]),
                        "status" => arg
                            .action(ArgAction::Append)
                            .value_parser(["succeeded", "failed", "cancelled"])
                            .help("Match any selected status."),
                        "version" => arg
                            .action(ArgAction::Append)
                            .value_parser(clap::value_parser!(u32).range(1..))
                            .help("Match any selected version number."),
                        "from" | "to" => arg.help("Inclusive date (YYYY-MM-DD)."),
                        "tz" => arg.help("Time zone for date boundaries (default UTC)."),
                        "key" => arg.help("Metric key from the summary."),
                        "date" => {
                            arg.help("Point date from the summary (first day for monthly buckets).")
                        }
                        "before" => arg.help("Pass next from the previous values page."),
                        _ => arg,
                    };
                }
                child = child.arg(arg);
            }
        }
        cmd = cmd.subcommand(child);
    }
    cmd
}
fn confirm(r: &Route) -> bool {
    matches!(
        r.command,
        "org assistant delete" | "project clear-vars" | "runbook detach" | "sync cancel-proposal"
    )
}
fn parse(prefix: &str, mut m: &ArgMatches) -> Result<Control, clap::Error> {
    let invalid =
        |message: String| clap::Error::raw(clap::error::ErrorKind::ValueValidation, message);
    let mut path = prefix.trim_end().to_owned();
    while let Some((name, child)) = m.subcommand() {
        path.push(' ');
        path.push_str(name);
        m = child;
    }
    let route = ROUTES
        .iter()
        .find(|r| r.command == path)
        .ok_or_else(|| invalid(format!("missing command in {path}")))?;
    let mut args = json!({});
    if route.command == "org agent-actions" && m.get_flag("edit") {
        args["edit"] = json!(true);
    }
    for (key, _) in route.fields() {
        if route.tool == "get_runbook_metrics" && matches!(key, "version" | "status") {
            if key == "version" {
                if let Some(versions) = m.get_many::<u32>(key) {
                    args[key] = json!(versions.collect::<Vec<_>>());
                }
            } else if let Some(statuses) = m.get_many::<String>(key) {
                args[key] = json!(statuses.collect::<Vec<_>>());
            }
            continue;
        }
        if key == "csv" {
            args[key] = json!(m.get_flag(key));
            continue;
        }
        if let Some(text) = m.get_one::<String>(key) {
            let bad = || invalid(format!("invalid value for {key}"));
            args[key] = match key {
                "revision" | "source_sequence" | "limit" => {
                    json!(text.parse::<u64>().map_err(|_| bad())?)
                }
                "archived" | "follow_ups" => json!(text.parse::<bool>().map_err(|_| bad())?),
                "inputs" | "fields" | "outputs" => json!(
                    serde_json::from_str::<serde_json::Map<String, Value>>(text)
                        .map_err(|_| bad())?
                ),
                "mentions" => json!(serde_json::from_str::<Vec<String>>(text).map_err(|_| bad())?),
                _ => json!(text),
            }
        }
    }
    Ok(Control {
        route,
        args,
        json: m.get_flag("json"),
    })
}
impl Control {
    pub fn run(mut self, env: &Env) -> Exit<i32> {
        let route = self.route;
        if route.method.is_empty() || route.slack_browser_only() || self.args["edit"] == true {
            let path = if route.slack_browser_only() {
                "/settings/organization?tab=slack-apps".to_string()
            } else if self.args["edit"] == true {
                "/settings/organization?tab=security".to_string()
            } else {
                route.expand(&self.args).map_err(usage)?
            };
            let page = format!("{}{path}", env.host.trim_end_matches('/'));
            let message = if self.args["edit"] == true {
                format!(
                    "An organization owner can change agent_everyday_actions with fresh MFA at {page}."
                )
            } else {
                format!("{} {page}", route.help)
            };
            if self.json {
                print_json(
                    &json!({"error":{"code":"auth.browser_session_required","message":message},"page":page}),
                );
            }
            return Err(fail(message));
        }
        let api = client(env)?;
        if route.segments().any(|k| k == "org") {
            self.args["org"] = json!(admin::resolve_org(&api, self.args["org"].as_str())?);
        }
        if route.command == "project clear-vars" {
            self.args["project"] = json!(admin::resolve_project(
                &api,
                None,
                self.args["project"].as_str().unwrap()
            )?);
        }
        if let Some(file) = self.args["file"].as_str() {
            let file = Path::new(file);
            if let Some(store) = &env.store {
                store.refuse_inside(file).map_err(usage)?;
            }
            self.args["file"] = if route.command == "spec check" {
                json!(std::fs::read_to_string(file).map_err(usage)?)
            } else {
                let input = std::fs::File::open(file).map_err(|e| usage(e.to_string()))?;
                json!(
                    serde_json::from_reader::<_, serde_json::Map<String, Value>>(input)
                        .map_err(|_| usage("expected a JSON object in --file"))?
                )
            };
        }
        let key = if route.writes() {
            Some(idempotency_key(
                &self.args["idempotency_key"].as_str().map(str::to_owned),
            )?)
        } else {
            None
        };
        let call = route.request(&self.args, key).map_err(usage)?;
        let mut reply = api
            .send(&Request {
                method: call.method,
                path: &call.path,
                query: &call.query,
                body: call.body.as_ref(),
                idempotency_key: call.idempotency_key.as_deref(),
                if_match: call.if_match.as_deref(),
            })
            .map_err(|mut e| {
                if let ApiError::Problem {
                    status,
                    code,
                    message,
                    ..
                } = &mut e
                    && let Some(hint) = route.failure(*status, code, &self.args, &env.host)
                {
                    *message = hint;
                }
                api_failed_json(e, self.json)
            })?;
        if matches!(
            route.command,
            "sync proposal" | "org assistant settings" | "org assistant update"
        ) && let Some(tag) = reply.etag
        {
            reply.body["etag"] = json!(tag);
        }
        if self.json {
            print_json(&reply.body)
        } else {
            if matches!(route.tool, "list_function_runs" | "get_function_run") {
                label_missing_measurements(&mut reply.body);
            }
            println!("{:#}", reply.body);
        }
        Ok(OK)
    }
}

// Only change the display of measurement fields. User inputs and outputs
// may have identically named keys and must be shown exactly as returned.
fn label_missing_measurements(body: &mut Value) {
    let label = |row: &mut Value, fields: &[&str]| {
        for key in fields {
            if let Some(v) = row.get_mut(*key)
                && v.is_null()
            {
                *v = json!("Not recorded");
            }
        }
    };
    if let Some(run) = body.get_mut("run") {
        label(run, &["exit_code", "duration_ms"]);
    }
    if let Some(items) = body.get_mut("items").and_then(Value::as_array_mut) {
        for row in items {
            label(row, &["exit_code", "duration_ms"]);
        }
    }
    if let Some(metrics) = body.get_mut("metrics").and_then(Value::as_array_mut) {
        for row in metrics {
            label(row, &["median_ms", "slowest_ms"]);
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use runbook_mcp::backend::HttpCall;
    fn request(args: &str) -> HttpCall {
        let mut parts = args.split_whitespace();
        let group = parts.next().unwrap();
        let prefix = format!("{group} ");
        let m = children(Command::new("runbook"), &prefix)
            .try_get_matches_from(std::iter::once(group).chain(parts))
            .unwrap();
        let c = parse(&prefix, &m).unwrap();
        c.route
            .request(
                &c.args,
                c.args["idempotency_key"].as_str().map(str::to_owned),
            )
            .unwrap()
    }
    #[test]
    fn control_wire_contract() {
        let setting = request("org agent-actions --org org_1 --json");
        assert_eq!(setting.path, "/v1/orgs/org_1/agent-actions");
        assert_eq!(setting.method, "GET");
        let call = request("run comment edit exe_1 cmt_1 --body fix --revision 4");
        assert_eq!(call.path, "/v1/executions/exe_1/comments/cmt_1");
        assert_eq!(call.method, "PATCH");
        assert_eq!(call.body, Some(json!({"body":"fix"})));
        assert_eq!(call.if_match.as_deref(), Some("\"4\""));
        let call = request("run test rb_1 --revision 8 --inputs {}");
        assert_eq!(call.if_match.as_deref(), Some("\"draft-rb_1-8\""));
        assert_eq!(call.body, Some(json!({"inputs":{}})));
        let call = request("run continue exe_1 --source-sequence 9 --idempotency-key retry");
        assert_eq!(call.idempotency_key.as_deref(), Some("retry"));
        assert_eq!(call.body, Some(json!({"source_sequence":9})));
        let call = request("schedule resume --project alpha --runbook rb_1 --trigger daily");
        assert_eq!(
            call.body,
            Some(json!({"runbook_id":"rb_1","trigger_id":"daily","paused":false}))
        );
        let call = request("function receipts list --project alpha --cursor next");
        assert_eq!(call.query, [("cursor".to_owned(), "next".to_owned())]);
    }
    #[test]
    fn control_old_server_and_stale_edits_are_distinct() {
        let route = ROUTES.iter().find(|r| r.command == "run test").unwrap();
        assert!(
            route
                .failure(501, "request.not_implemented", &json!({}), "")
                .unwrap()
                .contains("support")
        );
        assert!(
            route
                .failure(412, "draft.revision_changed", &json!({}), "")
                .is_none()
        );
        assert!(route.expand(&json!({"runbook":"../orgs"})).is_err());
    }
}
