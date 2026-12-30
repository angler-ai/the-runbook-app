//! A `Backends` over `runbook-core`'s in-memory stores, for router tests.
//! Host-specific backends (executions, authoring, archives) answer every
//! call with a distinctive `fake.*` error, so a response shows which one
//! was reached.
#![allow(dead_code)]
use runbook_api::{
    archives::ArchiveBackend,
    backends::{Backends, IssueOutcome, NoEntropy, TokenIssue},
    discovery::DiscoveryConfig,
    evidence::UploadSettings,
    executions::{
        ExecutionApiError, ExecutionBackend, RerunInvocation, StartIdentity, StartInvocation,
    },
    router::{Router, RouterConfig, SignIn},
    webhooks::WebhookHost,
};
use runbook_core::{
    StoreError,
    archives::job::RetentionPolicy,
    authoring::{AuthoringCommand, AuthoringFactory, AuthoringStore},
    catalog::{RunbookRecord, SkillVersion, TenantScope, VersionRecord},
    credentials::{
        CredentialError, CredentialRecord, SecretHash, issuance::TokenMetadata,
        memory::MemoryCredentials,
    },
    device_codes::DeviceCodeRecord,
    directory::{DirectoryError, memory::MemoryDirectory},
    directory_operations::{RequestReplay, StoredResponse},
    inbox::{InboxFilters, MeTasksPage, MeTasksScope},
    store::{ExecutionProjection, memory::MemoryExecutionStore},
    webhooks::{SealedSecret, SecretSealer, TargetPolicy, memory::MemoryWebhooks},
};
use runbook_model::*;
use serde_json::Value;
use std::cell::{Cell, RefCell};
use std::rc::Rc;

pub const ORIGIN: &str = "https://runbooks.example";

fn fake(area: &'static str) -> ExecutionApiError {
    ExecutionApiError::new(599, area)
}

#[derive(Clone)]
pub struct Fake {
    pub store: MemoryExecutionStore,
    pub directory: MemoryDirectory,
    pub credentials: MemoryCredentials,
    issued_tokens: Rc<RefCell<Vec<(CredentialRecord, TokenMetadata)>>>,
    pub webhooks: MemoryWebhooks,
    pub notify: runbook_core::notify::memory::MemoryNotify,
    pub random: Rc<Cell<u8>>,
    /// MCP2: the auth service's connected-app routes: each call
    /// (route, body), and what the next one answers.
    pub apps: Rc<std::cell::RefCell<FakeApps>>,
    /// SLACK1 stage 2: the app, `users.info`'s answer, and replies sent.
    pub slack: Rc<std::cell::RefCell<FakeSlack>>,
    /// What `published_versions` answers (schedule passes).
    pub published: Rc<std::cell::RefCell<Vec<runbook_core::triggers::PublishedVersion>>>,
    pub executions: FakeExecutions,
    /// Whether the webhook host can seal secrets (off: `webhooks.not_configured`).
    pub sealing: Rc<Cell<bool>>,
}

#[derive(Default)]
pub struct FakeSlack {
    pub cards: usize,
    pub events: std::collections::BTreeSet<(String, String)>,
    pub saved: Vec<(SlackAppRecord, SealedSecret, SealedSecret)>,
    pub used_by: Vec<(ProjectId, String)>,
    pub issue: Option<runbook_core::authoring::SlackAppIssue>,
    pub auth_error: Option<String>,
    pub app: Option<runbook_core::slack::SlackApp>,
    pub users_info: Option<Value>,
    /// `auth.test`'s `team_id`: the bot token's workspace (`T1` when unset).
    pub team_id: Option<String>,
    pub replies: Vec<(String, Value)>,
}

/// The connected-app calls made, and the next answer.
pub type FakeApps = (Vec<(String, Value)>, Option<Value>);

impl Fake {
    pub fn new() -> Self {
        let scope = TenantScope {
            org_id: format!("org_{:026}", 1).parse().unwrap(),
            project_id: format!("prj_{:026}", 1).parse().unwrap(),
        };
        let projection = ExecutionProjection {
            execution_id: format!("exe_{:026}", 1).parse().unwrap(),
            runbook_id: format!("rb_{:026}", 1).parse().unwrap(),
            version_id: format!("rbv_{:026}", 1).parse().unwrap(),
            compiled_hash: [0; 32],
            engine_version: runbook_engine::ENGINE_VERSION,
            sequence: 0,
            status: ExecutionStatus::Queued,
            phase: runbook_engine::ExecutionPhase::Ordinary,
            completed_at_ms: None,
            result: Value::Null,
            outputs: Default::default(),
            steps: vec![],
        };
        Self {
            store: MemoryExecutionStore::new(scope, projection, 1_000),
            directory: MemoryDirectory::default(),
            credentials: MemoryCredentials::default(),
            issued_tokens: Rc::default(),
            webhooks: MemoryWebhooks::new(1_000),
            notify: runbook_core::notify::memory::MemoryNotify::new(1_000_000),
            random: Rc::default(),
            apps: Rc::default(),
            slack: Rc::default(),
            published: Rc::default(),
            executions: FakeExecutions::default(),
            sealing: Rc::default(),
        }
    }
}

impl Fake {
    /// Org 1 with an owner who is admin of project 1, and that owner's
    /// personal token with every scope. Returns the token.
    pub async fn seed(&self) -> String {
        self.seed_as(runbook_core::directory::OrgRole::Owner).await
    }
    /// As `seed`, with another organization role.
    pub async fn seed_as(&self, role: runbook_core::directory::OrgRole) -> String {
        use runbook_core::credentials::{
            ActorKind, CredentialPrincipal, CredentialStore, Scope, TokenKind, encode_secret,
            secret_hash,
        };
        use runbook_core::directory::{
            DirectoryCommit, DirectoryMutation, DirectoryStore, ProjectRecord, UserRecord,
        };
        let id = |prefix: &str| format!("{prefix}_{:026}", 1);
        self.directory
            .commit(DirectoryCommit {
                org_id: id("org").parse().unwrap(),
                expected_revision: 0,
                mutations: vec![
                    DirectoryMutation::CreateOrganization {
                        title: "Org".into(),
                    },
                    DirectoryMutation::CreateUser(UserRecord {
                        id: id("usr").parse().unwrap(),
                        name: "Owner".into(),
                        active: true,
                        role,
                    }),
                    DirectoryMutation::CreateProject(ProjectRecord {
                        id: id("prj").parse().unwrap(),
                        org_id: id("org").parse().unwrap(),
                        slug: "api".into(),
                        title: "API".into(),
                    }),
                    DirectoryMutation::GrantProjectRole {
                        project_id: id("prj").parse().unwrap(),
                        user_id: id("usr").parse().unwrap(),
                        role: ProjectRole::Admin,
                    },
                ],
            })
            .await
            .unwrap();
        let secret = encode_secret(TokenKind::Personal, [1; 32]);
        self.credentials
            .insert(CredentialRecord {
                id: id("tok").parse().unwrap(),
                kind: TokenKind::Personal,
                hash: secret_hash(&secret),
                principal: CredentialPrincipal::User {
                    user_id: id("usr").parse().unwrap(),
                    actor: ActorKind::Human,
                },
                org_id: id("org").parse().unwrap(),
                scopes: Scope::ALL.into(),
                projects: None,
                expires_at: Some(i64::MAX),
                revoked_at: None,
                last_used_at: None,
            })
            .await
            .unwrap();
        secret
    }
}

pub fn router(sign_in: bool) -> Router<Fake> {
    Router::new(
        Fake::new(),
        RouterConfig {
            discovery: DiscoveryConfig {
                origin: ORIGIN.into(),
                minimum_cli_version: "0.1.0".into(),
                max_request_bytes: 1 << 20,
                version: runbook_api::VERSION.into(),
                schema: Default::default(),
                theme: None,
                trace_sample_ratio: None,
                step_runs: None,
            },
            authoring: Default::default(),
            uploads: UploadSettings {
                enabled: false,
                signing_key: None,
                usercontent_origin: None,
                limits: runbook_api::discovery::self_hosted_upload_limits(),
                sniff: None,
            },
            upload_limits: runbook_api::discovery::self_hosted_upload_limits(),
            sign_in: sign_in.then(SignIn::default),
        },
    )
}

/// Answers `fake.executions` for everything, unless a test sets `triggers`:
/// then `published_triggers` answers them for that runbook, and a trigger
/// call that gets as far as starting a run is recorded in `started` and
/// answered `599 fake.started` (`599 fake.duplicate` when its start key was
/// seen before).
#[derive(Clone, Default)]
pub struct FakeExecutions {
    pub triggers: Rc<RefCell<Option<FakeTriggers>>>,
    pub started: Rc<RefCell<Vec<StartIdentity>>>,
}
pub type FakeTriggers = (
    runbook_core::triggers::PublishedVersion,
    Rc<runbook_spec::ir::Triggers>,
);
impl ExecutionBackend for FakeExecutions {
    async fn search(
        &self,
        _: &TenantScope,
        _: runbook_api::search::SearchQuery,
        _origin: &str,
    ) -> Result<Value, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn execution_project(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<Option<ProjectId>, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn summary_retained(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<bool, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn tombstone_project(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<Option<ProjectId>, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn find_replay(
        &self,
        _: &TenantScope,
        identity: &StartIdentity,
    ) -> Result<Option<ExecutionView>, ExecutionApiError> {
        if self.triggers.borrow().is_none() {
            return Err(fake("fake.executions"));
        }
        if self.started.borrow().iter().any(|s| s.key == identity.key) {
            return Err(fake("fake.duplicate"));
        }
        Ok(None)
    }
    async fn start(
        &self,
        _: &TenantScope,
        invocation: StartInvocation,
    ) -> Result<ExecutionView, ExecutionApiError> {
        if self.triggers.borrow().is_none() {
            return Err(fake("fake.executions"));
        }
        self.started.borrow_mut().push(invocation.identity);
        Err(fake("fake.started"))
    }
    async fn read(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<ExecutionView, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn published_triggers(
        &self,
        scope: &TenantScope,
        runbook: &str,
    ) -> Result<
        Option<(
            runbook_core::triggers::PublishedVersion,
            std::rc::Rc<runbook_spec::ir::Triggers>,
        )>,
        ExecutionApiError,
    > {
        match &*self.triggers.borrow() {
            None => Err(fake("fake.executions")),
            Some((published, triggers)) => Ok((published.scope == *scope
                && published.runbook_id.as_str() == runbook)
                .then(|| (published.clone(), triggers.clone()))),
        }
    }
    async fn rerun_form(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
        _: Option<runbook_model::VersionSelector>,
    ) -> Result<runbook_model::RerunForm, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn rerun(
        &self,
        _: &TenantScope,
        _: RerunInvocation,
    ) -> Result<ExecutionView, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn report(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<ExecutionDocumentView, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn report_markdown(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<String, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
    async fn report_junit(
        &self,
        _: &TenantScope,
        _: &ExecutionId,
    ) -> Result<String, ExecutionApiError> {
        Err(fake("fake.executions"))
    }
}

#[derive(Clone)]
pub struct FakeAuthoring(MemoryExecutionStore, Rc<RefCell<FakeSlack>>);
impl AuthoringStore for FakeAuthoring {
    type Catalog = MemoryExecutionStore;
    fn catalog(&self) -> &MemoryExecutionStore {
        &self.0
    }
    async fn catalog_runbooks(&self) -> Result<Vec<RunbookRecord>, StoreError> {
        Err(StoreError::Backend("fake.authoring"))
    }
    async fn version_data(
        &self,
        _: &RunbookId,
        _: Option<VersionSelector>,
    ) -> Result<VersionRecord, StoreError> {
        Err(StoreError::Backend("fake.authoring"))
    }
    async fn skill_versions(&self) -> Result<Vec<SkillVersion>, StoreError> {
        Err(StoreError::Backend("fake.authoring"))
    }
    async fn commit_authoring(
        &self,
        _: u64,
        _: Option<RequestReplay>,
        command: AuthoringCommand,
    ) -> Result<StoredResponse, StoreError> {
        if matches!(command, AuthoringCommand::Publish { .. })
            && !self.1.borrow().used_by.is_empty()
        {
            if self.1.borrow().issue.is_some() {
                return Err(StoreError::InvalidBatch("slack_app.unavailable"));
            }
            return Err(StoreError::InvalidBatch("slack_trigger.overlap"));
        }
        Err(StoreError::Backend("fake.authoring"))
    }
    async fn slack_issue(
        &self,
        app: &str,
        _: bool,
    ) -> Result<Option<runbook_core::authoring::SlackAppIssue>, StoreError> {
        assert_eq!(app, "help");
        Ok(self.1.borrow().issue)
    }
    async fn slack_conflicts(
        &self,
        candidates: &[(RunbookId, Vec<runbook_spec::ir::SlackTrigger>)],
    ) -> Result<Vec<(ProjectId, String)>, StoreError> {
        assert_eq!(candidates[0].1[0].app, "help");
        Ok(self.1.borrow().used_by.clone())
    }
}
impl AuthoringFactory for FakeAuthoring {
    type Store = FakeAuthoring;
    fn scoped(&self, _: TenantScope) -> FakeAuthoring {
        self.clone()
    }
    async fn project_for_runbook(
        &self,
        _: &OrganizationId,
        _: &RunbookId,
    ) -> Result<Option<ProjectId>, StoreError> {
        if !self.1.borrow().used_by.is_empty() {
            return Ok(Some(format!("prj_{:026}", 1).parse().unwrap()));
        }
        Err(StoreError::Backend("fake.authoring"))
    }
}

#[derive(Clone)]
pub struct FakeArchives(MemoryExecutionStore);
impl ArchiveBackend for FakeArchives {
    type Store = MemoryExecutionStore;
    async fn runbook_project(
        &self,
        _: &OrganizationId,
        _: &RunbookId,
    ) -> Result<Option<ProjectId>, StoreError> {
        Err(StoreError::Backend("fake.archives"))
    }
    async fn archived_run_project(
        &self,
        _: &OrganizationId,
        _: &ExecutionId,
    ) -> Result<Option<ProjectId>, StoreError> {
        Err(StoreError::Backend("fake.archives"))
    }
    fn store(&self, _: &TenantScope) -> MemoryExecutionStore {
        self.0.clone()
    }
    fn policy(&self, _: &ProjectId) -> RetentionPolicy {
        RetentionPolicy::default()
    }
}

/// Seals reversibly, bound to its context.
pub struct FakeSealer;
impl SecretSealer for FakeSealer {
    fn seal(&self, context: &str, secret: &str) -> Result<SealedSecret, StoreError> {
        Ok(SealedSecret(format!("sealed:{context}:{secret}")))
    }
    fn open(&self, context: &str, sealed: &SealedSecret) -> Result<String, StoreError> {
        sealed
            .0
            .strip_prefix(&format!("sealed:{context}:"))
            .map(str::to_owned)
            .ok_or(StoreError::Backend("fake.sealer"))
    }
}
pub struct FakeHost {
    sealer: Option<FakeSealer>,
    random: Rc<Cell<u8>>,
}
impl WebhookHost for FakeHost {
    type Sealer = FakeSealer;
    fn sealer(&self) -> Option<&FakeSealer> {
        self.sealer.as_ref()
    }
    fn random32(&self) -> Option<[u8; 32]> {
        self.sealer.as_ref()?;
        self.random.set(self.random.get().wrapping_add(1));
        Some([self.random.get(); 32])
    }
    fn target_policy(&self) -> TargetPolicy {
        TargetPolicy::default()
    }
    async fn vet_target(&self, _: &str) -> Result<(), &'static str> {
        Err("fake.vet")
    }
}

impl Backends for Fake {
    async fn function_limit(
        &self,
        _scope: &runbook_core::catalog::TenantScope,
        _user: &runbook_model::UserId,
        change: Option<Option<i32>>,
    ) -> Result<Option<i32>, runbook_core::StoreError> {
        Ok(change.flatten())
    }
    async fn analytics(
        &self,
        _org: &runbook_model::OrganizationId,
        q: runbook_model::analytics_api::AnalyticsQuery,
    ) -> Result<serde_json::Value, runbook_core::StoreError> {
        if q.filters[4]
            .first()
            .is_some_and(|name| name == "simulate_timeout")
        {
            return Err(runbook_core::StoreError::Backend("analytics.query_timeout"));
        }
        if q.tz == "Pacific/Apia" {
            return Err(runbook_core::StoreError::InvalidBatch(
                "analytics.invalid_zone",
            ));
        }
        Ok(serde_json::json!({"status":q.filters[5]}))
    }
    type Directory = MemoryDirectory;
    type Credentials = MemoryCredentials;
    type Execution = MemoryExecutionStore;
    type SlackApps = FakeAppStore;
    async fn slack_org(&self, id: &str) -> Result<Option<OrganizationId>, StoreError> {
        Ok(self
            .slack
            .borrow()
            .saved
            .iter()
            .find(|x| x.0.id == id)
            .map(|x| x.0.org_id.clone()))
    }
    fn slack_card(&self, _: &SlackAppRecord, _: String, _: &Value) {
        self.slack.borrow_mut().cards += 1;
    }
    fn slack_apps(&self, org: &OrganizationId) -> Self::SlackApps {
        FakeAppStore(org.clone(), self.slack.clone())
    }
    type Webhooks = MemoryWebhooks;
    type Images = ();
    type ImagePermit = ();
    type WebhookHost = FakeHost;
    type Executions = FakeExecutions;
    type Authoring = FakeAuthoring;
    type Archives = FakeArchives;
    type Runners = runbook_core::runners::Unsupported;
    type Notify = runbook_core::notify::memory::MemoryNotify;

    fn directory(&self) -> MemoryDirectory {
        self.directory.clone()
    }
    fn credentials(&self) -> MemoryCredentials {
        self.credentials.clone()
    }
    fn execution(&self, scope: TenantScope) -> MemoryExecutionStore {
        self.store.scoped(scope)
    }
    fn webhooks(&self) -> MemoryWebhooks {
        self.webhooks.clone()
    }
    fn notify(&self) -> Self::Notify {
        self.notify.clone()
    }
    fn executions(&self) -> FakeExecutions {
        self.executions.clone()
    }
    fn authoring(&self) -> FakeAuthoring {
        FakeAuthoring(self.store.clone(), self.slack.clone())
    }
    fn runners(&self) -> Self::Runners {
        runbook_core::runners::Unsupported
    }
    fn archives(&self) -> FakeArchives {
        FakeArchives(self.store.clone())
    }
    async fn published_versions(
        &self,
    ) -> Result<Vec<runbook_core::triggers::PublishedVersion>, runbook_core::StoreError> {
        Ok(self.published.borrow().clone())
    }
    fn auth_methods(&self) -> Vec<String> {
        vec!["email".into()]
    }
    async fn auth_internal(
        &self,
        route: &'static str,
        body: Value,
    ) -> Result<Option<Value>, runbook_api::session::Unavailable> {
        let mut apps = self.apps.borrow_mut();
        apps.0.push((route.to_owned(), body));
        Ok(apps.1.clone())
    }
    fn webhook_host(&self) -> FakeHost {
        FakeHost {
            sealer: self.sealing.get().then_some(FakeSealer),
            random: self.random.clone(),
        }
    }
    fn images(&self) {}
    fn try_image_slot(&self) -> Option<()> {
        Some(())
    }
    fn wall_clock_ms(&self) -> i64 {
        1_000
    }
    fn slack_app(&self) -> Option<runbook_core::slack::SlackApp> {
        self.slack.borrow().app.clone()
    }
    async fn slack_api(
        &self,
        _: &str,
        method: &str,
        _: &[(&str, &str)],
        _: Option<&Value>,
    ) -> Result<Value, String> {
        let slack = self.slack.borrow();
        match (method, slack.users_info.clone()) {
            ("auth.test", _) if slack.auth_error.is_some() => {
                Err(slack.auth_error.clone().unwrap())
            }
            ("bots.info", _) => Ok(serde_json::json!({"bot":{"app_id":"A1"}})),
            ("auth.test", _) => Ok(
                serde_json::json!({"ok": true,"user_id":"U1","bot_id":"B1","granted_scopes":runbook_core::slack_apps::SCOPES, "team_id": slack.team_id.as_deref().unwrap_or("T1")}),
            ),
            ("users.info", Some(info)) => Ok(info),
            _ => Err("slack_fake".into()),
        }
    }
    async fn slack_respond(&self, url: &str, body: &Value) -> Result<(), String> {
        self.slack
            .borrow_mut()
            .replies
            .push((url.to_owned(), body.clone()));
        Ok(())
    }
    fn fill_random(&self, bytes: &mut [u8]) -> Result<(), NoEntropy> {
        for b in bytes.iter_mut() {
            self.random.set(self.random.get().wrapping_add(1));
            *b = self.random.get();
        }
        Ok(())
    }
    async fn rate_limit(
        &self,
        _: &str,
        _: u64,
        _: u32,
    ) -> Result<(), runbook_api::backends::Limited> {
        Ok(())
    }
    async fn execution_owner(
        &self,
        _: &OrganizationId,
        _: &ExecutionId,
    ) -> Result<Option<TenantScope>, StoreError> {
        Ok(None)
    }
    async fn execution_scope(
        &self,
        _: &SecretHash,
    ) -> Result<Option<TenantScope>, CredentialError> {
        Ok(None)
    }
    async fn token_issue_replay(
        &self,
        _: &OrganizationId,
        _: &str,
        _: &str,
        _: &Value,
    ) -> Result<Option<IssueOutcome>, CredentialError> {
        Ok(None)
    }
    async fn token_issue(&self, issue: &TokenIssue) -> Result<IssueOutcome, CredentialError> {
        use runbook_core::credentials::CredentialStore;
        self.credentials.insert(issue.record.clone()).await?;
        self.issued_tokens
            .borrow_mut()
            .push((issue.record.clone(), issue.metadata.clone()));
        Ok(IssueOutcome::Issued)
    }
    async fn token_insert_issued(
        &self,
        _: &CredentialRecord,
        _: &TokenMetadata,
    ) -> Result<(), CredentialError> {
        Err(CredentialError::Backend("fake.tokens"))
    }
    async fn token_metadata(
        &self,
        _: &OrganizationId,
        id: &runbook_model::TokenId,
    ) -> Result<TokenMetadata, CredentialError> {
        Ok(self
            .issued_tokens
            .borrow()
            .iter()
            .find(|(record, _)| &record.id == id)
            .map(|(_, metadata)| metadata.clone())
            .unwrap_or_default())
    }
    async fn tokens_of_org(
        &self,
        _: &OrganizationId,
    ) -> Result<Vec<(CredentialRecord, TokenMetadata)>, CredentialError> {
        Ok(self.issued_tokens.borrow().clone())
    }
    async fn device_code_by_device_hash(
        &self,
        _: &SecretHash,
    ) -> Result<Option<DeviceCodeRecord>, CredentialError> {
        Ok(None)
    }
    async fn active_orgs_of_user(&self, _: &UserId) -> Result<Vec<OrganizationId>, DirectoryError> {
        Ok(vec![])
    }
    async fn expired_step_run(
        &self,
        _: &OrganizationId,
        _: &StepRunId,
    ) -> Result<Option<(ExecutionId, ProjectId)>, StoreError> {
        Ok(None)
    }
    async fn memory_project(
        &self,
        _: &OrganizationId,
        _: &MemoryId,
    ) -> Result<Option<ProjectId>, StoreError> {
        Ok(None)
    }
    async fn runbook_project(
        &self,
        _: &OrganizationId,
        _: &RunbookId,
    ) -> Result<Option<ProjectId>, StoreError> {
        Ok(None)
    }
    async fn me_tasks(
        &self,
        _: &MeTasksScope,
        _: &InboxFilters,
        _: Option<&str>,
        _: usize,
    ) -> Result<MeTasksPage, StoreError> {
        Err(StoreError::Backend("fake.me_tasks"))
    }
}

/// An API request as a host hands it over.
pub fn request(
    method: &str,
    path: &str,
    bearer: Option<&str>,
    body: Value,
) -> runbook_api::Request {
    runbook_api::Request {
        method: method.into(),
        path: path.into(),
        query: Default::default(),
        body,
        credential: bearer.map(|b| runbook_api::Credential::Bearer(b.into())),
        idempotency_key: None,
        request_id: "req_test".into(),
        new_id: "00000000000000000000000001".into(),
        if_match: None,
        client_ip: None,
    }
}

/// Drive a router future on this thread (the fakes never wait).
pub fn run<F: std::future::Future>(future: F) -> F::Output {
    runbook_mcp::backend::block_on(future)
}

use runbook_core::slack_apps::{SlackAppError, SlackAppRecord, SlackAppStore, SlackSecrets};
pub struct FakeAppStore(OrganizationId, Rc<RefCell<FakeSlack>>);
impl SlackAppStore for FakeAppStore {
    async fn interaction(
        &self,
        _: &str,
        _: Option<runbook_core::slack_apps::Feedback<'_>>,
    ) -> Result<bool, StoreError> {
        Ok(true)
    }
    async fn accept(
        &self,
        _: &SlackAppRecord,
        event: runbook_core::slack_events::Incoming,
    ) -> Result<bool, StoreError> {
        if let runbook_core::slack_events::Incoming::Message { message: m, .. } = event
            && (m.mentioned || m.channel_kind == "im")
        {
            return Ok(self.1.borrow_mut().events.insert((m.channel, m.ts)));
        }
        Ok(false)
    }
    async fn owns_step(&self, _: &str, step: &str) -> Result<bool, StoreError> {
        Ok(step == format!("sr_{:026}", 9))
    }
    async fn get(&self, id: &str) -> Result<Option<SlackAppRecord>, StoreError> {
        Ok(self.list().await?.into_iter().find(|a| a.id == id))
    }
    async fn by_slug(&self, slug: &str) -> Result<Option<SlackAppRecord>, StoreError> {
        Ok(self.list().await?.into_iter().find(|a| a.slug == slug))
    }
    async fn list(&self) -> Result<Vec<SlackAppRecord>, StoreError> {
        Ok(self
            .1
            .borrow()
            .saved
            .iter()
            .filter(|(a, _, _)| a.org_id == self.0)
            .map(|(a, _, _)| a.clone())
            .collect())
    }
    async fn save(
        &self,
        _: runbook_core::slack_apps::SlackAppActor<'_>,
        app: &SlackAppRecord,
        create: bool,
        token: Option<SealedSecret>,
        signing: Option<SealedSecret>,
    ) -> Result<SlackAppRecord, StoreError> {
        let mut slack = self.1.borrow_mut();
        if create {
            if slack.saved.iter().any(|(a, _, _)| {
                a.org_id == self.0 && (a.api_app_id == app.api_app_id || a.slug == app.slug)
            }) {
                return Err(StoreError::InvalidBatch("slack_app.exists"));
            }
            slack.saved.push((
                app.clone(),
                token.unwrap_or_else(|| SealedSecret(String::new())),
                signing.unwrap(),
            ));
        } else {
            let row = slack
                .saved
                .iter_mut()
                .find(|v| v.0.id == app.id && v.0.org_id == self.0)
                .unwrap();
            row.0 = app.clone();
            if let Some(t) = token {
                row.1 = t;
            }
            if let Some(s) = signing {
                row.2 = s;
            }
        }
        Ok(app.clone())
    }
    async fn delete(
        &self,
        _: runbook_core::slack_apps::SlackAppActor<'_>,
        id: &str,
    ) -> Result<Vec<(ProjectId, String)>, StoreError> {
        let mut s = self.1.borrow_mut();
        if s.used_by.is_empty() {
            s.saved.retain(|v| v.0.id != id || v.0.org_id != self.0);
        }
        Ok(s.used_by.clone())
    }
    async fn sealed_secrets(&self, id: &str) -> Result<SlackSecrets, StoreError> {
        let s = self.1.borrow();
        let row = s
            .saved
            .iter()
            .find(|v| v.0.id == id && v.0.org_id == self.0)
            .ok_or(StoreError::NotFound)?;
        Ok(SlackSecrets {
            token: row.1.clone(),
            signing: row.2.clone(),
        })
    }
    async fn note_event(&self, _: &str, _: i64) -> Result<(), StoreError> {
        Ok(())
    }
    async fn note_error(&self, _: &str, _: Option<SlackAppError>) -> Result<(), StoreError> {
        Ok(())
    }
}

pub fn owner_browser(fake: &Fake) -> runbook_api::ResolvedSession {
    use runbook_core::directory::{DirectoryCommit, DirectoryMutation, DirectoryStore};
    run(fake.directory.commit(DirectoryCommit {
        org_id: format!("org_{:026}", 1).parse().unwrap(),
        expected_revision: 1,
        mutations: vec![DirectoryMutation::BindVerifiedEmail {
            user_id: format!("usr_{:026}", 1).parse().unwrap(),
            email: "owner@example.test".into(),
        }],
    }))
    .unwrap();
    use runbook_core::auth_links::{AuthLinkStore, LinkRequest};
    run(fake.directory.link_identity(
        &format!("org_{:026}", 1).parse().unwrap(),
        LinkRequest {
            auth_user_id: "owner".into(),
            verified_email: "owner@example.test".into(),
            user_id: format!("usr_{:026}", 1).parse().unwrap(),
            name: "Owner".into(),
            invitation: None,
            now_ms: 1,
        },
    ))
    .unwrap();
    runbook_api::ResolvedSession {
        auth_user_id: "owner".into(),
        email: "owner@example.test".into(),
        email_verified: true,
        name: None,
        picture_url: None,
        session_id: "browser".into(),
        issued_at_ms: None,
        publication_session_id: None,
        expires_at_ms: i64::MAX,
        mfa_verified_at: None,
        mfa_method: None,
        mfa_enrolled: Some(false),
        principal: None,
        scopes: None,
    }
}
