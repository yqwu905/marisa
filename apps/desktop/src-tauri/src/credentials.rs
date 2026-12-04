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
impl Vault {
    fn entry(&self, id: &str) -> Result<keyring::Entry> {
        Ok(keyring::Entry::new(
            "dev.marisa.workbench.ssh",
            component(id)?,
        )?)
    }
    pub fn read(&self, id: &str) -> Result<Option<String>> {
        match self.entry(id)?.get_password() {
            Ok(s) => Ok(Some(s)),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    pub fn set(&self, id: &str, v: Option<&str>) -> Result<()> {
        let e = self.entry(id)?;
        if let Some(s) = v {
            e.set_password(s)?;
        } else {
            match e.delete_credential() {
                Ok(()) | Err(keyring::Error::NoEntry) => {}
                Err(e) => return Err(e.into()),
            }
        }
        Ok(())
    }
}
