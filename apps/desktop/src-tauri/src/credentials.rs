//! A private, atomically replaced file per SSH credential.
use anyhow::{ensure, Result};
use std::{
    fs,
    io::Write,
    path::{Path, PathBuf},
};

pub fn private_dir(path: &Path) -> Result<()> {
    let mut b = fs::DirBuilder::new();
    b.recursive(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        b.mode(0o700);
    }
    b.create(path)?;
    ensure!(
        fs::symlink_metadata(path)?.is_dir(),
        "expected private directory"
    );
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(0o700))?;
    }
    Ok(())
}
pub fn settings_lock(path: &Path, writable: bool) -> Result<fs::File> {
    let file = fs::OpenOptions::new()
        .read(true)
        .write(true)
        .create(true)
        .truncate(false)
        .open(path)?;
    if writable {
        file.lock()?;
    } else {
        file.lock_shared()?;
    }
    Ok(file)
}

pub fn atomic(path: &Path, bytes: &[u8]) -> Result<()> {
    let mut tmp = tempfile::NamedTempFile::new_in(path.parent().unwrap())?;
    tmp.write_all(bytes)?;
    tmp.as_file().sync_all()?;
    tmp.persist(path)?;
    Ok(())
}
pub fn component(id: &str) -> Result<&str> {
    ensure!(
        !id.is_empty()
            && id.len() <= 128
            && id
                .bytes()
                .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_'),
        "invalid identifier"
    );
    Ok(id)
}
pub struct Vault(#[allow(dead_code)] PathBuf);
impl Vault {
    pub fn new(root: &Path) -> Result<Self> {
        let p = root.join("credentials");
        private_dir(&p)?;
        Ok(Self(p))
    }
    #[cfg(unix)]
    pub fn read(&self, id: &str) -> Result<Option<String>> {
        let p = self.0.join(component(id)?);
        match fs::symlink_metadata(&p) {
            Ok(m) => {
                ensure!(m.is_file(), "invalid credential file");
                #[cfg(unix)]
                {
                    use std::os::unix::fs::PermissionsExt;
                    ensure!(
                        m.permissions().mode() & 0o077 == 0,
                        "credential file is accessible to other users"
                    );
                }
                Ok(Some(fs::read_to_string(p)?))
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    #[cfg(unix)]
    pub fn set(&self, id: &str, v: Option<&str>) -> Result<()> {
        let p = self.0.join(component(id)?);
        if let Some(s) = v {
            atomic(&p, s.as_bytes())?;
        } else if let Err(e) = fs::remove_file(p) {
            if e.kind() != std::io::ErrorKind::NotFound {
                return Err(e.into());
            }
        }
        Ok(())
    }
}

#[cfg(windows)]
mod win_vault {
    use super::component;
    use anyhow::{anyhow, Result};
    use parking_lot::Mutex;
    use std::sync::{mpsc, OnceLock};

    enum Op {
        Read {
            id: String,
            reply: mpsc::SyncSender<Result<Option<String>>>,
        },
        Set {
            id: String,
            value: Option<String>,
            reply: mpsc::SyncSender<Result<()>>,
        },
    }

    // Windows Credential Manager does not guarantee cross-thread ordering for
    // rapid writes/deletes/reads of the same target; serialize on one OS thread.
    fn worker() -> &'static Mutex<mpsc::Sender<Op>> {
        static TX: OnceLock<Mutex<mpsc::Sender<Op>>> = OnceLock::new();
        TX.get_or_init(|| {
            let (tx, rx) = mpsc::channel::<Op>();
            std::thread::Builder::new()
                .name("marisa-win-vault".into())
                .spawn(move || {
                    while let Ok(op) = rx.recv() {
                        match op {
                            Op::Read { id, reply } => {
                                let res = keyring::Entry::new("dev.marisa.workbench.ssh", &id)
                                    .map_err(anyhow::Error::from)
                                    .and_then(|entry| match entry.get_password() {
                                        Ok(s) => Ok(Some(s)),
                                        Err(keyring::Error::NoEntry) => Ok(None),
                                        Err(e) => Err(e.into()),
                                    });
                                let _ = reply.send(res);
                            }
                            Op::Set { id, value, reply } => {
                                let res = keyring::Entry::new("dev.marisa.workbench.ssh", &id)
                                    .map_err(anyhow::Error::from)
                                    .and_then(|entry| {
                                        if let Some(s) = value.as_deref() {
                                            entry.set_password(s)?;
                                        } else {
                                            match entry.delete_credential() {
                                                Ok(()) | Err(keyring::Error::NoEntry) => {}
                                                Err(e) => return Err(e.into()),
                                            }
                                        }
                                        Ok(())
                                    });
                                let _ = reply.send(res);
                            }
                        }
                    }
                })
                .expect("spawn Windows vault worker thread");
            Mutex::new(tx)
        })
    }

    pub fn read(id: &str) -> Result<Option<String>> {
        let id = component(id)?.to_owned();
        let (reply, rx) = mpsc::sync_channel(1);
        worker()
            .lock()
            .send(Op::Read { id, reply })
            .map_err(|_| anyhow!("Windows vault worker stopped"))?;
        rx.recv()
            .map_err(|_| anyhow!("Windows vault worker disconnected"))?
    }

    pub fn set(id: &str, v: Option<&str>) -> Result<()> {
        let id = component(id)?.to_owned();
        let (reply, rx) = mpsc::sync_channel(1);
        worker()
            .lock()
            .send(Op::Set {
                id,
                value: v.map(str::to_owned),
                reply,
            })
            .map_err(|_| anyhow!("Windows vault worker stopped"))?;
        rx.recv()
            .map_err(|_| anyhow!("Windows vault worker disconnected"))?
    }
}

#[cfg(windows)]
impl Vault {
    pub fn read(&self, id: &str) -> Result<Option<String>> {
        win_vault::read(id)
    }
    pub fn set(&self, id: &str, v: Option<&str>) -> Result<()> {
        win_vault::set(id, v)
    }
}
