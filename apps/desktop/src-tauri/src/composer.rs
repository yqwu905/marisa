use crate::{
    coordinator::Core,
    db::{field, Table::*},
    files, memory,
    models::*,
    ssh::{quote, Remote},
};
use anyhow::{ensure, Context, Result};
use cap_std::fs::Dir;
use serde::Deserialize;
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet, VecDeque},
    fs,
    path::{Path, PathBuf},
    sync::{Arc, LazyLock},
    time::{Duration, Instant},
};
use tokio::sync::OnceCell;

const NOISY_PATHS: &[&str] = &[
    ".git",
    "node_modules",
    "target",
    "dist",
    "build",
    ".next",
    ".nuxt",
    "__pycache__",
    ".venv",
    "venv",
    ".cache",
    ".turbo",
    ".parcel-cache",
    ".DS_Store",
];
const CACHE_TTL: Duration = Duration::from_secs(5);
const REMOTE_TIMEOUT: Duration = Duration::from_secs(3);
const LOCAL_PATH_LIMIT: usize = 4_000;
const LOCAL_PATH_DEPTH: usize = 8;
const REMOTE_PATH_DEPTH: usize = 6;
const LOCAL_SEARCH_DEPTH: usize = 16;
const LOCAL_SEARCH_LIMIT: usize = 25_000;
const LOCAL_SEARCH_TIME: Duration = Duration::from_millis(500);
const REMOTE_SEARCH_DEPTH: usize = 12;
const PROMPT_EXPANSION_TIMEOUT: Duration = Duration::from_secs(8);
const REMOTE_PATH_LIMIT: usize = 2_000;
const SKILL_DIRS: &[&str] = &[".pi/skills", ".agents/skills", ".claude/skills"];
const MAX_SKILL_BYTES: u64 = 256 * 1024;
const REFERENCE_LIMIT: usize = 20;
const REFERENCE_BYTES: usize = 48 * 1024;

#[derive(Clone, Debug, Eq, Hash, PartialEq)]
struct PathCacheKey {
    folder_id: String,
    remote: bool,
    ssh_server_id: Option<String>,
    path: String,
}

type CachedPaths = Arc<OnceCell<(Instant, PathIndex)>>;

#[derive(Default)]
pub(crate) struct PathCache {
    folders: parking_lot::Mutex<HashMap<(PathCacheKey, bool), CachedPaths>>,
}

impl PathCache {
    fn slot(&self, folder: &ProjectFolder, include_hidden: bool) -> CachedPaths {
        let key = PathCacheKey {
            folder_id: folder.id.clone(),
            remote: folder.location_type == FolderLocationType::Ssh,
            ssh_server_id: folder.ssh_server_id.clone(),
            path: folder.path.clone(),
        };
        let mut folders = self.folders.lock();
        folders.retain(|_, entry| match entry.get() {
            Some((at, _)) => at.elapsed() < CACHE_TTL,
            None => Arc::strong_count(entry) > 1,
        });
        folders.entry((key, include_hidden)).or_default().clone()
    }
}

#[derive(Default)]
struct PathIndex {
    entries: Vec<PathEntry>,
    truncated: bool,
}

struct PathEntry {
    path: String,
    is_dir: bool,
}

impl Core {
    fn composer_folders(
        &self,
        project_id: &str,
        preferred: Option<&str>,
    ) -> Result<Vec<ProjectFolder>> {
        self.db.get(Projects, project_id)?;
        let mut folders: Vec<ProjectFolder> =
            serde_json::from_value(Value::Array(self.db.list(Folders, Some(project_id))?))?;
        folders.sort_by_key(|folder| Some(folder.id.as_str()) != preferred);
        Ok(folders)
    }

    pub async fn search_project_paths(
        &self,
        project_id: &str,
        preferred: Option<&str>,
        query: &str,
        kind: WorkspacePathSearchKind,
        limit: usize,
    ) -> Result<WorkspacePathSearchResult> {
        let folders = self.composer_folders(project_id, preferred)?;
        if let Some(id) = preferred {
            ensure!(
                folders.first().is_some_and(|folder| folder.id == id),
                "Folder is not in this project"
            );
        }
        let query = query.trim().to_lowercase();
        let include_hidden = query.starts_with('.') || query.contains("/.");
        let mut skipped_disconnected_folders = Vec::new();
        let mut matches = Vec::new();
        let mut truncated = false;
        for folder in folders {
            let remote = match self.connected_remote(&folder) {
                Ok(remote) => remote,
                Err(_) => {
                    skipped_disconnected_folders.push(folder.alias);
                    continue;
                }
            };
            let slot = self.composer_paths.slot(&folder, include_hidden);
            let result: Result<&(Instant, PathIndex)> = slot
                .get_or_try_init(|| async {
                    let index = if let Some(remote) = remote.as_deref() {
                        remote_paths(remote, &folder.path, include_hidden, None).await?
                    } else {
                        let path = PathBuf::from(&folder.path);
                        tokio::task::spawn_blocking(move || {
                            local_paths(&path, include_hidden, None)
                        })
                        .await??
                    };
                    Ok((Instant::now(), index))
                })
                .await;
            let (_, index) = match result {
                Ok(index) => index,
                Err(error) => {
                    log::debug!("Cannot search paths in {}: {error:#}", folder.alias);
                    truncated = true;
                    continue;
                }
            };
            let preferred = Some(folder.id.as_str()) == preferred;
            let alias = folder.alias.to_lowercase();
            let targeted = if !query.is_empty() && index.truncated {
                let result = if let Some(remote) = remote.as_deref() {
                    remote_paths(remote, &folder.path, include_hidden, Some((&query, &alias))).await
                } else {
                    let path = PathBuf::from(&folder.path);
                    let (query, alias) = (query.clone(), alias.clone());
                    tokio::task::spawn_blocking(move || {
                        local_paths(&path, include_hidden, Some((&query, &alias)))
                    })
                    .await?
                };
                match result {
                    Ok(result) => Some(result),
                    Err(error) => {
                        log::debug!("Cannot search deeper paths in {}: {error:#}", folder.alias);
                        None
                    }
                }
            } else {
                None
            };
            truncated |= targeted.as_ref().unwrap_or(index).truncated;
            let mut seen = HashSet::new();
            for entry in targeted
                .iter()
                .flat_map(|index| &index.entries)
                .chain(&index.entries)
            {
                if !seen.insert(&entry.path) {
                    continue;
                }
                if (kind == WorkspacePathSearchKind::File && entry.is_dir)
                    || (kind == WorkspacePathSearchKind::Folder && !entry.is_dir)
                {
                    continue;
                }
                let name = entry.path.rsplit('/').next().unwrap_or(&entry.path);
                let Some(rank) = path_rank(&query, &alias, &entry.path, name) else {
                    continue;
                };
                let depth = entry.path.bytes().filter(|&b| b == b'/').count();
                matches.push((
                    (rank, !preferred, depth, query.is_empty() && !entry.is_dir),
                    WorkspacePathCandidate {
                        folder_id: folder.id.clone(),
                        folder_alias: folder.alias.clone(),
                        location_type: folder.location_type.clone(),
                        path: entry.path.clone(),
                        name: name.to_owned(),
                        is_dir: entry.is_dir,
                    },
                ));
            }
        }
        matches.sort_unstable_by(|(a_rank, a), (b_rank, b)| {
            a_rank
                .cmp(b_rank)
                .then_with(|| {
                    if query.is_empty() {
                        a.path.cmp(&b.path)
                    } else {
                        a.path.len().cmp(&b.path.len()).then(a.path.cmp(&b.path))
                    }
                })
                .then(a.folder_alias.cmp(&b.folder_alias))
                .then(a.folder_id.cmp(&b.folder_id))
        });
        let limit = limit.clamp(1, 100);
        Ok(WorkspacePathSearchResult {
            truncated: truncated || matches.len() > limit,
            items: matches
                .into_iter()
                .take(limit)
                .map(|(_, item)| item)
                .collect(),
            skipped_disconnected_folders,
        })
    }
}

fn path_rank(query: &str, alias: &str, path: &str, name: &str) -> Option<u8> {
    if query.is_empty() {
        return Some(0);
    }
    let name = name.to_lowercase();
    let path = path.to_lowercase();
    if name == query {
        Some(0)
    } else if name.starts_with(query) {
        Some(1)
    } else if path.split('/').any(|part| part.starts_with(query)) {
        Some(2)
    } else if name.contains(query) {
        Some(3)
    } else if path.contains(query) {
        Some(4)
    } else {
        let mut haystack = alias.chars().chain(['/']).chain(path.chars());
        query.chars().all(|c| haystack.any(|h| h == c)).then_some(5)
    }
}

fn local_paths(
    root: &Path,
    include_hidden: bool,
    filter: Option<(&str, &str)>,
) -> Result<PathIndex> {
    let (max_depth, visit_limit, deadline) = if filter.is_some() {
        (
            LOCAL_SEARCH_DEPTH,
            LOCAL_SEARCH_LIMIT,
            Some(Instant::now() + LOCAL_SEARCH_TIME),
        )
    } else {
        (LOCAL_PATH_DEPTH, LOCAL_PATH_LIMIT, None)
    };
    let root = Dir::open_ambient_dir(root, cap_std::ambient_authority())?;
    let mut index = PathIndex::default();
    let mut pending = VecDeque::from([(String::new(), 1)]);
    let mut visited = 0;
    while let Some((dir, depth)) = pending.pop_front() {
        let entries = if dir.is_empty() {
            root.entries()?
        } else {
            let Ok(entries) = root.read_dir(&dir) else {
                continue;
            };
            entries
        };
        for entry in entries.flatten() {
            if deadline.is_some_and(|deadline| Instant::now() >= deadline) || visited >= visit_limit
            {
                index.truncated = true;
                return Ok(index);
            }
            if filter.is_some() {
                visited += 1;
            }
            let Ok(name) = entry.file_name().into_string() else {
                continue;
            };
            if NOISY_PATHS.contains(&name.as_str())
                || (!include_hidden && name.starts_with('.'))
                || memory::relative(&name).is_err()
            {
                continue;
            }
            let path = if dir.is_empty() {
                name
            } else {
                format!("{dir}/{name}")
            };
            let Ok(kind) = entry.file_type() else {
                continue;
            };
            let target_kind = if kind.is_symlink() {
                let Ok(meta) = root.metadata(&path) else {
                    continue;
                };
                meta.file_type()
            } else {
                kind
            };
            if !target_kind.is_dir() && !target_kind.is_file() {
                continue;
            }
            if kind.is_dir() {
                if depth < max_depth {
                    pending.push_back((path.clone(), depth + 1));
                } else {
                    index.truncated = true;
                }
            }
            if filter.is_none_or(|(query, alias)| {
                let name = path.rsplit('/').next().unwrap_or(&path);
                path_rank(query, alias, &path, name).is_some()
            }) {
                index.entries.push(PathEntry {
                    path,
                    is_dir: target_kind.is_dir(),
                });
                if filter.is_none() {
                    visited += 1;
                }
            }
        }
    }
    Ok(index)
}

async fn remote_paths(
    remote: &Remote,
    root: &str,
    include_hidden: bool,
    filter: Option<(&str, &str)>,
) -> Result<PathIndex> {
    let depth = if filter.is_some() {
        REMOTE_SEARCH_DEPTH
    } else {
        REMOTE_PATH_DEPTH
    };
    let command = remote_path_command(root, include_hidden, depth, filter);
    let output = remote
        .exec_output(&command, REMOTE_TIMEOUT, 1024 * 1024)
        .await?;
    ensure!(
        output.code == 0,
        "SSH path search exited with code {}",
        output.code
    );
    Ok(parse_remote_paths(
        &output.stdout,
        output.truncated || filter.is_some(),
        depth,
        filter,
    ))
}

fn remote_path_command(
    root: &str,
    include_hidden: bool,
    depth: usize,
    filter: Option<(&str, &str)>,
) -> String {
    let predicate = filter.map_or_else(String::new, |(query, alias)| {
        // A fuzzy match is a subsequence of alias/path. Consume its prefix from
        // the alias here, then let find filter the remaining characters in the path.
        let mut query = query.chars().peekable();
        for ch in alias.chars().chain(['/']) {
            if query.peek() == Some(&ch) {
                query.next();
            }
        }
        let mut glob = String::from("./*");
        for ch in query {
            if matches!(ch, '*' | '?' | '[' | ']' | '\\') {
                glob.push('\\');
            }
            glob.push(ch);
            glob.push('*');
        }
        format!("-ipath {} ", quote(&glob))
    });
    let prune = NOISY_PATHS
        .iter()
        .copied()
        .chain((!include_hidden).then_some(".*"))
        .map(|name| format!("-name {}", quote(name)))
        .collect::<Vec<_>>()
        .join(" -o ");
    // Encode filenames containing newlines so POSIX head can enforce the record limit.
    // One extra record lets the client distinguish a complete search from a capped one.
    let collect = r#"newline='
'
for path; do
    path=${path#./}
    if [ -d "./$path" ]; then kind=d; encoded_kind=D; else kind=f; encoded_kind=F; fi
    case "$path" in
        *"$newline"*)
            encoded=$(printf '%s' "$path" | od -An -v -tx1 | tr -d '[:space:]')
            printf '%s%s\n' "$encoded_kind" "$encoded";;
        *) printf '%s%s\n' "$kind" "$path";;
    esac
done"#;
    format!(
        "cd {} && find . -mindepth 1 -maxdepth {depth} \\( {prune} \\) -prune -o \\( -type d -o -type f \\) {predicate}-exec sh -c {} sh {{}} + | head -n {}",
        quote(root), quote(collect), REMOTE_PATH_LIMIT + 1,
    )
}

fn parse_remote_paths(
    output: &[u8],
    mut truncated: bool,
    depth: usize,
    filter: Option<(&str, &str)>,
) -> PathIndex {
    let mut records = output.split_inclusive(|byte| *byte == b'\n');
    let entries = records
        .by_ref()
        .take(REMOTE_PATH_LIMIT)
        .filter_map(|record| {
            let record = record.strip_suffix(b"\n")?;
            let (kind, path) = record.split_first()?;
            let path = match kind {
                b'd' | b'f' => std::str::from_utf8(path).ok()?.to_owned(),
                b'D' | b'F' => String::from_utf8(hex::decode(path).ok()?).ok()?,
                _ => return None,
            };
            if path.is_empty() || memory::relative(&path).is_err() {
                return None;
            }
            let is_dir = matches!(kind, b'd' | b'D');
            truncated |= is_dir && path.split('/').count() == depth;
            let name = path.rsplit('/').next().unwrap_or(&path);
            filter
                .is_none_or(|(query, alias)| path_rank(query, alias, &path, name).is_some())
                .then_some(PathEntry { path, is_dir })
        })
        .collect();
    PathIndex {
        entries,
        truncated: truncated || records.next().is_some(),
    }
}

struct Skill {
    item: SkillCatalogItem,
    body: String,
}

#[derive(Default)]
struct SkillCatalog {
    files: HashSet<(String, String)>,
    names: HashSet<String>,
    skills: Vec<Skill>,
}

impl SkillCatalog {
    fn add(&mut self, file: SkillFile, scope: SkillScope, folder: Option<&ProjectFolder>) {
        let node_host = folder.map_or("local", folder_node_host).to_owned();
        if !self.files.insert((node_host.clone(), file.canonical_path))
            || !self.names.insert(file.name.clone())
        {
            return;
        }
        let scope_name = match scope {
            SkillScope::Folder => "folder",
            SkillScope::Project => "project",
            SkillScope::User => "user",
        };
        self.skills.push(Skill {
            item: SkillCatalogItem {
                id: format!("{scope_name}:{node_host}:{}", file.path),
                name: file.name,
                description: file.description,
                scope,
                folder_id: folder.map(|folder| folder.id.clone()),
                folder_alias: folder.map(|folder| folder.alias.clone()),
                file_path: file.path,
                base_dir: file.base_dir,
                node_host,
            },
            body: file.body,
        });
    }
}

struct SkillFile {
    path: String,
    base_dir: String,
    canonical_path: String,
    name: String,
    description: String,
    body: String,
}

impl SkillFile {
    fn parse(path: &Path, canonical: &Path, markdown: &str) -> Option<Self> {
        let (header, body) = skill_frontmatter(markdown)?;
        let description = yaml_string_field(header, "description")?;
        let parent = path.parent()?;
        let name = yaml_string_field(header, "name").or_else(|| {
            let fallback = if path.file_name()? == "SKILL.md" {
                parent.file_name()
            } else {
                path.file_stem()
            }?;
            Some(fallback.to_str()?.to_owned())
        })?;
        Some(Self {
            path: path.to_str()?.to_owned(),
            base_dir: parent.to_str()?.to_owned(),
            canonical_path: canonical.to_str()?.to_owned(),
            name,
            description,
            body: body.trim().to_owned(),
        })
    }
}

fn folder_node_host(folder: &ProjectFolder) -> &str {
    match folder.location_type {
        FolderLocationType::Local => "local",
        FolderLocationType::Ssh => folder.ssh_server_id.as_deref().unwrap_or_default(),
    }
}

impl Core {
    pub async fn list_skills(
        &self,
        project_id: Option<&str>,
        folder_id: Option<&str>,
    ) -> Result<Vec<SkillCatalogItem>> {
        let mut skills: Vec<_> = self
            .discover_skills(project_id, folder_id)
            .await?
            .into_iter()
            .map(|skill| skill.item)
            .collect();
        skills.sort_by(|a, b| a.scope.cmp(&b.scope).then(a.name.cmp(&b.name)));
        Ok(skills)
    }

    async fn discover_skills(
        &self,
        project_id: Option<&str>,
        folder_id: Option<&str>,
    ) -> Result<Vec<Skill>> {
        let mut catalog = SkillCatalog::default();
        let folders = project_id
            .map(|project_id| self.composer_folders(project_id, folder_id))
            .transpose()?
            .unwrap_or_default();
        let node_host = match folder_id {
            Some(id) => folders
                .iter()
                .find(|folder| folder.id == id)
                .map(folder_node_host)
                .context("Folder is not in this project")?,
            None => "local",
        };
        for folder in folders
            .iter()
            .filter(|folder| folder_node_host(folder) == node_host)
        {
            let scope = if Some(folder.id.as_str()) == folder_id {
                SkillScope::Folder
            } else {
                SkillScope::Project
            };
            let files = match self.connected_remote(folder) {
                Ok(None) => {
                    let path = PathBuf::from(&folder.path);
                    tokio::task::spawn_blocking(move || workspace_skills(&path)).await?
                }
                Ok(Some(remote)) => remote_skills(&remote, folder).await,
                Err(_) => continue,
            };
            for file in files {
                catalog.add(file, scope, Some(folder));
            }
        }
        if node_host == "local" {
            let root = self.root.clone();
            for file in
                tokio::task::spawn_blocking(move || local_skills(user_skill_sources(&root))).await?
            {
                catalog.add(file, SkillScope::User, None);
            }
        }
        Ok(catalog.skills)
    }
}

fn user_skill_sources(root: &Path) -> Vec<PathBuf> {
    let home = dirs::home_dir();
    let agent_dir = std::env::var_os("PI_CODING_AGENT_DIR")
        .filter(|path| !path.is_empty())
        .map(PathBuf::from)
        .map(|path| expand_home(path, home.as_deref()))
        .or_else(|| home.as_ref().map(|dir| dir.join(".pi/agent")));
    let mut sources = vec![root.join("skills")];
    if let Some(dir) = &agent_dir {
        sources.push(dir.join("skills"));
    }
    if let Some(dir) = &home {
        sources.extend([dir.join(".agents/skills"), dir.join(".claude/skills")]);
    }
    if let Some(dir) = &agent_dir {
        let configured = fs::read(dir.join("settings.json"))
            .ok()
            .and_then(|raw| serde_json::from_slice::<Value>(&raw).ok());
        if let Some(paths) = configured.as_ref().and_then(|v| v["skills"].as_array()) {
            sources.extend(
                paths
                    .iter()
                    .filter_map(Value::as_str)
                    .filter(|path| !path.is_empty())
                    .map(|path| dir.join(expand_home(PathBuf::from(path), home.as_deref()))),
            );
        }
    }
    sources
}

fn expand_home(path: PathBuf, home: Option<&Path>) -> PathBuf {
    if let (Some(home), Ok(relative)) = (home, path.strip_prefix("~")) {
        return home.join(relative);
    }
    path
}

fn local_skills(sources: impl IntoIterator<Item = PathBuf>) -> Vec<SkillFile> {
    let mut skills = Vec::new();
    let mut visited = HashSet::new();
    for source in sources {
        if source.is_file() {
            if source.extension().is_some_and(|ext| ext == "md") {
                skills.extend(local_skill_file(&source));
            }
            continue;
        }
        let mut pending = vec![(source, true)];
        while let Some((dir, source_root)) = pending.pop() {
            let Ok(canonical) = dir.canonicalize() else {
                continue;
            };
            if !visited.insert((canonical, source_root)) {
                continue;
            }
            let declared = dir.join("SKILL.md");
            if declared.is_file() {
                skills.extend(local_skill_file(&declared));
                continue;
            }
            let mut children: Vec<_> = fs::read_dir(&dir)
                .into_iter()
                .flatten()
                .flatten()
                .filter(|entry| {
                    let name = entry.file_name();
                    !name.to_string_lossy().starts_with('.') && name != "node_modules"
                })
                .map(|entry| entry.path())
                .collect();
            children.sort_unstable();
            for child in children.iter().filter(|child| {
                source_root && child.extension().is_some_and(|ext| ext == "md") && child.is_file()
            }) {
                skills.extend(local_skill_file(child));
            }
            pending.extend(
                children
                    .into_iter()
                    .rev()
                    .filter(|child| child.is_dir())
                    .map(|dir| (dir, false)),
            );
        }
    }
    skills
}

fn workspace_skills(path: &Path) -> Vec<SkillFile> {
    let Ok(root) = Dir::open_ambient_dir(path, cap_std::ambient_authority()) else {
        return Vec::new();
    };
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let read = |relative: &Path| {
        let canonical = root.canonicalize(relative).ok()?;
        let file = root.open_with(relative, &options).ok()?.into_std();
        parse_local_skill(file, &path.join(relative), &path.join(canonical))
    };
    let mut skills = Vec::new();
    let mut visited = HashSet::new();
    for source in SKILL_DIRS {
        let mut pending = vec![(PathBuf::from(source), true)];
        while let Some((relative, source_root)) = pending.pop() {
            let Ok(canonical) = root.canonicalize(&relative) else {
                continue;
            };
            if !visited.insert((canonical, source_root)) {
                continue;
            }
            let declared = relative.join("SKILL.md");
            if root.metadata(&declared).is_ok_and(|meta| meta.is_file()) {
                skills.extend(read(&declared));
                continue;
            }
            let Ok(entries) = root.read_dir(&relative) else {
                continue;
            };
            let mut children: Vec<_> = entries
                .flatten()
                .map(|entry| entry.file_name())
                .filter(|name| !name.to_string_lossy().starts_with('.') && name != "node_modules")
                .collect();
            children.sort_unstable();
            for name in children.iter().filter(|name| {
                source_root && Path::new(name).extension().is_some_and(|ext| ext == "md")
            }) {
                let child = relative.join(name);
                if root.metadata(&child).is_ok_and(|meta| meta.is_file()) {
                    skills.extend(read(&child));
                }
            }
            pending.extend(children.into_iter().rev().filter_map(|name| {
                let child = relative.join(name);
                root.metadata(&child)
                    .is_ok_and(|meta| meta.is_dir())
                    .then_some((child, false))
            }));
        }
    }
    skills
}

fn local_skill_file(path: &Path) -> Option<SkillFile> {
    let canonical = path.canonicalize().ok()?;
    let mut options = fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = options.open(&canonical).ok()?;
    parse_local_skill(file, path, &canonical)
}

fn parse_local_skill(file: fs::File, path: &Path, canonical: &Path) -> Option<SkillFile> {
    use std::io::Read;
    let metadata = file.metadata().ok()?;
    if !metadata.is_file() || metadata.len() > MAX_SKILL_BYTES {
        return None;
    }
    let mut markdown = String::new();
    file.take(MAX_SKILL_BYTES + 1)
        .read_to_string(&mut markdown)
        .ok()?;
    if markdown.len() as u64 > MAX_SKILL_BYTES || markdown.contains('\0') {
        return None;
    }
    SkillFile::parse(path, canonical, &markdown)
}

async fn remote_skills(remote: &Remote, folder: &ProjectFolder) -> Vec<SkillFile> {
    let mut results = Vec::new();
    let _ = tokio::time::timeout(REMOTE_TIMEOUT, async {
        for source in SKILL_DIRS {
            let mut pending = vec![(source.to_string(), true)];
            while let Some((dir, source_root)) = pending.pop() {
                let Ok(list) = remote
                    .list_contained_directory(&folder.path, &dir, 512, REMOTE_TIMEOUT)
                    .await
                else {
                    continue;
                };
                if list
                    .entries
                    .iter()
                    .any(|(name, is_dir)| name == "SKILL.md" && !is_dir)
                {
                    let relative = format!("{dir}/SKILL.md");
                    results.extend(remote_skill_file(remote, folder, &relative).await);
                    continue;
                }
                for (name, is_dir) in list.entries.into_iter().rev() {
                    if name.starts_with('.') || name == "node_modules" {
                        continue;
                    }
                    let path = format!("{dir}/{name}");
                    if is_dir {
                        pending.push((path, false));
                    } else if source_root && name.ends_with(".md") {
                        results.extend(remote_skill_file(remote, folder, &path).await);
                    }
                }
            }
        }
    })
    .await;
    results
}

async fn remote_skill_file(
    remote: &Remote,
    folder: &ProjectFolder,
    relative: &str,
) -> Option<SkillFile> {
    let content = remote
        .read_contained_regular_preview(
            &folder.path,
            relative,
            MAX_SKILL_BYTES as usize,
            REMOTE_TIMEOUT,
        )
        .await
        .ok()?;
    if content.is_binary || content.truncated {
        return None;
    }
    let path = format!("{}/{relative}", folder.path.trim_end_matches('/'));
    SkillFile::parse(Path::new(&path), Path::new(&path), &content.content)
}

fn skill_frontmatter(markdown: &str) -> Option<(&str, &str)> {
    let markdown = markdown.strip_prefix('\u{feff}').unwrap_or(markdown);
    let (opening, remaining) = markdown.split_once('\n')?;
    if opening.trim_end() != "---" {
        return None;
    }
    let mut offset = 0;
    for line in remaining.split_inclusive('\n') {
        if line.trim_end() == "---" {
            return Some((&remaining[..offset], &remaining[offset + line.len()..]));
        }
        offset += line.len();
    }
    None
}

fn yaml_string_field(header: &str, field: &str) -> Option<String> {
    let mut lines = header.lines();
    let value = lines.find_map(|line| {
        let (key, value) = line.split_once(':')?;
        (key.trim_end() == field).then_some(value.trim_start())
    })?;
    let plain = || {
        let comment = value
            .match_indices('#')
            .map(|(index, _)| index)
            .find(|&index| index == 0 || value[..index].ends_with(char::is_whitespace));
        let value = comment.map_or(value, |index| &value[..index]).trim_end();
        if matches!(value, "null" | "Null" | "NULL" | "~" | "true" | "false") {
            return None;
        }
        if value.starts_with(['[', '{', '&', '*', '!']) {
            return None;
        }
        Some(value.to_owned())
    };
    let value = match value.as_bytes().first()? {
        b'|' | b'>' => yaml_block(value, lines),
        b'\'' | b'"' => yaml_quoted(value),
        _ => plain(),
    }?;
    let value = value.trim();
    (!value.is_empty()).then(|| value.to_owned())
}

fn yaml_block<'a>(value: &str, lines: impl Iterator<Item = &'a str>) -> Option<String> {
    let folded = value.starts_with('>');
    let indent = value[1..]
        .split(|c: char| c.is_whitespace() || c == '#')
        .next()
        .unwrap_or("")
        .chars()
        .find_map(|c| c.to_digit(10))
        .map(|n| n as usize);
    let mut lines = lines.take_while(|line| line.trim().is_empty() || line.starts_with(' '));
    let mut leading_blanks = 0;
    let first = lines.by_ref().find(|line| {
        if line.trim().is_empty() {
            leading_blanks += 1;
            false
        } else {
            true
        }
    })?;
    let indent = indent.unwrap_or(first.len() - first.trim_start_matches(' ').len());
    let mut out = "\n".repeat(leading_blanks);
    let mut previous_more_indented = false;
    let mut blanks = 0;
    for line in std::iter::once(first).chain(lines) {
        if line.trim().is_empty() {
            blanks += 1;
            continue;
        }
        if line.len() - line.trim_start_matches(' ').len() < indent {
            break;
        }
        let text = &line[indent..];
        let more_indented = text.starts_with(' ');
        if !out.is_empty() {
            if folded && !previous_more_indented && !more_indented {
                if blanks == 0 {
                    out.push(' ');
                } else {
                    out.extend(std::iter::repeat_n('\n', blanks));
                }
            } else {
                out.extend(std::iter::repeat_n('\n', blanks + 1));
            }
        }
        blanks = 0;
        previous_more_indented = more_indented;
        out.push_str(text);
    }
    Some(out)
}

fn yaml_quoted(value: &str) -> Option<String> {
    let mut chars = value.chars();
    let quote = chars.next()?;
    let mut chars = chars.peekable();
    let mut out = String::new();
    while let Some(c) = chars.next() {
        match c {
            '\\' if quote == '"' => {
                let escaped = match chars.next()? {
                    '0' => '\0',
                    'a' => '\u{7}',
                    'b' => '\u{8}',
                    't' => '\t',
                    'n' => '\n',
                    'v' => '\u{b}',
                    'f' => '\u{c}',
                    'r' => '\r',
                    'e' => '\u{1b}',
                    c @ (' ' | '"' | '/' | '\\') => c,
                    '_' => '\u{a0}',
                    'N' => '\u{85}',
                    'L' => '\u{2028}',
                    'P' => '\u{2029}',
                    n @ ('x' | 'u' | 'U') => {
                        let digits = match n {
                            'x' => 2,
                            'u' => 4,
                            _ => 8,
                        };
                        let mut code = 0;
                        for _ in 0..digits {
                            code = code * 16 + chars.next()?.to_digit(16)?;
                        }
                        char::from_u32(code)?
                    }
                    _ => return None,
                };
                out.push(escaped);
            }
            '\'' if quote == '\'' && chars.peek() == Some(&'\'') => {
                chars.next();
                out.push('\'');
            }
            c if c == quote => {
                let rest: String = chars.collect();
                return (rest.trim().is_empty() || rest.trim_start().starts_with('#'))
                    .then_some(out);
            }
            _ => out.push(c),
        }
    }
    None
}

pub(crate) struct ExpandedPrompt {
    pub text: String,
    pub title_source: String,
}

enum ValidatedReference {
    Workspace {
        folder: ProjectFolder,
        path: String,
        is_dir: bool,
    },
    Session(Value),
    Task(Value),
}

impl ValidatedReference {
    fn metadata(&self) -> Result<PromptReference> {
        Ok(match self {
            Self::Workspace {
                folder,
                path,
                is_dir: true,
            } => PromptReference::Folder {
                folder_id: folder.id.clone(),
                folder_alias: folder.alias.clone(),
                path: path.clone(),
            },
            Self::Workspace {
                folder,
                path,
                is_dir: false,
            } => PromptReference::File {
                folder_id: folder.id.clone(),
                folder_alias: folder.alias.clone(),
                path: path.clone(),
            },
            Self::Session(session) => PromptReference::Session {
                session_id: field(session, "id")?.into(),
                title: field(session, "title")?.into(),
            },
            Self::Task(task) => PromptReference::Task {
                task_id: field(task, "id")?.into(),
                key: field(task, "key")?.into(),
                title: field(task, "title")?.into(),
            },
        })
    }
}

impl Core {
    pub(crate) async fn expand_prompt(
        &self,
        session: &Value,
        text: &str,
        references: &[PromptReference],
        invocation: Option<&PromptSkillInvocation>,
    ) -> Result<ExpandedPrompt> {
        let stop = self.prompt_expansion_token()?;
        let expanded = tokio::select! {
            biased;
            _ = stop.cancelled() => anyhow::bail!("Prompt expansion cancelled during shutdown"),
            result = tokio::time::timeout(
                PROMPT_EXPANSION_TIMEOUT,
                self.expand_prompt_context(session, text, references, invocation),
            ) => result.context("Prompt expansion timed out")??,
        };
        ensure!(
            !stop.is_cancelled(),
            "Prompt expansion cancelled during shutdown"
        );
        self.ensure_accepting_work()?;
        Ok(expanded)
    }

    async fn expand_prompt_context(
        &self,
        session: &Value,
        text: &str,
        references: &[PromptReference],
        invocation: Option<&PromptSkillInvocation>,
    ) -> Result<ExpandedPrompt> {
        let project_id = field(session, "projectId")?;
        let folder_id = session["folderId"].as_str();
        let validated = self.validate_references(project_id, references)?;
        let command = leading_skill_command(text);
        let skill = if invocation.is_some() || command.is_some() {
            let allowed = self.discover_skills(Some(project_id), folder_id).await?;
            match invocation {
                Some(invocation) => {
                    let skill = allowed
                        .into_iter()
                        .find(|skill| {
                            invocation.id.as_deref().map_or_else(
                                || invocation.name == skill.item.name,
                                |id| id == skill.item.id,
                            )
                        })
                        .with_context(|| {
                            format!(
                                "Skill not found: {}",
                                invocation.id.as_deref().unwrap_or(&invocation.name)
                            )
                        })?;
                    Some(skill)
                }
                None => allowed
                    .into_iter()
                    .find(|skill| command.is_some_and(|(name, _)| name == skill.item.name)),
            }
        } else {
            None
        };
        let (skill_block, remaining_text, title_source) = if let Some(skill) = skill {
            let remaining_text = command
                .filter(|(name, _)| *name == skill.item.name)
                .map_or(text, |(_, remaining)| remaining);
            let title_source = if remaining_text.trim().is_empty() {
                format!("/{}", skill.item.name)
            } else {
                text.to_owned()
            };
            let skill_block = format!(
                "<skill name=\"{}\" location=\"{}\">\nReferences are relative to {}.\n\n{}\n</skill>",
                xml_attr(&skill.item.name),
                xml_attr(&skill.item.file_path),
                escape_closing(&skill.item.base_dir, "skill"),
                escape_closing(&skill.body, "skill"),
            );
            (skill_block, remaining_text, title_source)
        } else {
            (String::new(), text, text.to_owned())
        };
        let context = self.reference_context(project_id, validated).await?;
        let text = if skill_block.is_empty() && context.is_empty() {
            remaining_text.to_owned()
        } else {
            [skill_block.as_str(), context.as_str(), remaining_text]
                .into_iter()
                .filter(|part| !part.is_empty())
                .collect::<Vec<_>>()
                .join("\n\n")
        };
        Ok(ExpandedPrompt { text, title_source })
    }

    fn validate_references(
        &self,
        project_id: &str,
        references: &[PromptReference],
    ) -> Result<Vec<ValidatedReference>> {
        let mut seen = HashSet::new();
        let mut validated = Vec::new();
        for reference in references {
            let identity = match reference {
                PromptReference::File {
                    folder_id, path, ..
                } => ("file", folder_id, path.as_str()),
                PromptReference::Folder {
                    folder_id, path, ..
                } => ("folder", folder_id, path.as_str()),
                PromptReference::Session { session_id, .. } => ("session", session_id, ""),
                PromptReference::Task { task_id, .. } => ("task", task_id, ""),
            };
            if !seen.insert(identity) {
                continue;
            }
            ensure!(
                validated.len() < REFERENCE_LIMIT,
                "At most {REFERENCE_LIMIT} references are allowed"
            );
            let resolved = match reference {
                PromptReference::File {
                    folder_id, path, ..
                }
                | PromptReference::Folder {
                    folder_id, path, ..
                } => {
                    let is_dir = matches!(reference, PromptReference::Folder { .. });
                    ensure!(is_dir || !path.is_empty(), "Expected a non-empty file path");
                    memory::relative(path)?;
                    let folder = self.folder(folder_id)?;
                    ensure!(
                        folder.project_id == project_id,
                        "Referenced folder is not in this project"
                    );
                    ValidatedReference::Workspace {
                        folder,
                        path: path.clone(),
                        is_dir,
                    }
                }
                PromptReference::Session { session_id, .. } => {
                    let session = self.db.get(Sessions, session_id)?;
                    ensure!(
                        field(&session, "projectId")? == project_id,
                        "Referenced session is not in this project"
                    );
                    ValidatedReference::Session(session)
                }
                PromptReference::Task { task_id, .. } => {
                    let task = self.db.get(Tasks, task_id)?;
                    ensure!(
                        field(&task, "projectId")? == project_id,
                        "Referenced task is not in this project"
                    );
                    ValidatedReference::Task(task)
                }
            };
            validated.push(resolved);
        }
        Ok(validated)
    }

    async fn reference_context(
        &self,
        project_id: &str,
        references: Vec<ValidatedReference>,
    ) -> Result<String> {
        if references.is_empty() {
            return Ok(String::new());
        }
        let mut metadata = Vec::with_capacity(references.len());
        let mut blocks = String::new();
        let mut remaining = REFERENCE_BYTES;
        for reference in references {
            let data = reference.metadata()?;
            let body = if remaining == 0 {
                "[Reference content omitted: context budget reached]".to_owned()
            } else {
                let body = match reference {
                    ValidatedReference::Workspace {
                        folder,
                        path,
                        is_dir,
                    } => self.workspace_reference(&folder, &path, is_dir).await?,
                    ValidatedReference::Session(session) => self.session_reference(&session)?,
                    ValidatedReference::Task(task) => self.task_reference(project_id, &task)?,
                };
                let escaped = escape_closing(&escape_closing(&body, "marisa_context"), "reference");
                let clipped = clip_bytes(&escaped, remaining);
                remaining = if escaped.len() > remaining {
                    0
                } else {
                    remaining - clipped.len()
                };
                clipped.into_owned()
            };
            let value = serde_json::to_value(&data)?;
            let kind = field(&value, "kind")?;
            blocks.push_str(&format!("<reference kind=\"{kind}\""));
            for (key, value) in value.as_object().into_iter().flatten() {
                if key != "kind" {
                    blocks.push_str(&format!(
                        " {key}=\"{}\"",
                        xml_attr(value.as_str().unwrap_or_default())
                    ));
                }
            }
            blocks.push_str(&format!(">\n{body}\n</reference>\n"));
            metadata.push(data);
        }
        let comment = serde_json::to_string(&json!({ "refs": metadata }))?.replace('>', "\\u003e");
        Ok(format!(
            "<marisa_context>\n<!--marisa_refs:{comment}-->\n{blocks}</marisa_context>"
        ))
    }

    async fn workspace_reference(
        &self,
        folder: &ProjectFolder,
        path: &str,
        is_dir: bool,
    ) -> Result<String> {
        let host = match &folder.ssh_server_id {
            Some(id) => self
                .db
                .get(Servers, id)
                .ok()
                .and_then(|server| server["host"].as_str().map(str::to_owned))
                .unwrap_or_else(|| id.clone()),
            None => "local".to_owned(),
        };
        let display_path = if path.is_empty() {
            folder.path.clone()
        } else if folder.location_type == FolderLocationType::Local {
            Path::new(&folder.path)
                .join(path)
                .to_string_lossy()
                .into_owned()
        } else {
            format!("{}/{path}", folder.path.trim_end_matches('/'))
        };
        let mut body = format!(
            "Folder: {}\nHost: {host}\nPath: {display_path}",
            folder.alias
        );
        if path.is_empty() && !folder.description.trim().is_empty() {
            body.push_str(&format!("\nDescription: {}", folder.description));
        }
        let Ok(remote) = self.connected_remote(folder) else {
            body.push_str("\n\n[SSH server disconnected]");
            return Ok(body);
        };
        if is_dir {
            let (entries, truncated) = if let Some(remote) = remote {
                let list = remote
                    .list_contained_directory(&folder.path, path, 81, REMOTE_TIMEOUT)
                    .await?;
                (list.entries, list.truncated)
            } else {
                let (folder, path) = (folder.clone(), path.to_owned());
                // Local filesystem calls can also block, for example on mounted volumes.
                let entries =
                    tokio::task::spawn_blocking(move || files::list_local(&folder, &path))
                        .await??;
                (
                    entries
                        .into_iter()
                        .map(|entry| (entry.name, entry.is_dir))
                        .collect(),
                    false,
                )
            };
            body.push_str("\n\n");
            if entries.is_empty() && !truncated {
                body.push_str("[Empty folder]");
            }
            for (name, is_dir) in entries.iter().take(80) {
                let suffix = if *is_dir { "/" } else { "" };
                body.push_str(&format!("{name}{suffix}\n"));
            }
            if truncated {
                body.push_str("[Directory listing truncated]");
            } else if entries.len() > 80 {
                body.push_str(&format!("[Showing 80 of {} entries]", entries.len()));
            }
        } else {
            let preview = if let Some(remote) = remote {
                remote
                    .read_contained_regular_preview(&folder.path, path, 24_576, REMOTE_TIMEOUT)
                    .await?
            } else {
                let (folder, path) = (folder.clone(), path.to_owned());
                tokio::task::spawn_blocking(move || files::preview_local(&folder, &path, 24_576))
                    .await??
            };
            body.push_str("\n\n");
            if preview.is_binary {
                body.push_str(&format!("[Binary file, {} bytes]", preview.size_bytes));
            } else {
                body.push_str(&preview.content);
                if preview.truncated {
                    body.push_str(&format!(
                        "\n[File preview truncated, {} bytes total]",
                        preview.size_bytes
                    ));
                }
            }
        }
        Ok(body.trim_end().to_owned())
    }

    fn session_reference(&self, session: &Value) -> Result<String> {
        let title = field(session, "title")?;
        let transcript = recent_excerpt(
            self.history
                .messages(field(session, "id")?)?
                .into_iter()
                .rev()
                .filter_map(|msg| {
                    let body = compact_prompt_text(&msg.content);
                    let role = match msg.role {
                        ChatMessageViewRole::User => "User",
                        ChatMessageViewRole::Assistant => "Assistant",
                        ChatMessageViewRole::System => "System",
                    };
                    (!body.trim().is_empty()).then(|| (format!("{role}: "), body))
                }),
            12_000,
        );
        Ok(format!("Session: {title}\n\n{transcript}"))
    }

    fn task_reference(&self, project_id: &str, task: &Value) -> Result<String> {
        let id = field(task, "id")?;
        let mut body = format!(
            "Task: {} {}\nStatus: {}\nPriority: {}\n\n{}",
            field(task, "key")?,
            field(task, "title")?,
            field(task, "status")?,
            field(task, "priority")?,
            field(task, "description")?,
        );
        let folder_ids = task["folderIds"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let aliases: Vec<_> = self
            .db
            .list(Folders, Some(project_id))?
            .into_iter()
            .filter(|folder| folder_ids.contains(&folder["id"]))
            .filter_map(|folder| folder["alias"].as_str().map(str::to_owned))
            .collect();
        if !aliases.is_empty() {
            body.push_str(&format!("\n\nFolders: {}", aliases.join(", ")));
        }
        let blocked_by = task["blockedBy"]
            .as_array()
            .map(Vec::as_slice)
            .unwrap_or_default();
        let mut blockers = Vec::new();
        let mut subtasks = Vec::new();
        for candidate in self.db.list(Tasks, Some(project_id))? {
            if blocked_by.contains(&candidate["id"]) {
                blockers.push(format!(
                    "{} {}",
                    field(&candidate, "key")?,
                    field(&candidate, "title")?
                ));
            }
            if candidate["parentTaskId"] == id {
                subtasks.push(format!(
                    "- {} {} [{}]",
                    field(&candidate, "key")?,
                    field(&candidate, "title")?,
                    field(&candidate, "status")?
                ));
            }
        }
        if !blockers.is_empty() {
            body.push_str(&format!("\n\nBlocked by: {}", blockers.join(", ")));
        }
        if !subtasks.is_empty() {
            body.push_str(&format!("\n\nSubtasks:\n{}", subtasks.join("\n")));
        }
        let mut notes: Vec<_> = task["notes"].as_array().into_iter().flatten().collect();
        notes.sort_by_key(|note| note["createdAt"].as_str().unwrap_or(""));
        let notes = recent_excerpt(
            notes.into_iter().rev().filter_map(|note| {
                let content = note["content"].as_str()?;
                let author = note["author"].as_str().unwrap_or("note");
                Some((format!("{author}: "), compact_prompt_text(content)))
            }),
            6_000,
        );
        if !notes.is_empty() {
            body.push_str(&format!("\n\nRecent notes:\n{notes}"));
        }
        Ok(body)
    }
}

fn leading_skill_command(text: &str) -> Option<(&str, &str)> {
    let tail = text.trim_start().strip_prefix('/')?;
    let tail = tail.strip_prefix("skill:").unwrap_or(tail);
    let end = tail.find(char::is_whitespace).unwrap_or(tail.len());
    let name = &tail[..end];
    if name.is_empty() || name.eq_ignore_ascii_case("btw") || name.eq_ignore_ascii_case("recap") {
        return None;
    }
    Some((name, tail[end..].trim_start_matches([' ', '\t'])))
}

fn escape_closing(text: &str, tag: &str) -> String {
    text.replace(&format!("</{tag}>"), &format!("<\\/{tag}>"))
}

fn xml_attr(text: &str) -> String {
    text.replace('&', "&amp;")
        .replace('<', "&lt;")
        .replace('>', "&gt;")
        .replace('"', "&quot;")
        .replace('\'', "&apos;")
}

fn clip_bytes(text: &str, limit: usize) -> std::borrow::Cow<'_, str> {
    if text.len() <= limit {
        return text.into();
    }
    let marker = "\n[Reference truncated]";
    if limit < marker.len() {
        return text[..text.floor_char_boundary(limit)].into();
    }
    format!(
        "{}{marker}",
        &text[..text.floor_char_boundary(limit - marker.len())]
    )
    .into()
}

fn recent_excerpt(lines: impl Iterator<Item = (String, String)>, limit: usize) -> String {
    let mut remaining = limit;
    let mut excerpts = Vec::new();
    for (prefix, body) in lines {
        let prefix_chars = prefix.chars().count();
        if remaining <= prefix_chars {
            break;
        }
        let start = body
            .char_indices()
            .rev()
            .nth(remaining - prefix_chars - 1)
            .map_or(0, |(index, _)| index);
        let excerpt = format!("{prefix}{}", &body[start..]);
        remaining = remaining.saturating_sub(excerpt.chars().count() + 2);
        excerpts.push(excerpt);
    }
    excerpts.reverse();
    excerpts.join("\n\n")
}

#[derive(Deserialize)]
struct ReferenceComment {
    refs: Vec<PromptReference>,
}

pub(crate) fn compact_prompt_text(text: &str) -> String {
    static SKILL: LazyLock<regex::Regex> = LazyLock::new(|| {
        regex::Regex::new(
            r#"\A<skill name="([^"\r\n]+)" location="[^"\r\n]+">\r?\nReferences are relative to "#,
        )
        .expect("valid skill header pattern")
    });
    let mut prefix = String::new();
    let mut remaining = text;
    if let Some((name, suffix)) = SKILL
        .captures(text)
        .and_then(|header| Some((header.get(1)?.as_str(), wire_suffix(text, "</skill>")?)))
    {
        prefix = format!("[/{}]", compact_label(name));
        let (separator, tail) = suffix.split_at(wire_separator_len(suffix));
        prefix.push_str(separator);
        remaining = tail;
    }
    if let Some((manifest, suffix)) = reference_wire_block(remaining) {
        let labels = manifest
            .refs
            .into_iter()
            .take(REFERENCE_LIMIT)
            .map(|reference| {
                let label = match reference {
                    PromptReference::File {
                        folder_alias, path, ..
                    }
                    | PromptReference::Folder {
                        folder_alias, path, ..
                    } => {
                        if path.is_empty() {
                            folder_alias
                        } else {
                            format!("{folder_alias}/{path}")
                        }
                    }
                    PromptReference::Session { title, .. } => title,
                    PromptReference::Task { key, title, .. } => format!("{key} {title}"),
                };
                compact_label(&label)
            })
            .collect::<Vec<_>>()
            .join(", ");
        if labels.is_empty() {
            prefix.push_str("[Refs]");
        } else {
            prefix.push_str(&format!("[Refs: {labels}]"));
        }
        remaining = suffix;
    }
    prefix.push_str(remaining);
    prefix
}

fn reference_wire_block(text: &str) -> Option<(ReferenceComment, &str)> {
    let (opening, rest) = text.split_once('\n')?;
    if opening.trim_end_matches('\r') != "<marisa_context>" {
        return None;
    }
    let (header, _) = rest.split_once('\n')?;
    let manifest = header
        .trim_end_matches('\r')
        .strip_prefix("<!--marisa_refs:")?
        .strip_suffix("-->")?;
    if !manifest.starts_with('{') || !manifest.ends_with('}') {
        return None;
    }
    Some((
        serde_json::from_str(manifest).ok()?,
        wire_suffix(text, "</marisa_context>")?,
    ))
}

fn wire_suffix<'a>(text: &'a str, closing: &str) -> Option<&'a str> {
    let (_, suffix) = text.split_once(&format!("\n{closing}"))?;
    (suffix.is_empty() || wire_separator_len(suffix) > 0).then_some(suffix)
}

fn wire_separator_len(text: &str) -> usize {
    ["\n\n", "\r\n\r\n"]
        .into_iter()
        .find(|separator| text.starts_with(separator))
        .map_or(0, str::len)
}

fn compact_label(text: &str) -> String {
    text.split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .take(100)
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::coordinator::defaults;

    fn test_core(root: &Path) -> Result<Arc<Core>> {
        Core::new(root.join("data"), root.to_owned(), Arc::new(|_, _| Ok(())))
    }

    fn project(core: &Core, name: &str) -> Result<String> {
        let project = core
            .db
            .project(None, &json!({"name":name}), &ApprovalMode::Auto)?;
        Ok(field(&project, "id")?.into())
    }

    fn folder(core: &Core, project: &str, alias: &str, path: &Path) -> Result<String> {
        let folder = core.db.folder(
            None,
            &json!({"projectId":project,"locationType":"local","alias":alias,"path":path}),
        )?;
        Ok(field(&folder, "id")?.into())
    }

    fn write(root: &Path, path: &str, text: &str) -> Result<()> {
        let path = root.join(path);
        fs::create_dir_all(path.parent().unwrap())?;
        fs::write(path, text)?;
        Ok(())
    }

    #[tokio::test]
    async fn workspace_search_prioritizes_exact_matches_and_skips_disconnected_or_hidden_paths(
    ) -> Result<()> {
        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project_id = project(&core, "search")?;
        let preferred = dir.path().join("preferred");
        let other = dir.path().join("other");
        for path in [
            "src/readme.txt",
            "README-other",
            "src/.hidden/file",
            "node_modules/noise",
        ] {
            write(&preferred, path, "")?;
        }
        write(&other, "README", "")?;
        let preferred_id = folder(&core, &project_id, "preferred", &preferred)?;
        folder(&core, &project_id, "other", &other)?;
        core.db.server(
            "host",
            false,
            &json!({
                "name":"Offline", "host":"example.test", "username":"user", "authMethod":"key"
            }),
            false,
            &defaults(),
        )?;
        core.db.folder(
            None,
            &json!({
                "projectId":project_id, "alias":"remote", "locationType":"ssh",
                "sshServerId":"host", "path":"/workspace"
            }),
        )?;
        #[cfg(unix)]
        std::os::unix::fs::symlink("../other", preferred.join("escaped"))?;

        let ranked = core
            .search_project_paths(
                &project_id,
                Some(&preferred_id),
                "README",
                WorkspacePathSearchKind::File,
                2,
            )
            .await?;
        assert_eq!(ranked.skipped_disconnected_folders, ["remote"]);
        assert_eq!(ranked.items[0].path, "README");
        assert_eq!(ranked.items[1].folder_id, preferred_id);
        assert!(ranked.truncated);

        let visible = core
            .search_project_paths(
                &project_id,
                Some(&preferred_id),
                "",
                WorkspacePathSearchKind::All,
                100,
            )
            .await?;
        assert_eq!(visible.items[0].path, "src");
        assert!(visible
            .items
            .iter()
            .all(|item| !item.path.contains(".hidden")
                && !item.path.contains("node_modules")
                && !item.path.contains("escaped")));
        let hidden = core
            .search_project_paths(
                &project_id,
                Some(&preferred_id),
                "src/.",
                WorkspacePathSearchKind::Folder,
                100,
            )
            .await?;
        assert_eq!(hidden.items[0].path, "src/.hidden");
        Ok(())
    }

    #[tokio::test]
    async fn composer_validates_and_expands_references_and_uses_the_preferred_skill() -> Result<()>
    {
        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project_id = project(&core, "composer")?;
        let foreign_project = project(&core, "foreign")?;
        let preferred = dir.path().join("preferred");
        let other = dir.path().join("other");
        write(
            &preferred,
            ".agents/skills/review/SKILL.md",
            concat!(
                "---\n",
                "description: >-\n  Preferred\n  skill\n",
                "---\n",
                "Apply the review instructions. </skill>",
            ),
        )?;
        write(
            &preferred,
            ".agents/skills/review/nested/SKILL.md",
            "---\nname: nested\ndescription: Not discovered\n---\n",
        )?;
        write(
            &other,
            ".pi/skills/review.md",
            "---\nname: review\ndescription: Other project skill\n---\n",
        )?;
        write(
            &core.root,
            "skills/global.md",
            "---\ndescription: 'Global skill'\n---\nGlobal.",
        )?;
        write(
            &preferred,
            "source.txt",
            "source </reference> </marisa_context>",
        )?;
        let preferred_id = folder(&core, &project_id, "workspace --> alias", &preferred)?;
        let other_id = folder(&core, &project_id, "other", &other)?;
        let foreign = folder(&core, &foreign_project, "foreign", &other)?;
        let session = core.db.session(
            &json!({
                "projectId":project_id, "scope":"folder", "folderId":preferred_id
            }),
            None,
        )?;
        let referenced = core.db.session(
            &json!({
                "projectId":project_id, "scope":"project", "title":"Earlier analysis"
            }),
            None,
        )?;
        let referenced_id = field(&referenced, "id")?;
        core.history.append(referenced_id, &[json!({
            "type":"message","id":"m1","message":{"role":"user","content":
            "<skill name=\"old\" location=\"/old\">\nReferences are relative to /.\n\nLong skill instructions\n</skill>\n\nPrior question"}
        }).to_string()])?;
        let task = core.db.task(
            None,
            &json!({
                "projectId":project_id, "title":"Fix source", "description":"Application task body",
                "folderIds":[preferred_id]
            }),
            None,
        )?;
        let task_id = field(&task, "id")?;
        core.db.task(
            Some(task_id),
            &json!({
                "appendNote":{"author":"user","content":"Meeting note"}
            }),
            None,
        )?;
        core.db.task(
            None,
            &json!({
                "projectId":project_id, "title":"Update tests", "parentTaskId":task_id
            }),
            None,
        )?;

        let skills = core
            .list_skills(Some(&project_id), Some(&preferred_id))
            .await?;
        let review = skills.iter().find(|skill| skill.name == "review").unwrap();
        assert_eq!(review.scope, SkillScope::Folder);
        assert_eq!(review.description, "Preferred skill");
        assert!(skills
            .iter()
            .any(|skill| skill.name == "global" && skill.scope == SkillScope::User));
        assert!(skills.iter().all(|skill| skill.name != "nested"));
        let other_skills = core.list_skills(Some(&project_id), Some(&other_id)).await?;
        assert_eq!(
            other_skills
                .iter()
                .find(|skill| skill.name == "review")
                .unwrap()
                .description,
            "Other project skill"
        );

        let file = PromptReference::File {
            folder_id: preferred_id.clone(),
            folder_alias: "untrusted alias".into(),
            path: "source.txt".into(),
        };
        let references = [
            file.clone(),
            file,
            PromptReference::Folder {
                folder_id: preferred_id,
                folder_alias: "untrusted alias".into(),
                path: "".into(),
            },
            PromptReference::Session {
                session_id: referenced_id.into(),
                title: "untrusted title".into(),
            },
            PromptReference::Task {
                task_id: task_id.into(),
                key: "fake-key".into(),
                title: "untrusted title".into(),
            },
        ];
        let text = " \t/skill:review\t Review this change";
        let expanded = core
            .expand_prompt(&session, text, &references, None)
            .await?;
        assert_eq!(expanded.title_source, text);
        assert!(expanded
            .text
            .starts_with("<skill name=\"review\" location=\""));
        assert!(expanded
            .text
            .contains("Apply the review instructions. <\\/skill>"));
        assert!(expanded.text.ends_with("\n\nReview this change"));
        assert!(expanded
            .text
            .contains("source <\\/reference> <\\/marisa_context>"));
        assert!(expanded.text.contains("Prior question"));
        assert!(expanded.text.contains("[/old]"));
        assert!(expanded.text.contains("Update tests"));
        assert!(expanded.text.contains("Meeting note"));
        assert!(!expanded.text.contains("Long skill instructions"));
        assert!(!expanded.text.contains("untrusted"));
        assert_eq!(expanded.text.matches("<reference kind=").count(), 4);
        let comment = expanded
            .text
            .split_once("<!--marisa_refs:")
            .unwrap()
            .1
            .split_once("-->")
            .unwrap()
            .0;
        let decoded: ReferenceComment = serde_json::from_str(comment)?;
        assert!(
            matches!(&decoded.refs[0], PromptReference::File { folder_alias, .. } if folder_alias == "workspace --> alias")
        );
        let summary = compact_prompt_text(&expanded.text);
        assert!(summary.starts_with("[/review]\n\n[Refs:"));
        assert!(!summary.contains("Apply the review instructions."));
        assert!(!summary.contains("Application task body"));

        let foreign_ref = PromptReference::Folder {
            folder_id: foreign,
            folder_alias: "".into(),
            path: "".into(),
        };
        assert!(core
            .expand_prompt(&session, "", &[foreign_ref], None)
            .await
            .is_err());
        let bad_id = PromptSkillInvocation {
            id: Some("/arbitrary/SKILL.md".into()),
            name: "review".into(),
        };
        assert!(core
            .expand_prompt(&session, "", &[], Some(&bad_id))
            .await
            .is_err());
        let skill_only = core.expand_prompt(&session, " /review", &[], None).await?;
        assert_eq!(skill_only.title_source, "/review");
        for unchanged in ["  /unknown\targ", "/BTW question"] {
            assert_eq!(
                core.expand_prompt(&session, unchanged, &[], None)
                    .await?
                    .text,
                unchanged
            );
        }
        Ok(())
    }

    #[test]
    fn compact_prompt_only_replaces_leading_wire_blocks() {
        let skill = "<skill name=\"review\" location=\"/review/SKILL.md\">\nReferences are relative to /review.\n\nPrivate instructions\n</skill>";
        let context = "<marisa_context>\n<!--marisa_refs:{\"refs\":[]}-->\nPrivate context\n</marisa_context>";
        for ordinary in [
            "<marisa_context>example</marisa_context>".to_owned(),
            "<marisa_context>\nno manifest\n</marisa_context>".to_owned(),
            "<marisa_context>\n<!--marisa_refs:{broken}-->\nExample\n</marisa_context>".to_owned(),
            "<marisa_context>\n<!--marisa_refs:{\"refs\":{}}-->\nExample\n</marisa_context>"
                .to_owned(),
            "<skill name=\"x\">\nhi\n</skill>".to_owned(),
            "<skill name=\"x\" location=\"/x\">\nhi\n</skill>".to_owned(),
            format!("Show this example:\n\n{context}\n\n{skill}"),
            format!(" {context}"),
            format!("{context}suffix"),
        ] {
            assert_eq!(compact_prompt_text(&ordinary), ordinary);
        }
        assert_eq!(compact_prompt_text(skill), "[/review]");
        assert_eq!(compact_prompt_text(context), "[Refs]");
        let body = format!("Actual question.\n\n{skill}\n\n{context}");
        assert_eq!(
            compact_prompt_text(&format!("{skill}\n\n{context}\n\n{body}")),
            format!("[/review]\n\n[Refs]\n\n{body}")
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn workspace_skill_links_cannot_discover_or_expand_outside_skills() -> Result<()> {
        use std::os::unix::fs::symlink;

        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project = project(&core, "skill links")?;
        let outside = dir.path().join("outside");
        let linked_source = dir.path().join("linked-source");
        let workspace = dir.path().join("workspace");
        for (file, name) in [
            ("source/root.md", "escaped-root"),
            ("subdir/SKILL.md", "escaped-dir"),
            ("file.md", "escaped-file"),
        ] {
            write(
                &outside,
                file,
                &format!("---\nname: {name}\ndescription: Outside skill\n---\nSecret"),
            )?;
        }
        write(
            &workspace,
            ".pi/skills/allowed/SKILL.md",
            "---\nname: allowed\ndescription: Local skill\n---\nAllowed",
        )?;
        fs::create_dir_all(workspace.join(".pi/skills/valid"))?;
        fs::create_dir_all(linked_source.join(".pi"))?;
        symlink(outside.join("source"), linked_source.join(".pi/skills"))?;
        symlink(outside.join("subdir"), workspace.join(".pi/skills/escaped"))?;
        symlink(
            outside.join("file.md"),
            workspace.join(".pi/skills/valid/SKILL.md"),
        )?;
        symlink(".", workspace.join(".pi/skills/cycle"))?;
        folder(&core, &project, "linked source", &linked_source)?;
        let id = folder(&core, &project, "workspace", &workspace)?;
        let session = core.db.session(
            &json!({"projectId":project,"scope":"folder","folderId":id}),
            None,
        )?;

        let skills = core.list_skills(Some(&project), Some(&id)).await?;
        let scoped: Vec<_> = skills
            .iter()
            .filter(|skill| skill.scope != SkillScope::User)
            .map(|skill| skill.name.as_str())
            .collect();
        assert_eq!(scoped, ["allowed"]);
        for name in ["escaped-root", "escaped-dir", "escaped-file"] {
            let invocation = PromptSkillInvocation {
                id: None,
                name: name.to_owned(),
            };
            assert!(core
                .expand_prompt(&session, "", &[], Some(&invocation))
                .await
                .is_err());
        }
        Ok(())
    }

    #[tokio::test]
    async fn remote_skill_catalog_excludes_local_workspace_and_global_skills() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project = project(&core, "hosts")?;
        let local = dir.path().join("local");
        write(
            &local,
            ".pi/skills/local-fixture.md",
            "---\ndescription: Local folder skill\n---\n",
        )?;
        write(
            &core.root,
            "skills/global-fixture.md",
            "---\ndescription: Global skill\n---\n",
        )?;
        let local_id = folder(&core, &project, "local", &local)?;
        core.db.server(
            "ssh-1",
            false,
            &json!({"name":"Remote","host":"example.test","username":"user","authMethod":"key"}),
            false,
            &defaults(),
        )?;
        let remote = core.db.folder(
            None,
            &json!({
                "projectId":project,"alias":"remote","locationType":"ssh",
                "sshServerId":"ssh-1","path":"/workspace"
            }),
        )?;
        assert!(core
            .list_skills(Some(&project), Some(field(&remote, "id")?))
            .await?
            .is_empty());
        for preferred in [None, Some(local_id.as_str())] {
            let skills = core.list_skills(Some(&project), preferred).await?;
            assert!(skills.iter().all(|skill| skill.node_host == "local"));
            for name in ["local-fixture", "global-fixture"] {
                assert!(skills.iter().any(|skill| skill.name == name));
            }
        }
        Ok(())
    }

    #[tokio::test]
    async fn workspace_search_recovers_matches_after_depth_or_entry_cap() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project = project(&core, "search fallback")?;
        let deep = dir.path().join("deep");
        let broad = dir.path().join("broad");
        let deep_path = "a/b/c/d/e/f/g/h/needle.txt";
        let broad_path = "nested/needle.txt";
        write(&deep, deep_path, "")?;
        write(&broad, broad_path, "")?;
        for n in 0..LOCAL_PATH_LIMIT {
            fs::File::create(broad.join(format!("noise-{n}.txt")))?;
        }
        folder(&core, &project, "deep", &deep)?;
        folder(&core, &project, "broad", &broad)?;
        let shallow = core
            .search_project_paths(&project, None, "", WorkspacePathSearchKind::All, 100)
            .await?;
        assert!(shallow.truncated);
        let targeted = core
            .search_project_paths(
                &project,
                None,
                "needle.txt",
                WorkspacePathSearchKind::File,
                10,
            )
            .await?;
        assert_eq!(
            targeted
                .items
                .iter()
                .map(|item| item.path.as_str())
                .collect::<Vec<_>>(),
            [broad_path, deep_path]
        );
        assert!(!targeted.truncated);
        Ok(())
    }

    #[tokio::test]
    async fn expansion_reports_context_budget_and_rejects_excess_references() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let core = test_core(dir.path())?;
        let project = project(&core, "budget")?;
        let path = dir.path().join("workspace");
        for name in ["first", "second", "third"] {
            write(&path, name, &"a".repeat(24_576))?;
        }
        let id = folder(&core, &project, "workspace", &path)?;
        let session = core.db.session(
            &json!({"projectId":project,"scope":"folder","folderId":id}),
            None,
        )?;
        let reference = |path: &str| PromptReference::File {
            folder_id: id.clone(),
            folder_alias: "workspace".to_owned(),
            path: path.to_owned(),
        };
        let refs = ["first", "second", "third"].map(reference);
        let expanded = core
            .expand_prompt(&session, "question", &refs, None)
            .await?;
        assert!(expanded
            .text
            .contains("\n[Reference content omitted: context budget reached]\n</reference>"));
        let excessive: Vec<_> = (0..=REFERENCE_LIMIT)
            .map(|n| reference(&n.to_string()))
            .collect();
        assert!(core
            .expand_prompt(&session, "question", &excessive, None)
            .await
            .err()
            .unwrap()
            .to_string()
            .contains("At most 20 references"));
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn ssh_search_command_preserves_literal_names_and_prunes_noise() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path().join("quoted' path");
        for path in [
            "src/line\nbreak.txt",
            "src/spaces and 'quotes'.txt",
            ".hidden/file",
            ".git/config",
        ] {
            write(&root, path, "")?;
        }
        let command = remote_path_command(root.to_str().unwrap(), false, REMOTE_PATH_DEPTH, None);
        let output = std::process::Command::new("sh")
            .arg("-c")
            .arg(command)
            .output()?;
        assert!(output.status.success());
        let paths = parse_remote_paths(&output.stdout, false, REMOTE_PATH_DEPTH, None);
        let mut entries: Vec<_> = paths
            .entries
            .into_iter()
            .map(|entry| (entry.path, entry.is_dir))
            .collect();
        entries.sort();
        assert_eq!(
            entries,
            [
                ("src".into(), true),
                ("src/line\nbreak.txt".into(), false),
                ("src/spaces and 'quotes'.txt".into(), false),
            ]
        );
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn ssh_targeted_search_matches_deep_and_literal_names() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let path = "a/b/c/d/e/f/g/h/needle[1].txt";
        write(dir.path(), path, "")?;
        write(dir.path(), "other/needle2.txt", "")?;
        let run = |depth, filter| -> Result<PathIndex> {
            let command = remote_path_command(dir.path().to_str().unwrap(), false, depth, filter);
            let output = std::process::Command::new("sh")
                .arg("-c")
                .arg(command)
                .output()?;
            assert!(
                output.status.success() && output.stderr.is_empty(),
                "{:?}",
                output.stderr
            );
            Ok(parse_remote_paths(&output.stdout, false, depth, filter))
        };
        let shallow = run(REMOTE_PATH_DEPTH, None)?;
        assert!(shallow.truncated);
        assert!(shallow.entries.iter().all(|entry| entry.path != path));
        let targeted = run(REMOTE_SEARCH_DEPTH, Some(("needle[1].txt", "workspace")))?;
        assert_eq!(targeted.entries.len(), 1);
        assert_eq!(targeted.entries[0].path, path);
        Ok(())
    }

    #[test]
    fn yaml_strings_support_literals_quotes_and_inline_comments() {
        let header = "name: 'it''s quoted' # note\ndescription: | #123\n  line one\n  line two\n";
        assert_eq!(
            yaml_string_field(header, "name").as_deref(),
            Some("it's quoted")
        );
        assert_eq!(
            yaml_string_field(header, "description").as_deref(),
            Some("line one\nline two")
        );
        assert_eq!(
            yaml_string_field("description: \"colons: \\x23\"\n", "description").as_deref(),
            Some("colons: #")
        );
        assert_eq!(
            yaml_string_field("description: tag#detail # note", "description").as_deref(),
            Some("tag#detail")
        );
    }
}
