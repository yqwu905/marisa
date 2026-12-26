use super::{persist, settings, PluginInfo, PluginsOverview};
use crate::{
    credentials::{settings_lock, Vault},
    models::PluginMcpSource,
};
use anyhow::{ensure, Context, Result};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::path::Path;

// The colon keeps built-in IDs outside the namespace of user-installed packages.
pub const ID: &str = "builtin:openviking";
pub const SERVER: &str = "openviking";

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Config {
    url: String,
    key_id: Option<String>,
}

impl Default for Config {
    fn default() -> Self {
        Self {
            url: "http://127.0.0.1:1933/mcp".into(),
            key_id: None,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PublicSettings {
    url: String,
    has_api_key: bool,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Input {
    url: String,
    // Omit to reuse the saved key for this endpoint, send "" to clear it.
    api_key: Option<String>,
}

fn endpoint(raw: &str) -> Result<String> {
    let url = Url::parse(raw.trim()).context("无效的 OpenViking 地址")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "请输入无凭据、查询参数或片段的 HTTP(S) 地址"
    );
    let base = url.as_str().trim_end_matches('/');
    Ok(if url.path().trim_end_matches('/').ends_with("/mcp") {
        base.to_owned()
    } else {
        format!("{base}/mcp")
    })
}

impl Config {
    pub(super) fn info(&self, enabled: bool) -> PluginInfo {
        PluginInfo {
            id: ID.into(),
            name: "OpenViking".into(),
            version: env!("CARGO_PKG_VERSION").into(),
            description: String::new(),
            built_in: true,
            enabled,
            skills: false,
            server_names: vec![SERVER.into()],
            im_channels: vec![],
            error: None,
            open_viking: Some(PublicSettings {
                url: self.url.clone(),
                has_api_key: self.key_id.is_some(),
            }),
        }
    }

    // Bind each credential to the exact endpoint, even across manual file edits.
    fn credential(&self) -> Option<String> {
        self.key_id.as_ref().map(|id| {
            let data = format!("{}\n{id}", self.url);
            let hash = ring::digest::digest(&ring::digest::SHA256, data.as_bytes());
            format!("openviking-{}", hex::encode(hash))
        })
    }

    fn server(&self, root: &Path, key: Option<&str>) -> Result<Value> {
        let mut server = json!({
            "type": "http",
            "url": endpoint(&self.url)?,
            "description": "OpenViking automatically recalls and captures conversation context. Search for more detail, read viking:// URIs and remember explicit save requests.",
            "exposure": "deferred",
            "toolExposure": { "search": "direct", "read": "direct", "remember": "direct" }
        });
        let key = match (key, self.credential()) {
            (None, Some(id)) => Vault::new(root)?
                .read(&id)?
                .context("请重新填写 OpenViking API Key")?,
            _ => key.unwrap_or_default().to_owned(),
        };
        if !key.is_empty() {
            // Pi expands $VAR in header values. The API key is always literal.
            server["headers"] =
                json!({"Authorization": format!("Bearer {}", key.replace('$', "$$"))});
        }
        Ok(server)
    }

    pub(super) fn source(&self, root: &Path) -> Result<PluginMcpSource> {
        Ok(PluginMcpSource {
            builtin_id: Some(ID.into()),
            base_dir: root.join("builtins/openviking"),
            mcp_servers: [(SERVER.to_owned(), self.server(root, None)?)]
                .into_iter()
                .collect(),
        })
    }
}

impl Input {
    fn apply(&self, config: &mut Config) -> Result<Option<&str>> {
        let url = endpoint(&self.url)?;
        let key = self.api_key.as_deref().map(str::trim);
        ensure!(
            key.is_some() || config.key_id.is_none() || url == config.url,
            "OpenViking 地址已更改，请重填或清除 API Key"
        );
        if let Some(value) = key {
            ensure!(
                value.bytes().all(|b| b.is_ascii_graphic()),
                "无效的 OpenViking API Key"
            );
            config.key_id = (!value.is_empty()).then(|| uuid::Uuid::new_v4().to_string());
        }
        config.url = url;
        Ok(key)
    }
}

pub fn test_config(root: &Path, input: Input) -> Result<Value> {
    let _lock = settings_lock(&root.join("plugin-settings.lock"), false)?;
    let mut config = settings(root)?.open_viking;
    let key = input.apply(&mut config)?;
    config.server(root, key)
}

pub fn save(root: &Path, input: Input) -> Result<PluginsOverview> {
    let _lock = settings_lock(&root.join("plugin-settings.lock"), true)?;
    let mut settings = settings(root)?;
    let previous = settings.open_viking.credential();
    let key = input.apply(&mut settings.open_viking)?;
    let next = settings.open_viking.credential();
    if previous == next {
        return persist(root, &settings);
    }
    let vault = Vault::new(root)?;
    if let Some(id) = &next {
        vault.set(id, key)?;
    }
    let result = persist(root, &settings);
    // Keep the old credential until the settings file has been atomically replaced.
    if let Some(unused) = if result.is_ok() { previous } else { next } {
        if let Err(error) = vault.set(&unused, None) {
            log::warn!("Could not remove unused OpenViking credential: {error}");
        }
    }
    result
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        mcp_settings,
        plugins::{contributions, overview, set_enabled},
    };
    use std::fs;

    fn input(url: &str, key: Option<&str>) -> Input {
        Input {
            url: url.into(),
            api_key: key.map(str::to_owned),
        }
    }

    #[test]
    fn builtin_needs_no_package_and_does_not_take_over_external_plugins() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let info = overview(root)?
            .plugins
            .into_iter()
            .find(|p| p.id == ID)
            .unwrap();
        assert_eq!(info.id, ID);
        assert!(info.built_in && !info.enabled);
        assert!(!root.join("plugins").exists());
        assert!(contributions(root, true).mcp_sources.is_empty());
        set_enabled(root, ID, true)?;
        assert!(contributions(root, false).mcp_sources.is_empty());
        let sources = contributions(root, true).mcp_sources;
        assert_eq!(sources.len(), 1);
        assert_eq!(json!(sources[0])["builtinId"], ID);
        let server = &sources[0].mcp_servers[SERVER];
        assert_eq!(server["url"], "http://127.0.0.1:1933/mcp");
        assert!(server.get("headers").is_none());
        assert!(mcp_settings::validate_all(&sources[0].mcp_servers)
            .1
            .is_empty());
        set_enabled(root, ID, false)?;
        assert!(contributions(root, true).mcp_sources.is_empty());

        let external = root.join("plugins/openviking");
        fs::create_dir_all(&external)?;
        fs::write(
            external.join("plugin.json"),
            r#"{"schemaVersion":1,"id":"openviking","name":"Package","version":"1","mcpServers":{"other":{"command":"tool"}}}"#,
        )?;
        fs::write(
            root.join("plugin-settings.json"),
            r#"{"enabled":["openviking"]}"#,
        )?;
        let info = overview(root)?.plugins;
        assert!(info.iter().any(|p| p.id == ID && p.built_in && !p.enabled));
        assert!(info
            .iter()
            .any(|p| p.id == "openviking" && !p.built_in && p.enabled));
        let sources = contributions(root, true).mcp_sources;
        assert_eq!(sources.len(), 1);
        assert!(json!(sources[0]).get("builtinId").is_none());
        assert_eq!(sources[0].mcp_servers["other"]["command"], "tool");
        Ok(())
    }

    #[test]
    fn credentials_are_private_bound_to_the_endpoint_and_removable() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        let url = "https://example.org/team/";
        let key = "fixture-$KEY";
        let public = json!(save(root, input(url, Some(key)))?);
        assert_eq!(
            public["plugins"]
                .as_array()
                .unwrap()
                .iter()
                .find(|p| p["id"] == ID)
                .unwrap()["openViking"],
            json!({
                "url": "https://example.org/team/mcp", "hasApiKey": true
            })
        );
        assert!(!public.to_string().contains(key));
        let path = root.join("plugin-settings.json");
        assert!(!fs::read_to_string(&path)?.contains(key));
        assert!(contributions(root, true).mcp_sources.is_empty());
        set_enabled(root, ID, true)?;
        let stored = fs::read(&path)?;
        let key_id = settings(root)?.open_viking.credential().unwrap();
        let server = test_config(root, input("https://example.org/team/mcp/", None))?;
        assert_eq!(server["headers"]["Authorization"], "Bearer fixture-$$KEY");
        assert_eq!(
            contributions(root, true).mcp_sources[0].mcp_servers[SERVER],
            server
        );
        let changed = "https://example.org/other";
        assert!(test_config(root, input(changed, None)).is_err());
        assert!(save(root, input(changed, None)).is_err());
        let draft = test_config(root, input(changed, Some("new")))?;
        assert_eq!(draft["headers"]["Authorization"], "Bearer new");
        assert_eq!(fs::read(&path)?, stored);
        save(root, input(changed, Some("")))?;
        assert!(Vault::new(root)?.read(&key_id)?.is_none());
        let server = &contributions(root, true).mcp_sources[0].mcp_servers[SERVER];
        assert_eq!(server["url"], "https://example.org/other/mcp");
        assert!(server.get("headers").is_none());
        Ok(())
    }

    #[test]
    fn invalid_inputs_are_rejected_before_saving_or_testing() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let root = dir.path();
        for url in [
            "file:///tmp",
            "https://user:pass@example.org",
            "https://example.org/?key=test",
            "http://host/#fragment",
            "",
        ] {
            assert!(save(root, input(url, None)).is_err());
            assert!(test_config(root, input(url, None)).is_err());
        }
        assert!(save(
            root,
            input("http://host", Some("invalid\r\nX-Test: injected"))
        )
        .is_err());
        assert!(!root.join("plugin-settings.json").exists());
        Ok(())
    }
}
