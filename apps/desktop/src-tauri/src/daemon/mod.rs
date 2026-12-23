//! Marisa's user-scoped service. The desktop owns no agent or SSH handles.
mod bundle;
mod client;
mod feed;
#[cfg(test)]
mod tests;
mod wire;

use crate::{
    coordinator::Core,
    credentials,
    web_host::{self, assets::Assets, EventHub, WebHostManager},
};
use anyhow::{ensure, Context, Result};
use bundle::Bundle;
pub use client::Client;
use feed::Feed;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{net::Ipv4Addr, path::PathBuf, sync::Arc, time::Duration};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream},
    sync::{Mutex, Semaphore},
    time::timeout,
};
use wire::{Endpoint, HANDSHAKE, REQUEST_LIMIT, RESPONSE_LIMIT};

#[derive(Serialize, Deserialize)]
enum Request {
    Subscribe,
    Attach(Bundle),
    Invoke { command: String, args: Value },
    ValidTarget(crate::notifications::NotificationTarget),
}

type Reply = std::result::Result<Value, String>;

struct Service {
    core: Arc<Core>,
    host: Arc<WebHostManager>,
    feed: Arc<Feed>,
    bundle: Bundle,
    pending: Mutex<Option<Bundle>>,
}

impl Service {
    fn new(root: PathBuf, bundle: Bundle, assets: Assets) -> Result<Arc<Self>> {
        let hub = EventHub::new();
        let feed = Feed::new();
        let events = feed.clone();
        let notifications = feed.clone();
        let core = Core::new_with_version(
            root.clone(),
            bundle.path(&root),
            bundle.version.clone(),
            hub.events(Arc::new(move |name, payload| {
                events.publish(name, payload);
                Ok(())
            })),
            Some(Arc::new(move |notification| {
                notifications.publish(feed::NOTIFY, json!(notification))
            })),
        )?;
        let host = WebHostManager::new(core.clone(), hub, assets);
        Ok(Arc::new(Self {
            core,
            host,
            feed,
            bundle,
            pending: Mutex::new(None),
        }))
    }

    async fn attach(&self, bundle: Bundle) -> Result<Value> {
        let mut pending = self.pending.lock().await;
        let current = pending.as_ref().unwrap_or(&self.bundle);
        if bundle != *current {
            let root = &self.core.root;
            bundle.validate(root)?;
            let version = semver::Version::parse(&bundle.version)?;
            let active = semver::Version::parse(&current.version)?;
            // Two builds with the same version can coexist during development.
            // Reconnection from the older window must not reverse a handoff.
            let staged = |b: &Bundle| b.path(root).join("bundle.json").metadata()?.modified();
            if version < active || (version == active && staged(&bundle)? <= staged(current)?) {
                return Ok(json!({"version":self.bundle.version,"pid":std::process::id()}));
            }
            self.core
                .switch_runtime(bundle.path(&self.core.root))
                .await?;
            *pending = Some(bundle);
        }
        Ok(json!({"version":self.bundle.version,"pid":std::process::id()}))
    }

    async fn dispatch(&self, request: Request) -> Result<Value> {
        match request {
            Request::Attach(bundle) => self.attach(bundle).await,
            Request::ValidTarget(target) => Ok(json!(target.is_current(&self.core.db))),
            Request::Subscribe => unreachable!(),
            Request::Invoke { command, args } => match command.as_str() {
                "list_desktop_terminals" => {
                    let mut sessions = Vec::new();
                    for info in self.feed.terminals() {
                        if let Ok(folder) = self.core.folder(&info.folder_id) {
                            sessions.push(json!({"info":info,"folder":folder}));
                        }
                    }
                    Ok(json!(sessions))
                }
                "attach_desktop_terminal" => self
                    .feed
                    .attach(args["terminalId"].as_str().context("terminalId")?)
                    .context("终端已退出"),
                "open_terminal" | "open_subscription_terminal" => {
                    let id = crate::db::id();
                    let cols = serde_json::from_value(args["cols"].clone())?;
                    let rows = serde_json::from_value(args["rows"].clone())?;
                    let info = if command == "open_terminal" {
                        let folder = args["folderId"].as_str().context("folderId")?;
                        self.feed.reserve(&id, None);
                        self.core
                            .open_terminal(id.clone(), folder, cols, rows)
                            .await
                    } else {
                        let provider = serde_json::from_value(args["provider"].clone())?;
                        if let Some(active) = self.feed.subscription(provider) {
                            return Ok(json!(active));
                        }
                        self.feed.reserve(&id, Some(provider));
                        self.core
                            .open_subscription_terminal(id.clone(), provider, cols, rows)
                            .await
                    };
                    self.feed.opened(&id, info.as_ref().ok().cloned());
                    Ok(json!(info?))
                }
                _ => web_host::dispatch::desktop(&self.host, &command, &args).await,
            },
        }
    }

    async fn handle(&self, mut socket: TcpStream, endpoint: &Endpoint) -> Result<()> {
        timeout(HANDSHAKE, endpoint.authenticate(&mut socket)).await??;
        // Announce readiness only after admission. Clients may retry connecting,
        // but must never replay a command after its bytes were sent.
        let call = self.host.calls.read().await;
        self.core.ensure_accepting_work()?;
        socket.write_u8(1).await?;
        let request: Request = timeout(
            Duration::from_secs(30),
            wire::read(&mut socket, REQUEST_LIMIT),
        )
        .await??;
        if matches!(request, Request::Subscribe) {
            drop(call);
            let (snapshot, mut events) = self.feed.subscribe();
            wire::send(&mut socket, &snapshot, RESPONSE_LIMIT).await?;
            loop {
                tokio::select! {
                    _ = socket.read_u8() => return Ok(()),
                    next = events.recv() => {
                        // A lagging client reconnects with a fresh snapshot.
                        wire::send(&mut socket,&*next?,RESPONSE_LIMIT).await?;
                    }
                }
            }
        }
        // Keep executing even when the window disappears mid-request.
        let result: Reply = Box::pin(self.dispatch(request))
            .await
            .map_err(|e| format!("{e:#}"));
        timeout(
            Duration::from_secs(30),
            wire::send(&mut socket, &result, RESPONSE_LIMIT),
        )
        .await??;
        Ok(())
    }

    async fn upgrade_if_idle(&self) -> Result<Option<Bundle>> {
        let Ok(_calls) = self.host.calls.try_write() else {
            return Ok(None);
        };
        let Some(next) = self.pending.lock().await.clone() else {
            return Ok(None);
        };
        let Some(gate) = self.core.pause_if_idle().await else {
            return Ok(None);
        };
        // Start the successor before retiring. It waits on owner.lock and will
        // not open SQLite or run schedules until this instance has exited.
        let child = next.spawn(&self.core.root)?;
        std::thread::spawn(move || {
            let mut child = child;
            let _ = child.wait();
        });
        gate.keep_until_exit();
        Ok(Some(next))
    }

    async fn serve(self: Arc<Self>, listener: TcpListener, endpoint: Endpoint) -> Result<()> {
        if let Err(error) = self.core.recover_team_mail() {
            log::warn!("Could not recover team mail: {error:#}");
        }
        self.core.start_reaper();
        self.core.start_scheduler();
        self.host.start_if_enabled().await;
        let permits = Arc::new(Semaphore::new(128));
        let mut interval = tokio::time::interval(Duration::from_secs(2));
        loop {
            tokio::select! {
                _ = interval.tick() => {
                    match self.upgrade_if_idle().await {
                        Ok(Some(_)) => break,
                        Ok(None) => (),
                        Err(e) => log::warn!("Daemon upgrade deferred: {e:#}"),
                    }
                }
                accepted = listener.accept() => {
                    let (socket,addr) = accepted?;
                    if !addr.ip().is_loopback() { continue; }
                    let Ok(permit) = permits.clone().try_acquire_owned() else { continue };
                    let service = self.clone();
                    let endpoint = endpoint.clone();
                    tokio::spawn(async move {
                        let _permit = permit;
                        let _ = service.handle(socket,&endpoint).await;
                    });
                }
            }
        }
        drop(listener);
        self.host.shutdown().await;
        self.core.shutdown().await;
        Ok(())
    }
}

pub fn run(root: PathBuf, context: tauri::Context<tauri::Wry>) -> Result<()> {
    let bundle = Bundle::running(&root)?;
    let dir = bundle::directory(&root);
    let deadline = std::time::Instant::now() + Duration::from_secs(60);
    let _owner = loop {
        if let Some(lock) = bundle::owner(&dir)? {
            break lock;
        }
        ensure!(
            std::time::Instant::now() < deadline,
            "Another Marisa Daemon is running"
        );
        std::thread::sleep(Duration::from_millis(50));
    };
    let assets = Assets::bundled(context)?;
    tauri::async_runtime::block_on(async move {
        let service = Service::new(root, bundle, assets)?;
        if let Err(error) = service.bundle.prune(&service.core.root) {
            log::warn!("Could not prune old daemon bundles: {error:#}");
        }
        let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).await?;
        let endpoint = Endpoint::new(listener.local_addr()?.port());
        credentials::atomic(&dir.join("endpoint.json"), &serde_json::to_vec(&endpoint)?)?;
        service.serve(listener, endpoint).await
    })
}
