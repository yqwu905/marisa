#[cfg(test)]
mod notification_tests;
mod server_bash;
mod session_context;
mod session_fork;
#[cfg(test)]
mod session_fork_tests;
mod session_titles;
mod side_chats;
mod subagents;
use crate::{
    composer::{ExpandedPrompt, PathCache},
    credentials::{self, Vault},
    db::{self, field, Db, ExpectedRole, Table::*, TurnLock},
    mcp_settings::McpSettings,
    memory::Memory,
    model_settings::{ModelSettings, CUSTOM_PREFIX},
    models::*,
    notifications::{self, DesktopNotification, Notify},
    rpc_peer::{Handler, Peer, RpcResponseError, RpcUnsentError},
    session_store::SessionStore,
    sidecar,
    skills_settings::SkillsSettings,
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

fn side_chat_title(prompt: &str) -> String {
    // Match ECMAScript /\s+/ used by deriveSideChatTitle, including the BOM.
    let collapsed = prompt
        .split(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .filter(|word| !word.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    let mut chars = collapsed.chars();
    let mut title: String = chars.by_ref().take(32).collect();
    if chars.next().is_some() {
        title.push('…');
    }
    if title.is_empty() {
        "Side Chat".into()
    } else {
        title
    }
}

pub struct Node {
    pub peer: Peer,
    pub remote: Option<Arc<Remote>>,
    remote_channel: Option<ssh::SetupChannel>,
    read_only: bool,
    supports_session_title: bool,
    last_used: Mutex<Instant>,
    exited: Option<watch::Receiver<bool>>,
    generation: String,
    local_model_gateway: OnceCell<(String, String)>,
}
// Tracks the bytes this runtime has seen, including exactly one LF per appended entry.
struct HistoryDigest {
    sha: ring::digest::Context,
    len: usize,
}
impl HistoryDigest {
    fn new(contents: &str) -> Self {
        let mut sha = ring::digest::Context::new(&ring::digest::SHA256);
        sha.update(contents.as_bytes());
        Self {
            sha,
            len: contents.len(),
        }
    }
    fn matches(&self, contents: &str) -> bool {
        self.len == contents.len()
            && self.sha.clone().finish().as_ref()
                == ring::digest::digest(&ring::digest::SHA256, contents.as_bytes()).as_ref()
    }
    fn append(&mut self, lines: &[String]) {
        for line in lines {
            self.sha.update(line.as_bytes());
            self.sha.update(b"\n");
            self.len += line.len() + 1;
        }
    }
}

#[derive(Clone, Copy)]
enum NodeStop {
    Requested,
    Disconnected,
}

struct Binding {
    owner: Weak<Core>,
    runtime_skills_gen: Option<u64>,
    runtime_mcp_gen: Option<u64>,
    live_messages: LiveMessages,
    history_digest: HistoryDigest,
    retiring: bool,
    retire_error: bool,
    read_only: bool,
    generation: String,
    project: String,
    busy: bool,
    turn_lock: Option<Arc<TurnLock>>,
    prompt_admission: Weak<TurnLock>,
    active_turn: Option<u64>,
    latest_turn: u64,
    policy_unconfirmed: bool,
    smart_approval_model_gen: u64,
    closing: bool,
    notification_turn: Option<NotificationTurn>,
    deferred_abort_notification: Option<DeferredAbortNotification>,
    unambiguous_side_context: Option<String>,
    known_side_contexts: HashSet<String>,
}
#[derive(Default)]
struct LiveMessages {
    roles: HashMap<String, SessionEventPayloadRole>,
    persisted_assistant_entries: HashSet<String>,
    persisted_message_to_entry: HashMap<String, String>,
    persisted_entry_to_message: HashMap<String, String>,
}

impl LiveMessages {
    fn record_persisted_entries(&mut self, entries: &HashSet<String>) {
        self.persisted_assistant_entries
            .extend(entries.iter().cloned());
    }

    fn allows(&self, message: &str, entry: &str) -> bool {
        // Older runtimes can send append metadata without any stream events.
        !message.trim().is_empty()
            && !entry.trim().is_empty()
            && (self.roles.is_empty()
                || self.roles.get(message) == Some(&SessionEventPayloadRole::Assistant))
            && self
                .persisted_message_to_entry
                .get(message)
                .is_none_or(|bound| bound == entry)
            && self
                .persisted_entry_to_message
                .get(entry)
                .is_none_or(|bound| bound == message)
    }

    fn bind(&mut self, message: &str, entry: &str) {
        self.persisted_message_to_entry
            .insert(message.into(), entry.into());
        self.persisted_entry_to_message
            .insert(entry.into(), message.into());
    }

    fn observe(&mut self, event: &mut SessionEventPayload) {
        match event {
            SessionEventPayload::MessageStart {
                role: SessionEventPayloadRole::User,
                message_id,
            } => {
                self.roles
                    .insert(message_id.clone(), SessionEventPayloadRole::User);
            }
            SessionEventPayload::MessageStart { message_id, .. } => {
                self.roles
                    .entry(message_id.clone())
                    .or_insert(SessionEventPayloadRole::Assistant);
            }
            SessionEventPayload::MessageEnd {
                message_id,
                entry_id,
                ..
            } => {
                // MessageEnd has no role. A preceding user start stays authoritative.
                self.roles
                    .entry(message_id.clone())
                    .or_insert(SessionEventPayloadRole::Assistant);
                if let Some(entry) = entry_id {
                    if self.persisted_assistant_entries.contains(entry.as_str())
                        && self.allows(message_id, entry)
                    {
                        self.bind(message_id, entry);
                    } else {
                        log::warn!(
                            "Ignoring unverified or conflicting message_end entry mapping for {message_id}"
                        );
                        *entry_id = None;
                    }
                }
            }
            _ => {}
        }
    }
}

// Both metadata arrays describe the same relation. Identify every ambiguous
// endpoint before emitting any pair, preserving the order of the valid pairs.
fn persisted_pairs(batch: &Value) -> Vec<(&str, &str)> {
    fn conflicts<'a>(pairs: impl Iterator<Item = (&'a str, &'a str)>) -> HashSet<&'a str> {
        let mut first = HashMap::new();
        pairs
            .filter_map(|(key, value)| {
                first
                    .insert(key, value)
                    .is_some_and(|other| other != value)
                    .then_some(key)
            })
            .collect()
    }
    let pairs: Vec<_> = ["entryMessageIds", "entryTimings"]
        .iter()
        .filter_map(|key| batch[*key].as_array())
        .flatten()
        .filter_map(|item| Some((item["messageId"].as_str()?, item["entryId"].as_str()?)))
        .collect();
    let messages = conflicts(pairs.iter().copied());
    let entries = conflicts(pairs.iter().map(|&(m, e)| (e, m)));
    if !messages.is_empty() || !entries.is_empty() {
        log::warn!("Ignoring conflicting message mappings in JSONL append");
    }
    pairs
        .into_iter()
        .filter(|(m, e)| !messages.contains(m) && !entries.contains(e))
        .collect()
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
    turn_lock: Arc<TurnLock>,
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
    pub skills_settings: Arc<SkillsSettings>,
    pub mcp_settings: Arc<McpSettings>,
    runtime_skills_gen: AtomicU64,
    runtime_mcp_gen: AtomicU64,
    pub updater: crate::updater::Updater,
    work_admission: Arc<RwLock<()>>,
    prompt_expansion_stop: Mutex<CancellationToken>,
    deleting_container: Mutex<Option<(db::Table, String)>>,
    deletion_lock: AsyncMutex<()>,
    notification_gate: Mutex<()>,
    shutting_down_for_update: AtomicBool,
    exiting: AtomicBool,
    instance_lock: Mutex<std::fs::File>,
    credentials_gate: Mutex<()>,
    ssh_imports: AsyncMutex<()>,
    pub(crate) root: PathBuf,
    pub(crate) composer_paths: PathCache,
    resources: PathBuf,
    events: Events,
    notify: Option<Notify>,
    nodes: Mutex<HashMap<(String, bool), Arc<Node>>>,
    sftp_browsers: Mutex<SftpBrowserCache>,
    transport_admission: RwLock<()>,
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
    auto_naming_sessions: Mutex<HashSet<String>>,
    title_revisions: Mutex<HashMap<String, u64>>,
}
pub fn defaults() -> AppSettings {
    AppSettings {
        web_host_enabled: false,
        web_host_listen_addr: default_web_host_listen_addr(),
        web_host_port: default_web_host_port(),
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
        let skills_settings = Arc::new(SkillsSettings::new(&root));
        Ok(Arc::new(Self {
            mcp_settings: Arc::new(McpSettings::from_path(
                skills_settings.agent_dir.join("mcp.json"),
            )),
            skills_settings,
            runtime_skills_gen: AtomicU64::new(1),
            runtime_mcp_gen: AtomicU64::new(1),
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
            prompt_expansion_stop: Default::default(),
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
            composer_paths: Default::default(),
            transport_admission: Default::default(),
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
            auto_naming_sessions: Default::default(),
            title_revisions: Default::default(),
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

    pub fn save_web_host_settings(
        &self,
        enabled: bool,
        listen_addr: String,
        port: u16,
    ) -> Result<AppSettings> {
        let mut settings = self.settings.lock();
        let mut next = settings.clone();
        next.web_host_enabled = enabled;
        next.web_host_listen_addr = listen_addr;
        next.web_host_port = port;
        credentials::atomic(
            &self.root.join("settings.json"),
            &serde_json::to_vec_pretty(&next)?,
        )?;
        *settings = next.clone();
        Ok(next)
    }

    fn extensions_stale(&self, binding: &Binding) -> bool {
        binding
            .runtime_skills_gen
            .is_some_and(|gen| gen != self.runtime_skills_gen.load(Ordering::Acquire))
            || binding
                .runtime_mcp_gen
                .is_some_and(|gen| gen != self.runtime_mcp_gen.load(Ordering::Acquire))
    }

    fn retire_if_idle(&self, id: &str, binding: &Binding) {
        if binding.busy || binding.retiring || binding.closing || !self.extensions_stale(binding) {
            return;
        }
        let Some(core) = binding.owner.upgrade() else {
            return;
        };
        let id = id.to_owned();
        tokio::spawn(async move {
            if let Err(error) = core.retire_idle_extensions(&id).await {
                log::warn!("Could not retire stale runtime session {id}: {error:#}");
            }
        });
    }

    async fn retire_idle_extensions(&self, id: &str) -> Result<()> {
        // Match admission's lock order. A settings change can race both open and
        // prompt, so check the binding again after the entire admission finishes.
        let _prompt = self.lock(format!("prompt/{id}")).lock_owned().await;
        let _session = self.lock(format!("session/{id}")).lock_owned().await;
        let _node = self.lock("node/local".into()).lock_owned().await;
        let Some(node) = self.bound_node(id) else {
            return Ok(());
        };
        {
            let _events = self.notification_gate.lock();
            let _input = self.input_gate.lock();
            let mut bindings = self.bindings.lock();
            let Some(b) = bindings.get_mut(id) else {
                return Ok(());
            };
            if b.generation != node.generation
                || b.busy
                || b.retiring
                || b.closing
                || !self.extensions_stale(b)
            {
                return Ok(());
            }
            b.retiring = true;
        }
        if self
            .close_session_or_retire("local", &node, id, None)
            .await?
        {
            self.bindings.lock().remove(id);
        }
        Ok(())
    }

    pub fn emit_state_changed(&self, scope: StateChangeScope, project_id: Option<String>) {
        let generation = match scope {
            StateChangeScope::Skills => Some(&self.runtime_skills_gen),
            StateChangeScope::Mcp => Some(&self.runtime_mcp_gen),
            _ => None,
        };
        if let Some(generation) = generation {
            generation.fetch_add(1, Ordering::AcqRel);
            for (id, binding) in self.bindings.lock().iter() {
                self.retire_if_idle(id, binding);
            }
        }
        let _ = self.emit(
            "marisa://state-changed",
            json!(StateChangedEvent { scope, project_id }),
        );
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
        let session = self.db.get(Sessions, id)?;
        let root = if session["sessionKind"] == "side_chat" {
            field(&session, "parentSessionId")?.to_owned()
        } else {
            self.db.root_session_id(id)?
        };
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
    fn handler(self: &Arc<Self>, gen: String, read_only: bool) -> Handler {
        let weak = Arc::downgrade(self);
        Arc::new(move |method, p| {
            let c = weak.upgrade();
            let g = gen.clone();
            async move {
                c.context("desktop closed")?
                    .callback(&g, read_only, &method, p)
                    .await
            }
            .boxed()
        })
    }
    pub async fn node(self: &Arc<Self>, host: &str, force: bool) -> Result<Arc<Node>> {
        self.node_unless_cancelled(host, false, force, &CancellationToken::new())
            .await
    }
    async fn node_unless_cancelled(
        self: &Arc<Self>,
        host: &str,
        read_only: bool,
        force: bool,
        stop: &CancellationToken,
    ) -> Result<Arc<Node>> {
        let _admission = self.transport_admission.read().await;
        ensure!(
            !self.exiting.load(Ordering::SeqCst),
            "Marisa is shutting down"
        );
        let lock = self.lock(format!("node/{host}"));
        let _g = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lock.lock() => guard,
        };
        self.ensure_accepting_work()?;
        // Both permissions share the host lifecycle lock. A remote Side Chat gets
        // its own agent process and channel on the regular node's SSH connection.
        let primary = if read_only && host != "local" {
            Some(
                self.start_node_locked(host, false, false, stop, None)
                    .await?,
            )
        } else {
            None
        };
        self.start_node_locked(host, read_only, force, stop, primary.as_deref())
            .await
    }

    async fn start_node_locked(
        self: &Arc<Self>,
        host: &str,
        read_only: bool,
        force: bool,
        stop: &CancellationToken,
        primary: Option<&Node>,
    ) -> Result<Arc<Node>> {
        let key = (host.to_owned(), read_only);
        let existing = self.nodes.lock().get(&key).cloned();
        if let Some(n) = existing {
            if n.peer.alive()
                && !force
                && n.remote.as_ref().is_none_or(|r| !r.closing.is_cancelled())
            {
                *n.last_used.lock() = Instant::now();
                return Ok(n);
            }
            let reason = if force {
                NodeStop::Requested
            } else {
                NodeStop::Disconnected
            };
            self.stop_peer_and_dependents(host, read_only, reason)
                .await?;
        }
        let generation = db::id();
        let handler = self.handler(generation.clone(), read_only);
        let (peer, remote, remote_channel, exited, supports_session_title) = if host == "local" {
            let (peer, exited, supports_session_title) =
                sidecar::spawn(&self.root, &self.resources, handler, |started_exit| {
                    let mut list = self.local_sidecar_exits.lock();
                    list.retain(|rx| !*rx.borrow());
                    list.push(started_exit);
                })
                .await?;
            (peer, None, None, Some(exited), supports_session_title)
        } else if let Some(primary) = primary {
            let remote = primary.remote.as_ref().context("Missing SSH connection")?;
            let (peer, channel) = remote.start_side_chat_agent(handler, stop).await?;
            (peer, Some(remote.clone()), Some(channel), None, false)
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
            (r.peer.clone(), Some(Arc::new(r)), None, None, false)
        };
        let n = Arc::new(Node {
            peer,
            remote,
            remote_channel,
            exited,
            generation,
            read_only,
            supports_session_title,
            last_used: Mutex::new(Instant::now()),
            local_model_gateway: OnceCell::new(),
        });
        self.nodes.lock().insert(key, n.clone());
        self.watch_node_disconnect(host, &n);
        Ok(n)
    }

    fn watch_node_disconnect(
        self: &Arc<Self>,
        host: &str,
        node: &Node,
    ) -> tokio::task::JoinHandle<()> {
        let read_only = node.read_only;
        let key = (host.to_owned(), read_only);
        let weak = Arc::downgrade(self);
        let closed = node.peer.closed();
        let gen = node.generation.clone();
        let h = host.to_owned();
        tokio::spawn(async move {
            closed.cancelled().await;
            if let Some(c) = weak.upgrade() {
                let lock = c.lock(format!("node/{h}"));
                let _g = lock.lock().await;
                let current = c
                    .nodes
                    .lock()
                    .get(&key)
                    .is_some_and(|n| n.generation == gen);
                if current {
                    let _ = c
                        .stop_peer_and_dependents(&h, read_only, NodeStop::Disconnected)
                        .await;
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
        let _permit = self.transport_admission.read().await;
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
                        .get(&(server_id.to_owned(), false))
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
        let Ok(_permit) = self.transport_admission.try_read() else {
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
                for read_only in [false, true] {
                    let reap = timeout > 0
                        && c.nodes
                            .lock()
                            .get(&("local".into(), read_only))
                            .is_some_and(|n| {
                                Arc::strong_count(n) == 1
                                    && n.last_used.lock().elapsed().as_secs() >= timeout
                                    && !c
                                        .bindings
                                        .lock()
                                        .values()
                                        .any(|b| b.generation == n.generation && b.busy)
                            });
                    if reap {
                        let _ = c.stop_peer("local", read_only, NodeStop::Requested).await;
                    }
                }
            }
        });
    }
    async fn stop_node(&self, host: &str, reason: NodeStop) -> Result<()> {
        self.close_sftp_browser(host).await;
        let side = self.stop_peer(host, true, reason).await;
        let primary = self.stop_peer(host, false, reason).await;
        side.and(primary)
    }

    async fn stop_peer_and_dependents(
        &self,
        host: &str,
        read_only: bool,
        reason: NodeStop,
    ) -> Result<()> {
        if !read_only && host != "local" {
            let stopped = self.stop_node(host, reason).await;
            if matches!(reason, NodeStop::Disconnected) {
                let _ = self.server_state(
                    host,
                    json!({"status":"error","lastError":"SSH agent disconnected"}),
                );
            }
            stopped
        } else {
            self.stop_peer(host, read_only, reason).await
        }
    }

    async fn stop_peer(&self, host: &str, read_only: bool, reason: NodeStop) -> Result<()> {
        let key = (host.to_owned(), read_only);
        let n = self.nodes.lock().get(&key).cloned();
        if let Some(n) = n {
            {
                let _events = self.notification_gate.lock();
                let _input = self.input_gate.lock();
                for binding in self
                    .bindings
                    .lock()
                    .values_mut()
                    .filter(|b| b.generation == n.generation)
                {
                    binding.retiring = true;
                }
            }
            self.wait_node_exit(&n).await?;
            self.nodes.lock().remove(&key);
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
        }
        Ok(())
    }

    async fn wait_node_exit(&self, n: &Node) -> Result<()> {
        n.peer.close();
        if let Some(mut exited) = n.exited.clone() {
            tokio::time::timeout(Duration::from_secs(8), exited.wait_for(|done| *done))
                .await
                .context("Timed out waiting for the local sidecar to exit")?
                .context("Could not confirm local sidecar exit")?;
        } else if let Some(remote) = &n.remote {
            if let Some(channel) = &n.remote_channel {
                remote.close_side_channel(channel).await?;
            } else {
                remote.close().await?;
            }
        }
        Ok(())
    }

    // Called under the host lifecycle lock. A false result means that only
    // retiring the entire runtime could confirm the session has stopped.
    async fn close_session_or_retire(
        &self,
        host: &str,
        n: &Node,
        id: &str,
        turn: Option<&Arc<TurnLock>>,
    ) -> Result<bool> {
        let reply = n
            .peer
            .request("session.close", json!({"sessionId":id}))
            .await;
        if reply.as_ref().is_ok_and(|v| v["closed"].is_boolean()) {
            return Ok(true);
        }
        log::warn!("Retiring runtime after unconfirmed session.close for {id}: {reply:?}");
        {
            let _events = self.notification_gate.lock();
            let _input = self.input_gate.lock();
            if let Some(b) = self.bindings.lock().get_mut(id) {
                b.retiring = true;
                b.turn_lock = turn.cloned();
            }
        }
        Box::pin(self.stop_peer_and_dependents(host, n.read_only, NodeStop::Requested)).await?;
        Ok(false)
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
            let turn_lock = self
                .bindings
                .lock()
                .get(&id)
                .and_then(|b| b.turn_lock.clone())
                .or_else(|| self.db.try_turn_lock(&id).ok().flatten().map(Arc::new));
            let binding = self.release_locked(&id);
            let retire_error = binding.as_ref().is_some_and(|b| b.retire_error);
            let session = self.db.get(Sessions, &id);
            if let (true, Some(b)) = (notify, binding) {
                if let Some(deferred) = b.deferred_abort_notification.filter(|d| d.explicit_outcome)
                {
                    notifications.push(deferred.notification);
                } else if let (Some(turn), Ok(session)) = (b.notification_turn, &session) {
                    if !b.closing && (disconnect_detail.is_some() || retire_error) {
                        let detail = disconnect_detail.or(turn.error.as_deref());
                        notifications.extend(DesktopNotification::settled(session, true, detail));
                    }
                }
            }
            if let Ok(session) = session {
                if turn_lock.is_some() && session["status"] != "paused" {
                    let status = if retire_error { "error" } else { "idle" };
                    let _ = self.set_status_locked(&id, status);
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
            if invalidate && self.nodes.lock().contains_key(&(id.to_owned(), false)) {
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
        let changed = new != old.as_deref()
            || (new.is_none()
                && secret.is_some()
                && previous.is_some_and(|row| row["hasStoredSecret"] == true));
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
        ensure!(!self.exiting.load(Ordering::SeqCst), "Marisa is exiting");
        Ok(())
    }

    pub(crate) fn prompt_expansion_token(&self) -> Result<CancellationToken> {
        let token = self.prompt_expansion_stop.lock();
        self.ensure_accepting_work()?;
        Ok(token.clone())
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
        let stop = self.prompt_expansion_stop.lock();
        self.shutting_down_for_update.store(true, Ordering::SeqCst);
        stop.cancel();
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
                    if db::session_is_active(&row) {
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
        {
            let stop = self.prompt_expansion_stop.lock();
            self.exiting.store(true, Ordering::SeqCst);
            stop.cancel();
        }
        if let Err(error) = self.shutdown_services().await {
            log::error!("Could not shut down Marisa services: {error}");
        }
    }

    pub(crate) async fn shutdown_services(&self) -> Result<()> {
        {
            let _exclusive = self.transport_admission.write().await;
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
                    tokio::time::timeout(Duration::from_secs(8), exited.wait_for(|done| *done))
                        .await
                        .context("Timed out waiting for local sidecar process to exit")?
                        .context("Could not confirm local sidecar exit")?;
                }
            }
        }
        let hosts: HashSet<_> = self
            .nodes
            .lock()
            .keys()
            .map(|(host, _)| host.clone())
            .collect();
        for h in hosts {
            let lock = self.lock(format!("node/{h}"));
            let _lifecycle = lock.lock().await;
            self.stop_node(&h, NodeStop::Requested).await?;
        }
        Ok(())
    }
    fn release_binding_locked(&self, id: &str) -> Option<Binding> {
        let binding = self.bindings.lock().remove(id);
        self.pending_timings.lock().remove(id);
        self.cancel_pending_locked(id, "Session closed or disconnected");
        binding
    }
    fn release(&self, id: &str) {
        let _events = self.notification_gate.lock();
        let _gate = self.input_gate.lock();
        self.release_locked(id);
    }
    fn release_locked(&self, id: &str) -> Option<Binding> {
        let binding = self.release_binding_locked(id);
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
    pub fn connected_remote(&self, folder: &ProjectFolder) -> Result<Option<Arc<Remote>>> {
        let Some(host) = &folder.ssh_server_id else {
            return Ok(None);
        };
        let nodes = self.nodes.lock();
        let remote = nodes
            .get(&(host.to_owned(), false))
            .filter(|n| n.peer.alive())
            .and_then(|n| n.remote.as_ref())
            .filter(|r| !r.closing.is_cancelled())
            .context("Connect the SSH server to view Git changes")?;
        Ok(Some(remote.clone()))
    }
    pub fn folder(&self, id: &str) -> Result<ProjectFolder> {
        Ok(serde_json::from_value(self.db.get(Folders, id)?)?)
    }
    pub async fn codex_login(self: &Arc<Self>, request: Value) -> Result<Value> {
        self.codex_login_with_browser_open(request, true).await
    }
    pub async fn codex_login_with_browser_open(
        self: &Arc<Self>,
        mut request: Value,
        open_in_host_browser: bool,
    ) -> Result<Value> {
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
            if open_in_host_browser {
                crate::browser::open(url.as_str())?;
            }
        }
        Ok(result)
    }

    pub async fn test_mcp_server(
        self: &Arc<Self>,
        input: TestMcpServerInput,
    ) -> Result<McpConnectionTestResult> {
        let config = self.mcp_settings.resolve_test_config(&input)?;
        let node = self.node("local", false).await?;
        let response = node
            .peer
            .request(
                "runtime.testMcpServer",
                json!({
                    "name": input.name, "config": config, "configPath": self.mcp_settings.path,
                }),
            )
            .await
            .map_err(|error| {
                let message = error.to_string().to_lowercase();
                if message.contains("method not found") || message.contains("unknown method") {
                    anyhow::anyhow!("本地运行时不支持 MCP 连接测试，请更新 marisa-agent")
                } else {
                    error
                }
            })?;
        Ok(serde_json::from_value(response)?)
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

    fn recover_session_for_read(&self, row: Value) -> Result<Option<Value>> {
        if db::session_is_active(&row) {
            let id = field(&row, "id")?;
            let bindings = self.bindings.lock();
            if !bindings
                .get(id)
                .is_some_and(|b| b.busy || b.turn_lock.is_some())
            {
                return self.db.recover_session_status_if_exists(id);
            }
        }
        Ok(Some(row))
    }

    pub fn list_sessions(&self, project: Option<&str>) -> Result<Vec<Value>> {
        self.db
            .list(Sessions, project)?
            .into_iter()
            .filter_map(|row| self.recover_session_for_read(row).transpose())
            .collect()
    }

    pub fn get_session(&self, id: &str) -> Result<Value> {
        self.recover_session_for_read(self.db.get(Sessions, id)?)?
            .context("sessions record not found")
    }

    pub async fn create_session(
        self: &Arc<Self>,
        input: &CreateSessionInput,
    ) -> Result<AgentSessionRecord> {
        let _permit = self.admit_work().await?;
        let session = self.reserve_session(&json!(input), None)?;
        let id = field(&session, "id")?;
        let _tree = self.policy_tree(id)?.read_owned().await;
        if let Err(error) = self
            .open_admitted(
                id,
                &ExpectedRole::default(),
                &CancellationToken::new(),
                None,
            )
            .await
        {
            self.delete_session(id).await?;
            return Err(error);
        }
        Ok(serde_json::from_value(self.get_session(id)?)?)
    }

    pub async fn open_terminal(
        self: &Arc<Self>,
        terminal_id: String,
        folder_id: &str,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo> {
        let _permit = self.admit_work().await?;
        let folder = self.folder(folder_id)?;
        let remote = self.remote(&folder).await?;
        self.terminals
            .open(
                terminal_id,
                folder,
                remote.as_deref(),
                cols,
                rows,
                self.events(),
            )
            .await
    }

    pub async fn open_subscription_terminal(
        self: &Arc<Self>,
        terminal_id: String,
        provider: crate::terminal::SubscriptionCli,
        cols: u16,
        rows: u16,
    ) -> Result<TerminalSessionInfo> {
        let _permit = self.admit_work().await?;
        self.terminals
            .open_subscription(terminal_id, provider, cols, rows, self.events())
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

    pub fn has_terminal(&self, id: &str) -> bool {
        self.terminals.has(id)
    }

    #[cfg(test)]
    pub async fn open(self: &Arc<Self>, id: &str) -> Result<Arc<Node>> {
        let _permit = self.admit_work().await?;
        let _tree = self.policy_tree(id)?.read_owned().await;
        self.open_admitted(
            id,
            &ExpectedRole::default(),
            &CancellationToken::new(),
            None,
        )
        .await
    }

    fn effective_settings(&self, session: &Value, project: &Value) -> Result<(Value, Value)> {
        let parent = if session["sessionKind"] == "side_chat" {
            self.db.get(Sessions, field(session, "parentSessionId")?)?
        } else {
            Value::Null
        };
        let model = session["model"]
            .as_str()
            .or(parent["model"].as_str())
            .or(project["defaultModel"].as_str());
        let level = session["thinkingLevel"]
            .as_str()
            .or(parent["thinkingLevel"].as_str());
        Ok((json!(model), json!(level)))
    }

    async fn open_admitted(
        self: &Arc<Self>,
        id: &str,
        expected: &ExpectedRole,
        stop: &CancellationToken,
        turn: Option<&Arc<TurnLock>>,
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
        expected.check(&s)?;
        let host = field(&s, "nodeHost")?.to_owned();
        let read_only = s["sessionKind"] == "side_chat";
        let lifecycle = self.lock(format!("node/{host}"));
        let runtime_skills_gen =
            (host == "local").then(|| self.runtime_skills_gen.load(Ordering::Acquire));
        let runtime_mcp_gen =
            (host == "local" && !read_only).then(|| self.runtime_mcp_gen.load(Ordering::Acquire));
        let mut refresh_turn = turn.cloned();
        let (node, _connected, contents) = loop {
            let node = self
                .node_unless_cancelled(&host, read_only, false, stop)
                .await?;
            let _connected = tokio::select! { biased;
                _ = stop.cancelled() => bail!("Delegation aborted"),
                guard = lifecycle.lock() => guard,
            };
            ensure!(
                self.nodes
                    .lock()
                    .get(&(host.clone(), read_only))
                    .is_some_and(|n| Arc::ptr_eq(n, &node) && n.read_only == read_only),
                "session disconnected"
            );
            let (contents, cached_policy) = {
                let _events = self.notification_gate.lock();
                let contents = self.history.contents(id)?;
                let _input = self.input_gate.lock();
                let mut bindings = self.bindings.lock();
                let Some(b) = bindings
                    .get_mut(id)
                    .filter(|b| b.generation == node.generation && b.read_only == read_only)
                else {
                    break (node, _connected, contents);
                };
                ensure!(!b.retiring, "Runtime retirement unconfirmed");
                ensure!(!b.closing, "Session closing");
                let stale = !b.busy && self.extensions_stale(b);
                if !stale && b.history_digest.matches(&contents) {
                    (contents, Some(b.policy_unconfirmed))
                } else {
                    let Some(lock) = &refresh_turn else {
                        refresh_turn = Some(Arc::new(
                            self.db.try_turn_lock(id)?.context("Session is busy")?,
                        ));
                        continue; // Re-read the file under the newly acquired lock.
                    };
                    b.retiring = true;
                    b.turn_lock = Some(lock.clone());
                    (contents, None)
                }
            };
            if let Some(unconfirmed) = cached_policy {
                let mode = self.session_approval_mode(&s, None)?;
                if unconfirmed || json!(mode) != s["approvalMode"] {
                    let turn = match &refresh_turn {
                        Some(lock) => lock.clone(),
                        None => self.try_session_turn(id)?.context("Session is busy")?,
                    };
                    drop(_connected);
                    self.commit_config(
                        id,
                        &s,
                        json!({}),
                        Some(mode),
                        Some(node.clone()),
                        Some(&turn),
                    )
                    .await?;
                }
                return Ok(node);
            }
            if self
                .close_session_or_retire(&host, &node, id, refresh_turn.as_ref())
                .await?
            {
                self.bindings.lock().remove(id);
                break (node, _connected, contents);
            }
        };
        let mode = self.session_approval_mode(&s, None)?;
        if json!(mode) != s["approvalMode"] {
            s = self.db.update_if::<AgentSessionRecord>(
                Sessions,
                id,
                json!({"approvalMode":mode}),
                &["approvalMode"],
                |row| {
                    expected.check(row)?;
                    ensure!(
                        (row["sessionKind"] == "side_chat") == read_only,
                        "Session role changed; reload before sending"
                    );
                    Ok(())
                },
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
        let (model, thinking) = self.effective_settings(&s, &project_record)?;
        let custom_gateway = stop
            .run_until_cancelled(self.custom_model_gateway(&node, &model))
            .await
            .context("Delegation aborted")??;
        let mut params = json!({
            "session": s,
            "rootSessionId": self.db.root_session_id(id)?,
            "cwd": folder.as_ref().and_then(|f|f["path"].as_str()),
            "context": {"project":project_record,"servers":self.db.public_servers(project)?,"folders":self.db.list(Folders,Some(project))?,"currentFolder":folder,"linkedTask":task,"memoryIndexContent":self.memory.read(project,"MEMORY.md")?.unwrap_or_default()},
            "initialJsonlLines": contents.split_terminator('\n').collect::<Vec<_>>(),
            "proxyConfig": proxy,
            "customModelGateway": custom_gateway,
            "effectiveModel": model, "effectiveThinkingLevel": thinking,
        });
        if host == "local" {
            params["skillsConfig"] = json!(self.skills_settings.session_skills_config()?);
            if !read_only {
                params["mcpConfig"] = json!(SessionMcpConfig {
                    config_path: Some(self.mcp_settings.path.to_string_lossy().into_owned())
                });
            }
        }
        let initial_side_context = if read_only {
            // Older agents accept the folder/project scope but expose native write tools.
            let capabilities = node.peer.request("runtime.ping", json!({})).await?;
            ensure!(
                capabilities["sideChat"] == true,
                "Update marisa-agent to use read-only Side Chats"
            );
            let ctx = self.parent_transcript(&s)?;
            params["readOnly"] = json!(true);
            params["mainSessionContext"] = json!(&ctx);
            Some(ctx)
        } else {
            None
        };
        ensure!(!stop.is_cancelled(), "Delegation aborted");
        self.bindings.lock().insert(
            id.into(),
            Binding {
                owner: Arc::downgrade(self),
                runtime_mcp_gen,
                runtime_skills_gen,
                live_messages: LiveMessages::default(),
                history_digest: HistoryDigest::new(&contents),
                retiring: false,
                retire_error: false,
                read_only,
                generation: node.generation.clone(),
                project: project.into(),
                busy: false,
                turn_lock: None,
                prompt_admission: Weak::new(),
                active_turn: None,
                latest_turn: 0,
                policy_unconfirmed: false,
                smart_approval_model_gen: 0,
                closing: false,
                notification_turn: None,
                deferred_abort_notification: None,
                known_side_contexts: initial_side_context.iter().cloned().collect(),
                unambiguous_side_context: initial_side_context,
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
            if let Some(b) = self.bindings.lock().get(id) {
                self.retire_if_idle(id, b);
            }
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
        self.set_status_locked_for_role(id, status, &ExpectedRole::default())
    }
    fn set_status_locked_for_role(
        &self,
        id: &str,
        status: &str,
        expected: &ExpectedRole,
    ) -> Result<()> {
        ensure!(
            !self.bindings.lock().get(id).is_some_and(|b| b.retiring),
            "Runtime retirement unconfirmed"
        );
        let s = self.db.update_if::<AgentSessionRecord>(
            Sessions,
            id,
            json!({"status":status}),
            &["status"],
            |s| expected.check(s),
        )?;
        if let Some(b) = self.bindings.lock().get_mut(id) {
            match status {
                "waiting_input" | "waiting_approval" | "running" => b.busy = true,
                "idle" | "paused" | "closed" | "error" => {
                    b.busy = false;
                    b.active_turn = None;
                    b.turn_lock = None;
                    b.notification_turn = None;
                    self.retire_if_idle(id, b);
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
        expected: ExpectedRole,
    ) -> Result<bool> {
        self.prompt_with_options(id, text, behavior, expected, &[], None)
            .await
    }
    pub async fn prompt_with_options(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        behavior: Option<&str>,
        expected: ExpectedRole,
        references: &[PromptReference],
        skill: Option<&PromptSkillInvocation>,
    ) -> Result<bool> {
        self.ensure_accepting_work()?;
        let session = self.db.get(Sessions, id)?;
        let session = if session["scope"] == "subagent"
            && (expected.kind.is_some() || expected.parent.is_some())
        {
            let lock = self.lock(format!("prompt/{id}"));
            let _guard = lock.lock().await;
            self.db.get(Sessions, id)?
        } else {
            session
        };
        expected.check(&session)?;
        ensure!(
            behavior.is_none_or(|b| matches!(b, "steer" | "followUp")),
            "invalid streaming behavior"
        );
        let subagent = session["scope"] == "subagent";
        let active_turn = if subagent && behavior.is_some() {
            Some(
                self.active_subagent_turn(id)
                    .context("subagent is not active; use resume")?,
            )
        } else {
            None
        };
        let expanded = self
            .expand_prompt(&session, text, references, skill)
            .await?;
        if subagent {
            // Kind and parent are immutable for a subagent. Its turn manager handles admission.
            return if let Some(mode) = behavior {
                self.queue_subagent(id, &expanded.text, mode, active_turn)
                    .await
            } else {
                Ok(self
                    .resume_subagent(id, &json!({"prompt":expanded.text}))
                    .await?["status"]
                    != "error")
            };
        }
        let expected = ExpectedRole::observed(&session);
        let permit = self.admit_work().await?;
        self.prompt_expanded_admitted(
            id,
            expanded,
            behavior,
            expected,
            &Default::default(),
            permit,
        )
        .await
    }
    async fn prompt_admitted(
        self: &Arc<Self>,
        id: &str,
        text: &str,
        behavior: Option<&str>,
        expected: ExpectedRole,
        stop: &CancellationToken,
        permit: OwnedRwLockReadGuard<()>,
    ) -> Result<bool> {
        let prompt = ExpandedPrompt {
            text: text.to_owned(),
            title_source: text.to_owned(),
        };
        self.prompt_expanded_admitted(id, prompt, behavior, expected, stop, permit)
            .await
    }
    async fn prompt_expanded_admitted(
        self: &Arc<Self>,
        id: &str,
        prompt: ExpandedPrompt,
        behavior: Option<&str>,
        expected: ExpectedRole,
        stop: &CancellationToken,
        _permit: OwnedRwLockReadGuard<()>,
    ) -> Result<bool> {
        ensure!(
            behavior.is_none_or(|b| matches!(b, "steer" | "followUp")),
            "invalid streaming behavior"
        );
        let _tree = stop
            .run_until_cancelled(self.policy_tree(id)?.read_owned())
            .await
            .context("Delegation aborted")?;
        let serial = self.lock(format!("prompt/{id}"));
        let _acceptance = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = serial.lock() => guard
        };
        // A steer/follow-up shares this runtime's existing turn. Pin the same lock
        // through admission even if a terminal event arrives while opening.
        let turn_lock = self.try_session_turn(id)?.context("Session is busy")?;
        let n = self
            .open_admitted(id, &expected, stop, Some(&turn_lock))
            .await?;
        ensure!(
            expected
                .kind
                .is_none_or(|kind| (kind == SessionKind::SideChat) == n.read_only),
            "Session role changed; reload before sending"
        );
        let session_lock = self.lock(format!("session/{id}"));
        let _session = stop
            .run_until_cancelled(session_lock.lock())
            .await
            .context("Delegation aborted")?;
        ensure!(!stop.is_cancelled(), "Delegation aborted");
        let session = self.db.get(Sessions, id)?;
        expected.check(&session)?;
        let project = self.db.get(Projects, field(&session, "projectId")?)?;
        let (model, thinking) = self.effective_settings(&session, &project)?;
        let custom_gateway = self.custom_model_gateway(&n, &model).await?;
        let (smart_model, model_gen) = self.approval_model_snapshot();
        let side_chat = session["sessionKind"] == "side_chat";
        let main_context = side_chat
            .then(|| self.parent_transcript(&session))
            .transpose()?;
        let has_prior_user_msg = self
            .history
            .messages(id)?
            .iter()
            .any(|m| m.role == ChatMessageViewRole::User);
        let auto_title = side_chat
            && session["title"]
                .as_str()
                .is_some_and(|t| t.trim().is_empty() || t == "Side Chat")
            && !has_prior_user_msg;
        let auto_name_standard = !side_chat
            && session["scope"] != "subagent"
            && session["titleSource"] == "default"
            && !has_prior_user_msg;
        let already_running = {
            let _pausing = self.pausing.lock();
            let _aborting = self.aborting.lock();
            let _gate = self.input_gate.lock();
            ensure!(!stop.is_cancelled(), "Delegation aborted");
            let mut bindings = self.bindings.lock();
            let binding = bindings
                .get_mut(id)
                .filter(|b| {
                    !b.retiring && b.generation == n.generation && b.read_only == n.read_only
                })
                .context("session disconnected")?;
            let already_running = binding.busy;
            binding.prompt_admission = Arc::downgrade(&turn_lock);
            binding.turn_lock = Some(turn_lock.clone());
            drop(bindings);
            if !already_running {
                if let Err(error) = self.set_status_locked_for_role(id, "running", &expected) {
                    if let Some(b) = self.bindings.lock().get_mut(id) {
                        b.turn_lock = None;
                        b.busy = false;
                        self.retire_if_idle(id, b);
                    }
                    return Err(error);
                }
                if session["scope"] != "subagent" {
                    if let Some(binding) = self.bindings.lock().get_mut(id) {
                        binding.deferred_abort_notification = None;
                        binding.notification_turn = Some(NotificationTurn::default());
                    }
                }
            } else {
                expected.check(&self.db.get(Sessions, id)?)?;
            }
            already_running
        };
        let mut p = json!({"sessionId":id,"text":prompt.text,"customModelGateway":custom_gateway,
            "effectiveModel":model,"effectiveThinkingLevel":thinking,"smartApprovalModel":smart_model});
        if let Some(v) = behavior {
            p["streamingBehavior"] = json!(v)
        }
        let mut prev_side_context: Option<Option<String>> = None;
        if let Some(context) = main_context {
            p["mainSessionContext"] = json!(&context);
            if let Some(binding) = self.bindings.lock().get_mut(id) {
                binding.known_side_contexts.insert(context.clone());
                if already_running {
                    // A queued steer or follow-up mutates the runtime's live mainSessionContext
                    // while an earlier reply is still in flight, so an older runtime that omits
                    // `entrySideContexts` must fall back to the timestamp cutoff instead of
                    // attaching the steer's newer snapshot to the earlier reply.
                    binding.unambiguous_side_context = None;
                } else {
                    prev_side_context = Some(binding.unambiguous_side_context.replace(context));
                }
            }
        }
        let r = n.peer.request("session.prompt", p).await;
        let accepted = r.as_ref().is_ok_and(|r| r["accepted"] == true);
        if !accepted {
            if let Some(prev) = prev_side_context {
                if let Some(binding) = self.bindings.lock().get_mut(id) {
                    binding.unambiguous_side_context = prev;
                }
            }
        }
        if accepted {
            self.confirm_model(id, &n, model_gen);
        }
        // An ambiguous admission must finish closing before releasing its interprocess lock.
        if !accepted
            && !already_running
            && (!n.peer.alive()
                || r.as_ref()
                    .is_err_and(|e| !e.is::<RpcUnsentError>() && !e.is::<RpcResponseError>())
                || r.as_ref().is_ok_and(|v| !v["accepted"].is_boolean()))
        {
            let host = field(&session, "nodeHost")?;
            let lifecycle = self.lock(format!("node/{host}"));
            let _connected = lifecycle.lock().await;
            if self
                .nodes
                .lock()
                .get(&(host.into(), n.read_only))
                .is_some_and(|current| Arc::ptr_eq(current, &n))
            {
                if !n.peer.alive() {
                    self.stop_peer_and_dependents(host, n.read_only, NodeStop::Disconnected)
                        .await?;
                } else {
                    {
                        let _events = self.notification_gate.lock();
                        if let Some(b) = self.bindings.lock().get_mut(id) {
                            b.retiring = true;
                            b.retire_error = true;
                            if let Some(turn) = &mut b.notification_turn {
                                turn.error.get_or_insert_with(|| {
                                    r.as_ref()
                                        .err()
                                        .map(ToString::to_string)
                                        .unwrap_or_else(|| "Invalid prompt acknowledgement".into())
                                });
                            }
                        }
                    }
                    if self
                        .close_session_or_retire(host, &n, id, Some(&turn_lock))
                        .await?
                    {
                        let _gate = self.input_gate.lock();
                        if let Some(b) = self.bindings.lock().get_mut(id) {
                            b.retiring = false;
                            b.closing = true;
                        }
                    }
                }
            }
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
                if self.bindings.lock().get(id).is_some_and(|b| b.closing) {
                    self.release_locked(id);
                }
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
        if accepted && auto_title {
            let title = side_chat_title(&prompt.title_source);
            self.db.update::<AgentSessionRecord>(
                Sessions,
                id,
                json!({"title":title}),
                &["title"],
            )?;
        } else if accepted && auto_name_standard {
            self.spawn_initial_session_title(id, &prompt.title_source);
        }
        Ok(accepted)
    }
    fn try_session_turn(&self, id: &str) -> Result<Option<Arc<TurnLock>>> {
        let owned = self
            .bindings
            .lock()
            .get(id)
            .and_then(|b| b.turn_lock.clone());
        if let Some(lock) = owned.or_else(|| self.turns.lock().get(id).map(|t| t.turn_lock.clone()))
        {
            return Ok(Some(lock));
        }
        Ok(self.db.try_turn_lock(id)?.map(Arc::new))
    }
    fn live_node(&self, id: &str) -> Option<Arc<Node>> {
        self.bound_node(id).filter(|n| n.peer.alive())
    }
    fn bound_node(&self, id: &str) -> Option<Arc<Node>> {
        let gen = self.bindings.lock().get(id)?.generation.clone();
        self.nodes
            .lock()
            .values()
            .find(|n| n.generation == gen)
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
            return self.apply_config(id, p, None, None, stop).await;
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
            .policy_subtree(id)?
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
                        self.apply_config(sid, patch, Some(mode.clone()), parent.as_deref(), stop)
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
        expected_parent: Option<&str>,
        stop: &CancellationToken,
    ) -> Result<Value> {
        let prompt = self.lock(format!("prompt/{id}"));
        let _admission = stop
            .run_until_cancelled(prompt.lock())
            .await
            .context("Delegation aborted")?;
        let lock = self.lock(format!("session/{id}"));
        let _g = tokio::select! { biased;
            _ = stop.cancelled() => bail!("Delegation aborted"),
            guard = lock.lock() => guard,
        };
        let row = self.db.get(Sessions, id)?;
        let host = field(&row, "nodeHost")?;
        let lifecycle = self.lock(format!("node/{host}"));
        let node = {
            let _connected = tokio::select! { biased;
                _ = stop.cancelled() => bail!("Delegation aborted"),
                guard = lifecycle.lock() => guard,
            };
            self.config_node(id)
        };
        let turn = if node.is_some() || mode.is_some() {
            self.try_session_turn(id)?
        } else {
            None
        };
        ensure!(
            mode.is_none() || turn.is_some(),
            "Session is busy in another instance"
        );
        let s = self.db.get(Sessions, id)?;
        if expected_parent.is_some_and(|parent| s["parentSessionId"] != parent) {
            // Another desktop promoted the chat after the policy tree was enumerated.
            return Ok(s);
        }
        if let Some(n) = &node {
            if !self.config_binding_is_current(id, n, &s, turn.as_deref())? {
                // Discard this desktop's obsolete snapshot before applying the saved configuration.
                self.retire_config_binding(id, n, turn.as_ref(), false)
                    .await?;
                return self
                    .commit_config(id, &s, p, mode, None, turn.as_ref())
                    .await;
            }
        }
        self.commit_config(id, &s, p, mode, node, turn.as_ref())
            .await
    }

    fn config_binding_is_current(
        &self,
        id: &str,
        node: &Node,
        row: &Value,
        turn: Option<&TurnLock>,
    ) -> Result<bool> {
        let _events = self.notification_gate.lock();
        let _input = self.input_gate.lock();
        let mut bindings = self.bindings.lock();
        let b = bindings
            .get_mut(id)
            .filter(|b| b.generation == node.generation)
            .context("Session disconnected")?;
        ensure!(!b.retiring, "Runtime retirement unconfirmed");
        let current = turn.is_some()
            && b.read_only == (row["sessionKind"] == "side_chat")
            && b.history_digest.matches(&self.history.contents(id)?);
        b.retiring = !current;
        Ok(current)
    }

    async fn retire_config_binding(
        &self,
        id: &str,
        node: &Node,
        turn: Option<&Arc<TurnLock>>,
        fail_turn: bool,
    ) -> Result<()> {
        let row = self.db.get(Sessions, id)?;
        let host = field(&row, "nodeHost")?;
        let lifecycle = self.lock(format!("node/{host}"));
        let _connected = lifecycle.lock().await;
        if self
            .nodes
            .lock()
            .get(&(host.to_owned(), node.read_only))
            .is_none_or(|n| n.generation != node.generation)
        {
            return Ok(());
        }
        let busy = {
            let _events = self.notification_gate.lock();
            let _input = self.input_gate.lock();
            let mut bindings = self.bindings.lock();
            let Some(b) = bindings.get_mut(id) else {
                return Ok(());
            };
            b.retiring = true;
            b.retire_error = fail_turn && b.busy;
            b.retire_error
        };
        if self.close_session_or_retire(host, node, id, turn).await? {
            let _events = self.notification_gate.lock();
            let _gate = self.input_gate.lock();
            if busy {
                self.release_locked(id);
                if db::session_is_active(&self.db.get(Sessions, id)?) {
                    self.set_status_locked(id, "error")?;
                }
            } else {
                self.release_binding_locked(id);
            }
        }
        Ok(())
    }

    async fn runtime_config_payload(
        &self,
        n: &Node,
        id: &str,
        s: &Value,
        p: &Value,
    ) -> Result<Value> {
        let mut rpc = p.clone();
        rpc["sessionId"] = json!(id);
        let mut next = s.clone();
        for key in ["model", "thinkingLevel"] {
            if let Some(v) = p.get(key) {
                next[key] = v.clone();
            }
        }
        let project = self.db.get(Projects, field(s, "projectId")?)?;
        let (model, level) = self.effective_settings(&next, &project)?;
        if p.get("model").is_some() {
            rpc["model"] = model.clone();
        }
        if p.get("thinkingLevel").is_some() || p.get("model").is_some() {
            rpc["thinkingLevel"] = level;
        }
        rpc["customModelGateway"] = self.custom_model_gateway(n, &model).await?;
        Ok(rpc)
    }

    async fn commit_config(
        &self,
        id: &str,
        s: &Value,
        mut p: Value,
        mode: Option<ApprovalMode>,
        node: Option<Arc<Node>>,
        turn: Option<&Arc<TurnLock>>,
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
                Err(error) if relaxing || mode.is_none() => return Err(error),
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
                    if unsent || error.is::<RpcResponseError>() {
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
                            if let Err(isolation_error) = self.isolate_session(id, n, turn).await {
                                return Err(failure.context(format!(
                                    "Session isolation failed: {isolation_error:#}"
                                )));
                            }
                            return Err(failure);
                        }
                    } else {
                        self.isolate_session(id, n, turn).await?;
                    }
                } else if mode.as_ref().is_some_and(|m| {
                    m > &previous || (was_unconfirmed && m == &previous && *m != ApprovalMode::Auto)
                }) {
                    self.isolate_session(id, n, turn).await?;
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
                } else if !error.is::<RpcUnsentError>() && !error.is::<RpcResponseError>() {
                    self.retire_config_binding(id, n, turn, true).await?;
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
            if let Err(isolation_error) = self.isolate_session(id, n, turn).await {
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
            if let Some(pid) = updated["parentSessionId"]
                .as_str()
                .filter(|_| changed && updated["scope"] == "subagent")
            {
                let alias = self.folder(field(&updated, "folderId")?)?.alias;
                self.stream(
                    &self.db.get(Sessions, pid)?,
                    json!({"kind":"subagent_updated","subSession":updated,"folderAlias":alias}),
                )?;
            }
        }
        Ok(updated)
    }

    async fn isolate_session(
        &self,
        id: &str,
        node: &Node,
        turn: Option<&Arc<TurnLock>>,
    ) -> Result<()> {
        let row = self.db.get(Sessions, id)?;
        let host = field(&row, "nodeHost")?;
        let lifecycle = self.lock(format!("node/{host}"));
        let _connected = lifecycle.lock().await;
        {
            let _events = self.notification_gate.lock();
            let _gate = self.input_gate.lock();
            let mut bindings = self.bindings.lock();
            let Some(binding) = bindings
                .get_mut(id)
                .filter(|b| b.generation == node.generation)
            else {
                return Ok(());
            };
            binding.closing = true;
            binding.retiring = true;
            binding.retire_error = true;
            binding.turn_lock = turn.cloned();
            drop(bindings);
            self.cancel_pending_locked(id, "Approval policy could not be confirmed");
        }
        if let Some(turn) = self.turns.lock().get(id) {
            turn.stop.cancel();
        }
        // Start both RPCs immediately. Only a correlated close or confirmed process exit
        // releases the lock protecting this session's JSONL from another instance.
        let (_, closed) = tokio::join!(
            node.peer.request("session.abort", json!({"sessionId":id})),
            self.close_session_or_retire(host, node, id, turn),
        );
        if closed? {
            self.release(id);
            self.set_status(id, "error")?;
        }
        Ok(())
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
        patch: Value,
        sync_approval_model: bool,
    ) -> Result<(Value, Option<u64>)> {
        let mut rpc = self
            .runtime_config_payload(node, field(session, "id")?, session, &patch)
            .await?;
        let generation = sync_approval_model.then(|| {
            let (model, generation) = self.approval_model_snapshot();
            rpc["smartApprovalModel"] = json!(model);
            generation
        });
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
            Some(false) => return Err(RpcResponseError("config rejected".into()).into()),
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
                let turn = self.try_session_turn(&id)?;
                let s = self.db.get(Sessions, &id)?;
                if !self.config_binding_is_current(&id, &node, &s, turn.as_deref())? {
                    return self
                        .retire_config_binding(&id, &node, turn.as_ref(), false)
                        .await;
                }
                let (rpc, generation) = self.prepare_config_rpc(&node, &s, json!({}), true).await?;
                let result = self.send_config(&node, &id, rpc, generation).await;
                if result
                    .as_ref()
                    .is_err_and(|e| !e.is::<RpcUnsentError>() && !e.is::<RpcResponseError>())
                {
                    self.retire_config_binding(&id, &node, turn.as_ref(), true)
                        .await?;
                }
                result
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
        self.delete_cascade(Projects, id, &ExpectedRole::default())
            .await
    }

    pub async fn remove_folder(&self, id: &str) -> Result<DeleteCascadeResult> {
        self.delete_cascade(Folders, id, &ExpectedRole::default())
            .await
    }

    pub async fn delete_session(&self, id: &str) -> Result<DeleteCascadeResult> {
        self.delete_session_checked(id, &ExpectedRole::default())
            .await
    }

    pub async fn delete_session_checked(
        &self,
        id: &str,
        expected: &ExpectedRole,
    ) -> Result<DeleteCascadeResult> {
        self.delete_cascade(Sessions, id, expected).await
    }

    fn restore_preserved_sessions<'a>(&self, ids: impl IntoIterator<Item = &'a (String, bool)>) {
        for (id, read_only) in ids {
            // A different instance may already be using the preserved session.
            let Ok(Some(_lock)) = self.db.try_turn_lock(id) else {
                continue;
            };
            if self.db.get(Sessions, id).is_ok_and(|s| {
                (s["sessionKind"] == "side_chat") == *read_only
                    && matches!(
                        s["status"].as_str(),
                        Some(
                            "closed"
                                | "running"
                                | "starting"
                                | "waiting_input"
                                | "waiting_approval"
                        )
                    )
            }) {
                if let Err(error) = self.set_status(id, "idle") {
                    log::warn!("Could not restore preserved session status {id}: {error}");
                }
            }
        }
    }

    async fn delete_cascade(
        &self,
        table: db::Table,
        id: &str,
        expected: &ExpectedRole,
    ) -> Result<DeleteCascadeResult> {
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
            ids = self.db.cascade_sessions(table, id, expected)?;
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
                closed.push((child.clone(), b.read_only));
            }
            self.cancel_pending(child, "Session closing");
            if let Some(n) = self.bound_node(child) {
                if let Err(e) = n
                    .peer
                    .request("session.close", json!({"sessionId":child}))
                    .await
                    .and_then(|result| {
                        ensure!(result["closed"].is_boolean(), "invalid session.close reply");
                        Ok(())
                    })
                {
                    let row = self.db.get(Sessions, child)?;
                    let host = field(&row, "nodeHost")?;
                    let lifecycle = self.lock(format!("node/{host}"));
                    let _connected = lifecycle.lock().await;
                    if self
                        .bound_node(child)
                        .is_some_and(|current| Arc::ptr_eq(&current, &n))
                    {
                        Box::pin(self.stop_peer_and_dependents(
                            host,
                            n.read_only,
                            NodeStop::Requested,
                        ))
                        .await?;
                    }
                    self.restore_preserved_sessions(&closed);
                    return Err(e);
                }
            }
            self.release(child);
        }
        // SQLite applies all foreign-key cascades atomically in this single DELETE.
        let (deleted, deleted_session_ids) = match self.db.delete_cascade(table, id, expected) {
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
        let removed: HashSet<_> = deleted_session_ids.iter().collect();
        self.restore_preserved_sessions(closed.iter().filter(|(id, _)| !removed.contains(id)));
        for child in &deleted_session_ids {
            if let Err(error) = std::fs::remove_file(self.db.turn_lock_path(child)?) {
                if error.kind() != std::io::ErrorKind::NotFound {
                    log::warn!("Could not remove deleted session lock {child}: {error}");
                }
            }
            if let Err(error) = self.history.remove(child) {
                log::warn!("Could not remove deleted session history {child}: {error}");
            }
        }
        if deleted && matches!(table, Projects) {
            if let Err(error) = self.memory.remove_project(id) {
                log::warn!("Could not remove deleted project memory {id}: {error}");
            }
        }
        self.cleanup_session_title_state(&deleted_session_ids);
        drop(gates);
        Ok(DeleteCascadeResult {
            deleted,
            deleted_session_ids,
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
            .filter(|b| b.busy && !b.closing && !b.retiring)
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
            .filter(|b| {
                b.generation == gen
                    && b.busy
                    && !b.closing
                    && !b.retiring
                    && b.active_turn == received
            })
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
        if self.bindings.lock().get(id).is_none_or(|b| b.retiring) {
            // The close reply can precede trailing notifications on a shared node.
            return Ok(Value::Null);
        }
        let s = self.owned(gen, id)?;
        if s["nodeHost"] == "local" {
            if let Some(n) = self.live_node(id) {
                *n.last_used.lock() = Instant::now();
            }
        }
        if method == "event.jsonlAppend" {
            let lines: Vec<String> = serde_json::from_value(p["lines"].clone())?;
            let entries = self.history.append(id, &lines)?;
            if let Some(b) = self.bindings.lock().get_mut(id) {
                b.history_digest.append(&lines);
                b.live_messages
                    .record_persisted_entries(&entries.assistant_ids);
            }
            if s["sessionKind"] == "side_chat" && !entries.assistant_ids.is_empty() {
                let reported: HashMap<&str, &str> = p["entrySideContexts"]
                    .as_array()
                    .into_iter()
                    .flatten()
                    .filter_map(|item| {
                        Some((item["entryId"].as_str()?, item["mainContext"].as_str()?))
                    })
                    .collect();
                let has_reported = p.get("entrySideContexts").is_some();
                let verified: Vec<(String, String)> = {
                    let bindings = self.bindings.lock();
                    bindings
                        .get(id)
                        .map(|binding| {
                            entries
                                .assistant_ids
                                .iter()
                                .filter_map(|entry_id| {
                                    if let Some(&ctx) = reported.get(entry_id.as_str()) {
                                        if binding.known_side_contexts.contains(ctx) {
                                            Some((entry_id.clone(), ctx.to_owned()))
                                        } else {
                                            log::warn!(
                                                "Ignoring unverified Side Chat context for {id}/{entry_id}"
                                            );
                                            None
                                        }
                                    } else if !has_reported {
                                        binding
                                            .unambiguous_side_context
                                            .as_ref()
                                            .map(|ctx| (entry_id.clone(), ctx.clone()))
                                    } else {
                                        None
                                    }
                                })
                                .collect()
                        })
                        .unwrap_or_default()
                };
                for (entry_id, ctx) in verified {
                    if let Err(error) = self.db.record_side_chat_reply_context(id, &entry_id, &ctx)
                    {
                        log::warn!(
                            "Could not record Side Chat reply context for {id}/{entry_id}: {error:#}"
                        );
                    }
                }
            }
            let result = serde::Deserialize::deserialize(&p)
                .map_err(anyhow::Error::from)
                .and_then(|metadata| {
                    self.db.insert_usage(
                        &s,
                        &entries.usage,
                        &metadata,
                        &mut self.pending_timings.lock(),
                        chrono::Utc::now(),
                    )
                });
            self.usage_index_result(id, &s, result);
            for (message, entry) in persisted_pairs(&p) {
                {
                    let bindings = self.bindings.lock();
                    let Some(binding) = bindings.get(id) else {
                        break;
                    };
                    let live = &binding.live_messages;
                    if !entries.assistant_ids.contains(entry) || !live.allows(message, entry) {
                        log::warn!("Ignoring invalid message mapping in session {id}: {message} -> {entry}");
                        continue;
                    }
                    if live.persisted_message_to_entry.contains_key(message) {
                        continue;
                    }
                }
                self.stream(
                    &s,
                    json!({"kind":"message_persisted","messageId":message,"entryId":entry}),
                )?;
                if let Some(binding) = self.bindings.lock().get_mut(id) {
                    binding.live_messages.bind(message, entry);
                }
            }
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
        if let Some(binding) = self.bindings.lock().get_mut(id) {
            binding.live_messages.observe(&mut event.payload);
        }
        let payload = serde_json::to_value(&event.payload)?;
        let kind = field(&payload, "kind")?;
        ensure!(
            s["sessionKind"] != "side_chat" || kind != "todo_updated",
            "Side Chat is read-only"
        );
        if matches!(
            kind,
            "message_persisted"
                | "subagent_spawned"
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
        let mut bindings = self.bindings.lock();
        let Some(b) = bindings.get_mut(id).filter(|b| !b.retiring) else {
            return Ok(None);
        };
        if *status == SessionStatus::Running {
            let new_turn = turn_id.context("Running event missing turnId")?;
            if b.closing || new_turn <= b.latest_turn {
                return Ok(None);
            }
            // The previous turn can settle while a new prompt is still in flight.
            // Bind its running notification to the lock pinned by that admission.
            if b.turn_lock.is_none() {
                b.turn_lock = Some(match b.prompt_admission.upgrade() {
                    Some(lock) => lock,
                    None => Arc::new(self.db.try_turn_lock(id)?.context("Session is busy")?),
                });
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
        let opening_idle =
            *status == SessionStatus::Idle && turn_id.is_none() && b.turn_lock.is_none();
        let Some(session) = self
            .db
            .runtime_status(id, status, b.read_only, opening_idle)?
        else {
            // The stale peer must stop if it started a turn under its old role.
            ensure!(*status != SessionStatus::Running, "Session role changed");
            return Ok(None);
        };
        let settled = matches!(
            status,
            SessionStatus::Idle
                | SessionStatus::Error
                | SessionStatus::Closed
                | SessionStatus::Paused
        );
        let mut finished = None;
        b.busy = !settled;
        if settled {
            b.active_turn = None;
            b.turn_lock = None;
            finished = b.notification_turn.take();
        } else if *status == SessionStatus::Running && session["scope"] != "subagent" {
            b.deferred_abort_notification = None;
            b.notification_turn = Some(NotificationTurn::default());
        }
        b.closing |= *status == SessionStatus::Closed;
        if settled {
            self.retire_if_idle(id, b);
        }
        drop(bindings);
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

    async fn callback(
        self: &Arc<Self>,
        gen: &str,
        read_only: bool,
        m: &str,
        mut p: Value,
    ) -> Result<Value> {
        if read_only && m.starts_with("host.") {
            ensure!(
                matches!(
                    m,
                    "host.project.get"
                        | "host.folder.list"
                        | "host.folder.get"
                        | "host.server.list"
                        | "host.server.get"
                        | "host.session.list"
                        | "host.session.read"
                        | "host.task.list"
                        | "host.task.get"
                        | "host.memory.list"
                        | "host.memory.read"
                ),
                "Side Chat is read-only"
            );
        }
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
            ensure!(s["sessionKind"] != "side_chat", "Side Chat is read-only");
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
            let s = self.owned(gen, &a.session_id)?;
            if s["sessionKind"] == "side_chat" {
                return Ok(
                    json!({"requestId":a.id, "approved":false, "reason":"Side Chat is read-only"}),
                );
            }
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
        if matches!(m, "host.memory.write" | "host.memory.edit") {
            if let Some(id) = p["sessionId"].as_str() {
                let s = self.owned(gen, id)?;
                ensure!(
                    s["projectId"] == project && s["sessionKind"] != "side_chat",
                    "Invalid session for memory mutation (Side Chat is read-only)"
                );
            }
        }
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
            "host.session.list" => self.list_project_sessions(gen, project, &p)?,
            "host.session.read" => self.read_project_session(gen, project, &p)?,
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
                ensure!(
                    session["sessionKind"] != "side_chat",
                    "Side Chat is read-only"
                );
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
        let file = self.core.instance_lock.lock();
        // A forked child may still hold a duplicate until exec. Unlock this
        // instance's file description explicitly before acquiring exclusive access.
        file.unlock()?;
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
        let mut stop = self.core.prompt_expansion_stop.lock();
        if !self.core.exiting.load(Ordering::SeqCst) {
            *stop = CancellationToken::new();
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
    #[cfg(unix)]
    #[tokio::test]
    async fn inherited_copy_of_instance_fd_does_not_block_update() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let core = Core::new(
            dir.path().into(),
            dir.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let _inherited = core.instance_lock.lock().try_clone()?;
        assert!(core
            .pause_work_for_update()
            .await
            .try_exclusive_instance()?);
        Ok(())
    }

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
        attach_role_with_abort(core, host, false, abort_reply)
    }
    pub(super) fn attach_role(
        core: &Arc<Core>,
        host: &str,
        read_only: bool,
    ) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>) {
        attach_role_with_abort(core, host, read_only, || std::future::ready(Ok(true)))
    }
    fn attach_role_with_abort<F>(
        core: &Arc<Core>,
        host: &str,
        read_only: bool,
        abort_reply: impl Fn() -> F + Send + Sync + 'static,
    ) -> (Peer, mpsc::UnboundedReceiver<(String, Value)>)
    where
        F: std::future::Future<Output = std::result::Result<bool, &'static str>> + Send,
    {
        let (tx, rx) = mpsc::unbounded_channel();
        let abort_reply = Arc::new(abort_reply);
        let peer = attach_role_with_timeout(
            core,
            host,
            read_only,
            Arc::new(move |m, p| {
                let tx = tx.clone();
                let abort_reply = abort_reply.clone();
                async move {
                    tx.send((m.clone(), p.clone()))?;
                    Ok(match m.as_str() {
                        "runtime.ping" => json!({"sideChat":true}),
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
        attach_role_with_timeout(core, host, false, handler, timeout)
    }
    fn attach_role_with_timeout(
        core: &Arc<Core>,
        host: &str,
        read_only: bool,
        handler: Handler,
        timeout: Duration,
    ) -> Peer {
        let (desktop, runtime) = tokio::io::duplex(131072);
        let (r, w) = tokio::io::split(desktop);
        let generation = db::id();
        let peer =
            Peer::spawn_with_timeout(r, w, core.handler(generation.clone(), read_only), timeout);
        core.nodes.lock().insert(
            (host.into(), read_only),
            Arc::new(Node {
                read_only,
                supports_session_title: false,
                remote_channel: None,
                last_used: Mutex::new(Instant::now()),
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

    #[test]
    fn side_chat_auto_title_counts_unicode_characters() {
        assert_eq!(side_chat_title("  one  \t two "), "one two");
        assert_eq!(side_chat_title("\u{feff}\t "), "Side Chat");
        assert_eq!(side_chat_title(&"🙂".repeat(32)), "🙂".repeat(32));
        assert_eq!(
            side_chat_title(&"🙂".repeat(33)),
            format!("{}…", "🙂".repeat(32))
        );
    }

    #[tokio::test]
    async fn inherited_side_chat_settings_and_tool_context_refresh_on_turn() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (_peer, mut calls) = attach_role(&core, "local", true);
        let provider = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
        let model_b = format!("{provider}/b");
        let model_c = format!("{provider}/c");
        let models: Vec<_> = ["b", "c"]
            .into_iter()
            .map(|id| {
                json!({"id":id, "name":id,
            "enabled":true,"contextWindow":16384,"maxTokens":512,"modalities":["text"],
            "thinkingLevels":["off","low","high"],"defaultThinkingLevel":"low"})
            })
            .collect();
        core.model_settings.save(serde_json::from_value(json!({
            "builtinProviders":{}, "customProviders":[{
                "id":provider, "name":"Test", "baseUrl":"http://127.0.0.1:8765/v1",
                "enabled":true, "maxTokensField":"max_tokens", "models":models
            }]
        }))?)?;
        let project = core.db.project(
            None,
            &json!({"name":"Fixture","defaultModel":"a"}),
            &ApprovalMode::Auto,
        )?;
        let main = core.db.session(&json!({"scope":"project","projectId":project["id"],"model":model_b,"thinkingLevel":"low"}), None)?;
        let id = field(&main, "id")?;
        let side = core
            .create_side_chat(&serde_json::from_value(json!({"parentSessionId":id}))?)
            .await?;
        assert!(side.model.is_none() && side.thinking_level.is_none());
        assert_eq!(calls.try_recv()?.0, "runtime.ping");
        let (_, open) = calls.try_recv()?;
        assert_eq!(open["effectiveModel"], model_b);
        assert_eq!(open["effectiveThinkingLevel"], "low");
        assert_eq!(open["customModelGateway"]["providers"][0]["id"], provider);
        core.config(id, json!({"model":model_c,"thinkingLevel":"high"}))
            .await?;
        let tool = |m| json!({"type":"message","message":m}).to_string();
        core.history.append(id, &[
            tool(json!({"role":"assistant","content":[{"type":"toolCall","id":"t","name":"read","arguments":{"path":"notes"}}]})),
            tool(json!({"role":"toolResult","toolCallId":"t","content":[{"type":"text","text":format!("completed output {} END", "文".repeat(1500))}]})),
        ])?;
        core.prompt(&side.id, "result?", None, Default::default())
            .await?;
        let (method, prompt) = calls.try_recv()?;
        assert_eq!(method, "session.prompt");
        assert_eq!(prompt["effectiveModel"], model_c);
        assert_eq!(prompt["effectiveThinkingLevel"], "high");
        assert_eq!(prompt["customModelGateway"], open["customModelGateway"]);
        let transcript = field(&prompt, "mainSessionContext")?;
        assert!(
            transcript.contains(r#"{"path":"notes"}"#) && transcript.contains("completed output")
        );
        assert!(!transcript.contains("END"));
        Ok(())
    }
    #[tokio::test]
    async fn side_chat_prompt_rejects_out_of_band_promotion_before_peer_selection() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let other = Db::open(&root.path().join("marisa.db"))?;
        let (_writable, mut writes) = attach(&core, "local");
        let (_readonly, mut reads) = attach_role(&core, "local", true);
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let main = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let parent_id = field(&main, "id")?;
        for role in [
            ExpectedRole::default(),
            ExpectedRole {
                kind: Some(SessionKind::SideChat),
                parent: Some(Some(parent_id.into())),
            },
        ] {
            let side = core.db.session(
                &json!({"scope":"project","sessionKind":"side_chat","projectId":project["id"]}),
                Some(parent_id),
            )?;
            let id = field(&side, "id")?;
            let lock = core.lock(format!("session/{id}"));
            let guard = lock.lock().await;
            let future = core.prompt(id, "side question", None, role);
            tokio::pin!(future);
            // Drive the first read and prompt admission, then block the second read inside open.
            assert!(futures_util::poll!(future.as_mut()).is_pending());
            assert!(core.lock(format!("prompt/{id}")).try_lock().is_err());
            other.update::<AgentSessionRecord>(
                Sessions,
                id,
                json!({"sessionKind":"standard","parentSessionId":null}),
                &["sessionKind", "parentSessionId"],
            )?;
            drop(guard);
            assert!(future
                .await
                .unwrap_err()
                .to_string()
                .contains("Session role changed"));
            assert!(writes.try_recv().is_err() && reads.try_recv().is_err());
            assert_eq!(other.get(Sessions, id)?["status"], "idle");
        }
        Ok(())
    }

    #[tokio::test]
    async fn active_side_chat_turn_excludes_other_instances_until_settlement() -> Result<()> {
        let root = tempfile::tempdir()?;
        let open = || {
            Core::new(
                root.path().into(),
                root.path().into(),
                Arc::new(|_, _| Ok(())),
            )
        };
        let owner = open()?;
        let (_runtime, _requests) = attach_role(&owner, "local", true);
        let project = owner
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let parent = owner
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let chat = owner
            .create_side_chat(&serde_json::from_value(
                json!({"parentSessionId":parent["id"]}),
            )?)
            .await?;
        let id = &chat.id;
        assert!(
            owner
                .prompt(id, "question", None, Default::default())
                .await?
        );
        let event = |core: &Core, status: &str, turn: Option<u64>| {
            let generation = core.live_node(id).unwrap().generation.clone();
            core.incoming(&generation, "event.session", json!({"sessionId":id,"rootSessionId":parent["id"],
                "timestamp":"now","payload":{"kind":"status_changed","status":status,"turnId":turn}}))
        };
        event(&owner, "running", Some(1))?;
        let other = open()?;
        assert_eq!(other.db.get(Sessions, id)?["status"], "running");
        let (_second_runtime, _requests) = attach_role(&other, "local", true);
        other.open(id).await?;
        event(&other, "idle", None)?;
        assert_eq!(other.db.get(Sessions, id)?["status"], "running");
        assert_eq!(
            other
                .promote_side_chat(id, None)
                .await
                .unwrap_err()
                .to_string(),
            "Side Chat is busy"
        );
        // Even a stale SQLite status cannot grant permission to promote or start another turn.
        other.db.update::<AgentSessionRecord>(
            Sessions,
            id,
            json!({"status":"idle"}),
            &["status"],
        )?;
        assert_eq!(
            other
                .promote_side_chat(id, None)
                .await
                .unwrap_err()
                .to_string(),
            "Side Chat is busy"
        );
        assert!(other
            .prompt(id, "another", None, Default::default())
            .await
            .is_err());
        event(&owner, "idle", Some(1))?;
        assert!(other
            .promote_side_chat(id, None)
            .await?
            .parent_session_id
            .is_none());
        assert!(other.db.turn_lock_path(id)?.is_file());
        other.delete_session(id).await?;
        assert!(!other.db.turn_lock_path(id)?.exists());
        Ok(())
    }

    #[tokio::test]
    async fn lost_prompt_reply_keeps_turn_lock_until_close_is_confirmed() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let other = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let closing = CancellationToken::new();
        let confirm = CancellationToken::new();
        let _runtime = attach_role_with_timeout(
            &core,
            "local",
            true,
            Arc::new({
                let closing = closing.clone();
                let confirm = confirm.clone();
                move |method, params| {
                    let closing = closing.clone();
                    let confirm = confirm.clone();
                    async move {
                        Ok(match method.as_str() {
                            "runtime.ping" => json!({"sideChat":true}),
                            "session.open" => json!({"sessionId":params["session"]["id"]}),
                            "session.prompt" => return std::future::pending().await,
                            "session.close" => {
                                closing.cancel();
                                confirm.cancelled().await;
                                json!({"closed":true})
                            }
                            _ => bail!("unexpected RPC {method}"),
                        })
                    }
                    .boxed()
                }
            }),
            Duration::from_millis(250),
        );
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let parent = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let chat = core
            .create_side_chat(&serde_json::from_value(
                json!({"parentSessionId":parent["id"]}),
            )?)
            .await?;
        let prompt = core.prompt(&chat.id, "question", None, Default::default());
        let promotion = async {
            tokio::time::timeout(Duration::from_secs(3), closing.cancelled()).await?;
            assert_eq!(
                other
                    .promote_side_chat(&chat.id, None)
                    .await
                    .unwrap_err()
                    .to_string(),
                "Side Chat is busy"
            );
            confirm.cancel();
            Ok::<_, anyhow::Error>(())
        };
        let (result, checked) = tokio::join!(prompt, promotion);
        checked?;
        assert!(result.unwrap_err().is::<tokio::time::error::Elapsed>());
        assert!(other
            .promote_side_chat(&chat.id, None)
            .await?
            .parent_session_id
            .is_none());
        Ok(())
    }

    fn shared_instance(root: &std::path::Path) -> Result<Arc<Core>> {
        Core::new(root.into(), root.into(), Arc::new(|_, _| Ok(())))
    }

    fn project_session(core: &Core) -> Result<Value> {
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        core.db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)
    }

    #[tokio::test]
    async fn mcp_changes_close_idle_sessions_and_defer_busy_ones_until_settled() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = shared_instance(root.path())?;
        let idle = project_session(&core)?;
        let active = project_session(&core)?;
        let idle_id = field(&idle, "id")?;
        let active_id = field(&active, "id")?;
        let (_peer, mut calls) = attach(&core, "local");
        core.open(idle_id).await?;
        let node = core.open(active_id).await?;
        for _ in 0..2 {
            let (method, open) = calls.try_recv()?;
            assert_eq!(method, "session.open");
            assert_eq!(open["skillsConfig"]["skills"], json!([]));
            assert_eq!(
                open["mcpConfig"]["configPath"],
                json!(root.path().join("pi-agent/mcp.json"))
            );
        }
        let status = |status: &str| {
            core.incoming(&node.generation, "event.session",
            json!({"sessionId":active_id,"rootSessionId":active_id,"timestamp":"now","payload":{"kind":"status_changed","status":status,"turnId":1}}))
        };
        status("running")?;
        core.emit_state_changed(StateChangeScope::Mcp, None);
        let next = tokio::time::timeout(Duration::from_secs(2), calls.recv())
            .await?
            .unwrap();
        assert_eq!(next, ("session.close".into(), json!({"sessionId":idle_id})));
        core.open(active_id).await?;
        assert!(calls.try_recv().is_err());
        assert!(core.bindings.lock().get(active_id).unwrap().busy);
        status("idle")?;
        let next = tokio::time::timeout(Duration::from_secs(2), calls.recv())
            .await?
            .unwrap();
        assert_eq!(
            next,
            ("session.close".into(), json!({"sessionId":active_id}))
        );
        core.open(active_id).await?;
        assert_eq!(calls.try_recv()?.0, "session.open");
        Ok(())
    }

    #[tokio::test]
    async fn local_side_chat_refreshes_skills_and_ignores_mcp_changes() -> Result<()> {
        use crate::commands::{self, App};
        let root = tempfile::tempdir()?;
        let core = shared_instance(root.path())?;
        let parent = project_session(&core)?;
        let chat = core.db.session(
            &json!({"scope":"project","sessionKind":"side_chat","projectId":parent["projectId"]}),
            parent["id"].as_str(),
        )?;
        let id = field(&chat, "id")?;
        let (_peer, mut calls) = attach_role(&core, "local", true);
        core.open(id).await?;
        assert_eq!(calls.try_recv()?.0, "runtime.ping");
        assert_eq!(calls.try_recv()?.1["skillsConfig"]["skills"], json!([]));
        core.emit_state_changed(StateChangeScope::Mcp, None);
        core.open(id).await?;
        assert!(calls.try_recv().is_err());
        let item = commands::create_skill(App(&core), serde_json::from_value(
            json!({"name":"fixture","description":"test","body":"body","disableModelInvocation":true}))?)
            .await.map_err(|e| e.0)?;
        assert_eq!(
            tokio::time::timeout(Duration::from_secs(2), calls.recv())
                .await?
                .unwrap()
                .0,
            "session.close"
        );
        core.open(id).await?;
        assert_eq!(calls.try_recv()?.0, "runtime.ping");
        let (method, open) = calls.try_recv()?;
        assert_eq!(method, "session.open");
        assert_eq!(open["skillsConfig"]["skills"][0]["filePath"], item.id);
        assert_eq!(
            open["skillsConfig"]["skills"][0]["disableModelInvocation"],
            true
        );
        assert!(open.get("mcpConfig").is_none());
        Ok(())
    }

    #[tokio::test]
    async fn connection_test_forwards_validated_draft_to_local_runtime() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = shared_instance(root.path())?;
        let _peer = attach_with(
            &core,
            "local",
            Arc::new(|method, params| {
                async move {
            assert_eq!(method,"runtime.testMcpServer");
            assert_eq!(params["config"]["command"],"cat");
            assert!(params.get("cwd").is_none());
            assert!(params["configPath"].as_str().unwrap().ends_with("mcp.json"));
            Ok(json!({"name":params["name"],"status":"needs_auth","tools":[],"hasResources":false,"durationMs":8}))
        }.boxed()
            }),
        );
        let result = core.test_mcp_server(serde_json::from_value(json!({"name":"test","server":{"name":"test","transport":"stdio","enabled":true,"command":"cat","exposure":"deferred"}}))?).await?;
        assert_eq!(result.status, McpConnectionTestStatus::NeedsAuth);
        assert!(!core.mcp_settings.path.exists());
        Ok(())
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn double_rpc_timeout_keeps_turn_lock_until_process_exit() -> Result<()> {
        for confirm_exit in [true, false] {
            let root = tempfile::tempdir()?;
            let owner = shared_instance(root.path())?;
            let other = shared_instance(root.path())?;
            let parent = project_session(&owner)?;
            let chat = owner.db.session(
                &json!({"scope":"project","sessionKind":"side_chat","projectId":parent["projectId"]}),
                parent["id"].as_str(),
            )?;
            let id = field(&chat, "id")?;
            // Answer ping/open, then stay alive beyond both RPC deadlines and stdin EOF.
            let mut child = tokio::process::Command::new("/bin/sh")
                .args([
                    "-c",
                    r#"
                    read -r ping && echo "$1"
                    read -r open && echo "$2"
                    read -r prompt && read -r close || exit 1
                    exec sleep 30
                "#,
                    "runtime",
                    &json!({"jsonrpc":"2.0","id":"host-1","result":{"sideChat":true}}).to_string(),
                    &json!({"jsonrpc":"2.0","id":"host-2","result":{"sessionId":id}}).to_string(),
                ])
                .stdin(std::process::Stdio::piped())
                .stdout(std::process::Stdio::piped())
                .kill_on_drop(true)
                .spawn()?;
            let generation = db::id();
            let peer = Peer::spawn_with_timeout(
                child.stdout.take().unwrap(),
                child.stdin.take().unwrap(),
                owner.handler(generation.clone(), true),
                Duration::from_millis(250),
            );
            let disconnected = peer.closed();
            let (exit, exited) = watch::channel(false);
            owner.nodes.lock().insert(
                ("local".into(), true),
                Arc::new(Node {
                    generation,
                    peer,
                    read_only: true,
                    supports_session_title: false,
                    remote: None,
                    remote_channel: None,
                    last_used: Mutex::new(Instant::now()),
                    exited: Some(exited),
                    local_model_gateway: OnceCell::new(),
                }),
            );
            let observe = async {
                tokio::time::timeout(Duration::from_secs(3), disconnected.cancelled()).await?;
                assert_eq!(other.db.get(Sessions, id)?["status"], "running");
                assert!(other
                    .promote_side_chat(id, None)
                    .await
                    .unwrap_err()
                    .to_string()
                    .contains("busy"));
                assert!(child.try_wait()?.is_none());
                if confirm_exit {
                    child.kill().await?;
                    assert!(child.try_wait()?.is_some());
                    exit.send_replace(true);
                }
                drop(exit);
                Ok::<_, anyhow::Error>(())
            };
            let (prompt, checked) = tokio::join!(
                owner.prompt(id, "question", None, Default::default()),
                observe
            );
            checked?;
            let error = prompt.unwrap_err();
            if confirm_exit {
                assert!(error.is::<tokio::time::error::Elapsed>());
                assert_eq!(other.db.get(Sessions, id)?["status"], "error");
                other.promote_side_chat(id, None).await?;
            } else {
                assert!(error.to_string().contains("confirm local sidecar exit"));
                assert_eq!(other.db.get(Sessions, id)?["status"], "running");
                assert!(other.db.try_turn_lock(id)?.is_none());
                child.kill().await?;
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn session_refresh_skips_a_running_session_deleted_after_the_snapshot() -> Result<()> {
        let root = tempfile::tempdir()?;
        let reader = shared_instance(root.path())?;
        let writer = shared_instance(root.path())?;
        let survivor = project_session(&reader)?;
        let project = field(&survivor, "projectId")?;
        let stale = writer
            .db
            .session(&json!({"scope":"project","projectId":project}), None)?;
        let id = field(&stale, "id")?;
        writer.set_status(id, "running")?;
        let snapshot = reader.db.list(Sessions, Some(project))?;
        assert_eq!(snapshot[1]["status"], "running");
        assert!(writer.delete_session(id).await?.deleted);
        assert!(reader
            .recover_session_for_read(snapshot.into_iter().nth(1).unwrap())?
            .is_none());
        assert_eq!(reader.list_sessions(Some(project))?, [survivor]);
        assert_eq!(
            reader.get_session(id).unwrap_err().to_string(),
            "sessions record not found"
        );
        assert!(!reader.db.turn_lock_path(id)?.exists());
        Ok(())
    }

    #[tokio::test]
    async fn session_reads_heal_abandoned_turns_and_preserve_locked_turns() -> Result<()> {
        let root = tempfile::tempdir()?;
        let owner = shared_instance(root.path())?;
        let reader = shared_instance(root.path())?;
        let abandoned = project_session(&owner)?;
        let project = field(&abandoned, "projectId")?;
        let abandoned = field(&abandoned, "id")?;
        let live = owner
            .db
            .session(&json!({"scope":"project","projectId":project}), None)?;
        let live = field(&live, "id")?;
        let _live_turn = owner.db.try_turn_lock(live)?.unwrap();
        owner.set_status(live, "running")?;

        for status in ["starting", "running", "waiting_approval", "waiting_input"] {
            let turn = owner.db.try_turn_lock(abandoned)?.unwrap();
            owner.set_status(abandoned, status)?;
            assert_eq!(reader.get_session(abandoned)?["status"], status);
            drop(turn);
            let rows = reader.list_sessions(Some(project))?;
            assert_eq!(
                rows.iter().find(|r| r["id"] == abandoned).unwrap()["status"],
                "idle"
            );
            assert_eq!(
                rows.iter().find(|r| r["id"] == live).unwrap()["status"],
                "running"
            );
            assert_eq!(owner.db.get(Sessions, abandoned)?["status"], "idle");
            owner.set_status(abandoned, status)?;
            assert_eq!(reader.get_session(abandoned)?["status"], "idle");
        }
        Ok(())
    }

    #[tokio::test]
    async fn already_open_instance_recovers_running_chat_after_owner_crash() -> Result<()> {
        let root = tempfile::tempdir()?;
        let owner = shared_instance(root.path())?;
        let parent = project_session(&owner)?;
        let (_runtime, _calls) = attach_role(&owner, "local", true);
        let chat = owner
            .create_side_chat(&serde_json::from_value(
                json!({"parentSessionId":parent["id"]}),
            )?)
            .await?;
        let lock = owner.db.try_turn_lock(&chat.id)?.unwrap();
        owner.set_status(&chat.id, "running")?;
        let other = shared_instance(root.path())?;
        assert!(other.promote_side_chat(&chat.id, None).await.is_err());
        drop(lock);
        assert_eq!(other.db.get(Sessions, &chat.id)?["status"], "running");
        let promoted = other.promote_side_chat(&chat.id, None).await?;
        assert!(promoted.parent_session_id.is_none());
        let row = other.db.get(Sessions, &chat.id)?;
        assert_eq!(row["status"], "idle");
        assert_eq!(row["sessionKind"], "standard");

        let main_id = field(&parent, "id")?;
        let lock = owner.db.try_turn_lock(main_id)?.unwrap();
        owner.set_status(main_id, "running")?;
        drop(lock);
        let (_runtime, _calls) = attach(&other, "local");
        assert!(
            other
                .prompt(main_id, "recover", None, Default::default())
                .await?
        );
        Ok(())
    }

    #[tokio::test]
    async fn config_holds_the_turn_through_flush_and_discards_a_busy_binding() -> Result<()> {
        let root = tempfile::tempdir()?;
        let local = shared_instance(root.path())?;
        let other = shared_instance(root.path())?;
        let row = project_session(&local)?;
        let id = field(&row, "id")?;
        let (calls, mut requests) = mpsc::unbounded_channel();
        let proceed = CancellationToken::new();
        let peer = attach_with(
            &local,
            "local",
            Arc::new({
                let proceed = proceed.clone();
                move |method, params| {
                    let proceed = proceed.clone();
                    let calls = calls.clone();
                    async move {
                        calls.send(method.clone())?;
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.updateConfig" => {
                                proceed.cancelled().await;
                                Ok(json!({"ok":true}))
                            }
                            "session.close" => Ok(json!({"closed":true})),
                            _ => bail!("unexpected {method}"),
                        }
                    }
                    .boxed()
                }
            }),
        );
        local.open(id).await?;
        assert_eq!(requests.try_recv()?, "session.open");
        let flush = async {
            assert_eq!(requests.recv().await.unwrap(), "session.updateConfig");
            assert!(other.db.try_turn_lock(id)?.is_none());
            let entry = json!({"type":"thinking_level_change","id":"cfg","parentId":null,"thinkingLevel":"high"}).to_string();
            peer.request("event.jsonlAppend", json!({"sessionId":id,"lines":[entry]}))
                .await?;
            proceed.cancel();
            Ok::<_, anyhow::Error>(())
        };
        tokio::try_join!(local.config(id, json!({"thinkingLevel":"high"})), flush)?;
        local.config(id, json!({"thinkingLevel":"medium"})).await?;
        assert_eq!(requests.try_recv()?, "session.updateConfig");
        let _other_turn = other.db.try_turn_lock(id)?.unwrap();
        other.set_status(id, "running")?;
        let saved = local.config(id, json!({"thinkingLevel":"low"})).await?;
        assert_eq!(requests.try_recv()?, "session.close");
        assert!(requests.try_recv().is_err());
        assert_eq!(saved["thinkingLevel"], "low");
        assert_eq!(other.get_session(id)?["status"], "running");
        assert!(local.live_node(id).is_none());
        Ok(())
    }

    #[tokio::test]
    async fn rejected_config_preserves_running_turn_and_final_history() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = shared_instance(root.path())?;
        let session = project_session(&core)?;
        let id = field(&session, "id")?;
        let (calls, mut requests) = mpsc::unbounded_channel();
        let peer = attach_with(
            &core,
            "local",
            Arc::new(move |method, params| {
                let calls = calls.clone();
                async move {
                    calls.send(method.clone())?;
                    Ok(match method.as_str() {
                        "session.open" => json!({"sessionId":params["session"]["id"]}),
                        "session.prompt" => json!({"accepted":true}),
                        "session.updateConfig" if params["thinkingLevel"] == "low" => {
                            json!({"ok":false})
                        }
                        "session.updateConfig" => bail!("model unavailable"),
                        "session.close" => json!({"closed":true}),
                        _ => bail!("unexpected RPC {method}"),
                    })
                }
                .boxed()
            }),
        );
        assert!(core.prompt(id, "hello", None, Default::default()).await?);
        assert_eq!(requests.try_recv()?, "session.open");
        assert_eq!(requests.try_recv()?, "session.prompt");
        let status = |status| {
            peer.request(
                "event.session",
                json!({"sessionId":id,"rootSessionId":id,
            "timestamp":"now","payload":{"kind":"status_changed","status":status,"turnId":1}}),
            )
        };
        status("running").await?;

        // Gateway preparation cannot read the provider settings.
        let settings = root.path().join("model-settings.json");
        std::fs::write(&settings, "{")?;
        let error = core
            .config(id, json!({"model":"marisa-custom-test/model"}))
            .await
            .unwrap_err();
        assert!(error.is::<serde_json::Error>());
        assert!(requests.try_recv().is_err());
        std::fs::remove_file(settings)?;

        for (level, reason) in [("low", "config rejected"), ("high", "model unavailable")] {
            let error = core
                .config(id, json!({"thinkingLevel":level}))
                .await
                .unwrap_err();
            assert_eq!(error.to_string(), reason);
            assert_eq!(requests.try_recv()?, "session.updateConfig");
            assert!(requests.try_recv().is_err());
        }
        let row = core.db.get(Sessions, id)?;
        assert_eq!(row["status"], "running");
        assert_eq!(row["model"], session["model"]);
        assert_eq!(row["thinkingLevel"], session["thinkingLevel"]);
        assert!(core.db.try_turn_lock(id)?.is_none());
        assert!(!core.bindings.lock()[id].retiring);
        let entry = json!({"type":"message","id":"final","parentId":null,
            "message":{"role":"assistant","content":[{"type":"text","text":"done"}]}})
        .to_string();
        peer.request("event.jsonlAppend", json!({"sessionId":id,"lines":[entry]}))
            .await?;
        status("idle").await?;
        assert_eq!(core.history.lines(id)?, [entry]);
        assert_eq!(core.db.get(Sessions, id)?["status"], "idle");
        assert!(core.db.try_turn_lock(id)?.is_some());
        Ok(())
    }

    #[tokio::test]
    async fn config_timeout_retires_binding_before_another_instance_can_append() -> Result<()> {
        check_unconfirmed_config(false, ConfigFailure::UpdateTimeout).await
    }

    #[tokio::test]
    async fn running_config_timeout_publishes_error_after_confirmed_close() -> Result<()> {
        check_unconfirmed_config(true, ConfigFailure::UpdateTimeout).await
    }

    #[tokio::test]
    async fn malformed_config_reply_retires_running_turn() -> Result<()> {
        check_unconfirmed_config(true, ConfigFailure::MalformedReply).await
    }

    #[tokio::test]
    async fn running_config_and_close_timeouts_publish_error_only_after_runtime_exit() -> Result<()>
    {
        check_unconfirmed_config(true, ConfigFailure::UpdateAndCloseTimeout).await
    }

    #[derive(Clone, Copy, PartialEq, Eq)]
    enum ConfigFailure {
        UpdateTimeout,
        MalformedReply,
        UpdateAndCloseTimeout,
    }

    async fn check_unconfirmed_config(running: bool, failure: ConfigFailure) -> Result<()> {
        let root = tempfile::tempdir()?;
        let (events, mut statuses) = mpsc::unbounded_channel();
        let a = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(move |name, event| {
                if name == "marisa://session-stream" && event["payload"]["kind"] == "status_changed"
                {
                    events.send(event["payload"]["status"].clone())?;
                }
                Ok(())
            }),
        )?;
        let b = shared_instance(root.path())?;
        let session = project_session(&a)?;
        let id = field(&session, "id")?;
        let closing = CancellationToken::new();
        let confirm = CancellationToken::new();
        let peer_a = attach_with_timeout(
            &a,
            "local",
            Arc::new({
                let closing = closing.clone();
                let confirm = confirm.clone();
                move |method, params| {
                    let closing = closing.clone();
                    let confirm = confirm.clone();
                    async move {
                        Ok(match method.as_str() {
                            "session.open" => json!({"sessionId":params["session"]["id"]}),
                            "session.prompt" => json!({"accepted":true}),
                            "session.updateConfig" if failure == ConfigFailure::MalformedReply => {
                                json!({"ok":"false"})
                            }
                            "session.updateConfig" => return std::future::pending().await,
                            "session.close" => {
                                closing.cancel();
                                confirm.cancelled().await;
                                json!({"closed":true})
                            }
                            _ => bail!("unexpected RPC {method}"),
                        })
                    }
                    .boxed()
                }
            }),
            Duration::from_millis(500),
        );
        let (exit, exited) = watch::channel(false);
        if failure == ConfigFailure::UpdateAndCloseTimeout {
            let mut nodes = a.nodes.lock();
            let node = nodes.get_mut(&("local".into(), false)).unwrap();
            Arc::get_mut(node).unwrap().exited = Some(exited);
        }
        let (peer_b, _calls) = attach(&b, "local");
        if running {
            assert!(a.prompt(id, "A1", None, Default::default()).await?);
            assert_eq!(statuses.try_recv()?, "running");
        } else {
            a.open(id).await?;
        }
        let stale = json!({"type":"thinking_level_change","id":"cfg","parentId":null,"thinkingLevel":"high"}).to_string();
        let late_flush =
            || peer_a.request("event.jsonlAppend", json!({"sessionId":id,"lines":[stale]}));
        let check_close = async {
            tokio::time::timeout(Duration::from_secs(3), closing.cancelled()).await?;
            assert!(a.bindings.lock()[id].retiring);
            assert!(b.db.try_turn_lock(id)?.is_none());
            late_flush().await?;
            assert!(a.history.lines(id)?.is_empty());
            if running {
                assert_eq!(a.db.get(Sessions, id)?["status"], "running");
            }
            assert!(statuses.try_recv().is_err());
            if failure == ConfigFailure::UpdateAndCloseTimeout {
                tokio::time::timeout(Duration::from_secs(3), peer_a.closed().cancelled()).await?;
                assert_eq!(a.db.get(Sessions, id)?["status"], "running");
                assert!(b.db.try_turn_lock(id)?.is_none());
                assert!(statuses.try_recv().is_err());
                exit.send(true)?;
            } else {
                confirm.cancel();
            }
            Ok::<_, anyhow::Error>(())
        };
        let (result, checked) =
            tokio::join!(a.config(id, json!({"thinkingLevel":"high"})), check_close);
        checked?;
        let error = result.unwrap_err();
        if failure == ConfigFailure::MalformedReply {
            assert_eq!(error.to_string(), "invalid session.updateConfig response");
        } else {
            assert!(error.is::<tokio::time::error::Elapsed>());
        }
        if running {
            assert_eq!(a.db.get(Sessions, id)?["status"], "error");
            assert_eq!(statuses.try_recv()?, "error");
            assert!(statuses.try_recv().is_err());
        } else {
            assert_eq!(a.db.get(Sessions, id)?["status"], session["status"]);
            assert!(statuses.try_recv().is_err());
        }
        assert!(!a.bindings.lock().contains_key(id));
        assert!(b.prompt(id, "B1", None, Default::default()).await?);
        let b1 = json!({"type":"message","id":"B1","parentId":null,"message":{"role":"user","content":"B1"}}).to_string();
        peer_b
            .request("event.jsonlAppend", json!({"sessionId":id,"lines":[b1]}))
            .await?;
        if failure != ConfigFailure::UpdateAndCloseTimeout {
            late_flush().await?;
        }
        assert_eq!(a.history.lines(id)?, [b1]);
        Ok(())
    }

    #[tokio::test]
    async fn config_closes_a_side_chat_binding_after_external_promotion() -> Result<()> {
        let root = tempfile::tempdir()?;
        let a = shared_instance(root.path())?;
        let b = shared_instance(root.path())?;
        let (_peer, mut calls) = attach_role(&a, "local", true);
        let parent = project_session(&a)?;
        let chat = a
            .create_side_chat(&serde_json::from_value(
                json!({"parentSessionId":parent["id"]}),
            )?)
            .await?;
        assert_eq!(calls.try_recv()?.0, "runtime.ping");
        assert_eq!(calls.try_recv()?.0, "session.open");
        b.promote_side_chat(&chat.id, None).await?;
        let saved = a.config(&chat.id, json!({"thinkingLevel":"high"})).await?;
        assert_eq!(saved["sessionKind"], "standard");
        assert_eq!(saved["thinkingLevel"], "high");
        assert_eq!(calls.try_recv()?.0, "session.close");
        assert!(calls.try_recv().is_err());
        assert!(a.live_node(&chat.id).is_none());
        Ok(())
    }

    #[tokio::test]
    async fn switching_instances_reopens_with_the_latest_conversation() -> Result<()> {
        check_switched_conversation(false).await
    }

    #[tokio::test]
    async fn changing_config_after_another_instances_turn_preserves_the_active_branch() -> Result<()>
    {
        check_switched_conversation(true).await
    }

    async fn check_switched_conversation(change_config: bool) -> Result<()> {
        let root = tempfile::tempdir()?;
        let a = shared_instance(root.path())?;
        let b = shared_instance(root.path())?;
        let (pa, mut calls_a) = attach(&a, "local");
        let (pb, mut calls_b) = attach(&b, "local");
        let session = project_session(&a)?;
        let id = field(&session, "id")?;
        let header = json!({"type":"session","id":id}).to_string();
        let message = |text: &str, parent: Option<&str>| {
            json!({"type":"message","id":text,
            "parentId":parent,"message":{"role":"user","content":text}})
            .to_string()
        };
        let a1 = message("A1", None);
        let b1 = message("B1", Some("A1"));
        let settle = |peer: Peer, lines: Vec<String>| async move {
            let status = |s| {
                json!({"sessionId":id,"rootSessionId":id,"timestamp":"now",
                "payload":{"kind":"status_changed","status":s,"turnId":1}})
            };
            peer.request("event.session", status("running")).await?;
            peer.request("event.jsonlAppend", json!({"sessionId":id,"lines":lines}))
                .await?;
            peer.request("event.session", status("idle")).await?;
            Ok::<_, anyhow::Error>(())
        };
        assert!(a.prompt(id, "A1", None, Default::default()).await?);
        assert_eq!(calls_a.try_recv()?.0, "session.open");
        assert_eq!(calls_a.try_recv()?.1["text"], "A1");
        settle(pa.clone(), vec![header.clone(), a1.clone()]).await?;
        a.open(id).await?;
        assert!(calls_a.try_recv().is_err());
        assert!(b.prompt(id, "B1", None, Default::default()).await?);
        assert_eq!(
            calls_b.try_recv()?.1["initialJsonlLines"],
            json!([header, a1])
        );
        assert_eq!(calls_b.try_recv()?.1["text"], "B1");
        settle(pb.clone(), vec![b1.clone()]).await?;
        if change_config {
            let updated = a.config(id, json!({"thinkingLevel":"high"})).await?;
            assert_eq!(updated["thinkingLevel"], "high");
            assert_eq!(calls_a.try_recv()?.0, "session.close");
            assert!(calls_a.try_recv().is_err());
            assert!(!a.bindings.lock().contains_key(id));
        }
        assert!(a.prompt(id, "A2", None, Default::default()).await?);
        if !change_config {
            assert_eq!(calls_a.try_recv()?.0, "session.close");
        }
        let (method, reopened) = calls_a.try_recv()?;
        assert_eq!(method, "session.open");
        assert_eq!(reopened["initialJsonlLines"], json!([header, a1, b1]));
        let (method, prompt) = calls_a.try_recv()?;
        assert_eq!(method, "session.prompt");
        assert_eq!(prompt["text"], "A2");
        if change_config {
            assert_eq!(reopened["effectiveThinkingLevel"], "high");
            assert_eq!(prompt["effectiveThinkingLevel"], "high");
            let leaf: Value =
                serde_json::from_str(reopened["initialJsonlLines"][2].as_str().unwrap())?;
            assert_eq!(leaf["parentId"], "A1");
            let a2 = message("A2", leaf["id"].as_str());
            settle(pa, vec![a2.clone()]).await?;
            assert_eq!(a.history.lines(id)?, [header, a1, b1, a2]);
        }
        Ok(())
    }

    #[tokio::test]
    async fn guarded_delete_preserves_a_side_chat_promoted_before_or_during_close() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = shared_instance(root.path())?;
        let other = shared_instance(root.path())?;
        let parent = project_session(&core)?;
        let parent_id = field(&parent, "id")?;
        let _runtime = attach_role_with_timeout(
            &core,
            "local",
            true,
            Arc::new({
                let other = other.clone();
                move |method, params| {
                    let other = other.clone();
                    async move {
                        Ok(match method.as_str() {
                            "runtime.ping" => json!({"sideChat":true}),
                            "session.open" => json!({"sessionId":params["session"]["id"]}),
                            "session.close" => {
                                other
                                    .promote_side_chat(field(&params, "sessionId")?, None)
                                    .await?;
                                json!({"closed":true})
                            }
                            _ => bail!("unexpected RPC {method}"),
                        })
                    }
                    .boxed()
                }
            }),
            Duration::from_secs(5),
        );
        let chat = core
            .create_side_chat(&serde_json::from_value(
                json!({"parentSessionId":parent_id}),
            )?)
            .await?;
        let id = &chat.id;
        let history =
            vec![json!({"type":"message","message":{"role":"user","content":"keep"}}).to_string()];
        core.history.append(id, &history)?;
        let wrong_parent = ExpectedRole {
            kind: None,
            parent: Some(None),
        };
        let expected = ExpectedRole {
            kind: Some(SessionKind::SideChat),
            parent: Some(Some(parent_id.into())),
        };
        assert!(core
            .delete_session_checked(id, &wrong_parent)
            .await
            .unwrap_err()
            .to_string()
            .contains("Session role changed"));
        assert!(core.live_node(id).is_some());
        assert!(core
            .delete_session_checked(id, &expected)
            .await
            .unwrap_err()
            .to_string()
            .contains("Session role changed"));
        assert!(core.live_node(id).is_none());
        let promoted = other.db.get(Sessions, id)?;
        assert_eq!(promoted["sessionKind"], "standard");
        assert!(promoted["parentSessionId"].is_null());
        assert_eq!(promoted["status"], "idle");
        assert_eq!(other.history.lines(id)?, history);

        let (_writable, _calls) = attach(&core, "local");
        core.open(id).await?;
        assert!(core
            .delete_session_checked(id, &expected)
            .await
            .unwrap_err()
            .to_string()
            .contains("Session role changed"));
        assert!(core.live_node(id).is_some());
        assert_eq!(other.db.get(Sessions, id)?["sessionKind"], "standard");
        assert_eq!(other.history.lines(id)?, history);
        let missing = core
            .delete_session_checked("already-gone", &expected)
            .await?;
        assert!(!missing.deleted && missing.deleted_session_ids.is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn cascade_preserves_chat_promoted_after_close_snapshot() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let other = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (_runtime, _requests) = attach_role(&core, "local", true);
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let parent = core
            .db
            .session(&json!({"scope":"project","projectId":project["id"]}), None)?;
        let pid = field(&parent, "id")?;
        let chat = core
            .create_side_chat(&serde_json::from_value(json!({"parentSessionId":pid}))?)
            .await?;
        let id = &chat.id;
        let history = vec![
            json!({"type":"message","message":{"role":"user","content":"survives"}}).to_string(),
        ];
        core.history.append(id, &history)?;
        let close = core.lock(format!("session/{id}"));
        let guard = close.lock().await;
        let deletion = core.delete_session(pid);
        tokio::pin!(deletion);
        assert!(futures_util::poll!(deletion.as_mut()).is_pending());
        assert!(core.aborting.lock().contains_key(id));
        other
            .promote_side_chat(id, Some("Independent".into()))
            .await?;
        // A late close from the old read-only runtime must preserve the new role's status.
        let gen = core.live_node(id).unwrap().generation.clone();
        core.incoming(
            &gen,
            "event.session",
            json!({"sessionId":id,"rootSessionId":pid,
            "timestamp":"now","payload":{"kind":"status_changed","status":"closed"}}),
        )?;
        drop(guard);
        let result = deletion.await?;
        assert!(result.deleted);
        assert_eq!(result.deleted_session_ids, [pid]);
        let preserved = other.db.get(Sessions, id)?;
        assert!(preserved["parentSessionId"].is_null());
        assert_eq!(preserved["title"], "Independent");
        assert_eq!(preserved["status"], "idle");
        assert_eq!(other.history.lines(id)?, history);
        assert!(other.db.turn_lock_path(id)?.is_file());
        Ok(())
    }

    #[tokio::test]
    async fn promotion_keeps_parent_model_and_effort_when_project_default_differs() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project = core.db.project(
            None,
            &json!({"name":"p","defaultModel":"A"}),
            &ApprovalMode::Auto,
        )?;
        let main = core.db.session(&json!({"scope":"project","projectId":project["id"],"model":"B","thinkingLevel":"high"}), None)?;
        for (model, level, expected_model, expected_level) in [
            (None, None, "B", "high"),
            (Some("C"), None, "C", "high"),
            (None, Some("low"), "B", "low"),
        ] {
            let side = core.db.session(&json!({"scope":"project","sessionKind":"side_chat","projectId":project["id"],"model":model,"thinkingLevel":level}), main["id"].as_str())?;
            let promoted = core.promote_side_chat(field(&side, "id")?, None).await?;
            assert!(promoted.parent_session_id.is_none());
            let saved = core.db.get(Sessions, &promoted.id)?;
            assert_eq!(saved["model"], expected_model);
            assert_eq!(saved["thinkingLevel"], expected_level);
        }
        Ok(())
    }

    #[test]
    fn parent_transcript_includes_tool_output_diff_and_distinct_patch() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let id = "parent";
        let mut lines = Vec::new();
        for (call, details) in [
            (
                "edit1",
                json!({"diff":"-before\n+after","patch":"+extra hunk"}),
            ),
            ("edit2", json!({"patch":"+patch only"})),
            (
                "edit3",
                json!({"diff":"+same change","patch":"+same change"}),
            ),
        ] {
            lines.push(json!({"type":"message","message":{"role":"assistant","content":[{"type":"toolCall","id":call,"name":"edit","arguments":{"path":"foo.ts"}}]}}).to_string());
            lines.push(json!({"type":"message","message":{"role":"toolResult","toolCallId":call,"content":"Successfully replaced foo.ts","details":details}}).to_string());
        }
        core.history.append(id, &lines)?;
        let transcript = core.parent_transcript(&json!({"parentSessionId":id}))?;
        for excerpt in [
            "Successfully replaced foo.ts",
            r#"{"path":"foo.ts"}"#,
            "-before\n+after",
            "+extra hunk",
            "+patch only",
        ] {
            assert!(transcript.contains(excerpt));
        }
        assert_eq!(transcript.matches("+same change").count(), 1);
        Ok(())
    }

    #[tokio::test]
    async fn side_chat_context_permissions_lifecycle_and_promotion() -> Result<()> {
        let root = tempfile::tempdir()?;
        let core = Core::new(
            root.path().into(),
            root.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let (peer, mut calls) = attach_role(&core, "local", true);
        let (standard, mut main_calls) = attach(&core, "local");
        let project = core
            .db
            .project(None, &json!({"name":"Fixture"}), &ApprovalMode::Auto)?;
        let pid = field(&project, "id")?;
        let main = core
            .db
            .session(&json!({"scope":"project", "projectId":pid}), None)?;
        let main_id = field(&main, "id")?;
        let msg = |role, text: &str| {
            json!({"type":"message","message":{"role":role,"content":text}}).to_string()
        };
        core.history.append(main_id, &[msg("user", "original")])?;
        let input = |id: &str| CreateSideChatInput {
            parent_session_id: id.into(),
            title: None,
            model: None,
            thinking_level: None,
        };
        let side = core.create_side_chat(&input(main_id)).await?;
        let id = &side.id;
        assert_eq!(calls.try_recv()?.0, "runtime.ping");
        let (_, open) = calls.try_recv()?;
        assert_eq!(open["mainSessionContext"], "User: original");
        assert_eq!(open["initialJsonlLines"], json!([]));
        assert_eq!(open["readOnly"], true);
        assert_eq!(open["rootSessionId"], id.as_str());
        assert_eq!(side.parent_session_id.as_deref(), Some(main_id));
        assert!(core
            .prompt(
                id,
                "wrong parent",
                None,
                ExpectedRole {
                    kind: Some(SessionKind::SideChat),
                    parent: Some(None)
                }
            )
            .await
            .unwrap_err()
            .to_string()
            .contains("Session role changed"));
        assert!(calls.try_recv().is_err());
        assert!(core.create_side_chat(&input(id)).await.is_err());
        let second = core.create_side_chat(&input(main_id)).await?;
        assert_ne!(id, &second.id);
        assert_eq!(core.db.subtree(main_id)?, vec![main_id]);
        assert_eq!(
            core.subagent(&main, "list", &json!({})).await?["subagents"],
            json!([])
        );
        assert!(core
            .subagent(&main, "read", &json!({"subSessionId":id}))
            .await
            .is_err());
        assert!(core.promote_side_chat(main_id, None).await.is_err());
        while calls.try_recv().is_ok() {}
        core.history
            .append(main_id, &[msg("assistant", "latest")])?;
        assert!(
            core.prompt(id, "  first   side\nquestion ", None, Default::default())
                .await?
        );
        let (method, p) = calls.try_recv()?;
        assert_eq!(method, "session.prompt");
        assert_eq!(
            p["mainSessionContext"],
            "User: original\n\nAssistant: latest"
        );
        assert_eq!(core.db.get(Sessions, id)?["title"], "first side question");
        assert!(core
            .promote_side_chat(id, None)
            .await
            .unwrap_err()
            .to_string()
            .contains("busy"));
        let frame = json!({"sessionId":id,"lines":[msg("user","first side question")]});
        peer.request("event.jsonlAppend", frame).await?;
        assert_eq!(core.history.messages(id)?.len(), 1);
        assert_eq!(core.history.messages(main_id)?.len(), 2);

        let args = json!({"projectId":pid,"sessionId":id,"parentSessionId":id,"path":"blocked.md","content":"blocked"});
        for method in [
            "host.task.create",
            "host.task.update",
            "host.memory.write",
            "host.memory.edit",
            "host.subagent.create",
            "host.subagent.list",
        ] {
            assert!(peer
                .request(method, args.clone())
                .await
                .unwrap_err()
                .to_string()
                .contains("read-only"));
        }
        assert!(peer
            .request(
                "host.memory.write",
                json!({"projectId":pid,"path":"blocked.md","content":"x"})
            )
            .await
            .is_err());
        assert!(core.memory.read(pid, "blocked.md")?.is_none());
        let approval = peer.request("host.approval.request",json!({"request":{"id":"denied","sessionId":id,"rootSessionId":id,
            "toolCallId":"call","toolName":"edit","args":{},"cwd":"/","nodeHost":"local","source":"ask_mode","createdAt":"now"}})).await;
        assert!(approval.unwrap_err().to_string().contains("read-only"));
        assert!(core.approval_list().is_empty());
        let question = peer
            .request(
                "host.question.request",
                json!({"request":{"id":"denied","sessionId":id,"rootSessionId":id,
            "toolCallId":"call","cwd":"/","nodeHost":"local","questions":[],"createdAt":"now"}}),
            )
            .await;
        assert!(question.unwrap_err().to_string().contains("read-only"));
        assert!(peer
            .request("host.project.get", json!({"projectId":pid}))
            .await
            .is_ok());
        core.open(main_id).await?;
        assert_ne!(
            core.live_node(main_id).unwrap().generation,
            core.live_node(id).unwrap().generation
        );
        let write =
            json!({"projectId":pid,"sessionId":main_id,"path":"standard.md","content":"ok"});
        assert!(peer
            .request("host.memory.write", write.clone())
            .await
            .unwrap_err()
            .to_string()
            .contains("read-only"));
        assert!(core.memory.read(pid, "standard.md")?.is_none());
        standard.request("host.memory.write", write).await?;
        assert_eq!(core.memory.read(pid, "standard.md")?.as_deref(), Some("ok"));
        assert_eq!(main_calls.try_recv()?.0, "session.open");
        core.abort(main_id).await?;
        assert_eq!(main_calls.try_recv()?.1["sessionId"], main_id);
        assert!(calls.try_recv().is_err());
        assert_eq!(core.db.get(Sessions, id)?["status"], "running");
        core.abort(id).await?;
        assert_eq!(calls.try_recv()?.1["sessionId"], id.as_str());
        core.history
            .append(main_id, &[msg("user", &"文".repeat(30_000))])?;
        core.prompt(id, "second side question", None, Default::default())
            .await?;
        let (_, p) = calls.try_recv()?;
        let context = field(&p, "mainSessionContext")?;
        assert!(context.starts_with("User: 文") && context.chars().count() <= 28_000);
        assert_eq!(core.db.get(Sessions, id)?["title"], "first side question");
        assert!(core.abort(id).await?);
        calls.try_recv()?;
        let promoted = core.promote_side_chat(id, Some("Formal".into())).await?;
        assert_eq!(calls.try_recv()?.0, "session.close");
        assert_eq!(promoted.session_kind, Some(SessionKind::Standard));
        assert!(promoted.parent_session_id.is_none());
        assert_eq!(promoted.title, "Formal");
        assert!(!core.bindings.lock().contains_key(id));
        for expected in [
            ExpectedRole {
                kind: Some(SessionKind::SideChat),
                parent: None,
            },
            ExpectedRole {
                kind: None,
                parent: Some(Some(main_id.to_owned())),
            },
        ] {
            assert!(core
                .prompt(id, "stale", None, expected)
                .await
                .unwrap_err()
                .to_string()
                .contains("Session role changed"));
            assert!(main_calls.try_recv().is_err());
        }
        core.prompt(id, "new task", None, Default::default())
            .await?;
        let (_, p) = main_calls.try_recv()?;
        assert!(p["readOnly"].is_null() && p["mainSessionContext"].is_null());
        assert_eq!(p["initialJsonlLines"].as_array().unwrap().len(), 1);
        let removed = core.delete_session(main_id).await?;
        assert!(
            removed.deleted_session_ids.contains(&second.id)
                && !removed.deleted_session_ids.contains(id)
        );
        assert!(core.db.get(Sessions, &second.id).is_err());
        assert_eq!(core.history.messages(id)?[0].content, "first side question");
        Ok(())
    }

    #[tokio::test]
    async fn side_chat_rejects_an_agent_without_read_only_support_before_open() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let _peer = attach_role_with_timeout(
            &core,
            "local",
            true,
            Arc::new(|method, _| {
                async move {
                    ensure!(method == "runtime.ping", "unexpected {method}");
                    Ok(json!({"turnIds":true,"agentTools":true}))
                }
                .boxed()
            }),
            Duration::from_secs(120),
        );
        let project = core
            .db
            .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
        let main = core
            .db
            .session(&json!({"projectId":project["id"],"scope":"project"}), None)?;
        let input = serde_json::from_value(json!({"parentSessionId":main["id"]}))?;
        assert!(core
            .create_side_chat(&input)
            .await
            .unwrap_err()
            .to_string()
            .contains("Update marisa-agent"));
        assert_eq!(
            core.db.list(Sessions, Some(field(&project, "id")?))?,
            vec![main]
        );
        assert!(core.bindings.lock().is_empty());
        Ok(())
    }

    #[tokio::test]
    async fn side_chats_survive_restart_then_cascade_with_folder_or_project() -> Result<()> {
        for container in [Folders, Projects] {
            let tmp = tempfile::tempdir()?;
            let new_core = || {
                Core::new(
                    tmp.path().into(),
                    tmp.path().into(),
                    Arc::new(|_, _| Ok(())),
                )
            };
            let core = new_core()?;
            let (_peer, _calls) = attach_role(&core, "local", true);
            let project = core
                .db
                .project(None, &json!({"name":"p"}), &ApprovalMode::Auto)?;
            let folder = core.db.folder(None,&json!({"projectId":project["id"],"alias":"f","path":tmp.path(),"locationType":"local"}))?;
            let main = core.db.session(
                &json!({"projectId":project["id"],"folderId":folder["id"],"scope":"folder"}),
                None,
            )?;
            let side = core
                .create_side_chat(&serde_json::from_value(
                    json!({"parentSessionId":main["id"]}),
                )?)
                .await?;
            assert_eq!(json!(side.folder_id), folder["id"]);
            core.history.append(
                &side.id,
                &[
                    json!({"type":"message","message":{"role":"user","content":"saved"}})
                        .to_string(),
                ],
            )?;
            drop(core);
            let core = new_core()?;
            assert_eq!(core.db.get(Sessions, &side.id)?["sessionKind"], "side_chat");
            assert_eq!(core.history.messages(&side.id)?[0].content, "saved");
            let id = if matches!(container, Folders) {
                &folder
            } else {
                &project
            };
            let deleted = core
                .delete_cascade(container, field(id, "id")?, &ExpectedRole::default())
                .await?;
            assert!(deleted.deleted_session_ids.contains(&side.id));
            assert!(
                core.db.get(Sessions, &side.id).is_err()
                    && core.history.lines(&side.id)?.is_empty()
            );
        }
        Ok(())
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
            false,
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
        let prompt = core.prompt(id, "hello", None, Default::default());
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

    #[tokio::test]
    async fn update_cancels_expansion_tokens_and_reopens_with_a_fresh_token() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let core = Core::new(
            tmp.path().join("marisa"),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let pending = core.prompt_expansion_token()?;
        let gate = core.pause_work_for_update().await;
        assert!(pending.is_cancelled());
        assert!(core.prompt_expansion_token().is_err());
        drop(gate);
        let next = core.prompt_expansion_token()?;
        assert!(!next.is_cancelled());
        assert!(pending.is_cancelled());
        core.shutdown().await;
        assert!(next.is_cancelled());
        assert!(core.prompt_expansion_token().is_err());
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
            assert!(!core.nodes.lock().contains_key(&(id.to_owned(), false)));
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
        let first_turn = core
            .active_subagent_turn(leaf)
            .context("missing first turn")?;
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
                for mode in ["steer", "followUp"] {
                    assert!(
                        !core
                            .queue_subagent(
                                leaf,
                                "Old turn instruction",
                                mode,
                                Some(first_turn.clone())
                            )
                            .await?
                    );
                }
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
                .prompt(sid, "late follow-up", Some("followUp"), Default::default())
                .await
                .unwrap_err()
                .to_string()
                .contains("resume"));
            let (method, params) = remote_calls.recv().await.unwrap();
            assert_eq!(method, "session.followUp");
            assert_eq!(params["turnId"], 1);
            assert!(core
                .prompt(sid, "fresh", None, Default::default())
                .await
                .is_err());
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
                .prompt(&id, "late", Some(mode), Default::default())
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
                assert!(!core.nodes.lock()[&("local".into(), false)].peer.alive());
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
                let parent_id = parent_id.clone();
                move |method, params| {
                    let disposed = disposed.clone();
                    let close_count = close_count.clone();
                    let peer_slot = peer_slot.clone();
                    let parent_id = parent_id.clone();
                    async move {
                        match method.as_str() {
                            "session.open" => Ok(json!({"sessionId":params["session"]["id"]})),
                            "session.close" => {
                                let sid = field(&params, "sessionId")?.to_owned();
                                // Deliver runtime's `status_changed: closed` notification before replying or stalling.
                                let peer =
                                    peer_slot.lock().clone().context("missing runtime peer")?;
                                peer.request(
                                    "event.session",
                                    json!({
                                        "sessionId": sid,
                                        "rootSessionId": parent_id,
                                        "timestamp": "now",
                                        "payload": {"kind":"status_changed","status":"closed"}
                                    }),
                                )
                                .await?;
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
            Duration::from_secs(1),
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
        core.prompt(id, "work", None, Default::default()).await?;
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
        let handler = core.handler(generation, false);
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
                    assert!(
                        core.prompt(id, "cross boundary", Some("followUp"), Default::default())
                            .await?
                    );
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
                core.prompt(id, "next turn", None, Default::default())
                    .await?;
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
