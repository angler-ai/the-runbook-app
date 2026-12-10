//! Generate the same local enrollment bundle for native deployment tools.
//! Addresses are supplied by the caller so a Service and a Compose hostname
//! exercise the identical core bootstrap contract.
use crate::runner::secrets;
use runbook_core::enrollment::EnrollmentPlan;
use std::collections::BTreeMap;

pub struct EnrollmentSecrets {
    pub plan: EnrollmentPlan,
    pub roles: BTreeMap<String, BTreeMap<String, String>>,
}

pub fn generate(
    private_runner_url: &str,
    runner_version: &str,
    vault_public_key: &str,
    native_wake_url: &str,
    vault_url: &str,
) -> Result<EnrollmentSecrets, String> {
    let plan = EnrollmentPlan::generate(
        private_runner_url,
        runner_version,
        vault_public_key,
        chrono::Utc::now().timestamp_millis(),
        random,
    )
    .map_err(str::to_owned)?;
    let native = plan.native.runner_id.as_str();
    let mut roles = secrets::assemble(
        true,
        &[native.into()],
        &BTreeMap::from([(native, native_wake_url)]),
    )
    .map_err(|_| "Could not generate runner process credentials.".to_owned())?;
    for (role, key, token) in [
        ("api", "CORE_DIRECTORY_TOKEN", &plan.directory_token),
        ("worker", "CORE_CLAIM_TOKEN", &plan.native.claim_token),
        ("vault", "CORE_RELEASE_TOKEN", &plan.release_token),
        ("anthropic", "CORE_CLAIM_TOKEN", &plan.anthropic.claim_token),
    ] {
        roles
            .get_mut(role)
            .expect("known role")
            .insert(key.into(), token.clone());
    }
    roles
        .get_mut("api")
        .expect("API role")
        .remove("RUNNER_CORE_WEBHOOK_SECRET");
    roles
        .get_mut("gateway")
        .expect("gateway role")
        .insert("VAULT_URL".into(), vault_url.into());
    Ok(EnrollmentSecrets { plan, roles })
}

pub(crate) fn random() -> Result<[u8; 32], &'static str> {
    let mut bytes = [0u8; 32];
    getrandom::fill(&mut bytes).map_err(|_| "Could not generate secure random bytes.")?;
    Ok(bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn deployment_supplies_urls_and_each_install_gets_its_own_gateway_vault_token() {
        let url = "http://runner-api.runbook.svc.cluster.local:8090";
        let vault = "http://runner-vault.runbook.svc.cluster.local:8091";
        let wake = "http://runner-worker.runbook.svc.cluster.local:8094";
        let public_key = runbook_core::enrollment::compose_vault_public_key(&[0; 32]);
        let first = generate(url, "0.3.1", &public_key, wake, vault).unwrap();
        let second = generate(url, "0.3.1", &public_key, wake, vault).unwrap();
        let key = "RUNNER_TOKEN_GATEWAY_VAULT";
        assert!(first.roles["gateway"][key] == first.roles["vault"][key]);
        assert!(first.roles["gateway"][key] != second.roles["gateway"][key]);
        assert_eq!(first.roles["gateway"]["VAULT_URL"], vault);
        assert!(first.roles["api"]["CORE_DIRECTORY_TOKEN"] == first.plan.directory_token);
        assert!(first.roles["worker"]["CORE_CLAIM_TOKEN"] == first.plan.native.claim_token);
        assert!(first.roles["anthropic"]["CORE_CLAIM_TOKEN"] == first.plan.anthropic.claim_token);
        let notifiers: serde_json::Value =
            serde_json::from_str(&first.roles["api"]["RUNNER_WORKER_NOTIFIERS"]).unwrap();
        assert_eq!(notifiers[first.plan.native.runner_id.as_str()]["url"], wake);
    }
}
