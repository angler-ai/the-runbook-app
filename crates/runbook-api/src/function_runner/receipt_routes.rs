use super::*;
use runbook_core::operation_receipts::ReceiptAction;

#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct SendReceipt {
    claim: ClaimRef,
    connection: String,
    route: String,
    request_fingerprint: String,
}
#[derive(serde::Deserialize)]
#[serde(deny_unknown_fields)]
struct ConfirmReceipt {
    claim: ClaimRef,
    exchange_id: String,
    provider_ref: String,
}

pub(crate) async fn receipt<B: Backends>(
    backends: &B,
    r: &Request,
    runner: &RunnerPrincipal,
    sr: &str,
) -> Result<(u16, Value), Error> {
    if is_draft_step(sr) {
        return Err(FORBIDDEN);
    }
    let (sr, scope, execution) = grants::step_scope(backends, runner, sr).await?;
    let (_, work) = grants::work(backends, &scope, &execution).await?;
    if work.record.draft_test.is_some() {
        return Err((403, "test.write_forbidden"));
    }
    let send = r.path.ends_with("/send");
    let claim: ClaimRef =
        serde_json::from_value(r.body["claim"].clone()).map_err(|_| (422, "request.invalid"))?;
    let worker: RunnerId = work
        .snapshot
        .claims
        .get(&sr)
        .and_then(|row| row.session.principal.strip_prefix("runner:"))
        .and_then(|text| text.parse().ok())
        .ok_or(FORBIDDEN)?;
    let live = live_claim::<B>(&work, &sr, &worker, &claim)?;
    let bindings = if send {
        admission(backends, runner, &worker, &work, &sr).await?
    } else {
        // A revocation after dispatch must still allow confirmation of a response
        // already observed on this exact claim, by its own install.
        let install = backends
            .runners()
            .install_of(&scope.org_id)
            .await
            .map_err(runner_error)?;
        if install.is_none_or(|install| install.id != runner.install_id) {
            return Err(FORBIDDEN);
        }
        Default::default()
    };
    let receipt = current_receipt(backends, &work, &sr, live)
        .await?
        .ok_or(FORBIDDEN)?;
    let owner = receipt.owner.clone().ok_or(FORBIDDEN)?;
    let action = if send {
        let body: SendReceipt = crate::runners::decode(r)?;
        debug_assert_eq!(body.claim, claim);
        let (_, task, function) = function_target(&work, &sr).ok_or(FORBIDDEN)?;
        let pin = function.execution.as_ref().ok_or(FORBIDDEN)?;
        let binding = pin
            .connections
            .get(&body.connection)
            .filter(|b| b.permits_mutation)
            .ok_or(FORBIDDEN)?;
        let approved_route = bindings
            .get(&body.connection)
            .filter(|live| &live.pin == binding)
            .and_then(|live| live.rules["request_policy"]["routes"].as_array())
            .is_some_and(|routes| {
                routes.iter().any(|route| {
                    route["id"] == body.route
                        && (route["effect"] == "write"
                            || route["effect"] == "destructive" && task.destructive)
                })
            });
        if !approved_route {
            return Err(FORBIDDEN);
        }
        let request_fingerprint =
            decode_digest(&body.request_fingerprint).ok_or((422, "request.invalid"))?;
        let mut random = [0u8; 16];
        backends
            .fill_random(&mut random)
            .map_err(|_| (503, "server.entropy"))?;
        ReceiptAction::Send {
            exchange_id: runbook_core::authoring::hex(&random),
            connection_id: binding.connection_id.clone(),
            request_fingerprint,
        }
    } else {
        let body: ConfirmReceipt = crate::runners::decode(r)?;
        debug_assert_eq!(body.claim, claim);
        if body.provider_ref.len() > MAX_PROVIDER_REF_BYTES
            || body.provider_ref.chars().any(char::is_control)
        {
            return Err((422, "receipt.invalid_provider_ref"));
        }
        let provider_ref = runbook_core::redact::redact_lines(vec![body.provider_ref]).join("\n");
        ReceiptAction::Confirm {
            exchange_id: body.exchange_id,
            provider_ref,
        }
    };
    drop(work);
    let saved = backends
        .operation_receipts(&scope)
        .ok_or((503, "function.receipts_unavailable"))?
        .advance_operation(&receipt.id, &owner, receipt.revision, action)
        .await
        .map_err(receipt_error)?;
    Ok((
        200,
        if send {
            json!({"exchange_id":saved.exchange.map(|exchange| exchange.exchange_id)})
        } else {
            json!({"status":saved.state})
        },
    ))
}

pub(super) fn decode_digest(value: &str) -> Option<[u8; 32]> {
    if value.len() != 64
        || !value
            .bytes()
            .all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
    {
        return None;
    }
    let mut digest = [0; 32];
    for (index, byte) in digest.iter_mut().enumerate() {
        *byte = u8::from_str_radix(&value[2 * index..2 * index + 2], 16).ok()?;
    }
    Some(digest)
}
