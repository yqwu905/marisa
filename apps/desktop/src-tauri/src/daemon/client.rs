use super::{
    bundle::{self, Bundle},
    feed,
    wire::{self, Endpoint, REQUEST_LIMIT, RESPONSE_LIMIT},
    Reply, Request,
};
use crate::{
    notifications::{self, NotificationTarget, PendingNotificationClick},
    updater::DesktopUpdates,
};
use anyhow::{Context, Result};
use serde_json::{json, Value};
use std::{path::PathBuf, sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter, Manager};
use tokio::{
    net::TcpStream,
    sync::Mutex,
    time::{sleep, Instant},
};
use tokio_util::sync::CancellationToken;

#[derive(Clone)]
pub struct Client {
    root: PathBuf,
    bundle: Bundle,
    _lease: Arc<std::fs::File>,
    endpoint: Arc<Mutex<Option<Endpoint>>>,
    subscription: Arc<parking_lot::Mutex<CancellationToken>>,
}

impl Client {
    pub fn new(root: PathBuf, resources: PathBuf, version: String) -> Result<Self> {
        let (bundle, lease) = Bundle::stage(&root, &resources, version)?;
        Ok(Self {
            root,
            bundle,
            _lease: Arc::new(lease),
            endpoint: Default::default(),
            subscription: Default::default(),
        })
    }

    async fn connect(&self) -> Result<TcpStream> {
        let mut endpoint = self.endpoint.lock().await;
        if let Some(address) = &*endpoint {
            if let Ok(socket) = address.connect().await {
                return Ok(socket);
            }
        }
        *endpoint = None;
        let deadline = Instant::now() + Duration::from_secs(60);
        loop {
            let root = self.root.clone();
            let bundle = self.bundle.clone();
            tokio::task::spawn_blocking(move || bundle::start(&root, &bundle)).await??;
            if let Ok(address) = bundle::endpoint(&self.root) {
                anyhow::ensure!(
                    address.protocol == wire::PROTOCOL,
                    "Marisa Daemon 协议版本不兼容"
                );
                if let Ok(mut socket) = address.connect().await {
                    Self::exchange(&mut socket, &Request::Attach(self.bundle.clone())).await?;
                    if let Ok(next) = address.connect().await {
                        *endpoint = Some(address);
                        return Ok(next);
                    }
                }
            }
            anyhow::ensure!(Instant::now() < deadline, "Marisa Daemon 连接超时");
            sleep(Duration::from_millis(100)).await;
        }
    }

    async fn exchange(socket: &mut TcpStream, request: &Request) -> Result<Value> {
        wire::send(socket, request, REQUEST_LIMIT).await?;
        let result: Reply = wire::read(socket, RESPONSE_LIMIT).await?;
        result.map_err(anyhow::Error::msg)
    }

    pub async fn valid_target(&self, target: &NotificationTarget) -> Result<bool> {
        let mut socket = self.connect().await?;
        Ok(Self::exchange(&mut socket, &Request::ValidTarget(target.clone())).await? == true)
    }

    async fn events(&self, app: &AppHandle) -> Result<()> {
        let mut socket = self.connect().await?;
        wire::send(&mut socket, &Request::Subscribe, REQUEST_LIMIT).await?;
        let notify = notifications::desktop_notifier(app.clone());
        loop {
            let (name, payload): feed::Event = wire::read(&mut socket, RESPONSE_LIMIT).await?;
            if name == feed::NOTIFY {
                notify(serde_json::from_value(payload)?);
            } else {
                if name == feed::SYNC
                    || (name == "marisa://state-changed" && payload["scope"] == "settings")
                {
                    let _ = app.state::<Arc<DesktopUpdates>>().refresh_settings();
                }
                app.emit(&name, payload)?;
            }
        }
    }

    fn subscribe(&self, app: AppHandle) {
        let stop = CancellationToken::new();
        std::mem::replace(&mut *self.subscription.lock(), stop.clone()).cancel();
        let client = self.clone();
        tauri::async_runtime::spawn(async move {
            loop {
                tokio::select! {
                    _ = stop.cancelled() => break,
                    _ = client.events(&app) => sleep(Duration::from_millis(250)).await,
                }
            }
        });
    }

    pub async fn invoke(&self, app: AppHandle, command: String, args: Value) -> Result<Value> {
        let updates = app.state::<Arc<DesktopUpdates>>();
        match command.as_str() {
            "desktop_connect" => {
                self.subscribe(app.clone());
                Ok(json!(true))
            }
            "open_external_url" => {
                crate::browser::open_external(args["url"].as_str().context("url")?)?;
                Ok(json!(true))
            }
            "get_pending_notification_click" => {
                let click = app.state::<PendingNotificationClick>().current();
                if let Some(ref click) = click {
                    if !self.valid_target(&click.target).await? {
                        return Ok(Value::Null);
                    }
                }
                Ok(json!(click))
            }
            "ack_notification_click" => Ok(json!(app
                .state::<PendingNotificationClick>()
                .ack(args["id"].as_u64().context("id")?))),
            "get_update_state" => Ok(json!(updates.updater.state())),
            "check_for_updates" => Ok(json!(
                updates
                    .check_for_updates(args["silent"].as_bool().unwrap_or(false))
                    .await?
            )),
            "download_update" => {
                updates.refresh_settings()?;
                let settings = updates.settings.lock().clone();
                Ok(json!(updates.updater.download(&settings).await?))
            }
            "cancel_update_download" => Ok(json!(updates.updater.cancel().await?)),
            "install_update" => {
                updates.refresh_settings()?;
                let result = updates
                    .installer()
                    .install_update(
                        serde_json::from_value::<Option<String>>(args["expectedTag"].clone())?
                            .as_deref(),
                        serde_json::from_value::<Option<String>>(args["expectedSha256"].clone())?
                            .as_deref(),
                    )
                    .await?;
                if result.will_restart {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        sleep(Duration::from_millis(150)).await;
                        app.exit(0);
                    });
                }
                Ok(json!(result))
            }
            "open_update_release_page" => {
                updates.updater.open_release_page()?;
                Ok(json!(true))
            }
            _ => {
                let mut socket = self.connect().await?;
                Self::exchange(&mut socket, &Request::Invoke { command, args }).await
            }
        }
    }
}
