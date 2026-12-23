use crate::{
    models::*,
    ssh::{quote, Remote},
    Events,
};
use anyhow::{ensure, Context, Result};
use parking_lot::Mutex;
use portable_pty::{CommandBuilder, PtySize};
use russh::{client, ChannelMsg};
use serde_json::json;
use std::{
    collections::HashMap,
    env,
    io::{Read, Write},
    path::{Path, PathBuf},
    sync::Arc,
};

use tokio::sync::mpsc;

const INPUT_CAPACITY: usize = 64;

enum Handle {
    Local {
        master: Box<dyn portable_pty::MasterPty + Send>,
        writer: mpsc::Sender<String>,
        killer: Box<dyn portable_pty::ChildKiller + Send + Sync>,
    },
    Remote(
        Arc<russh::ChannelWriteHalf<client::Msg>>,
        tokio_util::sync::CancellationToken,
    ),
}
#[derive(Clone, Copy, PartialEq, serde::Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum SubscriptionCli {
    Claude,
    Gemini,
}

impl SubscriptionCli {
    fn executable(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Gemini => "agy",
        }
    }

    fn resolve(self, home: &Path) -> Result<PathBuf> {
        let name = self.executable();
        let executable = if cfg!(windows) {
            format!("{name}.exe")
        } else {
            name.to_owned()
        };
        let mut dirs = vec![home.join(".local/bin")];
        #[cfg(target_os = "macos")]
        dirs.extend([
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        if let Some(path) = env::var_os("PATH") {
            dirs.extend(env::split_paths(&path).filter(|p| p.is_absolute()));
        }
        dirs.into_iter()
            .map(|dir| dir.join(&executable))
            .find(|path| path.is_file())
            .with_context(|| format!("请先安装官方客户端 {name}"))
    }
}

#[derive(Clone, Default)]
pub struct Terminals(Arc<Mutex<HashMap<String, Handle>>>);
impl Terminals {
    pub fn active_count(&self) -> usize {
        self.0.lock().len()
    }
    pub fn has(&self, id: &str) -> bool {
        self.0.lock().contains_key(id)
    }

    pub async fn open(
        &self,
        id: String,
        f: ProjectFolder,
        remote: Option<&Remote>,
        cols: u16,
        rows: u16,
        events: Events,
    ) -> Result<TerminalSessionInfo> {
        let size = size(cols, rows)?;
        let info = TerminalSessionInfo {
            id: id.clone(),
            folder_id: f.id,
            location_type: f.location_type,
            node_host: f.ssh_server_id.unwrap_or_else(|| "local".into()),
            cwd: f.path.clone(),
            cols: cols.into(),
            rows: rows.into(),
        };
        let registry = self.clone();
        if let Some(r) = remote {
            let task = r.pty_tasks.token();
            ensure!(!r.closing.is_cancelled(), "SSH connection closing");
            let open = async {
                let mut ch = r.channel().await?;
                ch.request_pty(true, "xterm-256color", cols.into(), rows.into(), 0, 0, &[])
                    .await?;
                wait_success(&mut ch).await?;
                ch.request_shell(true).await?;
                wait_success(&mut ch).await?;
                let (rd, wr) = ch.split();
                wr.data_bytes(format!("cd -- {} || exit\n", quote(&f.path)))
                    .await?;
                Ok::<_, anyhow::Error>((rd, wr))
            };
            let (mut rd, wr) = tokio::select! { biased;
                _ = r.closing.cancelled() => anyhow::bail!("SSH connection closing"),
                opened = open => opened?
            };
            let closing = r.closing.clone();
            let stop = closing.child_token();
            let wr = Arc::new(wr);
            self.0
                .lock()
                .insert(id.clone(), Handle::Remote(wr.clone(), stop.clone()));
            tokio::spawn(async move {
                let _task = task;
                let mut code = None;
                let mut decoder = Decoder::default();
                while let Some(m) = tokio::select! {_=stop.cancelled()=>None, m=rd.wait()=>m} {
                    match m {
                        ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                            decoder.emit(&events, &id, &data)
                        }
                        ChannelMsg::ExitStatus { exit_status } => code = Some(exit_status),
                        ChannelMsg::Close => break,
                        _ => {}
                    }
                }
                if closing.is_cancelled() {
                    let _ = wr.eof().await;
                    let _ = wr.close().await;
                }
                decoder.finish(&events, &id);
                registry.finished(&events, &id, code);
            });
        } else {
            self.open_local(&info, size, CommandBuilder::new_default_prog(), events)?;
        }
        Ok(info)
    }

    pub fn open_subscription(
        &self,
        id: String,
        provider: SubscriptionCli,
        cols: u16,
        rows: u16,
        events: Events,
    ) -> Result<TerminalSessionInfo> {
        let home = dirs::home_dir().context("home directory unavailable")?;
        let cmd = CommandBuilder::new(provider.resolve(&home)?);
        let info = TerminalSessionInfo {
            id,
            folder_id: String::new(),
            location_type: FolderLocationType::Local,
            node_host: "local".into(),
            cwd: home.to_string_lossy().into_owned(),
            cols: cols.into(),
            rows: rows.into(),
        };
        self.open_local(&info, size(cols, rows)?, cmd, events)?;
        Ok(info)
    }

    fn open_local(
        &self,
        info: &TerminalSessionInfo,
        size: PtySize,
        mut cmd: CommandBuilder,
        events: Events,
    ) -> Result<()> {
        let pair = portable_pty::native_pty_system().openpty(size)?;
        let mut read = pair.master.try_clone_reader()?;
        let mut writer = pair.master.take_writer()?;
        let (input, mut queue) = mpsc::channel::<String>(INPUT_CAPACITY);
        std::thread::Builder::new()
            .name("marisa-pty-input".into())
            .spawn(move || {
                while let Some(data) = queue.blocking_recv() {
                    if writer
                        .write_all(data.as_bytes())
                        .and_then(|_| writer.flush())
                        .is_err()
                    {
                        break;
                    }
                }
            })?;
        cmd.cwd(&info.cwd);
        cmd.env("TERM", "xterm-256color");
        let mut child = pair.slave.spawn_command(cmd)?;
        drop(pair.slave);
        let killer = child.clone_killer();
        let id = info.id.clone();
        let reader = {
            let events = events.clone();
            let id = id.clone();
            std::thread::Builder::new()
                .name("marisa-pty-read".into())
                .spawn(move || {
                    let mut buf = [0; 8192];
                    let mut decoder = Decoder::default();
                    while let Ok(n) = read.read(&mut buf) {
                        if n == 0 {
                            break;
                        }
                        decoder.emit(&events, &id, &buf[..n]);
                    }
                    decoder.finish(&events, &id);
                })?
        };
        self.0.lock().insert(
            id.clone(),
            Handle::Local {
                master: pair.master,
                writer: input,
                killer,
            },
        );
        let registry = self.clone();
        let wait_id = id.clone();
        if let Err(err) = std::thread::Builder::new()
            .name("marisa-pty-wait".into())
            .spawn(move || {
                let code = child.wait().ok().map(|s| s.exit_code());
                // Drop master outside the lock. On Windows ConPTY, ClosePseudoConsole
                // flushes remaining output and signals EOF to `marisa-pty-read`, which
                // must drain concurrently to avoid deadlocking.
                let handle = registry.0.lock().remove(&wait_id);
                drop(handle);
                let _ = reader.join();
                registry.finished(&events, &wait_id, code);
            })
        {
            let handle = self.0.lock().remove(&id);
            drop(handle);
            return Err(err.into());
        }
        Ok(())
    }

    fn finished(&self, events: &Events, id: &str, code: Option<u32>) {
        let handle = self.0.lock().remove(id);
        drop(handle);
        let _ = events(
            "marisa://terminal-closed",
            json!({"terminalId":id,"exitCode":code}),
        );
    }
    pub async fn write(&self, id: &str, data: String) -> Result<bool> {
        enum Target {
            Local(mpsc::Sender<String>),
            Remote(Arc<russh::ChannelWriteHalf<client::Msg>>),
        }
        let target = {
            let reg = self.0.lock();
            match reg.get(id).context("terminal not found")? {
                Handle::Remote(ch, _) => Target::Remote(ch.clone()),
                Handle::Local { writer, .. } => Target::Local(writer.clone()),
            }
        };
        match target {
            Target::Local(writer) => {
                writer
                    .send_timeout(data, std::time::Duration::from_millis(250))
                    .await
                    .map_err(|err| match err {
                        mpsc::error::SendTimeoutError::Timeout(_) => {
                            anyhow::anyhow!("terminal input queue is full")
                        }
                        mpsc::error::SendTimeoutError::Closed(_) => {
                            anyhow::anyhow!("terminal input is closed")
                        }
                    })?;
            }
            Target::Remote(remote) => {
                remote.data_bytes(data).await?;
            }
        }
        Ok(true)
    }
    pub async fn resize(&self, id: &str, cols: u16, rows: u16) -> Result<bool> {
        let s = size(cols, rows)?;
        let remote = {
            let reg = self.0.lock();
            match reg.get(id).context("terminal not found")? {
                Handle::Remote(ch, _) => ch.clone(),
                Handle::Local { master, .. } => {
                    master.resize(s)?;
                    return Ok(true);
                }
            }
        };
        remote.window_change(cols.into(), rows.into(), 0, 0).await?;
        Ok(true)
    }
    pub async fn close(&self, id: &str) -> Result<bool> {
        let h = self.0.lock().remove(id);
        match h {
            Some(Handle::Local {
                master,
                writer,
                mut killer,
            }) => {
                drop(writer);
                // portable-pty's WinChildKiller::kill() returns Err on TerminateProcess
                // success, and a concurrently exiting child can also fail on Unix.
                let _ = killer.kill();
                let _ = std::thread::Builder::new()
                    .name("marisa-pty-close".into())
                    .spawn(move || drop(master));
            }
            Some(Handle::Remote(ch, stop)) => {
                stop.cancel();
                let _ = ch.eof().await;
                ch.close().await?
            }
            None => return Ok(false),
        }
        Ok(true)
    }
    pub async fn shutdown(&self) {
        let ids: Vec<_> = self.0.lock().keys().cloned().collect();
        for id in ids {
            let _ = self.close(&id).await;
        }
    }
}
fn size(cols: u16, rows: u16) -> Result<PtySize> {
    ensure!(cols > 0 && rows > 0, "empty terminal size");
    Ok(PtySize {
        cols,
        rows,
        pixel_width: 0,
        pixel_height: 0,
    })
}
#[derive(Default)]
struct Decoder(Vec<u8>);
impl Decoder {
    fn emit(&mut self, events: &Events, id: &str, data: &[u8]) {
        self.0.extend_from_slice(data);
        let mut pos = 0;
        let mut text = String::new();
        while pos < self.0.len() {
            match std::str::from_utf8(&self.0[pos..]) {
                Ok(s) => {
                    text.push_str(s);
                    pos = self.0.len()
                }
                Err(e) => {
                    let end = pos + e.valid_up_to();
                    text.push_str(std::str::from_utf8(&self.0[pos..end]).unwrap());
                    pos = end;
                    if let Some(n) = e.error_len() {
                        text.push('\u{fffd}');
                        pos += n
                    } else {
                        break;
                    }
                }
            }
        }
        self.0.drain(..pos);
        if !text.is_empty() {
            let _ = events(
                "marisa://terminal-output",
                json!({"terminalId":id,"data":text}),
            );
        }
    }
    fn finish(&mut self, events: &Events, id: &str) {
        if !self.0.is_empty() {
            let _ = events(
                "marisa://terminal-output",
                json!({"terminalId":id,"data":"\u{fffd}"}),
            );
        }
    }
}

async fn wait_success(ch: &mut russh::Channel<client::Msg>) -> Result<()> {
    tokio::time::timeout(std::time::Duration::from_secs(10), async {
        loop {
            match ch.wait().await {
                Some(ChannelMsg::Success) => return Ok(()),
                Some(ChannelMsg::Failure | ChannelMsg::Close | ChannelMsg::Eof) | None => {
                    anyhow::bail!("SSH server rejected terminal request")
                }
                _ => {}
            }
        }
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::time::Duration;

    #[tokio::test]
    async fn local_terminal_exits_and_emits_closed_event() -> Result<()> {
        let terms = Terminals::default();
        let id = crate::db::id();
        let cwd = std::env::temp_dir();
        let info = TerminalSessionInfo {
            id: id.clone(),
            folder_id: String::new(),
            location_type: FolderLocationType::Local,
            node_host: "local".into(),
            cwd: cwd.to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
        };
        #[cfg(windows)]
        let cmd = {
            let mut cmd = CommandBuilder::new("cmd.exe");
            cmd.args(["/C", "echo marisa-pty-done"]);
            cmd
        };
        #[cfg(not(windows))]
        let cmd = {
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "printf marisa-pty-done"]);
            cmd
        };
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        terms.open_local(
            &info,
            size(80, 24)?,
            cmd,
            Arc::new(move |e, v| {
                tx.send((e.to_owned(), v))?;
                Ok(())
            }),
        )?;
        let (output, exit_code) = tokio::time::timeout(Duration::from_secs(10), async {
            let mut output = String::new();
            let mut answered_dsr = false;
            while let Some((name, v)) = rx.recv().await {
                if name == "marisa://terminal-output" {
                    if let Some(data) = v["data"].as_str() {
                        output.push_str(data);
                        if !answered_dsr && output.contains("\x1b[6n") {
                            answered_dsr = true;
                            let _ = terms.write(&id, "\x1b[1;1R".into()).await;
                        }
                    }
                } else if name == "marisa://terminal-closed" {
                    return Ok::<_, anyhow::Error>((output, v["exitCode"].as_u64()));
                }
            }
            anyhow::bail!("missing PTY closed event")
        })
        .await??;
        assert!(output.contains("marisa-pty-done"), "output={output:?}");
        assert_eq!(exit_code, Some(0));
        assert_eq!(terms.active_count(), 0);
        Ok(())
    }

    #[tokio::test]
    async fn local_terminal_close_terminates_running_child() -> Result<()> {
        let terms = Terminals::default();
        let id = crate::db::id();
        let cwd = std::env::temp_dir();
        let info = TerminalSessionInfo {
            id: id.clone(),
            folder_id: String::new(),
            location_type: FolderLocationType::Local,
            node_host: "local".into(),
            cwd: cwd.to_string_lossy().into_owned(),
            cols: 80,
            rows: 24,
        };
        let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
        terms.open_local(
            &info,
            size(80, 24)?,
            CommandBuilder::new_default_prog(),
            Arc::new(move |e, v| {
                tx.send((e.to_owned(), v))?;
                Ok(())
            }),
        )?;
        assert!(terms.close(&id).await?);
        assert!(!terms.close(&id).await?);
        assert_eq!(terms.active_count(), 0);
        tokio::time::timeout(Duration::from_secs(10), async {
            while let Some((name, _)) = rx.recv().await {
                if name == "marisa://terminal-closed" {
                    return Ok::<_, anyhow::Error>(());
                }
            }
            anyhow::bail!("missing PTY closed event after close")
        })
        .await??;
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn full_local_input_does_not_block_close_or_shutdown() -> Result<()> {
        for shutdown in [false, true] {
            let terms = Terminals::default();
            let id = crate::db::id();
            let info = TerminalSessionInfo {
                id: id.clone(),
                folder_id: String::new(),
                location_type: FolderLocationType::Local,
                node_host: "local".into(),
                cwd: "/".into(),
                cols: 80,
                rows: 24,
            };
            let mut cmd = CommandBuilder::new("/bin/sh");
            cmd.args(["-c", "stty raw -echo && printf ready && exec sleep 10"]);
            let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
            terms.open_local(
                &info,
                size(80, 24)?,
                cmd,
                Arc::new(move |e, v| {
                    tx.send((e.to_owned(), v))?;
                    Ok(())
                }),
            )?;
            tokio::time::timeout(Duration::from_secs(3), async {
                let mut output = String::new();
                while !output.contains("ready") {
                    let (_, v) = rx.recv().await.context("PTY closed before ready")?;
                    output.push_str(v["data"].as_str().unwrap_or(""));
                }
                anyhow::Ok(())
            })
            .await??;
            let start = std::time::Instant::now();
            terms.write(&id, "x".repeat(4 * 1024 * 1024)).await?;
            tokio::time::timeout(Duration::from_secs(2), async {
                loop {
                    if matches!(terms.0.lock().get(&id), Some(Handle::Local {writer, ..}) if writer.capacity() == INPUT_CAPACITY) { break; }
                    tokio::task::yield_now().await;
                }
            }).await?;
            for _ in 0..INPUT_CAPACITY {
                terms.write(&id, "x".into()).await?;
            }
            assert!(terms
                .write(&id, "x".into())
                .await
                .unwrap_err()
                .to_string()
                .contains("full"));
            if shutdown {
                terms.shutdown().await;
            } else {
                assert!(terms.close(&id).await?);
            }
            assert!(start.elapsed() < Duration::from_secs(3));
            assert_eq!(terms.active_count(), 0);
            tokio::time::timeout(Duration::from_secs(3), async {
                while let Some((name, _)) = rx.recv().await {
                    if name == "marisa://terminal-closed" {
                        return Ok::<_, anyhow::Error>(());
                    }
                }
                anyhow::bail!("missing PTY exit")
            })
            .await??;
        }
        Ok(())
    }
}
