#[cfg(test)]
mod notification_tests;
mod server_bash;
mod subagents;
use crate::{
    credentials::{self, Vault},
    db::{self, field, Db, Table::*},
    memory::Memory,
    model_settings::{ModelSettings, CUSTOM_PREFIX},
    models::*,
    notifications::{self, DesktopNotification, Notify},
    rpc_peer::{Handler, Peer, RpcRemoteError, RpcUnsentError},
    session_store::SessionStore,
    sidecar,
    ssh::{self, Remote, SftpBrowser},
    ssh_config,
    terminal::Terminals,
    token_usage::{self, PendingTimings, Timing},
    Events,
};
use anyhow::{bail, ensure, Context, Result};
use futures_util::FutureExt;
use parking_lot::Mutex;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::PathBuf,
    sync::{
        atomic::{AtomicBool, AtomicU64, Ordering},
        Arc, Weak,
    },
    time::{Duration, Instant},
};
use tokio::sync::{oneshot, watch, Mutex as AsyncMutex, OnceCell, OwnedRwLockReadGuard, RwLock};
use tokio_util::sync::CancellationToken;

pub struct Node {
    pub peer: Peer,
    pub remote: Option<Arc<Remote>>,
    exited: Option<watch::Receiver<bool>>,
    generation: String,
    local_model_gateway: OnceCell<(String, String)>,
}
#[derive(Clone, Copy)]
enum NodeStop {
    Requested,
    Disconnected,
}

struct Binding {
    generation: String,
    project: String,
    busy: bool,
    active_turn: Option<u64>,
    latest_turn: u64,
    policy_unconfirmed: bool,
    smart_approval_model_gen: u64,
    closing: bool,
    notification_turn: Option<NotificationTurn>,
    deferred_abort_notification: Option<DeferredAbortNotification>,
}
struct DeferredAbortNotification {
    notification: DesktopNotification,
    explicit_outcome: bool,
}
#[derive(Default)]
struct NotificationTurn {
    error: Option<String>,
}
struct PendingQuestion {
    turn_id: u64,
    request: AskUserQuestionRequest,
    reply: oneshot::Sender<AskUserQuestionResponse>,
}
struct PendingApproval {
    generation: String,
    bash_scope: Option<server_bash::BashScope>,
    turn_id: u64,
    request: ApprovalRequest,
    reply: oneshot::Sender<ApprovalDecision>,
}
struct Turn {
    ready: watch::Receiver<bool>,
    ended: bool,
    stop: CancellationToken,
    last: String,
    assistant: Option<String>,
    error: Option<String>,
    reply: oneshot::Sender<(String, bool)>,
}
struct CachedSftpBrowser {
    session: SftpBrowser,
    last_used: Instant,
}
#[derive(Default)]
struct SftpBrowserCache {
    browsers: HashMap<String, CachedSftpBrowser>,
    epochs: HashMap<String, u64>,
}
const SSH_BROWSER_IDLE_TIMEOUT: Duration = Duration::from_secs(120);

pub struct Core {
    pub db: Db,
    pub memory: Memory,
    pub history: SessionStore,
    pub vault: Vault,
    terminals: Terminals,
    pub settings: Mutex<AppSettings>,
    smart_approval_model_gen: AtomicU64,
    policy_trees: Mutex<HashMap<String, Weak<RwLock<()>>>>,
    pub model_settings: Arc<ModelSettings>,
    pub updater: crate::updater::Updater,
    work_admission: Arc<RwLock<()>>,
    deleting_container: Mutex<Option<(db::Table, String)>>,
    deletion_lock: AsyncMutex<()>,
    notification_gate: Mutex<()>,
    shutting_down_for_update: AtomicBool,
    exiting: AtomicBool,
    instance_lock: Mutex<std::fs::File>,
    credentials_gate: Mutex<()>,
    ssh_imports: AsyncMutex<()>,
    pub(crate) root: PathBuf,
    resources: PathBuf,
    events: Events,
    notify: Option<Notify>,
    nodes: Mutex<HashMap<String, Arc<Node>>>,
    sftp_browsers: Mutex<SftpBrowserCache>,
    sftp_admission: RwLock<()>,
    local_sidecar_exits: Mutex<Vec<watch::Receiver<bool>>>,
    bindings: Mutex<HashMap<String, Binding>>,
    locks: Mutex<HashMap<String, Weak<AsyncMutex<()>>>>,
    input_gate: Mutex<()>,
    questions: Mutex<HashMap<String, PendingQuestion>>,
    pausing: Mutex<HashMap<String, Option<SessionStreamEvent>>>,
    bash: Mutex<server_bash::BashState>,
    approvals: Mutex<HashMap<String, PendingApproval>>,
    aborting: Mutex<HashMap<String, usize>>,
    turns: Mutex<HashMap<String, Turn>>,
    pending_timings: Mutex<PendingTimings>,
    last_local: Mutex<Instant>,
}
pub fn defaults() -> AppSettings {
    AppSettings {
        default_upstream_proxy_mode: ProxyMode::System,
        default_upstream_proxy_url: None,
        default_approval_mode: ApprovalMode::Smart,
        smart_approval_model: None,
        sidecar_idle_timeout_sec: 300,
        auto_check_updates: default_auto_check_updates(),
        include_prerelease_updates: false,
        theme_mode: default_theme_mode(),
        sidebar_project_mode: default_sidebar_project_mode(),
        notify_on_approval: true,
        notify_on_completion: true,
    }
}
enum ImportCheck<'a> {
    Create {
        base_name: &'a str,
        strategy: SshImportConflictStrategy,
    },
    Overwrite {
        expected_name: &'a str,
    },
}

enum PersistResult {
    Saved(Value, bool),
    Skipped,
}

const SSH_IMPORT_POLICY_KEYS: [&str; 5] = [
    "defaultApprovalMode",
    "proxyEnabled",
    "proxyBashEnabled",
    "upstreamProxyMode",
    "upstreamProxyUrl",
];

fn ssh_import_patch(mut row: Value, strip_policy: bool) -> Result<Value> {
    if strip_policy {
        if let Some(fields) = row.as_object_mut() {
            for key in SSH_IMPORT_POLICY_KEYS {
                fields.remove(key);
            }
        }
    }
    let fields = row.as_object().context("expected SSH import row object")?;
    let port = row["port"].as_u64().context("invalid SSH port")?;
    ensure!((1..=65535).contains(&port), "invalid SSH port");
    for key in ["name", "host", "username"] {
        ensure!(!field(&row, key)?.trim().is_empty(), "empty {key}");
    }
    let mut input: SshServerInput = serde_json::from_value(row.clone())?;
    input.name = input.name.trim().to_owned();
    input.host = input.host.trim().to_owned();
    input.username = input.username.trim().to_owned();
    input.notes = input.notes.filter(|notes| !notes.trim().is_empty());

    let mut patch = json!(input);
    for key in ["privateKeyPath", "upstreamProxyUrl", "secret"] {
        if fields.get(key) == Some(&Value::Null) {
            patch[key] = Value::Null;
        }
    }
    for key in [
        "defaultApprovalMode",
        "proxyEnabled",
        "proxyBashEnabled",
        "upstreamProxyMode",
    ] {
        ensure!(
            fields.get(key) != Some(&Value::Null),
            "{key} cannot be null"
        );
    }
    Ok(patch)
}

fn prepare_ssh_import(
    patch: &mut Value,
    previous: Option<&Value>,
    settings: &AppSettings,
) -> Result<()> {
    if let Some(old) = previous {
        let old: SshServer = serde_json::from_value(old.clone())?;
        let same_auth_context = json!(old.auth_method) == patch["authMethod"]
            && old.host.trim().eq_ignore_ascii_case(field(patch, "host")?)
            && old.port == patch["port"]
            && old.username.trim() == field(patch, "username")?
            && (old.auth_method != AuthMethod::Key
                || patch
                    .get("privateKeyPath")
                    .is_none_or(|path| path.as_str() == old.private_key_path.as_deref()));
        if patch.get("secret").is_none() && !same_auth_context {
            patch["secret"] = Value::Null;
        }
    }
    if patch["upstreamProxyMode"] == json!(ProxyMode::Direct)
        || patch["upstreamProxyMode"] == json!(ProxyMode::System)
    {
        patch["upstreamProxyUrl"] = Value::Null;
    }

    let effective = |key| {
        patch
            .get(key)
            .or_else(|| previous.and_then(|old| old.get(key)))
    };
    let proxy_enabled = effective("proxyEnabled")
        .and_then(Value::as_bool)
        .unwrap_or(true);
    let default_mode = json!(settings.default_upstream_proxy_mode);
    let proxy_mode = effective("upstreamProxyMode").unwrap_or(&default_mode);
    if proxy_enabled && *proxy_mode == json!(ProxyMode::Custom) {
        let url = match effective("upstreamProxyUrl") {
            Some(value) => value.as_str(),
            None => settings.default_upstream_proxy_url.as_deref(),
        }
        .context("custom proxy URL required")?;
        let url = reqwest::Url::parse(url).context("invalid custom proxy URL")?;
        ensure!(
            url.scheme() == "http" && url.host_str().is_some(),
            "expected HTTP upstream proxy URL"
        );
    }
    Ok(())
}

impl Core {
    #[cfg_attr(not(test), allow(dead_code))] // Compatibility constructor for non-Tauri callers.
    pub fn new(root: PathBuf, resources: PathBuf, events: Events) -> Result<Arc<Self>> {
        Self::new_with_version(
            root,
            resources,
            env!("CARGO_PKG_VERSION").to_string(),
            events,
            None,
        )
    }
    pub fn new_with_version(
        root: PathBuf,
        resources: PathBuf,
        version: String,
        events: Events,
        notify: Option<Notify>,
    ) -> Result<Arc<Self>> {
        credentials::private_dir(&root)?;
        let instance_lock = crate::updater::register_instance(&root, &version)?;
        let settings = match std::fs::read(root.join("settings.json")) {
            Ok(b) => serde_json::from_slice(&b)?,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => defaults(),
            Err(e) => return Err(e.into()),
        };
        let db = Db::open(&root.join("marisa.db"))?;
        let history = SessionStore::new(&root)?;
        if let Err(e) = db.backfill_usage(&history) {
            log::warn!("Could not backfill token usage: {e:#}");
        }
        Ok(Arc::new(Self {
            db,
            vault: Vault::new(&root)?,
            memory: Memory::new(&root)?,
            history,
            pending_timings: Default::default(),
            terminals: Default::default(),
            settings: Mutex::new(settings),
            smart_approval_model_gen: AtomicU64::new(1),
            policy_trees: Default::default(),
            model_settings: Arc::new(ModelSettings::new(&root)?),
            updater: crate::updater::Updater::new(&root, version, events.clone()),
            work_admission: Default::default(),
            deleting_container: Default::default(),
            deletion_lock: Default::default(),
            notification_gate: Default::default(),
            shutting_down_for_update: AtomicBool::new(false),
            exiting: AtomicBool::new(false),
            instance_lock: Mutex::new(instance_lock),
            credentials_gate: Default::default(),
            ssh_imports: Default::default(),
            root,
            resources,
            events,
            notify,
            nodes: Default::default(),
            sftp_browsers: Default::default(),
            sftp_admission: Default::default(),
            local_sidecar_exits: Default::default(),
            bindings: Default::default(),
            locks: Default::default(),
            input_gate: Default::default(),
            questions: Default::default(),
            pausing: Default::default(),
            bash: Default::default(),
            approvals: Default::default(),
            aborting: Default::default(),
            turns: Default::default(),
            last_local: Mutex::new(Instant::now()),
        }))
    }
    pub fn events(&self) -> Events {
        self.events.clone()
    }
    fn notify(&self, notification: Option<DesktopNotification>) {
        if let (Some(notify), Some(notification)) = (&self.notify, notification) {
            notify(notification);
        }
    }
    pub fn update_settings(&self, patch: &Value) -> Result<AppSettings> {
        Ok(self.save_settings(patch)?.0)
    }

    pub fn save_settings(&self, patch: &Value) -> Result<(AppSettings, bool)> {
        let mut s = self.settings.lock();
        let v = db::patch(
            serde_json::to_value(&*s)?,
            patch,
            &[
                "defaultUpstreamProxyMode",
                "defaultUpstreamProxyUrl",
                "defaultApprovalMode",
                "smartApprovalModel",
                "sidecarIdleTimeoutSec",
                "autoCheckUpdates",
                "includePrereleaseUpdates",
                "themeMode",
                "sidebarProjectMode",
                "notifyOnApproval",
                "notifyOnCompletion",
            ],
        )?;
        let next: AppSettings = serde_json::from_value(v)?;
        credentials::atomic(
            &self.root.join("settings.json"),
            &serde_json::to_vec_pretty(&next)?,
        )?;
        if s.include_prerelease_updates != next.include_prerelease_updates
            || s.default_upstream_proxy_mode != next.default_upstream_proxy_mode
            || s.default_upstream_proxy_url != next.default_upstream_proxy_url
        {
            self.updater.on_settings_updated(&next);
        }
        let model_changed = s.smart_approval_model != next.smart_approval_model;
        if model_changed {
            self.smart_approval_model_gen
                .fetch_add(1, Ordering::Relaxed);
        }
        *s = next;
        Ok((s.clone(), model_changed))
    }
    fn approval_model_snapshot(&self) -> (Option<String>, u64) {
        let settings = self.settings.lock();
        (
            settings.smart_approval_model.clone(),
            self.smart_approval_model_gen.load(Ordering::Relaxed),
        )
    }

    fn policy_tree(&self, id: &str) -> Result<Arc<RwLock<()>>> {
        let root = self.db.root_session_id(id)?;
        let mut trees = self.policy_trees.lock();
        if let Some(lock) = trees.get(&root).and_then(Weak::upgrade) {
            return Ok(lock);
        }
        trees.retain(|_, lock| lock.strong_count() > 0);
        let lock = Arc::new(RwLock::new(()));
        trees.insert(root, Arc::downgrade(&lock));
        Ok(lock)
    }
    fn lock(&self, key: String) -> Arc<AsyncMutex<()>> {
        let mut locks = self.locks.lock();
        if let Some(lock) = locks.get(&key).and_then(Weak::upgrade) {
            return lock;
        }
        locks.retain(|_, v| v.strong_count() > 0);
        let lock = Arc::new(AsyncMutex::new(()));
        locks.insert(key, Arc::downgrade(&lock));
        lock
    }
    fn emit(&self, name: &str, v: Value) -> Result<()> {
        (self.events)(name, v)
    }
    pub fn server_state(&self, id: &str, p: Value) -> Result<Value> {
        let s = self.db.server_state(id, p)?;
        self.emit("marisa://server-status",json!({"serverId":id,"status":s["status"],"deployedAgentVersion":s["deployedAgentVersion"],"lastError":s["lastError"]}))?;
        Ok(s)
    }
    fn handler(self: &Arc<Self>, gen: String) -> Handler {
        let weak = Arc::downgrade(self);
        Arc::new(move |method, p| {
            let c = weak.upgrade();
            let g = gen.clone();
            async move { c.context("desktop closed")?.callback(&g, &method, p).await }.boxed()
        })
    }
    pub async fn node(self: &Arc<Self>, host: &str, force: bool) -> Result<Arc<Node>> {
        self.node_unless_cancelled(host, force, &CancellationToken::new())
            .await
    }
    async fn node_unless_cancelled(
        self: &Arc<Self>,
        host: &str,
        force: bool,
        stop: &CancellationToken,
    ) -> Result<Arc<Node>> {
        let lock = self.lock(format!("node/{host}"));
        let _g = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lock.lock() => guard,
        };
        self.ensure_accepting_work()?;
        if host == "local" {
            *self.last_local.lock() = Instant::now()
        }
        let existing = self.nodes.lock().get(host).cloned();
        if let Some(n) = existing {
            if n.peer.alive()
                && !force
                && n.remote.as_ref().is_none_or(|r| !r.closing.is_cancelled())
            {
                return Ok(n);
            }
            let reason = if force {
                NodeStop::Requested
            } else {
                NodeStop::Disconnected
            };
            self.stop_node(host, reason).await?;
        }
        let generation = db::id();
        let handler = self.handler(generation.clone());
        let node = if host == "local" {
            let (peer, exited) =
                sidecar::spawn(&self.root, &self.resources, handler, |started_exit| {
                    let mut list = self.local_sidecar_exits.lock();
                    list.retain(|rx| !*rx.borrow());
                    list.push(started_exit);
                })
                .await?;
            Node {
                peer,
                exited: Some(exited),
                remote: None,
                generation,
                local_model_gateway: OnceCell::new(),
            }
        } else {
            let s: SshServer = serde_json::from_value(self.db.get(Servers, host)?)?;
            let secret = self.vault.read(host)?;
            self.server_state(host, json!({"status":"connecting","lastError":null}))?;
            let r = Remote::connect(
                &s,
                secret,
                &self.root,
                &self.resources,
                handler,
                force,
                stop,
                |_| {
                    let _ = self.server_state(host, json!({"status":"deploying"}));
                },
            )
            .await;
            let r = match r {
                Ok(v) => v,
                Err(e) => {
                    let state = if stop.is_cancelled() {
                        json!({"status":"disconnected"})
                    } else {
                        json!({"status":"error","lastError":e.to_string()})
                    };
                    self.server_state(host, state)?;
                    return Err(e);
                }
            };
            self.close_sftp_browser(host).await;
            self.server_state(host,json!({"status":"connected","os":r.os,"arch":r.arch,"deployedAgentVersion":r.version,"lastError":null}))?;
            Node {
                peer: r.peer.clone(),
                remote: Some(Arc::new(r)),
                exited: None,
                generation,
                local_model_gateway: OnceCell::new(),
            }
        };
        let n = Arc::new(node);
        self.nodes.lock().insert(host.into(), n.clone());
        self.watch_node_disconnect(host, &n);
        Ok(n)
    }

    fn watch_node_disconnect(
        self: &Arc<Self>,
        host: &str,
        node: &Node,
    ) -> tokio::task::JoinHandle<()> {
        let weak = Arc::downgrade(self);
        let closed = node.peer.closed();
        let gen = node.generation.clone();
        let h = host.to_owned();
        tokio::spawn(async move {
            closed.cancelled().await;
            if let Some(c) = weak.upgrade() {
                let lock = c.lock(format!("node/{h}"));
                let _g = lock.lock().await;
                let current = c.nodes.lock().get(&h).is_some_and(|n| n.generation == gen);
                if current {
                    let _ = c.stop_node(&h, NodeStop::Disconnected).await;
                    if h != "local" {
                        let _ = c.server_state(
                            &h,
                            json!({"status":"error","lastError":"SSH agent disconnected"}),
                        );
                    }
                }
            }
        })
    }
    pub async fn complete_ssh_directory(
        &self,
        server_id: &str,
        input: &str,
        limit: Option<u32>,
    ) -> Result<SshPathCompletionResult> {
        ensure!(
            !input.contains('\0'),
            "SSH directory path contains a NUL character"
        );
        // Serialize only concurrent directory-browse requests per server so a slow or
        // stalled SFTP listing never blocks agent prompts, terminals, or file previews
        // that synchronize on `node/{server_id}`.
        let lock = self.lock(format!("sftp-browse/{server_id}"));
        let _browse_guard = tokio::time::timeout(ssh::SFTP_BROWSE_TIMEOUT, lock.lock())
            .await
            .context("Timed out waiting to browse the SSH server")?;
        let _permit = self.sftp_admission.read().await;
        self.ensure_accepting_work()?;
        ensure!(
            !self.exiting.load(Ordering::SeqCst),
            "Marisa is shutting down"
        );
        loop {
            // Atomically snapshot epoch and pop any cached browser under one lock.
            // If the caller is cancelled, dropping the browser closes its channel.
            let (epoch, cached) = {
                let mut cache = self.sftp_browsers.lock();
                let epoch = *cache.epochs.get(server_id).unwrap_or(&0);
                let cached = cache.browsers.remove(server_id);
                (epoch, cached)
            };
            let reused = cached.is_some();
            let browser = match cached {
                Some(browser) if browser.session.is_closed() => {
                    browser.session.close().await;
                    continue;
                }
                Some(browser) => browser.session,
                None => {
                    let remote = self
                        .nodes
                        .lock()
                        .get(server_id)
                        .filter(|node| node.peer.alive())
                        .and_then(|node| node.remote.clone());
                    if let Some(remote) = remote {
                        remote.open_sftp_browser().await?
                    } else {
                        let server = serde_json::from_value(self.db.get(Servers, server_id)?)?;
                        let secret = self.vault.read(server_id)?;
                        SftpBrowser::connect(&server, secret, &self.root).await?
                    }
                }
            };
            match browser.complete_directory(server_id, input, limit).await {
                Ok((result, reusable)) => {
                    let dropped_browser = {
                        let mut cache = self.sftp_browsers.lock();
                        let still_valid = reusable
                            && !self.exiting.load(Ordering::SeqCst)
                            && *cache.epochs.get(server_id).unwrap_or(&0) == epoch;
                        if still_valid {
                            cache.browsers.insert(
                                server_id.to_owned(),
                                CachedSftpBrowser {
                                    session: browser,
                                    last_used: Instant::now(),
                                },
                            );
                            None
                        } else {
                            Some(browser)
                        }
                    };
                    if let Some(browser) = dropped_browser {
                        browser.close().await;
                    }
                    return Ok(result);
                }
                Err(error) => {
                    let retry = reused && !browser.is_closed() && !ssh::sftp_timed_out(&error);
                    browser.close().await;
                    if !retry {
                        return Err(error);
                    }
                }
            }
        }
    }

    async fn close_sftp_browser(&self, server_id: &str) {
        let browser = {
            let mut cache = self.sftp_browsers.lock();
            cache
                .epochs
                .entry(server_id.to_owned())
                .and_modify(|e| *e = e.wrapping_add(1))
                .or_insert(1);
            cache.browsers.remove(server_id)
        };
        if let Some(browser) = browser {
            browser.session.close().await;
        }
    }

    pub(crate) async fn reap_sftp_browsers(&self, now: Instant) {
        let Ok(_permit) = self.sftp_admission.try_read() else {
            return;
        };
        let expired: Vec<_> = self
            .sftp_browsers
            .lock()
            .browsers
            .iter()
            .filter(|(_, browser)| {
                now.duration_since(browser.last_used) >= SSH_BROWSER_IDLE_TIMEOUT
            })
            .map(|(id, _)| id.clone())
            .collect();
        for id in expired {
            let lock = self.lock(format!("sftp-browse/{id}"));
            let Ok(_browse_guard) = lock.try_lock() else {
                continue;
            };
            let expired = self
                .sftp_browsers
                .lock()
                .browsers
                .get(&id)
                .is_some_and(|browser| {
                    now.duration_since(browser.last_used) >= SSH_BROWSER_IDLE_TIMEOUT
                });
            if expired {
                self.close_sftp_browser(&id).await;
            }
        }
    }

    pub fn start_reaper(self: &Arc<Self>) {
        let weak = Arc::downgrade(self);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(1)).await;
                let Some(c) = weak.upgrade() else { break };
                c.reap_sftp_browsers(Instant::now()).await;
                let lock = c.lock("node/local".into());
                let _g = lock.lock().await;
                let timeout = c.settings.lock().sidecar_idle_timeout_sec;
                let reap = timeout > 0
                    && c.nodes.lock().get("local").is_some_and(|n| {
                        Arc::strong_count(n) == 1
                            && !c
                                .bindings
                                .lock()
                                .values()
                                .any(|b| b.generation == n.generation && b.busy)
                    })
                    && c.last_local.lock().elapsed().as_secs() >= timeout;
                if reap {
                    let _ = c.stop_node("local", NodeStop::Requested).await;
                }
            }
        });
    }
    async fn stop_node(&self, host: &str, reason: NodeStop) -> Result<()> {
        self.close_sftp_browser(host).await;
        let n = self.nodes.lock().get(host).cloned();
        if let Some(n) = n {
            n.peer.close();
            let detail = match reason {
                NodeStop::Requested => None,
                NodeStop::Disconnected if host == "local" => Some("本地 Agent 进程意外退出"),
                NodeStop::Disconnected => Some("SSH 连接已断开"),
            };
            for notification in self.release_node_bindings(&n.generation, detail) {
                if !self.exiting.load(Ordering::SeqCst) {
                    self.notify(Some(notification));
                }
            }
            if let Some(mut exited) = n.exited.clone() {
                tokio::time::timeout(Duration::from_secs(5), exited.wait_for(|done| *done))
                    .await
                    .context("Timed out waiting for the local sidecar to exit")?
                    .context("Could not confirm local sidecar exit")?;
            }
            self.nodes.lock().remove(host);
            if let Some(r) = &n.remote {
                r.close().await;
            }
        }
        Ok(())
    }
    fn release_node_bindings(
        &self,
        generation: &str,
        disconnect_detail: Option<&str>,
    ) -> Vec<DesktopNotification> {
        let _events = self.notification_gate.lock();
        let _gate = self.input_gate.lock();
        let notify =
            !self.exiting.load(Ordering::SeqCst) && self.settings.lock().notify_on_completion;
        let ids: Vec<_> = self
            .bindings
            .lock()
            .iter()
            .filter(|(_, binding)| binding.generation == generation)
            .map(|(id, _)| id.clone())
            .collect();
        let mut notifications = Vec::new();
        for id in ids {
            let binding = self.release_locked(&id);
            let session = self.db.get(Sessions, &id);
            if let (true, Some(b)) = (notify, binding) {
                if let Some(deferred) = b.deferred_abort_notification.filter(|d| d.explicit_outcome)
                {
                    notifications.push(deferred.notification);
                } else if let (Some(detail), true, Ok(session)) = (
                    disconnect_detail,
                    !b.closing && b.notification_turn.is_some(),
                    &session,
                ) {
                    notifications.extend(DesktopNotification::settled(session, true, Some(detail)));
                }
            }
            if let Ok(session) = session {
                if session["status"] != "paused" {
                    let _ = self.set_status_locked(&id, "idle");
                }
            }
        }
        notifications
    }
    fn ssh_servers(&self) -> Result<Vec<SshServer>> {
        self.db
            .list(Servers, None)?
            .into_iter()
            .map(|server| Ok(serde_json::from_value(server)?))
            .collect()
    }
    pub fn discover_ssh_config_hosts(&self) -> Result<SshConfigDiscoveryResult> {
        ssh_config::discover_default(&self.ssh_servers()?)
    }
    pub async fn import_ssh_config_hosts(
        &self,
        inputs: Vec<Value>,
        strategy: SshImportConflictStrategy,
        overwrite_policy: bool,
    ) -> Result<ImportSshServersResult> {
        let _batch = self.ssh_imports.lock().await;
        let mut result = ImportSshServersResult::default();
        for row in inputs {
            let name = row
                .get("name")
                .and_then(Value::as_str)
                .unwrap_or("")
                .trim()
                .to_owned();
            if let Err(error) = self
                .import_ssh_config_host(row, strategy, overwrite_policy, &mut result)
                .await
            {
                result.errors.push(SshServerImportError {
                    name,
                    reason: format!("{error:#}"),
                });
            }
        }
        Ok(result)
    }
    async fn import_ssh_config_host(
        &self,
        row: Value,
        strategy: SshImportConflictStrategy,
        overwrite_policy: bool,
        result: &mut ImportSshServersResult,
    ) -> Result<()> {
        let raw_name = row
            .as_object()
            .and_then(|fields| fields.get("name"))
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(str::to_owned);
        let servers = self.ssh_servers()?;
        let mut existing_id = None;
        if let Some(name) = raw_name.as_deref() {
            let mut matches = servers.iter().filter(|server| server.name.trim() == name);
            if let Some(server) = matches.next() {
                match strategy {
                    SshImportConflictStrategy::Skip => {
                        let _ = ssh_import_patch(row, false)?;
                        result.skipped.push(name.to_owned());
                        return Ok(());
                    }
                    SshImportConflictStrategy::Overwrite => {
                        ensure!(
                            matches.next().is_none(),
                            "ambiguous duplicate SSH server name; cannot overwrite"
                        );
                        existing_id = Some(server.id.as_str());
                    }
                    SshImportConflictStrategy::Rename => {}
                }
            }
        }

        let strip_policy = existing_id.is_some() && !overwrite_policy;
        let patch = ssh_import_patch(row, strip_policy)?;
        let name = field(&patch, "name")?.to_owned();
        let check = match existing_id {
            Some(_) => ImportCheck::Overwrite {
                expected_name: &name,
            },
            None => ImportCheck::Create {
                base_name: &name,
                strategy,
            },
        };

        let Some(saved) = self
            .save_server_checked(existing_id, patch, Some(check))
            .await?
        else {
            result.skipped.push(name);
            return Ok(());
        };
        let server = serde_json::from_value(saved)?;
        if existing_id.is_some() {
            result.updated.push(server);
        } else {
            result.created.push(server);
        }
        Ok(())
    }
    pub async fn save_server(&self, id: Option<&str>, input: Value) -> Result<Value> {
        self.save_server_checked(id, input, None)
            .await?
            .context("unexpected skipped server save")
    }
    async fn save_server_checked(
        &self,
        id: Option<&str>,
        input: Value,
        import_check: Option<ImportCheck<'_>>,
    ) -> Result<Option<Value>> {
        let fresh = db::id();
        let existing = id.is_some();
        let id = id.unwrap_or(&fresh);
        let lock = self.lock(format!("node/{id}"));
        let _lifecycle = lock.lock().await;
        let previous = existing.then(|| self.db.get(Servers, id)).transpose()?;
        let settings = self.settings.lock().clone();
        let (saved, secret_changed) = {
            let _gate = self.input_gate.lock();
            let result =
                match self.persist_server(id, previous.as_ref(), input, &settings, import_check)? {
                    PersistResult::Saved(saved, secret_changed) => (saved, secret_changed),
                    PersistResult::Skipped => return Ok(None),
                };
            self.bash_server_saved(id);
            if existing {
                if let Err(error) = self.reconcile_bash_targets() {
                    log::warn!("Could not update bash approval cards: {error:#}");
                }
            }
            result
        };
        if let Some(old) = previous {
            self.close_sftp_browser(id).await;
            let old_mode: ApprovalMode =
                serde_json::from_value(old["defaultApprovalMode"].clone())?;
            let new_mode: ApprovalMode =
                serde_json::from_value(saved["defaultApprovalMode"].clone())?;
            let ssh_changed = secret_changed
                || ["host", "port", "username", "authMethod", "privateKeyPath"]
                    .iter()
                    .any(|key| old[key] != saved[key]);
            let invalidate = ssh_changed
                || new_mode > old_mode
                || [
                    "proxyEnabled",
                    "proxyBashEnabled",
                    "upstreamProxyMode",
                    "upstreamProxyUrl",
                ]
                .iter()
                .any(|key| old[key] != saved[key]);
            if invalidate && self.nodes.lock().contains_key(id) {
                self.stop_node(id, NodeStop::Requested).await?;
                return Ok(Some(self.server_state(
                    id,
                    json!({"status":"disconnected","lastError":null}),
                )?));
            }
        }
        Ok(Some(saved))
    }
    fn persist_server(
        &self,
        id: &str,
        previous: Option<&Value>,
        mut input: Value,
        settings: &AppSettings,
        import_check: Option<ImportCheck<'_>>,
    ) -> Result<PersistResult> {
        let _g = self.credentials_gate.lock();
        if let Some(check) = import_check {
            let servers = self.db.list(Servers, None)?;
            match check {
                ImportCheck::Overwrite { expected_name } => {
                    let mut matches = servers.iter().filter(|server| {
                        server["name"].as_str().map(str::trim) == Some(expected_name)
                    });
                    let target = matches.next();
                    ensure!(
                        matches.next().is_none(),
                        "ambiguous duplicate SSH server name; cannot overwrite"
                    );
                    ensure!(
                        target.is_some_and(|server| server["id"] == id),
                        "SSH server was removed or was renamed before it could be overwritten"
                    );
                }
                ImportCheck::Create {
                    base_name,
                    strategy,
                } => {
                    let name_taken = |candidate: &str| {
                        servers
                            .iter()
                            .any(|server| server["name"].as_str().map(str::trim) == Some(candidate))
                    };
                    if name_taken(base_name) {
                        match strategy {
                            SshImportConflictStrategy::Skip => return Ok(PersistResult::Skipped),
                            SshImportConflictStrategy::Overwrite => {
                                bail!("SSH server with this name was created concurrently; retry import")
                            }
                            SshImportConflictStrategy::Rename => {
                                let renamed = (2..)
                                    .map(|suffix| format!("{base_name} ({suffix})"))
                                    .find(|candidate| !name_taken(candidate))
                                    .expect("finite server store");
                                input["name"] = json!(renamed);
                            }
                        }
                    }
                }
            }
            prepare_ssh_import(&mut input, previous, settings)?;
        }
        let secret = input
            .as_object_mut()
            .context("expected server input")?
            .remove("secret");
        let old = self.vault.read(id)?;
        let new = match secret.as_ref() {
            None => old.as_deref(),
            Some(Value::Null) => None,
            Some(v) => Some(v.as_str().context("expected secret string")?),
        };
        let changed = new != old.as_deref();
        if changed {
            self.vault.set(id, new)?;
        }
        let result = self
            .db
            .server(id, previous.is_some(), &input, new.is_some(), settings);
        if result.is_err() && changed {
            self.vault.set(id, old.as_deref())?;
        }
        Ok(PersistResult::Saved(result?, changed))
    }
    pub async fn delete_server(&self, id: &str) -> Result<bool> {
        let lock = self.lock(format!("node/{id}"));
        let _lifecycle = lock.lock().await;
        if self.db.get(Servers, id).is_err() {
            return Ok(false);
        }
        if self
            .db
            .list(Folders, None)?
            .iter()
            .any(|f| f["sshServerId"] == id)
        {
            bail!("remove server folders before deleting this server");
        }
        self.stop_node(id, NodeStop::Requested).await?;
        self.server_state(id, json!({"status":"disconnected","lastError":null}))?;
        let _g = self.credentials_gate.lock();
        let removed = self.db.delete(Servers, id)?;
        self.vault.set(id, None)?;
        Ok(removed)
    }
    pub async fn disconnect(&self, id: &str) -> Result<Value> {
        let lock = self.lock(format!("node/{id}"));
        let _g = lock.lock().await;
        self.stop_node(id, NodeStop::Requested).await?;
        self.server_state(id, json!({"status":"disconnected","lastError":null}))
    }
    pub fn ensure_accepting_work(&self) -> Result<()> {
        ensure!(
            !self.shutting_down_for_update.load(Ordering::SeqCst),
            "Marisa is installing an update and restarting"
        );
        Ok(())
    }

    async fn admit_work(&self) -> Result<OwnedRwLockReadGuard<()>> {
        self.ensure_accepting_work()?;
        let permit = self.work_admission.clone().read_owned().await;
        self.ensure_accepting_work()?;
        Ok(permit)
    }

    pub(crate) async fn pause_work_for_update(&self) -> UpdateShutdown<'_> {
        // Drain admissions through registration before inspecting sessions and terminals.
        let _exclusive = self.work_admission.write().await;
        self.shutting_down_for_update.store(true, Ordering::SeqCst);
        UpdateShutdown {
            core: self,
            exclusive_instance: false,
            committed: false,
        }
    }

    pub fn active_work_count(&self) -> usize {
        let mut sessions: HashSet<String> = self
            .bindings
            .lock()
            .iter()
            .filter(|(_, b)| b.busy)
            .map(|(id, _)| id.clone())
            .collect();
        sessions.extend(self.turns.lock().keys().cloned());
        sessions.extend(
            self.approvals
                .lock()
                .values()
                .map(|p| p.request.session_id.clone()),
        );
        sessions.extend(
            self.questions
                .lock()
                .values()
                .map(|q| q.request.session_id.clone()),
        );
        let terminals = self.terminals.active_count();
        match self.db.list(Sessions, None) {
            Ok(rows) => {
                for row in rows {
                    if matches!(
                        row["status"].as_str(),
                        Some("starting" | "running" | "waiting_approval" | "waiting_input")
                    ) {
                        if let Some(id) = row["id"].as_str() {
                            sessions.insert(id.to_owned());
                        }
                    }
                }
                sessions.len() + terminals
            }
            Err(error) => {
                // Require confirmation when the persisted workload cannot be inspected.
                log::warn!("Could not count persisted sessions before update: {error}");
                (sessions.len() + terminals).max(1)
            }
        }
    }
    pub async fn shutdown(&self) {
        self.exiting.store(true, Ordering::SeqCst);
        if let Err(error) = self.shutdown_services().await {
            log::error!("Could not shut down Marisa services: {error}");
        }
    }

    pub(crate) async fn shutdown_services(&self) -> Result<()> {
        {
            let _exclusive = self.sftp_admission.write().await;
            let browsers = std::mem::take(&mut self.sftp_browsers.lock().browsers);
            futures_util::future::join_all(
                browsers
                    .into_values()
                    .map(|browser| browser.session.close()),
            )
            .await;
        }
        self.terminals.shutdown().await;
        // A local spawn or idle reap may already hold the lifecycle lock before
        // its child is visible in the map. Join it before handing off the bundle.
        {
            let local = self.lock("node/local".into());
            let _local = local.lock().await;
            self.stop_node("local", NodeStop::Requested).await?;
            let tracked = std::mem::take(&mut *self.local_sidecar_exits.lock());
            for mut exited in tracked {
                if !*exited.borrow() {
                    tokio::time::timeout(Duration::from_secs(5), exited.wait_for(|done| *done))
                        .await
                        .context("Timed out waiting for local sidecar process to exit")?
                        .context("Could not confirm local sidecar exit")?;
                }
            }
        }
        let hosts: Vec<_> = self.nodes.lock().keys().cloned().collect();
        for h in hosts {
            let lock = self.lock(format!("node/{h}"));
            let _lifecycle = lock.lock().await;
            self.stop_node(&h, NodeStop::Requested).await?;
        }
        Ok(())
    }
    fn release(&self, id: &str) {
        let _events = self.notification_gate.lock();
        let _gate = self.input_gate.lock();
        self.release_locked(id);
    }
    fn release_locked(&self, id: &str) -> Option<Binding> {
        let binding = self.bindings.lock().remove(id);
        self.pending_timings.lock().remove(id);
        self.cancel_pending_locked(id, "Session closed or disconnected");
        if let Some(t) = self.turns.lock().remove(id) {
            let _ = t.reply.send(("Session closed".into(), true));
        }
        binding
    }
    fn cancel_pending(&self, id: &str, reason: &str) {
        let _gate = self.input_gate.lock();
        self.cancel_pending_locked(id, reason);
    }
    fn cancel_pending_locked(&self, id: &str, reason: &str) {
        self.bash.lock().cancel_session(id);
        for (rid, question) in self
            .questions
            .lock()
            .extract_if(|_, q| q.request.session_id == id)
        {
            let response = AskUserQuestionResponse {
                request_id: rid,
                answers: vec![],
                cancelled: true,
                global_note: None,
                unanswered: None,
            };
            let mut payload = json!(response);
            payload["kind"] = json!("question_resolved");
            if let Err(e) = self.emit("marisa://session-stream", json!({"sessionId":id,"rootSessionId":question.request.root_session_id,"timestamp":db::now(),"payload":payload})) {
                log::warn!("Could not emit question resolution: {e}");
            }
            let _ = question.reply.send(response);
        }
        let mut pending = self.approvals.lock();
        for (rid, p) in pending.extract_if(|_, p| p.request.session_id == id) {
            let decision = ApprovalDecision {
                approved_by_user: None,
                recheck: None,
                request_id: rid.clone(),
                approved: false,
                reason: Some(reason.into()),
            };
            let _ = p.reply.send(decision);
            let payload = SessionEventPayload::ApprovalResolved {
                request_id: rid,
                approved: false,
                reason: Some(reason.into()),
            };
            if let Err(e) = self.emit("marisa://session-stream", json!({
                "sessionId":id, "rootSessionId":p.request.root_session_id, "timestamp":db::now(), "payload":payload
            })) { log::warn!("Could not emit approval resolution: {e}"); }
        }
    }
    pub async fn remote(self: &Arc<Self>, f: &ProjectFolder) -> Result<Option<Arc<Remote>>> {
        match &f.ssh_server_id {
            None => Ok(None),
            Some(id) => Ok(Some(
                self.node(id, false)
                    .await?
                    .remote
                    .clone()
                    .context("missing SSH transport")?,
            )),
        }
    }
    pub fn folder(&self, id: &str) -> Result<ProjectFolder> {
        Ok(serde_json::from_value(self.db.get(Folders, id)?)?)
    }
    pub async fn codex_login(self: &Arc<Self>, mut request: Value) -> Result<Value> {
        let _permit = self.admit_work().await?;
        let open = match request["action"].as_str() {
            Some("open") => true,
            Some("start" | "status" | "submit" | "cancel") => false,
            _ => bail!("Invalid ChatGPT sign-in action"),
        };
        if open {
            request["action"] = json!("status");
        }
        let result = self
            .node("local", false)
            .await?
            .peer
            .request("runtime.codexLogin", request)
            .await?;
        if open && result["status"] == "pending" {
            let url = reqwest::Url::parse(
                result["url"]
                    .as_str()
                    .context("ChatGPT sign-in is not ready")?,
            )?;
            ensure!(
                url.scheme() == "https"
                    && url.host_str() == Some("auth.openai.com")
                    && url.port().is_none()
                    && url.username().is_empty()
                    && url.password().is_none(),
                "Unexpected ChatGPT authorization URL"
            );
            crate::browser::open(url.as_str())?;
        }
        Ok(result)
    }

    pub async fn models(self: &Arc<Self>) -> Result<Vec<ModelCatalogItem>> {
        let r = self
            .node("local", false)
            .await?
            .peer
            .request("runtime.listModels", json!({}))
            .await?;
        Ok(serde_json::from_value(r["models"].clone())?)
    }
    async fn custom_model_gateway(&self, node: &Node, model: &Value) -> Result<Value> {
        let uses_custom = model
            .as_str()
            .is_some_and(|model| model.starts_with(CUSTOM_PREFIX));
        let providers = self.model_settings.providers()?;
        let (url, token) = if let Some(remote) = &node.remote {
            let gateway = remote.proxy.as_ref().and_then(|proxy| {
                Some((
                    proxy.llm_gateway_url.as_ref()?,
                    proxy.llm_gateway_token.as_ref()?,
                ))
            });
            ensure!(
                !uses_custom || gateway.is_some(),
                "请在 SSH 服务器设置中开启代理以使用自定义 Provider"
            );
            ensure!(
                !uses_custom || remote.custom_models,
                "请重新部署 SSH Agent 以使用自定义 Provider"
            );
            let Some((url, token)) = gateway.filter(|_| remote.custom_models) else {
                return Ok(Value::Null);
            };
            (url, token)
        } else {
            if providers.is_empty() {
                return Ok(Value::Null);
            }
            let gateway = node
                .local_model_gateway
                .get_or_try_init(|| async {
                    let settings = self.settings.lock().clone();
                    let mode = &settings.default_upstream_proxy_mode;
                    let upstream = settings.default_upstream_proxy_url.as_deref();
                    let closed = node.peer.closed();
                    let home = dirs::home_dir().context("missing home")?;
                    let proxy = Arc::new(
                        crate::proxy::Proxy::new(mode, upstream, &home, closed.clone())?
                            .with_custom_models(self.model_settings.clone(), mode, upstream)?,
                    );
                    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await?;
                    let url = format!("http://{}", listener.local_addr()?);
                    let token = proxy.token().into();
                    tokio::spawn(async move {
                        loop {
                            tokio::select! {
                                biased;
                                _ = closed.cancelled() => break,
                                connection = listener.accept() => {
                                    let Ok((stream, _)) = connection else { break };
                                    tokio::spawn(proxy.clone().serve(stream, true));
                                }
                            }
                        }
                    });
                    Ok::<_, anyhow::Error>((url, token))
                })
                .await;
            match gateway {
                Ok((url, token)) => (url, token),
                Err(error) if uses_custom => return Err(error),
                Err(_) => return Ok(Value::Null),
            }
        };
        Ok(json!({"llmGatewayUrl":url, "llmGatewayToken":token, "providers":providers}))
    }

    fn check_container(
        target: &Option<(db::Table, String)>,
        project: &str,
        folder: Option<&str>,
    ) -> Result<()> {
        let deleting = match target {
            Some((Projects, id)) => project == id,
            Some((Folders, id)) => folder == Some(id.as_str()),
            _ => false,
        };
        ensure!(!deleting, "Session container is being deleted");
        Ok(())
    }

    fn reserve_session(&self, input: &Value, parent: Option<&str>) -> Result<Value> {
        let deleting = self.deleting_container.lock();
        Self::check_container(
            &deleting,
            field(input, "projectId")?,
            input["folderId"].as_str(),
        )?;
        self.db.session(input, parent)
    }

    pub async fn create_session(
        self: &Arc<Self>,
        input: &CreateSessionInput,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let session = self.reserve_session(&json!(input), None)?;
        let id = field(&session, "id")?;
        let _tree = self.policy_tree(id)?.read_owned().await;
        if let Err(error) = self.open_admitted(id, &CancellationToken::new()).await {
            self.delete_session(id).await?;
            return Err(error);
        }
        Ok(serde_json::from_value(self.db.get(Sessions, id)?)?)
    }

    pub async fn open_terminal(
        self: &Arc<Self>,
        folder_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo> {
        let _permit = self.admit_work().await?;
        let folder = self.folder(folder_id)?;
        let remote = self.remote(&folder).await?;
        self.terminals
            .open(folder, remote.as_deref(), cols, rows, self.events())
            .await
    }

    pub async fn open_subscription_terminal(
        self: &Arc<Self>,
        provider: crate::terminal::SubscriptionCli,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo> {
        let _permit = self.admit_work().await?;
        self.terminals
            .open_subscription(provider, cols, rows, self.events())
    }

    pub async fn write_terminal(&self, id: &str, data: String) -> Result<bool> {
        self.terminals.write(id, data).await
    }

    pub async fn resize_terminal(&self, id: &str, cols: u16, rows: u16) -> Result<bool> {
        self.terminals.resize(id, cols, rows).await
    }

    pub async fn close_terminal(&self, id: &str) -> Result<bool> {
        self.terminals.close(id).await
    }

    #[cfg(test)]
    pub async fn open(self: &Arc<Self>, id: &str) -> Result<Arc<Node>> {
        let _permit = self.admit_work().await?;
        let _tree = self.policy_tree(id)?.read_owned().await;
        self.open_admitted(id, &CancellationToken::new()).await
    }

    async fn open_admitted(
        self: &Arc<Self>,
        id: &str,
        stop: &CancellationToken,
    ) -> Result<Arc<Node>> {
        let lock = self.lock(format!("session/{id}"));
        let _g = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lock.lock() => guard,
        };
        // A previous open can still be completing remotely after cancellation or timeout.
        let cleanup_lock = self.lock(format!("open-cleanup/{id}"));
        let cleanup = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = cleanup_lock.lock_owned() => guard,
        };
        ensure!(!self.aborting.lock().contains_key(id), "Session aborting");
        let mut s = self.db.get(Sessions, id)?;
        let host = field(&s, "nodeHost")?.to_owned();
        let node = self.node_unless_cancelled(&host, false, stop).await?;
        let lifecycle = self.lock(format!("node/{host}"));
        let _connected = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lifecycle.lock() => guard,
        };
        ensure!(
            self.nodes
                .lock()
                .get(&host)
                .is_some_and(|n| Arc::ptr_eq(n, &node)),
            "session disconnected"
        );
        let mode = self.session_approval_mode(&s, None)?;
        let bound = self
            .bindings
            .lock()
            .get(id)
            .filter(|b| b.generation == node.generation)
            .map(|b| (b.policy_unconfirmed, b.closing));
        if let Some((unconfirmed, closing)) = bound {
            ensure!(!closing, "Session closing");
            drop(_connected);
            if unconfirmed || json!(mode) != s["approvalMode"] {
                self.commit_config(id, &s, json!({}), Some(mode), Some(node.clone()))
                    .await?;
            }
            return Ok(node);
        }
        if json!(mode) != s["approvalMode"] {
            s = self.db.update::<AgentSessionRecord>(
                Sessions,
                id,
                json!({"approvalMode":mode}),
                &["approvalMode"],
            )?;
        }
        let project = field(&s, "projectId")?;
        let folder = s["folderId"]
            .as_str()
            .map(|s| self.db.get(Folders, s))
            .transpose()?;
        let task = s["linkedTaskId"]
            .as_str()
            .map(|s| self.db.get(Tasks, s))
            .transpose()?;
        let mut proxy = node.remote.as_ref().and_then(|r| r.proxy.clone());
        if let Some(p) = &mut proxy {
            let catalog = stop
                .run_until_cancelled(node.peer.request("runtime.listModels", json!({})))
                .await
                .context("Delegation aborted")??;
            let models = serde_json::from_value(catalog["models"].clone())?;
            p.available_models = Some(
                stop.run_until_cancelled(crate::proxy::hydrate_catalog(
                    models,
                    &dirs::home_dir().context("missing home")?,
                ))
                .await
                .context("Delegation aborted")??,
            );
        }
        let project_record = self.db.get(Projects, project)?;
        let model = if s["model"].is_null() {
            &project_record["defaultModel"]
        } else {
            &s["model"]
        };
        let custom_gateway = stop
            .run_until_cancelled(self.custom_model_gateway(&node, model))
            .await
            .context("Delegation aborted")??;
        let mut params = json!({
            "session": s,
            "rootSessionId": self.db.root_session_id(id)?,
            "cwd": folder.as_ref().and_then(|f|f["path"].as_str()),
            "context": {"project":project_record,"servers":self.db.public_servers(project)?,"folders":self.db.list(Folders,Some(project))?,"currentFolder":folder,"linkedTask":task,"memoryIndexContent":self.memory.read(project,"MEMORY.md")?.unwrap_or_default()},
            "initialJsonlLines": self.history.lines(id)?,
            "proxyConfig": proxy,
            "customModelGateway": custom_gateway,
        });
        ensure!(!stop.is_cancelled(), "Delegation aborted");
        self.bindings.lock().insert(
            id.into(),
            Binding {
                generation: node.generation.clone(),
                project: project.into(),
                busy: false,
                active_turn: None,
                latest_turn: 0,
                policy_unconfirmed: false,
                smart_approval_model_gen: 0,
                closing: false,
                notification_turn: None,
                deferred_abort_notification: None,
            },
        );
        let (smart_model, model_gen) = self.approval_model_snapshot();
        params["smartApprovalModel"] = json!(smart_model);
        let result = tokio::select! { biased;
            _ = stop.cancelled() => None,
            result = node.peer.request("session.open", params) => Some(result),
        };
        if matches!(&result, Some(Ok(v)) if v["sessionId"] == id) {
            self.confirm_model(id, &node, model_gen);
            return Ok(node);
        }
        self.release(id);
        // Even a malformed reply cannot establish whether the runtime published the session.
        let peer = node.peer.clone();
        let session_id = id.to_owned();
        tokio::spawn(async move {
            let _cleanup = cleanup;
            let closed = peer
                .request("session.close", json!({"sessionId":session_id}))
                .await;
            if !closed.as_ref().is_ok_and(|r| r["closed"].is_boolean()) {
                log::warn!("Retiring runtime after unconfirmed close of {session_id}: {closed:?}");
                peer.close();
            }
        });
        let reply = result.context("Delegation aborted")?;
        self.set_status(id, "error")?;
        bail!(
            "could not open session: {}",
            reply
                .err()
                .map(|e| e.to_string())
                .unwrap_or_else(|| "invalid runtime response".into())
        )
    }
    fn set_status(&self, id: &str, status: &str) -> Result<()> {
        let _gate = self.input_gate.lock();
        self.set_status_locked(id, status)
    }
    fn set_status_locked(&self, id: &str, status: &str) -> Result<()> {
        let s = self.db.update::<AgentSessionRecord>(
            Sessions,
            id,
            json!({"status":status}),
            &["status"],
        )?;
        if let Some(b) = self.bindings.lock().get_mut(id) {
            match status {
                "waiting_input" | "waiting_approval" | "running" => b.busy = true,
                "idle" | "paused" | "closed" | "error" => {
                    b.busy = false;
                    b.active_turn = None;
                    b.notification_turn = None;
                }
                _ => {}
            }
        }
        self.stream(&s, json!({"kind":"status_changed","status":status}))
    }
    fn stream(&self, s: &Value, p: Value) -> Result<()> {
        self.emit("marisa://session-stream",json!({"sessionId":s["id"],"rootSessionId":self.db.root_session_id(field(s,"id")?)?,"timestamp":db::now(),"payload":p}))
    }
    pub async fn prompt(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        behavior: Option<&str>,
    ) -> Result<bool> {
        self.ensure_accepting_work()?;
        let session = self.db.get(Sessions, id)?;
        if session["scope"] == "subagent" {
            return match behavior {
                Some(mode @ ("steer" | "followUp")) => self.queue_subagent(id, text, mode).await,
                None => Ok(
                    self.resume_subagent(id, &json!({"prompt":text})).await?["status"] != "error",
                ),
                Some(_) => bail!("invalid streaming behavior"),
            };
        }
        let permit = self.admit_work().await?;
        self.prompt_admitted(id, text, behavior, &Default::default(), permit)
            .await
    }
    async fn prompt_admitted(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        behavior: Option<&str>,
        stop: &CancellationToken,
        _permit: OwnedRwLockReadGuard<()>,
    ) -> Result<bool> {
        ensure!(
            behavior.is_none_or(|b| matches!(b, "steer" | "followUp")),
            "invalid streaming behavior"
        );
        let serial = self.lock(format!("prompt/{id}"));
        let _acceptance = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = serial.lock() => guard
        };
        let _tree = stop
            .run_until_cancelled(self.policy_tree(id)?.read_owned())
            .await
            .context("Delegation aborted")?;
        let n = self.open_admitted(id, stop).await?;
        let session_lock = self.lock(format!("session/{id}"));
        let _session = stop
            .run_until_cancelled(session_lock.lock())
            .await
            .context("Delegation aborted")?;
        ensure!(!stop.is_cancelled(), "Delegation aborted");
        let session = self.db.get(Sessions, id)?;
        let custom_gateway = self.custom_model_gateway(&n, &session["model"]).await?;
        let (smart_model, model_gen) = self.approval_model_snapshot();
        let already_running = {
            let _pausing = self.pausing.lock();
            let _aborting = self.aborting.lock();
            let _gate = self.input_gate.lock();
            ensure!(!stop.is_cancelled(), "Delegation aborted");
            let bindings = self.bindings.lock();
            let binding = bindings
                .get(id)
                .filter(|b| b.generation == n.generation)
                .context("session disconnected")?;
            let already_running = binding.busy;
            if !already_running {
                drop(bindings);
                self.set_status_locked(id, "running")?;
                if session["scope"] != "subagent" {
                    if let Some(binding) = self.bindings.lock().get_mut(id) {
                        binding.deferred_abort_notification = None;
                        binding.notification_turn = Some(NotificationTurn::default());
                    }
                }
            }
            already_running
        };
        let mut p = json!({"sessionId":id,"text":text,"customModelGateway":custom_gateway,
            "smartApprovalModel":smart_model});
        if let Some(v) = behavior {
            p["streamingBehavior"] = json!(v)
        }
        let r = n.peer.request("session.prompt", p).await;
        let accepted = r.as_ref().is_ok_and(|r| r["accepted"] == true);
        if accepted {
            self.confirm_model(id, &n, model_gen);
        }
        let notification = if !accepted && !already_running {
            let aborting = self.aborting.lock();
            let _gate = self.input_gate.lock();
            let mut bindings = self.bindings.lock();
            // Node teardown settles disconnected turns with the connection error.
            if let Some(binding) = bindings
                .get_mut(id)
                .filter(|b| n.peer.alive() && b.generation == n.generation)
            {
                let turn = binding.notification_turn.take();
                drop(bindings);
                self.set_status_locked(id, "error")?;
                if self.settings.lock().notify_on_completion {
                    let notification = turn.and_then(|turn| {
                        let rpc_error = r.as_ref().err().map(ToString::to_string);
                        DesktopNotification::settled(
                            &session,
                            true,
                            turn.error.as_deref().or(rpc_error.as_deref()),
                        )
                    });
                    self.defer_during_abort(id, &aborting, notification, false)
                } else {
                    None
                }
            } else {
                None
            }
        } else {
            None
        };
        drop(_acceptance);
        self.notify(notification);
        r?;
        Ok(accepted)
    }
    fn live_node(&self, id: &str) -> Option<Arc<Node>> {
        let gen = self.bindings.lock().get(id)?.generation.clone();
        self.nodes
            .lock()
            .values()
            .find(|n| n.generation == gen && n.peer.alive())
            .cloned()
    }
    pub async fn abort(&self, id: &str) -> Result<bool> {
        let ids;
        let _gates = {
            let mut aborting = self.aborting.lock();
            ids = self.db.subtree(id)?;
            ensure!(!ids.is_empty(), "session not found");
            ids.iter()
                .map(|sid| AbortGuard::enter_locked(self, sid, &mut aborting))
                .collect::<Vec<_>>()
        };
        let mut aborted = false;
        for sid in &ids {
            if let Some(t) = self.turns.lock().get(sid) {
                t.stop.cancel();
                aborted = true;
            }
            self.cancel_pending(sid, "Session aborted");
        }
        let results = futures_util::future::join_all(ids.iter().map(|sid| async move {
            // A prompt already dispatched must finish admission before its abort.
            let lock = self.lock(format!("prompt/{sid}"));
            let _admission = lock.lock().await;
            if let Some(n) = self.live_node(sid) {
                return n
                    .peer
                    .request("session.abort", json!({"sessionId":sid}))
                    .await
                    .and_then(|v| {
                        let aborted = v["aborted"] == true;
                        let _gate = self.input_gate.lock();
                        if aborted {
                            let busy = self.bindings.lock().get_mut(sid).is_some_and(|b| {
                                b.notification_turn = None;
                                b.deferred_abort_notification
                                    .take_if(|deferred| !deferred.explicit_outcome);
                                b.busy
                            });
                            if busy {
                                self.set_status_locked(sid, "idle")?;
                            }
                        }
                        Ok(aborted)
                    })
                    .with_context(|| format!("abort {sid}"));
            }
            // Preserve the active turn while its disconnected node is still awaiting
            // `release_node_bindings`, so unexpected drops still emit a failure notice.
            let _gate = self.input_gate.lock();
            let nodes = self.nodes.lock();
            if let Some(binding) = self.bindings.lock().get_mut(sid) {
                let pending_disconnect = nodes
                    .values()
                    .any(|n| n.generation == binding.generation && !n.peer.alive());
                if !pending_disconnect {
                    binding.notification_turn = None;
                }
            }
            Ok(false)
        }))
        .await;
        let mut errors = Vec::new();
        for result in results {
            match result {
                Ok(v) => aborted |= v,
                Err(e) => errors.push(format!("{e:#}")),
            }
        }
        for sid in &ids {
            let turn = self.lock(format!("turn/{sid}"));
            drop(turn.lock().await);
        }
        ensure!(errors.is_empty(), "{}", errors.join(", "));
        Ok(aborted)
    }
    pub async fn config(&self, id: &str, p: Value) -> Result<Value> {
        self.config_unless_cancelled(id, p, &CancellationToken::new())
            .await
    }
    async fn config_unless_cancelled(
        &self,
        id: &str,
        p: Value,
        stop: &CancellationToken,
    ) -> Result<Value> {
        let Some(requested) = p.get("approvalMode") else {
            return self.apply_config(id, p, None, stop).await;
        };
        // Admissions and other policy writers cannot change a live family while
        // we compute and dispatch its new floors.
        let _tree = self.policy_tree(id)?.write_owned().await;
        let session = self.db.get(Sessions, id)?;
        let root_mode = self.session_approval_mode(&session, Some(requested))?;
        let tightening = root_mode > serde_json::from_value(session["approvalMode"].clone())?;
        let mut floors = HashMap::from([(id.to_owned(), (0usize, root_mode.clone()))]);
        let mut batches = vec![vec![(id.to_owned(), None, root_mode)]];
        // subtree is deepest-first. Visit each parent before computing its child's floor.
        for child in self
            .db
            .subtree(id)?
            .into_iter()
            .rev()
            .filter(|sid| sid != id)
        {
            let record = self.db.get(Sessions, &child)?;
            let parent = field(&record, "parentSessionId")?.to_owned();
            let (parent_depth, parent_mode) =
                floors.get(&parent).context("missing parent policy")?;
            let depth = parent_depth + 1;
            let mode = self
                .own_approval_mode(&record, None, true)?
                .max(parent_mode.clone());
            floors.insert(child.clone(), (depth, mode.clone()));
            // A previous partial relaxation can leave one branch stricter
            // than its new target. Lower that branch only in parent-first order.
            let previous: ApprovalMode = serde_json::from_value(record["approvalMode"].clone())?;
            let batch = if tightening && mode >= previous {
                0
            } else {
                depth
            };
            if batch >= batches.len() {
                batches.resize_with(batch + 1, Vec::new);
            }
            batches[batch].push((child, Some(parent), mode));
        }
        if tightening {
            let _gate = self.input_gate.lock();
            let mut bindings = self.bindings.lock();
            for sid in floors.keys() {
                if let Some(b) = bindings.get_mut(sid) {
                    b.policy_unconfirmed = true;
                }
            }
        }

        let mut errors = Vec::new();
        let mut failed = HashSet::new();
        for batch in batches {
            let mut updates = Vec::new();
            for (sid, parent, mode) in &batch {
                if parent.as_ref().is_some_and(|pid| failed.contains(pid)) {
                    failed.insert(sid.clone());
                    continue;
                }
                let patch = if sid == id { p.clone() } else { json!({}) };
                updates.push(async move {
                    (
                        sid,
                        self.apply_config(sid, patch, Some(mode.clone()), stop)
                            .await,
                    )
                });
            }
            for (sid, result) in futures_util::future::join_all(updates).await {
                if let Err(error) = result {
                    failed.insert(sid.clone());
                    if sid == id || !self.db.subtree(sid)?.is_empty() {
                        errors.push(format!("{sid}: {error:#}"));
                    }
                }
            }
        }
        ensure!(
            errors.is_empty(),
            "Could not update approval policies: {}",
            errors.join(", ")
        );
        self.db.get(Sessions, id)
    }

    fn own_approval_mode(
        &self,
        session: &Value,
        requested: Option<&Value>,
        inherit_unrequested: bool,
    ) -> Result<ApprovalMode> {
        // Only an explicit ancestor update replaces an unrequested historical floor.
        let inherited = json!("auto");
        let own = requested
            .or_else(|| {
                session
                    .get("requestedApprovalMode")
                    .filter(|v| !v.is_null())
            })
            .unwrap_or(if inherit_unrequested {
                &inherited
            } else {
                &session["approvalMode"]
            });
        self.db.effective_mode(field(session, "nodeHost")?, own)
    }

    fn session_approval_mode(
        &self,
        session: &Value,
        requested: Option<&Value>,
    ) -> Result<ApprovalMode> {
        let mut mode = self.own_approval_mode(session, requested, false)?;
        if let Some(parent) = session["parentSessionId"].as_str() {
            for ancestor in self.db.lineage(parent)? {
                let record = self.db.get(Sessions, &ancestor)?;
                // A failed relaxation leaves the ancestor's confirmed effective
                // mode authoritative, even if its requested minimum was lower.
                mode = mode
                    .max(self.own_approval_mode(&record, None, false)?)
                    .max(serde_json::from_value(record["approvalMode"].clone())?);
            }
        }
        Ok(mode)
    }

    async fn apply_config(
        &self,
        id: &str,
        p: Value,
        mode: Option<ApprovalMode>,
        stop: &CancellationToken,
    ) -> Result<Value> {
        let lock = self.lock(format!("session/{id}"));
        let _g = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lock.lock() => guard,
        };
        let s = self.db.get(Sessions, id)?;
        let host = field(&s, "nodeHost")?;
        let lifecycle = self.lock(format!("node/{host}"));
        let node = {
            let _connected = tokio::select! { biased;
                _ = stop.cancelled() => bail!("Delegation aborted"),
                guard = lifecycle.lock() => guard,
            };
            self.config_node(id)
        };
        // The session guard excludes reopen and deletion. A concurrent node stop
        // can disconnect this peer, but cannot redirect its RPC to a new binding.
        self.commit_config(id, &s, p, mode, node).await
    }

    async fn commit_config(
        &self,
        id: &str,
        s: &Value,
        mut p: Value,
        mode: Option<ApprovalMode>,
        node: Option<Arc<Node>>,
    ) -> Result<Value> {
        let policy = self.lock(format!("approval-policy/{id}"));
        let _policy = policy.lock().await;
        let requested = p.get("approvalMode").cloned();
        if let Some(mode) = &mode {
            p["approvalMode"] = json!(mode);
        }
        let mut changes = p.clone();
        if let Some(requested) = requested {
            changes["requestedApprovalMode"] = requested;
        }
        let persist = || {
            self.db.update::<AgentSessionRecord>(
                Sessions,
                id,
                changes.clone(),
                &[
                    "model",
                    "thinkingLevel",
                    "approvalMode",
                    "requestedApprovalMode",
                ],
            )
        };
        let previous: ApprovalMode = serde_json::from_value(s["approvalMode"].clone())?;
        let relaxing = node.is_some() && mode.as_ref().is_some_and(|mode| mode < &previous);
        if let Some(n) = &node {
            let prepared = match self.prepare_config_rpc(n, s, p, mode.is_some()).await {
                // No relaxation has reached the runtime or the database.
                Err(error) if relaxing => return Err(error),
                result => result,
            };
            let was_unconfirmed = {
                let _aborting = self.aborting.lock();
                let _gate = self.input_gate.lock();
                let was_unconfirmed = mode.is_some()
                    && self
                        .bindings
                        .lock()
                        .get_mut(id)
                        .is_some_and(|b| std::mem::replace(&mut b.policy_unconfirmed, true));
                if relaxing {
                    // The runtime may start tools as soon as it receives the relaxation.
                    if let Err(error) = persist() {
                        if let Some(b) = self.bindings.lock().get_mut(id) {
                            b.policy_unconfirmed = was_unconfirmed;
                        }
                        return Err(error);
                    }
                }
                was_unconfirmed
            };
            let result = match prepared {
                Ok((rpc, generation)) => self.send_config(n, id, rpc, generation).await,
                Err(error) => Err(error),
            };
            if let Err(error) = result {
                if relaxing {
                    let unsent = error.is::<RpcUnsentError>();
                    if unsent || error.is::<RpcRemoteError>() {
                        // Restore only this update's fields, preserving concurrent status changes.
                        let rollback = {
                            let _aborting = self.aborting.lock();
                            let _gate = self.input_gate.lock();
                            let result = self.db.restore_session_config(id, s, &changes);
                            if unsent && result.is_ok() {
                                // The runtime still has its previous policy and confirmation state.
                                if let Some(b) = self.bindings.lock().get_mut(id) {
                                    b.policy_unconfirmed = was_unconfirmed;
                                }
                            }
                            result
                        };
                        if let Err(rollback_error) = rollback {
                            let failure = rollback_error
                                .context(format!("Rolling back unapplied config: {error:#}"));
                            if let Err(isolation_error) = self.isolate_session(id, n).await {
                                return Err(failure.context(format!(
                                    "Session isolation failed: {isolation_error:#}"
                                )));
                            }
                            return Err(failure);
                        }
                    } else {
                        self.isolate_session(id, n).await?;
                    }
                } else if mode.as_ref().is_some_and(|m| {
                    m > &previous || (was_unconfirmed && m == &previous && *m != ApprovalMode::Auto)
                }) {
                    self.isolate_session(id, n).await?;
                    let mut floor = json!({"approvalMode":mode});
                    if let Some(requested) = changes.get("requestedApprovalMode") {
                        floor["requestedApprovalMode"] = requested.clone();
                    }
                    self.db.update::<AgentSessionRecord>(
                        Sessions,
                        id,
                        floor,
                        &["approvalMode", "requestedApprovalMode"],
                    )?;
                }
                return Err(error);
            }
        }

        let db_error = {
            let aborting = self.aborting.lock();
            let _gate = self.input_gate.lock();
            let result = if relaxing {
                // Refresh status and other fields that could change during the RPC.
                self.db.get(Sessions, id)
            } else {
                persist()
            };
            match result {
                Ok(updated) => {
                    return self.finish_config(id, s, updated, mode, node.is_some(), &aborting)
                }
                Err(error) => error,
            }
        };
        if let Some(n) = &node {
            if let Err(isolation_error) = self.isolate_session(id, n).await {
                return Err(
                    db_error.context(format!("Session isolation failed: {isolation_error:#}"))
                );
            }
        }
        Err(db_error)
    }

    // Caller holds aborting and input_gate through the database commit and reconciliation.
    fn finish_config(
        &self,
        id: &str,
        previous: &Value,
        mut updated: Value,
        mode: Option<ApprovalMode>,
        live: bool,
        aborting: &HashMap<String, usize>,
    ) -> Result<Value> {
        if let Some(mode) = mode {
            if live {
                if let Some(b) = self.bindings.lock().get_mut(id) {
                    b.policy_unconfirmed = false;
                }
            }
            let mut changed = updated["approvalMode"] != previous["approvalMode"];
            if let Some(turn) = self.approval_turn(aborting, id)?.filter(|_| live) {
                if self.reconcile_approvals(id, &updated, turn, &mode)? {
                    updated = self.db.get(Sessions, id)?;
                    changed = true;
                }
            }
            if let Some(pid) = updated["parentSessionId"].as_str().filter(|_| changed) {
                let alias = self.folder(field(&updated, "folderId")?)?.alias;
                self.stream(
                    &self.db.get(Sessions, pid)?,
                    json!({"kind":"subagent_updated","subSession":updated,"folderAlias":alias}),
                )?;
            }
        }
        Ok(updated)
    }

    async fn isolate_session(&self, id: &str, node: &Node) -> Result<()> {
        {
            let _gate = self.input_gate.lock();
            if let Some(b) = self.bindings.lock().get_mut(id) {
                b.closing = true;
            }
            self.cancel_pending_locked(id, "Approval policy could not be confirmed");
        }
        if let Some(turn) = self.turns.lock().get(id) {
            turn.stop.cancel();
        }
        let params = json!({"sessionId":id});
        // Close also aborts the Pi turn. Dispatch both immediately so a stalled
        // abort acknowledgement cannot defer teardown.
        let _ = tokio::join!(node.peer.request("session.abort", params.clone()), async {
            let close = node.peer.request("session.close", params).await;
            if !close.is_ok_and(|r| r["closed"] == true) {
                node.peer.close();
            }
        });
        self.release(id);
        self.set_status(id, "error")
    }

    fn config_node(&self, id: &str) -> Option<Arc<Node>> {
        if self.bindings.lock().get(id)?.closing {
            return None;
        }
        self.live_node(id)
    }

    async fn prepare_config_rpc(
        &self,
        node: &Node,
        session: &Value,
        mut rpc: Value,
        sync_approval_model: bool,
    ) -> Result<(Value, Option<u64>)> {
        let model = rpc.get("model").unwrap_or(&session["model"]);
        rpc["customModelGateway"] = self.custom_model_gateway(node, model).await?;
        let generation = sync_approval_model.then(|| {
            let (model, generation) = self.approval_model_snapshot();
            rpc["smartApprovalModel"] = json!(model);
            generation
        });
        rpc["sessionId"] = json!(field(session, "id")?);
        Ok((rpc, generation))
    }

    async fn send_config(
        &self,
        node: &Node,
        id: &str,
        rpc: Value,
        generation: Option<u64>,
    ) -> Result<()> {
        let reply = node.peer.request("session.updateConfig", rpc).await?;
        match reply["ok"].as_bool() {
            Some(true) => {}
            Some(false) => return Err(RpcRemoteError("config rejected".into()).into()),
            None => bail!("invalid session.updateConfig response"),
        }
        if let Some(generation) = generation {
            self.confirm_model(id, node, generation);
        }
        Ok(())
    }

    fn confirm_model(&self, id: &str, node: &Node, generation: u64) {
        if let Some(b) = self
            .bindings
            .lock()
            .get_mut(id)
            .filter(|b| b.generation == node.generation)
        {
            b.smart_approval_model_gen = generation;
        }
    }

    pub async fn save_runtime_settings(&self, patch: &Value) -> Result<AppSettings> {
        if patch.get("smartApprovalModel").is_none() {
            return self.update_settings(patch);
        }
        let (_, changed) = self.save_settings(patch)?;
        if changed || self.has_unsynced_approval_model() {
            self.sync_smart_approval_model().await?;
        }
        Ok(self.settings.lock().clone())
    }

    fn has_unsynced_approval_model(&self) -> bool {
        let generation = self.smart_approval_model_gen.load(Ordering::Relaxed);
        self.bindings
            .lock()
            .values()
            .any(|b| !b.closing && b.smart_approval_model_gen != generation)
    }

    pub async fn sync_smart_approval_model(&self) -> Result<()> {
        let generation = self.smart_approval_model_gen.load(Ordering::Relaxed);
        let ids: Vec<_> = self
            .bindings
            .lock()
            .iter()
            .filter(|(_, b)| !b.closing && b.smart_approval_model_gen != generation)
            .map(|(id, _)| id.clone())
            .collect();
        let results = futures_util::future::join_all(ids.into_iter().map(|id| async move {
            // Prompt, open and config all hold the session lock through the ACK.
            let session = self.lock(format!("session/{id}"));
            let _session = session.lock().await;
            let result = async {
                if self.bindings.lock().get(&id).is_none_or(|b| {
                    b.smart_approval_model_gen
                        == self.smart_approval_model_gen.load(Ordering::Relaxed)
                }) {
                    return Ok(());
                }
                let Some(node) = self.config_node(&id) else {
                    return Ok(());
                };
                let s = self.db.get(Sessions, &id)?;
                let (rpc, generation) = self.prepare_config_rpc(&node, &s, json!({}), true).await?;
                self.send_config(&node, &id, rpc, generation).await
            }
            .await;
            result.err().map(|error| format!("{id}: {error:#}"))
        }))
        .await;
        let errors = results.into_iter().flatten().collect::<Vec<_>>();
        ensure!(
            errors.is_empty(),
            "Could not sync smart approval model to active sessions: {}",
            errors.join(", ")
        );
        Ok(())
    }

    pub async fn delete_project(&self, id: &str) -> Result<DeleteCascadeResult> {
        self.delete_cascade(Projects, id).await
    }

    pub async fn remove_folder(&self, id: &str) -> Result<DeleteCascadeResult> {
        self.delete_cascade(Folders, id).await
    }

    pub async fn delete_session(&self, id: &str) -> Result<DeleteCascadeResult> {
        self.delete_cascade(Sessions, id).await
    }

    fn restore_preserved_sessions(&self, ids: &[String]) {
        for id in ids {
            if self.db.get(Sessions, id).is_ok_and(|s| {
                matches!(
                    s["status"].as_str(),
                    Some("closed" | "running" | "starting" | "waiting_input" | "waiting_approval")
                )
            }) {
                if let Err(error) = self.set_status(id, "idle") {
                    log::warn!("Could not restore preserved session status {id}: {error}");
                }
            }
        }
    }

    async fn delete_cascade(&self, table: db::Table, id: &str) -> Result<DeleteCascadeResult> {
        let _serial = self.deletion_lock.lock().await;
        *self.deleting_container.lock() = Some((table, id.to_owned()));
        let _container = ContainerTeardown(self);
        {
            let _gate = self.input_gate.lock();
            match table {
                Projects => self.invalidate_bash_project(id),
                Folders => {
                    if let Some(folder) = self
                        .db
                        .list(Folders, None)?
                        .into_iter()
                        .find(|f| f["id"] == id)
                    {
                        self.invalidate_bash_folder(&folder, true)?;
                    }
                }
                _ => {}
            }
        }
        // start_child holds this same lock from its ancestry check through reservation.
        let ids;
        let gates = {
            let mut aborting = self.aborting.lock();
            ids = self.db.cascade_sessions(table, id)?;
            ids.iter()
                .map(|id| AbortGuard::enter_locked(self, id, &mut aborting))
                .collect::<Vec<_>>()
        };
        for child in &ids {
            if let Some(turn) = self.turns.lock().get(child) {
                turn.stop.cancel();
            }
        }
        let mut closed = Vec::new();
        for child in &ids {
            let turn_lock = self.lock(format!("turn/{child}"));
            let _settled = turn_lock.lock().await;
            let prompt_lock = self.lock(format!("prompt/{child}"));
            let _prompt = prompt_lock.lock().await;
            let lock = self.lock(format!("session/{child}"));
            let _g = lock.lock().await;
            let cleanup = self.lock(format!("open-cleanup/{child}"));
            let _cleanup = cleanup.lock().await;
            if let Some(b) = self.bindings.lock().get_mut(child) {
                b.closing = true;
            }
            self.cancel_pending(child, "Session closing");
            if let Some(n) = self.live_node(child) {
                if let Err(e) = n
                    .peer
                    .request("session.close", json!({"sessionId":child}))
                    .await
                    .and_then(|result| {
                        ensure!(result["closed"].is_boolean(), "invalid session.close reply");
                        Ok(())
                    })
                {
                    n.peer.close();
                    self.release(child);
                    closed.push(child.clone());
                    self.restore_preserved_sessions(&closed);
                    return Err(e);
                }
            }
            self.release(child);
            closed.push(child.clone());
        }
        // SQLite applies all foreign-key cascades atomically in this single DELETE.
        let deleted = match self.db.delete(table, id) {
            Ok(deleted) => deleted,
            Err(e) => {
                self.restore_preserved_sessions(&closed);
                return Err(e);
            }
        };
        if deleted && matches!(table, Folders) {
            let _gate = self.input_gate.lock();
            self.reconcile_bash_targets()?;
        }
        for child in &ids {
            if let Err(error) = self.history.remove(child) {
                log::warn!("Could not remove deleted session history {child}: {error}");
            }
        }
        if deleted && matches!(table, Projects) {
            if let Err(error) = self.memory.remove_project(id) {
                log::warn!("Could not remove deleted project memory {id}: {error}");
            }
        }
        drop(gates);
        Ok(DeleteCascadeResult {
            deleted,
            deleted_session_ids: ids,
        })
    }
    pub fn approval_list(&self) -> Vec<ApprovalRequest> {
        self.approvals
            .lock()
            .values()
            .map(|p| p.request.clone())
            .collect()
    }
    // The caller holds input_gate and has excluded an in-progress abort or pause.
    fn restore_input_status(&self, id: &str, turn_id: u64) -> Result<()> {
        if !self
            .bindings
            .lock()
            .get(id)
            .is_some_and(|b| b.busy && !b.closing && b.active_turn == Some(turn_id))
        {
            return Ok(());
        }
        let status = if self
            .questions
            .lock()
            .values()
            .any(|p| p.request.session_id == id)
        {
            "waiting_input"
        } else if self
            .approvals
            .lock()
            .values()
            .any(|p| p.request.session_id == id)
        {
            "waiting_approval"
        } else {
            "running"
        };
        self.set_status_locked(id, status)
    }
    pub fn question_list(&self) -> Vec<AskUserQuestionRequest> {
        self.questions
            .lock()
            .values()
            .map(|p| p.request.clone())
            .collect()
    }
    pub fn respond_question(&self, response: AskUserQuestionResponse) -> Result<bool> {
        let aborting = self.aborting.lock();
        let _gate = self.input_gate.lock();
        let Some(p) = self.questions.lock().remove(&response.request_id) else {
            return Ok(false);
        };
        let id = &p.request.session_id;
        let mut payload = json!(response);
        payload["kind"] = json!("question_resolved");
        self.stream(&self.db.get(Sessions, id)?, payload)?;
        if !aborting.contains_key(id) {
            self.restore_input_status(id, p.turn_id)?;
        }
        Ok(p.reply.send(response).is_ok())
    }
    pub fn approve(&self, mut d: ApprovalDecision) -> Result<bool> {
        d.recheck = None;
        d.approved_by_user = d.approved.then_some(true);
        let aborting = self.aborting.lock();
        let deleting = self.deleting_container.lock();
        let _gate = self.input_gate.lock();
        let mut pending = self.approvals.lock();
        let Some(p) = pending.get(&d.request_id) else {
            return Ok(false);
        };
        if d.approved && self.approval_turn(&aborting, &p.request.session_id)? != Some(p.turn_id) {
            return Ok(false);
        }
        if d.approved && p.bash_scope.is_some() {
            let session = self.db.get(Sessions, &p.request.session_id)?;
            match self.approval_bash_target(&p.generation, &session, &p.request, &deleting) {
                Ok(server_bash::ApprovalBashTarget::Matched(_, _)) => {}
                Ok(server_bash::ApprovalBashTarget::Changed) => {
                    d.approved = false;
                    d.approved_by_user = None;
                    d.reason = None;
                    d.recheck = Some(true);
                }
                Err(error) => {
                    d.approved = false;
                    d.approved_by_user = None;
                    d.reason = Some(error.to_string());
                }
            }
        }
        let p = pending.remove(&d.request_id).expect("pending approval");
        drop(pending);
        let s = self.db.get(Sessions, &p.request.session_id)?;
        let turn = p.turn_id;
        let result = self.resolve_approval(p, d, &s);
        let id = field(&s, "id")?;
        if self.approval_turn(&aborting, id)? == Some(turn) {
            self.restore_input_status(id, turn)?;
        }
        result
    }

    // Caller holds aborting and input_gate through the decision or card insertion.
    fn approval_turn(&self, aborting: &HashMap<String, usize>, id: &str) -> Result<Option<u64>> {
        if self
            .db
            .lineage(id)?
            .iter()
            .any(|sid| aborting.contains_key(sid))
        {
            return Ok(None);
        }
        Ok(self
            .bindings
            .lock()
            .get(id)
            .filter(|b| b.busy && !b.closing)
            .and_then(|b| b.active_turn))
    }

    fn policy_decision(request: &ApprovalRequest, mode: &ApprovalMode) -> Option<ApprovalDecision> {
        let (approved, reason, recheck) = match mode {
            ApprovalMode::Auto => (true, Some("Approval policy switched to auto".into()), None),
            ApprovalMode::Smart if request.source == ApprovalRequestSource::AskMode => {
                (false, None, Some(true))
            }
            _ => return None,
        };
        Some(ApprovalDecision {
            approved_by_user: None,
            request_id: request.id.clone(),
            approved,
            reason,
            recheck,
        })
    }

    // Caller holds input_gate, and has removed this request from the pending map.
    fn resolve_approval(&self, p: PendingApproval, d: ApprovalDecision, s: &Value) -> Result<bool> {
        let event = json!({"kind":"approval_resolved","requestId":d.request_id,"approved":d.approved,"reason":d.reason});
        let human = d.approved_by_user == Some(true);
        let sent = p.reply.send(d).is_ok();
        if human && sent {
            if let Some(scope) = p.bash_scope {
                self.bash.lock().approved(&p.request, p.turn_id, scope);
            }
        }
        self.stream(s, event)?;
        Ok(sent)
    }

    // The input gate keeps manual responses, settlement and new cards out of this batch.
    fn reconcile_approvals(
        &self,
        id: &str,
        s: &Value,
        active_turn: u64,
        mode: &ApprovalMode,
    ) -> Result<bool> {
        let decisions: Vec<_> = self
            .approvals
            .lock()
            .values()
            .filter(|p| p.request.session_id == id && p.turn_id == active_turn)
            .map(|p| {
                let effective = if p.bash_scope.is_some() {
                    self.db.effective_mode(&p.request.node_host, &json!(mode))?
                } else {
                    mode.clone()
                };
                Ok(Self::policy_decision(&p.request, &effective))
            })
            .collect::<Result<Vec<_>>>()?
            .into_iter()
            .flatten()
            .collect();
        let mut turn = None;
        for decision in decisions {
            let p = self
                .approvals
                .lock()
                .remove(&decision.request_id)
                .expect("pending request");
            turn = Some(p.turn_id);
            if let Err(error) = self.resolve_approval(p, decision, s) {
                log::warn!("Could not emit approval resolution for {id}: {error:#}");
            }
        }
        if let Some(turn) = turn {
            self.restore_input_status(id, turn)?;
        }
        Ok(turn.is_some())
    }
    pub fn task(&self, id: Option<&str>, p: &Value, session: Option<&str>) -> Result<Value> {
        let task = self.db.task(id, p, session)?;
        self.emit(
            "marisa://task-updated",
            json!({"projectId":task["projectId"],"task":task}),
        )?;
        Ok(task)
    }
    pub fn memory_event(&self, project: &str, path: &str) -> Result<()> {
        self.emit(
            "marisa://memory-updated",
            json!({"projectId":project,"path":path}),
        )
    }
    fn input_turn(&self, gen: &str, id: &str, received: Option<u64>) -> Result<u64> {
        self.bindings
            .lock()
            .get(id)
            .filter(|b| b.generation == gen && b.busy && !b.closing && b.active_turn == received)
            .and_then(|b| b.active_turn)
            .context("Session turn has settled")
    }
    fn owned(&self, gen: &str, id: &str) -> Result<Value> {
        ensure!(
            self.bindings
                .lock()
                .get(id)
                .is_some_and(|b| b.generation == gen),
            "session is not bound to this peer"
        );
        self.db.get(Sessions, id)
    }
    fn usage_index_result(&self, id: &str, session: &Value, result: Result<bool>) {
        if let Err(e) = result.and_then(|changed| {
            if changed {
                self.emit(
                    "marisa://token-usage-updated",
                    json!(token_usage::updated_event(&self.db, session)?),
                )?;
            }
            Ok(())
        }) {
            log::warn!("Could not update token statistics for {id}: {e:#}");
        }
    }
    fn incoming(&self, gen: &str, method: &str, p: Value) -> Result<Value> {
        let id = field(&p, "sessionId")?;
        let _events = self.notification_gate.lock();
        if !self.bindings.lock().contains_key(id) {
            // The close reply can precede trailing notifications on a shared node.
            return Ok(Value::Null);
        }
        let s = self.owned(gen, id)?;
        if s["nodeHost"] == "local" {
            *self.last_local.lock() = Instant::now();
        }
        if method == "event.jsonlAppend" {
            let lines: Vec<String> = serde_json::from_value(p["lines"].clone())?;
            let entries = self.history.append(id, &lines)?;
            let result = serde::Deserialize::deserialize(&p)
                .map_err(anyhow::Error::from)
                .and_then(|metadata| {
                    self.db.insert_usage(
                        &s,
                        &entries,
                        &metadata,
                        &mut self.pending_timings.lock(),
                        chrono::Utc::now(),
                    )
                });
            self.usage_index_result(id, &s, result);
            return Ok(Value::Null);
        }
        let mut event: SessionStreamEvent = serde_json::from_value(p)?;
        let id = &event.session_id;
        event.root_session_id = self.db.root_session_id(id)?;
        if let SessionEventPayload::MessageEnd {
            message_id,
            usage: Some(usage),
            entry_id,
            assistant_timestamp_ms,
            ..
        } = &event.payload
        {
            let timing = Timing {
                message_id: message_id.clone(),
                entry_id: entry_id.as_ref().filter(|id| !id.is_empty()).cloned(),
                assistant_timestamp_ms: assistant_timestamp_ms.filter(|t| *t > 0),
                usage: usage.clone(),
            };
            let result = self
                .db
                .record_timing(id, timing, &mut self.pending_timings.lock());
            self.usage_index_result(id, &s, result);
        }
        let payload = serde_json::to_value(&event.payload)?;
        let kind = field(&payload, "kind")?;
        if matches!(
            kind,
            "subagent_spawned"
                | "subagent_updated"
                | "subagent_completed"
                | "approval_required"
                | "approval_resolved"
                | "question_required"
                | "question_resolved"
        ) {
            bail!("host-owned event")
        }
        if let SessionEventPayload::StatusChanged { .. } = &event.payload {
            let mut pausing = self.pausing.lock();
            // Opening reports idle before the first prompt is accepted.
            if payload["status"] == "idle"
                && payload["turnId"].is_null()
                && self
                    .turns
                    .lock()
                    .get(id)
                    .is_some_and(|t| !t.ended && t.error.is_none() && !*t.ready.borrow())
            {
                return Ok(Value::Null);
            }
            if let Some(deferred) = pausing.get_mut(id) {
                if matches!(
                    payload["status"].as_str(),
                    Some("idle" | "error" | "closed" | "paused")
                ) {
                    *deferred = Some(event);
                }
                return Ok(Value::Null);
            }
            let notification = if self.db.get(Sessions, id)?["status"] != "paused" {
                self.apply_runtime_status(&event)?
            } else {
                None
            };
            drop(pausing);
            drop(_events);
            self.notify(notification);
            return Ok(Value::Null);
        }
        self.emit("marisa://session-stream", serde_json::to_value(&event)?)?;
        let set_notification_error = |error| {
            if let Some(turn) = self
                .bindings
                .lock()
                .get_mut(id)
                .and_then(|b| b.notification_turn.as_mut())
            {
                turn.error = error;
            }
        };
        match &event.payload {
            SessionEventPayload::Error { message } => {
                set_notification_error(Some(notifications::compact(message, 100)))
            }
            // Legacy runtimes omit the outcome. A retry supersedes the previous attempt's error.
            SessionEventPayload::MessageStart {
                role: SessionEventPayloadRole::Assistant,
                ..
            } => set_notification_error(None),
            _ => {}
        }
        let mut turns = self.turns.lock();
        if let Some(t) = turns.get_mut(id) {
            match kind {
                "message_start" if payload["role"] == "assistant" => {
                    t.assistant = payload["messageId"].as_str().map(str::to_owned)
                }
                "message_end" if payload["messageId"].as_str() == t.assistant.as_deref() => {
                    t.last = field(&payload, "text")?.into()
                }
                "agent_end" => t.ended = true,
                "error" => t.error = Some(field(&payload, "message")?.into()),
                _ => {}
            }
        }

        Ok(Value::Null)
    }
    // Serialize both normal settlement and replay after a failed pause with input cards.
    fn apply_runtime_status(
        &self,
        event: &SessionStreamEvent,
    ) -> Result<Option<DesktopNotification>> {
        let SessionEventPayload::StatusChanged {
            status,
            turn_id,
            detail,
            outcome,
        } = &event.payload
        else {
            unreachable!()
        };
        let id = &event.session_id;
        let aborting = self.aborting.lock();
        let _gate = self.input_gate.lock();
        if let Some(b) = self.bindings.lock().get_mut(id) {
            if *status == SessionStatus::Running {
                let new_turn = turn_id.context("Running event missing turnId")?;
                if b.closing || new_turn <= b.latest_turn {
                    return Ok(None);
                }
                b.latest_turn = new_turn;
                b.active_turn = Some(new_turn);
                if let Some(turn) = self.turns.lock().get_mut(id) {
                    turn.ended = false;
                    turn.assistant = None;
                    turn.last.clear();
                    turn.error = None;
                }
            } else if turn_id.is_some() && *turn_id != b.active_turn {
                return Ok(None);
            }
        }
        let session = self.db.update::<AgentSessionRecord>(
            Sessions,
            id,
            json!({"status":status}),
            &["status"],
        )?;
        let settled = matches!(
            status,
            SessionStatus::Idle
                | SessionStatus::Error
                | SessionStatus::Closed
                | SessionStatus::Paused
        );
        let mut finished = None;
        if let Some(b) = self.bindings.lock().get_mut(id) {
            b.busy = !settled;
            if settled {
                b.active_turn = None;
                finished = b.notification_turn.take();
            } else if *status == SessionStatus::Running && session["scope"] != "subagent" {
                b.deferred_abort_notification = None;
                b.notification_turn = Some(NotificationTurn::default());
            }
            b.closing |= *status == SessionStatus::Closed;
        }
        if *status == SessionStatus::Closed {
            self.pending_timings.lock().remove(id);
        }
        if settled {
            self.cancel_pending_locked(id, "Session settled");
            let mut turns = self.turns.lock();
            if let Some(t) = turns.remove(id) {
                let error = t.error.or_else(|| {
                    matches!(status, SessionStatus::Closed | SessionStatus::Error)
                        .then(|| format!("Subagent {status:?}"))
                });
                let failed = error.is_some();
                let _ = t.reply.send((error.unwrap_or(t.last), failed));
            }
        }
        self.emit("marisa://session-stream", serde_json::to_value(event)?)?;
        if matches!(status, SessionStatus::Idle | SessionStatus::Error)
            && *outcome != Some(TurnOutcome::Aborted)
            && self.settings.lock().notify_on_completion
        {
            let notification = finished.and_then(|turn| {
                DesktopNotification::settled(
                    &session,
                    *status == SessionStatus::Error
                        || *outcome == Some(TurnOutcome::Failed)
                        || (outcome.is_none() && turn.error.is_some()),
                    detail.as_deref().or(turn.error.as_deref()),
                )
            });
            return Ok(self.defer_during_abort(id, &aborting, notification, outcome.is_some()));
        }
        Ok(None)
    }

    fn defer_during_abort(
        &self,
        id: &str,
        aborting: &HashMap<String, usize>,
        notification: Option<DesktopNotification>,
        explicit_outcome: bool,
    ) -> Option<DesktopNotification> {
        let notification = notification?;
        if aborting.contains_key(id) {
            if let Some(binding) = self.bindings.lock().get_mut(id) {
                binding.deferred_abort_notification = Some(DeferredAbortNotification {
                    notification,
                    explicit_outcome,
                });
            }
            None
        } else {
            Some(notification)
        }
    }

    async fn callback(self: &Arc<Self>, gen: &str, m: &str, mut p: Value) -> Result<Value> {
        if matches!(
            m,
            "host.subagent.create" | "host.subagent.resume" | "host.subagent.steer"
        ) {
            self.ensure_accepting_work()?;
        }
        if matches!(m, "event.session" | "event.jsonlAppend") {
            return self.incoming(gen, m, p);
        }
        if m == "host.question.request" {
            let mut q: AskUserQuestionRequest = serde_json::from_value(p["request"].clone())?;
            let s = self.owned(gen, &q.session_id)?;
            q.root_session_id = self.db.root_session_id(&q.session_id)?;
            q.node_host = field(&s, "nodeHost")?.into();
            q.session_title = s["title"].as_str().map(str::to_owned);
            q.folder_alias = s["folderId"]
                .as_str()
                .map(|id| self.folder(id).map(|f| f.alias))
                .transpose()?;
            let (reply, result) = oneshot::channel();
            {
                let aborting = self.aborting.lock();
                let _gate = self.input_gate.lock();
                ensure!(!aborting.contains_key(&q.session_id), "Session aborting");
                let turn_id = self.input_turn(gen, &q.session_id, p["turnId"].as_u64())?;
                ensure!(
                    self.db.get(Sessions, &q.session_id)?["status"] != "paused",
                    "Session paused"
                );
                let mut pending = self.questions.lock();
                ensure!(!pending.contains_key(&q.id), "duplicate question");
                pending.insert(
                    q.id.clone(),
                    PendingQuestion {
                        turn_id,
                        request: q.clone(),
                        reply,
                    },
                );
                if let Err(e) = self
                    .set_status_locked(&q.session_id, "waiting_input")
                    .and_then(|_| self.stream(&s, json!({"kind":"question_required","request":q})))
                    .and_then(|_| self.emit("marisa://question-required", json!(q)))
                {
                    pending.remove(&q.id);
                    drop(pending);
                    self.restore_input_status(&q.session_id, turn_id)?;
                    return Err(e);
                }
            }
            let enabled = self.settings.lock().notify_on_approval;
            if enabled {
                self.notify(DesktopNotification::question(&s, &q));
            }
            return Ok(json!(result.await.context("question cancelled")?));
        }
        if m == "host.approval.request" {
            let mut a: ApprovalRequest = serde_json::from_value(p["request"].clone())?;
            a.root_session_id = self.db.root_session_id(&a.session_id)?;
            let (tx, rx) = oneshot::channel();
            let s = {
                let policy = self.lock(format!("approval-policy/{}", a.session_id));
                let _policy = policy.lock().await;
                let aborting = self.aborting.lock();
                let deleting = self.deleting_container.lock();
                let _gate = self.input_gate.lock();
                let s = self.owned(gen, &a.session_id)?;
                ensure!(s["status"] != "paused", "Session paused");
                let mut pending = self.approvals.lock();
                let turn_id = self.input_turn(gen, &a.session_id, p["turnId"].as_u64())?;
                ensure!(
                    self.approval_turn(&aborting, &a.session_id)? == Some(turn_id),
                    "Session aborting or turn settled"
                );
                ensure!(!pending.contains_key(&a.id), "duplicate approval");
                let (bash_scope, mode) = if a.tool_name == "server_bash" {
                    match self.approval_bash_target(gen, &s, &a, &deleting)? {
                        server_bash::ApprovalBashTarget::Matched(scope, target) => {
                            a.node_host = target.node_host;
                            a.cwd = target.cwd;
                            (Some(scope), target.effective_approval_mode)
                        }
                        server_bash::ApprovalBashTarget::Changed => {
                            return Ok(json!(ApprovalDecision {
                                request_id: a.id,
                                approved: false,
                                approved_by_user: None,
                                reason: None,
                                recheck: Some(true),
                            }));
                        }
                    }
                } else {
                    a.node_host = field(&s, "nodeHost")?.into();
                    (None, serde_json::from_value(s["approvalMode"].clone())?)
                };
                if self
                    .bindings
                    .lock()
                    .get(&a.session_id)
                    .is_some_and(|b| !b.policy_unconfirmed)
                {
                    if let Some(d) = Self::policy_decision(&a, &mode) {
                        return Ok(json!(d));
                    }
                }
                pending.insert(
                    a.id.clone(),
                    PendingApproval {
                        generation: gen.to_owned(),
                        bash_scope,
                        turn_id,
                        request: a.clone(),
                        reply: tx,
                    },
                );
                if let Err(error) = self
                    .set_status_locked(&a.session_id, "waiting_approval")
                    .and_then(|_| self.stream(&s, json!({"kind":"approval_required","request":a})))
                    .and_then(|_| self.emit("marisa://approval-required", json!(a)))
                {
                    pending.remove(&a.id);
                    drop(pending);
                    self.restore_input_status(&a.session_id, turn_id)?;
                    return Err(error);
                }
                s
            };
            let enabled = self.settings.lock().notify_on_approval;
            if enabled {
                self.notify(DesktopNotification::approval(&s, &a));
            }
            return Ok(serde_json::to_value(
                rx.await.context("approval cancelled")?,
            )?);
        }
        let project = field(&p, "projectId")?.to_owned();
        ensure!(
            self.bindings
                .lock()
                .values()
                .any(|b| b.generation == gen && b.project == project),
            "project is not bound to this peer"
        );
        let project = project.as_str();
        let find = |rows: Vec<Value>, key: &str, alias: &str| {
            rows.into_iter().find(|v| v["id"] == key || v[alias] == key)
        };
        let r = match m {
            "host.server.bashTarget" => self.bash_target(gen, &p)?,
            "host.server.bash" => json!(self.server_bash(gen, &p).await?),
            "host.server.list" => json!({"servers":self.db.public_servers(project)?}),
            "host.server.get" => {
                json!({"server":find(self.db.public_servers(project)?,field(&p,"serverIdOrName")?,"name")})
            }
            "host.folder.list" => json!({"folders":self.db.list(Folders,Some(project))?}),
            "host.project.get" => {
                json!({"project":self.db.get(Projects,project)?,"folders":self.db.list(Folders,Some(project))?})
            }
            "host.folder.get" => {
                let f = find(
                    self.db.list(Folders, Some(project))?,
                    field(&p, "folderIdOrAlias")?,
                    "alias",
                );
                let server = f
                    .as_ref()
                    .and_then(|v| v["sshServerId"].as_str())
                    .map(|id| {
                        self.db
                            .public_servers(project)
                            .map(|rows| find(rows, id, "id"))
                    })
                    .transpose()?
                    .flatten();
                json!({"folder":f,"server":server})
            }
            "host.task.list" => {
                let mut rows = self.tasks(project, p["status"].as_str(), p["folderId"].as_str())?;
                if let Some(parent) = p.get("parentTaskId") {
                    rows.retain(|t| &t["parentTaskId"] == parent)
                }
                json!({"tasks":rows})
            }
            "host.task.get" => {
                let tasks = self.db.list(Tasks, Some(project))?;
                let t = find(tasks.clone(), field(&p, "taskIdOrKey")?, "key");
                let children: Vec<_> = tasks
                    .into_iter()
                    .filter(|v| t.as_ref().is_some_and(|t| v["parentTaskId"] == t["id"]))
                    .collect();
                json!({"task":t,"subtasks":children})
            }
            "host.task.create" | "host.task.update" => {
                let sid = field(&p, "sessionId")?.to_owned();
                let session = self.owned(gen, &sid)?;
                ensure!(session["projectId"] == project, "foreign session");
                if m == "host.task.create" {
                    p.as_object_mut().unwrap().remove("sessionId");
                    json!({"task":self.task(None,&p,Some(&sid))?})
                } else {
                    let t = find(
                        self.db.list(Tasks, Some(project))?,
                        field(&p, "taskIdOrKey")?,
                        "key",
                    )
                    .context("task not found")?;
                    let patch = &mut p["patch"];
                    if let Some(note) = patch.get_mut("appendNote") {
                        note["author"] = json!("agent");
                        note["sessionId"] = json!(sid);
                    }
                    json!({"task":self.task(Some(field(&t,"id")?),patch,Some(&sid))?})
                }
            }
            "host.memory.list" => json!({"files":self.memory.list(project)?}),
            "host.memory.read" => {
                json!({"path":field(&p,"path")?,"content":self.memory.read(project,field(&p,"path")?)?})
            }
            "host.memory.write" => {
                let path = field(&p, "path")?;
                let e = self.memory.write(project, path, field(&p, "content")?)?;
                self.memory_event(project, path)?;
                json!({"path":path,"sizeBytes":e.size_bytes})
            }
            "host.memory.edit" => {
                let path = field(&p, "path")?;
                let (replaced, size) = self.memory.edit(
                    project,
                    path,
                    field(&p, "oldText")?,
                    field(&p, "newText")?,
                )?;
                if replaced {
                    self.memory_event(project, path)?
                }
                json!({"path":path,"sizeBytes":size,"replaced":replaced})
            }
            method if method.starts_with("host.subagent.") => {
                let parent = self.owned(gen, field(&p, "parentSessionId")?)?;
                ensure!(parent["projectId"] == project, "foreign parent session");
                self.subagent(&parent, &method["host.subagent.".len()..], &p)
                    .await?
            }
            _ => bail!("unknown host method {m}"),
        };
        Ok(r)
    }
    pub fn tasks(
        &self,
        project: &str,
        status: Option<&str>,
        folder: Option<&str>,
    ) -> Result<Vec<Value>> {
        Ok(self
            .db
            .list(Tasks, Some(project))?
            .into_iter()
            .filter(|t| {
                status.is_none_or(|s| t["status"] == s)
                    && folder.is_none_or(|id| {
                        t["folderIds"]
                            .as_array()
                            .is_some_and(|v| v.iter().any(|v| v == id))
                    })
            })
            .collect())
    }
}
// The cache lock serializes lock upgrades across installers. Each live Core keeps
// its own open file description, so another Core in this process also counts.
pub(crate) struct UpdateShutdown<'a> {
    core: &'a Core,
    exclusive_instance: bool,
    committed: bool,
}

impl UpdateShutdown<'_> {
    pub(crate) fn try_exclusive_instance(&mut self) -> Result<bool> {
        use std::fs::TryLockError;
        let mut file = self.core.instance_lock.lock();
        // Open the replacement before dropping our shared handle so an open error
        // cannot leave this running instance unregistered.
        *file = std::fs::File::options()
            .read(true)
            .write(true)
            .open(self.core.root.join("instance.lock"))?;
        match file.try_lock() {
            Ok(()) => {
                self.exclusive_instance = true;
                Ok(true)
            }
            Err(error) => {
                file.lock_shared()?;
                match error {
                    TryLockError::WouldBlock => Ok(false),
                    TryLockError::Error(error) => Err(error.into()),
                }
            }
        }
    }

    pub(crate) fn keep_until_exit(mut self) {
        self.committed = true;
    }
}

impl Drop for UpdateShutdown<'_> {
    fn drop(&mut self) {
        if self.committed {
            return;
        }
        if self.exclusive_instance {
            let file = self.core.instance_lock.lock();
            if let Err(error) = file.unlock().and_then(|()| file.lock_shared()) {
                log::error!("Could not restore shared instance lock: {error}");
            }
        }
        self.core
            .shutting_down_for_update
            .store(false, Ordering::SeqCst);
    }
}

struct ContainerTeardown<'a>(&'a Core);
impl Drop for ContainerTeardown<'_> {
    fn drop(&mut self) {
        self.0.deleting_container.lock().take();
    }
}

struct AbortGuard<'a> {
    core: &'a Core,
    id: &'a str,
}
impl<'a> AbortGuard<'a> {
    fn enter(core: &'a Core, id: &'a str) -> Self {
        Self::enter_locked(core, id, &mut core.aborting.lock())
    }
    fn enter_locked(core: &'a Core, id: &'a str, aborting: &mut HashMap<String, usize>) -> Self {
        *aborting.entry(id.to_owned()).or_default() += 1;
        Self { core, id }
    }
}
impl Drop for AbortGuard<'_> {
    fn drop(&mut self) {
        let mut aborting = self.core.aborting.lock();
        let count = aborting.get_mut(self.id).unwrap();
        *count -= 1;
        if *count != 0 {
            return;
        }
        aborting.remove(self.id);
        // Only the last guard can claim a notification, atomically with reopening admission.
        let deferred = self
            .core
            .bindings
            .lock()
            .get_mut(self.id)
            .and_then(|b| b.deferred_abort_notification.take())
            .map(|deferred| deferred.notification);
        drop(aborting);
        self.core.notify(deferred);
    }
}
struct TurnGuard {
    core: Arc<Core>,
    id: String,
}
impl Drop for TurnGuard {
    fn drop(&mut self) {
        self.core.turns.lock().remove(&self.id);
    }
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use serde_json::json;
    use tokio::sync::mpsc;
    // Exercise both directions of a real byte stream while the runtimes are deterministic.
    pub(crate) fn attach(
        core: &Arc<Core>,
        host: &str,
    ) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>) {
        attach_with_abort(core, host, || Ok(true))
    }

    pub(super) fn attach_with_abort(
        core: &Arc<Core>,
        host: &str,
        abort_reply: impl Fn() -> std::result::Result<bool, &'static str> + Send + Sync + 'static,
    ) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>) {
        attach_with_abort_reply(core, host, move || std::future::ready(abort_reply()))
    }

    pub(super) fn attach_with_abort_reply<F>(
        core: &Arc<Core>,
        host: &str,
        abort_reply: impl Fn() -> F + Send + Sync + 'static,
    ) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>)
    where
        F: std::future::Future<Output = std::result::Result<bool, &'static str>> + Send,
    {
        let (tx, rx) = mpsc::unbounded_channel();
        let abort_reply = Arc::new(abort_reply);
        let peer = attach_with_timeout(
            core,
            host,
            Arc::new(move |m, p| {
                let tx = tx.clone();
                let abort_reply = abort_reply.clone();
                async move {
                    tx.send((m.clone(), p.clone()))?;
                    Ok(match m.as_str() {
                        "session.open" => json!({"sessionId":p["session"]["id"],"model":null}),
                        "session.prompt" | "session.steer" => json!({"accepted":true}),
                        "session.followUp" => json!({"accepted":false}),
                        "session.close" => json!({"closed":true}),
                        "session.abort" => {
                            json!({"aborted":abort_reply().await.map_err(anyhow::Error::msg)?})
                        }
                        "session.updateConfig" => json!({"ok":true}),
                        _ => bail!("unexpected RPC {m}"),
                    })
                }
                .boxed()
            }),
            Duration::from_secs(120),
        );
        (peer, rx)
    }
    pub(super) fn attach_with(core: &Arc<Core>, host: &str, handler: Handler) -> Peer {
        attach_with_timeout(core, host, handler, Duration::from_secs(120))
    }

    pub(super) fn attach_with_timeout(
        core: &Arc<Core>,
        host: &str,
        handler: Handler,
        timeout: Duration,
    ) -> Peer {
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (r, w) = tokio::io::split(desktop);
        let generation = db::id();
        let peer = Peer::spawn_with_timeout(r, w, core.handler(generation.clone()), timeout);
        core.nodes.lock().insert(
            host.into(),
            Arc::new(Node {
                exited: None,
                remote: None,
                generation,
                peer,
                local_model_gateway: OnceCell::new(),
            }),
        );
        let (r, w) = tokio::io::split(runtime);
        Peer::spawn(r, w, handler)
    }

    pub(super) fn approval_params(session: &str, id: &str, source: &str) -> Value {
        json!({"turnId":1, "request":{"sessionId":session,"id":id,"rootSessionId":session,
            "toolCallId":"call","toolName":"edit","args":{},"cwd":"/work","nodeHost":"local",
            "source":source,"createdAt":"now"}})
    }

    #[tokio::test]
    async fn live_policy_reconciles_existing_and_late_requests() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (events, mut ui) = mpsc::unbounded_channel();
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(move |_, p| Ok(events.send(p)?)),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Ask)?;
        let parent = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let pid = field(&parent, "id")?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"locationType":"local","alias":"work","path":tmp.path()}))?;
        let child = core.db.session(
            &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
            Some(pid),
        )?;
        let id = field(&child, "id")?;
        let (peer, _rpc) = attach(&core, "local");
        core.open(id).await?;
        peer.notify("event.session", json!({"sessionId":id,"rootSessionId":pid,"timestamp":"now","payload":{"kind":"status_changed","status":"running","turnId":1}})).await?;
        let request = |rid, source| {
            let peer = peer.clone();
            let params = approval_params(id, rid, source);
            tokio::spawn(async move { peer.request("host.approval.request", params).await })
        };
        let ask = request("ask", "ask_mode");
        let escalated = request("escalated", "smart_escalated");
        let mut required = 0;
        while required < 2 {
            let event = ui.recv().await.context("events closed")?;
            required += usize::from(event["payload"]["kind"] == "approval_required");
        }
        {
            let _abort = AbortGuard::enter(&core, pid);
            assert!(!core.approve(serde_json::from_value(
                json!({"requestId":"ask","approved":true})
            )?)?);
            core.config(pid, json!({"approvalMode":"auto"})).await?;
            assert!(request("parent-aborting", "ask_mode").await?.is_err());
            assert_eq!(core.approval_list().len(), 2);
            assert_eq!(core.db.get(Sessions, id)?["status"], "waiting_approval");
        }
        core.config(pid, json!({"approvalMode":"ask"})).await?;
        assert_eq!(core.approval_list().len(), 2);
        core.config(pid, json!({"approvalMode":"smart"})).await?;
        assert_eq!(
            ask.await??,
            json!({"requestId":"ask","approved":false,"recheck":true})
        );
        assert_eq!(
            request("late-ask", "ask_mode").await??,
            json!({"requestId":"late-ask","approved":false,"recheck":true})
        );
        assert_eq!(core.approval_list()[0].id, "escalated");
        assert_eq!(core.db.get(Sessions, id)?["status"], "waiting_approval");
        core.config(pid, json!({"approvalMode":"auto"})).await?;
        let auto = |rid| json!({"requestId":rid,"approved":true,"reason":"Approval policy switched to auto"});
        assert_eq!(escalated.await??, auto("escalated"));
        assert_eq!(request("late", "smart_escalated").await??, auto("late"));
        assert!(core.approval_list().is_empty());
        assert_eq!(core.db.get(Sessions, id)?["status"], "running");
        let mut resolved = Vec::new();
        let mut updated = false;
        while let Ok(event) = ui.try_recv() {
            let payload = &event["payload"];
            assert_ne!(payload["kind"], "approval_required");
            if payload["kind"] == "approval_resolved" {
                resolved.push(field(payload, "requestId")?.to_owned());
            }
            if payload["kind"] == "subagent_updated"
                && payload["subSession"]["approvalMode"] == "auto"
                && payload["subSession"]["status"] == "running"
            {
                assert_eq!(event["sessionId"], pid);
                assert_eq!(payload["folderAlias"], "work");
                updated = true;
            }
        }
        assert_eq!(resolved, ["ask", "escalated"]);
        assert!(updated);
        core.config(pid, json!({"approvalMode":"ask"})).await?;
        let denied = request("denied", "ask_mode");
        loop {
            let event = ui.recv().await.context("events closed")?;
            if event["payload"]["kind"] == "approval_required" {
                break;
            }
        }
        assert!(core.approve(serde_json::from_value(
            json!({"requestId":"denied","approved":false,"recheck":true})
        )?)?);
        assert_eq!(
            denied.await??,
            json!({"requestId":"denied","approved":false})
        );
        let abort = AbortGuard::enter(&core, id);
        assert!(request("aborting", "ask_mode").await?.is_err());
        drop(abort);
        let mut stale = approval_params(id, "stale", "ask_mode");
        stale["turnId"] = json!(0);
        assert!(peer.request("host.approval.request", stale).await.is_err());
        core.set_status(id, "paused")?;
        assert!(request("paused", "ask_mode").await?.is_err());
        Ok(())
    }

    #[tokio::test]
    async fn resumed_child_uses_parent_policy_at_admission() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let parent = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let pid = field(&parent, "id")?;
        let folder = core.db.folder(None, &json!({"projectId":project["id"],"locationType":"local","alias":"work","path":tmp.path()}))?;
        let child = core.db.session(
            &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
            Some(pid),
        )?;
        let id = field(&child, "id")?;
        let (_runtime, mut calls) = attach(&core, "local");
        // Simulate a session saved by an older desktop without propagation.
        core.db.update::<AgentSessionRecord>(
            Sessions,
            pid,
            json!({"approvalMode":"ask"}),
            &["approvalMode"],
        )?;
        core.set_status(id, "paused")?;
        let gate = core.work_admission.write().await;
        let options = json!({});
        let resume = core.resume_subagent(id, &options);
        tokio::pin!(resume);
        assert!(futures_util::poll!(&mut resume).is_pending());
        core.config(pid, json!({"approvalMode":"auto"})).await?;
        drop(gate);
        resume.await?;
        let (method, params) = calls.recv().await.context("runtime closed")?;
        assert_eq!(method, "session.open");
        assert_eq!(params["session"]["approvalMode"], "auto");
        let mut ready = core.turns.lock()[id].ready.clone();
        ready.wait_for(|v| *v).await?;
        core.abort(id).await?;
        Ok(())
    }

    #[tokio::test]
    async fn approval_arriving_before_policy_rpc_ack_uses_committed_mode() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let s = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let id = field(&s, "id")?;
        let entered = CancellationToken::new();
        let release = CancellationToken::new();
        let peer = attach_with(
            &core,
            "local",
            Arc::new({
                let entered = entered.clone();
                let release = release.clone();
                move |m, p| {
                    let entered = entered.clone();
                    let release = release.clone();
                    async move {
                        match m.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.updateConfig" => {
                                entered.cancel();
                                release.cancelled().await;
                                Ok(json!({"ok":true}))
                            }
                            _ => bail!("unexpected RPC {m}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        let node = core.open(id).await?;
        core.incoming(&node.generation, "event.session", json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":{"kind":"status_changed","status":"running","turnId":1}}))?;
        let switch = core.config(id, json!({"approvalMode":"ask"}));
        tokio::pin!(switch);
        tokio::select! { _ = entered.cancelled() => {}, result = &mut switch => panic!("early config {result:?}") };
        let approval = core.callback(
            &node.generation,
            "host.approval.request",
            approval_params(id, "during", "ask_mode"),
        );
        tokio::pin!(approval);
        assert!(futures_util::poll!(&mut approval).is_pending());
        release.cancel();
        switch.await?;
        assert!(futures_util::poll!(&mut approval).is_pending());
        assert_eq!(core.approval_list()[0].id, "during");
        assert!(core.approve(ApprovalDecision {
            approved_by_user: None,
            request_id: "during".into(),
            approved: false,
            reason: None,
            recheck: None
        })?);
        assert_eq!(
            approval.await?,
            json!({"requestId":"during","approved":false})
        );
        drop(peer);
        Ok(())
    }

    #[tokio::test]
    async fn policy_propagates_through_failed_parents_and_respects_each_ssh_floor() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let root = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let root = field(&root, "id")?;
        core.db.server("remote",false,&json!({"name":"r","host":"r","authMethod":"key","username":"u","defaultApprovalMode":"smart"}),false,&defaults())?;
        let remote = core.db.folder(None,&json!({"projectId":project["id"],"alias":"r","locationType":"ssh","sshServerId":"remote","path":"/r"}))?;
        let local = core.db.folder(None,&json!({"projectId":project["id"],"alias":"l","locationType":"local","path":tmp.path()}))?;
        let child = |parent, folder: &Value| -> Result<String> {
            let s = core.db.session(
                &json!({"projectId":project["id"],"scope":"subagent","folderId":folder["id"]}),
                Some(parent),
            )?;
            Ok(field(&s, "id")?.into())
        };
        let remote_id = child(root, &remote)?;
        let leaf_id = child(&remote_id, &local)?;
        let sibling_id = child(root, &local)?;
        let offline = child(&sibling_id, &local)?;
        let (_local, mut calls) = attach(&core, "local");
        let _remote = attach_with(
            &core,
            "remote",
            Arc::new(|m, p| {
                async move {
                    match m.as_str() {
                        "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                        "session.updateConfig"
                            if p["approvalMode"] == "ask" || p.get("approvalMode").is_none() =>
                        {
                            bail!("test config failure")
                        }
                        "session.updateConfig" => Ok(json!({"ok":true})),
                        _ => bail!("unexpected RPC {m}"),
                    }
                }
                .boxed()
            }),
        );
        for id in [root, &remote_id, &leaf_id, &sibling_id] {
            core.open(id).await?;
        }
        let (_, changed) =
            core.save_settings(&json!({"smartApprovalModel":"marisa-custom-test/judge"}))?;
        assert!(changed);
        assert!(
            !core
                .save_settings(&json!({"smartApprovalModel":"marisa-custom-test/judge"}))?
                .1
        );
        let error = core
            .config(root, json!({"approvalMode":"ask"}))
            .await
            .unwrap_err();
        assert!(error.to_string().contains(&remote_id));
        assert!(error.to_string().contains("test config failure"));
        for id in [root, &leaf_id, &sibling_id, &offline] {
            assert_eq!(core.db.get(Sessions, id)?["approvalMode"], "ask");
        }
        core.config(root, json!({"approvalMode":"auto"})).await?;
        for (id, mode) in [
            (root, "auto"),
            (&remote_id, "smart"),
            (&leaf_id, "smart"),
            (&sibling_id, "auto"),
            (&offline, "auto"),
        ] {
            assert_eq!(core.db.get(Sessions, id)?["approvalMode"], mode);
        }
        let mut updates = Vec::new();
        while let Ok((m, p)) = calls.try_recv() {
            if m == "session.updateConfig" {
                assert_eq!(p["smartApprovalModel"], "marisa-custom-test/judge");
                assert!(p.get("customModelGateway").is_some());
                updates.push((p["sessionId"].clone(), p["approvalMode"].clone()));
            }
        }
        assert!(updates.contains(&(json!(leaf_id), json!("ask"))));
        assert!(updates.contains(&(json!(leaf_id), json!("smart"))));
        core.bindings.lock().get_mut(&sibling_id).unwrap().closing = true;
        core.update_settings(&json!({"smartApprovalModel":null}))?;
        core.sync_smart_approval_model().await?;
        let mut synced = Vec::new();
        while let Ok((m, p)) = calls.try_recv() {
            assert_eq!(m, "session.updateConfig");
            assert_eq!(p.get("smartApprovalModel"), Some(&Value::Null));
            assert!(p.get("approvalMode").is_none());
            synced.push(field(&p, "sessionId")?.to_owned());
        }
        assert_eq!(synced.len(), 2);
        assert!(synced.contains(&root.to_string()) && synced.contains(&leaf_id));
        Ok(())
    }

    #[tokio::test]
    async fn restart_waits_for_prompt_admission_and_blocks_runtime_delegation() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"work"}), &ApprovalMode::Ask)?;
        let parent = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let id = field(&parent, "id")?;
        let entering = CancellationToken::new();
        let accept = CancellationToken::new();
        let runtime = attach_with(
            &core,
            "local",
            Arc::new({
                let entering = entering.clone();
                let accept = accept.clone();
                move |method, p| {
                    let entering = entering.clone();
                    let accept = accept.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.prompt" => {
                                entering.cancel();
                                accept.cancelled().await;
                                Ok(json!({"accepted":true}))
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        let prompt = core.prompt(id, "hello", None);
        tokio::pin!(prompt);
        tokio::select! {
            () = entering.cancelled() => {},
            result = &mut prompt => panic!("prompt returned before admission: {result:?}"),
        }
        let pause = core.pause_work_for_update();
        tokio::pin!(pause);
        assert!(futures_util::poll!(&mut pause).is_pending());
        accept.cancel();
        assert!(prompt.await?);
        let _gate = pause.await;
        assert_eq!(core.active_work_count(), 1);
        let result = runtime.request("host.subagent.create", json!({
            "projectId":project["id"], "parentSessionId":id, "folderIdOrAlias":"work", "prompt":"hello"
        })).await;
        assert!(result
            .unwrap_err()
            .to_string()
            .contains("Marisa is installing an update and restarting"));
        assert_eq!(core.db.list(Sessions, None)?.len(), 1);
        Ok(())
    }

    fn import_input(name: &str, host: &str) -> Value {
        json!({
            "name": name, "host": host, "port": 22, "username": " user ", "authMethod": "key",
        })
    }

    #[tokio::test]
    async fn ssh_import_skips_conflicts_and_keeps_processing_after_validation_errors() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        core.save_server(None, import_input(" legacy ", "old.test"))
            .await?;
        let mut negative_port = import_input("negative", "bad.test");
        negative_port["port"] = json!(-1);
        let mut fractional_port = import_input("fractional", "bad.test");
        fractional_port["port"] = json!(22.5);
        let mut non_string_host = import_input("non-string", "bad.test");
        non_string_host["host"] = json!(false);
        let mut invalid_auth = import_input("invalid-auth", "bad.test");
        invalid_auth["authMethod"] = json!("invalid");
        let result = core
            .import_ssh_config_hosts(
                vec![
                    import_input(" legacy", "cannot-replace.test"),
                    import_input(" batch ", " batch.test "),
                    import_input("batch", "cannot-replace.test"),
                    negative_port,
                    fractional_port,
                    non_string_host,
                    invalid_auth,
                    json!(["not an object"]),
                    import_input("recover", "good.test"),
                    import_input("invalid-host", " "),
                ],
                SshImportConflictStrategy::Skip,
                false,
            )
            .await?;

        assert_eq!(result.skipped, ["legacy", "batch"]);
        assert!(result.updated.is_empty());
        assert_eq!(result.created.len(), 2);
        assert_eq!(result.created[0].name, "batch");
        assert_eq!(result.created[0].host, "batch.test");
        assert_eq!(result.created[0].username, "user");
        assert_eq!(result.created[1].host, "good.test");
        assert_eq!(result.errors.len(), 6);
        for (error, name) in result.errors.iter().zip([
            "negative",
            "fractional",
            "non-string",
            "invalid-auth",
            "",
            "invalid-host",
        ]) {
            assert_eq!(error.name, name);
        }
        for error in &result.errors[..2] {
            assert!(error.reason.contains("invalid SSH port"));
        }
        assert!(result.errors[5].reason.contains("empty host"));
        assert_eq!(core.ssh_servers()?[0].host, "old.test");
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_retains_secret_and_policy_when_authentication_is_unchanged() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let saved = core
            .save_server(
                None,
                json!({
                    "name": "server", "host": " OLD.TEST ", "port": 22, "username": " user ",
                    "authMethod": "key", "secret": "stored passphrase", "notes": "keep these notes",
                    "privateKeyPath": "~/.ssh/old_key", "defaultApprovalMode": "ask",
                    "proxyEnabled": true, "proxyBashEnabled": true, "upstreamProxyMode": "custom",
                    "upstreamProxyUrl": "http://proxy.test:8080",
                }),
            )
            .await?;
        let id = field(&saved, "id")?;
        let mut replacement = import_input(" server ", " old.test ");
        replacement["notes"] = json!("   ");
        let result = core
            .import_ssh_config_hosts(
                vec![replacement],
                SshImportConflictStrategy::Overwrite,
                false,
            )
            .await?;

        assert!(result.created.is_empty() && result.skipped.is_empty() && result.errors.is_empty());
        let [server] = result.updated.as_slice() else {
            panic!("expected one update")
        };
        assert_eq!(server.id, id);
        assert_eq!(server.host, "old.test");
        assert_eq!(server.notes, "keep these notes");
        assert_eq!(server.private_key_path.as_deref(), Some("~/.ssh/old_key"));
        assert!(server.has_stored_secret);
        assert_eq!(core.vault.read(id)?.as_deref(), Some("stored passphrase"));
        assert_eq!(server.default_approval_mode, ApprovalMode::Ask);
        assert!(server.proxy_enabled && server.proxy_bash_enabled);
        assert_eq!(server.upstream_proxy_mode, ProxyMode::Custom);
        assert_eq!(
            server.upstream_proxy_url.as_deref(),
            Some("http://proxy.test:8080")
        );
        let mut replacement = import_input("server", "new.test");
        replacement["secret"] = json!("new passphrase");
        let result = core
            .import_ssh_config_hosts(
                vec![replacement],
                SshImportConflictStrategy::Overwrite,
                false,
            )
            .await?;
        assert!(result.errors.is_empty());
        assert!(result.updated[0].has_stored_secret);
        assert_eq!(core.vault.read(id)?.as_deref(), Some("new passphrase"));
        core.vault.set(id, None)?;
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_overwrite_policy_requires_opt_in_for_existing_servers() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let mut original = import_input("server", "old.test");
        original["defaultApprovalMode"] = json!("ask");
        original["proxyEnabled"] = json!(false);
        original["proxyBashEnabled"] = json!(false);
        original["upstreamProxyMode"] = json!("custom");
        original["upstreamProxyUrl"] = json!("http://keep.test:8080");
        let original = core.save_server(None, original).await?;
        let id = field(&original, "id")?;

        let mut replacement = import_input("server", "new.test");
        replacement["defaultApprovalMode"] = json!("auto");
        replacement["proxyEnabled"] = json!(true);
        replacement["proxyBashEnabled"] = json!(true);
        replacement["upstreamProxyMode"] = json!("direct");
        replacement["upstreamProxyUrl"] = Value::Null;
        let mut new_server = replacement.clone();
        new_server["name"] = json!("new-server");
        let result = core
            .import_ssh_config_hosts(
                vec![replacement.clone(), new_server],
                SshImportConflictStrategy::Overwrite,
                false,
            )
            .await?;
        assert!(result.errors.is_empty());
        let [server] = result.updated.as_slice() else {
            panic!("expected one update");
        };
        assert_eq!(server.id, id);
        assert_eq!(server.host, "new.test");
        assert_eq!(server.default_approval_mode, ApprovalMode::Ask);
        assert!(!server.proxy_enabled && !server.proxy_bash_enabled);
        assert_eq!(server.upstream_proxy_mode, ProxyMode::Custom);
        assert_eq!(
            server.upstream_proxy_url.as_deref(),
            Some("http://keep.test:8080")
        );
        assert_eq!(result.created[0].default_approval_mode, ApprovalMode::Auto);
        assert!(result.created[0].proxy_enabled);

        let result = core
            .import_ssh_config_hosts(
                vec![replacement],
                SshImportConflictStrategy::Overwrite,
                true,
            )
            .await?;
        assert!(result.errors.is_empty());
        let [server] = result.updated.as_slice() else {
            panic!("expected one update");
        };
        assert_eq!(server.id, id);
        assert_eq!(server.default_approval_mode, ApprovalMode::Auto);
        assert!(server.proxy_enabled && server.proxy_bash_enabled);
        assert_eq!(server.upstream_proxy_mode, ProxyMode::Direct);
        assert!(server.upstream_proxy_url.is_none());
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_clears_old_secret_on_authentication_changes() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        for (index, (key, changed)) in [
            ("host", json!("new.test")),
            ("username", json!("new-user")),
            ("port", json!(2200)),
            ("authMethod", json!("password")),
            ("privateKeyPath", json!("~/.ssh/new_key")),
            ("privateKeyPath", Value::Null),
            ("secret", Value::Null),
        ]
        .into_iter()
        .enumerate()
        {
            let name = format!("server-{index}");
            let mut original = import_input(&name, "old.test");
            original["secret"] = json!("stored passphrase");
            original["privateKeyPath"] = json!("~/.ssh/old_key");
            let saved = core.save_server(None, original).await?;
            let id = field(&saved, "id")?;
            let (remote, _) = attach(&core, id);
            core.server_state(id, json!({"status":"connected"}))?;

            let mut replacement = import_input(&name, "old.test");
            replacement[key] = changed.clone();
            let result = core
                .import_ssh_config_hosts(
                    vec![replacement],
                    SshImportConflictStrategy::Overwrite,
                    false,
                )
                .await?;

            assert!(result.errors.is_empty(), "{key}: {:?}", result.errors);
            let [server] = result.updated.as_slice() else {
                panic!("expected one update")
            };
            assert_eq!(server.id, id);
            assert_eq!(server.status, ServerStatus::Disconnected);
            assert!(!server.has_stored_secret, "{key}: {changed}");
            assert_eq!(core.vault.read(id)?, None);
            let row = core.db.get(Servers, id)?;
            assert_eq!(row["hasStoredSecret"], false);
            if key != "secret" {
                assert_eq!(row[key], changed);
            }
            assert!(!core.nodes.lock().contains_key(id));
            tokio::time::timeout(Duration::from_secs(2), remote.closed().cancelled()).await?;
        }
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_validates_effective_custom_proxy_and_clears_urls() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let mut ids = Vec::new();
        for name in ["null-url", "system-mode", "invalid-update"] {
            let mut input = import_input(name, "old.test");
            input["upstreamProxyMode"] = json!("custom");
            input["upstreamProxyUrl"] = json!("http://proxy.test:8080");
            let saved = core.save_server(None, input).await?;
            ids.push(field(&saved, "id")?.to_owned());
        }
        let mut clear_url = import_input("null-url", "old.test");
        clear_url["proxyEnabled"] = json!(false);
        clear_url["upstreamProxyUrl"] = Value::Null;
        let mut system = import_input("system-mode", "old.test");
        system["upstreamProxyMode"] = json!("system");
        let mut invalid_update = import_input("invalid-update", "old.test");
        invalid_update["upstreamProxyUrl"] = Value::Null;
        let mut invalid_create = import_input("invalid-create", "new.test");
        invalid_create["upstreamProxyMode"] = json!("custom");
        invalid_create["upstreamProxyUrl"] = json!("https://proxy.test");
        let result = core
            .import_ssh_config_hosts(
                vec![
                    clear_url,
                    system,
                    invalid_update,
                    invalid_create,
                    import_input("valid", "new.test"),
                ],
                SshImportConflictStrategy::Overwrite,
                true,
            )
            .await?;

        assert_eq!(result.created.len(), 1);
        assert_eq!(result.updated.len(), 2);
        assert_eq!(result.errors.len(), 2);
        assert!(result.errors[0]
            .reason
            .contains("custom proxy URL required"));
        assert!(result.errors[1]
            .reason
            .contains("expected HTTP upstream proxy URL"));
        for id in &ids[..2] {
            assert!(core.db.get(Servers, id)?["upstreamProxyUrl"].is_null());
        }
        assert_eq!(
            core.db.get(Servers, &ids[2])?["upstreamProxyUrl"],
            "http://proxy.test:8080"
        );
        core.update_settings(&json!({"defaultUpstreamProxyMode":"custom"}))?;
        let result = core
            .import_ssh_config_hosts(
                vec![import_input("missing-default-url", "new.test")],
                SshImportConflictStrategy::Overwrite,
                false,
            )
            .await?;
        assert!(result.created.is_empty());
        assert!(result.errors[0]
            .reason
            .contains("custom proxy URL required"));
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_rejects_ambiguous_and_concurrently_renamed_targets() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        for name in ["duplicate", " duplicate "] {
            core.save_server(None, import_input(name, "unchanged.test"))
                .await?;
        }
        let original = core
            .save_server(None, import_input("renamed", "old.test"))
            .await?;
        let id = field(&original, "id")?;
        let lock = core.lock(format!("node/{id}"));
        let guard = lock.lock().await;
        let import = core.import_ssh_config_hosts(
            vec![
                import_input("duplicate", "wrong.test"),
                import_input("renamed", "wrong.test"),
            ],
            SshImportConflictStrategy::Overwrite,
            false,
        );
        tokio::pin!(import);
        assert!(futures_util::poll!(&mut import).is_pending());
        core.db
            .server(id, true, &json!({"name": "new-name"}), false, &defaults())?;
        drop(guard);
        let result = import.await?;

        assert!(result.updated.is_empty() && result.created.is_empty());
        assert_eq!(result.errors.len(), 2);
        assert!(result.errors[0].reason.contains("ambiguous duplicate"));
        assert!(result.errors[1].reason.contains("was renamed"));
        assert_eq!(core.db.get(Servers, id)?["host"], "old.test");
        assert_eq!(core.db.get(Servers, id)?["name"], "new-name");
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_overwrite_rejects_duplicate_created_while_waiting_for_target() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let target = core
            .save_server(None, import_input("server", "original.test"))
            .await?;
        let id = field(&target, "id")?;
        let lock = core.lock(format!("node/{id}"));
        let guard = lock.lock().await;
        let mut replacement = import_input("server", "wrong.test");
        replacement["secret"] = json!("uncommitted secret");
        let import = core.import_ssh_config_hosts(
            vec![replacement],
            SshImportConflictStrategy::Overwrite,
            false,
        );
        tokio::pin!(import);
        assert!(futures_util::poll!(&mut import).is_pending());
        let duplicate = core
            .save_server(None, import_input(" server ", "duplicate.test"))
            .await?;
        drop(guard);
        let result = import.await?;

        assert!(result.updated.is_empty() && result.created.is_empty());
        assert_eq!(result.errors.len(), 1);
        assert_eq!(
            result.errors[0].reason,
            "ambiguous duplicate SSH server name; cannot overwrite"
        );
        assert_eq!(core.db.get(Servers, id)?, target);
        assert_eq!(core.vault.read(id)?, None);
        assert_eq!(core.db.get(Servers, field(&duplicate, "id")?)?, duplicate);
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_create_and_rename_enforce_uniqueness_under_lock_and_ignore_malformed_policy_on_opt_out(
    ) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        // 1. Overwrite with overwrite_policy = false ignores malformed policy fields.
        let existing = core
            .save_server(
                None,
                json!({
                    "name": "policy-opt-out",
                    "host": "old.test",
                    "port": 22,
                    "username": "user",
                    "authMethod": "key",
                    "defaultApprovalMode": "ask",
                    "proxyEnabled": false,
                }),
            )
            .await?;
        let mut overwrite_row = import_input("policy-opt-out", "new.test");
        overwrite_row["defaultApprovalMode"] = json!("bogus-mode");
        overwrite_row["upstreamProxyMode"] = Value::Null;
        let res = core
            .import_ssh_config_hosts(
                vec![overwrite_row],
                SshImportConflictStrategy::Overwrite,
                false,
            )
            .await?;
        assert!(res.errors.is_empty(), "{:?}", res.errors);
        assert_eq!(res.updated.len(), 1);
        assert_eq!(res.updated[0].id, field(&existing, "id")?);
        assert_eq!(res.updated[0].host, "new.test");
        assert_eq!(res.updated[0].default_approval_mode, ApprovalMode::Ask);
        assert!(!res.updated[0].proxy_enabled);

        // 2. Create/Rename recheck uniqueness inside credentials_gate:
        // Simulate a concurrent save claiming "raced" and "raced (2)" before persist_server runs.
        core.save_server(None, import_input("raced", "manual.test"))
            .await?;
        core.save_server(None, import_input("raced (2)", "manual2.test"))
            .await?;
        let settings = core.settings.lock().clone();
        // Skip race -> Skipped instead of duplicate row
        let skipped = core.persist_server(
            &db::id(),
            None,
            ssh_import_patch(import_input("raced", "import.test"), false)?,
            &settings,
            Some(ImportCheck::Create {
                base_name: "raced",
                strategy: SshImportConflictStrategy::Skip,
            }),
        )?;
        assert!(matches!(skipped, PersistResult::Skipped));
        // Overwrite-create race -> error instead of duplicate row
        let overwrite_race = core.persist_server(
            &db::id(),
            None,
            ssh_import_patch(import_input("raced", "import.test"), false)?,
            &settings,
            Some(ImportCheck::Create {
                base_name: "raced",
                strategy: SshImportConflictStrategy::Overwrite,
            }),
        );
        assert!(overwrite_race.is_err());
        // Rename race -> atomically chooses "raced (3)" under credentials_gate
        let PersistResult::Saved(renamed, _) = core.persist_server(
            &db::id(),
            None,
            ssh_import_patch(import_input("raced", "import.test"), false)?,
            &settings,
            Some(ImportCheck::Create {
                base_name: "raced",
                strategy: SshImportConflictStrategy::Rename,
            }),
        )?
        else {
            panic!("expected renamed create")
        };
        assert_eq!(renamed["name"], "raced (3)");
        Ok(())
    }

    #[tokio::test]
    async fn ssh_import_renames_conflicts_with_the_first_available_suffix() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        core.save_server(None, import_input("base (2)", "reserved.test"))
            .await?;
        core.save_server(None, import_input("base (4)", "reserved.test"))
            .await?;
        let result = core
            .import_ssh_config_hosts(
                vec![
                    import_input("base", "first.test"),
                    import_input(" base ", "second.test"),
                    import_input("base", "third.test"),
                ],
                SshImportConflictStrategy::Rename,
                false,
            )
            .await?;
        assert!(result.updated.is_empty() && result.skipped.is_empty() && result.errors.is_empty());
        assert_eq!(
            result
                .created
                .iter()
                .map(|server| server.name.as_str())
                .collect::<Vec<_>>(),
            ["base", "base (3)", "base (5)",]
        );
        assert_eq!(result.created[1].host, "second.test");
        assert_eq!(core.ssh_servers()?.len(), 5);
        Ok(())
    }

    #[tokio::test]
    async fn nested_agents_bubble_events_and_support_full_turn_lifecycle() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(12), nested_agent_lifecycle()).await?
    }

    fn remote_child_fixture(core: &Core) -> Result<Value> {
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Auto)?;
        core.db.server(
            "remote",
            false,
            &json!({"name":"R","host":"localhost","username":"fixture","authMethod":"key"}),
            false,
            &defaults(),
        )?;
        core.db.folder(None, &json!({"projectId":project["id"],"alias":"work","locationType":"ssh","sshServerId":"remote","path":"/work"}))?;
        core.db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)
    }

    #[tokio::test]
    async fn starting_children_return_before_ssh_and_cancel_without_sending_prompts() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let parent = remote_child_fixture(&core)?;
        let (_peer, mut calls) = attach(&core, "remote");
        // Keep SSH startup blocked through create, pause, resume, abort and delete.
        let node = core.lock("node/remote".into());
        let _blocked = node.lock().await;
        tokio::time::timeout(Duration::from_secs(3), async {
            let created = core
                .subagent(
                    &parent,
                    "create",
                    &json!({"prompt":"go","folderIdOrAlias":"work"}),
                )
                .await?;
            let id = field(&created, "subSessionId")?;
            assert_eq!(created["status"], "starting");
            assert_eq!(created["subSession"]["status"], "starting");
            assert_eq!(core.pause_subagent(id).await?["status"], "paused");
            let resume = json!({"subSessionId":id,"model":"new/model"});
            let resumed = core.subagent(&parent, "resume", &resume).await?;
            assert_eq!(resumed["status"], "starting");
            assert!(core.abort(id).await?);
            assert_eq!(core.db.get(Sessions, id)?["status"], "error");
            let resumed = core.subagent(&parent, "resume", &resume).await?;
            assert_eq!(resumed["subSessionId"], id);
            assert!(core.delete_session(id).await?.deleted);
            assert!(core.db.get(Sessions, id).is_err());
            assert!(core.turns.lock().is_empty());
            assert_eq!(core.active_work_count(), 0);
            assert!(calls.try_recv().is_err());
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn update_probe_waits_for_an_admitted_child_to_reach_prompt_acceptance() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let parent = remote_child_fixture(&core)?;
        let entered = CancellationToken::new();
        let accept = CancellationToken::new();
        let _peer = attach_with(
            &core,
            "remote",
            Arc::new({
                let entered = entered.clone();
                let accept = accept.clone();
                move |m, p| {
                    let entered = entered.clone();
                    let accept = accept.clone();
                    async move {
                        match m.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.prompt" => {
                                entered.cancel();
                                accept.cancelled().await;
                                Ok(json!({"accepted":true}))
                            }
                            "session.abort" => Ok(json!({"aborted":true})),
                            _ => bail!("unexpected {m}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        tokio::time::timeout(Duration::from_secs(3), async {
            let node = core.lock("node/remote".into());
            let blocked = node.lock().await;
            let child = core
                .subagent(
                    &parent,
                    "create",
                    &json!({"prompt":"go","folderIdOrAlias":"work"}),
                )
                .await?;
            let id = field(&child, "subSessionId")?;
            let probe = core.pause_work_for_update();
            tokio::pin!(probe);
            assert!(futures_util::poll!(&mut probe).is_pending());
            drop(blocked);
            entered.cancelled().await;
            assert!(futures_util::poll!(&mut probe).is_pending());
            accept.cancel();
            let update = probe.await;
            assert_eq!(core.active_work_count(), 1);
            assert_eq!(core.db.get(Sessions, id)?["status"], "running");
            drop(update); // The installer declined while work was active.
            assert!(core.abort(id).await?);
            Ok(())
        })
        .await?
    }

    #[tokio::test]
    async fn failed_pause_replays_settlement_and_wakes_waiting_parent() -> Result<()> {
        for terminal in ["idle", "closed", "error"] {
            failed_pause_with_status(terminal).await?;
        }
        Ok(())
    }

    async fn failed_pause_with_status(terminal: &str) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let parent = remote_child_fixture(&core)?;
        let (prompts, mut prompted) = mpsc::unbounded_channel();
        let aborting = CancellationToken::new();
        let fail = CancellationToken::new();
        let _peer = attach_with(
            &core,
            "remote",
            Arc::new({
                let aborting = aborting.clone();
                let fail = fail.clone();
                move |m, p| {
                    let prompts = prompts.clone();
                    let aborting = aborting.clone();
                    let fail = fail.clone();
                    async move {
                        match m.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.prompt" => {
                                prompts.send(field(&p, "sessionId")?.to_owned())?;
                                Ok(json!({"accepted":true}))
                            }
                            "session.abort" => {
                                aborting.cancel();
                                fail.cancelled().await;
                                bail!("abort failed");
                            }
                            _ => bail!("unexpected {m}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        tokio::time::timeout(Duration::from_secs(3), async {
            let waiting = tokio::spawn({
                let core = core.clone();
                async move {
                    core.subagent(
                        &parent,
                        "create",
                        &json!({"prompt":"go","folderIdOrAlias":"work","wait":true}),
                    )
                    .await
                }
            });
            let id = prompted.recv().await.context("no prompt")?;
            let pause = tokio::spawn({
                let core = core.clone();
                let id = id.clone();
                async move { core.pause_subagent(&id).await }
            });
            aborting.cancelled().await;
            let gen = core.bindings.lock()[&id].generation.clone();
            for payload in [
                json!({"kind":"message_start","messageId":"m","role":"assistant"}),
                json!({"kind":"message_end","messageId":"m","text":"done"}),
                json!({"kind":"agent_end"}),
                json!({"kind":"status_changed","status":terminal}),
            ] {
                core.incoming(
                    &gen,
                    "event.session",
                    json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":payload}),
                )?;
            }
            assert!(!waiting.is_finished());
            fail.cancel();
            assert!(pause
                .await?
                .unwrap_err()
                .to_string()
                .contains("abort failed"));
            let result = waiting.await??;
            if terminal == "idle" {
                assert_eq!(result["summary"], "done");
            }
            assert_eq!(result["isError"], terminal != "idle");
            assert_eq!(result["status"], terminal);
            assert_eq!(result["paused"], false);
            assert_eq!(core.db.get(Sessions, &id)?["status"], terminal);
            assert_eq!(core.active_work_count(), 0);
            Ok(())
        })
        .await?
    }

    async fn nested_agent_lifecycle() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (events, mut ui) = mpsc::unbounded_channel();
        let core = Core::new(
            tmp.path().join("core"),
            tmp.path().into(),
            Arc::new(move |name, p| Ok(events.send((name.to_string(), p))?)),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Ask)?;
        let project = field(&project, "id")?;
        let folder = core.db.folder(
            None,
            &json!({"projectId":project,"alias":"work","locationType":"local","path":tmp.path()}),
        )?;
        let other_folder = core.db.folder(None,&json!({"projectId":project,"alias":"other","locationType":"local","path":tmp.path().join("other")}))?;
        let root = core.db.session(
            &json!({"projectId":project,"scope":"folder","folderId":folder["id"]}),
            None,
        )?;
        let root = field(&root, "id")?;
        let (peer, mut calls) = attach(&core, "local");
        core.open(root).await?;
        let mut parent = root.to_owned();
        let mut ids = vec![];
        for depth in 1..=3 {
            let mut params = json!({"projectId":project,"parentSessionId":parent,"prompt":"work","title":"Nested","model":"chosen/model","thinkingLevel":"high"});
            if depth == 2 {
                params["folderIdOrAlias"] = json!("other");
            }
            let r = peer.request("host.subagent.create", params).await?;
            let child = &r["subSession"];
            assert_eq!(r["status"], "starting");
            let mut ready = core.turns.lock()[field(child, "id")?].ready.clone();
            ready.wait_for(|ready| *ready).await?;
            assert_eq!(child["parentSessionId"], parent);
            assert_eq!(child["model"], "chosen/model");
            assert_eq!(
                child["folderId"],
                if depth == 1 {
                    &folder["id"]
                } else {
                    &other_folder["id"]
                }
                .clone()
            );
            parent = field(child, "id")?.to_owned();
            ids.push(parent.clone());
        }
        let leaf = &parent;
        let target = json!({"projectId":project,"parentSessionId":root,"subSessionId":leaf});
        assert!(peer
            .request(
                "host.subagent.create",
                json!({"projectId":project,"parentSessionId":leaf,"prompt":"too deep"})
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("depth"));
        assert!(peer
            .request("host.subagent.resume", target.clone())
            .await
            .is_err());
        let sibling = core
            .db
            .session(&json!({"projectId":project,"scope":"project"}), None)?;
        core.open(field(&sibling, "id")?).await?;
        assert!(peer
            .request(
                "host.subagent.read",
                json!({"projectId":project,"parentSessionId":sibling["id"],"subSessionId":leaf})
            )
            .await
            .is_err());
        let generation = core.bindings.lock()[leaf].generation.clone();
        let event = |payload: Value| json!({"sessionId":leaf,"rootSessionId":"forged","timestamp":"now","payload":payload});
        core.incoming(
            &generation,
            "event.session",
            event(json!({"kind":"status_changed","status":"running","turnId":1})),
        )?;
        let state = json!({"tasks":[{"id":1,"subject":"A","status":"pending"}],"nextId":2});
        let history = [
            json!({"type":"custom","customType":"rpiv-todo-state","data":state}),
            json!({"type":"message","id":"a","timestamp":"2026-01-02T03:04:05Z","message":{"role":"assistant","content":"progress","usage":{"input":2,"output":3}}}),
        ];
        core.incoming(
            &generation,
            "event.jsonlAppend",
            json!({"sessionId":leaf,"lines":history.map(|e| e.to_string())}),
        )?;
        core.incoming(
            &generation,
            "event.session",
            event(json!({"kind":"todo_updated","tasks":state["tasks"],"nextId":2})),
        )?;
        let read = peer.request("host.subagent.read", target.clone()).await?;
        assert_eq!(read["todos"], state);
        assert_eq!(read["messages"][0]["text"], "progress");
        assert_eq!(read["folderAlias"], "other");
        for ancestor in [root, &ids[0], &ids[1]] {
            assert_eq!(
                core.db
                    .session_token_stats(ancestor)?
                    .subagent_response_count,
                1
            );
        }
        let list = peer
            .request(
                "host.subagent.list",
                json!({"projectId":project,"parentSessionId":root}),
            )
            .await?;
        assert_eq!(list["subagents"][2]["depth"], 3);
        assert_eq!(list["subagents"][2]["latestSummary"], "progress");

        let mut token_event = false;
        while let Some((name, v)) = ui.recv().await {
            if name == "marisa://token-usage-updated" {
                assert_eq!(v["rootSessionId"], root);
                token_event = true;
            }
            if v["payload"]["kind"] == "todo_updated" {
                assert_eq!(v["rootSessionId"], root);
                break;
            }
        }
        assert!(token_event);
        let approval = json!({"turnId":1,"request":{"id":"approval","sessionId":leaf,"rootSessionId":"foreign","toolCallId":"tc","toolName":"edit","args":{},"intent":"Update the sample file.",
            "cwd":"/","nodeHost":"forged","source":"ask_mode","createdAt":"now"}});
        let ask = |rid: &str| {
            json!({"turnId":if rid == "third" {2} else {1},"request":{"id":rid,"sessionId":leaf,"rootSessionId":"foreign","toolCallId":"tc","cwd":"/",
            "nodeHost":"forged","sessionTitle":"forged","folderAlias":"forged","createdAt":"now","questions":[{"question":"Go?","header":"Go","options":[{"label":"Yes","description":"Proceed"},{"label":"No","description":"Stop"}]}]}})
        };
        let approval_wait = tokio::spawn({
            let peer = peer.clone();
            async move { peer.request("host.approval.request", approval).await }
        });
        while let Some((name, v)) = ui.recv().await {
            if name == "marisa://approval-required" {
                assert_eq!(v["rootSessionId"], root);
                assert_eq!(v["intent"], "Update the sample file.");
                break;
            }
        }
        assert!(core.approve(ApprovalDecision {
            approved_by_user: None,
            recheck: None,
            request_id: "approval".into(),
            approved: true,
            reason: None
        })?);
        assert_eq!(approval_wait.await??["approved"], true);

        for (rid, action) in [("first", "answer"), ("second", "pause"), ("third", "abort")] {
            let params = ask(rid);
            let waiter = tokio::spawn({
                let peer = peer.clone();
                async move { peer.request("host.question.request", params).await }
            });
            while let Some((name, v)) = ui.recv().await {
                if name == "marisa://question-required" {
                    assert_eq!(v["rootSessionId"], root);
                    assert_eq!(v["nodeHost"], "local");
                    assert_eq!(v["folderAlias"], "other");
                    assert_eq!(v["sessionTitle"], "Nested");
                    break;
                }
            }
            assert_eq!(core.question_list().len(), 1);
            assert_eq!(core.db.get(Sessions, leaf)?["status"], "waiting_input");
            assert!(!waiter.is_finished());
            if action == "answer" {
                let response: AskUserQuestionResponse = serde_json::from_value(
                    json!({"requestId":rid,"cancelled":false,"answers":[{"questionIndex":0,"kind":"custom","question":"Go?","answer":"Yes!"}]}),
                )?;
                assert!(core.respond_question(response.clone())?);
                assert!(!core.respond_question(response)?);
                assert_eq!(waiter.await??["answers"][0]["answer"], "Yes!");
            } else if action == "pause" {
                assert_eq!(
                    peer.request("host.subagent.pause", target.clone()).await?["paused"],
                    true
                );
                assert_eq!(waiter.await??["cancelled"], true);
                core.incoming(
                    &generation,
                    "event.session",
                    event(json!({"kind":"status_changed","status":"idle"})),
                )?;
                assert_eq!(core.pause_subagent(leaf).await?["status"], "paused");
                assert!(!core.bindings.lock()[leaf].busy);
                assert!(core
                    .steer_subagent(leaf, "hello")
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("resume"));
                let mut resume = target.clone();
                resume["model"] = json!("other/model");
                resume["thinkingLevel"] = json!("low");
                let resumed = peer.request("host.subagent.resume", resume).await?;
                assert_eq!(resumed["status"], "starting");
                let mut steer = target.clone();
                steer["prompt"] = json!("Adjust");
                assert_eq!(
                    peer.request("host.subagent.steer", steer).await?["accepted"],
                    true
                );
                core.incoming(
                    &generation,
                    "event.session",
                    event(json!({"kind":"status_changed","status":"running","turnId":2})),
                )?;
                let configured = core.db.get(Sessions, leaf)?;
                assert_eq!(configured["model"], "other/model");
                assert_eq!(configured["thinkingLevel"], "low");
            } else {
                assert!(core.abort(root).await?);
                assert_eq!(waiter.await??["cancelled"], true);
            }
            assert!(core.question_list().is_empty());
        }
        let mut aborted = HashSet::new();
        let mut default_resume = false;
        let mut steered = false;
        while let Ok((method, p)) = calls.try_recv() {
            if method == "session.open" && p["session"]["scope"] == "subagent" {
                assert_eq!(p["rootSessionId"], root);
            }
            if method == "session.abort" {
                aborted.insert(field(&p, "sessionId")?.to_owned());
            }
            if method == "session.prompt" && p["text"] == "Continue from where you paused." {
                default_resume = true;
            }
            if method == "session.steer" && p["text"] == "Adjust" {
                steered = true;
            }
        }
        assert!(
            default_resume
                && steered
                && aborted.contains(root)
                && ids.iter().all(|id| aborted.contains(id))
        );
        // A synchronous resume from a higher ancestor waits for the final turn.
        let settled = core.lock(format!("turn/{leaf}"));
        drop(settled.lock().await);
        let mut resume = target.clone();
        resume["prompt"] = json!("finish");
        resume["wait"] = json!(true);
        let completion = tokio::spawn({
            let peer = peer.clone();
            async move { peer.request("host.subagent.resume", resume).await }
        });
        loop {
            let (method, p) = calls.recv().await.context("call stream closed")?;
            if method == "session.prompt" && p["text"] == "finish" {
                break;
            }
        }
        assert!(!completion.is_finished());
        for payload in [
            json!({"kind":"message_start","messageId":"final","role":"assistant"}),
            json!({"kind":"message_end","messageId":"final","text":"finished"}),
            json!({"kind":"agent_end"}),
            json!({"kind":"status_changed","status":"idle"}),
        ] {
            core.incoming(&generation, "event.session", event(payload))?;
        }
        let finished = completion.await??;
        assert_eq!(finished["summary"], "finished");
        assert_eq!(finished["status"], "idle");
        for forged in [
            json!({"kind":"question_resolved","requestId":"fake","cancelled":true,"answers":[]}),
            json!({"kind":"question_required","request":ask("fake")["request"]}),
            json!({"kind":"subagent_spawned","subSession":finished["subSession"],"folderAlias":"other","prompt":"fake"}),
            json!({"kind":"subagent_updated","subSession":finished["subSession"],"folderAlias":"other"}),
            json!({"kind":"subagent_completed","subSessionId":leaf,"summary":"fake","folderAlias":"other","isError":false}),
        ] {
            assert!(core
                .incoming(&generation, "event.session", event(forged))
                .unwrap_err()
                .to_string()
                .contains("host-owned event"));
        }
        assert!(core.delete_session(root).await?.deleted);
        for id in &ids {
            assert!(core.db.get(Sessions, id).is_err());
            assert!(core.history.lines(id)?.is_empty());
        }
        assert!(core.db.get(Sessions, field(&sibling, "id")?).is_ok());
        Ok(())
    }
    async fn exercise() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (tx, mut ui) = mpsc::unbounded_channel();
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(move |name, p| {
                tx.send((name.to_string(), p))?;
                Ok(())
            }),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Auto)?;
        let project = field(&project, "id")?;
        core.db.server(
            "remote",
            false,
            &json!({"name":"R","host":"127.0.0.1","authMethod":"key","username":"user","defaultApprovalMode":"ask"}),
            false,
            &defaults(),
        )?;
        core.db.folder(None,&json!({"projectId":project,"alias":"backend","locationType":"ssh","sshServerId":"remote","path":"/app"}))?;
        let (local, mut local_calls) = attach(&core, "local");
        let (remote, mut remote_calls) = attach(&core, "remote");
        let parent = core
            .db
            .session(&json!({"projectId":project,"scope":"project"}), None)?;
        let pid = field(&parent, "id")?;
        assert_eq!(parent["approvalMode"], "auto");
        core.open(pid).await?;
        let (_, open) = local_calls.recv().await.unwrap();
        assert_eq!(open["rootSessionId"], pid);
        assert!(open["cwd"].is_null());
        let delegate=local.request("host.subagent.create",json!({"projectId":project,"parentSessionId":pid,"folderIdOrAlias":"backend","prompt":"Review tests","wait":true}));
        let run = async {
            let (m, p) = remote_calls.recv().await.unwrap();
            assert_eq!(m, "session.open");
            assert_eq!(p["cwd"], "/app");
            assert_eq!(p["session"]["nodeHost"], "remote");
            assert_eq!(p["session"]["approvalMode"], "ask");
            assert_eq!(p["rootSessionId"], pid);
            let sid = p["session"]["id"].as_str().unwrap();
            let e = |p: Value| json!({"sessionId":sid,"rootSessionId":"untrusted","timestamp":"now","payload":p});
            let (m, _) = remote_calls.recv().await.unwrap();
            assert_eq!(m, "session.prompt");
            let a = json!({
                "id": "approval",
                "sessionId": sid,
                "rootSessionId": "foreign",
                "toolCallId": "tool",
                "toolName": "edit",
                "args": {},
                "cwd": "/app",
                "nodeHost": "spoof",
                "source": "ask_mode",
                "riskSummary": null,
                "createdAt": "now",
            });
            remote
                .notify(
                    "event.session",
                    e(json!({"kind":"status_changed","status":"running","turnId":1})),
                )
                .await?;
            let approval = remote.request("host.approval.request", json!({"turnId":1,"request":a}));
            let respond = async {
                loop {
                    let (name, v) = ui.recv().await.unwrap();
                    if name == "marisa://approval-required" {
                        assert_eq!(v["rootSessionId"], pid);
                        assert_eq!(v["nodeHost"], "remote");
                        break;
                    }
                }
                assert_eq!(core.approval_list().len(), 1);
                // The delegated turn, busy binding and approval all belong to the same child.
                assert_eq!(core.active_work_count(), 1);
                core.approve(ApprovalDecision {
                    approved_by_user: None,
                    recheck: None,
                    request_id: "approval".into(),
                    approved: true,
                    reason: None,
                })
            };
            let (decision, res) = tokio::join!(approval, respond);
            assert!(res?);
            assert_eq!(decision?["approved"], true);
            assert!(core.approval_list().is_empty());
            // The monitor still sees a running child while Pi has already closed its queue.
            assert!(core
                .prompt(sid, "late follow-up", Some("followUp"))
                .await
                .unwrap_err()
                .to_string()
                .contains("resume"));
            let (method, _) = remote_calls.recv().await.unwrap();
            assert_eq!(method, "session.followUp");
            assert!(core.prompt(sid, "fresh", None).await.is_err());
            let line=json!({"type":"message","id":"a","timestamp":"now","message":{"role":"assistant","content":"Tests pass"}}).to_string();
            remote
                .notify("event.jsonlAppend", json!({"sessionId":sid,"lines":[line]}))
                .await?;
            for payload in [
                json!({"kind":"status_changed","status":"running","turnId":1}),
                json!({"kind":"message_start","messageId":"a","role":"assistant"}),
                json!({"kind":"message_end","messageId":"a","text":"Tests pass"}),
                json!({"kind":"agent_end"}),
                json!({"kind":"status_changed","status":"idle"}),
            ] {
                remote.notify("event.session", e(payload)).await?
            }
            Ok::<_, anyhow::Error>(sid.to_string())
        };
        let (result, id) = tokio::join!(delegate, run);
        let id = id?;
        let result = result?;
        assert_eq!(result["subSessionId"], id);
        assert_eq!(result["summary"], "Tests pass");
        assert_eq!(result["folderAlias"], "backend");
        assert_eq!(result["isError"], false);
        assert_eq!(result["status"], "idle");
        let generation = core.bindings.lock()[&id].generation.clone();
        core.incoming(
            &generation,
            "event.session",
            json!({"sessionId":id,"rootSessionId":pid,
            "timestamp":"now","payload":{"kind":"status_changed","status":"idle"}}),
        )?;
        assert!(!core.bindings.lock()[&id].busy);
        for mode in ["steer", "followUp"] {
            assert!(core
                .prompt(&id, "late", Some(mode))
                .await
                .unwrap_err()
                .to_string()
                .contains("resume"));
        }
        assert!(remote_calls.try_recv().is_err());
        let config = core.config(&id, json!({"approvalMode":"auto"})).await?;
        assert_eq!(config["approvalMode"], "ask");
        let (method, config_rpc) = remote_calls.recv().await.unwrap();
        assert_eq!(method, "session.updateConfig");
        assert_eq!(config_rpc["approvalMode"], "ask");
        let read = local
            .request(
                "host.subagent.read",
                json!({"projectId":project,"parentSessionId":pid,"subSessionId":id}),
            )
            .await?;
        assert_eq!(read["messages"][0]["text"], "Tests pass");
        assert!(remote
            .request(
                "host.subagent.read",
                json!({"projectId":project,"parentSessionId":pid,"subSessionId":id})
            )
            .await
            .is_err());
        assert!(remote
            .request(
                "host.memory.read",
                json!({"projectId":"unbound","path":"MEMORY.md"})
            )
            .await
            .is_err());
        assert!(core.delete_session(pid).await?.deleted);
        assert!(core.db.list(Sessions, Some(project))?.is_empty());
        core.shutdown().await;
        Ok(())
    }
    async fn abort_during_delegation() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (events, mut ui) = mpsc::unbounded_channel();
        let core = Core::new(
            tmp.path().join("core"),
            tmp.path().into(),
            Arc::new(move |_, v| Ok(events.send(v)?)),
        )?;
        let proj = core
            .db
            .project(None, &json!({"name":"P"}), &ApprovalMode::Auto)?;
        let project = field(&proj, "id")?;
        let f = core.db.folder(
            None,
            &json!({"projectId":project,"alias":"work","locationType":"local","path":tmp.path().join("work")}),
        )?;
        let p = core
            .db
            .session(&json!({"projectId":project,"scope":"project"}), None)?;
        let parent = field(&p, "id")?;
        let child_input = json!({"projectId":project,"scope":"subagent","folderId":f["id"]});
        let a = core.db.session(&child_input, Some(parent))?;
        let b = core.db.session(&child_input, Some(parent))?;
        let failing = field(&a, "id")?.to_owned();
        let queued = field(&b, "id")?;
        let (calls, mut aborts) = mpsc::unbounded_channel();
        let finish = CancellationToken::new();
        let runtime = attach_with(
            &core,
            "local",
            Arc::new({
                let failing = failing.clone();
                let finish = finish.clone();
                move |method, p| {
                    let calls = calls.clone();
                    let failing = failing.clone();
                    let finish = finish.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.abort" => {
                                let id = field(&p, "sessionId")?;
                                calls.send(id.to_owned())?;
                                ensure!(id != failing, "fixture child error");
                                finish.cancelled().await;
                                Ok(json!({"aborted":true}))
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        for id in [parent, failing.as_str(), queued] {
            core.open(id).await?;
        }
        let lock = core.lock(format!("prompt/{queued}"));
        let hold = lock.lock().await;
        let params = json!({"projectId":project,"parentSessionId":parent,"subSessionId":queued,"folderIdOrAlias":"work","prompt":"queued","wait":true});
        let waiting = tokio::spawn({
            let agent = runtime.clone();
            let params = params.clone();
            async move { agent.request("host.subagent.resume", params).await }
        });
        while ui.recv().await.context("events closed")?["payload"]["kind"] != "subagent_updated" {}
        let abort = tokio::spawn({
            let core = core.clone();
            let parent = parent.to_owned();
            async move { core.abort(&parent).await }
        });
        let first = aborts.recv().await.context("missing abort")?;
        let denied = runtime
            .request("host.subagent.resume", params)
            .await
            .unwrap_err();
        assert!(denied.to_string().contains("aborting"));
        let cancelled = waiting.await??;
        assert_eq!(cancelled["isError"], true);
        assert!(cancelled["summary"].as_str().unwrap().contains("aborted"));
        drop(hold);
        let mut called = vec![
            first,
            aborts.recv().await.unwrap(),
            aborts.recv().await.unwrap(),
        ];
        called.sort();
        let mut expected = vec![parent.to_owned(), failing.clone(), queued.to_owned()];
        expected.sort();
        assert_eq!(called, expected);
        finish.cancel();
        let errors = abort.await?.unwrap_err().to_string();
        assert!(errors.contains(&failing) && errors.contains("fixture child error"));
        assert!(core.aborting.lock().is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn parent_abort_rejects_delegations_and_attempts_every_session() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(5), abort_during_delegation()).await?
    }

    #[tokio::test]
    async fn retry_attempts_report_only_the_final_reply_or_error() -> Result<()> {
        for (retry, terminal, summary) in [
            (false, "idle", "provider failed"),
            (false, "error", "provider failed"),
            (true, "idle", "recovered answer"),
            (true, "idle", ""),
            (true, "error", "retry quota exceeded"),
        ] {
            let tmp = tempfile::tempdir()?;
            let core = Core::new(
                tmp.path().into(),
                tmp.path().into(),
                Arc::new(|_, _| Ok(())),
            )?;
            let parent = remote_child_fixture(&core)?;
            let (peer, mut calls) = attach(&core, "remote");
            let params = json!({"prompt":"go","folderIdOrAlias":"work","wait":true});
            let delegation = core.subagent(&parent, "create", &params);
            let provider = async {
                let (_, open) = calls.recv().await.context("missing open")?;
                let id = field(&open["session"], "id")?;
                let (method, _) = calls.recv().await.context("missing prompt")?;
                assert_eq!(method, "session.prompt");
                let mut events = vec![
                    json!({"kind":"status_changed","status":"running","turnId":1}),
                    json!({"kind":"message_start","messageId":"old","role":"assistant"}),
                    json!({"kind":"message_end","messageId":"old","text":"failed attempt text"}),
                    json!({"kind":"error","message":"provider failed"}),
                    json!({"kind":"agent_end"}),
                ];
                if retry {
                    events.push(json!({"kind":"status_changed","status":"running","turnId":2}));
                    if terminal == "error" {
                        events.push(json!({"kind":"error","message":summary}));
                    } else if !summary.is_empty() {
                        events.push(
                            json!({"kind":"message_start","messageId":"new","role":"assistant"}),
                        );
                        events.push(json!({"kind":"message_end","messageId":"new","text":summary}));
                    }
                }
                events.push(json!({"kind":"status_changed","status":terminal,"turnId":if retry {2} else {1}}));
                for payload in events {
                    peer.notify("event.session", json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":payload})).await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::try_join!(delegation, provider)
            })
            .await??;
            assert_eq!(result["isError"], !retry || terminal == "error");
            assert_eq!(result["summary"], summary);
        }
        Ok(())
    }

    #[tokio::test]
    async fn timed_out_open_orders_reopen_after_close_and_retires_unconfirmed_peer() -> Result<()> {
        for (creation_failed, confirm) in [(false, true), (true, true), (false, false)] {
            let tmp = tempfile::tempdir()?;
            let core = Core::new(
                tmp.path().into(),
                tmp.path().into(),
                Arc::new(|_, _| Ok(())),
            )?;
            let session = remote_child_fixture(&core)?;
            let id = field(&session, "id")?;
            let (tx, mut calls) = mpsc::unbounded_channel();
            let runtime = attach_with_timeout(
                &core,
                "local",
                Arc::new(move |method, params| {
                    let (reply, rx) = oneshot::channel::<Result<Value>>();
                    tx.send((method, params, reply)).unwrap();
                    async move { rx.await? }.boxed()
                }),
                Duration::from_millis(300),
            );
            let healthy = core.db.session(
                &json!({"projectId": session["projectId"], "scope":"project"}),
                None,
            )?;
            let healthy_id = field(&healthy, "id")?;
            let healthy_node = async {
                let (method, params, reply) = calls.recv().await.unwrap();
                assert_eq!(method, "session.open");
                assert_eq!(params["session"]["id"], healthy_id);
                reply.send(Ok(json!({"sessionId":healthy_id}))).unwrap();
            };
            let (healthy_node, ()) = tokio::join!(core.open(healthy_id), healthy_node);
            let healthy_node = healthy_node?;
            let open = core.open(id);
            let observe = async {
                let (method, _, reply) = calls.recv().await.unwrap();
                assert_eq!(method, "session.open");
                reply
            };
            let (error, stale_reply) = tokio::join!(open, observe);
            assert!(error.err().unwrap().to_string().contains("timed out"));
            let (method, params, close) = calls.recv().await.unwrap();
            assert_eq!(method, "session.close");
            assert_eq!(params["sessionId"], id);
            let late_open = if creation_failed {
                Err(anyhow::anyhow!("fixture creation failed"))
            } else {
                Ok(json!({"sessionId":id}))
            };
            stale_reply.send(late_open).unwrap();
            let reopen = core.open(id);
            tokio::pin!(reopen);
            assert!(futures_util::poll!(&mut reopen).is_pending());
            assert!(calls.try_recv().is_err());
            if confirm {
                close.send(Ok(json!({"closed":true}))).unwrap();
                let respond = async {
                    let (method, _, reply) = calls.recv().await.unwrap();
                    assert_eq!(method, "session.open");
                    reply.send(Ok(json!({"sessionId":id}))).unwrap();
                };
                let (node, ()) = tokio::join!(reopen, respond);
                assert!(Arc::ptr_eq(&healthy_node, &node?));
                assert!(runtime.alive());
                assert!(Arc::ptr_eq(&healthy_node, &core.open(healthy_id).await?));
                assert!(calls.try_recv().is_err());
            } else {
                close.send(Err(anyhow::anyhow!("close failed"))).unwrap();
                tokio::time::timeout(Duration::from_secs(2), runtime.closed().cancelled()).await?;
                assert!(!core.nodes.lock()["local"].peer.alive());
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn cancelling_an_inflight_open_closes_only_that_session() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let parent = remote_child_fixture(&core)?;
        let opened = CancellationToken::new();
        let close_sent = CancellationToken::new();
        let live = Arc::new(Mutex::new(HashSet::from(["other".to_owned()])));
        let finish = CancellationToken::new();
        let peer = attach_with(
            &core,
            "remote",
            Arc::new({
                let live = live.clone();
                let (opened, close_sent, finish) =
                    (opened.clone(), close_sent.clone(), finish.clone());
                move |method, params| {
                    let live = live.clone();
                    let (opened, close_sent, finish) =
                        (opened.clone(), close_sent.clone(), finish.clone());
                    async move {
                        match method.as_str() {
                            "session.open" => {
                                live.lock()
                                    .insert(field(&params["session"], "id")?.to_owned());
                                opened.cancel();
                                finish.cancelled().await;
                                Ok(json!({"sessionId":params["session"]["id"]}))
                            }
                            "session.close" => {
                                assert!(live.lock().remove(field(&params, "sessionId")?));
                                close_sent.cancel();
                                finish.cancelled().await;
                                Ok(json!({"closed":true}))
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        let child = core
            .subagent(
                &parent,
                "create",
                &json!({"prompt":"go","folderIdOrAlias":"work"}),
            )
            .await?;
        let id = field(&child, "subSessionId")?;
        tokio::time::timeout(Duration::from_secs(2), async {
            opened.cancelled().await;
            assert_eq!(core.pause_subagent(id).await?["status"], "paused");
            close_sent.cancelled().await;
            assert_eq!(*live.lock(), HashSet::from(["other".to_owned()]));
            assert!(!core.bindings.lock().contains_key(id));
            assert!(core.turns.lock().is_empty());
            assert!(peer.alive());
            Ok::<_, anyhow::Error>(())
        })
        .await??;
        finish.cancel();
        let lock = core.lock(format!("open-cleanup/{id}"));
        drop(lock.lock().await);
        Ok(())
    }

    #[tokio::test]
    async fn lost_cascade_close_reply_preserves_session_for_a_fresh_open() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let closed_events = Arc::new(Mutex::new(HashSet::<String>::new()));
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new({
                let closed_events = closed_events.clone();
                move |event, payload| {
                    if event == "marisa://session-stream"
                        && payload["payload"]["kind"] == "status_changed"
                        && payload["payload"]["status"] == "closed"
                    {
                        if let Some(sid) = payload["sessionId"].as_str() {
                            closed_events.lock().insert(sid.to_owned());
                        }
                    }
                    Ok(())
                }
            }),
        )?;
        let parent = remote_child_fixture(&core)?;
        let project = field(&parent, "projectId")?;
        let folder = core.db.list(Folders, Some(project))?.remove(0);
        let first_child = core.db.session(
            &json!({
                "projectId": project,
                "scope": "subagent",
                "folderId": folder["id"],
                "title": "child-1"
            }),
            Some(field(&parent, "id")?),
        )?;
        let second_child = core.db.session(
            &json!({
                "projectId": project,
                "scope": "subagent",
                "folderId": folder["id"],
                "title": "child-2"
            }),
            Some(field(&parent, "id")?),
        )?;
        let parent_id = field(&parent, "id")?.to_owned();
        let first_id = field(&first_child, "id")?.to_owned();
        let second_id = field(&second_child, "id")?.to_owned();

        let disposed = CancellationToken::new();
        let close_count = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let peer_slot: Arc<Mutex<Option<Peer>>> = Arc::new(Mutex::new(None));
        let runtime = attach_with_timeout(
            &core,
            "remote",
            Arc::new({
                let disposed = disposed.clone();
                let close_count = close_count.clone();
                let peer_slot = peer_slot.clone();
                let closed_events = closed_events.clone();
                let parent_id = parent_id.clone();
                move |method, params| {
                    let disposed = disposed.clone();
                    let close_count = close_count.clone();
                    let peer_slot = peer_slot.clone();
                    let closed_events = closed_events.clone();
                    let parent_id = parent_id.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.close" => {
                                let sid = field(&params, "sessionId")?.to_owned();
                                // Deliver runtime's `status_changed: closed` notification before replying or stalling.
                                let peer =
                                    peer_slot.lock().clone().context("missing runtime peer")?;
                                peer.notify(
                                    "event.session",
                                    json!({
                                        "sessionId": sid,
                                        "rootSessionId": parent_id,
                                        "timestamp": "now",
                                        "payload": {"kind":"status_changed","status":"closed"}
                                    }),
                                )
                                .await?;
                                // Ensure the coordinator actually persisted `closed` before the close finishes/stalls.
                                for _ in 0..50 {
                                    if closed_events.lock().contains(&sid) {
                                        break;
                                    }
                                    tokio::time::sleep(Duration::from_millis(5)).await;
                                }
                                if close_count.fetch_add(1, Ordering::SeqCst) == 0 {
                                    Ok(json!({"closed":true}))
                                } else {
                                    disposed.cancel();
                                    std::future::pending().await
                                }
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
            Duration::from_millis(300),
        );
        *peer_slot.lock() = Some(runtime.clone());

        let original_first = core.open(&first_id).await?;
        let original_second = core.open(&second_id).await?;
        let error = core
            .delete_session(&parent_id)
            .await
            .err()
            .context("expected lost close reply")?;
        assert!(disposed.is_cancelled() && error.to_string().contains("timed out"));
        assert!(!original_second.peer.alive());
        tokio::time::timeout(Duration::from_secs(2), runtime.closed().cancelled()).await?;
        assert!(!core.bindings.lock().contains_key(&first_id));
        assert!(!core.bindings.lock().contains_key(&second_id));

        // Confirm both children actually received `status_changed: closed` during teardown,
        // and were then restored to `idle` once the cascade failed before SQLite deletion.
        assert_eq!(
            *closed_events.lock(),
            HashSet::from([first_id.clone(), second_id.clone()])
        );
        for sid in [&first_id, &second_id] {
            assert_eq!(core.db.get(Sessions, sid)?["status"], "idle");
        }

        // Verify both preserved subagents resume cleanly through the production resume path.
        let (fresh_peer, mut calls) = attach(&core, "remote");
        for (sid, reply_text) in [(&first_id, "resumed-1"), (&second_id, "resumed-2")] {
            let params = json!({"subSessionId":sid,"prompt":"continue","wait":true});
            let resume = core.subagent(&parent, "resume", &params);
            let driver = async {
                let (m1, p1) = calls.recv().await.context("missing fresh open")?;
                assert_eq!(m1, "session.open");
                assert_eq!(p1["session"]["id"], sid.as_str());
                let (m2, p2) = calls.recv().await.context("missing fresh prompt")?;
                assert_eq!(m2, "session.prompt");
                assert_eq!(p2["sessionId"], sid.as_str());
                for payload in [
                    json!({"kind":"status_changed","status":"running","turnId":1}),
                    json!({"kind":"message_start","messageId":"m1","role":"assistant"}),
                    json!({"kind":"message_end","messageId":"m1","text":reply_text}),
                    json!({"kind":"agent_end"}),
                    json!({"kind":"status_changed","status":"idle","turnId":1}),
                ] {
                    fresh_peer
                        .notify(
                            "event.session",
                            json!({
                                "sessionId": sid,
                                "rootSessionId": parent_id,
                                "timestamp": "now",
                                "payload": payload
                            }),
                        )
                        .await?;
                }
                Ok::<_, anyhow::Error>(())
            };
            let (res, ()) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::try_join!(resume, driver)
            })
            .await??;
            assert_eq!(res["isError"], false);
            assert_eq!(res["summary"], reply_text);
        }
        assert_ne!(
            core.live_node(&first_id)
                .context("missing fresh first")?
                .generation,
            original_first.generation
        );
        Ok(())
    }

    #[tokio::test]
    async fn failed_cascade_teardown_keeps_all_rows_and_retry_reports_committed_ids() -> Result<()>
    {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let first = remote_child_fixture(&core)?;
        let project = field(&first, "projectId")?;
        let second = core
            .db
            .session(&json!({"projectId":project,"scope":"project"}), None)?;
        let mut expected = vec![
            field(&first, "id")?.to_owned(),
            field(&second, "id")?.to_owned(),
        ];
        let closes = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let runtime = attach_with(
            &core,
            "local",
            Arc::new({
                let closes = closes.clone();
                move |method, params| {
                    let closes = closes.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.close" if closes.fetch_add(1, Ordering::SeqCst) == 1 => {
                                bail!("fixture close failed")
                            }
                            "session.close" => Ok(json!({"closed":true})),
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        for id in &expected {
            core.open(id).await?;
        }
        assert!(core
            .delete_project(project)
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("fixture close failed"));
        assert_eq!(closes.load(Ordering::SeqCst), 2);
        core.db.get(Projects, project)?;
        for id in &expected {
            core.db.get(Sessions, id)?;
        }

        tokio::time::timeout(Duration::from_secs(2), runtime.closed().cancelled()).await?;
        assert!(core.bindings.lock().is_empty());
        let (_replacement, mut calls) = attach(&core, "local");
        for id in &expected {
            core.open(id).await?;
            let (method, params) = calls.try_recv()?;
            assert_eq!(method, "session.open");
            assert_eq!(params["session"]["id"], id.as_str());
        }

        // A directory cannot be unlinked as a history file. A regular file cannot be
        // recursively removed as a project directory. Both failures occur after commit.
        let history = tmp
            .path()
            .join("sessions")
            .join(format!("{}.jsonl", expected[0]));
        std::fs::create_dir(&history)?;
        let directory = tmp.path().join("projects").join(project);
        std::fs::remove_dir_all(&directory)?;
        std::fs::write(&directory, "fixture")?;
        let mut result = core.delete_project(project).await?;
        assert!(result.deleted);
        expected.sort();
        result.deleted_session_ids.sort();
        assert_eq!(result.deleted_session_ids, expected);
        assert!(core.db.get(Projects, project).is_err());
        for id in &expected {
            assert!(core.db.get(Sessions, id).is_err());
        }
        assert!(history.is_dir());
        assert!(directory.is_file());
        Ok(())
    }

    #[tokio::test]
    async fn container_teardown_rejects_reservations_and_reports_exact_cross_folder_cascades(
    ) -> Result<()> {
        for operation in ["folder", "project", "session"] {
            let tmp = tempfile::tempdir()?;
            let core = Core::new(
                tmp.path().into(),
                tmp.path().into(),
                Arc::new(|_, _| Ok(())),
            )?;
            let project = core
                .db
                .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
            let project = field(&project, "id")?;
            let folder = |alias| {
                core.db.folder(None,&json!({"projectId":project,"alias":alias,"locationType":"local","path":tmp.path().join(alias)}))
            };
            let a = folder("a")?;
            let b = folder("b")?;
            let root = core.db.session(
                &json!({"projectId":project,"scope":"folder","folderId":a["id"]}),
                None,
            )?;
            let child = core.db.session(
                &json!({"projectId":project,"scope":"subagent","folderId":b["id"]}),
                root["id"].as_str(),
            )?;
            let leaf = core.db.session(
                &json!({"projectId":project,"scope":"subagent","folderId":a["id"]}),
                child["id"].as_str(),
            )?;
            let other = core
                .db
                .session(&json!({"projectId":project,"scope":"project"}), None)?;
            let entered = CancellationToken::new();
            let finish = CancellationToken::new();
            let live = Arc::new(Mutex::new(HashSet::new()));
            let peer = attach_with(
                &core,
                "local",
                Arc::new({
                    let (entered, finish, live) = (entered.clone(), finish.clone(), live.clone());
                    move |method, p| {
                        let (entered, finish, live) =
                            (entered.clone(), finish.clone(), live.clone());
                        async move {
                            match method.as_str() {
                                "session.open" => {
                                    let id = field(&p["session"], "id")?;
                                    live.lock().insert(id.to_string());
                                    Ok(json!({"sessionId":id}))
                                }
                                "session.close" => {
                                    entered.cancel();
                                    finish.cancelled().await;
                                    assert!(live.lock().remove(field(&p, "sessionId")?));
                                    Ok(json!({"closed":true}))
                                }
                                _ => bail!("unexpected {method}"),
                            }
                        }
                        .boxed()
                    }
                }),
            );
            for s in [&root, &child, &leaf] {
                core.open(field(s, "id")?).await?;
            }
            let deleting = async {
                match operation {
                    "project" => core.delete_project(project).await,
                    "folder" => core.remove_folder(field(&a, "id")?).await,
                    _ => core.delete_session(field(&root, "id")?).await,
                }
            };
            let concurrent = async {
                entered.cancelled().await;
                if operation != "session" {
                    let input = serde_json::from_value(
                        json!({"projectId":project,"scope":"folder","folderId":a["id"]}),
                    )?;
                    assert!(core
                        .create_session(&input)
                        .await
                        .unwrap_err()
                        .to_string()
                        .contains("being deleted"));
                    assert!(core
                        .subagent(
                            &other,
                            "create",
                            &json!({"prompt":"late","folderIdOrAlias":"a"})
                        )
                        .await
                        .unwrap_err()
                        .to_string()
                        .contains("being deleted"));
                }
                finish.cancel();
                Ok::<_, anyhow::Error>(())
            };
            let (result, ()) = tokio::time::timeout(Duration::from_secs(3), async {
                tokio::try_join!(deleting, concurrent)
            })
            .await??;
            let mut expected = vec![
                field(&root, "id")?,
                field(&child, "id")?,
                field(&leaf, "id")?,
            ];
            if operation == "project" {
                expected.push(field(&other, "id")?);
            }
            assert!(result.deleted);
            assert_eq!(result.deleted_session_ids.len(), expected.len());
            assert!(expected
                .iter()
                .all(|id| result.deleted_session_ids.iter().any(|s| s == id)));
            assert!(live.lock().is_empty());
            assert!(core.turns.lock().is_empty());
            peer.notify(
                "event.jsonlAppend",
                json!({"sessionId":leaf["id"],"lines":[]}),
            )
            .await?;
            peer.notify("event.session",json!({"sessionId":leaf["id"],"payload":{"kind":"status_changed","status":"closed"}})).await?;
            // A subsequent RPC on the same stream proves both orphan notifications were consumed.
            assert!(peer
                .request("host.memory.read", json!({"projectId":project,"path":"x"}))
                .await
                .unwrap_err()
                .to_string()
                .contains("not bound"));
            assert!(peer.alive());
        }
        Ok(())
    }

    async fn cleanup_approvals(action: &str) -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let (events, mut ui) = mpsc::unbounded_channel();
        let core = Core::new(
            tmp.path().join("core"),
            tmp.path().into(),
            Arc::new(move |_, p| Ok(events.send(p)?)),
        )?;
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Ask)?;
        core.db.server(
            "remote",
            false,
            &json!({"name":"r","host":"r","username":"u","authMethod":"key"}),
            false,
            &defaults(),
        )?;
        let folder = core.db.folder(None,&json!({"projectId":project["id"],"alias":"f","locationType":"ssh","sshServerId":"remote","path":"/f"}))?;
        let session = core.db.session(
            &json!({"projectId":project["id"],"scope":"folder","folderId":folder["id"]}),
            None,
        )?;
        let id = field(&session, "id")?;
        let close_started = CancellationToken::new();
        let finish = CancellationToken::new();
        let agent = attach_with(
            &core,
            "remote",
            Arc::new({
                let started = close_started.clone();
                let finish = finish.clone();
                move |method, p| {
                    let started = started.clone();
                    let finish = finish.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":p["session"]["id"]})),
                            "session.prompt" => Ok(json!({"accepted":true})),
                            "session.abort" | "session.close" => {
                                started.cancel();
                                finish.cancelled().await;
                                Ok(json!({"aborted":true, "closed":true}))
                            }
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        core.prompt(id, "work", None).await?;
        let status = |state, turn| json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":{"kind":"status_changed","status":state,"turnId":turn}});
        agent.notify("event.session", status("running", 1)).await?;
        let request = |rid: &str| {
            json!({"turnId":1,"request":{"id":rid,"sessionId":id,"rootSessionId":id,
            "toolCallId":"call","toolName":"edit","args":{},"cwd":"/f","nodeHost":"remote","source":"ask_mode","createdAt":"now"}})
        };
        let mut waiters = vec![];
        for rid in ["one", "two"] {
            let agent = agent.clone();
            let params = request(rid);
            waiters.push(tokio::spawn(async move {
                agent.request("host.approval.request", params).await
            }));
            while ui.recv().await.context("events closed")?["payload"]["kind"]
                != "approval_required"
            {}
        }
        let question = || {
            json!({"turnId":1,"request":{"id":"question","sessionId":id,"rootSessionId":"foreign","toolCallId":"tc","cwd":"/f",
            "nodeHost":"remote","questions":[],"createdAt":"now"}})
        };
        let question_wait = tokio::spawn({
            let peer = agent.clone();
            let params = question();
            async move { peer.request("host.question.request", params).await }
        });
        while ui.recv().await.context("events closed")?["payload"]["kind"] != "question_required" {}
        let generation = core.bindings.lock()[id].generation.clone();
        let handler = core.handler(generation);
        let delayed_question = handler("host.question.request".into(), question());
        let delayed_approval = handler("host.approval.request".into(), request("delayed"));
        let closing = async {
            match action {
                "close" => {
                    core.delete_session(id).await?;
                }
                "abort" => {
                    core.abort(id).await?;
                }
                "settle" => {
                    assert!(core.prompt(id, "cross boundary", Some("followUp")).await?);
                    let gen = core.bindings.lock()[id].generation.clone();
                    core.incoming(&gen,"event.session",json!({"sessionId":id,"rootSessionId":id,"timestamp":"now","payload":{"kind":"status_changed","status":"idle"}}))?;
                }
                _ => {
                    core.disconnect("remote").await?;
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        let verify = async {
            if matches!(action, "close" | "abort") {
                close_started.cancelled().await;
                assert!(agent
                    .request("host.approval.request", request("late"))
                    .await
                    .is_err());
                assert!(agent
                    .request("host.question.request", question())
                    .await
                    .is_err());
                finish.cancel();
            }
            let mut resolved = vec![];
            let mut question_resolved = false;
            while resolved.len() < 2 || !question_resolved {
                let event = ui.recv().await.context("events closed")?;
                let payload = &event["payload"];
                if payload["kind"] == "question_resolved" {
                    assert_eq!(event["rootSessionId"], id);
                    assert_eq!(payload["cancelled"], true);
                    question_resolved = true;
                }
                if payload["kind"] == "approval_resolved" {
                    assert_eq!(event["rootSessionId"], id);
                    assert_eq!(payload["approved"], false);
                    assert!(payload["reason"].is_string());
                    resolved.push(field(payload, "requestId")?.to_owned());
                }
            }
            resolved.sort();
            assert_eq!(resolved, ["one", "two"]);
            assert!(core.approval_list().is_empty());
            assert!(core.question_list().is_empty());
            let question_reply = question_wait.await?;
            if action != "disconnect" {
                assert_eq!(question_reply?["cancelled"], true);
            }
            for waiter in waiters {
                let reply = waiter.await?;
                if action != "disconnect" {
                    assert_eq!(reply?["approved"], false);
                }
            }
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(closing, verify)?;
        if matches!(action, "abort" | "settle") {
            assert!(agent
                .request("host.question.request", question())
                .await
                .is_err());
            assert!(agent
                .request("host.approval.request", request("after"))
                .await
                .is_err());
            assert!(!core.respond_question(serde_json::from_value(
                json!({"requestId":"question","cancelled":true,"answers":[]})
            )?)?);
            assert_eq!(core.db.get(Sessions, id)?["status"], "idle");
            if action == "abort" {
                core.prompt(id, "next turn", None).await?;
            }
            agent.notify("event.session", status("running", 2)).await?;
            // A reply on this stream orders the queued notification before the local DB checks.
            assert!(agent
                .request("host.question.request", question())
                .await
                .is_err());
            assert!(delayed_question
                .await
                .unwrap_err()
                .to_string()
                .contains("settled"));
            assert!(delayed_approval
                .await
                .unwrap_err()
                .to_string()
                .contains("settled"));
            assert_eq!(core.db.get(Sessions, id)?["status"], "running");
            assert!(core.question_list().is_empty() && core.approval_list().is_empty());
            // Delayed starts, settles and callbacks for the old turn cannot affect the new one.
            agent.notify("event.session", status("running", 1)).await?;
            agent.notify("event.session", status("idle", 1)).await?;
            for (method, mut params) in [
                ("host.question.request", question()),
                ("host.approval.request", request("next")),
            ] {
                assert!(agent.request(method, params.clone()).await.is_err());
                params["turnId"] = json!(2);
                let request = agent.request(method, params);
                let resolve = async {
                    let kind = if method == "host.question.request" {
                        "question_required"
                    } else {
                        "approval_required"
                    };
                    while ui.recv().await.context("events closed")?["payload"]["kind"] != kind {}
                    if kind == "question_required" {
                        core.respond_question(serde_json::from_value(
                            json!({"requestId":"question","cancelled":true,"answers":[]}),
                        )?)
                    } else {
                        core.approve(ApprovalDecision {
                            approved_by_user: None,
                            recheck: None,
                            request_id: "next".into(),
                            approved: true,
                            reason: None,
                        })
                    }
                };
                let (_, resolved) = tokio::try_join!(request, resolve)?;
                assert!(resolved);
            }
        }
        Ok(())
    }
    #[tokio::test]
    async fn closing_aborting_and_disconnecting_resolve_each_approval() -> Result<()> {
        for action in ["close", "abort", "disconnect", "settle"] {
            tokio::time::timeout(Duration::from_secs(5), cleanup_approvals(action)).await??;
        }
        Ok(())
    }
    #[tokio::test]
    async fn coordinator_delegates_to_native_host_and_waits_through_approval() -> Result<()> {
        tokio::time::timeout(Duration::from_secs(6), exercise()).await?
    }
}

#[cfg(test)]
mod approval_tests;
#[cfg(test)]
mod token_stats_tests;
