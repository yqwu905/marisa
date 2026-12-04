use crate::{memory::relative, models::*, ssh::Remote};
use anyhow::{ensure, Result};
use cap_std::fs::Dir;
use std::io::Read;
use tokio::io::AsyncReadExt;
fn joined(rel: &str, name: &str) -> String {
    if rel.is_empty() {
        name.to_owned()
    } else {
        format!("{rel}/{name}")
    }
}
pub async fn list(f: &ProjectFolder, rel: &str, r: Option<&Remote>) -> Result<Vec<FileEntry>> {
    relative(rel)?;
    let mut entries = vec![];
    if let Some(remote) = r {
        let p = remote.contained(&f.path, rel).await?;
        for e in remote.sftp.read_dir(p).await? {
            let name = e.file_name();
            let m = e.metadata();
            if name.contains('/') || relative(&name).is_err() {
                continue;
            }
            entries.push(FileEntry {
                path: joined(rel, &name),
                name,
                is_dir: m.is_dir(),
                size_bytes: m.size.unwrap_or(0),
                modified_at: m.modified().ok().map(timestamp),
            })
        }
    } else {
        let root = Dir::open_ambient_dir(&f.path, cap_std::ambient_authority())?;
        let dir = if rel.is_empty() {
            root
        } else {
            root.open_dir(rel)?
        };
        for e in dir.entries()? {
            let e = e?;
            let name = e.file_name().to_string_lossy().into_owned();
            let m = dir.symlink_metadata(e.file_name())?;
            entries.push(FileEntry {
                path: joined(rel, &name),
                name,
                is_dir: m.is_dir(),
                size_bytes: m.len(),
                modified_at: m.modified().ok().map(|v| timestamp(v.into_std())),
            })
        }
    }
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    Ok(entries)
}
fn timestamp(t: std::time::SystemTime) -> String {
    chrono::DateTime::<chrono::Utc>::from(t).to_rfc3339()
}
pub async fn preview(
    f: &ProjectFolder,
    rel: &str,
    max: Option<u64>,
    r: Option<&Remote>,
) -> Result<FileContentPreview> {
    relative(rel)?;
    let limit = max.unwrap_or(65536).min(1024 * 1024);
    let mut buf = vec![];
    let size = if let Some(remote) = r {
        let p = remote.contained(&f.path, rel).await?;
        let m = remote.sftp.metadata(&p).await?;
        ensure!(m.is_regular(), "expected regular file");
        remote
            .sftp
            .open(p)
            .await?
            .take(limit + 1)
            .read_to_end(&mut buf)
            .await?;
        m.size.unwrap_or(buf.len() as u64)
    } else {
        let dir = Dir::open_ambient_dir(&f.path, cap_std::ambient_authority())?;
        let mut options = cap_std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK);
        }
        let file = dir.open_with(rel, &options)?;
        let m = file.metadata()?;
        ensure!(m.is_file(), "expected regular file");
        file.take(limit + 1).read_to_end(&mut buf)?;
        m.len()
    };
    let truncated = buf.len() as u64 > limit || size > limit;
    buf.truncate(limit as usize);
    let binary = buf.contains(&0)
        || std::str::from_utf8(&buf).is_err_and(|e| e.error_len().is_some() || !truncated);
    let content = if binary {
        String::new()
    } else {
        match std::str::from_utf8(&buf) {
            Ok(s) => s.into(),
            Err(e) => String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned(),
        }
    };
    Ok(FileContentPreview {
        path: rel.into(),
        size_bytes: size,
        is_binary: binary,
        truncated,
        content,
    })
}
