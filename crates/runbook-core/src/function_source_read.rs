//! Internal source-execution read boundary. The host supplies the live claim
//! and current authorization result, never the caller's process input.
use crate::directory::DirectorySnapshot;
use crate::identity::{ProjectAction, role_allows};
use crate::{StoreError, catalog::TenantScope, operation_receipts::invocation::InvocationOwner};
use base64::{
    Engine,
    engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD},
};
use hmac::{Hmac, Mac};
use runbook_model::{ExecutionId, RunbookId, UserId};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeSet;

const PAGE_BYTES: usize = 256 * 1024;
const MAX_BYTES: usize = 4 * 1024 * 1024;
pub const MAX_CURSOR_BYTES: usize = 91;
const DENIED: StoreError = StoreError::InvalidBatch("function.source_read_denied");

/// The signing seed is input key material only. Cursors use a distinct HKDF
/// output so the MAC cannot cross protocols with long-lived grant signing.
pub fn cursor_key(signing_seed: &[u8; 32]) -> [u8; 32] {
    let mut key = [0; 32];
    hkdf::Hkdf::<Sha256>::new(None, signing_seed)
        .expand(b"runbook/function-source-read/cursor/v1", &mut key)
        .expect("HKDF supports a 32-byte key");
    key
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReadClaim {
    pub scope: TenantScope,
    pub source: ExecutionId,
    pub runbook: RunbookId,
    pub owner: InvocationOwner,
    pub authorization_generation: u64,
    pub lease_end_ms: i64,
    pub deadline_ms: i64,
}

#[derive(Clone, Copy, Debug, Eq, PartialEq, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ReadAction {
    Detail,
    Report,
}

pub struct ReadGrant {
    claim: ReadClaim,
    sponsor: UserId,
    reviewed_runbooks: Option<BTreeSet<RunbookId>>,
}

impl ReadGrant {
    /// Construct only from the confirmed review and source assigned by core.
    /// A missing set means the review had project-wide execution-read authority.
    pub fn approve(
        claim: &ReadClaim,
        sponsor: UserId,
        reviewed_runbooks: Option<BTreeSet<RunbookId>>,
        opted_in: bool,
        directory: &DirectorySnapshot,
    ) -> Result<Self, StoreError> {
        if !opted_in
            || !reviewed_source_allowed(
                directory,
                &claim.scope,
                &sponsor,
                reviewed_runbooks.as_ref(),
                &claim.runbook,
            )
        {
            return Err(DENIED);
        }
        Ok(Self {
            claim: claim.clone(),
            sponsor,
            reviewed_runbooks,
        })
    }

    pub fn sponsor(&self) -> &UserId {
        &self.sponsor
    }

    /// Hosts call before loading the authorized API view and again before
    /// releasing each page. A missing/revoked claim never reaches this gate.
    pub fn authorize(
        &self,
        live: &ReadClaim,
        directory: &DirectorySnapshot,
        now_ms: i64,
    ) -> Result<&ExecutionId, StoreError> {
        if !project_read(directory, &live.scope, &self.sponsor)
            || self.claim.scope != live.scope
            || self.claim.source != live.source
            || self.claim.runbook != live.runbook
            || self.claim.owner != live.owner
            || self.claim.authorization_generation != live.authorization_generation
            || now_ms
                >= self
                    .claim
                    .deadline_ms
                    .min(live.deadline_ms)
                    .min(live.lease_end_ms)
            || self
                .reviewed_runbooks
                .as_ref()
                .is_some_and(|ids| !ids.contains(&live.runbook))
        {
            return Err(DENIED);
        }
        Ok(&self.claim.source)
    }
}

pub struct ReadSnapshot {
    owner: InvocationOwner,
    scope: TenantScope,
    source: ExecutionId,
    sponsor: UserId,
    authorization_generation: u64,
    action: ReadAction,
    bytes: Vec<u8>,
    context: Vec<u8>,
    digest: [u8; 32],
    keys: Vec<[u8; 32]>,
}

#[derive(Debug, Serialize)]
pub struct ReadPage {
    pub data_base64: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub continuation: Option<String>,
}

impl ReadSnapshot {
    /// The caller supplies an existing authorized API view, including its
    /// normal redaction, and the current shared key followed by retired keys.
    pub fn new(
        grant: &ReadGrant,
        action: ReadAction,
        view: &serde_json::Value,
        keys: impl IntoIterator<Item = [u8; 32]>,
    ) -> Result<Self, StoreError> {
        let bytes = serde_json::to_vec(view)
            .map_err(|_| StoreError::Backend("function.source_read_encode"))?;
        if bytes.len() > MAX_BYTES {
            return Err(StoreError::InvalidBatch("function.source_read_limit"));
        }
        let context = serde_json::to_vec(&(
            &grant.claim.scope,
            &grant.claim.source,
            &grant.claim.runbook,
            &grant.claim.owner,
            &grant.sponsor,
            grant.claim.authorization_generation,
            grant.claim.deadline_ms,
            action,
        ))
        .map_err(|_| StoreError::Backend("function.source_read_encode"))?;
        let keys: Vec<_> = keys.into_iter().collect();
        if keys.is_empty() {
            return Err(StoreError::Backend("signing.unavailable"));
        }
        Ok(Self {
            owner: grant.claim.owner.clone(),
            scope: grant.claim.scope.clone(),
            source: grant.claim.source.clone(),
            sponsor: grant.sponsor.clone(),
            authorization_generation: grant.claim.authorization_generation,
            action,
            digest: Sha256::digest(&bytes).into(),
            bytes,
            context,
            keys,
        })
    }

    fn mac(&self, key: &[u8; 32], payload: &[u8]) -> Hmac<Sha256> {
        let mut mac = Hmac::new_from_slice(key).expect("HMAC accepts any key length");
        mac.update(b"runbook.source-read.cursor.v1\0");
        mac.update(&(self.context.len() as u64).to_be_bytes());
        mac.update(&self.context);
        mac.update(payload);
        mac
    }

    pub fn page(
        &self,
        grant: &ReadGrant,
        live: &ReadClaim,
        directory: &DirectorySnapshot,
        action: ReadAction,
        continuation: Option<&str>,
        now_ms: i64,
    ) -> Result<ReadPage, StoreError> {
        let source = grant.authorize(live, directory, now_ms)?;
        if action != self.action
            || live.owner != self.owner
            || live.scope != self.scope
            || *source != self.source
            || grant.sponsor != self.sponsor
            || live.authorization_generation != self.authorization_generation
        {
            return Err(DENIED);
        }
        let start = match continuation {
            None => 0,
            Some(cursor) if cursor.len() == MAX_CURSOR_BYTES => {
                let bytes = URL_SAFE_NO_PAD.decode(cursor).map_err(|_| DENIED)?;
                let bytes: [u8; 68] = bytes.try_into().map_err(|_| DENIED)?;
                let (payload, tag) = bytes.split_at(36);
                if !self
                    .keys
                    .iter()
                    .any(|key| self.mac(key, payload).verify_slice(tag).is_ok())
                {
                    return Err(DENIED);
                }
                if payload[4..] != self.digest {
                    return Err(StoreError::InvalidBatch("function.source_read_changed"));
                }
                let offset =
                    u32::from_be_bytes(bytes[..4].try_into().expect("four bytes")) as usize;
                if offset == 0 || offset >= self.bytes.len() || !offset.is_multiple_of(PAGE_BYTES) {
                    return Err(DENIED);
                }
                offset
            }
            Some(_) => return Err(DENIED),
        };
        let stop = (start + PAGE_BYTES).min(self.bytes.len());
        let continuation = (stop < self.bytes.len()).then(|| {
            let mut bytes = [0; 68];
            bytes[..4].copy_from_slice(&(stop as u32).to_be_bytes());
            bytes[4..36].copy_from_slice(&self.digest);
            let tag = self
                .mac(&self.keys[0], &bytes[..36])
                .finalize()
                .into_bytes();
            bytes[36..].copy_from_slice(&tag);
            URL_SAFE_NO_PAD.encode(bytes)
        });
        Ok(ReadPage {
            data_base64: STANDARD.encode(&self.bytes[start..stop]),
            continuation,
        })
    }
}

fn project_read(directory: &DirectorySnapshot, scope: &TenantScope, sponsor: &UserId) -> bool {
    directory.org_id == scope.org_id
        && directory
            .projects
            .get(&scope.project_id)
            .is_some_and(|p| p.org_id == scope.org_id)
        && !directory.archived_projects.contains(&scope.project_id)
        && directory.users.get(sponsor).is_some_and(|user| user.active)
        && directory
            .project_role(&scope.project_id, sponsor)
            .is_some_and(|role| role_allows(role, ProjectAction::Read))
}

pub fn reviewed_source_allowed(
    directory: &DirectorySnapshot,
    scope: &TenantScope,
    sponsor: &UserId,
    reviewed_runbooks: Option<&BTreeSet<RunbookId>>,
    runbook: &RunbookId,
) -> bool {
    project_read(directory, scope, sponsor)
        && reviewed_runbooks.is_none_or(|ids| ids.contains(runbook))
}
