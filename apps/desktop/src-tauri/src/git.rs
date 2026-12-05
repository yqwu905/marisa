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

fn checked(out: ExecOutput, allow_difference: bool) -> Result<ExecOutput> {
    ensure!(
        out.code == 0 || (allow_difference && out.code == 1),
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
            false,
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
            false,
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
        if layer == Layer::Untracked {
            args.extend(["--no-index", "--", "/dev/null"]);
        } else {
            args.push("--find-copies");
            if copy_only {
                args.push("--diff-filter=C");
            }
            if layer == Layer::Index {
                args.push("--cached");
            }
            args.extend(["--relative", "--"]);
        }
        args.extend_from_slice(paths);
        checked(self.run(&args, limit).await?, layer == Layer::Untracked)
    }

    async fn untracked_counts(&self, path: &str) -> Result<Counts> {
        // Git reports an embedded repository as an opaque directory.
        if path.ends_with('/') {
            return Ok(Counts::default());
        }
        let raw = complete(
            self.patch(
                Layer::Untracked,
                DiffFormat::Numstat,
                false,
                &[path],
                METADATA_LIMIT,
            )
            .await?,
        )?;
        Ok(numstat(&raw)?.pop().map(|(_, c)| c).unwrap_or_default())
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
        if checked(repo, false)?.stdout.strip_suffix(b"\n") != Some(b"true") {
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
                    String::from_utf8(complete(checked(out, false)?)?)?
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
                if change.untracked {
                    let c = self.untracked_counts(&change.entry.path).await?;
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
