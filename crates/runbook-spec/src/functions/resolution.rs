use super::*;
use crate::ir::{Node, NodeKind, NormalizedRunbook, Task};

/// One immutable library version and the validated syntax profiles that accept it.
/// A catalog lists current heads, or staged candidates for an atomic Git batch.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct FunctionLibraryEntry {
    pub name: String,
    pub reference: Option<String>,
    pub family: RuntimeFamily,
    pub version: FunctionVersionPin,
    pub contract: FunctionContract,
    pub profiles: BTreeSet<RuntimeProfile>,
}

/// Inputs for draft checking and publication compilation. A draft needs catalog
/// contract facts to check library steps and may supply source and validators
/// for editor syntax diagnostics. Publication also requires one reviewed
/// execution pin per function node and syntax validation of its exact bytes.
#[derive(Default)]
pub struct FunctionCompileOptions<'a> {
    pub library: &'a [FunctionLibraryEntry],
    pub defaults: RuntimeDefaults,
    /// Authorized bytes by immutable version digest, fetched by the caller.
    pub library_sources: Option<&'a BTreeMap<String, String>>,
    pub validator: Option<&'a dyn SyntaxValidator>,
    /// Presence selects publication mode. Keys are stable runbook node IDs.
    pub reviewed: Option<&'a BTreeMap<String, FunctionExecutionPin>>,
    /// Non-secret rule projections by node ID and connection name, for future reviews.
    pub binding_rules: Option<&'a BTreeMap<String, BTreeMap<String, serde_json::Value>>>,
}

/// Resolve by canonical uploaded provenance first, then by a unique basename.
/// The caller locates the returned diagnostic at the declaration's YAML path.
pub fn resolve_function_reference<'a>(
    latest: &'a [FunctionLibraryEntry],
    reference: &str,
) -> Result<&'a FunctionLibraryEntry, Diagnostic> {
    let invalid = || {
        error(
            "spec.function_path",
            "",
            format!("Invalid function reference '{reference}'."),
        )
    };
    let (path, name, family) = function_path(reference).ok_or_else(invalid)?;
    let mut exact = latest.iter().filter(|entry| {
        entry
            .reference
            .as_deref()
            .and_then(function_path)
            .is_some_and(|(other, _, _)| path == other)
    });
    let found = if let Some(entry) = exact.next() {
        Some((entry, exact.next().is_some()))
    } else {
        let mut names = latest.iter().filter(|entry| entry.name == name);
        names.next().map(|entry| (entry, names.next().is_some()))
    };
    let entry = match found {
        Some((entry, false)) => entry,
        Some((_, true)) => {
            return Err(error(
                "spec.function_ambiguous",
                "",
                format!("Multiple project functions match '{reference}'."),
            ));
        }
        None => {
            return Err(error(
                "spec.function_unresolved",
                "",
                format!("No project function matches '{reference}'."),
            ));
        }
    };
    if entry.family != family {
        return Err(error(
            "spec.function_runtime_family",
            "",
            format!("The function matching '{reference}' has a different source language."),
        ));
    }
    Ok(entry)
}

type SyntaxCache =
    BTreeMap<(RuntimeProfile, Option<String>, String, bool), Result<SyntaxCheck, SyntaxError>>;

pub(crate) fn resolve(
    ir: &mut NormalizedRunbook,
    options: &FunctionCompileOptions<'_>,
) -> Result<(), Vec<Diagnostic>> {
    let mut errors = Vec::new();
    let mut entries = BTreeMap::new();
    let mut contract_sizes = BTreeMap::new();
    // All declarations are validated, including declared but unused aliases.
    for (alias, reference) in &ir.functions {
        match resolve_function_reference(options.library, reference) {
            Ok(entry) => {
                if let Some(size) = contract_size(&entry.contract) {
                    entries.insert(alias.as_str(), entry);
                    contract_sizes.insert(alias.as_str(), size);
                } else {
                    errors.push(error(
                        "spec.invalid_schema",
                        &format!("/spec/functions/{}", alias.replace('~', "~0").replace('/', "~1")),
                        "The stored function contract is invalid or exceeds the library source limit.",
                    ));
                }
            }
            Err(mut e) => {
                e.path = format!(
                    "/spec/functions/{}",
                    alias.replace('~', "~0").replace('/', "~1")
                );
                errors.push(e);
            }
        }
    }
    if !errors.is_empty() {
        return Err(errors);
    }
    let dominated = options
        .reviewed
        .map(|_| crate::policy::destructive_reach::dominated_tasks(ir));
    let mut used_pins = 0;
    let mut expanded_bytes = 0;
    let mut syntax = BTreeMap::new();
    let mut visit = |node: &mut Node| {
        let NodeKind::Task(task) = &mut node.kind else {
            return;
        };
        let Some(step) = task.function.as_mut() else {
            return;
        };
        if let FunctionSource::Library { alias, .. } = &step.source {
            expanded_bytes += contract_sizes[alias.as_str()];
            if expanded_bytes > crate::MAX_SNAPSHOT_BYTES {
                errors.push(error(
                    "spec.snapshot_limit",
                    &node.source_path,
                    "Expanded library contracts exceed the snapshot limit.",
                ));
                return;
            }
        }
        let published = options.reviewed.and_then(|pins| pins.get(&node.id));
        if options.reviewed.is_some() && published.is_none() {
            errors.push(error(
                "spec.function_runner_unavailable",
                &format!("{}/run", node.source_path),
                "Attach an eligible native runner serving the reviewed runtime and Environment.",
            ));
            // Static validation still runs on this step.
        }
        used_pins += usize::from(published.is_some());
        let explicit_outputs = ir
            .source_json
            .pointer(&format!("{}/outputs", node.source_path))
            .is_some();
        let context = StepResolution {
            options,
            entries: &entries,
            pin: published,
            path: &node.source_path,
            explicit_outputs,
            has_dominating_approval: dominated
                .as_ref()
                .and_then(|tasks| tasks.get(&node.source_path))
                .copied()
                .unwrap_or(false),
        };
        if let Err(e) = resolve_step(
            step,
            &mut task.outputs,
            task.destructive,
            task.idempotency_key.is_some(),
            &context,
            &mut syntax,
        ) {
            errors.push(e);
        } else if let Some(pin) = published
            && let Some(rules) = options.binding_rules.and_then(|rules| rules.get(&node.id))
        {
            if !rules.keys().eq(pin.connections.keys()) {
                errors.push(error(
                    "spec.function_review_pin",
                    &format!("{}/connections", node.source_path),
                    "The reviewed connection rules do not match the pinned bindings.",
                ));
            } else {
                step.binding_rules = rules.clone();
            }
        }
    };
    crate::agents::for_each_node(&mut ir.steps, &mut visit);
    crate::agents::for_each_node(&mut ir.finally, &mut visit);
    if options.reviewed.is_some_and(|pins| pins.len() != used_pins) {
        errors.push(error(
            "spec.function_review_pin",
            "/spec/steps",
            "A reviewed pin names a non-function node.",
        ));
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

struct StepResolution<'a> {
    options: &'a FunctionCompileOptions<'a>,
    entries: &'a BTreeMap<&'a str, &'a FunctionLibraryEntry>,
    pin: Option<&'a FunctionExecutionPin>,
    path: &'a str,
    explicit_outputs: bool,
    has_dominating_approval: bool,
}

fn resolve_step(
    step: &mut FunctionStep,
    outputs: &mut DataSchema,
    destructive: bool,
    keyed: bool,
    context: &StepResolution<'_>,
    syntax: &mut SyntaxCache,
) -> Result<(), Diagnostic> {
    let StepResolution {
        options,
        entries,
        pin,
        path,
        explicit_outputs,
        has_dominating_approval,
    } = *context;
    let diagnostic = |code, field, message| error(code, &format!("{path}/{field}"), message);
    let selected = step.runtime.select(options.defaults).ok_or_else(|| {
        diagnostic(
            "spec.function_runtime",
            "run/runtime",
            "The configured default must match the function language.",
        )
    })?;
    if let Some(pin) = pin
        && (pin.environment.profile != selected || !valid_execution(step, pin))
    {
        return Err(diagnostic(
            "spec.function_review_pin",
            "environment",
            "The reviewed group, runtime, Environment or bindings do not match the function step.",
        ));
    }
    let (digest, source, contract) = match &mut step.source {
        FunctionSource::Inline { script, digest } => (digest.as_str(), Some(script.as_str()), None),
        FunctionSource::Library { alias, version } => {
            let entry = entries[alias.as_str()];
            if step
                .inputs
                .as_ref()
                .is_some_and(|inputs| inputs != &entry.contract.inputs)
            {
                return Err(diagnostic(
                    "spec.function_contract_mismatch",
                    "run/inputs",
                    "Inputs must exactly match the library contract.",
                ));
            }
            // Tracking is local to the calling step. Validate every other
            // output constraint against the pinned library contract.
            let mut contract_outputs = entry.contract.outputs.clone();
            if explicit_outputs
                && let (
                    crate::DataType::Object {
                        properties: expected,
                    },
                    crate::DataType::Object {
                        properties: declared,
                    },
                ) = (&mut contract_outputs.kind, &outputs.kind)
            {
                for (name, schema) in expected {
                    schema.metric = declared.get(name).and_then(|d| d.metric.clone());
                }
            }
            if explicit_outputs && *outputs != contract_outputs {
                return Err(diagnostic(
                    "spec.function_contract_mismatch",
                    "outputs",
                    "Outputs must exactly match the library contract.",
                ));
            }
            if !valid_connections(&entry.contract.connections)
                || !step
                    .connections
                    .iter()
                    .all(|name| entry.contract.connections.contains(name))
            {
                return Err(diagnostic(
                    "spec.function_connections",
                    "connections",
                    "Select only connections allowed by the library contract.",
                ));
            }
            if !entry.profiles.contains(&selected) {
                return Err(diagnostic(
                    "spec.function_runtime_incompatible",
                    "run/runtime",
                    "The library version was not validated for the selected runtime profile.",
                ));
            }
            if !valid_version(&entry.version) {
                return Err(diagnostic(
                    "spec.function_review_pin",
                    "run/function",
                    "The function version has an invalid identity or digest.",
                ));
            }
            step.inputs = Some(entry.contract.inputs.clone());
            *outputs = contract_outputs;
            *version = Some(entry.version.clone());
            let source = options
                .library_sources
                .and_then(|sources| sources.get(&entry.version.digest))
                .map(String::as_str);
            if let Some(source) = source
                && (source.len() > MAX_LIBRARY_SOURCE_BYTES
                    || source_digest(source) != entry.version.digest)
            {
                return Err(diagnostic(
                    "spec.function_source_mismatch",
                    "run/function",
                    "The version source does not match its recorded digest.",
                ));
            }
            (entry.version.digest.as_str(), source, Some(&entry.contract))
        }
    };
    let field = if contract.is_none() {
        "run/script"
    } else {
        "run/function"
    };
    match (source, options.validator) {
        (Some(source), Some(validator)) => {
            let release = pin.map(|pin| pin.environment.release.as_str());
            let extract = contract.is_some() && selected.family() == RuntimeFamily::Python;
            let checked = syntax
                .entry((
                    selected,
                    release.map(str::to_owned),
                    digest.to_owned(),
                    extract,
                ))
                .or_insert_with(|| validator.check(selected, release, source, extract))
                .as_ref()
                .map_err(|e| e.diagnostic(&format!("{path}/{field}")))?;
            if let Some(contract) = contract {
                let parsed = if extract {
                    python_contract(checked.clone())
                } else {
                    parse_typescript_contract(source)
                }
                .map_err(|mut e| {
                    e.path = format!("{path}/{field}");
                    e
                })?;
                if *contract != parsed {
                    return Err(diagnostic(
                        "spec.function_contract_mismatch",
                        field,
                        "The library bytes and stored contract disagree.",
                    ));
                }
            }
        }
        _ if options.reviewed.is_some() => {
            return Err(diagnostic(
                "spec.function_validator_unavailable",
                field,
                "Publication needs exact source bytes and a configured syntax validator.",
            ));
        }
        _ => {}
    }
    if let Some(pin) = pin {
        if pin.connections.values().any(|conn| conn.permits_mutation) && !keyed {
            return Err(diagnostic(
                "spec.operation_key_required",
                "idempotency_key",
                "Function steps that can mutate external state require an operation key.",
            ));
        }
        if pin
            .connections
            .values()
            .any(|conn| conn.privilege == FunctionConnectionPrivilege::Destructive)
            && !destructive
        {
            return Err(diagnostic(
                "spec.function_destructive_required",
                "destructive",
                "This connection requires destructive: true and qualifying approval.",
            ));
        }
        if destructive && !has_dominating_approval {
            return Err(diagnostic(
                "spec.destructive_needs_approval",
                "destructive",
                "A person's approving decision must precede this destructive function on every path.",
            ));
        }
        step.execution = Some(pin.clone());
    }
    Ok(())
}

fn contract_size(contract: &FunctionContract) -> Option<usize> {
    let inputs = crate::admission::project_source(&contract.inputs).ok()?;
    let outputs = crate::admission::project_source(&contract.outputs).ok()?;
    let max = 6 * MAX_LIBRARY_SOURCE_BYTES;
    let input_bytes = crate::size::measure(&inputs, max, 128).ok()?;
    let output_bytes = crate::size::measure(&outputs, max, 128).ok()?;
    // Quote/escape expansion can make canonical JSON longer than its YAML.
    let size = input_bytes + output_bytes;
    (size <= max).then_some(size)
}

fn valid_version(version: &FunctionVersionPin) -> bool {
    valid_name(&version.function_id) && version.version > 0 && digest_is_valid(&version.digest)
}

fn valid_execution(step: &FunctionStep, pin: &FunctionExecutionPin) -> bool {
    let env = &pin.environment;
    valid_name(&pin.group_id)
        && valid_name(&env.environment_id)
        && env.environment_version > 0
        && env.profile.family() == step.runtime.family()
        && match step.runtime {
            RuntimeSelector::Profile(profile) => env.profile == profile,
            RuntimeSelector::Family(_) => true,
        }
        && env.profile.accepts_release(&env.release)
        && env
            .image_digest
            .strip_prefix("sha256:")
            .is_some_and(digest_is_valid)
        && pin.environment_name == step.environment
        && pin.connections.len() == step.connections.len()
        && step
            .connections
            .iter()
            .all(|name| pin.connections.contains_key(name))
        && pin.connections.values().all(|binding| {
            valid_name(&binding.connection_id)
                && digest_is_valid(&binding.fingerprint)
                && !(binding.permits_mutation
                    && binding.privilege == FunctionConnectionPrivilege::Read)
        })
}

/// Stored function IR is validated without a mutable catalog or interpreter.
pub(crate) fn valid_stored_step(task: &Task) -> bool {
    let Some(step) = &task.function else {
        return true;
    };
    let Some(pin) = &step.execution else {
        return false;
    };
    let valid_source = match &step.source {
        FunctionSource::Inline { script, digest } => {
            script.len() <= MAX_INLINE_SOURCE_BYTES && source_digest(script) == *digest
        }
        FunctionSource::Library { version, .. } => version.as_ref().is_some_and(valid_version),
    };
    step.inputs.is_some()
        && valid_source
        && step.connections.len() <= MAX_FUNCTION_CONNECTIONS
        && valid_execution(step, pin)
        && (step.binding_rules.is_empty() || step.binding_rules.keys().eq(pin.connections.keys()))
        && task.agent_target.is_none()
        && task.connections.is_none()
        && pin.connections.values().all(|binding| {
            (!binding.permits_mutation || task.idempotency_key.is_some())
                && (binding.privilege != FunctionConnectionPrivilege::Destructive
                    || task.destructive)
        })
}
