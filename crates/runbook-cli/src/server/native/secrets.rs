use super::{Images, Install, fs, no_symlinks, private_dir, private_write};
use crate::enrollment::{generate, random};
use base64::{Engine, engine::general_purpose::STANDARD};
use runbook_core::enrollment::compose_vault_public_key;
use serde_json::json;
use std::{collections::BTreeMap, os::unix::fs::MetadataExt, path::Path};

type Env = BTreeMap<String, String>;
const RUNNER: &str = "http://runner-api:8090";
const API: &str = "http://runner-api:8094";
const VAULT: &str = "http://runner-vault:8091";
const WORKER: &str = "http://runner-worker:8094";
const GATEWAY: &str = "http://runner-gateway-control:8092";
const CONTROLLER: &str = "http://runner-sandbox-ctl:8093";
const PROCESSES: &[&str] = &[
    "api",
    "worker",
    "sandbox-ctl",
    "vault",
    "gateway",
    "anthropic",
    "migrate",
];
const DATABASES: &[&str] = &["postgres", "runner-postgres"];

fn hex_random() -> Result<String, String> {
    Ok(random()?.map(|byte| format!("{byte:02x}")).concat())
}

fn env(values: &[(&str, &str)]) -> Env {
    values
        .iter()
        .map(|(key, value)| ((*key).into(), (*value).into()))
        .collect()
}

fn generate_files(images: &Images, install: &Install) -> Result<BTreeMap<String, Vec<u8>>, String> {
    let kek = random()?;
    let vault_key = compose_vault_public_key(&kek);
    let bundle = generate(RUNNER, &images.version, &vault_key, WORKER, VAULT)?;
    let plan = bundle.plan;
    let mut roles = bundle.roles;
    // The coordinator runs Claude API's managed sandbox. There is no local
    // Managed Agents tool worker in the initial installation.
    roles.remove("anthropic-sandbox");
    let app_password = hex_random()?;
    let admin_password = hex_random()?;
    let webhook = STANDARD.encode(random()?);
    let postgres = env(&[
        ("POSTGRES_USER", "runbook"),
        ("POSTGRES_DB", "runbook"),
        ("POSTGRES_PASSWORD", &admin_password),
        ("RUNBOOK_DB_USER", "runbook_app"),
        ("RUNBOOK_DB_PASSWORD", &app_password),
    ]);
    let server = env(&[
        (
            "DATABASE_URL",
            &format!("postgres://runbook_app:{app_password}@postgres:5432/runbook"),
        ),
        ("RUNBOOK_AUTH_SECRET", &hex_random()?),
        ("RUNBOOK_WEBHOOK_SECRET_KEY", &webhook),
    ]);
    let database_passwords: BTreeMap<_, _> = ["owner", "api", "scheduler", "worker", "vault"]
        .into_iter()
        .map(|role| hex_random().map(|password| (role, password)))
        .collect::<Result<_, _>>()?;
    let database_url = |role: &str| {
        format!(
            "postgres://runner_{role}:{}@runner-postgres:5432/runner",
            database_passwords[role]
        )
    };
    let runner_postgres = env(&[
        ("POSTGRES_USER", "runner_owner"),
        ("POSTGRES_DB", "runner"),
        ("POSTGRES_PASSWORD", &database_passwords["owner"]),
    ]);
    let mut migrate = env(&[
        ("RUNNER_MIGRATE_DATABASE_URL", &database_url("owner")),
        ("RUNNER_GROUP_ID", plan.native.group_id.as_str()),
        ("RUNNER_ID", plan.native.runner_id.as_str()),
        ("RUNNER_VERSION", &images.version),
        ("RUNNER_CAPACITY", "1"),
    ]);
    for role in ["api", "scheduler", "worker", "vault"] {
        migrate.insert(
            format!("RUNNER_DB_{}_PASSWORD", role.to_ascii_uppercase()),
            database_passwords[role].clone(),
        );
    }
    let runners = json!([
        {"id": plan.native.runner_id, "group_id": plan.native.group_id, "kind": "native", "worker_url": WORKER, "capacity": 1},
        {"id": plan.anthropic.runner_id, "group_id": plan.anthropic.group_id, "kind": "anthropic", "capacity": 20}
    ]).to_string();
    for (name, values) in &mut roles {
        values.extend(env(&[
            ("RUNNER_ROLE", name),
            ("RUNNER_INSTALL_ID", plan.install_id.as_str()),
            ("CORE_URL", "http://server:8080"),
            ("RUNNER_CORE_PUBLIC_URL", &install.origin),
            ("RUNNER_INSECURE_CORE_HTTP", "true"),
            ("RUNNER_INSECURE_INTERNAL_HTTP", "true"),
        ]));
        if matches!(name.as_str(), "api" | "gateway" | "sandbox-ctl" | "vault") {
            values.insert("RUNNER_RUNNERS".into(), runners.clone());
        }
        if matches!(name.as_str(), "api" | "vault" | "anthropic") {
            values.insert("RUNNER_ORG_ID".into(), plan.org_id.to_string());
        }
        if matches!(name.as_str(), "api" | "worker" | "vault") {
            values.insert("RUNNER_DATABASE_URL".into(), database_url(name));
        }
    }
    let role_settings: [(&str, &[(&str, &str)]); 6] = [
        (
            "api",
            &[
                ("RUNNER_SCHEDULER_DATABASE_URL", &database_url("scheduler")),
                ("VAULT_URL", VAULT),
                ("RUNNER_DECISION_GATEWAY_URL", GATEWAY),
                (
                    "RUNNER_FUNCTION_IMAGES",
                    &json!(images.functions).to_string(),
                ),
                ("RUNNER_SANDBOX_IMAGE", &images.sandbox),
            ],
        ),
        (
            "worker",
            &[
                ("RUNNER_ID", plan.native.runner_id.as_str()),
                ("RUNNER_GROUP_ID", plan.native.group_id.as_str()),
                ("RUNNER_CAPACITY", "1"),
                ("RUNNER_SANDBOX_IMAGE", &images.sandbox),
                ("API_URL", API),
                ("VAULT_URL", VAULT),
                ("GATEWAY_URL", GATEWAY),
                ("SANDBOX_CTL_URL", CONTROLLER),
            ],
        ),
        (
            "sandbox-ctl",
            &[
                ("RUNNER_SANDBOX_IMAGE", &images.sandbox),
                (
                    "RUNNER_GATEWAY_CONTAINER",
                    &format!("{}-runner-gateway", install.project),
                ),
                (
                    "RUNNER_SANDBOX_LABELS",
                    &json!({"runbook.install": install.id}).to_string(),
                ),
                ("VAULT_URL", VAULT),
                ("API_URL", API),
                ("GATEWAY_URL", GATEWAY),
            ],
        ),
        (
            "vault",
            &[
                ("RUNNER_KEK_PROVIDER", "local"),
                ("RUNNER_KEK_LOCAL_FILE", "/run/runner-kek.json"),
                ("GATEWAY_URL", GATEWAY),
            ],
        ),
        ("gateway", &[("API_URL", API)]),
        (
            "anthropic",
            &[
                ("RUNNER_ID", plan.anthropic.runner_id.as_str()),
                ("RUNNER_GROUP_ID", plan.anthropic.group_id.as_str()),
                ("RUNNER_ANTHROPIC_PLATFORM", "claude-api"),
                ("RUNNER_ANTHROPIC_OWNER", "runner-anthropic:8095"),
                ("RUNNER_LISTEN", "0.0.0.0:8095"),
                ("RUNNER_SANDBOX_IMAGE", &images.sandbox),
                ("API_URL", API),
                ("VAULT_URL", VAULT),
                ("GATEWAY_URL", GATEWAY),
                ("SANDBOX_CTL_URL", CONTROLLER),
            ],
        ),
    ];
    for (role, settings) in role_settings {
        roles
            .get_mut(role)
            .expect("known runner role")
            .extend(env(settings));
    }
    roles.extend([
        ("postgres".into(), postgres),
        ("server".into(), server),
        ("runner-postgres".into(), runner_postgres),
        ("migrate".into(), migrate),
    ]);
    let mut files: BTreeMap<_, _> = roles
        .into_iter()
        .map(|(role, env)| {
            let mut contents = String::new();
            for (key, value) in env {
                contents.push_str(&format!("{key}={value}\n"));
            }
            (format!("{role}.env"), contents.into_bytes())
        })
        .collect();
    let local_kek = json!({
        "format": "runbook-runner-local-kek/1",
        "key_id": &hex_random()?[..16],
        "bootstrap_identity": true,
        "current": 1,
        "keys": {"1": STANDARD.encode(kek)},
    });
    files.insert("kek.json".into(), local_kek.to_string().into_bytes());
    files.insert(
        "enrollment.json".into(),
        serde_json::to_vec(&plan).map_err(|_| "Could not encode enrollment.")?,
    );
    Ok(files)
}

pub(super) fn stage(
    root: &Path,
    images: &Images,
    install: &Install,
    uid: u32,
) -> Result<(), String> {
    let secrets = root.join("secrets");
    no_symlinks(&secrets)?;
    if !secrets.exists() {
        if install.secrets_staged {
            return Err("Installation secrets are missing. Restore them from a backup.".into());
        }
        let staged = tempfile::Builder::new()
            .prefix(".stage-")
            .tempdir_in(root)
            .map_err(|_| "Could not create a private secret staging directory.")?;
        for (name, body) in generate_files(images, install)? {
            private_write(&staged.path().join(name), &body)?;
        }
        fs::rename(staged.path(), &secrets).map_err(|_| "Could not publish the staged secrets.")?;
        fs::File::open(root)
            .and_then(|file| file.sync_all())
            .map_err(|_| "Could not sync the staged secrets.")?;
    }
    private_dir(&secrets, uid)?;
    for name in PROCESSES
        .iter()
        .chain(DATABASES)
        .chain(&["server"])
        .map(|name| format!("{name}.env"))
        .chain(["enrollment.json".into(), "kek.json".into()])
    {
        let path = secrets.join(name);
        no_symlinks(&path)?;
        if !path
            .metadata()
            .is_ok_and(|m| m.is_file() && m.uid() == uid && m.mode() & 0o777 == 0o600)
        {
            return Err("Installation secrets are missing or have incorrect permissions. Recover the private files from backup.".into());
        }
    }
    Ok(())
}

pub(super) fn validate_roles(install: &Install, release: &Path) -> Result<(), String> {
    for role in PROCESSES {
        let service = format!("runner-{role}");
        let mut command = super::compose(install, release);
        command.args([
            "run",
            "--rm",
            "-T",
            "--no-deps",
            "--entrypoint",
            "node",
            &service,
            "/runner-install/validate.mjs",
            role,
        ]);
        super::output(
            &mut command,
            &format!("Could not validate the {role} runner configuration."),
        )?;
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generated_role_envs_match_the_runner_parsers() {
        if std::env::var_os("RUNBOOK_TEST_RUNNER_CONFIG").is_none() {
            return;
        }
        let (images, install, _) = super::super::tests::fixture();
        let files = generate_files(&images, &install).unwrap();
        let runner = Path::new(env!("CARGO_MANIFEST_DIR")).join("../../runner");
        for role in PROCESSES {
            let raw = std::str::from_utf8(&files[&format!("{role}.env")]).unwrap();
            let result = std::process::Command::new("node")
                .args(["--conditions=development", "--input-type=module", "--eval"])
                .arg(if *role == "migrate" {
                    "import {loadMigrationConfig} from '../deploy/runner-install/migration-config.mjs'; loadMigrationConfig()"
                } else {
                    "import {loadConfig} from '@runbook/runner-shared/config'; loadConfig(process.env.RUNNER_ROLE)"
                })
                .current_dir(&runner)
                .env_clear()
                .envs(std::env::var_os("PATH").map(|path| ("PATH", path)))
                .envs(raw.lines().filter_map(|line| line.split_once('=')))
                .output().unwrap();
            assert!(result.status.success(), "runner parser rejected {role}");
        }
    }
}
