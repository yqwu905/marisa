pub mod assets;
mod auth;
mod dispatch;
mod net;
mod server;
#[cfg(test)]
mod tests;

use crate::{
    coordinator::Core,
    models::{UpdateWebHostConfigInput, WebHostStatus},
    Events,
};
use anyhow::{ensure, Context, Result};
use auth::{Auth, Identity};
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    net::SocketAddr,
    sync::Arc,
};
use tokio::{
    net::TcpListener,
    sync::{broadcast, Mutex as AsyncMutex},
    task::JoinHandle,
};
use tokio_util::sync::CancellationToken;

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
    terminals: HashSet<String>,
}
struct Running {
    bound: SocketAddr,
    stop: CancellationToken,
    task: JoinHandle<()>,
}
#[derive(Default)]
struct RuntimeState {
    bound: Option<SocketAddr>,
    urls: Vec<String>,
    last_error: Option<String>,
    clients: HashMap<String, Client>,
}
pub struct WebHostManager {
    core: Arc<Core>,
    hub: EventHub,
    assets: assets::Assets,
    auth: Mutex<Auth>,
    credential_key: String,
    login_gate: AsyncMutex<()>,
    runtime: AsyncMutex<Option<Running>>,
    state: Mutex<RuntimeState>,
}
impl WebHostManager {
    pub fn new(core: Arc<Core>, hub: EventHub, assets: assets::Assets) -> Arc<Self> {
        Self::with_credential_key(core, hub, assets, auth::VAULT_KEY.to_owned())
    }
    fn with_credential_key(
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
            login_gate: Default::default(),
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
    fn launch(self: &Arc<Self>, listener: TcpListener) -> Result<Running> {
        let bound = listener.local_addr()?;
        let stop = CancellationToken::new();
        let mut state = self.state.lock();
        state.bound = Some(bound);
        state.urls = net::build_accessible_urls(bound);
        let task = tokio::spawn(server::listen(self.clone(), listener, stop.clone()));
        Ok(Running { bound, stop, task })
    }
    async fn stop(&self, runtime: &mut Option<Running>) {
        self.auth.lock().revoke_all();
        if let Some(server) = runtime.take() {
            server.stop.cancel();
            let _ = server.task.await;
        }
        let mut state = self.state.lock();
        state.bound = None;
        state.urls.clear();
    }
    pub async fn start_if_enabled(self: &Arc<Self>) {
        let mut runtime = self.runtime.lock().await;
        let s = self.core.settings.lock().clone();
        if !s.web_host_enabled || runtime.is_some() {
            return;
        }
        let result: Result<Running> = async {
            self.auth.lock().password = self.core.vault.read(&self.credential_key)?;
            let (_, ip) = net::parse_listen_addr(&s.web_host_listen_addr)?;
            ensure!(s.web_host_port != 0, "端口必须为 1–65535");
            self.launch(TcpListener::bind((ip, s.web_host_port)).await?)
        }
        .await;
        match result {
            Ok(server) => {
                *runtime = Some(server);
                self.state.lock().last_error = None;
            }
            Err(error) => self.state.lock().last_error = Some(format!("{error:#}")),
        }
        self.notify();
    }
    pub async fn configure(
        self: &Arc<Self>,
        input: UpdateWebHostConfigInput,
    ) -> Result<WebHostStatus> {
        let mut runtime = self.runtime.lock().await;
        let previous = runtime.as_ref().map(|s| s.bound);
        if let Err(error) = self.apply(&mut runtime, input).await {
            let mut message = format!("{error:#}");
            if let Some(addr) = previous.filter(|_| runtime.is_none()) {
                // Switching from a specific IP to a wildcard on the same port requires releasing it first.
                match TcpListener::bind(addr).await {
                    Ok(listener) => *runtime = Some(self.launch(listener)?),
                    Err(restore) => {
                        message.push_str(&format!("; could not restore {addr}: {restore}"))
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
        let needs_listener = input.enabled && runtime.as_ref().is_none_or(|s| s.bound != addr);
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
                    self.stop(runtime).await;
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
        if !input.enabled || (listener.is_some() && runtime.is_some()) {
            self.stop(runtime).await;
        }
        {
            let mut auth = self.auth.lock();
            if input.password.is_some() || auth.password != new_hash {
                auth.revoke_all();
            }
            auth.password = new_hash;
        }
        if let Some(listener) = listener {
            *runtime = Some(self.launch(listener)?);
        }
        Ok(())
    }
    pub async fn shutdown(&self) {
        let mut runtime = self.runtime.lock().await;
        self.stop(&mut runtime).await;
        self.notify();
    }
    fn authorized_client(&self, id: &str, identity: &Identity, terminal: Option<&str>) -> bool {
        self.state.lock().clients.get(id).is_some_and(|c| {
            Arc::ptr_eq(&c.identity, identity)
                && !identity.revoked.is_cancelled()
                && terminal.is_none_or(|tid| c.terminals.contains(tid))
        })
    }
    async fn register_terminal(&self, id: &str, identity: &Identity, terminal: &str) -> Result<()> {
        if let Some(c) = self
            .state
            .lock()
            .clients
            .get_mut(id)
            .filter(|c| Arc::ptr_eq(&c.identity, identity) && !identity.revoked.is_cancelled())
        {
            c.terminals.insert(terminal.to_owned());
            return Ok(());
        }
        self.core.close_terminal(terminal).await?;
        anyhow::bail!("终端连接已断开")
    }
    async fn disconnect(&self, id: &str) {
        let client = self.state.lock().clients.remove(id);
        self.notify();
        if let Some(client) = client {
            // close_terminal removes each handle before awaiting a remote SSH acknowledgement.
            futures_util::future::join_all(client.terminals.iter().map(|terminal| {
                tokio::time::timeout(
                    std::time::Duration::from_secs(5),
                    self.core.close_terminal(terminal),
                )
            }))
            .await;
        }
    }
}
