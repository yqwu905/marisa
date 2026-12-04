use anyhow::{anyhow, ensure, Result};
use parking_lot::Mutex;
use rusqlite::{params, Connection, OptionalExtension};
use serde::{de::DeserializeOwned, Serialize};
use serde_json::{json, Value};
use std::path::Path;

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
pub struct Db(Mutex<Connection>);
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
        let c = Connection::open(path)?;
        c.busy_timeout(std::time::Duration::from_secs(5))?;
        c.execute_batch(r#"
 PRAGMA foreign_keys=ON; PRAGMA journal_mode=WAL;
 BEGIN IMMEDIATE;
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
 PRAGMA user_version=1;
 UPDATE servers SET doc=json_set(doc,'$.status','disconnected') WHERE doc->>'status'!='disconnected';
 UPDATE sessions SET doc=json_set(doc,'$.status','idle') WHERE doc->>'status' IN ('starting','running','waiting_approval');
 COMMIT;
 "#)?;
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
        let c = self.0.lock();
        let v = if let Some(id) = existing {
            Self::read(&c, Folders, id)?
        } else {
            json!({"id":id(),"projectId":field(p,"projectId")?,"description":"","sshServerId":null,"createdAt":now()})
        };
        let mut p = p.clone();
        if existing.is_none() {
            p.as_object_mut().unwrap().remove("projectId");
        }
        let v = patch(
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
        let f: ProjectFolder = serde_json::from_value(with_updated(v.clone()))?;
        let absolute = match f.location_type {
            FolderLocationType::Local => Path::new(&f.path).is_absolute(),
            FolderLocationType::Ssh => f.path.starts_with('/'),
        };
        ensure!(
            absolute && !f.path.contains('\0') && !f.alias.trim().is_empty(),
            "expected absolute folder path and nonempty alias"
        );
        ensure!(
            matches!(f.location_type, FolderLocationType::Ssh) == f.ssh_server_id.is_some(),
            "folder host mismatch"
        );
        if let Some(id) = existing {
            let prev = Self::read(&c, Folders, id)?;
            if ["locationType", "path", "sshServerId"]
                .iter()
                .any(|k| prev[*k] != v[*k])
            {
                let count: i64 =
                    c.query_row("SELECT count(*) FROM sessions WHERE folder=?1", [id], |r| {
                        r.get(0)
                    })?;
                ensure!(count == 0, "folder has bound sessions");
            }
        }
        save_checked::<ProjectFolder>(&c, Folders, v)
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
    pub fn effective_mode(&self, host: &str, requested: &Value) -> Result<ApprovalMode> {
        Self::approval_mode(&self.0.lock(), host, requested)
    }
    pub fn session(&self, input: &Value, parent: Option<&str>) -> Result<Value> {
        let c = self.0.lock();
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
            ensure!(
                parent["projectId"] == project && parent["scope"] == "project",
                "invalid coordinator"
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
        let v = json!({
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
        save_checked::<AgentSessionRecord>(&c, Sessions, v)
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
