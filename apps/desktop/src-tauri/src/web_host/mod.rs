pub mod assets;
mod auth;
mod dispatch;
mod net;
mod server;
#[cfg(test)]
mod tests;

use crate::{
    coordinator::Core,
    models::{InstallUpdateResult, UpdateWebHostConfigInput, WebHostStatus},
    Events,
};
use anyhow::{ensure, Context, Result};
use auth::{Auth, Identity};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{collections::HashMap, net::SocketAddr, sync::Arc};
use tokio::{
    net::TcpListener,
    sync::{broadcast, Mutex as AsyncMutex, Semaphore},
    task::JoinHandle,
};
use tokio_util::{sync::CancellationToken, task::TaskTracker};

#[derive(Clone)]
pub struct BroadcastEvent {
    name: String,
    payload: Value,
}

#[derive(Clone)]
pub struct EventHub(broadcast::Sender<Arc<BroadcastEvent>>);
impl EventHub {
    pub fn new() -> Self {
        Self(broadcast::channel(2048).0)
    }
    pub fn events(&self, desktop: Events) -> Events {
        let tx = self.0.clone();
        Arc::new(move |name, payload| {
            if tx.receiver_count() > 0 {
                let _ = tx.send(Arc::new(BroadcastEvent {
                    name: name.into(),
                    payload: payload.clone(),
                }));
            }
            desktop(name, payload)
        })
    }
}

struct Client {
    identity: Identity,
    terminals: HashMap<String, bool>,
    resync_seq: u64,
}
struct Running {
    bound: SocketAddr,
    accept: Option<(CancellationToken, JoinHandle<()>)>,
    conn_stop: CancellationToken,
    connections: TaskTracker,
}
#[derive(Default)]
struct RuntimeState {
    bound: Option<SocketAddr>,
    urls: Vec<String>,
    last_error: Option<String>,
    clients: HashMap<String, Client>,
}
const LOGIN_WORKERS: usize = 4;
const LOGIN_WAITERS: usize = 16;

pub struct WebHostManager {
    core: Arc<Core>,
    hub: EventHub,
    assets: assets::Assets,
    auth: Mutex<Auth>,
    credential_key: String,
    login_admission: Arc<Semaphore>,
    login_workers: Arc<Semaphore>,
    runtime: AsyncMutex<Option<Running>>,
    state: Mutex<RuntimeState>,
}
impl WebHostManager {
    pub fn new(core: Arc<Core>, hub: EventHub, assets: assets::Assets) -> Arc<Self> {
        Self::with_credential_key(core, hub, assets, auth::VAULT_KEY.to_owned())
    }
    pub(crate) fn with_credential_key(
        core: Arc<Core>,
        hub: EventHub,
        assets: assets::Assets,
        credential_key: String,
    ) -> Arc<Self> {
        let mut auth = Auth::default();
        let mut state = RuntimeState::default();
        match core.vault.read(&credential_key) {
            Ok(hash) => auth.password = hash,
            Err(error) => state.last_error = Some(format!("{error:#}")),
        }
        Arc::new(Self {
            core,
            hub,
            assets,
            credential_key,
            auth: Mutex::new(auth),
            login_admission: Arc::new(Semaphore::new(LOGIN_WORKERS + LOGIN_WAITERS)),
            login_workers: Arc::new(Semaphore::new(LOGIN_WORKERS)),
            runtime: Default::default(),
            state: Mutex::new(state),
        })
    }
    pub fn status(&self) -> WebHostStatus {
        let settings = self.core.settings.lock();
        let has_password = self.auth.lock().password.is_some();
        let state = self.state.lock();
        WebHostStatus {
            enabled: settings.web_host_enabled,
            running: state.bound.is_some(),
            listen_addr: settings.web_host_listen_addr.clone(),
            port: settings.web_host_port,
            bound_addr: state.bound.map(|addr| addr.to_string()),
            urls: state.urls.clone(),
            has_password,
            connected_clients: state.clients.len(),
            last_error: state.last_error.clone(),
        }
    }
    fn notify(&self) {
        let _ = (self.core.events())("marisa://web-host-status", json!(self.status()));
    }
    fn launch(
        self: &Arc<Self>,
        runtime: &mut Option<Running>,
        listener: TcpListener,
    ) -> Result<()> {
        let bound = listener.local_addr()?;
        let server = runtime.get_or_insert_with(|| Running {
            bound,
            accept: None,
            conn_stop: CancellationToken::new(),
            connections: TaskTracker::new(),
        });
        debug_assert!(server.accept.is_none() && server.bound == bound);
        self.accept(server, listener);
        Ok(())
    }
    fn accept(self: &Arc<Self>, server: &mut Running, listener: TcpListener) {
        let stop = CancellationToken::new();
        let task = tokio::spawn(server::listen(
            self.clone(),
            listener,
            stop.clone(),
            server.conn_stop.clone(),
            server.connections.clone(),
        ));
        server.accept = Some((stop, task));
        let mut state = self.state.lock();
        state.bound = Some(server.bound);
        state.urls = net::build_accessible_urls(server.bound);
    }
    async fn release_listener(&self, server: &mut Running) {
        if let Some((stop, task)) = server.accept.take() {
            stop.cancel();
            let _ = task.await;
        }
        let mut state = self.state.lock();
        state.bound = None;
        state.urls.clear();
    }
    async fn stop_and_revoke(&self, runtime: &mut Option<Running>) {
        if let Some(server) = runtime {
            server.conn_stop.cancel();
        }
        self.auth.lock().revoke_all();
        if let Some(mut server) = runtime.take() {
            self.release_listener(&mut server).await;
            server.connections.close();
            server.connections.wait().await;
        }
    }
    pub async fn start_if_enabled(self: &Arc<Self>) {
        let mut runtime = self.runtime.lock().await;
        let s = self.core.settings.lock().clone();
        if !s.web_host_enabled
            || runtime.as_ref().is_some_and(|s| s.accept.is_some())
            || self.core.ensure_accepting_work().is_err()
        {
            return;
        }
        let result: Result<()> = async {
            self.auth.lock().password = self.core.vault.read(&self.credential_key)?;
            let (_, ip) = net::parse_listen_addr(&s.web_host_listen_addr)?;
            ensure!(s.web_host_port != 0, "端口必须为 1–65535");
            self.launch(
                &mut runtime,
                TcpListener::bind((ip, s.web_host_port)).await?,
            )
        }
        .await;
        match result {
            Ok(()) => self.state.lock().last_error = None,
            Err(error) => self.state.lock().last_error = Some(format!("{error:#}")),
        }
        self.notify();
    }
    pub async fn configure(
        self: &Arc<Self>,
        input: UpdateWebHostConfigInput,
    ) -> Result<WebHostStatus> {
        let mut runtime = self.runtime.lock().await;
        self.core.ensure_accepting_work()?;
        if let Err(error) = self.apply(&mut runtime, input).await {
            let mut message = format!("{error:#}");
            if let Some(server) = runtime.as_mut().filter(|s| s.accept.is_none()) {
                let addr = server.bound;
                match restore_listener(addr).await {
                    Ok(listener) => self.accept(server, listener),
                    Err(restore) => {
                        message.push_str(&format!("; could not restore {addr}: {restore}"));
                    }
                }
            }
            self.state.lock().last_error = Some(message.clone());
            self.notify();
            anyhow::bail!("{message}");
        }
        self.state.lock().last_error = None;
        self.notify();
        Ok(self.status())
    }
    async fn apply(
        self: &Arc<Self>,
        runtime: &mut Option<Running>,
        input: UpdateWebHostConfigInput,
    ) -> Result<()> {
        let (listen_addr, ip) = net::parse_listen_addr(&input.listen_addr)?;
        ensure!(input.port != 0, "端口必须为 1–65535");
        let addr = SocketAddr::new(ip, input.port);
        let old_hash = self.core.vault.read(&self.credential_key)?;
        let new_hash = match input.password.as_deref() {
            Some("") => None,
            Some(password) => {
                ensure!(
                    serde_json::to_vec(&json!({"password":password}))?.len() <= 4096,
                    "密码超过登录请求长度限制"
                );
                let password = password.to_owned();
                Some(tokio::task::spawn_blocking(move || auth::hash_password(&password)).await?)
            }
            None => old_hash.clone(),
        };
        let needs_listener = input.enabled
            && runtime
                .as_ref()
                .is_none_or(|s| s.accept.is_none() || s.bound != addr);
        let listener = if needs_listener {
            let result = TcpListener::bind(addr).await;
            let listener = match result {
                Err(ref error)
                    if error.kind() == std::io::ErrorKind::AddrInUse
                        && runtime.as_ref().is_some_and(|s| {
                            s.bound.port() == addr.port()
                                && (s.bound.ip().is_unspecified() || addr.ip().is_unspecified())
                        }) =>
                {
                    self.release_listener(runtime.as_mut().unwrap()).await;
                    TcpListener::bind(addr).await
                }
                other => other,
            }
            .with_context(|| format!("无法监听 {addr}"))?;
            Some(listener)
        } else {
            None
        };
        // Install a new credential before enabling its listener. Remove an old
        // credential only after the narrower/disabled listener is persisted.
        let changed = old_hash != new_hash;
        let installing = changed && new_hash.is_some();
        let previous_settings = self.core.settings.lock().clone();
        if installing {
            self.core
                .vault
                .set(&self.credential_key, new_hash.as_deref())?;
        }
        if let Err(error) = self
            .core
            .save_web_host_settings(input.enabled, listen_addr, input.port)
        {
            if installing {
                self.core
                    .vault
                    .set(&self.credential_key, old_hash.as_deref())?;
            }
            return Err(error);
        }
        if changed && new_hash.is_none() {
            if let Err(error) = self.core.vault.set(&self.credential_key, None) {
                self.core.save_web_host_settings(
                    previous_settings.web_host_enabled,
                    previous_settings.web_host_listen_addr,
                    previous_settings.web_host_port,
                )?;
                return Err(error);
            }
        }
        if !input.enabled || runtime.as_ref().is_some_and(|s| s.bound != addr) {
            self.stop_and_revoke(runtime).await;
        }
        {
            let mut auth = self.auth.lock();
            if input.password.is_some() || auth.password != new_hash {
                auth.revoke_all();
            }
            auth.password = new_hash;
        }
        if let Some(listener) = listener {
            self.launch(runtime, listener)?;
        }
        Ok(())
    }
    pub async fn install_update(
        self: &Arc<Self>,
        force: bool,
        tag: Option<&str>,
        sha256: Option<&str>,
    ) -> Result<InstallUpdateResult> {
        let mut stopped = false;
        let result = self
            .core
            .install_update(force, tag, sha256, async {
                stopped = self.shutdown().await;
                self.core.shutdown_services().await
            })
            .await;
        if stopped && result.is_err() {
            self.start_if_enabled().await;
        }
        result
    }

    pub async fn shutdown(&self) -> bool {
        let mut runtime = self.runtime.lock().await;
        let was_running = runtime.is_some();
        self.stop_and_revoke(&mut runtime).await;
        self.notify();
        was_running
    }
    pub(super) fn client_resync(&self, id: &str) -> (u64, Vec<String>) {
        let mut state = self.state.lock();
        let Some(client) = state.clients.get_mut(id) else {
            return (0, Vec::new());
        };
        client.resync_seq = client.resync_seq.saturating_add(1);
        client
            .terminals
            .retain(|tid, &mut committed| !committed || self.core.has_terminal(tid));
        (
            client.resync_seq,
            client.terminals.keys().cloned().collect(),
        )
    }
    fn authorized_client(&self, id: &str, identity: &Identity, terminal: Option<&str>) -> bool {
        self.state.lock().clients.get(id).is_some_and(|c| {
            Arc::ptr_eq(&c.identity, identity)
                && !identity.revoked.is_cancelled()
                && terminal.is_none_or(|tid| c.terminals.contains_key(tid))
        })
    }
    fn reserve_terminal<'a>(
        &'a self,
        client: &'a str,
        identity: &Identity,
    ) -> Result<TerminalReservation<'a>> {
        let mut state = self.state.lock();
        let owner = state
            .clients
            .get_mut(client)
            .filter(|c| Arc::ptr_eq(&c.identity, identity) && !identity.revoked.is_cancelled())
            .context("终端需要有效的网页连接")?;
        let terminal = crate::db::id();
        let resync_seq = owner.resync_seq;
        owner.terminals.insert(terminal.clone(), false);
        Ok(TerminalReservation {
            host: self,
            client,
            terminal,
            resync_seq,
            committed: false,
        })
    }

    fn forward_terminal_event(&self, client: &str, event: &BroadcastEvent) -> bool {
        let Some(terminal) = event.payload["terminalId"].as_str() else {
            return false;
        };
        let mut state = self.state.lock();
        let Some(owner) = state.clients.get_mut(client) else {
            return false;
        };
        if event.name == "marisa://terminal-closed" {
            owner.terminals.remove(terminal).is_some()
        } else {
            owner.terminals.contains_key(terminal)
        }
    }
    async fn disconnect(&self, id: &str) {
        let client = self.state.lock().clients.remove(id);
        self.notify();
        if let Some(client) = client {
            // close_terminal removes each handle before awaiting a remote SSH acknowledgement.
            futures_util::future::join_all(client.terminals.keys().map(|terminal| {
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    self.core.close_terminal(terminal),
                )
            }))
            .await;
        }
    }
}

// A parallel fork can retain the old listening fd until the child calls exec.
async fn restore_listener(addr: SocketAddr) -> std::io::Result<TcpListener> {
    use tokio::time::{sleep, Duration, Instant};
    let deadline = Instant::now() + Duration::from_secs(1);
    loop {
        match TcpListener::bind(addr).await {
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && Instant::now() < deadline => {
                sleep(Duration::from_millis(20)).await;
            }
            result => return result,
        }
    }
}

// Roll back ownership if opening fails or its HTTP future is cancelled.
struct TerminalReservation<'a> {
    host: &'a WebHostManager,
    client: &'a str,
    terminal: String,
    resync_seq: u64,
    committed: bool,
}
impl TerminalReservation<'_> {
    fn commit(mut self) {
        self.committed = true;
        if let Some(c) = self.host.state.lock().clients.get_mut(self.client) {
            if let Some(live) = c.terminals.get_mut(&self.terminal) {
                *live = true;
            }
        }
    }
}
impl Drop for TerminalReservation<'_> {
    fn drop(&mut self) {
        if !self.committed {
            if let Some(c) = self.host.state.lock().clients.get_mut(self.client) {
                c.terminals.remove(&self.terminal);
            }
        }
    }
}
