//! Lifecycle commands for a native Docker installation.
use clap::{Args, Subcommand};
use serde::Deserialize;
use serde_json::json;
use std::{env, path::PathBuf};

#[cfg(unix)]
mod native;

#[derive(Subcommand, Debug)]
pub enum ServerCommand {
    /// Install the app and both runners on a single Linux Docker host.
    Up(UpArgs),
    /// Check whether the host can run a single-server installation.
    Doctor(DoctorArgs),
    /// Inspect the recorded release and service health.
    Status(StatusArgs),
    /// Back up both databases and install a newer release.
    Update {
        #[arg(long)]
        to: String,
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
    /// Restore the databases, credentials and release from a verified local backup.
    Restore {
        #[arg(long)]
        backup: String,
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// Supply the installation ID when restoring without a pending recovery.
        #[arg(long)]
        confirm_install: Option<String>,
    },
    /// Remove containers and networks while keeping data by default.
    Uninstall {
        #[arg(long)]
        data_dir: Option<PathBuf>,
        /// Also remove installation volumes and local credentials.
        #[arg(long, requires = "confirm_install")]
        purge: bool,
        /// Supply the installation ID to confirm removal of data.
        #[arg(long, requires = "purge")]
        confirm_install: Option<String>,
    },
    #[command(name = "__interfaces", hide = true)]
    Interfaces {
        #[arg(long, required = true)]
        json: bool,
    },
    #[command(name = "__bundle", hide = true)]
    Bundle,
    #[command(name = "__update-v1", hide = true)]
    UpdateV1 {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        to: String,
        #[arg(long)]
        backup: Option<String>,
    },
    #[command(name = "__restart-v1", hide = true)]
    RestartV1 {
        #[arg(long)]
        data_dir: PathBuf,
    },
    #[command(name = "__restore-v1", hide = true)]
    RestoreV1 {
        #[arg(long)]
        data_dir: PathBuf,
        #[arg(long)]
        backup: String,
        #[arg(long)]
        confirm_install: Option<String>,
    },
    /// Issue a new one-time link for the first owner.
    SigninLink {
        /// Locate an installation in this data directory.
        #[arg(long)]
        data_dir: Option<PathBuf>,
    },
}

#[derive(Args, Debug)]
pub struct InstallArgs {
    /// Use HTTPS on this public hostname. Defaults to loopback HTTP.
    #[arg(long)]
    domain: Option<String>,
    /// Publish loopback HTTP on this port. Defaults to 8080 for a new install.
    #[arg(long, conflicts_with = "domain", value_parser = clap::value_parser!(u16).range(1024..))]
    port: Option<u16>,
    /// Store the installation here instead of the default data directory.
    #[arg(long)]
    data_dir: Option<PathBuf>,
}

#[derive(Args, Debug)]
pub struct UpArgs {
    #[command(flatten)]
    install: InstallArgs,
    /// Email of the first owner.
    #[arg(long)]
    owner_email: Option<String>,
    /// Run without prompting for the owner's email.
    #[arg(long, requires = "owner_email")]
    non_interactive: bool,
}

#[derive(Args, Debug)]
pub struct DoctorArgs {
    #[command(flatten)]
    install: InstallArgs,
    /// Print a JSON result.
    #[arg(long)]
    json: bool,
}

#[derive(Args, Debug)]
pub struct StatusArgs {
    /// Locate an installation in this data directory.
    #[arg(long)]
    data_dir: Option<PathBuf>,
    /// Print a JSON result.
    #[arg(long)]
    json: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "PascalCase")]
struct DockerInfo {
    server_version: String,
    #[serde(rename = "OSType")]
    os_type: String,
    architecture: String,
    security_options: Vec<String>,
    runtimes: serde_json::Map<String, serde_json::Value>,
    docker_root_dir: PathBuf,
}

fn minimum_version(version: &str, major: u32, minor: u32) -> bool {
    let mut parts = version.trim().trim_start_matches('v').split('.');
    let real_major = parts.next().and_then(|part| part.parse::<u32>().ok());
    let real_minor = parts.next().and_then(|part| part.parse::<u32>().ok());
    matches!((real_major, real_minor), (Some(m), Some(n)) if (m, n) >= (major, minor))
}

fn check_docker(info: &DockerInfo, compose: &str, loopback: bool) -> Result<(), &'static str> {
    if info.os_type != "linux" || info.architecture != "x86_64" {
        return Err("Use a native Linux amd64 Docker Engine.");
    }
    if !minimum_version(&info.server_version, if loopback { 28 } else { 25 }, 0) {
        return Err(if loopback {
            "Upgrade to Docker Engine 28 or newer for loopback port isolation."
        } else {
            "Upgrade to Docker Engine 25 or newer."
        });
    }
    if !minimum_version(compose, 2, 30) {
        return Err("Upgrade the Docker Compose plugin to 2.30 or newer.");
    }
    if !info.security_options.iter().any(|option| {
        option.starts_with("name=seccomp,profile=") && !option.ends_with("unconfined")
    }) {
        return Err(
            "Set \"seccomp-profile\": \"builtin\" in /etc/docker/daemon.json, validate with dockerd --validate --config-file /etc/docker/daemon.json, restart Docker, and rerun doctor.",
        );
    }
    if !info.runtimes.contains_key("runc")
        || info
            .security_options
            .iter()
            .any(|opt| matches!(opt.as_str(), "name=rootless" | "name=userns"))
    {
        return Err("Use rootful Docker with the runc runtime and no user namespace remapping.");
    }
    Ok(())
}

fn domain_name(domain: &str) -> Result<&str, &'static str> {
    let valid_label = |label: &str| {
        !label.is_empty()
            && label.len() <= 63
            && !label.starts_with('-')
            && !label.ends_with('-')
            && label
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-')
    };
    if domain.len() > 253
        || !domain.contains('.')
        || domain.parse::<std::net::IpAddr>().is_ok()
        || !domain.split('.').all(valid_label)
    {
        return Err("Give --domain a public DNS hostname without a scheme, port or path.");
    }
    Ok(domain)
}

fn data_dir(args: &InstallArgs) -> Result<PathBuf, &'static str> {
    args.data_dir
        .clone()
        .or_else(|| {
            env::var_os("XDG_DATA_HOME")
                .filter(|value| !value.is_empty())
                .map(PathBuf::from)
                .or_else(|| {
                    env::var_os("HOME").map(|home| PathBuf::from(home).join(".local/share"))
                })
                .map(|base| base.join("runbook/server"))
        })
        .ok_or("Set HOME or XDG_DATA_HOME, or pass --data-dir.")
}

fn host_check() -> Result<(), String> {
    if !cfg!(all(target_os = "linux", target_arch = "x86_64")) {
        return Err("Use a Linux amd64 host to run the server installer.".into());
    }
    Ok(())
}

const UPDATE_INTERFACES: &[u32] = &[1];
const BUNDLE_INTERFACES: &[u32] = &[1];

#[derive(Deserialize)]
#[cfg(unix)]
struct Interfaces {
    update: Vec<u32>,
    bundle: Vec<u32>,
}

pub fn run(command: ServerCommand) -> i32 {
    let doctor = matches!(&command, ServerCommand::Doctor(_));
    let (result, as_json) = match command {
        ServerCommand::Doctor(args) => {
            let result = host_check().and_then(|()| {
                #[cfg(unix)]
                return native::doctor(&args.install);
                #[cfg(not(unix))]
                Err("Use a Linux amd64 host to run the server installer.".into())
            });
            (result, args.json)
        }
        ServerCommand::Interfaces { .. } => {
            println!(
                "{}",
                json!({"update": UPDATE_INTERFACES, "bundle": BUNDLE_INTERFACES})
            );
            return 0;
        }
        ServerCommand::Bundle => {
            #[cfg(unix)]
            if let Ok(bundle) = native::bundle_json() {
                println!("{bundle}");
                return 0;
            }
            return 1;
        }
        command @ (ServerCommand::Update { .. }
        | ServerCommand::UpdateV1 { .. }
        | ServerCommand::RestartV1 { .. }
        | ServerCommand::RestoreV1 { .. }
        | ServerCommand::Restore { .. }
        | ServerCommand::Uninstall { .. }) => (run_lifecycle(command), false),
        ServerCommand::Status(args) => {
            #[cfg(unix)]
            let result = if cfg!(target_os = "linux") {
                native::status(args.data_dir)
            } else {
                Err("Run this command on the Linux server.".to_owned())
            };
            #[cfg(not(unix))]
            let result: Result<serde_json::Value, String> =
                Err("Run this command on the Linux server.".to_owned());
            match result {
                Ok(status) => {
                    if args.json {
                        println!("{status}");
                    } else {
                        println!(
                            "{} · release {}",
                            status["url"].as_str().unwrap_or_default(),
                            status["release"].as_str().unwrap_or_default()
                        );
                        println!(
                            "Installation {}",
                            status["install_id"].as_str().unwrap_or_default()
                        );
                        if let Some(backup) = status["last_verified_backup"].as_str() {
                            println!("Last verified backup {backup}");
                        }
                        if let Some(backup) = status["recovery_backup"].as_str() {
                            println!("Restore required from backup {backup}");
                        }
                        for service in status["services"].as_array().into_iter().flatten() {
                            let name = service["service"].as_str().unwrap_or_default();
                            let state = service["state"].as_str().unwrap_or_default();
                            let health = service["health"].as_str().unwrap_or_default();
                            println!("{name} · {state} {health}");
                        }
                    }
                    return 0;
                }
                Err(error) => (Err(error), args.json),
            }
        }
        ServerCommand::SigninLink { data_dir } => {
            #[cfg(unix)]
            let result = if cfg!(target_os = "linux") {
                native::signin_link(data_dir)
            } else {
                Err("Run this command on the Linux server.".to_owned())
            };
            #[cfg(not(unix))]
            let result: Result<String, String> = {
                let _ = data_dir;
                Err("Run this command on the Linux server.".to_owned())
            };
            return match result {
                Ok(link) => {
                    println!("{link}");
                    0
                }
                Err(error) => {
                    eprintln!("error: {error}");
                    1
                }
            };
        }
        ServerCommand::Up(args) => {
            let result = host_check().and_then(|()| {
                #[cfg(unix)]
                return native::prepare(args);
                #[cfg(not(unix))]
                Err("Use a Linux amd64 host to run the server installer.".into())
            });
            (result, false)
        }
    };
    if as_json {
        println!(
            "{}",
            json!({"ok": result.is_ok(), "error": result.as_ref().err()})
        );
    } else {
        match &result {
            Ok(()) if doctor => println!("Host checks passed."),
            Ok(()) => {}
            Err(error) => eprintln!("error: {error}"),
        }
    }
    i32::from(result.is_err())
}

fn run_lifecycle(command: ServerCommand) -> Result<(), String> {
    #[cfg(unix)]
    if cfg!(target_os = "linux") {
        return match command {
            ServerCommand::Update { to, data_dir } => native::update(to, data_dir),
            ServerCommand::UpdateV1 {
                data_dir,
                to,
                backup,
            } => native::update_v1(data_dir, &to, backup.as_deref()),
            ServerCommand::RestartV1 { data_dir } => native::restart_v1(data_dir),
            ServerCommand::RestoreV1 {
                data_dir,
                backup,
                confirm_install,
            } => native::restore_v1(backup, data_dir, confirm_install.as_deref()),
            ServerCommand::Restore {
                backup,
                data_dir,
                confirm_install,
            } => native::restore(backup, data_dir, confirm_install.as_deref()),
            ServerCommand::Uninstall {
                data_dir,
                confirm_install,
                ..
            } => native::uninstall(data_dir, confirm_install),
            _ => unreachable!("lifecycle command"),
        };
    }
    let _ = command;
    Err("Run this command on the Linux server.".into())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn checks_version_and_seccomp_for_the_requested_ingress() {
        let mut info: DockerInfo = serde_json::from_value(json!({
            "ServerVersion":"27.5.1","OSType":"linux","Architecture":"x86_64",
            "SecurityOptions":["name=seccomp,profile=builtin"],"Runtimes":{"runc":{}},
            "DockerRootDir":"/var/lib/docker"
        }))
        .unwrap();
        assert!(check_docker(&info, "v2.32.4-desktop.1", false).is_ok());
        assert!(check_docker(&info, "v2.32.4", true).is_err());
        info.server_version = "28.0.0".into();
        assert!(check_docker(&info, "v2.30.0", true).is_ok());
        assert!(check_docker(&info, "v2.29.9", true).is_err());
        info.security_options = vec!["name=seccomp,profile=unconfined".into()];
        assert!(
            check_docker(&info, "v2.30.0", true)
                .unwrap_err()
                .contains("dockerd --validate")
        );
    }

    #[test]
    fn domain_cannot_inject_configuration() {
        assert_eq!(
            domain_name("runbook.example.com"),
            Ok("runbook.example.com")
        );
        for invalid in [
            "127.0.0.1",
            "localhost",
            "*.example.com",
            "https://a.test",
            "a.test:443",
            "a.test\nroot * /",
        ] {
            assert!(domain_name(invalid).is_err());
        }
    }
}
