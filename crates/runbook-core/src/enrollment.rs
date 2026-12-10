//! The versioned local bootstrap input shared by native deployment tools.
use crate::credentials::SecretHash;
use crate::runners::{
    RunnerSecretKind, encode_runner_secret, runner_secret_kind, token_hash, validate_url,
};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use runbook_model::{OrganizationId, ProjectId, RunnerGroupId, RunnerId, RunnerInstallId, UserId};
use serde::{Deserialize, Serialize};

pub const MAX_PLAN_BYTES: u64 = 8192;
pub const PLAN_VERSION: u32 = 1;
pub const HASHED_PLAN_VERSION: u32 = 2;
pub const CONTRACT_VERSION: u32 = 4;

// Neither type implements Debug. Version 1 carries live credentials;
// version 2 carries their base64url SHA-256 hashes in the same slots.
#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EnrollmentPlan {
    pub version: u32,
    pub runner_version: String,
    pub org_id: OrganizationId,
    pub owner_id: UserId,
    pub project_id: ProjectId,
    pub install_id: RunnerInstallId,
    pub private_runner_url: String,
    pub vault_public_key: String,
    pub directory_token: String,
    pub release_token: String,
    pub native: RunnerEnrollment,
    pub anthropic: RunnerEnrollment,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct RunnerEnrollment {
    pub group_id: RunnerGroupId,
    pub runner_id: RunnerId,
    pub claim_token: String,
}

impl EnrollmentPlan {
    pub fn generate(
        private_runner_url: &str,
        runner_version: &str,
        vault_public_key: &str,
        now_ms: i64,
        mut random: impl FnMut() -> Result<[u8; 32], &'static str>,
    ) -> Result<Self, &'static str> {
        fn id<T: std::str::FromStr>(
            prefix: &str,
            now: i64,
            entropy: [u8; 32],
        ) -> Result<T, &'static str> {
            encode_id(prefix, now, entropy[..10].try_into().expect("ten bytes"))
                .and_then(|value| value.parse().ok())
                .ok_or("bootstrap.id")
        }
        let plan = Self {
            version: PLAN_VERSION,
            runner_version: runner_version.into(),
            org_id: id("org_", now_ms, random()?)?,
            owner_id: id("usr_", now_ms, random()?)?,
            project_id: id("prj_", now_ms, random()?)?,
            install_id: id("ri_", now_ms, random()?)?,
            private_runner_url: private_runner_url.into(),
            vault_public_key: vault_public_key.into(),
            directory_token: encode_runner_secret(RunnerSecretKind::Directory, random()?),
            release_token: encode_runner_secret(RunnerSecretKind::Release, random()?),
            native: RunnerEnrollment {
                group_id: id("rg_", now_ms, random()?)?,
                runner_id: id("rn_", now_ms, random()?)?,
                claim_token: encode_runner_secret(RunnerSecretKind::Claim, random()?),
            },
            anthropic: RunnerEnrollment {
                group_id: id("rg_", now_ms, random()?)?,
                runner_id: id("rn_", now_ms, random()?)?,
                claim_token: encode_runner_secret(RunnerSecretKind::Claim, random()?),
            },
        };
        plan.validate(private_runner_url)?;
        Ok(plan)
    }

    /// Convert a newly generated plan before writing a hash-only deployment bundle.
    pub fn into_hashed(mut self) -> Result<Self, &'static str> {
        self.validate(&self.private_runner_url)?;
        if self.version == PLAN_VERSION {
            for value in [
                &mut self.directory_token,
                &mut self.release_token,
                &mut self.native.claim_token,
                &mut self.anthropic.claim_token,
            ] {
                *value = URL_SAFE_NO_PAD.encode(token_hash(value).as_bytes());
            }
            self.version = HASHED_PLAN_VERSION;
        }
        Ok(self)
    }

    pub fn credential_hash(
        &self,
        value: &str,
        kind: RunnerSecretKind,
    ) -> Result<SecretHash, &'static str> {
        match self.version {
            PLAN_VERSION if runner_secret_kind(value) == Some(kind) => Ok(token_hash(value)),
            HASHED_PLAN_VERSION if value.len() == 43 => URL_SAFE_NO_PAD
                .decode(value)
                .ok()
                .and_then(|bytes| bytes.try_into().ok())
                .map(SecretHash::from_bytes)
                .ok_or("bootstrap.invalid_enrollment_plan"),
            _ => Err("bootstrap.invalid_enrollment_plan"),
        }
    }

    pub fn validate(&self, private_url_pin: &str) -> Result<(), &'static str> {
        if !matches!(self.version, PLAN_VERSION | HASHED_PLAN_VERSION) {
            return Err("bootstrap.enrollment_version");
        }
        if self.private_runner_url.len() > 2048 || self.private_runner_url != private_url_pin {
            return Err("bootstrap.enrollment_url_mismatch");
        }
        validate_url(&self.private_runner_url, true)?;
        if self.runner_version.is_empty()
            || self.runner_version.len() > 64
            || !self
                .runner_version
                .bytes()
                .all(|c| c.is_ascii_alphanumeric() || b".+-".contains(&c))
            || self.vault_public_key.len() != 43
            || !URL_SAFE_NO_PAD
                .decode(&self.vault_public_key)
                .is_ok_and(|key| key.len() == 32)
            || self.native.group_id == self.anthropic.group_id
            || self.native.runner_id == self.anthropic.runner_id
            || self.native.claim_token == self.anthropic.claim_token
            || [
                (&self.directory_token, RunnerSecretKind::Directory),
                (&self.release_token, RunnerSecretKind::Release),
                (&self.native.claim_token, RunnerSecretKind::Claim),
                (&self.anthropic.claim_token, RunnerSecretKind::Claim),
            ]
            .iter()
            .any(|(token, kind)| self.credential_hash(token, *kind).is_err())
        {
            return Err("bootstrap.invalid_enrollment_plan");
        }
        Ok(())
    }
}

/// The ID encoding shared by every host: `None` when the time is out of
/// the 48-bit range.
pub fn encode_id(prefix: &str, now_ms: i64, random: [u8; 10]) -> Option<String> {
    if !(0..=0xffff_ffff_ffff).contains(&now_ms) {
        return None;
    }
    let mut value = (now_ms as u128) << 80;
    for (i, b) in random.into_iter().enumerate() {
        value |= u128::from(b) << ((9 - i) * 8);
    }
    let mut bytes = [b'0'; 26];
    for b in bytes.iter_mut().rev() {
        *b = b"0123456789ABCDEFGHJKMNPQRSTVWXYZ"[(value & 31) as usize];
        value >>= 5;
    }
    Some(format!("{prefix}{}", std::str::from_utf8(&bytes).ok()?))
}

/// Match the runner vault's local Compose KEK derivation.
pub fn compose_vault_public_key(initial_kek: &[u8; 32]) -> String {
    let mut seed = [0u8; 32];
    hkdf::Hkdf::<sha2::Sha256>::new(None, initial_kek)
        .expand(b"runbook-runner/compose-vault-identity/v1", &mut seed)
        .expect("32-byte HKDF output");
    URL_SAFE_NO_PAD.encode(
        ed25519_dalek::SigningKey::from_bytes(&seed)
            .verifying_key()
            .as_bytes(),
    )
}
