//! Cases used by the memory and native Postgres adapters.
use crate::{StoreFactory, directory::user, execution, git_sync as fixture};
use runbook_core::{
    ClaimAction, CommitResult, ExecutionStore, StoreError, WriteStage,
    catalog::{CatalogStore, RunbookOrigin, RunbookRecord, SkillProvenance, SkillVersion},
    directory_operations::RequestReplay,
    function_store::*,
    git_sync::*,
    operation_receipts::*,
    publish::{PreparedPublication, SelectedPins, publish_draft},
    skills::{SkillFile, build_bundle},
};
use runbook_model::{function::*, *};
use runbook_spec::functions::*;
use serde_json::json;
use std::collections::BTreeMap;

pub fn upload(
    ordinal: u32,
    change: u32,
    expected_head: Option<FunctionVersionPin>,
) -> FunctionUpload {
    let source = format!(
        "/* runbook-function:v1\ninputs: {{}}\noutputs: {{}}\nconnections: []\n*/\n// revision {change}\n"
    );
    FunctionUpload {
        expected_head,
        entry: FunctionLibraryEntry {
            name: "normalize".into(),
            reference: Some("functions/normalize.ts".into()),
            family: RuntimeFamily::Node,
            version: FunctionVersionPin {
                function_id: "function_normalize".into(),
                version: ordinal,
                digest: source_digest(&source),
            },
            contract: parse_typescript_contract(&source).unwrap(),
            profiles: [RuntimeProfile::Node26].into(),
        },
        source,
        author: ActorRef::Human { user_id: user(1) },
        origin: FunctionOrigin::Cli,
    }
}

pub fn replay(key: &str, change: u8) -> FunctionReplay {
    FunctionReplay {
        key: key.into(),
        fingerprint: [change; 32],
    }
}

const RUNBOOK: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec:\n  functions: {normalize: './functions/normalize.ts'}\n  steps: [{id: calculate, run: {function: normalize}}]\n";

struct TestSyntax;
impl SyntaxValidator for TestSyntax {
    fn check(
        &self,
        _: RuntimeProfile,
        _: Option<&str>,
        _: &str,
        _: bool,
    ) -> Result<SyntaxCheck, SyntaxError> {
        Ok(SyntaxCheck::default())
    }
}

fn prepare(
    source: &str,
    upload: &FunctionUpload,
    context: &runbook_spec::CompileContext,
    policy: u64,
) -> PreparedPublication {
    let compiled = runbook_spec::compile_with_functions(
        &runbook_spec::parse(source).unwrap(),
        context,
        &FunctionCompileOptions {
            library: std::slice::from_ref(&upload.entry),
            library_sources: Some(&BTreeMap::from([(
                upload.entry.version.digest.clone(),
                upload.source.clone(),
            )])),
            validator: Some(&TestSyntax),
            reviewed: Some(
                &[(
                    "calculate".into(),
                    FunctionExecutionPin {
                        group_id: "test_group".into(),
                        environment_name: None,
                        environment: FunctionEnvironmentPin {
                            environment_id: "builtin_node".into(),
                            environment_version: 1,
                            profile: RuntimeProfile::Node26,
                            release: "26.8.1".into(),
                            image_digest: format!("sha256:{}", "a".repeat(64)),
                        },
                        connections: BTreeMap::new(),
                    },
                )]
                .into(),
            ),
            ..Default::default()
        },
    )
    .unwrap();
    let snapshot = compiled.snapshot_bytes().to_vec();
    PreparedPublication {
        version_id: fixture::VERSION.parse().unwrap(),
        semantic_hash: *compiled.hash(),
        snapshot_digest: runbook_core::portable::sha256(&snapshot),
        snapshot_size: snapshot.len() as u64,
        source: source.into(),
        snapshot,
        pins: SelectedPins {
            skills: compiled.skill_hashes().clone(),
            users: compiled.users().clone(),
            teams: compiled.teams().clone(),
        },
        warnings: vec![],
        function_policy_revision: Some(policy),
        function_review: None,
        publication: None,
        expected_base: None,
    }
}

pub async fn library_replay_and_pin_retention<F>(factory: &F) -> Result<(), StoreError>
where
    F: StoreFactory<Store: FunctionStore + CatalogStore + runbook_core::blob::BlobStore>,
{
    let store = factory.create(execution::projection()).await?;
    let policy = store
        .set_function_policy(
            0,
            FunctionPolicy {
                enabled: true,
                group_id: Some("test_group".into()),
                ..Default::default()
            },
        )
        .await?;
    assert_eq!(
        store.set_function_policy(0, policy.clone()).await,
        Err(StoreError::InvalidBatch("function.policy_changed"))
    );
    let first = upload(1, 1, None);
    let a = store
        .put_function(first.clone(), &replay("upload-1", 1))
        .await?;
    assert_eq!(
        store
            .put_function(first.clone(), &replay("identical", 1))
            .await?,
        a
    );
    let rb = fixture::RUNBOOK.parse().unwrap();
    store
        .create_runbook(
            RunbookRecord {
                runbook_id: rb,
                slug: "check".into(),
                origin: RunbookOrigin::Ui,
                archived: false,
            },
            RUNBOOK.into(),
        )
        .await?;
    let rb = fixture::RUNBOOK.parse().unwrap();
    let publication = prepare(RUNBOOK, &first, &Default::default(), policy.revision);
    let published = publish_draft(&store, &store, &rb, 1, publication).await?;
    let second = upload(2, 2, Some(first.entry.version.clone()));
    let b = store
        .put_function(second.clone(), &replay("upload-2", 2))
        .await?;
    assert_ne!(a, b);
    assert_eq!(
        store
            .put_function(
                upload(2, 3, Some(first.entry.version.clone())),
                &replay("upload-stale", 3)
            )
            .await,
        Err(StoreError::InvalidBatch("function.head_changed"))
    );
    assert_eq!(
        store
            .put_function(first.clone(), &replay("upload-1", 1))
            .await?,
        a
    );
    assert_eq!(
        store
            .put_function(second.clone(), &replay("upload-1", 2))
            .await,
        Err(StoreError::InvalidBatch("function.replay_conflict"))
    );
    assert_eq!(store.function_heads().await?, vec![b]);
    let pins = store
        .function_usage(&first.entry.version.function_id)
        .await?;
    assert_eq!(pins.len(), 1);
    assert_eq!(pins[0].version_id, published.runbook_version_id);
    store.expire_function_versions(i64::MAX, 100).await?;
    assert_eq!(
        store.function_source(&first.entry.version).await?,
        Some(first.source)
    );
    Ok(())
}

fn claim_transition(
    owner: &ReceiptOwner,
    sequence: u64,
    release: bool,
) -> runbook_core::ExecutionCommit {
    let mut batch = execution::batch();
    batch.expected_sequence = sequence - 1;
    batch.projection.sequence = sequence;
    batch.events[0].seq = sequence;
    batch.timers.clear();
    batch.outbox.clear();
    batch.idempotency.clear();
    let change = &mut batch.claims[0];
    change.expected_generation = owner.generation - u64::from(!release);
    change.generation = owner.generation;
    change.claim_id = owner.claim_id.clone();
    change.action = if release {
        ClaimAction::Release
    } else {
        ClaimAction::Claim
    };
    change.lease_deadline_at_ms = Some(i64::MAX - 1);
    change.released = release;
    batch
}

pub async fn fenced_receipt_and_completion<F>(factory: &F) -> Result<(), StoreError>
where
    F: StoreFactory<Store: OperationReceiptStore + FunctionStore>,
{
    let initial = execution::projection();
    let store = factory.create(initial.clone()).await?;
    let policy = store
        .set_function_policy(
            0,
            FunctionPolicy {
                enabled: true,
                ..Default::default()
            },
        )
        .await?;
    let mut request = OperationReservation {
        runbook_id: initial.runbook_id,
        node_id: "calculate".into(),
        key: "stable-key".into(),
        fingerprint: [2; 32],
        initial_secret: [1; 32],
        detail_retention_ms: RECEIPT_DETAIL_MS,
        owner: ReceiptOwner {
            execution_id: initial.execution_id,
            step_run_id: "sr_00000000000000000000000001".parse().unwrap(),
            claim_id: "clm_00000000000000000000000001".parse().unwrap(),
            generation: 1,
            actor: ActorRef::System,
        },
    };
    assert!(store.reserve_operation(&request).await.is_err());
    let claim = claim_transition(&request.owner, 1, false);
    factory.fail_after(&store, WriteStage::Claims).await?;
    assert!(
        store
            .reserve_operation_with_claim(&request, claim.clone(), false)
            .await
            .is_err()
    );
    assert!(
        store
            .get_operation(&request.id(&request.initial_secret)?)
            .await?
            .is_none()
    );
    assert_eq!(store.load(&request.owner.execution_id).await?.revision, 0);
    let applied = store
        .reserve_operation_with_claim(&request, claim, false)
        .await?;
    assert_eq!(applied.committed_sequence, Some(1));
    let ReservationOutcome::Execute(reserved) = applied.outcome else {
        panic!("expected fresh reservation");
    };
    request.fingerprint = [3; 32];
    assert_eq!(
        store.reserve_operation(&request).await,
        Err(StoreError::InvalidBatch("receipt.fingerprint_conflict"))
    );
    assert_eq!(
        store.get_operation(&reserved.id).await?,
        Some(reserved.clone())
    );
    request.fingerprint = reserved.fingerprint;
    let send = ReceiptAction::Send {
        exchange_id: "exchange".into(),
        connection_id: "connection".into(),
        request_fingerprint: [8; 32],
    };
    let disabled = store
        .set_function_policy(policy.revision, FunctionPolicy::default())
        .await?;
    assert_eq!(
        store
            .advance_operation(
                &reserved.id,
                &request.owner,
                reserved.revision,
                send.clone()
            )
            .await,
        Err(StoreError::InvalidBatch("function.policy_disabled"))
    );
    store.set_function_policy(disabled.revision, policy).await?;
    let sending = store
        .advance_operation(
            &reserved.id,
            &request.owner,
            reserved.revision,
            send.clone(),
        )
        .await?;
    assert_eq!(sending.state, ReceiptState::Sending);
    assert_eq!(store.find_operation(&request).await?.unwrap(), sending);
    // Represent a failed report prepared when the receipt was still reserved.
    // A gateway send committed before that report acquired the receipt lock.
    let failed = claim_transition(&request.owner, 2, true);
    assert_eq!(
        store
            .report_operation(
                &reserved.id,
                &request.owner,
                reserved.revision,
                failed,
                false
            )
            .await?,
        None
    );
    let listed = store
        .list_operations(
            &ReceiptFilter {
                state: Some(ReceiptState::OutcomeUnknown),
                step_run_id: Some(request.owner.step_run_id.clone()),
                ..Default::default()
            },
            None,
            1,
        )
        .await?;
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0].state, ReceiptState::OutcomeUnknown);
    assert_eq!(
        store
            .resolve_operation(
                &reserved.id,
                listed[0].revision,
                ReceiptResolution {
                    actor: user(1),
                    reason: "Checked provider history".into()
                },
                ResolutionAction::NoEffectVerified,
            )
            .await,
        Err(StoreError::InvalidBatch("receipt.invalid_resolution")),
    );
    assert_eq!(store.load(&request.owner.execution_id).await?.revision, 1);
    assert!(
        store
            .advance_operation(&reserved.id, &request.owner, sending.revision, send.clone())
            .await
            .is_err()
    );
    assert_eq!(
        store
            .commit(claim_transition(&request.owner, 2, true))
            .await?,
        CommitResult::Committed(2)
    );
    assert!(
        store
            .advance_operation(
                &reserved.id,
                &request.owner,
                sending.revision,
                ReceiptAction::Confirm {
                    exchange_id: "exchange".into(),
                    provider_ref: "ref".into(),
                }
            )
            .await
            .is_err()
    );
    let unknown = store.get_operation(&reserved.id).await?.unwrap();
    assert_eq!(unknown.state, ReceiptState::OutcomeUnknown);

    request.owner.generation = 2;
    request.owner.claim_id = "clm_00000000000000000000000002".parse().unwrap();
    assert_eq!(
        store
            .commit(claim_transition(&request.owner, 3, false))
            .await?,
        CommitResult::Committed(3)
    );
    assert!(matches!(
        store.reserve_operation(&request).await?,
        ReservationOutcome::OutcomeUnknown(_)
    ));
    store
        .resolve_operation(
            &reserved.id,
            unknown.revision,
            ReceiptResolution {
                actor: user(1),
                reason: "Provider confirmed the external operation".into(),
            },
            ResolutionAction::Applied {
                provider_ref: "provider-reference".into(),
            },
        )
        .await?;
    let ReservationOutcome::RecoverReadOnly(recovered) = store.reserve_operation(&request).await?
    else {
        panic!("expected read-only recovery");
    };
    assert!(
        store
            .advance_operation(&reserved.id, &request.owner, recovered.revision, send)
            .await
            .is_err()
    );
    let mut complete = claim_transition(&request.owner, 4, true);
    complete
        .projection
        .steps
        .push(runbook_core::StepProjection {
            execution_id: request.owner.execution_id.clone(),
            step_run_id: request.owner.step_run_id.clone(),
            path: "calculate".into(),
            status: StepStatus::Succeeded,
            verdict: None,
            outputs: BTreeMap::from([("count".into(), json!(1))]),
            summary: None,
            runner: None,
        });
    factory.fail_after(&store, WriteStage::Projection).await?;
    assert!(
        store
            .complete_operation(
                &reserved.id,
                &request.owner,
                recovered.revision,
                complete.clone()
            )
            .await
            .is_err()
    );
    assert_eq!(
        store.get_operation(&reserved.id).await?.unwrap().state,
        ReceiptState::Confirmed
    );
    assert_eq!(
        store
            .complete_operation(
                &reserved.id,
                &request.owner,
                recovered.revision,
                complete.clone()
            )
            .await?,
        CommitResult::Committed(4)
    );
    assert_eq!(
        store
            .complete_operation(&reserved.id, &request.owner, recovered.revision, complete)
            .await?,
        CommitResult::Committed(4),
    );
    let receipt = store.get_operation(&reserved.id).await?.unwrap();
    assert_eq!(receipt.state, ReceiptState::Completed);
    assert_eq!(receipt.outputs["count"], json!(1));
    Ok(())
}

pub async fn git_candidates_promote_together(
    store: &(impl GitSyncStore + FunctionStore),
    context: GitMutationContext,
    fail_before_commit: impl FnOnce(),
) {
    let policy = store
        .set_function_policy(
            0,
            FunctionPolicy {
                enabled: true,
                group_id: Some("test_group".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let function = upload(1, 1, None);
    let path = "skills/inspect";
    let files = vec![SkillFile {
        path: "SKILL.md".into(),
        content: b"---\nname: inspect\ndescription: Inspect\n---\nInspect.\n".to_vec(),
    }];
    let bundle = build_bundle(&files, 1024).unwrap();
    let skill = SkillVersion {
        name: bundle.name,
        description: bundle.description,
        hash: bundle.hash,
        manifest: bundle.manifest,
        provenance: SkillProvenance {
            reference: Some(path.into()),
            label: "Git".into(),
        },
    };
    let source = RUNBOOK.replace("  steps: [{id: calculate, run: {function: normalize}}]",
        "  skills: {inspect: './skills/inspect'}\n  steps: [{id: calculate, run: {function: normalize}}, {id: inspect, skill: inspect}]");
    let directory = runbook_spec::authoring::CompileDirectory {
        skills: vec![runbook_spec::authoring::LatestSkill {
            name: skill.name.clone(),
            reference: Some(path.into()),
            hash: skill.hash,
        }],
        ..Default::default()
    };
    let compile = runbook_spec::authoring::compile_context(&directory, &source).unwrap();
    let mut plan = fixture::create_plan(0);
    plan.items[0].publication = Some(Box::new(prepare(
        &source,
        &function,
        &compile,
        policy.revision,
    )));
    let mut request = fixture::request();
    request.files[0].source.clone_from(&source);
    let dependencies = GitDependencies {
        functions: BTreeMap::from([("functions/normalize.ts".into(), function.clone())]),
        skills: BTreeMap::from([(
            path.into(),
            GitSkillUpload {
                expected_head: None,
                version: skill.clone(),
                files: files.into_iter().map(|f| (f.path, f.content)).collect(),
            },
        )]),
        function_policy_revision: Some(policy.revision),
        runtime_review: false,
        blockers: vec![],
    };
    let replay = |key: &str| RequestReplay {
        principal: context.actor.id.clone(),
        operation: "test-native-git".into(),
        key: key.into(),
        payload: json!(null),
    };
    let batch_id = plan.batch_id.clone();
    let stage = GitProjectCommand::Submit {
        submission: fixture::submission(&request),
        plan: Some(Box::new(plan)),
    };
    store
        .commit_git_dependencies(
            context.clone(),
            replay("stage"),
            stage,
            dependencies.clone(),
        )
        .await
        .unwrap();
    assert!(store.function_heads().await.unwrap().is_empty());
    assert!(store.catalog().latest_skills().await.unwrap().is_empty());
    assert!(store.runbook_by_slug("check").await.unwrap().is_none());
    assert_eq!(
        store.git_review_dependencies(&batch_id).await.unwrap(),
        Some(dependencies)
    );
    let approve = GitProjectCommand::Decide {
        batch_id: batch_id.clone(),
        expected_revision: 1,
        approver: user(1),
        decision: GitReviewDecisionRequest {
            decision: GitReviewDecision::Approve,
            reason: None,
        },
    };
    fail_before_commit();
    assert_eq!(
        store
            .commit_git(context.clone(), replay("approve"), approve.clone())
            .await,
        Err(GitStoreError::Unavailable),
    );
    assert!(store.function_heads().await.unwrap().is_empty());
    assert!(store.catalog().latest_skills().await.unwrap().is_empty());
    assert!(store.runbook_by_slug("check").await.unwrap().is_none());
    assert_eq!(
        store.git_review(&batch_id).await.unwrap().review.state,
        GitSyncState::Pending
    );
    let published = store
        .commit_git(context.clone(), replay("approve"), approve.clone())
        .await
        .unwrap();
    assert_eq!(
        store
            .commit_git(context.clone(), replay("approve"), approve)
            .await
            .unwrap(),
        published
    );
    assert_eq!(
        store.function_heads().await.unwrap()[0].entry.version,
        function.entry.version
    );
    assert_eq!(store.catalog().latest_skills().await.unwrap(), vec![skill]);
    assert!(store.runbook_by_slug("check").await.unwrap().is_some());
    assert_eq!(
        store
            .function_usage(&function.entry.version.function_id)
            .await
            .unwrap()
            .len(),
        1
    );
    // The promoted version never had an upload replay row. The published
    // snapshot alone keeps its source through history retention.
    let next = upload(2, 2, Some(function.entry.version.clone()));
    store
        .put_function(next, &crate::functions::replay("new head", 2))
        .await
        .unwrap();
    store.expire_function_versions(i64::MAX, 10).await.unwrap();
    assert_eq!(
        store
            .function_source(&function.entry.version)
            .await
            .unwrap(),
        Some(function.source)
    );
}

/// Build an ordinary archive with a pinned version and a separate protected
/// receipt that was captured after its send fence but before confirmation.
pub async fn function_backup_fixture() -> (
    runbook_core::portable::ProjectData,
    runbook_core::portable::ProtectedReceiptBackup,
    FunctionVersionPin,
) {
    use runbook_core::{
        directory::memory::MemoryDirectory, portable, store::memory::MemoryExecutionStore,
        webhooks::memory::MemoryWebhooks,
    };
    let directory = MemoryDirectory::default();
    crate::portable::directory(&directory).await;
    let scope = crate::portable::p();
    let store = MemoryExecutionStore::empty(scope.clone(), 100);
    let webhooks = MemoryWebhooks::new(100);
    let policy = store
        .set_function_policy(
            0,
            FunctionPolicy {
                enabled: true,
                group_id: Some("test_group".into()),
                ..Default::default()
            },
        )
        .await
        .unwrap();
    let first = upload(1, 1, None);
    store
        .put_function(first.clone(), &replay("first", 1))
        .await
        .unwrap();
    let runbook_id: RunbookId = fixture::RUNBOOK.parse().unwrap();
    store
        .create_runbook(
            RunbookRecord {
                runbook_id: runbook_id.clone(),
                slug: "check".into(),
                origin: RunbookOrigin::Ui,
                archived: false,
            },
            RUNBOOK.into(),
        )
        .await
        .unwrap();
    publish_draft(
        &store,
        &store,
        &runbook_id,
        1,
        prepare(RUNBOOK, &first, &Default::default(), policy.revision),
    )
    .await
    .unwrap();
    let now = 100;
    let entry = OperationReservation {
        runbook_id,
        node_id: "calculate".into(),
        key: "private-key".into(),
        fingerprint: [2; 32],
        initial_secret: [1; 32],
        detail_retention_ms: RECEIPT_DETAIL_MS,
        owner: ReceiptOwner {
            execution_id: execution::projection().execution_id,
            step_run_id: "sr_00000000000000000000000001".parse().unwrap(),
            claim_id: "clm_00000000000000000000000001".parse().unwrap(),
            generation: 1,
            actor: ActorRef::System,
        },
    };
    let mut receipt = OperationReceipt::new(entry.id(&entry.initial_secret).unwrap(), &entry, now);
    receipt
        .advance(
            &entry.owner,
            1,
            ReceiptAction::Send {
                exchange_id: "private-exchange".into(),
                connection_id: "connection".into(),
                request_fingerprint: [7; 32],
            },
            now,
        )
        .unwrap();
    let mut archive = portable::memory::export(&store, &directory, &webhooks).unwrap();
    archive.rows.functions.as_mut().unwrap().receipts_omitted = true;
    (
        archive,
        portable::ProtectedReceiptBackup {
            invocation_receipts: Vec::new(),
            scope,
            secret: Some(entry.initial_secret),
            writes_blocked: false,
            receipts: vec![receipt],
        },
        first.entry.version,
    )
}

pub async fn assert_function_restore(
    store: &(impl FunctionStore + OperationReceiptStore),
    backup: &runbook_core::portable::ProtectedReceiptBackup,
    pin: &FunctionVersionPin,
    protected: bool,
) {
    assert!(store.function_source(pin).await.unwrap().is_some());
    assert_eq!(
        store.function_usage(&pin.function_id).await.unwrap().len(),
        1
    );
    let policy = store.function_policy().await.unwrap();
    assert!(!policy.enabled);
    assert_eq!(policy.writes_blocked, !protected);
    let receipt = store.get_operation(&backup.receipts[0].id).await.unwrap();
    if protected {
        let restored = receipt.unwrap();
        assert_eq!(restored.state, ReceiptState::OutcomeUnknown);
        assert!(restored.owner.is_none());
        assert_eq!(restored.exchange, backup.receipts[0].exchange);
    } else {
        assert!(receipt.is_none());
    }
}

/// The memory adapter models the receipt ledger without enrolling native workers.
pub async fn memory_refuses_native_function_claims() -> Result<(), StoreError> {
    use crate::{MemoryFactory, StoreFactory};

    let projection = execution::projection();
    let store = MemoryFactory.create(projection.clone()).await?;
    store
        .set_function_policy(
            0,
            FunctionPolicy {
                enabled: true,
                ..Default::default()
            },
        )
        .await?;
    let request = OperationReservation {
        runbook_id: projection.runbook_id,
        node_id: "calculate".into(),
        key: "function-key".into(),
        fingerprint: [2; 32],
        initial_secret: [1; 32],
        detail_retention_ms: RECEIPT_DETAIL_MS,
        owner: ReceiptOwner {
            execution_id: projection.execution_id,
            step_run_id: "sr_00000000000000000000000001".parse().unwrap(),
            claim_id: "clm_00000000000000000000000001".parse().unwrap(),
            generation: 1,
            actor: ActorRef::System,
        },
    };
    let mut batch = claim_transition(&request.owner, 1, false);
    batch.projection.steps.push(runbook_core::StepProjection {
        execution_id: request.owner.execution_id.clone(),
        step_run_id: request.owner.step_run_id.clone(),
        path: "calculate".into(),
        status: StepStatus::Claimed,
        verdict: None,
        outputs: Default::default(),
        summary: None,
        runner: Some(runbook_core::StepRunnerProjection {
            function: Some(FunctionExecutionPin {
                group_id: "test_group".into(),
                environment_name: None,
                environment: FunctionEnvironmentPin {
                    environment_id: "builtin_node".into(),
                    environment_version: 1,
                    profile: RuntimeProfile::Node26,
                    release: "26.8.1".into(),
                    image_digest: format!("sha256:{}", "a".repeat(64)),
                },
                connections: BTreeMap::new(),
            }),
            agent_id: "function".into(),
            ready_at_ms: 1,
            max_cost_usd: None,
            decision: None,
        }),
    });
    assert_eq!(
        store
            .reserve_operation_with_claim(&request, batch, false)
            .await,
        Err(StoreError::InvalidBatch("function.admission_unavailable")),
    );
    assert!(store.find_operation(&request).await?.is_none());
    assert_eq!(store.load(&request.owner.execution_id).await?.revision, 0);
    Ok(())
}

pub async fn refusal_log_is_atomic<F>(factory: &F) -> Result<(), StoreError>
where
    F: StoreFactory<Store: runbook_core::claims::ClaimStore>,
{
    use runbook_core::claims::ClaimStore;
    let store = factory.create(execution::projection()).await?;
    let mut batch = execution::batch();
    let sr = batch.claims.remove(0).step_run_id;
    let id = batch.execution_id.clone();
    let summary = runbook_core::grants::refusal_summary("receipt.fingerprint_conflict").unwrap();
    batch.events[0].event = runbook_engine::Event::StepReported {
        step_run_id: sr.clone(),
        report: runbook_engine::WorkReport {
            status: ReportStatus::Failed,
            summary: Some(summary.clone()),
            verdict: None,
            outputs: Default::default(),
            evidence: vec![],
            logs: vec![],
            files: vec![],
            appended_logs: false,
        },
    };
    factory.fail_after(&store, WriteStage::Projection).await?;
    assert!(store.commit(batch.clone()).await.is_err());
    assert!(store.read_logs(&id, &sr, 0, 10).await?.is_empty());
    assert_eq!(store.commit(batch).await?, CommitResult::Committed(1));
    assert_eq!(store.read_logs(&id, &sr, 0, 10).await?, [(1, summary)]);
    Ok(())
}
