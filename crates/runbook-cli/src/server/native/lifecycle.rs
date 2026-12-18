use super::*;
use sha2::{Digest, Sha256};
use std::{collections::BTreeMap, io::Read, os::unix::fs::PermissionsExt, process::Stdio};

const DATABASES: &[(&str, &str)] = &[
    ("postgres", "core.dump"),
    ("runner-postgres", "runner.dump"),
];
const SNAPSHOT: &[&str] = &["config", "secrets", "release", "install.json"];
const UPDATE_LOCK_FD: &str = "RUNBOOK_UPDATE_LOCK_FD";

#[derive(Deserialize, Serialize)]
struct Backup {
    id: String,
    install: Install,
    files: BTreeMap<String, String>,
}

fn interfaces(cli: &Path) -> Result<Interfaces, String> {
    no_symlinks(cli)?;
    let result = output(
        Command::new(cli).args(["server", "__interfaces", "--json"]),
        "The selected CLI does not advertise compatible server interfaces.",
    )?;
    serde_json::from_slice(&result.stdout)
        .map_err(|_| "The selected CLI advertised invalid server interfaces.".into())
}

fn common_version(supported: &[u32], offered: &[u32]) -> Option<u32> {
    supported
        .iter()
        .copied()
        .filter(|v| offered.contains(v))
        .max()
}

fn update_interface(cli: &Path, from: &str, to: &str) -> Result<u32, String> {
    interfaces(cli)
        .ok()
        .and_then(|offered| {
            common_version(BUNDLE_INTERFACES, &offered.bundle)?;
            common_version(UPDATE_INTERFACES, &offered.update)
        })
        .ok_or_else(|| format!(
            "Release {to} cannot be updated from {from} with this CLI. Use the intermediate release listed in the upgrade notes before installing release {to}."
        ))
}

pub(super) fn read_bundle(cli: &Path, release: &str) -> Result<Bundle, String> {
    no_symlinks(cli)?;
    // Bundle v1 uses the original command spelling. The selected version
    // must agree with the envelope as well as the release's image manifest.
    let offered = interfaces(cli)?;
    let version = common_version(BUNDLE_INTERFACES, &offered.bundle)
        .ok_or("The cached CLI has no compatible release asset interface.")?;
    let command = if version == 1 {
        "__bundle".into()
    } else {
        format!("__bundle-v{version}")
    };
    let result = output(
        Command::new(cli).args(["server", &command]),
        "Cannot read the selected CLI release assets.",
    )?;
    decode_bundle(&result.stdout, version, release)
}

fn decode_bundle(raw: &[u8], version: u32, release: &str) -> Result<Bundle, String> {
    let bundle: Bundle = serde_json::from_slice(raw).map_err(|_| "Invalid CLI release assets.")?;
    if bundle.version != version {
        return Err("The selected CLI returned an unexpected bundle interface version.".into());
    }
    if bundle.images.version != release {
        return Err("The selected CLI embeds a different release.".into());
    }
    Ok(bundle)
}

fn release_number(value: &str) -> Result<[u32; 3], String> {
    let values: Result<Vec<u32>, _> = value.split('.').map(str::parse).collect();
    values
        .ok()
        .and_then(|parts| parts.try_into().ok())
        .filter(|parts: &[u32; 3]| format!("{}.{}.{}", parts[0], parts[1], parts[2]) == value)
        .ok_or_else(|| "Specify a release as X.Y.Z.".into())
}

fn root(data_dir: Option<PathBuf>) -> Result<PathBuf, String> {
    let dir = absolute_dir(&InstallArgs {
        data_dir,
        domain: None,
        port: None,
    })?;
    private_dir(&dir, unsafe { libc::geteuid() })?;
    Ok(dir)
}

fn download(dir: &Path, to: &str) -> Result<PathBuf, String> {
    let mut child = Command::new("sh")
        .arg("-s")
        .env("RUNBOOK_VERSION", to)
        .env("RUNBOOK_INSTALL_DIR", dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .map_err(|_| "Cannot run the release installer.")?;
    let written = child
        .stdin
        .take()
        .expect("piped stdin")
        .write_all(INSTALL_SCRIPT.as_bytes());
    let succeeded = child.wait().is_ok_and(|status| status.success());
    if written.is_err() || !succeeded {
        return Err(format!(
            "Could not download and verify release {to}. Check registry or release access."
        ));
    }
    Ok(dir.join("runbook"))
}

fn running_project(install: &Install) -> Result<String, String> {
    let project = format!("label=com.docker.compose.project={}", install.project);
    let containers = output(
        docker().args([
            "ps",
            "--filter",
            &project,
            "--format",
            r#"{{.ID}} {{.Label "com.docker.compose.service"}}"#,
        ]),
        "Could not list running installation containers.",
    )?;
    String::from_utf8(containers.stdout)
        .map_err(|_| "Invalid running installation container list.".into())
}

pub(super) fn ensure_project_stopped(install: &Install) -> Result<(), String> {
    if !running_project(install)?.trim().is_empty() {
        return Err(
            "Stop the project with runbook server uninstall without --purge, then retry.".into(),
        );
    }
    Ok(())
}

pub(super) fn remove_project(install: &Install, release: &Path) -> Result<(), String> {
    output(
        compose(install, release).args(["down", "--remove-orphans"]),
        "Could not remove the installation containers or networks.",
    )?;
    Ok(())
}

fn writers(containers: &str) -> Vec<&str> {
    containers
        .lines()
        .filter_map(|line| {
            let (id, service) = line.split_once(' ').unwrap_or((line, ""));
            (!DATABASES.iter().any(|(db, _)| service == *db)).then_some(id)
        })
        .collect()
}

fn ensure_quiesced(containers: &str) -> Result<(), String> {
    if !writers(containers).is_empty() {
        return Err(
            "Stop the serving stack and one-off jobs before running update migrations.".into(),
        );
    }
    Ok(())
}

fn stop(install: &Install) -> Result<(), String> {
    // Stop all non-database services in this project, including one-off jobs.
    let containers = running_project(install)?;
    let stopped = writers(&containers);
    if !stopped.is_empty() {
        // Each container's own stop grace applies, so the runner's worker,
        // sandbox controller and gateway can drain (compose.yml).
        output(
            docker().arg("stop").args(stopped),
            "Could not stop ingress and the serving stack.",
        )?;
    }
    Ok(())
}

fn databases(install: &Install, release: &Path) -> Result<(), String> {
    output(
        compose(install, release).args([
            "up",
            "-d",
            "--wait",
            "--wait-timeout",
            "120",
            "postgres",
            "runner-postgres",
        ]),
        "Could not start the two databases.",
    )?;
    Ok(())
}

fn dump(install: &Install, release: &Path, service: &str, path: &Path) -> Result<(), String> {
    let file = File::options()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(path)
        .map_err(|_| "Cannot create the database dump.")?;
    let result = compose(install, release)
        .args([
            "exec",
            "-T",
            service,
            "sh",
            "-ec",
            r#"exec pg_dump --format=custom --create -U "$POSTGRES_USER" -d "$POSTGRES_DB""#,
        ])
        .stdin(Stdio::null())
        .stdout(
            file.try_clone()
                .map_err(|_| "Cannot open the dump stream.")?,
        )
        .stderr(Stdio::null())
        .status();
    if !result.is_ok_and(|status| status.success()) {
        return Err(format!("The {service} database dump failed."));
    }
    file.sync_all()
        .map_err(|_| "Could not sync the database dump.")?;
    if file
        .metadata()
        .map_err(|_| "Cannot inspect the dump.")?
        .len()
        == 0
    {
        return Err(format!("The {service} database dump is empty."));
    }
    output(
        compose(install, release)
            .args(["exec", "-T", service, "pg_restore", "-f", "/dev/null"])
            .stdin(File::open(path).map_err(|_| "Cannot read the dump.")?),
        "A database dump could not be read back in full.",
    )?;
    Ok(())
}

fn copy(src: &Path, dest: &Path) -> Result<(), String> {
    no_symlinks(src)?;
    no_symlinks(dest)?;
    let metadata = src
        .metadata()
        .map_err(|_| "Cannot inspect a backup file.")?;
    if metadata.is_dir() {
        private_dir(dest, unsafe { libc::geteuid() })?;
        for entry in src.read_dir().map_err(|_| "Cannot list backup files.")? {
            let entry = entry.map_err(|_| "Cannot list a backup file.")?;
            copy(&entry.path(), &dest.join(entry.file_name()))?;
        }
    } else if metadata.is_file() {
        let mut input = File::open(src).map_err(|_| "Cannot read a backup file.")?;
        let parent = dest.parent().expect("absolute backup path");
        let mut staged =
            tempfile::NamedTempFile::new_in(parent).map_err(|_| "Cannot stage a backup file.")?;
        std::io::copy(&mut input, &mut staged).map_err(|_| "Cannot copy a backup file.")?;
        staged
            .as_file()
            .set_permissions(fs::Permissions::from_mode(
                if metadata.mode() & 0o100 == 0 {
                    0o600
                } else {
                    0o700
                },
            ))
            .map_err(|_| "Cannot set private backup permissions.")?;
        staged
            .as_file()
            .sync_all()
            .map_err(|_| "Cannot sync a backup file.")?;
        staged
            .persist(dest)
            .map_err(|_| "Cannot save a backup file.")?;
        File::open(parent)
            .and_then(|file| file.sync_all())
            .map_err(|_| "Cannot sync the backup directory.")?;
    } else {
        return Err("A backup contains a special file.".into());
    }
    Ok(())
}

// Record each completed rename in memory so an error during a later swap
// rolls back the earlier ones as well.
fn swap_directory(
    staged: &Path,
    dest: &Path,
    previous: &Path,
    swaps: &mut Vec<(PathBuf, Option<PathBuf>)>,
) -> Result<(), String> {
    no_symlinks(dest)?;
    let old = if dest.exists() {
        fs::rename(dest, previous).map_err(|_| "Cannot set aside the previous directory.")?;
        Some(previous.to_owned())
    } else {
        None
    };
    swaps.push((dest.to_owned(), old));
    fs::rename(staged, dest).map_err(|_| "Cannot install the restored directory.")?;
    sync_parent(dest)
}

fn sync_parent(path: &Path) -> Result<(), String> {
    File::open(path.parent().expect("absolute restore path"))
        .and_then(|file| file.sync_all())
        .map_err(|_| "Cannot sync the restored directory.".into())
}

fn undo_swaps(swaps: Vec<(PathBuf, Option<PathBuf>)>) -> Result<(), String> {
    let mut result = Ok(());
    for (dest, previous) in swaps.into_iter().rev() {
        let undo = || -> Result<(), String> {
            if dest.exists() {
                fs::remove_dir_all(&dest).map_err(|_| "Cannot remove the restored directory.")?;
            }
            if let Some(previous) = previous {
                fs::rename(previous, &dest)
                    .map_err(|_| "Cannot recover the previous directory.")?;
            }
            sync_parent(&dest)
        };
        result = result.and(undo());
    }
    result
}

pub(super) fn sweep_staging(dir: &Path) {
    for (parent, prefixes) in [
        (dir.to_owned(), &[".restore-", ".download-"][..]),
        (dir.join("backups"), &[".backup-"][..]),
    ] {
        if let Err(error) = sweep_staging_parent(&parent, prefixes) {
            eprintln!(
                "Warning: could not sweep staging under {}: {error}",
                parent.display()
            );
        }
    }
}

fn sweep_staging_parent(parent: &Path, prefixes: &[&str]) -> Result<(), String> {
    no_symlinks(parent)?;
    if !parent.exists() {
        return Ok(());
    }
    for entry in fs::read_dir(parent).map_err(|error| error.to_string())? {
        let cleanup = || -> Result<(), std::io::Error> {
            let entry = entry?;
            let name = entry.file_name();
            let name = name.to_string_lossy();
            if !prefixes.iter().any(|prefix| name.starts_with(prefix))
                || !entry.file_type()?.is_dir()
            {
                return Ok(());
            }
            // An interrupted restore can still hold the only copies of the
            // previous files, even if moving its stage out of the way failed.
            if name.starts_with(".restore-") {
                for member in entry.path().read_dir()? {
                    if member?
                        .file_name()
                        .to_string_lossy()
                        .starts_with("previous-")
                    {
                        eprintln!(
                            "Warning: restore staging {} contains previous installation files.",
                            entry.path().display()
                        );
                        return Ok(());
                    }
                }
            }
            if let Err(error) = fs::remove_dir_all(entry.path()) {
                eprintln!(
                    "Warning: could not remove stale staging {}: {error}",
                    entry.path().display()
                );
            }
            Ok(())
        };
        if let Err(error) = cleanup() {
            eprintln!(
                "Warning: could not inspect staging under {}: {error}",
                parent.display()
            );
        }
    }
    Ok(())
}

fn checksums(root: &Path) -> Result<BTreeMap<String, String>, String> {
    fn scan(root: &Path, path: &Path, found: &mut BTreeMap<String, String>) -> Result<(), String> {
        no_symlinks(path)?;
        let metadata = path.metadata().map_err(|_| "A backup file is missing.")?;
        if metadata.is_dir() {
            for entry in path.read_dir().map_err(|_| "Cannot list the backup.")? {
                scan(
                    root,
                    &entry.map_err(|_| "Cannot list the backup.")?.path(),
                    found,
                )?;
            }
        } else if metadata.is_file() {
            let name = path
                .strip_prefix(root)
                .expect("backup member")
                .to_str()
                .ok_or("Backup paths must be UTF-8.")?;
            let mut reader =
                BufReader::new(File::open(path).map_err(|_| "Cannot read backup data.")?);
            let mut hash = Sha256::new();
            let mut bytes = [0u8; 65536];
            loop {
                let count = reader
                    .read(&mut bytes)
                    .map_err(|_| "Cannot read backup data.")?;
                if count == 0 {
                    break;
                }
                hash.update(&bytes[..count]);
            }
            found.insert(name.into(), format!("{:x}", hash.finalize()));
        } else {
            return Err("A backup contains a special file.".into());
        }
        Ok(())
    }
    let mut files = BTreeMap::new();
    for name in SNAPSHOT
        .iter()
        .copied()
        .chain(DATABASES.iter().map(|(_, name)| *name))
    {
        scan(root, &root.join(name), &mut files)?;
    }
    Ok(files)
}

fn backup(dir: &Path, install: &Install, release: &Path) -> Result<String, String> {
    let backups = dir.join("backups");
    private_dir(&backups, unsafe { libc::geteuid() })?;
    let stage = tempfile::Builder::new()
        .prefix(".backup-")
        .tempdir_in(&backups)
        .map_err(|_| "Cannot stage the backup.")?;
    let id = format!(
        "{}-{}",
        chrono::Utc::now().format("%Y%m%dT%H%M%SZ"),
        &format!("{:x}", Sha256::digest(crate::enrollment::random()?))[..12]
    );
    for (service, file) in DATABASES {
        dump(install, release, service, &stage.path().join(file))?;
    }
    for name in ["config", "secrets", "install.json"] {
        copy(&dir.join(name), &stage.path().join(name))?;
    }
    copy(release, &stage.path().join("release"))?;
    let manifest = Backup {
        id: id.clone(),
        install: install.clone(),
        files: checksums(stage.path())?,
    };
    private_write(
        &stage.path().join("backup.json"),
        &serde_json::to_vec(&manifest).map_err(|_| "Cannot encode backup record.")?,
    )?;
    let dest = backups.join(&id);
    if dest.exists() {
        return Err("A backup already uses this ID.".into());
    }
    fs::rename(stage.path(), dest).map_err(|_| "Cannot publish the verified backup.")?;
    File::open(backups)
        .and_then(|file| file.sync_all())
        .map_err(|_| "Cannot sync the backups directory.")?;
    Ok(id)
}

fn target_update(
    lock: &File,
    cli: &Path,
    dir: &Path,
    version: &str,
    interface: u32,
    backup: Option<&str>,
) -> Result<(), String> {
    no_symlinks(cli)?;
    let mut command = Command::new(cli);
    command
        .args(["server", &format!("__update-v{interface}"), "--data-dir"])
        .arg(dir)
        .args(["--to", version])
        .stdin(Stdio::null());
    if let Some(id) = backup {
        command.args(["--backup", id]);
    }
    share_lock(&mut command, lock, UPDATE_LOCK_FD);
    if !command.status().is_ok_and(|status| status.success()) {
        return Err(format!(
            "Release {version} could not complete the update phase."
        ));
    }
    Ok(())
}

pub(super) fn share_lock(command: &mut Command, lock: &File, variable: &str) {
    let lock_fd = lock.as_raw_fd();
    command.env(variable, lock_fd.to_string());
    // The child shares the parent's open file description, so an interrupted
    // parent cannot release the installation lock while its child is running.
    unsafe {
        command.pre_exec(move || {
            if libc::fcntl(lock_fd, libc::F_SETFD, 0) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

fn run_update(
    prepare: impl FnOnce() -> Result<(), String>,
    backup: impl FnOnce() -> Result<String, String>,
    activate: impl FnOnce(&str) -> Result<(), String>,
    recover: impl FnOnce(String) -> Result<String, String>,
) -> Result<String, String> {
    prepare()?;
    let result = backup().and_then(|id| {
        activate(&id)?;
        Ok(id)
    });
    result.or_else(recover)
}

pub(crate) fn update(to: String, data_dir: Option<PathBuf>) -> Result<(), String> {
    let dir = root(data_dir)?;
    let guard = lifecycle_lock(&dir)?;
    sweep_staging(&dir);
    let (mut install, previous) = recorded(&dir)?;
    if install.recovery_backup.is_some() {
        return Err("Restore the installation before updating.".into());
    }
    if release_number(&to)? <= release_number(&install.version)? {
        return Err("Choose a release newer than the installed release.".into());
    }
    let download_dir = tempfile::Builder::new()
        .prefix(".download-")
        .tempdir_in(&dir)
        .map_err(|_| "Cannot create the private release download directory.")?;
    let cli = download(download_dir.path(), &to)?;
    let interface = update_interface(&cli, &install.version, &to)?;
    let (host, plan) = preflight(&InstallArgs {
        data_dir: Some(dir.clone()),
        domain: None,
        port: None,
    })?;
    reconcile_networks(
        &dir,
        &mut install,
        &previous,
        &host,
        &Bundle::embedded()?,
        plan,
    )?;
    let target = dir.join("releases").join(&to);
    let backup_id = run_update(
        || target_update(&guard, &cli, &dir, &to, interface, None),
        || {
            stop(&install)?;
            databases(&install, &previous)?;
            let id = backup(&dir, &install, &previous)?;
            let mut saved = install.clone();
            saved.last_verified_backup = Some(id.clone());
            save_install(&dir, &saved)?;
            Ok(id)
        },
        |id| {
            target_update(
                &guard,
                &target.join("runbook"),
                &dir,
                &to,
                interface,
                Some(id),
            )?;
            let (saved, _) = recorded(&dir)?;
            if saved.version != to
                || saved.last_verified_backup.as_deref() != Some(id)
                || saved.recovery_backup.is_some()
            {
                return Err("The target CLI did not commit the new release.".into());
            }
            Ok(())
        },
        |error| {
            let (saved, _) = recorded(&dir).map_err(|read_error| {
                format!("{error} Could not determine the update state: {read_error}")
            })?;
            if let Some(id) = saved.recovery_backup {
                let _ = stop(&install);
                return Err(format!(
                    "{error}\nRestore both databases with runbook server restore --backup {id} --data-dir {}",
                    shell_quote(&dir)
                ));
            }
            if saved.version == to {
                // The child may have exited after committing the new release.
                return saved.last_verified_backup.ok_or(error);
            }
            Err(restart_after_error(error, &guard, &saved, &dir, &previous))
        },
    )?;
    println!("Updated to {to}. Verified backup {backup_id}.");
    Ok(())
}

// Version 1 is invoked only by the lifecycle command while it holds the
// installation lock. The optional backup ID selects activation of staged assets.
pub(crate) fn update_v1(
    data_dir: PathBuf,
    version: &str,
    backup_id: Option<&str>,
) -> Result<(), String> {
    let dir = root(Some(data_dir))?;
    inherited_lock(&dir, UPDATE_LOCK_FD)?;
    let (current, _) = recorded(&dir)?;
    let bundle = Bundle::embedded()?;
    if bundle.images.version != version
        || release_number(version)? <= release_number(&current.version)?
        || current.recovery_backup.is_some()
    {
        return Err("The target CLI does not match a valid pending update.".into());
    }
    let mut next = current.clone();
    next.version = version.into();
    let target = dir.join("releases").join(version);
    let Some(id) = backup_id else {
        read_plan(&dir)?;
        let (host, plan) = preflight(&InstallArgs {
            data_dir: Some(dir),
            domain: next.origin.strip_prefix("https://").map(str::to_owned),
            port: next.port,
        })?;
        if next.networks != Some(plan) {
            return Err(
                "Prepare the recorded network plan with the installed CLI before updating.".into(),
            );
        }
        let cli = env::current_exe().map_err(|_| "Cannot locate the target CLI.")?;
        stage_release(&next, &target, &host, &bundle, &cli)?;
        output(
            compose(&next, &target).args(["config", "--quiet"]),
            "The target release cannot use this installation's Compose configuration.",
        )?;
        return bundle.images.pull(next.origin.starts_with("https://"));
    };
    if current.last_verified_backup.as_deref() != Some(id) {
        return Err("The update needs the verified backup recorded by its caller.".into());
    }
    no_symlinks(&target.join("compose.yml"))?;
    read_plan(&dir)?;
    networks::preflight(Some(&current), |_| {
        Err("The network plan changed before activation. Retry the update.".into())
    })?;
    ensure_quiesced(&running_project(&current)?)?;
    migrate_core(
        &dir,
        current,
        id,
        compose(&next, &target).args(["run", "--rm", "-T", "--no-deps", "server", "migrate"]),
    )?;
    output(
        compose(&next, &target).args(["run", "--rm", "-T", "--no-deps", "runner-migrate"]),
        "Runner database migration failed.",
    )?;
    start_stack(&next, &dir, &target, &bundle.images)?;
    save_install(&dir, &next)
}

fn migrate_core(
    dir: &Path,
    mut current: Install,
    id: &str,
    command: &mut Command,
) -> Result<(), String> {
    current.recovery_backup = Some(id.into());
    save_install(dir, &current)?;
    let mut child = match command
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    {
        Ok(child) => child,
        Err(_) => {
            // No migration process launched. The caller can restart the previous stack.
            current.recovery_backup = None;
            save_install(dir, &current)?;
            return Err("Could not launch the core database migration.".into());
        }
    };
    // An unsuccessful command can have applied changes. Keep the marker.
    if !child.wait().is_ok_and(|status| status.success()) {
        return Err("Core database migration failed.".into());
    }
    Ok(())
}

pub(super) fn inherited_lock(dir: &Path, variable: &str) -> Result<i32, String> {
    let error = "The command requires the inherited installation lock.";
    let fd = env::var(variable)
        .ok()
        .and_then(|value| value.parse::<i32>().ok())
        .filter(|fd| *fd >= 3)
        .ok_or(error)?;
    let lock = dir.join("install.lock");
    no_symlinks(&lock)?;
    let expected = fs::metadata(lock).map_err(|_| error)?;
    let inherited = fs::metadata(format!("/proc/self/fd/{fd}")).map_err(|_| error)?;
    if !inherited.is_file()
        || (inherited.dev(), inherited.ino()) != (expected.dev(), expected.ino())
        // SAFETY: flock takes a file descriptor and does not assume ownership.
        || unsafe { libc::flock(fd, libc::LOCK_EX | libc::LOCK_NB) } != 0
    {
        return Err(error.into());
    }
    // Subsequent subprocesses should inherit the lock only when requested.
    if unsafe { libc::fcntl(fd, libc::F_SETFD, libc::FD_CLOEXEC) } == -1 {
        return Err(error.into());
    }
    Ok(fd)
}

pub(crate) fn restart_v1(data_dir: PathBuf) -> Result<(), String> {
    let dir = root(Some(data_dir))?;
    inherited_lock(&dir, UPDATE_LOCK_FD)?;
    let (install, release) = recorded(&dir)?;
    if install.recovery_backup.is_some() || running_release() != Some(&install.version) {
        return Err("The installed release cannot restart in its current state.".into());
    }
    restart(&install, &dir, &release)
}

fn restart(install: &Install, dir: &Path, release: &Path) -> Result<(), String> {
    let bundle = Bundle::embedded()?;
    if bundle.images.version != install.version {
        return Err("The restart CLI does not match the installed release.".into());
    }
    start_stack(install, dir, release, &bundle.images)
}

fn restart_after_error(
    error: String,
    lock: &File,
    install: &Install,
    dir: &Path,
    release: &Path,
) -> String {
    let result = if running_release() == Some(&install.version) {
        restart(install, dir, release)
    } else {
        let cli = release.join("runbook");
        read_bundle(&cli, &install.version).and_then(|_| {
            let mut command = Command::new(cli);
            command
                .args(["server", "__restart-v1", "--data-dir"])
                .arg(dir);
            share_lock(&mut command, lock, UPDATE_LOCK_FD);
            output(&mut command, "Could not restart the previous release.").map(|_| ())
        })
    };
    if result.is_ok() {
        format!("{error} The previous release was restarted.")
    } else {
        format!("{error} Use server up to restart the previous release.")
    }
}

fn shell_quote(path: &Path) -> String {
    format!("'{}'", path.to_string_lossy().replace('\'', "'\\''"))
}

fn backup_record(dir: &Path, id: &str) -> Result<(PathBuf, Backup), String> {
    if id.is_empty() || id.len() > 64 || !id.bytes().all(|b| b.is_ascii_alphanumeric() || b == b'-')
    {
        return Err("Invalid backup ID.".into());
    }
    let backup = dir.join("backups").join(id);
    let location = backup.join("backup.json");
    no_symlinks(&location)?;
    let manifest: Backup =
        serde_json::from_slice(&fs::read(location).map_err(|_| "Cannot read the named backup.")?)
            .map_err(|_| "Invalid backup record.")?;
    if manifest.id != id
        || !safe_install(&manifest.install)
        || manifest.files != checksums(&backup)?
    {
        return Err("The named backup failed verification.".into());
    }
    Ok((backup, manifest))
}

fn confirm_restore(install: &Install, confirm: Option<&str>) -> Result<bool, String> {
    let healthy = install.recovery_backup.is_none();
    if (healthy || confirm.is_some()) && confirm != Some(&install.id) {
        return Err(format!(
            "Use --confirm-install {} to overwrite this installation's data.",
            install.id
        ));
    }
    Ok(healthy)
}

pub(crate) fn restore(
    id: String,
    data_dir: Option<PathBuf>,
    confirm: Option<&str>,
) -> Result<(), String> {
    let dir = root(data_dir)?;
    let guard = lifecycle_lock(&dir)?;
    sweep_staging(&dir);
    let (backup_path, manifest) = backup_record(&dir, &id)?;
    if running_release() == Some(&manifest.install.version) {
        return restore_backup(&dir, &guard, &id, confirm, &backup_path, manifest);
    }

    // Execute a private copy: the backup is immutable, and restore may swap
    // the installed CLI while the worker runs.
    let staging = tempfile::Builder::new()
        .prefix(".download-")
        .tempdir_in(&dir)
        .map_err(|_| "Cannot stage the restore CLI.")?;
    let cli = staging.path().join("runbook");
    copy(&backup_path.join("release/runbook"), &cli)?;
    read_bundle(&cli, &manifest.install.version)?;
    let mut command = Command::new(&cli);
    command
        .args(["server", "__restore-v1", "--data-dir"])
        .arg(&dir)
        .args(["--backup", &id]);
    if let Some(confirm) = confirm {
        command.args(["--confirm-install", confirm]);
    }
    share_lock(&mut command, &guard, UPDATE_LOCK_FD);
    if !command.status().is_ok_and(|status| status.success()) {
        return Err(format!(
            "Release {} could not restore backup {id}.",
            manifest.install.version
        ));
    }
    Ok(())
}

pub(crate) fn restore_v1(
    id: String,
    data_dir: PathBuf,
    confirm: Option<&str>,
) -> Result<(), String> {
    let dir = root(Some(data_dir))?;
    let fd = inherited_lock(&dir, UPDATE_LOCK_FD)?;
    // SAFETY: the worker owns the descriptor shared with the parent.
    let guard = unsafe { File::from_raw_fd(fd) };
    let (backup_path, manifest) = backup_record(&dir, &id)?;
    if running_release() != Some(&manifest.install.version) {
        return Err("The restore CLI does not match the verified backup release.".into());
    }
    restore_backup(&dir, &guard, &id, confirm, &backup_path, manifest)
}

fn restore_backup(
    dir: &Path,
    guard: &File,
    id: &str,
    confirm: Option<&str>,
    backup_path: &Path,
    mut manifest: Backup,
) -> Result<(), String> {
    let install = &mut manifest.install;
    let current = if dir.join("install.json").exists() {
        let (current, active_release) = recorded(dir)?;
        if current.id != install.id {
            return Err("The backup belongs to a different installation.".into());
        }
        let safety_backup = confirm_restore(&current, confirm)?;
        Some((current, active_release, safety_backup))
    } else {
        if dir.join("secrets").exists() {
            return Err("Found secrets without an installation record.".into());
        }
        ensure_project_stopped(install)?;
        None
    };

    // The backup may have been taken before subnet selection or on a
    // different host. Check routes and Docker IPAM before touching either DB.
    let domain = install.origin.strip_prefix("https://");
    let host = preflight_host(dir, domain, install.port, current.is_none())?;
    install.networks = Some(networks::preflight(Some(install), |_| Ok(()))?);
    let bundle = Bundle::embedded()?;

    let stage = tempfile::Builder::new()
        .prefix(".restore-")
        .tempdir_in(dir)
        .map_err(|_| "Cannot stage the restored installation.")?;
    let release = dir.join("releases").join(&install.version);
    private_dir(release.parent().expect("release directory"), unsafe {
        libc::geteuid()
    })?;
    for name in ["release", "config", "secrets"] {
        copy(&backup_path.join(name), &stage.path().join(name))?;
    }

    private_write(
        &stage.path().join("release/compose.yml"),
        render(
            &bundle,
            install,
            &host,
            install.origin.strip_prefix("https://"),
        )
        .as_bytes(),
    )?;

    let mut recovery = current
        .as_ref()
        .map_or_else(|| install.clone(), |(saved, _, _)| saved.clone());
    let recovery_backup = if let Some((current, active, safety_backup)) = &current {
        let quiesce = || {
            stop(current)?;
            let id = if *safety_backup {
                databases(current, active)?;
                backup(dir, current, active)?
            } else {
                current.recovery_backup.clone().expect("pending recovery")
            };
            remove_project(current, active)?;
            Ok(id)
        };
        match quiesce() {
            Ok(backup) => backup,
            Err(error) if *safety_backup => {
                return Err(restart_after_error(error, guard, current, dir, active));
            }
            Err(error) => return Err(error),
        }
    } else {
        id.to_owned()
    };
    recovery.last_verified_backup = Some(recovery_backup.clone());
    recovery.recovery_backup = Some(recovery_backup.clone());
    if let Err(error) = save_install(dir, &recovery) {
        if let Some((current, active, true)) = &current
            && recorded(dir).is_ok_and(|(saved, _)| saved.recovery_backup.is_none())
        {
            return Err(restart_after_error(error, guard, current, dir, active));
        }
        return Err(error);
    }
    if current
        .as_ref()
        .is_some_and(|(_, _, safety_backup)| *safety_backup)
    {
        println!("Verified safety backup {recovery_backup}.");
    }
    install.last_verified_backup = Some(recovery_backup.clone());
    install.recovery_backup = Some(recovery_backup.clone());
    let mut swaps = Vec::new();
    let mut starting_target = false;
    let result = (|| {
        for (name, dest) in [
            ("config", dir.join("config")),
            ("secrets", dir.join("secrets")),
            ("release", release.clone()),
        ] {
            swap_directory(
                &stage.path().join(name),
                &dest,
                &stage.path().join(format!("previous-{name}")),
                &mut swaps,
            )?;
        }
        save_install(dir, install)?;
        starting_target = true;
        if current.is_none() {
            remove_project(install, &release)?;
        }
        databases(install, &release)?;
        output(
            compose(install, &release).args([
                "run",
                "--rm",
                "-T",
                "--no-deps",
                "runner-migrate",
                "--roles-only",
            ]),
            "Could not recover runner database roles.",
        )?;
        for (service, file) in DATABASES {
            output(
                compose(install, &release)
                    .args([
                        "exec",
                        "-T",
                        service,
                        "sh",
                        "-ec",
                        r#"dropdb --force --if-exists -U "$POSTGRES_USER" "$POSTGRES_DB"
                   exec pg_restore --exit-on-error --create -U "$POSTGRES_USER" -d postgres"#,
                    ])
                    .stdin(
                        File::open(backup_path.join(file))
                            .map_err(|_| "Cannot open the verified database dump.")?,
                    ),
                &format!("Restore of {service} failed."),
            )?;
        }
        output(compose(install, &release).args(["exec","-T","postgres","sh","-ec",
            r#"exec psql -v ON_ERROR_STOP=1 -U "$POSTGRES_USER" -d "$POSTGRES_DB" -c 'DELETE FROM runbook.cli_signin_grant'"#]),
            "Could not revoke restored sign-in links.")?;
        restart(install, dir, &release)?;
        install.recovery_backup = None;
        save_install(dir, install)
    })();
    if let Err(error) = result {
        if starting_target {
            let _ = stop(install);
        }
        let undo = undo_swaps(swaps).and(save_install(dir, &recovery));
        let message =
            format!("{error} Recover with backup {recovery_backup} or retry backup {id}.");
        if let Err(undo_error) = undo {
            let retained = stage.keep();
            let preserved =
                retained.with_file_name(retained.file_name().unwrap().to_string_lossy().replacen(
                    ".restore-",
                    "retained-restore-",
                    1,
                ));
            let retained = if fs::rename(&retained, &preserved).is_ok() {
                preserved
            } else {
                retained
            };
            return Err(format!(
                "{message} {undo_error} Previous files may be in {}.",
                retained.display()
            ));
        }
        return Err(message);
    }
    println!("Restored release {} from backup {id}.", install.version);
    Ok(())
}

fn clean_sandboxes(install: &Install) -> Result<(), String> {
    let filter = format!("label=runbook.install.{}=1", install.id);
    for (list, remove) in [
        (
            &["container", "ls", "-aq"][..],
            &["container", "rm", "-f", "-v"][..],
        ),
        (&["network", "ls", "-q"][..], &["network", "rm"][..]),
        (&["volume", "ls", "-q"][..], &["volume", "rm"][..]),
    ] {
        let found = output(
            docker().args(list).args(["--filter", &filter]),
            "Cannot inspect labeled sandbox resources.",
        )?;
        for id in String::from_utf8_lossy(&found.stdout).split_whitespace() {
            output(
                docker().args(remove).arg(id),
                "Cannot remove an installation sandbox resource.",
            )?;
        }
    }
    Ok(())
}

pub(crate) fn uninstall(data_dir: Option<PathBuf>, confirm: Option<String>) -> Result<(), String> {
    let dir = root(data_dir)?;
    let _lock = lifecycle_lock(&dir)?;
    sweep_staging(&dir);
    let (install, release) = recorded(&dir)?;
    let purge = confirm.is_some();
    if purge && confirm.as_deref() != Some(install.id.as_str()) {
        return Err(format!(
            "Use --purge --confirm-install {} to remove this installation's data.",
            install.id
        ));
    }
    stop(&install)?;
    clean_sandboxes(&install)?;
    if purge {
        output(
            compose(&install, &release).args(["down", "--remove-orphans", "--volumes"]),
            "Could not remove the installation containers, networks or volumes.",
        )?;
        for name in ["config", "secrets", "releases"] {
            let path = dir.join(name);
            no_symlinks(&path)?;
            if path.exists() {
                fs::remove_dir_all(path)
                    .map_err(|_| "Could not remove an installation directory.")?;
            }
        }
        fs::remove_file(dir.join("install.json"))
            .map_err(|_| "Could not remove the installation record.")?;
    } else {
        remove_project(&install, &release)?;
    }
    println!(
        "Named backups are retained at {}. They contain credentials, encryption keys, and database contents.",
        dir.join("backups").display()
    );
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn update_prepares_target_before_stopping_and_restarts_on_pre_migration_failure() {
        use std::cell::RefCell;
        let steps = RefCell::new(Vec::new());
        let result = run_update(
            || {
                steps.borrow_mut().push("stage and pull");
                Ok(())
            },
            || {
                steps.borrow_mut().push("stop and back up");
                Err("backup failed".into())
            },
            |_| panic!("must not activate without a backup"),
            |error| {
                steps.borrow_mut().push("restart");
                Err(format!("{error}; restarted"))
            },
        );
        assert!(result.is_err());
        assert_eq!(
            *steps.borrow(),
            ["stage and pull", "stop and back up", "restart"]
        );

        assert!(
            run_update(
                || Err("pull failed".into()),
                || panic!("must not stop when a pull fails"),
                |_| panic!("must not activate when a pull fails"),
                |_| panic!("must leave the running release alone"),
            )
            .is_err()
        );
    }

    #[test]
    fn update_clears_the_marker_only_when_the_migration_could_not_launch() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        let (_, mut install, _) = super::super::tests::fixture();
        install.last_verified_backup = Some("backup-1".into());
        let recorded = || -> Install {
            serde_json::from_slice(&fs::read(dir.join("install.json")).unwrap()).unwrap()
        };
        assert!(
            migrate_core(
                &dir,
                install.clone(),
                "backup-1",
                &mut Command::new(dir.join("missing"))
            )
            .is_err()
        );
        assert_eq!(recorded().recovery_backup, None);
        assert_eq!(recorded().last_verified_backup.as_deref(), Some("backup-1"));
        assert!(
            migrate_core(
                &dir,
                install,
                "backup-1",
                Command::new("sh").args(["-c", "exit 1"])
            )
            .is_err()
        );
        assert_eq!(recorded().recovery_backup.as_deref(), Some("backup-1"));
    }

    #[test]
    fn restore_requires_confirmation_for_an_existing_install_without_recovery() {
        let (_, mut install, _) = super::super::tests::fixture();
        assert!(confirm_restore(&install, None).is_err());
        assert!(confirm_restore(&install, Some("incorrect")).is_err());
        assert!(confirm_restore(&install, Some(&install.id)).unwrap());
        install.recovery_backup = Some("backup-1".into());
        assert!(!confirm_restore(&install, None).unwrap());
    }

    #[test]
    fn failed_restore_swap_puts_previous_directories_back() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let previous_config = root.join("previous-config");
        let previous_secrets = root.join("previous-secrets");
        let config = root.join("config");
        let secrets = root.join("secrets");
        let staged_config = root.join("restored-config");
        for (path, value) in [
            (&config, "current config"),
            (&secrets, "current secrets"),
            (&staged_config, "backup config"),
        ] {
            fs::create_dir(path).unwrap();
            fs::write(path.join("fixture"), value).unwrap();
        }
        let mut swaps = Vec::new();
        swap_directory(&staged_config, &config, &previous_config, &mut swaps).unwrap();
        assert_eq!(
            fs::read_to_string(config.join("fixture")).unwrap(),
            "backup config"
        );
        assert!(
            swap_directory(
                &root.join("missing"),
                &secrets,
                &previous_secrets,
                &mut swaps
            )
            .is_err()
        );
        undo_swaps(swaps).unwrap();
        assert_eq!(
            fs::read_to_string(config.join("fixture")).unwrap(),
            "current config"
        );
        assert_eq!(
            fs::read_to_string(secrets.join("fixture")).unwrap(),
            "current secrets"
        );
    }

    #[test]
    fn activation_requires_all_non_database_services_to_be_stopped() {
        let fixture = "abc postgres\ndef runner-postgres\n";
        assert!(ensure_quiesced(fixture).is_ok());
        for service in ["server", "runner-worker", "runner-migrate", ""] {
            assert!(ensure_quiesced(&format!("{fixture}ghi {service}\n")).is_err());
        }
    }

    #[test]
    fn staging_cleanup_keeps_previous_files_after_an_interrupted_restore() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let stage = root.join(".restore-interrupted/previous-secrets");
        fs::create_dir_all(&stage).unwrap();
        sweep_staging(&root);
        assert!(stage.is_dir());
    }

    #[test]
    fn staging_cleanup_continues_when_a_stale_directory_cannot_be_removed() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        let stale = root.join(".download-stale");
        let removable = root.join("backups/.backup-stale");
        fs::create_dir_all(&removable).unwrap();
        fs::create_dir(&stale).unwrap();
        let file = stale.join("file");
        fs::write(&file, []).unwrap();
        fs::set_permissions(&stale, fs::Permissions::from_mode(0o500)).unwrap();
        sweep_staging(&root);
        assert!(!removable.exists());
        if unsafe { libc::geteuid() } != 0 {
            assert!(file.exists());
            fs::set_permissions(&stale, fs::Permissions::from_mode(0o700)).unwrap();
        }
    }

    #[test]
    fn staging_cleanup_preserves_named_backups_and_never_follows_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let root = dir.path().canonicalize().unwrap();
        for name in [
            ".restore-abandoned",
            ".download-abandoned",
            "backups/.backup-abandoned",
            "backups/named",
        ] {
            fs::create_dir_all(root.join(name)).unwrap();
        }
        std::os::unix::fs::symlink(root.join("backups/named"), root.join(".restore-symlink"))
            .unwrap();
        sweep_staging(&root);
        for name in [
            ".restore-abandoned",
            ".download-abandoned",
            "backups/.backup-abandoned",
        ] {
            assert!(!root.join(name).exists());
        }
        assert!(root.join("backups/named").is_dir());
        assert!(root.join(".restore-symlink").is_symlink());
    }

    #[test]
    fn negotiation_chooses_the_highest_common_version() {
        assert_eq!(common_version(&[3, 1, 2], &[5, 2, 3]), Some(3));
        assert_eq!(common_version(&[1], &[2, 3]), None);
    }

    #[test]
    fn incompatible_target_names_both_releases_before_activation() {
        let dir = tempfile::tempdir().unwrap();
        let cli = dir.path().canonicalize().unwrap().join("runbook");
        fs::write(
            &cli,
            "#!/bin/sh\nprintf '%s\\n' '{\"update\":[2],\"bundle\":[1]}'\n",
        )
        .unwrap();
        fs::set_permissions(&cli, fs::Permissions::from_mode(0o700)).unwrap();
        let error = update_interface(&cli, "0.3.1", "0.4.0").unwrap_err();
        assert!(error.contains("Release 0.4.0 cannot be updated from 0.3.1"));
        assert!(error.contains("intermediate release"));
    }

    #[test]
    fn bundle_v1_checks_its_envelope_and_accepts_added_fields() {
        let mut raw = json!({
            "version": 1, "compose": "", "caddy_service": "", "caddyfile": "", "init_role": "",
            "images": {"version": "0.3.1", "core": "", "runner": "", "sandbox": "", "functions": [], "new_image": "example"},
            "future_field": true
        });
        assert!(decode_bundle(&serde_json::to_vec(&raw).unwrap(), 1, "0.3.1").is_ok());
        assert!(decode_bundle(&serde_json::to_vec(&raw).unwrap(), 1, "0.3.2").is_err());
        raw["version"] = json!(2);
        assert!(decode_bundle(&serde_json::to_vec(&raw).unwrap(), 1, "0.3.1").is_err());
    }

    #[test]
    fn release_order_does_not_compare_decimal_components_as_text() {
        assert!(release_number("0.10.0").unwrap() > release_number("0.9.9").unwrap());
        for invalid in ["0.3", "0.3.1-alpha", "../0.3.1", "00.3.1"] {
            assert!(release_number(invalid).is_err());
        }
    }

    #[test]
    fn backup_verification_detects_content_changes_and_symlinks() {
        let temp = tempfile::tempdir().unwrap();
        let dir = temp.path().canonicalize().unwrap();
        for name in ["config", "secrets", "release"] {
            fs::create_dir(dir.as_path().join(name)).unwrap();
        }
        for name in ["install.json", "core.dump", "runner.dump"] {
            fs::write(dir.as_path().join(name), b"fixture").unwrap();
        }
        let first = checksums(dir.as_path()).unwrap();
        fs::write(dir.as_path().join("runner.dump"), b"altered").unwrap();
        assert_ne!(first, checksums(dir.as_path()).unwrap());
        std::os::unix::fs::symlink("../core.dump", dir.as_path().join("release/link")).unwrap();
        assert!(checksums(dir.as_path()).is_err());
    }
}
