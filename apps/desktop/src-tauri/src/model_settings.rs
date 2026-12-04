//! Model preferences and credentials owned by the desktop.
use crate::{
    credentials::{self, Vault},
    models::AppSettings,
    proxy::upstream_client,
};
use anyhow::{bail, ensure, Context, Result};
use hyper::header::{HeaderMap, HeaderValue, AUTHORIZATION};
use reqwest::Url;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::{BTreeMap, BTreeSet, HashMap, HashSet},
    fs::{self, File, OpenOptions},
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
#[serde(rename_all = "camelCase")]
pub struct DiscoverModelsInput {
    id: String,
    base_url: String,
    api_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ProviderInput {
    #[serde(flatten)]
    provider: CustomProvider,
    api_key: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SaveModelSettingsInput {
    builtin_providers: BTreeMap<String, BuiltinModelSelection>,
    custom_providers: Vec<ProviderInput>,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredProvider {
    #[serde(flatten)]
    provider: CustomProvider,
    key_ref: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct PublicProvider<'a> {
    #[serde(flatten)]
    provider: &'a CustomProvider,
    has_api_key: bool,
}

#[derive(Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
struct StoredSettings {
    builtin_providers: BTreeMap<String, BuiltinModelSelection>,
    custom_providers: Vec<StoredProvider>,
}

pub struct ModelSettings {
    vault: Vault,
    path: PathBuf,
    lock_path: PathBuf,
}

impl ModelSettings {
    pub fn new(root: &Path) -> Result<Self> {
        Ok(Self {
            vault: Vault::new(root)?,
            path: root.join("model-settings.json"),
            lock_path: root.join("model-settings.lock"),
        })
    }

    // The metadata and its credential references are shared by all app instances.
    fn lock(&self, writable: bool) -> Result<File> {
        let file = OpenOptions::new()
            .read(true)
            .write(true)
            .create(true)
            .truncate(false)
            .open(&self.lock_path)?;
        if writable {
            file.lock()?;
        } else {
            file.lock_shared()?;
        }
        Ok(file)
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

    pub fn providers(&self) -> Result<Vec<CustomProvider>> {
        let _lock = self.lock(false)?;
        Ok(self
            .load()?
            .custom_providers
            .into_iter()
            .map(|item| item.provider)
            .collect())
    }

    pub fn save(&self, mut input: SaveModelSettingsInput) -> Result<Value> {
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
        };
        let mut new_keys = Vec::new();
        let persist = (|| -> Result<()> {
            for item in input.custom_providers {
                let key_ref = match item.api_key.as_deref().map(str::trim) {
                    Some("") => None,
                    Some(key) => {
                        let key_ref = format!("model-{}", uuid::Uuid::new_v4());
                        self.vault.set(&key_ref, Some(key))?;
                        new_keys.push(key_ref.clone());
                        Some(key_ref)
                    }
                    None => previous
                        .get(item.provider.id.as_str())
                        .filter(|old| old.provider.base_url == item.provider.base_url)
                        .and_then(|old| old.key_ref.clone()),
                };
                next.custom_providers.push(StoredProvider {
                    provider: item.provider,
                    key_ref,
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
            .filter_map(|item| item.key_ref.as_deref())
            .collect();
        for key in state
            .custom_providers
            .iter()
            .filter_map(|item| item.key_ref.as_deref())
        {
            if !retained.contains(key) {
                self.remove_key(key);
            }
        }
        Ok(public_settings(&next))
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
        let mut headers = HeaderMap::new();
        if let Some(key_ref) = &item.key_ref {
            let key = self
                .vault
                .read(key_ref)?
                .context("找不到已保存的 API Key")?;
            headers.insert(AUTHORIZATION, bearer(&key)?.context("API Key 为空")?);
        }
        Ok(Some(headers))
    }

    pub async fn discover(
        &self,
        input: DiscoverModelsInput,
        settings: AppSettings,
    ) -> Result<Vec<CustomModel>> {
        let base = base_url(&input.base_url)?;
        let key = match input.api_key {
            Some(key) => Some(key),
            None => {
                let _lock = self.lock(false)?;
                let state = self.load()?;
                state
                    .custom_providers
                    .iter()
                    .find(|item| item.provider.id == input.id && item.provider.base_url == base)
                    .and_then(|item| item.key_ref.as_deref())
                    .map(|key_ref| self.vault.read(key_ref)?.context("找不到已保存的 API Key"))
                    .transpose()?
            }
        };
        let client = upstream_client(
            &settings.default_upstream_proxy_mode,
            settings.default_upstream_proxy_url.as_deref(),
        )?
        .timeout(Duration::from_secs(30))
        .build()?;
        let url = endpoint(&base, "models")?;
        let mut request = client.get(url);
        if let Some(auth) = bearer(key.as_deref().unwrap_or("").trim())? {
            request = request.header(AUTHORIZATION, auth);
        }
        let mut response = request.send().await.context("无法连接模型列表 API")?;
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
}

fn public_settings(state: &StoredSettings) -> Value {
    serde_json::json!({
        "builtinProviders": state.builtin_providers,
        "customProviders": state.custom_providers.iter().map(|item| PublicProvider {
            provider: &item.provider,
            has_api_key: item.key_ref.is_some(),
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
}
