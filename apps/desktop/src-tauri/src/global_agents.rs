use crate::credentials;
use anyhow::{ensure, Context, Result};
use std::{
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

fn existing_file(path: &Path) -> Result<Option<PathBuf>> {
    match fs::symlink_metadata(path) {
        Ok(_) => {
            let target = path.canonicalize()?;
            ensure!(target.metadata()?.is_file(), "AGENTS.md 必须为普通文件");
            Ok(Some(target))
        }
        Err(error) if error.kind() == ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error.into()),
    }
}

fn read_existing(path: Option<&Path>) -> Result<String> {
    Ok(path
        .map(fs::read_to_string)
        .transpose()?
        .unwrap_or_default())
}

pub fn read(path: &Path) -> Result<String> {
    existing_file(path)
        .and_then(|target| read_existing(target.as_deref()))
        .context("无法读取全局 AGENTS.md")
}

pub fn save(root: &Path, path: &Path, content: &str, expected: &str) -> Result<()> {
    let _lock = credentials::settings_lock(&root.join("global-agents.lock"), true)?;
    let target = existing_file(path)?;
    ensure!(
        read_existing(target.as_deref())? == expected,
        "AGENTS.md 已被修改，请重新加载文件后再保存"
    );
    let target = target.as_deref().unwrap_or(path);
    fs::create_dir_all(target.parent().context("找不到 AGENTS.md 所在目录")?)?;
    credentials::atomic(target, content.as_bytes()).context("无法保存全局 AGENTS.md")
}
