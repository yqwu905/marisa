//! Loopback SSH server. It implements the setup commands and a tiny SFTP filesystem,
//! without running shell commands or accessing the user's SSH account.
use super::*;
use anyhow::{ensure, Result};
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
use std::{collections::HashMap, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::TcpListener,
};

#[derive(Default)]
struct Observed {
    upload: Vec<u8>,
    installed: bool,
    ports: Vec<u32>,
    agent: Option<ChannelId>,
    terminated: bool,
    handle: Option<server::Handle>,
}
type Shared = Arc<Mutex<Observed>>;
struct Sftp(Shared);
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
    async fn stat(&mut self, id: u32, _: String) -> Result<sftp::Attrs, StatusCode> {
        if self.0.lock().installed {
            Ok(sftp::Attrs {
                id,
                attrs: Default::default(),
            })
        } else {
            Err(StatusCode::NoSuchFile)
        }
    }
    async fn open(
        &mut self,
        id: u32,
        path: String,
        _: sftp::OpenFlags,
        _: sftp::FileAttributes,
    ) -> Result<sftp::Handle, StatusCode> {
        if !path.starts_with("/home/test/.marisa/bin/marisa-agent.") {
            return Err(StatusCode::PermissionDenied);
        }
        Ok(sftp::Handle { id, handle: path })
    }
    async fn write(
        &mut self,
        id: u32,
        _: String,
        offset: u64,
        data: Vec<u8>,
    ) -> Result<sftp::Status, StatusCode> {
        let mut s = self.0.lock();
        if offset != s.upload.len() as u64 {
            return Err(StatusCode::Failure);
        }
        s.upload.extend(data);
        Ok(ok(id))
    }
    async fn close(&mut self, id: u32, _: String) -> Result<sftp::Status, StatusCode> {
        Ok(ok(id))
    }
}
struct Host {
    identity: russh::keys::PublicKey,
    observed: Shared,
    channels: HashMap<ChannelId, Channel<Msg>>,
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
        let fs = Sftp(self.observed.clone());
        tokio::spawn(async move {
            russh_sftp::server::run(stream, fs).await;
        });
        Ok(())
    }
    async fn exec_request(&mut self, id: ChannelId, cmd: &[u8], s: &mut Session) -> Result<()> {
        s.channel_success(id)?;
        let raw = std::str::from_utf8(cmd)?;
        let output = match raw {
            "uname -s" => Some("Linux\n"),
            "uname -m" => Some("aarch64\n"),
            c if c.starts_with("umask 077 && mkdir") => None,
            c if c.starts_with("chmod 700 ") && c.contains("mv -f") => {
                self.observed.lock().installed = true;
                None
            }
            "exec \"$HOME/.marisa/bin/marisa-agent\" --mode remote-agent" => {
                self.observed.lock().agent = Some(id);
                let stream = self.channels.remove(&id).unwrap().into_stream();
                let (r, w) = tokio::io::split(stream);
                let p = rpc_peer::Peer::spawn(
                    r,
                    w,
                    Arc::new(|m, _| {
                        async move{ensure!(m=="runtime.ping","unknown mock method");Ok(json!({"mode":"remote-agent","version":"fixture","activeSessions":0}))}.boxed()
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
    async fn channel_eof(&mut self, id: ChannelId, s: &mut Session) -> Result<()> {
        if self.observed.lock().agent == Some(id) {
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
async fn run(method: &str) -> Result<()> {
    let root = tempfile::tempdir()?;
    let cache = root.path().join("cache/agents");
    std::fs::create_dir_all(&cache)?;
    std::fs::write(cache.join("marisa-agent-linux-arm64"), b"offline fixture")?;
    let listener = TcpListener::bind("127.0.0.1:0").await?;
    let port = listener.local_addr()?.port();
    let state = Shared::default();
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
    let host = Host {
        identity: identity.public_key().clone(),
        observed: state.clone(),
        channels: HashMap::new(),
        pty: None,
    };
    let server = tokio::spawn(async move {
        let (s, _) = listener.accept().await?;
        server::run_stream(Arc::new(cfg), s, host).await?.await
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
        "proxyBashEnabled":bash,"secret":bash.then_some("test-only")}),
        )
        .await?;
    let id = saved["id"].as_str().unwrap();
    let node = core.node(id, false).await?;
    let remote = node.remote.as_deref().unwrap();
    assert_eq!(remote.version, "fixture");
    assert_eq!(state.lock().upload, b"offline fixture");
    assert!(remote.contained("/work", "link").await.is_err());
    let config = remote.proxy.as_ref().unwrap();
    let gateway_port = if bash {
        let url = reqwest::Url::parse(config.http_proxy_url.as_deref().unwrap())?;
        assert_eq!(url.username(), "marisa");
        let password = url.password().unwrap();
        assert_eq!(hex::decode(password)?.len(), 32);
        assert_ne!(Some(password), config.llm_gateway_token.as_deref());
        assert_eq!(url.port(), Some(45001));
        assert_eq!(state.lock().ports, vec![45001, 45002]);
        45002
    } else {
        assert!(config.http_proxy_url.is_none());
        assert_eq!(state.lock().ports, vec![45001]);
        45001
    };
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
    let folder = serde_json::from_value(
        json!({"id":"f","projectId":"p","alias":"F","locationType":"ssh","sshServerId":"fixture","path":"/work","description":"","createdAt":"","updatedAt":""}),
    )?;
    let terms = terminal::Terminals::default();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let events: Events = Arc::new(move |name, v| {
        tx.send((name.to_string(), v))?;
        Ok(())
    });
    let terminal = terms.open(folder, Some(remote), 80, 25, events).await?;
    terms.resize(&terminal.id, 90, 35).await?;
    terms.write(&terminal.id, "test-marker".into()).await?;
    let mut output = String::new();
    while !output.contains("test-marker") {
        let (_, v) = rx.recv().await.unwrap();
        output.push_str(v["data"].as_str().unwrap())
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
    Ok(())
}
#[tokio::test]
async fn authenticated_ssh_upload_reverse_gateway_pty_and_disconnect() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("password")).await?
}

#[tokio::test]
async fn ssh_key_authentication_and_offline_install() -> Result<()> {
    tokio::time::timeout(Duration::from_secs(12), run("key")).await?
}
