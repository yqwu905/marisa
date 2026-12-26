use anyhow::{anyhow, ensure, Context, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{
    collections::HashSet,
    fs::{File, TryLockError},
    path::{Path, PathBuf},
    sync::Arc,
};

use crate::models::*;

mod experiments;

pub fn now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}
pub fn id() -> String {
    uuid::Uuid::new_v4().to_string()
}
pub fn field<'a>(v: &'a Value, k: &str) -> Result<&'a str> {
    v[k].as_str().ok_or_else(|| anyhow!("missing {k}"))
}
pub fn patch(mut record: Value, changes: &Value, allowed: &[&str]) -> Result<Value> {
    let obj = changes
        .as_object()
        .ok_or_else(|| anyhow!("expected object"))?;
    for (k, v) in obj {
        ensure!(
            allowed.contains(&k.as_str()),
            "unknown or immutable field {k}"
        );
        record[k] = v.clone();
    }
    Ok(record)
}
pub fn session_is_active(session: &Value) -> bool {
    matches!(
        session["status"].as_str(),
        Some("starting" | "running" | "waiting_approval" | "waiting_input")
    )
}
pub const ARCHIVE_BUSY: &str = "会话正在运行，请先停止后再归档";
pub const MAX_MANUAL_TITLE_CHARS: usize = 120;
pub const MAX_SUBAGENT_DEPTH: usize = 3;
#[derive(Default)]
pub struct ExpectedRole {
    pub kind: Option<SessionKind>,
    pub parent: Option<Option<String>>,
}
impl ExpectedRole {
    pub fn observed(session: &Value) -> Self {
        let kind = if session["sessionKind"] == "side_chat" {
            SessionKind::SideChat
        } else {
            SessionKind::Standard
        };
        Self {
            kind: Some(kind),
            parent: Some(session["parentSessionId"].as_str().map(str::to_owned)),
        }
    }

    fn matches(&self, session: &Value) -> bool {
        let side_chat = session["sessionKind"] == "side_chat";
        self.kind
            .is_none_or(|kind| (kind == SessionKind::SideChat) == side_chat)
            && self
                .parent
                .as_ref()
                .is_none_or(|expected| expected.as_deref() == session["parentSessionId"].as_str())
    }

    pub fn check(&self, session: &Value) -> Result<()> {
        ensure!(
            self.matches(session),
            "Session role changed; reload before sending"
        );
        Ok(())
    }
}

pub struct TurnLock {
    session_id: String,
    file: File,
}
impl Drop for TurnLock {
    fn drop(&mut self) {
        // A concurrent fork may briefly hold a duplicate descriptor until exec.
        // Release at the end of this owner's turn even during that interval.
        let _ = self.file.unlock();
    }
}
impl TurnLock {
    pub fn session_id(&self) -> &str {
        &self.session_id
    }
}
pub struct Db(pub(crate) Mutex<Connection>, PathBuf);
#[derive(Clone, Copy)]
pub enum Table {
    Servers,
    Projects,
    Folders,
    Tasks,
    Experiments,
    Sessions,
}
use Table::*;
impl Table {
    fn name(self) -> &'static str {
        match self {
            Servers => "servers",
            Projects => "projects",
            Folders => "folders",
            Tasks => "tasks",
            Experiments => "experiments",
            Sessions => "sessions",
        }
    }
}
impl Db {
    pub fn open(path: &Path) -> Result<Self> {
        let mut c = Connection::open(path)?;
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        c.execute_batch("PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;")?;
        let tx = c.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(r#"
 CREATE TABLE IF NOT EXISTS servers(id TEXT PRIMARY KEY, doc TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS projects(id TEXT PRIMARY KEY, doc TEXT NOT NULL);
 CREATE TABLE IF NOT EXISTS folders(id TEXT PRIMARY KEY,doc TEXT NOT NULL,
 project TEXT GENERATED ALWAYS AS (doc->>'projectId') REFERENCES projects(id) ON DELETE CASCADE,
 server TEXT GENERATED ALWAYS AS (doc->>'sshServerId') REFERENCES servers(id),
 alias TEXT GENERATED ALWAYS AS (doc->>'alias'), UNIQUE(project,alias));
 CREATE TABLE IF NOT EXISTS tasks(id TEXT PRIMARY KEY,doc TEXT NOT NULL,
 project TEXT GENERATED ALWAYS AS (doc->>'projectId') REFERENCES projects(id) ON DELETE CASCADE,
 parent TEXT GENERATED ALWAYS AS (doc->>'parentTaskId') REFERENCES tasks(id) ON DELETE CASCADE,
 key TEXT GENERATED ALWAYS AS (doc->>'key'), UNIQUE(project,key));
 CREATE TABLE IF NOT EXISTS task_sequences(project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,n INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS experiments(id TEXT PRIMARY KEY,doc TEXT NOT NULL,
 project TEXT GENERATED ALWAYS AS (doc->>'projectId') REFERENCES projects(id) ON DELETE CASCADE,
 parent TEXT GENERATED ALWAYS AS (doc->>'parentId') REFERENCES experiments(id),
 key TEXT GENERATED ALWAYS AS (doc->>'key'), UNIQUE(project,key));
 CREATE INDEX IF NOT EXISTS experiment_children ON experiments(parent);
 CREATE TABLE IF NOT EXISTS experiment_sequences(project TEXT PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,n INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,doc TEXT NOT NULL,
 project TEXT GENERATED ALWAYS AS (doc->>'projectId') REFERENCES projects(id) ON DELETE CASCADE,
 folder TEXT GENERATED ALWAYS AS (doc->>'folderId') REFERENCES folders(id) ON DELETE CASCADE,
 parent TEXT GENERATED ALWAYS AS (doc->>'parentSessionId') REFERENCES sessions(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS artifact_versions(
 project TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 id TEXT NOT NULL, version INTEGER NOT NULL, session TEXT REFERENCES sessions(id) ON DELETE SET NULL,
 title TEXT NOT NULL, kind TEXT NOT NULL, content TEXT NOT NULL, created TEXT NOT NULL,
 PRIMARY KEY(project,id,version));
 CREATE TABLE IF NOT EXISTS im_receipts(
 recipient TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 channel TEXT NOT NULL,sender TEXT NOT NULL,external_id TEXT NOT NULL,
 PRIMARY KEY(recipient,channel,sender,external_id));
 CREATE TABLE IF NOT EXISTS im_navigation_receipts(
 channel TEXT NOT NULL,sender TEXT NOT NULL,external_id TEXT NOT NULL,
 PRIMARY KEY(channel,sender,external_id)) WITHOUT ROWID;
 CREATE TABLE IF NOT EXISTS agent_hooks(
 id TEXT PRIMARY KEY,
 source TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 subscriber TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 events TEXT NOT NULL, once_only INTEGER NOT NULL, prompt TEXT NOT NULL,
 UNIQUE(source,subscriber,events,once_only,prompt));
 CREATE INDEX IF NOT EXISTS agent_hooks_subscriber ON agent_hooks(subscriber);
 CREATE TABLE IF NOT EXISTS agent_mailbox(
 id TEXT NOT NULL UNIQUE, recipient TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, message TEXT NOT NULL);
 CREATE INDEX IF NOT EXISTS agent_mailbox_recipient ON agent_mailbox(recipient);
 CREATE TABLE IF NOT EXISTS scheduled_tasks(
 id TEXT PRIMARY KEY,
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
 message TEXT NOT NULL,
 run_at_ms INTEGER NOT NULL,
 run_at TEXT NOT NULL,
 status TEXT NOT NULL DEFAULT 'pending',
 created_at TEXT NOT NULL,
 updated_at TEXT NOT NULL,
 delivered_at TEXT,
 cancelled_at TEXT,
 mail_id TEXT);
 CREATE INDEX IF NOT EXISTS scheduled_tasks_session_status ON scheduled_tasks(session_id, status, run_at_ms);
 CREATE INDEX IF NOT EXISTS scheduled_tasks_pending_run ON scheduled_tasks(status, run_at_ms);
 CREATE TABLE IF NOT EXISTS session_forks(
 session_id TEXT PRIMARY KEY REFERENCES sessions(id) ON DELETE CASCADE,
 source_session_id TEXT NOT NULL, source_message_id TEXT NOT NULL, inherited_lines INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS side_chat_reply_contexts(
 session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
 entry_id TEXT NOT NULL, main_context TEXT NOT NULL,
 PRIMARY KEY(session_id, entry_id));
 CREATE TABLE IF NOT EXISTS blockers(task TEXT REFERENCES tasks(id) ON DELETE CASCADE, blocker TEXT REFERENCES tasks(id) ON DELETE CASCADE,PRIMARY KEY(task,blocker));
 CREATE TABLE IF NOT EXISTS task_folders(task TEXT REFERENCES tasks(id) ON DELETE CASCADE,folder TEXT REFERENCES folders(id) ON DELETE CASCADE,PRIMARY KEY(task,folder));
 CREATE TABLE IF NOT EXISTS task_sessions(task TEXT REFERENCES tasks(id) ON DELETE CASCADE,session TEXT REFERENCES sessions(id) ON DELETE CASCADE,PRIMARY KEY(task,session));
 CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,doc TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS unlink_task AFTER DELETE ON tasks BEGIN UPDATE sessions SET doc=json_set(doc,'$.linkedTaskId',NULL) WHERE doc->>'linkedTaskId'=old.id; END;
 UPDATE servers SET doc=json_set(doc,'$.status','disconnected') WHERE doc->>'status'!='disconnected';
 "#)?;
        if !tx.column_exists(None, "scheduled_tasks", "interval_seconds")? {
            tx.execute_batch(
                "ALTER TABLE scheduled_tasks ADD COLUMN interval_seconds INTEGER;
                              ALTER TABLE scheduled_tasks ADD COLUMN cron TEXT;",
            )?;
        }
        // A task may be created in a session or linked to one without ever
        // being mentioned or updated there. Track both actions independently.
        if !tx.column_exists(None, "task_sessions", "mentioned")? {
            tx.execute_batch(
                "ALTER TABLE task_sessions ADD COLUMN mentioned INTEGER NOT NULL DEFAULT 0;
                 ALTER TABLE task_sessions ADD COLUMN updated INTEGER NOT NULL DEFAULT 0;",
            )?;
        }
        tx.commit()?;
        if let Err(e) = crate::token_usage::init(&c) {
            log::warn!("Could not initialize token usage index: {e:#}");
        }
        c.create_scalar_function(
            "unicode_lower",
            1,
            rusqlite::functions::FunctionFlags::SQLITE_UTF8
                | rusqlite::functions::FunctionFlags::SQLITE_DETERMINISTIC,
            |ctx| Ok(ctx.get::<Option<String>>(0)?.map(|s| s.to_lowercase())),
        )?;
        let dir = path.with_extension("turn-locks");
        crate::credentials::private_dir(&dir)?;
        let db = Self(Mutex::new(c), dir);
        {
            let mut connection = db.0.lock();
            let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
            let mut query = tx.prepare("SELECT id FROM sessions WHERE doc->>'status' IN ('starting','running','waiting_approval','waiting_input')")?;
            let active = query
                .query_map([], |r| r.get(0))?
                .collect::<rusqlite::Result<Vec<String>>>()?;
            drop(query);
            for id in active {
                if let Some(_lock) = db.lock_file(&id)? {
                    tx.execute(
                        "UPDATE sessions SET doc=json_set(doc,'$.status','idle') WHERE id=?1",
                        [&id],
                    )?;
                }
            }
            tx.commit()?;
        }
        Ok(db)
    }

    pub(super) fn turn_lock_path(&self, id: &str) -> Result<PathBuf> {
        Ok(self.1.join(crate::credentials::component(id)?))
    }

    fn lock_file(&self, id: &str) -> Result<Option<TurnLock>> {
        let file = File::options()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(self.turn_lock_path(id)?)?;
        match file.try_lock() {
            Ok(()) => Ok(Some(TurnLock {
                session_id: id.to_owned(),
                file,
            })),
            Err(TryLockError::WouldBlock) => Ok(None),
            Err(TryLockError::Error(error)) => Err(error.into()),
        }
    }

    pub fn try_turn_lock(&self, id: &str) -> Result<Option<TurnLock>> {
        // Serialize file creation with deletion so a late prompt cannot recreate a deleted lock.
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        Self::read(&tx, Sessions, id)?;
        let lock = self.lock_file(id)?;
        tx.commit()?;
        Ok(lock)
    }

    pub fn recover_session_status_if_exists(&self, id: &str) -> Result<Option<Value>> {
        // A single transaction covers row lookup, lock-file creation, and status recovery.
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let Some(mut row) = Self::read_optional(&tx, Sessions, id)? else {
            return Ok(None);
        };
        if session_is_active(&row) {
            if let Some(_turn) = self.lock_file(id)? {
                row["status"] = json!("idle");
                row = save_checked::<AgentSessionRecord>(&tx, Sessions, row)?;
            }
        }
        tx.commit()?;
        Ok(Some(row))
    }

    // Called inside an immediate transaction so all writers advance the same revision.
    fn write_archive_state(c: &Connection, row: &mut Value, archived: bool) -> Result<bool> {
        if archived == row["archivedAt"].is_string() {
            return Ok(false);
        }
        let revision: Option<u64> = serde_json::from_value(row["archiveRevision"].clone())?;
        let stamp = now();
        if archived {
            row["archivedAt"] = json!(stamp);
        } else {
            row.as_object_mut()
                .context("invalid session")?
                .remove("archivedAt");
        }
        row["updatedAt"] = json!(stamp);
        row["archiveRevision"] = json!(revision.unwrap_or_default().saturating_add(1));
        Self::save(c, Sessions, field(row, "id")?, row)?;
        Ok(true)
    }

    fn restore_session_owner(c: &Connection, session: &mut Value) -> Result<bool> {
        if session["parentSessionId"].is_null() {
            return Self::write_archive_state(c, session, false);
        }
        let owner_id = Self::ancestors(c, field(session, "id")?, true)?
            .pop()
            .context("missing session owner")?;
        let mut owner = Self::read(c, Sessions, &owner_id)?;
        Self::write_archive_state(c, &mut owner, false)
    }

    pub fn confirm_session_prompt(&self, id: &str) -> Result<bool> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut session = Self::read(&tx, Sessions, id)?;
        let restored = Self::restore_session_owner(&tx, &mut session)?;
        tx.commit()?;
        Ok(restored)
    }

    pub fn set_session_status(
        &self,
        id: &str,
        status: &str,
        expected: &ExpectedRole,
    ) -> Result<Value> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut session = Self::read(&tx, Sessions, id)?;
        expected.check(&session)?;
        session["status"] = json!(status);
        let saved = save_checked::<AgentSessionRecord>(&tx, Sessions, session)?;
        tx.commit()?;
        Ok(saved)
    }

    pub fn runtime_status(
        &self,
        id: &str,
        status: &SessionStatus,
        side_chat: bool,
        opening_idle: bool,
    ) -> Result<Option<(Value, bool)>> {
        let status = serde_json::to_value(status)?;
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let doc: Option<String> = tx.query_row(
            "UPDATE sessions SET doc=json_set(doc,'$.status',?2,'$.updatedAt',?3)
             WHERE id=?1 AND (COALESCE(doc->>'sessionKind','standard')='side_chat')=?4
             AND (NOT ?5 OR doc->>'status' NOT IN ('starting','running','waiting_approval','waiting_input')) RETURNING doc",
            params![id, status.as_str(), now(), side_chat, opening_idle], |r| r.get(0),
        ).optional()?;
        let result = if let Some(doc) = doc {
            let mut session = serde_json::from_str(&doc)?;
            let restored =
                session_is_active(&session) && Self::restore_session_owner(&tx, &mut session)?;
            Some((session, restored))
        } else {
            None
        };
        tx.commit()?;
        Ok(result)
    }
    fn save<T: Serialize>(c: &Connection, t: Table, id: &str, doc: &T) -> Result<()> {
        c.execute(&format!("INSERT INTO {}(id,doc) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc",t.name()),params![id,serde_json::to_string(doc)?])?;
        Ok(())
    }
    fn read(c: &Connection, t: Table, id: &str) -> Result<Value> {
        Self::read_optional(c, t, id)?.ok_or_else(|| anyhow!("{} record not found", t.name()))
    }
    pub(crate) fn read_optional(c: &Connection, t: Table, id: &str) -> Result<Option<Value>> {
        let Some(s): Option<String> = c
            .query_row(
                &format!("SELECT doc FROM {} WHERE id=?1", t.name()),
                [id],
                |r| r.get(0),
            )
            .optional()?
        else {
            return Ok(None);
        };
        let mut v: Value = serde_json::from_str(&s)?;
        if matches!(t, Tasks) {
            for (key, sql) in [
                (
                    "blockedBy",
                    "SELECT blocker FROM blockers WHERE task=?1 ORDER BY rowid",
                ),
                (
                    "folderIds",
                    "SELECT folder FROM task_folders WHERE task=?1 ORDER BY rowid",
                ),
                (
                    "sessionIds",
                    "SELECT id FROM sessions WHERE doc->>'linkedTaskId'=?1 OR id IN (SELECT session FROM task_sessions WHERE task=?1) ORDER BY rowid",
                ),
                (
                    "mentionedSessionIds",
                    "SELECT session FROM task_sessions WHERE task=?1 AND mentioned=1 ORDER BY rowid",
                ),
                (
                    "updatedSessionIds",
                    "SELECT session FROM task_sessions WHERE task=?1 AND updated=1 ORDER BY rowid",
                ),
            ] {
                v[key] = json!(strings(c, sql, id)?);
            }
            v["notes"] = json!(
                strings(c, "SELECT doc FROM notes WHERE task=?1 ORDER BY id", id)?
                    .iter()
                    .map(|s| serde_json::from_str::<Value>(s))
                    .collect::<Result<Vec<_>, _>>()?
            );
        }
        Ok(Some(v))
    }
    pub fn get(&self, t: Table, id: &str) -> Result<Value> {
        Self::read(&self.0.lock(), t, id)
    }
    pub fn list(&self, t: Table, project: Option<&str>) -> Result<Vec<Value>> {
        let c = self.0.lock();
        let sql = format!(
            "SELECT id FROM {} WHERE ?1 IS NULL OR doc->>'projectId'=?1 ORDER BY rowid",
            t.name()
        );
        let mut q = c.prepare(&sql)?;
        let ids = q
            .query_map([project], |r| r.get::<_, String>(0))?
            .collect::<Result<Vec<_>, _>>()?;
        ids.iter()
            .filter_map(|id| Self::read_optional(&c, t, id).transpose())
            .collect()
    }
    pub fn delete(&self, t: Table, id: &str) -> Result<bool> {
        if matches!(t, Sessions | Folders | Projects) {
            return Ok(self.delete_cascade(t, id, &ExpectedRole::default())?.0);
        }
        Ok(self
            .0
            .lock()
            .execute(&format!("DELETE FROM {} WHERE id=?1", t.name()), [id])?
            > 0)
    }
    pub fn server(
        &self,
        server_id: &str,
        existing: bool,
        input: &Value,
        stored: bool,
        settings: &AppSettings,
    ) -> Result<Value> {
        let c = self.0.lock();
        let base = if existing {
            Self::read(&c, Servers, server_id)?
        } else {
            json!({
                "id": server_id,
                "port": 22,
                "privateKeyPath": null,
                "notes": "",
                "proxyEnabled": true,
                "proxyBashEnabled": false,
                "upstreamProxyMode": settings.default_upstream_proxy_mode,
                "upstreamProxyUrl": settings.default_upstream_proxy_url,
                "defaultApprovalMode": settings.default_approval_mode,
                "status": "disconnected",
                "os": null,
                "arch": null,
                "deployedAgentVersion": null,
                "lastError": null,
                "createdAt": now(),
            })
        };
        let mut v = patch(
            base,
            input,
            &[
                "name",
                "port",
                "host",
                "username",
                "authMethod",
                "privateKeyPath",
                "notes",
                "proxyEnabled",
                "proxyBashEnabled",
                "upstreamProxyMode",
                "upstreamProxyUrl",
                "defaultApprovalMode",
            ],
        )?;
        v["hasStoredSecret"] = json!(stored);
        let port = v["port"].as_u64().unwrap_or(0);
        ensure!((1..=65535).contains(&port), "invalid SSH port");
        for k in ["host", "username", "name"] {
            ensure!(!field(&v, k)?.trim().is_empty(), "empty {k}");
        }
        save_checked::<SshServer>(&c, Servers, v)
    }
    pub fn server_state(&self, id: &str, p: Value) -> Result<Value> {
        self.update::<SshServer>(
            Servers,
            id,
            p,
            &["status", "os", "arch", "deployedAgentVersion", "lastError"],
        )
    }
    pub fn update<T: DeserializeOwned>(
        &self,
        t: Table,
        id: &str,
        p: Value,
        keys: &[&str],
    ) -> Result<Value> {
        self.update_if::<T>(t, id, p, keys, |_| Ok(()))
    }

    pub fn update_if<T: DeserializeOwned>(
        &self,
        t: Table,
        id: &str,
        p: Value,
        keys: &[&str],
        check: impl FnOnce(&Value) -> Result<()>,
    ) -> Result<Value> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let current = Self::read(&tx, t, id)?;
        check(&current)?;
        let saved = save_checked::<T>(&tx, t, patch(current, &p, keys)?)?;
        tx.commit()?;
        Ok(saved)
    }

    pub fn promote_side_chat(
        &self,
        id: &str,
        title: Option<String>,
        turn: &TurnLock,
        current_lines: Option<usize>,
        conversation_tokens: Option<i64>,
    ) -> Result<(Value, Option<SessionContextUsage>)> {
        ensure!(
            turn.session_id() == id,
            "Turn lock belongs to another session"
        );
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut chat = Self::read(&tx, Sessions, id)?;
        ensure!(chat["sessionKind"] == "side_chat", "Expected a Side Chat");
        let parent = Self::read(&tx, Sessions, field(&chat, "parentSessionId")?)?;
        for key in ["model", "thinkingLevel"] {
            if chat[key].is_null() {
                chat[key] = parent[key].clone();
            }
        }
        let fields = chat.as_object_mut().context("invalid session")?;
        fields.remove("archivedAt");
        fields.remove("archiveRevision");
        chat["sessionKind"] = json!("standard");
        chat["parentSessionId"] = Value::Null;
        chat["requestedApprovalMode"] = chat["approvalMode"].clone();
        chat["status"] = json!("idle");
        if let Some(title) = title {
            let trimmed = title.trim();
            if !trimmed.is_empty() {
                chat["title"] = json!(trimmed);
                chat["titleSource"] = json!("user");
            }
        }
        let saved = save_checked::<AgentSessionRecord>(&tx, Sessions, chat)?;
        struct StoredSnapshot {
            context_window: Option<i64>,
            conversation_tokens: Option<i64>,
            model: Option<String>,
            line_count: usize,
        }
        let existing = tx
            .query_row(
                "SELECT context_window, conversation_tokens, model, jsonl_line_count
                 FROM session_context_snapshots WHERE session_id = ?1",
                [id],
                |r| {
                    Ok(StoredSnapshot {
                        context_window: r.get(0)?,
                        conversation_tokens: r.get(1)?,
                        model: r.get(2)?,
                        line_count: r.get(3)?,
                    })
                },
            )
            .optional()?;
        let invalidated = if let Some(stored) = existing {
            let lines = current_lines.map_or(stored.line_count, |n| stored.line_count.max(n));
            let conv = conversation_tokens.or(stored.conversation_tokens);
            let updated_at = now();
            let revision: i64 = tx.query_row(
                "UPDATE session_context_snapshots
                 SET used_tokens = ?2,
                     system_prompt_tokens = NULL,
                     tool_definitions_tokens = NULL,
                     conversation_tokens = ?3,
                     is_estimated = 1,
                     input_signature = NULL,
                     updated_at = ?4,
                     jsonl_line_count = ?5,
                     revision = revision + 1,
                     live_revision = revision + 1
                 WHERE session_id = ?1
                 RETURNING revision",
                params![id, conv, conv, updated_at, lines],
                |r| r.get(0),
            )?;
            Some(SessionContextUsage {
                revision: Some(revision),
                fallback_seq: None,
                input_signature: None,
                used_tokens: conv,
                context_window: stored.context_window,
                system_prompt_tokens: None,
                tool_definitions_tokens: None,
                conversation_tokens: conv,
                model: stored.model,
                is_estimated: true,
                updated_at: Some(updated_at),
            })
        } else if let Some(lines) = current_lines.filter(|&n| n > 0) {
            let project = Self::read(&tx, Projects, field(&saved, "projectId")?)?;
            let model = saved["model"]
                .as_str()
                .filter(|s| !s.is_empty())
                .or_else(|| project["defaultModel"].as_str().filter(|s| !s.is_empty()))
                .map(str::to_owned);
            let updated_at = now();
            let revision: i64 = tx.query_row(
                "INSERT INTO session_context_snapshots
                     (session_id, used_tokens, context_window, system_prompt_tokens,
                      tool_definitions_tokens, conversation_tokens, model, is_estimated,
                      updated_at, jsonl_line_count, revision, live_revision, input_signature)
                     VALUES (?1, ?2, NULL, NULL, NULL, ?3, ?4, 1, ?5, ?6, 1, 1, NULL)
                     RETURNING revision",
                params![
                    id,
                    conversation_tokens,
                    conversation_tokens,
                    model,
                    updated_at,
                    lines
                ],
                |r| r.get(0),
            )?;
            Some(SessionContextUsage {
                revision: Some(revision),
                fallback_seq: None,
                input_signature: None,
                used_tokens: conversation_tokens,
                context_window: None,
                system_prompt_tokens: None,
                tool_definitions_tokens: None,
                conversation_tokens,
                model,
                is_estimated: true,
                updated_at: Some(updated_at),
            })
        } else {
            None
        };
        tx.commit()?;
        Ok((saved, invalidated))
    }
    pub fn restore_session_config(
        &self,
        id: &str,
        previous: &Value,
        changes: &Value,
    ) -> Result<()> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut current = Self::read(&tx, Sessions, id)?;
        let fields = current
            .as_object_mut()
            .ok_or_else(|| anyhow!("expected session object"))?;
        for key in changes
            .as_object()
            .ok_or_else(|| anyhow!("expected config object"))?
            .keys()
        {
            match previous.get(key) {
                Some(value) => {
                    fields.insert(key.clone(), value.clone());
                }
                None => {
                    fields.remove(key);
                }
            }
        }
        save_checked::<AgentSessionRecord>(&tx, Sessions, current)?;
        tx.commit()?;
        Ok(())
    }
    pub fn project(
        &self,
        existing: Option<&str>,
        p: &Value,
        default: &ApprovalMode,
    ) -> Result<Value> {
        let c = self.0.lock();
        let v = if let Some(id) = existing {
            Self::read(&c, Projects, id)?
        } else {
            json!({"id":id(),"description":"","defaultModel":null,"defaultApprovalMode":default,"createdAt":now()})
        };
        let v = patch(
            v,
            p,
            &[
                "name",
                "description",
                "systemPrompt",
                "defaultModel",
                "defaultApprovalMode",
            ],
        )?;
        ensure!(!field(&v, "name")?.trim().is_empty(), "empty project name");
        save_checked::<Project>(&c, Projects, v)
    }
    pub fn folder(&self, existing: Option<&str>, p: &Value) -> Result<Value> {
        let mut connection = self.0.lock();
        let c = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let previous = existing.map(|id| Self::read(&c, Folders, id)).transpose()?;
        let v = match &previous {
            Some(v) => v.clone(),
            None => {
                json!({"id":id(),"projectId":field(p,"projectId")?,"description":"","sshServerId":null,"createdAt":now()})
            }
        };
        let mut p = p.clone();
        if existing.is_none() {
            p.as_object_mut().unwrap().remove("projectId");
        }
        let mut v = patch(
            v,
            &p,
            &[
                "alias",
                "description",
                "path",
                "locationType",
                "sshServerId",
            ],
        )?;
        if p["locationType"] == "local" && p.get("sshServerId").is_none() {
            v["sshServerId"] = Value::Null;
        }
        let mut f: ProjectFolder = serde_json::from_value(with_target_revision(v))?;
        let local = f.location_type == FolderLocationType::Local;
        if p.get("alias").is_some() {
            f.alias = f.alias.trim().to_owned();
        }
        if p.get("path").is_some() {
            f.path = trim_folder_separators(&f.path, local).to_owned();
        }
        ensure!(!f.alias.trim().is_empty(), "Folder alias cannot be empty");
        let absolute = if local {
            Path::new(&f.path).is_absolute()
        } else {
            f.path.starts_with('/')
        };
        ensure!(
            !f.path.trim().is_empty() && absolute && !f.path.contains('\0'),
            "Expected an absolute folder path"
        );
        match (local, &f.ssh_server_id) {
            (true, Some(_)) => return Err(anyhow!("Local folders cannot reference an SSH server")),
            (false, None) => return Err(anyhow!("SSH folders require an SSH server")),
            _ => {}
        }
        if let Some(prev) = &previous {
            let old_local = prev["locationType"] == "local";
            if old_local != local
                || trim_folder_separators(field(prev, "path")?, old_local)
                    != trim_folder_separators(&f.path, local)
                || prev.get("sshServerId").and_then(Value::as_str) != f.ssh_server_id.as_deref()
            {
                let bound: bool = c.query_row(
                    "SELECT EXISTS(SELECT 1 FROM sessions WHERE folder=?1)",
                    [&f.id],
                    |row| row.get(0),
                )?;
                ensure!(
                    !bound,
                    "Cannot change folder location or path while it has bound sessions"
                );
            }
        }
        if let Some(server) = &f.ssh_server_id {
            let exists: bool = c.query_row(
                "SELECT EXISTS(SELECT 1 FROM servers WHERE id=?1)",
                [server],
                |row| row.get(0),
            )?;
            ensure!(exists, "SSH server not found");
        }
        if previous.as_ref().and_then(|prev| prev["alias"].as_str()) != Some(f.alias.as_str()) {
            let mut aliases = c.prepare("SELECT alias FROM folders WHERE project=?1 AND id<>?2")?;
            let aliases =
                aliases.query_map([&f.project_id, &f.id], |row| row.get::<_, String>(0))?;
            for alias in aliases {
                ensure!(
                    alias?.trim() != f.alias,
                    "A folder with this alias already exists in the project"
                );
            }
        }
        let v = serde_json::to_value(&f)?;
        Self::save(&c, Folders, &f.id, &v)?;
        c.commit()?;
        Ok(v)
    }
    pub fn task(&self, existing: Option<&str>, p: &Value, session: Option<&str>) -> Result<Value> {
        let mut c = self.0.lock();
        let tx = c.transaction()?;
        let (mut v, keys) = if let Some(id) = existing {
            (
                Self::read(&tx, Tasks, id)?,
                vec![
                    "title",
                    "description",
                    "status",
                    "priority",
                    "blockedBy",
                    "folderIds",
                    "appendNote",
                ],
            )
        } else {
            let project = field(p, "projectId")?;
            let seq:i64=tx.query_row("INSERT INTO task_sequences(project,n) VALUES(?1,1) ON CONFLICT(project) DO UPDATE SET n=n+1 RETURNING n",[project],|r|r.get(0))?;
            (
                json!({
                    "id": id(),
                    "key": format!("TASK-{seq}"),
                    "projectId": project,
                    "parentTaskId": null,
                    "description": "",
                    "status": "todo",
                    "priority": "medium",
                    "blockedBy": [],
                    "folderIds": [],
                    "sessionIds": [],
                    "notes": [],
                    "createdAt": now(),
                }),
                vec![
                    "title",
                    "projectId",
                    "parentTaskId",
                    "description",
                    "status",
                    "priority",
                    "blockedBy",
                    "folderIds",
                ],
            )
        };
        v = with_updated(patch(v, p, &keys)?);
        let note = v.as_object_mut().unwrap().remove("appendNote");
        let t: ProjectTask = serde_json::from_value(v.clone())?;
        ensure!(!t.title.trim().is_empty(), "empty task title");
        if let Some(parent) = &t.parent_task_id {
            let item = Self::read(&tx, Tasks, parent)?;
            ensure!(
                item["projectId"] == t.project_id && item["parentTaskId"].is_null(),
                "parent must be a top-level task in this project"
            );
        }
        Self::save(&tx, Tasks, &t.id, &v)?;
        if p.get("blockedBy").is_some() {
            tx.execute("DELETE FROM blockers WHERE task=?1", [&t.id])?;
            for dep in &t.blocked_by {
                ensure!(
                    dep != &t.id && Self::read(&tx, Tasks, dep)?["projectId"] == t.project_id,
                    "invalid blocker"
                );
                let cycle:bool=tx.query_row("WITH RECURSIVE deps(id) AS (VALUES(?1) UNION SELECT blocker FROM blockers JOIN deps ON task=deps.id) SELECT EXISTS(SELECT 1 FROM deps WHERE id=?2)",params![dep,t.id],|r|r.get(0))?;
                ensure!(!cycle, "dependency cycle");
                tx.execute("INSERT INTO blockers VALUES(?1,?2)", params![t.id, dep])?;
            }
        }
        if p.get("folderIds").is_some() {
            tx.execute("DELETE FROM task_folders WHERE task=?1", [&t.id])?;
            for folder in &t.folder_ids {
                ensure!(
                    Self::read(&tx, Folders, folder)?["projectId"] == t.project_id,
                    "foreign folder"
                );
                tx.execute(
                    "INSERT INTO task_folders VALUES(?1,?2)",
                    params![t.id, folder],
                )?;
            }
        }
        if let Some(n) = note {
            let n: UpdateTaskInputAppendNote = serde_json::from_value(n)?;
            if let Some(s) = &n.session_id {
                ensure!(
                    Self::read(&tx, Sessions, s)?["projectId"] == t.project_id,
                    "foreign note session"
                );
            }
            let note = TaskNote {
                id: id(),
                task_id: t.id.clone(),
                author: n.author,
                content: n.content,
                session_id: n.session_id,
                created_at: now(),
            };
            tx.execute(
                "INSERT INTO notes(task,doc) VALUES(?1,?2)",
                params![t.id, serde_json::to_string(&note)?],
            )?;
        }
        if let Some(session) = session {
            ensure!(
                Self::read(&tx, Sessions, session)?["projectId"] == t.project_id,
                "foreign task session"
            );
            tx.execute(
                "INSERT INTO task_sessions(task,session,updated) VALUES (?1,?2,?3)
                 ON CONFLICT(task,session) DO UPDATE SET updated=1 WHERE excluded.updated=1",
                params![t.id, session, existing.is_some()],
            )?;
        }
        let result = Self::read(&tx, Tasks, &t.id)?;
        tx.commit()?;
        Ok(result)
    }
    pub(crate) fn index_task_activity(
        &self,
        session: &str,
        entries: &crate::session_store::HistoryEntries,
    ) -> Result<bool> {
        if entries.mentioned_tasks.is_empty() && entries.updated_tasks.is_empty() {
            return Ok(false);
        }
        let mut c = self.0.lock();
        let tx = c.transaction()?;
        let mut changed = false;
        for task in &entries.mentioned_tasks {
            changed |= tx.execute(
                "INSERT INTO task_sessions(task,session,mentioned)
                 SELECT t.id,s.id,1 FROM tasks t JOIN sessions s ON s.project=t.project
                 WHERE t.id=?1 AND s.id=?2
                 ON CONFLICT(task,session) DO UPDATE SET mentioned=1 WHERE mentioned=0",
                params![task, session],
            )? > 0;
        }
        // Before the flags were added, successful creates and updates both
        // wrote the same row. Only upgrade an existing host-recorded relation.
        for task in &entries.updated_tasks {
            changed |= tx.execute(
                "UPDATE task_sessions SET updated=1 WHERE task=?1 AND session=?2 AND updated=0",
                params![task, session],
            )? > 0;
        }
        tx.commit()?;
        Ok(changed)
    }
    fn approval_mode(c: &Connection, host: &str, requested: &Value) -> Result<ApprovalMode> {
        let mode: ApprovalMode = serde_json::from_value(requested.clone())?;
        if host == "local" {
            return Ok(mode);
        }
        let server = Self::read(c, Servers, host)?;
        Ok(mode.max(serde_json::from_value(
            server["defaultApprovalMode"].clone(),
        )?))
    }
    pub fn effective_mode(&self, host: &str, requested: &Value) -> Result<ApprovalMode> {
        Self::approval_mode(&self.0.lock(), host, requested)
    }
    // Side Chats root their own agent team, but share the main session's archive
    // state and approval policy, including for any children they delegate to.
    fn ancestors(c: &Connection, id: &str, include_side_parent: bool) -> Result<Vec<String>> {
        let mut next = Some(id.to_owned());
        let mut chain = Vec::new();
        while let Some(id) = next {
            ensure!(!chain.contains(&id), "session ancestry cycle");
            let row = Self::read(c, Sessions, &id)?;
            next = if !include_side_parent && row["sessionKind"] == "side_chat" {
                None
            } else {
                row["parentSessionId"].as_str().map(str::to_owned)
            };
            chain.push(id);
        }
        Ok(chain)
    }

    pub(crate) fn lineage_in(c: &Connection, id: &str) -> Result<Vec<String>> {
        Self::ancestors(c, id, false)
    }

    pub fn policy_lineage(&self, id: &str) -> Result<Vec<String>> {
        Self::ancestors(&self.0.lock(), id, true)
    }

    pub fn owner_session_id(&self, id: &str) -> Result<String> {
        Ok(self
            .policy_lineage(id)?
            .pop()
            .expect("lineage includes session"))
    }

    pub fn lineage(&self, id: &str) -> Result<Vec<String>> {
        Self::lineage_in(&self.0.lock(), id)
    }

    pub fn root_session_id(&self, id: &str) -> Result<String> {
        Ok(self.lineage(id)?.pop().expect("lineage includes session"))
    }

    pub fn cascade_sessions(
        &self,
        table: Table,
        id: &str,
        expected: &ExpectedRole,
    ) -> Result<Vec<String>> {
        Self::cascade_sessions_in(&self.0.lock(), table, id, expected)
    }

    pub fn delete_cascade(
        &self,
        table: Table,
        id: &str,
        expected: &ExpectedRole,
    ) -> Result<(bool, Vec<String>)> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let ids = Self::cascade_sessions_in(&tx, table, id, expected)?;
        // Existing databases may predate the foreign key on tool_execution_durations.
        for session in &ids {
            tx.execute(
                "DELETE FROM tool_execution_durations WHERE session_id=?1",
                [session],
            )?;
        }
        let deleted = tx.execute(&format!("DELETE FROM {} WHERE id=?1", table.name()), [id])? != 0;
        tx.commit()?;
        Ok((deleted, ids))
    }

    fn cascade_sessions_in(
        c: &Connection,
        table: Table,
        id: &str,
        expected: &ExpectedRole,
    ) -> Result<Vec<String>> {
        if matches!(table, Sessions) && (expected.kind.is_some() || expected.parent.is_some()) {
            let Some(row) = Self::read_optional(c, Sessions, id)? else {
                return Ok(Vec::new());
            };
            ensure!(
                expected.matches(&row),
                "Session role changed; reload before deleting"
            );
        }
        let column = match table {
            Projects => "project",
            Folders => "folder",
            Sessions => "id",
            _ => anyhow::bail!("expected a session, project or folder"),
        };
        // UNION deduplicates overlapping trees, including cross-folder descendants.
        strings(
            c,
            &format!(
                "WITH RECURSIVE removed(id) AS (
            SELECT id FROM sessions WHERE {column}=?1 UNION
            SELECT s.id FROM sessions s JOIN removed r ON s.parent=r.id)
            SELECT id FROM sessions WHERE id IN removed ORDER BY rowid DESC"
            ),
            id,
        )
    }

    // Operational subtree for abort and subagent operations. The path guard
    // also terminates traversal if an older database contains a parent cycle.
    pub fn subtree(&self, id: &str) -> Result<Vec<String>> {
        Self::descendants(&self.0.lock(), id, false)
    }

    pub fn policy_subtree(&self, id: &str) -> Result<Vec<String>> {
        Self::descendants(&self.0.lock(), id, true)
    }

    fn descendants(c: &Connection, id: &str, include_side_chats: bool) -> Result<Vec<String>> {
        let mut stmt = c.prepare(
            "WITH RECURSIVE children(id,depth,path) AS (
            SELECT id,0,'/'||id||'/' FROM sessions WHERE id=?1 UNION ALL
            SELECT s.id,c.depth+1,c.path||s.id||'/' FROM sessions s JOIN children c ON s.parent=c.id
            WHERE (s.doc->>'scope'='subagent' OR (?2 AND s.doc->>'sessionKind'='side_chat')) AND instr(c.path,'/'||s.id||'/')=0)
            SELECT id FROM children ORDER BY depth DESC,id",
        )?;
        let ids = stmt
            .query_map(params![id, include_side_chats], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids)
    }

    pub fn set_session_archived(
        &self,
        id: &str,
        archived: bool,
        locally_busy: &HashSet<String>,
    ) -> Result<(AgentSessionRecord, Vec<Arc<TurnLock>>)> {
        let mut connection = self.0.lock();
        let tx = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut row = Self::read(&tx, Sessions, id)?;
        ensure!(
            row["scope"] != "subagent" && row["sessionKind"] != "side_chat",
            "仅支持归档普通会话"
        );
        let mut locks = Vec::new();
        if archived {
            // No other instance can reserve a new child between this snapshot and commit.
            // Keep every turn lock through local runtime cleanup.
            for sid in Self::descendants(&tx, id, true)? {
                ensure!(
                    !locally_busy.contains(&sid)
                        && !session_is_active(&Self::read(&tx, Sessions, &sid)?),
                    ARCHIVE_BUSY
                );
                locks.push(Arc::new(self.lock_file(&sid)?.context(ARCHIVE_BUSY)?));
            }
        }
        Self::write_archive_state(&tx, &mut row, archived)?;
        let record = serde_json::from_value(row)?;
        tx.commit()?;
        Ok((record, locks))
    }

    pub fn session(&self, input: &Value, parent: Option<&str>) -> Result<Value> {
        let mut connection = self.0.lock();
        let c = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let session = Self::session_in(&c, input, parent)?;
        c.commit()?;
        Ok(session)
    }

    // IM creates the session and acknowledges its external message in one transaction.
    pub(crate) fn session_in(
        c: &rusqlite::Transaction<'_>,
        input: &Value,
        parent: Option<&str>,
    ) -> Result<Value> {
        let project = field(input, "projectId")?;
        let p = Self::read(c, Projects, project)?;
        let folder = input["folderId"]
            .as_str()
            .map(|id| Self::read(c, Folders, id))
            .transpose()?;
        let scope = field(input, "scope")?;
        let side_chat = input["sessionKind"] == "side_chat";
        ensure!(
            matches!(
                (scope, folder.is_some(), parent.is_some(), side_chat),
                ("project", false, false, false)
                    | ("folder", true, false, false)
                    | ("subagent", true, true, false)
                    | ("project", false, true, true)
                    | ("folder", true, true, true)
            ),
            "invalid session scope"
        );
        if let Some(f) = &folder {
            ensure!(f["projectId"] == project, "foreign folder");
        }
        let requested = if let Some(id) = parent {
            let parent = Self::read(c, Sessions, id)?;
            ensure!(parent["projectId"] == project, "foreign parent session");
            if side_chat {
                ensure!(
                    parent["sessionKind"] != "side_chat"
                        && parent["parentSessionId"].is_null()
                        && parent["scope"] == scope
                        && parent["folderId"] == input["folderId"],
                    "Side Chat requires a matching main session"
                );
            }
            ensure!(
                Self::lineage_in(c, id)?.len() <= MAX_SUBAGENT_DEPTH,
                "maximum subagent depth is {MAX_SUBAGENT_DEPTH}"
            );
            parent["approvalMode"].clone()
        } else {
            input
                .get("approvalMode")
                .filter(|m| !m.is_null())
                .unwrap_or(&p["defaultApprovalMode"])
                .clone()
        };
        if let Some(id) = input["linkedTaskId"].as_str() {
            ensure!(
                Self::read(c, Tasks, id)?["projectId"] == project,
                "foreign task"
            );
        }
        let host = folder
            .as_ref()
            .and_then(|f| f["sshServerId"].as_str())
            .unwrap_or("local");
        let provided_title = input["title"]
            .as_str()
            .map(str::trim)
            .filter(|t| !t.is_empty());
        let (title, title_source) = if side_chat {
            (provided_title.unwrap_or("Side Chat"), None)
        } else if scope == "subagent" {
            (
                provided_title.unwrap_or("Subagent"),
                Some(SessionTitleSource::User),
            )
        } else if let Some(explicit) = provided_title {
            (explicit, Some(SessionTitleSource::User))
        } else {
            ("新会话", Some(SessionTitleSource::Default))
        };
        let mut v = json!({
            "id": id(),
            "projectId": project,
            "scope": scope,
            "folderId": input["folderId"],
            "parentSessionId": parent,
            "linkedTaskId": input["linkedTaskId"],
            "title": title,
            "model": if side_chat { input["model"].as_str() } else { input["model"].as_str().or(p["defaultModel"].as_str()) },
            "thinkingLevel": input["thinkingLevel"],
            "approvalMode": Self::approval_mode(c, host, &requested)?,
            "status": "idle",
            "nodeHost": host,
            "createdAt": now(),
        });
        if !input["role"].is_null() {
            v["role"] = input["role"].clone();
        }
        if let Some(source) = title_source {
            v["titleSource"] = serde_json::to_value(source)?;
        }
        if side_chat {
            v["sessionKind"] = json!("side_chat");
        }
        if parent.is_none() {
            v["requestedApprovalMode"] = requested;
        }
        save_checked::<AgentSessionRecord>(c, Sessions, v)
    }
    // Publish the independent session and its inherited usage boundary together.
    // An immediate transaction also serializes automatic title allocation across hosts.
    pub fn record_session_fork(
        &self,
        new_id: &str,
        source_id: &str,
        message_id: &str,
        manual_title: Option<String>,
        inherited: usize,
    ) -> Result<AgentSessionRecord> {
        let mut conn = self.0.lock();
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let mut session: AgentSessionRecord =
            serde_json::from_value(Self::read(&tx, Sessions, source_id)?)?;
        let (title, title_source) = if let Some(title) = manual_title {
            (title, SessionTitleSource::User)
        } else {
            let titles = strings(
                &tx,
                "SELECT doc->>'title' FROM sessions WHERE project=?1",
                &session.project_id,
            )?;
            (
                fork_title(&session.title, &titles),
                SessionTitleSource::Auto,
            )
        };
        if let Some(task) = &session.linked_task_id {
            let exists: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM tasks WHERE id=?1 AND project=?2)",
                params![task, session.project_id],
                |r| r.get(0),
            )?;
            if !exists {
                session.linked_task_id = None;
            }
        }
        let folder = session
            .folder_id
            .as_deref()
            .map(|id| Self::read(&tx, Folders, id))
            .transpose()?;
        let host = folder
            .as_ref()
            .and_then(|f| f["sshServerId"].as_str())
            .unwrap_or("local");
        let requested = if session.scope == SessionScope::Subagent {
            ensure!(folder.is_some(), "Subagent fork requires a folder");
            session.scope = SessionScope::Folder;
            session.approval_mode
        } else if session.session_kind == Some(SessionKind::SideChat) {
            let parent_id = session
                .parent_session_id
                .as_deref()
                .context("Side Chat requires a parent session")?;
            let parent = Self::read(&tx, Sessions, parent_id)?;
            if session.model.is_none() {
                session.model = parent["model"].as_str().map(str::to_owned);
            }
            if session.thinking_level.is_none() {
                session.thinking_level = parent["thinkingLevel"].as_str().map(str::to_owned);
            }
            serde_json::from_value::<Option<ApprovalMode>>(parent["requestedApprovalMode"].clone())?
                .or(serde_json::from_value(parent["approvalMode"].clone())?)
                .unwrap_or(session.approval_mode)
        } else {
            session
                .requested_approval_mode
                .unwrap_or(session.approval_mode)
        };
        session.approval_mode = Self::approval_mode(&tx, host, &serde_json::to_value(&requested)?)?;
        session.requested_approval_mode = Some(requested);
        session.node_host = host.into();
        session.id = new_id.into();
        session.title = title;
        session.title_source = Some(title_source);
        session.session_kind = Some(SessionKind::Standard);
        session.parent_session_id = None;
        session.archived_at = None;
        session.archive_revision = None;
        session.status = SessionStatus::Idle;
        session.created_at = now();
        session.updated_at = session.created_at.clone();

        tx.execute(
            "INSERT INTO sessions(id, doc) VALUES(?1, ?2)",
            params![new_id, serde_json::to_string(&session)?],
        )?;
        tx.execute("INSERT INTO session_forks(session_id,source_session_id,source_message_id,inherited_lines) VALUES(?1,?2,?3,?4)",
            params![new_id, source_id, message_id, inherited])?;
        tx.commit()?;
        Ok(session)
    }

    pub fn inherited_history_lines(&self, session_id: &str) -> Result<usize> {
        Ok(self
            .0
            .lock()
            .query_row(
                "SELECT inherited_lines FROM session_forks WHERE session_id=?1",
                [session_id],
                |r| r.get(0),
            )
            .optional()?
            .unwrap_or(0))
    }

    #[cfg(test)]
    pub fn record_side_chat_reply_context(
        &self,
        session_id: &str,
        entry_id: &str,
        main_context: &str,
    ) -> Result<()> {
        self.0.lock().execute(
            "INSERT OR IGNORE INTO side_chat_reply_contexts(session_id,entry_id,main_context) VALUES(?1,?2,?3)",
            params![session_id, entry_id, main_context],
        )?;
        Ok(())
    }

    pub fn side_chat_reply_context(
        &self,
        session_id: &str,
        entry_id: &str,
    ) -> Result<Option<String>> {
        self.0
            .lock()
            .query_row(
                "SELECT main_context FROM side_chat_reply_contexts WHERE session_id=?1 AND entry_id=?2",
                params![session_id, entry_id],
                |r| r.get(0),
            )
            .optional()
            .map_err(Into::into)
    }

    pub fn public_servers(&self, project: &str) -> Result<Vec<Value>> {
        let folders = self.list(Folders, Some(project))?;
        self.list(Servers, None)?
            .into_iter()
            .filter(|s| folders.iter().any(|f| f["sshServerId"] == s["id"]))
            .map(|v| {
                Ok(serde_json::to_value(serde_json::from_value::<
                    SshServerPublicInfo,
                >(v)?)?)
            })
            .collect()
    }
}
fn strings(c: &Connection, sql: &str, id: &str) -> Result<Vec<String>> {
    let mut q = c.prepare(sql)?;
    let rows = q.query_map([id], |r| r.get(0))?;
    Ok(rows.collect::<Result<_, _>>()?)
}
fn trim_folder_separators(path: &str, local: bool) -> &str {
    let windows = cfg!(windows) && local;
    let trimmed = path.trim_end_matches(|ch| ch == '/' || (windows && ch == '\\'));
    if (trimmed.is_empty() && !path.is_empty())
        || (windows && Path::new(path).is_absolute() && !Path::new(trimmed).is_absolute())
    {
        return &path[..trimmed.len() + 1];
    }
    trimmed
}

fn with_updated(mut v: Value) -> Value {
    v["updatedAt"] = json!(now());
    v
}

// Folder and server timestamps also identify authorization snapshots. Preserve
// millisecond wire format while distinguishing successive edits in one tick.
fn with_target_revision(mut v: Value) -> Value {
    let now = chrono::Utc::now();
    let previous = v["updatedAt"]
        .as_str()
        .and_then(|s| chrono::DateTime::parse_from_rfc3339(s).ok());
    let revision = previous.map_or(now, |p| {
        now.max(p.to_utc() + chrono::Duration::milliseconds(1))
    });
    v["updatedAt"] = json!(revision.to_rfc3339_opts(chrono::SecondsFormat::Millis, true));
    v
}

fn fork_title(source: &str, titles: &[String]) -> String {
    let source = source.trim_end();
    let base = source
        .strip_suffix(" (Fork)")
        .or_else(|| {
            let (base, number) = source.strip_suffix(')')?.rsplit_once(" (Fork ")?;
            (!number.is_empty() && number.bytes().all(|b| b.is_ascii_digit())).then_some(base)
        })
        .unwrap_or(source)
        .trim();
    let base = if base.is_empty() { "新会话" } else { base };
    let titles: std::collections::HashSet<_> = titles.iter().collect();
    for n in 1.. {
        let suffix = if n == 1 {
            " (Fork)".to_owned()
        } else {
            format!(" (Fork {n})")
        };
        let prefix: String = base
            .chars()
            .take(MAX_MANUAL_TITLE_CHARS - suffix.len())
            .collect();
        let candidate = format!("{}{suffix}", prefix.trim_end());
        if !titles.contains(&candidate) {
            return candidate;
        }
    }
    unreachable!()
}

fn save_checked<T: DeserializeOwned>(c: &Connection, t: Table, v: Value) -> Result<Value> {
    let v = if matches!(t, Servers | Folders) {
        with_target_revision(v)
    } else {
        with_updated(v)
    };
    let _: T = serde_json::from_value(v.clone())?;
    Db::save(c, t, field(&v, "id")?, &v)?;
    Ok(v)
}
