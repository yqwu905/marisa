use super::*;
use serde_json::json;
use std::{fs, path::Path};

fn folder(path: &Path) -> ProjectFolder {
    serde_json::from_value(
        json!({"id":"f","projectId":"p","alias":"source","locationType":"local",
        "sshServerId":null,"path":path,"description":"","createdAt":"","updatedAt":""}),
    )
    .unwrap()
}

fn git(path: &Path, args: &[&str]) {
    let out = std::process::Command::new("git")
        .arg("-C")
        .arg(path)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "-c",
            "commit.gpgSign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(
        out.status.success(),
        "git {args:?}: {}",
        String::from_utf8_lossy(&out.stderr)
    );
}

#[tokio::test]
async fn non_repo_unborn_head_and_untracked_files() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let f = folder(tmp.path());
    let repo = Repository::new(&f, None);
    let empty = repo.summary().await?;
    assert!(
        !empty.is_git_repo
            && empty.files.is_empty()
            && empty.branch.is_none()
            && empty.head_short_sha.is_none()
    );
    git(tmp.path(), &["init", "-b", "fixture"]);
    fs::write(tmp.path().join("staged"), "one\n")?;
    git(tmp.path(), &["add", "staged"]);
    fs::write(tmp.path().join("staged"), "one\ntwo\n")?;
    fs::write(tmp.path().join("untracked"), "line 1\nline 2\n")?;
    fs::write(tmp.path().join("binary"), b"x\0y")?;
    for path in [
        "../x", "/x", "a/../x", "-x", "x\0y", "C:\\x", ":(glob)*", "",
    ] {
        assert!(repo.file_diff(path, None).await.is_err(), "{path:?}");
    }
    let s = repo.summary().await?;
    assert!(s.is_git_repo && s.head_short_sha.is_none());
    assert_eq!(s.branch.as_deref(), Some("fixture"));
    assert_eq!(
        (s.dirty_count, s.total_additions, s.total_deletions),
        (3, 4, 0)
    );
    assert!(s.files[0].is_binary);
    assert!(s.files[1].staged && s.files[1].unstaged);
    assert_eq!(
        (s.files[1].status, s.files[1].additions),
        (GitFileStatus::Added, 2)
    );
    assert!(
        !s.files[2].staged && s.files[2].unstaged && s.files[2].status == GitFileStatus::Untracked
    );
    let diff = repo.file_diff("untracked", None).await?;
    assert!(diff
        .diff
        .contains("--- /dev/null\n+++ b/untracked\n@@ -0,0 +1,2 @@\n+line 1\n+line 2"));
    assert!(repo.file_diff("staged", None).await?.diff.contains("+two"));
    let diff = repo.file_diff("binary", Some(3)).await?;
    assert!(diff.is_binary && diff.truncated && diff.diff.len() == 3);
    let big = "中".repeat(400_000);
    fs::write(tmp.path().join("untracked"), big)?;
    let capped = repo.file_diff("untracked", Some(usize::MAX)).await?;
    assert!(capped.truncated && capped.diff.len() <= 1024 * 1024);
    Ok(())
}

#[tokio::test]
async fn tracked_layers_renames_and_literal_subfolder_paths() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let sub = root.join("sub space");
    fs::create_dir(&sub)?;
    git(root, &["init"]);
    for (name, text) in [
        ("change", "base\n"),
        ("gone", "deleted\n"),
        ("old", "rename me\n"),
    ] {
        fs::write(sub.join(name), text)?;
    }
    fs::write(root.join("outside"), "out\n")?;
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    git(&sub, &["mv", "old", "new [x]'"]);
    fs::write(sub.join("change"), "index\n")?;
    git(&sub, &["add", "change"]);
    fs::write(sub.join("change"), "worktree\n")?;
    fs::remove_file(sub.join("gone"))?;
    fs::remove_file(root.join("outside"))?;
    let f = folder(&sub);
    let repo = Repository::new(&f, None);
    let s = repo.summary().await?;
    assert!(s.head_short_sha.is_some());
    assert_eq!(
        (s.dirty_count, s.total_additions, s.total_deletions),
        (3, 2, 3)
    );
    let modified = &s.files[0];
    assert!(modified.staged && modified.unstaged);
    assert_eq!(modified.status, GitFileStatus::Modified);
    let renamed = &s.files[2];
    assert_eq!(
        (
            renamed.path.as_str(),
            renamed.old_path.as_deref(),
            renamed.status
        ),
        ("new [x]'", Some("old"), GitFileStatus::Renamed)
    );
    let patch = repo.file_diff(&renamed.path, None).await?;
    assert!(patch.diff.contains("rename from old") && patch.diff.contains("rename to new [x]'"));
    let patch = repo.file_diff("change", None).await?;
    assert!(patch.diff.contains("-base\n+index") && patch.diff.contains("-index\n+worktree"));
    assert_eq!(
        repo.file_diff("gone", None).await?.status,
        GitFileStatus::Deleted
    );
    git(root, &["checkout", "--detach"]);
    assert!(repo.summary().await?.branch.is_none());
    Ok(())
}

#[test]
fn porcelain_copy_and_conflict_states_are_distinct() -> Result<()> {
    use GitFileStatus::*;
    let rows = parse_status(
        b"C  copy\0original\0UU conflict\0D  replaced\0?? replaced\0",
        "",
    )?;
    assert_eq!(rows["copy"].entry.old_path.as_deref(), Some("original"));
    assert_eq!(rows["copy"].entry.status, Copied);
    let conflict = &rows["conflict"].entry;
    assert!(conflict.staged && conflict.unstaged && conflict.status == Conflicted);
    let replacement = &rows["replaced"];
    assert!(replacement.entry.staged && replacement.entry.unstaged && replacement.untracked);
    Ok(())
}

#[tokio::test]
async fn copy_patch_excludes_source_edits_and_conflict_patch_is_available() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    git(root, &["init", "-b", "main"]);
    let source = "line\n".repeat(16);
    fs::write(root.join("src"), &source)?;
    git(root, &["add", "."]);
    git(root, &["commit", "-m", "base"]);
    fs::write(root.join("copy"), &source)?;
    fs::write(root.join("src"), format!("{source}extra\n"))?;
    git(root, &["add", "."]);
    let f = folder(root);
    let repo = Repository::new(&f, None);
    let s = repo.summary().await?;
    assert_eq!(s.files[0].status, GitFileStatus::Copied);
    let patch = repo.file_diff("copy", None).await?;
    assert!(patch.diff.contains("copy from src") && !patch.diff.contains("+extra"));
    git(root, &["commit", "-m", "copy"]);
    git(root, &["switch", "-c", "another"]);
    fs::write(root.join("src"), "their version\n")?;
    git(root, &["commit", "-am", "theirs"]);
    git(root, &["switch", "main"]);
    fs::write(root.join("src"), "our version\n")?;
    git(root, &["commit", "-am", "ours"]);
    let merge = std::process::Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "user.name=Fixture",
            "-c",
            "user.email=fixture@example.invalid",
            "merge",
            "another",
        ])
        .output()?;
    assert_eq!(merge.status.code(), Some(1));
    let s = repo.summary().await?;
    assert_eq!(s.files[0].status, GitFileStatus::Conflicted);
    assert!(repo
        .file_diff("src", None)
        .await?
        .diff
        .contains("our version"));
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn untracked_snapshot_requires_a_contained_open_for_stats_and_patch() -> Result<()> {
    let root = tempfile::tempdir()?;
    let other = tempfile::tempdir()?;
    let f = folder(root.path());
    let repo = Repository::new(&f, None);
    git(root.path(), &["init"]);
    fs::create_dir(root.path().join("docs"))?;
    fs::write(root.path().join("docs/note"), "project")?;
    let change = repo.changes().await?.remove("docs/note").unwrap();
    fs::rename(root.path().join("docs"), root.path().join("original"))?;
    fs::write(other.path().join("note"), "outside fixture")?;
    std::os::unix::fs::symlink(other.path(), root.path().join("docs"))?;
    assert!(repo.untracked_file("docs/note", 0).await.is_err());
    let error = repo
        .diff_change("docs/note", change, 1024)
        .await
        .unwrap_err();
    assert!(!error.to_string().contains("outside fixture"));
    assert!(repo.file_diff("docs/note", None).await.is_err());
    assert!(repo.file_diff("docs", None).await.is_err());
    std::os::unix::fs::symlink("original/note", root.path().join("safe-link"))?;
    assert!(repo
        .file_diff("safe-link", None)
        .await?
        .diff
        .contains("new file mode 120000"));
    let summary = repo.summary().await?;
    assert_eq!(
        summary
            .files
            .iter()
            .find(|entry| entry.path == "docs")
            .unwrap()
            .additions,
        0
    );
    assert_eq!(
        summary
            .files
            .iter()
            .find(|entry| entry.path == "original/note")
            .unwrap()
            .additions,
        1
    );
    Ok(())
}

#[tokio::test]
async fn untracked_patch_handles_empty_unterminated_and_invalid_utf8() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let f = folder(tmp.path());
    let repo = Repository::new(&f, None);
    git(tmp.path(), &["init"]);
    fs::write(tmp.path().join("empty"), "")?;
    fs::write(tmp.path().join("text"), "one\n文")?;
    let mut bytes = vec![b'a'; 32767];
    bytes.extend_from_slice("文\n文".as_bytes());
    fs::write(tmp.path().join("split"), &bytes)?;
    bytes.push(0xff);
    fs::write(tmp.path().join("invalid"), bytes)?;
    let summary = repo.summary().await?;
    assert_eq!(summary.total_additions, 4);
    let empty = repo.file_diff("empty", None).await?;
    assert_eq!(
        empty.diff,
        "diff --git a/empty b/empty\nnew file mode 100644\n"
    );
    let patch = repo.file_diff("text", None).await?;
    assert!(patch
        .diff
        .ends_with("@@ -0,0 +1,2 @@\n+one\n+文\n\\ No newline at end of file\n"));
    let binary = repo.file_diff("invalid", Some(6)).await?;
    assert!(binary.is_binary && binary.truncated && binary.diff == "diff -");
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn colon_and_leading_dash_are_literal_git_filenames() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path();
    let f = folder(root);
    let repo = Repository::new(&f, None);
    git(root, &["init"]);
    fs::write(root.join("-tracked"), "before\n")?;
    git(root, &["add", "--", "-tracked"]);
    git(root, &["commit", "-m", "base"]);
    fs::write(root.join("-tracked"), "after\n")?;
    fs::write(root.join("notes:today.txt"), "today\n")?;
    let summary = repo.summary().await?;
    assert_eq!(
        (
            summary.dirty_count,
            summary.total_additions,
            summary.total_deletions
        ),
        (2, 2, 1)
    );
    assert!(repo
        .file_diff("notes:today.txt", None)
        .await?
        .diff
        .contains("+today"));
    assert!(repo
        .file_diff("-tracked", None)
        .await?
        .diff
        .contains("-before\n+after"));
    for hazard in [
        "/absolute",
        "./file",
        "sub/../file",
        "a//b",
        "sub/",
        "a\0b",
        "",
    ] {
        assert!(validated_path(hazard, false).is_err(), "{hazard:?}");
    }
    for path in ["C:relative", "d:/file", r"\root", r"sub\file"] {
        assert!(validated_path(path, true).is_err());
        assert!(validated_path(path, false).is_ok());
    }
    Ok(())
}

#[cfg(unix)]
#[tokio::test]
async fn posix_colon_and_backslash_paths_in_untracked_and_tracked_diffs() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let f = folder(tmp.path());
    let repo = Repository::new(&f, None);
    git(tmp.path(), &["init"]);
    let names = ["a:b.txt", r"a\b.txt"];
    for tracked in [false, true] {
        for name in names {
            fs::write(
                tmp.path().join(name),
                if tracked { "after\n" } else { "before\n" },
            )?;
        }
        let summary = repo.summary().await?;
        for name in names {
            let entry = summary.files.iter().find(|f| f.path == name).unwrap();
            assert_eq!((entry.additions, entry.deletions), (1, u64::from(tracked)));
            let patch = repo.file_diff(name, None).await?;
            assert!(patch.diff.contains(if tracked {
                "-before\n+after\n"
            } else {
                "+before\n"
            }));
        }
        if !tracked {
            git(tmp.path(), &["add", "."]);
            git(tmp.path(), &["commit", "-m", "base"]);
        }
    }
    Ok(())
}

#[tokio::test]
async fn native_git_lifecycle_and_parallel_isolation() -> Result<()> {
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("source");
    fs::create_dir(&root)?;
    let f = folder(&root);
    let repo = Repository::new(&f, None);
    git(&root, &["init", "-b", "main"]);
    git(&root, &["config", "user.name", "Fixture"]);
    git(&root, &["config", "user.email", "fixture@example.invalid"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    fs::write(root.join("a b"), "initial")?;
    let stage = json!({"action":"stage","path":"a b"});
    let unstage = json!({"action":"unstage","path":"a b"});
    repo.operate(&stage).await?;
    repo.operate(&unstage).await?;
    assert!(!repo.summary().await?.files[0].staged);
    repo.operate(&stage).await?;
    repo.operate(&json!({"action":"commit","message":"initial"}))
        .await?;
    let bare = tmp.path().join("remote.git");
    git(tmp.path(), &["init", "--bare", bare.to_str().unwrap()]);
    git(&root, &["remote", "add", "origin", bare.to_str().unwrap()]);
    for op in ["push", "pull"] {
        repo.operate(&json!({"action":op,"remote":"origin","branch":"main"}))
            .await?;
    }
    repo.operate(&json!({"action":"createBranch","branch":"topic"}))
        .await?;
    repo.operate(&json!({"action":"renameBranch","branch":"topic","newName":"renamed"}))
        .await?;
    repo.operate(&json!({"action":"switch","branch":"main"}))
        .await?;
    repo.operate(&json!({"action":"deleteBranch","branch":"renamed"}))
        .await?;
    assert!(repo
        .operate(&json!({"action":"switch","branch":"--help"}))
        .await
        .is_err());
    let (a, b) = tokio::try_join!(
        repo.new_tree("parallel-a", true),
        repo.new_tree("parallel-b", true)
    )?;
    assert_ne!(a, b);
    fs::write(Path::new(&a).join("a b"), "different")?;
    assert_eq!(fs::read_to_string(Path::new(&b).join("a b"))?, "initial");
    assert_eq!(
        repo.operate(&json!({"action":"inspect"})).await?["worktrees"]
            .as_array()
            .unwrap()
            .len(),
        3
    );
    assert!(repo
        .operate(&json!({"action":"removeWorktree","path":a}))
        .await
        .is_err());
    for action in ["lockWorktree", "unlockWorktree", "removeWorktree"] {
        repo.operate(&json!({"action":action,"path":b})).await?;
    }
    repo.operate(&json!({"action":"pruneWorktrees"})).await?;
    assert!(!Path::new(&b).exists());
    Ok(())
}

#[tokio::test]
async fn commits_exclude_invisible_changes_and_isolation_preserves_the_subdirectory() -> Result<()>
{
    let tmp = tempfile::tempdir()?;
    let root = tmp.path().join("repo");
    let scope = root.join("folder demo");
    fs::create_dir_all(&scope)?;
    git(&root, &["init", "-b", "main"]);
    git(&root, &["config", "user.name", "Fixture"]);
    git(&root, &["config", "user.email", "fixture@example.invalid"]);
    git(&root, &["config", "commit.gpgsign", "false"]);
    fs::write(scope.join("visible"), "one")?;
    fs::write(root.join("outside"), "two")?;
    git(&root, &["add", "."]);
    let sub = folder(&scope);
    let repo = Repository::new(&sub, None);
    let commit = json!({"action":"commit","branch":"main","message":"inside"});
    assert!(repo
        .operate(&commit)
        .await
        .unwrap_err()
        .to_string()
        .contains("其他目录"));
    git(&root, &["rm", "--cached", "outside"]);
    repo.operate(&commit).await?;
    fs::write(root.join("outside"), "new")?;
    git(&root, &["add", "outside"]);
    assert!(repo.operate(&commit).await.is_err());
    let tree = repo.new_tree("nested", true).await?;
    assert!(Path::new(&tree).ends_with("folder demo"));
    assert_eq!(fs::read_to_string(Path::new(&tree).join("visible"))?, "one");
    Ok(())
}
