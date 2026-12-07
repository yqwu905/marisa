use crate::{credentials, models::*};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Url;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::PathBuf,
};

type Object = Map<String, Value>;
const EMPTY: &str = "{\n  \"mcpServers\": {}\n}\n";

pub struct McpSettings {
    pub path: PathBuf,
}

fn field<T: DeserializeOwned>(raw: &Object, key: &str) -> Result<Option<T>> {
    raw.get(key)
        .map(|v| serde_json::from_value(v.clone()).with_context(|| format!("无效的 {key}")))
        .transpose()
}
fn exposure(value: &Value) -> Result<McpExposure> {
    if value == "codemode-deferred" {
        return Ok(McpExposure::Codemode);
    }
    Ok(serde_json::from_value(value.clone()).context("无效的 exposure")?)
}
fn http_url(value: &str) -> Result<Url> {
    let url = Url::parse(value).context("无效的 URL")?;
    ensure!(
        matches!(url.scheme(), "http" | "https") && url.host().is_some(),
        "URL 必须使用 HTTP 或 HTTPS"
    );
    Ok(url)
}
fn loopback(url: &Url) -> bool {
    matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"))
}

fn validate_oauth(value: &Value) -> Result<()> {
    let oauth = value.as_object().context("oauth 必须是对象")?;
    for key in ["clientId", "clientSecret", "scope", "clientName"] {
        if let Some(text) = field::<String>(oauth, key)? {
            ensure!(
                key != "clientName" || !text.trim().is_empty(),
                "oauth.clientName 不能为空"
            );
        }
    }
    let port = field::<u16>(oauth, "callbackPort")?;
    ensure!(port != Some(0), "无效的 oauth.callbackPort");
    let callback = field::<String>(oauth, "callbackUrl")?
        .map(|s| http_url(&s))
        .transpose()?;
    if let Some(url) = &callback {
        ensure!(
            url.scheme() == "http"
                && loopback(url)
                && url.query().is_none()
                && url.fragment().is_none(),
            "无效的 oauth.callbackUrl"
        );
        ensure!(
            port.is_none() || url.port().is_none() || port == url.port(),
            "OAuth 回调端口不匹配"
        );
    }
    if let Some(reg) = field::<String>(oauth, "clientRegistration")? {
        ensure!(
            matches!(reg.as_str(), "auto" | "dcr" | "cimd"),
            "无效的 oauth.clientRegistration"
        );
        if reg == "cimd" {
            ensure!(
                !oauth.contains_key("clientId")
                    && !oauth.contains_key("clientName")
                    && callback
                        .is_none_or(|u| u.path() == "/callback" && u.host_str() != Some("[::1]")),
                "无效的 CIMD 配置"
            );
        }
    }
    if let Some(s) = field::<String>(oauth, "authServerMetadataUrl")? {
        let url = http_url(&s)?;
        ensure!(
            url.scheme() == "https" || loopback(&url),
            "OAuth 元数据需要 HTTPS 或本地地址"
        );
    }
    Ok(())
}

fn parse_entry(name: &str, value: &Value) -> Result<McpServerEntryConfig> {
    credentials::component(name).context("服务器名只允许 1 至 128 个字母、数字、下划线或连字符")?;
    let raw = value.as_object().context("服务器配置必须是对象")?;
    let typ = field::<String>(raw, "type")?;
    ensure!(
        typ.as_deref() != Some("sse"),
        "不支持旧版 SSE 传输，请使用流式 HTTP URL"
    );
    let transport = match typ.as_deref() {
        Some("http" | "streamable-http") => McpTransportType::Http,
        Some("stdio") => McpTransportType::Stdio,
        None if raw.contains_key("url") => McpTransportType::Http,
        None => McpTransportType::Stdio,
        _ => bail!("不支持的 MCP 传输类型"),
    };
    let timeout = field::<f64>(raw, "timeout")?;
    ensure!(
        timeout.is_none_or(|s| (1.0..=3600.0).contains(&s)),
        "超时必须在 1 至 3600 秒之间"
    );
    let tool_exposure = field::<BTreeMap<String, Value>>(raw, "toolExposure")?.unwrap_or_default();
    for v in tool_exposure.values() {
        exposure(v)?;
    }
    let mut entry = McpServerEntryConfig {
        name: name.into(),
        transport,
        enabled: field(raw, "enabled")?.unwrap_or(true),
        exposure: raw
            .get("exposure")
            .map(exposure)
            .transpose()?
            .unwrap_or(McpExposure::Codemode),
        description: field(raw, "description")?,
        timeout,
        protocol: field(raw, "protocol")?,
        command: None,
        args: vec![],
        cwd: None,
        env: BTreeMap::new(),
        url: None,
        headers: BTreeMap::new(),
        has_oauth: false,
        auth_provider: None,
        tool_exposure_count: tool_exposure.len() as u64,
    };
    match transport {
        McpTransportType::Stdio => {
            let command = field::<String>(raw, "command")?.context("缺少 command")?;
            ensure!(
                !command.trim().is_empty() && !command.contains('\0'),
                "无效的 command"
            );
            entry.command = Some(command.trim().to_owned());
            entry.args = field(raw, "args")?.unwrap_or_default();
            entry.cwd = field(raw, "cwd")?;
            entry.env = field(raw, "env")?.unwrap_or_default();
            ensure!(
                entry.args.iter().all(|a| !a.contains('\0'))
                    && !entry.cwd.as_deref().unwrap_or("").contains('\0'),
                "启动参数包含 NUL"
            );
            ensure!(
                entry
                    .env
                    .iter()
                    .all(|(k, v)| !k.is_empty() && !k.contains(['=', '\0']) && !v.contains('\0')),
                "无效的环境变量"
            );
        }
        McpTransportType::Http => {
            let addr = field::<String>(raw, "url")?.context("缺少 url")?;
            let url = http_url(&addr)?;
            entry.url = Some(addr);
            entry.headers = field(raw, "headers")?.unwrap_or_default();
            ensure!(
                entry.headers.iter().all(|(k, v)| !k.trim().is_empty()
                    && !k.contains(['\r', '\n', '\0'])
                    && !v.contains(['\r', '\n', '\0'])),
                "无效的 HTTP 请求头"
            );
            if let Some(auth) = raw.get("auth") {
                let provider = auth["provider"]
                    .as_str()
                    .filter(|p| !p.is_empty())
                    .context("无效的 auth.provider")?;
                ensure!(
                    url.scheme() == "https" || loopback(&url),
                    "auth 需要 HTTPS 或本地地址"
                );
                entry.auth_provider = Some(provider.into());
            }
            if let Some(oauth) = raw.get("oauth") {
                validate_oauth(oauth)?;
                entry.has_oauth = true;
            }
        }
    }
    Ok(entry)
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct ConfigFile {
    #[serde(default)]
    mcp_servers: Object,
    #[serde(flatten)]
    extra: Object,
}

fn document(text: &str) -> Result<ConfigFile> {
    Ok(serde_json::from_str(text.trim_start_matches('\u{feff}'))?)
}

fn validate_all(servers: &Object) -> (Vec<McpServerEntryConfig>, Vec<String>) {
    let mut found = Vec::new();
    let mut errors = Vec::new();
    let mut namespaces = HashSet::new();
    for (name, value) in servers {
        match parse_entry(name, value) {
            Ok(entry) if namespaces.insert(name.replace('-', "_")) => found.push(entry),
            Ok(_) => errors.push(format!("{name}: 服务器命名空间冲突")),
            Err(e) => errors.push(format!("{name}: {e:#}")),
        }
    }
    found.sort_by(|a, b| a.name.cmp(&b.name));
    (found, errors)
}

fn set_optional<T: Serialize>(raw: &mut Object, key: &str, value: Option<T>) {
    if let Some(v) = value {
        raw.insert(key.into(), json!(v));
    }
}

fn form_config(input: &SaveMcpServerInput, servers: &Object) -> Result<Value> {
    let original = input.original_name.as_deref();
    let previous = original
        .map(|name| servers.get(name).context("原服务器不存在"))
        .transpose()?;
    for name in servers.keys().filter(|n| Some(n.as_str()) != original) {
        ensure!(
            name.replace('-', "_") != input.name.replace('-', "_"),
            "服务器名称或命名空间已存在"
        );
    }
    let mut raw = previous
        .and_then(Value::as_object)
        .cloned()
        .unwrap_or_default();
    let same_endpoint = raw.get("url").and_then(Value::as_str) == input.url.as_deref()
        && (raw.contains_key("url") == (input.transport == McpTransportType::Http));
    if !same_endpoint {
        for key in ["auth", "oauth", "toolExposure"] {
            raw.remove(key);
        }
    }
    for key in [
        "type",
        "command",
        "args",
        "env",
        "cwd",
        "url",
        "headers",
        "enabled",
        "exposure",
        "timeout",
        "protocol",
        "description",
    ] {
        raw.remove(key);
    }
    raw.insert("enabled".into(), json!(input.enabled));
    raw.insert("exposure".into(), json!(input.exposure));
    set_optional(&mut raw, "description", input.description.as_ref());
    set_optional(&mut raw, "timeout", input.timeout);
    set_optional(&mut raw, "protocol", input.protocol);
    match input.transport {
        McpTransportType::Stdio => {
            set_optional(
                &mut raw,
                "command",
                input.command.as_ref().map(|s| s.trim()),
            );
            set_optional(
                &mut raw,
                "args",
                (!input.args.is_empty()).then_some(&input.args),
            );
            set_optional(
                &mut raw,
                "env",
                (!input.env.is_empty()).then_some(&input.env),
            );
            set_optional(&mut raw, "cwd", input.cwd.as_ref());
        }
        McpTransportType::Http => {
            set_optional(&mut raw, "url", input.url.as_ref());
            set_optional(
                &mut raw,
                "headers",
                (!input.headers.is_empty()).then_some(&input.headers),
            );
        }
    }
    let value = Value::Object(raw);
    parse_entry(&input.name, &value)?;
    Ok(value)
}

impl McpSettings {
    pub fn from_path(path: PathBuf) -> Self {
        Self { path }
    }
    fn lock(&self, writable: bool) -> Result<fs::File> {
        let parent = self.path.parent().context("缺少 MCP 配置目录")?;
        credentials::private_dir(parent)?;
        credentials::settings_lock(&self.path.with_extension("lock"), writable)
    }
    fn read(&self) -> Result<(bool, String)> {
        match fs::read_to_string(&self.path) {
            Ok(raw) => Ok((true, raw)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((false, EMPTY.into())),
            Err(e) => Err(e.into()),
        }
    }
    fn overview(&self, exists: bool, raw_json: String) -> McpSettingsOverview {
        let (servers, errors) = match document(&raw_json) {
            Ok(doc) => {
                let (servers, mut errors) = validate_all(&doc.mcp_servers);
                if doc
                    .extra
                    .get("autoEnableCodemode")
                    .is_some_and(|v| !v.is_boolean())
                {
                    errors.push("autoEnableCodemode 必须是布尔值".into());
                }
                (servers, errors)
            }
            Err(e) => (vec![], vec![format!("{e:#}")]),
        };
        McpSettingsOverview {
            config_path: self.path.to_string_lossy().into_owned(),
            exists,
            raw_json,
            servers,
            errors,
        }
    }
    pub fn get_mcp_settings(&self) -> Result<McpSettingsOverview> {
        let _lock = self.lock(false)?;
        let (exists, raw) = self.read()?;
        Ok(self.overview(exists, raw))
    }
    fn edit(
        &self,
        apply: impl FnOnce(&mut ConfigFile) -> Result<()>,
    ) -> Result<McpSettingsOverview> {
        let _lock = self.lock(true)?;
        let mut doc = document(&self.read()?.1)?;
        apply(&mut doc)?;
        self.write(&doc)
    }
    fn write(&self, doc: &ConfigFile) -> Result<McpSettingsOverview> {
        let text = serde_json::to_string_pretty(doc)? + "\n";
        credentials::atomic(&self.path, text.as_bytes())?;
        Ok(self.overview(true, text))
    }
    pub fn save_mcp_server(&self, input: SaveMcpServerInput) -> Result<McpSettingsOverview> {
        self.edit(|doc| {
            let servers = &mut doc.mcp_servers;
            let config = form_config(&input, servers)?;
            if let Some(old) = &input.original_name {
                servers.remove(old);
            }
            servers.insert(input.name, config);
            Ok(())
        })
    }
    pub fn delete_mcp_server(&self, name: &str) -> Result<McpSettingsOverview> {
        self.edit(|doc| {
            doc.mcp_servers.remove(name).context("服务器不存在")?;
            Ok(())
        })
    }
    pub fn set_mcp_server_enabled(
        &self,
        input: SetMcpServerEnabledInput,
    ) -> Result<McpSettingsOverview> {
        self.edit(|doc| {
            let entry = doc
                .mcp_servers
                .get_mut(&input.name)
                .context("服务器不存在")?;
            entry
                .as_object_mut()
                .context("服务器配置必须是对象")?
                .insert("enabled".into(), json!(input.enabled));
            if input.enabled {
                parse_entry(&input.name, entry)?;
            }
            Ok(())
        })
    }
    pub fn import_mcp_json(&self, input: ImportMcpJsonInput) -> Result<McpSettingsOverview> {
        let mut imported: Object = serde_json::from_str(input.json.trim_start_matches('\u{feff}'))?;
        let (incoming, top) = if let Some(v) = imported.remove("mcpServers") {
            (
                v.as_object().context("mcpServers 必须是对象")?.clone(),
                imported,
            )
        } else {
            (imported, Object::new())
        };
        ensure!(
            top.get("autoEnableCodemode").is_none_or(Value::is_boolean),
            "autoEnableCodemode 必须是布尔值"
        );
        let _lock = self.lock(true)?;
        let (_, raw) = self.read()?;
        let mut doc = if input.mode == McpImportMode::Replace {
            // Recover other top-level fields whenever the old object is still readable.
            let mut extra: Object =
                serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap_or_default();
            extra.remove("mcpServers");
            ConfigFile {
                extra,
                ..Default::default()
            }
        } else {
            document(&raw)?
        };
        doc.extra.extend(top);
        doc.mcp_servers.extend(incoming);
        let (_, errors) = validate_all(&doc.mcp_servers);
        ensure!(errors.is_empty(), "{}", errors.join("\n"));
        self.write(&doc)
    }
    pub fn resolve_test_config(&self, input: &TestMcpServerInput) -> Result<Value> {
        let _lock = self.lock(false)?;
        let doc = document(&self.read()?.1)?;
        let servers = &doc.mcp_servers;
        if let Some(form) = &input.server {
            ensure!(input.name == form.name, "测试名称与表单不匹配");
            form_config(form, servers)
        } else {
            let raw = servers.get(&input.name).context("服务器不存在")?;
            parse_entry(&input.name, raw)?;
            Ok(raw.clone())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn import(
        settings: &McpSettings,
        data: Value,
        mode: McpImportMode,
    ) -> Result<McpSettingsOverview> {
        settings.import_mcp_json(ImportMcpJsonInput {
            json: data.to_string(),
            mode,
        })
    }

    #[test]
    fn edit_and_test_preserve_advanced_fields_and_permissions() -> Result<()> {
        let root = tempfile::tempdir()?;
        let path = root.path().join("agent/mcp.json");
        let settings = McpSettings::from_path(path.clone());
        let empty = settings.get_mcp_settings()?;
        assert!(!empty.exists && empty.errors.is_empty() && empty.servers.is_empty());
        assert_eq!(empty.raw_json, EMPTY);
        let raw = json!({"url":"https://example.org/mcp","oauth":{"clientId":"x"},"auth":{"provider":"github"},"toolExposure":{"read":"direct"},"future":{"setting":true}});
        let all = import(
            &settings,
            json!({"$schema":"fixture","autoEnableCodemode":false,"mcpServers":{"first":raw,"stdio":{"command":"node"}}}),
            McpImportMode::Replace,
        )?;
        assert_eq!(
            all.servers
                .iter()
                .map(|s| s.name.as_str())
                .collect::<Vec<_>>(),
            ["first", "stdio"]
        );
        let existing = &all.servers[0];
        assert_eq!(existing.exposure, McpExposure::Codemode);
        assert!(existing.has_oauth && existing.tool_exposure_count == 1);
        let mut form: SaveMcpServerInput = serde_json::from_value(
            json!({"originalName":"first","name":"renamed","url":raw["url"],"transport":"http","exposure":"deferred","enabled":true}),
        )?;
        let draft = |form: &SaveMcpServerInput| TestMcpServerInput {
            name: form.name.clone(),
            server: Some(form.clone()),
        };
        let tested = settings.resolve_test_config(&draft(&form))?;
        for key in ["auth", "oauth", "toolExposure", "future"] {
            assert_eq!(tested[key], raw[key]);
        }
        form.url = Some("https://new.example/mcp".into());
        let redirected = settings.resolve_test_config(&draft(&form))?;
        assert!(redirected.get("oauth").is_none() && redirected.get("auth").is_none());
        form.url = raw["url"].as_str().map(str::to_owned);
        let renamed = settings.save_mcp_server(form)?;
        let doc: Value = serde_json::from_str(&renamed.raw_json)?;
        assert_eq!(doc["$schema"], "fixture");
        assert_eq!(doc["autoEnableCodemode"], false);
        assert!(doc["mcpServers"].get("first").is_none());
        assert_eq!(doc["mcpServers"]["renamed"], tested);
        for enabled in [false, true] {
            let all = settings.set_mcp_server_enabled(SetMcpServerEnabledInput {
                name: "renamed".into(),
                enabled,
            })?;
            assert_eq!(all.servers[0].enabled, enabled);
        }
        assert_eq!(
            settings.resolve_test_config(&TestMcpServerInput {
                name: "renamed".into(),
                server: None
            })?,
            tested
        );
        let all = settings.delete_mcp_server("renamed")?;
        assert_eq!(all.servers.len(), 1);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&path)?.permissions().mode() & 0o777, 0o600);
            assert_eq!(
                fs::metadata(path.parent().unwrap())?.permissions().mode() & 0o777,
                0o700
            );
        }
        Ok(())
    }

    #[test]
    fn import_validates_before_writing_and_reports_invalid_entries() -> Result<()> {
        let root = tempfile::tempdir()?;
        let settings = McpSettings::from_path(root.path().join("mcp.json"));
        import(
            &settings,
            json!({"mcpServers":{"my-server":{"command":"cat"}},"$schema":"keep"}),
            McpImportMode::Merge,
        )?;
        let all = import(
            &settings,
            json!({"other":{"url":"https://example.org","exposure":"codemode-deferred"}}),
            McpImportMode::Merge,
        )?;
        assert_eq!(all.servers.len(), 2);
        assert_eq!(all.servers[1].exposure, McpExposure::Codemode);
        let before = fs::read(&settings.path)?;
        for data in [
            json!({"my_server":{"command":"conflict"}}),
            json!({"invalid.name":{"command":"bad"}}),
            json!({"bad":{"command":" "}}),
            json!({"bad":{"command":"ok","env":{"a=b":"c"}}}),
            json!({"bad":{"command":"ok","timeout":3601}}),
            json!({"bad":{"command":"ok","protocol":"old"}}),
            json!({"bad":{"url":"file:///tmp/mcp"}}),
            json!({"bad":{"url":"https://ok","headers":{"X":"a\nb"}}}),
            json!({"bad":{"url":"http://example.org","auth":{"provider":"key"}}}),
        ] {
            assert!(import(&settings, data, McpImportMode::Merge).is_err());
        }
        let error = import(
            &settings,
            json!({"bad":{"type":"sse","url":"https://example.org"}}),
            McpImportMode::Replace,
        )
        .unwrap_err()
        .to_string();
        assert!(error.contains("SSE"));
        assert_eq!(fs::read(&settings.path)?, before);
        let replaced = import(
            &settings,
            json!({"only":{"type":"streamable-http","url":"http://localhost:80"}}),
            McpImportMode::Replace,
        )?;
        assert_eq!(replaced.servers.len(), 1);
        assert_eq!(
            serde_json::from_str::<Value>(&replaced.raw_json)?["$schema"],
            "keep"
        );
        fs::write(
            &settings.path,
            r#"{"mcpServers":{"broken":1,"good":{"command":"node"}}}"#,
        )?;
        let partial = settings.get_mcp_settings()?;
        assert_eq!(partial.servers.len(), 1);
        assert_eq!(partial.errors.len(), 1);
        fs::write(&settings.path, "{broken")?;
        let damaged = settings.get_mcp_settings()?;
        assert!(damaged.exists && !damaged.errors.is_empty() && damaged.servers.is_empty());
        assert_eq!(damaged.raw_json, "{broken");
        assert!(import(&settings, json!({}), McpImportMode::Merge).is_err());
        assert!(import(
            &settings,
            json!({"restored":{"command":"cat"}}),
            McpImportMode::Replace
        )?
        .errors
        .is_empty());
        Ok(())
    }
}
