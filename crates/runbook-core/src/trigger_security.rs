//! How a webhook trigger's caller is authenticated.
//!
//! - **Signing secret.** A project admin gives a trigger a `whsec_` secret.
//!   The caller signs each request the way The Runbook signs its outgoing
//!   webhooks: `Runbook-Timestamp: <unix seconds>` and
//!   `Runbook-Signature: v1=<hex HMAC-SHA256 of "{timestamp}.{body}">`,
//!   keyed by the secret string's bytes, within five minutes of the server
//!   clock. A valid signature is the caller's whole credential. A rotation
//!   keeps the previous secret valid for 24 hours.
//! - **Bearer token.** `Authorization: Bearer` with `executions:start` on
//!   the project keeps working, as does a service token bound to this one
//!   trigger ([`TriggerBinding`]).
//! - **Token in the URL** (`?token=`). Proxies and load balancers log URLs,
//!   so this is refused unless the project's [`TriggerPolicy`] allows it as
//!   a compatibility setting. Projects that existed before the setting
//!   arrived keep it on; new projects start with it off.
//!
//! Secrets are sealed at rest with the webhook [`SecretSealer`], under
//! [`seal_context`] as associated data, so a sealed value only opens for
//! its own trigger.
use crate::webhooks::{PreviousSecret, SealedSecret, SignatureError};
use runbook_model::{ProjectId, RunbookId};
use serde::{Deserialize, Serialize};

pub use crate::webhooks::{ROTATION_OVERLAP_MS, SIGNATURE_TOLERANCE_S};

/// The request headers a signed trigger call carries (the outgoing
/// webhook names).
pub const TIMESTAMP_HEADER: &str = "runbook-timestamp";
pub const SIGNATURE_HEADER: &str = "runbook-signature";

/// `url_token_used_at_ms` is refreshed at most this often, so a busy
/// trigger does not write on every call.
pub const URL_TOKEN_NOTE_INTERVAL_MS: i64 = 300_000;

/// A project's trigger settings.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerPolicy {
    /// Accept a token in the trigger URL (`?token=`). Off for new projects.
    pub url_tokens: bool,
    /// Who changed it last: a principal key (`human:usr_…`, `service:tok_…`).
    pub changed_by: Option<String>,
    pub changed_at_ms: Option<i64>,
    /// The last time (to within [`URL_TOKEN_NOTE_INTERVAL_MS`]) a trigger
    /// of this project accepted a token from its URL.
    pub url_token_used_at_ms: Option<i64>,
}

/// One trigger's signing secret.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerSigning {
    pub runbook_id: RunbookId,
    pub trigger_id: String,
    pub secret: SealedSecret,
    pub previous: Option<PreviousSecret>,
    pub rotated_at_ms: i64,
    /// A principal key (`human:usr_…`, `service:tok_…`).
    pub rotated_by: String,
}
impl TriggerSigning {
    /// The previous secret while its overlap window is open at `at_ms`.
    pub fn live_previous(&self, at_ms: i64) -> Option<&SealedSecret> {
        self.previous
            .as_ref()
            .filter(|p| p.expires_at_ms > at_ms)
            .map(|p| &p.sealed)
    }
}

/// A newly issued signing secret, before the store records it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct NewSigningSecret {
    pub runbook_id: RunbookId,
    pub trigger_id: String,
    pub secret: SealedSecret,
    pub at_ms: i64,
    /// A principal key (`human:usr_…`, `service:tok_…`).
    pub by: String,
}
impl NewSigningSecret {
    /// The trigger's record once this secret replaces `current`: the
    /// replaced secret, if any, stays valid for [`ROTATION_OVERLAP_MS`]. A
    /// store applies this to the row it holds at the moment it writes, so
    /// two rotations at once each keep the other's secret in the overlap
    /// rather than both keeping the one they read.
    pub fn replacing(self, current: Option<&TriggerSigning>) -> TriggerSigning {
        TriggerSigning {
            previous: current.map(|old| PreviousSecret {
                sealed: old.secret.clone(),
                expires_at_ms: self.at_ms + ROTATION_OVERLAP_MS,
            }),
            runbook_id: self.runbook_id,
            trigger_id: self.trigger_id,
            secret: self.secret,
            rotated_at_ms: self.at_ms,
            rotated_by: self.by,
        }
    }
}

/// The associated data a trigger's secret is sealed under.
pub fn seal_context(project: &ProjectId, runbook: &RunbookId, trigger: &str) -> String {
    format!("trigger:{project}:{runbook}:{trigger}")
}

/// A service token that may start only this trigger (stored in the token's
/// management metadata). The token itself is issued with an empty project
/// list, so every other route, and any release that does not know bindings,
/// refuses it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct TriggerBinding {
    pub project_id: ProjectId,
    pub runbook_id: RunbookId,
    pub trigger_id: String,
}

/// A signed call as the host received it: the exact body bytes and the two
/// signature headers. No Debug: the body may hold anything the sender sent.
#[derive(Clone)]
pub struct SignedBody {
    pub raw: Vec<u8>,
    pub timestamp: Option<String>,
    pub signature: String,
}

/// Whether `signed` was signed with one of `secrets` (opened, newest first)
/// within the tolerance of `now_s`.
pub fn verify(signed: &SignedBody, secrets: &[String], now_s: i64) -> Result<(), SignatureError> {
    let timestamp = signed
        .timestamp
        .as_deref()
        .ok_or(SignatureError::Malformed)?;
    let mut outcome = Err(SignatureError::Mismatch);
    for secret in secrets {
        match crate::webhooks::verify_signature(
            secret,
            timestamp,
            &signed.raw,
            &signed.signature,
            now_s,
            SIGNATURE_TOLERANCE_S,
        ) {
            Ok(()) => return Ok(()),
            // A malformed or stale request fails the same way for every
            // secret; say so instead of "mismatch".
            Err(error @ (SignatureError::Malformed | SignatureError::Stale)) => return Err(error),
            Err(SignatureError::Mismatch) => outcome = Err(SignatureError::Mismatch),
        }
    }
    outcome
}

#[cfg(test)]
mod tests {
    use super::*;

    fn signed(secret: &str, at: i64, body: &[u8]) -> SignedBody {
        SignedBody {
            raw: body.to_vec(),
            timestamp: Some(at.to_string()),
            signature: crate::webhooks::signature_header(&[secret], at, body),
        }
    }

    #[test]
    fn accepts_a_current_or_previous_secret_within_the_window() {
        let body = br#"{"alert":"x"}"#;
        let call = signed("whsec_new", 1_000, body);
        let secrets = ["whsec_old".to_owned(), "whsec_new".to_owned()];
        assert_eq!(verify(&call, &secrets, 1_000 + 300), Ok(()));
        assert_eq!(
            verify(&call, &secrets[..1], 1_000),
            Err(SignatureError::Mismatch)
        );
        assert_eq!(verify(&call, &secrets, 1_301), Err(SignatureError::Stale));
        assert_eq!(verify(&call, &secrets, 699), Err(SignatureError::Stale));
    }

    #[test]
    fn a_changed_body_or_timestamp_does_not_verify() {
        let call = signed("whsec_s", 1_000, b"{}");
        let secrets = ["whsec_s".to_owned()];
        let mut body = call.clone();
        body.raw = b"{ }".to_vec();
        assert_eq!(
            verify(&body, &secrets, 1_000),
            Err(SignatureError::Mismatch)
        );
        let mut at = call.clone();
        at.timestamp = Some("1001".into());
        assert_eq!(verify(&at, &secrets, 1_000), Err(SignatureError::Mismatch));
        let mut missing = call;
        missing.timestamp = None;
        assert_eq!(
            verify(&missing, &secrets, 1_000),
            Err(SignatureError::Malformed)
        );
    }

    #[test]
    fn no_secret_never_verifies() {
        let call = signed("whsec_s", 1_000, b"{}");
        assert_eq!(verify(&call, &[], 1_000), Err(SignatureError::Mismatch));
    }
}
