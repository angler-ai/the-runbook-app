//! Process secret keys. Keep the links in sync with shared/src/config.ts.
use super::kubernetes::KubernetesArgs;
use crate::cliutil::{Exit, OK, fail, print_json, usage};
use base64::{Engine, engine::general_purpose::URL_SAFE_NO_PAD};
use clap::Subcommand;
use serde::Serialize;
use serde_json::{Value, json};
use std::collections::{BTreeMap, BTreeSet};
use std::fs::{self, File};
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use zeroize::Zeroizing;

const PROCESSES: [&str; 7] = [
    "api",
    "worker",
    "sandbox-ctl",
    "vault",
    "gateway",
    "anthropic",
    "anthropic-sandbox",
];

/// Caller to callee, including the wake link and the reserved coordinator token.
const LINKS: &[(&str, &str)] = &[
    ("api", "vault"),
    ("api", "worker"),
    ("api", "anthropic"),
    ("worker", "vault"),
    ("worker", "api"),
    ("worker", "gateway"),
    ("worker", "sandbox-ctl"),
    ("sandbox-ctl", "gateway"),
    ("sandbox-ctl", "api"),
    ("sandbox-ctl", "vault"),
    ("vault", "gateway"),
    ("gateway", "api"),
    ("gateway", "vault"),
    ("anthropic", "api"),
    ("anthropic", "vault"),
    ("anthropic", "gateway"),
    ("anthropic", "sandbox-ctl"),
    ("anthropic-sandbox", "api"),
    ("anthropic-sandbox", "anthropic"),
    ("anthropic-sandbox", "vault"),
];

const CORE_TOKENS: &[(&str, &str)] = &[
    ("api", "CORE_DIRECTORY_TOKEN"),
    ("worker", "CORE_CLAIM_TOKEN"),
    ("vault", "CORE_RELEASE_TOKEN"),
    ("anthropic", "CORE_CLAIM_TOKEN"),
];

#[derive(Subcommand, Debug)]
pub(super) enum SecretsCommand {
    /// List process secret key names and matching peers, without values.
    Plan {
        /// Include the Anthropic coordinator and sandbox worker keys.
        #[arg(long)]
        anthropic: bool,
        /// Show the Anthropic sandbox as deployed. Cloud-only installs still need its token pairs.
        #[arg(long, requires = "anthropic")]
        self_hosted: bool,
    },
    #[command(
        about = "Generate process secret JSON files for a new installation",
        long_about = "Generate process secret JSON files for a new installation. Files are created with mode 0600 on Unix. Replace marked placeholders before deployment. To add Anthropic to an existing installation, merge the new keys by hand or with your secret manager. Use --target kubernetes to stage a local enrollment plan, Secret inputs and Helm values instead of the process-file placeholders."
    )]
    Generate {
        #[arg(long)]
        out_dir: PathBuf,
        /// Generate a local enrollment bundle for Kubernetes.
        #[arg(long, value_enum)]
        target: Option<DeploymentTarget>,
        #[command(flatten)]
        kubernetes: KubernetesArgs,
        /// Include Anthropic process secrets.
        #[arg(long)]
        anthropic: bool,
        /// Native runner ID. Repeat for multiple workers (one worker file per ID).
        #[arg(long)]
        runner_id: Vec<String>,
        /// Private native worker wake URL as ID=URL. Repeat for multiple workers.
        #[arg(long, requires = "runner_id", value_name = "ID=URL")]
        worker_url: Vec<String>,
    },
}

#[derive(Clone, Copy, Debug, clap::ValueEnum)]
pub(super) enum DeploymentTarget {
    Kubernetes,
}

#[derive(Serialize)]
struct Key {
    name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    peer_key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    source: Option<&'static str>,
}

#[derive(Serialize)]
struct ProcessPlan {
    process: &'static str,
    #[serde(skip_serializing_if = "Option::is_none")]
    deployment: Option<&'static str>,
    keys: Vec<Key>,
}

fn processes(anthropic: bool) -> &'static [&'static str] {
    if anthropic {
        &PROCESSES
    } else {
        &PROCESSES[..5]
    }
}

fn links(anthropic: bool) -> impl Iterator<Item = (&'static str, &'static str)> {
    LINKS.iter().copied().filter(move |(caller, callee)| {
        processes(anthropic).contains(caller) && processes(anthropic).contains(callee)
    })
}

// Config requires this inbound token on the coordinator. Runner API does
// not call the coordinator and does not read this token.
const COORDINATOR_ONLY: (&str, &str) = ("api", "anthropic");

fn token_name(process: &str) -> String {
    if process == "sandbox-ctl" {
        "SANDBOXCTL".to_owned()
    } else {
        process.replace('-', "_").to_ascii_uppercase()
    }
}

fn token_key(caller: &str, callee: &str) -> String {
    format!("RUNNER_TOKEN_{}_{}", token_name(caller), token_name(callee))
}

fn endpoint_key(process: &str, caller: &str, callee: &str, worker_maps: bool) -> String {
    match (process, caller, callee) {
        ("api", "api", "worker") => "RUNNER_WORKER_NOTIFIERS".into(),
        ("api", "worker", "api") => "RUNNER_WORKER_API_TOKENS".into(),
        ("vault" | "gateway", "worker", _) if process == callee && worker_maps => {
            format!("RUNNER_WORKER_{}_TOKENS", token_name(process))
        }
        _ => token_key(caller, callee),
    }
}

fn plan(anthropic: bool, self_hosted: bool) -> Vec<ProcessPlan> {
    processes(anthropic)
        .iter()
        .map(|&process| {
            let mut keys = Vec::new();
            for &(owner, name) in CORE_TOKENS {
                if process == owner {
                    keys.push(Key {
                        name: name.into(),
                        peer: None,
                        peer_key: None,
                        source: Some("issued by the Runbook core"),
                    });
                }
            }
            if process == "api" {
                keys.push(Key {
                    name: "RUNNER_METRICS_TOKEN".into(),
                    peer: None,
                    peer_key: None,
                    source: Some("shared with the metrics scraper"),
                });
                keys.push(Key {
                    name: "RUNNER_CORE_WEBHOOK_SECRET".into(),
                    peer: None,
                    peer_key: None,
                    source: Some("optional; copy from the core webhook subscription"),
                });
            }
            for (caller, callee) in links(anthropic) {
                if (caller, callee) == COORDINATOR_ONLY {
                    if process == callee {
                        keys.push(Key {
                            name: token_key(caller, callee),
                            peer: None,
                            peer_key: None,
                            source: Some("required by coordinator config only"),
                        });
                    }
                    continue;
                }
                let peer = if process == caller {
                    callee
                } else if process == callee {
                    caller
                } else {
                    continue;
                };
                keys.push(Key {
                    name: endpoint_key(process, caller, callee, false),
                    peer: Some(peer.into()),
                    peer_key: Some(endpoint_key(peer, caller, callee, false)),
                    source: None,
                });
                if caller == "worker" && matches!(callee, "vault" | "gateway") && process == callee
                {
                    keys.push(Key {
                        name: endpoint_key(process, caller, callee, true),
                        peer: Some(peer.into()),
                        peer_key: Some(token_key(caller, callee)),
                        source: Some("use instead of the single token for multiple native workers"),
                    });
                }
            }
            keys.sort_by(|a, b| a.name.cmp(&b.name));
            ProcessPlan {
            process,
            deployment: (process == "anthropic-sandbox").then_some(if self_hosted {
                "Deploy for self-hosted Anthropic sandboxes."
            } else {
                "Cloud-only Anthropic installs need matching tokens even with this process stopped."
            }),
            keys,
        }
        })
        .collect()
}

/// One independent, 256-bit token per authenticated link.
fn fresh_token() -> Exit<String> {
    let mut bytes = Zeroizing::new([0; 32]);
    getrandom::fill(bytes.as_mut()).map_err(|_| fail("could not generate secure random tokens"))?;
    Ok(URL_SAFE_NO_PAD.encode(bytes.as_ref()))
}

type Secret = BTreeMap<String, String>;
pub(crate) type Secrets = BTreeMap<String, Secret>;

pub(crate) fn assemble(
    anthropic: bool,
    ids: &[String],
    urls: &BTreeMap<&str, &str>,
) -> Exit<Secrets> {
    let multiple = ids.len() > 1;
    let workers: Vec<_> = if multiple {
        ids.iter()
            .map(|id| (id.as_str(), format!("worker.{id}")))
            .collect()
    } else {
        vec![(
            ids.first().map_or("<RUNNER_ID>", String::as_str),
            "worker".to_owned(),
        )]
    };
    let mut files: Secrets = processes(anthropic)
        .iter()
        .filter(|&&p| p != "worker")
        .map(|&p| (p.into(), Secret::new()))
        .chain(
            workers
                .iter()
                .map(|(_, file)| (file.clone(), Secret::new())),
        )
        .collect();

    for &(process, key) in CORE_TOKENS {
        let placeholder = format!("<REPLACE: {key} issued by the Runbook core>");
        if process == "worker" {
            for (_, file) in &workers {
                files
                    .get_mut(file)
                    .unwrap()
                    .insert(key.into(), placeholder.clone());
            }
        } else if let Some(secret) = files.get_mut(process) {
            secret.insert(key.into(), placeholder);
        }
    }
    files.get_mut("api").unwrap().extend([
        ("RUNNER_METRICS_TOKEN".into(), fresh_token()?),
        (
            "RUNNER_CORE_WEBHOOK_SECRET".into(),
            "<REPLACE: copy core webhook secret or remove this optional key>".into(),
        ),
    ]);

    for (caller, callee) in links(anthropic) {
        let key = token_key(caller, callee);
        if (caller, callee) == COORDINATOR_ONLY {
            files.get_mut(callee).unwrap().insert(key, fresh_token()?);
            continue;
        }
        if caller != "worker" && callee != "worker" {
            let token = fresh_token()?;
            files
                .get_mut(caller)
                .unwrap()
                .insert(key.clone(), token.clone());
            files.get_mut(callee).unwrap().insert(key, token);
            continue;
        }

        let peer = if caller == "worker" { callee } else { caller };
        let peer_key = endpoint_key(peer, caller, callee, multiple);
        if peer_key == key {
            // The sandbox controller accepts a single worker token.
            let token = fresh_token()?;
            files
                .get_mut(peer)
                .unwrap()
                .insert(key.clone(), token.clone());
            for (_, file) in &workers {
                files
                    .get_mut(file)
                    .unwrap()
                    .insert(key.clone(), token.clone());
            }
        } else {
            let mut map = BTreeMap::new();
            for (id, file) in &workers {
                let token = fresh_token()?;
                let value = if callee == "worker" {
                    let url = urls
                        .get(id)
                        .copied()
                        .unwrap_or("<REPLACE: private worker wake URL>");
                    json!({"url": url, "token": token})
                } else {
                    json!(token)
                };
                files.get_mut(file).unwrap().insert(key.clone(), token);
                map.insert(id, value);
            }
            // Environment values, including maps, are strings.
            files
                .get_mut(peer)
                .unwrap()
                .insert(peer_key, serde_json::to_string(&map).unwrap());
        }
    }
    Ok(files)
}

fn worker_urls<'a>(ids: &[String], raw: &'a [String]) -> Exit<BTreeMap<&'a str, &'a str>> {
    let mut seen = BTreeSet::new();
    for id in ids {
        if id.is_empty()
            || id.len() > 128
            || !id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'-' | b'_'))
            || !seen.insert(id)
        {
            return Err(usage(
                "use unique --runner-id values of 1–128 letters, digits, hyphens or underscores",
            ));
        }
    }

    let mut urls = BTreeMap::new();
    for entry in raw {
        let Some((id, value)) = entry.split_once('=') else {
            return Err(usage("--worker-url must be ID=URL"));
        };
        let valid = url::Url::parse(value).is_ok_and(|url| {
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none()
                && url.query().is_none()
                && url.fragment().is_none()
        });
        if !ids.iter().any(|candidate| candidate == id)
            || !valid
            || urls.insert(id, value).is_some()
        {
            return Err(usage(
                "give one HTTP(S) --worker-url without credentials, query or fragment per matching --runner-id",
            ));
        }
    }
    Ok(urls)
}

fn write_files(dir: &Path, secrets: &Secrets) -> Exit<Vec<Value>> {
    fs::create_dir_all(dir).map_err(|e| fail(format!("{}: {e}", dir.display())))?;
    let mut created = Vec::new();
    let mut report = Vec::new();
    for (process, secret) in secrets {
        let path = dir.join(format!("{process}.json"));
        let write = || -> io::Result<File> {
            let mut options = File::options();
            options.write(true).create_new(true);
            #[cfg(unix)]
            {
                use std::os::unix::fs::OpenOptionsExt;
                options.mode(0o600);
            }
            options.open(&path)
        };
        let result = write().and_then(|mut file| {
            created.push(path.clone());
            #[cfg(unix)]
            {
                use std::os::unix::fs::PermissionsExt;
                file.set_permissions(fs::Permissions::from_mode(0o600))?;
            }
            serde_json::to_writer_pretty(&mut file, secret)?;
            file.write_all(b"\n")
        });
        if let Err(e) = result {
            for path in created {
                if let Err(cleanup) = fs::remove_file(&path) {
                    eprintln!("error: could not remove {}: {cleanup}", path.display());
                }
            }
            return Err(fail(format!("{}: {e}", path.display())));
        }
        report.push(
            json!({"path": path.display().to_string(), "keys": secret.keys().collect::<Vec<_>>() }),
        );
    }
    Ok(report)
}

impl SecretsCommand {
    pub(super) fn run(self, as_json: bool) -> Exit<i32> {
        match self {
            Self::Plan {
                anthropic,
                self_hosted,
            } => {
                let plan = plan(anthropic, self_hosted);
                if as_json {
                    print_json(&json!({"processes": plan}));
                } else {
                    for process in plan {
                        println!("{}", process.process);
                        if let Some(note) = process.deployment {
                            println!("  {note}");
                        }
                        for key in process.keys {
                            print!("  {}", key.name);
                            if let (Some(peer), Some(peer_key)) = (key.peer, key.peer_key) {
                                print!(" — matches {peer}/{peer_key}");
                            }
                            if let Some(source) = key.source {
                                print!(" ({source})");
                            }
                            println!();
                        }
                    }
                }
            }
            Self::Generate {
                out_dir,
                target,
                kubernetes,
                anthropic,
                runner_id,
                worker_url,
            } => {
                if target.is_some() {
                    if anthropic || !runner_id.is_empty() || !worker_url.is_empty() {
                        return Err(usage(
                            "Kubernetes enrollment generates its own IDs and peer URLs",
                        ));
                    }
                    kubernetes.run(&out_dir, as_json)?;
                    return Ok(OK);
                }
                if kubernetes.supplied() {
                    return Err(usage("Kubernetes options require --target kubernetes"));
                }
                let urls = worker_urls(&runner_id, &worker_url)?;
                let files = write_files(&out_dir, &assemble(anthropic, &runner_id, &urls)?)?;
                if as_json {
                    print_json(&json!({"files": files}));
                } else {
                    for file in files {
                        println!("{}", file["path"].as_str().unwrap_or_default());
                        for key in file["keys"].as_array().into_iter().flatten() {
                            println!("  {}", key.as_str().unwrap_or_default());
                        }
                    }
                }
            }
        }
        Ok(OK)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use regex::Regex;

    #[test]
    fn process_links_and_core_keys_match_runner_config() {
        let root = Path::new(env!("CARGO_MANIFEST_DIR")).join("../..");
        let config = fs::read_to_string(root.join("runner/packages/shared/src/config.ts")).unwrap();
        let block = |name: &str| {
            config
                .split_once(name)
                .unwrap()
                .1
                .split_once("\n};")
                .unwrap()
                .0
        };
        let role = Regex::new(r"(?m)^  '?([a-z-]+)'?: \{\n([\s\S]*?)^  \},").unwrap();
        let peers = Regex::new(r"callers: \[(.*?)\],\s*callees: \[(.*?)\]").unwrap();
        let quoted = Regex::new(r"'([a-z-]+)'").unwrap();
        let core = Regex::new(r"core: \{ token: '([A-Z_]+)'").unwrap();
        let mut inbound = BTreeSet::new();
        let mut outbound = BTreeSet::new();
        let mut core_tokens = BTreeSet::new();
        let mut processes = BTreeSet::new();
        for matched in role.captures_iter(block("const ROLES:")) {
            let [process, spec] = matched.extract().1;
            processes.insert(process);
            let [callers, callees] = peers.captures(spec).unwrap().extract().1;
            inbound.extend(
                quoted
                    .captures_iter(callers)
                    .map(|m| (m.extract::<1>().1[0], process)),
            );
            outbound.extend(
                quoted
                    .captures_iter(callees)
                    .map(|m| (process, m.extract::<1>().1[0])),
            );
            if let Some(token) = core.captures(spec) {
                core_tokens.insert((process, token.extract::<1>().1[0]));
            }
        }
        let expected: BTreeSet<_> = LINKS.iter().copied().collect();
        assert_eq!(expected.len(), LINKS.len(), "duplicate link");
        // API authenticates workers with a per-runner map, outside callers.
        for (process, key) in [
            ("api", "RUNNER_WORKER_API_TOKENS"),
            ("vault", "RUNNER_WORKER_VAULT_TOKENS"),
            ("gateway", "RUNNER_WORKER_GATEWAY_TOKENS"),
        ] {
            assert!(config.contains(&format!("'{key}'")));
            assert_eq!(endpoint_key(process, "worker", process, true), key);
        }
        assert!(inbound.insert(("worker", "api")));
        assert!(config.contains("RUNNER_TOKEN_GATEWAY_VAULT"));
        assert!(inbound.insert(("gateway", "vault")));
        assert_eq!(inbound, expected);
        // Native wake links are defined by the scheduler's separate notifier config.
        let notifier =
            fs::read_to_string(root.join("runner/packages/api/src/scheduler/notify.ts")).unwrap();
        assert!(notifier.contains("env.RUNNER_WORKER_NOTIFIERS"));
        assert!(outbound.insert(("api", "worker")));
        assert!(outbound.insert(("gateway", "vault")));
        assert_eq!(
            endpoint_key("api", "api", "worker", false),
            "RUNNER_WORKER_NOTIFIERS"
        );
        assert_eq!(
            outbound,
            expected
                .into_iter()
                .filter(|link| *link != COORDINATOR_ONLY)
                .collect()
        );
        assert_eq!(processes, PROCESSES.into_iter().collect());
        assert_eq!(core_tokens, CORE_TOKENS.iter().copied().collect());
        assert!(
            config.contains("return `RUNNER_TOKEN_${TOKEN_NAME[caller]}_${TOKEN_NAME[callee]}`;")
        );
        let names = Regex::new(r"(?m)^  '?([a-z-]+)'?: '([A-Z_]+)',").unwrap();
        let names: BTreeMap<_, _> = names
            .captures_iter(block("const TOKEN_NAME:"))
            .map(|m| {
                let [role, token] = m.extract().1;
                (role, token)
            })
            .collect();
        assert_eq!(names.len(), PROCESSES.len());
        for process in PROCESSES {
            assert_eq!(names[process], token_name(process));
        }
        for process in plan(true, true)
            .into_iter()
            .filter(|p| p.process.starts_with("anthropic"))
        {
            let example = fs::read_to_string(root.join(format!(
                "deploy/runner-config/{}.env.example",
                process.process
            )))
            .unwrap();
            let example_keys: BTreeSet<_> = example
                .lines()
                .filter_map(|line| line.split_once('='))
                .map(|(key, _)| key)
                .filter(|key| key.starts_with("RUNNER_TOKEN_") || *key == "CORE_CLAIM_TOKEN")
                .collect();
            assert_eq!(
                example_keys,
                process.keys.iter().map(|key| key.name.as_str()).collect()
            );
        }
    }

    #[test]
    fn generation_pairs_tokens_and_refuses_overwrite() {
        let dir = tempfile::tempdir().unwrap();
        let ids = ["first".to_owned(), "second".to_owned()];
        let urls = BTreeMap::from([("first", "https://first.internal")]);
        let secrets = assemble(true, &ids, &urls).unwrap();
        let files = write_files(dir.path(), &secrets).unwrap();
        assert_eq!(files.len(), 8);
        let mut tokens = BTreeSet::new();
        for (caller, callee) in links(true) {
            let key = token_key(caller, callee);
            let mut unique = BTreeSet::new();
            if (caller, callee) == COORDINATOR_ONLY {
                assert!(!secrets[caller].contains_key(&key));
                unique.insert(&secrets[callee][&key]);
            } else if [caller, callee].contains(&"worker") {
                let peer = if caller == "worker" { callee } else { caller };
                let peer_key = endpoint_key(peer, caller, callee, true);
                for id in &ids {
                    let token = &secrets[&format!("worker.{id}")][&key];
                    let matching = &secrets[peer][&peer_key];
                    if peer_key != key {
                        let map: Value = serde_json::from_str(matching).unwrap();
                        if callee == "worker" {
                            assert_eq!(map[id]["token"], *token);
                            assert_eq!(
                                map[id]["url"],
                                urls.get(id.as_str())
                                    .copied()
                                    .unwrap_or("<REPLACE: private worker wake URL>")
                            );
                        } else {
                            assert_eq!(map[id], *token);
                        }
                    } else {
                        assert_eq!(matching, token);
                    }
                    unique.insert(token);
                }
                assert_eq!(unique.len(), if peer_key == key { 1 } else { ids.len() });
            } else {
                assert_eq!(secrets[caller][&key], secrets[callee][&key]);
                unique.insert(&secrets[caller][&key]);
            }
            for token in unique {
                assert_eq!(URL_SAFE_NO_PAD.decode(token).unwrap().len(), 32);
                assert!(tokens.insert(token));
            }
        }

        let api = dir.path().join("api.json");
        let before = fs::read(&api).unwrap();
        assert!(write_files(dir.path(), &assemble(false, &[], &BTreeMap::new()).unwrap()).is_err());
        assert!(before == fs::read(&api).unwrap());
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for file in fs::read_dir(dir.path()).unwrap() {
                assert_eq!(
                    file.unwrap().metadata().unwrap().permissions().mode() & 0o777,
                    0o600
                );
            }
        }

        let conflict = tempfile::tempdir().unwrap();
        fs::write(conflict.path().join("vault.json"), "existing").unwrap();
        assert!(write_files(conflict.path(), &secrets).is_err());
        assert_eq!(fs::read_dir(conflict.path()).unwrap().count(), 1);
        assert_eq!(
            fs::read_to_string(conflict.path().join("vault.json")).unwrap(),
            "existing"
        );
    }
}
