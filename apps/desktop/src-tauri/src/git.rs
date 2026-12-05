use crate::{
    memory,
    models::{GitDiffFileEntry, GitDiffSummary, GitFileDiff, GitFileStatus, ProjectFolder},
    ssh::{self, capture, ExecOutput, Remote},
};
use anyhow::{ensure, Context, Result};
use futures_util::{stream, StreamExt, TryStreamExt};
use std::{collections::BTreeMap, process::Stdio, str, time::Duration};
use tokio::{
    io::{AsyncRead, AsyncReadExt},
    process::Command,
};

const TIMEOUT: Duration = Duration::from_secs(30);
const METADATA_LIMIT: usize = 16 * 1024 * 1024;
const DIFF_OPTIONS: &[&str] = &[
    "diff",
    "--no-ext-diff",
    "--no-textconv",
    "--no-color",
    "--src-prefix=a/",
    "--dst-prefix=b/",
];
const GLOBAL_OPTIONS: &[&str] = &[
    "--no-pager",
    "--literal-pathspecs",
    "-c",
    "core.fsmonitor=false",
    "-c",
    "status.renames=copies",
];

pub struct Repository<'a> {
    folder: &'a ProjectFolder,
    remote: Option<&'a Remote>,
}

#[derive(Default)]
struct Counts {
    additions: u64,
    deletions: u64,
    binary: bool,
}

// An index deletion and an untracked replacement can share the same pathname.
#[derive(Clone, Copy, PartialEq)]
enum Layer {
    Index,
    Worktree,
    Untracked,
}
#[derive(Clone, Copy)]
enum DiffFormat {
    Numstat,
    Unified,
}

struct Change {
    source_layer: Option<Layer>,
    entry: GitDiffFileEntry,
    untracked: bool,
}

struct UntrackedFile {
    counts: Counts,
    mode: &'static str,
    prefix: Vec<u8>,
    size: u64,
}

impl UntrackedFile {
    // Inspect the entire stream for exact stats and binary detection. Only the
    // requested patch prefix and at most one incomplete UTF-8 character survive a read.
    async fn inspect(
        mut file: impl AsyncRead + Unpin,
        mode: &'static str,
        limit: usize,
    ) -> Result<Self> {
        let mut result = Self {
            counts: Counts::default(),
            mode,
            prefix: Vec::new(),
            size: 0,
        };
        let mut buf = [0; 32 * 1024];
        let mut carry = 0;
        let mut final_newline = true;
        loop {
            let n = file.read(&mut buf[carry..]).await?;
            if n == 0 {
                if carry != 0 {
                    result.counts.binary = true;
                }
                break;
            }
            let chunk = &buf[carry..carry + n];
            result.size += n as u64;
            capture(&mut result.prefix, chunk, limit);
            result.counts.additions += chunk.iter().filter(|&&b| b == b'\n').count() as u64;
            final_newline = chunk.last() == Some(&b'\n');
            let end = carry + n;
            if chunk.contains(&0) {
                result.counts.binary = true;
                break;
            }
            carry = match str::from_utf8(&buf[..end]) {
                Ok(_) => 0,
                Err(error) if error.error_len().is_none() => {
                    let start = error.valid_up_to();
                    buf.copy_within(start..end, 0);
                    end - start
                }
                Err(_) => {
                    result.counts.binary = true;
                    break;
                }
            };
        }
        if result.counts.binary {
            result.counts.additions = 0;
            result.prefix.clear();
        } else if !final_newline {
            result.counts.additions += 1;
        }
        Ok(result)
    }

    fn append_patch(&self, path: &str, bytes: &mut Vec<u8>, limit: usize) -> bool {
        let git_path = |prefix| {
            let name = format!("{prefix}/{path}");
            if name
                .bytes()
                .any(|b| b < 32 || b == 127 || b == b'"' || b == b'\\')
            {
                let mut quoted = String::from('"');
                for c in name.chars() {
                    match c {
                        '"' | '\\' => {
                            quoted.push('\\');
                            quoted.push(c);
                        }
                        c if c.is_ascii_control() => {
                            quoted.push_str(&format!("\\{:03o}", c as u32))
                        }
                        c => quoted.push(c),
                    }
                }
                quoted.push('"');
                quoted
            } else {
                name
            }
        };
        let a = git_path("a");
        let b = git_path("b");
        let mut header = format!("diff --git {a} {b}\nnew file mode {}\n", self.mode);
        if self.counts.binary {
            header.push_str(&format!("Binary files /dev/null and {b} differ\n"));
        } else if self.size > 0 {
            header.push_str(&format!(
                "--- /dev/null\n+++ {b}\n@@ -0,0 +1,{} @@\n",
                self.counts.additions
            ));
        }
        if capture(bytes, header.as_bytes(), limit) {
            return true;
        }
        if self.counts.binary {
            return false;
        }
        for line in self.prefix.split_inclusive(|&b| b == b'\n') {
            if capture(bytes, b"+", limit) || capture(bytes, line, limit) {
                return true;
            }
        }
        if self.size > self.prefix.len() as u64 {
            return true;
        }
        self.size > 0
            && !self.prefix.ends_with(b"\n")
            && capture(bytes, b"\n\\ No newline at end of file\n", limit)
    }
}

async fn read_output(
    mut pipe: impl AsyncRead + Unpin,
    limit: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    let mut data = Vec::new();
    let mut truncated = false;
    let mut chunk = [0; 8192];
    loop {
        let n = pipe.read(&mut chunk).await?;
        if n == 0 {
            return Ok((data, truncated));
        }
        truncated |= capture(&mut data, &chunk[..n], limit);
    }
}

fn checked(out: ExecOutput) -> Result<ExecOutput> {
    ensure!(
        out.code == 0,
        "Git exited with {}: {}",
        out.code,
        String::from_utf8_lossy(&out.stderr).trim()
    );
    Ok(out)
}

fn complete(out: ExecOutput) -> Result<Vec<u8>> {
    ensure!(!out.truncated, "Git metadata exceeds the size limit");
    Ok(out.stdout)
}

fn validated_path(path: &str) -> Result<()> {
    memory::relative(path)?;
    ensure!(
        !path.is_empty()
            && !path.starts_with('-')
            && !path.split('/').any(|p| p == "." || p == ".."),
        "invalid Git diff path"
    );
    Ok(())
}

fn parse_status(data: &[u8], prefix: &str) -> Result<BTreeMap<String, Change>> {
    use GitFileStatus::*;
    let mut entries = BTreeMap::<String, Change>::new();
    let mut fields = data.split(|b| *b == 0);
    while let Some(record) = fields.next().filter(|r| !r.is_empty()) {
        ensure!(
            record.len() >= 4 && record[2] == b' ',
            "Invalid Git status record"
        );
        let xy = &record[..2];
        let rename = xy.iter().any(|b| matches!(b, b'R' | b'C'));
        let old = if rename {
            Some(str::from_utf8(
                fields.next().context("Missing rename source")?,
            )?)
        } else {
            None
        };
        let Some(path) = str::from_utf8(&record[3..])?.strip_prefix(prefix) else {
            continue;
        };
        let status = if matches!(xy, b"DD" | b"AU" | b"UD" | b"UA" | b"DU" | b"AA" | b"UU") {
            Conflicted
        } else if xy == b"??" {
            Untracked
        } else if xy.contains(&b'R') {
            Renamed
        } else if xy.contains(&b'C') {
            Copied
        } else if xy.contains(&b'D') {
            Deleted
        } else if xy.contains(&b'A') {
            Added
        } else {
            Modified
        };
        let change = entries.entry(path.to_owned()).or_insert_with(|| Change {
            entry: GitDiffFileEntry {
                path: path.to_owned(),
                old_path: None,
                status,
                staged: false,
                unstaged: false,
                additions: 0,
                deletions: 0,
                is_binary: false,
            },
            untracked: false,
            source_layer: None,
        });
        change.untracked |= status == Untracked;
        change.entry.staged |= !matches!(xy[0], b' ' | b'?');
        change.entry.unstaged |= xy[1] != b' ';
        if status != Untracked {
            change.entry.status = status;
        }
        if let Some(old) = old {
            change.source_layer = Some(if matches!(xy[0], b'C' | b'R') {
                Layer::Index
            } else {
                Layer::Worktree
            });
            change.entry.old_path = old.strip_prefix(prefix).map(str::to_owned);
        }
    }
    Ok(entries)
}

fn numstat(bytes: &[u8]) -> Result<Vec<(&str, Counts)>> {
    let mut records = bytes.split(|b| *b == 0);
    let mut result = Vec::new();
    while let Some(row) = records.next().filter(|v| !v.is_empty()) {
        let mut fields = str::from_utf8(row)?.splitn(3, '\t');
        let adds = fields.next().context("Missing additions")?;
        let dels = fields.next().context("Missing deletions")?;
        let mut path = fields.next().context("Missing numstat path")?;
        if path.is_empty() {
            records.next().context("Missing source path")?;
            path = str::from_utf8(records.next().context("Missing destination path")?)?;
        }
        let binary = adds == "-" && dels == "-";
        result.push((
            path,
            if binary {
                Counts {
                    binary,
                    ..Default::default()
                }
            } else {
                Counts {
                    additions: adds.parse()?,
                    deletions: dels.parse()?,
                    binary,
                }
            },
        ));
    }
    Ok(result)
}

impl<'a> Repository<'a> {
    pub fn new(folder: &'a ProjectFolder, remote: Option<&'a Remote>) -> Self {
        Self { folder, remote }
    }

    async fn run(&self, args: &[&str], limit: usize) -> Result<ExecOutput> {
        let mut argv = GLOBAL_OPTIONS.to_vec();
        argv.extend(["-C", self.folder.path.as_str()]);
        argv.extend_from_slice(args);
        if let Some(remote) = self.remote {
            let cmd = format!(
                "LC_ALL=C GIT_TERMINAL_PROMPT=0 GIT_OPTIONAL_LOCKS=0 git {}",
                argv.iter()
                    .map(|s| ssh::quote(s))
                    .collect::<Vec<_>>()
                    .join(" ")
            );
            return remote.exec_output(&cmd, TIMEOUT, limit).await;
        }
        let mut cmd = Command::new("git");
        #[cfg(windows)]
        cmd.creation_flags(0x0800_0000);
        let mut child = cmd
            .args(argv)
            .env("LC_ALL", "C")
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GIT_OPTIONAL_LOCKS", "0")
            .kill_on_drop(true)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .context("Starting Git")?;
        let stdout = child.stdout.take().context("Missing Git stdout")?;
        let stderr = child.stderr.take().context("Missing Git stderr")?;
        let ((stdout, truncated), (stderr, _), status) = tokio::time::timeout(TIMEOUT, async {
            tokio::try_join!(
                read_output(stdout, limit),
                read_output(stderr, 8192),
                child.wait()
            )
        })
        .await
        .context("Git command timed out")??;
        Ok(ExecOutput {
            stdout,
            stderr,
            truncated,
            code: status.code().context("Git terminated by signal")?,
        })
    }

    async fn changes(&self) -> Result<BTreeMap<String, Change>> {
        let prefix = complete(checked(
            self.run(&["rev-parse", "--show-prefix"], 65536).await?,
        )?)?;
        let prefix = str::from_utf8(&prefix)?
            .strip_suffix('\n')
            .context("Invalid Git prefix")?;
        let raw = complete(checked(
            self.run(
                &[
                    "status",
                    "--porcelain=v1",
                    "-z",
                    "--untracked-files=all",
                    "--",
                    ".",
                ],
                METADATA_LIMIT,
            )
            .await?,
        )?)?;
        parse_status(&raw, prefix)
    }

    async fn patch(
        &self,
        layer: Layer,
        format: DiffFormat,
        copy_only: bool,
        paths: &[&str],
        limit: usize,
    ) -> Result<ExecOutput> {
        let mut args = DIFF_OPTIONS.to_vec();
        if matches!(format, DiffFormat::Numstat) {
            args.extend(["--numstat", "-z"]);
        }
        ensure!(
            layer != Layer::Untracked,
            "untracked files require a contained open"
        );
        args.push("--find-copies");
        if copy_only {
            args.push("--diff-filter=C");
        }
        if layer == Layer::Index {
            args.push("--cached");
        }
        args.extend(["--relative", "--"]);
        args.extend_from_slice(paths);
        checked(self.run(&args, limit).await?)
    }

    async fn untracked_file(&self, path: &str, limit: usize) -> Result<UntrackedFile> {
        tokio::time::timeout(TIMEOUT, self.read_untracked(path, limit))
            .await
            .context("Untracked file read timed out")?
    }

    async fn read_untracked(&self, path: &str, limit: usize) -> Result<UntrackedFile> {
        let relative = memory::relative(path)?;
        if let Some(remote) = self.remote {
            let (parent, name) = path.rsplit_once('/').unwrap_or(("", path));
            let parent = remote.contained(&self.folder.path, parent).await?;
            let entry = format!("{parent}/{name}");
            let meta = remote.sftp.symlink_metadata(&entry).await?;
            if meta.is_symlink() {
                let target = remote.sftp.read_link(entry).await?;
                return UntrackedFile::inspect(target.as_bytes(), "120000", limit).await;
            }
            ensure!(meta.is_regular(), "expected regular file");
            let resolved = remote.contained(&self.folder.path, path).await?;
            let file = remote.sftp.open(&resolved).await?;
            let meta = file.metadata().await?;
            ensure!(
                meta.is_regular() && remote.contained(&self.folder.path, path).await? == resolved,
                "file changed during open"
            );
            let mode = if meta.permissions.unwrap_or_default() & 0o100 != 0 {
                "100755"
            } else {
                "100644"
            };
            return UntrackedFile::inspect(file, mode, limit).await;
        }
        let dir =
            cap_std::fs::Dir::open_ambient_dir(&self.folder.path, cap_std::ambient_authority())?;
        let meta = dir.symlink_metadata(relative)?;
        if meta.is_symlink() {
            let target = dir.read_link_contents(relative)?;
            return UntrackedFile::inspect(target.as_os_str().as_encoded_bytes(), "120000", limit)
                .await;
        }
        ensure!(meta.is_file(), "expected regular file");
        let mut options = cap_std::fs::OpenOptions::new();
        options.read(true);
        #[cfg(unix)]
        {
            use cap_std::fs::OpenOptionsExt;
            options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
        }
        let file = dir.open_with(relative, &options)?.into_std();
        let meta = file.metadata()?;
        ensure!(meta.is_file(), "expected regular file");
        #[cfg(unix)]
        let executable = std::os::unix::fs::PermissionsExt::mode(&meta.permissions()) & 0o100 != 0;
        #[cfg(not(unix))]
        let executable = false;
        UntrackedFile::inspect(
            tokio::fs::File::from_std(file),
            if executable { "100755" } else { "100644" },
            limit,
        )
        .await
    }

    pub async fn summary(&self) -> Result<GitDiffSummary> {
        let mut summary = GitDiffSummary {
            folder_id: self.folder.id.clone(),
            is_git_repo: false,
            branch: None,
            head_short_sha: None,
            dirty_count: 0,
            total_additions: 0,
            total_deletions: 0,
            files: vec![],
        };
        let repo = self
            .run(&["rev-parse", "--is-inside-work-tree"], 100)
            .await?;
        if repo.code != 0 && String::from_utf8_lossy(&repo.stderr).contains("not a git repository")
        {
            return Ok(summary);
        }
        if checked(repo)?.stdout.strip_suffix(b"\n") != Some(b"true") {
            return Ok(summary);
        }
        summary.is_git_repo = true;
        for (field, args) in [
            (
                &mut summary.branch,
                vec!["symbolic-ref", "--quiet", "--short", "HEAD"],
            ),
            (
                &mut summary.head_short_sha,
                vec!["rev-parse", "--verify", "--quiet", "--short", "HEAD"],
            ),
        ] {
            let out = self.run(&args, 65536).await?;
            if out.code != 1 {
                *field = Some(
                    String::from_utf8(complete(checked(out)?)?)?
                        .trim_end_matches('\n')
                        .into(),
                );
            }
        }
        let mut changes = self.changes().await?;
        for layer in [Layer::Index, Layer::Worktree] {
            let raw = complete(
                self.patch(layer, DiffFormat::Numstat, false, &["."], METADATA_LIMIT)
                    .await?,
            )?;
            for (path, c) in numstat(&raw)? {
                if let Some(change) = changes.get_mut(path) {
                    change.entry.additions += c.additions;
                    change.entry.deletions += c.deletions;
                    change.entry.is_binary |= c.binary;
                }
            }
        }
        summary.files = stream::iter(changes.into_values())
            .map(|mut change| async move {
                if change.untracked && !change.entry.path.ends_with('/') {
                    let c = self.untracked_file(&change.entry.path, 0).await?.counts;
                    change.entry.additions += c.additions;
                    change.entry.is_binary |= c.binary;
                }
                Ok::<_, anyhow::Error>(change.entry)
            })
            .buffered(4)
            .try_collect()
            .await?;
        summary.dirty_count = summary.files.len();
        summary.total_additions = summary.files.iter().map(|e| e.additions).sum();
        summary.total_deletions = summary.files.iter().map(|e| e.deletions).sum();
        Ok(summary)
    }

    pub async fn file_diff(&self, path: &str, limit: Option<usize>) -> Result<GitFileDiff> {
        validated_path(path)?;
        let limit = limit.unwrap_or(256 * 1024).min(1024 * 1024);
        let change = self
            .changes()
            .await?
            .remove(path)
            .context("File has no changes in this folder")?;
        self.diff_change(path, change, limit).await
    }

    async fn diff_change(&self, path: &str, change: Change, limit: usize) -> Result<GitFileDiff> {
        let entry = change.entry;
        let mut result = GitFileDiff {
            folder_id: self.folder.id.clone(),
            path: path.into(),
            status: entry.status,
            diff: String::new(),
            truncated: false,
            is_binary: false,
        };
        let mut bytes = Vec::new();
        for (enabled, layer) in [
            (entry.staged, Layer::Index),
            (entry.unstaged && !change.untracked, Layer::Worktree),
            (change.untracked, Layer::Untracked),
        ] {
            if !enabled || (layer == Layer::Untracked && path.ends_with('/')) {
                continue;
            }
            if layer == Layer::Untracked {
                let file = self.untracked_file(path, limit - bytes.len()).await?;
                result.is_binary |= file.counts.binary;
                result.truncated |= file.append_patch(path, &mut bytes, limit);
                continue;
            }
            let mut paths = vec![path];
            let mut copy_only = false;
            if change.source_layer == Some(layer) {
                if let Some(old) = entry.old_path.as_deref() {
                    paths.push(old);
                    copy_only = entry.status == GitFileStatus::Copied;
                }
            }
            let stats = complete(
                self.patch(
                    layer,
                    DiffFormat::Numstat,
                    copy_only,
                    &paths,
                    METADATA_LIMIT,
                )
                .await?,
            )?;
            result.is_binary |= numstat(&stats)?.iter().any(|(_, c)| c.binary);
            let out = self
                .patch(
                    layer,
                    DiffFormat::Unified,
                    copy_only,
                    &paths,
                    limit - bytes.len(),
                )
                .await?;
            bytes.extend(out.stdout);
            result.truncated |= out.truncated;
        }
        result.diff = String::from_utf8_lossy(&bytes).into_owned();
        if result.diff.len() > limit {
            let mut end = limit;
            while !result.diff.is_char_boundary(end) {
                end -= 1;
            }
            result.diff.truncate(end);
            result.truncated = true;
        }
        Ok(result)
    }
}

#[cfg(test)]
mod tests;
