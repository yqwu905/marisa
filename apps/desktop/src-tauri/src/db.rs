use anyhow::{anyhow, ensure, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension, TransactionBehavior};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::{collections::HashMap, path::Path};

use crate::models::*;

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
pub const MAX_SUBAGENT_DEPTH: usize = 3;
pub struct Db(pub(crate) Mutex<Connection>);
#[derive(Clone, Copy)]
pub enum Table {
    Servers,
    Projects,
    Folders,
    Tasks,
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
 CREATE TABLE IF NOT EXISTS sessions(id TEXT PRIMARY KEY,doc TEXT NOT NULL,
 project TEXT GENERATED ALWAYS AS (doc->>'projectId') REFERENCES projects(id) ON DELETE CASCADE,
 folder TEXT GENERATED ALWAYS AS (doc->>'folderId') REFERENCES folders(id) ON DELETE CASCADE,
 parent TEXT GENERATED ALWAYS AS (doc->>'parentSessionId') REFERENCES sessions(id) ON DELETE CASCADE);
 CREATE TABLE IF NOT EXISTS blockers(task TEXT REFERENCES tasks(id) ON DELETE CASCADE, blocker TEXT REFERENCES tasks(id) ON DELETE CASCADE,PRIMARY KEY(task,blocker));
 CREATE TABLE IF NOT EXISTS task_folders(task TEXT REFERENCES tasks(id) ON DELETE CASCADE,folder TEXT REFERENCES folders(id) ON DELETE CASCADE,PRIMARY KEY(task,folder));
 CREATE TABLE IF NOT EXISTS task_sessions(task TEXT REFERENCES tasks(id) ON DELETE CASCADE,session TEXT REFERENCES sessions(id) ON DELETE CASCADE,PRIMARY KEY(task,session));
 CREATE TABLE IF NOT EXISTS notes(id INTEGER PRIMARY KEY,task TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,doc TEXT NOT NULL);
 CREATE TRIGGER IF NOT EXISTS unlink_task AFTER DELETE ON tasks BEGIN UPDATE sessions SET doc=json_set(doc,'$.linkedTaskId',NULL) WHERE doc->>'linkedTaskId'=old.id; END;
 UPDATE servers SET doc=json_set(doc,'$.status','disconnected') WHERE doc->>'status'!='disconnected';
 UPDATE sessions SET doc=json_set(doc,'$.status','idle') WHERE doc->>'status' IN ('starting','running','waiting_approval','waiting_input');
 "#)?;
        if tx.pragma_query_value(None, "user_version", |row| row.get::<_, i64>(0))? < 2 {
            Self::migrate_child_approval_modes(&tx)?;
            tx.pragma_update(None, "user_version", 2)?;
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
        Ok(Self(Mutex::new(c)))
    }
    fn save<T: Serialize>(c: &Connection, t: Table, id: &str, doc: &T) -> Result<()> {
        c.execute(&format!("INSERT INTO {}(id,doc) VALUES(?1,?2) ON CONFLICT(id) DO UPDATE SET doc=excluded.doc",t.name()),params![id,serde_json::to_string(doc)?])?;
        Ok(())
    }
    fn read(c: &Connection, t: Table, id: &str) -> Result<Value> {
        let s: String = c
            .query_row(
                &format!("SELECT doc FROM {} WHERE id=?1", t.name()),
                [id],
                |r| r.get(0),
            )
            .optional()?
            .ok_or_else(|| anyhow!("{} record not found", t.name()))?;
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
        Ok(v)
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
        ids.iter().map(|id| Self::read(&c, t, id)).collect()
    }
    pub fn delete(&self, t: Table, id: &str) -> Result<bool> {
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
        let c = self.0.lock();
        let v = patch(Self::read(&c, t, id)?, &p, keys)?;
        save_checked::<T>(&c, t, v)
    }
    pub fn restore_session_config(
        &self,
        id: &str,
        previous: &Value,
        changes: &Value,
    ) -> Result<()> {
        let c = self.0.lock();
        let mut current = Self::read(&c, Sessions, id)?;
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
        save_checked::<AgentSessionRecord>(&c, Sessions, current)?;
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
            &["name", "description", "defaultModel", "defaultApprovalMode"],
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
        let mut f: ProjectFolder = serde_json::from_value(with_updated(v))?;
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
                "INSERT OR IGNORE INTO task_sessions(task,session) VALUES (?1,?2)",
                params![t.id, session],
            )?;
        }
        let result = Self::read(&tx, Tasks, &t.id)?;
        tx.commit()?;
        Ok(result)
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
    fn migrate_child_approval_modes(c: &Connection) -> Result<()> {
        let mut query = c.prepare(
            "WITH RECURSIVE tree(id,depth) AS (
                 SELECT id,0 FROM sessions WHERE parent IS NULL UNION ALL
                 SELECT s.id,t.depth+1 FROM sessions s JOIN tree t ON s.parent=t.id
             )
             SELECT s.doc FROM tree t JOIN sessions s ON s.id=t.id ORDER BY t.depth",
        )?;
        let mut effective = HashMap::<String, ApprovalMode>::new();
        let mut backfill = Vec::new();
        let rows = query.query_map([], |r| r.get::<_, String>(0))?;
        for row in rows {
            let session: AgentSessionRecord = serde_json::from_str(&row?)?;
            let host_floor = Self::approval_mode(c, &session.node_host, &json!("auto"))?;
            let mut inherited = host_floor;
            if let Some(parent) = &session.parent_session_id {
                inherited = inherited.max(effective[parent].clone());
                if session.requested_approval_mode.is_none() && session.approval_mode > inherited {
                    backfill.push(session.id.clone());
                }
            }
            let own = session
                .requested_approval_mode
                .unwrap_or(ApprovalMode::Auto);
            effective.insert(session.id, inherited.max(own).max(session.approval_mode));
        }
        for id in backfill {
            c.execute("UPDATE sessions SET doc=json_set(doc,'$.requestedApprovalMode',doc->>'approvalMode') WHERE id=?1", [id])?;
        }
        Ok(())
    }

    pub fn effective_mode(&self, host: &str, requested: &Value) -> Result<ApprovalMode> {
        Self::approval_mode(&self.0.lock(), host, requested)
    }
    // The chain starts with the session itself and ends with its root.
    fn lineage_in(c: &Connection, id: &str) -> Result<Vec<String>> {
        let mut next = Some(id.to_owned());
        let mut chain = Vec::new();
        while let Some(id) = next {
            ensure!(!chain.contains(&id), "session ancestry cycle");
            let row = Self::read(c, Sessions, &id)?;
            next = row["parentSessionId"].as_str().map(str::to_owned);
            chain.push(id);
        }
        Ok(chain)
    }

    pub fn lineage(&self, id: &str) -> Result<Vec<String>> {
        Self::lineage_in(&self.0.lock(), id)
    }

    pub fn root_session_id(&self, id: &str) -> Result<String> {
        Ok(self.lineage(id)?.pop().expect("lineage includes session"))
    }

    pub fn cascade_sessions(&self, table: Table, id: &str) -> Result<Vec<String>> {
        let column = match table {
            Projects => "project",
            Folders => "folder",
            Sessions => "id",
            _ => anyhow::bail!("expected a session, project or folder"),
        };
        // UNION deduplicates overlapping trees, including cross-folder descendants.
        strings(
            &self.0.lock(),
            &format!(
                "WITH RECURSIVE removed(id) AS (
            SELECT id FROM sessions WHERE {column}=?1 UNION
            SELECT s.id FROM sessions s JOIN removed r ON s.parent=r.id)
            SELECT id FROM sessions WHERE id IN removed ORDER BY rowid DESC"
            ),
            id,
        )
    }

    // Close descendants before SQLite cascades their rows. The path guard
    // also terminates traversal if an older database contains a parent cycle.
    pub fn subtree(&self, id: &str) -> Result<Vec<String>> {
        let c = self.0.lock();
        let mut stmt = c.prepare(
            "WITH RECURSIVE children(id,depth,path) AS (
            SELECT id,0,'/'||id||'/' FROM sessions WHERE id=?1 UNION ALL
            SELECT s.id,c.depth+1,c.path||s.id||'/' FROM sessions s JOIN children c ON s.parent=c.id
            WHERE instr(c.path,'/'||s.id||'/')=0)
            SELECT id FROM children ORDER BY depth DESC,id",
        )?;
        let ids = stmt
            .query_map([id], |r| r.get(0))?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        Ok(ids)
    }

    pub fn session(&self, input: &Value, parent: Option<&str>) -> Result<Value> {
        let mut connection = self.0.lock();
        let c = connection.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let project = field(input, "projectId")?;
        let p = Self::read(&c, Projects, project)?;
        let folder = input["folderId"]
            .as_str()
            .map(|id| Self::read(&c, Folders, id))
            .transpose()?;
        let scope = field(input, "scope")?;
        ensure!(
            matches!(
                (scope, folder.is_some(), parent.is_some()),
                ("project", false, false) | ("folder", true, false) | ("subagent", true, true)
            ),
            "invalid session scope"
        );
        if let Some(f) = &folder {
            ensure!(f["projectId"] == project, "foreign folder");
        }
        let requested = if let Some(id) = parent {
            let parent = Self::read(&c, Sessions, id)?;
            ensure!(parent["projectId"] == project, "foreign parent session");
            ensure!(
                Self::lineage_in(&c, id)?.len() <= MAX_SUBAGENT_DEPTH,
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
                Self::read(&c, Tasks, id)?["projectId"] == project,
                "foreign task"
            );
        }
        let host = folder
            .as_ref()
            .and_then(|f| f["sshServerId"].as_str())
            .unwrap_or("local");
        let mut v = json!({
            "id": id(),
            "projectId": project,
            "scope": scope,
            "folderId": input["folderId"],
            "parentSessionId": parent,
            "linkedTaskId": input["linkedTaskId"],
            "title": input["title"].as_str().unwrap_or("New session"),
            "model": input["model"].as_str().or(p["defaultModel"].as_str()),
            "thinkingLevel": input["thinkingLevel"],
            "approvalMode": Self::approval_mode(&c, host, &requested)?,
            "status": "idle",
            "nodeHost": host,
            "createdAt": now(),
        });
        if parent.is_none() {
            v["requestedApprovalMode"] = requested;
        }
        let session = save_checked::<AgentSessionRecord>(&c, Sessions, v)?;
        c.commit()?;
        Ok(session)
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
fn save_checked<T: DeserializeOwned>(c: &Connection, t: Table, v: Value) -> Result<Value> {
    let v = with_updated(v);
    let _: T = serde_json::from_value(v.clone())?;
    Db::save(c, t, field(&v, "id")?, &v)?;
    Ok(v)
}
