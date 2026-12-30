//! Runtime and binding checks shared by review, draft testing and runner grants.
use runbook_model::{
    FunctionProbeError, ProjectId, RunnerId, RunnerKind, RunnerStatusView, RunnerView,
    function::{
        FunctionConnectionPrivilege, FunctionEnvironmentPin, FunctionEnvironmentRelease,
        FunctionExecutionPin, FunctionImageStatus, RuntimeProfile,
    },
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeMap;

pub use runbook_model::function::ReviewedFunctionBinding as ReviewedBinding;

pub const KEYED_AGENT_UNAVAILABLE: &str = "The runner cannot verify that every mutation from this agent uses the receipt gate. Use a keyed function for the write.";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Unavailable {
    AttachGroup,
    ReconnectGroup,
    UpgradeRunner,
    ProbePending,
    ProbeLimit(FunctionProbeError),
    InstallImage,
    RetiredImage,
}
impl Unavailable {
    pub fn code(self) -> &'static str {
        match self {
            Self::RetiredImage => "spec.function_image_retired",
            _ => "spec.function_runner_unavailable",
        }
    }
    pub fn action(self) -> &'static str {
        match self {
            Self::AttachGroup => "attach_native_runner",
            Self::ReconnectGroup => "reconnect_native_runner",
            Self::UpgradeRunner => "upgrade_native_runner",
            Self::ProbePending => "check_function_probe",
            Self::ProbeLimit(_) => "reduce_function_bindings",
            Self::InstallImage => "install_or_approve_image",
            Self::RetiredImage => "choose_supported_image",
        }
    }
    pub fn message(self) -> &'static str {
        match self {
            Self::AttachGroup => "Attach a native runner group authorized for this project.",
            Self::ReconnectGroup => "Reconnect the native runner group.",
            Self::UpgradeRunner => "Upgrade the native runner group to function protocol v1.",
            Self::ProbePending => {
                "Waiting for a successful function probe. Check the native runner group’s health."
            }
            Self::ProbeLimit(FunctionProbeError::Projects) => {
                "Reduce the native runner group to 100 projects with function bindings."
            }
            Self::ProbeLimit(FunctionProbeError::Bindings) => {
                "Reduce function connections to 100 bindings per project."
            }
            Self::ProbeLimit(FunctionProbeError::CapabilitySize) => {
                "Reduce the function catalog and bindings to 256 KiB per capability."
            }
            Self::InstallImage => "Install and approve the selected runtime and Environment image.",
            Self::RetiredImage => "The selected runtime or Environment image has been retired.",
        }
    }
}

pub fn group_allows(registry: &RunnerStatusView, project: &ProjectId, group: &str) -> bool {
    registry.groups.iter().any(|g| {
        g.kind == RunnerKind::Native
            && g.id.as_str() == group
            && (g.all_projects || g.projects.contains(project))
    })
}

/// A partial installation heartbeat cannot extend the life of a cached probe.
pub fn observed_at(worker: &RunnerView) -> Option<i64> {
    if worker.functions.is_none() {
        return worker.last_heartbeat_at;
    }
    worker
        .last_heartbeat_at
        .map(|at| at.min(worker.function_seen_at.unwrap_or(at)))
}

pub const MAX_PROBE_AGE_MS: i64 = 600_000;

/// Count the owner's independent liveness only in this request's snapshot.
/// A live lease can outlast directory connectivity, but cannot restore
/// withdrawn capabilities or extend the absolute age of a cached probe.
pub fn count_claim_heartbeat(registry: &mut RunnerStatusView, owner: &RunnerId, at: i64, now: i64) {
    if let Some(worker) = registry.runners.iter_mut().find(|w| &w.id == owner)
        && matches!(worker.status.as_str(), "ready" | "offline")
        && worker.functions.is_some()
        && let Some(observed) = observed_at(worker)
        && observed > now.saturating_sub(MAX_PROBE_AGE_MS)
        && at > now.saturating_sub(crate::runners::HEARTBEAT_STALE_MS)
        && at <= now
    {
        worker.status = "ready".into();
        if at > observed {
            worker.last_heartbeat_at = Some(at);
            worker.function_seen_at = Some(at);
        }
    }
}

fn native_workers<'a>(
    registry: &'a RunnerStatusView,
    group: &'a str,
    now: i64,
) -> impl Iterator<Item = &'a RunnerView> {
    registry.runners.iter().filter(move |worker| {
        worker.group_id.as_str() == group
            && worker.kind == RunnerKind::Native
            && observed_at(worker)
                .is_some_and(|at| at > now.saturating_sub(crate::runners::HEARTBEAT_STALE_MS))
    })
}

pub fn runtime_defaults() -> runbook_spec::functions::RuntimeDefaults {
    use runbook_model::function::RuntimeFamily;
    use runbook_spec::functions::{RuntimeDefaults, RuntimeSelector};
    let read_profile = |name, family| {
        let selected = std::env::var(name).ok()?;
        let RuntimeSelector::Profile(profile) = RuntimeSelector::parse(&selected)? else {
            return None;
        };
        (profile.family() == family).then_some(profile)
    };
    let baseline = RuntimeDefaults::default();
    RuntimeDefaults {
        python: read_profile("RUNBOOK_FUNCTION_DEFAULT_PYTHON", RuntimeFamily::Python)
            .unwrap_or(baseline.python),
        node: read_profile("RUNBOOK_FUNCTION_DEFAULT_NODE", RuntimeFamily::Node)
            .unwrap_or(baseline.node),
    }
}

pub fn image_retired(
    registry: &RunnerStatusView,
    group: &str,
    pin: &FunctionEnvironmentPin,
) -> bool {
    registry
        .runners
        .iter()
        .filter(|worker| worker.kind == RunnerKind::Native && worker.group_id.as_str() == group)
        .filter_map(|worker| worker.functions.as_ref())
        .filter(|capability| capability.protocol_version == 1)
        .any(|capability| {
            capability.catalog.iter().any(|release| {
                &release.pin == pin && release.status == FunctionImageStatus::Retired
            })
        })
}

pub fn resolve_environment(
    registry: &RunnerStatusView,
    project: &ProjectId,
    group: Option<&str>,
    profile: RuntimeProfile,
    name: Option<&str>,
    now: i64,
) -> Result<FunctionEnvironmentRelease, Unavailable> {
    let group = group
        .filter(|group| group_allows(registry, project, group))
        .ok_or(Unavailable::AttachGroup)?;
    let workers: Vec<_> = native_workers(registry, group, now).collect();
    if workers.is_empty() {
        return Err(Unavailable::ReconnectGroup);
    }
    let capabilities: Vec<_> = workers
        .iter()
        .filter_map(|worker| worker.functions.as_ref())
        .filter(|capability| capability.protocol_version == 1)
        .collect();
    if capabilities.is_empty() {
        if let Some(error) = workers.iter().find_map(|worker| worker.function_error) {
            return Err(Unavailable::ProbeLimit(error));
        }
        // Function protocol v1 shipped in 0.2.4. Only recommend upgrading
        // for known legacy versions or explicitly incompatible protocols.
        if workers.iter().any(|worker| {
            worker.functions.is_none()
                && !semver::Version::parse(worker.version.trim_start_matches('v'))
                    .is_ok_and(|version| version < semver::Version::new(0, 2, 4))
        }) {
            return Err(Unavailable::ProbePending);
        }
        return Err(Unavailable::UpgradeRunner);
    }
    let name = name.unwrap_or(profile.as_str());
    let mut candidates: Vec<_> = capabilities
        .iter()
        .flat_map(|cap| &cap.catalog)
        .filter(|entry| entry.name == name)
        .collect();
    candidates.sort_by_key(|entry| entry.pin.environment_version);
    let latest = candidates
        .last()
        .copied()
        .ok_or(Unavailable::InstallImage)?;
    let highest_version = latest.pin.environment_version;
    let at_head = candidates
        .into_iter()
        .rev()
        .take_while(|entry| entry.pin.environment_version == highest_version)
        .collect::<Vec<_>>();
    if at_head
        .iter()
        .any(|entry| entry.status == FunctionImageStatus::Retired)
    {
        return Err(Unavailable::RetiredImage);
    }
    if latest.pin.profile != profile
        || at_head.iter().any(|entry| entry.pin != latest.pin)
        || !workers.iter().any(|worker| serves(worker, &latest.pin))
    {
        return Err(Unavailable::InstallImage);
    }
    Ok((*latest).clone())
}

/// Review requires a worker that can run standalone invocations on this pin.
pub fn group_serves_invocations(
    registry: &RunnerStatusView,
    group: &str,
    pin: &FunctionEnvironmentPin,
    now: i64,
) -> bool {
    native_workers(registry, group, now).any(|worker| {
        serves(worker, pin)
            && worker
                .functions
                .as_ref()
                .and_then(|facts| facts.invocation_protocol_version)
                == Some(1)
    })
}

fn serves(worker: &RunnerView, pin: &FunctionEnvironmentPin) -> bool {
    worker.status == "ready"
        && worker.capacity > 0
        && worker
            .functions
            .as_ref()
            .is_some_and(|cap| cap.protocol_version == 1 && cap.environments.contains(pin))
}

/// Two heartbeat intervals of unchanged, complete observations on every
/// worker. Time alone (without another successful probe) proves nothing.
pub const CATALOG_STABILITY_MS: i64 = 60_000;

pub fn builtin_removed(registry: &RunnerStatusView, pin: &FunctionExecutionPin, now: i64) -> bool {
    if !pin.environment.environment_id.starts_with("builtin:") {
        return false;
    }
    let cutoff = now.saturating_sub(MAX_PROBE_AGE_MS);
    let mut workers = registry
        .runners
        .iter()
        .filter(|worker| {
            worker.kind == RunnerKind::Native
                && worker.group_id.as_str() == pin.group_id
                && worker.last_heartbeat_at.is_some_and(|seen| seen >= cutoff)
                && worker
                    .function_inactive_since
                    .is_none_or(|since| since >= cutoff)
        })
        .peekable();
    workers.peek().is_some()
        && workers.all(|worker| {
            worker.status == "ready"
                && worker.capacity > 0
                && observed_at(worker).is_some_and(|at| {
                    at > now.saturating_sub(crate::runners::HEARTBEAT_STALE_MS)
                        && worker
                            .function_catalog_since
                            .is_some_and(|since| at.saturating_sub(since) >= CATALOG_STABILITY_MS)
                })
                && worker.functions.as_ref().is_some_and(|cap| {
                    cap.protocol_version == 1
                        && !cap.catalog.is_empty()
                        && !cap.environments.contains(&pin.environment)
                        && !cap.catalog.iter().any(|entry| entry.pin == pin.environment)
                })
        })
}

pub fn check_worker(
    registry: &RunnerStatusView,
    project: &ProjectId,
    runner: &RunnerId,
    pin: &FunctionExecutionPin,
    now: i64,
) -> Result<(), Unavailable> {
    if !group_allows(registry, project, &pin.group_id) {
        return Err(Unavailable::AttachGroup);
    }
    if image_retired(registry, &pin.group_id, &pin.environment) {
        return Err(Unavailable::RetiredImage);
    }
    native_workers(registry, &pin.group_id, now)
        .find(|worker| &worker.id == runner)
        .filter(|worker| serves(worker, &pin.environment))
        .map(|_| ())
        .ok_or(Unavailable::InstallImage)
}

/// Compare authorized heartbeat projections. A disagreement fails closed
/// until the workers in this group converge on one binding catalog.
pub fn group_bindings(
    registry: &RunnerStatusView,
    project: &ProjectId,
    group: &str,
    now: i64,
) -> BTreeMap<String, ReviewedBinding> {
    if !group_allows(registry, project, group) {
        return BTreeMap::new();
    }
    let mut facts = native_workers(registry, group, now)
        .filter_map(|worker| worker.functions.as_ref())
        .filter(|cap| cap.protocol_version == 1)
        .map(|cap| cap.bindings.get(project));
    let Some(Some(first)) = facts.next() else {
        return BTreeMap::new();
    };
    let mut agreed = first.clone();
    for other in facts {
        let Some(other) = other.filter(|catalog| catalog.len() == agreed.len()) else {
            return BTreeMap::new();
        };
        for (name, binding) in &mut agreed {
            let Some(peer) = other.get(name) else {
                return BTreeMap::new();
            };
            if binding.pin != peer.pin || !same_rules(&binding.rules, &peer.rules) {
                return BTreeMap::new();
            }
            // A worker may omit the optional commitment to fit the probe limit.
            if binding.rules != peer.rules {
                binding.rules = display_rules(&binding.rules);
            }
        }
    }
    agreed.retain(|_, binding| binding_consistent(binding));
    agreed
}

fn binding_consistent(binding: &ReviewedBinding) -> bool {
    let Some(routes) = binding.rules["request_policy"]["routes"].as_array() else {
        return false;
    };
    if routes.is_empty() {
        return false;
    }
    let mut mutation = false;
    for route in routes {
        match route["effect"].as_str() {
            Some("read") => {}
            Some("write") if binding.pin.privilege != FunctionConnectionPrivilege::Read => {
                mutation = true
            }
            Some("destructive")
                if binding.pin.privilege == FunctionConnectionPrivilege::Destructive =>
            {
                mutation = true
            }
            _ => return false,
        }
    }
    mutation == binding.pin.permits_mutation
}

pub fn check_bindings(
    execution: &FunctionExecutionPin,
    current: &BTreeMap<String, ReviewedBinding>,
) -> bool {
    execution
        .connections
        .iter()
        .all(|(name, wanted)| current.get(name).is_some_and(|live| &live.pin == wanted))
}

/// Private comparison commitments belong only to immutable publication history.
pub fn display_rules(rules: &serde_json::Value) -> serde_json::Value {
    let mut public = rules.clone();
    if let Some(object) = public.as_object_mut() {
        object.remove("_comparison");
    }
    public
}

/// A saved review or target may predate negotiation, in either direction.
/// The caller must still compare the exact connection pin.
pub fn same_rules(saved: &serde_json::Value, live: &serde_json::Value) -> bool {
    saved == live || display_rules(saved) == display_rules(live)
}

pub fn webhook_binding_allowed(binding: &ReviewedBinding) -> bool {
    binding.pin.privilege != FunctionConnectionPrivilege::Destructive
        && binding_consistent(binding)
        && binding.rules["request_policy"]["routes"]
            .as_array()
            .is_some_and(|routes| routes.iter().all(|route| route["effect"] != "destructive"))
}

pub fn test_binding(binding: &ReviewedBinding) -> bool {
    binding.pin.privilege == FunctionConnectionPrivilege::Read && !binding.pin.permits_mutation
}

/// Private draft lease payload. API result reads never serialize this record.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftFunctionTest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub function_name: Option<String>,
    pub id: String,
    pub actor: runbook_model::UserId,
    /// Opaque auth session primary key, never the browser cookie or token.
    pub session_id: String,
    pub auth_user_id: String,
    pub request_fingerprint: String,
    pub source: String,
    pub code_digest: String,
    pub draft_digest: String,
    pub inputs: serde_json::Value,
    pub contract: runbook_spec::functions::FunctionContract,
    pub execution: FunctionExecutionPin,
    pub policy_revision: u64,
    pub created_at_ms: i64,
    pub expires_at_ms: i64,
    pub allocation_ms: i64,
    pub excluded_connections: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct DraftTestState {
    pub request_fingerprint: String,
    pub code_digest: String,
    pub excluded_connections: Vec<String>,
    pub claim: Option<DraftTestClaim>,
    pub outcome: Option<serde_json::Value>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct DraftTestClaim {
    pub worker: RunnerId,
    pub binding: runbook_model::ClaimRef,
    pub deadline_ms: i64,
}

pub enum DraftTestUpdate {
    Claim(DraftTestClaim),
    Finish(DraftTestClaim, serde_json::Value),
}

/// Runner failure codes safe to retain in a draft result. These include startup
/// errors that cannot be emitted by the function's process protocol.
pub fn known_test_failure(code: &str) -> bool {
    matches!(
        code,
        "transient"
            | "timeout"
            | "invalid_output"
            | "invalid_input"
            | "execution_failed"
            | "blocked"
            | "artifact_digest_mismatch"
            | "capability_mismatch"
            | "policy_denied"
            | "process_exit"
            | "output_limit"
            | "redaction_failed"
            | "environment_unavailable"
            | "environment_retired"
            | "runtime_mismatch"
            | "quota_exhausted"
            | "connection_unavailable"
            | "sandbox_unavailable"
            | "artifact_unavailable"
            | "vault_unavailable"
            | "sandbox_lost"
            | "output_redacted"
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use runbook_model::{RunnerGroupView, RunnerInstallStatus, function::FunctionRunnerCapability};

    #[test]
    fn draft_failures_distinguish_connection_and_sandbox_errors() {
        assert!(known_test_failure("connection_unavailable"));
        assert!(known_test_failure("sandbox_unavailable"));
        for code in [
            "artifact_unavailable",
            "vault_unavailable",
            "sandbox_lost",
            "output_redacted",
        ] {
            assert!(known_test_failure(code), "{code}");
        }
        assert!(!known_test_failure(
            "connection_unavailable: arbitrary response"
        ));
    }

    fn fixture() -> (RunnerStatusView, ProjectId, FunctionEnvironmentRelease) {
        let project: ProjectId = format!("prj_{:026}", 1).parse().unwrap();
        let group: runbook_model::RunnerGroupId = format!("rg_{:026}", 1).parse().unwrap();
        let release = FunctionEnvironmentRelease {
            pin: FunctionEnvironmentPin {
                environment_id: "builtin-node26".into(),
                environment_version: 1,
                profile: RuntimeProfile::Node26,
                release: "26.0.0".into(),
                image_digest: format!("sha256:{}", "a".repeat(64)),
            },
            name: "node@26".into(),
            status: FunctionImageStatus::Available,
            replacement: None,
            removal_at: None,
            is_default: true,
        };
        let registry = RunnerStatusView {
            status: RunnerInstallStatus::Online,
            groups: vec![RunnerGroupView {
                kind: RunnerKind::Native,
                id: group.clone(),
                name: "default".into(),
                all_projects: false,
                projects: vec![project.clone()],
            }],
            runners: vec![RunnerView {
                function_error: None,
                id: format!("rn_{:026}", 1).parse().unwrap(),
                kind: RunnerKind::Native,
                name: "native worker".into(),
                group_id: group,
                version: "0.2.4".into(),
                status: "ready".into(),
                running: 0,
                capacity: 1,
                decision_contract: None,
                sandbox_isolation: None,
                last_heartbeat_at: Some(100_000),
                function_seen_at: Some(100_000),
                function_inactive_since: None,
                function_catalog_since: Some(30_000),
                functions: Some(FunctionRunnerCapability {
                    invocation_protocol_version: None,
                    protocol_version: 1,
                    environments: vec![release.pin.clone()],
                    catalog: vec![release.clone()],
                    bindings: Default::default(),
                }),
            }],
            ..crate::runners::no_install()
        };
        (registry, project, release)
    }

    #[test]
    fn optional_commitment_requires_consensus_but_does_not_invalidate_review() {
        let (mut registry, project, _) = fixture();
        let group = registry.groups[0].id.clone();
        let binding: ReviewedBinding = serde_json::from_value(serde_json::json!({
            "pin": {"connection_id":"c","fingerprint":"a".repeat(64),"privilege":"read","permits_mutation":false},
            "rules":{"request_policy":{"routes":[{"effect":"read"}]},"_comparison":{"version":1}}
        })).unwrap();
        registry.runners[0]
            .functions
            .as_mut()
            .unwrap()
            .bindings
            .insert(
                project.clone(),
                BTreeMap::from([("lookup".to_owned(), binding.clone())]),
            );
        let mut second = registry.runners[0].clone();
        second.id = format!("rn_{:026}", 2).parse().unwrap();
        registry.runners.push(second);
        let catalog = |registry: &RunnerStatusView| {
            group_bindings(registry, &project, group.as_str(), 100_000)
        };
        assert_eq!(catalog(&registry)["lookup"], binding);
        let plain = display_rules(&binding.rules);
        registry.runners[1]
            .functions
            .as_mut()
            .unwrap()
            .bindings
            .get_mut(&project)
            .unwrap()
            .get_mut("lookup")
            .unwrap()
            .rules = plain.clone();
        let live = catalog(&registry);
        assert_eq!(live["lookup"].rules, plain);
        assert!(webhook_binding_allowed(&live["lookup"]));
        assert!(same_rules(&binding.rules, &live["lookup"].rules));
        assert!(same_rules(&plain, &binding.rules));
        registry.runners.reverse();
        assert_eq!(catalog(&registry), live);
        registry.runners[0]
            .functions
            .as_mut()
            .unwrap()
            .bindings
            .get_mut(&project)
            .unwrap()
            .get_mut("lookup")
            .unwrap()
            .pin
            .fingerprint = "b".repeat(64);
        assert!(catalog(&registry).is_empty());
    }

    #[test]
    fn only_recent_claim_and_probe_can_restore_the_owner() {
        let (registry, project, release) = fixture();
        let pin = FunctionExecutionPin {
            group_id: registry.groups[0].id.to_string(),
            environment_name: None,
            environment: release.pin,
            connections: BTreeMap::new(),
        };
        let owner = registry.runners[0].id.clone();
        let admitted = |mut view: RunnerStatusView, at, now| {
            count_claim_heartbeat(&mut view, &owner, at, now);
            check_worker(&view, &project, &owner, &pin, now).is_ok()
        };
        assert!(admitted(registry.clone(), 219_999, 220_000));
        assert!(!admitted(registry.clone(), 120_000, 220_000));
        assert!(!admitted(registry.clone(), 699_999, 700_000));
        let mut offline = registry.clone();
        offline.runners[0].status = "offline".into();
        assert!(check_worker(&offline, &project, &owner, &pin, 100_001).is_err());
        assert!(admitted(offline.clone(), 219_999, 220_000));
        assert!(admitted(offline.clone(), 99_999, 110_000));
        assert!(!admitted(offline.clone(), 120_000, 220_000));
        assert!(!admitted(offline.clone(), 699_999, 700_000));
        assert!(!admitted(offline, 220_001, 220_000));
        let mut absent = registry;
        absent.runners[0].functions = None;
        assert!(!admitted(absent, 219_999, 220_000));
    }

    #[test]
    fn removed_builtin_requires_a_live_catalog_without_the_pin() {
        let (mut registry, _, mut release) = fixture();
        release.pin.environment_id = "builtin:node".into();
        let pin = FunctionExecutionPin {
            group_id: registry.groups[0].id.to_string(),
            environment_name: None,
            environment: release.pin.clone(),
            connections: BTreeMap::new(),
        };
        registry.runners[0].function_catalog_since = Some(99_000);
        assert!(!builtin_removed(&registry, &pin, 160_000));
        registry.runners[0].function_catalog_since = Some(30_000);
        assert!(builtin_removed(&registry, &pin, 100_001));
        assert!(!builtin_removed(&registry, &pin, 220_000));
        let mut other = registry.runners[0].clone();
        other.id = format!("rn_{:026}", 2).parse().unwrap();
        release.status = FunctionImageStatus::Missing;
        other.functions.as_mut().unwrap().catalog.push(release);
        other.status = "offline".into();
        registry.runners.push(other);
        assert!(!builtin_removed(&registry, &pin, 100_001));
        registry.runners[1].function_inactive_since = Some(-500_000);
        assert!(builtin_removed(&registry, &pin, 100_001));
        registry.runners[1].function_inactive_since = None;
        registry.runners[1].last_heartbeat_at = Some(-500_000);
        assert!(builtin_removed(&registry, &pin, 100_001));
        registry.runners[1].status = "ready".into();
        registry.runners[1].last_heartbeat_at = Some(0);
        assert!(!builtin_removed(&registry, &pin, 100_001));
        registry.runners[1].last_heartbeat_at = Some(100_000);
        assert!(!builtin_removed(&registry, &pin, 100_001));
        registry.runners[1]
            .functions
            .as_mut()
            .unwrap()
            .environments
            .push(pin.environment.clone());
        assert!(!builtin_removed(&registry, &pin, 100_001));
    }

    #[test]
    fn distinguish_absent_offline_incompatible_missing_and_retired() {
        let (mut registry, project, release) = fixture();
        let group = registry.groups[0].id.to_string();
        let resolve = |registry: &RunnerStatusView, group: Option<&str>, now| {
            resolve_environment(registry, &project, group, RuntimeProfile::Node26, None, now)
        };
        assert_eq!(
            resolve(&registry, None, 100_001),
            Err(Unavailable::AttachGroup)
        );
        assert_eq!(
            resolve(&registry, Some(&group), 190_001),
            Err(Unavailable::ReconnectGroup)
        );
        assert_eq!(resolve(&registry, Some(&group), 100_001), Ok(release));
        let mut legacy = registry.clone();
        legacy.runners[0].version = "0.2.3".into();
        legacy.runners[0].functions = None;
        legacy.runners[0].last_heartbeat_at = Some(300_000);
        assert_eq!(
            resolve(&legacy, Some(&group), 300_001),
            Err(Unavailable::UpgradeRunner)
        );
        legacy.runners[0].version = "0.3.2".into();
        let reason = resolve(&legacy, Some(&group), 300_001).unwrap_err();
        assert_eq!(reason.action(), "check_function_probe");
        assert!(reason.message().contains("successful function probe"));
        legacy.runners[0].function_error = Some(runbook_model::FunctionProbeError::Bindings);
        let reason = resolve(&legacy, Some(&group), 300_001).unwrap_err();
        assert_eq!(reason.action(), "reduce_function_bindings");
        assert!(reason.message().contains("100 bindings per project"));
        registry.runners[0]
            .functions
            .as_mut()
            .unwrap()
            .protocol_version = 2;
        assert_eq!(
            resolve(&registry, Some(&group), 100_001),
            Err(Unavailable::UpgradeRunner)
        );
        let cap = registry.runners[0].functions.as_mut().unwrap();
        cap.protocol_version = 1;
        cap.environments.clear();
        assert_eq!(
            resolve(&registry, Some(&group), 100_001),
            Err(Unavailable::InstallImage)
        );
        registry.runners[0].functions.as_mut().unwrap().catalog[0].status =
            FunctionImageStatus::Retired;
        assert_eq!(
            resolve(&registry, Some(&group), 100_001),
            Err(Unavailable::RetiredImage)
        );
    }

    #[test]
    fn newer_environment_head_never_falls_back_to_old_runtime() {
        let (mut registry, project, mut release) = fixture();
        let group = registry.groups[0].id.to_string();
        let cap = registry.runners[0].functions.as_mut().unwrap();
        cap.catalog[0].name = "tools".into();
        release.name = "tools".into();
        release.pin.environment_version += 1;
        release.pin.release = "26.1.0".into();
        cap.catalog.push(release.clone());
        let resolve = |registry: &RunnerStatusView| {
            resolve_environment(
                registry,
                &project,
                Some(&group),
                RuntimeProfile::Node26,
                Some("tools"),
                100_001,
            )
        };
        assert_eq!(resolve(&registry), Err(Unavailable::InstallImage));
        registry.runners[0]
            .functions
            .as_mut()
            .unwrap()
            .environments
            .push(release.pin.clone());
        assert_eq!(resolve(&registry), Ok(release));
    }
}
