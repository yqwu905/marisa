//! Model preferences and credentials owned by the desktop.
use crate::{
    credentials::{self, Vault},
    models::{AppSettings, ProxyMode},
    proxy::{http_proxy_url, provider_client, upstream_client, NetworkPolicy},
};
use anyhow::{bail, ensure, Context, Result};
use hyper::header::{HeaderMap, HeaderName, HeaderValue, AUTHORIZATION};
use parking_lot::Mutex;
use reqwest::{Client, Url};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs::{self, File},
    path::{Path, PathBuf},
    time::Duration,
};

pub const CUSTOM_PREFIX: &str = "marisa-custom-";

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum ThinkingLevel {
    Off,
    Minimal,
    Low,
    Medium,
    High,
    Xhigh,
    Max,
}

#[derive(Clone, Copy, Debug, Eq, Ord, PartialEq, PartialOrd, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum Modality {
    Text,
    Image,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomModel {
    pub id: String,
    pub name: String,
    pub enabled: bool,
    pub context_window: u32,
    pub max_tokens: u32,
    pub modalities: BTreeSet<Modality>,
    pub thinking_levels: BTreeSet<ThinkingLevel>,
    pub default_thinking_level: ThinkingLevel,
}

#[derive(Clone, Copy, Debug, Deserialize, Serialize)]
#[serde(rename_all = "snake_case")]
enum MaxTokensField {
    MaxTokens,
    MaxCompletionTokens,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomProvider {
    pub id: String,
    name: String,
    base_url: String,
    enabled: bool,
    max_tokens_field: MaxTokensField,
    models: Vec<CustomModel>,
}

#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct BuiltinModelSelection {
    enabled: bool,
    model_ids: Vec<String>,
}

#[derive(Deserialize)]
struct RequestHeaderInput {
    name: String,
    value: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsInput {
    id: String,
    base_url: String,
    api_key: Option<String>,
    request_headers: Option<Vec<RequestHeaderInput>>,
    proxy: Option<ModelProxySettings>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderInput {
    #[serde(flatten)]
    provider: CustomProvider,
    api_key: Option<String>,
    request_headers: Option<Vec<RequestHeaderInput>>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveModelSettingsInput {
    builtin_providers: BTreeMap<String, BuiltinModelSelection>,
    custom_providers: Vec<ProviderInput>,
    proxy: Option<ModelProxySettings>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredProvider {
    #[serde(flatten)]
    provider: CustomProvider,
    key_ref: Option<String>,
    #[serde(default, skip_serializing_if = "BTreeMap::is_empty")]
    header_refs: BTreeMap<String, String>,
}

impl StoredProvider {
    fn credential_refs(&self) -> impl Iterator<Item = &str> {
        self.key_ref
            .iter()
            .chain(self.header_refs.values())
            .map(String::as_str)
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicProvider<'a> {
    #[serde(flatten)]
    provider: &'a CustomProvider,
    has_api_key: bool,
    request_header_names: Vec<&'a str>,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredSettings {
    builtin_providers: BTreeMap<String, BuiltinModelSelection>,
    custom_providers: Vec<StoredProvider>,
    #[serde(default)]
    proxy: ModelProxySettings,
}

#[derive(Clone, Debug, Default, Deserialize, PartialEq, Serialize)]
struct ModelProxySettings {
    mode: Option<ProxyMode>,
    url: Option<String>,
}

impl ModelProxySettings {
    fn validated(mut self) -> Result<Self> {
        self.url = if self.mode == Some(ProxyMode::Custom) {
            let url = self
                .url
                .as_deref()
                .map(str::trim)
                .context("请输入有效的 HTTP 代理 URL")?;
            http_proxy_url(Some(url)).context("请输入有效的 HTTP 代理 URL")?;
            Some(url.to_owned())
        } else {
            None
        };
        Ok(self)
    }
}

struct ProxyClients {
    settings: ModelProxySettings,
    policy: NetworkPolicy,
    general: Client,
    restricted: Client,
}

pub struct ModelSettings {
    vault: Vault,
    path: PathBuf,
    lock_path: PathBuf,
    proxy_clients: Mutex<Option<ProxyClients>>,
}

impl ModelSettings {
    pub fn new(root: &Path) -> Result<Self> {
        Ok(Self {
            vault: Vault::new(root)?,
            path: root.join("model-settings.json"),
            lock_path: root.join("model-settings.lock"),
            proxy_clients: Mutex::new(None),
        })
    }

    // The metadata and its credential references are shared by all app instances.
    fn lock(&self, writable: bool) -> Result<File> {
        credentials::settings_lock(&self.lock_path, writable)
    }

    fn load(&self) -> Result<StoredSettings> {
        match fs::read(&self.path) {
            Ok(bytes) => Ok(serde_json::from_slice(&bytes)?),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(StoredSettings::default()),
            Err(e) => Err(e.into()),
        }
    }

    pub fn public(&self) -> Result<Value> {
        let _lock = self.lock(false)?;
        Ok(public_settings(&self.load()?))
    }

    pub fn context_window(&self, model: &str) -> Result<Option<i64>> {
        let Some((provider, id)) = model.split_once('/') else {
            return Ok(None);
        };
        if !provider.starts_with(CUSTOM_PREFIX) {
            return Ok(None);
        }
        Ok(self
            .providers()?
            .into_iter()
            .find(|p| p.id == provider)
            .and_then(|p| p.models.into_iter().find(|m| m.id == id))
            .map(|m| i64::from(m.context_window)))
    }

    pub fn providers(&self) -> Result<Vec<CustomProvider>> {
        Ok(self.gateway_config()?.0)
    }

    pub fn gateway_config(&self) -> Result<(Vec<CustomProvider>, bool)> {
        let _lock = self.lock(false)?;
        let state = self.load()?;
        Ok((
            state
                .custom_providers
                .into_iter()
                .map(|item| item.provider)
                .collect(),
            state.proxy.mode.is_some(),
        ))
    }

    pub fn proxy_client(
        &self,
        restricted: bool,
        fallback: Option<(&ProxyMode, Option<&str>)>,
        policy: &NetworkPolicy,
    ) -> Result<Option<Client>> {
        let _lock = self.lock(false)?;
        let mut proxy = self.load()?.proxy;
        let mut cache = self.proxy_clients.lock();
        if proxy.mode.is_none() {
            let Some((mode, url)) = fallback else {
                *cache = None;
                return Ok(None);
            };
            proxy = ModelProxySettings {
                mode: Some(mode.clone()),
                url: url.map(str::to_owned),
            };
        }
        if cache
            .as_ref()
            .is_none_or(|clients| clients.settings != proxy || clients.policy != *policy)
        {
            let mode = proxy.mode.as_ref().context("missing model proxy mode")?;
            let url = proxy.url.as_deref();
            *cache = Some(ProxyClients {
                general: upstream_client(mode, url, policy)?.build()?,
                restricted: provider_client(mode, url, policy)?.build()?,
                policy: policy.clone(),
                settings: proxy,
            });
        }
        Ok(cache.as_ref().map(|clients| {
            if restricted {
                &clients.restricted
            } else {
                &clients.general
            }
            .clone()
        }))
    }

    pub fn save(&self, mut input: SaveModelSettingsInput) -> Result<Value> {
        let proxy = input.proxy.map(ModelProxySettings::validated).transpose()?;
        let mut ids = HashSet::new();
        for item in &mut input.custom_providers {
            validate_provider(&mut item.provider)?;
            ensure!(ids.insert(item.provider.id.clone()), "重复的 Provider ID");
            if let Some(key) = &item.api_key {
                bearer(key.trim())?;
            }
        }
        let _lock = self.lock(true)?;
        let state = self.load()?;
        let previous: HashMap<_, _> = state
            .custom_providers
            .iter()
            .map(|item| (item.provider.id.as_str(), item))
            .collect();
        let mut next = StoredSettings {
            builtin_providers: input.builtin_providers,
            custom_providers: Vec::new(),
            proxy: proxy.unwrap_or_else(|| state.proxy.clone()),
        };
        let mut new_keys = Vec::new();
        let persist = (|| -> Result<()> {
            for item in input.custom_providers {
                let old = previous
                    .get(item.provider.id.as_str())
                    .copied()
                    .filter(|old| old.provider.base_url == item.provider.base_url);
                let header_sources = header_sources(old, item.request_headers.as_deref())?;
                let key_ref = match item.api_key.as_deref().map(str::trim) {
                    Some("") => None,
                    Some(key) => Some(self.store_key(key, &mut new_keys)?),
                    None => old.and_then(|old| old.key_ref.clone()),
                };
                let mut header_refs = BTreeMap::new();
                for (name, source) in header_sources {
                    let key_ref = match source {
                        HeaderSource::Saved(key_ref) => key_ref.to_owned(),
                        HeaderSource::Input(value) => self.store_key(value, &mut new_keys)?,
                    };
                    header_refs.insert(name, key_ref);
                }
                next.custom_providers.push(StoredProvider {
                    provider: item.provider,
                    key_ref,
                    header_refs,
                });
            }
            credentials::atomic(&self.path, &serde_json::to_vec_pretty(&next)?)
        })();
        if let Err(error) = persist {
            for key in new_keys {
                self.remove_key(&key);
            }
            return Err(error);
        }
        let retained: HashSet<_> = next
            .custom_providers
            .iter()
            .flat_map(StoredProvider::credential_refs)
            .collect();
        for key in state
            .custom_providers
            .iter()
            .flat_map(StoredProvider::credential_refs)
        {
            if !retained.contains(key) {
                self.remove_key(key);
            }
        }
        Ok(public_settings(&next))
    }

    fn store_key(&self, value: &str, new_keys: &mut Vec<String>) -> Result<String> {
        let key_ref = format!("model-{}", uuid::Uuid::new_v4());
        self.vault.set(&key_ref, Some(value))?;
        new_keys.push(key_ref.clone());
        Ok(key_ref)
    }

    fn remove_key(&self, key: &str) {
        if let Err(error) = self.vault.set(key, None) {
            log::warn!("could not remove unused model credential: {error}");
        }
    }

    pub fn auth_for(&self, id: &str, url: &Url) -> Result<Option<HeaderMap>> {
        let _lock = self.lock(false)?;
        let state = self.load()?;
        let Some(item) = state
            .custom_providers
            .iter()
            .find(|item| item.provider.id == id)
        else {
            return Ok(None);
        };
        if endpoint(&item.provider.base_url, "chat/completions")? != *url {
            return Ok(None);
        }
        Ok(Some(self.upstream_headers(Some(item), None, None)?))
    }

    pub async fn discover(
        &self,
        input: DiscoverModelsInput,
        settings: AppSettings,
    ) -> Result<Vec<CustomModel>> {
        let base = base_url(&input.base_url)?;
        let (headers, proxy) = {
            let _lock = self.lock(false)?;
            let state = self.load()?;
            let saved = state
                .custom_providers
                .iter()
                .find(|item| item.provider.id == input.id && item.provider.base_url == base);
            let headers = self.upstream_headers(
                saved,
                input.api_key.as_deref(),
                input.request_headers.as_deref(),
            )?;
            let proxy = input
                .proxy
                .map(ModelProxySettings::validated)
                .transpose()?
                .unwrap_or(state.proxy);
            (headers, proxy)
        };
        let (mode, url) = match &proxy.mode {
            Some(mode) => (mode, proxy.url.as_deref()),
            None => (
                &settings.default_upstream_proxy_mode,
                settings.default_upstream_proxy_url.as_deref(),
            ),
        };
        let client = upstream_client(mode, url, &NetworkPolicy::from(&settings))?
            .timeout(Duration::from_secs(30))
            .build()?;
        let mut response = client
            .get(endpoint(&base, "models")?)
            .headers(headers)
            .send()
            .await
            .context("无法连接模型列表 API")?;
        ensure!(
            response.status().is_success(),
            "模型列表 API 返回 HTTP {}",
            response.status()
        );
        let mut body = Vec::new();
        while let Some(chunk) = response.chunk().await? {
            ensure!(
                body.len() + chunk.len() <= 8 * 1024 * 1024,
                "模型列表超过 8 MiB"
            );
            body.extend_from_slice(&chunk);
        }
        parse_discovery(&serde_json::from_slice(&body).context("模型列表响应不是有效 JSON")?)
    }

    fn upstream_headers(
        &self,
        saved: Option<&StoredProvider>,
        api_key: Option<&str>,
        input: Option<&[RequestHeaderInput]>,
    ) -> Result<HeaderMap> {
        let mut headers = HeaderMap::new();
        for (name, source) in header_sources(saved, input)? {
            let value = match source {
                HeaderSource::Saved(key_ref) => self
                    .vault
                    .read(key_ref)?
                    .with_context(|| format!("找不到已保存的请求 Header {name}"))?,
                HeaderSource::Input(value) => value.to_owned(),
            };
            let value = sensitive_header_value(&name, &value)?;
            headers.insert(HeaderName::from_bytes(name.as_bytes())?, value);
        }
        if !headers.contains_key(AUTHORIZATION) {
            let auth = match api_key {
                Some(key) => bearer(key.trim())?,
                None => saved
                    .and_then(|item| item.key_ref.as_deref())
                    .map(|key_ref| {
                        let key = self
                            .vault
                            .read(key_ref)?
                            .context("找不到已保存的 API Key")?;
                        bearer(&key)?.context("API Key 为空")
                    })
                    .transpose()?,
            };
            if let Some(auth) = auth {
                headers.insert(AUTHORIZATION, auth);
            }
        }
        Ok(headers)
    }
}

fn public_settings(state: &StoredSettings) -> Value {
    serde_json::json!({
        "proxy": state.proxy,
        "builtinProviders": state.builtin_providers,
        "customProviders": state.custom_providers.iter().map(|item| PublicProvider {
            provider: &item.provider,
            has_api_key: item.key_ref.is_some(),
            request_header_names: item.header_refs.keys().map(String::as_str).collect(),
        }).collect::<Vec<_>>(),
    })
}

fn base_url(raw: &str) -> Result<String> {
    let url = Url::parse(raw.trim()).context("请输入有效的 API Base URL")?;
    ensure!(
        matches!(url.scheme(), "http" | "https")
            && url.host_str().is_some()
            && url.username().is_empty()
            && url.password().is_none()
            && url.query().is_none()
            && url.fragment().is_none(),
        "API Base URL 必须是无凭证、查询参数或片段的 HTTP(S) 地址"
    );
    ensure!(
        !url.path()
            .trim_end_matches('/')
            .ends_with("/chat/completions")
            && !url.path().trim_end_matches('/').ends_with("/models"),
        "请输入 API Base URL，例如 https://example.com/v1"
    );
    Ok(url.as_str().trim_end_matches('/').into())
}

fn endpoint(base: &str, route: &str) -> Result<Url> {
    Ok(Url::parse(&format!("{base}/{route}"))?)
}

fn bearer(key: &str) -> Result<Option<HeaderValue>> {
    if key.is_empty() {
        return Ok(None);
    }
    let mut value = HeaderValue::from_str(&format!("Bearer {key}")).context("API Key 格式无效")?;
    value.set_sensitive(true);
    Ok(Some(value))
}

enum HeaderSource<'a> {
    Saved(&'a str),
    Input(&'a str),
}

// A supplied list replaces the saved list. A row without a value keeps the
// matching credential for the same Provider and base URL.
fn header_sources<'a>(
    saved: Option<&'a StoredProvider>,
    input: Option<&'a [RequestHeaderInput]>,
) -> Result<BTreeMap<String, HeaderSource<'a>>> {
    let saved = saved.map(|item| &item.header_refs);
    let Some(input) = input else {
        return Ok(saved
            .into_iter()
            .flatten()
            .map(|(name, key_ref)| (name.clone(), HeaderSource::Saved(key_ref)))
            .collect());
    };
    let mut sources = BTreeMap::new();
    for header in input {
        let name = HeaderName::from_bytes(header.name.trim().as_bytes())
            .context("请求 Header 名称无效")?;
        let name = name.as_str();
        ensure!(
            !matches!(
                name,
                "host"
                    | "content-length"
                    | "connection"
                    | "proxy-connection"
                    | "keep-alive"
                    | "proxy-authenticate"
                    | "proxy-authorization"
                    | "expect"
                    | "te"
                    | "trailer"
                    | "transfer-encoding"
                    | "upgrade"
                    | "x-marisa-gateway-token"
            ),
            "请求 Header {name} 由应用管理"
        );
        ensure!(!sources.contains_key(name), "重复的请求 Header {name}");
        let source = match header.value.as_deref() {
            Some(value) => {
                sensitive_header_value(name, value)?;
                HeaderSource::Input(value)
            }
            None => HeaderSource::Saved(
                saved
                    .and_then(|headers| headers.get(name))
                    .with_context(|| format!("请输入请求 Header {name} 的值"))?,
            ),
        };
        sources.insert(name.to_owned(), source);
    }
    Ok(sources)
}

fn sensitive_header_value(name: &str, value: &str) -> Result<HeaderValue> {
    let mut value =
        HeaderValue::from_str(value).with_context(|| format!("请求 Header {name} 的值无效"))?;
    value.set_sensitive(true);
    Ok(value)
}

fn validate_provider(provider: &mut CustomProvider) -> Result<()> {
    credentials::component(&provider.id)?;
    ensure!(
        provider
            .id
            .strip_prefix(CUSTOM_PREFIX)
            .is_some_and(|id| uuid::Uuid::parse_str(id).is_ok()),
        "无效的自定义 Provider ID"
    );
    provider.name = provider.name.trim().into();
    ensure!(!provider.name.is_empty(), "请输入 Provider 名称");
    provider.base_url = base_url(&provider.base_url)?;
    let mut ids = HashSet::new();
    for model in &mut provider.models {
        model.id = model.id.trim().into();
        model.name = model.name.trim().into();
        ensure!(
            !model.id.is_empty() && ids.insert(model.id.clone()),
            "模型 ID 为空或重复"
        );
        if model.name.is_empty() {
            model.name = model.id.clone();
        }
        ensure!(
            model.context_window > 0
                && model.max_tokens > 0
                && model.max_tokens <= model.context_window,
            "模型 {} 的最大输出必须为正数，且不能超过上下文长度",
            model.id
        );
        ensure!(
            model.modalities.contains(&Modality::Text),
            "模型必须支持文本输入"
        );
        ensure!(
            model
                .thinking_levels
                .contains(&model.default_thinking_level),
            "默认思考等级必须在支持范围内"
        );
        ensure!(
            model.thinking_levels.contains(&ThinkingLevel::Off),
            "模型思考等级必须包含 off"
        );
    }
    Ok(())
}

fn parse_discovery(response: &Value) -> Result<Vec<CustomModel>> {
    let Some(data) = response["data"].as_array() else {
        bail!("模型列表响应缺少 data 数组");
    };
    let mut models = BTreeMap::new();
    for item in data {
        let Some(id) = item["id"]
            .as_str()
            .map(str::trim)
            .filter(|id| !id.is_empty())
        else {
            continue;
        };
        let count = |v: &Value| {
            v.as_u64()
                .and_then(|v| u32::try_from(v).ok())
                .filter(|v| *v > 0)
        };
        let context_window = count(&item["context_length"]).unwrap_or(32_768);
        let max_tokens = count(&item["max_output_tokens"])
            .or_else(|| count(&item["top_provider"]["max_completion_tokens"]))
            .unwrap_or(4096)
            .min(context_window);
        let mut modalities = BTreeSet::from([Modality::Text]);
        if item["architecture"]["input_modalities"]
            .as_array()
            .is_some_and(|modalities| modalities.iter().any(|v| v == "image"))
        {
            modalities.insert(Modality::Image);
        }
        models.entry(id).or_insert_with(|| CustomModel {
            id: id.into(),
            name: item["name"]
                .as_str()
                .filter(|name| !name.trim().is_empty())
                .unwrap_or(id)
                .into(),
            enabled: false,
            context_window,
            max_tokens,
            modalities,
            thinking_levels: BTreeSet::from([ThinkingLevel::Off]),
            default_thinking_level: ThinkingLevel::Off,
        });
    }
    Ok(models.into_values().collect())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[tokio::test]
    async fn discovery_uses_draft_proxy_then_falls_back_to_saved_proxy() -> Result<()> {
        use tokio::{
            io::{AsyncBufReadExt, AsyncWriteExt, BufReader},
            net::TcpListener,
        };

        let root = tempfile::tempdir()?;
        let settings = ModelSettings::new(root.path())?;
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let proxy = json!({"mode":"custom", "url":format!("http://{}", listener.local_addr()?)});
        let probe = json!({"id":"unsaved-provider", "baseUrl":"http://127.0.0.1:1/v1"});
        for use_draft in [true, false] {
            let mut input = probe.clone();
            if use_draft {
                input["proxy"] = proxy.clone();
            } else {
                settings.save(serde_json::from_value(json!({
                    "proxy": proxy, "builtinProviders": {}, "customProviders": [],
                }))?)?;
            }
            let mut defaults = crate::coordinator::defaults();
            defaults.default_upstream_proxy_mode = ProxyMode::Direct;
            let discover = settings.discover(serde_json::from_value(input)?, defaults);
            let capture = async {
                let (socket, _) = listener.accept().await?;
                let mut socket = BufReader::new(socket);
                let mut line = String::new();
                socket.read_line(&mut line).await?;
                assert_eq!(line, "GET http://127.0.0.1:1/v1/models HTTP/1.1\r\n");
                loop {
                    line.clear();
                    if socket.read_line(&mut line).await? == 0 || line == "\r\n" {
                        break;
                    }
                }
                let body = r#"{"data":[{"id":"detected-model"}]}"#;
                socket.get_mut().write_all(
                    format!("HTTP/1.1 200 OK\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).as_bytes()
                ).await?;
                Ok::<_, anyhow::Error>(())
            };
            let (models, captured) = tokio::time::timeout(Duration::from_secs(5), async {
                tokio::join!(discover, capture)
            })
            .await?;
            captured?;
            assert_eq!(models?[0].id, "detected-model");
        }
        Ok(())
    }

    #[test]
    fn credentials_are_shared_only_with_the_saved_inference_endpoint() -> Result<()> {
        let root = tempfile::tempdir()?;
        let ui = ModelSettings::new(root.path())?;
        let gateway = ModelSettings::new(root.path())?;
        let id = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
        let base = "http://127.0.0.1:8765/api/v1";
        let mut input = json!({
            "builtinProviders":{},
            "customProviders":[{
                "id":id, "name":"Test", "baseUrl":base, "apiKey":"local-test-key",
                "enabled":true, "maxTokensField":"max_tokens", "models":[]
            }]
        });
        ui.save(serde_json::from_value(input.clone())?)?;
        assert_eq!(
            gateway.public()?["customProviders"][0]["requestHeaderNames"],
            json!([])
        );
        let target = endpoint(base, "chat/completions")?;
        assert_eq!(
            gateway.auth_for(&id, &target)?.unwrap()[AUTHORIZATION],
            "Bearer local-test-key"
        );
        for wrong in [
            endpoint(base, "models")?,
            Url::parse("http://localhost:8765/api/v1/chat/completions")?,
            Url::parse("http://127.0.0.1:8765/api/v1/chat/completions?extra=yes")?,
        ] {
            assert!(gateway.auth_for(&id, &wrong)?.is_none());
        }
        input["customProviders"][0]
            .as_object_mut()
            .unwrap()
            .remove("apiKey");
        input["customProviders"][0]["baseUrl"] = json!("http://localhost:4567/v1");
        let next = ui.save(serde_json::from_value(input)?)?;
        assert_eq!(gateway.public()?, next);
        assert_eq!(next["customProviders"][0]["hasApiKey"], false);
        assert!(gateway.auth_for(&id, &target)?.is_none());
        assert!(gateway
            .auth_for(
                &id,
                &endpoint("http://localhost:4567/v1", "chat/completions")?
            )?
            .unwrap()
            .is_empty());
        Ok(())
    }

    #[test]
    fn request_header_values_stay_private_and_bound_to_the_base_url() -> Result<()> {
        let root = tempfile::tempdir()?;
        let settings = ModelSettings::new(root.path())?;
        let id = format!("{CUSTOM_PREFIX}{}", uuid::Uuid::new_v4());
        let base = "https://models.example.test/v1";
        let target = endpoint(base, "chat/completions")?;
        let mut input = json!({
            "builtinProviders": {},
            "customProviders": [{
                "id": id, "name": "Test", "baseUrl": base, "enabled": true,
                "maxTokensField": "max_tokens", "models": [],
                "requestHeaders": [
                    {"name": "X-Codehub-Token", "value": "fixture-header-secret"},
                    {"name": "X-Team", "value": "fixture-team"}
                ]
            }]
        });
        let public = settings.save(serde_json::from_value(input.clone())?)?;
        assert_eq!(
            public["customProviders"][0]["requestHeaderNames"],
            json!(["x-codehub-token", "x-team"])
        );
        assert!(!public.to_string().contains("fixture-header-secret"));
        assert!(!fs::read_to_string(&settings.path)?.contains("fixture-header-secret"));
        assert!(!serde_json::to_string(&settings.providers()?)?.contains("x-codehub-token"));
        let headers = settings.auth_for(&id, &target)?.unwrap();
        assert_eq!(headers["x-codehub-token"], "fixture-header-secret");
        assert!(headers["x-codehub-token"].is_sensitive());
        assert!(!headers.contains_key(AUTHORIZATION));
        assert!(settings
            .auth_for(&id, &endpoint(base, "models")?)?
            .is_none());
        let original_refs = settings.load()?.custom_providers.remove(0).header_refs;

        for invalid in [
            json!([{"name": "x-team", "value": "a"}, {"name": "X-TEAM", "value": "b"}]),
            json!([{"name": "x-team", "value": "a\r\nx-injected: b"}]),
            json!([{"name": "Transfer-Encoding", "value": "chunked"}]),
        ] {
            let mut invalid_input = input.clone();
            invalid_input["customProviders"][0]["requestHeaders"] = invalid;
            assert!(settings
                .save(serde_json::from_value(invalid_input)?)
                .is_err());
            assert_eq!(settings.public()?, public);
        }

        input["customProviders"][0]["apiKey"] = json!("fixture-bearer");
        input["customProviders"][0]["requestHeaders"] = json!([
            {"name": "X-CODEHUB-TOKEN"},
            {"name": "Authorization", "value": "Basic fixture"}
        ]);
        settings.save(serde_json::from_value(input.clone())?)?;
        let headers = settings.auth_for(&id, &target)?.unwrap();
        assert_eq!(headers["x-codehub-token"], "fixture-header-secret");
        assert_eq!(headers[AUTHORIZATION], "Basic fixture");
        assert!(!headers.contains_key("x-team"));
        assert!(settings.vault.read(&original_refs["x-team"])?.is_none());

        let new_base = "https://other.example.test/v1";
        input["customProviders"][0]["baseUrl"] = json!(new_base);
        input["customProviders"][0]
            .as_object_mut()
            .unwrap()
            .remove("apiKey");
        assert!(settings
            .save(serde_json::from_value(input.clone())?)
            .is_err());
        assert!(settings
            .auth_for(&id, &endpoint(new_base, "chat/completions")?)?
            .is_none());
        input["customProviders"][0]["requestHeaders"] = json!([]);
        settings.save(serde_json::from_value(input)?)?;
        assert!(settings.auth_for(&id, &target)?.is_none());
        assert!(settings
            .auth_for(&id, &endpoint(new_base, "chat/completions")?)?
            .unwrap()
            .is_empty());
        assert!(settings
            .vault
            .read(&original_refs["x-codehub-token"])?
            .is_none());
        Ok(())
    }
}
