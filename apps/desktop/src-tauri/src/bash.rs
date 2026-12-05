use anyhow::{bail, ensure, Context, Result};
use std::{collections::VecDeque, process::Stdio};
use tokio::{io::AsyncReadExt, process::Command};
use tokio_util::sync::CancellationToken;

const OUTPUT_LIMIT: usize = 64 * 1024;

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
    let mut cmd = Command::new("bash");
    cmd.args(["-c", command])
        .current_dir(cwd)
        .stdin(Stdio::null())
        .kill_on_drop(true);
    #[cfg(unix)]
    let mut reader = {
        let (tx, rx) = tokio::net::unix::pipe::pipe()?;
        let writer = tx.into_blocking_fd()?;
        cmd.process_group(0)
            .stdout(writer.try_clone()?)
            .stderr(writer);
        rx
    };
    #[cfg(not(unix))]
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    let mut child = {
        let _gate = authorize()?;
        if tokio::time::Instant::now() >= deadline {
            return Ok(OutputTail::default().finish(None, true));
        }
        cmd.spawn().context("Could not start bash")?
    };
    drop(cmd);
    #[cfg(unix)]
    let group = child.id().context("Missing bash process ID")? as i32;
    let mut tail = OutputTail::default();
    let run = async {
        let mut buf = [0; 8192];
        #[cfg(unix)]
        loop {
            let count = reader.read(&mut buf).await?;
            if count == 0 {
                break;
            }
            tail.push(&buf[..count]);
        }
        #[cfg(not(unix))]
        {
            let mut stdout = child
                .stdout
                .take()
                .ok_or_else(|| std::io::Error::other("Missing stdout"))?;
            let mut stderr = child
                .stderr
                .take()
                .ok_or_else(|| std::io::Error::other("Missing stderr"))?;
            let mut err_buf = [0; 8192];
            let (mut out_open, mut err_open) = (true, true);
            while out_open || err_open {
                tokio::select! {
                    n = stdout.read(&mut buf), if out_open => {
                        let n = n?; out_open = n > 0; tail.push(&buf[..n]);
                    }
                    n = stderr.read(&mut err_buf), if err_open => {
                        let n = n?; err_open = n > 0; tail.push(&err_buf[..n]);
                    }
                }
            }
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
    #[cfg(unix)]
    // The leader is still unreaped, so its group ID cannot have been recycled.
    unsafe {
        libc::killpg(group, libc::SIGKILL);
    }
    #[cfg(windows)]
    if let Some(pid) = child.id() {
        // taskkill must enumerate descendants while the shell still exists.
        let result = Command::new("taskkill.exe")
            .args(["/F", "/T", "/PID", &pid.to_string()])
            .creation_flags(0x0800_0000) // CREATE_NO_WINDOW
            .output()
            .await;
        match result {
            Ok(output) if !output.status.success() => {
                log::warn!("taskkill failed for bash process {pid}: {}", output.status);
            }
            Err(error) => log::warn!("Could not terminate bash process tree {pid}: {error}"),
            _ => {}
        }
    }
    let _ = child.kill().await;
    match result {
        None => bail!("Command aborted"),
        Some(Ok(Err(err))) => Err(err.into()),
        _ => Ok(tail.finish(None, true)),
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

    #[tokio::test]
    async fn local_timeout_and_abort_kill_descendants_holding_output_open() -> Result<()> {
        let root = tempfile::tempdir()?;
        let dir = root.path().to_str().unwrap();
        for abort in [false, true] {
            let stop = CancellationToken::new();
            let timeout = if abort {
                Duration::from_secs(10)
            } else {
                Duration::from_millis(250)
            };
            let run = exec_local(
                "printf ready; (sleep 0.7; touch survived) & echo $! > started; wait",
                dir,
                Instant::now() + timeout,
                &stop,
                || Ok(()),
            );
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
