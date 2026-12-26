//! Loopback SSH server. It implements the setup commands and a tiny SFTP filesystem,
//! Git tests execute generated Git and file-read commands against a temporary repository.
use super::*;
use anyhow::{ensure, Context, Result};
use futures_util::FutureExt;
use parking_lot::Mutex;
use russh::{
    keys::{
        ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey},
        PrivateKey,
    },
    server::{self, Auth, Msg, Session},
    Channel, ChannelId,
};
use russh_sftp::protocol::{self as sftp, StatusCode};
use serde_json::json;
use std::{
    collections::{HashMap, HashSet},
    sync::Arc,
    time::{Duration, Instant},
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};
use tokio_util::sync::CancellationToken;

#[derive(Default)]
struct Observed {
    upload: Vec<u8>,
    installed: bool,
    legacy_agent: bool,
    fail_ping_once: bool,
    stall_chmod_once: bool,
    disconnect_chmod_once: bool,
    stalled_chmod: Option<ChannelId>,
    closed_chmod: bool,
    withhold_chmod_close: bool,
    chmod_eof: CancellationToken,
    stall_upload: bool,
    upload_started: CancellationToken,
    temporary_upload: Option<String>,
    cleaned_upload: bool,
    launches: usize,
    session_calls: Vec<String>,
    ports: Vec<u32>,
    agents: HashSet<ChannelId>,
    agent_close_gate: Option<(CancellationToken, CancellationToken)>,
    terminated: bool,
    handle: Option<server::Handle>,
    sftp_sessions: usize,
    closed_sftp_sessions: HashSet<usize>,
    reclaimed_directories: Vec<(usize, String)>,
    stalled_listing: Option<usize>,
    disconnected: usize,
    transport_socket: Option<std::net::TcpStream>,
    exec_requests: usize,
    bash_scripts: Vec<String>,
    bash_terms: usize,
    bash_channel: Option<ChannelId>,
    late_open: Option<(CancellationToken, CancellationToken)>,
    late_channel: Option<ChannelId>,
    late_closed: CancellationToken,
    withhold_bash_close: bool,
    bash_waiting: CancellationToken,
    #[cfg(unix)]
    next_file_read: Option<&'static str>,
    fail_next_listing: bool,
    link_stats: Vec<String>,
    editor_files: HashMap<String, Vec<u8>>,
}
type Shared = Arc<Mutex<Observed>>;
struct Sftp {
    observed: Shared,
    session_id: usize,
    channel_closed: CancellationToken,
    directories: HashMap<String, bool>,
}
impl Drop for Sftp {
    fn drop(&mut self) {
        self.observed.lock().reclaimed_directories.extend(
            self.directories
                .drain()
                .map(|(path, _)| (self.session_id, path)),
        );
    }
}
fn attributes(kind: u32) -> sftp::FileAttributes {
    sftp::FileAttributes {
        permissions: Some(kind | 0o755),
        ..Default::default()
    }
}
fn ok(id: u32) -> sftp::Status {
    sftp::Status {
        id,
        status_code: StatusCode::Ok,
        error_message: String::new(),
        language_tag: String::new(),
    }
}
impl russh_sftp::server::Handler for Sftp {
    type Error = StatusCode;
    fn unimplemented(&self) -> StatusCode {
        StatusCode::OpUnsupported
    }
    async fn realpath(&mut self, id: u32, path: String) -> Result<sftp::Name, StatusCode> {
        let real = match path.as_str() {
            "." => "/home/test",
            "/work/link" => "/outside",
            _ => &path,
        };
        Ok(sftp::Name {
            id,
            files: vec![sftp::File::dummy(real)],
        })
    }
    async fn stat(&mut self, id: u32, path: String) -> Result<sftp::Attrs, StatusCode> {
        if let Some(data) = self.observed.lock().editor_files.get(&path) {
            let mut attrs = attributes(0o100000);
            attrs.size = Some(data.len() as u64);
            return Ok(sftp::Attrs { id, attrs });
        }
        if path == "/home/test/.marisa/bin/marisa-agent" {
            return if self.observed.lock().installed {
                Ok(sftp::Attrs {
                    id,
                    attrs: attributes(0o100000),
                })
            } else {
                Err(StatusCode::NoSuchFile)
            };
        }
        self.observed.lock().link_stats.push(path.clone());
        let attrs = match path.as_str() {
            "/home/test/apps-link" => attributes(0o040000),
            "/home/test/apps-file-link" => attributes(0o100000),
            "/home/test/apps-private-link" => return Err(StatusCode::PermissionDenied),
            _ => return Err(StatusCode::NoSuchFile),
        };
        Ok(sftp::Attrs { id, attrs })
    }
    async fn opendir(&mut self, id: u32, path: String) -> Result<sftp::Handle, StatusCode> {
        if std::mem::take(&mut self.observed.lock().fail_next_listing) {
            return Err(StatusCode::ConnectionLost);
        }
        match path.as_str() {
            "/forbidden" => return Err(StatusCode::PermissionDenied),
            "/" | "/home/test" | "/many" | "/stall" => {}
            _ => return Err(StatusCode::NoSuchFile),
        }
        self.directories.insert(path.clone(), false);
        Ok(sftp::Handle { id, handle: path })
    }
    async fn readdir(&mut self, id: u32, handle: String) -> Result<sftp::Name, StatusCode> {
        let listed = self
            .directories
            .get_mut(&handle)
            .ok_or(StatusCode::Failure)?;
        if handle == "/stall" {
            self.observed.lock().stalled_listing = Some(self.session_id);
            self.channel_closed.cancelled().await;
            return Err(StatusCode::Failure);
        }
        if std::mem::replace(listed, true) {
            return Err(StatusCode::Eof);
        }
        let files = match handle.as_str() {
            "/" => vec![sftp::File::new("home", attributes(0o040000))],
            "/many" => (0..205)
                .map(|i| sftp::File::new(format!("dir{i:03}"), attributes(0o040000)))
                .collect(),
            _ => [
                (".", 0o040000),
                ("..", 0o040000),
                (".cache", 0o040000),
                ("Apps", 0o040000),
                ("apps", 0o040000),
                ("apps-link", 0o120000),
                ("apps-file-link", 0o120000),
                ("apps-private-link", 0o120000),
                ("apps-dead-link", 0o120000),
                ("other-link", 0o120000),
                ("apps.txt", 0o100000),
                ("apps-socket", 0o140000),
            ]
            .into_iter()
            .map(|(name, kind)| sftp::File::new(name, attributes(kind)))
            .collect(),
        };
        Ok(sftp::Name { id, files })
    }
    async fn open(
        &mut self,
        id: u32,
        path: String,
        flags: sftp::OpenFlags,
        _: sftp::FileAttributes,
    ) -> Result<sftp::Handle, StatusCode> {
        if path.starts_with("/work/.marisa-") && flags.contains(sftp::OpenFlags::EXCLUDE) {
            self.observed
                .lock()
                .editor_files
                .insert(path.clone(), Vec::new());
            return Ok(sftp::Handle { id, handle: path });
        }
        if path == "/work/test.txt" && flags.contains(sftp::OpenFlags::READ) {
            return Ok(sftp::Handle { id, handle: path });
        }
        if !path.starts_with("/home/test/.marisa/bin/marisa-agent.") {
            return Err(StatusCode::PermissionDenied);
        }
        let mut observed = self.observed.lock();
        observed.upload.clear();
        observed.temporary_upload = Some(path.clone());
        Ok(sftp::Handle { id, handle: path })
    }
    async fn read(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        len: u32,
    ) -> Result<sftp::Data, StatusCode> {
        let s = self.observed.lock();
        let file = s.editor_files.get(&handle).ok_or(StatusCode::NoSuchFile)?;
        if offset >= file.len() as u64 {
            return Err(StatusCode::Eof);
        }
        let end = (offset as usize + len as usize).min(file.len());
        Ok(sftp::Data {
            id,
            data: file[offset as usize..end].to_vec(),
        })
    }
    async fn setstat(
        &mut self,
        id: u32,
        path: String,
        attrs: sftp::FileAttributes,
    ) -> Result<sftp::Status, StatusCode> {
        if !self.observed.lock().editor_files.contains_key(&path)
            || attrs.permissions != Some(0o755)
        {
            return Err(StatusCode::Failure);
        }
        Ok(ok(id))
    }
    async fn write(
        &mut self,
        id: u32,
        handle: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<sftp::Status, StatusCode> {
        if let Some(file) = self.observed.lock().editor_files.get_mut(&handle) {
            if offset != file.len() as u64 {
                return Err(StatusCode::Failure);
            }
            file.extend(data);
            return Ok(ok(id));
        }
        let stall = {
            let observed = self.observed.lock();
            observed.upload_started.cancel();
            observed.stall_upload
        };
        if stall {
            self.channel_closed.cancelled().await;
            return Err(StatusCode::Failure);
        }
        let mut s = self.observed.lock();
        if offset != s.upload.len() as u64 {
            return Err(StatusCode::Failure);
        }
        s.upload.extend(data);
        Ok(ok(id))
    }
    async fn close(&mut self, id: u32, handle: String) -> Result<sftp::Status, StatusCode> {
        self.directories.remove(&handle);
        Ok(ok(id))
    }
}
struct Host {
    identity: russh::keys::PublicKey,
    observed: Shared,
    channels: HashMap<ChannelId, Channel<Msg>>,
    sftp_channels: HashMap<ChannelId, (usize, CancellationToken)>,
    pty: Option<ChannelId>,
}
impl server::Handler for Host {
    type Error = anyhow::Error;
    async fn auth_publickey(
        &mut self,
        user: &str,
        key: server::VerifiedPublicKey<'_>,
    ) -> Result<Auth> {
        ensure!(
            user == "tester" && key.public_key == &self.identity,
            "wrong key"
        );
        Ok(Auth::Accept)
    }
    async fn auth_password(&mut self, user: &str, password: &str) -> Result<Auth> {
        ensure!(
            user == "tester" && password == "test-only",
            "unexpected credentials"
        );
        Ok(Auth::Accept)
    }
    async fn channel_open_session(
        &mut self,
        ch: Channel<Msg>,
        reply: server::ChannelOpenHandle,
        s: &mut Session,
    ) -> Result<()> {
        self.observed.lock().handle = Some(s.handle());
        let late = self.observed.lock().late_open.take();
        if let Some((entered, release)) = late {
            self.observed.lock().late_channel = Some(ch.id());
            entered.cancel();
            release.cancelled().await;
        }
        self.channels.insert(ch.id(), ch);
        reply.accept().await;
        Ok(())
    }
    async fn subsystem_request(
        &mut self,
        id: ChannelId,
        name: &str,
        s: &mut Session,
    ) -> Result<()> {
        ensure!(name == "sftp", "unexpected subsystem");
        s.channel_success(id)?;
        let stream = self.channels.remove(&id).unwrap().into_stream();
        let session_id = {
            let mut observed = self.observed.lock();
            observed.sftp_sessions += 1;
            observed.sftp_sessions
        };
        let channel_closed = CancellationToken::new();
        self.sftp_channels
            .insert(id, (session_id, channel_closed.clone()));
        let fs = Sftp {
            observed: self.observed.clone(),
            session_id,
            channel_closed,
            directories: HashMap::new(),
        };
        russh_sftp::server::run(stream, fs).await;
        Ok(())
    }
    async fn channel_close(&mut self, id: ChannelId, _: &mut Session) -> Result<()> {
        let withhold = {
            let observed = self.observed.lock();
            (observed.stalled_chmod == Some(id) && observed.withhold_chmod_close)
                || ((observed.bash_channel == Some(id) || observed.late_channel == Some(id))
                    && observed.withhold_bash_close)
        };
        if withhold {
            // Russh flushes its automatic CLOSE reply after the handler returns.
            tokio::time::sleep(Duration::from_secs(3)).await;
        }
        {
            let mut observed = self.observed.lock();
            if observed.stalled_chmod == Some(id) {
                observed.closed_chmod = true;
                observed.stalled_chmod = None;
            }
            if observed.late_channel == Some(id) {
                observed.late_closed.cancel();
                observed.late_channel = None;
            }
        }
        if let Some((session_id, cancelled)) = self.sftp_channels.remove(&id) {
            self.observed.lock().closed_sftp_sessions.insert(session_id);
            cancelled.cancel();
        }
        Ok(())
    }
    async fn exec_request(&mut self, id: ChannelId, cmd: &[u8], s: &mut Session) -> Result<()> {
        s.channel_success(id)?;
        self.observed.lock().exec_requests += 1;
        let raw = std::str::from_utf8(cmd)?;
        let output = match raw {
            script if script.starts_with("cd ") => {
                self.observed.lock().bash_scripts.push(script.to_owned());
                #[cfg(unix)]
                if script.contains("cold-ok") {
                    let output = tokio::process::Command::new("sh")
                        .arg("-c")
                        .arg(script)
                        .output()
                        .await?;
                    s.data(id, output.stdout)?;
                    s.extended_data(id, 1, output.stderr)?;
                    s.exit_status_request(id, output.status.code().unwrap_or(1) as u32)?;
                    s.eof(id)?;
                    s.close(id)?;
                    return Ok(());
                }
                if script.contains("fixture-tail") {
                    for _ in 0..10 {
                        s.data(id, "日".repeat(3000).into_bytes())?;
                    }
                } else {
                    s.data(id, b"stdout".to_vec())?;
                }
                s.extended_data(id, 1, b"stderr".to_vec())?;
                if script.contains("fixture-wait") {
                    self.observed.lock().bash_channel = Some(id);
                    self.observed.lock().bash_waiting.cancel();
                    return Ok(());
                }
                s.exit_status_request(id, 7)?;
                s.eof(id)?;
                s.close(id)?;
                return Ok(());
            }
            #[cfg(unix)]
            c if c.starts_with("LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git ")
                || c.starts_with("sh -c ") =>
            {
                let c = if c.starts_with("sh -c ") {
                    self.observed.lock().next_file_read.take().unwrap_or(c)
                } else {
                    c
                };
                let output = tokio::process::Command::new("sh")
                    .args(["-c", c])
                    .output()
                    .await?;
                if !output.stdout.is_empty() {
                    s.data(id, output.stdout)?;
                }
                if !output.stderr.is_empty() {
                    s.extended_data(id, 1, output.stderr)?;
                }
                s.exit_status_request(id, output.status.code().unwrap_or(1) as u32)?;
                s.eof(id)?;
                s.close(id)?;
                return Ok(());
            }
            c if c.starts_with("mv -fT -- ") => {
                let mut s = self.observed.lock();
                let tmp = s
                    .editor_files
                    .keys()
                    .find(|k| k.starts_with("/work/.marisa-"))
                    .context("missing editor staging file")?
                    .clone();
                ensure!(c == format!("mv -fT -- {} '/work/test.txt'", ssh::quote(&tmp)));
                let data = s.editor_files.remove(&tmp).unwrap();
                s.editor_files.insert("/work/test.txt".to_owned(), data);
                None
            }
            "uname -s" => Some("Linux\n"),
            "uname -m" => Some("aarch64\n"),
            c if c.starts_with("umask 077 && mkdir") => {
                ensure!(
                    self.observed.lock().stalled_chmod.is_none(),
                    "next candidate started before channel close"
                );
                None
            }
            c if c.starts_with("rm -f ") => {
                let mut observed = self.observed.lock();
                let path = observed.temporary_upload.take().unwrap();
                ensure!(
                    c == format!("rm -f {}", ssh::quote(&path)),
                    "unexpected cleanup path"
                );
                observed.cleaned_upload = true;
                None
            }
            c if c.starts_with("chmod 700 ") && c.contains("mv -f") => {
                let mut observed = self.observed.lock();
                if std::mem::take(&mut observed.disconnect_chmod_once) {
                    anyhow::bail!("fixture disconnect before channel close");
                }
                if std::mem::take(&mut observed.stall_chmod_once) {
                    observed.stalled_chmod = Some(id);
                    if observed.withhold_chmod_close {
                        // Exceed the command output limit to enter cleanup immediately.
                        s.data(id, vec![0; 65536])?;
                    }
                    return Ok(());
                }
                observed.installed = true;
                observed.legacy_agent = false;
                None
            }
            "exec \"$HOME/.marisa/bin/marisa-agent\" --mode remote-agent" => {
                let (legacy, fail_ping) = {
                    let mut observed = self.observed.lock();
                    observed.agents.insert(id);
                    observed.launches += 1;
                    (
                        observed.legacy_agent,
                        std::mem::take(&mut observed.fail_ping_once),
                    )
                };
                let stream = self.channels.remove(&id).unwrap().into_stream();
                let (r, w) = tokio::io::split(stream);
                let observed = self.observed.clone();
                let p = rpc_peer::Peer::spawn(
                    r,
                    w,
                    Arc::new(move |m, params| {
                        if m.starts_with("session.") {
                            observed.lock().session_calls.push(m.clone());
                        }
                        async move {
                            ensure!(!fail_ping, "agent startup error");
                            match m.as_str() {
                                "runtime.listModels" => return Ok(json!({"models":[]})),
                                "session.prompt" => return Ok(json!({"accepted":true})),
                                "session.open" => return Ok(json!({"sessionId":params["session"]["id"]})),
                                "session.abort" => return Ok(json!({"aborted":true})),
                                "session.close" => return Ok(json!({"closed":true})),
                                "runtime.configureNetwork" => return Ok(json!({"ok":true})),
                                "runtime.ping" => {}
                                _ => anyhow::bail!("unknown mock method {m}"),
                            }
                            let mut result = json!({"mode":"remote-agent","version":"fixture","activeSessions":0,"customModels":true,"agentTools":true,"turnIds":true});
                            if !legacy { result["memoryPlugin"] = json!(true); result["experimentsPlugin"] = json!(true); result["marisaDocs"] = json!(true); result["networkSettings"] = json!(true); result["teamMail"] = json!(true); result["approvalRecheck"] = json!(true); result["sideChatTools"] = json!(true); result["sideChatHistory"] = json!(true); result["desktopMcp"] = json!(true); result["historyChunks"] = json!(true); }
                            Ok(result)
                        }.boxed()
                    }),
                );
                tokio::spawn(async move {
                    p.closed().cancelled().await;
                });
                return Ok(());
            }
            _ => anyhow::bail!("unexpected command"),
        };
        if let Some(out) = output {
            s.data(id, out.as_bytes().to_vec())?
        }
        s.exit_status_request(id, 0)?;
        s.eof(id)?;
        s.close(id)?;
        Ok(())
    }
    async fn tcpip_forward(&mut self, addr: &str, port: &mut u32, _: &mut Session) -> Result<bool> {
        ensure!(addr == "127.0.0.1" && *port == 0, "unexpected listener");
        let mut state = self.observed.lock();
        *port = 45001 + state.ports.len() as u32;
        state.ports.push(*port);
        Ok(true)
    }
    async fn pty_request(
        &mut self,
        id: ChannelId,
        term: &str,
        _: u32,
        _: u32,
        _: u32,
        _: u32,
        _: &[(russh::Pty, u32)],
        s: &mut Session,
    ) -> Result<()> {
        ensure!(term == "xterm-256color", "unexpected terminal");
        self.pty = Some(id);
        s.channel_success(id)?;
        Ok(())
    }
    async fn shell_request(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        ensure!(self.pty == Some(id), "expected PTY");
        s.channel_success(id)?;
        Ok(())
    }
    async fn data(&mut self, id: ChannelId, data: &[u8], s: &mut Session) -> Result<()> {
        if self.pty == Some(id) {
            s.data(id, data.to_vec())?;
        }
        Ok(())
    }
    async fn signal(&mut self, id: ChannelId, signal: russh::Sig, _: &mut Session) -> Result<()> {
        let mut observed = self.observed.lock();
        if matches!(signal, russh::Sig::TERM) && observed.bash_channel == Some(id) {
            observed.bash_terms += 1;
        }
        Ok(())
    }
    async fn channel_eof(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        {
            let mut observed = self.observed.lock();
            if observed.bash_channel == Some(id) {
                if !observed.withhold_bash_close {
                    s.close(id)?;
                    observed.bash_channel = None;
                }
                return Ok(());
            }
            if observed.stalled_chmod == Some(id) {
                observed.chmod_eof.cancel();
                if !observed.withhold_chmod_close {
                    s.close(id)?;
                    observed.closed_chmod = true;
                    observed.stalled_chmod = None;
                }
                return Ok(());
            }
        }
        if self.observed.lock().agents.remove(&id) {
            let gate = self.observed.lock().agent_close_gate.take();
            if let Some((received, proceed)) = gate {
                received.cancel();
                proceed.cancelled().await;
            }
            self.observed.lock().terminated = true;
            s.exit_status_request(id, 0)?;
            s.eof(id)?;
            s.close(id)?;
        }
        if self.pty == Some(id) {
            s.exit_status_request(id, 0)?;
            s.close(id)?;
        }
        Ok(())
    }
}
#[derive(Clone, Copy, PartialEq)]
enum SetupFault {
    None,
    Ping,
    Upload,
    Chmod,
    Disconnect,
    WithholdClose,
    ServerBash,
    ColdBash,
    LateBashCancel,
    LateBashTimeout,
    LateBashUnconfirmed,
    UnconfirmedBash,
    BashPeerDisconnect,
    DelayAgentClose,
    DropActiveTransport,
}

// A forced SSH transport shutdown can surface as an aborted or reset socket
// on the fixture server, even after the client has verified channel cleanup.
fn check_fixture_disconnect(result: Result<()>) -> Result<()> {
    let error = result
        .as_ref()
        .err()
        .and_then(|error| error.downcast_ref::<russh::Error>());
    if let Some(russh::Error::IO(error)) = error {
        if matches!(
            error.kind(),
            std::io::ErrorKind::ConnectionAborted
                | std::io::ErrorKind::ConnectionReset
                | std::io::ErrorKind::BrokenPipe
        ) {
            return Ok(());
        }
    }
    result
}

#[cfg(unix)]
async fn check_remote_untracked_files(
    remote: &ssh::Remote,
    folder: &models::ProjectFolder,
    root: &std::path::Path,
    state: &Shared,
) -> Result<()> {
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
    };
    let repo_path = root.join("repo with 'quotes");
    fs::create_dir(&repo_path)?;
    ensure!(tokio::process::Command::new("git")
        .current_dir(&repo_path)
        .args(["init", "-q", "-b", "main"])
        .status()
        .await?
        .success());
    let name = "docs/a'b/notes:today.txt";
    let file = repo_path.join(name);
    fs::create_dir_all(file.parent().unwrap())?;
    fs::write(&file, "first\nsecond\n")?;
    fs::set_permissions(&file, fs::Permissions::from_mode(0o755))?;
    let secret = "external fixture content";
    fs::write(root.join("private.txt"), secret)?;
    symlink(root.join("private.txt"), repo_path.join("leaf"))?;
    symlink(root, repo_path.join("ancestor"))?;

    let mut folder = folder.clone();
    folder.path = repo_path.to_str().unwrap().to_owned();
    let repo = crate::git::Repository::new(&folder, Some(remote));
    let summary = repo.summary().await?;
    assert_eq!(summary.branch.as_deref(), Some("main"));
    assert_eq!((summary.dirty_count, summary.total_additions), (3, 2));
    assert_eq!(
        summary
            .files
            .iter()
            .find(|f| f.path == name)
            .unwrap()
            .additions,
        2
    );
    let diff = repo.file_diff(name, None).await?;
    assert!(diff.diff.contains("new file mode 100755") && diff.diff.contains("+first\n+second\n"));
    let prefix = repo.file_diff(name, Some(14)).await?;
    assert!(prefix.truncated && prefix.diff == diff.diff[..14]);
    let error = repo.file_diff("leaf", None).await.unwrap_err().to_string();
    assert!(error.contains("Contained file read failed") && !error.contains(secret));
    let error = remote
        .read_contained_regular(
            &folder.path,
            "ancestor/private.txt",
            1024,
            Duration::from_secs(5),
        )
        .await
        .err()
        .unwrap()
        .to_string();
    assert!(error.contains("Contained file read failed") && !error.contains(secret));
    let timeout = Duration::from_secs(5);
    let error = remote
        .read_contained_regular(&folder.path, "docs", 1024, timeout)
        .await
        .err()
        .unwrap();
    assert!(
        error.to_string().contains("expected a regular file"),
        "{error}"
    );

    // The helper has already emitted a valid header and some file data when the read fails.
    state.lock().next_file_read = Some(r"printf '100644\npartial text\n'; exit 23");
    let err = repo.file_diff(name, None).await.unwrap_err();
    assert!(err.to_string().contains("23"), "{err}");
    state.lock().next_file_read = Some(r"printf '100644\n\000binary'; exit 23");
    assert!(repo.file_diff(name, None).await?.is_binary);
    state.lock().next_file_read = Some(r"printf '\000binary\n'; exit 23");
    assert!(repo.file_diff(name, None).await.is_err());

    let paths = ["a:b.txt", r"a\b.txt"];
    for tracked in [false, true] {
        for path in paths {
            fs::write(
                repo_path.join(path),
                if tracked { "after\n" } else { "before\n" },
            )?;
        }
        let summary = repo.summary().await?;
        for path in paths {
            let entry = summary.files.iter().find(|f| f.path == path).unwrap();
            assert_eq!((entry.additions, entry.deletions), (1, u64::from(tracked)));
            let patch = repo.file_diff(path, None).await?;
            assert!(patch.diff.contains(if tracked {
                "-before\n+after"
            } else {
                "+before"
            }));
        }
        if !tracked {
            ensure!(tokio::process::Command::new("git")
                .current_dir(&repo_path)
                .args(["add", "--", paths[0], paths[1]])
                .status()
                .await?
                .success());
            ensure!(tokio::process::Command::new("git")
                .current_dir(&repo_path)
                .args([
                    "-c",
                    "user.name=Test",
                    "-c",
                    "user.email=test@example.invalid",
                    "-c",
                    "commit.gpgSign=false",
                    "commit",
                    "-qm",
                    "base"
                ])
                .status()
                .await?
                .success());
        }
    }
    let line = "x".repeat(1023) + "\n";
    let lines = 17 * 1024;
    fs::write(repo_path.join("large"), line.repeat(lines))?;
    let summary = repo.summary().await?;
    assert_eq!(
        summary
            .files
            .iter()
            .find(|f| f.path == "large")
            .unwrap()
            .additions,
        lines as u64
    );
    let diff = repo.file_diff("large", Some(4096)).await?;
    assert!(diff.truncated && diff.diff.len() == 4096);
    assert!(diff
        .diff
        .contains(&format!("@@ -0,0 +1,{lines} @@\n+{line}")));
    Ok(())
}

#[cfg(unix)]
#[test]
fn contained_read_interpreters_agree_on_literal_paths_modes_and_symlinks() -> Result<()> {
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
        process::Command,
    };
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("repo");
    fs::create_dir_all(root.join("sub"))?;
    let cases = [
        ("sub/a:b.txt", 0o644, "100644\ntext"),
        (r"sub/a\b.txt", 0o755, "100755\ntext"),
    ];
    for (name, mode, _) in cases {
        fs::write(root.join(name), "text")?;
        fs::set_permissions(root.join(name), fs::Permissions::from_mode(mode))?;
    }
    symlink("sub", root.join("ancestor"))?;
    symlink("sub/a:b.txt", root.join("leaf"))?;
    for interpreter in ["python3", "perl", "python"] {
        let bin = tmp.path().join(interpreter);
        fs::create_dir(&bin)?;
        // On macOS /usr/bin/python3 is an xcrun shim whose behavior depends on argv[0].
        let which = if interpreter == "perl" {
            Command::new("sh")
                .args(["-c", "command -v perl"])
                .output()?
        } else {
            Command::new("python3")
                .args(["-c", "import sys; print(sys.executable)"])
                .output()?
        };
        ensure!(which.status.success(), "test requires {interpreter}");
        symlink(
            std::str::from_utf8(&which.stdout)?.trim(),
            bin.join(interpreter),
        )?;
        symlink("/bin/sh", bin.join("sh"))?;
        let run = |name| {
            Command::new("/bin/sh")
                .env("PATH", &bin)
                .args([
                    "-c",
                    &ssh::contained_read_command(root.to_str().unwrap(), name),
                ])
                .output()
        };
        for (name, _, expected) in cases {
            let out = run(name)?;
            assert!(
                out.status.success(),
                "{interpreter}: {}",
                String::from_utf8_lossy(&out.stderr)
            );
            assert_eq!(out.stdout, expected.as_bytes());
        }
        for name in ["leaf", "ancestor/a:b.txt", "sub"] {
            let out = run(name)?;
            assert!(
                !out.status.success() && out.stdout.is_empty(),
                "{interpreter} {name}"
            );
        }
    }
    Ok(())
}

#[cfg(unix)]
#[test]
fn contained_read_falls_back_to_perl_when_python3_shim_fails() -> Result<()> {
    use std::{
        fs,
        os::unix::fs::{symlink, PermissionsExt},
        process::Command,
    };

    let tmp = tempfile::tempdir()?;
    let bin = tmp.path().join("bin");
    let root = tmp.path().join("repo");
    fs::create_dir(&bin)?;
    fs::create_dir(&root)?;
    symlink("/bin/sh", bin.join("sh"))?;
    let perl = Command::new("/bin/sh")
        .args(["-c", "command -v perl"])
        .output()?;
    ensure!(perl.status.success(), "test requires perl");
    symlink(std::str::from_utf8(&perl.stdout)?.trim(), bin.join("perl"))?;
    fs::write(
        bin.join("python3"),
        "#!/bin/sh\necho broken shim >&2\nexit 1\n",
    )?;
    fs::set_permissions(bin.join("python3"), fs::Permissions::from_mode(0o755))?;
    fs::write(root.join("file"), "data")?;
    symlink("file", root.join("link"))?;
    let run = |name| {
        Command::new("/bin/sh")
            .env("PATH", &bin)
            .args([
                "-c",
                &ssh::contained_read_command(root.to_str().unwrap(), name),
            ])
            .output()
    };
    let regular = run("file")?;
    assert!(regular.status.success() && regular.stderr.is_empty());
    assert_eq!(regular.stdout, b"100644\ndata");
    let link = run("link")?;
    assert!(!link.status.success() && link.stdout.is_empty());
    Ok(())
}

async fn check_disconnect_lock(
    core: &Arc<coordinator::Core>,
    root: &std::path::Path,
    id: &str,
    state: &Shared,
    drop_transport: bool,
) -> Result<()> {
    let other = coordinator::Core::new(root.into(), root.into(), Arc::new(|_, _| Ok(())))?;
    let project = core
        .db
        .project(None, &json!({"name":"peers"}), &models::ApprovalMode::Auto)?;
    let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"remote","locationType":"ssh","sshServerId":id,"path":"/app"}))?;
    let main = core.db.session(
        &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}),
        None,
    )?;
    let chat = core
        .create_side_chat(&serde_json::from_value(
            json!({"parentSessionId":main["id"]}),
        )?)
        .await?;
    assert!(
        core.prompt(&chat.id, "turn", None, Default::default())
            .await?
    );
    if drop_transport {
        let main_id = db::field(&main, "id")?;
        assert!(
            core.prompt(main_id, "turn", None, Default::default())
                .await?
        );
        assert!(other.db.try_turn_lock(main_id)?.is_none());
        assert!(other.db.try_turn_lock(&chat.id)?.is_none());
        let first = core.node(id, false).await?;
        let closed = first.remote.as_ref().unwrap().peer.closed();
        state
            .lock()
            .transport_socket
            .take()
            .unwrap()
            .shutdown(std::net::Shutdown::Both)?;
        closed.cancelled().await;
        let second = core.node(id, false).await?;
        assert!(!Arc::ptr_eq(&first, &second));
        assert_eq!(state.lock().sftp_sessions, 2);
        for session in [main_id, &chat.id] {
            assert!(other.db.try_turn_lock(session)?.is_some());
            assert_eq!(
                other.db.get(db::Table::Sessions, session)?["status"],
                "idle"
            );
        }
        assert!(
            core.prompt(&chat.id, "reconnected", None, Default::default())
                .await?
        );
        core.disconnect(id).await?;
        return Ok(());
    }
    let received = CancellationToken::new();
    let proceed = CancellationToken::new();
    state.lock().agent_close_gate = Some((received.clone(), proceed.clone()));
    let probe = async {
        received.cancelled().await;
        assert_eq!(
            other.db.get(db::Table::Sessions, &chat.id)?["status"],
            "running"
        );
        assert!(other
            .promote_side_chat(&chat.id, None)
            .await
            .unwrap_err()
            .to_string()
            .contains("busy"));
        proceed.cancel();
        Ok::<_, anyhow::Error>(())
    };
    tokio::try_join!(core.disconnect(id), probe)?;
    assert_eq!(
        other.db.get(db::Table::Sessions, &chat.id)?["status"],
        "idle"
    );
    other.promote_side_chat(&chat.id, None).await?;
    Ok(())
}

async fn run(method: &str, fault: SetupFault) -> Result<()> {
    Box::pin(run_inner(method, fault)).await
}

async fn run_inner(method: &str, fault: SetupFault) -> Result<()> {
    let fail_ping = fault == SetupFault::Ping;
    let stall_upload = fault == SetupFault::Upload;
    let stall_chmod = matches!(fault, SetupFault::Chmod | SetupFault::WithholdClose);
    let reconnect = fault == SetupFault::Disconnect;
    let root = tempfile::tempdir()?;
    let cache = root.path().join("cache/agents");
    std::fs::create_dir_all(&cache)?;
    std::fs::write(cache.join("marisa-agent-linux-arm64"), b"offline fixture")?;
    if fail_ping || stall_chmod || reconnect {
        std::fs::create_dir_all(root.path().join("agents"))?;
        std::fs::write(
            root.path().join("agents/marisa-agent-linux-arm64"),
            b"packaged fixture",
        )?;
    }
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let reuse_legacy = method == "password" && fault != SetupFault::ColdBash;
    let state = Arc::new(Mutex::new(Observed {
        installed: reuse_legacy,
        fail_ping_once: fail_ping,
        stall_chmod_once: stall_chmod,
        withhold_chmod_close: fault == SetupFault::WithholdClose,
        disconnect_chmod_once: reconnect,
        stall_upload,
        legacy_agent: reuse_legacy,
        ..Default::default()
    }));
    let key: PrivateKey =
        Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&rand::random())).into();
    let cfg = server::Config {
        keys: vec![key],
        ..Default::default()
    };
    let identity: PrivateKey =
        Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&rand::random())).into();
    let pem = identity.to_openssh(russh::keys::ssh_key::LineEnding::LF)?;
    let identity_path = root.path().join("id_ed25519");
    std::fs::write(&identity_path, pem.as_bytes())?;
    let server_state = state.clone();
    let server = tokio::spawn(async move {
        let cfg = Arc::new(cfg);
        let accept = || async {
            let (stream, _) = listener.accept().await?;
            let stream = if fault == SetupFault::DropActiveTransport {
                let socket = stream.into_std()?;
                server_state.lock().transport_socket = Some(socket.try_clone()?);
                tokio::net::TcpStream::from_std(socket)?
            } else {
                stream
            };
            let host = Host {
                identity: identity.public_key().clone(),
                observed: server_state.clone(),
                channels: HashMap::new(),
                sftp_channels: HashMap::new(),
                pty: None,
            };
            server::run_stream(cfg.clone(), stream, host).await?.await
        };
        if fault == SetupFault::WithholdClose {
            // The remaining artifact is accepted only on a second TCP connection.
            check_fixture_disconnect(accept().await)?;
            server_state.lock().disconnected += 1;
        } else if fault == SetupFault::DropActiveTransport {
            let _ = accept().await;
        } else if reconnect {
            let error = accept().await.unwrap_err().to_string();
            assert!(error.contains("fixture disconnect"), "{error}");
        }
        accept().await
    });
    let core = coordinator::Core::new(
        root.path().to_owned(),
        root.path().to_owned(),
        Arc::new(|_, _| Ok(())),
    )?;
    let bash = method == "password";
    let saved = core
        .save_server(
            None,
            json!({"name":"fixture","username":"tester","host":"127.0.0.1",
        "port":port,"authMethod":method,"privateKeyPath":identity_path,"upstreamProxyMode":"direct",
        "defaultApprovalMode":if fault == SetupFault::ServerBash {"ask"} else if matches!(fault, SetupFault::ColdBash | SetupFault::BashPeerDisconnect) {"auto"} else {"smart"}, "proxyBashEnabled":bash,"secret":bash.then_some("test-only")}),
        )
        .await?;
    let id = saved["id"].as_str().unwrap();
    if stall_upload {
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &models::ApprovalMode::Auto)?;
        let parent = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"remote","locationType":"ssh","sshServerId":id,"path":"/app"}))?;
        let child = core.db.session(
            &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
            parent["id"].as_str(),
        )?;
        let child_id = child["id"].as_str().unwrap();
        let started = state.lock().upload_started.clone();
        assert_eq!(
            core.resume_subagent(child_id, &json!({"prompt":"work"}))
                .await?["status"],
            "starting"
        );
        started.cancelled().await;
        let paused =
            tokio::time::timeout(Duration::from_secs(3), core.pause_subagent(child_id)).await??;
        assert_eq!(paused["status"], "paused");
        let _ = server.await?;
        let observed = state.lock();
        assert!(observed.cleaned_upload && observed.temporary_upload.is_none());
        assert_eq!(observed.launches, 0);
        return Ok(());
    }
    if fault == SetupFault::WithholdClose {
        return Box::pin(async {
            let row = serde_json::from_value(core.db.get(db::Table::Servers, id)?)?;
            let eof = state.lock().chmod_eof.clone();
            let (tx, rx) = tokio::sync::oneshot::channel();
            let stop = CancellationToken::new();
            let connect = ssh::Remote::connect(
                &row,
                None,
                root.path(),
                root.path(),
                core.settings.clone(),
                Arc::new(|_, _| async { anyhow::bail!("unexpected callback") }.boxed()),
                false,
                &stop,
                |client| {
                    tx.send(client.clone()).ok().unwrap();
                },
            );
            let probe = async {
                let client = rx.await?;
                eof.cancelled().await;
                // This server answers unsupported global requests with REQUEST_FAILURE,
                // the keepalive round trip previously accepted as proof of cleanup.
                assert!(matches!(
                    client
                        .send_global_request("keepalive@openssh.com", &[], true)
                        .await,
                    Err(russh::Error::RequestDenied)
                ));
                assert!(!state.lock().closed_chmod);
                Ok::<_, anyhow::Error>(())
            };
            let (remote, ()) = tokio::try_join!(connect, probe)?;
            {
                let observed = state.lock();
                assert_eq!(observed.disconnected, 1);
                assert_eq!(observed.sftp_sessions, 2);
                assert_eq!(observed.upload, b"packaged fixture");
                assert_eq!(observed.launches, 1);
            }
            remote.close().await?;
            check_fixture_disconnect(server.await?)?;
            Ok(())
        })
        .await;
    }
    if fault == SetupFault::ColdBash {
        let (peer, args) =
            bash_callback(&core, id, "test -n \"$HTTP_PROXY\" && printf cold-ok").await?;
        let result = peer.request("host.server.bash", args).await?;
        assert_eq!(result["output"], "cold-ok");
        assert_eq!(result["exitCode"], 0);
        check_fixture_disconnect(server.await?)?;
        let obs = state.lock();
        assert_eq!(
            (obs.launches, obs.sftp_sessions, obs.exec_requests),
            (0, 0, 1)
        );
        assert!(!obs.installed);
        assert_eq!(obs.ports, vec![45001]);
        assert!(obs.bash_scripts[0].contains("export HTTP_PROXY="));
        return Ok(());
    }
    if reuse_legacy && fault == SetupFault::None {
        crate::plugins::set_enabled(root.path(), crate::plugins::EXPERIMENTS_ID, true)?;
    }
    let node = core.node(id, false).await?;
    let remote = node.remote.as_deref().unwrap();
    assert!(remote.experiments);
    assert_eq!(remote.version, "fixture");
    if matches!(
        fault,
        SetupFault::LateBashCancel | SetupFault::LateBashTimeout | SetupFault::LateBashUnconfirmed
    ) {
        return Box::pin(async {
            let stop = CancellationToken::new();
            let entered = CancellationToken::new();
            let release = CancellationToken::new();
            let late_closed = {
                let mut observed = state.lock();
                observed.late_open = Some((entered.clone(), release.clone()));
                observed.late_closed.clone()
            };
            let timeout = if fault == SetupFault::LateBashCancel {
                Duration::from_secs(10)
            } else {
                Duration::from_millis(250)
            };
            let (result, ()) = tokio::join!(
                remote.exec_bash("fixture-output", Some("~"), timeout, &stop),
                async {
                    entered.cancelled().await;
                    if fault == SetupFault::LateBashCancel {
                        stop.cancel();
                    }
                }
            );
            if fault == SetupFault::LateBashCancel {
                assert_eq!(result.unwrap_err().to_string(), "Command aborted");
            } else {
                assert!(result?.timed_out);
            }
            assert!(state.lock().bash_scripts.is_empty());
            if fault == SetupFault::LateBashUnconfirmed {
                // Keep OPEN_CONFIRMATION withheld past CHANNEL_CLOSE_TIMEOUT so cleanup retires the transport.
                node.peer.closed().cancelled().await;
                assert!(remote.closing.is_cancelled());
                release.cancel();
            } else {
                release.cancel();
                late_closed.cancelled().await;
                // The fixture accepts just one TCP connection.
                let (peer, mut args) = bash_callback(&core, id, "fixture-output").await?;
                args["evaluatedApprovalMode"] = json!("smart");
                let result = peer.request("host.server.bash", args).await?;
                assert_eq!(result["output"], "stdoutstderr");
                assert_eq!(result["exitCode"], 7);
                assert!(node.peer.alive() && !remote.closing.is_cancelled());
                core.disconnect(id).await?;
            }
            check_fixture_disconnect(server.await?)?;
            Ok(())
        })
        .await;
    }
    if fault == SetupFault::UnconfirmedBash {
        state.lock().withhold_bash_close = true;
        let result = remote
            .exec_bash(
                "fixture-wait",
                Some("~"),
                Duration::from_millis(250),
                &CancellationToken::new(),
            )
            .await?;
        assert!(result.timed_out && remote.closing.is_cancelled() && !node.peer.alive());
        assert_eq!(state.lock().bash_terms, 1);
        check_fixture_disconnect(server.await?)?;
        return Ok(());
    }
    if fault == SetupFault::BashPeerDisconnect {
        let (peer, args) = bash_callback(&core, id, "fixture-wait").await?;
        let waiting = state.lock().bash_waiting.clone();
        let (result, ()) = tokio::join!(peer.request("host.server.bash", args), async {
            waiting.cancelled().await;
            peer.close();
        });
        assert!(result.is_err());
        loop {
            if state.lock().bash_channel.is_none() {
                break;
            }
            tokio::task::yield_now().await;
        }
        assert!(state.lock().bash_terms > 0 && node.peer.alive());
        core.disconnect(id).await?;
        check_fixture_disconnect(server.await?)?;
        return Ok(());
    }
    if fault == SetupFault::ServerBash {
        Box::pin(check_server_bash(&core, remote, id, &state, root.path())).await?;
        core.disconnect(id).await?;
        check_fixture_disconnect(server.await?)?;
        return Ok(());
    }
    assert_eq!(
        state.lock().launches,
        if reuse_legacy || fail_ping { 2 } else { 1 }
    );
    assert_eq!(state.lock().closed_chmod, stall_chmod);
    if matches!(
        fault,
        SetupFault::DelayAgentClose | SetupFault::DropActiveTransport
    ) {
        Box::pin(check_disconnect_lock(
            &core,
            root.path(),
            id,
            &state,
            fault == SetupFault::DropActiveTransport,
        ))
        .await?;
        check_fixture_disconnect(server.await?)?;
        return Ok(());
    }
    if reconnect {
        assert_eq!(state.lock().sftp_sessions, 2);
        assert_eq!(state.lock().upload, b"packaged fixture");
        core.disconnect(id).await?;
        let _ = server.await?;
        return Ok(());
    }
    let completion = core.complete_ssh_directory(id, "~/app", Some(2)).await?;
    assert_eq!(completion.resolved_home, "/home/test");
    assert_eq!(completion.entries[0].name, "apps");
    assert!(completion.entries[1].is_symlink && completion.truncated);
    assert_eq!(state.lock().sftp_sessions, 2);
    assert_eq!(
        state.lock().upload,
        if fail_ping || stall_chmod || reconnect {
            &b"packaged fixture"[..]
        } else {
            &b"offline fixture"[..]
        }
    );
    assert!(remote.contained("/work", "link").await.is_err());
    let config = remote.proxy.as_ref().unwrap();
    // The first forward tunnel carries the runtime's own HTTP; bash reuses it when enabled.
    let fetch = reqwest::Url::parse(config.fetch_proxy_url.as_deref().unwrap())?;
    assert_eq!(fetch.username(), "marisa");
    let password = fetch.password().unwrap();
    assert_eq!(hex::decode(password)?.len(), 32);
    assert_ne!(Some(password), config.llm_gateway_token.as_deref());
    assert_eq!(fetch.port(), Some(45001));
    assert_eq!(state.lock().ports, vec![45001, 45002]);
    if bash {
        assert_eq!(
            config.http_proxy_url.as_deref(),
            config.fetch_proxy_url.as_deref()
        );
    } else {
        assert!(config.http_proxy_url.is_none());
    }
    let gateway_port = 45002;
    assert_eq!(config.llm_gateway_token.as_ref().unwrap().len(), 64);
    let ssh_handle = state.lock().handle.clone().unwrap();
    let mut gateway = ssh_handle
        .channel_open_forwarded_tcpip("127.0.0.1", gateway_port, "127.0.0.1", 49000)
        .await?
        .into_stream();
    gateway.write_all(b"POST /llm/openai/test HTTP/1.1\r\nHost: localhost\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
    let mut response = String::new();
    gateway.read_to_string(&mut response).await?;
    assert!(response.starts_with("HTTP/1.1 403"));
    let folder: models::ProjectFolder = serde_json::from_value(
        json!({"id":"f","projectId":"p","alias":"F","locationType":"ssh","sshServerId":"fixture","path":"/work","description":"","createdAt":"","updatedAt":""}),
    )?;
    #[cfg(unix)]
    if fault == SetupFault::None && method == "key" {
        Box::pin(check_remote_untracked_files(
            remote,
            &folder,
            root.path(),
            &state,
        ))
        .await?;
    }
    let terms = terminal::Terminals::default();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let events: Events = Arc::new(move |name, v| {
        tx.send((name.to_string(), v))?;
        Ok(())
    });
    let terminal = terms
        .open(crate::db::id(), folder, Some(remote), 80, 25, events)
        .await?;
    terms.resize(&terminal.id, 90, 35).await?;
    terms.write(&terminal.id, "test-marker".into()).await?;
    let mut output = String::new();
    while !output.contains("test-marker") {
        let (_, v) = rx.recv().await.unwrap();
        output.push_str(v["data"].as_str().unwrap())
    }
    if fault == SetupFault::None && method == "key" {
        let project =
            core.db
                .project(None, &json!({"name":"Peers"}), &models::ApprovalMode::Auto)?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"remote","locationType":"ssh","sshServerId":id,"path":"/app"}))?;
        let main = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}),
            None,
        )?;
        core.open(main["id"].as_str().unwrap()).await?;
        core.create_side_chat(&serde_json::from_value(
            json!({"parentSessionId":main["id"]}),
        )?)
        .await?;
        assert_eq!(state.lock().agents.len(), 2);
    }
    let unchanged = core
        .save_server(Some(id), json!({"notes":"updated"}))
        .await?;
    assert_eq!(unchanged["status"], "connected");
    assert!(node.peer.alive());
    let patch = if bash {
        json!({"host":"localhost"})
    } else {
        json!({"proxyBashEnabled":true})
    };
    let updated = core.save_server(Some(id), patch).await?;
    assert_eq!(updated["status"], "disconnected");
    assert!(!node.peer.alive());
    assert!(terms.write(&terminal.id, "closed".into()).await.is_err());
    loop {
        if rx.recv().await.unwrap().0 == "marisa://terminal-closed" {
            break;
        }
    }
    drop(node);
    drop(ssh_handle);
    let _ = server.await?;
    assert!(state.lock().terminated);
    if fault == SetupFault::None {
        assert!(state.lock().agents.is_empty());
    }
    Ok(())
}
#[tokio::test]
async fn remote_disconnect_keeps_turn_lock_until_channel_close() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(12),
        run("key", SetupFault::DelayAgentClose),
    )
    .await?
}
#[tokio::test]
async fn lost_ssh_transport_releases_active_turns_and_allows_reconnect() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(12),
        run("key", SetupFault::DropActiveTransport),
    )
    .await?
}
#[tokio::test]
async fn legacy_ssh_agent_is_redeployed_before_gateway_and_pty_use() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("password", SetupFault::None)).await?
}

#[tokio::test]
async fn pause_during_active_ssh_upload_removes_temporary_file_and_disconnects() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("key", SetupFault::Upload)).await?
}

#[tokio::test]
async fn candidate_with_lost_channel_reconnects_and_installs_remaining_artifact() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("key", SetupFault::Disconnect)).await?
}

#[tokio::test]
async fn timed_out_deployment_command_closes_channel_before_next_candidate() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(45), run("key", SetupFault::Chmod)).await?
}

#[tokio::test]
async fn global_keepalive_during_stalled_channel_requires_a_fresh_connection() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(15),
        run("key", SetupFault::WithholdClose),
    )
    .await?
}

#[tokio::test]
async fn ssh_failed_cached_ping_retries_packaged_agent() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("key", SetupFault::Ping)).await?
}

#[tokio::test]
async fn ssh_key_authentication_and_offline_install() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("key", SetupFault::None)).await?
}

#[tokio::test]
async fn directory_browser_reuses_sftp_without_deploying_and_reconnects_after_invalidation(
) -> Result<()> {
    tokio::time::timeout(Duration::from_secs(20), async {
        let root = tempfile::tempdir()?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let port = listener.local_addr()?.port();
        let state = Shared::default();
        let host_key: PrivateKey = Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&rand::random())).into();
        let identity = host_key.public_key().clone();
        let config = Arc::new(server::Config { keys: vec![host_key], ..Default::default() });
        let observed = state.clone();
        let server = tokio::spawn(async move {
            while let Ok((stream, _)) = listener.accept().await {
                let config = config.clone();
                let host = Host {
                    identity: identity.clone(), observed: observed.clone(), channels: HashMap::new(), sftp_channels: HashMap::new(), pty: None,
                };
                let observed = observed.clone();
                tokio::spawn(async move {
                    if let Ok(session) = server::run_stream(config, stream, host).await {
                        let _ = session.await;
                        observed.lock().disconnected += 1;
                    }
                });
            }
        });
        let core = coordinator::Core::new(root.path().into(), root.path().into(), Arc::new(|_, _| Ok(())))?;
        let create = || core.save_server(None, json!({"name":"browser","host":"127.0.0.1","port":port,"username":"tester","authMethod":"password","secret":"test-only"}));
        let server_row = create().await?;
        let id = server_row["id"].as_str().unwrap();
        assert!(core.complete_ssh_directory(id, "bad\0path", None).await.unwrap_err().to_string().contains("NUL"));
        assert_eq!(state.lock().sftp_sessions, 0);
        let result = core.complete_ssh_directory(id, "~//app", None).await?;
        assert_eq!(result.server_id, id);
        assert_eq!(result.search_dir, "/home/test");
        assert_eq!(result.prefix, "app");
        assert_eq!(result.normalized_input, "/home/test/app");
        assert_eq!(result.entries.iter().map(|entry| entry.name.as_str()).collect::<Vec<_>>(), ["apps", "apps-link", "Apps"]);
        assert!(!result.truncated);
        assert_eq!(state.lock().sftp_sessions, 1);
        assert_eq!(state.lock().link_stats.len(), 4);
        assert!(!state.lock().link_stats.iter().any(|path| path.ends_with("other-link")));
        let hidden = core.complete_ssh_directory(id, "~/.c", None).await?;
        assert_eq!(hidden.entries[0].path, "/home/test/.cache");
        assert_eq!(state.lock().sftp_sessions, 2);
        let limited = core.complete_ssh_directory(id, "/many/", None).await?;
        assert_eq!(limited.entries.len(), 50);
        assert!(limited.truncated);
        assert_eq!(core.complete_ssh_directory(id, "/many/", Some(999)).await?.entries.len(), 200);
        assert_eq!(core.complete_ssh_directory(id, "/many/", Some(0)).await?.entries.len(), 1);
        assert_eq!(state.lock().sftp_sessions, 2);
        let forbidden = core.complete_ssh_directory(id, "/forbidden/", None).await.unwrap_err();
        assert!(format!("{forbidden:#}").contains("Permission denied"));
        assert_eq!(state.lock().sftp_sessions, 3);
        core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(state.lock().sftp_sessions, 4);
        core.save_server(Some(id), json!({"notes":"no connection change"})).await?;
        core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(state.lock().sftp_sessions, 5);
        assert_eq!(core.db.get(db::Table::Servers, id)?["status"], "disconnected");
        assert_eq!(state.lock().exec_requests, 0);

        core.reap_sftp_browsers(Instant::now() + Duration::from_secs(60)).await;
        core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(state.lock().sftp_sessions, 5);
        core.reap_sftp_browsers(Instant::now() + Duration::from_secs(121)).await;
        core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(state.lock().sftp_sessions, 6);

        state.lock().fail_next_listing = true;
        assert_eq!(core.complete_ssh_directory(id, "/", None).await?.entries[0].path, "/home");
        assert_eq!(state.lock().sftp_sessions, 7);
        core.save_server(Some(id), json!({"privateKeyPath":"/unused-identity"})).await?;
        core.complete_ssh_directory(id, "", None).await?;
        assert_eq!(state.lock().sftp_sessions, 8);
        core.disconnect(id).await?;
        core.complete_ssh_directory(id, "", None).await?;
        assert_eq!(state.lock().sftp_sessions, 9);
        assert!(core.delete_server(id).await?);
        assert!(core.complete_ssh_directory(id, "", None).await.is_err());
        let next = create().await?;
        let id = next["id"].as_str().unwrap();
        core.complete_ssh_directory(id, "", None).await?;
        core.shutdown().await;
        assert!(core.complete_ssh_directory(id, "", None).await.is_err());
        while state.lock().disconnected < 10 {
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        assert_eq!(state.lock().sftp_sessions, 10);
        assert_eq!(state.lock().exec_requests, 0);
        server.abort();
        Ok(())
    }).await?
}

async fn unproxied_ssh_server(
    core: &coordinator::Core,
) -> Result<(String, Shared, tokio::task::JoinHandle<Result<()>>)> {
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let state = Arc::new(Mutex::new(Observed {
        installed: true,
        ..Observed::default()
    }));
    let key: PrivateKey =
        Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&rand::random())).into();
    let host = Host {
        identity: key.public_key().clone(),
        observed: state.clone(),
        channels: HashMap::new(),
        sftp_channels: HashMap::new(),
        pty: None,
    };
    let server = tokio::spawn(async move {
        let (stream, _) = listener.accept().await?;
        let config = Arc::new(server::Config {
            keys: vec![key],
            ..Default::default()
        });
        server::run_stream(config, stream, host).await?.await
    });
    let row = core
        .save_server(
            None,
            json!({"name":"unproxied SSH","host":"127.0.0.1","port":port,"username":"tester",
                "authMethod":"password","secret":"test-only","proxyEnabled":false,"defaultApprovalMode":"auto"}),
        )
        .await?;
    let id = row["id"].as_str().unwrap();
    Ok((id.to_owned(), state, server))
}

#[tokio::test]
async fn runtime_upgrade_keeps_a_live_ssh_turn_on_its_original_channel() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), async {
        let root = tempfile::tempdir()?;
        let core = coordinator::Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (host, state, server) = unproxied_ssh_server(&core).await?;
        let project = core.db.project(None, &json!({"name":"Phase two"}), &models::ApprovalMode::Auto)?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"ssh","locationType":"ssh","sshServerId":host,"path":"/work"}))?;
        let session = core.db.session(&json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}), None)?;
        let id = db::field(&session, "id")?;
        assert!(core.prompt(id, "start", None, Default::default()).await?);
        let original = core.node(&host, false).await?;
        core.switch_runtime(root.path().join("next")).await?;
        assert!(core.pause_if_idle().await.is_none());
        assert!(core.prompt(id, "keep going", Some("steer"), Default::default()).await?);
        assert!(original.peer.alive());
        assert_eq!(state.lock().launches, 1);
        assert_eq!(state.lock().session_calls, ["session.open", "session.prompt", "session.prompt"]);
        core.shutdown().await;
        check_fixture_disconnect(server.await?)?;
        Ok(())
    }).await?
}

#[tokio::test]
async fn invalid_custom_model_does_not_relax_or_isolate_an_ssh_session() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), async {
        let root = tempfile::tempdir()?;
        let core = coordinator::Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (host, state, server) = unproxied_ssh_server(&core).await?;
        let project = core.db.project(None, &json!({"name":"P"}), &models::ApprovalMode::Ask)?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"alias":"ssh","locationType":"ssh","sshServerId":host,"path":"/work"}))?;
        let session = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"],"model":"provider/original"}),
            None,
        )?;
        let id = db::field(&session, "id")?;
        core.open(id).await?;
        let before = core.db.get(db::Table::Sessions, id)?;
        assert_eq!(before["approvalMode"], "ask");
        let error = core.config(id, json!({"approvalMode":"auto","model":"marisa-custom-test/m"})).await.unwrap_err();
        assert!(error.to_string().contains("开启代理"), "{error:#}");
        assert_eq!(core.db.get(db::Table::Sessions, id)?, before);
        core.open(id).await?;
        assert_eq!(state.lock().session_calls, ["session.open"]);
        core.shutdown().await;
        check_fixture_disconnect(server.await?)?;
        Ok(())
    }).await?
}

#[tokio::test]
async fn directory_browser_timeout_closes_its_channel_without_closing_the_agent_sftp() -> Result<()>
{
    tokio::time::timeout(Duration::from_secs(25), async {
        let root = tempfile::tempdir()?;
        let core = coordinator::Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (host, state, server) = unproxied_ssh_server(&core).await?;
        let id = host.as_str();
        let node = core.node(id, false).await?;
        let remote = node.remote.as_deref().unwrap();
        core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(state.lock().sftp_sessions, 2);

        let error = core
            .complete_ssh_directory(id, "/stall/", None)
            .await
            .unwrap_err();
        assert!(
            format!("{error:#}").contains("Timed out listing SSH directories"),
            "{error:#}"
        );
        assert_eq!(state.lock().stalled_listing, Some(2));
        assert_eq!(state.lock().sftp_sessions, 2);
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                {
                    let observed = state.lock();
                    if observed.closed_sftp_sessions.contains(&2)
                        && observed
                            .reclaimed_directories
                            .iter()
                            .any(|(id, path)| *id == 2 && path == "/stall")
                    {
                        break;
                    }
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await?;

        let recovered = core.complete_ssh_directory(id, "/", None).await?;
        assert_eq!(recovered.entries[0].path, "/home");
        assert_eq!(state.lock().sftp_sessions, 3);
        assert!(!state.lock().closed_sftp_sessions.contains(&1));
        assert_eq!(
            remote.sftp.read_dir("/").await?.next().unwrap().file_name(),
            "home"
        );
        assert!(node.peer.alive());
        core.shutdown().await;
        check_fixture_disconnect(server.await?)?;
        Ok(())
    })
    .await?
}

#[tokio::test]
async fn server_bash_project_to_ssh_approvals_output_timeout_and_cancellation() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(15),
        run("password", SetupFault::ServerBash),
    )
    .await?
}

async fn check_server_bash(
    core: &Arc<coordinator::Core>,
    remote: &ssh::Remote,
    host: &str,
    state: &Shared,
    tmp: &std::path::Path,
) -> Result<()> {
    let project = core
        .db
        .project(None, &json!({"name":"test"}), &models::ApprovalMode::Auto)?;
    let dir = "/srv/Marisa's app";
    core.db.folder(None,&json!({"projectId":project["id"],"alias":"app","locationType":"ssh","sshServerId":host,"path":dir}))?;
    core.db.folder(
        None,
        &json!({"projectId":project["id"],"alias":"local","locationType":"local","path":tmp}),
    )?;
    let session = core
        .db
        .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    let (agent, mut requests) = coordinator::tests::attach(core, "local");
    let sid = session["id"].as_str().unwrap();
    core.open(sid).await?;
    let (_, open) = requests.recv().await.unwrap();
    assert_eq!(open["context"]["servers"][0]["id"], host);
    agent
        .notify(
            "event.session",
            json!({"sessionId":sid,"rootSessionId":sid,"timestamp":"now",
        "payload":{"kind":"status_changed","status":"running","turnId":1}}),
        )
        .await?;
    let mut args = json!({"projectId":project["id"],"sessionId":sid,"approvedByUser":true,"evaluatedApprovalMode":"ask","folderIdOrAlias":"app","toolCallId":"tc","turnId":1,"command":"fixture-output"});
    assert_eq!(
        agent
            .request("host.server.bashTarget", args.clone())
            .await?["effectiveApprovalMode"],
        "ask"
    );
    args["expectedTargetFingerprint"] = agent
        .request("host.server.bashTarget", args.clone())
        .await?["targetFingerprint"]
        .clone();
    let denied = || async {
        ensure!(agent
            .request("host.server.bash", args.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("matching approval"));
        Ok::<_, anyhow::Error>(())
    };
    denied().await?;
    for patch in [
        json!({"command":"changed"}),
        json!({"cwd":"/other"}),
        json!({"folderIdOrAlias":"local", "cwd":dir}),
        json!({}),
    ] {
        let request = json!({"turnId":1,"request":{"targetFingerprint":args["expectedTargetFingerprint"],"id":"approval","sessionId":sid,"rootSessionId":"spoof",
            "nodeHost":"spoof","cwd":"/spoof","toolName":"server_bash","toolCallId":"tc","source":"ask_mode","createdAt":"now",
            "args":{"folderIdOrAlias":"app","command":"fixture-output"}}});
        let approve = async {
            let card = loop {
                if let Some(card) = core.approval_list().pop() {
                    break card;
                }
                tokio::task::yield_now().await;
            };
            assert_eq!(card.node_host, host);
            assert_eq!(card.cwd, dir);
            assert_eq!(card.root_session_id, sid);
            assert!(core.approve(models::ApprovalDecision {
                approved_by_user: None,
                recheck: None,
                request_id: card.id,
                approved: true,
                reason: None
            })?);
            Ok::<_, anyhow::Error>(())
        };
        let (decision, ()) =
            tokio::try_join!(agent.request("host.approval.request", request), approve)?;
        assert_eq!(decision["approved"], true);
        let mut run = args.clone();
        for (k, v) in patch.as_object().unwrap() {
            run[k] = v.clone();
        }
        let result = agent.request("host.server.bash", run).await;
        if patch == json!({}) {
            let result = result?;
            assert_eq!(result["nodeHost"], host);
            assert_eq!(result["output"], "stdoutstderr");
            assert_eq!(result["exitCode"], 7);
        } else {
            assert!(result
                .unwrap_err()
                .to_string()
                .contains("matching approval"));
        }
        denied().await?;
    }
    let stop = CancellationToken::new();
    let tail = remote
        .exec_bash(
            "fixture-tail",
            Some("~/sub 'dir"),
            Duration::from_secs(2),
            &stop,
        )
        .await?;
    assert!(tail.truncated);
    assert_eq!(tail.output, "日".repeat((65536 - 6) / 3) + "stderr");
    let timeout = remote
        .exec_bash("fixture-wait", Some("~"), Duration::from_millis(250), &stop)
        .await?;
    assert!(timeout.timed_out);
    assert_eq!(timeout.output, "stdoutstderr");
    let waiting = CancellationToken::new();
    state.lock().bash_waiting = waiting.clone();
    let cancel = async {
        waiting.cancelled().await;
        stop.cancel();
    };
    let (result, ()) = tokio::join!(
        remote.exec_bash("fixture-wait", Some("~"), Duration::from_secs(10), &stop),
        cancel
    );
    assert_eq!(result.unwrap_err().to_string(), "Command aborted");
    while state.lock().bash_terms < 2 {
        tokio::task::yield_now().await;
    }
    let observed = state.lock();
    assert_eq!(observed.bash_scripts.len(), 4);
    let config = remote.proxy.as_ref().unwrap();
    let script = &observed.bash_scripts[0];
    assert!(script.starts_with(&format!("cd {} ||", ssh::quote(dir))));
    for key in [
        "HTTP_PROXY",
        "HTTPS_PROXY",
        "ALL_PROXY",
        "http_proxy",
        "https_proxy",
        "all_proxy",
    ] {
        assert!(script.contains(&format!(
            "export {key}={}",
            ssh::quote(config.http_proxy_url.as_ref().unwrap())
        )));
    }
    assert!(script.contains("NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost"));
    assert!(!script.contains(config.llm_gateway_token.as_ref().unwrap()));
    assert!(observed.bash_scripts[1]
        .starts_with(&format!("cd \"$HOME\"/{} ||", ssh::quote("sub 'dir"))));
    assert!(observed.bash_scripts[2].starts_with("cd \"$HOME\" ||"));
    Ok(())
}

async fn bash_callback(
    core: &Arc<coordinator::Core>,
    host: &str,
    command: &str,
) -> Result<(crate::rpc_peer::Peer, serde_json::Value)> {
    let project = core
        .db
        .project(None, &json!({"name":"test"}), &models::ApprovalMode::Auto)?;
    core.db.folder(None,&json!({"projectId":project["id"],"locationType":"ssh","sshServerId":host,"alias":"app","path":"/work"}))?;
    let session = core
        .db
        .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
    let (peer, _requests) = coordinator::tests::attach(core, "local");
    let sid = session["id"].as_str().unwrap();
    core.open(sid).await?;
    peer.notify(
        "event.session",
        json!({"sessionId":sid,"rootSessionId":sid,"timestamp":"now",
        "payload":{"kind":"status_changed","status":"running","turnId":1}}),
    )
    .await?;
    let mut args = json!({"projectId":project["id"],"sessionId":sid,"serverIdOrName":host,"toolCallId":"call",
        "turnId":1,"command":command,"evaluatedApprovalMode":"auto","approvedByUser":false});
    args["expectedTargetFingerprint"] =
        peer.request("host.server.bashTarget", args.clone()).await?["targetFingerprint"].clone();
    Ok((peer, args))
}

#[cfg(unix)]
#[tokio::test]
async fn cold_server_bash_uses_one_proxy_forward_without_sftp_or_agent() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(12),
        run("password", SetupFault::ColdBash),
    )
    .await?
}

#[tokio::test]
async fn server_bash_deadline_includes_stalled_ssh_handshake() -> Result<()> {
    let root = tempfile::tempdir()?;
    let core = coordinator::Core::new(
        root.path().into(),
        root.path().into(),
        Arc::new(|_, _| Ok(())),
    )?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let server = core
        .save_server(
            None,
            json!({"name":"slow","host":"127.0.0.1","port":listener.local_addr()?.port(),
        "username":"tester","authMethod":"key","defaultApprovalMode":"auto"}),
        )
        .await?;
    let (peer, mut args) = bash_callback(&core, server["id"].as_str().unwrap(), "pwd").await?;
    args["timeoutSec"] = json!(1);
    let started = tokio::time::Instant::now();
    let (result, socket) = tokio::time::timeout(Duration::from_secs(3), async {
        tokio::join!(peer.request("host.server.bash", args), listener.accept())
    })
    .await?;
    let _socket = socket?;
    let result = result?;
    assert_eq!(result["timedOut"], true);
    assert!(result["exitCode"].is_null() && started.elapsed() >= Duration::from_secs(1));
    Ok(())
}

#[tokio::test]
async fn clean_late_exec_open_preserves_shared_remote_after_cancel_and_timeout() -> Result<()> {
    for fault in [SetupFault::LateBashCancel, SetupFault::LateBashTimeout] {
        tokio::time::timeout(Duration::from_secs(12), run("password", fault)).await??;
    }
    Ok(())
}

#[tokio::test]
async fn unconfirmed_late_exec_channel_close_retires_shared_remote() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(15),
        run("password", SetupFault::LateBashUnconfirmed),
    )
    .await?
}

#[tokio::test]
async fn unconfirmed_exec_channel_close_retires_shared_remote() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(15),
        run("password", SetupFault::UnconfirmedBash),
    )
    .await?
}

#[tokio::test]
async fn caller_peer_disconnect_terminates_remote_command() -> Result<()> {
    tokio::time::timeout(
        Duration::from_secs(12),
        run("password", SetupFault::BashPeerDisconnect),
    )
    .await?
}

#[tokio::test]
async fn ssh_editor_and_git_use_the_bound_transport() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(15),Box::pin(async {
        let tmp=tempfile::tempdir()?;
        let core=coordinator::Core::new(tmp.path().into(),tmp.path().into(),Arc::new(|_,_|Ok(())))?;
        let (host,state,server)=unproxied_ssh_server(&core).await?;
        let node=core.node(&host,false).await?;
        let remote=node.remote.as_deref().unwrap();
        let folder:models::ProjectFolder=serde_json::from_value(
            json!({"id":"f","projectId":"p","alias":"F","locationType":"ssh","sshServerId":host,"path":"/work","description":"","createdAt":"","updatedAt":""}),
        )?;
    {
        state
            .lock()
            .editor_files
            .insert("/work/test.txt".to_owned(), b"original".to_vec());
        Box::pin(crate::files::replace_text(
            &folder,
            "test.txt",
            "original",
            "新文件",
            Some(remote),
        ))
        .await?;
        assert!(Box::pin(crate::files::replace_text(
            &folder,
            "test.txt",
            "original",
            "stale",
            Some(remote)
        ))
        .await
        .is_err());
        let obs = state.lock();
        assert_eq!(obs.editor_files.len(), 1);
        assert_eq!(obs.editor_files["/work/test.txt"], "新文件".as_bytes());
    }

        #[cfg(unix)]
        Box::pin(ssh_git_operations(remote,folder,tmp.path())).await?;
        core.shutdown().await;
        check_fixture_disconnect(server.await?)?;
        Ok(())
    })).await?
}

#[cfg(unix)]
async fn ssh_git_operations(
    remote: &ssh::Remote,
    mut folder: models::ProjectFolder,
    root: &std::path::Path,
) -> Result<()> {
    let dir = root.join("remote 'repo");
    std::fs::create_dir(&dir)?;
    let git = |args: &[&str]| -> Result<()> {
        let result = std::process::Command::new("git")
            .current_dir(&dir)
            .args([
                "-c",
                "user.name=Fixture",
                "-c",
                "user.email=test@example.invalid",
                "-c",
                "commit.gpgSign=false",
            ])
            .args(args)
            .output()?;
        ensure!(
            result.status.success(),
            "{}",
            String::from_utf8_lossy(&result.stderr)
        );
        Ok(())
    };
    git(&["init", "-q", "-b", "main"])?;
    git(&["commit", "--allow-empty", "-qm", "seed"])?;
    let name = "task's notes";
    std::fs::write(dir.join(name), "test")?;
    folder.path = dir.to_str().unwrap().into();
    let repo = crate::git::Repository::new(&folder, Some(remote));
    Box::pin(repo.operate(&json!({"action":"stage","path":name}))).await?;
    assert!(repo
        .summary()
        .await?
        .files
        .iter()
        .any(|entry| entry.path == name && entry.staged));
    Box::pin(repo.operate(&json!({"action":"unstage","path":name}))).await?;
    assert!(repo
        .summary()
        .await?
        .files
        .iter()
        .any(|entry| entry.path == name && !entry.staged));
    let tree = repo.new_tree("marisa/remote-test", true).await?;
    assert!(repo.trees().await?.iter().any(|t| t["path"] == tree));
    Box::pin(repo.operate(&json!({"action":"removeWorktree","path":tree}))).await?;

    Ok(())
}
