use crate::{composer::skill_frontmatter, credentials, memory, models::*};
use anyhow::{ensure, Context, Result};
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use std::{
    collections::{BTreeSet, HashMap, HashSet},
    fs::{self, File},
    io::{Read, Write},
    path::{Path, PathBuf},
};

pub(crate) const MAX_BYTES: u64 = 256 * 1024;

#[derive(Default, Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Stored {
    disabled_paths: BTreeSet<String>,
    extra_paths: Vec<String>,
}

pub struct SkillsSettings {
    root: PathBuf,
    pub(crate) agent_dir: PathBuf,
    home: Option<PathBuf>,
}

fn string(path: &Path) -> String {
    path.to_string_lossy().into_owned()
}
fn resolve(path: &str, base: &Path, home: Option<&Path>) -> PathBuf {
    let p = Path::new(path);
    match (home, p.strip_prefix("~")) {
        (Some(home), Ok(rest)) => home.join(rest),
        _ => base.join(p),
    }
}

pub(crate) struct Header<'a> {
    body: &'a str,
    pub name: String,
    pub description: String,
    pub disable_model_invocation: bool,
}
impl<'a> Header<'a> {
    pub(crate) fn parse(path: &Path, content: &'a str) -> Result<Self> {
        ensure!(
            content.len() as u64 <= MAX_BYTES && !content.contains('\0'),
            "技能文件必须是 256 KiB 以内的文本"
        );
        let (header, body) = skill_frontmatter(content).context("缺少 YAML frontmatter")?;
        let yaml: serde_yaml_ng::Mapping = serde_yaml_ng::from_str(header)?;
        let field = |key: &str| {
            yaml.get(key)
                .and_then(|v| v.as_str())
                .map(str::trim)
                .filter(|v| !v.is_empty())
        };
        let description = field("description")
            .context("缺少有效的 description")?
            .to_owned();
        let fallback = if path.ends_with("SKILL.md") {
            path.parent().and_then(Path::file_name)
        } else {
            path.file_stem()
        };
        let name = if yaml.contains_key("name") {
            field("name").context("name 必须是非空字符串")?
        } else {
            fallback
                .and_then(|n| n.to_str())
                .context("无效的技能路径")?
        };
        Ok(Self {
            body: body.trim(),
            name: name.to_owned(),
            description,
            disable_model_invocation: yaml
                .get("disable-model-invocation")
                .and_then(|v| v.as_bool())
                == Some(true),
        })
    }
}

fn read_text(dir: &Dir, path: &Path) -> Result<String> {
    let mut options = cap_std::fs::OpenOptions::new();
    options.read(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK);
    }
    let file = dir.open_with(path, &options)?;
    bounded_text(file)
}

fn bounded_text(file: cap_std::fs::File) -> Result<String> {
    let meta = file.metadata()?;
    ensure!(
        meta.is_file() && meta.len() <= MAX_BYTES,
        "需要 256 KiB 以内的常规文件"
    );
    let mut content = String::new();
    file.take(MAX_BYTES + 1).read_to_string(&mut content)?;
    ensure!(
        content.len() as u64 <= MAX_BYTES && !content.contains('\0'),
        "文件过大或包含二进制数据"
    );
    Ok(content)
}

fn open_dir(path: &Path) -> Result<Dir> {
    Ok(Dir::open_ambient_dir(path, cap_std::ambient_authority())?)
}

// Reopen a previously canonical path without following links introduced after discovery.
// Pin each component before opening its child, including the skill's final directory.
pub(crate) fn open_canonical_dir(path: &Path) -> Result<Dir> {
    ensure!(path.is_absolute(), "技能路径必须是绝对路径");
    let root = path.ancestors().last().context("缺少文件系统根目录")?;
    let mut handle = open_dir(root)?.into_std_file();
    for component in path.strip_prefix(root)?.components() {
        ensure!(
            matches!(component, std::path::Component::Normal(_)),
            "无效的技能路径"
        );
        handle = cap_primitives::fs::open_dir_nofollow(&handle, Path::new(component.as_os_str()))?;
    }
    Ok(Dir::from_std_file(handle))
}

// Write through the opened directory handle so replacing an ancestor with a symlink cannot
// redirect the rename. The same operation works for user-owned skills outside Marisa.
fn atomic_skill(dir: &Dir, name: &Path, content: &str, create: bool) -> Result<()> {
    let tmp = format!(".marisa-{}.tmp", uuid::Uuid::new_v4());
    let mut options = cap_std::fs::OpenOptions::new();
    options.write(true).create_new(true);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    let mut file = dir.open_with(&tmp, &options)?;
    let result = (|| {
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        drop(file);
        if create {
            // Publishing with link fails atomically when another writer has created SKILL.md.
            dir.hard_link(&tmp, dir, name)?;
            dir.remove_file(&tmp)
        } else {
            dir.rename(&tmp, dir, name)
        }
    })();
    if result.is_err() {
        let _ = dir.remove_file(&tmp);
    }
    Ok(result?)
}

fn entries(dir: &Dir, path: &Path) -> Vec<PathBuf> {
    let mut children: Vec<_> = dir
        .read_dir(path)
        .into_iter()
        .flatten()
        .flatten()
        .map(|entry| entry.file_name())
        .filter(|name| {
            let name = name.to_string_lossy();
            !name.starts_with('.') && !name.eq_ignore_ascii_case("node_modules")
        })
        .map(|name| path.join(name))
        .collect();
    children.sort();
    children
}

fn discover_files(dir: &Dir) -> Vec<PathBuf> {
    let mut files = Vec::new();
    let mut pending = vec![PathBuf::new()];
    let mut visited = HashSet::new();
    while let Some(rel) = pending.pop() {
        let at = if rel.as_os_str().is_empty() {
            Path::new(".")
        } else {
            &rel
        };
        let Ok(canonical) = dir.canonicalize(at) else {
            continue;
        };
        if !visited.insert(canonical) {
            continue;
        }
        let declared = rel.join("SKILL.md");
        if dir.symlink_metadata(&declared).is_ok() {
            files.push(declared);
            continue;
        }
        let mut subdirs = Vec::new();
        for child in entries(dir, at) {
            let child = child.strip_prefix(".").unwrap_or(&child).to_owned();
            if dir.metadata(&child).is_ok_and(|m| m.is_dir()) {
                subdirs.push(child);
            } else if rel.as_os_str().is_empty() && child.extension().is_some_and(|s| s == "md") {
                files.push(child);
            }
        }
        pending.extend(subdirs.into_iter().rev());
    }
    files
}

fn eligible_support_path(path: &Path) -> bool {
    path.to_str().is_some_and(|path| {
        path.split(std::path::is_separator).all(|part| {
            !part.is_empty()
                && !part.starts_with('.')
                && !part.eq_ignore_ascii_case("node_modules")
                && !part.eq_ignore_ascii_case("SKILL.md")
        })
    })
}

fn support_parent(root: &Dir, path: &Path) -> Result<Dir> {
    ensure!(eligible_support_path(path), "无效的附属文件路径");
    let mut dir = root.try_clone()?.into_std_file();
    for part in path.parent().context("缺少父目录")?.components() {
        dir = cap_primitives::fs::open_dir_nofollow(&dir, Path::new(part.as_os_str()))?;
    }
    Ok(Dir::from_std_file(dir))
}

pub(crate) fn read_support(root: &Dir, path: &Path) -> Result<String> {
    let parent = support_parent(root, path)?;
    let name = path.file_name().context("缺少文件名")?;
    ensure!(parent.symlink_metadata(name)?.is_file(), "需要常规附属文件");
    let mut options = cap_std::fs::OpenOptions::new();
    options
        .read(true)
        ._cap_fs_ext_follow(cap_primitives::fs::FollowSymlinks::No);
    #[cfg(unix)]
    {
        use cap_std::fs::OpenOptionsExt;
        options.custom_flags(libc::O_NONBLOCK | libc::O_NOFOLLOW);
    }
    bounded_text(parent.open_with(name, &options)?)
}

fn supporting(dir: &Dir) -> Vec<String> {
    let mut out = Vec::new();
    let mut pending = entries(dir, Path::new("."));
    pending.reverse();
    while let Some(path) = pending.pop() {
        let path = path.strip_prefix(".").unwrap_or(&path);
        let Ok(parent) = support_parent(dir, path) else {
            continue;
        };
        let Some(name) = path.file_name() else {
            continue;
        };
        let Ok(meta) = parent.symlink_metadata(name) else {
            continue;
        };
        if meta.is_dir() {
            if let Ok(child) =
                cap_primitives::fs::open_dir_nofollow(&parent.into_std_file(), Path::new(name))
            {
                pending.extend(
                    entries(&Dir::from_std_file(child), Path::new("."))
                        .into_iter()
                        .rev()
                        .filter_map(|entry| Some(path.join(entry.file_name()?))),
                );
            }
        } else if meta.is_file() {
            out.push(
                path.to_string_lossy()
                    .replace(std::path::MAIN_SEPARATOR, "/"),
            );
            if out.len() == 64 {
                break;
            }
        }
    }
    out.sort();
    out
}

impl SkillsSettings {
    pub fn new(root: &Path) -> Self {
        #[cfg(test)]
        let (home, agent_dir) = (Some(root.join("home")), root.join("pi-agent"));
        #[cfg(not(test))]
        let (home, agent_dir) = {
            let home = dirs::home_dir();
            let agent = std::env::var("PI_CODING_AGENT_DIR")
                .ok()
                .filter(|s| !s.is_empty())
                .map(|path| {
                    resolve(
                        &path,
                        &std::env::current_dir().unwrap_or_default(),
                        home.as_deref(),
                    )
                })
                .unwrap_or_else(|| home.as_deref().unwrap_or(root).join(".pi/agent"));
            (home, agent)
        };
        Self {
            root: root.into(),
            agent_dir,
            home,
        }
    }
    fn lock(&self, write: bool) -> Result<File> {
        credentials::settings_lock(&self.root.join("skills-settings.lock"), write)
    }
    fn load(&self) -> Result<Stored> {
        match fs::read(self.root.join("skills-settings.json")) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Stored::default()),
            Err(e) => Err(e.into()),
        }
    }
    fn save(&self, stored: &Stored) -> Result<()> {
        credentials::atomic(
            &self.root.join("skills-settings.json"),
            &serde_json::to_vec_pretty(stored)?,
        )
    }
    fn user_skill_sources(
        &self,
        stored: &Stored,
    ) -> (Vec<(SkillSourceKind, PathBuf)>, Vec<SkillCustomPathEntry>) {
        use SkillSourceKind::*;
        let mut sources = vec![
            (Marisa, self.root.join("skills")),
            (Pi, self.agent_dir.join("skills")),
        ];
        if let Some(home) = &self.home {
            sources.extend([
                (Agents, home.join(".agents/skills")),
                (Claude, home.join(".claude/skills")),
            ]);
        }
        let mut extra = Vec::new();
        let settings = fs::read(self.agent_dir.join("settings.json"))
            .ok()
            .and_then(|bytes| serde_json::from_slice::<serde_json::Value>(&bytes).ok());
        let pi_paths = settings
            .as_ref()
            .and_then(|s| s["skills"].as_array())
            .into_iter()
            .flatten()
            .filter_map(|v| v.as_str())
            .filter(|s| !s.is_empty())
            .map(|s| (PiSettings, s, &self.agent_dir));
        for (kind, path, base) in pi_paths.chain(
            stored
                .extra_paths
                .iter()
                .map(|s| (Custom, s.as_str(), &self.root)),
        ) {
            let p = resolve(path, base, self.home.as_deref());
            extra.push(SkillCustomPathEntry {
                path: path.into(),
                resolved_path: string(&p),
                exists: p.exists(),
                source: if kind == Custom {
                    SkillPathSource::Marisa
                } else {
                    SkillPathSource::PiSettings
                },
            });
            sources.push((kind, p));
        }
        (sources, extra)
    }
    pub fn session_skills_config(&self, plugin_dirs: Vec<PathBuf>) -> Result<SessionSkillsConfig> {
        let _lock = self.lock(false)?;
        let stored = self.load()?;
        let mut skills = Vec::new();
        self.scan(&stored, plugin_dirs, false, |item, source_root, body| {
            let base = Path::new(&item.id)
                .parent()
                .expect("canonical skill file has a parent");
            skills.push(SessionSkillEntry {
                name: item.name.clone(),
                description: item.description.clone(),
                file_path: item.id.clone(),
                base_dir: string(base),
                source_root: string(source_root),
                body: body.to_owned(),
                disable_model_invocation: item.disable_model_invocation,
                inline: None,
            });
        });
        Ok(SessionSkillsConfig {
            skills,
            inline: None,
        })
    }
    pub fn session_prompt_templates(&self) -> Result<Vec<SessionPromptTemplateEntry>> {
        let dir = self.agent_dir.join("prompts");
        let entries = match fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e.into()),
        };
        let mut paths = Vec::new();
        for entry in entries.flatten() {
            let path = entry.path();
            if path.extension().and_then(|e| e.to_str()) != Some("md") {
                continue;
            }
            let Ok(meta) = fs::metadata(&path) else {
                continue;
            };
            if meta.is_file() {
                paths.push(path);
            }
        }
        paths.sort();
        let mut templates = Vec::new();
        let mut seen = HashSet::new();
        for path in paths {
            let Some(name) = path
                .file_stem()
                .and_then(|s| s.to_str())
                .map(str::trim)
                .filter(|s| !s.is_empty())
            else {
                continue;
            };
            if !seen.insert(name.to_owned()) {
                continue;
            }
            let Ok(raw) = fs::read_to_string(&path) else {
                continue;
            };
            if raw.len() as u64 > MAX_BYTES || raw.contains('\0') {
                continue;
            }
            let raw = raw.strip_prefix('\u{feff}').unwrap_or(&raw);
            let (mut description, argument_hint, body) = match skill_frontmatter(raw) {
                Some((header, body)) => {
                    let yaml = serde_yaml_ng::from_str::<serde_yaml_ng::Mapping>(header).ok();
                    let field = |key: &str| {
                        yaml.as_ref()
                            .and_then(|map| map.get(key))
                            .and_then(|v| v.as_str())
                            .map(str::to_owned)
                    };
                    (
                        field("description").unwrap_or_default(),
                        field("argument-hint"),
                        body,
                    )
                }
                None => (String::new(), None, raw),
            };
            if description.is_empty() {
                if let Some(first_line) = body.lines().find(|line| !line.trim().is_empty()) {
                    let mut chars = first_line.chars();
                    description = chars.by_ref().take(60).collect();
                    if chars.next().is_some() {
                        description.push_str("...");
                    }
                }
            }
            templates.push(SessionPromptTemplateEntry {
                name: name.to_owned(),
                description,
                argument_hint: argument_hint.filter(|s| !s.is_empty()),
                content: body.to_owned(),
                file_path: string(&path),
            });
        }
        Ok(templates)
    }
    fn owned_root(&self, file: &Path) -> Option<(PathBuf, PathBuf)> {
        for root in [self.root.join("skills"), self.agent_dir.join("skills")] {
            let Ok(rel) = file.strip_prefix(&root) else {
                continue;
            };
            if !fs::symlink_metadata(&root).is_ok_and(|m| m.is_dir()) || rel.as_os_str().is_empty()
            {
                continue;
            }
            let Ok(base) = root.canonicalize() else {
                continue;
            };
            if !file.canonicalize().is_ok_and(|p| p == base.join(rel))
                || !fs::symlink_metadata(file).is_ok_and(|m| m.is_file())
            {
                continue;
            }
            if file.ends_with("SKILL.md") && rel.parent().is_none_or(|p| p.as_os_str().is_empty()) {
                continue;
            }
            return Some((root, rel.into()));
        }
        None
    }
    fn overview(&self, stored: &Stored, list_supporting: bool) -> SkillsOverview {
        let plugins = crate::plugins::contributions(&self.root, false);
        self.scan(stored, plugins.skill_dirs, list_supporting, |_, _, _| {})
    }

    fn scan(
        &self,
        stored: &Stored,
        plugin_dirs: Vec<PathBuf>,
        list_supporting: bool,
        mut on_enabled: impl FnMut(&ManagedSkillItem, &Path, &str),
    ) -> SkillsOverview {
        let (mut sources, extra_paths) = self.user_skill_sources(stored);
        sources.extend(
            plugin_dirs
                .into_iter()
                .map(|path| (SkillSourceKind::Plugin, path)),
        );
        let mut overview = SkillsOverview {
            marisa_skills_dir: string(&self.root.join("skills")),
            pi_skills_dir: Some(string(&self.agent_dir.join("skills"))),
            skills: vec![],
            diagnostics: vec![],
            extra_paths,
        };
        let mut ids = HashSet::new();
        let mut winners = HashMap::<String, String>::new();
        for (source, path) in sources {
            let (dir, base, source_root, files) = if source == SkillSourceKind::Plugin {
                let Ok(dir) = open_canonical_dir(&path) else {
                    continue;
                };
                let files = discover_files(&dir);
                (dir, path.clone(), path, files)
            } else if path.is_file() {
                if path.extension().is_none_or(|s| s != "md") {
                    continue;
                }
                let Some(parent) = path.parent() else {
                    continue;
                };
                let Ok(root) = parent.canonicalize() else {
                    continue;
                };
                let Ok(dir) = open_canonical_dir(&root) else {
                    continue;
                };
                (
                    dir,
                    parent.to_owned(),
                    root,
                    vec![PathBuf::from(path.file_name().unwrap())],
                )
            } else {
                let Some(parent) = path.parent() else {
                    continue;
                };
                let Some(name) = path.file_name() else {
                    continue;
                };
                let Ok(parent) = parent.canonicalize() else {
                    continue;
                };
                let root = parent.join(name);
                let Ok(dir) = open_canonical_dir(&root) else {
                    continue;
                };
                let files = discover_files(&dir);
                (dir, path, root, files)
            };
            for rel in files {
                let file = base.join(&rel);
                let result = (|| -> Result<_> {
                    let text = read_text(&dir, &rel)?;
                    let header = Header::parse(&file, &text)?;
                    let canonical = source_root.join(dir.canonicalize(&rel)?);
                    let id = string(&canonical);
                    if !ids.insert(id.clone()) {
                        return Ok(None);
                    }
                    let enabled = !stored.disabled_paths.contains(&id);
                    let shadowed_by = winners.get(&header.name).cloned();
                    if enabled && shadowed_by.is_none() {
                        winners.insert(header.name.clone(), string(&file));
                    }
                    let parent = file.parent().context("缺少父目录")?;
                    let editable = source != SkillSourceKind::Plugin
                        && dir.symlink_metadata(&rel)?.is_file()
                        && !fs::symlink_metadata(&base)?.is_symlink()
                        && canonical == source_root.join(&rel);
                    let supporting_files = if list_supporting && file.ends_with("SKILL.md") {
                        supporting(
                            &dir.open_dir(
                                rel.parent()
                                    .filter(|p| !p.as_os_str().is_empty())
                                    .unwrap_or(Path::new(".")),
                            )?,
                        )
                    } else {
                        vec![]
                    };
                    let item = ManagedSkillItem {
                        id,
                        name: header.name,
                        description: header.description,
                        disable_model_invocation: header.disable_model_invocation,
                        source,
                        file_path: string(&file),
                        base_dir: string(parent),
                        enabled,
                        editable,
                        deletable: self.owned_root(&file).is_some(),
                        supporting_files,
                        shadowed_by,
                    };
                    if item.enabled && item.shadowed_by.is_none() {
                        on_enabled(&item, &source_root, header.body);
                    }
                    Ok(Some(item))
                })();
                match result {
                    Ok(Some(item)) => overview.skills.push(item),
                    Ok(None) => (),
                    Err(e) => overview.diagnostics.push(SkillDiagnostic {
                        file_path: string(&file),
                        source,
                        message: format!("{e:#}"),
                    }),
                }
            }
        }
        overview
    }
    pub fn get_skills_overview(&self) -> Result<SkillsOverview> {
        let _lock = self.lock(false)?;
        Ok(self.overview(&self.load()?, true))
    }
    pub(crate) fn enabled_skill_files(&self) -> Result<Vec<(ManagedSkillItem, String)>> {
        let _lock = self.lock(false)?;
        let mut result = Vec::new();
        let plugins = crate::plugins::contributions(&self.root, false);
        self.scan(&self.load()?, plugins.skill_dirs, false, |item, _, body| {
            result.push((item.clone(), body.to_owned()));
        });
        Ok(result)
    }
    fn find(&self, stored: &Stored, id: &str, supporting: bool) -> Result<ManagedSkillItem> {
        self.overview(stored, supporting)
            .skills
            .into_iter()
            .find(|s| s.id == id)
            .context("未找到用户技能")
    }
    pub fn read_skill_content(
        &self,
        id: &str,
        relative_path: Option<&str>,
    ) -> Result<SkillFileContent> {
        let _lock = self.lock(false)?;
        let skill = self.find(&self.load()?, id, false)?;
        let main = Path::new(&skill.id);
        let (base, relative) = match relative_path {
            Some(p) => {
                ensure!(
                    Path::new(&skill.file_path).ends_with("SKILL.md") && !p.is_empty(),
                    "技能没有附属文件目录"
                );
                let base = Path::new(&skill.base_dir).canonicalize()?;
                ensure!(
                    main.parent() == Some(base.as_path()),
                    "技能主文件链接指向其他目录"
                );
                (base, memory::relative(p)?)
            }
            None => (
                main.parent().context("缺少父目录")?.to_owned(),
                Path::new(main.file_name().unwrap()),
            ),
        };
        let dir = open_canonical_dir(&base)?;
        let content = if relative_path.is_some() {
            read_support(&dir, relative)?
        } else {
            read_text(&dir, relative)?
        };
        if relative_path.is_some() {
            ensure!(
                !content
                    .chars()
                    .any(|c| c.is_control() && !matches!(c, '\n' | '\r' | '\t' | '\x0c')),
                "附属文件包含二进制数据"
            );
        }
        Ok(SkillFileContent {
            id: id.into(),
            file_path: string(&base.join(relative)),
            content,
            editable: relative_path.is_none() && skill.editable,
        })
    }
    pub fn create_skill(&self, input: CreateSkillInput) -> Result<ManagedSkillItem> {
        let _lock = self.lock(true)?;
        let stored = self.load()?;
        let name = &input.name;
        ensure!(
            !name.is_empty()
                && name.len() <= 64
                && name.split('-').all(|part| !part.is_empty()
                    && part
                        .bytes()
                        .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())),
            "无效的技能名称"
        );
        ensure!(
            !input.description.trim().is_empty()
                && input.description.chars().count() <= 1024
                && !input.description.contains('\0'),
            "无效的技能描述"
        );
        ensure!(!input.body.contains('\0'), "正文含 NUL");
        let flag = if input.disable_model_invocation {
            "disable-model-invocation: true\n"
        } else {
            ""
        };
        let content = format!(
            "---\nname: {}\ndescription: {}\n{flag}---\n\n{}",
            serde_json::to_string(name)?,
            serde_json::to_string(&input.description)?,
            input.body
        );
        ensure!(content.len() as u64 <= MAX_BYTES, "技能文件过大");
        let path = self.root.join("skills");
        let app = open_canonical_dir(&self.root.canonicalize()?)?;
        match app.create_dir("skills") {
            Ok(()) => (),
            Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => (),
            Err(e) => return Err(e.into()),
        }
        let root = Dir::from_std_file(cap_primitives::fs::open_dir_nofollow(
            &app.into_std_file(),
            Path::new("skills"),
        )?);
        ensure!(
            root.symlink_metadata("SKILL.md")
                .is_err_and(|e| e.kind() == std::io::ErrorKind::NotFound),
            "skills 根目录已定义技能"
        );
        root.create_dir(name)?;
        let dir = Dir::from_std_file(cap_primitives::fs::open_dir_nofollow(
            &root.try_clone()?.into_std_file(),
            Path::new(name),
        )?);
        if let Err(e) = atomic_skill(&dir, Path::new("SKILL.md"), &content, true) {
            let _ = root.remove_dir(name);
            return Err(e);
        }
        self.find(
            &stored,
            &string(&path.join(name).join("SKILL.md").canonicalize()?),
            true,
        )
    }
    pub fn update_skill(&self, input: UpdateSkillInput) -> Result<ManagedSkillItem> {
        let _lock = self.lock(true)?;
        let stored = self.load()?;
        let skill = self.find(&stored, &input.id, false)?;
        ensure!(skill.editable, "技能不可编辑");
        let path = Path::new(&skill.file_path);
        Header::parse(path, &input.content)?;
        ensure!(string(&path.canonicalize()?) == input.id, "技能路径已变更");
        let dir = open_canonical_dir(Path::new(&input.id).parent().unwrap())?;
        let name = Path::new(path.file_name().unwrap());
        ensure!(
            dir.symlink_metadata(name)?.is_file(),
            "技能文件不是常规文件"
        );
        atomic_skill(&dir, name, &input.content, false)?;
        self.find(&stored, &input.id, true)
    }
    pub fn delete_skill(&self, id: &str) -> Result<bool> {
        let _lock = self.lock(true)?;
        let mut stored = self.load()?;
        let skill = self.find(&stored, id, false)?;
        let (root, rel) = self
            .owned_root(Path::new(&skill.file_path))
            .context("技能不可删除")?;
        let canonical = Path::new(id);
        let mut base = canonical;
        for _ in rel.components() {
            base = base.parent().context("无效的技能路径")?;
        }
        ensure!(
            canonical == base.join(&rel) && root.canonicalize()? == base,
            "技能路径已变更"
        );
        let dir = open_canonical_dir(base)?;
        if rel.ends_with("SKILL.md") {
            let parent = rel.parent().unwrap();
            ensure!(
                !parent.as_os_str().is_empty()
                    && dir.symlink_metadata(parent)?.is_dir()
                    && dir.canonicalize(parent)? == parent,
                "无效的技能目录"
            );
            dir.remove_dir_all(parent)?;
        } else {
            dir.remove_file(&rel)?;
        }
        if stored.disabled_paths.remove(id) {
            self.save(&stored)?;
        }
        Ok(true)
    }
    pub fn set_skill_enabled(&self, input: SetSkillEnabledInput) -> Result<SkillsOverview> {
        let _lock = self.lock(true)?;
        let mut stored = self.load()?;
        if !(input.enabled && stored.disabled_paths.remove(&input.id)) {
            self.find(&stored, &input.id, false)?;
            if !input.enabled {
                stored.disabled_paths.insert(input.id);
            }
        }
        self.save(&stored)?;
        Ok(self.overview(&stored, true))
    }
    pub fn save_skill_extra_paths(&self, input: SaveSkillPathsInput) -> Result<SkillsOverview> {
        let _lock = self.lock(true)?;
        let mut stored = self.load()?;
        let mut seen = HashSet::new();
        let mut paths = Vec::new();
        for path in input.extra_paths {
            ensure!(!path.contains('\0'), "路径包含 NUL");
            let path = path.trim();
            if path.is_empty() {
                continue;
            }
            let resolved = resolve(path, &self.root, self.home.as_deref());
            if seen.insert(resolved.canonicalize().unwrap_or(resolved)) {
                paths.push(path.to_owned());
            }
        }
        stored.extra_paths = paths;
        self.save(&stored)?;
        Ok(self.overview(&stored, true))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn create_input(name: &str) -> CreateSkillInput {
        CreateSkillInput {
            name: name.into(),
            description: "a: \"quoted\" # description\nsecond line".into(),
            body: "Instructions".into(),
            disable_model_invocation: true,
        }
    }
    fn write(path: &Path, content: &str) -> Result<()> {
        fs::create_dir_all(path.parent().unwrap())?;
        Ok(fs::write(path, content)?)
    }

    #[test]
    fn source_precedence_disabled_winner_and_external_paths() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let settings = SkillsSettings::new(tmp.path());
        let marisa = settings.create_skill(create_input("review"))?;
        let pi = settings.agent_dir.join("skills").join("review.md");
        let home = settings.home.as_ref().unwrap();
        for path in [
            &pi,
            &home.join(".agents/skills/review.md"),
            &home.join(".claude/skills/review.md"),
            &settings.agent_dir.join("configured/review.md"),
            &tmp.path().join("extra/review.md"),
        ] {
            write(path, "---\ndescription: review\n---\n")?;
        }
        write(
            &settings.agent_dir.join("settings.json"),
            r#"{"skills":["configured"]}"#,
        )?;
        let all = settings.save_skill_extra_paths(SaveSkillPathsInput {
            extra_paths: vec![
                " extra ".into(),
                "extra".into(),
                "missing".into(),
                "".into(),
            ],
        })?;
        use SkillSourceKind::*;
        assert_eq!(
            all.skills.iter().map(|s| s.source).collect::<Vec<_>>(),
            [Marisa, Pi, Agents, Claude, PiSettings, Custom]
        );
        assert!(all.skills[1..]
            .iter()
            .all(|s| s.shadowed_by.as_deref() == Some(&marisa.file_path)));
        assert!(all.skills[1].deletable && all.skills[2..].iter().all(|s| !s.deletable));
        assert_eq!(all.extra_paths.len(), 3);
        assert!(!all.extra_paths[2].exists);
        let toggle = |enabled| {
            settings.set_skill_enabled(SetSkillEnabledInput {
                id: marisa.id.clone(),
                enabled,
            })
        };
        let off = toggle(false)?;
        assert!(!off.skills[0].enabled && off.skills[1].shadowed_by.is_none());
        assert_eq!(off.skills[2].shadowed_by, Some(string(&pi)));
        let session = settings.session_skills_config(vec![])?;
        assert_eq!(session.skills.len(), 1);
        assert_eq!(session.skills[0].file_path, string(&pi.canonicalize()?));
        assert_eq!(session.skills[0].name, "review");
        let on = toggle(true)?;
        assert!(on.skills[0].enabled);
        assert!(settings.delete_skill(&on.skills[5].id).is_err());
        assert!(settings.delete_skill(&on.skills[1].id)?);
        assert!(!pi.exists());
        assert!(settings
            .save_skill_extra_paths(SaveSkillPathsInput {
                extra_paths: vec![]
            })?
            .skills
            .iter()
            .all(|s| s.source != Custom));
        Ok(())
    }

    #[test]
    fn edit_create_delete_supporting_and_diagnostics() -> Result<()> {
        let tmp = tempfile::tempdir()?;
        let settings = SkillsSettings::new(tmp.path());
        for name in ["", "bad--name", "../oops", "UPPER", &"a".repeat(65)] {
            assert!(settings.create_skill(create_input(name)).is_err());
        }
        let item = settings.create_skill(create_input("my-skill"))?;
        let snapshot = settings.session_skills_config(vec![])?.skills.remove(0);
        assert_eq!(
            snapshot.source_root,
            string(&tmp.path().join("skills").canonicalize()?)
        );
        assert_eq!(snapshot.body, "Instructions");
        assert_eq!(item.description, create_input("my-skill").description);
        assert!(item.editable && item.deletable && item.disable_model_invocation);
        assert!(settings.create_skill(create_input("my-skill")).is_err());
        for (file, text) in [
            ("notes/a.txt", "support"),
            ("z.txt", "more"),
            (".env", "secret"),
            ("notes/.token", "secret"),
            ("notes/SKILL.md", "skip"),
            ("lower/skill.md", "skip"),
            ("mixed/Skill.MD", "skip"),
            ("NODE_MODULES/a.js", "skip"),
            ("node_modules/dep", "skip"),
            ("binary", "\0"),
        ] {
            write(&Path::new(&item.base_dir).join(file), text)?;
        }
        write(
            &tmp.path().join("skills/broken/SKILL.md"),
            "---\nname: broken\n---\n",
        )?;
        let all = settings.get_skills_overview()?;
        assert_eq!(all.diagnostics.len(), 1);
        assert_eq!(
            all.skills[0].supporting_files,
            ["binary", "notes/a.txt", "z.txt"]
        );
        let support = settings.read_skill_content(&item.id, Some("notes/a.txt"))?;
        assert_eq!(support.content, "support");
        assert!(!support.editable);
        for p in [
            "../another",
            "/absolute",
            "binary",
            ".env",
            "notes/.token",
            "notes/./a.txt",
            "node_modules/dep",
            "SKILL.md",
            "notes/SKILL.md",
            "lower/skill.md",
            "mixed/Skill.MD",
            "skill.md",
            "Skill.MD",
            "NODE_MODULES/a.js",
        ] {
            assert!(settings.read_skill_content(&item.id, Some(p)).is_err());
        }
        assert!(settings
            .read_skill_content(&string(&tmp.path().join("skills-settings.json")), None)
            .is_err());
        for invalid in [
            "missing frontmatter",
            "---\ndescription: []\n---\n",
            "---\ndescription: yes\nname: ''\n---\n",
            "---\ndescription: \"unterminated\n---\n",
            &"x".repeat(MAX_BYTES as usize + 1),
        ] {
            assert!(settings
                .update_skill(UpdateSkillInput {
                    id: item.id.clone(),
                    content: invalid.into()
                })
                .is_err());
        }
        let content = "---\nname: updated\ndescription: Updated\n---\nnew body";
        assert_eq!(
            settings
                .update_skill(UpdateSkillInput {
                    id: item.id.clone(),
                    content: content.into()
                })?
                .name,
            "updated"
        );
        assert_eq!(
            settings.read_skill_content(&item.id, None)?.content,
            content
        );
        settings.set_skill_enabled(SetSkillEnabledInput {
            id: item.id.clone(),
            enabled: false,
        })?;
        assert!(settings.delete_skill(&item.id)?);
        assert!(!Path::new(&item.base_dir).exists());
        assert!(settings.session_skills_config(vec![])?.skills.is_empty());
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn links_cannot_escape_supporting_or_managed_directories() -> Result<()> {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir()?;
        let outside = tempfile::tempdir()?;
        let settings = SkillsSettings::new(root.path());
        let marker = outside.path().join("private.md");
        write(&marker, "---\ndescription: private\n---\nsecret")?;
        symlink(outside.path(), root.path().join("skills"))?;
        assert!(settings.create_skill(create_input("escape")).is_err());
        assert!(settings.get_skills_overview()?.skills.is_empty());
        assert!(settings.session_skills_config(vec![])?.skills.is_empty());
        fs::remove_file(root.path().join("skills"))?;
        let item = settings.create_skill(create_input("safe"))?;
        symlink(outside.path(), Path::new(&item.base_dir).join("linked"))?;
        assert!(settings
            .read_skill_content(&item.id, Some("linked/private.md"))
            .is_err());
        assert!(settings.get_skills_overview()?.skills[0]
            .supporting_files
            .is_empty());
        let base = Path::new(&item.base_dir);
        write(&base.join("docs/public.md"), "public")?;
        symlink("docs/public.md", base.join("alias"))?;
        symlink("docs", base.join("alias-dir"))?;
        symlink(&marker, root.path().join("skills/escaped.md"))?;
        assert_eq!(settings.get_skills_overview()?.skills.len(), 1);
        assert_eq!(
            settings.get_skills_overview()?.skills[0].supporting_files,
            ["docs/public.md"]
        );
        assert_eq!(settings.session_skills_config(vec![])?.skills.len(), 1);
        for alias in ["alias", "alias-dir/public.md"] {
            assert!(settings.read_skill_content(&item.id, Some(alias)).is_err());
        }
        assert!(settings.delete_skill(&item.id)?);
        assert!(marker.exists());
        Ok(())
    }

    #[test]
    fn root_lowercase_skill_md_remains_discoverable_while_supporting_excludes_nested_skill_md(
    ) -> Result<()> {
        let root = tempfile::tempdir()?;
        let settings = SkillsSettings::new(root.path());
        // On case-sensitive filesystems, a root-level `skill.md` is a standalone skill;
        // on case-insensitive filesystems it resolves to `SKILL.md` in the root. Either way,
        // discovery must not hide it via the supporting-file filter.
        let standalone = root.path().join("skills/skill.md");
        write(
            &standalone,
            "---\ndescription: standalone root skill\n---\nbody",
        )?;
        let overview = settings.get_skills_overview()?;
        assert_eq!(overview.skills.len(), 1);
        assert_eq!(overview.skills[0].description, "standalone root skill");
        fs::remove_file(&standalone)?;

        let managed = settings.create_skill(create_input("nested-check"))?;
        let base = Path::new(&managed.base_dir);
        write(&base.join("sub/skill.md"), "hidden nested skill md")?;
        write(&base.join("sub/ok.md"), "allowed support")?;
        let updated = settings.get_skills_overview()?;
        let found = updated.skills.iter().find(|s| s.id == managed.id).unwrap();
        assert_eq!(found.supporting_files, vec!["sub/ok.md"]);
        assert!(settings
            .read_skill_content(&managed.id, Some("sub/skill.md"))
            .is_err());
        assert_eq!(
            settings
                .read_skill_content(&managed.id, Some("sub/ok.md"))?
                .content,
            "allowed support"
        );
        Ok(())
    }

    #[test]
    fn session_prompt_templates_parses_frontmatter_and_first_line_fallback() -> Result<()> {
        let root = tempfile::tempdir()?;
        let agent_dir = root.path().join("agent");
        let settings = SkillsSettings {
            root: root.path().to_path_buf(),
            home: Some(root.path().to_path_buf()),
            agent_dir: agent_dir.clone(),
        };
        assert!(settings.session_prompt_templates()?.is_empty());

        let prompts = agent_dir.join("prompts");
        write(
            &prompts.join("review.md"),
            "---\ndescription: Review a file\nargument-hint: <file>\n---\nPlease review $1\n",
        )?;
        write(
            &prompts.join("plain.md"),
            "First line summary without frontmatter\nSecond line body\n",
        )?;
        write(&prompts.join("ignored.txt"), "not markdown")?;

        let templates = settings.session_prompt_templates()?;
        assert_eq!(templates.len(), 2);
        assert_eq!(templates[0].name, "plain");
        assert_eq!(
            templates[0].description,
            "First line summary without frontmatter"
        );
        assert_eq!(templates[0].argument_hint, None);
        assert!(templates[0].content.contains("Second line body"));

        assert_eq!(templates[1].name, "review");
        assert_eq!(templates[1].description, "Review a file");
        assert_eq!(templates[1].argument_hint.as_deref(), Some("<file>"));
        assert_eq!(templates[1].content, "Please review $1\n");
        Ok(())
    }
}
