//! Snapshot the executable and packaged runtimes outside the installer tree.
//! A version directory is published only after every file is ready.
use super::wire::Endpoint;
use crate::credentials::{private_dir, settings_lock};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use std::{
    fs,
    path::{Path, PathBuf},
    process::{Command, Stdio},
    time::Duration,
};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Bundle {
    pub version: String,
    pub id: String,
}

pub fn directory(root: &Path) -> PathBuf {
    root.join("daemon")
}

fn executable() -> &'static str {
    if cfg!(windows) {
        "marisa-daemon.exe"
    } else {
        "marisa-daemon"
    }
}

impl Bundle {
    pub fn path(&self, root: &Path) -> PathBuf {
        directory(root).join("versions").join(&self.id)
    }

    pub fn validate(&self, root: &Path) -> Result<()> {
        semver::Version::parse(&self.version)?;
        ensure!(
            self.id.len() == 64 && self.id.bytes().all(|c| c.is_ascii_hexdigit()),
            "invalid daemon bundle"
        );
        let dir = self.path(root);
        ensure!(
            dir.join(executable()).is_file() && dir.join("agents").is_dir(),
            "incomplete daemon bundle"
        );
        let manifest: Self = serde_json::from_slice(&fs::read(dir.join("bundle.json"))?)?;
        ensure!(manifest == *self, "incorrect daemon bundle manifest");
        Ok(())
    }

    // Each desktop keeps a lease even while reconnecting. Only the process
    // holding owner.lock can prune, before it admits any new runtimes.
    pub fn prune(&self, root: &Path) -> Result<()> {
        let dir = directory(root);
        let _guard = settings_lock(&dir.join("stage.lock"), true)?;
        for entry in fs::read_dir(dir.join("versions"))?.flatten() {
            let path = entry.path();
            if path == self.path(root) || !entry.file_type().is_ok_and(|ty| ty.is_dir()) {
                continue;
            }
            let Ok(bytes) = fs::read(path.join("bundle.json")) else {
                continue;
            };
            let Ok(old) = serde_json::from_slice::<Self>(&bytes) else {
                continue;
            };
            if old.path(root) != path || old.validate(root).is_err() {
                continue;
            }
            let Ok(lease) = fs::File::options()
                .read(true)
                .write(true)
                .open(path.join("desktop.lock"))
            else {
                continue;
            };
            if lease.try_lock().is_err() {
                continue;
            }
            drop(lease);
            // Rename first, so a failed deletion never leaves a partial bundle
            // in a path the next desktop could select.
            let retired = tempfile::Builder::new()
                .prefix(".retired-")
                .tempdir_in(dir.join("versions"))?;
            if let Err(error) = fs::rename(&path, retired.path().join("bundle")) {
                log::warn!("Cannot retire daemon bundle: {error}");
            }
        }
        Ok(())
    }

    pub fn stage(root: &Path, resources: &Path, version: String) -> Result<(Self, fs::File)> {
        let dir = directory(root);
        private_dir(&dir)?;
        let versions = dir.join("versions");
        private_dir(&versions)?;
        let mut files = vec![(std::env::current_exe()?, PathBuf::from(executable()))];
        for os in ["darwin", "linux", "windows"] {
            for arch in ["arm64", "x64"] {
                let name = crate::binaries::binary_name(os, arch);
                let path = PathBuf::from("agents").join(name);
                let src = resources.join(&path);
                if src.is_file() {
                    files.push((src, path));
                }
            }
        }
        let mut hash = ring::digest::Context::new(&ring::digest::SHA256);
        hash.update(version.as_bytes());
        for (p, name) in &files {
            let metadata = fs::metadata(p)?;
            hash.update(name.as_os_str().as_encoded_bytes());
            hash.update(&metadata.len().to_le_bytes());
            hash.update(
                &metadata
                    .modified()?
                    .duration_since(std::time::UNIX_EPOCH)?
                    .as_nanos()
                    .to_le_bytes(),
            );
        }
        let bundle = Self {
            version,
            id: hex::encode(hash.finish()),
        };
        let _guard = settings_lock(&dir.join("stage.lock"), true)?;
        let dest = bundle.path(root);
        if !dest.exists() {
            let tmp = tempfile::Builder::new()
                .prefix(".stage-")
                .tempdir_in(&versions)?;
            private_dir(&tmp.path().join("agents"))?;
            for (from, name) in files {
                fs::copy(&from, tmp.path().join(name))
                    .with_context(|| format!("Cannot stage {}", from.display()))?;
            }
            crate::credentials::atomic(
                &tmp.path().join("bundle.json"),
                &serde_json::to_vec(&bundle)?,
            )?;
            fs::rename(tmp.path(), &dest)?;
        }
        bundle.validate(root)?;
        let lease = settings_lock(&dest.join("desktop.lock"), false)?;
        Ok((bundle, lease))
    }

    pub fn running(root: &Path) -> Result<Self> {
        let exe = std::env::current_exe()?;
        let parent = exe.parent().context("Missing daemon directory")?;
        let bundle: Self = serde_json::from_slice(&fs::read(parent.join("bundle.json"))?)?;
        bundle.validate(root)?;
        ensure!(
            same_file::is_same_file(bundle.path(root).join(executable()), exe)?,
            "invalid daemon executable"
        );
        Ok(bundle)
    }

    pub fn spawn(&self, root: &Path) -> Result<std::process::Child> {
        self.validate(root)?;
        let dir = self.path(root);
        let mut command = Command::new(dir.join(executable()));
        command
            .arg("--marisa-daemon")
            .current_dir(&dir)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            command.process_group(0);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            use windows_sys::Win32::System::Threading::{
                CREATE_NEW_PROCESS_GROUP, DETACHED_PROCESS,
            };
            command.creation_flags(DETACHED_PROCESS | CREATE_NEW_PROCESS_GROUP);
        }
        Ok(command.spawn()?)
    }
}

pub fn owner(dir: &Path) -> Result<Option<fs::File>> {
    let lock = fs::File::options()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(dir.join("owner.lock"))?;
    match lock.try_lock() {
        Ok(()) => Ok(Some(lock)),
        Err(fs::TryLockError::WouldBlock) => Ok(None),
        Err(fs::TryLockError::Error(e)) => Err(e.into()),
    }
}

pub fn endpoint(root: &Path) -> Result<Endpoint> {
    Ok(serde_json::from_slice(&fs::read(
        directory(root).join("endpoint.json"),
    )?)?)
}

// Serialize concurrent cold starts. Only the daemon may initialize the database.
pub fn start(root: &Path, bundle: &Bundle) -> Result<()> {
    let dir = directory(root);
    let _guard = settings_lock(&dir.join("launch.lock"), true)?;
    let Some(probe) = owner(&dir)? else {
        return Ok(());
    };
    drop(probe);
    let mut child = bundle.spawn(root)?;
    for _ in 0..300 {
        if let Some(status) = child.try_wait()? {
            anyhow::bail!("Marisa Daemon 启动失败 ({status})");
        }
        if owner(&dir)?.is_none() {
            std::thread::spawn(move || {
                let _ = child.wait();
            });
            return Ok(());
        }
        std::thread::sleep(Duration::from_millis(20));
    }
    anyhow::bail!("Marisa Daemon 启动超时")
}
