use anyhow::{bail, ensure, Context, Result};
use std::collections::VecDeque;
use std::process::Stdio;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
use tokio::{io::AsyncReadExt, process::Command};

const OUTPUT_LIMIT: usize = 64 * 1024;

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

    fn powershell_path() -> Result<std::path::PathBuf> {
        let path = std::env::var_os("PATH").unwrap_or_default();
        let on_path = |name: &str| {
            std::env::split_paths(&path)
                .filter(|dir| dir.is_absolute())
                .map(|dir| dir.join(name))
                .find(|exe| exe.is_file())
        };
        let installed = |root: &str, relative: &str| {
            std::env::var_os(root)
                .map(|dir| std::path::PathBuf::from(dir).join(relative))
                .filter(|exe| exe.is_file())
        };
        on_path("pwsh.exe")
            .or_else(|| installed("ProgramFiles", r"PowerShell\7\pwsh.exe"))
            .or_else(|| on_path("powershell.exe"))
            .or_else(|| {
                installed(
                    "SystemRoot",
                    r"System32\WindowsPowerShell\v1.0\powershell.exe",
                )
            })
            .context("Could not find PowerShell (pwsh.exe or powershell.exe)")
    }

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
                    .context("Could not assign PowerShell process to Windows Job Object");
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
            return Err(err).context("Could not snapshot threads to resume PowerShell");
        }
        let snapshot = snapshot.context("Could not snapshot threads to resume PowerShell")?;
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
                        .context("Could not open PowerShell main thread");
                }
                threads.push(unsafe { OwnedHandle::from_raw_handle(thread) });
            }
            entry.dwSize = size_of::<THREADENTRY32>() as u32;
            ok = unsafe { Thread32Next(snapshot.as_raw_handle(), &raw mut entry) };
        }
        ensure!(
            !threads.is_empty(),
            "Could not locate PowerShell main thread"
        );
        Ok(threads)
    }

    fn resume_threads(threads: &[OwnedHandle]) -> Result<()> {
        for thread in threads {
            if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
                return Err(io::Error::last_os_error())
                    .context("Could not resume PowerShell main thread");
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
        // serializes inheritable duplication behind its process-wide spawn lock.
        let (mut reader, writer) =
            std::io::pipe().context("Could not create PowerShell output pipe")?;
        let mut cmd = std::process::Command::new(powershell_path()?);
        cmd.args(["-NoLogo", "-NoProfile", "-NonInteractive", "-Command"])
            .arg(format!(
                "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)\n{command}"
            ))
            .current_dir(cwd)
            .stdin(Stdio::null())
            .stdout(Stdio::from(
                writer
                    .try_clone()
                    .context("Could not duplicate PowerShell output pipe")?,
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
                match cmd.spawn().context("Could not start PowerShell") {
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

    #[cfg(windows)]
    #[tokio::test]
    async fn local_powershell_preserves_quotes_utf8_and_exit_code() -> Result<()> {
        let root = tempfile::tempdir()?;
        let output = exec_local(
            r#"$value = "你好 'Marisa'"
[Console]::Write($value)
[Console]::Error.Write('!')
exit 7"#,
            root.path().to_str().unwrap(),
            Instant::now() + Duration::from_secs(10),
            &CancellationToken::new(),
            || Ok(()),
        )
        .await?;
        assert_eq!(output.output, "你好 'Marisa'!");
        assert_eq!(output.exit_code, Some(7));
        Ok(())
    }

    #[tokio::test]
    async fn local_timeout_and_abort_kill_descendants_holding_output_open() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().to_str().unwrap();
        let (timeout_ms, sleep_secs, wait_started_secs, settle_ms) = if cfg!(windows) {
            (3500, "6", 8, 6500)
        } else {
            (250, "0.7", 3, 800)
        };
        for (abort, wait_for_child) in [(false, true), (true, true), (false, false), (true, false)]
        {
            // Cancellation may land while the shell still holds its marker open.
            let started = format!("started-{abort}-{wait_for_child}");
            let marker = root.path().join(&started);
            let stop = CancellationToken::new();
            let timeout = if abort {
                Duration::from_secs(10)
            } else {
                Duration::from_millis(timeout_ms)
            };
            let script = if cfg!(windows) {
                let wait = if wait_for_child {
                    "Wait-Process -Id $child.Id"
                } else {
                    ""
                };
                format!(
                    "[Console]::Write('ready'); \
                     $child = Start-Process -FilePath (Get-Process -Id $PID).Path -NoNewWindow -PassThru \
                     -ArgumentList '-NoProfile -NonInteractive -Command Start-Sleep {sleep_secs}; Set-Content survived yes'; \
                     Set-Content {started} $child.Id; {wait}"
                )
            } else if wait_for_child {
                format!(
                    "printf ready; (sleep {sleep_secs}; touch survived) & echo $! > {started}; wait"
                )
            } else {
                // Bash exits immediately while the background descendant keeps stdout open.
                format!("printf ready; (sleep {sleep_secs}; touch survived) & echo $! > {started}")
            };
            let run = exec_local(&script, dir, Instant::now() + timeout, &stop, || Ok(()));
            let cancel = async {
                if abort {
                    tokio::time::timeout(Duration::from_secs(wait_started_secs), async {
                        while !marker.exists() {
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
            assert!(marker.is_file());
        }
        tokio::time::sleep(Duration::from_millis(settle_ms)).await;
        assert!(!root.path().join("survived").exists());
        Ok(())
    }
}
