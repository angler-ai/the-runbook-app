use super::*;
use runbook_core::{
    publish::PreparedPublication,
    publish_proposals::*,
    publish_reach::{CLASSIFIER_VERSION, classify},
    signing::{FUNCTION_REVIEW_TYP, JwtSigner, KeyPurpose, verify},
};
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
    credential: SubmitterCredential,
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
    #[serde(serialize_with = "review_connections")]
    connections: BTreeMap<String, ReviewedBinding>,
}

fn review_connections<S: serde::Serializer>(
    connections: &BTreeMap<String, ReviewedBinding>,
    serializer: S,
) -> Result<S::Ok, S::Error> {
    let mut display = connections.clone();
    for binding in display.values_mut() {
        binding.rules = function_admission::display_rules(&binding.rules);
    }
    display.serialize(serializer)
}

pub(super) struct ReviewedPublication {
    pub intent: PublishIntent,
    pub publication: PreparedPublication,
    pub review: Value,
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
        record: &CredentialRecord,
        now: i64,
        origin: &str,
    ) -> Result<StoredResponse, Error> {
        let confirm = r.path.ends_with("/confirm");
        let credential = proposals::credential(r, record)?;

        let replay = if confirm {
            proposals::require_publisher(r, record, directory, &scope.project_id, policy)?;
            if r.is_browser_session() {
                proposals::require_browser_mfa(r, directory, now, false)?;
            }
            let replay = proposals::replay(r, &credential, format!("function.publish:{runbook}"))?;
            if let Some(saved) = self.publish_replay(r, directory, &replay).await? {
                return Ok(saved);
            }
            Some(replay)
        } else {
            None
        };

        if !confirm && !r.body.is_null() && r.body != json!({}) {
            return Err(error(r, 422, "request.invalid"));
        }
        let seal = if confirm {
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
                || seal.credential != credential
                || seal.exp <= now / 1000
            {
                return Err(stale(r));
            }
            Some(seal)
        } else {
            None
        };
        let reviewed = self
            .prepare_publication(
                backends,
                r,
                directory,
                scope,
                store,
                runbook,
                policy,
                record,
                credential.clone(),
                now,
                seal.as_ref().map(|seal| seal.draft),
                None,
            )
            .await?;
        let ReviewedPublication {
            intent,
            publication,
            mut review,
        } = match reviewed {
            Ok(reviewed) => reviewed,
            Err(blocked) if !confirm => return Ok(blocked),
            Err(blocked) => return Err(blocked_review(r, &blocked)),
        };
        if let Some(seal) = seal {
            if intent.review_digest != seal.digest {
                return Err(stale(r));
            }
            catalog_snapshot(r, store, &publication).await?;
            let proposal = (review["disposition"] == "proposal").then(|| {
                let id = format!("pp_{}", r.new_id);
                let url = format!(
                    "{}/p/{}/publish-proposals/{id}",
                    origin.trim_end_matches('/'),
                    scope.project_id
                );
                (id, url)
            });
            let candidates = slack_candidate(runbook, &publication.source)
                .into_iter()
                .collect::<Vec<_>>();
            let command = PublishCommand::Confirm {
                intent: Box::new(intent),
                prepared: Box::new(publication),
                proposal,
                review,
            };
            let result = store
                .commit_authoring(
                    directory.revision,
                    replay,
                    AuthoringCommand::PublishReview(Box::new(command)),
                )
                .await;
            if matches!(
                result,
                Err(StoreError::InvalidBatch("slack_app.unavailable"))
            ) {
                return Err(slack_unavailable(r, store, &candidates, record, directory, now).await);
            }
            if matches!(
                result,
                Err(StoreError::InvalidBatch("slack_trigger.overlap"))
            ) {
                return Err(slack_overlap(r, store, &candidates, record, directory, now).await);
            }
            return result
                .map_err(|e| proposals::publish_error(r, e))
                .and_then(|answer| proposals::decision_response(r, answer));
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
                    draft: intent.draft_revision,
                    digest: intent.review_digest,
                    credential,
                    exp: now / 1000 + 900,
                },
            )
            .map_err(|_| error(r, 503, "signing.unavailable"))?;
        review["review_token"] = json!(token);
        Ok(StoredResponse {
            status: 200,
            etag: Some(format!("\"draft-{runbook}-{}\"", intent.draft_revision)),
            body: review,
        })
    }

    #[allow(clippy::too_many_arguments)]
    pub(super) async fn prepare_publication<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
        directory: &DirectorySnapshot,
        scope: &TenantScope,
        store: &F::Store,
        runbook: &RunbookId,
        policy: &FunctionPolicy,
        submitting: &CredentialRecord,
        credential: SubmitterCredential,
        now: i64,
        expected_revision: Option<u64>,
        reviewed_snapshot: Option<[u8; 32]>,
    ) -> Result<Result<ReviewedPublication, StoredResponse>, Error> {
        let catalog = store.catalog();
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
        if !r.path.contains("/publish-proposals/") {
            require_match(r, &draft_etag(&draft), "catalog.draft_conflict")?;
        }
        if expected_revision.is_some_and(|revision| revision != draft.revision.get()) {
            return Err(stale(r));
        }
        self.publication_format(r, &draft.source)?;
        if !source_uses_functions(&draft.source) {
            return Err(if expected_revision.is_some() {
                stale(r)
            } else {
                error(r, 422, "function.review_not_required")
            });
        }
        if !r.path.ends_with("/test-runs")
            && (!matches!(credential, SubmitterCredential::Browser { .. })
                || expected_revision.is_some())
        {
            proposals::require_publisher(r, submitting, directory, &scope.project_id, policy)?;
        }
        if !r.path.contains("/publish-proposals/") && !r.is_browser_session() {
            backends
                .rate_limit(
                    &format!("publish-review:{}:{}", scope.org_id, credential.key()),
                    60_000,
                    30,
                )
                .await
                .map_err(|limit| match limit {
                    crate::backends::Limited::Retry(seconds) => proposals::rate_limited(r, seconds),
                    crate::backends::Limited::Unavailable => error(r, 503, "storage.unavailable"),
                })?;
        }
        let latest = match store.version_data(runbook, None).await {
            Ok(v) => Some(v),
            Err(StoreError::NotFound) => None,
            Err(e) => return Err(store_error(r, e)),
        };
        let previous_version = latest.as_ref().map(|version| version.version_id.clone());
        let blocked = |mut body: Value| {
            body["review_token"] = Value::Null;
            body["draft_revision"] = json!(draft.revision);
            body["base_version_id"] = json!(previous_version);
            body["classification"] = Value::Null;
            body["reasons"] = json!([]);
            body["disposition"] = json!("blocked");
            Ok(Err(response(200, body)))
        };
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
            Err(errors) => {
                return blocked(json!({
                    "diagnostics": runbook_spec::authoring::wire_diagnostics(errors),
                    "blockers": [], "functions": [], "artifacts": {}, "warnings": [],
                }));
            }
        };
        let previous = match &latest {
            Some(version) => {
                let bytes = catalog
                    .get(&BlobKey::Shared {
                        hash: version.snapshot_digest,
                    })
                    .await
                    .map_err(|e| store_error(r, e))?;
                if <[u8; 32]>::from(Sha256::digest(&bytes)) != version.snapshot_digest {
                    return Err(error(r, 503, "catalog.invalid_snapshot"));
                }
                Some(
                    runbook_spec::publication_baseline(&bytes, &version.semantic_hash)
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
        let mut bindings = match policy.group_id.as_deref() {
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
        // A heartbeat may negotiate private comparison metadata between
        // submission and approval. Preserve the reviewed bytes only for the
        // same live pin and public rules. The full digest must still match.
        if let Some(hash) = reviewed_snapshot.filter(|_| !bindings.is_empty()) {
            let bytes = catalog
                .get(&BlobKey::Shared { hash })
                .await
                .map_err(|e| store_error(r, e))?;
            if <[u8; 32]>::from(Sha256::digest(&bytes)) != hash {
                return Err(error(r, 503, "catalog.invalid_snapshot"));
            }
            let saved = runbook_spec::restore(&bytes)
                .map_err(|_| error(r, 503, "catalog.invalid_snapshot"))?;
            for (_, task) in saved.ir().function_feature_tasks() {
                let Some(step) = &task.function else { continue };
                for (name, rules) in &step.binding_rules {
                    if let Some(live) = bindings.get_mut(name)
                        && step
                            .execution
                            .as_ref()
                            .and_then(|pin| pin.connections.get(name))
                            == Some(&live.pin)
                        && function_admission::same_rules(rules, &live.rules)
                    {
                        live.rules = rules.clone();
                    }
                }
            }
        }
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
            for (node, task) in previous.function_feature_tasks() {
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
                    None => blockers.push(json!({
                        "path": format!("{}/connections", node.source_path),
                        "code": "function.binding_unavailable",
                        "connection": name,
                        "step_id": node.id,
                        "message": format!(
                            "Step {} needs connection {name}. Check its name and share it with this project on the selected runner group.",
                            node.id
                        ),
                    })),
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
            return blocked(json!({"diagnostics":diagnostics,"blockers":blockers,
                "functions":diffs,"artifacts":artifacts,"warnings":[]}));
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
            let exact = latest.as_ref().is_some_and(|version| {
                version.source == source && &version.semantic_hash == compiled.hash()
            });
            let reach = classify(previous.as_ref(), compiled.ir(), exact);
            runbook_core::publish::prepare_compiled(&slug, &source, compiled, version_id).map(
                |publication| {
                    (
                        publication,
                        reach,
                        exact,
                        slug,
                        latest.map(|version| version.source),
                    )
                },
            )
        })
        .await?;
        let (mut publication, (classification, reasons), exact, slug, previous_source) =
            match publication {
                Ok(p) => p,
                Err(errors) => {
                    diagnostics.extend(errors);
                    return blocked(json!({"diagnostics":diagnostics,"blockers":blockers,
                    "functions":diffs,"artifacts":artifacts,"warnings":[]}));
                }
            };
        let publish_policy = store
            .publish_policy()
            .await
            .map_err(|e| store_error(r, e))?;
        let disposition = if matches!(credential, SubmitterCredential::Browser { .. })
            || publish_policy.agent_publish.direct(classification, exact)
        {
            "direct"
        } else {
            "proposal"
        };
        // Execution pins carry the release and image identity. The catalog
        // presentation can change while an identical pin remains admissible.
        let mut sealed_diffs = diffs.clone();
        for diff in &mut sealed_diffs {
            if let Some(after) = diff["after"].as_object_mut() {
                after.remove("environment");
            }
        }
        let digest = hex(&fingerprint(&json!({
            "function_policy":policy.revision, "publish_policy":publish_policy.revision,
            "classifier":CLASSIFIER_VERSION, "classification":classification,"reasons":reasons,
            "snapshot":hex(&publication.snapshot_digest), "before_version":previous_version,
            "heads":heads, "functions":sealed_diffs,
        })));
        let intent = PublishIntent {
            runbook_id: runbook.clone(),
            runbook_slug: slug,
            draft_revision: draft.revision.get(),
            base_version_id: previous_version.clone(),
            publish_policy_revision: publish_policy.revision,
            function_policy_revision: policy.revision,
            classifier_version: CLASSIFIER_VERSION,
            mode: publish_policy.agent_publish,
            classification,
            review_digest: digest,
            snapshot_digest: publication.snapshot_digest,
            proposer: submitting.principal.clone(),
            oauth_proof: match &r.credential {
                Some(Credential::Session(session)) if session.scopes.is_some() => session
                    .mfa_verified_at
                    .zip(session.mfa_method)
                    .map(|(verified_at, method)| OAuthProof {
                        verified_at,
                        method: serde_json::to_value(method)
                            .expect("MFA method serializes")
                            .as_str()
                            .expect("MFA method has a string label")
                            .to_owned(),
                    }),
                _ => None,
            },
            credential,
        };
        publication.function_policy_revision = Some(policy.revision);
        publication.function_review = Some(runbook_core::publish::FunctionReviewFence {
            previous_version: previous_version.clone(),
            heads,
        });
        let mut review = json!({
            "draft_revision":draft.revision,"base_version_id":previous_version,
            "classification":classification,"reasons":reasons,"disposition":disposition,
            "diagnostics":diagnostics,"blockers":blockers,"warnings":publication.warnings,
            "functions":diffs,"artifacts":artifacts,
        });
        if disposition == "proposal" && expected_revision.is_some() {
            review["before_source"] = json!(previous_source);
            review["after_source"] = json!(publication.source);
        }
        Ok(Ok(ReviewedPublication {
            intent,
            publication,
            review,
        }))
    }
}

pub(super) async fn catalog_snapshot(
    r: &Request,
    store: &impl AuthoringStore,
    publication: &PreparedPublication,
) -> Result<(), Error> {
    store
        .catalog()
        .put(
            BlobKey::Shared {
                hash: publication.snapshot_digest,
            },
            &publication.snapshot,
        )
        .await
        .map_err(|e| store_error(r, e))
}

pub(super) fn blocked_review(r: &Request, blocked: &StoredResponse) -> Error {
    if r.path.ends_with("/test-runs")
        && blocked.body["diagnostics"]
            .as_array()
            .is_some_and(|v| !v.is_empty())
    {
        let mut problem = error(r, 422, "test.invalid_draft");
        problem.body["errors"] = blocked.body["diagnostics"].clone();
        return problem;
    }
    if let Some((blocker, code)) = blocked.body["blockers"]
        .as_array()
        .into_iter()
        .flatten()
        .find_map(|blocker| {
            let code = blocker["code"].as_str()?;
            matches!(
                code,
                "spec.function_runner_unavailable"
                    | "spec.function_image_retired"
                    | "function.binding_unavailable"
            )
            .then_some((blocker, code))
        })
    {
        let mut problem = error(r, 422, code);
        problem.body["detail"] = blocker["message"].clone();
        for field in ["next_action", "step_id", "connection", "path"] {
            if let Some(value) = blocker.get(field) {
                problem.body[field] = value.clone();
            }
        }
        return problem;
    }
    stale(r)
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
