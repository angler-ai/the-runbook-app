//! Webhook trigger settings, under `webhooks:manage` with the
//! project role check, like outgoing webhooks.
//!
//! - `GET|PUT /v1/projects/{p}/trigger-policy`: whether the project's
//!   triggers accept a token in their URL (a compatibility setting).
//! - `GET /v1/projects/{p}/runbooks/{rb}/triggers`: the webhook triggers of
//!   the latest published version and whether each has a signing secret.
//! - `POST|DELETE .../triggers/{trigger}/signing-secret`: issue (or rotate)
//!   and remove a trigger's signing secret. Issue needs `Idempotency-Key`
//!   and returns the secret once; its replay is `409
//!   webhooks.secret_already_issued`. A rotation keeps the previous secret
//!   valid for 24 hours.
use super::*;
use crate::{backends::Backends, executions::ExecutionBackend};
use runbook_core::trigger_security::{
    NewSigningSecret, TriggerPolicy, TriggerSigning, seal_context,
};

pub(crate) fn recognizes(path: &str) -> bool {
    TRIGGER_SECURITY_ROUTES
        .iter()
        .any(|r| crate::directory::match_path(r.path, path).is_some())
}

fn principal_key(principal: &Principal) -> String {
    match principal {
        Principal::Human { user_id } => format!("human:{user_id}"),
        Principal::Agent { sponsor } => format!("agent:{sponsor}"),
        Principal::Service { token_id, .. } => format!("service:{token_id}"),
        Principal::GitSync { token_id, .. } => format!("git-sync:{token_id}"),
    }
}

fn policy_view(policy: TriggerPolicy) -> TriggerPolicyView {
    TriggerPolicyView {
        url_tokens: policy.url_tokens,
        changed_by: policy.changed_by,
        changed_at_ms: policy.changed_at_ms,
        url_token_used_at_ms: policy.url_token_used_at_ms,
    }
}

fn trigger_view(
    scope: &TenantScope,
    runbook: &RunbookId,
    id: &str,
    signing: Option<&TriggerSigning>,
    now_ms: i64,
) -> WebhookTriggerView {
    WebhookTriggerView {
        id: id.to_owned(),
        // IDs, not slugs: a signed call has no credential to resolve a slug.
        path: format!(
            "/v1/projects/{}/runbooks/{runbook}/triggers/{id}",
            scope.project_id
        ),
        signing: signing.map(|s| TriggerSigningView {
            rotated_at_ms: s.rotated_at_ms,
            rotated_by: s.rotated_by.clone(),
            previous_secret_expires_at_ms: s
                .live_previous(now_ms)
                .and(s.previous.as_ref().map(|p| p.expires_at_ms)),
        }),
    }
}

impl<D, C, W, H> WebhookService<D, C, W, H>
where
    D: DirectoryOperations,
    C: CredentialStore,
    W: WebhookStore,
    H: WebhookHost,
{
    pub async fn handle_triggers<B: Backends>(&self, backends: &B, r: Request) -> Response {
        match self.dispatch_triggers(backends, &r).await {
            Ok((204, _)) => Response::json(204, Value::Null, &r.request_id),
            Ok((status, body)) => Response::json(status, body, &r.request_id),
            Err((status, code)) => Response::error(status, code, &r.request_id),
        }
    }

    async fn dispatch_triggers<B: Backends>(
        &self,
        backends: &B,
        r: &Request,
    ) -> Result<(u16, Value), Failure> {
        let (route, params) = TRIGGER_SECURITY_ROUTES
            .iter()
            .find_map(|route| {
                (route.method == r.method)
                    .then(|| crate::directory::match_path(route.path, &r.path).map(|p| (route, p)))
                    .flatten()
            })
            .ok_or(if recognizes(&r.path) {
                (405, "request.method_not_allowed")
            } else {
                NOT_FOUND
            })?;
        let (scope, principal) = self.authorize(r, &params["p"]).await?;
        if route.path == TRIGGER_POLICY_PATH {
            let policy = if r.method == "PUT" {
                let request: UpdateTriggerPolicyRequest =
                    serde_json::from_value(r.body.clone()).map_err(|_| (422, "request.invalid"))?;
                let now = self.store.webhook_time_ms().await.map_err(store_failure)?;
                self.store
                    .set_trigger_policy(&scope, request.url_tokens, &principal_key(&principal), now)
                    .await
            } else {
                self.store.trigger_policy(&scope).await
            }
            .map_err(store_failure)?;
            return Ok((200, json!(policy_view(policy))));
        }
        let (published, triggers) = backends
            .executions()
            .published_triggers(&scope, &params["rb"])
            .await
            .map_err(|e| match e.status {
                404 => NOT_FOUND,
                _ => UNAVAILABLE,
            })?
            .ok_or(NOT_FOUND)?;
        let runbook = &published.runbook_id;
        if route.path == TRIGGER_LIST_PATH {
            let signing = self
                .store
                .trigger_signing(&scope, runbook)
                .await
                .map_err(store_failure)?;
            let now = self.store.webhook_time_ms().await.map_err(store_failure)?;
            let items = triggers
                .webhook
                .iter()
                .map(|t| {
                    let found = signing.iter().find(|s| s.trigger_id == t.id);
                    trigger_view(&scope, runbook, &t.id, found, now)
                })
                .collect();
            return Ok((
                200,
                json!(WebhookTriggerPage {
                    runbook_id: runbook.clone(),
                    version: published.number,
                    items,
                }),
            ));
        }
        let trigger = &params["trigger"];
        if r.method == "DELETE" {
            // A secret outlives its trigger's removal from the spec (the
            // trigger may come back), so it can be removed either way.
            return if self
                .store
                .delete_trigger_signing(&scope, runbook, trigger)
                .await
                .map_err(store_failure)?
            {
                Ok((204, Value::Null))
            } else {
                Err(NOT_FOUND)
            };
        }
        if !triggers.webhook.iter().any(|t| t.id == *trigger) {
            return Err((404, "trigger.not_found"));
        }
        let (replay, saved) = self
            .replay(
                r,
                &scope,
                &principal,
                &["triggers.signing", runbook.as_str(), trigger],
            )
            .await?;
        if saved.is_some() {
            return Err((409, "webhooks.secret_already_issued"));
        }
        let sealer = self.host.sealer().ok_or((503, "webhooks.not_configured"))?;
        let random = self.host.random32().ok_or((503, "server.entropy"))?;
        let secret = webhooks::encode_webhook_secret(random);
        let sealed = sealer
            .seal(&seal_context(&scope.project_id, runbook, trigger), &secret)
            .map_err(|_| (503, "webhooks.not_configured"))?;
        let at = replay.created_at_ms;
        // The store picks the secret this one replaces when it writes, so a
        // concurrent rotation's new secret is never dropped from the overlap.
        let issue = NewSigningSecret {
            runbook_id: runbook.clone(),
            trigger_id: trigger.clone(),
            secret: sealed,
            at_ms: at,
            by: principal_key(&principal),
        };
        match self
            .store
            .rotate_trigger_signing(&scope, issue, Some(replay.clone()))
            .await
        {
            Ok(stored) => Ok((
                200,
                json!(TriggerSigningSecretView {
                    trigger: trigger_view(&scope, runbook, trigger, Some(&stored), at),
                    secret,
                }),
            )),
            Err(StoreError::InvalidBatch("webhooks.replay_exists")) => {
                Err(self.raced(&scope, &replay).await)
            }
            Err(e) => Err(store_failure(e)),
        }
    }
}
