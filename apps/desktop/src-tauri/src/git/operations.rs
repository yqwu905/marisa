use super::*;
use crate::db::{field, id};
use serde_json::{json, Value};

fn branch_name(name: &str) -> Result<&str> {
    ensure!(
        !name.is_empty()
            && name.len() <= 240
            && !name.starts_with('-')
            && !name.contains(['\0', '\n', '\r', '@', '~', '^', ':', '\\', '?', '*', '[', ' '])
            && !name.contains("..")
            && name != "HEAD"
            && name.split('/').all(|v| !v.is_empty()
                && !v.starts_with('.')
                && !v.ends_with('.')
                && !v.ends_with(".lock")),
        "invalid branch name"
    );
    Ok(name)
}

impl Repository<'_> {
    async fn text(&self, args: &[&str]) -> Result<String> {
        let out = checked(Box::pin(self.run(args, 1024 * 1024)).await?)?;
        Ok(String::from_utf8(complete(out)?)?)
    }
    async fn apply(&self, args: &[&str]) -> Result<Value> {
        let out = checked(Box::pin(self.run(args, 65536)).await?)?;
        let stdout = String::from_utf8_lossy(&out.stdout);
        let stderr = String::from_utf8_lossy(&out.stderr);
        Ok(json!({"output": format!("{stdout}{stderr}").trim()}))
    }
    pub(crate) async fn trees(&self) -> Result<Vec<Value>> {
        let list = self
            .text(&["worktree", "list", "--porcelain", "-z"])
            .await?;
        let current = self.text(&["rev-parse", "--show-toplevel"]).await?;
        let mut entries = Vec::new();
        for record in list.split("\0\0").filter(|r| !r.is_empty()) {
            let mut lines = record.split('\0');
            let path = lines
                .next()
                .and_then(|first| first.strip_prefix("worktree "))
                .context("invalid worktree entry")?;
            let mut item = json!({"path":path,"current":path==current.trim_end_matches(['\r','\n']),"main":entries.is_empty(),"locked":false});
            for line in lines {
                if let Some(branch) = line.strip_prefix("branch refs/heads/") {
                    item["branch"] = json!(branch);
                }
                if line.starts_with("locked") {
                    item["locked"] = json!(true);
                }
                if line.starts_with("prunable") {
                    item["prunable"] = json!(true);
                }
            }
            entries.push(item);
        }
        Ok(entries)
    }
    async fn prefix(&self) -> Result<String> {
        let raw = self.text(&["rev-parse", "--show-prefix"]).await?;
        Ok(raw
            .strip_suffix('\n')
            .context("Invalid Git prefix")?
            .to_owned())
    }

    // Git commit operates on the entire index even when invoked in a
    // subdirectory. Never include staged changes outside the visible folder.
    async fn check_commit_scope(&self) -> Result<()> {
        let prefix = self.prefix().await?;
        if prefix.is_empty() {
            return Ok(());
        }
        let staged = self
            .text(&[
                "diff",
                "--cached",
                "--no-relative",
                "--name-only",
                "--no-renames",
                "--ignore-submodules=none",
                "-z",
                "--",
            ])
            .await?;
        ensure!(
            staged
                .split_terminator('\0')
                .all(|path| path.starts_with(&prefix)),
            "仓库其他目录有暂存的更改，请在仓库根目录检查后提交"
        );
        Ok(())
    }

    pub(crate) async fn new_tree(&self, branch: &str, isolated: bool) -> Result<String> {
        let root = self.text(&["rev-parse", "--show-toplevel"]).await?;
        let root = root.trim_end_matches(['\r', '\n']);
        ensure!(!root.is_empty() && root != "/", "invalid repository root");
        let prefix = if isolated {
            self.prefix().await?
        } else {
            String::new()
        };
        let relative = prefix.trim_end_matches('/');
        if !relative.is_empty() {
            let tree = self
                .text(&["cat-file", "-t", &format!("HEAD:{relative}")])
                .await
                .context("当前文件夹尚未提交")?;
            ensure!(tree.trim() == "tree", "HEAD 中的目标不是目录");
        }
        let path = format!("{root}.marisa-{}", &id()[..12]);
        let mut args = vec![];
        if isolated {
            args.extend(["-c", "core.hooksPath=/dev/null"]);
        }
        args.extend([
            "worktree",
            "add",
            "-b",
            branch_name(branch)?,
            "--",
            &path,
            "HEAD",
        ]);
        self.apply(&args).await?;
        Ok(if relative.is_empty() {
            path
        } else {
            format!("{path}/{relative}")
        })
    }
    pub(crate) async fn operate(&self, input: &Value) -> Result<Value> {
        let branch = || branch_name(field(input, "branch")?);
        match field(input, "action")? {
            "inspect" => {
                let branches = self
                    .text(&["for-each-ref", "--format=%(refname:strip=2)", "refs/heads/"])
                    .await?;
                let remotes = self.text(&["remote"]).await?;
                Ok(
                    json!({"branches":branches.lines().collect::<Vec<_>>(),"remotes":remotes.lines().collect::<Vec<_>>(),"worktrees":self.trees().await?}),
                )
            }
            action @ ("stage" | "unstage") => {
                let path = field(input, "path")?;
                validated_path(path, self.remote.is_none() && cfg!(windows))?;
                let changes = self.changes().await?;
                let change = changes.get(path).context("change no longer exists")?;
                let stage = action == "stage";
                ensure!(
                    if stage {
                        change.entry.unstaged
                    } else {
                        change.entry.staged
                    },
                    "change is stale"
                );
                let mut args = if stage {
                    vec!["add", "-A", "--"]
                } else if self
                    .run(&["rev-parse", "--verify", "HEAD"], 128)
                    .await?
                    .code
                    == 0
                {
                    vec!["restore", "--staged", "--"]
                } else {
                    vec!["rm", "--cached", "--"]
                };
                if change.entry.status == GitFileStatus::Renamed
                    && change.source_layer
                        == Some(if stage { Layer::Worktree } else { Layer::Index })
                {
                    let old = change
                        .entry
                        .old_path
                        .as_deref()
                        .context("rename outside folder")?;
                    validated_path(old, self.remote.is_none() && cfg!(windows))?;
                    args.push(old);
                }
                args.push(path);
                self.apply(&args).await
            }
            "commit" => {
                let message = field(input, "message")?.trim();
                ensure!(
                    !message.is_empty() && message.len() <= 16384,
                    "invalid commit message"
                );
                if let Some(expected) = input["branch"].as_str() {
                    let current = self.text(&["symbolic-ref", "--short", "HEAD"]).await?;
                    ensure!(expected == current.trim_end(), "当前分支已改变，请刷新");
                }
                Box::pin(self.check_commit_scope()).await?;
                self.apply(&["commit", "-m", message]).await
            }
            action @ ("push" | "pull") => {
                let remote = field(input, "remote")?;
                ensure!(
                    !remote.starts_with('-')
                        && !remote.contains(':')
                        && self.text(&["remote"]).await?.lines().any(|r| r == remote),
                    "unknown remote"
                );
                let current = self.text(&["symbolic-ref", "--short", "HEAD"]).await?;
                let name = branch()?;
                ensure!(current.trim_end() == name, "branch changed");
                if action == "push" {
                    self.apply(&["push", "--set-upstream", remote, name]).await
                } else {
                    self.apply(&["pull", "--ff-only", remote, name]).await
                }
            }
            "switch" => self.apply(&["switch", "--no-guess", branch()?]).await,
            "createBranch" => self.apply(&["switch", "-c", branch()?]).await,
            "renameBranch" => {
                self.apply(&[
                    "branch",
                    "-m",
                    branch()?,
                    branch_name(field(input, "newName")?)?,
                ])
                .await
            }
            "deleteBranch" => self.apply(&["branch", "-d", branch()?]).await,
            "addWorktree" => Ok(json!({"path":self.new_tree(branch()?,false).await?})),
            "pruneWorktrees" => self.apply(&["worktree", "prune", "--verbose"]).await,
            action @ ("removeWorktree" | "lockWorktree" | "unlockWorktree") => {
                let path = field(input, "path")?;
                let trees = self.trees().await?;
                let tree = trees
                    .iter()
                    .find(|t| t["path"] == path)
                    .context("worktree not found")?;
                ensure!(tree["main"] == false, "primary worktree");
                let op = match action {
                    "removeWorktree" => {
                        ensure!(
                            tree["current"] == false && tree["locked"] == false,
                            "current or locked worktree"
                        );
                        "remove"
                    }
                    "lockWorktree" => "lock",
                    _ => "unlock",
                };
                self.apply(&["worktree", op, "--", path]).await
            }
            _ => anyhow::bail!("invalid Git action"),
        }
    }
}
