//! CI owns Git credentials and reports only scoped proposal evidence to Runbook.
use super::{git, non_empty, project_client, push_projects};
use crate::agent::Env;
use crate::api::{ApiClient, ApiError, Request};
use crate::cliutil::{ERROR, Exit, OK, print_json};
use base64::Engine;
use clap::Args;
use runbook_core::git_sync::{git_digest, git_proposal_etag, validate_target};
use runbook_model::{
    DirectoryPage, GIT_SYNC_MAX_ITEMS, GIT_SYNC_MAX_SOURCE_BYTES, GitDeliveryReceipt,
    GitDeliveryRevision, GitMergeObservation, GitProposalReport, GitProposalReportRequest,
    GitProposalState, GitProposalView, GitProposalWork, GitPullRequest, GitTarget, git_error,
};
use serde::Deserialize;
use serde_json::{Value, json};
use std::collections::BTreeSet;
use std::fs;
use std::io::Write;
use std::path::{Component, Path, PathBuf};
use std::process::{Command, Stdio};

#[derive(Args, Debug)]
pub struct ProposalArgs {
    #[arg(help = "Folder of runbooks (or of project folders, with --each-project)")]
    dir: PathBuf,
    #[arg(long, env = "RUNBOOK_PROJECT", help = "Project ID or slug")]
    project: Option<String>,
    #[arg(
        long,
        help = "Deliver for every project subfolder, using per-project tokens"
    )]
    each_project: bool,
    #[arg(
        long,
        help = "Publishing branch (defaults to the CI or checked-out branch)"
    )]
    branch: Option<String>,
    #[arg(long, help = "Repository key (defaults to the GitHub origin)")]
    repository_key: Option<String>,
    #[arg(long, help = "Output proposal results as JSON")]
    pub json: bool,
}

#[derive(Debug)]
struct Failure {
    code: &'static str,
    detail: &'static str,
    status: Option<u16>,
}

type Result<T> = std::result::Result<T, Failure>;

const BASE: Failure = Failure::new(
    git_error::BASE_CHANGED,
    "Protected branch source or destination changed. Rebase the proposal against the current source.",
);
const TARGET: Failure = Failure::new(
    git_error::TARGET_CONFLICT,
    "Checkout or pull request does not match the configured publishing target.",
);
const HEAD: Failure = Failure::new(
    git_error::DELIVERY_CONFLICT,
    "Proposal branch or pull request head changed. Inspect it before retrying.",
);

impl Failure {
    const fn new(code: &'static str, detail: &'static str) -> Self {
        Self {
            code,
            detail,
            status: None,
        }
    }

    const fn local(detail: &'static str) -> Self {
        Self::new("git_sync.delivery_failed", detail)
    }

    fn api(error: ApiError) -> Self {
        // Neither HTTP problem bodies nor Git/provider stderr are printed or sent back.
        match error {
            ApiError::Problem { status, code, .. } => Self {
                status: Some(status),
                ..if code == git_error::TARGET_CONFLICT {
                    TARGET
                } else if status == 412 {
                    Self::new(git_error::ETAG_CHANGED, "Proposal changed. Rerun delivery.")
                } else {
                    Self::local(
                        "Runbook rejected the proposal request. Check project access or retry.",
                    )
                }
            },
            ApiError::Transport(_) => {
                Self::local("Runbook proposal request failed. Retry delivery.")
            }
        }
    }

    fn json(&self) -> Value {
        json!({"code": self.code, "message": self.detail, "http_status": self.status})
    }
}

pub(super) struct Checkout {
    root: PathBuf,
    pub target: GitTarget,
}

impl Checkout {
    pub(super) fn discover(
        dir: &Path,
        branch: Option<&str>,
        repository: Option<&str>,
    ) -> std::result::Result<Self, &'static str> {
        let dir = std::path::absolute(dir).map_err(|_| TARGET.detail)?;
        if dir.components().any(|part| part == Component::ParentDir) {
            return Err(TARGET.detail);
        }
        let root = dir
            .ancestors()
            .find(|p| p.join(".git").exists())
            .ok_or(TARGET.detail)?;
        let relative = dir.strip_prefix(root).map_err(|_| TARGET.detail)?;
        let folder = relative
            .iter()
            .map(|part| part.to_str().ok_or(TARGET.detail))
            .collect::<std::result::Result<Vec<_>, _>>()?
            .join("/");
        let resolved = git(root, &["rev-parse", "--show-toplevel"]).ok_or(TARGET.detail)?;
        if root.is_symlink() || fs::canonicalize(root).ok() != fs::canonicalize(resolved).ok() {
            return Err(TARGET.detail);
        }
        let remote = |push: bool| {
            let mut args = vec!["remote", "get-url", "--all"];
            if push {
                args.push("--push");
            }
            args.push("origin");
            let origin = git(root, &args).ok_or(TARGET.detail)?;
            github_repository(&origin).ok_or(TARGET.detail)
        };
        let fetch = remote(false)?;
        let push = remote(true)?;
        let actions = non_empty("GITHUB_REPOSITORY").map(|repo| format!("github.com/{repo}"));
        let key = repository.or(actions.as_deref()).unwrap_or(&fetch);
        if !key.eq_ignore_ascii_case(&fetch)
            || !key.eq_ignore_ascii_case(&push)
            || actions
                .as_ref()
                .is_some_and(|repo| !key.eq_ignore_ascii_case(repo))
        {
            return Err(TARGET.detail);
        }
        let branch = branch
            .map(str::to_owned)
            .or_else(|| non_empty("GITHUB_REF_NAME"))
            .or_else(|| git(root, &["symbolic-ref", "--quiet", "--short", "HEAD"]))
            .ok_or("Specify the publishing branch with --branch.")?;
        let target = GitTarget {
            repository_key: key.into(),
            branch,
            folder,
        };
        if validate_target(&target).is_err()
            || target.branch.starts_with("runbook/proposal/")
            || target
                .folder
                .split('/')
                .any(|p| p.eq_ignore_ascii_case(".git"))
        {
            return Err(TARGET.detail);
        }
        let checkout = Self {
            root: root.to_path_buf(),
            target,
        };
        checkout.local_entries()?;
        Ok(checkout)
    }

    fn local_folder(&self) -> Result<PathBuf> {
        let mut dir = self.root.clone();
        for part in self.target.folder.split('/').filter(|p| !p.is_empty()) {
            dir.push(part);
            if !fs::symlink_metadata(&dir).is_ok_and(|m| m.is_dir()) {
                return Err(Failure::new(
                    git_error::TARGET_CONFLICT,
                    "Project folder must be a real directory inside the checkout.",
                ));
            }
        }
        Ok(dir)
    }

    fn local_entries(&self) -> std::result::Result<Vec<(String, PathBuf)>, &'static str> {
        let folder = self.local_folder().map_err(|e| e.detail)?;
        let failure = "Cannot read direct YAML files in the project folder.";
        let mut files = vec![];
        for entry in fs::read_dir(folder).map_err(|_| failure)? {
            let entry = entry.map_err(|_| failure)?;
            if !entry
                .path()
                .extension()
                .is_some_and(|ext| ext == "yml" || ext == "yaml")
            {
                continue;
            }
            let kind = entry.file_type().map_err(|_| failure)?;
            if kind.is_symlink() {
                return Err("Project YAML files must not be symlinks.");
            }
            if kind.is_file() {
                files.push((
                    entry.file_name().into_string().map_err(|_| failure)?,
                    entry.path(),
                ));
            }
        }
        files.sort();
        Ok(files)
    }

    pub(super) fn local_sources(&self) -> std::result::Result<Vec<(String, String)>, &'static str> {
        use std::io::Read;
        let mut remaining = GIT_SYNC_MAX_SOURCE_BYTES;
        let entries = self.local_entries()?;
        if entries.len() > GIT_SYNC_MAX_ITEMS {
            return Err("Project folder exceeds the Git sync file limit.");
        }
        entries
            .into_iter()
            .map(|(name, path)| {
                let mut bytes = String::new();
                fs::File::open(path)
                    .and_then(|file| file.take(remaining as u64 + 1).read_to_string(&mut bytes))
                    .map_err(|_| "Cannot read direct YAML files in the project folder.")?;
                remaining = remaining
                    .checked_sub(bytes.len())
                    .ok_or("Project folder exceeds the Git sync source limit.")?;
                Ok((name, bytes))
            })
            .collect()
    }
}

fn github_repository(remote: &str) -> Option<String> {
    let path = remote
        .strip_prefix("https://github.com/")
        .or_else(|| remote.strip_prefix("git@github.com:"))
        .or_else(|| remote.strip_prefix("ssh://git@github.com/"))?;
    let path = path.strip_suffix(".git").unwrap_or(path);
    let (owner, repo) = path.split_once('/')?;
    let component = |p: &str| {
        !matches!(p, "" | "." | "..")
            && p.bytes()
                .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'_' | b'-' | b'.'))
    };
    (component(owner) && component(repo)).then(|| format!("github.com/{path}"))
}

trait Provider {
    fn lookup(&self, proposal: &GitProposalView, branch: &str) -> Result<Option<Pull>>;
    fn open(&self, proposal: &GitProposalView, branch: &str) -> Result<Pull>;
}

struct GitHub<'a> {
    target: &'a GitTarget,
    repository: &'a str,
    token: String,
}

#[derive(Deserialize)]
struct GitHubPull {
    number: u64,
    html_url: String,
    state: String,
    merged_at: Option<String>,
    merge_commit_sha: Option<String>,
    head: GitHubRef,
    base: GitHubRef,
}

#[derive(Deserialize)]
struct GitHubRef {
    #[serde(rename = "ref")]
    branch: String,
    sha: String,
    repo: Option<GitHubRepo>,
}

#[derive(Deserialize)]
struct GitHubRepo {
    full_name: String,
}

struct Pull {
    receipt: GitPullRequest,
    head: String,
    state: PullState,
}

enum PullState {
    Open,
    Closed,
    Merged(String),
}

impl<'a> GitHub<'a> {
    fn new(target: &'a GitTarget) -> Result<Self> {
        Ok(Self {
            target,
            repository: target
                .repository_key
                .strip_prefix("github.com/")
                .ok_or(TARGET)?,
            token: non_empty("GH_TOKEN")
                .or_else(|| non_empty("GITHUB_TOKEN"))
                .ok_or_else(|| {
                    Failure::local(
                        "Set GH_TOKEN or GITHUB_TOKEN to the GitHub Actions repository token.",
                    )
                })?,
        })
    }

    fn api<T: serde::de::DeserializeOwned>(
        &self,
        method: &str,
        path: &str,
        fields: &[String],
    ) -> Result<T> {
        let failure = || {
            Failure::local("GitHub pull request request failed. Check CI permissions and retry.")
        };
        let output = Command::new("gh")
            .args(["api", "--hostname", "github.com", "--method", method, path])
            .args(fields.iter().flat_map(|field| ["--raw-field", field]))
            .env("GH_TOKEN", &self.token)
            .env("GH_PROMPT_DISABLED", "1")
            .env_remove("GH_DEBUG")
            .stdin(Stdio::null())
            .output()
            .map_err(|_| failure())?;
        if !output.status.success() {
            return Err(failure());
        }
        serde_json::from_slice(&output.stdout).map_err(|_| failure())
    }

    fn checked(&self, pr: GitHubPull, branch: &str) -> Result<Pull> {
        let url = format!("https://{}/pull/{}", self.target.repository_key, pr.number);
        let same_repo = |r: &GitHubRef| {
            r.repo
                .as_ref()
                .is_some_and(|repo| repo.full_name.eq_ignore_ascii_case(self.repository))
        };
        if pr.number == 0
            || !pr.html_url.eq_ignore_ascii_case(&url)
            || !same_repo(&pr.head)
            || !same_repo(&pr.base)
            || pr.head.branch != branch
            || pr.base.branch != self.target.branch
            || !is_oid(&pr.head.sha)
        {
            return Err(TARGET);
        }
        let state = match (pr.state.as_str(), pr.merged_at, pr.merge_commit_sha) {
            ("open", None, _) => PullState::Open,
            ("closed", None, _) => PullState::Closed,
            ("closed", Some(_), Some(sha)) if is_oid(&sha) => PullState::Merged(sha),
            _ => return Err(HEAD),
        };
        Ok(Pull {
            receipt: GitPullRequest {
                id: pr.number.to_string(),
                url,
            },
            head: pr.head.sha,
            state,
        })
    }
}

impl Provider for GitHub<'_> {
    fn lookup(&self, proposal: &GitProposalView, branch: &str) -> Result<Option<Pull>> {
        let path = format!("repos/{}/pulls", self.repository);
        if let Some(receipt) = &proposal.receipt {
            let id = receipt.pull_request.id.parse::<u64>().map_err(|_| TARGET)?;
            let pr: GitHubPull = self.api("GET", &format!("{path}/{id}"), &[])?;
            if pr.number != id {
                return Err(TARGET);
            }
            return self.checked(pr, branch).map(Some);
        }
        let owner = self.repository.split('/').next().ok_or(TARGET)?;
        let mut prs: Vec<GitHubPull> = self.api(
            "GET",
            &path,
            &[
                format!("head={owner}:{branch}"),
                "state=all".into(),
                "per_page=2".into(),
            ],
        )?;
        if prs.len() > 1 {
            return Err(HEAD);
        }
        prs.pop().map(|pr| self.checked(pr, branch)).transpose()
    }

    fn open(&self, proposal: &GitProposalView, branch: &str) -> Result<Pull> {
        let path = format!("repos/{}/pulls", self.repository);
        let fields = [
            format!("title=Runbook proposal for {}", proposal.slug),
            format!("head={branch}"),
            format!("base={}", self.target.branch),
            format!("body=Runbook proposal {}", proposal.proposal_id),
        ];
        self.checked(self.api("POST", &path, &fields)?, branch)
    }
}

fn is_oid(value: &str) -> bool {
    matches!(value.len(), 40 | 64) && value.bytes().all(|b| b.is_ascii_hexdigit())
}

fn git_command(dir: &Path) -> Command {
    let mut cmd = Command::new("git");
    cmd.arg("-C")
        .arg(dir)
        .args(["-c", "core.hooksPath=/dev/null"]);
    for (key, _) in std::env::vars_os() {
        let name = key.to_string_lossy();
        if name.starts_with("GIT_TRACE")
            || matches!(
                name.as_ref(),
                "GIT_CURL_VERBOSE"
                    | "GIT_DIR"
                    | "GIT_COMMON_DIR"
                    | "GIT_WORK_TREE"
                    | "GIT_INDEX_FILE"
            )
        {
            cmd.env_remove(key);
        }
    }
    cmd.env("GIT_TERMINAL_PROMPT", "0").stdin(Stdio::null());
    cmd
}

fn output(cmd: &mut Command, input: Option<&[u8]>) -> Result<Vec<u8>> {
    let failed = || Failure::local("Git operation failed. Inspect the CI checkout and retry.");
    if let Some(input) = input {
        let mut child = cmd
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|_| failed())?;
        let written = child.stdin.take().ok_or_else(failed)?.write_all(input);
        let result = child.wait_with_output().map_err(|_| failed())?;
        if written.is_ok() && result.status.success() {
            return Ok(result.stdout);
        }
    } else {
        let result = cmd.output().map_err(|_| failed())?;
        if result.status.success() {
            return Ok(result.stdout);
        }
    }
    Err(failed())
}

fn text(bytes: Vec<u8>) -> Result<String> {
    String::from_utf8(bytes)
        .map_err(|_| Failure::local("Git paths and runbook files must be UTF-8."))
}

fn run_git(dir: &Path, args: &[&str]) -> Result<String> {
    text(output(git_command(dir).args(args), None)?)
}

struct Remote<'a> {
    url: String,
    name: String,
    token: &'a str,
}

impl<'a> Remote<'a> {
    fn new(github: &'a GitHub<'_>) -> Result<Self> {
        Ok(Self {
            url: format!("https://{}.git", github.target.repository_key),
            name: format!(
                "runbook-sync-{}",
                crate::session::random_hex().map_err(|_| HEAD)?
            ),
            token: &github.token,
        })
    }

    fn command(&self, dir: &Path) -> Command {
        let header = format!(
            "AUTHORIZATION: basic {}",
            base64::engine::general_purpose::STANDARD
                .encode(format!("x-access-token:{}", self.token))
        );
        let mut cmd = git_command(dir);
        cmd.args(["-c", &format!("remote.{}.url={}", self.name, self.url)])
            .args(["-c", &format!("remote.{}.pushurl={}", self.name, self.url)])
            .args([
                "-c",
                "credential.helper=",
                "-c",
                "http.followRedirects=false",
                "-c",
                "http.extraHeader=",
            ])
            .args(["-c", &format!("http.{}.extraHeader=", self.url)])
            .arg(format!(
                "--config-env=http.{}.extraHeader=RUNBOOK_SYNC_GIT_AUTH",
                self.url
            ))
            .env("RUNBOOK_SYNC_GIT_AUTH", header)
            .env("GIT_ALLOW_PROTOCOL", "https")
            .env("GIT_ASKPASS", "")
            .env("SSH_ASKPASS", "");
        cmd
    }

    fn verify(&self, dir: &Path) -> Result<()> {
        // Both URLs are explicit and equal. Git only applies pushInsteadOf
        // when pushurl is absent. Check for an insteadOf rewrite before I/O.
        let url = output(
            self.command(dir)
                .args(["ls-remote", "--get-url", &self.name]),
            None,
        )?;
        if text(url)?.trim() != self.url {
            return Err(TARGET);
        }
        Ok(())
    }

    fn reference(&self, dir: &Path, reference: &str) -> Result<Option<String>> {
        let text = text(output(
            self.command(dir)
                .args(["ls-remote", "--refs", &self.name, reference]),
            None,
        )?)?;
        if text.is_empty() {
            return Ok(None);
        }
        let (sha, name) = text.trim_end().split_once('\t').ok_or(HEAD)?;
        if name != reference || !is_oid(sha) {
            return Err(HEAD);
        }
        Ok(Some(sha.into()))
    }

    fn fetch(&self, dir: &Path, reference: &str) -> Result<()> {
        output(
            self.command(dir).args([
                "fetch",
                "--no-tags",
                "--no-recurse-submodules",
                "--no-write-fetch-head",
                &self.name,
                reference,
            ]),
            None,
        )?;
        Ok(())
    }

    fn push(&self, dir: &Path, sha: &str, branch: &str) -> Result<()> {
        output(
            self.command(dir).args([
                "push",
                "--no-follow-tags",
                "--recurse-submodules=no",
                &self.name,
                &format!("{sha}:refs/heads/{branch}"),
            ]),
            None,
        )
        .map_err(|_| HEAD)?;
        Ok(())
    }
}

struct Worktree<'a> {
    root: &'a Path,
    scratch: PathBuf,
    path: PathBuf,
}

impl<'a> Worktree<'a> {
    fn new(root: &'a Path) -> Result<Self> {
        let failed = || Failure::local("Could not create an isolated proposal worktree.");
        let id = crate::session::random_hex().map_err(|_| failed())?;
        let scratch = std::env::temp_dir().join(format!("runbook-proposal-{id}"));
        fs::create_dir(&scratch).map_err(|_| failed())?;
        let work = Self {
            root,
            path: scratch.join("work"),
            scratch,
        };
        // Use the isolated index and Git objects directly. This avoids smudge
        // and clean filters, executable hooks, and writing through symlinks.
        let args = ["worktree", "add", "--detach", "--no-checkout", "--"];
        output(
            git_command(root).args(args).arg(&work.path).arg("HEAD"),
            None,
        )?;
        Ok(work)
    }

    fn commit(
        &self,
        base: &str,
        head: Option<&str>,
        path: &str,
        file: &Destination,
        work: &GitProposalWork,
    ) -> Result<String> {
        let dir = &self.path;
        run_git(dir, &["read-tree", base])?;
        let blob = text(output(
            git_command(dir).args(["hash-object", "-w", "--stdin"]),
            Some(work.source.as_bytes()),
        )?)?;
        run_git(
            dir,
            &[
                "update-index",
                "--add",
                "--cacheinfo",
                &format!("{},{},{path}", file.mode, blob.trim()),
            ],
        )?;
        let tree = run_git(dir, &["write-tree"])?;
        let delivery = proposed_revision(&work.proposal);
        let marker = format!(
            "runbook-proposal {} {} {}",
            work.proposal.proposal_id, delivery.revision, delivery.source_digest
        );
        // The previous proposal head contains only our managed edit. Merge
        // the latest base and replace that edit with the exact new bytes.
        let mut cmd = git_command(dir);
        cmd.args([
            "-c",
            "user.name=Runbook CI",
            "-c",
            "user.email=runbook-ci@users.noreply.github.com",
            "commit-tree",
            "--no-gpg-sign",
            tree.trim(),
        ]);
        if let Some(head) = head {
            cmd.args(["-p", head]);
        }
        let commit = text(output(cmd.args(["-p", base, "-m", &marker]), None)?)?;
        Ok(commit.trim().into())
    }
}

impl Drop for Worktree<'_> {
    fn drop(&mut self) {
        let _ = output(
            git_command(self.root)
                .args(["worktree", "remove", "--force", "--"])
                .arg(&self.path),
            None,
        );
        let _ = fs::remove_dir_all(&self.scratch);
    }
}

struct Entry {
    mode: String,
    oid: String,
    name: String,
}

fn tree_entries(dir: &Path, tree: &str) -> Result<Vec<Entry>> {
    run_git(dir, &["ls-tree", "-z", tree])?
        .split_terminator('\0')
        .map(|line| {
            let (metadata, name) = line.split_once('\t').ok_or(BASE)?;
            let mut fields = metadata.split(' ');
            Ok(Entry {
                mode: fields.next().ok_or(BASE)?.into(),
                oid: fields
                    .nth(1)
                    .filter(|value| is_oid(value))
                    .ok_or(BASE)?
                    .into(),
                name: name.into(),
            })
        })
        .collect()
}

fn file_path(target: &GitTarget, name: &str) -> String {
    if target.folder.is_empty() {
        name.into()
    } else {
        format!("{}/{name}", target.folder)
    }
}

struct Destination {
    name: String,
    mode: String,
    digest: String,
}

struct Folder {
    entries: Vec<Entry>,
    matching: Option<Destination>,
}

fn folder_at(dir: &Path, commit: &str, proposal: &GitProposalView) -> Result<Folder> {
    let mut entries = tree_entries(dir, commit)?;
    for component in proposal.target.folder.split('/').filter(|p| !p.is_empty()) {
        let Some(child) = entries.iter().find(|entry| entry.name == component) else {
            entries.clear();
            break;
        };
        if child.mode != "040000" {
            return Err(BASE);
        }
        entries = tree_entries(dir, &child.oid)?;
    }
    let mut matching = None;
    let mut bytes = 0usize;
    for (i, entry) in entries
        .iter()
        .filter(|e| e.name.ends_with(".yaml") || e.name.ends_with(".yml"))
        .enumerate()
    {
        if i >= GIT_SYNC_MAX_ITEMS || !matches!(entry.mode.as_str(), "100644" | "100755") {
            return Err(BASE);
        }
        let size = run_git(dir, &["cat-file", "-s", &entry.oid])?
            .trim()
            .parse::<usize>()
            .map_err(|_| BASE)?;
        bytes = bytes.saturating_add(size);
        if bytes > GIT_SYNC_MAX_SOURCE_BYTES {
            return Err(BASE);
        }
        let source = run_git(dir, &["cat-file", "blob", &entry.oid])?;
        if crate::authoring::metadata_id(&source).as_deref() == Some(&proposal.slug) {
            if matching.is_some()
                || entry.name.contains(['/', '\\'])
                || entry.name.chars().any(char::is_control)
            {
                return Err(BASE);
            }
            matching = Some(Destination {
                name: entry.name.clone(),
                mode: entry.mode.clone(),
                digest: git_digest(source.as_bytes()),
            });
        }
    }
    Ok(Folder { entries, matching })
}

fn destination(dir: &Path, base: &str, work: &GitProposalWork) -> Result<Destination> {
    let p = &work.proposal;
    if crate::selector::validate_project_ref(&p.slug).is_err()
        || crate::authoring::metadata_id(&work.source).as_deref() != Some(&p.slug)
        || git_digest(work.source.as_bytes()) != p.source_digest
    {
        return Err(Failure::local(
            "Proposal source or runbook identity does not match its receipt.",
        ));
    }
    let folder = folder_at(dir, base, p)?;
    if let Some(anchor) = &p.git_base {
        return folder
            .matching
            .filter(|file| {
                anchor.target.as_ref() == Some(&p.target)
                    && anchor.commit_sha.is_some()
                    && file.digest == anchor.source_digest
            })
            .ok_or(BASE);
    }
    let name = format!("{}.yaml", p.slug);
    if folder.matching.is_some()
        || folder
            .entries
            .iter()
            .any(|entry| entry.name.eq_ignore_ascii_case(&name))
    {
        return Err(BASE);
    }
    Ok(Destination {
        name,
        mode: "100644".into(),
        digest: p.source_digest.clone(),
    })
}

fn proposed_revision(p: &GitProposalView) -> GitDeliveryRevision {
    GitDeliveryRevision {
        revision: p.revision,
        source_digest: p.source_digest.clone(),
    }
}

fn proposal_branch(p: &GitProposalView) -> String {
    format!("runbook/proposal/{}", p.proposal_id)
}

fn is_ancestor(dir: &Path, older: &str, newer: &str) -> bool {
    output(
        git_command(dir).args(["merge-base", "--is-ancestor", older, newer]),
        None,
    )
    .is_ok()
}

fn managed_commit(
    dir: &Path,
    head: &str,
    p: &GitProposalView,
) -> Result<(GitDeliveryRevision, Vec<String>)> {
    let description = run_git(dir, &["show", "-s", "--format=%P%n%B", head]).map_err(|_| HEAD)?;
    let (parents, message) = description.trim_end().split_once('\n').ok_or(HEAD)?;
    let parents: Vec<String> = parents.split_whitespace().map(str::to_owned).collect();
    if !(1..=2).contains(&parents.len()) || parents.iter().any(|sha| !is_oid(sha)) {
        return Err(HEAD);
    }
    let mut fields = message.split(' ');
    if fields.next() != Some("runbook-proposal") || fields.next() != Some(p.proposal_id.as_str()) {
        return Err(HEAD);
    }
    let revision = fields.next().and_then(|r| r.parse().ok()).ok_or(HEAD)?;
    let digest = fields.next().ok_or(HEAD)?;
    if fields.next().is_some() || revision == 0 || digest.len() != 64 {
        return Err(HEAD);
    }
    let managed_base = parents.last().ok_or(HEAD)?;
    let file = folder_at(dir, head, p)?
        .matching
        .filter(|file| file.digest == digest)
        .ok_or(HEAD)?;
    let changed = run_git(
        dir,
        &[
            "diff-tree",
            "--no-commit-id",
            "--name-only",
            "--no-renames",
            "-r",
            "-z",
            managed_base,
            head,
        ],
    )?;
    if !changed.is_empty() && changed.strip_suffix('\0') != Some(&file_path(&p.target, &file.name))
    {
        return Err(HEAD);
    }
    Ok((
        GitDeliveryRevision {
            revision,
            source_digest: digest.into(),
        },
        parents,
    ))
}

fn owned_head(
    dir: &Path,
    head: &str,
    base: &str,
    proposal: &GitProposalView,
) -> Result<GitDeliveryRevision> {
    let (revision, parents) = managed_commit(dir, head, proposal)?;
    if !is_ancestor(dir, parents.last().ok_or(HEAD)?, base) {
        return Err(BASE);
    }
    let known = proposal
        .receipt
        .as_ref()
        .filter(|receipt| receipt.head_sha == head);
    if let Some(receipt) = known {
        return (receipt.delivered == revision)
            .then_some(revision)
            .ok_or(HEAD);
    }
    if proposal.delivery_intent.as_ref() != Some(&revision) {
        return Err(HEAD);
    }
    // If a revision was pushed but never acknowledged, its successor can
    // have that managed commit as its first parent. Verify the chain back
    // to the last acknowledged head (or the original protected branch).
    let mut parents = parents;
    let mut previous = revision.revision;
    for _ in 0..GIT_SYNC_MAX_ITEMS {
        if parents.len() == 1 {
            return if proposal.receipt.is_none() {
                Ok(revision)
            } else {
                Err(HEAD)
            };
        }
        let parent = &parents[0];
        if proposal
            .receipt
            .as_ref()
            .is_some_and(|r| r.head_sha == *parent)
        {
            return Ok(revision);
        }
        let (older, older_parents) = managed_commit(dir, parent, proposal)?;
        if older.revision >= previous || !is_ancestor(dir, older_parents.last().ok_or(HEAD)?, base)
        {
            return Err(HEAD);
        }
        previous = older.revision;
        parents = older_parents;
    }
    Err(HEAD)
}

struct ProposalApi<'a> {
    client: &'a ApiClient,
    project: &'a str,
    target: &'a GitTarget,
}

impl ProposalApi<'_> {
    fn for_each(&self, mut visit: impl FnMut(GitProposalWork)) -> Result<()> {
        let path = format!("/v1/projects/{}/git/proposals", self.project);
        const PAGE: usize = 20;
        let mut query = vec![
            ("repository_key".into(), self.target.repository_key.clone()),
            ("branch".into(), self.target.branch.clone()),
            ("folder".into(), self.target.folder.clone()),
            ("limit".into(), PAGE.to_string()),
        ];
        let mut seen = BTreeSet::new();
        let mut cursors = BTreeSet::new();
        loop {
            let reply = self
                .client
                .send(&Request {
                    method: "GET",
                    path: &path,
                    query: &query,
                    ..Default::default()
                })
                .map_err(Failure::api)?;
            let page: DirectoryPage<GitProposalWork> = serde_json::from_value(reply.body)
                .map_err(|_| Failure::local("Runbook returned an invalid proposal page."))?;
            if page.items.len() > PAGE || page.items.is_empty() && page.next_cursor.is_some() {
                return Err(Failure::local(
                    "Runbook returned an invalid proposal page size.",
                ));
            }
            for work in page.items {
                if !seen.insert(work.proposal.proposal_id.clone()) {
                    return Err(Failure::local(
                        "Runbook repeated a proposal in the listing. Retry delivery.",
                    ));
                }
                if matches!(
                    work.proposal.state,
                    GitProposalState::Open | GitProposalState::PrOpened
                ) {
                    visit(work);
                }
            }
            let Some(cursor) = page.next_cursor else {
                return Ok(());
            };
            if !cursors.insert(cursor.clone()) {
                return Err(Failure::local(
                    "Runbook repeated the proposal cursor. Retry delivery.",
                ));
            }
            query.truncate(4);
            query.push(("cursor".into(), cursor));
        }
    }

    fn report(&self, p: &GitProposalView, report: GitProposalReport) -> Result<GitProposalView> {
        let path = format!(
            "/v1/projects/{}/git/proposals/{}/report",
            self.project, p.proposal_id
        );
        let etag = git_proposal_etag(&p.proposal_id, p.row_revision);
        let body = json!(GitProposalReportRequest {
            target: self.target.clone(),
            revision: p.revision,
            report
        });
        let key =
            git_digest(&serde_json::to_vec(&(&etag, &body)).expect("serializable proposal report"));
        let reply = self
            .client
            .send(&Request {
                method: "POST",
                path: &path,
                body: Some(&body),
                if_match: Some(&etag),
                idempotency_key: Some(&key),
                ..Default::default()
            })
            .map_err(Failure::api)?;
        let invalid = || {
            Failure::local("Runbook returned an invalid proposal report receipt. Retry delivery.")
        };
        let updated: GitProposalView = serde_json::from_value(reply.body).map_err(|_| invalid())?;
        let next_tag = git_proposal_etag(&updated.proposal_id, updated.row_revision);
        if updated.proposal_id != p.proposal_id
            || updated.target != *self.target
            || updated.revision != p.revision
            || updated.source_digest != p.source_digest
            || updated.row_revision <= p.row_revision
            || reply.etag.as_deref() != Some(&next_tag)
        {
            return Err(invalid());
        }
        Ok(updated)
    }
}

struct Delivery<'a> {
    api: ProposalApi<'a>,
    root: &'a Path,
    provider: &'a dyn Provider,
    remote: &'a Remote<'a>,
}

fn result_value(state: &str, pr: Option<&GitPullRequest>) -> Value {
    json!({"state": state, "pull_request": pr})
}

impl Delivery<'_> {
    fn deliver(&self, work: GitProposalWork, proposal: &mut GitProposalView) -> Result<Value> {
        if proposal.target != *self.api.target {
            return Err(TARGET);
        }
        let branch = proposal_branch(proposal);
        let existing = self.provider.lookup(proposal, &branch)?;
        if let Some(pr) = &existing {
            match pr.state {
                PullState::Closed => {
                    self.api.report(
                        proposal,
                        GitProposalReport::Closed {
                            pull_request: pr.receipt.clone(),
                        },
                    )?;
                    return Ok(result_value("closed", Some(&pr.receipt)));
                }
                PullState::Merged(_) => {
                    return Ok(result_value(
                        "awaiting_merge_observation",
                        Some(&pr.receipt),
                    ));
                }
                PullState::Open => {}
            }
        }

        let head = self
            .remote
            .reference(self.root, &format!("refs/heads/{branch}"))?;
        if existing
            .as_ref()
            .is_some_and(|pr| Some(&pr.head) != head.as_ref())
            || proposal.receipt.is_some() && head.is_none()
        {
            return Err(HEAD);
        }
        if !proposal.delivery_due
            && let (Some(pr), Some(receipt)) = (&existing, &proposal.receipt)
            && pr.head == receipt.head_sha
        {
            return Ok(result_value("pr_opened", Some(&pr.receipt)));
        }

        let tree = Worktree::new(self.root)?;
        let base = self
            .remote
            .reference(
                &tree.path,
                &format!("refs/heads/{}", self.api.target.branch),
            )?
            .ok_or(TARGET)?;
        self.remote.fetch(&tree.path, &base)?;
        let found = head
            .as_ref()
            .map(|sha| {
                self.remote.fetch(&tree.path, sha)?;
                owned_head(&tree.path, sha, &base, proposal)
            })
            .transpose()?;
        let delivery = proposed_revision(proposal);
        let file = destination(&tree.path, &base, &work)?;
        let sha = match (head.as_deref(), found) {
            (Some(sha), Some(found)) if found == delivery => sha.to_owned(),
            _ => {
                let path = file_path(self.api.target, &file.name);
                let sha = tree.commit(&base, head.as_deref(), &path, &file, &work)?;
                *proposal = self.api.report(
                    proposal,
                    GitProposalReport::Intent {
                        delivery: delivery.clone(),
                    },
                )?;
                if proposal.delivery_intent.as_ref() != Some(&delivery) {
                    return Err(HEAD);
                }
                if self
                    .remote
                    .reference(&tree.path, &format!("refs/heads/{branch}"))?
                    != head
                {
                    return Err(HEAD);
                }
                self.remote.push(&tree.path, &sha, &branch)?;
                sha
            }
        };
        let pr = match existing {
            Some(previous) if previous.head == sha => previous,
            Some(previous) => {
                // A branch push updates the PR. Re-read it because a human
                // may have merged or closed it while delivery was in flight.
                let pr = self.provider.lookup(proposal, &branch)?.ok_or(HEAD)?;
                if pr.receipt != previous.receipt {
                    return Err(HEAD);
                }
                pr
            }
            None => self.provider.open(proposal, &branch)?,
        };
        match pr.state {
            PullState::Closed => {
                self.api.report(
                    proposal,
                    GitProposalReport::Closed {
                        pull_request: pr.receipt.clone(),
                    },
                )?;
                return Ok(result_value("closed", Some(&pr.receipt)));
            }
            PullState::Merged(_) => {
                return Ok(result_value(
                    "awaiting_merge_observation",
                    Some(&pr.receipt),
                ));
            }
            PullState::Open if pr.head == sha => {}
            PullState::Open => return Err(HEAD),
        }
        let receipt = GitDeliveryReceipt {
            delivered: delivery,
            head_sha: sha,
            pull_request: pr.receipt,
        };
        let delivered = self.api.report(
            proposal,
            GitProposalReport::Delivered {
                receipt: receipt.clone(),
            },
        )?;
        if delivered.receipt.as_ref() != Some(&receipt) || delivered.delivery_due {
            return Err(HEAD);
        }
        Ok(result_value("pr_opened", Some(&receipt.pull_request)))
    }
}

pub(super) fn run(env: &Env, a: ProposalArgs) -> Exit<i32> {
    let projects = push_projects(&a.dir, a.project.as_deref(), a.each_project)?;
    let mut results = vec![];
    let mut exit = OK;
    for (project, dir) in projects {
        let mut proposals = vec![];
        let result = (|| {
            let checkout =
                Checkout::discover(&dir, a.branch.as_deref(), a.repository_key.as_deref())
                    .map_err(|detail| Failure::new(git_error::TARGET_CONFLICT, detail))?;
            let github = GitHub::new(&checkout.target)?;
            let remote = Remote::new(&github)?;
            remote.verify(&checkout.root)?;
            let client = project_client(env, &project).map_err(|_| {
                Failure::local("Set the project service token in the CI environment.")
            })?;
            let delivery = Delivery {
                api: ProposalApi {
                    client: &client,
                    project: &project,
                    target: &checkout.target,
                },
                root: &checkout.root,
                provider: &github,
                remote: &remote,
            };
            delivery.api.for_each(|work| {
                let mut proposal = work.proposal.clone();
                let mut info = match delivery.deliver(work, &mut proposal) {
                    Ok(info) => info,
                    Err(error) => {
                        exit = ERROR;
                        if proposal.target == checkout.target && error.status.is_none() {
                            let _ = delivery.api.report(
                                &proposal,
                                GitProposalReport::Failed {
                                    message: error.code.into(),
                                },
                            );
                        }
                        let pr = proposal
                            .receipt
                            .as_ref()
                            .map(|r| &r.pull_request)
                            .filter(|pr| safe_pr(pr, &checkout.target));
                        let mut info = result_value("failed", pr);
                        info["error"] = error.json();
                        info
                    }
                };
                info["proposal_id"] = json!(proposal.proposal_id);
                info["revision"] = json!(proposal.revision);
                proposals.push(info);
            })
        })();
        let failed = result.is_err() || proposals.iter().any(|p| p["state"] == "failed");
        let mut summary = json!({
            "project": project,
            "status": if failed { "failed" } else { "ok" },
            "proposals": proposals,
        });
        if let Err(error) = result {
            exit = ERROR;
            summary["error"] = error.json();
        }
        if !a.json {
            if let Some(error) = summary["error"]["message"].as_str() {
                eprintln!("{project}: {error}");
            } else if proposals.is_empty() {
                println!("{project}: no active proposals");
            }
            for p in proposals {
                let state = match p["state"].as_str() {
                    Some("pr_opened") => "Pull request open",
                    Some("closed") => "Pull request closed",
                    Some("awaiting_merge_observation") => "Merged in GitHub, awaiting sync push",
                    _ => p["error"]["message"].as_str().unwrap_or("Delivery failed"),
                };
                let link = p["pull_request"]["url"]
                    .as_str()
                    .map(|url| format!(" — {url}"))
                    .unwrap_or_default();
                println!(
                    "{project}: {} — {state}{link}",
                    p["proposal_id"].as_str().unwrap_or_default()
                );
            }
        }
        results.push(summary);
    }
    if a.json {
        print_json(&json!({"projects": results}));
    }
    Ok(exit)
}

fn safe_pr(pr: &GitPullRequest, target: &GitTarget) -> bool {
    pr.id
        .parse::<u64>()
        .is_ok_and(|n| n > 0 && n.to_string() == pr.id)
        && pr.url == format!("https://{}/pull/{}", target.repository_key, pr.id)
}

pub(super) fn reconcile(
    checkout: &Checkout,
    client: &ApiClient,
    project: &str,
    commit: Option<&str>,
) -> Vec<GitMergeObservation> {
    let head = git(&checkout.root, &["rev-parse", "HEAD"]);
    let local = format!("refs/heads/{}", checkout.target.branch);
    let tracking = format!("refs/remotes/origin/{}", checkout.target.branch);
    let checkout_matches_branch = git(&checkout.root, &["symbolic-ref", "--quiet", "HEAD"])
        .map_or_else(
            || git(&checkout.root, &["rev-parse", "--verify", &tracking]) == head,
            |reference| reference == local,
        );
    if !checkout_matches_branch
        || head.as_deref() != commit
        || commit.is_none_or(|sha| !is_oid(sha))
    {
        eprintln!(
            "{project}: merge reconciliation requires the submitted commit to match checkout HEAD"
        );
        return vec![];
    }
    let result = (|| {
        let github = GitHub::new(&checkout.target)?;
        let remote = Remote::new(&github)?;
        remote.verify(&checkout.root)?;
        let api = ProposalApi {
            client,
            project,
            target: &checkout.target,
        };
        let mut observations = vec![];
        api.for_each(|work| {
            if observations.len() >= GIT_SYNC_MAX_ITEMS {
                return;
            }
            match observe(
                checkout,
                &github,
                &remote,
                &work.proposal,
                commit.unwrap_or_default(),
            ) {
                Ok(Some(observation)) => observations.push(observation),
                Ok(None) => {}
                Err(error) => eprintln!(
                    "{project}: {} — {}",
                    work.proposal.proposal_id, error.detail
                ),
            }
        })?;
        Ok(observations)
    })();
    result.unwrap_or_else(|error: Failure| {
        eprintln!(
            "{project}: merge reconciliation deferred — {}",
            error.detail
        );
        vec![]
    })
}

fn observe(
    checkout: &Checkout,
    github: &dyn Provider,
    remote: &Remote<'_>,
    proposal: &GitProposalView,
    commit: &str,
) -> Result<Option<GitMergeObservation>> {
    if proposal.target != checkout.target {
        return Err(TARGET);
    }
    let branch = proposal_branch(proposal);
    let Some(pr) = github.lookup(proposal, &branch)? else {
        return Ok(None);
    };
    let PullState::Merged(merge_sha) = pr.state else {
        return Ok(None);
    };
    let dir = &checkout.root;
    if !is_ancestor(dir, &merge_sha, commit) {
        return Err(BASE);
    }
    let delivered = match &proposal.receipt {
        Some(receipt) if receipt.head_sha == pr.head && receipt.pull_request == pr.receipt => {
            receipt.delivered.clone()
        }
        _ => {
            let work = Worktree::new(dir)?;
            if remote.fetch(&work.path, &pr.head).is_err() {
                remote.fetch(&work.path, &format!("refs/pull/{}/head", pr.receipt.id))?;
            }
            let (delivered, parents) = managed_commit(&work.path, &pr.head, proposal)?;
            if delivered.revision > proposal.revision
                || !is_ancestor(&work.path, parents.last().ok_or(HEAD)?, commit)
            {
                return Err(HEAD);
            }
            delivered
        }
    };
    if delivered.revision == proposal.revision && delivered != proposed_revision(proposal) {
        return Err(HEAD);
    }
    if !folder_at(dir, &merge_sha, proposal)?
        .matching
        .is_some_and(|f| f.digest == delivered.source_digest)
    {
        return Err(BASE);
    }
    Ok(Some(GitMergeObservation {
        proposal_id: proposal.proposal_id.clone(),
        receipt: GitDeliveryReceipt {
            delivered,
            head_sha: pr.head,
            pull_request: pr.receipt,
        },
        merge_sha,
    }))
}
