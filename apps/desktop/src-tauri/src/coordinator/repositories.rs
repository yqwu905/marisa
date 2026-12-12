use super::*;
use crate::git::Repository;

impl Core {
    fn attach_tree(&self, source: &ProjectFolder, path: &str, alias: &str) -> Result<Value> {
        let saved=self.save_folder(None,&json!({
            "projectId":source.project_id,"alias":alias,"locationType":source.location_type,
            "sshServerId":source.ssh_server_id,"path":path,"description":format!("Git worktree · {}",source.alias)
        }))?;
        self.emit_state_changed(StateChangeScope::Folders, Some(source.project_id.clone()));
        Ok(saved)
    }

    pub async fn git_operation(&self, p: &Value) -> Result<Value> {
        let folder = self.folder(field(p, "folderId")?)?;
        let _guard = self.lock(format!("git/{}", folder.id)).lock_owned().await;
        let remote = self.connected_remote(&folder)?;
        let repo = Repository::new(&folder, remote.as_deref());
        match field(p, "action")? {
            "createIsolated" => {
                let branch = field(p, "branch")?;
                let path = repo.new_tree(branch, true).await?;
                let alias = format!("agent-{}", &db::id()[..12]);
                let f = self
                    .attach_tree(&folder, &path, &alias)
                    .with_context(|| format!("worktree created at {path}"))?;
                return Ok(json!({"folderId":f["id"],"path":path}));
            }
            "attachWorktree" => {
                let path = field(p, "path")?;
                let trees = repo.trees().await?;
                let tree = trees
                    .iter()
                    .find(|t| t["path"] == path && t["prunable"] != true)
                    .context("invalid worktree")?;
                let alias = format!(
                    "{}-{}",
                    tree["branch"]
                        .as_str()
                        .unwrap_or("worktree")
                        .replace('/', "-"),
                    &db::id()[..6]
                );
                let f = self.attach_tree(&folder, path, &alias)?;
                return Ok(json!({"folderId":f["id"]}));
            }
            "removeWorktree" => {
                let path = field(p, "path")?;
                ensure!(
                    !self.db.list(Folders, None)?.iter().any(|f| f["sshServerId"]
                        == json!(folder.ssh_server_id)
                        && f["path"]
                            .as_str()
                            .is_some_and(|p| std::path::Path::new(p).starts_with(path))),
                    "请先从项目移除关联文件夹"
                );
            }
            _ => {}
        }
        Box::pin(repo.operate(p)).await
    }

    pub(super) async fn isolated_folder(&self, parent: &Value, p: &Value) -> Result<Value> {
        let key = p["folderIdOrAlias"]
            .as_str()
            .or(parent["folderId"].as_str())
            .context("folder required")?;
        let folder: ProjectFolder = serde_json::from_value(
            self.db
                .list(Folders, Some(field(parent, "projectId")?))?
                .into_iter()
                .find(|f| f["id"] == key || f["alias"] == key)
                .context("folder not found")?,
        )?;
        let remote = self.connected_remote(&folder)?;
        let repo = Repository::new(&folder, remote.as_deref());
        let alias = format!("agent-{}", &db::id()[..12]);
        let _guard = self.lock(format!("git/{}", folder.id)).lock_owned().await;
        let latest = self.folder(&folder.id)?;
        ensure!(
            latest.path == folder.path
                && latest.ssh_server_id == folder.ssh_server_id
                && latest.project_id == folder.project_id,
            "Folder changed"
        );
        let path = repo.new_tree(&format!("marisa/{alias}"), true).await?;
        self.attach_tree(&folder, &path, &alias)
            .with_context(|| format!("worktree created at {path}"))
    }
}
