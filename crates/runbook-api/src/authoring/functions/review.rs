use super::*;
use runbook_core::signing::{FUNCTION_REVIEW_TYP, JwtSigner, KeyPurpose, verify};
use runbook_model::function::FunctionEnvironmentRelease;
use runbook_spec::functions::FunctionSource;

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Confirm {
    review_token: String,
}

#[derive(Deserialize, Serialize)]
struct ReviewSeal {
    project: ProjectId,
    org: OrganizationId,
    runbook: RunbookId,
    draft: u64,
    digest: String,
    exp: i64,
}

#[derive(Serialize)]
struct StepReview {
    node: String,
    source_digest: Option<String>,
    version: Option<FunctionVersionPin>,
    inputs: Option<runbook_spec::DataSchema>,
    outputs: runbook_spec::DataSchema,
    execution: Option<FunctionExecutionPin>,
    environment: Option<FunctionEnvironmentRelease>,
    connections: BTreeMap<String, ReviewedBinding>,
}

impl<D: DirectoryOperations, C: CredentialStore, F: AuthoringFactory> AuthoringService<D, C, F> {
    #[allow(clippy::too_many_arguments)]
    pub(super) async fn publish_review<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        directory: &DirectorySnapshot,
        scope: &TenantScope,
        store: &F::Store,
        runbook: &RunbookId,
        policy: &FunctionPolicy,
        principal: Principal,
        now: i64,
    ) -> Result<StoredResponse, Error> {
        let confirm = r.path.ends_with("/confirm");
        let catalog = store.catalog();
        let replay = if confirm {
            let key = r
                .idempotency_key
                .as_deref()
                .filter(|k| !k.trim().is_empty() && k.len() <= 256)
                .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?;
            let replay = RequestReplay {
                principal: principal_key(principal),
                operation: format!("function.publish:{runbook}"),
                key: key.to_owned(),
                payload: json!({"body":r.body,"if_match":r.if_match}),
            };
            let saved = self
                .directory
                .lookup_replay(&directory.org_id, directory.revision, &replay)
                .await
                .map_err(|_| error(r, 503, "storage.unavailable"))?;
            match saved {
                ReplayResult::Applied(answer) => return Ok(answer),
                ReplayResult::KeyReused => {
                    return Err(error(r, 409, "request.idempotency_key_reused"));
                }
                ReplayResult::Conflict => return Err(error(r, 409, "directory.concurrent_change")),
                ReplayResult::Missing => Some(replay),
            }
        } else {
            None
        };
        let record = catalog
            .read_runbook(runbook)
            .await
            .map_err(|e| store_error(r, e))?
            .ok_or_else(|| error(r, 404, "resource.not_found"))?;
        if record.origin == RunbookOrigin::Git {
            return Err(error(r, 409, "runbook.git_managed"));
        }
        let draft = catalog
            .get_draft(runbook)
            .await
            .map_err(|e| store_error(r, e))?
            .ok_or_else(|| error(r, 404, "resource.not_found"))?;
        require_match(r, &draft_etag(&draft), "catalog.draft_conflict")?;
        let reviewed = if confirm {
            let input: Confirm = parse(r, &r.body)?;
            if input.review_token.len() > 4096 {
                return Err(stale(r));
            }
            let keys = backends
                .signing_keys()
                .await
                .map_err(|_| error(r, 503, "signing.unavailable"))?;
            let seal: ReviewSeal = verify(
                &keys.jwks(),
                &input.review_token,
                FUNCTION_REVIEW_TYP,
                now / 1000,
            )
            .map_err(|_| stale(r))?;
            if seal.runbook != *runbook
                || seal.org != scope.org_id
                || seal.project != scope.project_id
                || seal.draft != draft.revision.get()
                || seal.exp <= now / 1000
            {
                return Err(stale(r));
            }
            Some(seal)
        } else {
            if !r.body.is_null() && r.body != json!({}) {
                return Err(error(r, 422, "request.invalid"));
            }
            None
        };
        if !source_uses_functions(&draft.source) {
            return Err(if confirm {
                stale(r)
            } else {
                error(r, 422, "function.review_not_required")
            });
        }
        let context = self
            .compile_context(r, directory, &scope.project_id, store, &draft.source)
            .await?;
        let (library, sources) = validation::library(r, &draft.source, Some(store)).await?;
        let source = draft.source.clone();
        let (context, library, sources, compiled) = validation::run(r, move |validator| {
            let options = FunctionCompileOptions {
                library: &library,
                library_sources: Some(&sources),
                validator: Some(validator),
                defaults: function_admission::runtime_defaults(),
                ..Default::default()
            };
            let result = runbook_spec::parse(&source)
                .and_then(|spec| runbook_spec::compile_with_functions(&spec, &context, &options));
            (context, library, sources, result)
        })
        .await?;
        let compiled = match compiled {
            Ok(value) => value,
            Err(_) if confirm => return Err(stale(r)),
            Err(errors) => {
                return Ok(response(
                    200,
                    json!({
                        "review_token": null, "diagnostics": runbook_spec::authoring::wire_diagnostics(errors),
                        "blockers": [], "functions": [],
                    }),
                ));
            }
        };
        let latest = match store.version_data(runbook, None).await {
            Ok(v) => Some(v),
            Err(StoreError::NotFound) => None,
            Err(e) => return Err(store_error(r, e)),
        };
        let previous = match &latest {
            Some(version) => {
                let bytes = catalog
                    .get(&BlobKey::Shared {
                        hash: version.snapshot_digest,
                    })
                    .await
                    .map_err(|e| store_error(r, e))?;
                Some(
                    runbook_spec::restore(&bytes)
                        .map_err(|_| error(r, 503, "catalog.invalid_snapshot"))?,
                )
            }
            None => None,
        };
        let registry = backends
            .runners()
            .status(&scope.org_id, now)
            .await
            .map_err(|_| error(r, 503, "storage.unavailable"))?;
        let has_bindings = compiled.ir().function_feature_tasks().any(|(_, t)| {
            t.function
                .as_ref()
                .is_some_and(|step| !step.connections.is_empty())
        });
        let bindings = match policy.group_id.as_deref() {
            Some(group)
                if has_bindings
                    && function_admission::group_allows(&registry, &scope.project_id, group) =>
            {
                backends
                    .function_bindings(scope, group)
                    .await
                    .map_err(|e| function_error(r, e))?
            }
            _ => BTreeMap::new(),
        };
        let mut blockers = Vec::new();
        if !policy.enabled {
            blockers.push(json!({"code":"function.beta_disabled","path":"/spec","next_action":"enable_function_beta"}));
        }
        let mut pins = BTreeMap::new();
        let mut binding_rules = BTreeMap::new();
        let mut diffs = Vec::new();
        let mut diagnostics =
            runbook_spec::authoring::wire_diagnostics(runbook_spec::validate_policy(&compiled));
        let store_functions = store
            .functions()
            .ok_or_else(|| error(r, 503, "function.storage_unavailable"))?;
        // One immutable body per digest even when many steps pin it.
        let mut artifacts = sources.clone();
        let mut previous_steps = BTreeMap::new();
        if let Some(previous) = &previous {
            for (node, task) in previous.ir().function_feature_tasks() {
                if let Some(step) = &task.function {
                    let connections = step
                        .execution
                        .iter()
                        .flat_map(|pin| &pin.connections)
                        .map(|(name, pin)| {
                            (
                                name.clone(),
                                ReviewedBinding {
                                    pin: pin.clone(),
                                    rules: step
                                        .binding_rules
                                        .get(name)
                                        .cloned()
                                        .unwrap_or(Value::Null),
                                },
                            )
                        })
                        .collect();
                    let before = describe(node, task, step, None, connections);
                    collect_inline(step, &mut artifacts);
                    if let Some(pin) = &before.version
                        && !artifacts.contains_key(&pin.digest)
                    {
                        let source = store_functions
                            .function_source(pin)
                            .await
                            .map_err(|e| function_error(r, e))?
                            .ok_or_else(|| error(r, 503, "function.source_unavailable"))?;
                        artifacts.insert(pin.digest.clone(), source);
                    }
                    previous_steps.insert(node.id.clone(), before);
                }
            }
        }
        for (node, task) in compiled.ir().function_feature_tasks() {
            let Some(step) = &task.function else {
                // Keyed agent claims remain blocked until the receipt gate can
                // authenticate their complete native agent execution context.
                blockers.push(json!({
                    "path":node.source_path,"code":"spec.keyed_agent_unavailable",
                    "message":function_admission::KEYED_AGENT_UNAVAILABLE,
                }));
                continue;
            };
            let profile = step
                .runtime
                .select(function_admission::runtime_defaults())
                .ok_or_else(|| error(r, 422, "spec.function_runtime"))?;
            let environment = function_admission::resolve_environment(
                &registry,
                &scope.project_id,
                policy.group_id.as_deref(),
                profile,
                step.environment.as_deref(),
                now,
            );
            let mut selected = BTreeMap::new();
            for name in &step.connections {
                match bindings.get(name) {
                    Some(binding) => {
                        if policy.writes_blocked && binding.pin.permits_mutation {
                            blockers.push(json!({"path":format!("{}/connections", node.source_path),"code":"function.writes_blocked"}));
                        }
                        selected.insert(name.clone(), binding.clone());
                    }
                    None => blockers
                        .push(json!({"path":format!("{}/connections", node.source_path),
                        "code":"function.binding_unavailable","connection": name})),
                }
            }
            collect_inline(step, &mut artifacts);
            let mut after = describe(
                node,
                task,
                step,
                environment.as_ref().ok().cloned(),
                selected,
            );
            match environment {
                Ok(release) => {
                    let execution = FunctionExecutionPin {
                        group_id: policy.group_id.clone().expect("resolved group"),
                        environment_name: step.environment.clone(),
                        environment: release.pin,
                        connections: after
                            .connections
                            .iter()
                            .map(|(name, binding)| (name.clone(), binding.pin.clone()))
                            .collect(),
                    };
                    if execution.connections.len() == step.connections.len() {
                        binding_rules.insert(
                            node.id.clone(),
                            after
                                .connections
                                .iter()
                                .map(|(name, binding)| (name.clone(), binding.rules.clone()))
                                .collect(),
                        );
                        pins.insert(node.id.clone(), execution.clone());
                        after.execution = Some(execution);
                    }
                }
                Err(reason) => {
                    blockers.push(json!({"path":format!("{}/run",node.source_path),
                    "code":reason.code(),"message":reason.message(),"next_action":reason.action()}))
                }
            };
            diffs.push(json!({"before":previous_steps.remove(&node.id),"after":after}));
        }
        diffs.extend(
            previous_steps
                .into_values()
                .map(|before| json!({"before":before,"after":null})),
        );
        if !blockers.is_empty() || !diagnostics.is_empty() {
            if confirm {
                // Preserve the specific admission diagnostic when only availability
                // changed; all other invalidated reviews must be prepared again.
                if let Some((blocker, code)) = blockers.iter().find_map(|blocker| {
                    let code = blocker["code"].as_str()?;
                    matches!(
                        code,
                        "spec.function_runner_unavailable" | "spec.function_image_retired"
                    )
                    .then_some((blocker, code))
                }) {
                    let mut problem = error(r, 422, code);
                    problem.body["detail"] = blocker["message"].clone();
                    problem.body["next_action"] = blocker["next_action"].clone();
                    return Err(problem);
                }
                return Err(stale(r));
            }
            return Ok(response(
                200,
                json!({"review_token":null,"diagnostics":diagnostics,"blockers":blockers,"functions":diffs,"artifacts":artifacts}),
            ));
        }
        let heads = runbook_spec::parse(&draft.source)
            .ok()
            .and_then(|spec| spec.function_references().cloned())
            .into_iter()
            .flatten()
            .filter_map(|(_, reference)| {
                Some(
                    runbook_spec::functions::resolve_function_reference(
                        &library,
                        reference.as_str()?,
                    )
                    .ok()?
                    .version
                    .clone(),
                )
            })
            .collect::<Vec<_>>();
        let previous_version = latest.as_ref().map(|version| version.version_id.clone());
        let source = draft.source.clone();
        let slug = record.slug;
        let version_id: VersionId = parse_id(r, &format!("rbv_{}", r.new_id))?;
        let publication = validation::run(r, move |validator| {
            let options = FunctionCompileOptions {
                library: &library,
                library_sources: Some(&sources),
                validator: Some(validator),
                defaults: function_admission::runtime_defaults(),
                reviewed: Some(&pins),
                binding_rules: Some(&binding_rules),
            };
            let compiled = runbook_spec::parse(&source)
                .and_then(|spec| runbook_spec::compile_with_functions(&spec, &context, &options))
                .map_err(runbook_spec::authoring::wire_diagnostics)?;
            runbook_core::publish::prepare_compiled(&slug, &source, compiled, version_id)
        })
        .await?;
        let mut publication = match publication {
            Ok(p) => p,
            Err(_) if confirm => return Err(stale(r)),
            Err(errors) => {
                diagnostics.extend(errors);
                return Ok(response(
                    200,
                    json!({"review_token":null,"diagnostics":diagnostics,"blockers":blockers,"functions":diffs,"artifacts":artifacts}),
                ));
            }
        };
        let digest = hex(&fingerprint(&json!({
            "policy":policy.revision, "snapshot":hex(&publication.snapshot_digest),
            "before_version":previous_version, "heads":heads, "functions":diffs,
        })));
        if let Some(reviewed) = reviewed {
            if digest != reviewed.digest {
                return Err(stale(r));
            }
            publication.function_policy_revision = Some(policy.revision);
            publication.function_review = Some(runbook_core::publish::FunctionReviewFence {
                previous_version,
                heads,
            });
            catalog
                .put(
                    BlobKey::Shared {
                        hash: publication.snapshot_digest,
                    },
                    &publication.snapshot,
                )
                .await
                .map_err(|e| store_error(r, e))?;
            return store
                .commit_authoring(
                    directory.revision,
                    replay,
                    AuthoringCommand::Publish {
                        runbook_id: runbook.clone(),
                        revision: draft.revision.get(),
                        prepared: Box::new(publication),
                    },
                )
                .await
                .map_err(|e| function_error(r, e));
        }
        let keys = backends
            .signing_keys()
            .await
            .map_err(|_| error(r, 503, "signing.unavailable"))?;
        let token = keys
            .sign(
                KeyPurpose::UserAssertion,
                FUNCTION_REVIEW_TYP,
                &ReviewSeal {
                    project: scope.project_id.clone(),
                    org: scope.org_id.clone(),
                    runbook: runbook.clone(),
                    draft: draft.revision.get(),
                    digest,
                    exp: now / 1000 + 900,
                },
            )
            .map_err(|_| error(r, 503, "signing.unavailable"))?;
        Ok(StoredResponse {
            status: 200,
            etag: Some(draft_etag(&draft)),
            body: json!({"review_token":token,"diagnostics": diagnostics,"blockers":blockers,
                "warnings":publication.warnings,"functions":diffs,"artifacts":artifacts}),
        })
    }
}

fn stale(r: &Request) -> Error {
    error(r, 409, "function.review_stale")
}

fn describe(
    node: &runbook_spec::ir::Node,
    task: &runbook_spec::ir::Task,
    step: &runbook_spec::functions::FunctionStep,
    environment: Option<FunctionEnvironmentRelease>,
    connections: BTreeMap<String, ReviewedBinding>,
) -> StepReview {
    let (source_digest, version) = match &step.source {
        FunctionSource::Inline { digest, .. } => (Some(digest.clone()), None),
        FunctionSource::Library { version, .. } => (
            version.as_ref().map(|pin| pin.digest.clone()),
            version.clone(),
        ),
    };
    StepReview {
        node: node.id.clone(),
        source_digest,
        version,
        inputs: step.inputs.clone(),
        outputs: task.outputs.clone(),
        execution: step.execution.clone(),
        environment,
        connections,
    }
}

fn collect_inline(
    step: &runbook_spec::functions::FunctionStep,
    artifacts: &mut BTreeMap<String, String>,
) {
    if let FunctionSource::Inline { script, digest } = &step.source {
        artifacts
            .entry(digest.clone())
            .or_insert_with(|| script.clone());
    }
}
