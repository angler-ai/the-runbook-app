//! Immutable compiler boundary; publication policy is a separate validation pass.
use crate::{DataSchema, Diagnostic, Spec, ir::NormalizedRunbook};
use runbook_model::{TeamId, UserId};
use std::collections::BTreeMap;

pub const MAX_COMPILE_CONTEXT_BYTES: usize = 1_048_576;
/// A `spec.skills` path that leaves the project folder. Drafts with it are
/// not saved either: Git sync cannot write such a path.
pub const SKILL_PATH: &str = "spec.skill_path";
pub const MAX_SNAPSHOT_BYTES: usize = 64 * 1024 * 1024;
#[derive(Debug)]
pub struct CompileContext {
    pub expression_profile: String,
    pub skills: BTreeMap<String, [u8; 32]>,
    pub users: BTreeMap<String, UserId>,
    pub teams: BTreeMap<String, TeamId>,
    pub project_variables: DataSchema,
    /// LANG4: callable runbook versions by [`crate::calls::call_key`].
    pub runbooks: BTreeMap<String, crate::ir::CallResolution>,
    /// R0-3: the project's agent directory by agent name. `None` compiles
    /// without one (offline validation, the browser editor): agent names
    /// stay unresolved and unchecked, and such a result never publishes.
    pub agents: Option<BTreeMap<String, runbook_model::AgentDirectoryEntry>>,
    /// R0-3: the project's default agent, applied to agent steps that name
    /// none (publish records the resolution).
    pub default_agent: Option<String>,
}
impl Default for CompileContext {
    fn default() -> Self {
        Self {
            expression_profile: runbook_expr::PROFILE.into(),
            skills: BTreeMap::new(),
            users: BTreeMap::new(),
            teams: BTreeMap::new(),
            project_variables: crate::parse_declarations(&serde_json::json!({}))
                .expect("empty declarations"),
            runbooks: BTreeMap::new(),
            agents: None,
            default_agent: None,
        }
    }
}
/// Checked immutable data, created only by compile or restore.
///
/// ```compile_fail
/// fn mutate(compiled: &mut runbook_spec::CompiledRunbook) {
///     compiled.ir().steps.clear();
/// }
/// ```
/// ```compile_fail
/// let _: runbook_spec::CompiledRunbook = serde_json::from_str("{}").unwrap();
/// ```
#[derive(Debug)]
pub struct CompiledRunbook {
    ir: NormalizedRunbook,
    hash: [u8; 32],
    worst_case_step_runs: u64,
    snapshot: Vec<u8>,
    bindings: crate::bindings::Bindings,
    project_variables: DataSchema,
    scopes: crate::scopes::CheckedScopes,
    warnings: Vec<Diagnostic>,
}
impl CompiledRunbook {
    pub fn skill_hashes(&self) -> &BTreeMap<String, [u8; 32]> {
        &self.bindings.skills
    }
    pub fn users(&self) -> &BTreeMap<String, UserId> {
        &self.bindings.users
    }
    pub fn teams(&self) -> &BTreeMap<String, TeamId> {
        &self.bindings.teams
    }
    pub fn project_variables(&self) -> &DataSchema {
        &self.project_variables
    }
    pub fn checked_value(&self, path: &str) -> Option<&crate::CheckedValue> {
        self.scopes.value_at(path)
    }
    pub fn checked_site(&self, index: usize) -> Option<crate::CheckedSite<'_>> {
        self.scopes.site(index)
    }
    pub fn environment(&self) -> &runbook_expr::TypeEnv {
        self.scopes.base_environment()
    }
    pub fn checked_sites(&self) -> impl Iterator<Item = crate::scopes::CheckedSite<'_>> {
        self.scopes.sites()
    }
    pub fn initialization_order(&self) -> &[String] {
        self.scopes.initialization_order()
    }
    /// The publish-time limits a version published before them may pass,
    /// checked when a new run (or a call's child) starts on it: at most 256
    /// outputs with or without a `report` (CF13b). A restored version past
    /// them still loads, so its existing runs keep working.
    pub fn admit_new_run(&self) -> Result<(), Vec<Diagnostic>> {
        if self.ir.function_feature_tasks().next().is_some() || !self.ir.functions.is_empty() {
            return Err(error("spec.function_admission_required"));
        }
        crate::scopes::outputs_limit(&self.ir).map_err(|e| vec![e])
    }
    /// Static admission for a function-aware core. The caller remains
    /// responsible for edition, live runner, policy, claim and receipt gates.
    pub fn admit_function_run(&self) -> Result<(), Vec<Diagnostic>> {
        if self.snapshot.is_empty() {
            return Err(error("spec.function_review_required"));
        }
        crate::scopes::outputs_limit(&self.ir).map_err(|e| vec![e])
    }
    pub fn warnings(&self) -> &[Diagnostic] {
        &self.warnings
    }
    pub fn ir(&self) -> &NormalizedRunbook {
        &self.ir
    }
    pub fn hash(&self) -> &[u8; 32] {
        &self.hash
    }
    pub fn worst_case_step_runs(&self) -> u64 {
        self.worst_case_step_runs
    }
    /// LANG4: what a runbook calling this version needs to know about it.
    pub fn call_resolution(
        &self,
        runbook_id: &str,
        version_id: &str,
        version: u32,
    ) -> crate::ir::CallResolution {
        let mut resolution = crate::calls::resolution(&self.ir, runbook_id, version_id, version);
        for (name, kind) in &mut resolution.outputs {
            if let Some(value) = self.checked_value(&format!(
                "/spec/outputs/{}",
                name.replace('~', "~0").replace('/', "~1")
            )) {
                *kind = crate::calls::output_kind(self, value);
            }
        }
        resolution
    }
    pub fn snapshot_bytes(&self) -> &[u8] {
        &self.snapshot
    }
}
fn error(code: &str) -> Vec<Diagnostic> {
    vec![Diagnostic {
        code: code.into(),
        message: None,
        path: String::new(),
        line: 0,
        column: 0,
    }]
}
fn limits() -> crate::wire::Limits {
    crate::wire::Limits {
        bytes: MAX_SNAPSHOT_BYTES,
        values: 2_000_000,
        depth: 512,
    }
}
fn pins<'a>(
    bindings: &'a crate::bindings::Bindings,
    project: &'a DataSchema,
) -> crate::semantic::SelectedPins<'a> {
    crate::semantic::SelectedPins {
        skills: &bindings.skills,
        users: &bindings.users,
        teams: &bindings.teams,
        project_variables: project,
    }
}
fn finish(
    mut ir: NormalizedRunbook,
    bindings: crate::bindings::Bindings,
    project_variables: DataSchema,
    spans: &BTreeMap<String, crate::SourceSpan>,
    expected: Option<([u8; 32], u64)>,
    emit_snapshot: bool,
) -> Result<CompiledRunbook, Vec<Diagnostic>> {
    let scopes = crate::scopes::check(&ir, spans, &project_variables).map_err(|e| vec![e])?;
    for t in &mut ir.triggers.slack {
        t.environments = scopes.slack.clone();
    }
    let worst_case_step_runs = crate::estimate_step_runs(&ir).map_err(|e| vec![e])?;
    let hash = crate::semantic::hash(&ir, &pins(&bindings, &project_variables));
    if let Some((claimed_hash, claimed_budget)) = expected {
        if hash != claimed_hash {
            return Err(error("spec.snapshot_hash_mismatch"));
        }
        if worst_case_step_runs != claimed_budget {
            return Err(error("spec.snapshot_budget_mismatch"));
        }
    }
    let snapshot = if emit_snapshot {
        crate::snapshot::encode(
            crate::snapshot::SnapshotRef {
                ir: &ir,
                bindings: &bindings,
                project_variables: &project_variables,
                hash,
                worst_case_step_runs,
            },
            limits(),
        )
        .map_err(|_| error("spec.snapshot_limit"))?
    } else {
        Vec::new()
    };
    Ok(CompiledRunbook {
        ir,
        hash,
        worst_case_step_runs,
        snapshot,
        bindings,
        project_variables,
        scopes,
        warnings: vec![],
    })
}
/// Compile immutable typed semantics. A6 publication policy remains a separate
/// validation pass; this function performs no lookup I/O or runtime evaluation.
pub fn compile(spec: &Spec, context: &CompileContext) -> Result<CompiledRunbook, Vec<Diagnostic>> {
    compile_inner(spec, context, None)
}

/// Drive the shared language compiler in either draft or reviewed mode.
/// Drafts with function features have no executable snapshot. Core authorizes
/// publication separately and fences the reviewed facts before promotion.
pub fn compile_with_functions(
    spec: &Spec,
    context: &CompileContext,
    options: &crate::functions::FunctionCompileOptions<'_>,
) -> Result<CompiledRunbook, Vec<Diagnostic>> {
    compile_inner(spec, context, Some(options))
}

/// Publish-time only, like the output cap: a version published before this
/// check still restores and runs.
fn skill_paths(ir: &NormalizedRunbook, spec: &Spec) -> Result<(), Vec<Diagnostic>> {
    let errors: Vec<_> = ir
        .skills
        .iter()
        .filter(|(_, reference)| {
            !reference.starts_with("skill://")
                && crate::functions::project_path(reference).is_none()
        })
        .map(|(alias, reference)| {
            let mut found = error(SKILL_PATH).remove(0);
            found.path = format!(
                "/spec/skills/{}",
                alias.replace('~', "~0").replace('/', "~1")
            );
            found.message = Some(format!(
                "The skill path {reference:?} must stay inside the project folder. Use a path such as ./skills/{}, without .. parts.",
                reference
                    .rsplit('/')
                    .find(|part| !matches!(*part, "" | "." | ".."))
                    .unwrap_or("my-skill")
            ));
            crate::scopes::locate(found, &spec.source_spans)
        })
        .collect();
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors)
    }
}

fn compile_inner(
    spec: &Spec,
    context: &CompileContext,
    options: Option<&crate::functions::FunctionCompileOptions<'_>>,
) -> Result<CompiledRunbook, Vec<Diagnostic>> {
    if context.expression_profile != runbook_expr::PROFILE {
        return Err(error("spec.unsupported_profile"));
    }
    let mut ir = crate::normalize(spec)?;
    skill_paths(&ir, spec)?;
    let feature_path = spec.function_feature_path();
    if let Some(path) = &feature_path {
        let Some(options) = options else {
            let mut errors = error("spec.function_review_required");
            errors[0].path = path.clone();
            return Err(vec![crate::scopes::locate(
                errors.pop().expect("one diagnostic"),
                &spec.source_spans,
            )]);
        };
        crate::functions::resolve(&mut ir, options).map_err(|errors| {
            errors
                .into_iter()
                .map(|e| {
                    if e.line == 0 {
                        crate::scopes::locate(e, &spec.source_spans)
                    } else {
                        e
                    }
                })
                .collect::<Vec<_>>()
        })?;
    }
    // Publish-time only (CF13b): `restore` keeps admitting a version
    // published before the cap; a new run on one is refused instead
    // (`CompiledRunbook::admit_new_run`).
    crate::scopes::outputs_limit(&ir)
        .map_err(|e| vec![crate::scopes::locate(e, &spec.source_spans)])?;
    crate::calls::resolve(&mut ir, &context.runbooks)?;
    if let Some(agents) = &context.agents {
        crate::agents::resolve(&mut ir, agents, context.default_agent.as_deref()).map_err(
            |errors| {
                errors
                    .into_iter()
                    .map(|e| crate::scopes::locate(e, &spec.source_spans))
                    .collect::<Vec<_>>()
            },
        )?;
    }
    let bindings = crate::bindings::select(
        &ir,
        &crate::bindings::Catalog {
            skills: &context.skills,
            users: &context.users,
            teams: &context.teams,
        },
    )
    .map_err(|e| vec![e])?;
    crate::context::admit(&bindings, &context.project_variables)?;
    crate::admission::project_source(&context.project_variables)?;
    let mut compiled = finish(
        ir,
        bindings,
        context.project_variables.clone(),
        &spec.source_spans,
        None,
        feature_path.is_none() || options.is_some_and(|options| options.reviewed.is_some()),
    )?;
    let locate = |e| crate::scopes::locate(e, &spec.source_spans);
    compiled.warnings = crate::agents::check_model_expressions(&compiled, context.agents.as_ref())
        .map_err(|errors| errors.into_iter().map(locate).collect::<Vec<_>>())?
        .into_iter()
        .map(locate)
        .collect();
    let authoring = crate::warnings::authoring_warnings(&compiled);
    compiled.warnings.extend(authoring.into_iter().map(locate));
    Ok(compiled)
}
fn decode_snapshot(bytes: &[u8]) -> Result<crate::snapshot::UnvalidatedSnapshot, Vec<Diagnostic>> {
    if bytes.len() > MAX_SNAPSHOT_BYTES {
        return Err(error("spec.snapshot_limit"));
    }
    crate::snapshot::decode(bytes, limits()).map_err(|e| {
        error(if e == crate::wire::Error::Limit {
            "spec.snapshot_limit"
        } else {
            "spec.invalid_snapshot"
        })
    })
}

/// Decode a catalog snapshot for reach comparison only. Legacy pins can be
/// absent, so callers must verify the catalog digest and classify missing facts
/// conservatively. This does not produce executable or publishable IR.
pub fn publication_baseline(
    bytes: &[u8],
    expected_hash: &[u8; 32],
) -> Result<NormalizedRunbook, Vec<Diagnostic>> {
    let stored = decode_snapshot(bytes)?;
    if &stored.hash != expected_hash {
        return Err(error("spec.snapshot_pins_mismatch"));
    }
    Ok(stored.ir)
}

/// Restore checked semantics using only pinned facts. The stored hash is checked
/// for consistency, not authenticity; callers verify the expected catalog hash.
pub fn restore(bytes: &[u8]) -> Result<CompiledRunbook, Vec<Diagnostic>> {
    let stored = decode_snapshot(bytes)?;
    crate::context::admit(&stored.bindings, &stored.project_variables)?;
    crate::admission::project_source(&stored.project_variables)?;
    let ir = crate::admission::validate_ir(stored.ir)?;
    // Rebuild the target lookup from pinned references, never a live catalog.
    let mut targets = BTreeMap::new();
    for (reference, hash) in &stored.bindings.skills {
        let target = if reference.starts_with("skill://") {
            reference
        } else {
            ir.skills
                .get(reference)
                .ok_or_else(|| error("spec.snapshot_pins_mismatch"))?
        };
        if let Some(old) = targets.insert(target.clone(), *hash)
            && old != *hash
        {
            return Err(error("spec.snapshot_pins_mismatch"));
        }
    }
    let selected = crate::bindings::select(
        &ir,
        &crate::bindings::Catalog {
            skills: &targets,
            users: &stored.bindings.users,
            teams: &stored.bindings.teams,
        },
    )
    .map_err(|e| vec![e])?;
    if selected != stored.bindings {
        return Err(error("spec.snapshot_pins_mismatch"));
    }
    finish(
        ir,
        selected,
        stored.project_variables,
        &BTreeMap::new(),
        Some((stored.hash, stored.worst_case_step_runs)),
        true,
    )
}

#[cfg(test)]
#[path = "compile/tests.rs"]
mod tests;
