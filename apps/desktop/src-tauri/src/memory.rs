use crate::{
    credentials::{component, private_dir},
    db,
    models::MemoryFileEntry,
};
use anyhow::{anyhow, ensure, Result};
use cap_std::fs::{Dir, OpenOptions};
use parking_lot::Mutex;
use std::{
    io::{ErrorKind, Write},
    path::{Component, Path, PathBuf},
};

pub fn relative(s: &str) -> Result<&Path> {
    let p = Path::new(s);
    ensure!(
        !s.contains(['\\', '\0', ':'])
            && p.components()
                .all(|x| matches!(x, Component::Normal(_) | Component::CurDir)),
        "invalid relative path"
    );
    Ok(p)
}
fn markdown(s: &str) -> Result<&Path> {
    let p = relative(s)?;
    ensure!(
        p.extension().is_some_and(|v| v == "md") && !s.ends_with('/'),
        "expected a relative .md file"
    );
    Ok(p)
}
pub struct Memory {
    projects: PathBuf,
    gate: Mutex<()>,
}
impl Memory {
    pub fn new(root: &Path) -> Result<Self> {
        Self::for_scope(root, "projects")
    }
    pub fn for_scope(root: &Path, scope: &str) -> Result<Self> {
        let p = root.join(scope);
        private_dir(&p)?;
        Ok(Self {
            projects: p,
            gate: Mutex::new(()),
        })
    }
    fn dir(&self, project: &str) -> Result<Dir> {
        let base = Dir::open_ambient_dir(&self.projects, cap_std::ambient_authority())?;
        let pp = component(project)?;
        base.create_dir_all(pp)?;
        ensure!(
            base.symlink_metadata(pp)?.is_dir(),
            "invalid project directory"
        );
        let project_dir = base.open_dir(pp)?;
        let new = match project_dir.create_dir("memory") {
            Ok(()) => true,
            Err(e) if e.kind() == ErrorKind::AlreadyExists => false,
            Err(e) => return Err(e.into()),
        };
        ensure!(
            project_dir.symlink_metadata("memory")?.is_dir(),
            "invalid memory directory"
        );
        let dir = project_dir.open_dir("memory")?;
        if new {
            write(&dir, Path::new("MEMORY.md"), "# Memory\n")?;
        }
        Ok(dir)
    }
    pub fn list(&self, project: &str) -> Result<Vec<MemoryFileEntry>> {
        let _guard = self.gate.lock();
        let root = self.dir(project)?;
        let mut out = Vec::new();
        let mut stack = vec![PathBuf::new()];
        while let Some(rel) = stack.pop() {
            let dir = if rel.as_os_str().is_empty() {
                root.try_clone()?
            } else {
                root.open_dir(&rel)?
            };
            for e in dir.entries()? {
                let e = e?;
                let ty = e.file_type()?;
                let p = rel.join(e.file_name());
                if ty.is_dir() {
                    stack.push(p)
                } else if ty.is_file() && p.extension().is_some_and(|v| v == "md") {
                    out.push(entry(&root, &p)?);
                }
            }
        }
        out.sort_by(|a, b| a.path.cmp(&b.path));
        Ok(out)
    }
    pub fn read(&self, project: &str, s: &str) -> Result<Option<String>> {
        let p = markdown(s)?;
        let _g = self.gate.lock();
        let d = self.dir(project)?;
        match d.read_to_string(p) {
            Ok(v) => Ok(Some(v)),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(None),
            Err(e) => Err(e.into()),
        }
    }
    // The compare and write share the same gate as agent writes and edits.
    pub fn update_checked(
        &self,
        project: &str,
        s: &str,
        expected: Option<&str>,
        content: Option<&str>,
    ) -> Result<()> {
        let _g = self.gate.lock();
        let d = self.dir(project)?;
        let p = markdown(s)?;
        let current = match d.read_to_string(p) {
            Ok(text) => Some(text),
            Err(e) if e.kind() == ErrorKind::NotFound => None,
            Err(e) => return Err(e.into()),
        };
        ensure!(current.as_deref() == expected, "记忆文件已存在或已更新");
        if let Some(text) = content {
            write(&d, p, text)?;
        } else {
            d.remove_file(p)?;
        }
        Ok(())
    }
    pub fn write(&self, project: &str, s: &str, text: &str) -> Result<MemoryFileEntry> {
        let _g = self.gate.lock();
        write(&self.dir(project)?, markdown(s)?, text)
    }
    pub fn edit(&self, project: &str, s: &str, old: &str, new: &str) -> Result<(bool, u64)> {
        ensure!(!old.is_empty(), "oldText is empty");
        let _g = self.gate.lock();
        let dir = self.dir(project)?;
        let p = markdown(s)?;
        let text = dir.read_to_string(p)?;
        let mut matches = text.match_indices(old);
        if matches.next().is_none() {
            return Ok((false, text.len() as u64));
        }
        ensure!(matches.next().is_none(), "ambiguous oldText");
        let e = write(&dir, p, &text.replacen(old, new, 1))?;
        Ok((true, e.size_bytes))
    }
    pub fn delete(&self, project: &str, s: &str) -> Result<bool> {
        let _g = self.gate.lock();
        let dir = self.dir(project)?;
        match dir.remove_file(markdown(s)?) {
            Ok(()) => Ok(true),
            Err(e) if e.kind() == ErrorKind::NotFound => Ok(false),
            Err(e) => Err(e.into()),
        }
    }
}
fn entry(dir: &Dir, p: &Path) -> Result<MemoryFileEntry> {
    let m = dir.metadata(p)?;
    Ok(MemoryFileEntry {
        path: p.to_string_lossy().replace('\\', "/"),
        size_bytes: m.len(),
        updated_at: chrono::DateTime::<chrono::Utc>::from(m.modified()?.into_std()).to_rfc3339(),
    })
}
fn write(dir: &Dir, p: &Path, text: &str) -> Result<MemoryFileEntry> {
    let parent = p.parent().ok_or_else(|| anyhow!("invalid memory path"))?;
    if !parent.as_os_str().is_empty() {
        dir.create_dir_all(parent)?;
    }
    let tmp = format!(".{}.tmp", db::id());
    let result = (|| -> Result<_> {
        let mut f = dir.open_with(&tmp, OpenOptions::new().create_new(true).write(true))?;
        f.write_all(text.as_bytes())?;
        f.sync_all()?;
        dir.rename(&tmp, dir, p)?;
        entry(dir, p)
    })();
    if result.is_err() {
        let _ = dir.remove_file(tmp);
    }
    result
}
impl Memory {
    pub fn remove_project(&self, id: &str) -> Result<()> {
        let _g = self.gate.lock();
        let d = Dir::open_ambient_dir(&self.projects, cap_std::ambient_authority())?;
        if let Err(e) = d.remove_dir_all(component(id)?) {
            if e.kind() != ErrorKind::NotFound {
                return Err(e.into());
            }
        }
        Ok(())
    }
}
