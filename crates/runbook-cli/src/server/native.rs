use super::*;

mod lifecycle;
mod networks;
mod secrets;
pub(super) use lifecycle::{restart_v1, restore, restore_v1, uninstall, update, update_v1};
use serde::Serialize;
use std::{
    fs::{self, File},
    io::{BufRead, BufReader, Write},
    net::{TcpListener, ToSocketAddrs},
    os::unix::{
        fs::{DirBuilderExt, FileTypeExt, MetadataExt, OpenOptionsExt},
        io::{AsRawFd, FromRawFd},
        process::CommandExt,
    },
    path::Path,
    process::{Command, Output},
    time::{Duration, Instant},
};

const DEFAULT_PORT: u16 = 8080;
const SOCKET: &str = "/var/run/docker.sock";
const POSTGRES: &str =
    "postgres:16-alpine@sha256:aa6cb33cf4c19c765cefcf48d96176258800870a9a1e930ad126200f9d825139";
const CADDY: &str =
    "caddy:2-alpine@sha256:003a97808e781aa9f7e75cc2f43d34d461099031faf5e20faefb9f61126836f0";
const COMPOSE: &str = include_str!("compose.yml");
const CADDY_SERVICE: &str = include_str!("caddy.yml");
const CADDYFILE: &str = include_str!("Caddyfile");
const INSTALL_SCRIPT: &str = include_str!("../../../../install.sh");
const INIT_ROLE: &str = include_str!("../../../../deploy/postgres-init/10-runbook-app-role.sh");

#[derive(Clone, Deserialize, Serialize)]
struct Images {
    version: String,
    core: String,
    runner: String,
    sandbox: String,
    functions: Vec<serde_json::Value>,
}

#[derive(Deserialize, Serialize)]
struct Bundle {
    version: u32,
    images: Images,
    compose: String,
    caddy_service: String,
    caddyfile: String,
    init_role: String,
}

impl Bundle {
    fn embedded() -> Result<Self, String> {
        Ok(Self {
            version: 1,
            images: Images::parse(
                option_env!("RUNBOOK_RELEASE_IMAGES")
                    .ok_or("Install the checksummed Runbook CLI from a single-server release.")?,
            )?,
            compose: COMPOSE.into(),
            caddy_service: CADDY_SERVICE.into(),
            caddyfile: CADDYFILE.into(),
            init_role: INIT_ROLE.into(),
        })
    }
}

pub(super) fn bundle_json() -> Result<String, String> {
    serde_json::to_string(&Bundle::embedded()?)
        .map_err(|_| "Could not encode release assets.".into())
}

impl Images {
    fn parse(raw: &str) -> Result<Self, String> {
        let images: Self =
            serde_json::from_str(raw).map_err(|_| "Invalid embedded release images.")?;
        let pinned = |image: &str| {
            image.split_once("@sha256:").is_some_and(|(name, digest)| {
                !name.is_empty()
                    && name
                        .bytes()
                        .all(|c| c.is_ascii_alphanumeric() || b"./:_-".contains(&c))
                    && digest.len() == 64
                    && digest
                        .bytes()
                        .all(|c| c.is_ascii_digit() || (b'a'..=b'f').contains(&c))
            })
        };
        let version: Vec<_> = images.version.split('.').collect();
        if version.len() != 3
            || version.iter().any(|part| part.parse::<u16>().is_err())
            || ![&images.core, &images.runner, &images.sandbox]
                .into_iter()
                .all(|image| pinned(image))
            || images.functions.is_empty()
            || !images
                .functions
                .iter()
                .all(|entry| entry["image"].as_str().is_some_and(pinned))
        {
            return Err("Invalid embedded release version or image digests.".into());
        }
        Ok(images)
    }

    fn pull(&self, domain: bool) -> Result<(), String> {
        let mut refs = vec![
            self.core.as_str(),
            self.runner.as_str(),
            self.sandbox.as_str(),
            POSTGRES,
        ];
        if domain {
            refs.push(CADDY);
        }
        refs.extend(
            self.functions
                .iter()
                .filter_map(|entry| entry["image"].as_str()),
        );
        for image in refs {
            if !docker()
                .args(["pull", image])
                .status()
                .is_ok_and(|status| status.success())
            {
                return Err(format!(
                    "Pull failed for {image}. Check registry access and retry."
                ));
            }
        }
        Ok(())
    }
}

pub(super) struct Host {
    socket_gid: u32,
    uid: u32,
    gid: u32,
}

#[derive(Clone, Deserialize, Serialize)]
struct Install {
    id: String,
    project: String,
    version: String,
    origin: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    port: Option<u16>,
    owner_email: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    networks: Option<networks::NetworkPlan>,
    #[serde(default)]
    secrets_staged: bool,
    #[serde(default)]
    last_verified_backup: Option<String>,
    #[serde(default)]
    recovery_backup: Option<String>,
    // Preserve fields written by newer releases when recording lifecycle state.
    #[serde(flatten)]
    extra: std::collections::BTreeMap<String, serde_json::Value>,
}

impl Install {
    fn loopback_port(&self) -> u16 {
        self.port.unwrap_or(DEFAULT_PORT)
    }
}

fn resolve_ingress(
    args: &InstallArgs,
    existing: Option<&Install>,
) -> Result<(Option<String>, Option<u16>), String> {
    let domain = args
        .domain
        .as_deref()
        .or_else(|| existing.and_then(|install| install.origin.strip_prefix("https://")))
        .map(domain_name)
        .transpose()?
        .map(str::to_ascii_lowercase);
    if domain.is_some() && args.port.is_some() {
        return Err("--port is only available for loopback installs.".into());
    }
    let port = domain.is_none().then(|| {
        args.port
            .unwrap_or_else(|| existing.map_or(DEFAULT_PORT, Install::loopback_port))
    });
    let origin = origin(domain.as_deref(), port);
    if let Some(install) = existing
        && install.origin != origin
    {
        return Err(format!(
            "Keep the recorded origin {}. Changing the domain or loopback port on an existing installation is unsupported.",
            install.origin
        ));
    }
    Ok((domain, port))
}

fn origin(domain: Option<&str>, port: Option<u16>) -> String {
    domain.map_or_else(
        || format!("http://localhost:{}", port.unwrap_or(DEFAULT_PORT)),
        |domain| format!("https://{domain}"),
    )
}

fn docker() -> Command {
    let mut command = Command::new("docker");
    command
        .args(["--host", "unix:///var/run/docker.sock"])
        .env_remove("DOCKER_CONTEXT")
        .env_remove("DOCKER_API_VERSION")
        .env_remove("DOCKER_TLS_VERIFY")
        .env_remove("DOCKER_CERT_PATH");
    command
}

fn output(command: &mut Command, help: &str) -> Result<Output, String> {
    command
        .output()
        .ok()
        .filter(|result| result.status.success())
        .ok_or_else(|| help.into())
}

fn existing_ancestor(path: &Path) -> &Path {
    path.ancestors()
        .find(|ancestor| ancestor.exists())
        .unwrap_or(Path::new("."))
}

fn disk(path: &Path) -> Result<(), String> {
    let result = output(
        Command::new("df").args(["-Pk", "--"]).arg(path),
        "Cannot check free disk space. Check permissions on the installation and Docker directories.",
    )?;
    let blocks = String::from_utf8_lossy(&result.stdout)
        .lines()
        .last()
        .and_then(|line| line.split_whitespace().nth(3))
        .and_then(|value| value.parse::<u64>().ok());
    if blocks.is_none_or(|available| available < 15 * 1024 * 1024) {
        return Err(format!(
            "Free at least 15 GiB of disk space on the filesystem for {}.",
            path.display()
        ));
    }
    Ok(())
}

fn dns(domain: &str) -> Result<(), String> {
    if (domain, 80)
        .to_socket_addrs()
        .ok()
        .and_then(|mut addresses| addresses.next())
        .is_none()
    {
        return Err(format!(
            "Set public A or AAAA records for {domain} before starting Caddy."
        ));
    }
    Ok(())
}

fn no_symlinks(path: &Path) -> Result<(), String> {
    for part in path.ancestors() {
        match fs::symlink_metadata(part) {
            Ok(metadata) if metadata.is_symlink() => {
                return Err(format!("Use a path without symlinks: {}.", part.display()));
            }
            Ok(_) => {}
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Err(error) => return Err(format!("Could not access {}: {error}", part.display())),
        }
    }
    Ok(())
}

fn preflight(args: &InstallArgs) -> Result<(Host, networks::NetworkPlan), String> {
    let dir = absolute_dir(args)?;
    no_symlinks(&dir)?;
    let existing = if dir.join("install.json").exists() {
        Some(recorded(&dir)?.0)
    } else {
        None
    };
    let (domain, port) = resolve_ingress(args, existing.as_ref())?;
    let host = preflight_host(&dir, domain.as_deref(), port, existing.is_none())?;
    let plan = networks::preflight(existing.as_ref(), lifecycle::ensure_project_stopped)?;
    Ok((host, plan))
}

fn preflight_host(
    dir: &Path,
    domain: Option<&str>,
    port: Option<u16>,
    check_ports: bool,
) -> Result<Host, String> {
    let socket = fs::metadata(SOCKET)
        .map_err(|_| "Start the local Docker Engine at /var/run/docker.sock.")?;
    if !socket.file_type().is_socket() || socket.uid() != 0 {
        return Err("Start the rootful local Docker Engine at /var/run/docker.sock.".into());
    }
    let info = output(
        docker().args(["info", "--format", "{{json .}}"]),
        "Cannot access the local Docker Engine. Grant this operator access to /var/run/docker.sock.",
    )?;
    let info: DockerInfo = serde_json::from_slice(&info.stdout)
        .map_err(|_| "Could not read local Docker Engine configuration.")?;
    let compose = output(
        docker().args(["compose", "version", "--short"]),
        "Install Docker Compose v2.30 or newer.",
    )?;
    check_docker(
        &info,
        &String::from_utf8_lossy(&compose.stdout),
        domain.is_none(),
    )?;
    // SAFETY: getuid and getgid take no parameters and return process credentials.
    let (uid, gid) = unsafe { (libc::geteuid(), libc::getegid()) };
    if uid == 0 {
        return Err("Run as a non-root operator with access to Docker.".into());
    }
    disk(existing_ancestor(dir))?;
    disk(&info.docker_root_dir)?;
    if let Some(domain) = domain {
        dns(domain)?;
    }
    // On reruns, the recorded stack may already own these ports. Docker
    // still verifies the bind when services start.
    if check_ports {
        if domain.is_some() {
            // The rootful Docker daemon, rather than the operator, binds
            // privileged ports; use the kernel listener list for availability.
            for port in [80, 443] {
                let result = output(
                    Command::new("ss").args(["-H", "-ltn", &format!("sport = :{port}")]),
                    "Install iproute2 to check port availability.",
                )?;
                if !result.stdout.is_empty() {
                    return Err(format!("Free TCP port {port} for HTTPS ingress."));
                }
            }
        } else {
            let port = port.unwrap_or(DEFAULT_PORT);
            TcpListener::bind((std::net::Ipv4Addr::LOCALHOST, port))
                .map_err(|e| format!("Free TCP port {port} for loopback access: {e}"))?;
        }
    }
    Ok(Host {
        socket_gid: socket.gid(),
        uid,
        gid,
    })
}

fn absolute_dir(args: &InstallArgs) -> Result<PathBuf, String> {
    let path = data_dir(args)?;
    if path
        .components()
        .any(|component| component == std::path::Component::ParentDir)
    {
        return Err("Use a data directory path without '..'.".into());
    }
    std::path::absolute(path).map_err(|_| "Cannot resolve the installation data directory.".into())
}

fn private_dir(path: &Path, uid: u32) -> Result<(), String> {
    no_symlinks(path)?;
    if !path.exists() {
        fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(path)
            .map_err(|e| format!("Cannot create {}: {e}", path.display()))?;
    }
    let visible = path
        .metadata()
        .map_err(|_| "Cannot inspect installation directory.")?;
    if !visible.is_dir() || visible.uid() != uid || visible.mode() & 0o777 != 0o700 {
        return Err(format!(
            "Ensure {} is an operator-owned directory with mode 0700.",
            path.display()
        ));
    }
    Ok(())
}

fn private_write(path: &Path, data: &[u8]) -> Result<(), String> {
    no_symlinks(path)?;
    let file = || -> std::io::Result<()> {
        let parent = path.parent().expect("absolute installation path");
        let mut temp = tempfile::NamedTempFile::new_in(parent)?;
        temp.write_all(data)?;
        temp.as_file().sync_all()?;
        temp.persist(path)?;
        File::open(parent)?.sync_all()
    };
    file().map_err(|e| format!("Could not write {}: {e}", path.display()))
}

// Public lifecycle re-exec uses a distinct descriptor variable from the
// update/restore worker protocol. The next process must keep the same lock.
const SERVER_LOCK_FD: &str = "RUNBOOK_SERVER_LOCK_FD";

fn lifecycle_lock(dir: &Path) -> Result<File, String> {
    let guard = if env::var_os(SERVER_LOCK_FD).is_some() {
        let fd = lifecycle::inherited_lock(dir, SERVER_LOCK_FD)?;
        // SAFETY: exec transferred ownership of this validated descriptor.
        unsafe { File::from_raw_fd(fd) }
    } else {
        lock(dir)?
    };
    no_symlinks(&dir.join("install.json"))?;
    if dir.join("install.json").exists() {
        let (install, release) = recorded(dir)?;
        if let Some(cli) = dispatch_cli(running_release(), &install, &release) {
            if env::var_os(SERVER_LOCK_FD).is_some() {
                return Err("The cached CLI does not match the installed release. Reinstall its CLI with install.sh.".into());
            }
            lifecycle::read_bundle(&cli, &install.version)?;
            eprintln!(
                "Using cached Runbook CLI {}. Run install.sh to update the CLI on PATH.",
                install.version
            );
            let mut command = Command::new(cli);
            command.args(env::args_os().skip(1));
            lifecycle::share_lock(&mut command, &guard, SERVER_LOCK_FD);
            return Err(format!(
                "Cannot run the cached installation CLI: {}",
                command.exec()
            ));
        }
    }
    Ok(guard)
}

fn running_release() -> Option<&'static str> {
    // Release builds carry the version of the bundled assets. Local source
    // builds have no single-server bundle and defer to an installed CLI.
    #[derive(Deserialize)]
    struct Version<'a> {
        version: &'a str,
    }
    serde_json::from_str::<Version<'_>>(option_env!("RUNBOOK_RELEASE_IMAGES")?)
        .ok()
        .map(|record| record.version)
}

fn dispatch_cli(running: Option<&str>, install: &Install, release: &Path) -> Option<PathBuf> {
    (running != Some(&install.version)).then(|| release.join("runbook"))
}

pub(super) fn doctor(args: &InstallArgs) -> Result<(), String> {
    let dir = absolute_dir(args)?;
    no_symlinks(&dir.join("install.json"))?;
    let _guard = dir
        .join("install.json")
        .exists()
        .then(|| lifecycle_lock(&dir))
        .transpose()?;
    preflight(args).map(|_| ())
}

fn lock(dir: &Path) -> Result<File, String> {
    let fd = File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .mode(0o600)
        .custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK)
        .open(dir.join("install.lock"))
        .map_err(|_| "Cannot open the installation lock.")?;
    if !fd.metadata().is_ok_and(|meta| meta.is_file()) {
        return Err("The installation lock must be a regular file.".into());
    }
    // SAFETY: the descriptor stays open while this lock is held.
    if unsafe { libc::flock(fd.as_raw_fd(), libc::LOCK_EX | libc::LOCK_NB) } != 0 {
        return Err("Another process holds the installation lock.".into());
    }
    Ok(fd)
}

fn render(bundle: &Bundle, install: &Install, host: &Host, domain: Option<&str>) -> String {
    let plan = install
        .networks
        .expect("network plan selected before rendering");
    let subnet = |octets| format!("{}/24", networks::address(octets, 0));
    let images = &bundle.images;
    bundle
        .compose
        .replace(
            "@CADDY@",
            if domain.is_some() {
                &bundle.caddy_service
            } else {
                ""
            },
        )
        .replace("@CADDY_IMAGE@", CADDY)
        .replace("@VERSION@", &images.version)
        .replace("@SANDBOX@", &images.sandbox)
        .replace(
            "@SERVER_PORTS@",
            &if domain.is_some() {
                String::new()
            } else {
                format!(
                    "    ports: [\"127.0.0.1:{}:8080\"]",
                    install.loopback_port()
                )
            },
        )
        .replace("@RUNNER_SUBNET@", &subnet(plan.runner))
        .replace("@INGRESS_SUBNET@", &subnet(plan.ingress))
        .replace(
            "@CORE_DB_SUBNET@",
            &subnet(plan.core_db.expect("core-db subnet")),
        )
        .replace("@EDGE_SUBNET@", &subnet(plan.edge.expect("edge subnet")))
        .replace(
            "@RUNNER_EGRESS_SUBNET@",
            &subnet(plan.runner_egress.expect("runner-egress subnet")),
        )
        .replace(
            "@GATEWAY_IP@",
            &networks::address(plan.runner, 10).to_string(),
        )
        .replace(
            "@CADDY_IP@",
            &networks::address(plan.ingress, 10).to_string(),
        )
        .replace(
            "@TRUST_PROXY@",
            &domain
                .map(|_| networks::address(plan.ingress, 10).to_string())
                .unwrap_or_default(),
        )
        .replace("@PROJECT@", &install.project)
        .replace("@INSTALL@", &install.id)
        .replace(
            "@FUNCTIONS@",
            &serde_json::to_string(&images.functions)
                .expect("JSON value")
                .replace('\'', "''")
                .replace('$', "$$"),
        )
        .replace("@POSTGRES@", POSTGRES)
        .replace("@CORE@", &images.core)
        .replace("@RUNNER@", &images.runner)
        .replace("@ORIGIN@", &install.origin)
        .replace("@DOCKER_GID@", &host.socket_gid.to_string())
        .replace("@KEK_OWNER@", &format!("{}:{}", host.uid, host.gid))
}

pub(super) fn prepare(args: UpArgs) -> Result<(), String> {
    let dir = absolute_dir(&args.install)?;
    private_dir(&dir, unsafe { libc::geteuid() })?;
    let _guard = lifecycle_lock(&dir)?;
    let bundle = Bundle::embedded()?;
    let images = &bundle.images;
    lifecycle::sweep_staging(&dir);
    let (host, plan) = preflight(&args.install)?;
    let existing = dir
        .join("install.json")
        .exists()
        .then(|| recorded(&dir).map(|(install, _)| install))
        .transpose()?;
    let (domain, port) = resolve_ingress(&args.install, existing.as_ref())?;
    let domain = domain.as_deref();
    let fresh = existing.is_none();
    let mut install = if let Some(install) = existing {
        if install.recovery_backup.is_some() {
            return Err("This installation requires restore before startup.".into());
        }
        if args.owner_email.as_ref().is_some_and(|address| {
            runbook_core::directory::email_key(address).as_ref() != Ok(&install.owner_email)
        }) {
            return Err("Use the existing installation's owner email.".into());
        }
        install
    } else {
        no_symlinks(&dir.join("secrets"))?;
        if dir.join("secrets").exists() {
            return Err("Found secrets without an installation record. Recover the original installation record.".into());
        }
        let mut random = [0u8; 16];
        getrandom::fill(&mut random).map_err(|_| "Cannot generate installation ID.")?;
        let id: String = random.iter().map(|byte| format!("{byte:02x}")).collect();
        let owner_email = owner_email(args.owner_email, args.non_interactive)?;
        Install {
            project: format!("runbook-{id}"),
            id,
            version: images.version.clone(),
            origin: origin(domain, port),
            port,
            owner_email,
            networks: Some(plan),
            secrets_staged: false,
            last_verified_backup: None,
            recovery_backup: None,
            extra: Default::default(),
        }
    };
    let release = dir.join("releases").join(&install.version);
    if !fresh {
        reconcile_networks(&dir, &mut install, &release, &host, &bundle, plan)?;
    }
    if install.secrets_staged {
        secrets::stage(&dir, images, &install, host.uid)?;
    } else {
        let current_exe = env::current_exe().map_err(|_| "Cannot locate current CLI.")?;
        for path in [&dir.join("config"), &dir.join("backups")] {
            private_dir(path, host.uid)?;
        }
        stage_release(&install, &release, &host, &bundle, &current_exe)?;
        save_install(&dir, &install)?;
        secrets::stage(&dir, images, &install, host.uid)?;
        install.secrets_staged = true;
        save_install(&dir, &install)?;
    }
    images.pull(domain.is_some())?;
    secrets::validate_roles(&install, &release)?;
    enroll(&install, &dir, &release)?;
    start_stack(&install, &dir, &release, images)?;
    let plan = read_plan(&dir)?;
    let public_key = base64::Engine::decode(
        &base64::engine::general_purpose::URL_SAFE_NO_PAD,
        &plan.vault_public_key,
    )
    .map_err(|_| "Invalid enrolled vault public key.")?;
    use sha2::Digest;
    let fingerprint = sha2::Sha256::digest(public_key);
    println!("{}", install.origin);
    println!("Runbook Runner online");
    println!("Anthropic Runner online · Claude API setup required");
    println!("Vault identity SHA-256 {fingerprint:x}");
    if domain.is_none() && env::var_os("SSH_CONNECTION").is_some() {
        let port = install.loopback_port();
        println!(
            "From your computer, forward the port with ssh -N -L {port}:127.0.0.1:{port} user@host"
        );
    }
    match issue_link(&install, &release) {
        Ok(link) => {
            println!(
                "Open within 15 minutes. Run runbook server signin-link on this host to replace it."
            );
            println!("{link}");
        }
        Err(error) if !fresh => {
            eprintln!("Warning: {error} Run runbook server signin-link to retry.");
        }
        Err(error) => return Err(error),
    }
    Ok(())
}

fn reconcile_networks(
    dir: &Path,
    install: &mut Install,
    release: &Path,
    host: &Host,
    bundle: &Bundle,
    plan: networks::NetworkPlan,
) -> Result<(), String> {
    let mut next = install.clone();
    next.networks = Some(plan);
    let rendered = render(bundle, &next, host, next.origin.strip_prefix("https://"));
    let path = release.join("compose.yml");
    no_symlinks(&path)?;
    let current = fs::read(&path).map_err(|_| "Cannot read the recorded Compose configuration.")?;
    // Also compare the rendered assets so a retry can recover if the
    // previous process exited between writing Compose and saving the plan.
    if next.networks != install.networks || rendered.as_bytes() != current {
        lifecycle::ensure_project_stopped(install)?;
        lifecycle::remove_project(install, release)?;
        private_write(&path, rendered.as_bytes())?;
        save_install(dir, &next)?;
        *install = next;
    }
    Ok(())
}

fn save_install(dir: &Path, install: &Install) -> Result<(), String> {
    private_write(
        &dir.join("install.json"),
        &serde_json::to_vec(install).map_err(|_| "Cannot serialize installation record.")?,
    )
}

fn stage_release(
    install: &Install,
    release: &Path,
    host: &Host,
    bundle: &Bundle,
    cli: &Path,
) -> Result<(), String> {
    use std::os::unix::fs::PermissionsExt;
    private_dir(release, host.uid)?;
    let domain = install.origin.strip_prefix("https://");
    private_write(
        &release.join("compose.yml"),
        render(bundle, install, host, domain).as_bytes(),
    )?;
    private_write(&release.join("init-role"), bundle.init_role.as_bytes())?;
    if let Some(domain) = domain {
        private_write(
            &release.join("Caddyfile"),
            bundle
                .caddyfile
                .replace("@DOMAIN@", domain)
                .replace("@INSTALL@", &install.id)
                .as_bytes(),
        )?;
    }
    let cached = release.join("runbook");
    private_write(
        &cached,
        &fs::read(cli).map_err(|_| "Cannot read the release CLI.")?,
    )?;
    fs::set_permissions(cached, fs::Permissions::from_mode(0o700))
        .map_err(|_| "Cannot mark the cached CLI executable.".into())
}

fn read_plan(dir: &Path) -> Result<runbook_core::enrollment::EnrollmentPlan, String> {
    let file = dir.join("secrets/enrollment.json");
    no_symlinks(&file)?;
    let raw = fs::read(file).map_err(|_| "Cannot read the installation enrollment plan.")?;
    serde_json::from_slice(&raw).map_err(|_| "Invalid installation enrollment plan.".into())
}

fn start_stack(
    install: &Install,
    dir: &Path,
    release: &Path,
    images: &Images,
) -> Result<(), String> {
    let deadline = Instant::now() + Duration::from_secs(240);
    let domain = install.origin.strip_prefix("https://");
    output(
        compose(install, release).args([
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "140",
            "server",
            "runner-api",
            "runner-vault",
            "runner-worker",
            "runner-anthropic",
        ]),
        "Stack startup failed. Check PostgreSQL migrations and the runner-sandbox-ctl isolation probe.",
    )?;

    let plan = read_plan(dir)?;
    let configured = || {
        output(
        compose(install, release).args(["exec","-T","server","sh","-ec",
            "curl -fsS --max-time 3 http://127.0.0.1:8080/health/ready >/dev/null &&
             curl -fsS --max-time 3 http://127.0.0.1:8080/api/auth/ok >/dev/null &&
             test $(curl -sS --max-time 3 -o /dev/null -w '%{http_code}' http://runner-api:8090/runner/v1/status) = 401"]),
        "Core, sign-in or the private runner API is not ready.",
    ).is_ok()
    };
    let registered = || {
        // These are validated typed IDs, and the database credentials stay in
        // the container environment. Require a fresh catalog advertisement.
        let sql = format!(
            "SELECT count(*) FROM runbook.runner_runners WHERE install_id='{}' AND status='ready'
              AND last_heartbeat_at_ms > extract(epoch FROM clock_timestamp()) * 1000 - 60000
              AND ((id='{}' AND kind='native' AND jsonb_array_length(function_capability::jsonb->'catalog') = {})
                   OR (id='{}' AND kind='anthropic'))",
            plan.install_id, plan.native.runner_id, images.functions.len(), plan.anthropic.runner_id,
        );
        output(
            compose(install, release).args(["exec","-T","postgres","sh","-ec",
                r#"exec psql -XAt -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c "$1""#,
                "--", &sql]),
            "Runner registry is unavailable.",
        ).is_ok_and(|result| String::from_utf8_lossy(&result.stdout).trim() == "2")
    };
    wait_until(
        deadline,
        || configured() && registered(),
        "Core, auth, the private runner API or the runner heartbeats are not ready.",
    )?;
    if let Some(domain) = domain {
        output(
            compose(install, release).args(["up", "-d", "--no-deps", "caddy"]),
            "Could not start Caddy. Free ports 80 and 443 and check the Caddy configuration.",
        )?;
        let agent = ureq::AgentBuilder::new()
            .redirects(0)
            .timeout(Duration::from_secs(3))
            .build();
        let probe = format!("http://{domain}/.runbook-probe/{}", install.id);
        if wait_until(
            Instant::now() + Duration::from_secs(8),
            || {
                agent
                    .get(&probe)
                    .call()
                    .ok()
                    .and_then(|response| response.into_string().ok())
                    .is_some_and(|body| body.trim() == install.id)
            },
            "Public HTTP reachability could not be confirmed.",
        )
        .is_err()
        {
            eprintln!(
                "Warning: could not confirm public HTTP reachability for {domain}. On NAT hosts without hairpin routing this check can fail. Caddy will still attempt ACME."
            );
        }
        // Verify the certificate with the public name as SNI while using the
        // local published port. ACME can succeed on a host without NAT hairpin.
        let tls = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout(Duration::from_secs(3))
            .resolver(|_: &str| Ok(vec![([127, 0, 0, 1], 443).into()]))
            .build();
        wait_until(
            Instant::now() + Duration::from_secs(120),
            || {
                tls.get(&format!("{}/health/ready", install.origin))
                    .call()
                    .ok()
                    .and_then(|response| response.into_json::<serde_json::Value>().ok())
                    .is_some_and(|json| json["status"] == "ready")
            },
            "Caddy has not produced a trusted HTTPS endpoint. Check its logs for the ACME error and verify public DNS and inbound TCP 80/443.",
        )?;
    } else {
        let client = ureq::AgentBuilder::new()
            .try_proxy_from_env(false)
            .redirects(0)
            .timeout(Duration::from_secs(3))
            .build();
        let probe = format!("http://127.0.0.1:{}/health/ready", install.loopback_port());
        wait_until(
            Instant::now() + Duration::from_secs(10),
            || client.get(&probe).call().is_ok(),
            "The published loopback port is not ready. Check the Compose port binding.",
        )?;
    }
    Ok(())
}

fn wait_until(
    deadline: Instant,
    mut ready: impl FnMut() -> bool,
    error: &str,
) -> Result<(), String> {
    loop {
        if ready() {
            return Ok(());
        }
        if Instant::now() >= deadline {
            return Err(error.into());
        }
        std::thread::sleep(Duration::from_secs(2));
    }
}

fn compose(install: &Install, release: &Path) -> Command {
    let mut command = docker();
    command
        .args([
            "compose",
            "--env-file",
            "/dev/null",
            "--project-name",
            &install.project,
            "-f",
        ])
        .arg(release.join("compose.yml"));
    command
}

fn enroll(install: &Install, dir: &Path, release: &Path) -> Result<(), String> {
    output(
        compose(install, release).args(["up", "-d", "--wait", "--wait-timeout", "120", "postgres"]),
        "Could not start the core PostgreSQL service. Check Docker and the installation's database.",
    )?;
    let plan = File::open(dir.join("secrets/enrollment.json"))
        .map_err(|_| "Could not read the staged enrollment plan.")?;
    let results = output(
        compose(install, release)
            .args([
                "run",
                "--rm",
                "-T",
                "--no-deps",
                "server",
                "bootstrap",
                "--owner-email",
                &install.owner_email,
                "--enrollment-plan-stdin",
            ])
            .stdin(plan),
        "Core enrollment failed. Check the configured database and restore the original staged plan if needed.",
    )?;
    let result: serde_json::Value =
        serde_json::from_slice(&results.stdout).map_err(|_| "Invalid core enrollment response.")?;
    if !["org_id", "user_id", "project_id"]
        .iter()
        .all(|key| result[key].is_string())
    {
        return Err("Invalid core enrollment response.".into());
    }
    Ok(())
}

pub(super) fn signin_link(data_dir: Option<PathBuf>) -> Result<String, String> {
    let dir = absolute_dir(&InstallArgs {
        domain: None,
        port: None,
        data_dir,
    })?;
    no_symlinks(&dir)?;
    let _guard = lifecycle_lock(&dir)?;
    lifecycle::sweep_staging(&dir);
    let (install, release) = recorded(&dir)?;
    if install.recovery_backup.is_some() {
        return Err("Restore the installation before issuing a sign-in link.".into());
    }
    issue_link(&install, &release)
}

fn issue_link(install: &Install, release: &Path) -> Result<String, String> {
    let result = output(
        compose(install, release).args([
            "exec",
            "-T",
            "server",
            "runbook-server",
            "signin-link",
            "--owner-email",
            &install.owner_email,
        ]),
        "Could not issue a sign-in link. Check that the server is running and the recorded owner has an active verified address.",
    )?;
    let link = String::from_utf8(result.stdout)
        .map_err(|_| "Invalid response from the sign-in command.")?;
    let token = link
        .trim()
        .strip_prefix(&format!("{}/sign-in/cli#token=", install.origin))
        .filter(|token| {
            token.len() == 43
                && token
                    .bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b"-_".contains(&b))
        });
    if token.is_none() {
        return Err("Invalid response from the sign-in command.".into());
    }
    Ok(link.trim().to_owned())
}

pub(super) fn status(data_dir: Option<PathBuf>) -> Result<serde_json::Value, String> {
    let dir = absolute_dir(&InstallArgs {
        domain: None,
        port: None,
        data_dir,
    })?;
    let _guard = lifecycle_lock(&dir)?;
    let (install, release) = recorded(&dir)?;
    let result = output(
        compose(&install, &release).args(["ps", "--all", "--format", "json"]),
        "Could not inspect installation containers. Check Docker access.",
    )?;
    let text = String::from_utf8_lossy(&result.stdout);
    let services: Vec<_> = serde_json::Deserializer::from_str(&text).into_iter::<serde_json::Value>()
        .map(|row| row.map(|row| json!({"service": row["Service"], "state": row["State"], "health": row["Health"]})))
        .collect::<Result<_, _>>().map_err(|_| "Invalid Compose service status.")?;
    Ok(
        json!({"install_id": install.id, "url": install.origin, "release": install.version, "services": services, "last_verified_backup": install.last_verified_backup, "recovery_backup": install.recovery_backup}),
    )
}

fn recorded(dir: &Path) -> Result<(Install, PathBuf), String> {
    let manifest = dir.join("install.json");
    no_symlinks(&manifest)?;
    let raw = fs::read(&manifest).map_err(|_| "Cannot read installation record.")?;
    let install: Install =
        serde_json::from_slice(&raw).map_err(|_| "Invalid installation record.")?;
    if !safe_install(&install) {
        return Err("Invalid installation record.".into());
    }
    let release = dir.join("releases").join(&install.version);
    no_symlinks(&release.join("compose.yml"))?;
    Ok((install, release))
}

fn safe_install(install: &Install) -> bool {
    install.id.len() == 32
        && install.id.bytes().all(|byte| byte.is_ascii_hexdigit())
        && install.project == format!("runbook-{}", install.id)
        && install.networks.is_none_or(networks::NetworkPlan::valid)
        && install
            .port
            .is_none_or(|port| port >= 1024 && install.origin == origin(None, Some(port)))
        && install.version.split('.').count() == 3
        && install
            .version
            .split('.')
            .all(|part| !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_digit()))
}

fn owner_email(address: Option<String>, non_interactive: bool) -> Result<String, String> {
    let address = match address {
        Some(address) => address,
        None if non_interactive => {
            return Err("Pass --owner-email for unattended installation.".into());
        }
        None => {
            let mut tty = File::options()
                .read(true)
                .write(true)
                .open("/dev/tty")
                .map_err(|_| "Pass --owner-email or run with a controlling terminal.")?;
            tty.write_all(b"First owner's email: ")
                .map_err(|_| "Cannot prompt for the owner's email.")?;
            let mut address = String::new();
            BufReader::new(tty)
                .read_line(&mut address)
                .map_err(|_| "Cannot read owner email.")?;
            address
        }
    };
    runbook_core::directory::email_key(&address)
        .map_err(|_| "Enter a valid owner email address.".into())
}

#[cfg(test)]
mod tests {
    #[test]
    fn dns_preflight_only_requires_resolution() {
        // A resolvable name need not map to an address assigned to an uplink.
        assert!(super::dns("localhost").is_ok());
    }

    use super::*;

    pub(super) fn fixture() -> (Images, Install, Host) {
        let images = Images {
            version: "0.3.1".into(),
            core: "example/core".into(),
            runner: "example/runner".into(),
            sandbox: "example/sandbox".into(),
            functions: vec![],
        };
        let install = Install {
            id: "example".into(),
            project: "runbook-example".into(),
            version: images.version.clone(),
            origin: "http://localhost:8080".into(),
            port: None,
            owner_email: "owner@example.test".into(),
            networks: Some(networks::NetworkPlan {
                runner: [10, 87, 42],
                ingress: [10, 87, 43],
                core_db: Some([10, 87, 44]),
                edge: Some([10, 87, 45]),
                runner_egress: Some([10, 87, 46]),
            }),
            secrets_staged: false,
            last_verified_backup: None,
            recovery_backup: None,
            extra: Default::default(),
        };
        let host = Host {
            socket_gid: 123,
            uid: 1000,
            gid: 1000,
        };
        (images, install, host)
    }

    #[test]
    fn lifecycle_uses_the_recorded_cli_for_any_version_mismatch() {
        let (_, install, _) = fixture();
        let release = Path::new("/data/releases/0.3.1");
        assert_eq!(dispatch_cli(Some("0.3.1"), &install, release), None);
        for version in [Some("0.3.0"), Some("0.3.2"), None] {
            assert_eq!(
                dispatch_cli(version, &install, release),
                Some(release.join("runbook"))
            );
        }
    }

    #[test]
    fn installation_record_keeps_the_v1_wire_fields_and_their_meanings() {
        let record = json!({
            "id": "1234567890abcdef1234567890abcdef",
            "project": "runbook-1234567890abcdef1234567890abcdef",
            "origin": "http://localhost:8080",
            "owner_email": "owner@example.test",
            "version": "0.3.1",
            "networks": {"runner": [10, 87, 42], "ingress": [10, 87, 43]},
            "secrets_staged": true,
            "last_verified_backup": "newest-verified",
            "recovery_backup": "required-restore",
            "future_field": {"preserve": true}
        });
        let install: Install = serde_json::from_value(record.clone()).unwrap();
        assert!(safe_install(&install));
        assert_eq!(install.version, "0.3.1");
        assert_eq!(install.project, "runbook-1234567890abcdef1234567890abcdef");
        assert_eq!(
            install.last_verified_backup.as_deref(),
            Some("newest-verified")
        );
        assert_eq!(install.recovery_backup.as_deref(), Some("required-restore"));
        assert!(install.secrets_staged);
        let saved = serde_json::to_value(install).unwrap();
        for (key, value) in record.as_object().unwrap() {
            assert_eq!(&saved[key], value, "{key}");
        }
    }

    #[test]
    fn release_manifest_accepts_a_variable_pinned_catalog_size() {
        let image = format!("example/image@sha256:{}", "a".repeat(64));
        let bundle = json!({
            "version": "0.3.2", "core": image, "runner": image, "sandbox": image,
            "functions": [{"image": image}],
        });
        assert_eq!(
            Images::parse(&bundle.to_string()).unwrap().functions.len(),
            1
        );
    }

    #[test]
    fn loopback_port_is_persisted_and_inherited_but_cannot_change() {
        let (_, mut install, _) = fixture();
        let mut args = InstallArgs {
            domain: None,
            data_dir: None,
            port: None,
        };
        let raw = serde_json::to_value(&install).unwrap();
        assert!(raw.get("port").is_none());
        let legacy: Install = serde_json::from_value(raw).unwrap();
        assert_eq!(
            resolve_ingress(&args, Some(&legacy)),
            Ok((None, Some(8080)))
        );

        install.port = Some(18080);
        install.origin = "http://localhost:18080".into();
        let raw = serde_json::to_value(&install).unwrap();
        assert_eq!(raw["port"], 18080);
        let saved: Install = serde_json::from_value(raw).unwrap();
        assert_eq!(
            resolve_ingress(&args, Some(&saved)),
            Ok((None, Some(18080)))
        );
        args.port = Some(8080);
        assert!(
            resolve_ingress(&args, Some(&saved))
                .unwrap_err()
                .contains("http://localhost:18080")
        );
    }

    #[test]
    fn rendered_compose_has_only_the_selected_ingress() {
        let (images, mut install, host) = fixture();
        install.port = Some(18080);
        install.origin = "http://localhost:18080".into();
        let bundle = Bundle {
            version: 1,
            images,
            compose: COMPOSE.into(),
            caddy_service: CADDY_SERVICE.into(),
            caddyfile: CADDYFILE.into(),
            init_role: INIT_ROLE.into(),
        };
        for domain in [None, Some("runbook.example.test")] {
            let rendered = render(&bundle, &install, &host, domain);
            assert!(rendered.contains("10.87.42.10:8092"));
            assert!(rendered.contains("http://localhost:18080"));
            assert!(rendered.contains("10.87.42.0/24"));
            assert!(rendered.contains("10.87.43.0/24"));
            assert!(rendered.contains("10.87.44.0/24"));
            assert!(rendered.contains("10.87.45.0/24"));
            assert!(rendered.contains("10.87.46.0/24"));
            if domain.is_some() {
                assert!(rendered.contains("ipv4_address: 10.87.43.10"));
            }
            assert!(rendered.contains("group_add: [\"123\"]"));
            assert_eq!(rendered.contains("127.0.0.1:18080:8080"), domain.is_none());
            assert_eq!(rendered.contains("443:443"), domain.is_some());
            assert!(!rendered.contains("@PROJECT@"));
            if std::env::var_os("RUNBOOK_TEST_COMPOSE").is_some() {
                let dir = tempfile::tempdir().unwrap();
                let release = dir.path().join("releases/fixture");
                fs::create_dir_all(&release).unwrap();
                let secrets = dir.path().join("secrets");
                fs::create_dir(&secrets).unwrap();
                for role in [
                    "postgres",
                    "server",
                    "runner-postgres",
                    "migrate",
                    "api",
                    "worker",
                    "sandbox-ctl",
                    "gateway",
                    "vault",
                    "anthropic",
                ] {
                    fs::write(secrets.join(format!("{role}.env")), "").unwrap();
                }
                fs::write(release.join("compose.yml"), rendered).unwrap();
                let result = Command::new("docker")
                    .args(["compose", "-f"])
                    .arg(release.join("compose.yml"))
                    .args(["config", "--quiet"])
                    .stdin(std::process::Stdio::null())
                    .output()
                    .unwrap();
                assert!(
                    result.status.success(),
                    "{}",
                    String::from_utf8_lossy(&result.stderr)
                );
            }
        }
    }
}
