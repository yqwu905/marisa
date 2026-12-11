use crate::{credentials, models::*};
use anyhow::{bail, ensure, Context, Result};
use reqwest::Url;
use serde::{de::DeserializeOwned, Deserialize, Serialize};
use serde_json::{json, Map, Value};
use std::{
    collections::{BTreeMap, HashSet},
    fs,
    path::{Path, PathBuf},
    time::{Duration, Instant},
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
    serde_json::from_value(value.clone()).context("无效的 exposure")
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
    let incompatible: &[&str] = match transport {
        McpTransportType::Http => &["command", "args", "cwd", "env"],
        McpTransportType::Stdio => &["url", "headers", "oauth", "auth"],
    };
    ensure!(
        !incompatible.iter().any(|key| raw.contains_key(*key)),
        "不可混用 stdio 和 HTTP 传输字段"
    );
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

pub(crate) fn validate_all(servers: &Object) -> (Vec<McpServerEntryConfig>, Vec<String>) {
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

fn check_header_origin(previous: &Value, incoming: &Value) -> Result<()> {
    let (Some(old_url), Some(new_url)) = (previous["url"].as_str(), incoming["url"].as_str())
    else {
        return Ok(());
    };
    let next = http_url(new_url)?.origin();
    if http_url(old_url).is_ok_and(|url| url.origin() == next) {
        return Ok(());
    }
    let carried_header = match (
        previous["headers"].as_object(),
        incoming["headers"].as_object(),
    ) {
        (Some(old_headers), Some(new_headers)) => new_headers.iter().any(|(name, value)| {
            old_headers.iter().any(|(old_name, old_value)| {
                name.eq_ignore_ascii_case(old_name)
                    && match (value.as_str(), old_value.as_str()) {
                        (Some(a), Some(b)) => a.trim() == b.trim(),
                        _ => value == old_value,
                    }
            })
        }),
        _ => false,
    };
    let carried_provider_auth = match (
        previous["auth"]["provider"].as_str().map(str::trim),
        incoming["auth"]["provider"].as_str().map(str::trim),
    ) {
        (Some(old_p), Some(new_p)) if !old_p.is_empty() => old_p == new_p,
        _ => false,
    };
    ensure!(
        !carried_header && !carried_provider_auth,
        "HTTP 来源已改变，请清除或更换原凭据/请求头，或明确允许跨来源发送"
    );
    Ok(())
}

fn form_config(input: &SaveMcpServerInput, servers: &Object) -> Result<Value> {
    let nonempty = |s: &Option<String>| s.as_deref().is_some_and(|v| !v.trim().is_empty());
    let mixed = match input.transport {
        McpTransportType::Stdio => nonempty(&input.url) || !input.headers.is_empty(),
        McpTransportType::Http => {
            nonempty(&input.command)
                || !input.args.is_empty()
                || nonempty(&input.cwd)
                || !input.env.is_empty()
        }
    };
    ensure!(!mixed, "不可混用 stdio 和 HTTP 传输字段");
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
    let old_url = raw
        .get("url")
        .and_then(Value::as_str)
        .and_then(|url| http_url(url).ok());
    let new_url = if input.transport == McpTransportType::Http {
        input.url.as_deref().map(http_url).transpose()?
    } else {
        None
    };
    let same_endpoint = old_url == new_url && raw.contains_key("url") == new_url.is_some();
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
    if let Some(previous) = previous.filter(|_| !input.allow_cross_origin_headers) {
        check_header_origin(previous, &value)?;
    }
    Ok(value)
}

fn revision(raw: &str) -> String {
    hex::encode(ring::digest::digest(&ring::digest::SHA256, raw.as_bytes()))
}

// Pi's proper-lockfile acquires a directory at the canonical auth path plus ".lock".
// Its async writer renews the mtime and considers a lock stale after 30 seconds.
struct AuthLock(PathBuf);

impl AuthLock {
    fn try_acquire(target: &Path, stale: Duration) -> Result<Option<Self>> {
        let mut lock = target.as_os_str().to_owned();
        lock.push(".lock");
        let lock = PathBuf::from(lock);
        loop {
            match fs::create_dir(&lock) {
                Ok(()) => return Ok(Some(Self(lock))),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    match fs::symlink_metadata(&lock) {
                        Ok(m)
                            if m.is_dir()
                                && m.modified()?.elapsed().unwrap_or_default() > stale =>
                        {
                            match fs::remove_dir(&lock) {
                                Ok(()) => continue,
                                Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                                Err(e) => return Err(e.into()),
                            }
                        }
                        Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
                        Err(e) => return Err(e.into()),
                        _ => return Ok(None),
                    }
                }
                Err(e) => return Err(e.into()),
            }
        }
    }

    fn for_rename(agent_dir: &Path, old: &str, new: &str, auth: PathBuf) -> Result<Vec<Self>> {
        let refresh_path =
            |key: &str| agent_dir.join(format!("mcp-auth-refresh-{}", &revision(key)[..16]));
        let mut refresh = [refresh_path(old), refresh_path(new)];
        refresh.sort();
        let [first, second] = refresh;
        let targets = [(first, 20), (second, 20), (auth, 30)];
        let deadline = Instant::now() + Duration::from_secs(31);
        loop {
            let mut held = Vec::new();
            for (path, seconds) in &targets {
                let Some(lock) = Self::try_acquire(path, Duration::from_secs(*seconds))? else {
                    break;
                };
                held.push(lock);
            }
            if held.len() == targets.len() {
                return Ok(held);
            }
            // Return all partial locks before waiting so none age out while a refresh runs.
            drop(held);
            ensure!(Instant::now() < deadline, "等待 MCP 凭据锁超时");
            std::thread::sleep(Duration::from_millis(50));
        }
    }
}

impl Drop for AuthLock {
    fn drop(&mut self) {
        if let Err(e) = fs::remove_dir(&self.0) {
            log::warn!("Could not release MCP credentials lock: {e}");
        }
    }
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
            revision: revision(&raw_json),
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
        let _lock = self.lock(true)?;
        let mut doc = document(&self.read()?.1)?;
        let config = form_config(&input, &doc.mcp_servers)?;
        let previous = input
            .original_name
            .as_ref()
            .and_then(|old| doc.mcp_servers.remove(old));
        let new_url = config["url"].as_str().map(http_url).transpose()?;
        doc.mcp_servers.insert(input.name.clone(), config);
        if let (Some(old), Some(url), Some(previous)) = (&input.original_name, new_url, previous) {
            let old_ns = old.replace('-', "_");
            let new_ns = input.name.replace('-', "_");
            let old_url = previous["url"].as_str().and_then(|url| http_url(url).ok());
            if old_ns != new_ns && old_url.as_ref() == Some(&url) {
                return self.write_renamed(
                    &doc,
                    format!("mcp__{old_ns}|{url}"),
                    format!("mcp__{new_ns}|{url}"),
                );
            }
        }
        self.write(&doc)
    }

    fn write_renamed(
        &self,
        doc: &ConfigFile,
        old: String,
        new: String,
    ) -> Result<McpSettingsOverview> {
        let path = self.path.with_file_name("mcp-auth.json");
        let path = match path.canonicalize() {
            Ok(path) => path,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => path,
            Err(e) => return Err(e.into()),
        };
        let _locks = AuthLock::for_rename(
            self.path.parent().context("缺少 MCP 配置目录")?,
            &old,
            &new,
            path.clone(),
        )?;
        let bytes = match fs::read(&path) {
            Ok(bytes) => bytes,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return self.write(doc),
            Err(e) => return Err(e.into()),
        };
        let mut states: Object = serde_json::from_slice(&bytes)?;
        let Some(state) = states.get(&old).cloned() else {
            return self.write(doc);
        };
        ensure!(!states.contains_key(&new), "目标服务器已有 OAuth 凭据");
        // Keep the original grant usable until the renamed config is durable.
        states.insert(new, state);
        credentials::atomic(&path, &serde_json::to_vec_pretty(&states)?)?;
        let result = match self.write(doc) {
            Ok(result) => result,
            Err(error) => {
                credentials::atomic(&path, &bytes).context("恢复原 MCP 凭据失败")?;
                return Err(error);
            }
        };
        states.remove(&old);
        credentials::atomic(&path, &serde_json::to_vec_pretty(&states)?)?;
        Ok(result)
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
        let replace = input.mode == McpImportMode::Replace;
        if replace {
            let expected = input
                .expected_revision
                .context("替换 MCP 配置需要当前版本，请刷新后重试")?;
            ensure!(expected == revision(&raw), "MCP 配置版本冲突，请刷新后重试");
        }
        let mut doc = match document(&raw) {
            Ok(doc) => doc,
            Err(_) if replace => {
                // Recover readable top-level fields when repairing a damaged server map.
                let mut extra: Object =
                    serde_json::from_str(raw.trim_start_matches('\u{feff}')).unwrap_or_default();
                extra.remove("mcpServers");
                ConfigFile {
                    extra,
                    ..Default::default()
                }
            }
            Err(error) => return Err(error),
        };
        if !input.allow_cross_origin_headers {
            for (name, server) in &incoming {
                if let Some(previous) = doc.mcp_servers.get(name) {
                    check_header_origin(previous, server)?;
                }
            }
        }
        if replace {
            doc.mcp_servers.clear();
        }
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
            expected_revision: (mode == McpImportMode::Replace)
                .then(|| settings.get_mcp_settings())
                .transpose()?
                .map(|s| s.revision),
            allow_cross_origin_headers: false,
            mode,
        })
    }

    #[test]
    fn carried_headers_require_consent_for_cross_origin_drafts_and_saves() -> Result<()> {
        for (headers, consent, expected) in [
            (json!({"AUTHORIZATION":"test"}), false, false),
            (json!({}), false, true),
            (json!({"authorization":"replacement"}), false, true),
            (json!({"authorization":"test"}), true, true),
        ] {
            let dir = tempfile::tempdir()?;
            let settings = McpSettings::from_path(dir.path().join("mcp.json"));
            let before = import(
                &settings,
                json!({"server":{"url":"https://old.example/mcp","headers":{"Authorization":"test"}}}),
                McpImportMode::Replace,
            )?;
            let form: SaveMcpServerInput = serde_json::from_value(
                json!({"name":"server","originalName":"server",
                "transport":"http","url":"https://other.example/mcp","headers":headers,"allowCrossOriginHeaders":consent,
                "enabled":true,"exposure":"direct"}),
            )?;
            let draft = TestMcpServerInput {
                name: "server".into(),
                server: Some(form.clone()),
            };
            assert_eq!(settings.resolve_test_config(&draft).is_ok(), expected);
            assert_eq!(settings.save_mcp_server(form).is_ok(), expected);
            if !expected {
                assert_eq!(fs::read_to_string(&settings.path)?, before.raw_json);
            }
        }
        Ok(())
    }

    #[test]
    fn json_import_checks_header_origins_for_merge_and_replace() -> Result<()> {
        for mode in [McpImportMode::Merge, McpImportMode::Replace] {
            for (url, headers, allow, ok) in [
                (
                    "https://other.example/mcp",
                    json!({"X-KEY":"test", "Other":"new"}),
                    false,
                    false,
                ),
                (
                    "https://old.example:444/mcp",
                    json!({"x-key":"test"}),
                    false,
                    false,
                ),
                (
                    "https://other.example/mcp",
                    json!({"X-KEY":"test"}),
                    true,
                    true,
                ),
                (
                    "https://other.example/mcp",
                    json!({"X-KEY":"new"}),
                    false,
                    true,
                ),
                ("https://other.example/mcp", json!({}), false, true),
                (
                    "https://OLD.example:443/other",
                    json!({"X-KEY":"test"}),
                    false,
                    true,
                ),
            ] {
                let dir = tempfile::tempdir()?;
                let settings = McpSettings::from_path(dir.path().join("mcp.json"));
                let before = import(
                    &settings,
                    json!({"server":{"url":"https://old.example/mcp",
                    "headers":{"x-key":"test"}}}),
                    McpImportMode::Merge,
                )?;
                let result = settings.import_mcp_json(ImportMcpJsonInput {
                    json: json!({"new":{"command":"cat"}, "server":{"url":url,"headers":headers}})
                        .to_string(),
                    mode,
                    expected_revision: Some(before.revision),
                    allow_cross_origin_headers: allow,
                });
                if ok {
                    assert_eq!(result?.servers.len(), 2);
                } else {
                    assert!(result.unwrap_err().to_string().contains("HTTP 来源已改变"));
                    assert_eq!(fs::read_to_string(&settings.path)?, before.raw_json);
                }
            }
        }
        Ok(())
    }

    #[test]
    fn typed_save_and_test_reject_each_incompatible_transport_field() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let settings = McpSettings::from_path(dir.path().join("mcp.json"));
        for (transport, key, value) in [
            ("stdio", "url", json!("https://example.org")),
            ("stdio", "headers", json!({"X-Key":"value"})),
            ("http", "command", json!("cat")),
            ("http", "args", json!(["a"])),
            ("http", "cwd", json!(".")),
            ("http", "env", json!({"X":"value"})),
        ] {
            let mut raw =
                json!({"name":"server","transport":transport,"enabled":true,"exposure":"direct"});
            if transport == "stdio" {
                raw["command"] = json!("cat");
            } else {
                raw["url"] = json!("https://example.org");
            }
            raw[key] = value;
            let form: SaveMcpServerInput = serde_json::from_value(raw)?;
            let draft = TestMcpServerInput {
                name: form.name.clone(),
                server: Some(form.clone()),
            };
            assert!(settings
                .resolve_test_config(&draft)
                .unwrap_err()
                .to_string()
                .contains("不可混用"));
            assert!(settings
                .save_mcp_server(form)
                .unwrap_err()
                .to_string()
                .contains("不可混用"));
            assert!(!settings.path.exists());
        }
        Ok(())
    }

    #[test]
    fn replace_matches_current_revision_under_lock() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let settings = McpSettings::from_path(dir.path().join("mcp.json"));
        let stale = settings.get_mcp_settings()?.revision;
        let latest = import(
            &settings,
            json!({"concurrent":{"command":"cat"}}),
            McpImportMode::Merge,
        )?;
        let replace = |revision| {
            settings.import_mcp_json(ImportMcpJsonInput {
                json: "{}".into(),
                mode: McpImportMode::Replace,
                expected_revision: revision,
                allow_cross_origin_headers: false,
            })
        };
        assert!(replace(None)
            .unwrap_err()
            .to_string()
            .contains("需要当前版本"));
        assert!(replace(Some(stale))
            .unwrap_err()
            .to_string()
            .contains("冲突"));
        assert_eq!(fs::read_to_string(&settings.path)?, latest.raw_json);
        assert!(replace(Some(latest.revision))?.servers.is_empty());
        Ok(())
    }

    #[test]
    fn rename_waits_for_pi_refresh_locks_on_both_keys() -> Result<()> {
        use std::sync::mpsc;
        for locked in ["old", "new"] {
            let dir = tempfile::tempdir()?;
            let settings = McpSettings::from_path(dir.path().join("mcp.json"));
            let old = "mcp__old|https://example.org/";
            let new = "mcp__new|https://example.org/";
            let key = if locked == "old" { old } else { new };
            let lock = dir
                .path()
                .join(format!("mcp-auth-refresh-{}.lock", &revision(key)[..16]));
            let auth = dir.path().join("mcp-auth.json");
            fs::create_dir(&lock)?;
            let (tx, rx) = mpsc::channel();
            let task = std::thread::spawn(move || {
                tx.send(()).unwrap();
                settings.write_renamed(&ConfigFile::default(), old.into(), new.into())
            });
            rx.recv()?;
            std::thread::sleep(Duration::from_millis(150));
            assert!(!task.is_finished());
            assert!(!dir.path().join("mcp.json").exists());
            fs::write(&auth, json!({(old):{"token":"refreshed"}}).to_string())?;
            fs::remove_dir(&lock)?;
            task.join().unwrap()?;
            assert_eq!(
                serde_json::from_slice::<Value>(&fs::read(auth)?)?,
                json!({(new):{"token":"refreshed"}})
            );
        }
        Ok(())
    }

    #[test]
    fn rename_migrates_only_matching_oauth_grant_and_rejects_collisions() -> Result<()> {
        let dir = tempfile::tempdir()?;
        let settings = McpSettings::from_path(dir.path().join("mcp.json"));
        let auth = settings.path.with_file_name("mcp-auth.json");
        let original = import(
            &settings,
            json!({"old-name":{"url":"https://EXAMPLE.org:443"}}),
            McpImportMode::Merge,
        )?;
        let form: SaveMcpServerInput =
            serde_json::from_value(json!({"name":"new-name","originalName":"old-name",
            "transport":"http","url":"https://example.org/","enabled":true,"exposure":"direct"}))?;
        let old = "mcp__old_name|https://example.org/";
        let new = "mcp__new_name|https://example.org/";
        let collision = json!({(old):{"token":"old"},(new):{"token":"new"}});
        fs::write(&auth, collision.to_string())?;
        assert!(settings.save_mcp_server(form.clone()).is_err());
        assert_eq!(fs::read_to_string(&auth)?, collision.to_string());
        assert_eq!(fs::read_to_string(&settings.path)?, original.raw_json);
        fs::write(
            &auth,
            json!({(old):{"token":"old"},"unrelated":{}}).to_string(),
        )?;
        settings.save_mcp_server(form)?;
        assert_eq!(
            serde_json::from_slice::<Value>(&fs::read(&auth)?)?,
            json!({(new):{"token":"old"},"unrelated":{}})
        );
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(fs::metadata(&auth)?.permissions().mode() & 0o777, 0o600);
        }
        assert!(!dir.path().join("mcp-auth.json.lock").exists());
        Ok(())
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
            json!({"bad":{"command":"cat","url":"https://example.org"}}),
            json!({"bad":{"type":"stdio","command":"cat","url":"https://example.org"}}),
            json!({"bad":{"type":"http","command":"cat","url":"https://example.org"}}),
            json!({"bad":{"command":"cat","headers":{}}}),
            json!({"bad":{"command":"cat","oauth":{}}}),
            json!({"bad":{"command":"cat","auth":{}}}),
            json!({"bad":{"url":"https://example.org","env":{}}}),
            json!({"bad":{"url":"https://example.org","args":[]}}),
            json!({"bad":{"url":"https://example.org","cwd":"."}}),
            json!({"bad":{"command":"cat","timeout":0.999}}),
            json!({"bad":{"command":"cat","timeout":3600.001}}),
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

    #[test]
    fn cross_origin_json_rejects_trimmed_headers_and_inherited_provider_auth() -> Result<()> {
        let root = tempfile::tempdir()?;
        let settings = McpSettings::from_path(root.path().join("mcp.json"));
        let initial = import(
            &settings,
            json!({
                "mcpServers": {
                    "hdr": {
                        "url": "https://origin-a.example.com/mcp",
                        "headers": { "Authorization": "Bearer secret-1" }
                    },
                    "prov": {
                        "url": "https://origin-a.example.com/mcp",
                        "auth": { "provider": "anthropic" }
                    }
                }
            }),
            McpImportMode::Merge,
        )?;
        // OWS-padded header value must still be treated as carried over across origins.
        assert!(settings
            .import_mcp_json(ImportMcpJsonInput {
                json: json!({
                    "mcpServers": {
                        "hdr": {
                            "url": "https://origin-b.example.com/mcp",
                            "headers": { "authorization": "  Bearer secret-1\t" }
                        }
                    }
                })
                .to_string(),
                mode: McpImportMode::Merge,
                expected_revision: None,
                allow_cross_origin_headers: false,
            })
            .is_err());
        // Inherited auth.provider must also require cross-origin consent in Merge and Replace.
        assert!(settings
            .import_mcp_json(ImportMcpJsonInput {
                json: json!({
                    "mcpServers": {
                        "prov": {
                            "url": "https://origin-b.example.com/mcp",
                            "auth": { "provider": "anthropic" }
                        }
                    }
                })
                .to_string(),
                mode: McpImportMode::Replace,
                expected_revision: Some(initial.revision.clone()),
                allow_cross_origin_headers: false,
            })
            .is_err());
        // Explicit consent allows cross-origin migration of both.
        let allowed = settings.import_mcp_json(ImportMcpJsonInput {
            json: json!({
                "mcpServers": {
                    "hdr": {
                        "url": "https://origin-b.example.com/mcp",
                        "headers": { "authorization": "  Bearer secret-1\t" }
                    },
                    "prov": {
                        "url": "https://origin-b.example.com/mcp",
                        "auth": { "provider": "anthropic" }
                    }
                }
            })
            .to_string(),
            mode: McpImportMode::Replace,
            expected_revision: Some(initial.revision),
            allow_cross_origin_headers: true,
        })?;
        assert_eq!(allowed.servers.len(), 2);
        Ok(())
    }
}
