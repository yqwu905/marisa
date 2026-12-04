use crate::models::{
    AppSettings, ProxyMode, UpdateAssetInfo, UpdateInstallKind, UpdateReleaseInfo,
};
use anyhow::{bail, ensure, Context, Result};
use reqwest::{header, redirect, Client, Response, StatusCode, Url};
use semver::{BuildMetadata, Version};
use serde::Deserialize;
use std::time::Duration;

const DEFAULT_REPO: &str = "yqwu905/marisa";
const MANIFEST_LIMIT: u64 = 256 * 1024;
const API_LIMIT: u64 = 8 * 1024 * 1024;
const API_TIMEOUT: Duration = Duration::from_secs(30);

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum WindowsPackageFamily {
    Nsis,
    Msi,
}

impl WindowsPackageFamily {
    fn detect() -> Self {
        #[cfg(windows)]
        if let Ok(exe) = std::env::current_exe() {
            return Self::from_exe(&exe);
        }
        Self::Nsis
    }

    #[cfg(any(windows, test))]
    pub(super) fn from_exe(exe: &std::path::Path) -> Self {
        let Some(dir) = exe.parent() else {
            return Self::Nsis;
        };
        let mut in_target = false;
        let dev = dir.components().any(|part| {
            let name = part.as_os_str();
            in_target |= name.eq_ignore_ascii_case("target");
            in_target
                && (name.eq_ignore_ascii_case("debug") || name.eq_ignore_ascii_case("release"))
        });
        if !dev
            && exe.file_name().is_some_and(|n| {
                n.eq_ignore_ascii_case("marisa.exe") || n.eq_ignore_ascii_case("marisa-desktop.exe")
            })
            && !dir.join("uninstall.exe").is_file()
        {
            Self::Msi
        } else {
            Self::Nsis
        }
    }
}

pub(super) struct Source {
    pub windows_family: WindowsPackageFamily,
    pub repo: String,
    api_base: String,
    target: (&'static str, &'static str),
    #[cfg(test)]
    test_origin: Option<Url>,
}

fn valid_repo(repo: &str) -> bool {
    let component = |s: &str| {
        !s.is_empty()
            && !matches!(s, "." | "..")
            && s.bytes()
                .all(|b| b.is_ascii_alphanumeric() || b"_.-".contains(&b))
    };
    repo.split_once('/')
        .is_some_and(|(o, r)| component(o) && component(r))
}

pub(super) fn version(tag: &str) -> Result<Version> {
    let mut v = full_version(tag)?;
    v.build = BuildMetadata::EMPTY;
    Ok(v)
}

fn full_version(tag: &str) -> Result<Version> {
    Ok(Version::parse(tag.strip_prefix(['v', 'V']).unwrap_or(tag))?)
}

impl Source {
    pub fn github() -> Self {
        Self {
            windows_family: WindowsPackageFamily::detect(),
            repo: std::env::var("MARISA_UPDATE_REPO")
                .ok()
                .filter(|r| valid_repo(r))
                .unwrap_or_else(|| DEFAULT_REPO.into()),
            api_base: "https://api.github.com".into(),
            target: crate::binaries::native_target(),
            #[cfg(test)]
            test_origin: None,
        }
    }

    #[cfg(test)]
    pub fn loopback(origin: Url, target: (&'static str, &'static str)) -> Self {
        assert_eq!(origin.host_str(), Some("127.0.0.1"));
        Self {
            windows_family: WindowsPackageFamily::Nsis,
            repo: DEFAULT_REPO.into(),
            api_base: origin.as_str().trim_end_matches('/').into(),
            target,
            test_origin: Some(origin),
        }
    }

    fn permits(url: &Url, test_origin: Option<&Url>) -> bool {
        url.username().is_empty()
            && url.password().is_none()
            && (test_origin.is_some_and(|o| o.origin() == url.origin())
                || (url.scheme() == "https"
                    && url.port().is_none()
                    && url.host_str().is_some_and(|h| {
                        matches!(h, "github.com" | "api.github.com")
                            || h.ends_with(".githubusercontent.com")
                    })))
    }

    fn test_origin(&self) -> Option<Url> {
        #[cfg(test)]
        return self.test_origin.clone();
        #[cfg(not(test))]
        None
    }

    pub fn url(&self, raw: &str) -> Result<Url> {
        let url = Url::parse(raw)?;
        ensure!(
            Self::permits(&url, self.test_origin().as_ref()),
            "Untrusted update URL"
        );
        Ok(url)
    }

    pub fn page_url(&self, raw: &str) -> Result<()> {
        let base = format!("https://github.com/{}", self.repo);
        let path = format!("/{}", self.repo);
        let url = Url::parse(raw)?;
        ensure!(
            !raw.chars()
                .any(|c| c.is_whitespace() || c.is_control() || c == '\\')
                && (raw == base || raw.strip_prefix(&base).is_some_and(|s| s.starts_with('/')))
                && (url.path() == path
                    || url
                        .path()
                        .strip_prefix(&path)
                        .is_some_and(|s| s.starts_with('/'))),
            "Untrusted GitHub release page"
        );
        Ok(())
    }

    pub fn client(&self, settings: &AppSettings, current: &str) -> Result<Client> {
        let origin = self.test_origin();
        let mut headers = header::HeaderMap::new();
        headers.insert(
            header::ACCEPT,
            header::HeaderValue::from_static("application/vnd.github+json"),
        );
        headers.insert(
            "x-github-api-version",
            header::HeaderValue::from_static("2022-11-28"),
        );
        let builder = Client::builder()
            .user_agent(format!("Marisa/{current}"))
            .default_headers(headers)
            .connect_timeout(Duration::from_secs(15))
            .read_timeout(Duration::from_secs(60))
            .redirect(redirect::Policy::custom(move |attempt| {
                if attempt.previous().len() > 10 || !Self::permits(attempt.url(), origin.as_ref()) {
                    attempt.error("Blocked an untrusted or excessive update redirect")
                } else {
                    attempt.follow()
                }
            }));
        let builder = match settings.default_upstream_proxy_mode {
            ProxyMode::Direct => builder.no_proxy(),
            ProxyMode::System => builder,
            ProxyMode::Custom => builder.no_proxy().proxy(reqwest::Proxy::all(
                settings
                    .default_upstream_proxy_url
                    .as_deref()
                    .context("Missing custom proxy URL")?,
            )?),
        };
        Ok(builder.build()?)
    }

    pub async fn latest(
        &self,
        settings: &AppSettings,
        current: &str,
    ) -> Result<Option<UpdateReleaseInfo>> {
        let client = self.client(settings, current)?;
        let include_pre = settings.include_prerelease_updates;
        let endpoint = format!("{}/repos/{}/releases", self.api_base, self.repo);
        let mut latest_stable = None;
        if !include_pre {
            let response = client
                .get(self.url(&format!("{endpoint}/latest"))?)
                .timeout(API_TIMEOUT)
                .send()
                .await?;
            if response.status() == StatusCode::NOT_FOUND {
                return Ok(None);
            }
            let release: Release = serde_json::from_slice(&limited(response, API_LIMIT).await?)?;
            if !release.prerelease && !version(&release.tag_name).is_ok_and(|v| !v.pre.is_empty()) {
                latest_stable = Some(release);
            }
        }
        let releases: Vec<Release> = if let Some(release) = latest_stable {
            vec![release]
        } else {
            let response = client
                .get(self.url(&format!("{endpoint}?per_page=20"))?)
                .timeout(API_TIMEOUT)
                .send()
                .await?;
            serde_json::from_slice(&limited(response, API_LIMIT).await?)?
        };
        let current = version(current).context("Invalid installed version")?;
        let latest = releases
            .into_iter()
            .filter(|r| !r.draft)
            .filter_map(|r| {
                let v = version(&r.tag_name).ok()?;
                (include_pre || (!r.prerelease && v.pre.is_empty())).then_some((v, r))
            })
            .max_by(|a, b| a.0.cmp(&b.0));
        let Some((v, r)) = latest.filter(|(v, _)| v > &current) else {
            return Ok(None);
        };
        self.page_url(&r.html_url)?;
        let asset = match choose(&r.assets, self.target, self.windows_family) {
            Some((asset, kind)) => Some(self.resolve_asset(&client, asset, kind, &r.assets).await?),
            None => None,
        };
        Ok(Some(UpdateReleaseInfo {
            name: r.name.unwrap_or_else(|| r.tag_name.clone()),
            version: full_version(&r.tag_name)?.to_string(),
            tag_name: r.tag_name,
            notes: r.body.unwrap_or_default(),
            html_url: r.html_url,
            published_at: r.published_at,
            prerelease: r.prerelease || !v.pre.is_empty(),
            asset,
        }))
    }

    async fn resolve_asset(
        &self,
        client: &Client,
        a: &Asset,
        kind: UpdateInstallKind,
        assets: &[Asset],
    ) -> Result<UpdateAssetInfo> {
        safe_name(&a.name)?;
        self.url(&a.browser_download_url)?;
        let mut sha = a
            .digest
            .as_deref()
            .and_then(|d| d.strip_prefix("sha256:"))
            .map(normalize_hash)
            .transpose()?;
        if let Some(sums) = assets
            .iter()
            .find(|f| f.name.eq_ignore_ascii_case("SHA256SUMS.txt"))
        {
            ensure!(
                sums.size <= MANIFEST_LIMIT,
                "SHA256SUMS.txt exceeds the size limit"
            );
            let response = client
                .get(self.url(&sums.browser_download_url)?)
                .timeout(API_TIMEOUT)
                .send()
                .await?;
            let bytes = limited(response, MANIFEST_LIMIT).await?;
            for sum in manifest_hashes(std::str::from_utf8(&bytes)?, &a.name) {
                let sum = normalize_hash(sum)?;
                if sha.as_ref().is_some_and(|h| h != &sum) {
                    return Err(ChecksumConflict(a.name.clone()).into());
                }
                sha = Some(sum);
            }
        }
        Ok(UpdateAssetInfo {
            name: a.name.clone(),
            download_url: a.browser_download_url.clone(),
            size_bytes: a.size,
            install_kind: kind,
            sha256: sha,
        })
    }
}

#[derive(Debug)]
pub(super) struct ChecksumConflict(String);

impl std::fmt::Display for ChecksumConflict {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "SHA-256 mismatch for {} in release metadata", self.0)
    }
}
impl std::error::Error for ChecksumConflict {}

pub(super) fn checked(response: Response) -> Result<Response> {
    if matches!(
        response.status(),
        StatusCode::FORBIDDEN | StatusCode::TOO_MANY_REQUESTS
    ) {
        bail!("GitHub denied the update request (HTTP {}). The rate limit may have been reached. Try again later.", response.status().as_u16());
    }
    Ok(response.error_for_status()?)
}

async fn limited(response: Response, limit: u64) -> Result<Vec<u8>> {
    let mut response = checked(response)?;
    ensure!(
        response.content_length().unwrap_or(0) <= limit,
        "Update metadata exceeds the size limit"
    );
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await? {
        ensure!(
            bytes.len() as u64 + chunk.len() as u64 <= limit,
            "Update metadata exceeds the size limit"
        );
        bytes.extend_from_slice(&chunk);
    }
    Ok(bytes)
}

#[derive(Deserialize)]
struct Release {
    tag_name: String,
    name: Option<String>,
    body: Option<String>,
    html_url: String,
    published_at: Option<String>,
    draft: bool,
    prerelease: bool,
    assets: Vec<Asset>,
}
#[derive(Deserialize)]
pub(super) struct Asset {
    pub name: String,
    pub browser_download_url: String,
    pub size: u64,
    pub digest: Option<String>,
}

pub(super) fn choose<'a>(
    assets: &'a [Asset],
    (os, arch): (&str, &str),
    family: WindowsPackageFamily,
) -> Option<(&'a Asset, UpdateInstallKind)> {
    use UpdateInstallKind::*;
    assets
        .iter()
        .filter_map(|a| {
            let name = a.name.to_ascii_lowercase().replace("x86_64", "x64");
            let mut x64 = false;
            let mut arm64 = false;
            let mut universal = false;
            for token in name.split(|c: char| !c.is_ascii_alphanumeric()) {
                match token {
                    "x64" | "amd64" => x64 = true,
                    "arm64" | "aarch64" => arm64 = true,
                    "universal" | "universal2" => universal = true,
                    "i386" | "i686" | "x86" | "ia32" | "armv7" | "armhf" => return None,
                    _ => {}
                }
            }
            let matches = match arch {
                "x64" | "x86_64" | "amd64" => x64 && !arm64,
                "arm64" | "aarch64" => arm64 && !x64,
                _ => return None,
            };
            if !(matches || os == "darwin" && universal && !x64 && !arm64) {
                return None;
            }
            let (priority, kind) = match os {
                "windows"
                    if family == WindowsPackageFamily::Nsis && name.ends_with("-setup.exe") =>
                {
                    (0, WindowsNsis)
                }
                "windows" if family == WindowsPackageFamily::Msi && name.ends_with(".msi") => {
                    (0, WindowsMsi)
                }
                "darwin" if name.ends_with(".dmg") => (u8::from(!matches), MacosDmg),
                "linux" if name.ends_with(".appimage") => (0, LinuxAppimage),
                "linux" if name.ends_with(".deb") => (1, LinuxDeb),
                _ => return None,
            };
            Some((priority, a, kind))
        })
        .min_by_key(|(p, _, _)| *p)
        .map(|(_, a, k)| (a, k))
}

pub(super) fn safe_name(name: &str) -> Result<()> {
    let stem = name
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_ascii_uppercase();
    let device = matches!(
        stem.as_str(),
        "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
    ) || stem
        .strip_prefix("COM")
        .or_else(|| stem.strip_prefix("LPT"))
        .is_some_and(|n| {
            n.len() == 1 && n.as_bytes()[0].is_ascii_digit() || matches!(n, "¹" | "²" | "³")
        });
    ensure!(
        !device
            && !name.is_empty()
            && !name.starts_with('.')
            && !name.ends_with(['.', ' '])
            && !name.contains("..")
            && !name
                .chars()
                .any(|c| c.is_control() || "/\\:\"<>|?*".contains(c)),
        "Unsafe update asset filename"
    );
    Ok(())
}

pub(super) fn normalize_hash(hash: &str) -> Result<String> {
    ensure!(
        hash.len() == 64 && hash.bytes().all(|b| b.is_ascii_hexdigit()),
        "Invalid release SHA-256 digest"
    );
    Ok(hash.to_ascii_lowercase())
}

fn manifest_hashes<'a>(manifest: &'a str, name: &'a str) -> impl Iterator<Item = &'a str> {
    manifest.lines().filter_map(move |line| {
        let (hash, entry) = line.split_once(char::is_whitespace)?;
        let entry = entry.trim_start_matches([' ', '\t']);
        (entry.strip_prefix('*').unwrap_or(entry) == name).then_some(hash)
    })
}
