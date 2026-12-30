//! Contract cases shared by runner registry adapters.
use runbook_core::{
    agent_directory::AgentDirectory,
    credentials::secret_hash,
    runners::{GroupProjects, NewInstall, NewRunner, RunnerError, RunnerPurpose, RunnerStore},
};
use runbook_model::{
    RunnerHeartbeatEntry, RunnerHeartbeatRequest, RunnerInstallStatus, RunnerKind,
    STANDARD_ISOLATION_WARNING, SandboxIsolation,
};

/// The org admin recorded as changing a group's projects.
const ADMIN: &str = "usr_00000000000000000000000001";

pub async fn registration_and_rejoin(
    store: &(impl RunnerStore + AgentDirectory),
    scope: runbook_core::catalog::TenantScope,
) {
    let org = &scope.org_id;
    let url = "https://runner.example";
    let bootstrap = secret_hash("bootstrap");
    let replaced = secret_hash("previous bootstrap");
    let owner = "usr_00000000000000000000000001".parse().unwrap();
    let install = NewInstall {
        id: "ri_00000000000000000000000001".parse().unwrap(),
        url: url.into(),
        version: "1.0.0".into(),
        contract_version: 2,
        vault_identity_key: Some("initial-key".into()),
        directory: secret_hash("directory"),
        release: secret_hash("release"),
        join: secret_hash("join"),
    };
    assert!(store.install_of(org).await.unwrap().is_none());
    assert!(matches!(
        store
            .set_vault_identity(org, &owner, "unregistered-key", 1)
            .await,
        Err(RunnerError::NotFound)
    ));
    store
        .create_bootstrap(org, url, &replaced, 1)
        .await
        .unwrap();
    store
        .create_bootstrap(org, url, &bootstrap, 2)
        .await
        .unwrap();
    assert!(matches!(
        store.register(&replaced, install.clone(), 3).await,
        Err(RunnerError::InvalidToken)
    ));
    let mut wrong_url = install.clone();
    wrong_url.url = "https://other.example".into();
    assert!(matches!(
        store.register(&bootstrap, wrong_url, 3).await,
        Err(RunnerError::UrlMismatch)
    ));
    let record = store
        .register(&bootstrap, install.clone(), 3)
        .await
        .unwrap();
    assert_eq!(record.vault_identity_key.as_deref(), Some("initial-key"));
    assert_eq!(
        store
            .status(org, 3)
            .await
            .unwrap()
            .vault_identity_key
            .as_deref(),
        Some("initial-key")
    );
    store
        .set_vault_identity(org, &owner, "replacement-key", 4)
        .await
        .unwrap();
    assert_eq!(
        store
            .status(org, 4)
            .await
            .unwrap()
            .vault_identity_key
            .as_deref(),
        Some("replacement-key")
    );
    assert_eq!(
        store
            .install_of(org)
            .await
            .unwrap()
            .unwrap()
            .vault_identity_key
            .as_deref(),
        Some("replacement-key")
    );
    assert_eq!(record.id, install.id);
    assert!(matches!(
        store.register(&bootstrap, install.clone(), 4).await,
        Err(RunnerError::InvalidToken)
    ));
    let directory = store
        .authenticate(&install.directory, 4)
        .await
        .unwrap()
        .unwrap();
    assert_eq!(directory.purpose, RunnerPurpose::Directory);
    assert_eq!(directory.org_id, *org);
    assert_eq!(directory.install_id, install.id);
    assert!(directory.group_id.is_none());
    for (hash, purpose) in [
        (&install.release, RunnerPurpose::Release),
        (&install.join, RunnerPurpose::Join),
    ] {
        let principal = store.authenticate(hash, 4).await.unwrap().unwrap();
        assert_eq!(principal.purpose, purpose);
        assert_eq!(principal.install_id, install.id);
        assert!(principal.group_id.is_none());
    }

    let runner = NewRunner {
        id: "rn_00000000000000000000000001".parse().unwrap(),
        group_id: "rg_00000000000000000000000001".parse().unwrap(),
        group_name: "Group".into(),
        name: "Runner".into(),
        version: "1.0.0".into(),
        claim: secret_hash("claim"),
        kind: RunnerKind::default(),
    };
    assert!(matches!(
        store
            .set_group_projects(
                org,
                &runner.group_id,
                &GroupProjects::Only(vec![]),
                ADMIN,
                5,
                None,
            )
            .await,
        Err(RunnerError::NotFound)
    ));
    assert_eq!(
        store
            .join(&install.id, &install.join, runner.clone(), 5)
            .await
            .unwrap(),
        runner.id
    );
    assert_eq!(
        store.runner_group(&install.id, &runner.id).await.unwrap(),
        Some(runner.group_id.clone())
    );
    let other_install = "ri_00000000000000000000000002".parse().unwrap();
    assert!(
        store
            .runner_group(&other_install, &runner.id)
            .await
            .unwrap()
            .is_none()
    );
    store
        .set_group_projects(
            org,
            &runner.group_id,
            &GroupProjects::Only(vec![scope.project_id.clone()]),
            ADMIN,
            5,
            None,
        )
        .await
        .unwrap();
    let mut rejoin = runner.clone();
    rejoin.id = "rn_00000000000000000000000002".parse().unwrap();
    rejoin.claim = secret_hash("reissued");
    assert_eq!(
        store
            .join(&install.id, &install.join, rejoin.clone(), 6)
            .await
            .unwrap(),
        runner.id
    );
    assert!(
        store
            .authenticate(&runner.claim, 6)
            .await
            .unwrap()
            .is_none()
    );
    let claim = store.authenticate(&rejoin.claim, 6).await.unwrap().unwrap();
    assert_eq!(claim.purpose, RunnerPurpose::Claim);
    assert_eq!(claim.runner_id.as_ref(), Some(&runner.id));
    assert_eq!(claim.group_id.as_ref(), Some(&runner.group_id));
    let status = store.status(org, 6).await.unwrap();
    assert_eq!(
        status.groups[0].projects,
        std::slice::from_ref(&scope.project_id)
    );
    assert_eq!(status.runners.len(), 1);
    assert_eq!(status.runners[0].id, runner.id);

    assert_eq!(status.status, RunnerInstallStatus::Offline);
    let heartbeat_at = 7;
    store
        .heartbeat(
            &install.id,
            &RunnerHeartbeatRequest {
                config_review_v1: None,
                groups: vec![],
                version: None,
                runners: vec![RunnerHeartbeatEntry {
                    function_restrictions: None,
                    function_error: None,
                    functions: None,
                    id: runner.id.clone(),
                    status: "ready".into(),
                    running: 1,
                    capacity: 2,
                    decision_contract: None,
                    version: None,
                    sandbox_isolation: Some(SandboxIsolation::Standard),
                }],
            },
            heartbeat_at,
        )
        .await
        .unwrap();
    let online = store.status(org, heartbeat_at + 89_999).await.unwrap();
    assert_eq!(online.status, RunnerInstallStatus::Online);
    assert_eq!(online.last_heartbeat_at, Some(heartbeat_at));
    assert_eq!(online.runners[0].last_heartbeat_at, Some(heartbeat_at));
    assert_eq!(online.runners[0].status, "ready");
    assert_eq!(online.runners[0].running, 1);
    assert_eq!(online.runners[0].capacity, 2);
    assert_eq!(online.runners[0].decision_contract, None);
    assert_eq!(
        online.runners[0].sandbox_isolation,
        Some(SandboxIsolation::Standard)
    );
    assert_eq!(online.warnings, [STANDARD_ISOLATION_WARNING]);
    // A heartbeat without a version (an older runner) keeps the version recorded at registration and join.
    assert_eq!(online.version.as_deref(), Some("1.0.0"));
    assert_eq!(online.runners[0].version, "1.0.0");
    // After an upgrade, the heartbeat's version replaces the one recorded at join.
    store
        .heartbeat(
            &install.id,
            &RunnerHeartbeatRequest {
                config_review_v1: None,
                groups: vec![],
                version: Some("1.1.0".into()),
                runners: vec![RunnerHeartbeatEntry {
                    function_restrictions: None,
                    function_error: None,
                    functions: None,
                    id: runner.id.clone(),
                    status: "ready".into(),
                    running: 1,
                    capacity: 2,
                    decision_contract: Some(runbook_model::RUNNER_DECISION_CONTRACT),
                    version: Some("1.1.0".into()),
                    sandbox_isolation: Some(SandboxIsolation::Gvisor),
                }],
            },
            heartbeat_at,
        )
        .await
        .unwrap();
    let upgraded = store.status(org, heartbeat_at + 1).await.unwrap();
    assert_eq!(upgraded.version.as_deref(), Some("1.1.0"));
    assert_eq!(upgraded.runners[0].version, "1.1.0");
    assert_eq!(
        upgraded.runners[0].sandbox_isolation,
        Some(SandboxIsolation::Gvisor)
    );
    assert!(upgraded.warnings.is_empty());
    assert_eq!(
        upgraded.runners[0].decision_contract,
        Some(runbook_model::RUNNER_DECISION_CONTRACT)
    );
    assert_eq!(
        store
            .status(org, heartbeat_at + 90_000)
            .await
            .unwrap()
            .status,
        RunnerInstallStatus::Offline
    );

    join_records_kind_and_status_reports_it(store, org, &install, &runner).await;
    group_is_single_kind(store, &install, &runner).await;
    issued_join_token_is_single_use_and_expires(store, &install, &runner).await;

    let agent = runbook_model::AgentDirectoryEntry {
        agent_id: "agt_1".into(),
        name: "checks".into(),
        project_id: scope.project_id.clone(),
        group_id: runner.group_id.clone(),
        status: runbook_model::AgentStatus::Active,
        version_id: "v1".into(),
        ceiling: runbook_model::AgentCeiling {
            runner_kind: None,
            profiles: vec!["fast".into()],
            profile_models: Default::default(),
            max_cost_usd: 0.5,
            max_tokens: 100,
            timeout_s: 60,
            credentials: vec![],
            tools: vec![],
            hosts: vec![],
            anthropic_vaults: Some(vec![runbook_model::AnthropicVaultEntry {
                name: "default".into(),
                keys: vec!["https://mcp.example.com/mcp".into()],
            }]),
        },
    };
    store.upsert_agent(&install.id, &agent, 7).await.unwrap();
    let mut second = agent.clone();
    second.agent_id = "agt_2".into();
    assert!(matches!(
        store.upsert_agent(&install.id, &second, 7).await,
        Err(RunnerError::Conflict("directory.name_taken"))
    ));
    let mut renamed = agent.clone();
    renamed.name = "new-checks".into();
    store.upsert_agent(&install.id, &renamed, 8).await.unwrap();
    store.upsert_agent(&install.id, &second, 8).await.unwrap();
    assert_eq!(
        store.project_agents(org, &scope.project_id).await.unwrap(),
        [second.clone(), renamed]
    );
    store
        .set_default_agent(org, &scope.project_id, Some(&second.name))
        .await
        .unwrap();
    assert_eq!(
        store
            .default_agent(org, &scope.project_id)
            .await
            .unwrap()
            .as_deref(),
        Some(second.name.as_str())
    );
    store
        .set_group_projects(
            org,
            &runner.group_id,
            &GroupProjects::Only(vec![]),
            ADMIN,
            8,
            None,
        )
        .await
        .unwrap();
    assert!(
        store
            .project_agents(org, &scope.project_id)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .agent_by_id(org, &second.agent_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        store.upsert_agent(&install.id, &second, 9).await,
        Err(RunnerError::Forbidden("directory.project_not_allowed"))
    ));
    store
        .remove_agent(&install.id, &second.agent_id)
        .await
        .unwrap();
    store
        .set_group_projects(
            org,
            &runner.group_id,
            &GroupProjects::Only(vec![scope.project_id.clone()]),
            ADMIN,
            5,
            None,
        )
        .await
        .unwrap();
    assert!(
        store
            .agent_by_id(org, &second.agent_id)
            .await
            .unwrap()
            .is_none()
    );
    store
        .set_default_agent(org, &scope.project_id, None)
        .await
        .unwrap();
    assert!(
        store
            .default_agent(org, &scope.project_id)
            .await
            .unwrap()
            .is_none()
    );
}

async fn join_records_kind_and_status_reports_it(
    store: &impl RunnerStore,
    org: &runbook_model::OrganizationId,
    install: &NewInstall,
    native: &NewRunner,
) {
    let anthropic = NewRunner {
        id: "rn_00000000000000000000000003".parse().unwrap(),
        group_id: "rg_00000000000000000000000003".parse().unwrap(),
        kind: RunnerKind::Anthropic,
        claim: secret_hash("anthropic claim"),
        ..native.clone()
    };
    store
        .join(&install.id, &install.join, anthropic.clone(), 90_008)
        .await
        .unwrap();
    let status = store.status(org, 90_008).await.unwrap();
    for runner in [native, &anthropic] {
        assert_eq!(
            status
                .runners
                .iter()
                .find(|view| view.id == runner.id)
                .unwrap()
                .kind,
            runner.kind
        );
        assert_eq!(
            status
                .groups
                .iter()
                .find(|view| view.id == runner.group_id)
                .unwrap()
                .kind,
            runner.kind
        );
    }
}

async fn group_is_single_kind(store: &impl RunnerStore, install: &NewInstall, native: &NewRunner) {
    let wrong_kind = NewRunner {
        kind: RunnerKind::Anthropic,
        ..native.clone()
    };
    assert!(matches!(
        store
            .join(&install.id, &install.join, wrong_kind, 90_009)
            .await,
        Err(RunnerError::Conflict("runner.group_kind_mismatch"))
    ));
}

async fn issued_join_token_is_single_use_and_expires(
    store: &impl RunnerStore,
    install: &NewInstall,
    native: &NewRunner,
) {
    let now = 7_200_000;
    let owner = "usr_00000000000000000000000001";
    let issued = secret_hash("issued for conformance");
    let expired = secret_hash("expired for conformance");
    for (hash, expires) in [(issued, now + 3_600_000), (expired, now - 1)] {
        let encoded = runbook_core::runners::join_token_hash_text(&hash);
        store
            .issue_join_token(&install.id, &encoded, owner, expires)
            .await
            .unwrap();
    }
    assert!(store.authenticate(&expired, now).await.unwrap().is_none());
    let principal = store.authenticate(&issued, now).await.unwrap().unwrap();
    assert_eq!(principal.purpose, RunnerPurpose::Join);
    assert_eq!(principal.install_id, install.id);
    let runner = NewRunner {
        claim: secret_hash("issued claim"),
        ..native.clone()
    };
    store
        .join(&install.id, &issued, runner.clone(), now)
        .await
        .unwrap();
    assert!(store.authenticate(&issued, now).await.unwrap().is_none());
    for hash in [issued, expired] {
        assert!(matches!(
            store.join(&install.id, &hash, runner.clone(), now).await,
            Err(RunnerError::InvalidToken)
        ));
    }
    store
        .join(&install.id, &install.join, runner, now)
        .await
        .unwrap();
}

/// Task 16c: a group created at join serves every project in its
/// organization; an explicit list restricts it, and switching back to all
/// projects restores agents the list had fenced off. The caller has created
/// `scope.project_id` in `scope.org_id`, and `foreign` in another org.
pub async fn group_project_access(
    store: &(impl RunnerStore + AgentDirectory),
    scope: runbook_core::catalog::TenantScope,
    foreign: &runbook_model::ProjectId,
) {
    let org = &scope.org_id;
    let url = "https://runner.example";
    let bootstrap = secret_hash("access bootstrap");
    let install = NewInstall {
        id: "ri_00000000000000000000000011".parse().unwrap(),
        url: url.into(),
        version: "1.0.0".into(),
        contract_version: 2,
        vault_identity_key: None,
        directory: secret_hash("access directory"),
        release: secret_hash("access release"),
        join: secret_hash("access join"),
    };
    store
        .create_bootstrap(org, url, &bootstrap, 1)
        .await
        .unwrap();
    store
        .register(&bootstrap, install.clone(), 2)
        .await
        .unwrap();
    let runner = NewRunner {
        id: "rn_00000000000000000000000011".parse().unwrap(),
        group_id: "rg_00000000000000000000000011".parse().unwrap(),
        group_name: "Group".into(),
        name: "Runner".into(),
        version: "1.0.0".into(),
        claim: secret_hash("access claim"),
        kind: RunnerKind::default(),
    };
    store
        .join(&install.id, &install.join, runner.clone(), 3)
        .await
        .unwrap();
    let group = |status: runbook_model::RunnerStatusView| {
        status
            .groups
            .into_iter()
            .find(|g| g.id == runner.group_id)
            .unwrap()
    };
    assert!(group(store.status(org, 3).await.unwrap()).all_projects);

    let agent = runbook_model::AgentDirectoryEntry {
        agent_id: "agt_access".into(),
        name: "access".into(),
        project_id: scope.project_id.clone(),
        group_id: runner.group_id.clone(),
        status: runbook_model::AgentStatus::Active,
        version_id: "v1".into(),
        ceiling: runbook_model::AgentCeiling {
            runner_kind: None,
            profiles: vec!["fast".into()],
            profile_models: Default::default(),
            max_cost_usd: 0.5,
            max_tokens: 100,
            timeout_s: 60,
            credentials: vec![],
            tools: vec![],
            hosts: vec![],
            anthropic_vaults: None,
        },
    };
    // Every project: the agent syncs and resolves without an explicit list.
    store.upsert_agent(&install.id, &agent, 4).await.unwrap();
    assert_eq!(
        store.project_agents(org, &scope.project_id).await.unwrap(),
        std::slice::from_ref(&agent)
    );
    // "Every project" means the org's own: another org's project, or one
    // that does not exist, is refused (no rows, no name squatting).
    let missing: runbook_model::ProjectId = "prj_00000000000000000000000088".parse().unwrap();
    for (n, project) in [foreign, &missing].into_iter().enumerate() {
        let outside = runbook_model::AgentDirectoryEntry {
            agent_id: format!("agt_outside_{n}"),
            name: format!("outside-{n}"),
            project_id: project.clone(),
            ..agent.clone()
        };
        assert!(
            matches!(
                store.upsert_agent(&install.id, &outside, 4).await,
                Err(RunnerError::Forbidden("directory.project_not_allowed"))
            ),
            "{project}"
        );
        assert!(
            store
                .agent_by_id(org, &outside.agent_id)
                .await
                .unwrap()
                .is_none()
        );
    }

    // An explicit list without the project fences the agent off at once.
    let other: runbook_model::ProjectId = "prj_00000000000000000000000077".parse().unwrap();
    store
        .set_group_projects(
            org,
            &runner.group_id,
            &GroupProjects::Only(vec![other.clone()]),
            ADMIN,
            5,
            None,
        )
        .await
        .unwrap();
    let listed = group(store.status(org, 5).await.unwrap());
    assert!(!listed.all_projects);
    assert_eq!(listed.projects, [other]);
    assert!(
        store
            .project_agents(org, &scope.project_id)
            .await
            .unwrap()
            .is_empty()
    );
    assert!(
        store
            .agent_by_id(org, &agent.agent_id)
            .await
            .unwrap()
            .is_none()
    );
    assert!(matches!(
        store.upsert_agent(&install.id, &agent, 6).await,
        Err(RunnerError::Forbidden("directory.project_not_allowed"))
    ));

    // A rejoin keeps the group's list.
    store
        .join(&install.id, &install.join, runner.clone(), 7)
        .await
        .unwrap();
    assert!(!group(store.status(org, 7).await.unwrap()).all_projects);

    // Back to every project: the agent counts again.
    store
        .set_group_projects(org, &runner.group_id, &GroupProjects::All, ADMIN, 8, None)
        .await
        .unwrap();
    assert!(group(store.status(org, 8).await.unwrap()).all_projects);
    assert_eq!(
        store
            .agent_by_id(org, &agent.agent_id)
            .await
            .unwrap()
            .map(|(_, entry)| entry),
        Some(agent.clone())
    );
    assert!(matches!(
        store
            .set_group_projects(
                org,
                &"rg_00000000000000000000000099".parse().unwrap(),
                &GroupProjects::All,
                ADMIN,
                9,
                None,
            )
            .await,
        Err(RunnerError::NotFound)
    ));
}
