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
    let Some(remote) = r else {
        return list_local(f, rel);
    };
    relative(rel)?;
    let mut entries = vec![];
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
    entries.sort_by(|a, b| b.is_dir.cmp(&a.is_dir).then(a.name.cmp(&b.name)));
    Ok(entries)
}

pub(crate) fn list_local(f: &ProjectFolder, rel: &str) -> Result<Vec<FileEntry>> {
    relative(rel)?;
    let mut entries = vec![];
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
    let Some(remote) = r else {
        return preview_local(f, rel, limit);
    };
    let mut buf = vec![];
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
    let size = m.size.unwrap_or(buf.len() as u64);
    Ok(text_preview(rel, &buf, size, limit as usize))
}

pub(crate) fn preview_local(
    f: &ProjectFolder,
    rel: &str,
    limit: u64,
) -> Result<FileContentPreview> {
    let (file, size) = open_regular(f, rel)?;
    let mut buf = vec![];
    file.take(limit + 1).read_to_end(&mut buf)?;
    Ok(text_preview(rel, &buf, size, limit as usize))
}

fn open_regular(f: &ProjectFolder, rel: &str) -> Result<(cap_std::fs::File, u64)> {
    relative(rel)?;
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
    Ok((file, m.len()))
}

pub async fn media_chunk(
    f: &ProjectFolder,
    rel: &str,
    offset: u64,
    size: u64,
    remote: Option<&Remote>,
) -> Result<String> {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::io::{Seek, SeekFrom};
    use tokio::io::AsyncSeekExt;

    relative(rel)?;
    ensure!(offset < size, "invalid media offset");
    let mut bytes = vec![0; (size - offset).min(1024 * 1024) as usize];
    if let Some(r) = remote {
        let path = r.contained(&f.path, rel).await?;
        let meta = r.sftp.metadata(&path).await?;
        ensure!(
            meta.is_regular() && meta.size == Some(size),
            "媒体文件已变更"
        );
        let mut file = r.sftp.open(path).await?;
        file.seek(SeekFrom::Start(offset)).await?;
        file.read_exact(&mut bytes).await?;
    } else {
        let (mut file, len) = open_regular(f, rel)?;
        ensure!(len == size, "媒体文件已变更");
        file.seek(SeekFrom::Start(offset))?;
        file.read_exact(&mut bytes)?;
    }
    Ok(STANDARD.encode(bytes))
}

pub(crate) fn text_preview(rel: &str, bytes: &[u8], size: u64, limit: usize) -> FileContentPreview {
    let truncated = bytes.len() > limit || size > limit as u64;
    let buf = &bytes[..bytes.len().min(limit)];
    let binary = buf.contains(&0)
        || std::str::from_utf8(buf).is_err_and(|e| e.error_len().is_some() || !truncated);
    let content = if binary {
        String::new()
    } else {
        match std::str::from_utf8(buf) {
            Ok(s) => s.into(),
            Err(e) => String::from_utf8_lossy(&buf[..e.valid_up_to()]).into_owned(),
        }
    };
    FileContentPreview {
        path: rel.into(),
        size_bytes: size,
        is_binary: binary,
        truncated,
        content,
    }
}

const EDIT_LIMIT: usize = 1024 * 1024;
fn unchanged(current: FileContentPreview, expected: &str) -> Result<()> {
    ensure!(
        !current.truncated && !current.is_binary && current.content == expected,
        "文件已被修改，请重新加载"
    );
    Ok(())
}

/// Compare against exactly the text the editor loaded. Install the temporary
/// sibling only after a second comparison, preserving executable permissions.
pub async fn replace_text(
    f: &ProjectFolder,
    path: &str,
    expected: &str,
    content: &str,
    remote: Option<&Remote>,
) -> Result<()> {
    use russh_sftp::protocol::{FileAttributes, OpenFlags};
    use std::io::Write;
    use tokio::io::AsyncWriteExt;
    let rel = relative(path)?;
    ensure!(
        !path.is_empty() && !content.contains('\0') && content.len() <= EDIT_LIMIT,
        "invalid text file or size"
    );
    unchanged(
        preview(f, path, Some(EDIT_LIMIT as u64), remote).await?,
        expected,
    )?;
    let tmp = format!(".marisa-{}.tmp", crate::db::id());
    if let Some(r) = remote {
        let dest = r.contained(&f.path, path).await?;
        let parent = dest
            .rsplit_once('/')
            .ok_or_else(|| anyhow::anyhow!("invalid remote path"))?
            .0;
        let temp = format!("{parent}/{tmp}");
        let attrs = r.sftp.metadata(&dest).await?;
        let mut mode = FileAttributes::empty();
        mode.permissions = Some(attrs.permissions.unwrap_or(0o600) & 0o777);
        let mut writer = r
            .sftp
            .open_with_flags_and_attributes(
                &temp,
                OpenFlags::WRITE | OpenFlags::CREATE | OpenFlags::EXCLUDE,
                mode.clone(),
            )
            .await?;
        let result = async {
            writer.write_all(content.as_bytes()).await?;
            writer.shutdown().await?;
            r.sftp.set_metadata(&temp, mode).await?;
            unchanged(
                preview(f, path, Some(EDIT_LIMIT as u64), Some(r)).await?,
                expected,
            )?;
            ensure!(
                dest == r.contained(&f.path, path).await?,
                "remote path changed"
            );
            let out = r
                .exec_output(
                    &format!(
                        "mv -fT -- {} {}",
                        crate::ssh::quote(&temp),
                        crate::ssh::quote(&dest)
                    ),
                    std::time::Duration::from_secs(15),
                    4096,
                )
                .await?;
            ensure!(out.code == 0, "{}", String::from_utf8_lossy(&out.stderr));
            Ok(())
        }
        .await;
        if result.is_err() {
            let _ = r.sftp.remove_file(temp).await;
        }
        return result;
    }
    let dir = Dir::open_ambient_dir(&f.path, cap_std::ambient_authority())?;
    let dest = dir.canonicalize(rel)?;
    let meta = dir.metadata(&dest)?;
    ensure!(
        meta.is_file() && !meta.permissions().readonly(),
        "file is read-only"
    );
    let tmp = dest.with_file_name(tmp);
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = dir.open_with(&tmp, &options)?;
    let result = (|| -> Result<()> {
        file.write_all(content.as_bytes())?;
        file.set_permissions(meta.permissions())?;
        file.sync_all()?;
        drop(file);
        unchanged(preview_local(f, path, EDIT_LIMIT as u64)?, expected)?;
        ensure!(dir.canonicalize(rel)? == dest, "path changed");
        dir.rename(&tmp, &dir, dest)?;
        Ok(())
    })();
    if result.is_err() {
        let _ = dir.remove_file(tmp);
    }
    result
}

#[cfg(test)]
mod editor_tests {
    use super::*;
    #[tokio::test]
    async fn media_ranges_are_bounded_and_scoped() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let f: ProjectFolder = serde_json::from_value(
            serde_json::json!({"id":"f","projectId":"p","alias":"test","locationType":"local","sshServerId":null,"path":dir.path(),"description":"","createdAt":"","updatedAt":""}),
        )?;
        let end = 1024 * 1024;
        std::fs::write(dir.path().join("a.mp4"), vec![0; end + 1])?;
        let size = end as u64 + 1;
        assert_eq!(
            media_chunk(&f, "a.mp4", 0, size, None).await?.len(),
            end.div_ceil(3) * 4
        );
        assert_eq!(
            media_chunk(&f, "a.mp4", size - 1, size, None).await?,
            "AA=="
        );
        assert!(media_chunk(&f, "a.mp4", size, size, None).await.is_err());
        assert!(media_chunk(&f, "a.mp4", 0, 2, None).await.is_err());
        assert!(media_chunk(&f, "../a.mp4", 0, size, None).await.is_err());
        Ok(())
    }
    #[tokio::test]
    async fn editor_keeps_external_changes_and_rejects_escapes() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let f: ProjectFolder = serde_json::from_value(
            serde_json::json!({"id":"f","projectId":"p","alias":"test","locationType":"local","sshServerId":null,"path":dir.path(),"description":"","createdAt":"","updatedAt":""}),
        )?;
        let file = dir.path().join("a.rs");
        std::fs::write(&file, "初始\n")?;
        replace_text(&f, "a.rs", "初始\n", "fn main() {}", None).await?;
        assert!(replace_text(&f, "a.rs", "初始\n", "bad", None)
            .await
            .is_err());
        assert!(replace_text(&f, "../a.rs", "", "bad", None).await.is_err());
        assert_eq!(std::fs::read_to_string(file)?, "fn main() {}");
        Ok(())
    }
}
