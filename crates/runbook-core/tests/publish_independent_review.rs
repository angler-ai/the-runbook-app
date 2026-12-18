//! The independent reviewer setting of a project's publish
//! policy, its rule, and the memory store keeping it.
use runbook_core::{
    authoring::{AuthoringCommand, AuthoringFactory, AuthoringStore},
    catalog::TenantScope,
    credentials::{ActorKind, CredentialPrincipal, issuance::TokenMetadata},
    directory::{
        DirectoryCommit, DirectoryMutation, DirectoryStore, ProjectRecord, memory::MemoryDirectory,
    },
    publish_proposals::*,
    publish_reach::Classification,
    store::{
        ExecutionProjection,
        memory::{MemoryAuthoring, MemoryExecutionStore},
    },
};
use runbook_model::{TokenId, UserId};
use std::{
    future::Future,
    pin::pin,
    task::{Context, Poll, Waker},
};

fn ready<T>(f: impl Future<Output = T>) -> T {
    match pin!(f).poll(&mut Context::from_waker(Waker::noop())) {
        Poll::Ready(v) => v,
        Poll::Pending => panic!("memory stores must be synchronous"),
    }
}
fn id<T: std::str::FromStr>(prefix: &str, n: u8) -> T
where
    T::Err: std::fmt::Debug,
{
    format!("{prefix}_{n:026}").parse().unwrap()
}

fn intent(
    classification: Classification,
    proposer: CredentialPrincipal,
    token: bool,
) -> PublishIntent {
    PublishIntent {
        runbook_id: id("rb", 1),
        runbook_slug: "deploy".into(),
        draft_revision: 1,
        base_version_id: None,
        publish_policy_revision: 1,
        function_policy_revision: 0,
        classifier_version: 1,
        mode: AgentPublish::Propose,
        classification,
        review_digest: "d".into(),
        snapshot_digest: [0; 32],
        proposer,
        credential: if token {
            SubmitterCredential::Token {
                id: id::<TokenId>("tok", 1),
            }
        } else {
            SubmitterCredential::Browser { id: "s".into() }
        },
        oauth_proof: None,
    }
}

fn agent_of(n: u8) -> CredentialPrincipal {
    CredentialPrincipal::User {
        user_id: id("usr", n),
        actor: ActorKind::Agent,
    }
}

#[test]
fn the_proposer_and_the_agents_sponsor_may_not_approve_under_independent_review() {
    let on = PublishPolicy {
        independent_review: true,
        ..PublishPolicy::default()
    };
    let sponsor: UserId = id("usr", 1);
    let other: UserId = id("usr", 2);
    let widening = intent(Classification::Widening, agent_of(1), false);
    assert!(on.refuses_reviewer(&widening, &sponsor, None));
    assert!(!on.refuses_reviewer(&widening, &other, None));
    // A person's own (human) proposal too.
    let human = intent(
        Classification::Destructive,
        CredentialPrincipal::User {
            user_id: id("usr", 2),
            actor: ActorKind::Human,
        },
        false,
    );
    assert!(on.refuses_reviewer(&human, &other, None));
    // Off, or a non-widening proposal: anyone eligible may approve.
    assert!(!PublishPolicy::default().refuses_reviewer(&widening, &sponsor, None));
    let narrow = intent(Classification::NonWidening, agent_of(1), false);
    assert!(!on.refuses_reviewer(&narrow, &sponsor, None));
}

#[test]
fn a_service_tokens_creator_and_owner_may_not_approve_its_proposal() {
    let on = PublishPolicy {
        independent_review: true,
        ..PublishPolicy::default()
    };
    let service = intent(
        Classification::Unknown,
        CredentialPrincipal::Service {
            project_id: id("prj", 1),
            role: runbook_model::ProjectRole::Admin,
        },
        true,
    );
    let metadata = TokenMetadata {
        created_by: Some(id("usr", 1)),
        owner: Some(id("usr", 2)),
        ..TokenMetadata::default()
    };
    for n in [1u8, 2] {
        assert!(
            on.refuses_reviewer(&service, &id("usr", n), Some(&metadata)),
            "usr {n}"
        );
    }
    assert!(!on.refuses_reviewer(&service, &id("usr", 3), Some(&metadata)));
}

#[test]
fn the_memory_store_keeps_the_setting_with_the_policy() {
    let scope = TenantScope {
        org_id: id("org", 1),
        project_id: id("prj", 1),
    };
    let projection = ExecutionProjection {
        execution_id: id("exe", 1),
        runbook_id: id("rb", 1),
        version_id: id("rbv", 1),
        compiled_hash: [0; 32],
        engine_version: runbook_engine::ENGINE_VERSION,
        sequence: 0,
        status: runbook_model::ExecutionStatus::Queued,
        phase: runbook_engine::ExecutionPhase::Ordinary,
        completed_at_ms: None,
        result: serde_json::Value::Null,
        outputs: Default::default(),
        steps: vec![],
    };
    let store = MemoryExecutionStore::new(scope.clone(), projection, 1_000);
    let directory = MemoryDirectory::default();
    ready(directory.commit(DirectoryCommit {
        org_id: scope.org_id.clone(),
        expected_revision: 0,
        mutations: vec![
            DirectoryMutation::CreateOrganization {
                title: "Org".into(),
            },
            DirectoryMutation::CreateProject(ProjectRecord {
                id: scope.project_id.clone(),
                org_id: scope.org_id.clone(),
                slug: "api".into(),
                title: "API".into(),
            }),
        ],
    }))
    .unwrap();
    let authoring = MemoryAuthoring::new(store, directory).scoped(scope);
    assert!(
        !ready(authoring.publish_policy())
            .unwrap()
            .independent_review
    );
    let set = |expected, independent_review| {
        ready(authoring.commit_authoring(
            1,
            None,
            AuthoringCommand::PublishReview(Box::new(PublishCommand::SetPolicy {
                expected,
                mode: AgentPublish::Propose,
                independent_review,
                user: id("usr", 1),
                actor_credential: SubmitterCredential::Browser { id: "s".into() },
            })),
        ))
        .unwrap()
    };
    let saved = set(0, true);
    assert_eq!(saved.body["independent_review"], true);
    let policy = ready(authoring.publish_policy()).unwrap();
    assert!(policy.independent_review);
    assert_eq!(policy.revision, 1);
}
