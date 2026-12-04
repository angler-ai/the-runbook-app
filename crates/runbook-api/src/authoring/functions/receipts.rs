use super::*;
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use runbook_core::operation_receipts::{
    OperationReceipt, OperationReceiptStore, ReceiptCursor, ReceiptFilter, ReceiptId,
    ReceiptResolution, ReceiptState, ResolutionAction,
};

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct Resolve {
    action: String,
    reason: String,
    provider_ref: Option<String>,
}

fn receipt_key(id: &ReceiptId) -> String {
    URL_SAFE_NO_PAD.encode(serde_json::to_vec(id).expect("serializes a receipt key"))
}
fn etag(receipt: &OperationReceipt) -> String {
    format!("\"receipt-{}\"", receipt.revision)
}
fn parse_key<T: serde::de::DeserializeOwned>(r: &Request, key: &str) -> Result<T, Error> {
    if key.len() > 1024 {
        return Err(error(r, 400, "request.invalid_cursor"));
    }
    URL_SAFE_NO_PAD
        .decode(key)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .ok_or_else(|| error(r, 400, "request.invalid_cursor"))
}
fn view(receipt: &OperationReceipt) -> Value {
    let origin = receipt.owner.as_ref().or(receipt.last_owner.as_ref());
    json!({
        "id":receipt_key(&receipt.id),"runbook_id":receipt.id.runbook_id,"node_id":receipt.id.node_id,
        "state":receipt.state,"revision":receipt.revision,"etag":etag(receipt),
        "created_at_ms":receipt.created_at_ms,"updated_at_ms":receipt.updated_at_ms,
        "provider_ref":receipt.provider_ref,"resolution":receipt.resolution,
        "execution_id":origin.map(|o| &o.execution_id),
        "step_run_id":origin.map(|o| &o.step_run_id),
        "connection_id":receipt.exchange.as_ref().map(|e| &e.connection_id),
        "sent_at_ms":receipt.exchange.as_ref().map(|e| e.sent_at_ms),
    })
}

pub(super) async fn handle<B: Backends>(
    backends: &B,
    r: &Request,
    scope: &TenantScope,
    principal: &Principal,
    receipt: Option<&str>,
) -> Result<StoredResponse, Error> {
    let store = backends
        .operation_receipts(scope)
        .ok_or_else(|| error(r, 503, "function.receipts_unavailable"))?;
    let Some(id) = receipt else {
        let limit = r
            .query
            .get("limit")
            .map(|value| value.parse::<u32>())
            .transpose()
            .map_err(|_| error(r, 400, "request.invalid_query"))?
            .unwrap_or(50);
        if !(1..=100).contains(&limit) {
            return Err(error(r, 400, "request.invalid_query"));
        }
        let cursor = r
            .query
            .get("cursor")
            .map(|key| parse_key::<ReceiptCursor>(r, key))
            .transpose()?;
        let invalid = || error(r, 400, "request.invalid_query");
        let filters = ReceiptFilter {
            id: r
                .query
                .get("receipt")
                .map(|key| parse_key(r, key))
                .transpose()?,
            execution_id: r
                .query
                .get("execution_id")
                .map(|value| value.parse().map_err(|_| invalid()))
                .transpose()?,
            step_run_id: r
                .query
                .get("step_run_id")
                .map(|value| value.parse().map_err(|_| invalid()))
                .transpose()?,
            state: r
                .query
                .get("state")
                .map(|value| serde_json::from_value(json!(value)).map_err(|_| invalid()))
                .transpose()?,
        };
        let mut items = store
            .list_operations(&filters, cursor.as_ref(), limit + 1)
            .await
            .map_err(|e| function_error(r, e))?;
        let more = items.len() > limit as usize;
        items.truncate(limit as usize);
        let next = more
            .then(|| {
                items.last().map(|receipt| {
                    let cursor = ReceiptCursor {
                        updated_at_ms: receipt.updated_at_ms,
                        id: receipt.id.clone(),
                    };
                    URL_SAFE_NO_PAD
                        .encode(serde_json::to_vec(&cursor).expect("serializes a receipt cursor"))
                })
            })
            .flatten();
        return Ok(response(
            200,
            json!({"items":items.iter().map(view).collect::<Vec<_>>(),"next_cursor":next}),
        ));
    };
    let Principal::Human { user_id } = principal else {
        return Err(error(r, 403, "auth.browser_session_required"));
    };
    let id = parse_key(r, id)?;
    let current = store
        .get_operation(&id)
        .await
        .map_err(|e| function_error(r, e))?
        .ok_or_else(|| error(r, 404, "resource.not_found"))?;
    r.idempotency_key
        .as_deref()
        .filter(|s| !s.trim().is_empty() && s.len() <= 256)
        .ok_or_else(|| error(r, 428, "request.idempotency_key_required"))?;
    let body: Resolve = parse(r, &r.body)?;
    let reason = body.reason.trim();
    if reason.is_empty() || reason.len() > 2048 {
        return Err(error(r, 422, "receipt.resolution_reason_required"));
    }
    let scrub = |text: &str| runbook_core::redact::redact_lines(vec![text.into()]).join("\n");
    let resolution = ReceiptResolution {
        actor: user_id.clone(),
        reason: scrub(reason),
    };
    let action = match (body.action.as_str(), body.provider_ref.as_deref()) {
        ("applied", Some(reference))
            if !reference.trim().is_empty()
                && reference.len() <= runbook_model::function::MAX_PROVIDER_REF_BYTES
                && !reference.chars().any(char::is_control) =>
        {
            ResolutionAction::Applied {
                provider_ref: scrub(reference),
            }
        }
        ("no_effect_verified", None) => ResolutionAction::NoEffectVerified,
        _ => return Err(error(r, 422, "receipt.invalid_resolution")),
    };
    // Idempotent retry of the exact evidence transition may use its previous
    // ETag. It cannot apply another transition or advance the revision.
    let prior = current.revision.saturating_sub(1);
    let already_applied = current.resolution.as_ref() == Some(&resolution)
        && r.if_match.as_deref() == Some(&format!("\"receipt-{prior}\""))
        && match &action {
            ResolutionAction::Applied { provider_ref } => {
                current.state == ReceiptState::Confirmed
                    && current.provider_ref.as_ref() == Some(provider_ref)
            }
            ResolutionAction::NoEffectVerified => current.state == ReceiptState::ResolvedNoEffect,
        };
    if already_applied {
        return Ok(StoredResponse {
            status: 200,
            etag: Some(etag(&current)),
            body: view(&current),
        });
    }
    if let Err(mut response) = require_match(r, &etag(&current), "receipt.revision_changed") {
        response.body["current"] = view(&current);
        return Err(response);
    }
    let saved = match store
        .resolve_operation(&id, current.revision, resolution, action)
        .await
    {
        Ok(saved) => saved,
        Err(StoreError::InvalidBatch("receipt.revision_changed")) => {
            let latest = store
                .get_operation(&id)
                .await
                .map_err(|e| function_error(r, e))?
                .ok_or_else(|| error(r, 404, "resource.not_found"))?;
            let mut response = error(r, 412, "receipt.revision_changed");
            response.body["current"] = view(&latest);
            return Err(response);
        }
        Err(e) => return Err(function_error(r, e)),
    };
    Ok(StoredResponse {
        status: 200,
        etag: Some(etag(&saved)),
        body: view(&saved),
    })
}
