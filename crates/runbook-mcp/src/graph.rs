//! MCP Apps (io.modelcontextprotocol/ui, 2026-01-26). The stateless transports
//! share one catalogue and retain no client capabilities between requests.
//! The host chooses whether to render the app. Text always stands on its own.
use crate::{backend::AsyncBackend, ops, render::Outcome};
use runbook_spec::ir::Actor;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};

pub const URI: &str = "ui://runbook/graph.html";
const MIME: &str = "text/html;profile=mcp-app";
const HTML: &str = include_str!("../resources/graph.html");

pub fn enabled(name: &str) -> bool {
    matches!(
        name,
        "get_runbook_source"
            | "get_runbook_version"
            | "validate_runbook"
            | "save_runbook_draft"
            | "publish_runbook"
            | "diff_runbook_versions"
    )
}

pub fn resource() -> Value {
    json!({
        "uri": URI, "name": "runbook_graph", "title": "Runbook graph",
        "mimeType": MIME, "_meta": {"ui": {"prefersBorder": true}}
    })
}

// Pin the instance in the resource itself, independently of any tool result.
// Only a bare HTTPS authority may enter the quoted HTML attribute.
fn origin(b: &(impl AsyncBackend + ?Sized)) -> Option<String> {
    let origin = b.web_origin()?;
    let host = origin.strip_prefix("https://")?;
    (!host.is_empty()
        && host.len() <= 260
        && host
            .bytes()
            .all(|c| c.is_ascii_alphanumeric() || b".-:[]".contains(&c)))
    .then_some(origin)
}

pub fn read(b: &(impl AsyncBackend + ?Sized)) -> Value {
    let text = HTML.replace("__RUNBOOK_ORIGIN__", &origin(b).unwrap_or_default());
    json!({"contents":[{"uri":URI,"mimeType":MIME,"text":text,"_meta":resource()["_meta"]}]})
}

/// Some clients send only structuredContent to the model if present. Keep the
/// app payload in result metadata so the original text (including YAML) wins.
pub fn attach(result: &mut Value, graph: Value) {
    const KEY: &str = "therunbook.app/graph";
    result["_meta"][KEY] = graph;
    // Count the entire encoded CallToolResult, including JSON escaping. Even
    // the omission notice is optional when the original text fills the budget.
    if result.to_string().len() > crate::render::RESULT_JSON_BYTES {
        result["_meta"][KEY] = json!({"omitted":"too_large"});
        if result.to_string().len() > crate::render::RESULT_JSON_BYTES {
            let meta = result["_meta"].as_object_mut().unwrap();
            meta.remove(KEY);
            if meta.is_empty() {
                result.as_object_mut().unwrap().remove("_meta");
            }
        }
    }
}

pub async fn for_tool<B: AsyncBackend + ?Sized>(
    b: &mut B,
    name: &str,
    args: &Value,
    outcome: &Outcome,
    published: Option<&str>,
) -> Option<Value> {
    let data = outcome.data.as_ref().unwrap_or(&Value::Null);
    let get = |key: &str| outcome.control.get(key).unwrap_or(&Value::Null);
    let mut rb = get("runbook_id").as_str();
    let mut version = get("runbook_version").as_u64();
    let mut graph = match name {
        "diff_runbook_versions" => {
            let id = ops::check_segment("runbook", args["runbook"].as_str()?).ok()?;
            // The diff has IDs and a patch, not source. These optional reads use
            // the same credential. A refusal leaves the original result intact.
            let old = ops::get_version(b, id, args["a"].as_str()?).await.ok()?;
            let new = ops::get_version(b, id, args["b"].as_str()?).await.ok()?;
            rb = Some(id);
            version = new["runbook_version"].as_u64();
            let before = project(old["source"].as_str()?, &Value::Null)?;
            let mut after = project(new["source"].as_str()?, &Value::Null)?;
            mark_changes(&mut after, before, data);
            after
        }
        "publish_runbook" => project(published?, &get("review")["diagnostics"])?,
        "validate_runbook" | "save_runbook_draft" => {
            project(args["source"].as_str()?, get("diagnostics"))?
        }
        _ => project(data["source"].as_str()?, &Value::Null)?,
    };
    if let Some(n) = version {
        graph["version"] = json!(n);
    }
    if let Some(id) = rb {
        graph["runbook_id"] = json!(id);
        if let Some(host) = origin(b)
            && let Some(project) = args["project"].as_str()
            && ops::check_segment("project", project).is_ok()
            && ops::check_segment("runbook", id).is_ok()
        {
            graph["href"] = json!(format!("{host}/p/{project}/runbooks/{id}"));
        }
    }
    Some(graph)
}

fn mark_changes(after: &mut Value, mut before: Value, delta: &Value) {
    let ids = |key: &str| {
        delta[key]
            .as_array()
            .into_iter()
            .flatten()
            .filter_map(Value::as_str)
            .collect::<BTreeSet<_>>()
    };
    let (added, removed, changed) = (
        ids("added_steps"),
        ids("removed_steps"),
        ids("changed_steps"),
    );
    let nodes = after["nodes"].as_array_mut().unwrap();
    for node in nodes.iter_mut() {
        let id = node["id"].as_str().unwrap();
        if added.contains(id) {
            node["change"] = json!("added");
        } else if changed.contains(id) {
            node["change"] = json!("changed");
        }
    }
    for mut node in before["nodes"].as_array_mut().unwrap().drain(..) {
        if removed.contains(node["id"].as_str().unwrap()) {
            node["change"] = json!("removed");
            nodes.push(node);
        }
    }
    for edge in before["edges"].as_array_mut().unwrap().drain(..) {
        if ["from", "to"]
            .iter()
            .any(|key| removed.contains(edge[key].as_str().unwrap()))
        {
            after["edges"].as_array_mut().unwrap().push(edge);
        }
    }
}

pub(crate) fn project(source: &str, diagnostics: &Value) -> Option<Value> {
    let spec = runbook_spec::parse(source).ok()?;
    let body = &spec.source_json()["spec"];
    let mut flow = Flow {
        default_actor: match body["defaults"]["actor"].as_str() {
            Some("human") => "human",
            Some("agent") => "agent",
            _ => "any",
        },
        ..Flow::default()
    };
    // Normalization resolves defaults, including those of nested tasks.
    // Walk the parser's source tree even when normalization fails, so the
    // offending step remains selectable by its diagnostic JSON pointer.
    let mut errors = diagnostics.as_array().cloned().unwrap_or_default();
    match runbook_spec::normalize(&spec) {
        Ok(ir) => {
            for (node, task) in ir.tasks() {
                let executor = if task.function.is_some() {
                    "function"
                } else {
                    match task.actor {
                        Actor::Human => "human",
                        Actor::Any => "any",
                        Actor::Agent => "agent",
                    }
                };
                flow.tasks.insert(node.id.clone(), executor);
            }
        }
        Err(diags) if errors.is_empty() => errors.extend(
            runbook_spec::authoring::wire_diagnostics(diags)
                .into_iter()
                .map(|d| json!(d)),
        ),
        Err(_) => {}
    }
    let mut exits = flow.list(&body["steps"], "/spec/steps", vec![], None);
    if exits.is_empty()
        && let Some(last) = flow.nodes.last()
    {
        exits.push(last["id"].as_str()?.to_owned());
    }
    flow.list(&body["finally"], "/spec/finally", exits, Some("finally"));
    let mut problems = vec![];
    for error in errors {
        let mut path = error["path"].as_str().unwrap_or_default();
        let message = error["message"]
            .as_str()
            .or_else(|| error["code"].as_str())
            .unwrap_or("Invalid step");
        let mut problem = json!({"message":message});
        while !path.is_empty() {
            if let Some(id) = flow.paths.get(path) {
                problem["step_id"] = json!(id);
                break;
            }
            path = path.rsplit_once('/').map_or("", |p| p.0);
        }
        problems.push(problem);
    }
    Some(json!({
        "title": spec.metadata.title, "valid": problems.is_empty(),
        "problems": problems, "nodes": flow.nodes, "edges": flow.edges
    }))
}

#[derive(Default)]
struct Flow {
    nodes: Vec<Value>,
    edges: Vec<Value>,
    paths: BTreeMap<String, String>,
    ids: BTreeSet<String>,
    tasks: BTreeMap<String, &'static str>,
    default_actor: &'static str,
}

impl Flow {
    // As in the builder, a sequence enters at its first step and continues
    // from all live exits of its last step. Repeat is a back edge, not a need.
    fn list(
        &mut self,
        list: &Value,
        path: &str,
        mut exits: Vec<String>,
        label: Option<&str>,
    ) -> Vec<String> {
        for (i, node) in list.as_array().into_iter().flatten().enumerate() {
            exits = self.step(node, format!("{path}/{i}"), exits, label.filter(|_| i == 0));
        }
        exits
    }

    fn step(
        &mut self,
        node: &Value,
        path: String,
        needs: Vec<String>,
        label: Option<&str>,
    ) -> Vec<String> {
        let raw = node["id"].as_str().unwrap_or_default();
        let id = if !raw.is_empty()
            && !raw.starts_with('#')
            && raw.len() <= 128
            && self.ids.insert(raw.to_owned())
        {
            raw.to_owned()
        } else {
            // Duplicate and missing IDs are possible in invalid drafts.
            format!("#{}", self.nodes.len() + 1)
        };
        self.paths.insert(path.clone(), id.clone());
        let key = [
            "steps", "parallel", "foreach", "loop", "switch", "wait", "approval", "set", "end",
            "call",
        ]
        .into_iter()
        .find(|k| node.get(*k).is_some())
        .unwrap_or("task");
        let kind = if key == "steps" { "group" } else { key };
        let executor = match kind {
            "task" => self
                .tasks
                .get(&id)
                .copied()
                .or_else(|| node["actor"].as_str())
                .unwrap_or(self.default_actor),
            "approval" if node["approval"]["allow_agents"] == true => "human or agent",
            "approval" => "human",
            _ => "system",
        };
        let title = node["title"].as_str().unwrap_or(&id);
        let mut card = json!({"id":id,"title":title,"kind":kind,"executor":executor,"needs":needs});
        if let Some(guard) = node["if"].as_str() {
            card["condition"] = json!(guard);
        }
        self.nodes.push(card);
        for from in needs {
            let mut edge = json!({"from":from,"to":id});
            if let Some(text) = label {
                edge["label"] = json!(text);
            }
            self.edges.push(edge);
        }
        let here = vec![id.clone()];
        match kind {
            "end" if !node["if"].is_string() => vec![],
            "parallel" => {
                let mut exits = vec![];
                for (i, child) in node[key].as_array().into_iter().flatten().enumerate() {
                    exits.extend(self.step(
                        child,
                        format!("{path}/parallel/{i}"),
                        here.clone(),
                        None,
                    ));
                }
                exits
            }
            "group" => {
                let mut exits =
                    self.list(&node["steps"], &format!("{path}/steps"), here.clone(), None);
                if node["catch"].as_array().is_some_and(|v| !v.is_empty()) {
                    exits.extend(self.list(
                        &node["catch"],
                        &format!("{path}/catch"),
                        here.clone(),
                        Some("on failure"),
                    ));
                }
                if exits.is_empty() && node["finally"].is_array() {
                    exits = here;
                }
                self.list(
                    &node["finally"],
                    &format!("{path}/finally"),
                    exits,
                    Some("finally"),
                )
            }
            "foreach" | "loop" => {
                let exits = self.list(
                    &node[key]["steps"],
                    &format!("{path}/{key}/steps"),
                    here,
                    (kind == "foreach").then_some("for each"),
                );
                if kind == "loop" {
                    for from in &exits {
                        self.edges
                            .push(json!({"from":from,"to":id,"label":"repeat"}));
                    }
                }
                exits
            }
            "switch" => {
                let mut exits = vec![];
                for (i, case) in node[key]["cases"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .enumerate()
                {
                    exits.extend(self.list(
                        &case["steps"],
                        &format!("{path}/switch/cases/{i}/steps"),
                        here.clone(),
                        case["when"].as_str(),
                    ));
                }
                exits.extend(self.list(
                    &node[key]["default"]["steps"],
                    &format!("{path}/switch/default/steps"),
                    here,
                    Some("default"),
                ));
                exits
            }
            _ => here,
        }
    }
}
