use crate::{
    credentials, db,
    models::*,
    proxy::Proxy,
    rpc_peer::{Handler, Peer},
    ssh_config::expand_home,
};
use anyhow::{anyhow, bail, ensure, Context, Result};
use parking_lot::RwLock;
use russh::{
    client,
    keys::{self, PrivateKeyWithHashAlg},
    Channel, ChannelMsg, Disconnect, Sig,
};
use russh_sftp::client::SftpSession;
use std::{
    collections::HashMap,
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};
use tokio::io::AsyncWriteExt;
use tokio_util::{sync::CancellationToken, task::TaskTracker};
type Routes = Arc<RwLock<HashMap<u32, (Arc<Proxy>, bool)>>>;
pub struct ClientHandler {
    host: String,
    port: u16,
    pin: PathBuf,
    known_hosts: PathBuf,
    routes: Routes,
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
pub struct Remote {
    client: client::Handle<ClientHandler>,
    pub sftp: SftpSession,
    pub peer: Peer,
    process: russh::ChannelWriteHalf<client::Msg>,
    agent_exited: CancellationToken,
    pub closing: CancellationToken,
    pub pty_tasks: TaskTracker,
    pub proxy: Option<RemoteProxyConfig>,
    pub custom_models: bool,
    pub version: String,
    pub os: String,
    pub arch: String,
}
impl Remote {
    pub async fn connect(
        server: &SshServer,
        secret: Option<String>,
        root: &Path,
        resources: &Path,
        handler: Handler,
        force: bool,
        on_deploy: impl FnOnce(),
    ) -> Result<Self> {
        let port = u16::try_from(server.port)?;
        let pins = root.join("host-keys");
        credentials::private_dir(&pins)?;
        let routes = Routes::default();
        let handler_ssh = ClientHandler {
            host: server.host.clone(),
            port,
            pin: pins.join(format!("{}-{port}", hex::encode(server.host.as_bytes()))),
            routes: routes.clone(),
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
                    .authenticate_password(
                        &server.username,
                        secret.context("missing SSH password")?,
                    )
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
        on_deploy();
        let os = run(&client, "uname -s").await?.to_ascii_lowercase();
        let raw = run(&client, "uname -m").await?;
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
        let ch = client.channel_open_session().await?;
        ch.request_subsystem(true, "sftp").await?;
        let sftp = SftpSession::new(ch.into_stream()).await?;
        sftp.set_timeout(30);
        let home = sftp.canonicalize(".").await?;
        let bin = format!("{home}/.marisa/bin/marisa-agent");
        let mut candidates = Vec::new();
        for arch_name in [&arch, &raw] {
            let name = format!("marisa-agent-{os}-{arch_name}");
            for dir in [
                root.join("cache/agents"),
                resources.join("agents"),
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
        let exists = sftp.try_exists(&bin).await?;
        if force || !exists {
            let path = candidates.iter().find(|p| p.is_file()).ok_or_else(|| {
                anyhow!(
                    "no offline agent binary for {os}-{arch} in {}",
                    root.join("cache/agents").display()
                )
            })?;
            run(&client, "umask 077 && mkdir -p \"$HOME/.marisa/bin\"").await?;
            let tmp = format!("{bin}.{}", db::id());
            let deploy = async {
                let mut src = tokio::fs::File::open(path).await?;
                let mut dest = sftp.create(&tmp).await?;
                tokio::io::copy(&mut src, &mut dest).await?;
                dest.shutdown().await?;
                run(
                    &client,
                    &format!(
                        "chmod 700 {} && mv -f {} {}",
                        quote(&tmp),
                        quote(&tmp),
                        quote(&bin)
                    ),
                )
                .await?;
                Ok::<_, anyhow::Error>(())
            }
            .await;
            if deploy.is_err() {
                let _ = sftp.remove_file(&tmp).await;
            }
            deploy?;
        }
        let closing = CancellationToken::new();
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
                )?,
            );
            let http_proxy_url = if server.proxy_bash_enabled {
                let port = client.tcpip_forward("127.0.0.1", 0).await?;
                routes.write().insert(port, (proxy.clone(), false));
                Some(proxy.forward_url(port))
            } else {
                None
            };
            let b = client.tcpip_forward("127.0.0.1", 0).await?;
            routes.write().insert(b, (proxy.clone(), true));
            Some(RemoteProxyConfig {
                http_proxy_url,
                proxy_bash_enabled: server.proxy_bash_enabled,
                llm_gateway_url: Some(format!("http://127.0.0.1:{b}")),
                llm_gateway_token: Some(proxy.token().into()),
                available_models: None,
            })
        } else {
            None
        };
        let ch = client.channel_open_session().await?;
        ch.exec(
            true,
            "exec \"$HOME/.marisa/bin/marisa-agent\" --mode remote-agent",
        )
        .await?;
        let (mut rx, process) = ch.split();
        let (reader, mut bridge) = tokio::io::duplex(65536);
        let agent_exited = CancellationToken::new();
        let exited = agent_exited.clone();
        tokio::spawn(async move {
            while let Some(msg) = rx.wait().await {
                match msg {
                    ChannelMsg::Data { data } => {
                        let _ = bridge.write_all(&data).await;
                    }
                    ChannelMsg::Eof
                    | ChannelMsg::Close
                    | ChannelMsg::ExitStatus { .. }
                    | ChannelMsg::ExitSignal { .. } => break,
                    _ => {}
                }
            }
            exited.cancel();
        });
        let peer = Peer::spawn(reader, process.make_writer(), handler);
        let check = tokio::time::timeout(
            Duration::from_secs(20),
            peer.request("runtime.ping", serde_json::json!({})),
        )
        .await;
        let (version, custom_models) = match check {
            Ok(Ok(v)) if v["mode"] == "remote-agent" && v["version"].is_string() => (
                v["version"].as_str().unwrap().to_owned(),
                v["customModels"] == true,
            ),
            _ => {
                peer.close();
                let _ = process.signal(Sig::TERM).await;
                let _ = process.close().await;
                let _ = client
                    .disconnect(Disconnect::ByApplication, "startup failed", "en")
                    .await;
                bail!("remote agent did not answer runtime.ping")
            }
        };
        Ok(Self {
            client,
            sftp,
            peer,
            process,
            agent_exited,
            closing,
            pty_tasks: Default::default(),
            proxy,
            custom_models,
            version,
            os,
            arch,
        })
    }
    pub async fn channel(&self) -> Result<Channel<client::Msg>> {
        Ok(self.client.channel_open_session().await?)
    }
    pub async fn close(&self) {
        self.closing.cancel();
        self.pty_tasks.close();
        self.peer.close();
        let grace = Duration::from_millis(1500);
        if tokio::time::timeout(grace, async {
            let _ = self.process.eof().await;
            let _ = self.process.signal(Sig::TERM).await;
            tokio::join!(self.agent_exited.cancelled(), self.pty_tasks.wait());
        })
        .await
        .is_err()
        {
            log::warn!("SSH agent or PTY did not finish within the shutdown grace period");
        }
        let _ = tokio::time::timeout(grace, async {
            let _ = self.process.close().await;
            let _ = self.sftp.close().await;
        })
        .await;
        let _ = tokio::time::timeout(
            grace,
            self.client
                .disconnect(Disconnect::ByApplication, "Marisa disconnected", "en"),
        )
        .await;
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
pub fn quote(v: &str) -> String {
    format!("'{}'", v.replace('\'', "'\"'\"'"))
}
async fn run(c: &client::Handle<ClientHandler>, cmd: &str) -> Result<String> {
    tokio::time::timeout(Duration::from_secs(30), async {
        let mut ch = c.channel_open_session().await?;
        ch.exec(true, cmd).await?;
        let mut out = vec![];
        let mut status = None;
        while let Some(m) = ch.wait().await {
            match m {
                ChannelMsg::Data { data } => {
                    ensure!(out.len() + data.len() < 65536, "unexpected command output");
                    out.extend_from_slice(&data)
                }
                ChannelMsg::ExitStatus { exit_status } => status = Some(exit_status),
                _ => {}
            }
        }
        ensure!(status == Some(0), "remote setup command failed");
        Ok(String::from_utf8(out)?.trim().into())
    })
    .await?
}

#[cfg(test)]
mod tests {
    use super::*;
    const KEY: &str =
        "ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAILIG2T/B0l0gaqj3puu510tu9N1OkQ4znY3LYuEm5zCF";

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
