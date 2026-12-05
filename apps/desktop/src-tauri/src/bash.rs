use anyhow::{bail, ensure, Context, Result};
use std::collections::VecDeque;
use tokio_util::sync::CancellationToken;

#[cfg(unix)]
use std::process::Stdio;
#[cfg(unix)]
use tokio::{io::AsyncReadExt, process::Command};

const OUTPUT_LIMIT: usize = 64 * 1024;

#[cfg(any(windows, test))]
fn windows_quote_arg(arg: &str) -> String {
    if !arg.is_empty() && !arg.chars().any(|c| matches!(c, ' ' | '\t' | '\n' | '\x0b' | '"')) {
        return arg.to_owned();
    }
    let mut quoted = String::with_capacity(arg.len() + 2);
    quoted.push('"');
    let mut backslashes = 0usize;
    for ch in arg.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                quoted.push('\\');
            }
            quoted.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                quoted.push('\\');
            }
            quoted.push(ch);
            backslashes = 0;
        }
    }
    for _ in 0..(backslashes * 2) {
        quoted.push('\\');
    }
    quoted.push('"');
    quoted
}

#[cfg(windows)]
mod win {
    use super::*;
    use std::{
        fs::OpenOptions,
        io::{self, Read},
        mem::size_of,
        os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
        ptr::{null, null_mut},
    };
    use windows_sys::Win32::{
        Foundation::{
            CloseHandle, SetHandleInformation, HANDLE, HANDLE_FLAG_INHERIT, WAIT_OBJECT_0,
        },
        Security::SECURITY_ATTRIBUTES,
        System::{
            JobObjects::{
                AssignProcessToJobObject, CreateJobObjectW, JobObjectExtendedLimitInformation,
                SetInformationJobObject, TerminateJobObject, JOBOBJECT_EXTENDED_LIMIT_INFORMATION,
                JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE,
            },
            Pipes::CreatePipe,
            Threading::{
                CreateProcessW, DeleteProcThreadAttributeList, GetExitCodeProcess,
                InitializeProcThreadAttributeList, ResumeThread, TerminateProcess,
                UpdateProcThreadAttribute, WaitForSingleObject, CREATE_NO_WINDOW,
                CREATE_SUSPENDED, EXTENDED_STARTUPINFO_PRESENT, INFINITE,
                LPPROC_THREAD_ATTRIBUTE_LIST, PROCESS_INFORMATION,
                PROC_THREAD_ATTRIBUTE_HANDLE_LIST, STARTF_USESTDHANDLES, STARTUPINFOEXW,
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
                return Err(io::Error::last_os_error()).context("Could not create Windows Job Object");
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

        fn assign(&self, process: &OwnedHandle) -> Result<()> {
            let ok = unsafe { AssignProcessToJobObject(self.0, process.as_raw_handle()) };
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

    struct AttrList {
        _storage: Vec<u64>,
        ptr: LPPROC_THREAD_ATTRIBUTE_LIST,
    }

    impl AttrList {
        fn with_handles(handles: &mut [HANDLE]) -> Result<Self> {
            let mut bytes = 0usize;
            unsafe {
                InitializeProcThreadAttributeList(null_mut(), 1, 0, &raw mut bytes);
            }
            ensure!(bytes > 0, "Could not size process attribute list");
            let mut storage = vec![0u64; bytes.div_ceil(size_of::<u64>())];
            let ptr = storage.as_mut_ptr().cast();
            let ok = unsafe { InitializeProcThreadAttributeList(ptr, 1, 0, &raw mut bytes) };
            if ok == 0 {
                return Err(io::Error::last_os_error())
                    .context("Could not initialize process attribute list");
            }
            let guard = Self {
                _storage: storage,
                ptr,
            };
            let ok = unsafe {
                UpdateProcThreadAttribute(
                    guard.ptr,
                    0,
                    PROC_THREAD_ATTRIBUTE_HANDLE_LIST as usize,
                    handles.as_mut_ptr().cast(),
                    std::mem::size_of_val(handles),
                    null_mut(),
                    null(),
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error())
                    .context("Could not restrict inherited process handles");
            }
            Ok(guard)
        }
    }

    impl Drop for AttrList {
        fn drop(&mut self) {
            unsafe {
                DeleteProcThreadAttributeList(self.ptr);
            }
        }
    }

    fn to_wide(value: &str) -> Vec<u16> {
        value.encode_utf16().chain(std::iter::once(0)).collect()
    }

    pub(super) async fn exec_windows<G>(
        command: &str,
        cwd: &str,
        deadline: tokio::time::Instant,
        stop: &CancellationToken,
        authorize: impl FnOnce() -> Result<G>,
    ) -> Result<BashOutput> {
        let job = ProcessJob::new()?;
        let sa = SECURITY_ATTRIBUTES {
            nLength: size_of::<SECURITY_ATTRIBUTES>() as u32,
            lpSecurityDescriptor: null_mut(),
            bInheritHandle: 1,
        };
        let mut read_raw: HANDLE = null_mut();
        let mut write_raw: HANDLE = null_mut();
        if unsafe { CreatePipe(&raw mut read_raw, &raw mut write_raw, &raw const sa, 0) } == 0 {
            return Err(io::Error::last_os_error()).context("Could not create bash output pipe");
        }
        let read_handle = unsafe { OwnedHandle::from_raw_handle(read_raw) };
        let write_handle = unsafe { OwnedHandle::from_raw_handle(write_raw) };
        if unsafe { SetHandleInformation(read_handle.as_raw_handle(), HANDLE_FLAG_INHERIT, 0) } == 0
        {
            return Err(io::Error::last_os_error())
                .context("Could not clear inherit flag on bash output reader");
        }
        let nul = OpenOptions::new()
            .read(true)
            .open("NUL")
            .context("Could not open NUL stdin")?;
        if unsafe {
            SetHandleInformation(nul.as_raw_handle(), HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT)
        } == 0
        {
            return Err(io::Error::last_os_error()).context("Could not make NUL stdin inheritable");
        }
        let mut inherit = [nul.as_raw_handle(), write_handle.as_raw_handle()];
        let attr_list = AttrList::with_handles(&mut inherit)?;
        let mut si = STARTUPINFOEXW::default();
        si.StartupInfo.cb = size_of::<STARTUPINFOEXW>() as u32;
        si.StartupInfo.dwFlags = STARTF_USESTDHANDLES;
        si.StartupInfo.hStdInput = nul.as_raw_handle();
        si.StartupInfo.hStdOutput = write_handle.as_raw_handle();
        si.StartupInfo.hStdError = write_handle.as_raw_handle();
        si.lpAttributeList = attr_list.ptr;

        let mut cmdline = to_wide(&format!("bash -c {}", windows_quote_arg(command)));
        let cwd_wide = to_wide(cwd);
        let mut pi = PROCESS_INFORMATION::default();
        let (process, thread) = {
            let _gate = authorize()?;
            if tokio::time::Instant::now() >= deadline {
                return Ok(OutputTail::default().finish(None, true));
            }
            // Spawn suspended so the process joins the Job Object before its first
            // instruction executes, preventing any descendant from escaping the job.
            let ok = unsafe {
                CreateProcessW(
                    null(),
                    cmdline.as_mut_ptr(),
                    null(),
                    null(),
                    1,
                    CREATE_SUSPENDED | CREATE_NO_WINDOW | EXTENDED_STARTUPINFO_PRESENT,
                    null(),
                    cwd_wide.as_ptr(),
                    &raw const si.StartupInfo,
                    &raw mut pi,
                )
            };
            if ok == 0 {
                return Err(io::Error::last_os_error()).context("Could not start bash");
            }
            (
                unsafe { OwnedHandle::from_raw_handle(pi.hProcess) },
                unsafe { OwnedHandle::from_raw_handle(pi.hThread) },
            )
        };
        drop(attr_list);
        drop(write_handle);
        drop(nul);

        if let Err(error) = job.assign(&process) {
            unsafe {
                TerminateProcess(process.as_raw_handle(), 1);
            }
            return Err(error);
        }
        if unsafe { ResumeThread(thread.as_raw_handle()) } == u32::MAX {
            let error = io::Error::last_os_error();
            job.terminate();
            return Err(error).context("Could not resume bash process");
        }
        drop(thread);

        let (tx, mut rx) = tokio::sync::mpsc::channel::<Vec<u8>>(16);
        let reader_task = tokio::task::spawn_blocking(move || -> io::Result<Option<i64>> {
            let mut file = std::fs::File::from(read_handle);
            let mut buf = [0u8; 8192];
            loop {
                let count = file.read(&mut buf)?;
                if count == 0 {
                    break;
                }
                if tx.blocking_send(buf[..count].to_vec()).is_err() {
                    return Ok(None);
                }
            }
            drop(tx);
            if unsafe { WaitForSingleObject(process.as_raw_handle(), INFINITE) } != WAIT_OBJECT_0 {
                return Err(io::Error::last_os_error());
            }
            let mut code = 0u32;
            if unsafe { GetExitCodeProcess(process.as_raw_handle(), &raw mut code) } == 0 {
                return Err(io::Error::last_os_error());
            }
            Ok(Some(i64::from(code)))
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

impl OutputTail {
    pub fn push(&mut self, chunk: &[u8]) {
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

    #[test]
    fn windows_argument_quoting_preserves_quotes_spaces_and_backslashes() {
        assert_eq!(windows_quote_arg("pwd"), "pwd");
        assert_eq!(windows_quote_arg(""), r#""""#);
        assert_eq!(
            windows_quote_arg(r#"printf "a b" C:\dir\"#),
            r#""printf \"a b\" C:\dir\\""#
        );
    }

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

    #[tokio::test]
    async fn local_timeout_and_abort_kill_descendants_holding_output_open() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().to_str().unwrap();
        for (abort, wait_for_child) in [(false, true), (true, true), (false, false), (true, false)]
        {
            let stop = CancellationToken::new();
            let timeout = if abort {
                Duration::from_secs(10)
            } else {
                Duration::from_millis(250)
            };
            let script = if wait_for_child {
                "printf ready; (sleep 0.7; touch survived) & echo $! > started; wait"
            } else {
                // Bash exits immediately while the background descendant keeps stdout open.
                "printf ready; (sleep 0.7; touch survived) & echo $! > started"
            };
            let run = exec_local(script, dir, Instant::now() + timeout, &stop, || Ok(()));
            let cancel = async {
                if abort {
                    tokio::time::timeout(Duration::from_secs(3), async {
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
                assert!(output.timed_out && output.exit_code.is_none());
                assert_eq!(output.output, "ready");
            }
            std::fs::remove_file(root.path().join("started"))?;
        }
        tokio::time::sleep(Duration::from_millis(800)).await;
        assert!(!root.path().join("survived").exists());
        Ok(())
    }
}
