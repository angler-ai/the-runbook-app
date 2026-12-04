use super::*;
use std::{
    fs::File,
    io::{Read, Seek, Write},
    os::unix::process::CommandExt,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    thread,
    time::{Duration, Instant},
};

const TIMEOUT: Duration = Duration::from_secs(2);
// JSON escaping can expand the AST-extracted source up to sixfold.
const MAX_REPLY_BYTES: u64 = 6 * MAX_LIBRARY_SOURCE_BYTES as u64 + 4096;

#[derive(Deserialize)]
struct Reply {
    release: String,
    docstring: Option<PythonDocstring>,
    error: Option<SourceError>,
}

#[derive(Deserialize)]
struct SourceError {
    message: String,
    line: usize,
    column: usize,
    #[serde(default)]
    unsupported: bool,
}

/// Unix reference implementation. Configure trusted absolute interpreter paths,
/// independent of runner images. Production should also isolate the authoring
/// workers with OS-level network denial and per-worker memory limits.
#[derive(Debug, Default)]
pub struct LocalSyntaxValidator {
    executables: BTreeMap<RuntimeProfile, PathBuf>,
}

impl LocalSyntaxValidator {
    /// Paths are operator configuration. No lookup is performed on PATH.
    pub fn new(executables: BTreeMap<RuntimeProfile, PathBuf>) -> Self {
        Self { executables }
    }
}

impl SyntaxValidator for LocalSyntaxValidator {
    fn check(
        &self,
        profile: RuntimeProfile,
        exact_release: Option<&str>,
        source: &str,
        extract_python_docstring: bool,
    ) -> Result<SyntaxCheck, SyntaxError> {
        if source.len() > MAX_LIBRARY_SOURCE_BYTES {
            return Err(SyntaxError::Invalid {
                message: "Function source exceeds 128 KiB.".into(),
                line: 1,
                column: 1,
            });
        }
        let executable = self
            .executables
            .get(&profile)
            .filter(|path| path.is_absolute())
            .ok_or_else(|| unavailable(profile, "configure a trusted absolute interpreter path"))?;
        let reply = run(
            executable,
            profile.family(),
            source,
            extract_python_docstring,
        )
        .map_err(|reason| unavailable(profile, reason))?;
        if !profile.accepts_release(&reply.release)
            || exact_release.is_some_and(|release| release != reply.release)
        {
            return Err(unavailable(
                profile,
                "the configured binary does not match the required interpreter release",
            ));
        }
        if let Some(e) = reply.error {
            if e.unsupported {
                return Err(SyntaxError::UnsupportedTypeScript {
                    message: e.message,
                    line: e.line,
                    column: e.column,
                });
            }
            return Err(SyntaxError::Invalid {
                message: e.message,
                line: e.line,
                column: e.column,
            });
        }
        Ok(SyntaxCheck {
            docstring: reply.docstring,
        })
    }
}

fn unavailable(profile: RuntimeProfile, reason: &str) -> SyntaxError {
    SyntaxError::Unavailable {
        message: format!(
            "{} syntax validator unavailable: {reason}.",
            profile.as_str()
        ),
    }
}

fn spool(source: &str) -> std::io::Result<(File, File)> {
    let mut input = tempfile::tempfile()?;
    input.write_all(source.as_bytes())?;
    input.rewind()?;
    Ok((input, tempfile::tempfile()?))
}

fn run(
    executable: &Path,
    family: RuntimeFamily,
    source: &str,
    extract: bool,
) -> Result<Reply, &'static str> {
    let (input, mut output) =
        spool(source).map_err(|_| "could not allocate bounded validator I/O")?;
    let stdout = output
        .try_clone()
        .map_err(|_| "could not allocate bounded validator output")?;
    let cwd = tempfile::tempdir().map_err(|_| "could not allocate isolated working directory")?;
    let mut command = Command::new(executable);
    command
        .env_clear()
        .current_dir(cwd.path())
        .process_group(0)
        .stdin(input)
        .stdout(stdout)
        .stderr(Stdio::null());
    match family {
        RuntimeFamily::Python => command.args([
            "-I",
            "-S",
            "-B",
            "-c",
            include_str!("python.py"),
            if extract { "docstring" } else { "syntax" },
        ]),
        RuntimeFamily::Node => command.args([
            "--no-warnings",
            "--max-old-space-size=96",
            "--input-type=module",
            "--eval",
            include_str!("typescript.mjs"),
        ]),
    };
    // SAFETY: the pre-exec callback uses only async-signal-safe syscalls.
    unsafe { command.pre_exec(set_limits) };
    let mut child = command
        .spawn()
        .map_err(|_| "could not start the configured interpreter")?;
    let deadline = Instant::now() + TIMEOUT;
    loop {
        match child.try_wait() {
            Ok(Some(status)) if status.success() => break,
            Ok(Some(_)) => return Err("the interpreter exceeded a resource limit or failed"),
            Ok(None) if Instant::now() < deadline => thread::sleep(Duration::from_millis(2)),
            _ => {
                // SAFETY: signal the child process group, including Node's
                // syntax-check subprocess. It was created by process_group(0).
                unsafe { libc::kill(-(child.id() as libc::pid_t), libc::SIGKILL) };
                let _ = child.wait();
                return Err("the validator timed out or could not be reaped");
            }
        }
    }
    output
        .rewind()
        .map_err(|_| "could not read the validator response")?;
    let mut bytes = Vec::new();
    output
        .take(MAX_REPLY_BYTES + 1)
        .read_to_end(&mut bytes)
        .map_err(|_| "could not read the validator response")?;
    if bytes.len() as u64 > MAX_REPLY_BYTES {
        return Err("the validator response exceeded its byte limit");
    }
    serde_json::from_slice(&bytes).map_err(|_| "the validator produced an invalid response")
}

fn set_limits() -> std::io::Result<()> {
    for (kind, limit) in [
        (libc::RLIMIT_FSIZE, MAX_REPLY_BYTES as libc::rlim_t),
        (libc::RLIMIT_CPU, TIMEOUT.as_secs() as libc::rlim_t),
        (libc::RLIMIT_CORE, 0),
        // Allow virtual address reservations for V8. The JS heap has a
        // smaller explicit limit. Production supervisors cap resident memory.
        #[cfg(target_os = "linux")]
        (libc::RLIMIT_AS, 4 * 1024 * 1024 * 1024),
    ] {
        let limits = libc::rlimit {
            rlim_cur: limit,
            rlim_max: limit,
        };
        // SAFETY: the pointer refers to a fully initialized rlimit struct.
        if unsafe { libc::setrlimit(kind, &limits) } != 0 {
            return Err(std::io::Error::last_os_error());
        }
    }
    Ok(())
}
