//! Inputs and assertions shared by the native and Workers Git store cases.
use runbook_core::{git_sync::*, publish::prepare};
use runbook_model::*;

pub const BATCH: &str = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ0";
pub const ITEM: &str = "gsi_01JABCDEFGHJKMNPQRSTVWXYZ0";
pub const PROPOSAL: &str = "gsp_01JABCDEFGHJKMNPQRSTVWXYZ0";
pub const RUNBOOK: &str = "rb_01JABCDEFGHJKMNPQRSTVWXYZ0";
pub const VERSION: &str = "rbv_01JABCDEFGHJKMNPQRSTVWXYZ0";
pub const SOURCE: &str = "apiVersion: therunbook.app/v1\nkind: Runbook\n\
    metadata: {id: check, title: Check}\n\
    spec: {steps: [{id: verify, title: Verify}]}\n";

pub fn target() -> GitTarget {
    GitTarget {
        repository_key: "github.com/example/runbooks".into(),
        branch: "main".into(),
        folder: "runbooks/app".into(),
    }
}

pub fn request() -> SyncRequest {
    SyncRequest {
        files: vec![SyncFile {
            path: "check.yaml".into(),
            source: SOURCE.into(),
        }],
        commit_sha: Some("8f9c".repeat(10)),
        target: Some(target()),
        branch: Some("main".into()),
        dry_run: false,
        prune: false,
        retry_batch_id: None,
        merge_observations: vec![],
    }
}

pub fn submission(request: &SyncRequest) -> GitSubmission {
    GitSubmission {
        branch: request.branch.clone(),
        commit_sha: request.commit_sha.clone(),
        target: request.target.clone(),
        manifest: GitManifest::from_request(request).unwrap(),
        retry_batch_id: request.retry_batch_id.clone(),
        merge_observations: request.merge_observations.clone(),
    }
}

pub fn create_plan(policy_revision: u64) -> GitPushPlan {
    GitPushPlan {
        batch_id: BATCH.parse().unwrap(),
        policy_revision,
        baseline: GitCatalogBaseline {
            slugs: [("check".into(), None)].into(),
            prune_set: None,
        },
        items: vec![GitPlannedItem {
            item_id: ITEM.parse().unwrap(),
            slug: "check".into(),
            path: Some("check.yaml".into()),
            action: GitSyncAction::Create,
            runbook_id: RUNBOOK.parse().unwrap(),
            publication: Some(Box::new(
                prepare(
                    "check",
                    SOURCE,
                    &Default::default(),
                    VERSION.parse().unwrap(),
                )
                .unwrap(),
            )),
            baseline_source: None,
        }],
    }
}

/// Call after staging `create_plan` in an empty project under required.
pub async fn assert_staged_create(store: &impl GitSyncStore) {
    let batch_id = BATCH.parse().unwrap();
    let status = store.git_status(&GitStatusQuery::default()).await.unwrap();
    assert_eq!(
        status.pending_review.as_ref().unwrap().position.batch_id,
        batch_id
    );
    assert!(status.last_published.is_none());
    let review = store.git_review(&batch_id).await.unwrap();
    assert_eq!(review.review.state, GitSyncState::Pending);
    assert_eq!(review.items.len(), 1);
    let item = &review.items[0];
    assert_eq!(item.item_id.as_str(), ITEM);
    assert_eq!(item.action, GitSyncAction::Create);
    assert!(item.runbook_id.is_none());
    assert!(item.runbook_version_id.is_none());
    let detail = store.git_review_item(&batch_id, "check").await.unwrap();
    assert_eq!(detail.baseline_source, None);
    assert_eq!(detail.proposed_source.as_deref(), Some(SOURCE));
    assert!(store.runbook_by_slug("check").await.unwrap().is_none());
}

/// Call after approving the same staged create, including on a replay.
pub async fn assert_published_create(store: &impl GitSyncStore) {
    let batch_id = BATCH.parse().unwrap();
    let status = store.git_status(&GitStatusQuery::default()).await.unwrap();
    assert_eq!(status.last_published.unwrap().batch_id, batch_id);
    assert!(status.pending_review.is_none());
    let review = store.git_review(&batch_id).await.unwrap();
    assert_eq!(review.review.state, GitSyncState::Published);
    assert_eq!(review.items[0].runbook_version, Some(1));
    let runbook = store.runbook_by_slug("check").await.unwrap().unwrap();
    let published = store.version_data(&runbook.runbook_id, None).await.unwrap();
    assert_eq!(published.source, SOURCE);
    assert_eq!(published.number.unwrap().get(), 1);
}

/// CI uses a fresh idempotency key for each invocation of the same commit.
pub async fn assert_stale_push_resubmits(
    factory: &impl GitPolicyStore,
    store: &impl GitSyncStore,
    org: &OrganizationId,
    context: &GitMutationContext,
) {
    use runbook_core::directory_operations::RequestReplay;

    let commit = async |key: &str, command| {
        store
            .commit_git(
                context.clone(),
                RequestReplay {
                    principal: context.actor.id.clone(),
                    operation: "git-test".into(),
                    key: key.into(),
                    payload: serde_json::Value::Null,
                },
                command,
            )
            .await
            .unwrap()
    };
    let request = request();
    let submit = |req: &SyncRequest, plan: Option<GitPushPlan>| GitProjectCommand::Submit {
        submission: submission(req),
        plan: plan.map(Box::new),
    };
    let answer = |result| match result {
        GitCommitResult::Committed(answer) => answer.body,
        GitCommitResult::PlanRequired => panic!("expected committed push"),
    };
    let staged = answer(commit("stage", submit(&request, Some(create_plan(0)))).await);
    assert_eq!(staged["state"], "pending");
    assert_eq!(
        answer(commit("non-stale-repush", submit(&request, None)).await)["batch_id"],
        staged["batch_id"],
    );
    factory
        .set_git_policy(org, context.clone(), 0, GitPublishMode::Off)
        .await
        .unwrap();
    assert_eq!(
        commit("rerun", submit(&request, None)).await,
        GitCommitResult::PlanRequired
    );
    let mut plan = create_plan(1);
    plan.batch_id = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ1".parse().unwrap();
    let published = answer(commit("rerun", submit(&request, Some(plan))).await);
    assert_eq!(published["state"], "published");
    assert_ne!(published["batch_id"], staged["batch_id"]);
    assert_eq!(
        store
            .git_review(&BATCH.parse().unwrap())
            .await
            .unwrap()
            .review
            .supersede_cause,
        Some(GitSupersedeCause::PolicyChanged)
    );

    let id = RUNBOOK.parse::<RunbookId>().unwrap();
    let baseline = store
        .git_folder_baseline(std::slice::from_ref(&id))
        .await
        .unwrap();
    assert_eq!(baseline[&id].source, SOURCE);
    assert_eq!(
        baseline[&id].facts.version_id.as_ref().unwrap().as_str(),
        VERSION
    );

    factory
        .set_git_policy(org, context.clone(), 1, GitPublishMode::Required)
        .await
        .unwrap();
    let mut update = request.clone();
    update.commit_sha = Some("f".repeat(40));
    update.files[0].source = SOURCE.replace("title: Check", "title: Updated");
    let mut plan = create_plan(2);
    plan.batch_id = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ2".parse().unwrap();
    let item = &mut plan.items[0];
    item.action = GitSyncAction::Update;
    item.baseline_source = Some(SOURCE.into());
    item.publication = Some(Box::new(
        prepare(
            "check",
            &update.files[0].source,
            &Default::default(),
            "rbv_01JABCDEFGHJKMNPQRSTVWXYZ2".parse().unwrap(),
        )
        .unwrap(),
    ));
    let id = item.runbook_id.clone();
    plan.baseline.slugs.insert(
        "check".into(),
        Some(store.git_catalog_facts(&id).await.unwrap()),
    );
    let stale_batch = plan.batch_id.clone();
    assert_eq!(
        answer(commit("update", submit(&update, Some(plan.clone()))).await)["state"],
        "pending"
    );
    commit(
        "detach",
        GitProjectCommand::Detach {
            runbook_id: id.clone(),
        },
    )
    .await;
    assert_eq!(
        commit("rerun-update", submit(&update, None)).await,
        GitCommitResult::PlanRequired
    );
    plan.batch_id = "gsb_01JABCDEFGHJKMNPQRSTVWXYZ3".parse().unwrap();
    plan.items[0].action = GitSyncAction::Adopt;
    plan.baseline.slugs.insert(
        "check".into(),
        Some(store.git_catalog_facts(&id).await.unwrap()),
    );
    let fresh = answer(commit("rerun-update", submit(&update, Some(plan))).await);
    assert_eq!(fresh["state"], "pending");
    assert_ne!(fresh["batch_id"], stale_batch.as_str());
    assert_eq!(
        store
            .git_review(&stale_batch)
            .await
            .unwrap()
            .review
            .supersede_cause,
        Some(GitSupersedeCause::CatalogChanged)
    );
    assert_eq!(
        answer(commit("update", submit(&update, None)).await)["state"],
        "superseded"
    );
    assert_eq!(
        answer(commit("fresh-replay", submit(&update, None)).await)["batch_id"],
        fresh["batch_id"]
    );
}

pub async fn assert_approval_revalidates_dependencies(
    store: &impl GitSyncStore,
    directory: &impl runbook_core::directory_operations::DirectoryOperations,
    scope: &runbook_core::catalog::TenantScope,
    mut context: GitMutationContext,
    approver: &UserId,
) {
    use runbook_core::{
        catalog::{CatalogStore, SkillProvenance, SkillVersion},
        directory::DirectoryCommit,
        directory_operations::{DirectoryOperation, RequestReplay, StoredResponse, VariablesWrite},
        skills::SkillManifest,
    };
    use serde_json::json;

    let skill = |hash| SkillVersion {
        name: "inspect".into(),
        description: "Inspect a service".into(),
        hash: [hash; 32],
        manifest: SkillManifest { entries: vec![] },
        provenance: SkillProvenance {
            reference: Some("./skills/inspect".into()),
            label: "test".into(),
        },
    };
    let replay = |key: &str| RequestReplay {
        principal: approver.to_string(),
        operation: "dependency-test".into(),
        key: key.into(),
        payload: json!(null),
    };
    let vars = async |expected_revision, declarations, values| {
        let snapshot = directory.snapshot(&scope.org_id).await.unwrap();
        directory
            .apply_operation(DirectoryOperation {
                actor: None,
                commit: DirectoryCommit {
                    org_id: scope.org_id.clone(),
                    expected_revision: snapshot.revision,
                    mutations: vec![],
                },
                variables: Some(VariablesWrite {
                    project_id: scope.project_id.clone(),
                    expected_revision,
                    variables: serde_json::from_value(
                        json!({ "declarations": declarations, "values": values }),
                    )
                    .unwrap(),
                }),
                replay: None,
                response: StoredResponse {
                    status: 200,
                    body: json!(null),
                    etag: None,
                },
            })
            .await
            .unwrap();
        directory.snapshot(&scope.org_id).await.unwrap().revision
    };

    store
        .catalog()
        .record_skill_version(skill(1))
        .await
        .unwrap();
    context.directory_revision = vars(
        0,
        json!({"region":{"type":"string"}}),
        json!({"region":"west"}),
    )
    .await;
    for (suffix, change_skill) in [(0, true), (1, false)] {
        let mut request = request();
        request.commit_sha = Some(format!("{suffix:02x}").repeat(20));
        request.files[0].source = "apiVersion: therunbook.app/v1\nkind: Runbook\nmetadata: {id: check, title: Check}\nspec:\n  vars: {region: '${{ project.vars.region }}'}\n  skills: {check: './skills/inspect'}\n  steps: [{id: verify, title: Verify, skill: check}]\n".into();
        let mut plan = create_plan(0);
        plan.batch_id = format!("gsb_01JABCDEFGHJKMNPQRSTVWXYZ{suffix}")
            .parse()
            .unwrap();
        let batch_id = plan.batch_id.clone();
        let mut directory_facts = runbook_spec::authoring::CompileDirectory {
            skills: vec![runbook_spec::authoring::LatestSkill {
                name: "inspect".into(),
                reference: Some("./skills/inspect".into()),
                hash: [if change_skill { 1 } else { 2 }; 32],
            }],
            variables: serde_json::from_value(json!({"region":{"type":"string"}})).unwrap(),
            ..Default::default()
        };
        let compile =
            runbook_spec::authoring::compile_context(&directory_facts, &request.files[0].source)
                .unwrap();
        plan.items[0].publication = Some(Box::new(
            prepare(
                "check",
                &request.files[0].source,
                &compile,
                VERSION.parse().unwrap(),
            )
            .unwrap(),
        ));
        store
            .commit_git(
                context.clone(),
                replay(&format!("submit-{suffix}")),
                GitProjectCommand::Submit {
                    submission: submission(&request),
                    plan: Some(Box::new(plan.clone())),
                },
            )
            .await
            .unwrap();
        if change_skill {
            store
                .catalog()
                .record_skill_version(skill(2))
                .await
                .unwrap();
            directory_facts.skills[0].hash = [2; 32];
        } else {
            let declarations = json!({"region":{"type":"string"}, "stage":{"type":"string"}});
            context.directory_revision =
                vars(1, declarations.clone(), json!({"region":"west"})).await;
            directory_facts.variables = serde_json::from_value(declarations).unwrap();
        }
        let rerun = |plan| GitProjectCommand::Submit {
            submission: submission(&request),
            plan,
        };
        assert_eq!(
            store
                .commit_git(
                    context.clone(),
                    replay(&format!("before-approve-{suffix}")),
                    rerun(None)
                )
                .await
                .unwrap(),
            GitCommitResult::PlanRequired,
        );
        assert_eq!(
            store
                .commit_git(
                    context.clone(),
                    replay(&format!("approve-{suffix}")),
                    GitProjectCommand::Decide {
                        batch_id: batch_id.clone(),
                        expected_revision: 1,
                        approver: approver.clone(),
                        decision: GitReviewDecisionRequest {
                            decision: GitReviewDecision::Approve,
                            reason: None
                        },
                    }
                )
                .await,
            Err(GitStoreError::Conflict(git_error::BASE_CHANGED)),
        );
        assert_eq!(
            store.git_review(&batch_id).await.unwrap().review.state,
            GitSyncState::Superseded
        );
        assert!(store.runbook_by_slug("check").await.unwrap().is_none());
        let retry = replay(&format!("after-approve-{suffix}"));
        assert_eq!(
            store
                .commit_git(context.clone(), retry.clone(), rerun(None))
                .await
                .unwrap(),
            GitCommitResult::PlanRequired,
        );
        plan.batch_id = format!("gsb_01JABCDEFGHJKMNPQRSTVWXYZ{}", suffix + 2)
            .parse()
            .unwrap();
        let compile =
            runbook_spec::authoring::compile_context(&directory_facts, &request.files[0].source)
                .unwrap();
        plan.items[0].publication = Some(Box::new(
            prepare(
                "check",
                &request.files[0].source,
                &compile,
                VERSION.parse().unwrap(),
            )
            .unwrap(),
        ));
        let replacement = plan.batch_id.clone();
        let answer = store
            .commit_git(context.clone(), retry, rerun(Some(Box::new(plan))))
            .await
            .unwrap();
        let GitCommitResult::Committed(answer) = answer else {
            panic!("expected replacement review")
        };
        assert_eq!(answer.body["batch_id"], replacement.as_str());
        assert_eq!(answer.body["state"], "pending");
        store
            .commit_git(
                context.clone(),
                replay(&format!("reject-{suffix}")),
                GitProjectCommand::Decide {
                    batch_id: replacement.clone(),
                    expected_revision: 1,
                    approver: approver.clone(),
                    decision: GitReviewDecisionRequest {
                        decision: GitReviewDecision::Reject,
                        reason: Some("Rejected for test".into()),
                    },
                },
            )
            .await
            .unwrap();
        let GitCommitResult::Committed(terminal) = store
            .commit_git(
                context.clone(),
                replay(&format!("terminal-{suffix}")),
                rerun(None),
            )
            .await
            .unwrap()
        else {
            panic!("expected rejected review to replay")
        };
        assert_eq!(terminal.body["batch_id"], replacement.as_str());
        assert_eq!(terminal.body["state"], "rejected");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn candidate_ids_cannot_select_catalog_versions() {
        assert!(BATCH.parse::<GitBatchId>().is_ok());
        assert!(ITEM.parse::<GitItemId>().is_ok());
        assert!(PROPOSAL.parse::<GitProposalId>().is_ok());
        for id in [BATCH, ITEM, PROPOSAL] {
            assert!(id.parse::<VersionId>().is_err());
            assert!(id.parse::<RunbookId>().is_err());
        }
        assert!(VERSION.parse::<GitBatchId>().is_err());
        assert!(VERSION.parse::<GitItemId>().is_err());
        assert!(VERSION.parse::<GitProposalId>().is_err());
        assert_eq!(create_plan(0).items[0].runbook_id.as_str(), RUNBOOK);
    }

    #[test]
    fn manifest_preserves_raw_bytes_but_ignores_transport_order() {
        let mut req = request();
        req.files.push(SyncFile {
            path: "another.yml".into(),
            source: SOURCE.replace("id: check", "id: another"),
        });
        let original = submission(&req);
        req.files.reverse();
        req.retry_batch_id = Some(BATCH.parse().unwrap());
        assert_eq!(
            original.manifest.digest(),
            submission(&req).manifest.digest()
        );
        req.branch = None;
        assert_eq!(original.position_key(), submission(&req).position_key());
        req.files[1].source = req.files[1].source.replace('\n', "\r\n");
        assert_ne!(
            original.manifest.digest(),
            submission(&req).manifest.digest()
        );
        assert_eq!(original.position_key(), submission(&req).position_key());

        let mut req = request();
        req.prune = true;
        assert_ne!(
            submission(&request()).manifest.digest(),
            submission(&req).manifest.digest()
        );
        req.target.as_mut().unwrap().folder = "runbooks/other".into();
        assert_ne!(original.position_key(), submission(&req).position_key());
    }

    #[test]
    fn input_bounds_cover_prunes_bytes_paths_and_rejection_reason() {
        let invalid = GitStoreError::Invalid;
        assert_eq!(
            validate_intake_size(499, 1, [GIT_SYNC_MAX_SOURCE_BYTES]),
            Ok(())
        );
        assert_eq!(
            validate_intake_size(500, 1, [0]),
            Err(invalid(git_error::ITEM_LIMIT))
        );
        assert_eq!(
            validate_intake_size(1, 0, [GIT_SYNC_MAX_SOURCE_BYTES, 1]),
            Err(invalid(git_error::SOURCE_LIMIT))
        );
        let mut req = request();
        req.files.push(req.files[0].clone());
        assert_eq!(
            GitManifest::from_request(&req),
            Err(invalid(git_error::DUPLICATE_PATH))
        );
        req.files[0].path = "../check.yaml".into();
        assert_eq!(
            GitManifest::from_request(&req),
            Err(invalid(git_error::INVALID_PATH))
        );

        let rejection = |reason| GitReviewDecisionRequest {
            decision: GitReviewDecision::Reject,
            reason: Some(reason),
        };
        assert!(validate_review_decision(&rejection("文".repeat(500))).is_ok());
        assert_eq!(
            validate_review_decision(&rejection("文".repeat(501))),
            Err(invalid(git_error::INVALID_REASON))
        );
        assert_eq!(
            validate_review_decision(&rejection("  ".into())),
            Err(invalid(git_error::INVALID_REASON))
        );
    }

    #[test]
    fn initial_disposition_accounts_for_raw_source_and_policy() {
        use GitSyncAction as Action;
        use GitSyncState as State;

        assert_eq!(
            GitPublishPolicyView::default().mode,
            GitPublishMode::Required
        );
        assert_eq!(
            initial_sync_state(GitPublishMode::Required, [(Action::Unchanged, true)]),
            State::Unchanged
        );
        assert_eq!(
            initial_sync_state(GitPublishMode::Required, [(Action::Unchanged, false)]),
            State::Pending
        );
        assert_eq!(
            initial_sync_state(GitPublishMode::Required, [(Action::Restore, true)]),
            State::Pending
        );
        assert_eq!(
            initial_sync_state(GitPublishMode::Off, [(Action::Unchanged, true)]),
            State::Published
        );
    }

    #[test]
    fn terminal_review_and_proposal_states_cannot_be_reopened() {
        use GitProposalState as Proposal;
        use GitSyncState as Review;

        for terminal in [Review::Published, Review::Rejected, Review::Superseded] {
            assert!(review_transition(Review::Pending, terminal));
            assert!(!review_transition(terminal, Review::Published));
        }
        assert!(!review_transition(Review::Pending, Review::Unchanged));
        assert!(!retryable_review(Review::Rejected, None));
        assert!(!retryable_review(
            Review::Superseded,
            Some(GitSupersedeCause::NewSubmission)
        ));
        assert!(retryable_review(
            Review::Superseded,
            Some(GitSupersedeCause::PolicyChanged)
        ));
        assert!(retryable_review(
            Review::Superseded,
            Some(GitSupersedeCause::CatalogChanged)
        ));

        assert!(proposal_transition(Proposal::Open, Proposal::PrOpened));
        assert!(proposal_transition(Proposal::PrOpened, Proposal::PrOpened));
        assert!(proposal_transition(Proposal::Open, Proposal::Merged)); // recovered delivery
        for terminal in [Proposal::Merged, Proposal::Closed, Proposal::Superseded] {
            assert!(proposal_transition(Proposal::PrOpened, terminal));
            assert!(!proposal_transition(terminal, Proposal::Open));
        }
    }
}
