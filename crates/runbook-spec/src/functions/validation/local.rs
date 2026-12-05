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

/// Compile or parse source with trusted absolute interpreter paths. The
/// subprocess receives no environment and runs with resource limits and,
/// on Linux, a network syscall filter.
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
            // Node 24's built-in TypeScript stripper uses Wasm. Bounds
            // checks avoid the large virtual guard region under RLIMIT_AS.
            "--disable-wasm-trap-handler",
            "--max-old-space-size=96",
            "--input-type=module",
            "--eval",
            include_str!("typescript.mjs"),
        ]),
    };
    // SAFETY: the pre-exec callback uses only syscalls and stack storage.
    unsafe {
        command.pre_exec(|| {
            set_limits()?;
            #[cfg(all(
                target_os = "linux",
                any(target_arch = "x86_64", target_arch = "aarch64")
            ))]
            deny_network()?;
            Ok(())
        })
    };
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

// Allow local socketpairs (used for subprocess I/O) but deny creating or
// connecting sockets, including via io_uring. The filter is inherited by the
// interpreter's children. Core images use this on Linux amd64 and arm64.
#[cfg(all(
    target_os = "linux",
    any(target_arch = "x86_64", target_arch = "aarch64")
))]
fn deny_network() -> std::io::Result<()> {
    const fn instruction(code: u32, jt: u8, jf: u8, k: u32) -> libc::sock_filter {
        libc::sock_filter {
            code: code as u16,
            jt,
            jf,
            k,
        }
    }
    const LOAD: u32 = libc::BPF_LD | libc::BPF_W | libc::BPF_ABS;
    const EQUAL: u32 = libc::BPF_JMP | libc::BPF_JEQ | libc::BPF_K;
    const RETURN: u32 = libc::BPF_RET | libc::BPF_K;
    const DENIED: u32 = libc::SECCOMP_RET_ERRNO | libc::EPERM as u32;

    // Reject alternate syscall ABIs before matching native syscall numbers.
    #[cfg(target_arch = "x86_64")]
    const AUDIT_ARCH: u32 = 0xc000003e;
    #[cfg(target_arch = "aarch64")]
    const AUDIT_ARCH: u32 = 0xc00000b7;

    let mut filter = [
        instruction(LOAD, 0, 0, 4), // seccomp_data.arch
        instruction(EQUAL, 1, 0, AUDIT_ARCH),
        instruction(RETURN, 0, 0, libc::SECCOMP_RET_KILL_PROCESS),
        instruction(LOAD, 0, 0, 0), // seccomp_data.nr
        instruction(
            libc::BPF_JMP | libc::BPF_JSET | libc::BPF_K,
            3,
            0,
            0x40000000,
        ),
        instruction(EQUAL, 2, 0, libc::SYS_socket as u32),
        instruction(EQUAL, 1, 0, libc::SYS_connect as u32),
        instruction(EQUAL, 0, 1, libc::SYS_io_uring_setup as u32),
        instruction(RETURN, 0, 0, DENIED),
        instruction(RETURN, 0, 0, libc::SECCOMP_RET_ALLOW),
    ];
    let program = libc::sock_fprog {
        len: filter.len() as u16,
        filter: filter.as_mut_ptr(),
    };
    // SAFETY: prctl reads a valid stack-allocated filter during the call.
    if unsafe {
        libc::prctl(libc::PR_SET_NO_NEW_PRIVS, 1, 0, 0, 0) != 0
            || libc::prctl(libc::PR_SET_SECCOMP, libc::SECCOMP_MODE_FILTER, &program) != 0
    } {
        return Err(std::io::Error::last_os_error());
    }
    Ok(())
}
