use anyhow::{bail, ensure, Context, Result};
use std::collections::VecDeque;
use std::process::Stdio;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
use tokio::{io::AsyncReadExt, process::Command};

const OUTPUT_LIMIT: usize = 64 * 1024;

#[cfg(any(windows, test))]
fn is_wsl_or_store_bash(path: &std::path::Path, system_root: Option<&str>) -> bool {
    let normalized = path
        .to_string_lossy()
        .replace('/', "\\")
        .to_ascii_lowercase();
    if normalized.contains("\\windowsapps\\") {
        return true;
    }
    let root = system_root
        .filter(|s| !s.is_empty())
        .unwrap_or(r"C:\Windows")
        .trim_end_matches(['\\', '/'])
        .replace('/', "\\")
        .to_ascii_lowercase();
    normalized == format!(r"{root}\system32\bash.exe")
        || normalized == format!(r"{root}\sysnative\bash.exe")
}

#[cfg(any(windows, test))]
fn select_windows_bash(
    program_files: &[Option<std::path::PathBuf>],
    path_dirs: &[std::path::PathBuf],
    system_root: Option<&str>,
    exists: impl Fn(&std::path::Path) -> bool,
) -> std::path::PathBuf {
    for root in program_files.iter().flatten() {
        let candidate = root.join("Git").join("bin").join("bash.exe");
        if exists(&candidate) {
            return candidate;
        }
    }
    let mut fallback: Option<std::path::PathBuf> = None;
    for dir in path_dirs {
        let candidate = dir.join("bash.exe");
        if exists(&candidate) {
            if !is_wsl_or_store_bash(&candidate, system_root) {
                return candidate;
            }
            if fallback.is_none() {
                fallback = Some(candidate);
            }
        }
        let git = dir.join("git.exe");
        if exists(&git) {
            if let Some(parent) = dir.parent() {
                let candidate = parent.join("bin").join("bash.exe");
                if exists(&candidate) && !is_wsl_or_store_bash(&candidate, system_root) {
                    return candidate;
                }
            }
        }
    }
    fallback.unwrap_or_else(|| std::path::PathBuf::from("bash"))
}

#[cfg(windows)]
fn resolve_windows_bash() -> std::path::PathBuf {
    let program_files = [
        std::env::var_os("ProgramFiles").map(std::path::PathBuf::from),
        std::env::var_os("ProgramFiles(x86)").map(std::path::PathBuf::from),
    ];
    let path_dirs: Vec<std::path::PathBuf> = std::env::var_os("PATH")
        .map(|v| std::env::split_paths(&v).collect())
        .unwrap_or_default();
    let system_root = std::env::var("SystemRoot").ok();
    select_windows_bash(
        &program_files,
        &path_dirs,
        system_root.as_deref(),
        std::path::Path::is_file,
    )
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::{
        io::{self, Read},
        mem::{offset_of, size_of},
        os::windows::{
            io::{AsRawHandle, FromRawHandle, OwnedHandle},
            process::CommandExt,
        },
        ptr::null,
    };
    use windows_sys::Win32::{
        Foundation::{CloseHandle, ERROR_BAD_LENGTH, HANDLE, INVALID_HANDLE_VALUE},
        System::{
            Diagnostics::ToolHelp::{
                CreateToolhelp32Snapshot, Thread32First, Thread32Next, TH32CS_SNAPTHREAD,
                THREADENTRY32,
            },
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Threading::{
                OpenThread, ResumeThread, CREATE_NO_WINDOW, CREATE_SUSPENDED, THREAD_SUSPEND_RESUME,
            },
        },
    };

    struct ProcessJob(HANDLE);

    // HANDLE is an opaque OS kernel handle safe to move across threads.
    unsafe impl Send for ProcessJob {}

    impl ProcessJob {
        fn new() -> Result<Self> {
            let job = unsafe { CreateJobObjectW(null(), null()) };
            if job.is_null() {
                return Err(io::Error::last_os_error())
                    .context("Could not create Windows Job Object");
            }
            let guard = Self(job);
            let mut info = JOBOBJECT_EXTENDED_LIMIT_INFORMATION::default();
            info.BasicLimitInformation.LimitFlags = JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE;
            let ok = unsafe {
                SetInformationJobObject(
                    guard.0,
                    JobObjectExtendedLimitInformation,
                    (&raw const info).cast(),
                    size_of::<JOBOBJECT_EXTENDED_LIMIT_INFORMATION>() as u32,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error())
                    .context("Could not configure Windows Job Object");
            }
            Ok(guard)
        }

        fn assign(&self, child: &std::process::Child) -> Result<()> {
            let ok = unsafe { AssignProcessToJobObject(self.0, child.as_raw_handle()) };
            if ok == 0 {
                return Err(io::Error::last_os_error())
                    .context("Could not assign bash process to Windows Job Object");
            }
            Ok(())
        }

        fn terminate(&self) {
            unsafe {
                TerminateJobObject(self.0, 1);
            }
        }
    }

    impl Drop for ProcessJob {
        fn drop(&mut self) {
            unsafe {
                CloseHandle(self.0);
            }
        }
    }

    fn open_process_threads(pid: u32) -> Result<Vec<OwnedHandle>> {
        const MIN_THREAD_ENTRY: u32 =
            (offset_of!(THREADENTRY32, th32OwnerProcessID) + size_of::<u32>()) as u32;
        let mut snapshot = None;
        for _ in 0..16 {
            let handle = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPTHREAD, 0) };
            if handle != INVALID_HANDLE_VALUE {
                snapshot = Some(unsafe { OwnedHandle::from_raw_handle(handle) });
                break;
            }
            let err = io::Error::last_os_error();
            if err.raw_os_error() == Some(ERROR_BAD_LENGTH as i32) {
                std::thread::yield_now();
                continue;
            }
            return Err(err).context("Could not snapshot threads to resume bash");
        }
        let snapshot = snapshot.context("Could not snapshot threads to resume bash")?;
        let mut entry = THREADENTRY32 {
            dwSize: size_of::<THREADENTRY32>() as u32,
            ..Default::default()
        };
        let mut ok = unsafe { Thread32First(snapshot.as_raw_handle(), &raw mut entry) };
        let mut threads = Vec::new();
        while ok != 0 {
            if entry.dwSize >= MIN_THREAD_ENTRY && entry.th32OwnerProcessID == pid {
                let thread = unsafe { OpenThread(THREAD_SUSPEND_RESUME, 0, entry.th32ThreadID) };
                if thread.is_null() {
                    return Err(io::Error::last_os_error())
                        .context("Could not open bash main thread");
                }
                threads.push(unsafe { OwnedHandle::from_raw_handle(thread) });
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            ok = unsafe { Thread32Next(snapshot.as_raw_handle(), &raw mut entry) };
        }
        ensure!(!threads.is_empty(), "Could not locate bash main thread");
        Ok(threads)
    }

    fn resume_threads(threads: &[OwnedHandle]) -> Result<()> {
        for thread in threads {
            if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
                return Err(io::Error::last_os_error())
                    .context("Could not resume bash main thread");
            }
        }
        Ok(())
    }

    enum Launch {
        Running(std::process::Child),
        TimedOut(Option<std::process::Child>),
        Failed(anyhow::Error, Option<std::process::Child>),
    }

    pub(super) async fn exec_windows<G>(
        command: &str,
        cwd: &str,
        deadline: tokio::time::Instant,
        stop: &CancellationToken,
        authorize: impl FnOnce() -> Result<G>,
    ) -> Result<BashOutput> {
        let job = ProcessJob::new()?;
        // std::io::pipe() creates non-inheritable handles; std::process::Command
        // serializes inheritable duplication behind its process-wide spawn lock
        // and searches PATH without including the desktop process's working dir.
        let (mut reader, writer) = std::io::pipe().context("Could not create bash output pipe")?;
        let mut cmd = std::process::Command::new(resolve_windows_bash());
        cmd.args(["-c", command])
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::from(
                writer
                    .try_clone()
                    .context("Could not duplicate bash output pipe")?,
            ))
            .stderr(Stdio::from(writer))
            .creation_flags(CREATE_NO_WINDOW | CREATE_SUSPENDED);

        let launch = {
            let _gate = authorize()?;
            if tokio::time::Instant::now() >= deadline {
                Launch::TimedOut(None)
            } else {
                // Spawn suspended so the process joins the Job Object before its first
                // instruction executes, while keeping the authorization gate held through
                // Job assignment, thread lookup, final deadline/cancel recheck, and resume.
                match cmd.spawn().context("Could not start bash") {
                    Err(error) => Launch::Failed(error, None),
                    Ok(mut child) => {
                        drop(cmd);
                        if let Err(error) = job.assign(&child) {
                            let _ = child.kill();
                            Launch::Failed(error, Some(child))
                        } else {
                            match open_process_threads(child.id()) {
                                Err(error) => {
                                    job.terminate();
                                    Launch::Failed(error, Some(child))
                                }
                                Ok(threads) => {
                                    if tokio::time::Instant::now() >= deadline {
                                        job.terminate();
                                        Launch::TimedOut(Some(child))
                                    } else if stop.is_cancelled() {
                                        job.terminate();
                                        Launch::Failed(
                                            anyhow::anyhow!("Command aborted"),
                                            Some(child),
                                        )
                                    } else if let Err(error) = resume_threads(&threads) {
                                        job.terminate();
                                        Launch::Failed(error, Some(child))
                                    } else {
                                        Launch::Running(child)
                                    }
                                }
                            }
                        }
                    }
                }
            }
        };
        let mut child = match launch {
            Launch::Running(child) => child,
            Launch::TimedOut(child) => {
                if let Some(mut child) = child {
                    let _ = child.wait();
                }
                return Ok(OutputTail::default().finish(None, true));
            }
            Launch::Failed(error, child) => {
                if let Some(mut child) = child {
                    let _ = child.wait();
                }
                return Err(error);
            }
        };

        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(16);
        let reader_task = tokio::task::spawn_blocking(move || -> io::Result<Option<i64>> {
            let mut buf = [0u8; 8192];
            loop {
                let count = reader.read(&mut buf)?;
                if count == 0 {
                    break;
                }
                if tx.blocking_send(buf[..count].to_vec()).is_err() {
                    return Ok(None);
                }
            }
            drop(tx);
            let status = child.wait()?;
            // Preserve the raw unsigned Win32 exit code instead of sign-extending high-bit codes.
            Ok(status.code().map(|code| i64::from(code as u32)))
        });

        let mut tail = OutputTail::default();
        let run = async {
            while let Some(chunk) = rx.recv().await {
                tail.push(&chunk);
            }
            reader_task
                .await
                .map_err(|error| io::Error::other(error.to_string()))?
        };
        let result = tokio::select! { biased;
            _ = stop.cancelled() => None,
            result = tokio::time::timeout_at(deadline, run) => Some(result),
        };
        if let Some(Ok(Ok(exit_code))) = result {
            return Ok(tail.finish(exit_code, false));
        }
        drop(rx);
        job.terminate();
        drop(job);
        match result {
            None => bail!("Command aborted"),
            Some(Ok(Err(err))) => Err(err.into()),
            _ => Ok(tail.finish(None, true)),
        }
    }
}

#[derive(Default)]
pub(crate) struct OutputTail {
    bytes: VecDeque<u8>,
    truncated: bool,
}

// Scope the observer to one invocation on local, Windows and SSH transports.
pub(crate) type Observer = std::sync::Arc<dyn Fn(&[u8]) + Send + Sync>;
tokio::task_local! { pub(crate) static OBSERVER: Observer; }

impl OutputTail {
    pub fn push(&mut self, chunk: &[u8]) {
        let _ = OBSERVER.try_with(|on_chunk| on_chunk(chunk));
        let excess = (self.bytes.len() + chunk.len()).saturating_sub(OUTPUT_LIMIT);
        self.truncated |= excess > 0;
        self.bytes.drain(..excess.min(self.bytes.len()));
        self.bytes
            .extend(&chunk[chunk.len().saturating_sub(OUTPUT_LIMIT)..]);
    }

    pub fn finish(mut self, exit_code: Option<i64>, timed_out: bool) -> BashOutput {
        // The first retained byte may be in the middle of a UTF-8 code point.
        if self.truncated {
            while self.bytes.front().is_some_and(|b| b & 0xc0 == 0x80) {
                self.bytes.pop_front();
            }
        }
        let mut output = String::from_utf8_lossy(self.bytes.make_contiguous()).into_owned();
        // Replacement characters for binary output can also expand the UTF-8 payload.
        if output.len() > OUTPUT_LIMIT {
            let start = output.ceil_char_boundary(output.len() - OUTPUT_LIMIT);
            output.drain(..start);
            self.truncated = true;
        }
        BashOutput {
            exit_code,
            output,
            truncated: self.truncated,
            timed_out,
        }
    }
}

#[derive(Debug)]
pub struct BashOutput {
    pub exit_code: Option<i64>,
    pub output: String,
    pub truncated: bool,
    pub timed_out: bool,
}

pub(crate) async fn exec_local<G>(
    command: &str,
    cwd: &str,
    deadline: tokio::time::Instant,
    stop: &CancellationToken,
    authorize: impl FnOnce() -> Result<G>,
) -> Result<BashOutput> {
    ensure!(!stop.is_cancelled(), "Command aborted");
    ensure!(
        std::path::Path::new(cwd).is_dir(),
        "Working directory does not exist: {cwd}"
    );
    #[cfg(windows)]
    {
        win::exec_windows(command, cwd, deadline, stop, authorize).await
    }
    #[cfg(unix)]
    {
        let mut cmd = Command::new("bash");
        cmd.args(["-c", command])
            .current_dir(cwd)
            .stdin(Stdio::null())
            .kill_on_drop(true);
        let mut reader = {
            let (tx, rx) = tokio::net::unix::pipe::pipe()?;
            let writer = tx.into_blocking_fd()?;
            cmd.process_group(0)
                .stdout(writer.try_clone()?)
                .stderr(writer);
            rx
        };
        let mut child = {
            let _gate = authorize()?;
            if tokio::time::Instant::now() >= deadline {
                return Ok(OutputTail::default().finish(None, true));
            }
            cmd.spawn().context("Could not start bash")?
        };
        drop(cmd);
        let group = child.id().context("Missing bash process ID")? as i32;
        let mut tail = OutputTail::default();
        let run = async {
            let mut buf = [0; 8192];
            loop {
                let count = reader.read(&mut buf).await?;
                if count == 0 {
                    break;
                }
                tail.push(&buf[..count]);
            }
            child.wait().await
        };
        let result = tokio::select! { biased;
            _ = stop.cancelled() => None,
            result = tokio::time::timeout_at(deadline, run) => Some(result),
        };
        if let Some(Ok(Ok(status))) = result {
            return Ok(tail.finish(status.code().map(i64::from), false));
        }
        // The leader is still unreaped, so its group ID cannot have been recycled.
        unsafe {
            libc::killpg(group, libc::SIGKILL);
        }
        let _ = child.kill().await;
        match result {
            None => bail!("Command aborted"),
            Some(Ok(Err(err))) => Err(err.into()),
            _ => Ok(tail.finish(None, true)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;
    use tokio::time::Instant;

    #[cfg(unix)]
    #[tokio::test]
    async fn local_bash_combines_streams_and_preserves_nonzero_status() -> Result<()> {
        let output = exec_local(
            "printf out; printf err >&2; exit 7",
            "/",
            Instant::now() + Duration::from_secs(2),
            &CancellationToken::new(),
            || Ok(()),
        )
        .await?;
        assert_eq!(output.output, "outerr");
        assert_eq!(output.exit_code, Some(7));
        assert!(!output.timed_out && !output.truncated);
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn local_bash_preserves_utf8_in_rolling_tail() -> Result<()> {
        let output = exec_local(
            "printf '%080000d' 0 | tr 0 x; printf '日%.0s' {1..30000}",
            "/",
            Instant::now() + Duration::from_secs(5),
            &CancellationToken::new(),
            || Ok(()),
        )
        .await?;
        assert!(output.truncated);
        assert_eq!(output.output, "日".repeat(OUTPUT_LIMIT / 3));
        Ok(())
    }

    #[test]
    fn windows_bash_prefers_git_bash_over_wsl_stub() {
        use std::path::PathBuf;
        let system32 = PathBuf::from("C:/Windows/System32");
        let wsl = system32.join("bash.exe");
        let program_files = PathBuf::from("C:/Program Files");
        let git_bash = program_files.join("Git").join("bin").join("bash.exe");
        let picked = select_windows_bash(
            &[Some(program_files), None],
            std::slice::from_ref(&system32),
            Some(r"C:\Windows"),
            |p| p == git_bash.as_path() || p == wsl.as_path(),
        );
        assert_eq!(picked, git_bash);

        let custom_cmd = PathBuf::from("D:/Tools/Git/cmd");
        let custom_git = custom_cmd.join("git.exe");
        let custom_bash = PathBuf::from("D:/Tools/Git").join("bin").join("bash.exe");
        let picked_from_git = select_windows_bash(
            &[None, None],
            &[system32, custom_cmd],
            Some(r"C:\Windows"),
            |p| p == wsl.as_path() || p == custom_git.as_path() || p == custom_bash.as_path(),
        );
        assert_eq!(picked_from_git, custom_bash);
    }

    #[tokio::test]
    async fn local_timeout_and_abort_kill_descendants_holding_output_open() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().to_str().unwrap();
        let (timeout_ms, sleep_secs, wait_started_secs, settle_ms) = if cfg!(windows) {
            (1800, "4", 6, 4500)
        } else {
            (250, "0.7", 3, 800)
        };
        for (abort, wait_for_child) in [(false, true), (true, true), (false, false), (true, false)]
        {
            let stop = CancellationToken::new();
            let timeout = if abort {
                Duration::from_secs(10)
            } else {
                Duration::from_millis(timeout_ms)
            };
            let script = if wait_for_child {
                format!(
                    "printf ready; (sleep {sleep_secs}; touch survived) & echo $! > started; wait"
                )
            } else {
                // Bash exits immediately while the background descendant keeps stdout open.
                format!("printf ready; (sleep {sleep_secs}; touch survived) & echo $! > started")
            };
            let run = exec_local(&script, dir, Instant::now() + timeout, &stop, || Ok(()));
            let cancel = async {
                if abort {
                    tokio::time::timeout(Duration::from_secs(wait_started_secs), async {
                        while !root.path().join("started").exists() {
                            tokio::time::sleep(Duration::from_millis(10)).await;
                        }
                    })
                    .await?;
                    stop.cancel();
                }
                Ok::<_, anyhow::Error>(())
            };
            let (result, cancelled) = tokio::join!(run, cancel);
            cancelled?;
            if abort {
                assert_eq!(result.unwrap_err().to_string(), "Command aborted");
            } else {
                let output = result?;
                assert!(
                    output.timed_out && output.exit_code.is_none(),
                    "expected timeout for wait_for_child={wait_for_child}, got {output:?}"
                );
                assert_eq!(output.output, "ready");
            }
            std::fs::remove_file(root.path().join("started"))?;
        }
        tokio::time::sleep(Duration::from_millis(settle_ms)).await;
        assert!(!root.path().join("survived").exists());
        Ok(())
    }
}
