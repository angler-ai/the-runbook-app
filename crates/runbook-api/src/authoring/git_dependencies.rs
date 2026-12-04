use super::*;
use base64::{Engine, engine::general_purpose::STANDARD};
use runbook_core::{
    function_admission::{self, Unavailable},
    function_store::{
        FunctionOrigin, FunctionPolicy, FunctionStore, FunctionUpload, prepare_function_version,
    },
    git_sync::{GitDependencies, GitSkillUpload, validate_intake_size},
    skills::{SkillFile, build_bundle},
};
use runbook_model::function::{FunctionExecutionPin, FunctionVersionPin};
use runbook_spec::functions::{
    FunctionCompileOptions, FunctionLibraryEntry, function_path, source_digest,
};
use serde::Deserialize;
use std::cell::RefCell;

#[derive(Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
enum Dependency {
    Function {
        path: String,
        digest: String,
        source: String,
    },
    Skill {
        path: String,
        digest: String,
        files: Vec<SkillUploadFile>,
    },
}

/// A prepared dependency manifest contains no changes to catalog heads. It
/// can be passed into the same short transaction as the whole Git folder.
pub(super) struct Planning {
    pub dependencies: GitDependencies,
    pub blockers: RefCell<Vec<Value>>,
    library: Vec<FunctionLibraryEntry>,
    sources: BTreeMap<String, String>,
    policy: FunctionPolicy,
    now: i64,
}

pub(super) async fn prepare(
    r: &Request,
    b: &SyncRequest,
    dependencies: Option<&Value>,
    store: &impl AuthoringStore,
    actor: &Principal,
    now: i64,
) -> Result<Option<Planning>, Error> {
    let has_functions = b
        .files
        .iter()
        .any(|file| crate::function_edition::source_uses_functions(&file.source));
    let Some(dependencies) = dependencies else {
        if has_functions {
            return Err(error(r, 422, "git_sync.function_manifest_required"));
        }
        return Ok(None);
    };
    let files: Vec<Dependency> = parse(r, dependencies)?;
    let batch: GitBatchId = parse_id(r, &format!("gsb_{}", r.new_id))?;
    let functions = store.functions().ok_or_else(|| {
        crate::function_edition::unsupported(
            &r.request_id,
            "Function steps and Git dependency uploads",
        )
    })?;
    let policy = functions
        .function_policy()
        .await
        .map_err(|e| store_error(r, e))?;
    let function_heads = functions
        .function_heads()
        .await
        .map_err(|e| store_error(r, e))?;
    let skill_heads = store
        .catalog()
        .latest_skills()
        .await
        .map_err(|e| store_error(r, e))?;
    let mut staged = GitDependencies {
        function_policy_revision: has_functions.then_some(policy.revision),
        runtime_review: has_functions,
        ..Default::default()
    };
    let mut library = Vec::new();
    let mut sources = BTreeMap::new();
    let mut blockers = Vec::new();
    if has_functions && !policy.enabled {
        blockers.push(json!({"code":"function.beta_disabled","message":"Enable the function beta in project settings."}));
    }
    let invalid = || error(r, 422, "git_sync.invalid_dependency");
    let principal = match actor {
        Principal::Human { user_id } => ActorRef::Human {
            user_id: user_id.clone(),
        },
        _ => ActorRef::Agent {
            principal_id: principal_key(actor.clone()),
            session_id: format!("git:{}", r.new_id),
            name: "Git sync".into(),
            model: None,
            service_attribution: None,
        },
    };
    validate_intake_size(
        b.files.len()
            + files
                .iter()
                .map(|f| match f {
                    Dependency::Function { .. } => 1,
                    Dependency::Skill { files, .. } => files.len(),
                })
                .sum::<usize>(),
        0,
        b.files.iter().map(|f| f.source.len()),
    )
    .map_err(|e| git_sync::git_error_response(r, e))?;
    for dependency in files {
        match dependency {
            Dependency::Function {
                path,
                digest,
                source,
            } => {
                let (canonical, name, family) = function_path(&path).ok_or_else(invalid)?;
                if canonical != path
                    || digest != source_digest(&source)
                    || staged.functions.contains_key(&path)
                {
                    return Err(invalid());
                }
                let code = source.clone();
                let (contract, profiles) = functions::validation::run(r, move |validator| {
                    runbook_spec::functions::validate_library(family, &code, validator)
                })
                .await?
                .map_err(|errors| {
                    path_errors(r, &path, runbook_spec::authoring::wire_diagnostics(errors))
                })?;
                let head = function_heads.iter().find(|v| v.entry.name == name);
                let expected_head = head.map(|v| v.entry.version.clone());
                let candidate = FunctionUpload {
                    entry: FunctionLibraryEntry {
                        name: name.into(),
                        reference: Some(path.clone()),
                        family,
                        contract,
                        profiles,
                        version: FunctionVersionPin {
                            function_id: expected_head
                                .as_ref()
                                .map(|p| p.function_id.clone())
                                .unwrap_or_else(|| {
                                    format!("fn_{}_{}", r.new_id, staged.functions.len())
                                }),
                            version: expected_head
                                .as_ref()
                                .map_or(1, |p| p.version.saturating_add(1)),
                            digest: digest.clone(),
                        },
                    },
                    expected_head,
                    source: source.clone(),
                    author: principal.clone(),
                    origin: FunctionOrigin::Git {
                        batch_id: batch.clone(),
                        commit: b.commit_sha.clone(),
                    },
                };
                let mut projected = prepare_function_version(&candidate, head, now)
                    .map_err(|e| store_error(r, e))?
                    .entry;
                // The local Git path is the candidate's provenance even if
                // the exact bytes already have a library head.
                projected.reference = Some(path.clone());
                library.push(projected);
                sources.insert(digest, source);
                staged.functions.insert(path, candidate);
            }
            Dependency::Skill {
                path,
                digest,
                files,
            } => {
                if staged.skills.contains_key(&path) || path.starts_with("./") {
                    return Err(invalid());
                }
                let files = files
                    .into_iter()
                    .map(|file| {
                        let content = STANDARD.decode(&file.content).map_err(|_| invalid())?;
                        Ok(SkillFile {
                            path: file.path,
                            content,
                        })
                    })
                    .collect::<Result<Vec<_>, Error>>()?;
                let bundle = build_bundle(&files, GIT_SYNC_MAX_SOURCE_BYTES as u64)
                    .map_err(|e| error(r, 422, e.code()))?;
                if digest != hex(&bundle.hash) {
                    return Err(invalid());
                }
                let expected_head = skill_heads
                    .iter()
                    .find(|v| v.name == bundle.name)
                    .map(|v| v.hash);
                staged.skills.insert(
                    path.clone(),
                    GitSkillUpload {
                        expected_head,
                        version: SkillVersion {
                            name: bundle.name,
                            description: bundle.description,
                            hash: bundle.hash,
                            manifest: bundle.manifest,
                            provenance: SkillProvenance {
                                reference: Some(path),
                                label: "Git".into(),
                            },
                        },
                        files: files
                            .into_iter()
                            .map(|file| (file.path, file.content))
                            .collect(),
                    },
                );
            }
        }
    }
    validate_intake_size(
        b.files.len() + staged.sizes().count(),
        0,
        staged
            .sizes()
            .chain(b.files.iter().map(|file| file.source.len())),
    )
    .map_err(|e| git_sync::git_error_response(r, e))?;
    staged
        .manifest_digest()
        .map_err(|e| git_sync::git_error_response(r, e))?;
    let mut referenced = std::collections::BTreeSet::new();
    for file in &b.files {
        if let Ok(spec) = runbook_spec::parse(&file.source) {
            for reference in spec
                .function_references()
                .into_iter()
                .flat_map(|m| m.values())
                .filter_map(Value::as_str)
            {
                let (path, _, _) = function_path(reference).ok_or_else(invalid)?;
                if !staged.functions.contains_key(path) {
                    return Err(path_errors(
                        r,
                        &file.path,
                        vec![Diagnostic {
                            code: "git_sync.function_manifest_required".into(),
                            path: "/spec/functions".into(),
                            message: format!("Missing submitted function file {path}."),
                            line: None,
                            column: None,
                        }],
                    ));
                }
                referenced.insert(path.to_owned());
            }
        }
    }
    if referenced.len() != staged.functions.len() {
        return Err(invalid());
    }
    Ok(Some(Planning {
        dependencies: staged,
        policy,
        now,
        library,
        sources,
        blockers: RefCell::new(blockers),
    }))
}

/// Translate exact proposal file edits into the same canonical input Git sync
/// uses after checkout. CI remains authoritative for protected-branch bytes.
pub(super) fn proposal_manifest(
    r: &Request,
    source: &str,
    yaml_path: &str,
    attachments: &[GitProposalDependency],
) -> Result<Value, Error> {
    let invalid = || error(r, 422, "git_sync.invalid_dependency");
    validate_intake_size(1 + attachments.len(), 0, [source.len()])
        .map_err(|e| git_sync::git_error_response(r, e))?;
    let spec = runbook_spec::parse(source).map_err(|errors| {
        diagnostics_error(r, runbook_spec::authoring::wire_diagnostics(errors))
    })?;
    let functions = spec
        .function_references()
        .into_iter()
        .flat_map(|m| m.values())
        .filter_map(Value::as_str)
        .map(|path| path.strip_prefix("./").unwrap_or(path))
        .collect::<std::collections::BTreeSet<_>>();
    let skills = spec.source_json()["spec"]["skills"]
        .as_object()
        .into_iter()
        .flat_map(|m| m.values())
        .filter_map(Value::as_str)
        .filter(|path| !path.starts_with("skill://"))
        .map(|path| path.strip_prefix("./").unwrap_or(path))
        .collect::<std::collections::BTreeSet<_>>();
    let mut paths = std::collections::BTreeSet::from([yaml_path.to_ascii_lowercase()]);
    let mut manifest = Vec::new();
    let mut bundles: BTreeMap<&str, Vec<SkillFile>> = BTreeMap::new();
    let mut remaining = GIT_SYNC_MAX_SOURCE_BYTES - source.len();
    for attachment in attachments {
        let path = attachment.path.as_str();
        if path.len() > 4096
            || path.contains(['\\', ':', '?', '#', '%'])
            || path.chars().any(char::is_control)
            || path
                .split('/')
                .any(|part| matches!(part, "" | "." | "..") || part.eq_ignore_ascii_case(".git"))
            || !paths.insert(path.to_ascii_lowercase())
            || attachment.base_digest.as_deref().is_some_and(|d| {
                d.len() != 64
                    || !d
                        .bytes()
                        .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
            })
            || attachment.content.len() > remaining.div_ceil(3) * 4
        {
            return Err(invalid());
        }
        let bytes = STANDARD
            .decode(&attachment.content)
            .map_err(|_| invalid())?;
        remaining = remaining.checked_sub(bytes.len()).ok_or_else(invalid)?;
        if functions.contains(path) {
            let body = String::from_utf8(bytes).map_err(|_| invalid())?;
            manifest.push(
                json!({"kind":"function","path":path,"digest":source_digest(&body),"source":body}),
            );
        } else {
            let (dir, file) = skills
                .iter()
                .find_map(|dir| {
                    let file = path.strip_prefix(dir)?.strip_prefix('/')?;
                    Some((*dir, file))
                })
                .ok_or_else(invalid)?;
            bundles.entry(dir).or_default().push(SkillFile {
                path: file.into(),
                content: bytes,
            });
        }
    }
    if paths
        .iter()
        .any(|p| p.match_indices('/').any(|(i, _)| paths.contains(&p[..i])))
    {
        return Err(invalid());
    }
    for (path, files) in bundles {
        let bundle = build_bundle(&files, GIT_SYNC_MAX_SOURCE_BYTES as u64)
            .map_err(|e| error(r, 422, e.code()))?;
        manifest.push(json!({"kind":"skill","path":path,"digest":hex(&bundle.hash),
            "files":files.into_iter().map(|f| json!({"path":f.path,"content":STANDARD.encode(f.content)})).collect::<Vec<_>>() }));
    }
    Ok(json!(manifest))
}

pub(super) fn path_errors(r: &Request, path: &str, errors: Vec<Diagnostic>) -> Error {
    let mut e = error(r, 422, "sync.invalid");
    e.body["files"] = json!([SyncFileErrors {
        path: path.to_owned(),
        errors
    }]);
    e
}

impl Planning {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn compile(
        &self,
        r: &Request,
        file: &SyncFile,
        slug: &str,
        context: runbook_spec::CompileContext,
        version: VersionId,
        registry: Option<&RunnerStatusView>,
        project: &ProjectId,
    ) -> Result<Result<runbook_core::publish::PreparedPublication, Vec<Diagnostic>>, Error> {
        let source = file.source.clone();
        let slug = slug.to_owned();
        let project = project.clone();
        let policy = self.policy.clone();
        let library = self.library.clone();
        let sources = self.sources.clone();
        let registry = registry
            .cloned()
            .unwrap_or_else(runbook_core::runners::no_install);
        let now = self.now;
        let (result, blockers) = functions::validation::run(r, move |validator| {
            let mut blockers = Vec::new();
            let result = (|| {
                let diagnostic = runbook_spec::authoring::wire_diagnostics;
                let spec = runbook_spec::parse(&source).map_err(diagnostic)?;
                let mut options = FunctionCompileOptions {
                    library:&library, library_sources:Some(&sources), validator:Some(validator), defaults:function_admission::runtime_defaults(), ..Default::default()
                };
                let draft = runbook_spec::compile_with_functions(&spec, &context, &options).map_err(diagnostic)?;
                let mut pins = BTreeMap::new();
                let mut binding_rules = BTreeMap::new();
                let bindings = policy.group_id.as_ref().map(|group| {
                    function_admission::group_bindings(&registry, &project, group, now)
                }).unwrap_or_default();
                for (node, task) in draft.ir().function_feature_tasks() {
                    let Some(step) = &task.function else {
                        blockers.push(json!({"code":"spec.keyed_agent_unavailable","path":node.source_path,"message":function_admission::KEYED_AGENT_UNAVAILABLE}));
                        continue;
                    };
                    let resolved = step.runtime.select(function_admission::runtime_defaults()).ok_or(Unavailable::InstallImage)
                        .and_then(|profile| function_admission::resolve_environment(&registry, &project,
                            policy.group_id.as_deref(), profile, step.environment.as_deref(), now));
                    let environment = match resolved {
                        Ok(release) => release.pin,
                        Err(reason) => {
                            blockers.push(json!({"code":reason.code(),"path":node.source_path,"next_action":reason.action(),"message":reason.message()}));
                            continue;
                        }
                    };
                    let mut selected = BTreeMap::new();
                    let mut rules = BTreeMap::new();
                    for connection in &step.connections {
                        if let Some(binding) = bindings.get(connection).filter(|binding| !policy.writes_blocked || !binding.pin.permits_mutation) {
                            selected.insert(connection.clone(), binding.pin.clone());
                            rules.insert(connection.clone(), binding.rules.clone());
                        } else {
                            blockers.push(json!({"code":"function.binding_unavailable","path":node.source_path,"connection":connection,"message":format!("Review and share a compatible binding for {connection}.")}));
                        }
                    }
                    binding_rules.insert(node.id.clone(), rules);
                    pins.insert(node.id.clone(), FunctionExecutionPin {
                        group_id: policy.group_id.clone().expect("resolved group"), environment_name:step.environment.clone(),
                        environment, connections:selected,
                    });
                }
                let compiled = if blockers.is_empty() && policy.enabled {
                    options.reviewed = Some(&pins);
                    options.binding_rules = Some(&binding_rules);
                    runbook_spec::compile_with_functions(&spec, &context, &options).map_err(diagnostic)?
                } else {
                    draft
                };
                let mut prepared = runbook_core::publish::prepare_compiled(&slug, &source, compiled, version)?;
                prepared.function_policy_revision = Some(policy.revision);
                Ok(prepared)
            })();
            (result, blockers)
        }).await?;
        self.blockers
            .borrow_mut()
            .extend(blockers.into_iter().map(|mut blocker| {
                blocker["file"] = json!(file.path);
                blocker
            }));
        Ok(result)
    }
}
