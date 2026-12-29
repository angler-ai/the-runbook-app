//! CF0: the native backends of the portable router (`runbook_api::Router`):
//! Postgres stores, OS entropy, the blocking image pipeline and the
//! in-memory rate limiter.
use runbook_api::backends::{Backends, IssueOutcome, Limited, NoEntropy, TokenIssue};
use runbook_core::{
    StoreError,
    catalog::TenantScope,
    credentials::{CredentialError, CredentialRecord, SecretHash, issuance::TokenMetadata},
    device_codes::DeviceCodeRecord,
    directory::DirectoryError,
    inbox::{InboxFilters, MeTasksPage, MeTasksScope},
    uploads::{ImagePipeline, ProcessedImage},
};
use runbook_model::{
    ExecutionId, MemoryId, OrganizationId, ProjectId, RunbookId, StepRunId, UserId,
};
use runbook_store_postgres::{
    DatabaseConfig, PostgresAuthoring, PostgresCredentials, PostgresDirectory,
    PostgresExecutionStore, PostgresWebhooks,
};
use serde_json::Value;
use std::sync::Arc;

/// One image through the pipeline at a time per server (UP2 fixes): a
/// finalize that would wait for it answers 503 `server.busy` instead of
/// holding a request slot in a queue.
pub(crate) type ImageSlot = Arc<tokio::sync::Semaphore>;

#[derive(Clone)]
pub struct PostgresBackends {
    pub(crate) config: DatabaseConfig,
    pub(crate) webhooks: crate::config::WebhookConfig,
    pub(crate) retention: crate::config::RetentionConfig,
    upload_quota: runbook_core::uploads::UploadQuota,
    pub(crate) image_caps: crate::images::Caps,
    pub(crate) image_slot: ImageSlot,
    /// AUTH2: the auth child, when sign-in is configured.
    pub(crate) auth: Option<Arc<crate::session::Sessions>>,
    /// HOST1: this instance's windows, used only while Postgres is
    /// unreachable.
    pub(crate) local_limits: Arc<crate::device::Limits>,
    /// HOST1 review: keys the shared windows refused, answered from memory.
    pub(crate) refused: Arc<crate::device::Refused>,
    /// STO1: object storage handle when GCS or S3 is configured.
    pub(crate) objects: Option<Arc<runbook_store_objects::ObjectStorage>>,
    /// NOTIFY1: the app's public origin, for links in email.
    pub(crate) origin: String,
    /// SLACK1 stage 2: the operator's Slack app.
    pub(crate) slack: Option<runbook_core::slack::SlackApp>,
    pub(crate) slack_access: Arc<crate::slack_starts::AccessCache>,
    /// R0-1: the runner signing keys.
    pub(crate) signer: crate::signing::ServerSigner,
    /// R0-2: the runner settings.
    pub(crate) runner: crate::config::RunnerConfig,
    runner_fetch_slots: Arc<tokio::sync::Semaphore>,
}

impl PostgresBackends {
    pub fn new(
        server: &crate::config::ServerConfig,
        image_slot: ImageSlot,
        auth: Option<Arc<crate::session::Sessions>>,
    ) -> Self {
        let objects = server.blob_store.build_storage().ok().flatten();
        Self {
            config: server.database.clone(),
            webhooks: server.webhooks.clone(),
            retention: server.retention.clone(),
            upload_quota: runbook_core::uploads::quota(&server.uploads.limits),
            image_caps: server.uploads.image_caps(),
            image_slot,
            auth,
            local_limits: Arc::default(),
            refused: Arc::default(),
            objects,
            origin: server.origin.clone(),
            slack: server.slack.clone(),
            slack_access: server.slack_access.clone(),
            signer: crate::signing::ServerSigner::new(&server.database, &server.webhooks),
            runner: server.runner.clone(),
            runner_fetch_slots: Arc::new(tokio::sync::Semaphore::new(2)),
        }
    }
}

/// HOST1 review: the longest a rate-limited request waits for a database
/// connection before it is refused (503), instead of the pool's 30 s.
pub const LIMIT_ACQUIRE: std::time::Duration = std::time::Duration::from_secs(2);

/// CF0: the router's configuration from the server's.
pub fn router_config(server: &crate::config::ServerConfig) -> runbook_api::router::RouterConfig {
    runbook_api::router::RouterConfig {
        discovery: runbook_api::discovery::DiscoveryConfig {
            origin: server.origin.clone(),
            minimum_cli_version: "0.1.0".into(),
            max_request_bytes: server.max_request_bytes as u64,
            version: runbook_api::VERSION.into(),
            schema: [("postgres".to_owned(), u64::from(server.schema_version))].into(),
            theme: server.theme.clone(),
            trace_sample_ratio: crate::telemetry::advertised_ratio(),
            step_runs: server.database.step_cap(),
        },
        authoring: runbook_api::authoring::AuthoringLimits {
            v06_formats: crate::v06_formats_enabled(),
            v07_formats: std::env::var("RUNBOOK_ENABLE_V07_FORMATS").as_deref() == Ok("1"),
            ..server.authoring.clone()
        },
        uploads: server.uploads.settings(&server.origin),
        upload_limits: server.uploads.advertised_limits(),
        sign_in: server
            .auth
            .as_ref()
            .map(|auth| runbook_api::router::SignIn {
                allowed_domains: auth.allowed_domains.clone(),
            }),
    }
}

fn issue_outcome(outcome: runbook_store_postgres::IssueOutcome) -> IssueOutcome {
    match outcome {
        runbook_store_postgres::IssueOutcome::Issued => IssueOutcome::Issued,
        runbook_store_postgres::IssueOutcome::AlreadyIssued => IssueOutcome::AlreadyIssued,
        runbook_store_postgres::IssueOutcome::KeyReused => IssueOutcome::KeyReused,
    }
}

/// D51 on this host: [`crate::images::process`] on a blocking thread. The
/// caller holds the image slot, so one image is decoded at a time.
pub struct NativeImages {
    caps: crate::images::Caps,
}
impl ImagePipeline for NativeImages {
    async fn process(
        &self,
        bytes: Vec<u8>,
        content_type: &str,
    ) -> Result<Option<ProcessedImage>, &'static str> {
        let content_type = content_type.to_owned();
        let caps = self.caps;
        // A decoder panic is a file we cannot read, never a server crash.
        let image = tokio::task::spawn_blocking(move || {
            crate::images::process(&bytes, &content_type, caps)
        })
        .await
        .map_err(|_| "upload.image_invalid")??;
        Ok(Some(ProcessedImage {
            bytes: image.bytes,
            content_type: image.content_type.into(),
            width: image.width,
            height: image.height,
            thumbnail: image.thumbnail,
        }))
    }
}

impl Backends for PostgresBackends {
    async fn assistant(
        &self,
        config: runbook_api::router::RouterConfig,
        r: runbook_api::Request,
    ) -> runbook_api::problem::Response {
        crate::assistant::handle(self, config, r).await
    }
    fn v06_formats_enabled(&self) -> bool {
        crate::v06_formats_enabled()
    }
    async fn function_limit(
        &self,
        scope: &runbook_core::catalog::TenantScope,
        user: &runbook_model::UserId,
        change: Option<Option<i32>>,
    ) -> Result<Option<i32>, runbook_core::StoreError> {
        runbook_store_postgres::function_capacity::limit(&self.config, Some((scope, user)), change)
            .await
    }
    async fn report_settings(
        &self,
        org: &runbook_model::OrganizationId,
        settings: Option<runbook_model::analytics_api::CostReportSettings>,
    ) -> Result<runbook_model::analytics_api::CostReportSettings, runbook_core::StoreError> {
        runbook_store_postgres::cost_reports::settings(&self.config, org, settings).await
    }
    async fn analytics(
        &self,
        _org: &runbook_model::OrganizationId,
        q: runbook_model::analytics_api::AnalyticsQuery,
    ) -> Result<serde_json::Value, runbook_core::StoreError> {
        runbook_store_postgres::analytics::query(&self.config, _org, q).await
    }
    type Directory = PostgresDirectory;
    type Credentials = PostgresCredentials;
    type Execution = PostgresExecutionStore;
    type Webhooks = PostgresWebhooks;
    type Images = NativeImages;
    type ImagePermit = tokio::sync::OwnedSemaphorePermit;
    type WebhookHost = crate::webhooks::ServerHost;
    type Executions = crate::executions::PostgresExecutionBackend;
    type Authoring = PostgresAuthoring;
    type Archives = crate::daily_archives::PostgresArchiveBackend;
    type Runners = runbook_store_postgres::PostgresRunners;
    type Notify = runbook_store_postgres::PostgresNotify;

    fn directory(&self) -> PostgresDirectory {
        PostgresDirectory::new(self.config.clone())
    }
    fn credentials(&self) -> PostgresCredentials {
        PostgresCredentials::new(self.config.clone())
    }
    fn execution(&self, scope: TenantScope) -> PostgresExecutionStore {
        PostgresExecutionStore::new(self.config.clone(), scope).with_objects(self.objects.clone())
    }
    async fn slack_org(
        &self,
        id: &str,
    ) -> Result<Option<runbook_model::OrganizationId>, runbook_core::StoreError> {
        PostgresExecutionStore::slack_org(&self.config, id).await
    }
    fn slack_card(
        &self,
        app: &runbook_core::slack_apps::SlackAppRecord,
        token: String,
        event: &Value,
    ) {
        crate::slack_cards::enqueue(self, app, token, event);
    }
    fn wake_slack(&self) {
        crate::slack_replies::WAKE.notify_one();
        crate::slack_starts::WAKE.notify_one()
    }
    type SlackApps = PostgresExecutionStore;
    fn slack_apps(&self, org: &runbook_model::OrganizationId) -> Self::SlackApps {
        runbook_api::backends::org_store(self, org)
    }
    fn webhooks(&self) -> PostgresWebhooks {
        PostgresWebhooks::new(self.config.clone())
    }
    fn notify(&self) -> runbook_store_postgres::PostgresNotify {
        runbook_store_postgres::PostgresNotify::new(self.config.clone())
    }
    fn origin(&self) -> String {
        self.origin.clone()
    }
    fn executions(&self) -> crate::executions::PostgresExecutionBackend {
        crate::executions::PostgresExecutionBackend {
            upload_quota: self.upload_quota.clone(),
            config: self.config.clone(),
            objects: self.objects.clone(),
        }
    }

    async fn function_bindings(
        &self,
        scope: &TenantScope,
        group: &str,
    ) -> Result<
        std::collections::BTreeMap<String, runbook_core::function_admission::ReviewedBinding>,
        StoreError,
    > {
        use runbook_core::runners::RunnerStore;
        let now = self.wall_clock_ms();
        let registry = self
            .runners()
            .status(&scope.org_id, now)
            .await
            .map_err(|_| StoreError::Backend("runner.unavailable"))?;
        Ok(runbook_core::function_admission::group_bindings(
            &registry,
            &scope.project_id,
            group,
            now,
        ))
    }

    async fn find_invocation(
        &self,
        _org: &runbook_model::OrganizationId,
        _id: &str,
    ) -> Result<Option<runbook_core::webhooks::FunctionInvocation>, StoreError> {
        self.webhooks().lookup_invocation(_org, _id).await
    }

    async fn due_invocations(
        &self,
        org: &runbook_model::OrganizationId,
        projects: &[String],
        group: &str,
    ) -> Result<Vec<(runbook_core::webhooks::FunctionInvocation, i64)>, StoreError> {
        self.webhooks()
            .ready_invocations(org, projects, group)
            .await
    }

    async fn claim_invocation(
        &self,
        _invocation: &runbook_core::webhooks::FunctionInvocation,
        _worker: &runbook_model::RunnerId,
        _claim_id: &runbook_model::ClaimId,
        _request_digest: Option<&str>,
    ) -> Result<runbook_core::webhooks::InvocationClaim, StoreError> {
        self.webhooks()
            .claim_invocation(_invocation, _worker, _claim_id, _request_digest)
            .await
    }

    async fn live_invocation(
        &self,
        _invocation: &runbook_core::webhooks::FunctionInvocation,
        _worker: &runbook_model::RunnerId,
        _claim_id: &runbook_model::ClaimId,
        _generation: u64,
    ) -> Result<runbook_core::webhooks::InvocationClaim, StoreError> {
        self.webhooks()
            .live_invocation(_invocation, _worker, _claim_id, _generation)
            .await
    }

    async fn deny_invocation_admission(
        &self,
        invocation: &runbook_core::webhooks::FunctionInvocation,
        reason: &'static str,
    ) -> Result<bool, StoreError> {
        self.webhooks()
            .deny_invocation_admission(invocation, reason)
            .await
    }

    async fn heartbeat_invocation(
        &self,
        _claim: &runbook_core::webhooks::InvocationClaim,
    ) -> Result<i64, StoreError> {
        self.webhooks().heartbeat_invocation(_claim).await
    }

    async fn report_invocation(
        &self,
        _claim: &runbook_core::webhooks::InvocationClaim,
        _outcome: runbook_core::webhooks::InvocationOutcome,
    ) -> Result<(), StoreError> {
        self.webhooks().report_invocation(_claim, _outcome).await
    }

    async fn invocation_operation(
        &self,
        claim: &runbook_core::webhooks::InvocationClaim,
    ) -> Result<Option<runbook_model::function::FunctionOperation>, StoreError> {
        use runbook_core::operation_receipts::ReservationOutcome as Outcome;
        if !claim.receipt_required() {
            return Ok(None);
        }
        let mut secret = [0; 32];
        self.fill_random(&mut secret)
            .map_err(|_| StoreError::Backend("server.entropy"))?;
        let reservation = claim.receipt_reservation(secret)?;
        let outcome = self
            .execution(claim.invocation.scope.clone())
            .reserve_invocation_receipt(&reservation)
            .await?;
        let receipt = match outcome {
            Outcome::Execute(receipt) | Outcome::RecoverReadOnly(receipt) => receipt,
            Outcome::Waiting(receipt) if receipt.owner.as_ref() == Some(&reservation.owner) => {
                receipt
            }
            Outcome::Replay(receipt) => {
                self.webhooks()
                    .report_invocation(
                        claim,
                        runbook_core::webhooks::InvocationOutcome {
                            exit_code: None,
                            outputs: Some(receipt.outputs),
                            failure: None,
                            retryable: false,
                            logs: Vec::new(),
                            compute: None,
                            report_digest: None,
                        },
                    )
                    .await?;
                return Err(StoreError::InvalidBatch("receipt.recorded"));
            }
            Outcome::OutcomeUnknown(_) | Outcome::ResultExpired(_) => {
                let code = match outcome {
                    Outcome::OutcomeUnknown(_) => "receipt.outcome_unknown",
                    _ => "receipt.result_expired",
                };
                self.webhooks()
                    .report_invocation(
                        claim,
                        runbook_core::webhooks::InvocationOutcome {
                            exit_code: None,
                            outputs: None,
                            failure: Some(code.into()),
                            retryable: false,
                            logs: Vec::new(),
                            compute: None,
                            report_digest: None,
                        },
                    )
                    .await?;
                return Err(StoreError::InvalidBatch(code));
            }
            Outcome::Waiting(_) => return Err(StoreError::InvalidBatch("receipt.waiting")),
        };
        Ok(Some(runbook_model::function::FunctionOperation {
            reference: runbook_core::authoring::hex(&receipt.id.key_hmac),
            provider_ref: receipt.provider_ref,
        }))
    }

    async fn invocation_receipt_action(
        &self,
        claim: &runbook_core::webhooks::InvocationClaim,
        action: runbook_core::operation_receipts::ReceiptAction,
    ) -> Result<Option<String>, StoreError> {
        use runbook_core::operation_receipts::{ReceiptAction, ReservationOutcome as Outcome};
        if !claim.receipt_required() {
            return Err(StoreError::InvalidBatch("receipt.invalid_key"));
        }
        if let ReceiptAction::Send { connection_id, .. } = &action {
            let wanted = claim
                .invocation
                .target
                .execution
                .connections
                .get(connection_id)
                .ok_or(StoreError::InvalidBatch("function.binding_changed"))?;
            if !wanted.permits_mutation {
                return Err(StoreError::InvalidBatch("function.binding_changed"));
            }
        }
        let mut secret = [0; 32];
        self.fill_random(&mut secret)
            .map_err(|_| StoreError::Backend("server.entropy"))?;
        let reservation = claim.receipt_reservation(secret)?;
        let store = self.execution(claim.invocation.scope.clone());
        let outcome = store.reserve_invocation_receipt(&reservation).await?;
        let receipt = match outcome {
            Outcome::Execute(receipt)
            | Outcome::Waiting(receipt)
            | Outcome::RecoverReadOnly(receipt)
                if receipt.owner.as_ref() == Some(&reservation.owner) =>
            {
                receipt
            }
            _ => return Err(StoreError::InvalidBatch("receipt.invalid_transition")),
        };
        let result = store
            .advance_invocation_receipt(&receipt.id, &reservation.owner, receipt.revision, action)
            .await?;
        Ok(result.exchange.map(|exchange| exchange.exchange_id))
    }

    async fn audit_invocation_read(
        &self,
        claim: &runbook_core::webhooks::InvocationClaim,
        action: runbook_core::function_source_read::ReadAction,
        bytes: Option<usize>,
    ) -> Result<(), StoreError> {
        self.webhooks()
            .audit_invocation_read(claim, action, bytes)
            .await
    }
    async fn invocation_report_replayed(
        &self,
        invocation: &runbook_core::webhooks::FunctionInvocation,
        worker: &runbook_model::RunnerId,
        claim: &runbook_model::ClaimId,
        generation: u64,
        digest: &str,
    ) -> Result<bool, StoreError> {
        self.webhooks()
            .invocation_report_replayed(invocation, worker, claim, generation, digest)
            .await
    }
    async fn record_invocation_cost(
        &self,
        job: &runbook_core::webhooks::FunctionInvocation,
        claim: &runbook_model::ClaimId,
        runner: &runbook_model::RunnerId,
        cost: &runbook_model::StepCost,
    ) -> Result<(), StoreError> {
        self.webhooks()
            .record_invocation_cost(job, claim, runner, cost)
            .await
    }
    async fn function_runs(
        &self,
        scope: &TenantScope,
        query: runbook_model::function_runs::FunctionRunQuery,
    ) -> Result<Vec<runbook_model::function_runs::FunctionRunDetail>, StoreError> {
        self.execution(scope.clone()).function_runs(query).await
    }
    async fn queue_function_test(
        &self,
        scope: &TenantScope,
        draft: runbook_core::function_admission::DraftFunctionTest,
    ) -> Result<Value, StoreError> {
        self.execution(scope.clone())
            .queue_function_test(draft)
            .await
    }

    async fn function_test_result(
        &self,
        scope: &TenantScope,
        actor: &UserId,
        id: &str,
    ) -> Result<Value, StoreError> {
        self.execution(scope.clone())
            .function_test_result(actor, id)
            .await
    }

    async fn load_function_test(
        &self,
        org: &OrganizationId,
        id: &str,
    ) -> Result<
        Option<(
            TenantScope,
            runbook_core::function_admission::DraftFunctionTest,
            runbook_core::function_admission::DraftTestState,
        )>,
        StoreError,
    > {
        runbook_api::backends::org_store(self, org)
            .load_function_test(id)
            .await
    }

    async fn update_function_test(
        &self,
        scope: &TenantScope,
        draft: &runbook_core::function_admission::DraftFunctionTest,
        update: runbook_core::function_admission::DraftTestUpdate,
    ) -> Result<Value, StoreError> {
        self.execution(scope.clone())
            .update_function_test(draft, update)
            .await
    }

    fn receipt_detail_retention_ms(&self, project: &runbook_model::ProjectId) -> i64 {
        let live_days = self.retention.policy_for(project).live_days.unwrap_or(30);
        i64::from(live_days.min(30)) * 24 * 3_600_000
    }

    fn operation_receipts(
        &self,
        scope: &TenantScope,
    ) -> Option<impl runbook_core::operation_receipts::OperationReceiptStore> {
        Some(self.execution(scope.clone()))
    }

    fn authoring(&self) -> PostgresAuthoring {
        PostgresAuthoring::new(self.config.clone())
    }
    async fn git_authoring(
        &self,
        request: &runbook_api::Request,
        limits: &runbook_api::authoring::AuthoringLimits,
    ) -> Option<runbook_api::problem::Response> {
        let mut authoring = runbook_api::authoring::AuthoringService::new(
            self.directory(),
            self.credentials(),
            self.authoring(),
            limits.clone(),
        );
        if request.path.ends_with("/sync")
            && (request.body.get("dependencies").is_some()
                || runbook_api::authoring::sync_uses_functions(&request.body))
            && let Ok(credential) = request.credential_record(&self.credentials()).await
        {
            use runbook_core::runners::RunnerStore;
            if let Ok(registry) = self
                .runners()
                .status(&credential.org_id, self.wall_clock_ms())
                .await
            {
                authoring = authoring.with_function_registry(registry);
            }
        }
        Some(authoring.handle_git(request).await)
    }

    async fn published_versions(
        &self,
    ) -> Result<Vec<runbook_core::triggers::PublishedVersion>, runbook_core::StoreError> {
        runbook_store_postgres::published_versions(&self.config).await
    }
    fn runners(&self) -> runbook_store_postgres::PostgresRunners {
        runbook_store_postgres::PostgresRunners::new(self.config.clone())
    }
    async fn trace_authenticated_runner<T>(&self, work: impl std::future::Future<Output = T>) -> T {
        crate::telemetry::authenticated_runner(work).await
    }
    fn label_execution_trace(
        &self,
        scope: &runbook_core::catalog::TenantScope,
        run: &runbook_model::ExecutionId,
        step: &runbook_model::StepRunId,
    ) {
        crate::telemetry::label_execution(scope, run, step);
    }
    fn trace_id(&self) -> Option<String> {
        crate::telemetry::active_trace_id()
    }
    fn warn(&self, component: &str, message: &str) {
        crate::log::warning(component, message);
    }

    fn runner_private_networks(&self) -> bool {
        self.runner.private_networks
    }
    async fn runner_fetch(
        &self,
        mut request: runbook_api::runner_proxy::RunnerHttpRequest,
    ) -> Result<runbook_api::runner_proxy::RunnerHttpResponse, &'static str> {
        let config = self.runner.clone();
        // A system DNS lookup may outlive a request timeout. Its blocking
        // task keeps the slot until it exits, bounding stranded lookups.
        let slot = self
            .runner_fetch_slots
            .clone()
            .try_acquire_owned()
            .map_err(|_| "runner.unreachable")?;
        let trace = crate::telemetry::client_context();
        crate::telemetry::inject(&trace, &mut request.headers);
        let fetch = tokio::task::spawn_blocking(move || {
            let _slot = slot;
            crate::runner_proxy::fetch(&config, request)
        });
        let deadline = std::time::Duration::from_millis(runbook_api::runner_proxy::TIMEOUT_MS);
        let result = match tokio::time::timeout(deadline, fetch).await {
            Ok(answer) => answer.unwrap_or(Err("runner.unreachable")),
            Err(_) => Err("runner.timeout"),
        };
        crate::telemetry::finish(
            &trace,
            result.as_ref().ok().map(|answer| answer.status),
            false,
        );
        result
    }
    fn archives(&self) -> crate::daily_archives::PostgresArchiveBackend {
        crate::daily_archives::PostgresArchiveBackend {
            config: self.config.clone(),
            retention: self.retention.clone(),
            objects: self.objects.clone(),
        }
    }
    fn auth_methods(&self) -> Vec<String> {
        self.auth
            .as_ref()
            .map(|auth| auth.methods())
            .unwrap_or_default()
    }
    fn webhook_host(&self) -> crate::webhooks::ServerHost {
        crate::webhooks::ServerHost::new(&self.webhooks)
    }
    fn images(&self) -> NativeImages {
        NativeImages {
            caps: self.image_caps,
        }
    }
    fn try_image_slot(&self) -> Option<tokio::sync::OwnedSemaphorePermit> {
        self.image_slot.clone().try_acquire_owned().ok()
    }
    async fn auth_internal(
        &self,
        route: &'static str,
        body: serde_json::Value,
    ) -> Result<Option<serde_json::Value>, runbook_api::session::Unavailable> {
        match &self.auth {
            Some(sessions) => sessions.auth_internal(route, &body).await,
            None => Ok(None),
        }
    }
    fn slack_app(&self) -> Option<runbook_core::slack::SlackApp> {
        self.slack.clone()
    }
    async fn slack_api(
        &self,
        token: &str,
        method: &str,
        query: &[(&str, &str)],
        body: Option<&serde_json::Value>,
    ) -> Result<serde_json::Value, String> {
        use runbook_core::slack::SlackTransport;
        crate::slack_http::SlackHttp
            .slack_api(token, method, query, body)
            .await
    }
    async fn slack_respond(&self, url: &str, body: &serde_json::Value) -> Result<(), String> {
        crate::slack_http::SlackHttp.respond(url, body).await
    }
    async fn signing_keys(
        &self,
    ) -> Result<runbook_core::signing::KeyRing, runbook_core::signing::SigningError> {
        self.signer.ring().await
    }
    async fn jwks(
        &self,
    ) -> Result<runbook_core::signing::Jwks, runbook_core::signing::SigningError> {
        self.signer.jwks().await
    }
    fn wall_clock_ms(&self) -> i64 {
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .ok()
            .and_then(|d| i64::try_from(d.as_millis()).ok())
            .unwrap_or(-1)
    }
    fn fill_random(&self, bytes: &mut [u8]) -> Result<(), NoEntropy> {
        getrandom::fill(bytes).map_err(|_| NoEntropy)
    }
    /// HOST1: the windows live in Postgres, so every replica on the
    /// database counts against one limit. HOST1 review: a key already
    /// known refused is refused from memory; a busy pool or a failing query
    /// fails closed (`Limited::Unavailable`, 503) within
    /// [`LIMIT_ACQUIRE`]; only an unreachable database falls back to this
    /// instance's own windows.
    async fn rate_limit(&self, key: &str, window_ms: u64, limit: u32) -> Result<(), Limited> {
        use runbook_store_postgres::RateLimitError;
        if let Some(retry) = self.refused.check(key) {
            return Err(Limited::Retry(retry));
        }
        match runbook_store_postgres::rate_limit_hit(
            &self.config,
            key,
            window_ms,
            limit,
            LIMIT_ACQUIRE,
        )
        .await
        {
            Ok(Ok(())) => Ok(()),
            Ok(Err(retry)) => {
                self.refused.remember(key, retry);
                Err(Limited::Retry(retry))
            }
            Err(RateLimitError::Unreachable) => self
                .local_limits
                .hit(key, std::time::Duration::from_millis(window_ms), limit)
                .map_err(Limited::Retry),
            Err(RateLimitError::Busy | RateLimitError::Failed) => Err(Limited::Unavailable),
        }
    }
    async fn execution_owner(
        &self,
        org: &OrganizationId,
        execution: &ExecutionId,
    ) -> Result<Option<TenantScope>, StoreError> {
        Ok(
            runbook_store_postgres::execution_owner(&self.config, execution)
                .await?
                .filter(|scope| &scope.org_id == org),
        )
    }
    async fn execution_scope(
        &self,
        hash: &SecretHash,
    ) -> Result<Option<TenantScope>, CredentialError> {
        self.credentials().execution_scope(hash).await
    }
    async fn token_issue_replay(
        &self,
        org: &OrganizationId,
        principal: &str,
        key: &str,
        payload: &serde_json::Value,
    ) -> Result<Option<IssueOutcome>, CredentialError> {
        Ok(self
            .credentials()
            .issue_replay(org, principal, key, payload)
            .await?
            .map(issue_outcome))
    }
    async fn token_issue(&self, issue: &TokenIssue) -> Result<IssueOutcome, CredentialError> {
        let issue = runbook_store_postgres::TokenIssue {
            record: issue.record.clone(),
            metadata: issue.metadata.clone(),
            principal: issue.principal.clone(),
            key: issue.key.clone(),
            payload: issue.payload.clone(),
            response: issue.response.clone(),
        };
        Ok(issue_outcome(self.credentials().issue(&issue).await?))
    }
    async fn token_insert_issued(
        &self,
        record: &CredentialRecord,
        metadata: &TokenMetadata,
    ) -> Result<(), CredentialError> {
        self.credentials().insert_issued(record, metadata).await
    }
    async fn token_metadata(
        &self,
        org: &OrganizationId,
        id: &runbook_model::TokenId,
    ) -> Result<TokenMetadata, CredentialError> {
        self.credentials().metadata(org, id).await
    }
    async fn tokens_of_org(
        &self,
        org: &OrganizationId,
    ) -> Result<Vec<(CredentialRecord, TokenMetadata)>, CredentialError> {
        self.credentials().list_org(org).await
    }
    async fn device_code_by_device_hash(
        &self,
        device_code_hash: &SecretHash,
    ) -> Result<Option<DeviceCodeRecord>, CredentialError> {
        self.credentials()
            .device_code_by_device_hash(device_code_hash)
            .await
    }
    async fn active_orgs_of_user(
        &self,
        user: &UserId,
    ) -> Result<Vec<OrganizationId>, DirectoryError> {
        self.directory().active_orgs_of_user(user).await
    }
    async fn expired_step_run(
        &self,
        org: &OrganizationId,
        step_run: &StepRunId,
    ) -> Result<Option<(ExecutionId, ProjectId)>, StoreError> {
        runbook_api::backends::org_store(self, org)
            .expired_step_run(org, step_run)
            .await
    }
    async fn memory_project(
        &self,
        org: &OrganizationId,
        id: &MemoryId,
    ) -> Result<Option<ProjectId>, StoreError> {
        runbook_api::backends::org_store(self, org)
            .memory_project(org, id)
            .await
    }
    async fn runbook_project(
        &self,
        org: &OrganizationId,
        id: &RunbookId,
    ) -> Result<Option<ProjectId>, StoreError> {
        runbook_api::backends::org_store(self, org)
            .runbook_project(org, id)
            .await
    }
    async fn me_tasks(
        &self,
        scope: &MeTasksScope,
        filters: &InboxFilters,
        cursor: Option<&str>,
        limit: usize,
    ) -> Result<MeTasksPage, StoreError> {
        PostgresAuthoring::new(self.config.clone())
            .me_tasks(scope, filters, cursor, limit)
            .await
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn receipt_details_follow_project_live_retention_up_to_thirty_days() {
        let mut server = crate::config::ServerConfig::new(
            DatabaseConfig::from_values(Some("postgres://unused@localhost/unused".into()), None)
                .unwrap(),
            "https://runbooks.example",
            "127.0.0.1:1",
        )
        .unwrap();
        let shorter: runbook_model::ProjectId = "prj_00000000000000000000000001".parse().unwrap();
        let unlimited: runbook_model::ProjectId = "prj_00000000000000000000000002".parse().unwrap();
        let inherited = "prj_00000000000000000000000003".parse().unwrap();
        server.retention.defaults.live_days = Some(40);
        server.retention.projects.insert(
            shorter.clone(),
            crate::config::PolicyOverride {
                live_days: Some(Some(7)),
                ..Default::default()
            },
        );
        server.retention.projects.insert(
            unlimited.clone(),
            crate::config::PolicyOverride {
                live_days: Some(None),
                ..Default::default()
            },
        );
        let backends =
            PostgresBackends::new(&server, Arc::new(tokio::sync::Semaphore::new(1)), None);
        assert_eq!(
            backends.receipt_detail_retention_ms(&shorter),
            7 * 86_400_000
        );
        for project in [unlimited, inherited] {
            assert_eq!(
                backends.receipt_detail_retention_ms(&project),
                30 * 86_400_000
            );
        }
    }

    /// CF0 review 3: the router's future for one request stays small, so a
    /// deep poll chain (an `/mcp` message calling the router) fits the
    /// worker's stack, and wasm's. Each area's future is boxed in
    /// `Router::dispatch`; this is the state machine left on the stack.
    #[test]
    fn the_router_future_is_small() {
        let server = crate::config::ServerConfig::new(
            DatabaseConfig::from_values(Some("postgres://unused@localhost/unused".into()), None)
                .unwrap(),
            "https://runbooks.example",
            "127.0.0.1:1",
        )
        .unwrap();
        let router = runbook_api::router::Router::new(
            PostgresBackends::new(&server, Arc::new(tokio::sync::Semaphore::new(1)), None),
            router_config(&server),
        );
        let request = runbook_api::Request {
            method: "GET".into(),
            path: "/v1/me".into(),
            query: Default::default(),
            body: serde_json::Value::Null,
            credential: None,
            idempotency_key: None,
            request_id: "req_test".into(),
            new_id: "00000000000000000000000001".into(),
            if_match: None,
            client_ip: None,
        };
        let size = std::mem::size_of_val(&router.handle(request));
        println!("router future: {size} bytes");
        // 43,432 bytes in a debug build before the boxing; 632 after.
        assert!(size <= 1024, "the router future is {size} bytes");
    }
}
