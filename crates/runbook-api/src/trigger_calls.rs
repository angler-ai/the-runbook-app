//! LANG9b: a call to a webhook trigger of a runbook's latest published
//! version, `POST /v1/projects/{p}/runbooks/{rb}/triggers/{trigger}`.
//!
//! The caller authenticates in one of three ways
//! ([`runbook_core::trigger_security`]):
//!
//! 1. **Signature.** A request carrying `Runbook-Signature` is
//!    authenticated by it alone, against the trigger's signing secret. The
//!    URL must name the project by its ID: there is no credential to say
//!    which organization a slug belongs to.
//! 2. **Bearer token** with `executions:start` on the project, or a service
//!    token bound to this one trigger.
//! 3. **The same token in the URL** (`?token=`), only when the project's
//!    trigger policy allows it. Each use is logged as a warning.
//!
//! The run records the trigger (`webhook:<id>`) as who started it. The
//! trigger's `dedupe` makes a repeated call return the same run. Without
//! one, a token call uses its `Idempotency-Key`, and a signed call its
//! signed timestamp and body (never the unsigned `Idempotency-Key`), so a
//! signed request replayed within its five-minute window starts nothing
//! new.
//!
//! Before a signature verifies, an unknown project, runbook or trigger
//! answers like a wrong signature, so an unsigned caller cannot learn which
//! IDs exist.
use crate::{
    Request,
    backends::Backends,
    executions::{ExecutionApiError as Error, ExecutionBackend, StartIdentity, StartInvocation},
    problem::Response,
    webhooks::WebhookHost,
};
use runbook_core::{
    catalog::TenantScope,
    credentials::{
        AuthError, CredentialPrincipal, CredentialRecord, CredentialStore, Scope, TokenKind,
        authorize, parse_secret,
    },
    directory::{DirectorySnapshot, DirectoryStore},
    directory_operations::DirectoryOperations,
    trigger_security::{
        SIGNATURE_HEADER, SignedBody, TIMESTAMP_HEADER, TriggerBinding, TriggerSigning, verify,
    },
    triggers::PublishedVersion,
    webhooks::{SecretSealer, SignatureError, WebhookStore},
};
use runbook_model::*;
use runbook_spec::ir::Triggers;
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::rc::Rc;

/// What `http::decode` makes of a trigger call's body: the parsed payload
/// and, for a signature check, the exact bytes and the signature headers.
#[derive(Serialize, Deserialize)]
pub(crate) struct CallEnvelope {
    payload: Value,
    raw: String,
    #[serde(default)]
    timestamp: Option<String>,
    #[serde(default)]
    signature: Option<String>,
}

/// The trigger route's body. JSON bodies are UTF-8 (`decode` parsed them).
pub(crate) fn envelope(payload: Value, bytes: &[u8], headers: &crate::http::Headers) -> Value {
    json!(CallEnvelope {
        payload,
        raw: String::from_utf8_lossy(bytes).into_owned(),
        timestamp: headers.one(TIMESTAMP_HEADER).map(str::to_owned),
        // Present but unreadable (repeated, not ASCII) still marks the call
        // as signed, so it fails as a bad signature instead of falling back
        // to a token.
        signature: headers
            .contains(SIGNATURE_HEADER)
            .then(|| headers.one(SIGNATURE_HEADER).unwrap_or_default().to_owned()),
    })
}

pub fn recognizes(method: &str, path: &str) -> bool {
    method == "POST" && crate::directory::match_path(TRIGGER_PATH, path).is_some()
}

pub async fn handle<B: Backends>(b: &B, origin: &str, r: Request) -> Response {
    match call(b, origin, &r).await {
        Ok((status, view)) => Response::json(status, json!(view), &r.request_id),
        Err(e) => {
            let mut out = Response::error(e.status, e.code, &r.request_id);
            out.body["errors"] = json!(e.diagnostics);
            out
        }
    }
}

fn error(status: u16, code: &'static str) -> Error {
    Error::new(status, code)
}
fn unavailable(_: impl std::fmt::Debug) -> Error {
    error(503, "storage.unavailable")
}

/// How the caller proved who it is.
enum Caller {
    Signed(SignedBody),
    Token {
        record: Box<CredentialRecord>,
        from_url: bool,
    },
}

async fn call<B: Backends>(
    b: &B,
    origin: &str,
    r: &Request,
) -> Result<(u16, TriggerResponse), Error> {
    let params = crate::directory::match_path(TRIGGER_PATH, &r.path)
        .ok_or_else(|| error(404, "resource.not_found"))?;
    // A request built without `http::decode` (an in-process host or test)
    // carries the payload alone, and no signature.
    let envelope: CallEnvelope =
        serde_json::from_value(r.body.clone()).unwrap_or_else(|_| CallEnvelope {
            payload: r.body.clone(),
            raw: String::new(),
            timestamp: None,
            signature: None,
        });
    let directory = b.directory();
    let caller = caller(b, r, &envelope).await?;
    let now = directory.current_time_ms().await.map_err(unavailable)?;
    let (tenant, published, triggers) = match &caller {
        Caller::Signed(signed) => verified_target(b, &params, signed, now).await?,
        Caller::Token { record, from_url } => {
            if record.validate().is_err()
                || record.revoked_at.is_some()
                || record.expires_at.is_some_and(|t| t <= now)
            {
                return Err(error(401, "auth.invalid_credential"));
            }
            let snapshot = directory
                .snapshot(&record.org_id)
                .await
                .map_err(unavailable)?;
            let project = snapshot
                .projects
                .values()
                .find(|p| p.id.as_str() == params["p"] || p.slug == params["p"])
                .map(|p| p.id.clone())
                .ok_or_else(|| error(404, "resource.not_found"))?;
            // An archived project's triggers are off (2026-11-18).
            if snapshot.archived_projects.contains(&project) {
                return Err(error(404, "resource.not_found"));
            }
            let tenant = TenantScope {
                org_id: snapshot.org_id.clone(),
                project_id: project,
            };
            let (published, triggers) = b
                .executions()
                .published_triggers(&tenant, &params["rb"])
                .await?
                .ok_or_else(|| error(404, "resource.not_found"))?;
            if !triggers.webhook.iter().any(|t| t.id == params["trigger"]) {
                return Err(error(404, "trigger.not_found"));
            }
            authorize_token(
                b,
                record,
                &snapshot,
                &tenant,
                &published.runbook_id,
                &params["trigger"],
                now,
            )
            .await?;
            if *from_url {
                url_token_allowed(b, &tenant, now).await?;
            }
            b.credentials()
                .touch_last_used(&record.org_id, &record.id, now)
                .await
                .map_err(unavailable)?;
            (tenant, published, triggers)
        }
    };
    let executions = b.executions();
    let trigger_id = &params["trigger"];
    let trigger = triggers
        .webhook
        .iter()
        .find(|t| t.id == *trigger_id)
        .ok_or_else(|| error(404, "trigger.not_found"))?;
    let sponsor = match &caller {
        Caller::Token { record, .. } => match &record.principal {
            CredentialPrincipal::User { user_id, .. } => Some(user_id.clone()),
            _ => None,
        },
        _ => None,
    };
    let result: Result<(u16, TriggerResponse), Error> = async {
        crate::field_caps::json("", &envelope.payload, crate::field_caps::DATA_BYTES)?;
        let (inputs, dedupe) = match runbook_engine::webhook_start(trigger, &envelope.payload, now)
        {
            Ok(runbook_engine::WebhookOutcome::Start { inputs, dedupe }) => (inputs, dedupe),
            Ok(runbook_engine::WebhookOutcome::Skipped) => {
                return Ok((
                    200,
                    TriggerResponse {
                        started: false,
                        duplicate: false,
                        reason: Some("when".into()),
                        execution: None,
                    },
                ));
            }
            Err(runbook_engine::WebhookError::InvalidPayload(errors)) => {
                let mut refused = error(422, "trigger.invalid_payload");
                refused.diagnostics = errors
                    .into_iter()
                    .map(|e| Diagnostic {
                        path: e.path,
                        code: e.code,
                        message: e.message,
                        line: None,
                        column: None,
                    })
                    .collect();
                return Err(refused);
            }
            Err(runbook_engine::WebhookError::Evaluation(_)) => {
                return Err(error(422, "trigger.evaluation_failed"));
            }
        };
        let occasion = match &caller {
            // The signature covers the timestamp and body only, so an
            // `Idempotency-Key` header beside it is ignored: honoring it would let
            // anyone holding one signed request start a run per new key.
            Caller::Signed(signed) => dedupe.unwrap_or_else(|| signed_occasion(signed)),
            Caller::Token { .. } => dedupe
                .or_else(|| r.idempotency_key.clone().filter(|k| !k.trim().is_empty()))
                .unwrap_or_else(|| r.request_id.clone()),
        };
        let key = runbook_core::triggers::start_key(
            "webhook",
            &published.runbook_id,
            trigger_id,
            &occasion,
        );
        let identity = StartIdentity {
            request_hash: Sha256::digest(key.as_bytes()).into(),
            key,
            principal: format!("webhook:{trigger_id}"),
        };
        if let Some(view) = executions.find_replay(&tenant, &identity).await? {
            return Ok((
                200,
                TriggerResponse {
                    started: true,
                    duplicate: true,
                    reason: None,
                    execution: Some(view),
                },
            ));
        }
        let variables = directory
            .project_variables(&tenant.org_id, &tenant.project_id)
            .await
            .map_err(unavailable)?;
        let execution_id: ExecutionId = format!("exe_{}", r.new_id)
            .parse()
            .map_err(|_| error(503, "server.invalid_id"))?;
        let invocation = StartInvocation {
            schedule_tick_ms: None,
            webhook_sponsor: sponsor.clone(),
            url: execution_api_url(origin, &execution_id),
            execution_id,
            request: StartRequest {
                runbook: published.runbook_id.to_string(),
                version: Some(VersionSelector::Number(published.number)),
                inputs,
                fields: Data::new(),
                title: None,
                tags: vec![],
            },
            identity,
            project_vars: variables.variables.values,
        };
        let view = executions.start(&tenant, invocation).await?;
        Ok((
            201,
            TriggerResponse {
                started: true,
                duplicate: false,
                reason: None,
                execution: Some(view),
            },
        ))
    }
    .await;
    if result.as_ref().is_err_and(|e| e.code == "runbook.archived") {
        return Err(error(404, "resource.not_found"));
    }
    let outcome = match &result {
        Ok((201, reply)) => reply.execution.as_ref().map(|view| Ok(&view.id)),
        Err(e) => Some(Err(e.code)),
        _ => None,
    };
    if let Some(outcome) = outcome
        && crate::triggers::attempt(
            b,
            &tenant,
            &published.runbook_id,
            &format!("webhook:{trigger_id}"),
            outcome,
            sponsor,
            None,
        )
        .await
        .is_err()
    {
        b.warn("trigger", "Could not record trigger result");
    }
    result
}

/// A signature, when present, is the whole credential; else the bearer
/// header; else a token in the URL.
async fn caller<B: Backends>(b: &B, r: &Request, envelope: &CallEnvelope) -> Result<Caller, Error> {
    if let Some(signature) = &envelope.signature {
        return Ok(Caller::Signed(SignedBody {
            raw: envelope.raw.as_bytes().to_vec(),
            timestamp: envelope.timestamp.clone(),
            signature: signature.clone(),
        }));
    }
    let credentials = b.credentials();
    if r.credential.is_some() {
        let record = r.credential_record(&credentials).await.map_err(|e| {
            let (status, code) = e.status();
            error(status, code)
        })?;
        return Ok(Caller::Token {
            record: Box::new(record),
            from_url: false,
        });
    }
    let Some(token) = r.query.get("token").filter(|t| !t.is_empty()) else {
        return Err(error(401, "auth.required"));
    };
    // Only personal and service tokens start runs. A Git sync mirror token
    // never does, even in the URL, where the router's prefix allowlist has
    // not seen a credential.
    let kind = parse_secret(token)
        .map(|(kind, _)| kind)
        .map_err(|_| error(401, "auth.invalid_credential"))?;
    if kind == TokenKind::GitSync {
        return Err(error(403, "auth.forbidden"));
    }
    let record = crate::bearer_record(token, &credentials)
        .await
        .map_err(|e| {
            let (status, code) = e.status();
            error(status, code)
        })?;
    Ok(Caller::Token {
        record: Box::new(record),
        from_url: true,
    })
}

/// A signed call's runbook and triggers, once its signature verifies.
///
/// Until then the caller has shown nothing, so every way the target can be
/// missing (a project named by slug or not found, a runbook without a
/// published version, a trigger without a secret) answers exactly as a
/// wrong signature does: `401
/// trigger.invalid_signature`, or `trigger.signature_expired` for a stale
/// timestamp. A missing target is checked against a placeholder secret, so
/// it costs the same HMAC work. Once the signature verifies, the caller gets
/// the ordinary 404s (an archived project, a trigger removed from the
/// latest version whose secret remains).
async fn verified_target<B: Backends>(
    b: &B,
    params: &std::collections::BTreeMap<String, String>,
    signed: &SignedBody,
    now_ms: i64,
) -> Result<(TenantScope, PublishedVersion, Rc<Triggers>), Error> {
    let host = b.webhook_host();
    // Server configuration, the same for every trigger, so it reveals no ID.
    let sealer = host
        .sealer()
        .ok_or_else(|| error(503, "webhooks.not_configured"))?;
    let target = signed_target(b, params).await?;
    let secrets = match &target {
        Some(found) => {
            let context = runbook_core::trigger_security::seal_context(
                &found.tenant.project_id,
                &found.published.runbook_id,
                &params["trigger"],
            );
            let mut secrets = vec![
                sealer
                    .open(&context, &found.signing.secret)
                    .map_err(|_| error(503, "webhooks.not_configured"))?,
            ];
            if let Some(previous) = found.signing.live_previous(now_ms) {
                secrets.push(
                    sealer
                        .open(&context, previous)
                        .map_err(|_| error(503, "webhooks.not_configured"))?,
                );
            }
            secrets
        }
        None => vec![PLACEHOLDER_SECRET.to_owned()],
    };
    let refused = || error(401, "trigger.invalid_signature");
    match verify(signed, &secrets, now_ms.div_euclid(1000)) {
        Ok(()) => {}
        Err(SignatureError::Stale) => return Err(error(401, "trigger.signature_expired")),
        Err(SignatureError::Malformed | SignatureError::Mismatch) => return Err(refused()),
    }
    let found = target.ok_or_else(refused)?;
    // An archived project's triggers are off (2026-11-18).
    if found.archived {
        return Err(error(404, "resource.not_found"));
    }
    Ok((found.tenant, found.published, found.triggers))
}

/// Never verifies a real call: a missing target is refused after the check
/// whatever its outcome.
const PLACEHOLDER_SECRET: &str = "whsec_no_trigger_here";

struct SignedTarget {
    tenant: TenantScope,
    archived: bool,
    published: PublishedVersion,
    triggers: Rc<Triggers>,
    signing: TriggerSigning,
}

/// `None` when any part of the signed call's target is missing. Only a
/// storage failure is an error.
async fn signed_target<B: Backends>(
    b: &B,
    params: &std::collections::BTreeMap<String, String>,
) -> Result<Option<SignedTarget>, Error> {
    // No credential names an organization: the project must be an ID.
    let Ok(project) = params["p"].parse::<ProjectId>() else {
        return Ok(None);
    };
    let directory = b.directory();
    let Some(org) = directory
        .org_for_project(&project)
        .await
        .map_err(unavailable)?
    else {
        return Ok(None);
    };
    let snapshot = directory.snapshot(&org).await.map_err(unavailable)?;
    let tenant = TenantScope {
        org_id: snapshot.org_id.clone(),
        project_id: project,
    };
    let (published, triggers) = match b
        .executions()
        .published_triggers(&tenant, &params["rb"])
        .await
    {
        Ok(Some(found)) => found,
        Ok(None) => return Ok(None),
        Err(e) if e.status == 404 => return Ok(None),
        Err(e) => return Err(e),
    };
    // A secret outlives its trigger's removal from the spec, so look it up
    // whether or not the latest version still has the trigger.
    let Some(signing) = b
        .webhooks()
        .trigger_signing(&tenant, &published.runbook_id)
        .await
        .map_err(unavailable)?
        .into_iter()
        .find(|s| s.trigger_id == params["trigger"])
    else {
        return Ok(None);
    };
    Ok(Some(SignedTarget {
        archived: snapshot.archived_projects.contains(&tenant.project_id),
        tenant,
        published,
        triggers,
        signing,
    }))
}

/// `executions:start` on the project; or a service token bound to exactly
/// this trigger, whose own project list is empty so it starts nothing else.
async fn authorize_token<B: Backends>(
    b: &B,
    record: &CredentialRecord,
    snapshot: &DirectorySnapshot,
    tenant: &TenantScope,
    runbook: &RunbookId,
    trigger: &str,
    now: i64,
) -> Result<(), Error> {
    let refusal = |e: AuthError| match e {
        AuthError::Forbidden => error(
            403,
            if record.scopes.contains(&Scope::ExecutionsStart) {
                "auth.forbidden"
            } else {
                "auth.scope_missing"
            },
        ),
        _ => error(401, "auth.invalid_credential"),
    };
    let denied = match authorize(
        record,
        snapshot,
        now,
        &tenant.project_id,
        Scope::ExecutionsStart,
    ) {
        Ok(_) => return Ok(()),
        Err(denied) => denied,
    };
    let bound_candidate = denied == AuthError::Forbidden
        && record.kind == TokenKind::Service
        && record.projects.as_ref().is_some_and(|p| p.is_empty())
        && matches!(&record.principal, CredentialPrincipal::Service { project_id, .. } if *project_id == tenant.project_id);
    if !bound_candidate {
        return Err(refusal(denied));
    }
    let metadata = b
        .token_metadata(&record.org_id, &record.id)
        .await
        .map_err(unavailable)?;
    let expected = TriggerBinding {
        project_id: tenant.project_id.clone(),
        runbook_id: runbook.clone(),
        trigger_id: trigger.to_owned(),
    };
    if metadata.trigger.as_ref() != Some(&expected) {
        return Err(refusal(denied));
    }
    // The binding stands in for the project list; every other rule (role,
    // scope, archived project, active org) still applies.
    let mut bound = record.clone();
    bound.projects = Some([tenant.project_id.clone()].into());
    authorize(
        &bound,
        snapshot,
        now,
        &tenant.project_id,
        Scope::ExecutionsStart,
    )
    .map(|_| ())
    .map_err(refusal)
}

async fn url_token_allowed<B: Backends>(
    b: &B,
    tenant: &TenantScope,
    now: i64,
) -> Result<(), Error> {
    let webhooks = b.webhooks();
    let policy = webhooks.trigger_policy(tenant).await.map_err(unavailable)?;
    if !policy.url_tokens {
        return Err(error(403, "trigger.url_token_refused"));
    }
    // Fixed text: no tenant, trigger or token in the log.
    b.warn(
        "triggers",
        "trigger.url_token: a webhook trigger accepted a token from its URL (?token=), where proxies log it; send it in the Authorization header or sign the request",
    );
    if webhooks.note_url_token_use(tenant, now).await.is_err() {
        b.warn(
            "triggers",
            "trigger.url_token_note_failed: could not record the last use of a URL token",
        );
    }
    Ok(())
}

/// A signed call without `dedupe` is one occasion per
/// timestamp and body, so a replay inside the signature window repeats the
/// same answer instead of starting another run.
fn signed_occasion(signed: &SignedBody) -> String {
    let mut digest = Sha256::new();
    digest.update(b"signed\0");
    digest.update(signed.timestamp.as_deref().unwrap_or_default().as_bytes());
    digest.update(b"\0");
    digest.update(&signed.raw);
    runbook_core::authoring::hex(&digest.finalize())
}
