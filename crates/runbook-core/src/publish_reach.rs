//! Compare immutable function authority as recorded in compiled snapshots.
use runbook_model::function::FunctionConnectionPrivilege;
use runbook_spec::{functions::FunctionSource, ir::NormalizedRunbook};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub const CLASSIFIER_VERSION: u32 = 1;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Classification {
    NonWidening,
    Widening,
    Destructive,
    Unknown,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
pub struct ReachReason {
    pub code: String,
    pub path: String,
    pub before: Option<&'static str>,
    pub after: Option<&'static str>,
}

pub fn classify(
    before: Option<&NormalizedRunbook>,
    after: &NormalizedRunbook,
    exact: bool,
) -> (Classification, Vec<ReachReason>) {
    use Classification::*;
    let previous: BTreeMap<_, _> = before
        .into_iter()
        .flat_map(NormalizedRunbook::function_feature_tasks)
        .map(|(node, task)| (&node.id, task))
        .collect();
    let mut classification = NonWidening;
    let mut reasons = Vec::new();
    let mut record = |class, code: &str, path: String, before, after| {
        classification = classification.max(class);
        reasons.push(ReachReason {
            code: code.into(),
            path,
            before,
            after,
        });
    };
    for (node, task) in after.function_feature_tasks() {
        let Some(step) = &task.function else { continue };
        let path = &node.source_path;
        if !exact
            && (task.destructive
                || step.execution.as_ref().is_some_and(|pin| {
                    pin.connections.values().any(|binding| {
                        binding.privilege == FunctionConnectionPrivilege::Destructive
                    })
                }))
        {
            record(
                Destructive,
                "function.destructive_reach",
                path.clone(),
                None,
                Some("destructive"),
            );
        }
        let Some(old) = previous
            .get(&node.id)
            .and_then(|task| task.function.as_ref())
        else {
            record(
                Widening,
                "function.added",
                path.clone(),
                None,
                Some("function"),
            );
            continue;
        };
        match (&old.source, &step.source) {
            (FunctionSource::Inline { .. }, FunctionSource::Inline { .. }) => (),
            (FunctionSource::Library { version: None, .. }, _)
            | (_, FunctionSource::Library { version: None, .. }) => {
                record(
                    Unknown,
                    "function.identity_missing",
                    path.clone(),
                    None,
                    None,
                );
            }
            (
                FunctionSource::Library {
                    version: Some(a), ..
                },
                FunctionSource::Library {
                    version: Some(b), ..
                },
            ) if a.function_id == b.function_id => (),
            _ => record(
                Widening,
                "function.identity_changed",
                path.clone(),
                Some("function"),
                Some("different"),
            ),
        }
        let (Some(a), Some(b)) = (&old.execution, &step.execution) else {
            record(
                Unknown,
                "function.execution_missing",
                path.clone(),
                None,
                None,
            );
            continue;
        };
        if a.group_id != b.group_id
            || a.environment_name != b.environment_name
            || a.environment != b.environment
        {
            record(
                Widening,
                "function.execution_changed",
                format!("{path}/run"),
                Some("pinned"),
                Some("different"),
            );
        }
        for (name, binding) in &b.connections {
            let binding_path = format!(
                "{path}/connections/{}",
                name.replace('~', "~0").replace('/', "~1")
            );
            match a.connections.get(name) {
                None if old.connections.contains(name) => record(
                    Unknown,
                    "function.binding_missing",
                    binding_path,
                    None,
                    Some("pinned"),
                ),
                None => record(
                    Widening,
                    "function.binding_added",
                    binding_path,
                    None,
                    Some("pinned"),
                ),
                Some(old) if old.connection_id != binding.connection_id => record(
                    Widening,
                    "function.connection_changed",
                    binding_path,
                    Some("pinned"),
                    Some("different"),
                ),
                Some(old) if old != binding => record(
                    Widening,
                    "function.binding_changed",
                    binding_path,
                    Some("pinned"),
                    Some("different"),
                ),
                _ => (),
            }
        }
    }
    (classification, reasons)
}

#[cfg(test)]
mod tests {
    use super::*;
    use runbook_model::function::*;
    use runbook_spec::ir::{NodeKind, Task};
    use serde_json::json;

    fn fixture() -> NormalizedRunbook {
        let spec = json!({
            "apiVersion":"therunbook.app/v1","kind":"Runbook",
            "metadata":{"id":"alert-investigator","title":"Alert Investigator"},
            "spec":{
                "functions":{"lookup":"./functions/lookup.ts"},
                "steps":[{"id":"investigate","actor":"agent","instructions":"Investigate the alert."}],
                "finally":[{"id":"refresh_digest","connections":["bigquery","digest"],"run":{"function":"lookup","runtime":"node@26"}}],
            }
        });
        let mut normalized =
            runbook_spec::normalize(&runbook_spec::parse(&spec.to_string()).unwrap()).unwrap();
        let function = function(&mut normalized);
        let FunctionSource::Library { version, .. } = &mut function.source else {
            panic!()
        };
        *version = Some(FunctionVersionPin {
            function_id: "fn_lookup".into(),
            version: 1,
            digest: "a".repeat(64),
        });
        function.execution = Some(FunctionExecutionPin {
            group_id: "native".into(),
            environment_name: Some("tools".into()),
            environment: FunctionEnvironmentPin {
                environment_id: "env_tools".into(),
                environment_version: 1,
                profile: RuntimeProfile::Node26,
                release: "26.8.1".into(),
                image_digest: format!("sha256:{}", "b".repeat(64)),
            },
            connections: BTreeMap::from([
                (
                    "bigquery".into(),
                    FunctionConnectionPin {
                        connection_id: "cred_bigquery".into(),
                        fingerprint: "c".repeat(64),
                        privilege: FunctionConnectionPrivilege::Read,
                        permits_mutation: false,
                    },
                ),
                (
                    "digest".into(),
                    FunctionConnectionPin {
                        connection_id: "cred_digest".into(),
                        fingerprint: "d".repeat(64),
                        privilege: FunctionConnectionPrivilege::Write,
                        permits_mutation: true,
                    },
                ),
            ]),
        });
        normalized
    }

    fn task(node: &mut runbook_spec::ir::Node) -> &mut Task {
        let NodeKind::Task(task) = &mut node.kind else {
            panic!()
        };
        task
    }

    fn function(book: &mut NormalizedRunbook) -> &mut runbook_spec::functions::FunctionStep {
        task(&mut book.finally[0]).function.as_mut().unwrap()
    }

    fn execution(book: &mut NormalizedRunbook) -> &mut FunctionExecutionPin {
        function(book).execution.as_mut().unwrap()
    }

    fn assert_class(
        before: &NormalizedRunbook,
        after: &NormalizedRunbook,
        expected: Classification,
        reason: Option<&str>,
    ) {
        let (class, reasons) = classify(Some(before), after, false);
        assert_eq!(class, expected, "{reasons:?}");
        if let Some(code) = reason {
            assert!(
                reasons.iter().any(|reason| reason.code == code),
                "{reasons:?}"
            );
        }
    }

    #[test]
    fn alert_investigator_changes_compare_only_pinned_function_authority() {
        use Classification::*;
        let before = fixture();
        let mut after = before.clone();
        task(&mut after.steps[0]).instructions = Some(runbook_spec::ir::Instructions::Markdown(
            "Investigate and cite sources.".into(),
        ));
        assert_class(&before, &after, NonWidening, None);
        let FunctionSource::Library {
            version: Some(pin), ..
        } = &mut function(&mut after).source
        else {
            panic!()
        };
        pin.version += 1;
        pin.digest = "e".repeat(64);
        assert_class(&before, &after, NonWidening, None);
        let same_reach = after;
        let mut changed_policy = same_reach.clone();
        execution(&mut changed_policy)
            .connections
            .get_mut("bigquery")
            .unwrap()
            .fingerprint = "f".repeat(64);
        assert_class(
            &before,
            &changed_policy,
            Widening,
            Some("function.binding_changed"),
        );
        let mut recreated = same_reach.clone();
        execution(&mut recreated)
            .connections
            .get_mut("bigquery")
            .unwrap()
            .connection_id = "cred_recreated".into();
        assert_class(
            &before,
            &recreated,
            Widening,
            Some("function.connection_changed"),
        );
        let mut removed = same_reach;
        execution(&mut removed).connections.remove("digest");
        function(&mut removed)
            .connections
            .retain(|name| name != "digest");
        assert_class(&before, &removed, NonWidening, None);
    }

    #[test]
    fn first_function_environment_identity_and_legacy_facts_fail_closed() {
        use Classification::*;
        let before = fixture();
        assert_eq!(classify(None, &before, false).0, Widening);
        let mut after = before.clone();
        execution(&mut after).environment.environment_version += 1;
        assert_class(
            &before,
            &after,
            Widening,
            Some("function.execution_changed"),
        );
        let mut after = before.clone();
        function(&mut after).source = FunctionSource::Inline {
            script: "pass".into(),
            digest: "f".repeat(64),
        };
        assert_class(&before, &after, Widening, Some("function.identity_changed"));
        let mut legacy = before.clone();
        function(&mut legacy).execution = None;
        assert_class(
            &legacy,
            &before,
            Unknown,
            Some("function.execution_missing"),
        );
        let mut legacy = before.clone();
        execution(&mut legacy).connections.remove("bigquery");
        assert_class(&legacy, &before, Unknown, Some("function.binding_missing"));
        let mut no_functions = before.clone();
        no_functions.finally.clear();
        assert_class(&before, &no_functions, NonWidening, None);
    }

    #[test]
    fn destructive_code_change_requires_approval_unless_policy_is_auto() {
        use crate::publish_proposals::AgentPublish;
        use Classification::*;
        let mut before = fixture();
        execution(&mut before)
            .connections
            .get_mut("digest")
            .unwrap()
            .privilege = FunctionConnectionPrivilege::Destructive;
        let mut after = before.clone();
        let FunctionSource::Library {
            version: Some(pin), ..
        } = &mut function(&mut after).source
        else {
            panic!()
        };
        pin.version += 1;
        assert_class(
            &before,
            &after,
            Destructive,
            Some("function.destructive_reach"),
        );
        assert_eq!(classify(Some(&before), &before, true).0, NonWidening);
        for class in [NonWidening, Widening, Destructive, Unknown] {
            assert!(!AgentPublish::Propose.direct(class, false));
            assert_eq!(AgentPublish::Auto.direct(class, false), class != Unknown);
            assert_eq!(
                AgentPublish::NonWidening.direct(class, false),
                class == NonWidening
            );
        }
        let mut flagged = fixture();
        task(&mut flagged.finally[0]).destructive = true;
        assert_class(
            &fixture(),
            &flagged,
            Destructive,
            Some("function.destructive_reach"),
        );
    }
}
