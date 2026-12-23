use crate::bash::{BashOutput as RemoteBashOutput, OutputTail};
use crate::{
    credentials, db,
    models::*,
    proxy::Proxy,
    rpc_peer::{Handler, Peer},
    ssh_config::expand_home,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use futures_util::{stream, StreamExt};
use parking_lot::RwLock;
use russh::{
    client,
    keys::{self, PrivateKeyWithHashAlg},
    Channel, ChannelMsg, Disconnect, Sig,
};
use russh_sftp::{
    client::{error::Error as SftpError, SftpSession},
    protocol::{FileType, StatusCode},
};
use std::{
    collections::HashMap,
    future::Future,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicBool, Ordering},
        Arc,
    },
    time::Duration,
};
use tokio::io::{self, AsyncRead, AsyncWrite, AsyncWriteExt};
use tokio_util::{
    sync::CancellationToken,
    task::{AbortOnDropHandle, TaskTracker},
};
type Routes = Arc<RwLock<HashMap<u32, (Arc<Proxy>, bool)>>>;
pub struct ClientHandler {
    host: String,
    port: u16,
    pin: PathBuf,
    known_hosts: PathBuf,
    routes: Routes,
    _transport_lifetime: tokio_util::sync::DropGuard,
}
impl client::Handler for ClientHandler {
    type Error = anyhow::Error;
    async fn check_server_key(&mut self, presented: &keys::PublicKeyOrCertificate) -> Result<bool> {
        let key = presented.public_key();
        verify_known_hosts(&self.known_hosts, &self.host, self.port, presented)?;
        let fp = key.to_openssh()?;
        match std::fs::read_to_string(&self.pin) {
            Ok(existing) => {
                ensure!(existing == fp, "SSH host key changed");
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                let mut tmp = tempfile::NamedTempFile::new_in(self.pin.parent().unwrap())?;
                std::io::Write::write_all(&mut tmp, fp.as_bytes())?;
                if let Err(e) = tmp.persist_noclobber(&self.pin) {
                    ensure!(
                        e.error.kind() == std::io::ErrorKind::AlreadyExists
                            && std::fs::read_to_string(&self.pin)? == fp,
                        "conflicting SSH host key"
                    )
                }
            }
            Err(e) => return Err(e.into()),
        }
        Ok(true)
    }
    async fn server_channel_open_forwarded_tcpip(
        &mut self,
        ch: Channel<client::Msg>,
        addr: &str,
        port: u32,
        origin: &str,
        _: u32,
        reply: client::ChannelOpenHandle,
        _: &mut client::Session,
    ) -> Result<()> {
        let target = self.routes.read().get(&port).cloned();
        if addr == "127.0.0.1"
            && origin
                .parse::<std::net::IpAddr>()
                .is_ok_and(|a| a.is_loopback())
        {
            if let Some((proxy, gateway)) = target {
                reply.accept().await;
                tokio::spawn(proxy.serve(ch.into_stream(), gateway));
            }
        }
        Ok(())
    }
}
fn verify_known_hosts(
    path: &Path,
    host: &str,
    port: u16,
    presented: &keys::PublicKeyOrCertificate,
) -> Result<()> {
    use keys::ssh_key::known_hosts::{Entry, HostPatterns, Marker};
    let contents = match std::fs::read_to_string(path) {
        Ok(s) => s,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(e).context("reading SSH known_hosts"),
    };
    let name = if port == 22 {
        host.to_lowercase()
    } else {
        format!("[{}]:{port}", host.to_lowercase())
    };
    let key = presented.public_key();
    let mut known = false;
    let mut trusted = false;
    for (index, raw) in contents.lines().enumerate() {
        let line = raw.split('#').next().unwrap_or("").trim();
        if line.is_empty() {
            continue;
        }
        let normalized = line.split_ascii_whitespace().collect::<Vec<_>>().join(" ");
        let entry: Entry = normalized
            .parse()
            .with_context(|| format!("invalid known_hosts line {}", index + 1))?;
        let matches = match entry.host_patterns() {
            HostPatterns::HashedName { salt, hash } => {
                let pattern = line
                    .split_ascii_whitespace()
                    .nth(usize::from(entry.marker().is_some()))
                    .unwrap();
                ensure!(
                    salt.len() == 20 && entry.host_patterns().to_string() == pattern,
                    "invalid known_hosts hash"
                );
                let hmac = ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, salt);
                ring::hmac::verify(&hmac, name.as_bytes(), hash).is_ok()
            }
            HostPatterns::Patterns(patterns) => {
                let mut matched = false;
                for pattern in patterns {
                    let negative = pattern.starts_with('!');
                    let value = pattern.strip_prefix('!').unwrap_or(pattern);
                    ensure!(
                        !value.is_empty() && !value.starts_with('|'),
                        "invalid known_hosts pattern"
                    );
                    let regex = regex::escape(&value.to_lowercase())
                        .replace(r"\*", ".*")
                        .replace(r"\?", ".");
                    if regex::Regex::new(&format!("^{regex}$"))?.is_match(&name) {
                        matched = !negative;
                        if negative {
                            break;
                        }
                    }
                }
                matched
            }
        };
        if !matches {
            continue;
        }
        let recorded = entry.public_key().key_data();
        match entry.marker() {
            Some(Marker::Revoked) => ensure!(
                recorded != key.key_data()
                    && presented
                        .certificate()
                        .is_none_or(|cert| cert.signature_key() != recorded),
                "SSH host key revoked"
            ),
            // A CA entry cannot authorize an unsigned host key or trigger TOFU.
            Some(Marker::CertAuthority) => known = true,
            None => {
                known = true;
                trusted |= recorded == key.key_data();
            }
        }
    }
    ensure!(!known || trusted, "SSH host key did not match known_hosts");
    Ok(())
}
async fn connect_ssh(
    server: &SshServer,
    secret: Option<String>,
    root: &Path,
    routes: Routes,
) -> Result<(client::Handle<ClientHandler>, CancellationToken)> {
    let port = u16::try_from(server.port)?;
    let pins = root.join("host-keys");
    credentials::private_dir(&pins)?;
    let transport_closed = CancellationToken::new();
    let handler_ssh = ClientHandler {
        _transport_lifetime: transport_closed.clone().drop_guard(),
        host: server.host.clone(),
        port,
        pin: pins.join(format!("{}-{port}", hex::encode(server.host.as_bytes()))),
        routes,
        known_hosts: dirs::home_dir()
            .context("missing home")?
            .join(".ssh/known_hosts"),
    };
    let cfg = client::Config {
        keepalive_interval: Some(Duration::from_secs(20)),
        keepalive_max: 3,
        ..Default::default()
    };
    let mut client = tokio::time::timeout(
        Duration::from_secs(25),
        client::connect(Arc::new(cfg), (server.host.as_str(), port), handler_ssh),
    )
    .await??;
    let auth = match server.auth_method {
        AuthMethod::Password => {
            client
                .authenticate_password(&server.username, secret.context("missing SSH password")?)
                .await?
        }
        AuthMethod::Key => {
            let home = dirs::home_dir().context("home directory unavailable")?;
            let path = match &server.private_key_path {
                Some(p) => expand_home(p, &home),
                None => ["id_ed25519", "id_rsa"]
                    .into_iter()
                    .map(|s| home.join(".ssh").join(s))
                    .find(|p| p.is_file())
                    .context("no default SSH key found")?,
            };
            let key = keys::load_secret_key(path, secret.as_deref())?;
            let hash = client.best_supported_rsa_hash().await?.flatten();
            client
                .authenticate_publickey(
                    &server.username,
                    PrivateKeyWithHashAlg::new(Arc::new(key), hash),
                )
                .await?
        }
    };
    ensure!(auth.success(), "SSH authentication rejected");
    Ok((client, transport_closed))
}

async fn sftp_stream_cancellable(
    client: Arc<client::Handle<ClientHandler>>,
) -> Result<russh::ChannelStream<client::Msg>> {
    // Spawn the CHANNEL_OPEN + subsystem request with a bounded upper deadline so that:
    // 1. If the caller times out before confirmation arrives, any late-opened channel
    //    is immediately closed on drop instead of leaking on a shared SSH connection.
    // 2. If the peer never answers CHANNEL_OPEN at all, the helper task still exits
    //    boundedly and never accumulates across retries.
    let (tx, rx) = tokio::sync::oneshot::channel();
    tokio::spawn(async move {
        let hard_deadline = SFTP_BROWSE_TIMEOUT + Duration::from_secs(5);
        let result = match tokio::time::timeout(hard_deadline, async {
            let ch = client.channel_open_session().await?;
            let request = ch.request_subsystem(true, "sftp").await;
            let stream = ch.into_stream();
            request?;
            Ok::<_, anyhow::Error>(stream)
        })
        .await
        {
            Ok(inner) => inner,
            Err(_) => Err(anyhow!("Timed out opening the SSH SFTP channel")),
        };
        if let Err(Ok(stream)) = tx.send(result) {
            drop(stream);
        }
    });
    rx.await.context("SSH SFTP channel open task cancelled")?
}

async fn init_sftp(
    stream: impl AsyncRead + AsyncWrite + Unpin + Send + 'static,
    timeout_secs: u64,
) -> Result<(SftpSession, String)> {
    let sftp = SftpSession::new(stream).await?;
    sftp.set_timeout(timeout_secs);
    let home = sftp.canonicalize(".").await?;
    ensure!(
        home.starts_with('/') && !home.contains('\0'),
        "Invalid SFTP home directory"
    );
    Ok((sftp, home))
}

pub(crate) const SFTP_BROWSE_TIMEOUT: Duration = Duration::from_secs(15);
const MAX_SYMLINK_CHECKS: usize = 256;

pub(crate) struct SftpBrowser {
    client: Arc<client::Handle<ClientHandler>>,
    owns_connection: bool,
    channel: AbortOnDropHandle<()>,
    sftp: SftpSession,
    home: String,
}

impl SftpBrowser {
    pub(crate) async fn connect(
        server: &SshServer,
        secret: Option<String>,
        root: &Path,
    ) -> Result<Self> {
        tokio::time::timeout(SFTP_BROWSE_TIMEOUT, async {
            let (client, _) = connect_ssh(server, secret, root, Routes::default()).await?;
            Self::open(Arc::new(client), true).await
        })
        .await
        .context("Timed out opening the SSH directory browser")?
    }

    async fn open(
        client: Arc<client::Handle<ClientHandler>>,
        owns_connection: bool,
    ) -> Result<Self> {
        let mut stream = sftp_stream_cancellable(client.clone()).await?;
        let (sftp_io, mut channel_io) = io::duplex(65536);
        // Dropping the SSH stream sends CHANNEL_CLOSE even when an SFTP request
        // is stuck. Owning this task lets us drop the stream independently of SFTP.
        let channel = AbortOnDropHandle::new(tokio::spawn(async move {
            let _ = io::copy_bidirectional(&mut stream, &mut channel_io).await;
        }));
        // Let the browser's deadline govern the entire listing, including all
        // READDIR requests and link lookups.
        let (sftp, home) = init_sftp(sftp_io, 30).await?;
        Ok(Self {
            client,
            owns_connection,
            channel,
            sftp,
            home,
        })
    }

    pub(crate) fn is_closed(&self) -> bool {
        self.client.is_closed() || self.channel.is_finished()
    }

    pub(crate) async fn close(self) {
        self.channel.abort();
        let _ = self.channel.await;
        if self.owns_connection {
            let _ = tokio::time::timeout(
                Duration::from_millis(1500),
                self.client.disconnect(
                    Disconnect::ByApplication,
                    "Marisa directory browser closed",
                    "en",
                ),
            )
            .await;
        }
    }
}

pub(crate) fn sftp_timed_out(error: &anyhow::Error) -> bool {
    error
        .downcast_ref::<tokio::time::error::Elapsed>()
        .is_some()
        || matches!(error.downcast_ref::<SftpError>(), Some(SftpError::Timeout))
}

fn sftp_transport_error(error: &SftpError) -> bool {
    match error {
        SftpError::Status(status) => matches!(
            status.status_code,
            StatusCode::NoConnection | StatusCode::ConnectionLost
        ),
        SftpError::IO(_)
        | SftpError::Timeout
        | SftpError::UnexpectedPacket
        | SftpError::UnexpectedBehavior(_) => true,
        _ => false,
    }
}

#[derive(Debug, PartialEq, Eq)]
struct CompletionPath {
    search_dir: String,
    prefix: String,
    normalized_input: String,
}

fn completion_path(home: &str, input: &str) -> CompletionPath {
    if input.trim().is_empty() || input == "~" {
        return CompletionPath {
            search_dir: home.to_owned(),
            prefix: String::new(),
            normalized_input: home.to_owned(),
        };
    }
    let mut normalized_input = if input.starts_with('/') {
        String::new()
    } else {
        format!("{}/", home.trim_end_matches('/'))
    };
    for ch in input.strip_prefix("~/").unwrap_or(input).chars() {
        if ch != '/' || !normalized_input.ends_with('/') {
            normalized_input.push(ch);
        }
    }
    let (dir, prefix) = normalized_input
        .rsplit_once('/')
        .expect("absolute SFTP path");
    CompletionPath {
        search_dir: if dir.is_empty() { "/" } else { dir }.to_owned(),
        prefix: prefix.to_owned(),
        normalized_input,
    }
}

fn matching_directories(
    path: &CompletionPath,
    items: impl IntoIterator<Item = (String, FileType)>,
) -> Vec<SshDirectoryCandidate> {
    let folded_prefix = path.prefix.to_lowercase();
    let mut entries: Vec<_> = items
        .into_iter()
        .filter_map(|(name, kind)| {
            if matches!(name.as_str(), "" | "." | "..")
                || name.contains(['/', '\0'])
                || (name.starts_with('.') && !path.prefix.starts_with('.'))
                || !name.to_lowercase().starts_with(&folded_prefix)
                || !matches!(kind, FileType::Dir | FileType::Symlink)
            {
                return None;
            }
            Some(SshDirectoryCandidate {
                path: format!("{}/{name}", path.search_dir.trim_end_matches('/')),
                name,
                is_symlink: kind == FileType::Symlink,
            })
        })
        .collect();
    entries.sort_by_cached_key(|entry| {
        (
            !entry.name.starts_with(&path.prefix),
            entry.name.to_lowercase(),
            entry.name.clone(),
        )
    });
    entries
}

async fn resolve_directories<F: Future<Output = Result<bool>>>(
    candidates: Vec<SshDirectoryCandidate>,
    limit: usize,
    follow: impl Fn(String) -> F,
) -> Result<(Vec<SshDirectoryCandidate>, bool)> {
    let mut checks = 0;
    let mut unchecked_links = false;
    let to_check = candidates.into_iter().filter(|candidate| {
        if !candidate.is_symlink {
            return true;
        }
        checks += 1;
        unchecked_links |= checks > MAX_SYMLINK_CHECKS;
        checks <= MAX_SYMLINK_CHECKS
    });
    let mut resolved = stream::iter(to_check)
        .map(|candidate| {
            let follow = &follow;
            async move {
                let is_dir = !candidate.is_symlink || follow(candidate.path.clone()).await?;
                Ok::<_, anyhow::Error>(is_dir.then_some(candidate))
            }
        })
        .buffered(8);
    let mut entries = Vec::new();
    while let Some(candidate) = resolved.next().await {
        if let Some(candidate) = candidate? {
            if entries.len() == limit {
                return Ok((entries, true));
            }
            entries.push(candidate);
        }
    }
    drop(resolved);
    Ok((entries, unchecked_links))
}

impl SftpBrowser {
    pub(crate) async fn complete_directory(
        &self,
        server_id: &str,
        input: &str,
        limit: Option<u32>,
    ) -> Result<(SshPathCompletionResult, bool)> {
        let sftp = &self.sftp;
        let path = completion_path(&self.home, input);
        let limit = limit.unwrap_or(50).clamp(1, 200) as usize;
        tokio::time::timeout(SFTP_BROWSE_TIMEOUT, async {
            let entries = sftp
                .read_dir(&path.search_dir)
                .await
                .with_context(|| format!("Could not list SSH directory {}", path.search_dir))?;
            let matches = matching_directories(
                &path,
                entries.map(|entry| (entry.file_name(), entry.file_type())),
            );
            let link_lookup_failed = AtomicBool::new(false);
            let (entries, truncated) = resolve_directories(matches, limit, |path| {
                let link_lookup_failed = &link_lookup_failed;
                async move {
                    match sftp.metadata(&path).await {
                        Ok(metadata) => Ok(metadata.file_type().is_dir()),
                        Err(error) => {
                            if sftp_transport_error(&error) {
                                return Err(error).with_context(|| {
                                    format!("Could not inspect SSH directory link {path}")
                                });
                            }
                            // Omit inaccessible links and retire the channel after this listing.
                            link_lookup_failed.store(true, Ordering::Relaxed);
                            Ok(false)
                        }
                    }
                }
            })
            .await?;
            Ok((
                SshPathCompletionResult {
                    server_id: server_id.to_owned(),
                    resolved_home: self.home.clone(),
                    search_dir: path.search_dir,
                    prefix: path.prefix,
                    normalized_input: path.normalized_input,
                    entries,
                    truncated,
                },
                !link_lookup_failed.into_inner(),
            ))
        })
        .await
        .context("Timed out listing SSH directories")?
    }
}

#[derive(Default)]
pub struct ExecOutput {
    pub stdout: Vec<u8>,
    pub stderr: Vec<u8>,
    pub code: i32,
    pub truncated: bool,
}

pub(crate) struct ContainedDirectory {
    pub entries: Vec<(String, bool)>,
    pub truncated: bool,
}

impl ContainedDirectory {
    fn parse(output: &[u8], mut truncated: bool) -> Self {
        let mut entries: Vec<_> = output
            .split_inclusive(|&byte| byte == 0)
            .filter_map(|record| {
                let record = record.strip_suffix(&[0])?;
                if record == b"!" {
                    truncated = true;
                    return None;
                }
                let (kind, name) = record.split_first()?;
                let name = std::str::from_utf8(name).ok()?;
                if !matches!(kind, b'd' | b'f')
                    || name.is_empty()
                    || name == "."
                    || name.contains('/')
                    || crate::memory::relative(name).is_err()
                {
                    return None;
                }
                Some((name.to_owned(), *kind == b'd'))
            })
            .collect();
        entries.sort_unstable_by(|a, b| b.1.cmp(&a.1).then(a.0.cmp(&b.0)));
        Self { entries, truncated }
    }
}

pub(crate) fn capture(buffer: &mut Vec<u8>, bytes: &[u8], limit: usize) -> bool {
    let take = bytes.len().min(limit.saturating_sub(buffer.len()));
    buffer.extend_from_slice(&bytes[..take]);
    take < bytes.len()
}

#[derive(Clone, Copy, Debug, Default)]
pub struct RemoteAgentCapabilities {
    pub context_usage: bool,
    pub remote_mcp_bridge: bool,
    pub inline_skills: bool,
}

pub struct Remote {
    agent_name: String,
    transport_closed: CancellationToken,
    client: Arc<client::Handle<ClientHandler>>,
    pub sftp: SftpSession,
    pub peer: Peer,
    process: SetupChannel,
    sftp_channel: Arc<SetupChannel>,
    pub closing: CancellationToken,
    pub pty_tasks: TaskTracker,
    pub proxy: Option<RemoteProxyConfig>,
    pub custom_models: bool,
    pub context_usage: bool,
    pub remote_mcp_bridge: bool,
    pub inline_skills: bool,
    pub version: String,
    pub os: String,
    pub arch: String,
}
async fn during_setup<T, E: Into<anyhow::Error>>(
    stop: &CancellationToken,
    operation: impl Future<Output = Result<T, E>>,
) -> Result<T> {
    tokio::select! { biased;
        _ = stop.cancelled() => bail!("Delegation aborted"),
        result = operation => result.map_err(Into::into),
    }
}

const COMMAND_TIMEOUT: Duration = Duration::from_secs(30);
const CHANNEL_CLOSE_TIMEOUT: Duration = Duration::from_secs(1);

#[derive(Debug)]
struct UnconfirmedChannel;

impl std::fmt::Display for UnconfirmedChannel {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("SSH channel cleanup unconfirmed")
    }
}

async fn open_setup_channel(
    client: &client::Handle<ClientHandler>,
    stop: &CancellationToken,
    timeout: Duration,
) -> Result<Channel<client::Msg>> {
    // A timeout before OPEN_CONFIRMATION leaves us with no channel handle to close.
    during_setup(
        stop,
        tokio::time::timeout(timeout, client.channel_open_session()),
    )
    .await
    .context(UnconfirmedChannel)?
    .map_err(Into::into)
}

async fn wait_for_channel_close(reader: &mut russh::ChannelReadHalf) -> Result<()> {
    while let Some(msg) = reader.wait().await {
        if matches!(msg, ChannelMsg::Close) {
            return Ok(());
        }
    }
    bail!("SSH channel reader ended without CHANNEL_CLOSE")
}

async fn close_setup_channel(
    writer: &russh::ChannelWriteHalf<client::Msg>,
    confirmation: impl Future<Output = Result<()>>,
) -> Result<()> {
    tokio::pin!(confirmation);
    // Allow the process to finish and send its own CLOSE. Russh removes local
    // channel state on client-initiated CLOSE and discards the peer's reply,
    // so falling back to CLOSE cannot confirm remote teardown.
    if let Ok(result) = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, async {
        writer.eof().await?;
        confirmation.as_mut().await
    })
    .await
    {
        return result.context(UnconfirmedChannel);
    }
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, writer.close()).await;
    Err(anyhow!(UnconfirmedChannel))
}

struct OutputChannel(Option<Channel<client::Msg>>);

impl Drop for OutputChannel {
    fn drop(&mut self) {
        if let Some(channel) = self.0.take() {
            // Expansion can be dropped by its overall deadline or shutdown.
            tokio::spawn(async move {
                let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, async {
                    let _ = channel.signal(Sig::TERM).await;
                    channel.close().await
                })
                .await;
            });
        }
    }
}

async fn close_command_channel(ch: Channel<client::Msg>) -> Result<()> {
    let (mut reader, writer) = ch.split();
    close_setup_channel(&writer, wait_for_channel_close(&mut reader)).await
}

// Keep the SSH control half after handing an IO stream to the RPC or SFTP client.
pub(crate) struct SetupChannel {
    writer: russh::ChannelWriteHalf<client::Msg>,
    exited: CancellationToken,
    closed: CancellationToken,
    _reader: AbortOnDropHandle<()>,
}

impl SetupChannel {
    fn stream(
        ch: Channel<client::Msg>,
    ) -> (Self, impl AsyncRead + AsyncWrite + Unpin + Send + 'static) {
        let (mut rx, writer) = ch.split();
        let (reader, bridge) = io::duplex(65536);
        let exited = CancellationToken::new();
        let ended = exited.clone();
        let closed = CancellationToken::new();
        let confirmed = closed.clone();
        let pump = tokio::spawn(async move {
            let mut output = bridge;
            let saw_close = loop {
                match rx.wait().await {
                    Some(ChannelMsg::Data { data }) => {
                        if output.write_all(&data).await.is_err() {
                            break false;
                        }
                    }
                    Some(ChannelMsg::Close) => break true,
                    Some(
                        ChannelMsg::Eof
                        | ChannelMsg::ExitStatus { .. }
                        | ChannelMsg::ExitSignal { .. },
                    )
                    | None => break false,
                    _ => {}
                }
            };
            drop(output);
            ended.cancel();
            if saw_close || wait_for_channel_close(&mut rx).await.is_ok() {
                confirmed.cancel();
            }
        });
        let output: Box<dyn AsyncWrite + Send + Unpin> = Box::new(writer.make_writer());
        let stream = io::join(reader, output);
        let channel = Self {
            writer,
            exited,
            closed,
            _reader: AbortOnDropHandle::new(pump),
        };
        (channel, stream)
    }

    pub(crate) async fn close(&self) -> Result<()> {
        tokio::select! { biased;
            _ = self.closed.cancelled() => Ok(()),
            result = close_setup_channel(&self.writer, async {
                self.closed.cancelled().await;
                Ok(())
            }) => result,
        }
    }
}

#[derive(Default)]
struct Candidates {
    remaining: std::collections::VecDeque<Option<PathBuf>>,
    failures: Vec<String>,
}

impl Remote {
    #[allow(clippy::too_many_arguments)]
    pub async fn connect(
        server: &SshServer,
        secret: Option<String>,
        root: &Path,
        resources: &Path,
        settings: Arc<parking_lot::Mutex<AppSettings>>,
        handler: Handler,
        force: bool,
        stop: &CancellationToken,
        on_deploy: impl FnOnce(&Arc<client::Handle<ClientHandler>>),
    ) -> Result<Self> {
        let mut candidates = Candidates::default();
        let mut on_deploy = Some(on_deploy);
        loop {
            let routes = Routes::default();
            let (client, transport_closed) = during_setup(
                stop,
                connect_ssh(server, secret.clone(), root, routes.clone()),
            )
            .await?;
            let client = Arc::new(client);
            let closing = CancellationToken::new();
            if let Some(deploy) = on_deploy.take() {
                deploy(&client);
            }
            let result = Self::setup(
                server,
                &client,
                transport_closed,
                routes,
                root,
                resources,
                settings.clone(),
                handler.clone(),
                force,
                stop,
                &closing,
                &mut candidates,
            )
            .await;
            if let Ok(Some(remote)) = result {
                return Ok(remote);
            }
            closing.cancel();
            let _ = tokio::time::timeout(
                CHANNEL_CLOSE_TIMEOUT,
                client.disconnect(Disconnect::ByApplication, "Agent setup ended", "en"),
            )
            .await;
            result?;
            // Continue with the remaining candidates using fresh forwarding and SFTP state.
        }
    }

    #[allow(clippy::too_many_arguments)]
    async fn setup(
        server: &SshServer,
        client: &Arc<client::Handle<ClientHandler>>,
        transport_closed: CancellationToken,
        routes: Routes,
        root: &Path,
        resources: &Path,
        settings: Arc<parking_lot::Mutex<AppSettings>>,
        handler: Handler,
        force: bool,
        stop: &CancellationToken,
        closing: &CancellationToken,
        attempts: &mut Candidates,
    ) -> Result<Option<Self>> {
        let os = run(client, "uname -s", stop, COMMAND_TIMEOUT)
            .await?
            .to_ascii_lowercase();
        let raw = run(client, "uname -m", stop, COMMAND_TIMEOUT).await?;
        let arch = match raw.as_str() {
            "arm64" | "aarch64" => "arm64",
            "x86_64" | "amd64" => "x64",
            _ => bail!("unsupported remote architecture {raw}"),
        }
        .to_string();
        ensure!(
            matches!(os.as_str(), "linux" | "darwin"),
            "unsupported remote OS {os}"
        );
        let ch = open_setup_channel(client, stop, COMMAND_TIMEOUT).await?;
        if let Err(error) = during_setup(stop, ch.request_subsystem(true, "sftp")).await {
            close_command_channel(ch).await?;
            return Err(error);
        }
        let (sftp_channel, stream) = SetupChannel::stream(ch);
        let sftp_channel = Arc::new(sftp_channel);
        let result = async {
            let (sftp, home) = during_setup(stop, init_sftp(stream, 30)).await?;
            // Staged releases have immutable names. Side Chat channels on an
            // older transport must continue launching that transport's binary.
            let agent_name = remote_agent_name(resources, &os, &arch);
            let bin = format!("{home}/.marisa/bin/{agent_name}");
            if attempts.remaining.is_empty() {
                let mut candidates = Vec::new();
                for arch_name in [&arch, &raw] {
                    let name = format!("marisa-agent-{os}-{arch_name}");
                    let [first,second] = crate::binaries::agent_dirs(root,resources);
                    for dir in [
                        first,second,
                        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                            .join("../../../packages/agent-runtime/dist/bin"),
                        PathBuf::from(env!("CARGO_MANIFEST_DIR"))
                            .join("../../../packages/agent-runtime/bin"),
                    ] {
                        candidates.push(dir.join(&name));
                    }
                }
                if let Some(bin) = crate::binaries::dev_binary(&os, &arch) {
                    candidates.push(bin);
                }
                let mut unique = std::collections::HashSet::new();
                candidates.retain(|path| unique.insert(path.clone()));
                let exists = during_setup(stop, sftp.try_exists(&bin)).await?;
                attempts.remaining = (!force && exists).then_some(None).into_iter()
                    .chain(candidates.into_iter().filter(|p| p.is_file()).map(Some)).collect();
            }
            let proxy = if server.proxy_enabled {
                let proxy = Arc::new(
                    Proxy::new(
                        &server.upstream_proxy_mode,
                        server.upstream_proxy_url.as_deref(),
                        &dirs::home_dir().context("missing home")?,
                        closing.clone(),
                    )?
                    .with_custom_models(
                        Arc::new(crate::model_settings::ModelSettings::new(root)?),
                        &server.upstream_proxy_mode,
                        server.upstream_proxy_url.as_deref(),
                        settings.clone(),
                    ),
                );
                // One forward tunnel serves bash and the runtime's own HTTP; the latter
                // needs it even when bash proxy injection is off.
                let port = during_setup(stop, client.tcpip_forward("127.0.0.1", 0)).await?;
                routes.write().insert(port, (proxy.clone(), false));
                let forward = proxy.forward_url(port);
                let http_proxy_url = server.proxy_bash_enabled.then(|| forward.clone());
                let b = during_setup(stop, client.tcpip_forward("127.0.0.1", 0)).await?;
                routes.write().insert(b, (proxy.clone(), true));
                Some(RemoteProxyConfig {
                    http_proxy_url,
                    proxy_bash_enabled: server.proxy_bash_enabled,
                    fetch_proxy_url: Some(forward),
                    llm_gateway_url: Some(format!("http://127.0.0.1:{b}")),
                    llm_gateway_token: Some(proxy.token().into()),
                    available_models: None,
                })
            } else {
                None
            };
            while let Some(artifact) = attempts.remaining.pop_front() {
                let attempt = async {
                    if let Some(path) = &artifact {
                        install_agent(client, &sftp, &bin, path, stop).await?;
                    }
                    start_agent(client, handler.clone(), stop, &agent_name).await
                }
                .await;
                match attempt {
                    Ok((peer, process, ping)) => {
                        return Ok(Some(Self {
                            agent_name,
                            transport_closed,
                            client: client.clone(),
                            sftp,
                            peer,
                            process,
                            sftp_channel: sftp_channel.clone(),
                            closing: closing.clone(),
                            pty_tasks: Default::default(),
                            proxy,
                            custom_models: ping["customModels"] == true,
                            context_usage: ping["contextUsage"] == true,
                            remote_mcp_bridge: ping["remoteMcpBridge"] == true,
                            inline_skills: ping["inlineSkills"] == true,
                            version: ping["version"].as_str().unwrap().to_owned(),
                            os,
                            arch,
                        }))
                    }
                    Err(error) => {
                        ensure!(!stop.is_cancelled(), "Delegation aborted");
                        let candidate =
                            artifact.map_or_else(|| bin.clone(), |p| p.display().to_string());
                        attempts.failures.push(format!("{candidate}: {error:#}"));
                        if error.is::<UnconfirmedChannel>() && !attempts.remaining.is_empty() {
                            return Ok(None);
                        }
                    }
                }
            }
            bail!("Install an updated marisa-agent-{os}-{arch} with agentTools, teamMail, turnIds, approvalRecheck, networkSettings, marisaDocs, memoryPlugin, sideChatTools, sideChatHistory and historyChunks support in {} and check SSH execute/write access to {bin}. Attempts: {}",
                root.join("cache/agents").display(), attempts.failures.join(", "))
        }.await;
        if !matches!(result, Ok(Some(_))) {
            if let Err(error) = sftp_channel.close().await {
                log::warn!("Retiring SSH connection with unconfirmed SFTP close: {error:#}");
            }
        }
        result
    }
    pub(crate) async fn exec_bash_until<G>(
        &self,
        command: BashCommand<'_, G>,
    ) -> Result<RemoteBashOutput> {
        exec_on_client(
            self.client.clone(),
            self.proxy.as_ref(),
            command,
            &self.closing,
            Some(&self.peer),
        )
        .await
    }

    #[cfg(test)]
    pub(crate) async fn exec_bash(
        &self,
        command: &str,
        cwd: Option<&str>,
        timeout: Duration,
        stop: &CancellationToken,
    ) -> Result<RemoteBashOutput> {
        self.exec_bash_until(BashCommand {
            command,
            cwd,
            deadline: tokio::time::Instant::now() + timeout,
            stop,
            authorize: &|| Ok(()),
        })
        .await
    }

    pub(crate) async fn start_side_chat_agent(
        &self,
        handler: Handler,
        stop: &CancellationToken,
    ) -> Result<(Peer, SetupChannel, RemoteAgentCapabilities)> {
        let (peer, channel, ping) = start_agent(&self.client, handler, stop, &self.agent_name)
            .await
            .inspect_err(|error| {
                if error.is::<UnconfirmedChannel>() {
                    // A channel may still be running. Retire the connection that owns it.
                    self.peer.close();
                }
            })?;
        Ok((
            peer,
            channel,
            RemoteAgentCapabilities {
                context_usage: ping["contextUsage"] == true,
                remote_mcp_bridge: ping["remoteMcpBridge"] == true,
                inline_skills: ping["inlineSkills"] == true,
            },
        ))
    }

    pub async fn channel(&self) -> Result<Channel<client::Msg>> {
        Ok(self.client.channel_open_session().await?)
    }
    pub(crate) async fn open_sftp_browser(&self) -> Result<SftpBrowser> {
        tokio::time::timeout(
            SFTP_BROWSE_TIMEOUT,
            SftpBrowser::open(self.client.clone(), false),
        )
        .await
        .context("Timed out opening the SSH directory browser")?
    }
    // Deployment must confirm a channel closed before reusing the transport.
    // For an established runtime, termination of the SSH session also ends all its channels.
    async fn close_runtime_channel(&self, channel: &SetupChannel) -> Result<()> {
        tokio::select! { biased;
            _ = self.transport_closed.cancelled() => Ok(()),
            result = channel.close() => if self.client.is_closed() { Ok(()) } else { result },
        }
    }

    async fn disconnect_transport(&self) -> Result<()> {
        if self.client.is_closed() {
            return Ok(());
        }
        tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, async {
            let _ = self
                .client
                .disconnect(Disconnect::ByApplication, "Marisa disconnected", "en")
                .await;
            self.transport_closed.cancelled().await;
        })
        .await
        .context("Could not confirm SSH transport shutdown")
    }

    pub(crate) async fn close_side_channel(&self, channel: &SetupChannel) -> Result<()> {
        if self.close_runtime_channel(channel).await.is_err() {
            self.peer.close();
            self.disconnect_transport().await?;
        }
        Ok(())
    }

    pub async fn close(&self) -> Result<()> {
        self.closing.cancel();
        self.pty_tasks.close();
        self.peer.close();
        if self.client.is_closed() {
            return Ok(());
        }
        let grace = Duration::from_millis(1500);
        if tokio::time::timeout(grace, async {
            let _ = self.process.writer.eof().await;
            let _ = self.process.writer.signal(Sig::TERM).await;
            tokio::join!(self.process.exited.cancelled(), self.pty_tasks.wait());
        })
        .await
        .is_err()
        {
            log::warn!("SSH agent or PTY did not finish within the shutdown grace period");
        }
        let agent_closed = self.close_runtime_channel(&self.process).await;
        let _ = tokio::time::timeout(grace, async {
            let _ = self.sftp.close().await;
            let _ = self.sftp_channel.writer.close().await;
        })
        .await;
        let transport_closed = self.disconnect_transport().await;
        agent_closed.or(transport_closed)
    }
    pub async fn exec_output(
        &self,
        command: &str,
        timeout: Duration,
        max_bytes: usize,
    ) -> Result<ExecOutput> {
        let deadline = tokio::time::Instant::now() + timeout;
        let mut output_channel = OutputChannel(Some(
            open_setup_channel(&self.client, &self.closing, timeout).await?,
        ));
        let channel = output_channel.0.as_mut().expect("open SSH channel");
        let execute = async {
            channel.exec(true, command).await?;
            let mut out = ExecOutput::default();
            let mut status = None;
            while let Some(message) = channel.wait().await {
                match message {
                    ChannelMsg::Data { data } => {
                        out.truncated |= capture(&mut out.stdout, &data, max_bytes)
                    }
                    ChannelMsg::ExtendedData { data, ext: 1 } => {
                        capture(&mut out.stderr, &data, 8192);
                    }
                    ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status as i32),
                    ChannelMsg::Close => break,
                    _ => {}
                }
            }
            out.code = status.context("SSH command ended without an exit status")?;
            Ok(out)
        };
        let result = tokio::select! {
            _ = self.closing.cancelled() => Err(anyhow!("SSH connection is closing")),
            result = tokio::time::timeout_at(deadline, execute) => result.context("SSH command timed out").and_then(|v| v),
        };
        if result.is_ok() {
            output_channel.0.take();
        }
        result
    }
    /// Open each component relative to the previous descriptor. SSH/SFTP v3
    /// cannot express a no-follow open relative to an already opened directory.
    pub async fn read_contained_regular(
        &self,
        root: &str,
        relative: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<crate::git::UntrackedFile> {
        use tokio::io::AsyncReadExt;
        let deadline = tokio::time::Instant::now() + timeout;
        let mut channel = open_setup_channel(&self.client, &self.closing, timeout).await?;
        let execute = async {
            channel
                .exec(true, contained_read_command(root, relative))
                .await?;
            // EOF on stdout alone does not establish success. Expose EOF to the
            // inspector only after the command closes with a successful exit.
            let chunks = stream::try_unfold(
                (&mut channel, None, Vec::new()),
                |(ch, mut status, mut stderr)| async move {
                    while let Some(msg) = ch.wait().await {
                        match msg {
                            ChannelMsg::Data { data } if !data.is_empty() => {
                                return Ok(Some((data, (ch, status, stderr))))
                            }
                            ChannelMsg::ExtendedData { data, ext: 1 } => {
                                capture(&mut stderr, &data, 8192);
                            }
                            ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                            ChannelMsg::Close => break,
                            _ => {}
                        }
                    }
                    if status != Some(0) {
                        return Err(std::io::Error::other(format!(
                            "Contained file read failed (exit {status:?}): {}",
                            String::from_utf8_lossy(&stderr).trim()
                        )));
                    }
                    Ok(None)
                },
            );
            let chunks = std::pin::pin!(chunks);
            let mut reader = tokio_util::io::StreamReader::new(chunks);
            let mut header = [0; 7];
            reader.read_exact(&mut header).await?;
            let mode = match &header {
                b"100644\n" => "100644",
                b"100755\n" => "100755",
                _ => bail!("Invalid contained file mode"),
            };
            crate::git::UntrackedFile::inspect(reader, mode, limit).await
        };
        let result = tokio::select! {
            _ = self.closing.cancelled() => Err(anyhow!("SSH connection is closing")),
            result = tokio::time::timeout_at(deadline, execute) => result.context("Untracked file read timed out").and_then(|v| v),
        };
        // The inspector can finish early on binary data or an invalid header.
        let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close()).await;
        result
    }

    pub(crate) async fn read_contained_regular_preview(
        &self,
        root: &str,
        relative: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<FileContentPreview> {
        let command = contained_context_command(root, relative, "preview", limit + 1)?;
        let output = self.exec_output(&command, timeout, limit + 1 + 21).await?;
        ensure!(
            output.code == 0 && !output.truncated,
            "Contained file preview failed (exit {}): {}",
            output.code,
            String::from_utf8_lossy(&output.stderr).trim()
        );
        let mut parts = output.stdout.splitn(2, |&byte| byte == b'\n');
        let size = std::str::from_utf8(parts.next().context("Missing file size")?)?.parse()?;
        let content = parts.next().context("Missing file preview data")?;
        ensure!(content.len() <= limit + 1, "Invalid file preview length");
        Ok(crate::files::text_preview(relative, content, size, limit))
    }

    pub(crate) async fn list_contained_directory(
        &self,
        root: &str,
        relative: &str,
        limit: usize,
        timeout: Duration,
    ) -> Result<ContainedDirectory> {
        let command = contained_context_command(root, relative, "list", limit)?;
        let output = self.exec_output(&command, timeout, 1024 * 1024).await?;
        ensure!(
            output.code == 0,
            "Contained directory listing failed (exit {}): {}",
            output.code,
            String::from_utf8_lossy(&output.stderr).trim()
        );
        Ok(ContainedDirectory::parse(&output.stdout, output.truncated))
    }

    pub async fn contained(&self, root: &str, relative: &str) -> Result<String> {
        crate::memory::relative(relative)?;
        let base = self.sftp.canonicalize(root).await?;
        let path = self
            .sftp
            .canonicalize(if relative.is_empty() {
                base.clone()
            } else {
                format!("{base}/{relative}")
            })
            .await?;
        ensure!(Path::new(&path).starts_with(&base), "path escapes folder");
        Ok(path)
    }
}
pub(crate) struct BashCommand<'a, G> {
    pub command: &'a str,
    pub cwd: Option<&'a str>,
    pub deadline: tokio::time::Instant,
    pub stop: &'a CancellationToken,
    pub authorize: &'a (dyn Fn() -> Result<G> + Send + Sync),
}

pub(crate) async fn exec_bash_direct<G>(
    server: &SshServer,
    secret: Option<String>,
    root: &Path,
    settings: Arc<parking_lot::Mutex<AppSettings>>,
    command: BashCommand<'_, G>,
) -> Result<RemoteBashOutput> {
    let routes = Routes::default();
    let (client, transport_closed) = tokio::select! { biased;
        _ = command.stop.cancelled() => bail!("Command aborted"),
        _ = tokio::time::sleep_until(command.deadline) => return Ok(OutputTail::default().finish(None,true)),
        connected = connect_ssh(server, secret, root, routes.clone()) => {
            let (client, transport_closed) = connected?;
            (Arc::new(client), transport_closed)
        }
    };
    let closing = CancellationToken::new();
    let result = async {
        let proxy = if server.proxy_enabled && server.proxy_bash_enabled {
            let proxy = Arc::new(Proxy::new(
                &server.upstream_proxy_mode,
                server.upstream_proxy_url.as_deref(),
                &dirs::home_dir().context("missing home")?,
                closing.clone(),
            )?.with_global_settings(settings));
            let port = tokio::select! { biased;
                _ = command.stop.cancelled() => bail!("Command aborted"),
                _ = tokio::time::sleep_until(command.deadline) => return Ok(OutputTail::default().finish(None,true)),
                port = client.tcpip_forward("127.0.0.1",0) => port?,
            };
            let url = proxy.forward_url(port);
            routes.write().insert(port, (proxy, false));
            Some(RemoteProxyConfig {
                http_proxy_url: Some(url),
                proxy_bash_enabled: true,
                fetch_proxy_url: None,
                llm_gateway_url: None,
                llm_gateway_token: None,
                available_models: None,
            })
        } else {
            None
        };
        exec_on_client(client.clone(), proxy.as_ref(), command, &closing, None).await
    }.await;
    closing.cancel();
    let cleanup = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, async {
        if !client.is_closed() {
            client
                .disconnect(Disconnect::ByApplication, "Command finished", "en")
                .await?;
        }
        // A delayed OPEN may still hold a handle. Its bounded cleanup releases
        // that last reference after the transport receives DISCONNECT.
        if let Ok(handle) = Arc::try_unwrap(client) {
            if let Err(error) = handle.await {
                // Russh also reports our locally initiated DISCONNECT as this error.
                if !matches!(
                    error.downcast_ref::<russh::Error>(),
                    Some(russh::Error::Disconnect)
                ) {
                    return Err(error);
                }
            }
        } else {
            transport_closed.cancelled().await;
        }
        Ok::<_, anyhow::Error>(())
    })
    .await
    .context("Timed out disconnecting temporary SSH client")
    .and_then(|r| r);
    if let Err(error) = cleanup {
        if result.as_ref().is_ok_and(|output| !output.timed_out) {
            return Err(error);
        }
        log::warn!("Temporary SSH disconnect after interrupted command: {error:#}");
    }
    result
}

async fn exec_on_client<G>(
    client: Arc<client::Handle<ClientHandler>>,
    proxy: Option<&RemoteProxyConfig>,
    command: BashCommand<'_, G>,
    closing: &CancellationToken,
    peer: Option<&Peer>,
) -> Result<RemoteBashOutput> {
    let mut tail = OutputTail::default();
    ensure!(!command.stop.is_cancelled(), "Command aborted");
    ensure!(!closing.is_cancelled(), "SSH connection closed");
    if tokio::time::Instant::now() >= command.deadline {
        return Ok(tail.finish(None, true));
    }
    let mut opening = Box::pin(async move { client.channel_open_session().await });
    let opened = tokio::select! { biased;
        _ = command.stop.cancelled() => Err(anyhow!("Command aborted")),
        _ = closing.cancelled() => Err(anyhow!("SSH connection closed")),
        _ = tokio::time::sleep_until(command.deadline) => Ok(None),
        channel = &mut opening => Ok(Some(channel?)),
    };
    let mut channel = match opened {
        Ok(Some(channel)) => channel,
        interrupted => {
            // Keep the in-flight OPEN receiver alive for a delayed confirmation.
            let closing = closing.clone();
            let peer = peer.cloned();
            tokio::spawn(async move {
                let cleanup: Result<()> = match tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, opening)
                    .await
                {
                    // No exec was ever sent on this idle channel. Per RFC 4254,
                    // send CHANNEL_CLOSE directly; russh removes channel state on
                    // send and discards the peer's CLOSE ack, so do not wait on it.
                    Ok(Ok(channel)) => tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.close())
                        .await
                        .context(UnconfirmedChannel)
                        .and_then(|res| res.map_err(Into::into)),
                    Ok(Err(russh::Error::ChannelOpenFailure(_))) => return,
                    Ok(Err(error)) => Err(error.into()),
                    Err(error) => Err(error.into()),
                };
                if let Err(error) = cleanup {
                    log::warn!("Late SSH channel cleanup was unconfirmed: {error:#}");
                    closing.cancel();
                    if let Some(peer) = peer {
                        peer.close();
                    }
                }
            });
            interrupted?;
            return Ok(tail.finish(None, true));
        }
    };
    let script = build_remote_bash_script(command.command, command.cwd, proxy);
    let execute = async {
        {
            let send = channel.exec(true, script);
            tokio::pin!(send);
            // Hold the policy gate while enqueueing EXEC. Backpressure yields the
            // gate and forces another validation when the SSH writer has capacity.
            std::future::poll_fn(|cx| {
                let _gate = (command.authorize)()?;
                send.as_mut()
                    .poll(cx)
                    .map(|r| r.map_err(anyhow::Error::from))
            })
            .await?;
        }
        let mut code = None;
        while let Some(msg) = channel.wait().await {
            match msg {
                ChannelMsg::Data { data } | ChannelMsg::ExtendedData { data, .. } => {
                    tail.push(&data)
                }
                ChannelMsg::ExitStatus { exit_status } => code = Some(i64::from(exit_status)),
                ChannelMsg::ExitSignal { .. } => code = None,
                ChannelMsg::Failure => bail!("SSH server rejected the command"),
                ChannelMsg::Close => return Ok(code),
                _ => {}
            }
        }
        bail!("SSH connection closed")
    };
    let result = tokio::select! { biased;
        _ = command.stop.cancelled() => Err(anyhow!("Command aborted")),
        _ = closing.cancelled() => Err(anyhow!("SSH connection closed")),
        _ = tokio::time::sleep_until(command.deadline) => Ok(None),
        result = execute => result.map(Some),
    };
    if let Ok(Some(code)) = result {
        return Ok(tail.finish(code, false));
    }
    let _ = tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, channel.signal(Sig::TERM)).await;
    if let Err(error) = close_command_channel(channel).await {
        log::warn!("Retiring SSH connection after unconfirmed command close: {error:#}");
        closing.cancel();
        if let Some(peer) = peer {
            peer.close();
        }
    }
    result?;
    Ok(tail.finish(None, true))
}

fn build_remote_bash_script(
    command: &str,
    cwd: Option<&str>,
    proxy: Option<&RemoteProxyConfig>,
) -> String {
    let mut script = String::new();
    if let Some(dir) = cwd {
        let dir = match dir {
            "~" => r#""$HOME""#.to_owned(),
            _ if dir.starts_with("~/") => format!(r#""$HOME"/{}"#, quote(&dir[2..])),
            _ => quote(dir),
        };
        script.push_str(&format!("cd {dir} || exit 1\n"));
    }
    if let Some(url) = proxy
        .filter(|p| p.proxy_bash_enabled)
        .and_then(|p| p.http_proxy_url.as_deref())
    {
        let url = quote(url);
        for name in [
            "HTTP_PROXY",
            "HTTPS_PROXY",
            "ALL_PROXY",
            "http_proxy",
            "https_proxy",
            "all_proxy",
        ] {
            script.push_str(&format!("export {name}={url}\n"));
        }
        script.push_str("export NO_PROXY=127.0.0.1,localhost no_proxy=127.0.0.1,localhost\n");
    }
    let command = quote(command);
    script.push_str(&format!("if command -v bash >/dev/null 2>&1; then exec bash -c {command} </dev/null; else exec sh -c {command} </dev/null; fi"));
    script
}

// The selected folder is the trusted root. Each descendant directory is opened
// without following links and becomes the next lookup base through fchdir.
pub(super) fn contained_read_command(root: &str, relative: &str) -> String {
    contained_fs_command(root, relative, "read", 0)
}

fn contained_context_command(
    root: &str,
    relative: &str,
    operation: &str,
    limit: usize,
) -> Result<String> {
    crate::memory::relative(relative)?;
    let relative = relative
        .split('/')
        .filter(|part| !matches!(*part, "" | "."))
        .collect::<Vec<_>>()
        .join("/");
    Ok(contained_fs_command(root, &relative, operation, limit))
}

fn contained_fs_command(root: &str, relative: &str, operation: &str, limit: usize) -> String {
    const PYTHON: &str = r#"import os, signal, stat, sys
root, path, operation, limit = sys.argv[1:]
limit = int(limit)
listing = operation == "list"
if operation != "read":
    signal.alarm(3)
parts = path.split("/") if path else []
if any(p in ("", ".", "..") for p in parts) or (not listing and not parts):
    sys.exit("invalid relative path")
directory = os.O_RDONLY | os.O_DIRECTORY
fd = os.open(root, directory)
os.fchdir(fd)
os.close(fd)
for part in (parts if listing else parts[:-1]):
    fd = os.open(part, directory | os.O_NOFOLLOW)
    os.fchdir(fd)
    os.close(fd)
out = os.fdopen(1, "wb")
if listing:
    with os.scandir(b".") as entries:
        for i, entry in enumerate(entries):
            if i == limit:
                out.write(b"!\0")
                break
            if entry.is_dir(follow_symlinks=False):
                out.write(b"d" + entry.name + b"\0")
            elif entry.is_file(follow_symlinks=False):
                out.write(b"f" + entry.name + b"\0")
else:
    leaf = os.open(parts[-1], os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    info = os.fstat(leaf)
    if not stat.S_ISREG(info.st_mode):
        sys.exit("expected a regular file")
    if operation == "preview":
        out.write(("%d\n" % info.st_size).encode("ascii"))
    else:
        out.write(b"100755\n" if info.st_mode & stat.S_IXUSR else b"100644\n")
    while operation == "read" or limit:
        chunk = os.read(leaf, 65536 if operation == "read" else min(65536, limit))
        if not chunk:
            break
        out.write(chunk)
        limit -= len(chunk)
out.close()
"#;
    const PERL: &str = r#"use strict;
use warnings;
use Fcntl qw(O_RDONLY O_NOFOLLOW O_NONBLOCK O_DIRECTORY :mode);
my ($root, $path, $operation, $limit) = @ARGV;
my $listing = $operation eq 'list';
alarm 3 unless $operation eq 'read';
my @parts = length($path) ? split(m{/}, $path, -1) : ();
die "invalid relative path" if (!$listing && !@parts) || grep { $_ eq '' || $_ eq '.' || $_ eq '..' } @parts;
my $leaf = $listing ? undef : pop @parts;
my $directory = O_RDONLY | O_DIRECTORY | O_NONBLOCK;
sysopen(my $base, $root, $directory) or die "open root: $!";
chdir($base) or die "enter root: $!";
for my $part (@parts) {
    sysopen(my $dir, $part, $directory | O_NOFOLLOW) or die "open directory: $!";
    -d $dir && chdir($dir) or die "enter directory: $!";
}
binmode STDOUT;
if ($listing) {
    opendir(my $dir, '.') or die "list directory: $!";
    while (defined(my $name = readdir($dir))) {
        next if $name eq '.' || $name eq '..';
        if (!$limit--) {
            print "!\0" or die "write: $!";
            last;
        }
        my $mode = (lstat $name)[2];
        next unless defined $mode;
        my $kind = S_ISDIR($mode) ? 'd' : S_ISREG($mode) ? 'f' : '';
        print $kind.$name."\0" or die "write: $!" if length($kind);
    }
} else {
    sysopen(my $file, $leaf, O_RDONLY | O_NOFOLLOW | O_NONBLOCK) or die "open file: $!";
    my @info = stat $file;
    die "expected a regular file" unless @info && S_ISREG($info[2]);
    print(($operation eq 'preview') ? "$info[7]\n" : ($info[2] & 0100) ? "100755\n" : "100644\n") or die "write: $!";
    while ($operation eq 'read' || $limit) {
        my $size = ($operation eq 'read' || $limit > 65536) ? 65536 : $limit;
        my $n = sysread($file, my $buf, $size);
        defined $n or die "read: $!";
        last unless $n;
        print $buf or die "write: $!";
        $limit -= $n;
    }
}
close STDOUT or die "close: $!";
"#;
    let python = quote(PYTHON);
    let perl = quote(PERL);
    let probe = quote("import os,stat,sys; sys.exit(0 if all(hasattr(os,k) for k in ('O_NOFOLLOW','O_NONBLOCK','O_DIRECTORY','fchdir','scandir')) else 1)");
    let script = format!(
        "if python3 -EsS -c {probe} >/dev/null 2>&1; then exec python3 -EsS -c {python} \"$@\"; \
        elif perl -MFcntl=O_RDONLY,O_NOFOLLOW,O_NONBLOCK,O_DIRECTORY -e 1 >/dev/null 2>&1; then exec perl -e {perl} -- \"$@\"; \
        elif python -EsS -c {probe} >/dev/null 2>&1; then exec python -EsS -c {python} \"$@\"; \
        else echo 'Contained filesystem access requires Python 3 or Perl' >&2; exit 127; fi"
    );
    format!(
        "sh -c {} sh {} {} {} {limit}",
        quote(&script),
        quote(root),
        quote(relative),
        quote(operation),
    )
}

pub fn quote(v: &str) -> String {
    format!("'{}'", v.replace('\'', "'\"'\"'"))
}
async fn install_agent(
    client: &client::Handle<ClientHandler>,
    sftp: &SftpSession,
    bin: &str,
    path: &Path,
    stop: &CancellationToken,
) -> Result<()> {
    run(
        client,
        "umask 077 && mkdir -p \"$HOME/.marisa/bin\"",
        stop,
        COMMAND_TIMEOUT,
    )
    .await?;
    let tmp = format!("{bin}.{}", db::id());
    let upload = during_setup(stop, async {
        let mut src = tokio::fs::File::open(path).await?;
        let mut dest = sftp.create(&tmp).await?;
        tokio::io::copy(&mut src, &mut dest).await?;
        dest.shutdown().await?;
        Ok::<_, anyhow::Error>(())
    })
    .await;
    let deploy = match upload {
        Ok(()) => run(
            client,
            &format!(
                "chmod 700 {} && mv -f {} {}",
                quote(&tmp),
                quote(&tmp),
                quote(bin)
            ),
            stop,
            COMMAND_TIMEOUT,
        )
        .await
        .map(|_| ()),
        // An interrupted SFTP operation can still own remote handles. End this
        // subsystem and start the next candidate on a new connection.
        Err(error) => Err(error.context(UnconfirmedChannel)),
    };
    if deploy.is_err() {
        // Queue removal behind any outstanding SFTP open/write. A stalled SFTP subsystem
        // can still be cleaned up over an independent SSH command channel.
        if !matches!(
            tokio::time::timeout(Duration::from_millis(250), sftp.remove_file(&tmp)).await,
            Ok(Ok(()))
        ) {
            let cleanup = run(
                client,
                &format!("rm -f {}", quote(&tmp)),
                &CancellationToken::new(),
                Duration::from_secs(1),
            )
            .await;
            if let Err(error) = cleanup {
                log::warn!("Could not remove temporary agent {tmp}: {error:#}");
                if error.is::<UnconfirmedChannel>() {
                    return Err(error);
                }
            }
        }
    }
    deploy
}

fn remote_agent_name(resources: &Path, os: &str, arch: &str) -> String {
    if resources.join("bundle.json").is_file()
        && resources
            .join("agents")
            .join(crate::binaries::binary_name(os, arch))
            .is_file()
    {
        if let Some(id) = resources
            .file_name()
            .and_then(|s| s.to_str())
            .filter(|s| s.len() == 64 && s.bytes().all(|b| b.is_ascii_hexdigit()))
        {
            return format!("marisa-agent-{id}");
        }
    }
    "marisa-agent".into()
}

async fn start_agent(
    client: &client::Handle<ClientHandler>,
    handler: Handler,
    stop: &CancellationToken,
    agent_name: &str,
) -> Result<(Peer, SetupChannel, serde_json::Value)> {
    let ch = open_setup_channel(client, stop, COMMAND_TIMEOUT).await?;
    if let Err(error) = during_setup(
        stop,
        ch.exec(
            true,
            format!("exec \"$HOME/.marisa/bin/{agent_name}\" --mode remote-agent"),
        ),
    )
    .await
    {
        close_command_channel(ch).await?;
        return Err(error);
    }
    let (process, stream) = SetupChannel::stream(ch);
    let (r, w) = io::split(stream);
    let peer = Peer::spawn(r, w, handler);
    let check = during_setup(stop, async {
        let v = tokio::time::timeout(
            Duration::from_secs(20),
            peer.request("runtime.ping", serde_json::json!({})),
        )
        .await
        .context("runtime.ping timed out")??;
        ensure!(
            v["mode"] == "remote-agent" && v["version"].is_string(),
            "invalid remote runtime.ping"
        );
        ensure!(
            v["agentTools"] == true
                && v["teamMail"] == true
                && v["turnIds"] == true
                && v["approvalRecheck"] == true
                && v["networkSettings"] == true
                && v["marisaDocs"] == true
                && v["memoryPlugin"] == true
                && v["sideChatTools"] == true
                && v["sideChatHistory"] == true
                && v["historyChunks"] == true,
            "remote agent lacks required tool, approval, network settings, memoryPlugin or historyChunks support"
        );
        Ok::<_, anyhow::Error>(v)
    })
    .await;
    match check {
        Ok(ping) => Ok((peer, process, ping)),
        Err(error) => {
            peer.close();
            let _ =
                tokio::time::timeout(CHANNEL_CLOSE_TIMEOUT, process.writer.signal(Sig::TERM)).await;
            process.close().await?;
            Err(error)
        }
    }
}

async fn run(
    client: &client::Handle<ClientHandler>,
    cmd: &str,
    stop: &CancellationToken,
    timeout: Duration,
) -> Result<String> {
    let deadline = tokio::time::Instant::now() + timeout;
    let mut ch = open_setup_channel(client, stop, timeout).await?;
    let execute = async {
        ch.exec(true, cmd).await?;
        let mut out = vec![];
        let mut status = None;
        while let Some(msg) = ch.wait().await {
            match msg {
                ChannelMsg::Data { data } => {
                    ensure!(out.len() + data.len() < 65536, "unexpected command output");
                    out.extend_from_slice(&data);
                }
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                ChannelMsg::Close => return Ok((status, out)),
                _ => {}
            }
        }
        bail!("SSH command stream ended before CHANNEL_CLOSE")
    };
    let result = during_setup(stop, async {
        tokio::time::timeout_at(deadline, execute)
            .await
            .context("SSH command timed out")?
    })
    .await;
    let (status, out) = match result {
        Ok(done) => done,
        Err(error) => {
            close_command_channel(ch).await?;
            return Err(error);
        }
    };
    ensure!(status == Some(0), "remote setup command failed");
    Ok(String::from_utf8(out)?.trim().into())
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

    #[test]
    fn remote_runtime_names_are_scoped_to_packaged_versions() -> anyhow::Result<()> {
        let root = tempfile::tempdir()?;
        let id = "a".repeat(64);
        let dir = root.path().join(&id);
        std::fs::create_dir_all(dir.join("agents"))?;
        std::fs::write(dir.join("bundle.json"), "{}")?;
        let name = crate::binaries::binary_name("linux", "x64");
        std::fs::write(dir.join("agents").join(name), "runtime")?;
        assert_eq!(
            remote_agent_name(&dir, "linux", "x64"),
            format!("marisa-agent-{id}")
        );
        assert_eq!(remote_agent_name(&dir, "linux", "arm64"), "marisa-agent");
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn contained_context_previews_and_lists_regular_workspace_entries() -> Result<()> {
        use std::{fs, os::unix::fs::symlink, process::Command};
        let fixture = tempfile::tempdir()?;
        let root = fixture.path().join("project");
        let outside = fixture.path().join("outside");
        fs::create_dir_all(root.join("sub"))?;
        fs::create_dir(&outside)?;
        fs::write(root.join("sub/line\nbreak"), "abcdef")?;
        fs::write(outside.join("private"), "private fixture")?;
        symlink(&outside, root.join("linked-dir"))?;
        symlink(outside.join("private"), root.join("linked-file"))?;
        let root = root.to_str().unwrap();
        let run = |relative, operation, limit| -> Result<std::process::Output> {
            let command = contained_context_command(root, relative, operation, limit)?;
            Ok(Command::new("sh").arg("-c").arg(command).output()?)
        };
        let listing = run(".", "list", 10)?;
        assert!(
            listing.status.success(),
            "{}",
            String::from_utf8_lossy(&listing.stderr)
        );
        let listing = ContainedDirectory::parse(&listing.stdout, false);
        assert_eq!(listing.entries, [("sub".to_owned(), true)]);
        assert!(!listing.truncated);
        let bounded = run("sub", "list", 0)?;
        assert!(bounded.status.success());
        assert!(ContainedDirectory::parse(&bounded.stdout, false).truncated);
        let listing = run("sub", "list", 1)?;
        assert!(listing.status.success());
        assert_eq!(
            ContainedDirectory::parse(&listing.stdout, false).entries,
            [("line\nbreak".to_owned(), false)]
        );
        let preview = run("sub/line\nbreak", "preview", 3)?;
        assert!(preview.status.success());
        assert_eq!(preview.stdout, b"6\nabc");
        for (relative, operation) in [
            ("linked-dir", "list"),
            ("linked-dir/private", "preview"),
            ("linked-file", "preview"),
        ] {
            let escaped = run(relative, operation, 20)?;
            assert!(!escaped.status.success());
            assert!(escaped.stdout.is_empty());
        }
        Ok(())
    }

    #[test]
    fn directory_completion_resolves_home_prefix_and_trailing_slash() {
        for (home, input, dir, prefix, normalized) in [
            ("/home/u", "", "/home/u", "", "/home/u"),
            ("/home/u", " \t\n", "/home/u", "", "/home/u"),
            ("/home/u", "~", "/home/u", "", "/home/u"),
            ("/home/u", "~/", "/home/u", "", "/home/u/"),
            ("/home/u", "~/foo", "/home/u", "foo", "/home/u/foo"),
            ("/home/u", "~//foo//", "/home/u/foo", "", "/home/u/foo/"),
            (
                "/home/u",
                "foo bar",
                "/home/u",
                "foo bar",
                "/home/u/foo bar",
            ),
            ("/home/u", "foo ", "/home/u", "foo ", "/home/u/foo "),
            ("/home/u", "~other", "/home/u", "~other", "/home/u/~other"),
            (
                "/home/u",
                "foo//bar",
                "/home/u/foo",
                "bar",
                "/home/u/foo/bar",
            ),
            ("/home/u", "../foo", "/home/u/..", "foo", "/home/u/../foo"),
            ("/home/u", "//a///b//", "/a/b", "", "/a/b/"),
            ("/home/u", "/foo", "/", "foo", "/foo"),
            ("/home/u", "///", "/", "", "/"),
            ("/", "~/foo", "/", "foo", "/foo"),
            ("/", "~/", "/", "", "/"),
        ] {
            let path = completion_path(home, input);
            assert_eq!(path.search_dir, dir, "{input:?}");
            assert_eq!(path.prefix, prefix, "{input:?}");
            assert_eq!(path.normalized_input, normalized, "{input:?}");
        }
    }

    #[test]
    fn directory_completion_filters_and_sorts_candidates() {
        use FileType::{Dir, File, Symlink};
        let items = [
            ("Apps", Dir),
            (".", Dir),
            ("..", Dir),
            ("", Dir),
            (".apps", Dir),
            ("app", Symlink),
            ("ap/file", Dir),
            ("apple\0", Dir),
            ("apples", File),
            ("apricot", Dir),
            ("APP", Dir),
            ("bin", Dir),
        ];
        let entries = |input| {
            matching_directories(
                &completion_path("/home/u", input),
                items.into_iter().map(|(name, kind)| (name.into(), kind)),
            )
        };
        let matches = entries("/ap");
        assert_eq!(
            matches
                .iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["app", "apricot", "APP", "Apps"]
        );
        assert!(matches[0].is_symlink);
        assert_eq!(matches[0].path, "/app");
        let root = entries("/");
        assert_eq!(
            root.iter()
                .map(|entry| entry.name.as_str())
                .collect::<Vec<_>>(),
            ["APP", "app", "Apps", "apricot", "bin"]
        );
        let hidden = entries("~/.");
        assert_eq!(hidden.len(), 1);
        assert_eq!(hidden[0].path, "/home/u/.apps");
    }

    #[tokio::test]
    async fn directory_completion_limits_symlink_checks_and_counts_only_directories() -> Result<()>
    {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let checks = AtomicUsize::new(0);
        let candidates = (0..=MAX_SYMLINK_CHECKS)
            .map(|i| SshDirectoryCandidate {
                name: format!("link{i}"),
                path: format!("/link{i}"),
                is_symlink: true,
            })
            .collect();
        let (entries, truncated) = resolve_directories(candidates, 50, |_| {
            checks.fetch_add(1, Ordering::Relaxed);
            std::future::ready(Ok(false))
        })
        .await?;
        assert!(entries.is_empty() && truncated);
        assert_eq!(checks.load(Ordering::Relaxed), MAX_SYMLINK_CHECKS);
        let candidates = matching_directories(
            &completion_path("/home/u", "/"),
            [
                ("a-broken".into(), FileType::Symlink),
                ("b-dir".into(), FileType::Dir),
                ("c-link".into(), FileType::Symlink),
            ],
        );
        let follow = |path: String| std::future::ready(Ok(path == "/c-link"));
        let (entries, truncated) = resolve_directories(candidates.clone(), 1, follow).await?;
        assert_eq!(entries[0].name, "b-dir");
        assert!(truncated);
        let (entries, truncated) = resolve_directories(candidates, 2, follow).await?;
        assert_eq!(entries.len(), 2);
        assert!(entries[1].is_symlink && !truncated);
        Ok(())
    }

    #[test]
    fn revoked_host_key_overrides_trusted_entries() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("known_hosts");
        let key = keys::PublicKey::from_openssh(KEY)?.into();
        for pattern in ["example.com", "*.com,!elsewhere.com"] {
            std::fs::write(
                &path,
                format!("example.com {KEY} allowed\n@revoked\t{pattern}  {KEY} blocked\n"),
            )?;
            assert!(verify_known_hosts(&path, "example.com", 22, &key)
                .unwrap_err()
                .to_string()
                .contains("revoked"));
        }
        use base64::Engine;
        let salt = [4; 20];
        let hkey = ring::hmac::Key::new(ring::hmac::HMAC_SHA1_FOR_LEGACY_USE_ONLY, &salt);
        let hash = ring::hmac::sign(&hkey, b"[example.com]:2200");
        let b64 = base64::engine::general_purpose::STANDARD;
        std::fs::write(
            &path,
            format!(
                "@revoked |1|{}|{} {KEY}",
                b64.encode(salt),
                b64.encode(hash)
            ),
        )?;
        assert!(verify_known_hosts(&path, "example.com", 2200, &key)
            .unwrap_err()
            .to_string()
            .contains("revoked"));
        verify_known_hosts(&path, "example.com", 22, &key)?;
        Ok(())
    }

    #[tokio::test]
    async fn revoked_key_stops_handshake_before_authentication_or_pinning() -> Result<()> {
        use russh::{
            keys::ssh_key::private::{Ed25519Keypair, Ed25519PrivateKey},
            server,
        };
        use std::sync::atomic::{AtomicBool, Ordering};
        struct Host(Arc<AtomicBool>);
        impl server::Handler for Host {
            type Error = anyhow::Error;
            async fn auth_password(&mut self, _: &str, _: &str) -> Result<server::Auth> {
                self.0.store(true, Ordering::SeqCst);
                Ok(server::Auth::Accept)
            }
        }
        let tmp = tempfile::tempdir()?;
        let private: keys::PrivateKey =
            Ed25519Keypair::from(Ed25519PrivateKey::from_bytes(&rand::random())).into();
        let path = tmp.path().join("known_hosts");
        std::fs::write(
            &path,
            format!("@revoked fixture {}", private.public_key().to_openssh()?),
        )?;
        let cfg = server::Config {
            keys: vec![private],
            ..Default::default()
        };
        let (desktop, remote) = tokio::io::duplex(65536);
        let authenticated = Arc::new(AtomicBool::new(false));
        let host = Host(authenticated.clone());
        let server_task =
            tokio::spawn(
                async move { server::run_stream(Arc::new(cfg), remote, host).await?.await },
            );
        let pin = tmp.path().join("pin");
        let handler = ClientHandler {
            _transport_lifetime: CancellationToken::new().drop_guard(),
            host: "fixture".into(),
            port: 22,
            pin: pin.clone(),
            known_hosts: path,
            routes: Default::default(),
        };
        let attempt = async {
            let mut client = client::connect_stream(Default::default(), desktop, handler).await?;
            client.authenticate_password("fixture", "fixture").await?;
            Ok::<_, anyhow::Error>(())
        };
        let rejected = tokio::time::timeout(Duration::from_secs(3), attempt)
            .await?
            .unwrap_err();
        assert!(rejected.to_string().contains("revoked"));
        let _ = tokio::time::timeout(Duration::from_secs(3), server_task).await??;
        assert!(!authenticated.load(Ordering::SeqCst));
        assert!(!pin.exists());
        Ok(())
    }
    #[test]
    fn missing_known_hosts_allows_tofu_but_io_and_parse_errors_fail_closed() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let path = tmp.path().join("known_hosts");
        let key = keys::PublicKey::from_openssh(KEY)?.into();
        verify_known_hosts(&path, "example.com", 22, &key)?;
        assert!(verify_known_hosts(tmp.path(), "example.com", 22, &key).is_err());
        for invalid in [b"invalid host record".as_slice(), &[0xff]] {
            std::fs::write(&path, invalid)?;
            assert!(verify_known_hosts(&path, "example.com", 22, &key).is_err());
        }
        Ok(())
    }
}

#[cfg(all(test, unix))]
mod bash_script_tests {
    use super::*;

    #[test]
    fn remote_shell_expands_only_the_home_prefix_and_preserves_command_quoting() -> Result<()> {
        let home = tempfile::tempdir()?;
        let name = "a 'quoted' $HOME";
        let dir = home.path().join(name);
        std::fs::create_dir(&dir)?;
        let bin = home.path().join("bin");
        std::fs::create_dir(&bin)?;
        std::os::unix::fs::symlink("/bin/sh", bin.join("sh"))?;
        let proxy = RemoteProxyConfig {
            http_proxy_url: Some("http://proxy.test/it's-a-path".into()),
            proxy_bash_enabled: true,
            fetch_proxy_url: None,
            llm_gateway_token: Some("secret-test-value".into()),
            llm_gateway_url: None,
            available_models: None,
        };
        for path in ["/bin", bin.to_str().unwrap()] {
            for (cwd, expected) in [
                ("~".to_owned(), home.path()),
                (format!("~/{name}"), dir.as_path()),
                (dir.to_str().unwrap().into(), dir.as_path()),
            ] {
                let script = build_remote_bash_script(
                    "printf '%s|%s|%s' \"$PWD\" \"$HTTPS_PROXY\" \"it's literal\"",
                    Some(&cwd),
                    Some(&proxy),
                );
                assert!(!script.contains("secret-test-value"));
                let result = std::process::Command::new("/bin/sh")
                    .env_clear()
                    .env("HOME", home.path())
                    .env("PATH", path)
                    .args(["-c", &script])
                    .output()?;
                assert!(result.status.success(), "{:?}", result.stderr);
                assert_eq!(
                    String::from_utf8(result.stdout)?,
                    format!(
                        "{}|http://proxy.test/it's-a-path|it's literal",
                        expected.display()
                    )
                );
            }
        }
        let disabled = RemoteProxyConfig {
            proxy_bash_enabled: false,
            ..proxy
        };
        assert!(!build_remote_bash_script("pwd", None, Some(&disabled)).contains("export "));
        Ok(())
    }
}
