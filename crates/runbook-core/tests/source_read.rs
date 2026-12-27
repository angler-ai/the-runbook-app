use runbook_core::directory::{
    DirectorySnapshot, OrgRole, OrganizationRecord, ProjectRecord, UserRecord,
};
use runbook_core::function_source_read::{ReadAction, ReadClaim, ReadGrant, ReadSnapshot};
use runbook_core::{catalog::TenantScope, operation_receipts::invocation::InvocationOwner};
use runbook_model::{ProjectRole, UserId};

#[test]
fn source_read_rechecks_claim_scope_and_sponsor_on_every_page() {
    let scope = TenantScope {
        org_id: "org_00000000000000000000000001".parse().unwrap(),
        project_id: "prj_00000000000000000000000001".parse().unwrap(),
    };
    let sponsor: UserId = "usr_00000000000000000000000001".parse().unwrap();
    let dir = DirectorySnapshot {
        org_id: scope.org_id.clone(),
        organization: OrganizationRecord {
            id: scope.org_id.clone(),
            title: "Org".into(),
        },
        revision: 1,
        security: Default::default(),
        agent_everyday_actions: false,
        users: [(
            sponsor.clone(),
            UserRecord {
                id: sponsor.clone(),
                name: "sponsor".into(),
                active: true,
                role: OrgRole::Member,
            },
        )]
        .into(),
        projects: [(
            scope.project_id.clone(),
            ProjectRecord {
                id: scope.project_id.clone(),
                org_id: scope.org_id.clone(),
                slug: "p".into(),
                title: "Project".into(),
            },
        )]
        .into(),
        teams: Default::default(),
        project_members: [(
            (scope.project_id.clone(), sponsor.clone()),
            ProjectRole::Admin,
        )]
        .into(),
        team_members: Default::default(),
        archived_projects: Default::default(),
    };
    let mut revoked = dir.clone();
    revoked.users.get_mut(&sponsor).unwrap().active = false;
    let mut claim = ReadClaim {
        scope,
        source: "exe_00000000000000000000000001".parse().unwrap(),
        runbook: "rb_00000000000000000000000001".parse().unwrap(),
        owner: InvocationOwner {
            invocation_id: "inv_1".into(),
            claim_id: "clm_00000000000000000000000001".parse().unwrap(),
            generation: 1,
            runner_id: "native".into(),
        },
        authorization_generation: 4,
        lease_end_ms: 4000,
        deadline_ms: 3000,
    };
    let grant = ReadGrant::approve(
        &claim,
        sponsor.clone(),
        Some([claim.runbook.clone()].into()),
        true,
        &dir,
    )
    .unwrap();
    assert!(
        ReadGrant::approve(
            &claim,
            sponsor.clone(),
            Some(Default::default()),
            true,
            &dir
        )
        .is_err()
    );
    assert!(ReadGrant::approve(&claim, sponsor.clone(), None, false, &dir).is_err());
    assert!(ReadGrant::approve(&claim, sponsor, None, true, &revoked).is_err());
    let snapshot = ReadSnapshot::new(
        &grant,
        ReadAction::Report,
        &serde_json::json!({"value": "x".repeat(400_000)}),
        [[6; 32]],
    )
    .unwrap();
    let reply = snapshot
        .page(&grant, &claim, &dir, ReadAction::Report, None, 2000)
        .unwrap();
    let cursor = reply.continuation.as_deref().unwrap();
    assert!(
        snapshot
            .page(
                &grant,
                &claim,
                &revoked,
                ReadAction::Report,
                Some(cursor),
                2001
            )
            .is_err()
    );
    assert!(
        snapshot
            .page(&grant, &claim, &dir, ReadAction::Detail, Some(cursor), 2001)
            .is_err()
    );
    assert!(
        snapshot
            .page(&grant, &claim, &dir, ReadAction::Report, Some(cursor), 3000)
            .is_err()
    );
    let mut other = claim.clone();
    other.source = "exe_00000000000000000000000002".parse().unwrap();
    assert!(
        snapshot
            .page(&grant, &other, &dir, ReadAction::Report, Some(cursor), 2001)
            .is_err()
    );
    let mut stopped = claim.clone();
    stopped.lease_end_ms = 2000;
    assert!(
        snapshot
            .page(
                &grant,
                &stopped,
                &dir,
                ReadAction::Report,
                Some(cursor),
                2001
            )
            .is_err()
    );
    stopped.lease_end_ms = claim.lease_end_ms;
    stopped.authorization_generation += 1;
    assert!(
        snapshot
            .page(
                &grant,
                &stopped,
                &dir,
                ReadAction::Report,
                Some(cursor),
                2001
            )
            .is_err()
    );
    // A separate replica builds its own view from durable data and the shared key.
    drop(snapshot);
    let second_replica = ReadSnapshot::new(
        &grant,
        ReadAction::Report,
        &serde_json::json!({"value": "x".repeat(400_000)}),
        [[7; 32], [6; 32]],
    )
    .unwrap();
    let second = second_replica
        .page(&grant, &claim, &dir, ReadAction::Report, Some(cursor), 2001)
        .unwrap();
    assert!(second.continuation.is_none());
    let changed_replica = ReadSnapshot::new(
        &grant,
        ReadAction::Report,
        &serde_json::json!({"value": "z".repeat(400_000)}),
        [[7; 32], [6; 32]],
    )
    .unwrap();
    assert_eq!(
        changed_replica
            .page(&grant, &claim, &dir, ReadAction::Report, Some(cursor), 2001)
            .unwrap_err(),
        runbook_core::StoreError::InvalidBatch("function.source_read_changed")
    );
    claim.owner.generation += 1;
    assert!(
        second_replica
            .page(&grant, &claim, &dir, ReadAction::Report, Some(cursor), 2001)
            .is_err()
    );
}

#[test]
fn cursor_hkdf_is_domain_separated() {
    let seed = [7; 32];
    let actual = runbook_core::function_source_read::cursor_key(&seed);
    assert_ne!(actual, seed);
    assert_eq!(
        runbook_core::authoring::hex(&actual),
        "51fd1a01af3f8bab04bbc3978c18d11a34e80411f716c7048ed53363abfd7d57"
    );
}
