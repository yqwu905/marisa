use crate::{
    credentials, mcp_settings,
    models::PluginMcpSource,
    skills_settings::{open_canonical_dir, read_support},
};
use anyhow::{ensure, Context, Result};
use serde::{Deserialize, Serialize};
use serde_json::{Map, Value};
use std::{
    collections::BTreeSet,
    fs,
    io::ErrorKind,
    path::{Path, PathBuf},
};

pub mod openviking;
pub const EXPERIMENTS_ID: &str = "builtin:experiments";
pub const MEMORY_ID: &str = "builtin:memory";

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Adapter {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: std::collections::BTreeMap<String, String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct Manifest {
    schema_version: u32,
    id: String,
    name: String,
    version: String,
    #[serde(default)]
    description: String,
    #[serde(default)]
    skills: bool,
    #[serde(default)]
    mcp_servers: Map<String, Value>,
    #[serde(default)]
    im_channels: std::collections::BTreeMap<String, Adapter>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PluginInfo {
    id: String,
    name: String,
    version: String,
    description: String,
    built_in: bool,
    enabled: bool,
    skills: bool,
    server_names: Vec<String>,
    im_channels: Vec<String>,
    error: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    open_viking: Option<openviking::PublicSettings>,
}

#[derive(Serialize)]
pub struct PluginsOverview {
    directory: PathBuf,
    plugins: Vec<PluginInfo>,
}

#[derive(Default)]
pub struct Contributions {
    pub memory_enabled: bool,
    pub experiments_enabled: bool,
    pub skill_dirs: Vec<PathBuf>,
    pub mcp_sources: Vec<PluginMcpSource>,
}

fn directory(root: &Path) -> Result<PathBuf> {
    Ok(root.canonicalize()?.join("plugins"))
}

fn valid_id(id: &str) -> bool {
    id.len() <= 64
        && id.split('-').all(|part| {
            !part.is_empty()
                && part
                    .bytes()
                    .all(|b| b.is_ascii_lowercase() || b.is_ascii_digit())
        })
}

fn manifest(directory: &Path, id: &str) -> Result<Manifest> {
    ensure!(
        valid_id(id),
        "插件 ID 仅支持小写字母、数字和单个连字符，最长 64 字符"
    );
    let dir = open_canonical_dir(&directory.join(id))?;
    let text = read_support(&dir, Path::new("plugin.json")).context("无法读取 plugin.json")?;
    let manifest: Manifest = serde_json::from_str(text.trim_start_matches('\u{feff}'))?;
    ensure!(manifest.schema_version == 1, "不支持的 schemaVersion");
    ensure!(manifest.id == id, "插件 ID 必须与目录名一致");
    ensure!(
        !manifest.name.trim().is_empty() && !manifest.version.trim().is_empty(),
        "缺少名称或版本"
    );
    ensure!(
        manifest.skills || !manifest.mcp_servers.is_empty() || !manifest.im_channels.is_empty(),
        "插件需要声明 Skills、MCP 或 IM"
    );
    for (name, adapter) in &manifest.im_channels {
        ensure!(
            valid_id(name) && !adapter.command.trim().is_empty() && !adapter.command.contains('\0'),
            "无效的 IM 通道"
        );
        ensure!(
            adapter.args.iter().all(|a| !a.contains('\0'))
                && adapter
                    .env
                    .iter()
                    .all(|(k, v)| !k.is_empty() && !k.contains(['=', '\0']) && !v.contains('\0')),
            "无效的 IM 参数"
        );
    }
    if manifest.skills {
        ensure!(
            dir.symlink_metadata("skills").is_ok_and(|m| m.is_dir()),
            "缺少 skills 目录"
        );
    }
    let (_, errors) = mcp_settings::validate_all(&manifest.mcp_servers);
    ensure!(errors.is_empty(), "{}", errors.join("；"));
    Ok(manifest)
}

#[derive(Deserialize, Serialize)]
#[serde(default, rename_all = "camelCase")]
struct Settings {
    enabled: BTreeSet<String>,
    memory_enabled: bool,
    open_viking: openviking::Config,
}

impl Default for Settings {
    fn default() -> Self {
        Self {
            enabled: BTreeSet::new(),
            // Memory was always active before it became a plugin.
            memory_enabled: true,
            open_viking: openviking::Config::default(),
        }
    }
}

fn settings(root: &Path) -> Result<Settings> {
    match fs::read(root.join("plugin-settings.json")) {
        Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
        Err(e) if e.kind() == ErrorKind::NotFound => Ok(Settings::default()),
        Err(e) => Err(e.into()),
    }
}

fn builtin_enabled(root: &Path, id: &str) -> bool {
    // SSH sessions and builtin commands only need the switch, never MCP credentials.
    credentials::settings_lock(&root.join("plugin-settings.lock"), false)
        .and_then(|_lock| settings(root))
        .map(|settings| match id {
            MEMORY_ID => settings.memory_enabled,
            _ => settings.enabled.contains(id),
        })
        .unwrap_or_else(|error| {
            log::warn!("Skipping {id}: {error:#}");
            false
        })
}

pub fn memory_enabled(root: &Path) -> bool {
    builtin_enabled(root, MEMORY_ID)
}

pub fn experiments_enabled(root: &Path) -> bool {
    builtin_enabled(root, EXPERIMENTS_ID)
}

pub fn require_experiments(root: &Path) -> Result<()> {
    ensure!(experiments_enabled(root), "Experiments 插件未启用");
    Ok(())
}

pub fn require_memory(root: &Path) -> Result<()> {
    ensure!(memory_enabled(root), "Memory 插件未启用");
    Ok(())
}

pub fn contributions(root: &Path, include_mcp: bool) -> Contributions {
    load_contributions(root, include_mcp).unwrap_or_else(|error| {
        log::warn!("Could not load plugins: {error:#}");
        Contributions::default()
    })
}

fn load_contributions(root: &Path, include_mcp: bool) -> Result<Contributions> {
    let _lock = credentials::settings_lock(&root.join("plugin-settings.lock"), false)?;
    let directory = directory(root)?;
    let settings = settings(root)?;
    let mut result = Contributions {
        memory_enabled: settings.memory_enabled,
        experiments_enabled: settings.enabled.contains(EXPERIMENTS_ID),
        ..Contributions::default()
    };
    for id in settings.enabled {
        if id == MEMORY_ID || id == EXPERIMENTS_ID {
            continue;
        }
        if id == openviking::ID {
            // Skill discovery alone does not require the saved API key.
            if !include_mcp {
                continue;
            }
            match settings.open_viking.source(root) {
                Ok(source) => result.mcp_sources.push(source),
                Err(error) => log::warn!("Skipping OpenViking: {error:#}"),
            }
            continue;
        }
        let plugin = match manifest(&directory, &id) {
            Ok(plugin) => plugin,
            Err(error) => {
                log::warn!("Skipping plugin {id}: {error:#}");
                continue;
            }
        };
        let base_dir = directory.join(id);
        if plugin.skills {
            result.skill_dirs.push(base_dir.join("skills"));
        }
        if include_mcp && !plugin.mcp_servers.is_empty() {
            result.mcp_sources.push(PluginMcpSource {
                builtin_id: None,
                base_dir,
                mcp_servers: plugin.mcp_servers,
            });
        }
    }
    Ok(result)
}

fn overview_with(root: &Path, settings: &Settings) -> Result<PluginsOverview> {
    let directory = directory(root)?;
    // Include enabled IDs even if the user moved or removed the package.
    let mut ids = settings.enabled.clone();
    match fs::symlink_metadata(&directory) {
        Ok(meta) => {
            ensure!(meta.is_dir(), "插件目录必须是常规目录");
            let dir = open_canonical_dir(&directory)?;
            for entry in dir.entries()? {
                let entry = entry?;
                let id = entry.file_name().to_string_lossy().into_owned();
                if !id.starts_with('.') && entry.file_type()?.is_dir() {
                    ids.insert(id);
                }
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => (),
        Err(e) => return Err(e.into()),
    }
    ids.remove(openviking::ID);
    ids.remove(MEMORY_ID);
    ids.remove(EXPERIMENTS_ID);
    let builtin = |id: &str, name: &str, enabled| PluginInfo {
        id: id.into(),
        name: name.into(),
        version: env!("CARGO_PKG_VERSION").into(),
        description: String::new(),
        built_in: true,
        enabled,
        skills: false,
        server_names: vec![],
        im_channels: vec![],
        error: None,
        open_viking: None,
    };
    let plugins = ids
        .into_iter()
        .map(|id| {
            let enabled = settings.enabled.contains(&id);
            match manifest(&directory, &id) {
                Ok(p) => PluginInfo {
                    id,
                    built_in: false,
                    open_viking: None,
                    name: p.name,
                    version: p.version,
                    description: p.description,
                    enabled,
                    skills: p.skills,
                    im_channels: p.im_channels.into_keys().collect(),
                    server_names: p.mcp_servers.into_iter().map(|(name, _)| name).collect(),
                    error: None,
                },
                Err(e) => PluginInfo {
                    name: id.clone(),
                    id,
                    built_in: false,
                    open_viking: None,
                    version: String::new(),
                    description: String::new(),
                    enabled,
                    skills: false,
                    im_channels: vec![],
                    server_names: vec![],
                    error: Some(format!("{e:#}")),
                },
            }
        })
        .chain([
            builtin(MEMORY_ID, "Memory", settings.memory_enabled),
            settings
                .open_viking
                .info(settings.enabled.contains(openviking::ID)),
            builtin(
                EXPERIMENTS_ID,
                "Experiments",
                settings.enabled.contains(EXPERIMENTS_ID),
            ),
        ])
        .collect();
    Ok(PluginsOverview { directory, plugins })
}

pub(crate) fn adapter(root: &Path, plugin: &str, channel: &str) -> Result<(PathBuf, Adapter)> {
    let _lock = credentials::settings_lock(&root.join("plugin-settings.lock"), false)?;
    ensure!(settings(root)?.enabled.contains(plugin), "IM 插件未启用");
    let directory = directory(root)?;
    let adapter = manifest(&directory, plugin)?
        .im_channels
        .remove(channel)
        .context("IM 通道不存在")?;
    Ok((directory.join(plugin), adapter))
}

pub fn overview(root: &Path) -> Result<PluginsOverview> {
    let _lock = credentials::settings_lock(&root.join("plugin-settings.lock"), false)?;
    overview_with(root, &settings(root)?)
}

pub fn set_enabled(root: &Path, id: &str, enabled: bool) -> Result<PluginsOverview> {
    let _lock = credentials::settings_lock(&root.join("plugin-settings.lock"), true)?;
    let mut settings = settings(root)?;
    if id == MEMORY_ID {
        settings.memory_enabled = enabled;
    } else if enabled {
        if id == openviking::ID {
            settings.open_viking.source(root)?;
        } else if id != EXPERIMENTS_ID {
            manifest(&directory(root)?, id)?;
        }
        settings.enabled.insert(id.to_owned());
    } else {
        settings.enabled.remove(id);
    }
    persist(root, &settings)
}

fn persist(root: &Path, settings: &Settings) -> Result<PluginsOverview> {
    let overview = overview_with(root, settings)?;
    credentials::atomic(
        &root.join("plugin-settings.json"),
        &serde_json::to_vec_pretty(settings)?,
    )?;
    Ok(overview)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{models::SkillSourceKind, skills_settings::SkillsSettings};
    use serde_json::json;

    #[test]
    fn experiments_are_opt_in_and_independent_of_directory_plugins() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for enabled in [false, true, false] {
            let info = overview(root)?;
            let builtin = info
                .plugins
                .iter()
                .find(|p| p.id == EXPERIMENTS_ID)
                .unwrap();
            assert!(builtin.built_in);
            assert_eq!(builtin.enabled, enabled);
            assert_eq!(experiments_enabled(root), enabled);
            assert_eq!(contributions(root, true).experiments_enabled, enabled);
            assert!(memory_enabled(root));
            set_enabled(root, EXPERIMENTS_ID, !enabled)?;
        }
        Ok(())
    }

    #[test]
    fn memory_is_on_for_legacy_settings_and_independent_of_openviking() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let check = |memory: bool, viking: bool| -> Result<()> {
            let info = overview(root)?.plugins;
            let builtin = |id: &str| info.iter().find(|p| p.id == id && p.built_in).unwrap();
            assert_eq!(builtin(MEMORY_ID).enabled, memory);
            assert_eq!(builtin(openviking::ID).enabled, viking);
            assert_eq!(memory_enabled(root), memory);
            let local = contributions(root, true);
            assert_eq!(local.memory_enabled, memory);
            assert_eq!(local.mcp_sources.len(), usize::from(viking));
            assert!(local.skill_dirs.is_empty());
            Ok(())
        };
        check(true, false)?;
        fs::write(
            root.join("plugin-settings.json"),
            r#"{"enabled":["builtin:openviking"]}"#,
        )?;
        check(true, true)?;
        set_enabled(root, MEMORY_ID, false)?;
        check(false, true)?;
        set_enabled(root, openviking::ID, false)?;
        check(false, false)?;
        set_enabled(root, MEMORY_ID, true)?;
        check(true, false)?;
        assert!(!root.join("plugins").exists());
        Ok(())
    }

    #[test]
    fn invalid_packages_are_isolated_and_settings_survive_reopen() -> Result<()> {
        let root = tempfile::tempdir()?;
        let root = root.path();
        assert!(overview(root)?.plugins.iter().all(|p| p.built_in));
        let base = root.join("plugins/hello");
        fs::create_dir_all(base.join("skills/hello"))?;
        fs::write(
            base.join("skills/hello/SKILL.md"),
            "---\ndescription: greet\n---\nHello",
        )?;
        let manifest = json!({"schemaVersion":1, "id":"hello", "name":"Hello", "version":"1", "skills":true,
            "mcpServers":{"hello":{"command":"node","env":{"TOKEN":"fixture-private-value"}}}});
        let path = base.join("plugin.json");
        fs::write(&path, manifest.to_string())?;
        fs::create_dir(root.join("plugins/broken"))?;
        assert!(set_enabled(root, "../plugins/hello", true).is_err());
        assert!(set_enabled(root, "broken", true).is_err());
        let overview = set_enabled(root, "hello", true)?;
        assert!(!serde_json::to_string(&overview)?.contains("fixture-private-value"));
        assert!(overview.plugins[0].error.is_some());
        assert!(overview.plugins[1].enabled);
        let settings = SkillsSettings::new(root);
        let skills = settings.get_skills_overview()?.skills;
        assert_eq!(skills.len(), 1);
        assert_eq!(skills[0].source, SkillSourceKind::Plugin);
        assert!(!skills[0].editable && !skills[0].deletable);
        set_enabled(root, "hello", false)?;
        assert!(settings.get_skills_overview()?.skills.is_empty());
        assert!(contributions(root, true).mcp_sources.is_empty());
        set_enabled(root, "hello", true)?;
        for invalid in [
            json!({"schemaVersion":2}),
            json!({"id":"mismatch"}),
            json!({"mcpServers":{"invalid":{"command":"tool","url":"https://example.org"}}}),
        ] {
            let mut changed = manifest.clone();
            changed
                .as_object_mut()
                .unwrap()
                .extend(invalid.as_object().unwrap().clone());
            fs::write(&path, changed.to_string())?;
            assert!(contributions(root, true).skill_dirs.is_empty());
            assert!(contributions(root, true).mcp_sources.is_empty());
        }
        fs::write(&path, manifest.to_string())?;
        assert_eq!(contributions(root, true).skill_dirs.len(), 1);
        fs::remove_dir_all(&base)?;
        let missing = super::overview(root)?;
        assert!(missing.plugins[1].enabled && missing.plugins[1].error.is_some());
        let remaining = set_enabled(root, "hello", false)?;
        assert_eq!(remaining.plugins.iter().filter(|p| !p.built_in).count(), 1);
        Ok(())
    }

    #[cfg(unix)]
    #[test]
    fn symlinks_cannot_redirect_a_package_or_its_manifest() -> Result<()> {
        use std::os::unix::fs::symlink;
        let root = tempfile::tempdir()?;
        let external = tempfile::tempdir()?;
        let outside = external.path().join("plugin.json");
        fs::write(
            &outside,
            r#"{"schemaVersion":1,"id":"test","name":"Test","version":"1","mcpServers":{"test":{"command":"test"}}}"#,
        )?;
        let base = root.path().join("plugins/test");
        fs::create_dir_all(&base)?;
        symlink(&outside, base.join("plugin.json"))?;
        assert!(set_enabled(root.path(), "test", true).is_err());
        fs::remove_dir_all(&base)?;
        symlink(external.path(), &base)?;
        assert!(set_enabled(root.path(), "test", true).is_err());
        Ok(())
    }
}
