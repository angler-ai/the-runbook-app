//! Public function webhook management. The runner path accepts only leases
//! created from these reviewed, immutable target generations.
use super::*;
use crate::{backends::Backends, executions::ExecutionBackend};
use runbook_core::{
    authoring::{AuthoringFactory, AuthoringStore},
    function_admission::{self, ReviewedBinding},
    function_store::FunctionStore,
    runners::RunnerStore,
    signing::{JwtSigner, KeyPurpose, WEBHOOK_REVIEW_TYP, verify},
    webhooks::{
        FunctionWebhookChange, FunctionWebhookTarget, InvocationFilter, StoredInvocation,
        SubscriptionTarget,
    },
};
use runbook_model::{
    ConfirmFunctionWebhookReviewRequest, FunctionInvocationPage, FunctionInvocationView,
    FunctionWebhookRedelivery, FunctionWebhookReviewOperation, FunctionWebhookReviewRequest,
    FunctionWebhookReviewView, StopFunctionWebhookRequest, UserId, WebhookTargetDeliveryPage,
    WebhookTargetDeliveryView, WebhookTargetPage, WebhookTargetView,
    function::FunctionExecutionPin,
};
use runbook_spec::{DataSchema, DataType, DefaultValue, functions::RuntimeSelector};
use serde::{Deserialize, Serialize};

const STALE: Failure = (409, "function.review_stale");
const FORBIDDEN: Failure = (403, "auth.forbidden");
const REVIEW_MS: i64 = 15 * 60 * 1000;

struct ReviewOperation {
    request: FunctionWebhookReviewRequest,
    redelivery: Option<DeliveryId>,
}

#[derive(Serialize, Deserialize)]
struct Prepared {
    actor: UserId,
    request: FunctionWebhookReviewRequest,
    target: FunctionWebhookTarget,
    view: FunctionWebhookReviewView,
    revision: Option<u64>,
    policy_revision: u64,
}

#[derive(Serialize, Deserialize)]
struct ReviewSeal {
    tenant: TenantScope,
    actor: UserId,
    id: String,
    digest: [u8; 32],
    exp: i64,
}

#[derive(Serialize, Deserialize)]
struct SealedReview {
    prepared: Prepared,
    signature: String,
}

pub(crate) fn recognizes(path: &str) -> bool {
    path.starts_with("/v1/projects/")
        && matches!(
            path.split('/').nth(4),
            Some("webhook-targets" | "function-invocations")
        )
}

fn etag(revision: u64) -> String {
    format!("\"webhook-{revision}\"")
}

fn match_revision(r: &Request, revision: u64) -> Result<(), Failure> {
    match r.if_match.as_deref() {
        None => Err((428, "request.if_match_required")),
        Some(value) if value == etag(revision) => Ok(()),
        Some(_) => Err(STALE),
    }
}

fn function_failure(error: StoreError) -> Failure {
    match error {
        StoreError::InvalidBatch(code) => (409, code),
        other => store_failure(other),
    }
}

fn decode<T: serde::de::DeserializeOwned>(body: Value) -> Result<T, Failure> {
    serde_json::from_value(body).map_err(|_| (422, "request.invalid"))
}

fn digest<T: Serialize>(value: &T) -> Result<[u8; 32], Failure> {
    Ok(Sha256::digest(serde_json::to_vec(value).map_err(|_| UNAVAILABLE)?).into())
}

fn validate_event_contract(schema: &DataSchema) -> bool {
    fn plain(schema: &DataSchema) -> bool {
        schema.default == DefaultValue::Missing
            && schema.min.is_none()
            && schema.max.is_none()
            && schema.pattern.is_none()
    }
    let DataType::Object { properties } = &schema.kind else {
        return false;
    };
    let Some(event) = properties
        .get("event")
        .filter(|event| event.required && plain(event))
    else {
        return false;
    };
    let DataType::Object { properties: fields } = &event.kind else {
        return false;
    };
    let text = [
        "id",
        "type",
        "project",
        "execution_id",
        "runbook_id",
        "status",
    ];
    let optional = [
        "step_run_id",
        "runbook_slug",
        "runbook_title",
        "run_title",
        "run_web_url",
        "failed_step_path",
        "failed_step_title",
        "terminal_error_code",
        "terminal_error_message",
    ];
    let matches = |name: &str, kind: DataType, required: bool| {
        fields
            .get(name)
            .is_some_and(|field| field.kind == kind && field.required == required && plain(field))
    };
    plain(schema)
        && properties.len() == 1
        && fields.len() == text.len() + optional.len() + 2
        && text
            .iter()
            .all(|name| matches(name, DataType::String, true))
        && optional
            .iter()
            .all(|name| matches(name, DataType::String, false))
        && matches("version", DataType::Integer, true)
        && matches("created_at", DataType::DateTime, true)
}

fn target_view(subscription: &Subscription, latest: Option<u32>) -> WebhookTargetView {
    let Some(target) = subscription.target.function() else {
        return WebhookTargetView::Url {
            webhook: subscription.view(),
        };
    };
    WebhookTargetView::Function {
        id: subscription.id.clone(),
        project_id: subscription.scope.project_id.clone(),
        name: subscription.name.clone(),
        function_name: target.function_name.clone(),
        version: target.version.clone(),
        execution: Box::new(target.execution.clone()),
        contract: target.contract.clone(),
        binding_rules: target
            .binding_rules
            .iter()
            .map(|(name, rules)| (name.clone(), function_admission::display_rules(rules)))
            .collect(),
        read_source_execution: target.read_source_execution,
        update_available: latest.is_some_and(|latest| latest > target.version.version),
        revision: subscription.revision,
        enabled: subscription.enabled,
        events: subscription.events.clone(),
        statuses: subscription.statuses.clone(),
        runbooks: subscription.runbooks.clone(),
        tags: subscription.tags.clone(),
        created_at_ms: subscription.created_at_ms,
        updated_at_ms: subscription.updated_at_ms,
        failing_since_ms: subscription.failing_since_ms,
        disabled_reason: subscription.disabled_reason.clone(),
        admin_notice: subscription.notice.clone(),
    }
}

fn subscription(
    scope: &TenantScope,
    id: WebhookId,
    request: &FunctionWebhookReviewRequest,
    target: FunctionWebhookTarget,
    now: i64,
) -> Subscription {
    Subscription {
        target: SubscriptionTarget::Function(Box::new(target)),
        id,
        scope: scope.clone(),
        name: request.name.trim().into(),
        url: String::new(),
        events: request.events.clone(),
        statuses: request.statuses.clone(),
        tags: request.tags.clone(),
        runbooks: request.runbooks.clone(),
        enabled: request.enabled,
        secret: webhooks::SealedSecret(runbook_core::portable::UNSET_SECRET.into()),
        previous_secret: None,
        created_at_ms: now,
        updated_at_ms: now,
        secret_rotated_at_ms: 0,
        failing_since_ms: None,
        last_failure_at_ms: None,
        disabled_reason: None,
        disabled_at_ms: None,
        revision: 0,
        notice: None,
    }
}

fn publisher_role(
    directory: &runbook_core::directory::DirectorySnapshot,
    project: &runbook_model::ProjectId,
    user: &UserId,
    policy: &runbook_core::function_store::FunctionPolicy,
) -> Result<(), Failure> {
    use runbook_model::ProjectRole;
    match directory.project_role(project, user) {
        Some(ProjectRole::Admin) => Ok(()),
        Some(ProjectRole::Editor) if policy.editors_can_publish => Ok(()),
        _ => Err(FORBIDDEN),
    }
}

fn browser(r: &Request) -> Result<(), Failure> {
    if r.is_browser_session() {
        Ok(())
    } else {
        Err((403, "auth.browser_session_required"))
    }
}

fn authenticate_review(
    keys: &runbook_core::signing::Jwks,
    signature: &str,
    now: i64,
    expires_at_ms: i64,
    applied: bool,
) -> Result<ReviewSeal, Failure> {
    if !applied && now >= expires_at_ms {
        return Err(STALE);
    }
    // Applied reviews are immutable history and remain authenticated by
    // their original seal for the replay record's retention window.
    let verify_at = if applied { now.min(expires_at_ms) } else { now };
    verify(keys, signature, WEBHOOK_REVIEW_TYP, verify_at / 1000).map_err(|_| STALE)
}

fn review_key(id: &str) -> String {
    format!("function-review:{id}")
}
fn confirmation_key(id: &str) -> String {
    format!("function-confirm:{id}")
}

impl<D: DirectoryOperations, C: CredentialStore, W: WebhookStore, H: WebhookHost>
    WebhookService<D, C, W, H>
{
    pub async fn handle_function_targets<B: Backends>(&self, backends: &B, r: Request) -> Response {
        match self.dispatch_function_targets(backends, &r).await {
            Ok((status, body, etag)) => {
                let mut response = Response::json(status, body, &r.request_id);
                response.etag = etag;
                response
            }
            Err((status, code)) => Response::error(status, code, &r.request_id),
        }
    }

    async fn dispatch_function_targets<B: Backends>(
        &self,
        b: &B,
        r: &Request,
    ) -> Result<(u16, Value, Option<String>), Failure> {
        let (route, params) = runbook_model::FUNCTION_WEBHOOK_ROUTES
            .iter()
            .find_map(|route| {
                if route.method != r.method {
                    return None;
                }
                crate::directory::match_path(route.path, &r.path).map(|params| (route.path, params))
            })
            .ok_or((405, "request.method_not_allowed"))?;
        let (scope, principal) = self.authorize(r, &params["p"]).await?;
        let record = r
            .credential_record(&self.credentials)
            .await
            .map_err(|e| e.status())?;
        let now = self.store.webhook_time_ms().await.map_err(store_failure)?;
        let directory = self
            .directory
            .snapshot(&scope.org_id)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let can_read = authorize(
            &record,
            &directory,
            now,
            &scope.project_id,
            Scope::ExecutionsRead,
        )
        .is_ok();
        let authoring = b.authoring().scoped(scope.clone());
        let functions = authoring.functions().ok_or(UNAVAILABLE)?;
        let ok = |value| Ok((200, value, None));
        let id = params
            .get("id")
            .map(|id| id.parse::<WebhookId>().map_err(|_| NOT_FOUND))
            .transpose()?;
        match route {
            "/v1/projects/{p}/webhook-targets" => {
                let rows = self
                    .store
                    .list_subscriptions(&scope)
                    .await
                    .map_err(store_failure)?;
                let heads = functions.function_heads().await.map_err(function_failure)?;
                let versions: BTreeMap<_, _> = heads
                    .iter()
                    .map(|v| (v.entry.name.as_str(), v.entry.version.version))
                    .collect();
                ok(json!(WebhookTargetPage {
                    items: rows
                        .iter()
                        .map(|s| target_view(
                            s,
                            s.target
                                .function()
                                .and_then(|f| versions.get(f.function_name.as_str()).copied())
                        ))
                        .collect()
                }))
            }
            "/v1/projects/{p}/webhook-targets/{id}" => {
                let id = id.ok_or(NOT_FOUND)?;
                let mut sub = self
                    .store
                    .get_subscription(&scope, &id)
                    .await
                    .map_err(store_failure)?
                    .ok_or(NOT_FOUND)?;
                if r.method == "GET" {
                    let head = match sub.target.function() {
                        Some(target) => functions
                            .function_versions(&target.function_name, None, 1)
                            .await
                            .map_err(function_failure)?
                            .first()
                            .map(|v| v.entry.version.version),
                        None => None,
                    };
                    return Ok((
                        200,
                        json!(target_view(&sub, head)),
                        Some(etag(sub.revision)),
                    ));
                }
                let (actor, service) = match &principal {
                    Principal::Human { user_id } => (user_id.as_str(), false),
                    Principal::Service { token_id, .. } => (token_id.as_str(), true),
                    _ => return Err((403, "webhooks.protected_operation_required")),
                };
                if sub.target.is_url() {
                    return Err(NOT_FOUND);
                }
                match_revision(r, sub.revision)?;
                if r.method == "DELETE" {
                    self.store
                        .delete_function_target(&scope, actor, &id, sub.revision)
                        .await
                        .map_err(function_failure)?;
                    return Ok((204, Value::Null, None));
                }
                let update: StopFunctionWebhookRequest = decode(r.body.clone())?;
                if update.enabled == Some(true)
                    || (service && (update.enabled != Some(false) || update.name.is_some()))
                {
                    return Err((403, "webhooks.protected_operation_required"));
                }
                if let Some(name) = update.name {
                    validate_name(&name)?;
                    sub.name = name.trim().into();
                }
                if update.enabled == Some(false) {
                    sub.enabled = false;
                }
                let sub = self
                    .store
                    .stop_function_target(&scope, actor, sub)
                    .await
                    .map_err(function_failure)?;
                Ok((
                    200,
                    json!(target_view(&sub, None)),
                    Some(etag(sub.revision)),
                ))
            }
            "/v1/projects/{p}/webhook-targets/{id}/deliveries" => {
                let id = id.ok_or(NOT_FOUND)?;
                let sub = self
                    .store
                    .get_subscription(&scope, &id)
                    .await
                    .map_err(store_failure)?
                    .ok_or(NOT_FOUND)?;
                let (_, page) = self.deliveries(r, &scope, &id).await?;
                let page: DeliveryPage = decode(page)?;
                let items = page
                    .items
                    .into_iter()
                    .map(|mut delivery| {
                        let invocation_id = (!sub.target.is_url())
                            .then(|| format!("inv_{}", &delivery.id.as_str()[4..]));
                        if !can_read && invocation_id.is_some() {
                            delivery.execution_id = None;
                        }
                        WebhookTargetDeliveryView {
                            kind: if invocation_id.is_some() {
                                "function"
                            } else {
                                "url"
                            }
                            .into(),
                            invocation_id,
                            delivery,
                        }
                    })
                    .collect();
                ok(json!(WebhookTargetDeliveryPage {
                    items,
                    next_cursor: page.next_cursor
                }))
            }
            "/v1/projects/{p}/webhook-targets/{id}/deliveries/{d}/redeliver" => {
                let Principal::Human { user_id } = principal else {
                    return Err(FORBIDDEN);
                };
                authorize(
                    &record,
                    &directory,
                    now,
                    &scope.project_id,
                    Scope::RunbooksPublish,
                )
                .map_err(|_| FORBIDDEN)?;
                if !can_read {
                    return Err(FORBIDDEN);
                }
                let sub = self
                    .store
                    .get_subscription(&scope, &id.ok_or(NOT_FOUND)?)
                    .await
                    .map_err(store_failure)?
                    .ok_or(NOT_FOUND)?;
                match_revision(r, sub.revision)?;
                let delivery = params["d"].parse().map_err(|_| NOT_FOUND)?;
                let (target, _) = self.redelivery(b, &scope, &sub, &delivery, now).await?;
                let request = FunctionWebhookReviewRequest {
                    subscription_id: Some(sub.id.clone()),
                    name: sub.name.clone(),
                    function_name: target.function_name.clone(),
                    version: Some(target.version.version),
                    runtime: Some(target.execution.environment.profile.as_str().into()),
                    environment: target.execution.environment_name.clone(),
                    events: sub.events.clone(),
                    statuses: sub.statuses.clone(),
                    runbooks: sub.runbooks.clone(),
                    tags: sub.tags.clone(),
                    read_source_execution: target.read_source_execution,
                    enabled: sub.enabled,
                };
                self.prepare(
                    b,
                    r,
                    &scope,
                    &user_id,
                    now,
                    ReviewOperation {
                        request,
                        redelivery: Some(delivery),
                    },
                )
                .await
            }
            "/v1/projects/{p}/webhook-targets/function-review"
            | "/v1/projects/{p}/webhook-targets/function-review/confirm"
            | "/v1/projects/{p}/webhook-targets/function-review/{review}" => {
                let Principal::Human { user_id } = principal else {
                    return Err(FORBIDDEN);
                };
                authorize(
                    &record,
                    &directory,
                    now,
                    &scope.project_id,
                    Scope::RunbooksPublish,
                )
                .map_err(|_| FORBIDDEN)?;
                if !can_read {
                    return Err(FORBIDDEN);
                }
                let policy = functions
                    .function_policy()
                    .await
                    .map_err(function_failure)?;
                publisher_role(&directory, &scope.project_id, &user_id, &policy)?;
                if route.ends_with("/{review}") {
                    let prepared = self
                        .read_review(b, &scope, &user_id, &params["review"], now)
                        .await?;
                    return ok(json!(prepared.view));
                }
                if route.ends_with("/confirm") {
                    browser(r)?;
                    let request: ConfirmFunctionWebhookReviewRequest = decode(r.body.clone())?;
                    return self.confirm(b, r, &scope, &user_id, request, now).await;
                }
                let request: FunctionWebhookReviewRequest = decode(r.body.clone())?;
                self.prepare(
                    b,
                    r,
                    &scope,
                    &user_id,
                    now,
                    ReviewOperation {
                        request,
                        redelivery: None,
                    },
                )
                .await
            }
            "/v1/projects/{p}/function-invocations" => {
                let filter = invocation_filter(r)?;
                let limit = filter.limit - 1;
                let rows = self
                    .store
                    .list_invocations(&scope, filter)
                    .await
                    .map_err(function_failure)?;
                let next_cursor = (rows.len() > limit).then(|| {
                    let row = &rows[limit - 1];
                    format!("{}.{}", row.delivery.created_at_ms, row.invocation.id)
                });
                ok(json!(FunctionInvocationPage {
                    items: rows
                        .into_iter()
                        .take(limit)
                        .map(|row| invocation_view(row, can_read))
                        .collect(),
                    next_cursor,
                }))
            }
            "/v1/projects/{p}/function-invocations/{invocation}" => {
                let job = self
                    .store
                    .invocation_detail(&scope, &params["invocation"])
                    .await
                    .map_err(function_failure)?
                    .ok_or(NOT_FOUND)?;
                ok(json!(invocation_view(job, can_read)))
            }
            "/v1/projects/{p}/function-invocations/{invocation}/receipt"
            | "/v1/projects/{p}/function-invocations/{invocation}/receipt/resolve" => {
                if !can_read {
                    return Err(FORBIDDEN);
                }
                let job = self
                    .store
                    .invocation_detail(&scope, &params["invocation"])
                    .await
                    .map_err(function_failure)?
                    .ok_or(NOT_FOUND)?;
                let receipt = if r.method == "GET" {
                    self.store
                        .invocation_receipt(&job.invocation)
                        .await
                        .map_err(function_failure)?
                        .ok_or(NOT_FOUND)?
                } else {
                    browser(r)?;
                    let Principal::Human { user_id } = principal else {
                        return Err(FORBIDDEN);
                    };
                    authorize(
                        &record,
                        &directory,
                        now,
                        &scope.project_id,
                        Scope::RunbooksPublish,
                    )
                    .map_err(|_| FORBIDDEN)?;
                    let policy = functions
                        .function_policy()
                        .await
                        .map_err(function_failure)?;
                    publisher_role(&directory, &scope.project_id, &user_id, &policy)?;
                    let key = r
                        .idempotency_key
                        .as_deref()
                        .filter(|key| !key.trim().is_empty() && key.len() <= 256)
                        .ok_or((428, "request.idempotency_key_required"))?;
                    let revision = r
                        .if_match
                        .as_deref()
                        .ok_or((428, "request.if_match_required"))?
                        .strip_prefix("\"receipt-")
                        .and_then(|v| v.strip_suffix('"'))
                        .and_then(|v| v.parse().ok())
                        .ok_or((409, "receipt.revision_changed"))?;
                    let request: runbook_model::ResolveInvocationReceiptRequest =
                        decode(r.body.clone())?;
                    let replay = WebhookReplay {
                        key: format!(
                            "invocation-receipt:{}:{}:{}",
                            job.invocation.id,
                            user_id,
                            runbook_core::authoring::hex(&digest(&key)?)
                        ),
                        request_hash: digest(&(revision, &request))?,
                        created_at_ms: now,
                        response: Value::Null,
                    };
                    let (resolution, action) = resolution(user_id, request)?;
                    self.store
                        .resolve_invocation_receipt(
                            &job.invocation,
                            revision,
                            resolution,
                            action,
                            replay,
                        )
                        .await
                        .map_err(function_failure)?
                };
                let etag = format!("\"receipt-{}\"", receipt.revision);
                let view = runbook_model::FunctionInvocationReceiptView {
                    state: serde_json::to_value(receipt.state)
                        .ok()
                        .and_then(|s| s.as_str().map(str::to_owned))
                        .ok_or(UNAVAILABLE)?,
                    revision: receipt.revision,
                    etag: etag.clone(),
                    provider_ref: receipt.provider_ref,
                    sent_at_ms: receipt.exchange.map(|exchange| exchange.sent_at_ms),
                    resolution: receipt.resolution.map(|resolution| json!(resolution)),
                };
                Ok((200, json!(view), Some(etag)))
            }
            _ => Err(NOT_FOUND),
        }
    }

    async fn prepare<B: Backends>(
        &self,
        b: &B,
        r: &Request,
        scope: &TenantScope,
        actor: &UserId,
        now: i64,
        ReviewOperation {
            request,
            redelivery,
        }: ReviewOperation,
    ) -> Result<(u16, Value, Option<String>), Failure> {
        let previous = match &request.subscription_id {
            Some(id) => {
                let row = self
                    .store
                    .get_subscription(scope, id)
                    .await
                    .map_err(store_failure)?
                    .filter(|sub| !sub.target.is_url())
                    .ok_or(NOT_FOUND)?;
                match_revision(r, row.revision)?;
                Some(row)
            }
            None => None,
        };
        let (target, policy_revision, redelivery) = if let Some(delivery) = &redelivery {
            let sub = previous.as_ref().ok_or(STALE)?;
            let (target, event) = self.redelivery(b, scope, sub, delivery, now).await?;
            let metadata = FunctionWebhookRedelivery {
                delivery_id: delivery.clone(),
                event_id: event.event_id.clone(),
                event_type: event.event_type.clone(),
                status: webhooks::event_status(&event).ok_or(STALE)?,
                execution_id: event.execution_id.ok_or(STALE)?,
            };
            let scoped = b.authoring().scoped(scope.clone());
            let policy = scoped
                .functions()
                .ok_or(UNAVAILABLE)?
                .function_policy()
                .await
                .map_err(function_failure)?;
            (target, policy.revision, Some(metadata))
        } else {
            let (target, revision) = resolve_target(b, scope, actor, &request, now).await?;
            (target, revision, None)
        };
        let operation = if redelivery.is_some() {
            FunctionWebhookReviewOperation::Redeliver
        } else {
            match &previous {
                None => FunctionWebhookReviewOperation::Create,
                Some(old) if !old.enabled && request.enabled => {
                    FunctionWebhookReviewOperation::Enable
                }
                Some(_) => FunctionWebhookReviewOperation::Update,
            }
        };
        let id: WebhookId = match &previous {
            Some(row) => row.id.clone(),
            None => crate::backends::new_id(b, "whk_", now)
                .map_err(|_| UNAVAILABLE)?
                .parse()
                .map_err(|_| UNAVAILABLE)?,
        };
        let projected = subscription(scope, id, &request, target.clone(), now);
        let review = crate::backends::new_id(b, "whrev_", now).map_err(|_| UNAVAILABLE)?;
        let directory = self
            .directory
            .snapshot(&scope.org_id)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let slug = &directory
            .projects
            .get(&scope.project_id)
            .ok_or(NOT_FOUND)?
            .slug;
        let view = FunctionWebhookReviewView {
            id: review.clone(),
            verification_path: format!("/p/{slug}/webhooks?review={review}"),
            expires_at_ms: now.saturating_add(REVIEW_MS),
            target_etag: previous.as_ref().map(|sub| etag(sub.revision)),
            operation,
            previous: previous
                .as_ref()
                .map(|previous| target_view(previous, None)),
            redelivery,
            target: target_view(&projected, None),
            applied: None,
        };
        let prepared = Prepared {
            actor: actor.clone(),
            request,
            target,
            view: view.clone(),
            revision: previous.as_ref().map(|sub| sub.revision),
            policy_revision,
        };
        let seal = ReviewSeal {
            tenant: scope.clone(),
            actor: actor.clone(),
            id: review.clone(),
            digest: digest(&prepared)?,
            exp: view.expires_at_ms / 1000,
        };
        let keys = b.signing_keys().await.map_err(|e| (503, e.code()))?;
        let signature = keys
            .sign(KeyPurpose::UserAssertion, WEBHOOK_REVIEW_TYP, &seal)
            .map_err(|e| (503, e.code()))?;
        self.store
            .prepare_function_target(
                scope,
                actor,
                WebhookReplay {
                    key: review_key(&review),
                    request_hash: seal.digest,
                    created_at_ms: now,
                    response: json!(SealedReview {
                        prepared,
                        signature
                    }),
                },
            )
            .await
            .map_err(function_failure)?;
        Ok((200, json!(view), None))
    }

    async fn read_review<B: Backends>(
        &self,
        b: &B,
        scope: &TenantScope,
        actor: &UserId,
        id: &str,
        now: i64,
    ) -> Result<Prepared, Failure> {
        let row = self
            .store
            .find_replay(scope, &review_key(id))
            .await
            .map_err(store_failure)?
            .ok_or(NOT_FOUND)?;
        let SealedReview {
            mut prepared,
            signature,
        } = decode(row.response)?;
        if &prepared.actor != actor || prepared.view.id != id {
            return Err(NOT_FOUND);
        }
        let applied = self
            .store
            .find_replay(scope, &confirmation_key(id))
            .await
            .map_err(store_failure)?;
        let keys = b.signing_keys().await.map_err(|e| (503, e.code()))?;
        let seal = authenticate_review(
            &keys.jwks(),
            &signature,
            now,
            prepared.view.expires_at_ms,
            applied.is_some(),
        )?;
        if seal.tenant != *scope
            || seal.actor != *actor
            || seal.id != id
            || seal.exp != prepared.view.expires_at_ms / 1000
            || seal.digest != digest(&prepared)?
        {
            return Err(STALE);
        }
        prepared.view.applied = applied.map(|row| row.response);
        Ok(prepared)
    }

    async fn confirm<B: Backends>(
        &self,
        b: &B,
        r: &Request,
        scope: &TenantScope,
        actor: &UserId,
        request: ConfirmFunctionWebhookReviewRequest,
        now: i64,
    ) -> Result<(u16, Value, Option<String>), Failure> {
        let key = r
            .idempotency_key
            .as_deref()
            .filter(|key| !key.trim().is_empty() && key.len() <= 256)
            .ok_or((428, "request.idempotency_key_required"))?;
        let prepared = self
            .read_review(b, scope, actor, &request.review_id, now)
            .await?;
        let operation = prepared.view.operation;
        if request
            .operation
            .is_some_and(|acknowledged| acknowledged != operation)
            || (operation == FunctionWebhookReviewOperation::Redeliver
                && request.operation.is_none())
        {
            return Err((409, "webhooks.review_operation_required"));
        }
        if let Some(revision) = prepared.revision {
            match_revision(r, revision)?;
        }
        let replay_key = confirmation_key(&request.review_id);
        let request_hash = digest(&(key, &r.if_match))?;
        let status = if prepared.view.operation == FunctionWebhookReviewOperation::Redeliver {
            202
        } else if prepared.revision.is_some() {
            200
        } else {
            201
        };
        let replay_result = |saved: WebhookReplay| {
            if saved.request_hash != request_hash {
                return Err((409, "request.idempotency_key_reused"));
            }
            Ok((status, saved.response, None))
        };
        if let Some(saved) = self
            .store
            .find_replay(scope, &replay_key)
            .await
            .map_err(store_failure)?
        {
            return replay_result(saved);
        }
        if let Some(details) = &prepared.view.redelivery {
            let original = &details.delivery_id;
            let id = prepared.request.subscription_id.as_ref().ok_or(STALE)?;
            let sub = self
                .store
                .get_subscription(scope, id)
                .await
                .map_err(store_failure)?
                .ok_or(STALE)?;
            if Some(sub.revision) != prepared.revision
                || sub.target.function() != Some(&prepared.target)
            {
                return Err(STALE);
            }
            let (_, event) = self.redelivery(b, scope, &sub, original, now).await?;
            let scoped = b.authoring().scoped(scope.clone());
            if scoped
                .functions()
                .ok_or(UNAVAILABLE)?
                .function_policy()
                .await
                .map_err(function_failure)?
                .revision
                != prepared.policy_revision
            {
                return Err(STALE);
            }
            let id: DeliveryId = crate::backends::new_id(b, "whd_", now)
                .map_err(|_| UNAVAILABLE)?
                .parse()
                .map_err(|_| UNAVAILABLE)?;
            let delivery = webhooks::new_delivery(id, &sub, &event, Some(original.clone()), now);
            let response = json!(WebhookTargetDeliveryView {
                kind: "function".into(),
                invocation_id: Some(format!("inv_{}", &delivery.id.as_str()[4..])),
                delivery: delivery.view(&[])
            });
            let result = self
                .store
                .redeliver_function_target(
                    scope,
                    &sub,
                    &event,
                    &delivery,
                    WebhookReplay {
                        key: replay_key.clone(),
                        request_hash,
                        created_at_ms: now,
                        response: response.clone(),
                    },
                    actor,
                )
                .await;
            if let Err(error) = result {
                if let Some(saved) = self
                    .store
                    .find_replay(scope, &replay_key)
                    .await
                    .map_err(store_failure)?
                {
                    return replay_result(saved);
                }
                return Err(function_failure(error));
            }
            return Ok((202, response, None));
        }
        let (mut target, policy_revision) = resolve_target(b, scope, actor, &prepared.request, now)
            .await
            .map_err(|error| if error.0 >= 500 { error } else { STALE })?;
        target.effective_at_ms = prepared.target.effective_at_ms;
        if target != prepared.target || policy_revision != prepared.policy_revision {
            return Err(STALE);
        }
        target.effective_at_ms = now;
        let WebhookTargetView::Function { id, .. } = prepared.view.target else {
            return Err(STALE);
        };
        let mut wanted = subscription(scope, id.clone(), &prepared.request, target, now);
        if let Some(revision) = prepared.revision {
            let old = self
                .store
                .get_subscription(scope, &id)
                .await
                .map_err(store_failure)?
                .ok_or(STALE)?;
            if old.revision != revision {
                return Err(STALE);
            }
            wanted.created_at_ms = old.created_at_ms;
            wanted.revise_target(&old, now).map_err(function_failure)?;
            wanted.revision = revision.checked_add(1).ok_or(STALE)?;
        }
        let response = json!(target_view(&wanted, None));
        match self
            .store
            .confirm_function_target(
                scope,
                FunctionWebhookChange {
                    subscription: wanted,
                    previous_revision: prepared.revision,
                    policy_revision,
                    selected_head: prepared.request.version.is_none(),
                    actor: actor.clone(),
                    replay: WebhookReplay {
                        key: replay_key.clone(),
                        request_hash,
                        created_at_ms: now,
                        response: response.clone(),
                    },
                },
            )
            .await
        {
            Ok(()) => Ok((
                status,
                response,
                Some(etag(prepared.revision.map_or(0, |v| v + 1))),
            )),
            Err(error) => {
                if let Some(saved) = self
                    .store
                    .find_replay(scope, &replay_key)
                    .await
                    .map_err(store_failure)?
                {
                    return replay_result(saved);
                }
                Err(function_failure(error))
            }
        }
    }

    async fn redelivery<B: Backends>(
        &self,
        b: &B,
        scope: &TenantScope,
        sub: &Subscription,
        original: &DeliveryId,
        _now: i64,
    ) -> Result<(FunctionWebhookTarget, webhooks::EventRecord), Failure> {
        let target = sub.target.function().filter(|_| sub.enabled).ok_or(STALE)?;
        let invocation = format!("inv_{}", &original.as_str()[4..]);
        let job = self
            .store
            .invocation_detail(scope, &invocation)
            .await
            .map_err(function_failure)?
            .ok_or(NOT_FOUND)?;
        if job.invocation.subscription_id != sub.id
            || job.delivery.state == runbook_model::DeliveryState::Pending
            || job.invocation.target.execution != target.execution
            || job.invocation.target.version != target.version
            || job.invocation.target.sponsor != target.sponsor
            || job.invocation.target.reviewed_runbooks != target.reviewed_runbooks
            || job.invocation.target.read_source_execution != target.read_source_execution
        {
            return Err(STALE);
        }
        let event = self
            .store
            .get_event(scope, &job.invocation.event_id)
            .await
            .map_err(store_failure)?
            .ok_or(NOT_FOUND)?;
        let source = b
            .executions()
            .read(scope, &job.invocation.execution_id)
            .await
            .map_err(|e| (e.status, e.code))?;
        let directory = self
            .directory
            .snapshot(&scope.org_id)
            .await
            .map_err(|_| UNAVAILABLE)?;
        let source_runbook = source.runbook_id.as_ref().ok_or(STALE)?;
        if !runbook_core::function_source_read::reviewed_source_allowed(
            &directory,
            scope,
            &target.sponsor,
            target.reviewed_runbooks.as_ref(),
            source_runbook,
        ) || !sub.matches(&event.event_type, Some(source_runbook), &source.tags)
            || (!sub.statuses.is_empty()
                && webhooks::event_status(&event)
                    .is_none_or(|status| !sub.statuses.contains(&status)))
        {
            return Err(STALE);
        }
        Ok((target.clone(), event))
    }
}

fn validate_name(name: &str) -> Result<(), Failure> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > NAME_MAX || name.chars().any(char::is_control) {
        return Err((422, "webhooks.name_invalid"));
    }
    Ok(())
}

async fn resolve_target<B: Backends>(
    b: &B,
    scope: &TenantScope,
    actor: &UserId,
    request: &FunctionWebhookReviewRequest,
    now: i64,
) -> Result<(FunctionWebhookTarget, u64), Failure> {
    Fields {
        name: request.name.clone(),
        url: String::new(),
        events: request.events.clone(),
        statuses: request.statuses.clone(),
        runbooks: request.runbooks.clone(),
        tags: request.tags.clone(),
    }
    .validate()?;
    if request
        .events
        .iter()
        .any(|event| !matches!(event.as_str(), "execution.completed" | "step.blocked"))
    {
        return Err((422, "webhooks.events_invalid"));
    }
    let scoped = b.authoring().scoped(scope.clone());
    let store = scoped.functions().ok_or(UNAVAILABLE)?;
    let policy = store.function_policy().await.map_err(function_failure)?;
    let group = policy
        .group_id
        .as_deref()
        .filter(|_| policy.enabled)
        .ok_or((409, "function.policy_changed"))?;
    let limit = request.version.and_then(|v| v.checked_add(1));
    let version = store
        .function_versions(&request.function_name, limit, 1)
        .await
        .map_err(function_failure)?
        .pop()
        .filter(|v| request.version.is_none_or(|n| n == v.entry.version.version))
        .ok_or(NOT_FOUND)?;
    if !validate_event_contract(&version.entry.contract.inputs) {
        return Err((422, "function.invalid_webhook_contract"));
    }
    let selector = match &request.runtime {
        Some(selector) => RuntimeSelector::parse(selector).ok_or((422, "spec.function_runtime"))?,
        None => RuntimeSelector::Family(version.entry.family),
    };
    let profile = selector
        .select(function_admission::runtime_defaults())
        .filter(|profile| {
            profile.family() == version.entry.family && version.entry.profiles.contains(profile)
        })
        .ok_or((422, "spec.function_runtime"))?;
    let registry = b
        .runners()
        .status(&scope.org_id, now)
        .await
        .map_err(|_| UNAVAILABLE)?;
    let environment = function_admission::resolve_environment(
        &registry,
        &scope.project_id,
        Some(group),
        profile,
        request.environment.as_deref(),
        now,
    )
    .map_err(|e| (409, e.code()))?;
    if !function_admission::group_serves_invocations(&registry, group, &environment.pin, now) {
        return Err((409, "spec.function_runner_unavailable"));
    }
    let bindings = if version.entry.contract.connections.is_empty() {
        BTreeMap::new()
    } else {
        b.function_bindings(scope, group)
            .await
            .map_err(function_failure)?
    };
    let mut connections = BTreeMap::new();
    let mut binding_rules = BTreeMap::new();
    for name in &version.entry.contract.connections {
        let ReviewedBinding { pin, rules } = bindings
            .get(name)
            .filter(|binding| function_admission::webhook_binding_allowed(binding))
            .ok_or((409, "function.binding_changed"))?;
        if pin.permits_mutation && policy.writes_blocked {
            return Err((409, "receipt.import_reconciliation_required"));
        }
        connections.insert(name.clone(), pin.clone());
        binding_rules.insert(name.clone(), function_admission::display_rules(rules));
    }
    Ok((
        FunctionWebhookTarget {
            function_name: version.entry.name,
            version: version.entry.version,
            execution: FunctionExecutionPin {
                group_id: group.into(),
                environment_name: request.environment.clone(),
                environment: environment.pin,
                connections,
            },
            sponsor: actor.clone(),
            read_source_execution: request.read_source_execution,
            reviewed_runbooks: (!request.runbooks.is_empty())
                .then(|| request.runbooks.iter().cloned().collect()),
            authorization_generation: 1,
            effective_at_ms: now,
            contract: Some(
                json!({"inputs":runbook_spec::schema_json(&version.entry.contract.inputs),"outputs":runbook_spec::schema_json(&version.entry.contract.outputs)}),
            ),
            binding_rules,
        },
        policy.revision,
    ))
}

fn invocation_filter(r: &Request) -> Result<InvocationFilter, Failure> {
    let bad = (400, "request.invalid_query");
    let mut filter = InvocationFilter {
        limit: 51,
        ..Default::default()
    };
    for (key, value) in &r.query {
        match key.as_str() {
            "limit" => {
                let limit: usize = value.parse().map_err(|_| bad)?;
                if !(1..=100).contains(&limit) {
                    return Err(bad);
                }
                filter.limit = limit + 1;
            }
            "function" if !value.is_empty() && value.len() <= 128 => {
                filter.function = Some(value.clone())
            }
            "subscription" => filter.subscription = Some(value.parse().map_err(|_| bad)?),
            "status"
                if matches!(
                    value.as_str(),
                    "queued" | "running" | "retry_wait" | "succeeded" | "failed" | "cancelled"
                ) =>
            {
                filter.status = Some(value.clone())
            }
            "cursor" => {
                let (time, id) = value.split_once('.').ok_or(bad)?;
                if id.len() != 30 || !id.starts_with("inv_") {
                    return Err(bad);
                }
                filter.before = Some((time.parse().map_err(|_| bad)?, id.into()));
            }
            _ => return Err(bad),
        }
    }
    Ok(filter)
}

fn invocation_view(row: StoredInvocation, read: bool) -> FunctionInvocationView {
    let mut delivery = row.delivery.view(&row.attempts);
    if !read {
        delivery.execution_id = None;
    }
    FunctionInvocationView {
        id: row.invocation.id,
        function_name: row.invocation.target.function_name,
        version: row.invocation.target.version,
        execution: row.invocation.target.execution,
        status: row.status,
        deadline_at_ms: row.invocation.deadline_at_ms,
        delivery,
        attempts: if read { row.evidence } else { Vec::new() },
        compute: row.compute,
    }
}

fn resolution(
    actor: UserId,
    request: runbook_model::ResolveInvocationReceiptRequest,
) -> Result<
    (
        runbook_core::operation_receipts::ReceiptResolution,
        runbook_core::operation_receipts::ResolutionAction,
    ),
    Failure,
> {
    use runbook_core::operation_receipts::{ReceiptResolution, ResolutionAction};
    let scrub = |text: &str| runbook_core::redact::redact_lines(vec![text.into()]).join("\n");
    let reason = request.reason.trim();
    if reason.is_empty() || reason.len() > 2048 {
        return Err((422, "receipt.resolution_reason_required"));
    }
    let action = match (request.action.as_str(), request.provider_ref.as_deref()) {
        ("applied", Some(reference))
            if !reference.trim().is_empty()
                && reference.len() <= 512
                && !reference.chars().any(char::is_control) =>
        {
            ResolutionAction::Applied {
                provider_ref: scrub(reference),
            }
        }
        ("no_effect_verified", None) => ResolutionAction::NoEffectVerified,
        _ => return Err((422, "receipt.invalid_resolution")),
    };
    Ok((
        ReceiptResolution {
            actor,
            reason: scrub(reason),
        },
        action,
    ))
}

#[cfg(test)]
mod review_tests {
    use super::*;
    use runbook_core::signing::{KeyRing, SigningKey};

    #[test]
    fn an_applied_review_authenticates_after_expiry_without_accepting_forgery() {
        let keys = KeyRing::new(vec![SigningKey::from_seed(
            KeyPurpose::UserAssertion,
            [7; 32],
            1,
        )]);
        let seal = ReviewSeal {
            tenant: TenantScope {
                org_id: "org_00000000000000000000000001".parse().unwrap(),
                project_id: "prj_00000000000000000000000001".parse().unwrap(),
            },
            actor: "usr_00000000000000000000000001".parse().unwrap(),
            id: "review".into(),
            digest: [3; 32],
            exp: 900,
        };
        let signature = keys
            .sign(KeyPurpose::UserAssertion, WEBHOOK_REVIEW_TYP, &seal)
            .unwrap();
        assert_eq!(
            authenticate_review(&keys.jwks(), &signature, 1_000_000, 900_000, true)
                .unwrap()
                .digest,
            seal.digest
        );
        assert_eq!(
            authenticate_review(&keys.jwks(), &signature, 1_000_000, 900_000, false).err(),
            Some(STALE)
        );
        assert_eq!(
            authenticate_review(
                &keys.jwks(),
                &format!("{signature}invalid"),
                1_000_000,
                900_000,
                true
            )
            .err(),
            Some(STALE)
        );
    }
}
