//! Publish-time authoring warnings that never block publication: reads of
//! outputs from steps that may be skipped, and agent outputs named
//! `summary`.
use crate::ir::{Actor, Node, NodeKind, NormalizedRunbook};
use crate::{CompiledRunbook, Diagnostic};
use runbook_expr::{StaticDependency, step_output_reads, template_dependencies};
use std::collections::{BTreeMap, BTreeSet};

/// A reason a step may not run, from the step itself or a step around it.
#[derive(Clone, Debug, PartialEq, Eq)]
enum Condition {
    /// An `if:`, by its text: steps that repeat one `if:` run together.
    If(String),
    /// A `switch` case (index) or its default (`None`), by the switch's path.
    Branch(String, Option<usize>),
    /// A group's `catch`, by the group's path.
    Catch(String),
}

struct StepInfo {
    source_path: String,
    conditions: Vec<Condition>,
    /// What the conditions read: a read guarded by any of these, or by the
    /// step itself, is assumed to be the author's guard.
    dependencies: Vec<StaticDependency>,
}

pub(crate) fn authoring_warnings(compiled: &CompiledRunbook) -> Vec<Diagnostic> {
    let ir = compiled.ir();
    let mut warnings = summary_outputs(ir);
    let mut steps = BTreeMap::new();
    for nodes in [&ir.steps, &ir.finally] {
        collect(nodes, &[], &[], &mut steps);
    }
    let mut seen = BTreeSet::new();
    for site in compiled.checked_sites() {
        let Some(reader) = reader_conditions(site.path, ir, &steps) else {
            continue;
        };
        for read in step_output_reads(site.source) {
            if read.defaulted || !seen.insert((site.path.to_owned(), read.step.clone())) {
                continue;
            }
            let Some(producer) = steps.get(read.step.as_str()) else {
                continue;
            };
            let runs_with_reader = producer.conditions.iter().all(|c| reader.contains(c));
            let step = StaticDependency {
                root: "steps".into(),
                member: Some(read.step.clone()),
            };
            let guarded = read
                .guards
                .iter()
                .any(|g| *g == step || producer.dependencies.contains(g));
            if runs_with_reader || guarded {
                continue;
            }
            warnings.push(Diagnostic {
                code: "spec.skippable_output_read".into(),
                message: Some(format!(
                    "This reads steps.{step}.outputs, but step `{step}` may be skipped \
                     (it, or a step around it at {at}, has a condition), and then its \
                     outputs are missing and the read fails. Give it a default \
                     (`steps.{step}.outputs.<name> ?? ''`), guard the read with the same \
                     condition, or, for a run output, declare it `required: false`.",
                    step = read.step,
                    at = producer.source_path,
                )),
                path: site.path.to_owned(),
                line: 0,
                column: 0,
            });
        }
    }
    warnings
}

/// The conditions under which a value at `path` is evaluated, for a step
/// input (`with`, `call.with`) or a required run output; `None` for any
/// other site, which this pass does not check.
fn reader_conditions(
    path: &str,
    ir: &NormalizedRunbook,
    steps: &BTreeMap<String, StepInfo>,
) -> Option<Vec<Condition>> {
    if let Some(name) = path.strip_prefix("/spec/outputs/") {
        let name = name.replace("~1", "/").replace("~0", "~");
        return (!ir.optional_outputs.contains(&name)).then(Vec::new);
    }
    let reader = steps
        .values()
        .filter(|s| {
            path.strip_prefix(s.source_path.as_str())
                .is_some_and(|rest| rest.starts_with("/with/") || rest.starts_with("/call/with/"))
        })
        .max_by_key(|s| s.source_path.len())?;
    Some(reader.conditions.clone())
}

fn collect(
    nodes: &[Node],
    conditions: &[Condition],
    dependencies: &[StaticDependency],
    out: &mut BTreeMap<String, StepInfo>,
) {
    for node in nodes {
        let mut conditions = conditions.to_vec();
        let mut dependencies = dependencies.to_vec();
        if let Some(guard) = &node.guard {
            conditions.push(Condition::If(guard.clone()));
            extend(&mut dependencies, template_dependencies(guard));
        }
        out.insert(
            node.id.clone(),
            StepInfo {
                source_path: node.source_path.clone(),
                conditions: conditions.clone(),
                dependencies: dependencies.clone(),
            },
        );
        match &node.kind {
            NodeKind::Group(group) => {
                collect(&group.children, &conditions, &dependencies, out);
                collect(&group.finally, &conditions, &dependencies, out);
                let mut caught = conditions.clone();
                caught.push(Condition::Catch(node.source_path.clone()));
                collect(&group.catch, &caught, &dependencies, out);
            }
            NodeKind::Parallel { children, .. } => {
                collect(children, &conditions, &dependencies, out);
            }
            NodeKind::Foreach(repeat) => collect(&repeat.children, &conditions, &dependencies, out),
            NodeKind::Loop(repeat) => collect(&repeat.children, &conditions, &dependencies, out),
            NodeKind::Switch(switch) => {
                let mut every_case = dependencies.clone();
                for (index, case) in switch.cases.iter().enumerate() {
                    let when = template_dependencies(&case.when);
                    let mut branch = conditions.clone();
                    branch.push(Condition::Branch(node.source_path.clone(), Some(index)));
                    let mut reads = dependencies.clone();
                    extend(&mut reads, when.clone());
                    extend(&mut every_case, when);
                    collect(&case.children, &branch, &reads, out);
                }
                let mut branch = conditions.clone();
                branch.push(Condition::Branch(node.source_path.clone(), None));
                collect(&switch.default, &branch, &every_case, out);
            }
            _ => {}
        }
    }
}

fn extend(into: &mut Vec<StaticDependency>, from: Vec<StaticDependency>) {
    for dependency in from {
        if !into.contains(&dependency) {
            into.push(dependency);
        }
    }
}

/// An agent output named `summary` collides with the step report's own
/// summary: in production an agent filled the output with "see summary".
fn summary_outputs(ir: &NormalizedRunbook) -> Vec<Diagnostic> {
    let mut warnings = vec![];
    let mut pending: Vec<&Node> = ir.steps.iter().chain(&ir.finally).collect();
    while let Some(node) = pending.pop() {
        match &node.kind {
            NodeKind::Task(task) => {
                if task.actor != Actor::Human && declares(&task.outputs, "summary") {
                    warnings.push(Diagnostic {
                        code: "spec.output_named_summary".into(),
                        message: Some(
                            "An agent step's output named `summary` collides with the \
                             summary every step report carries: the agent may put a pointer \
                             such as \"see summary\" here and the real text in the report. \
                             Rename the output, for example to `reply_text`, and say in the \
                             instructions what it must hold."
                                .into(),
                        ),
                        path: format!("{}/outputs/summary", node.source_path),
                        line: 0,
                        column: 0,
                    });
                }
            }
            NodeKind::Group(group) => {
                pending.extend(&group.children);
                pending.extend(&group.catch);
                pending.extend(&group.finally);
            }
            NodeKind::Parallel { children, .. } => pending.extend(children),
            NodeKind::Foreach(repeat) => pending.extend(&repeat.children),
            NodeKind::Loop(repeat) => pending.extend(&repeat.children),
            NodeKind::Switch(switch) => {
                pending.extend(&switch.default);
                for case in &switch.cases {
                    pending.extend(&case.children);
                }
            }
            _ => {}
        }
    }
    warnings.sort_by(|a, b| a.path.cmp(&b.path));
    warnings
}

fn declares(schema: &crate::DataSchema, name: &str) -> bool {
    matches!(&schema.kind, crate::DataType::Object { properties } if properties.contains_key(name))
}
