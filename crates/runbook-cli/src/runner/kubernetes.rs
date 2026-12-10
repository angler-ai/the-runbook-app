//! Stage one private Kubernetes enrollment bundle. Helm gets references and IDs only.
use crate::{
    cliutil::{Exit, fail, print_json, usage},
    enrollment,
};
use base64::{Engine, engine::general_purpose::STANDARD};
use clap::{Args, ValueEnum};
use runbook_core::enrollment::compose_vault_public_key;
use serde_json::{Value, json};
use sha2::{Digest, Sha256};
use std::{
    collections::BTreeMap,
    fs,
    io::{self, Write},
    path::Path,
};
use zeroize::Zeroizing;

#[derive(Clone, Copy, Debug, ValueEnum)]
pub(super) enum SecretFormat {
    Manifests,
    Files,
}

#[derive(Args, Debug)]
pub(super) struct KubernetesArgs {
    /// Helm release name used to compute the private Service URLs.
    #[arg(long)]
    release: Option<String>,
    /// Namespace that will host the Helm release.
    #[arg(long)]
    namespace: Option<String>,
    /// First owner's email.
    #[arg(long)]
    owner_email: Option<String>,
    /// DNS suffix for Kubernetes Services.
    #[arg(long)]
    cluster_domain: Option<String>,
    /// Version of the matching runner image.
    #[arg(long)]
    runner_version: Option<String>,
    /// Also generate an evidence upload signing key.
    #[arg(long)]
    uploads: bool,
    /// Stage Kubernetes Secrets or raw key files for an external secret store.
    #[arg(long, value_enum)]
    secret_format: Option<SecretFormat>,
}

fn dns_label(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 63
        && value
            .bytes()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == b'-')
        && !value.starts_with('-')
        && !value.ends_with('-')
}

fn fullname(release: &str) -> String {
    let name = format!("{release}-runbook");
    if name.len() <= 35 {
        name
    } else {
        let hash = format!("{:x}", Sha256::digest(name.as_bytes()));
        format!(
            "{}-{}",
            name[..26].strip_suffix('-').unwrap_or(&name[..26]),
            &hash[..8]
        )
    }
}

fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    options.open(path)?.write_all(bytes)
}

impl KubernetesArgs {
    pub(super) fn supplied(&self) -> bool {
        self.release.is_some()
            || self.namespace.is_some()
            || self.owner_email.is_some()
            || self.cluster_domain.is_some()
            || self.runner_version.is_some()
            || self.uploads
            || self.secret_format.is_some()
    }

    pub(super) fn run(self, out: &Path, as_json: bool) -> Exit<()> {
        let result = self.stage(out)?;
        if as_json {
            print_json(&result);
        } else {
            println!("Staged Kubernetes enrollment files in {}.", out.display());
        }
        Ok(())
    }

    fn stage(self, out: &Path) -> Exit<Value> {
        let release = self
            .release
            .as_deref()
            .ok_or_else(|| usage("Kubernetes generation needs --release"))?;
        let namespace = self
            .namespace
            .as_deref()
            .ok_or_else(|| usage("Kubernetes generation needs --namespace"))?;
        let email = self
            .owner_email
            .as_deref()
            .and_then(|email| runbook_core::directory::email_key(email).ok())
            .filter(|email| email.len() <= 254)
            .ok_or_else(|| usage("Kubernetes generation needs a valid --owner-email"))?;
        let domain = self.cluster_domain.as_deref().unwrap_or("cluster.local");
        if !dns_label(release)
            || release.len() > 53
            || !dns_label(namespace)
            || domain.len() > 253
            || !domain.split('.').all(dns_label)
        {
            return Err(usage(
                "give a valid Helm release name, Kubernetes namespace and cluster domain",
            ));
        }
        if out.symlink_metadata().is_ok() {
            return Err(fail(
                "The output directory already exists. Reuse the staged bundle or choose a new directory.",
            ));
        }
        let name = fullname(release);
        let service =
            |role: &str, port: u16| format!("http://{name}-{role}.{namespace}.svc.{domain}:{port}");
        let api = service("api", 8090);
        let kek = Zeroizing::new(enrollment::random().map_err(fail)?);
        let generated = enrollment::generate(
            &api,
            self.runner_version
                .as_deref()
                .unwrap_or(env!("CARGO_PKG_VERSION")),
            &compose_vault_public_key(&kek),
            &service("worker", 8094),
            &service("vault", 8091),
        )
        .map_err(fail)?;
        let plan = generated.plan.into_hashed().map_err(fail)?;
        let core_name = format!("{name}-keys");
        let plan_name = format!("{name}-enrollment");
        let kek_name = format!("{name}-vault-kek");
        let auth = enrollment::random().map_err(fail)?;
        let core = BTreeMap::from([
            (
                "RUNBOOK_AUTH_SECRET".to_string(),
                format!("{:x}", sha2::Sha256::digest(auth)).into_bytes(),
            ),
            (
                "RUNBOOK_WEBHOOK_SECRET_KEY".into(),
                STANDARD
                    .encode(enrollment::random().map_err(fail)?)
                    .into_bytes(),
            ),
        ]);
        let mut core = core;
        if self.uploads {
            core.insert(
                "RUNBOOK_UPLOAD_SIGNING_KEY".into(),
                STANDARD
                    .encode(enrollment::random().map_err(fail)?)
                    .into_bytes(),
            );
        }
        let encode = |value: &Value| {
            serde_json::to_vec_pretty(value)
                .map_err(|_| fail("Could not encode Kubernetes enrollment."))
        };
        let id: String = enrollment::random().map_err(fail)?[..8]
            .iter()
            .map(|b| format!("{b:02x}"))
            .collect();
        let kek_bytes = encode(&json!({
            "format": "runbook-runner-local-kek/1", "key_id": id,
            "bootstrap_identity": true, "current": 1, "keys": { "1": STANDARD.encode(*kek) },
        }))?;
        let plan_bytes = serde_json::to_vec_pretty(&plan)
            .map_err(|_| fail("Could not encode enrollment plan."))?;
        let mut process_names = BTreeMap::new();
        let mut secrets = BTreeMap::from([
            (core_name.clone(), core),
            (
                plan_name.clone(),
                BTreeMap::from([("enrollment.json".into(), plan_bytes.clone())]),
            ),
            (
                kek_name.clone(),
                BTreeMap::from([("kek.json".into(), kek_bytes)]),
            ),
        ]);
        for (role, mut process) in generated.roles {
            // Kubernetes supplies peer URLs separately in the Deployment.
            process.remove("VAULT_URL");
            let secret_name = format!("{name}-{role}-process");
            let bytes = serde_json::to_vec_pretty(&process)
                .map_err(|_| fail("Could not encode process credentials."))?;
            secrets.insert(
                secret_name.clone(),
                BTreeMap::from([("process.json".into(), bytes)]),
            );
            process_names.insert(role, secret_name);
        }
        let values = json!({
            "global": {"clusterDomain": domain},
            "core": {
                "keysSecret": core_name, "auth": {"cliLinks": true},
                "bootstrap": {"ownerEmail": email, "planSecret": {"name": plan_name, "key": "enrollment.json"}},
            },
            "runner": {
                "enabled": true, "processSecrets": process_names,
                "vault": {"kek": {"name": kek_name, "key": "kek.json"}},
                "enrollment": {
                    "installId": plan.install_id, "orgId": plan.org_id,
                    "native": {"groupId": plan.native.group_id, "runnerId": plan.native.runner_id},
                    "anthropic": {"groupId": plan.anthropic.group_id, "runnerId": plan.anthropic.runner_id, "capacity": 1},
                },
            },
        });
        let parent = out
            .parent()
            .filter(|p| !p.as_os_str().is_empty())
            .unwrap_or_else(|| Path::new("."));
        let result = (|| -> io::Result<()> {
            let mut builder = tempfile::Builder::new();
            builder.prefix(".runbook-enrollment-");
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                builder.permissions(fs::Permissions::from_mode(0o700));
            }
            let temp = builder.tempdir_in(parent)?;
            write_private(&temp.path().join("enrollment.json"), &plan_bytes)?;
            // JSON is a YAML subset accepted by Helm and kubectl.
            write_private(
                &temp.path().join("values.json"),
                &serde_json::to_vec_pretty(&values)?,
            )?;
            match self.secret_format.unwrap_or(SecretFormat::Manifests) {
                SecretFormat::Manifests => {
                    let items: Vec<_> = secrets.into_iter().map(|(name, keys)| {
                        let data: BTreeMap<_, _> = keys.into_iter().map(|(key, value)| (key, STANDARD.encode(value))).collect();
                        json!({"apiVersion":"v1", "kind":"Secret", "type":"Opaque", "metadata":{"name":name, "namespace":namespace}, "data":data})
                    }).collect();
                    write_private(
                        &temp.path().join("secrets.json"),
                        &serde_json::to_vec_pretty(
                            &json!({"apiVersion":"v1", "kind":"List", "items":items}),
                        )?,
                    )?;
                }
                SecretFormat::Files => {
                    let dir = temp.path().join("keys");
                    fs::create_dir(&dir)?;
                    for (name, keys) in secrets {
                        let secret = dir.join(name);
                        fs::create_dir(&secret)?;
                        for (key, value) in keys {
                            write_private(&secret.join(key), &value)?;
                        }
                    }
                }
            }
            fs::rename(temp.path(), out)
        })();
        result.map_err(|e| fail(format!("Could not stage Kubernetes enrollment: {e}")))?;
        Ok(json!({"directory": out, "privateRunnerUrl": api, "values": out.join("values.json")}))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use runbook_core::{
        enrollment::{EnrollmentPlan, HASHED_PLAN_VERSION},
        runners::{RunnerSecretKind, token_hash},
    };

    #[test]
    fn fullname_matches_helm_when_two_hyphens_land_at_the_cut() {
        assert_eq!(
            fullname("abcdefghijklmnopqrstuvwx--long-release"),
            "abcdefghijklmnopqrstuvwx--62615ccf"
        );
    }

    fn args(secret_format: SecretFormat) -> KubernetesArgs {
        KubernetesArgs {
            release: Some("pilot".into()),
            namespace: Some("runbook".into()),
            owner_email: Some("owner@example.test".into()),
            cluster_domain: None,
            runner_version: Some("0.3.1".into()),
            uploads: true,
            secret_format: Some(secret_format),
        }
    }

    #[test]
    fn plan_and_helm_values_exclude_runtime_tokens_and_reuse_the_service_names() {
        let parent = tempfile::tempdir().unwrap();
        let out = parent.path().join("secrets");
        let report = args(SecretFormat::Manifests).stage(&out).unwrap();
        let plan_json = fs::read_to_string(out.join("enrollment.json")).unwrap();
        let plan: EnrollmentPlan = serde_json::from_str(&plan_json).unwrap();
        let values = fs::read_to_string(out.join("values.json")).unwrap();
        let json: Value =
            serde_json::from_reader(fs::File::open(out.join("secrets.json")).unwrap()).unwrap();
        let process = |role| -> Value {
            let values: Value = serde_json::from_str(&values).unwrap();
            let name = &values["runner"]["processSecrets"][role];
            let key = json["items"]
                .as_array()
                .unwrap()
                .iter()
                .find(|item| item["metadata"]["name"] == *name)
                .unwrap()["data"]["process.json"]
                .as_str()
                .unwrap();
            serde_json::from_slice(&STANDARD.decode(key).unwrap()).unwrap()
        };
        assert_eq!(plan.version, HASHED_PLAN_VERSION);
        assert_eq!(
            report["privateRunnerUrl"],
            "http://pilot-runbook-api.runbook.svc.cluster.local:8090"
        );
        plan.validate(report["privateRunnerUrl"].as_str().unwrap())
            .unwrap();
        let api = process("api");
        let token = api["CORE_DIRECTORY_TOKEN"].as_str().unwrap();
        assert!(!plan_json.contains(token));
        assert!(!values.contains(token));
        assert_eq!(
            plan.credential_hash(&plan.directory_token, RunnerSecretKind::Directory)
                .unwrap(),
            token_hash(token)
        );
        assert_eq!(
            process("gateway")["RUNNER_TOKEN_GATEWAY_VAULT"],
            process("vault")["RUNNER_TOKEN_GATEWAY_VAULT"]
        );
        assert!(process("gateway").get("VAULT_URL").is_none());
        assert!(args(SecretFormat::Manifests).stage(&out).is_err());
        assert_eq!(
            fs::read_to_string(out.join("enrollment.json")).unwrap(),
            plan_json
        );
    }

    #[test]
    fn raw_keys_are_staged_for_external_secret_stores() {
        let parent = tempfile::tempdir().unwrap();
        let out = parent.path().join("secrets");
        args(SecretFormat::Files).stage(&out).unwrap();
        let file = out.join("keys/pilot-runbook-vault-kek/kek.json");
        let kek: Value = serde_json::from_reader(fs::File::open(&file).unwrap()).unwrap();
        let key: [u8; 32] = STANDARD
            .decode(kek["keys"]["1"].as_str().unwrap())
            .unwrap()
            .try_into()
            .unwrap();
        let plan: EnrollmentPlan =
            serde_json::from_reader(fs::File::open(out.join("enrollment.json")).unwrap()).unwrap();
        assert_eq!(plan.vault_public_key, compose_vault_public_key(&key));
        assert!(
            out.join("keys/pilot-runbook-keys/RUNBOOK_UPLOAD_SIGNING_KEY")
                .exists()
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(
                fs::metadata(file).unwrap().permissions().mode() & 0o777,
                0o600
            );
            assert_eq!(
                fs::metadata(out).unwrap().permissions().mode() & 0o777,
                0o700
            );
        }
    }
}
