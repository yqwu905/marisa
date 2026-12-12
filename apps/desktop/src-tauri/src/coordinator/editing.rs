use super::*;
use crate::files;
use notify::{Config, EventKind, RecommendedWatcher, RecursiveMode, Watcher};

pub(super) struct FolderWatch {
    pub(super) project: String,
    _watcher: RecommendedWatcher,
    error: Arc<Mutex<Option<String>>>,
}

fn record(
    log: &Mutex<std::collections::VecDeque<Value>>,
    folder: &ProjectFolder,
    path: &str,
    session: Option<&str>,
    status: &str,
) {
    let mut log = log.lock();
    log.push_front(json!({
        "projectId":folder.project_id,
        "folderId":folder.id,
        "sessionId":session,
        "path":path.chars().take(4096).collect::<String>(),
        "status":status.chars().take(20).collect::<String>(),
        "timestamp":chrono::Utc::now().to_rfc3339()
    }));
    log.truncate(1000);
}

impl Core {
    pub(super) fn note_write(
        &self,
        folder: &ProjectFolder,
        path: &str,
        session: Option<&str>,
        status: &str,
    ) {
        record(&self.writes, folder, path, session, status);
    }

    pub fn watch_writes(&self, p: &Value) -> Result<Value> {
        let project = field(p, "projectId")?;
        self.db.get(Projects, project)?;
        let list = || {
            Value::Array(
                self.file_watches
                    .lock()
                    .iter()
                    .filter(|(_, w)| w.project == project)
                    .map(|(id, w)| json!({"folderId":id,"error":w.error.lock().clone()}))
                    .collect(),
            )
        };
        let Some(id) = p["folderId"].as_str() else {
            return Ok(list());
        };
        let folder = self.folder(id)?;
        ensure!(
            folder.project_id == project && folder.ssh_server_id.is_none(),
            "Expected a local project folder"
        );
        if !p["enabled"].as_bool().context("enabled is required")? {
            self.file_watches.lock().remove(id);
            return Ok(list());
        }
        let root = std::fs::canonicalize(&folder.path)?;
        ensure!(
            root.is_dir() && root.parent().is_some(),
            "Invalid watch directory"
        );
        let error = Arc::new(Mutex::new(None));
        let last_error = error.clone();
        let base = root.clone();
        let log = self.writes.clone();
        let path = folder.path.clone();
        // Do not retain Core in a watcher callback. Core owns and drops the watcher.
        let mut recent = HashMap::new();
        let mut watcher = RecommendedWatcher::new(
            move |event: notify::Result<notify::Event>| {
                let event = match event {
                    Ok(event) => event,
                    Err(err) => {
                        *last_error.lock() = Some(err.to_string());
                        return;
                    }
                };
                let status = match event.kind {
                    EventKind::Create(_) => "created",
                    EventKind::Modify(notify::event::ModifyKind::Name(_)) => "renamed",
                    EventKind::Modify(_) => "modified",
                    EventKind::Remove(_) => "removed",
                    _ => return,
                };
                for path in event.paths {
                    let Ok(rel) = path.strip_prefix(&base) else {
                        continue;
                    };
                    if rel.as_os_str().is_empty()
                        || rel.components().any(|c| {
                            matches!(
                                c.as_os_str().to_str(),
                                Some(".git" | "node_modules" | "target" | "..")
                            )
                        })
                    {
                        continue;
                    }
                    let name = rel
                        .to_string_lossy()
                        .replace(std::path::MAIN_SEPARATOR, "/");
                    let now = Instant::now();
                    if recent.len() > 512 {
                        recent.clear()
                    }
                    if recent
                        .insert((name.clone(), status), now)
                        .is_some_and(|prev| now.duration_since(prev) < Duration::from_millis(150))
                    {
                        continue;
                    }
                    record(&log, &folder, &name, None, status);
                }
            },
            Config::default().with_follow_symlinks(false),
        )?;
        watcher.watch(&root, RecursiveMode::Recursive)?;
        {
            // A recursive OS registration may take time. Revalidate after it finishes.
            let deleting = self.deleting_container.lock();
            Self::check_container(&deleting, project, Some(id))?;
            let _gate = self.input_gate.lock();
            self.ensure_accepting_work()?;
            let current = self.folder(id)?;
            ensure!(
                current.project_id == project
                    && current.path == path
                    && current.ssh_server_id.is_none(),
                "Folder changed"
            );
            self.file_watches.lock().insert(
                id.to_owned(),
                FolderWatch {
                    project: project.into(),
                    _watcher: watcher,
                    error,
                },
            );
        }
        Ok(list())
    }
    pub fn write_activity(&self, project: &str) -> Value {
        Value::Array(
            self.writes
                .lock()
                .iter()
                .filter(|v| v["projectId"] == project)
                .take(200)
                .cloned()
                .collect(),
        )
    }
    pub async fn save_text(self: &Arc<Self>, p: &Value) -> Result<()> {
        let f = self.folder(field(p, "folderId")?)?;
        ensure!(
            f.path == field(p, "folderPath")? && p["serverId"] == json!(f.ssh_server_id),
            "folder changed"
        );
        let path = field(p, "path")?;
        let _guard = self
            .lock(format!("editor/{}/{}", f.id, path))
            .lock_owned()
            .await;
        let remote = self.remote(&f).await?;
        let result = files::replace_text(
            &f,
            path,
            field(p, "expected")?,
            field(p, "content")?,
            remote.as_deref(),
        )
        .await;
        self.note_write(
            &f,
            path,
            None,
            if result.is_ok() { "saved" } else { "rejected" },
        );
        result
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn local_watch_records_external_writes_but_not_git_and_detaches() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let root = tmp.path().join("source");
        std::fs::create_dir_all(root.join(".git"))?;
        let c = Core::new(
            tmp.path().into(),
            tmp.path().into(),
            Arc::new(|_, _| Ok(())),
        )?;
        let project =
            c.db.project(None, &json!({"name":"Build"}), &ApprovalMode::Auto)?;
        let pid = field(&project, "id")?;
        let f = c.db.folder(
            None,
            &json!({"projectId":pid,"locationType":"local","alias":"demo","path":root}),
        )?;
        let mut input = json!({"projectId":pid,"folderId":f["id"],"enabled":true});
        assert_eq!(c.watch_writes(&input)?[0]["folderId"], f["id"]);
        std::fs::write(root.join(".git/HEAD"), "skip")?;
        std::fs::write(root.join("外部.md"), "contents")?;
        for _ in 0..160 {
            if !c.write_activity(pid).as_array().unwrap().is_empty() {
                break;
            }
            tokio::time::sleep(Duration::from_millis(25)).await;
        }
        let log = c.write_activity(pid);
        let entries = log.as_array().unwrap();
        assert!(!entries.is_empty() && entries.iter().all(|row| row["path"] == "外部.md"));
        input["enabled"] = json!(false);
        assert_eq!(c.watch_writes(&input)?, json!([]));
        input["enabled"] = json!(true);
        c.watch_writes(&input)?;
        c.invalidate_bash_folder(&f, true)?;
        assert_eq!(c.watch_writes(&json!({"projectId":pid}))?, json!([]));
        Ok(())
    }
}
