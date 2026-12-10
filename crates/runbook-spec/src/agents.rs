//! R0-3: resolve agent steps against the project's agent directory at
//! publish (runner design §6.3) and check them against the agent's
//! ceiling and the destructive-reach rules (§6.5). Pure: the directory
//! arrives in the [`crate::CompileContext`], so publish needs no call to
//! the runner and works while it is offline.
use crate::{
    Diagnostic,
    ir::*,
    policy::destructive_reach::{dominated_tasks, reach},
};
use runbook_model::{AgentDirectoryEntry, AgentStatus, EXTERNAL_AGENT, RunnerKind, RunnerLabel};
use std::collections::BTreeMap;

fn diagnostic(code: &str, path: String, message: Option<String>) -> Diagnostic {
    Diagnostic {
        code: code.into(),
        message,
        path,
        line: 0,
        column: 0,
    }
}

/// Resolve every agent step's target (the step's `agent.name`, else
/// `spec.defaults.agent`, else the project's default agent), map step
/// `connections` to credential IDs, and check limits and reach. Returns
/// every problem found.
pub(crate) fn resolve(
    ir: &mut NormalizedRunbook,
    directory: &BTreeMap<String, AgentDirectoryEntry>,
    default_agent: Option<&str>,
) -> Result<(), Vec<Diagnostic>> {
    let dominated = dominated_tasks(ir);
    let mut errors = vec![];
    let mut anthropic: Vec<&AgentDirectoryEntry> = vec![];
    let mut visit = |node: &mut Node| {
        if let NodeKind::Approval(approval) = &mut node.kind {
            let path = format!("{}/approval", node.source_path);
            if let Ok(Some(entry)) = resolve_target(
                &path,
                &mut approval.agent_target,
                directory,
                false,
                &mut errors,
            ) && let Some(limits) = &approval.agent_limits
            {
                check_limits(
                    limits,
                    limits.model.as_deref(),
                    entry,
                    &|key, message| {
                        diagnostic(
                            "spec.agent_outside_ceiling",
                            format!("{path}/{key}"),
                            Some(message),
                        )
                    },
                    &mut errors,
                );
            }
            return;
        }
        let NodeKind::Task(task) = &mut node.kind else {
            return;
        };
        if task.function.is_some() {
            return;
        }
        check_task(
            &node.source_path,
            task,
            directory,
            default_agent,
            dominated.get(node.source_path.as_str()).copied(),
            &mut errors,
        );
        if let Some(AgentTarget::Runner { name, .. }) = &task.agent_target
            && let Some(entry) = directory.get(name)
            && entry.ceiling.runner_kind == Some(RunnerKind::Anthropic)
            && !anthropic.iter().any(|e| e.agent_id == entry.agent_id)
        {
            anthropic.push(entry);
        }
    };
    for_each_node(&mut ir.steps, &mut visit);
    for_each_node(&mut ir.finally, &mut visit);
    for entry in anthropic {
        check_vaults(&ir.vaults, entry, &mut errors);
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

/// Anthropic runner §6.6: the vaults a runbook selects (`default` when it
/// names none) must exist in the vault directory its Anthropic agents
/// carry, and no two of them may hold a credential with the same key (MCP
/// server URL or secret name). `default` is created on first use, so it
/// never needs to exist yet. An agent without a directory (an older
/// runner) leaves both checks to the runner when it claims. Each problem is
/// reported once, however many agents carry the same directory.
fn check_vaults(selected: &[String], entry: &AgentDirectoryEntry, errors: &mut Vec<Diagnostic>) {
    let Some(directory) = &entry.ceiling.anthropic_vaults else {
        return;
    };
    let default = [runbook_model::DEFAULT_VAULT.to_owned()];
    let names = if selected.is_empty() {
        &default[..]
    } else {
        selected
    };
    let mut push = |error: Diagnostic| {
        if !errors
            .iter()
            .any(|e| e.code == error.code && e.path == error.path)
        {
            errors.push(error);
        }
    };
    // Which selected vault first held each key.
    let mut holders: BTreeMap<&str, &str> = BTreeMap::new();
    for (i, name) in names.iter().enumerate() {
        // An omitted list has no source location of its own.
        let path = if selected.is_empty() {
            "/spec".to_owned()
        } else {
            format!("/spec/vaults/{i}")
        };
        let Some(vault) = directory.iter().find(|v| &v.name == name) else {
            if name != runbook_model::DEFAULT_VAULT {
                let known: Vec<&str> = directory.iter().map(|v| v.name.as_str()).collect();
                push(diagnostic(
                    "spec.vault_unknown",
                    path,
                    Some(format!(
                        "No Anthropic vault named '{name}' in this project (vaults: {}).",
                        if known.is_empty() {
                            "none yet".to_owned()
                        } else {
                            known.join(", ")
                        }
                    )),
                ));
            }
            continue;
        };
        for key in &vault.keys {
            match holders.get(key.as_str()) {
                Some(first) if *first != vault.name.as_str() => {
                    push(diagnostic(
                        "spec.vault_key_clash",
                        path.clone(),
                        Some(format!(
                            "Vaults '{first}' and '{name}' both hold a credential for '{key}'; a runbook can select only one of them."
                        )),
                    ));
                    break;
                }
                Some(_) => {}
                None => {
                    holders.insert(key, &vault.name);
                }
            }
        }
    }
}

pub(crate) fn for_each_node(nodes: &mut [Node], f: &mut impl FnMut(&mut Node)) {
    for node in nodes {
        f(node);
        match &mut node.kind {
            NodeKind::Group(g) => {
                for_each_node(&mut g.children, f);
                for_each_node(&mut g.catch, f);
                for_each_node(&mut g.finally, f);
            }
            NodeKind::Parallel { children, .. } => for_each_node(children, f),
            NodeKind::Foreach(g) => for_each_node(&mut g.children, f),
            NodeKind::Loop(g) => for_each_node(&mut g.children, f),
            NodeKind::Switch(s) => {
                for c in &mut s.cases {
                    for_each_node(&mut c.children, f);
                }
                for_each_node(&mut s.default, f);
            }
            _ => (),
        }
    }
}

fn resolve_target<'a>(
    path: &str,
    target: &mut Option<AgentTarget>,
    directory: &'a BTreeMap<String, AgentDirectoryEntry>,
    external: bool,
    errors: &mut Vec<Diagnostic>,
) -> Result<Option<&'a AgentDirectoryEntry>, ()> {
    Ok(match target.take() {
        Some(AgentTarget::Named { name }) if external && name == EXTERNAL_AGENT => {
            *target = Some(AgentTarget::External);
            None
        }
        Some(AgentTarget::Named { name }) => {
            match directory
                .get(&name)
                .filter(|e| e.status != AgentStatus::Archived && e.name != EXTERNAL_AGENT)
            {
                Some(entry) => {
                    *target = Some(AgentTarget::Runner {
                        agent_id: entry.agent_id.clone(),
                        name,
                        group_id: entry.group_id.to_string(),
                    });
                    Some(entry)
                }
                None => {
                    errors.push(diagnostic(
                        "spec.agent_unknown",
                        format!("{path}/agent/name"),
                        Some(format!(
                            "No runner agent named '{name}' in this project's agent directory."
                        )),
                    ));
                    return Err(());
                }
            }
        }
        other => {
            *target = other;
            None
        }
    })
}
fn check_limits(
    limits: &AgentLimits,
    model: Option<&str>,
    entry: &AgentDirectoryEntry,
    outside: &impl Fn(&str, String) -> Diagnostic,
    errors: &mut Vec<Diagnostic>,
) {
    let ceiling = &entry.ceiling;
    if let Some(model) = model
        && !ceiling.profiles.iter().any(|allowed| allowed == model)
    {
        errors.push(outside("agent/model", model_outside_ceiling(entry, model)));
    }
    if let Some(cost) = limits.max_cost_usd
        && cost > ceiling.max_cost_usd
    {
        errors.push(outside(
            "agent/max_cost_usd",
            format!(
                "max_cost_usd {cost} is above agent '{}''s ceiling of {}.",
                entry.name, ceiling.max_cost_usd
            ),
        ));
    }
    if let Some(tokens) = limits.max_tokens
        && tokens > ceiling.max_tokens
    {
        errors.push(outside(
            "agent/max_tokens",
            format!(
                "max_tokens {tokens} is above agent '{}''s ceiling of {}.",
                entry.name, ceiling.max_tokens
            ),
        ));
    }
}

fn check_task(
    path: &str,
    task: &mut Task,
    directory: &BTreeMap<String, AgentDirectoryEntry>,
    default_agent: Option<&str>,
    dominated: Option<bool>,
    errors: &mut Vec<Diagnostic>,
) {
    if task.actor == Actor::Agent
        && task.agent_target.is_none()
        && let Some(name) = default_agent
    {
        task.agent_target = Some(AgentTarget::Named { name: name.into() });
    }
    let Ok(entry) = resolve_target(path, &mut task.agent_target, directory, true, errors) else {
        return;
    };
    let outside = |key: &str, message: String| {
        diagnostic(
            "spec.agent_outside_ceiling",
            format!("{path}/{key}"),
            Some(message),
        )
    };
    let limits = task.agent_limits.clone().unwrap_or_default();
    let Some(entry) = entry else {
        // Runner keys need a runner agent to bound them.
        let key = if limits.model.is_some() {
            Some("agent/model")
        } else if limits.max_cost_usd.is_some() {
            Some("agent/max_cost_usd")
        } else if limits.max_tokens.is_some() {
            Some("agent/max_tokens")
        } else if limits.network.is_some() {
            Some("agent/network")
        } else if task.connections.is_some() {
            Some("connections")
        } else {
            None
        };
        if let Some(key) = key {
            errors.push(outside(
                key,
                "Only a step aimed at a runner agent (agent.name) can set this.".into(),
            ));
        }
        return;
    };
    let ceiling = &entry.ceiling;
    let before = errors.len();
    check_limits(&limits, limits.literal_model(), entry, &outside, errors);
    if let Some(host) = limits
        .network
        .iter()
        .flatten()
        .find(|h| !ceiling.hosts.iter().any(|c| &c.host == *h))
    {
        errors.push(outside(
            "agent/network",
            format!("Agent '{}' cannot reach host '{host}'.", entry.name),
        ));
    }
    let mut ids = vec![];
    for name in task.connections.iter().flatten() {
        match ceiling.credentials.iter().find(|c| &c.name == name) {
            Some(credential) => ids.push(credential.id.clone()),
            None => errors.push(outside(
                "connections",
                format!(
                    "Credential '{name}' must appear in the credential ceiling for agent '{}', even if an MCP server can authenticate through a vault. Check the agent's credential list and the credential's vault or MCP eligibility.",
                    entry.name,
                ),
            )),
        }
    }
    if errors.len() > before {
        return;
    }
    task.connections = task.connections.as_ref().map(|_| ids);
    // §6.5: what the step can reach decides whether it is destructive.
    let (label, items) = reach(
        ceiling,
        task.connections.as_deref(),
        limits.network.as_deref(),
    );
    if label == RunnerLabel::Destructive && !task.destructive {
        errors.push(diagnostic(
            "spec.destructive_reach",
            format!("{path}/destructive"),
            Some(format!(
                "This step can use destructive tools or credentials ({}): mark it destructive or narrow its tools.",
                items.join(", ")
            )),
        ));
    }
    if task.destructive && dominated != Some(true) {
        errors.push(diagnostic(
            "spec.destructive_needs_approval",
            path.to_owned(),
            Some(
                "A destructive step aimed at a runner agent must come after a person's approval in the same run, on every path to it."
                    .into(),
            ),
        ));
    }
}

fn model_outside_ceiling(entry: &AgentDirectoryEntry, model: &str) -> String {
    format!(
        "Agent '{}' does not allow model profile '{model}' (allowed: {}).",
        entry.name,
        entry.ceiling.profiles.join(", ")
    )
}

/// Expression types have already been checked in the task's lexical scope.
/// Only closed result sets can be checked against the directory before a run.
pub(crate) fn check_model_expressions(
    compiled: &crate::CompiledRunbook,
    directory: Option<&BTreeMap<String, AgentDirectoryEntry>>,
) -> Result<Vec<Diagnostic>, Vec<Diagnostic>> {
    let mut warnings = vec![];
    let mut errors = vec![];
    let ir = compiled.ir();
    for (node, task) in ir.tasks() {
        if task
            .agent_limits
            .as_ref()
            .and_then(AgentLimits::model_expression)
            .is_none()
        {
            continue;
        }
        let path = format!("{}/agent/model", node.source_path);
        let Some(crate::CheckedValue::Template(index)) = compiled.checked_value(&path) else {
            unreachable!("checked task model expression")
        };
        let site = compiled.checked_site(*index).expect("checked model site");
        let expression = site
            .template
            .expressions()
            .next()
            .expect("whole-value template");
        let values = expression.expression.possible_strings(|root, key| {
            if root != "inputs" {
                return None;
            }
            let crate::DataType::Object { properties } = &ir.inputs.kind else {
                return None;
            };
            match &properties.get(key)?.kind {
                crate::DataType::Enum { options } => Some(options.as_slice()),
                _ => None,
            }
        });
        if let Some(values) = values {
            if let Some(AgentTarget::Runner { name, .. }) = &task.agent_target
                && let Some(entry) = directory.and_then(|entries| entries.get(name))
            {
                for model in values {
                    if !entry
                        .ceiling
                        .profiles
                        .iter()
                        .any(|allowed| allowed == model)
                    {
                        errors.push(diagnostic(
                            "spec.agent_outside_ceiling",
                            path.clone(),
                            Some(model_outside_ceiling(entry, model)),
                        ));
                    }
                }
            }
        } else {
            warnings.push(diagnostic("spec.agent_model_dynamic", path,
                Some("The possible model profiles cannot be determined at publish time. The runner agent's allowed profiles are checked when the step is claimed.".into())));
        }
    }
    if errors.is_empty() {
        Ok(warnings)
    } else {
        Err(errors)
    }
}

/// What publish resolved, which a stored IR carries beside its source:
/// `spec.defaults.agent` and each task's target and credential IDs.
pub(crate) struct Pins {
    defaults: Option<String>,
    tasks: Vec<(Option<AgentTarget>, Option<Vec<String>>)>,
    approvals: Vec<Option<AgentTarget>>,
}
/// Take the resolution out of a stored IR, so the rest compares with the
/// IR its lowered source normalizes to (as call pins do).
pub(crate) fn take_pins(ir: &mut NormalizedRunbook) -> Pins {
    let mut tasks = vec![];
    let mut approvals = vec![];
    let mut take = |node: &mut Node| {
        if let NodeKind::Task(task) = &mut node.kind {
            tasks.push((task.agent_target.take(), task.connections.take()));
        } else if let NodeKind::Approval(approval) = &mut node.kind {
            let target = approval.agent_target.take();
            if let Some(AgentTarget::Runner { name, .. }) = &target {
                approval.agent_target = Some(AgentTarget::Named { name: name.clone() });
            }
            approvals.push(target);
        }
    };
    for_each_node(&mut ir.steps, &mut take);
    for_each_node(&mut ir.finally, &mut take);
    Pins {
        defaults: ir.defaults.agent.take(),
        tasks,
        approvals,
    }
}
/// A stored resolution is complete: no name left unresolved.
pub(crate) fn valid_pins(pins: &Pins) -> bool {
    pins.tasks
        .iter()
        .all(|(target, _)| !matches!(target, Some(AgentTarget::Named { .. })))
        && pins
            .approvals
            .iter()
            .all(|target| matches!(target, None | Some(AgentTarget::Runner { .. })))
}
pub(crate) fn put_pins(ir: &mut NormalizedRunbook, pins: Pins) {
    ir.defaults.agent = pins.defaults;
    let mut tasks = pins.tasks.into_iter();
    let mut approvals = pins.approvals.into_iter();
    let mut put = |node: &mut Node| {
        if let NodeKind::Task(task) = &mut node.kind
            && let Some((target, connections)) = tasks.next()
        {
            task.agent_target = target;
            task.connections = connections;
        } else if let NodeKind::Approval(approval) = &mut node.kind {
            approval.agent_target = approvals.next().flatten();
        }
    };
    for_each_node(&mut ir.steps, &mut put);
    for_each_node(&mut ir.finally, &mut put);
}
