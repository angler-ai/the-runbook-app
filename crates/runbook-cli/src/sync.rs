//! `runbook sync push` / `runbook sync pull` (2026-11-17, PRD §12's
//! open-source path): a repository folder of runbook sources is the source
//! of truth for a project. `push` submits the folder as one batch from CI
//! (`POST /v1/projects/{p}/sync`), for review or immediate publication;
//! `pull` writes each runbook's latest published source to the folder, to
//! start a repository from runbooks written in the app.
//!
//! A folder is `<dir>/*.yaml` (and `*.yml`) for one project. With
//! `--each-project`, every subfolder of `<dir>` is a project named by its
//! slug: `runbooks/<project>/<runbook>.yaml`, each pushed with
//! `RUNBOOK_TOKEN_<PROJECT>` when set (a service token is per project),
//! else `RUNBOOK_TOKEN`.
use crate::agent::Env;
use crate::api::{ApiClient, ApiError, Request};
use crate::cliutil::{Exit, OK, USAGE, api_failed_json, print_json, usage};
use clap::{Args, Subcommand};
use serde_json::{Value, json};
use std::path::{Path, PathBuf};

mod dependencies;
mod proposals;

#[derive(Subcommand, Debug)]
pub enum SyncCommands {
    #[command(flatten)]
    Control(crate::control::Sync),
    #[command(about = "Submit a folder of runbook sources as one batch from CI")]
    Push(SyncPushArgs),
    #[command(
        about = "Write each runbook's latest published source to a folder (to start a repository from the app)"
    )]
    Pull(SyncPullArgs),
    #[command(about = "Deliver Runbook proposals to pull requests on GitHub from CI")]
    Proposals(proposals::ProposalArgs),
}

#[derive(Args, Debug)]
pub struct SyncPushArgs {
    #[arg(help = "Folder of <runbook>.yaml files (or of project folders, with --each-project)")]
    pub dir: PathBuf,
    #[arg(
        long,
        env = "RUNBOOK_PROJECT",
        help = "Project ID or slug (default: the context's project, else `default`)"
    )]
    pub project: Option<String>,
    #[arg(
        long,
        help = "Each subfolder of DIR is a project, named by its slug (--project is ignored)"
    )]
    pub each_project: bool,
    #[arg(long, help = "Validate and show what would change; change nothing")]
    pub dry_run: bool,
    #[arg(
        long,
        help = "Archive Git-managed runbooks that have no file in the folder"
    )]
    pub prune: bool,
    #[arg(
        long,
        help = "Commit recorded on new versions (default: $GITHUB_SHA, else `git rev-parse HEAD`)"
    )]
    pub commit: Option<String>,
    #[arg(
        long,
        help = "Branch recorded on new versions (default: $GITHUB_HEAD_REF or $GITHUB_REF_NAME, else the checked-out branch)"
    )]
    pub branch: Option<String>,
    #[arg(
        long = "idempotency-key",
        help = "Idempotency key (one per project is derived from it)"
    )]
    pub idempotency_key: Option<String>,
    #[arg(
        long,
        help = "Register a GitHub publishing target (github.com/OWNER/REPO)"
    )]
    pub repository_key: Option<String>,
    #[arg(long, help = "Attach verified GitHub pull request merges to this push")]
    pub reconcile_proposals: bool,
    #[arg(
        long,
        conflicts_with_all = ["each_project", "dry_run"],
        help = "Retry a stale review with the same manifest and a fresh idempotency key"
    )]
    pub retry_batch: Option<runbook_model::GitBatchId>,
    #[arg(long, help = "Output the result as JSON")]
    pub json: bool,
}

#[derive(Args, Debug)]
pub struct SyncPullArgs {
    #[arg(help = "Folder to write <runbook>.yaml files into (created if missing)")]
    pub dir: PathBuf,
    #[arg(
        long,
        env = "RUNBOOK_PROJECT",
        help = "Project ID or slug (default: the context's project, else `default`)"
    )]
    pub project: Option<String>,
    #[arg(
        long,
        help = "Every project you can read, each into DIR/<project-slug>/ (--project is ignored)"
    )]
    pub each_project: bool,
    #[arg(
        long,
        help = "Delete files in each pulled project folder that the current mirror did not write"
    )]
    pub prune: bool,
    #[arg(long, help = "Output what was written as JSON")]
    pub json: bool,
}

pub fn handle(env: &Env, command: SyncCommands) -> i32 {
    match command {
        SyncCommands::Control(c) => c.0.run(env).unwrap_or_else(|e| e),
        SyncCommands::Push(a) => push(env, a).unwrap_or_else(|e| e),
        SyncCommands::Pull(a) => pull(env, a).unwrap_or_else(|e| e),
        SyncCommands::Proposals(a) => proposals::run(env, a).unwrap_or_else(|e| e),
    }
}

fn project_ref(given: Option<&str>) -> Exit<String> {
    let p = given.unwrap_or("default");
    crate::selector::validate_project_ref(p).map_err(usage)?;
    Ok(p.to_owned())
}

/// Read regular files without following a symlink at the final component.
pub(crate) fn read_regular_file(path: &Path, limit: usize) -> Result<Vec<u8>, String> {
    use std::io::Read;
    let mut options = std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NOFOLLOW | libc::O_NONBLOCK);
    }
    if !std::fs::symlink_metadata(path)
        .map_err(|e| e.to_string())?
        .is_file()
    {
        return Err("expected a regular file".into());
    }
    let file = options.open(path).map_err(|e| e.to_string())?;
    let metadata = file.metadata().map_err(|e| e.to_string())?;
    if !metadata.is_file() || metadata.len() > limit as u64 {
        return Err("expected a regular file within the source byte limit".into());
    }
    let mut bytes = Vec::new();
    file.take(limit as u64 + 1)
        .read_to_end(&mut bytes)
        .map_err(|e| e.to_string())?;
    if bytes.len() > limit {
        return Err("source byte limit exceeded".into());
    }
    Ok(bytes)
}

/// The project folders under `dir` (`--each-project`), sorted.
fn project_dirs(dir: &Path) -> Exit<Vec<(String, PathBuf)>> {
    let entries = std::fs::read_dir(dir)
        .map_err(|e| usage(format!("cannot read '{}': {e}", dir.display())))?;
    let mut out = vec![];
    for entry in entries {
        let path = entry
            .map_err(|e| usage(format!("cannot read '{}': {e}", dir.display())))?
            .path();
        if !path.is_dir() {
            continue;
        }
        let name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or_default()
            .to_owned();
        if name.starts_with('.') {
            continue;
        }
        crate::selector::validate_project_ref(&name)
            .map_err(|e| usage(format!("'{}' is not a project slug: {e}", path.display())))?;
        out.push((name, path));
    }
    out.sort();
    Ok(out)
}

fn git(dir: &Path, args: &[&str]) -> Option<String> {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .ok()?;
    let text = String::from_utf8(out.stdout).ok()?.trim().to_owned();
    (out.status.success() && !text.is_empty() && text != "HEAD").then_some(text)
}

fn non_empty(name: &str) -> Option<String> {
    std::env::var(name).ok().filter(|v| !v.trim().is_empty())
}

fn commit_and_branch(a: &SyncPushArgs) -> (Option<String>, Option<String>) {
    let commit = a
        .commit
        .clone()
        .or_else(|| non_empty("GITHUB_SHA"))
        .or_else(|| git(&a.dir, &["rev-parse", "HEAD"]));
    let branch = a
        .branch
        .clone()
        .or_else(|| non_empty("GITHUB_HEAD_REF"))
        .or_else(|| non_empty("GITHUB_REF_NAME"))
        .or_else(|| git(&a.dir, &["rev-parse", "--abbrev-ref", "HEAD"]));
    (commit, branch)
}

fn push_projects(dir: &Path, project: Option<&str>, each: bool) -> Exit<Vec<(String, PathBuf)>> {
    if !each {
        return Ok(vec![(project_ref(project)?, dir.to_path_buf())]);
    }
    let dirs = project_dirs(dir)?;
    if dirs.is_empty() {
        return Err(usage(format!("'{}' has no project folders", dir.display())));
    }
    Ok(dirs)
}

fn push(env: &Env, a: SyncPushArgs) -> Exit<i32> {
    let projects = push_projects(&a.dir, a.project.as_deref(), a.each_project)?;
    let (commit, branch) = commit_and_branch(&a);
    let key = crate::cliutil::idempotency_key(&a.idempotency_key)?;
    let mut exit = OK;
    let mut results = vec![];
    for (project, dir) in &projects {
        let checkout = if !a.dry_run && (a.repository_key.is_some() || a.reconcile_proposals) {
            Some(
                proposals::Checkout::discover(dir, branch.as_deref(), a.repository_key.as_deref())
                    .map_err(usage)?,
            )
        } else {
            None
        };
        let tree = match &checkout {
            Some(checkout) => dependencies::Tree::Git(
                checkout,
                commit
                    .as_deref()
                    .ok_or_else(|| usage("target-bearing sync requires a commit SHA"))?,
            ),
            None => dependencies::Tree::Local(dir, env.store.as_ref()),
        };
        let files = tree.sources().map_err(usage)?;
        let references = dependencies::ReferenceManifest::collect(&files);
        let client = project_client(env, project)?;
        let manifest = if references.needs_discovery() {
            let capability = match client.send(&Request {
                method: "GET",
                path: "/v1/meta",
                ..Default::default()
            }) {
                Ok(reply) => reply.body["capabilities"]["functions"].as_bool(),
                Err(ApiError::Problem { status: 404, .. }) => None,
                Err(error) => return Err(api_failed_json(error, a.json)),
            };
            match capability {
                Some(true) if references.needs_discovery() => {
                    Some(references.manifest(&tree, &files).map_err(usage)?)
                }
                _ if references.uses_functions => {
                    return Err(usage(
                        "Function sync requires an upgraded self-hosted PostgreSQL server with Git dependency support.",
                    ));
                }
                _ => None,
            }
        } else {
            None
        };
        let mut body = json!({
            "files": files.iter().map(|(path, source)| json!({"path": path, "source": source})).collect::<Vec<_>>(),
            "dry_run": a.dry_run,
            "prune": a.prune,
        });
        if let Some(commit) = &commit {
            body["commit_sha"] = json!(commit);
        }
        if let Some(branch) = &branch {
            body["branch"] = json!(branch);
        }
        if let Some(retry) = &a.retry_batch {
            body["retry_batch_id"] = json!(retry);
        }
        if let Some(manifest) = manifest {
            body["dependencies"] = json!(manifest);
        }
        if let Some(checkout) = &checkout {
            body["target"] = json!(checkout.target);
            if a.reconcile_proposals {
                let observed = proposals::reconcile(checkout, &client, project, commit.as_deref());
                if !observed.is_empty() {
                    body["merge_observations"] = json!(observed);
                }
            }
        }
        let path = format!("/v1/projects/{project}/sync");
        let project_key = format!("{key}-{project}");
        let (status, reply) = client
            .send_raw(&Request {
                method: "POST",
                path: &path,
                body: Some(&body),
                idempotency_key: Some(&project_key),
                ..Default::default()
            })
            .map_err(|e| api_failed_json(e, a.json))?;
        let code = if (200..300).contains(&status) {
            if !a.json {
                print_result(project, &reply, &env.host);
            }
            if matches!(reply["state"].as_str(), Some("rejected" | "superseded")) {
                crate::cliutil::ERROR
            } else {
                OK
            }
        } else {
            report_problem(project, status, &reply, a.json)
        };
        if exit == OK {
            exit = code;
        }
        results.push(json!({"project": project, "status": status, "body": reply}));
    }
    if a.json {
        print_json(&json!({"projects": results}));
    }
    Ok(exit)
}

/// The environment variable holding one project's token for
/// `--each-project`: `RUNBOOK_TOKEN_` and the slug in upper case with `-`
/// as `_` (`data-pipelines` → `RUNBOOK_TOKEN_DATA_PIPELINES`). A service
/// token acts for one project, so a repository of several needs one each.
pub fn project_token_var(project: &str) -> String {
    format!(
        "RUNBOOK_TOKEN_{}",
        project.to_ascii_uppercase().replace('-', "_")
    )
}

fn project_client(env: &Env, project: &str) -> Exit<ApiClient> {
    match non_empty(&project_token_var(project)) {
        Some(token) => Ok(ApiClient::new(env.host.clone(), token)),
        None => crate::cliutil::client(env),
    }
}

fn print_result(project: &str, reply: &Value, host: &str) {
    let label = match reply["state"].as_str() {
        Some("pending") => Some("Accepted for review"),
        Some("published") => Some("Published"),
        Some("unchanged") => Some("Unchanged"),
        Some("rejected") => Some("Rejected"),
        Some("superseded") => Some("Superseded"),
        _ => None,
    };
    if let Some(label) = label {
        let link = reply["review_url"].as_str().unwrap_or_default();
        if link.starts_with('/') && !link.starts_with("//") {
            println!("{project}: {label} — {}{link}", host.trim_end_matches('/'));
        } else if link.starts_with("https://") {
            println!("{project}: {label} — {link}");
        } else {
            println!("{project}: {label}");
        }
    }
    let runbooks = reply["runbooks"].as_array().cloned().unwrap_or_default();
    let dry = reply["dry_run"] == json!(true);
    println!(
        "{project}: {} runbook{}{}",
        runbooks.len(),
        if runbooks.len() == 1 { "" } else { "s" },
        if dry {
            " (dry run: nothing changed)"
        } else {
            ""
        }
    );
    if dry && let Some(blockers) = reply["blockers"].as_array() {
        println!("  Validation passed");
        println!(
            "  Publication eligibility: {}",
            if blockers.is_empty() {
                "eligible"
            } else {
                "blocked"
            }
        );
        for blocker in blockers {
            println!(
                "    {} {} {} {}",
                blocker["code"].as_str().unwrap_or(""),
                blocker["file"].as_str().unwrap_or(""),
                blocker["path"].as_str().unwrap_or(""),
                blocker["next_action"].as_str().unwrap_or("")
            );
        }
    }
    if let Some(dependencies) = reply["dependencies"].as_object() {
        for (kind, items) in dependencies {
            for item in items.as_array().into_iter().flatten() {
                let next = if kind == "functions" {
                    &item["version"]["digest"]
                } else {
                    &item["digest"]
                };
                let base = if kind == "functions" {
                    &item["previous_head"]["digest"]
                } else {
                    &item["previous_head"]
                };
                println!(
                    "  {} {}: {} -> {}",
                    kind.trim_end_matches('s'),
                    item["path"].as_str().unwrap_or(""),
                    base.as_str().unwrap_or("(new)"),
                    next.as_str().unwrap_or("")
                );
            }
        }
    }
    for r in runbooks {
        let version = r["runbook_version"]
            .as_u64()
            .map(|v| format!(" v{v}"))
            .unwrap_or_default();
        println!(
            "  {:<9} {}{}  {}",
            r["action"].as_str().unwrap_or(""),
            r["slug"].as_str().unwrap_or(""),
            version,
            r["path"].as_str().unwrap_or("")
        );
        // Publish warnings never block; show them so a file push sees them.
        for w in r["warnings"].as_array().into_iter().flatten() {
            let at = match (w["line"].as_u64(), w["column"].as_u64()) {
                (Some(line), Some(column)) => format!(":{line}:{column}"),
                (Some(line), None) => format!(":{line}"),
                _ => String::new(),
            };
            println!(
                "    warning{at}: {} {} {}",
                w["code"].as_str().unwrap_or(""),
                w["path"].as_str().unwrap_or(""),
                w["message"].as_str().unwrap_or("")
            );
        }
    }
}

/// A refused sync: each file's errors (`sync.invalid`), or the problem.
/// Exit 2 for invalid runbooks and usage problems, 4 for limits, else 1.
fn report_problem(project: &str, status: u16, body: &Value, json: bool) -> i32 {
    let code = body["code"].as_str().unwrap_or("error");
    if !json {
        if let Some(files) = body["files"].as_array() {
            eprintln!("error: {project}: nothing was published; fix these files:");
            for file in files {
                for d in file["errors"].as_array().cloned().unwrap_or_default() {
                    let at = match (d["line"].as_u64(), d["column"].as_u64()) {
                        (Some(line), Some(column)) => format!(":{line}:{column}"),
                        (Some(line), None) => format!(":{line}"),
                        _ => String::new(),
                    };
                    eprintln!(
                        "  {}{at}: {} {} {}",
                        file["path"].as_str().unwrap_or(""),
                        d["code"].as_str().unwrap_or(""),
                        d["path"].as_str().unwrap_or(""),
                        d["message"].as_str().unwrap_or("")
                    );
                }
            }
        } else {
            let detail = body["detail"].as_str().unwrap_or(code);
            eprintln!("error: {project}: {code}: {detail}");
        }
    }
    match status {
        422 if code == "sync.invalid" || code.starts_with("spec.") => USAGE,
        400 | 413 | 422 => USAGE,
        429 => 4,
        _ => 1,
    }
}

/// Validate one final project-relative mirror path. Every path the
/// mirror writes or deletes passes through here: no absolute paths, no
/// traversal, no backslashes, no drive or separator tricks, no `.git`
/// component, no colon, and no NUL or control characters.
fn validate_mirror_path(path: &str) -> Result<String, String> {
    let invalid = || format!("invalid mirror path '{path}'");
    if path.is_empty()
        || path.starts_with('/')
        || path.contains('\\')
        || path.contains(':')
        || path.chars().any(|c| c.is_control())
        || path.split('/').any(|part| {
            part.is_empty() || part == "." || part == ".." || part.eq_ignore_ascii_case(".git")
        })
    {
        return Err(invalid());
    }
    Ok(path.to_owned())
}

/// A project-relative mirror path from a YAML dependency reference.
/// Strips one leading `./`, then validates the final path.
fn mirror_rel(reference: &str) -> Result<String, String> {
    let path = reference.strip_prefix("./").unwrap_or(reference);
    validate_mirror_path(path)
}

/// Refuse to write or delete through a symlink: every existing component
/// of `path` below `root` must be a real file or directory, never a link.
fn refuse_symlink_components(root: &Path, path: &Path) -> Result<(), String> {
    let mut current = root.to_path_buf();
    let Ok(rel) = path.strip_prefix(root) else {
        return Err(format!(
            "mirror path '{}' escapes its folder",
            path.display()
        ));
    };
    for part in rel.components() {
        current.push(part);
        match std::fs::symlink_metadata(&current) {
            Ok(meta) if meta.file_type().is_symlink() => {
                return Err(format!(
                    "refusing to use '{}' through a symlink",
                    current.display()
                ));
            }
            Ok(_) => {}
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.to_string()),
        }
    }
    Ok(())
}

/// Text mirror bytes: LF endings, exact otherwise.
fn mirror_text(source: &str) -> Vec<u8> {
    source.replace("\r\n", "\n").into_bytes()
}

/// One file the mirror will write, with the runbook that required it.
struct MirrorFile {
    bytes: Vec<u8>,
    owner: String,
    /// The pin behind the bytes, for conflict messages.
    pin: String,
}

fn pull(env: &Env, a: SyncPullArgs) -> Exit<i32> {
    let client = crate::cliutil::client(env)?;
    let mut projects: Vec<(String, PathBuf)> = if a.each_project {
        let me = client
            .get_json("/v1/me")
            .map_err(|e| api_failed_json(e, a.json))?;
        let org = me["org"]["id"]
            .as_str()
            .ok_or_else(|| usage("this credential has no organization"))?
            .to_owned();
        let listed = client
            .get_json(&format!("/v1/orgs/{org}/projects"))
            .map_err(|e| api_failed_json(e, a.json))?;
        let items = listed
            .as_array()
            .cloned()
            .or_else(|| listed["items"].as_array().cloned())
            .unwrap_or_default();
        items
            .iter()
            .filter_map(|p| p["slug"].as_str())
            .filter_map(|slug| match validate_mirror_path(slug) {
                Ok(slug) => Some((slug.clone(), a.dir.join(slug))),
                Err(error) => {
                    eprintln!("skipped project {slug}: {error}");
                    None
                }
            })
            .collect()
    } else {
        vec![(project_ref(a.project.as_deref())?, a.dir.clone())]
    };
    projects.sort();
    projects.dedup();
    let mut written = vec![];
    let mut removed = vec![];
    let mut exit = OK;
    for (project, dir) in &projects {
        match pull_project(&client, project, dir, a.prune, a.json) {
            Ok((mut files, mut pruned)) => {
                written.append(&mut files);
                removed.append(&mut pruned);
            }
            Err(PullFailure::Skip(message)) => {
                if a.each_project {
                    if !a.json {
                        eprintln!("skipped project {project}: {message}");
                    }
                } else {
                    exit = crate::cliutil::ERROR;
                    if !a.json {
                        eprintln!("error: {project}: {message}");
                    }
                }
            }
            Err(PullFailure::Fail(error)) => {
                exit = crate::cliutil::ERROR;
                if !a.json {
                    eprintln!("error: {project}: {error}");
                } else {
                    written.push(json!({"project": project, "error": error}));
                }
            }
        }
    }
    if a.json {
        print_json(&json!({"written": written, "removed": removed}));
    }
    Ok(exit)
}

enum PullFailure {
    Skip(String),
    Fail(String),
}

/// Pull one project into `dir`. Collects every file first, so a pin
/// conflict or a failed fetch writes nothing for the project.
fn pull_project(
    client: &ApiClient,
    project: &str,
    dir: &Path,
    prune: bool,
    json: bool,
) -> Result<(Vec<Value>, Vec<Value>), PullFailure> {
    let fail = PullFailure::Fail;
    let mut runbooks = list_runbooks(client, project).map_err(|e| match e {
        crate::api::ApiError::Problem {
            status: 403 | 404, ..
        } => PullFailure::Skip("not readable with this credential".into()),
        other => fail(format!("{other}")),
    })?;
    runbooks.sort_by(|x, y| {
        x["slug"]
            .as_str()
            .unwrap_or_default()
            .cmp(y["slug"].as_str().unwrap_or_default())
    });
    // Relative path to the bytes and the runbook versions requiring them.
    let mut files: std::collections::BTreeMap<String, MirrorFile> =
        std::collections::BTreeMap::new();
    let mut written = vec![];
    let mut function_cache: std::collections::BTreeMap<(String, u64, String), String> =
        std::collections::BTreeMap::new();
    let mut skill_cache: std::collections::BTreeMap<String, Vec<(String, Vec<u8>)>> =
        std::collections::BTreeMap::new();
    // Folded path to the exact path first written, for case collisions.
    // Directory prefixes are tracked too: `Functions/x` and `functions/y`
    // collide on a case-insensitive filesystem even though the files differ.
    let mut folded: std::collections::BTreeMap<String, String> = std::collections::BTreeMap::new();
    let add = |files: &mut std::collections::BTreeMap<String, MirrorFile>,
               folded: &mut std::collections::BTreeMap<String, String>,
               rel: String,
               bytes: Vec<u8>,
               owner: String,
               pin: String|
     -> Result<(), PullFailure> {
        let rel = validate_mirror_path(&rel).map_err(fail)?;
        let mut prefix = String::new();
        let mut parts: Vec<&str> = rel.split('/').collect();
        let _ = parts.pop();
        let mut prefixes = vec![rel.clone()];
        for part in parts {
            if !prefix.is_empty() {
                prefix.push('/');
            }
            prefix.push_str(part);
            prefixes.push(prefix.clone());
        }
        for candidate in prefixes {
            let key = candidate.to_lowercase();
            match folded.get(&key) {
                Some(first) if *first != candidate => {
                    return Err(fail(format!(
                        "mirror paths '{first}' and '{candidate}' differ only by case; \
                         rename one in its YAML"
                    )));
                }
                _ => {
                    folded.insert(key, candidate);
                }
            }
        }
        match files.get(&rel) {
            Some(existing) if existing.bytes != bytes => Err(fail(format!(
                "pin conflict at '{rel}': {} ({}) and {} ({}) require different content; \
                 give one of them its own path in its YAML",
                existing.owner, existing.pin, owner, pin
            ))),
            Some(_) => Ok(()),
            None => {
                files.insert(rel, MirrorFile { bytes, owner, pin });
                Ok(())
            }
        }
    };
    for rb in &runbooks {
        if rb["archived"] == json!(true) {
            continue;
        }
        let slug = rb["slug"].as_str().unwrap_or_default().to_owned();
        let id = rb["runbook_id"].as_str().unwrap_or_default().to_owned();
        let Some(version) = rb["latest_version"].as_u64() else {
            if !json {
                eprintln!("skipped {project}/{slug}: never published");
            }
            continue;
        };
        let owner = format!("{slug} v{version}");
        let read = client
            .get_json_query(
                &format!("/v1/runbooks/{id}/versions/{version}"),
                &[("dependencies", "true")],
            )
            .map_err(|e| fail(format!("{slug}: {e}")))?;
        let source = read["source"]
            .as_str()
            .ok_or_else(|| fail(format!("{slug}: version reply has no source")))?;
        add(
            &mut files,
            &mut folded,
            format!("{slug}.yaml"),
            mirror_text(source),
            owner.clone(),
            "runbook source".into(),
        )?;
        written.push(json!({
            "project": project,
            "slug": slug,
            "runbook_version": version,
            "path": dir.join(format!("{slug}.yaml")).to_string_lossy(),
        }));
        let dependencies = &read["dependencies"];
        let mut dep_functions: Vec<&Value> = dependencies["functions"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .collect();
        dep_functions.sort_by_key(|f| f["path"].as_str().unwrap_or_default().to_owned());
        for dep in dep_functions {
            let rel = mirror_rel(dep["path"].as_str().unwrap_or_default())
                .map_err(|e| fail(format!("{slug}: {e}")))?;
            let name = dep["name"].as_str().unwrap_or_default();
            let dep_version = dep["version"].as_u64().unwrap_or_default();
            let key = (
                name.to_owned(),
                dep_version,
                dep["digest"].as_str().unwrap_or_default().to_owned(),
            );
            if !function_cache.contains_key(&key) {
                let fetched = client
                    .get_json(&format!(
                        "/v1/projects/{project}/functions/{name}/versions/{dep_version}"
                    ))
                    .map_err(|e| fail(format!("{slug}: function {name}: {e}")))?;
                let text = fetched["source"]
                    .as_str()
                    .ok_or_else(|| fail(format!("{slug}: function {name} reply has no source")))?
                    .to_owned();
                let expected = dep["digest"].as_str().unwrap_or_default();
                if !expected.is_empty() && runbook_spec::functions::source_digest(&text) != expected
                {
                    return Err(fail(format!(
                        "{slug}: function {name} v{dep_version} digest does not match its pin"
                    )));
                }
                function_cache.insert(key.clone(), text);
            }
            let text = function_cache[&key].clone();
            add(
                &mut files,
                &mut folded,
                rel.clone(),
                mirror_text(&text),
                owner.clone(),
                format!(
                    "function {name} v{dep_version} (digest {})",
                    dep["digest"].as_str().unwrap_or_default()
                ),
            )?;
            written.push(json!({
                "project": project,
                "slug": slug,
                "runbook_version": version,
                "kind": "function",
                "path": dir.join(&rel).to_string_lossy(),
            }));
        }
        let mut dep_skills: Vec<&Value> = dependencies["skills"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default()
            .iter()
            .collect();
        dep_skills.sort_by_key(|s| s["path"].as_str().unwrap_or_default().to_owned());
        for dep in dep_skills {
            let base = mirror_rel(dep["path"].as_str().unwrap_or_default())
                .map_err(|e| fail(format!("{slug}: {e}")))?;
            let hash = dep["hash"].as_str().unwrap_or_default().to_owned();
            if !skill_cache.contains_key(&hash) {
                let fetched = client
                    .get_json_query(
                        &format!("/v1/projects/{project}/skills/{hash}"),
                        &[("files", "true")],
                    )
                    .map_err(|e| fail(format!("{slug}: skill {hash}: {e}")))?;
                let mut entries = vec![];
                for file in fetched["files"].as_array().into_iter().flatten() {
                    let path = file["path"].as_str().unwrap_or_default();
                    let content = file["content"].as_str().unwrap_or_default();
                    use base64::Engine;
                    let bytes = base64::engine::general_purpose::STANDARD
                        .decode(content)
                        .map_err(|_| fail(format!("{slug}: skill {hash}: bad file bytes")))?;
                    entries.push((path.to_owned(), bytes));
                }
                entries.sort();
                skill_cache.insert(hash.clone(), entries);
            }
            for (path, bytes) in skill_cache[&hash].clone() {
                let rel = validate_mirror_path(&format!("{base}/{path}"))
                    .map_err(|e| fail(format!("{slug}: skill file: {e}")))?;
                add(
                    &mut files,
                    &mut folded,
                    rel.clone(),
                    bytes,
                    owner.clone(),
                    format!(
                        "skill {} (hash {})",
                        dep["name"].as_str().unwrap_or_default(),
                        hash
                    ),
                )?;
                written.push(json!({
                    "project": project,
                    "slug": slug,
                    "runbook_version": version,
                    "kind": "skill",
                    "path": dir.join(&rel).to_string_lossy(),
                }));
            }
        }
    }
    // Snapshot the previous manifest before overwriting it: --prune may
    // only delete what that manifest recorded. A manifest that is a
    // symlink or not a regular file is refused, never followed.
    let old_manifest = read_mirror_manifest(dir).map_err(fail)?;
    if prune && old_manifest.is_none() {
        let has_files = dir.exists()
            && std::fs::read_dir(dir)
                .map_err(|e| fail(e.to_string()))?
                .next()
                .is_some();
        if has_files {
            return Err(fail(format!(
                "'{}' has no {MIRROR_MANIFEST}; refusing to prune files the mirror did not write. Pull once without --prune, or empty the folder first",
                dir.display()
            )));
        }
    }
    // Every fetch succeeded and no pin conflicts: write in path order.
    // Never write through a symlink that is already on disk.
    if dir.exists() {
        // The project folder itself must not be a symlink either.
        let meta = std::fs::symlink_metadata(dir).map_err(|e| fail(e.to_string()))?;
        if meta.file_type().is_symlink() {
            return Err(fail(format!(
                "refusing to mirror into '{}' through a symlink",
                dir.display()
            )));
        }
        for rel in files.keys() {
            refuse_symlink_components(dir, &dir.join(rel)).map_err(fail)?;
        }
    }
    std::fs::create_dir_all(dir)
        .map_err(|e| fail(format!("cannot create '{}': {e}", dir.display())))?;
    for (rel, file) in &files {
        let path = dir.join(rel);
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| fail(format!("cannot create '{}': {e}", parent.display())))?;
        }
        refuse_symlink_components(dir, &path).map_err(fail)?;
        std::fs::write(&path, &file.bytes)
            .map_err(|e| fail(format!("cannot write '{}': {e}", path.display())))?;
        if !json {
            println!("wrote {}", path.display());
        }
    }
    let mut removed = vec![];
    if prune {
        removed =
            prune_project(dir, &files, old_manifest.as_deref(), project, json).map_err(fail)?;
    }
    // Record what this pull wrote, so a later --prune only ever deletes
    // files a pull put there. Entries from earlier pulls that still exist
    // on disk carry forward, so a pull without --prune never orphans
    // them. The manifest is written last and atomically, so a failed
    // pull keeps the previous record.
    let mut recorded: std::collections::BTreeSet<String> = files.keys().cloned().collect();
    if let Some(old) = &old_manifest
        && let Ok(old) = serde_json::from_str::<Value>(old)
    {
        for entry in old["files"].as_array().into_iter().flatten() {
            let Some(rel) = entry.as_str() else { continue };
            if validate_mirror_path(rel).is_ok()
                && std::fs::symlink_metadata(dir.join(rel))
                    .is_ok_and(|meta| meta.is_file() && !meta.file_type().is_symlink())
            {
                recorded.insert(rel.to_owned());
            }
        }
    }
    let manifest = json!({ "files": recorded });
    write_mirror_manifest(dir, &manifest).map_err(fail)?;
    Ok((written, removed))
}

/// Read the mirror manifest without following a link: a symlink or a
/// non-regular manifest is an error, a missing one is `None`.
fn read_mirror_manifest(dir: &Path) -> Result<Option<String>, String> {
    let path = dir.join(MIRROR_MANIFEST);
    match std::fs::symlink_metadata(&path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(e.to_string()),
        Ok(meta) if meta.file_type().is_symlink() || !meta.is_file() => Err(format!(
            "refusing to use mirror manifest '{}': not a regular file",
            path.display()
        )),
        Ok(_) => std::fs::read_to_string(&path)
            .map(Some)
            .map_err(|e| e.to_string()),
    }
}

/// Write the mirror manifest atomically: a temp file in the same folder,
/// then a rename over the old one. A symlinked manifest is refused.
fn write_mirror_manifest(dir: &Path, manifest: &Value) -> Result<(), String> {
    let path = dir.join(MIRROR_MANIFEST);
    if let Ok(meta) = std::fs::symlink_metadata(&path)
        && (meta.file_type().is_symlink() || !meta.is_file())
    {
        return Err(format!(
            "refusing to use mirror manifest '{}': not a regular file",
            path.display()
        ));
    }
    let temp = dir.join(format!("{MIRROR_MANIFEST}.tmp"));
    std::fs::write(
        &temp,
        serde_json::to_string_pretty(manifest).unwrap() + "\n",
    )
    .map_err(|e| format!("cannot write mirror manifest: {e}"))?;
    std::fs::rename(&temp, &path).map_err(|e| format!("cannot write mirror manifest: {e}"))?;
    Ok(())
}

/// The manifest one pull leaves behind for the next `--prune`.
const MIRROR_MANIFEST: &str = ".runbook-mirror.json";

/// Delete only files a previous pull recorded, never anything else.
/// Without a manifest, a non-empty folder is refused outright, so prune
/// can never empty a checkout (or its `.git`) it did not create.
fn prune_project(
    dir: &Path,
    written: &std::collections::BTreeMap<String, MirrorFile>,
    old_manifest: Option<&str>,
    project: &str,
    json: bool,
) -> Result<Vec<Value>, String> {
    // No previous manifest: the caller already refused non-empty folders.
    let Some(text) = old_manifest else {
        return Ok(vec![]);
    };
    let manifest: Value =
        serde_json::from_str(text).map_err(|_| "mirror manifest is not valid JSON".to_owned())?;
    let mut removed = vec![];
    for entry in manifest["files"].as_array().into_iter().flatten() {
        let Some(rel) = entry.as_str() else {
            continue;
        };
        let rel = validate_mirror_path(rel)?;
        if written.contains_key(&rel) {
            continue;
        }
        let path = dir.join(&rel);
        // Never delete through a symlink, and never touch a `.git` path
        // (path validation already refuses those; this is the second lock).
        if rel.split('/').any(|part| part.eq_ignore_ascii_case(".git")) {
            continue;
        }
        match std::fs::symlink_metadata(&path) {
            Ok(meta) if meta.file_type().is_symlink() => continue,
            Ok(meta) if meta.is_dir() => continue,
            Ok(_) => {}
            Err(_) => continue,
        }
        if refuse_symlink_components(dir, &path).is_err() {
            continue;
        }
        std::fs::remove_file(&path).map_err(|e| e.to_string())?;
        if !json {
            println!("removed {}", path.display());
        }
        removed.push(json!({"project": project, "path": path.to_string_lossy()}));
        // Remove folders the deletion emptied, up to the project folder.
        let mut parent = path.parent().map(Path::to_path_buf);
        while let Some(folder) = parent {
            if folder == dir || std::fs::remove_dir(&folder).is_err() {
                break;
            }
            parent = folder.parent().map(Path::to_path_buf);
        }
    }
    Ok(removed)
}

fn list_runbooks(client: &ApiClient, project: &str) -> Result<Vec<Value>, crate::api::ApiError> {
    let mut out = vec![];
    let mut cursor: Option<String> = None;
    loop {
        let mut query = vec![("limit".to_owned(), "100".to_owned())];
        if let Some(c) = &cursor {
            query.push(("cursor".to_owned(), c.clone()));
        }
        let page = client
            .send(&Request {
                method: "GET",
                path: &format!("/v1/projects/{project}/runbooks"),
                query: &query,
                ..Default::default()
            })?
            .body;
        out.extend(page["items"].as_array().cloned().unwrap_or_default());
        match page["next_cursor"].as_str() {
            Some(next) if !next.is_empty() => cursor = Some(next.to_owned()),
            _ => return Ok(out),
        }
    }
}
