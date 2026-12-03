//! R0-3: the agent directory (runner design §12.3). The runner syncs each
//! agent's current version and ceiling; the core keeps one row per agent
//! so publish and claim check steps without calling the runner. An
//! agent's project must be allowed on its group, and its name is unique in
//! the project (first writer wins; a rename frees the old name). Names
//! resolve to IDs at publish; everything after refers to agents by ID.
use crate::runners::{RunnerError, Unsupported};
use runbook_model::*;
use std::future::Future;

/// The longest agent or version ID the runner may send.
pub const MAX_AGENT_ID_CHARS: usize = 128;

/// A runner-chosen identifier: 1 to 128 ASCII letters, digits, `_`, `-`,
/// `.` or `:`.
pub fn valid_agent_id(id: &str) -> bool {
    !id.is_empty()
        && id.len() <= MAX_AGENT_ID_CHARS
        && id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.' | b':'))
}

/// Check an entry's own shape before storing it.
pub fn validate_entry(agent_id: &str, entry: &AgentDirectoryEntry) -> Result<(), RunnerError> {
    if entry.agent_id != agent_id
        || !valid_agent_id(&entry.agent_id)
        || !valid_agent_id(&entry.version_id)
    {
        return Err(RunnerError::Invalid("request.invalid"));
    }
    let name = entry.name.trim();
    if name.is_empty() || name != entry.name || entry.name.chars().count() > 128 {
        return Err(RunnerError::Invalid("request.invalid"));
    }
    if entry.name == EXTERNAL_AGENT {
        return Err(RunnerError::Invalid("directory.name_reserved"));
    }
    let c = &entry.ceiling;
    if !c.max_cost_usd.is_finite()
        || c.max_cost_usd < 0.0
        || c.profile_models.iter().any(|(profile, model)| {
            !c.profiles.contains(profile)
                || model.trim().is_empty()
                || model.len() > 256
                || model.chars().any(char::is_control)
        })
    {
        return Err(RunnerError::Invalid("request.invalid"));
    }
    if let Some(vaults) = &c.anthropic_vaults
        && !valid_vaults(vaults)
    {
        return Err(RunnerError::Invalid("request.invalid"));
    }
    Ok(())
}

/// The most Anthropic vaults one agent entry may list, and the most keys
/// (credentials) one vault may list.
pub const MAX_DIRECTORY_VAULTS: usize = 64;
pub const MAX_VAULT_KEYS: usize = 100;

/// Vault names valid and unique; keys 1 to 2048 bytes without control
/// characters, unique within their vault.
fn valid_vaults(vaults: &[AnthropicVaultEntry]) -> bool {
    let mut names = std::collections::BTreeSet::new();
    vaults.len() <= MAX_DIRECTORY_VAULTS
        && vaults.iter().all(|v| {
            let mut keys = std::collections::BTreeSet::new();
            valid_vault_name(&v.name)
                && names.insert(v.name.as_str())
                && v.keys.len() <= MAX_VAULT_KEYS
                && v.keys.iter().all(|k| {
                    !k.is_empty()
                        && k.len() <= 2048
                        && !k.chars().any(char::is_control)
                        && keys.insert(k.as_str())
                })
        })
}

pub trait AgentDirectory {
    /// Store an agent's current version (`Forbidden("directory.
    /// project_not_allowed")` when its group does not allow its project,
    /// `Conflict("directory.name_taken")` when another agent holds the
    /// name in the project, `NotFound` for a group not the install's).
    fn upsert_agent(
        &self,
        install: &RunnerInstallId,
        entry: &AgentDirectoryEntry,
        now_ms: i64,
    ) -> impl Future<Output = Result<(), RunnerError>>;
    fn remove_agent(
        &self,
        install: &RunnerInstallId,
        agent_id: &str,
    ) -> impl Future<Output = Result<(), RunnerError>>;
    /// A project's agents (every status) whose group still allows the
    /// project.
    fn project_agents(
        &self,
        org: &OrganizationId,
        project: &ProjectId,
    ) -> impl Future<Output = Result<Vec<AgentDirectoryEntry>, RunnerError>>;
    /// An org's agent by ID with its install, while its group still allows
    /// its project (so a project removed from a group stops claims and
    /// grants at once).
    fn agent_by_id(
        &self,
        org: &OrganizationId,
        agent_id: &str,
    ) -> impl Future<Output = Result<Option<(RunnerInstallId, AgentDirectoryEntry)>, RunnerError>>;
    fn default_agent(
        &self,
        org: &OrganizationId,
        project: &ProjectId,
    ) -> impl Future<Output = Result<Option<String>, RunnerError>>;
    fn set_default_agent(
        &self,
        org: &OrganizationId,
        project: &ProjectId,
        name: Option<&str>,
    ) -> impl Future<Output = Result<(), RunnerError>>;
}

impl AgentDirectory for Unsupported {
    async fn upsert_agent(
        &self,
        _: &RunnerInstallId,
        _: &AgentDirectoryEntry,
        _: i64,
    ) -> Result<(), RunnerError> {
        Err(RunnerError::Unsupported)
    }
    async fn remove_agent(&self, _: &RunnerInstallId, _: &str) -> Result<(), RunnerError> {
        Err(RunnerError::Unsupported)
    }
    async fn project_agents(
        &self,
        _: &OrganizationId,
        _: &ProjectId,
    ) -> Result<Vec<AgentDirectoryEntry>, RunnerError> {
        Ok(vec![])
    }
    async fn agent_by_id(
        &self,
        _: &OrganizationId,
        _: &str,
    ) -> Result<Option<(RunnerInstallId, AgentDirectoryEntry)>, RunnerError> {
        Ok(None)
    }
    async fn default_agent(
        &self,
        _: &OrganizationId,
        _: &ProjectId,
    ) -> Result<Option<String>, RunnerError> {
        Ok(None)
    }
    async fn set_default_agent(
        &self,
        _: &OrganizationId,
        _: &ProjectId,
        _: Option<&str>,
    ) -> Result<(), RunnerError> {
        Err(RunnerError::Unsupported)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(vaults: Option<Vec<AnthropicVaultEntry>>) -> AgentDirectoryEntry {
        AgentDirectoryEntry {
            agent_id: "agt_1".into(),
            name: "researcher".into(),
            project_id: "prj_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
            group_id: "rg_01ARZ3NDEKTSV4RRFFQ69G5FAV".parse().unwrap(),
            status: AgentStatus::Active,
            version_id: "v1".into(),
            ceiling: AgentCeiling {
                runner_kind: Some(RunnerKind::Anthropic),
                profiles: vec!["fast".into()],
                profile_models: Default::default(),
                max_cost_usd: 1.0,
                max_tokens: 100,
                timeout_s: 60,
                credentials: vec![],
                tools: vec![],
                hosts: vec![],
                anthropic_vaults: vaults,
            },
        }
    }
    fn vault(name: &str, keys: &[&str]) -> AnthropicVaultEntry {
        AnthropicVaultEntry {
            name: name.into(),
            keys: keys.iter().map(|k| (*k).to_owned()).collect(),
        }
    }

    #[test]
    fn anthropic_vault_directory_is_checked() {
        let ok = |vaults| validate_entry("agt_1", &entry(vaults)).is_ok();
        assert!(ok(None));
        assert!(ok(Some(vec![])));
        assert!(ok(Some(vec![
            vault("default", &["https://mcp.example.com/mcp", "GITHUB_TOKEN"]),
            vault("marketing-prod", &["GITHUB_TOKEN"]),
        ])));
        assert!(!ok(Some(vec![vault("Default", &[])])));
        assert!(!ok(Some(vec![vault("a", &[]), vault("a", &[])])));
        assert!(!ok(Some(vec![vault("a", &["K", "K"])])));
        assert!(!ok(Some(vec![vault("a", &[""])])));
        assert!(!ok(Some(vec![vault("a", &["bad\nkey"])])));
        let long = "k".repeat(2049);
        assert!(!ok(Some(vec![vault("a", &[long.as_str()])])));
        let many: Vec<String> = (0..=MAX_VAULT_KEYS).map(|i| format!("K{i}")).collect();
        let many: Vec<&str> = many.iter().map(String::as_str).collect();
        assert!(!ok(Some(vec![vault("a", &many)])));
        let vaults = (0..=MAX_DIRECTORY_VAULTS)
            .map(|i| vault(&format!("v{i}"), &[]))
            .collect();
        assert!(!ok(Some(vaults)));
    }
}
