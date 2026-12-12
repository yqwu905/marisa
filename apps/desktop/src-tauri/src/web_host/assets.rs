use anyhow::{ensure, Result};
use base64::{engine::general_purpose::STANDARD, Engine};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{header, Method, Response, StatusCode, Uri};
use percent_encoding::percent_decode_str;
use std::{
    collections::HashSet,
    sync::{Arc, LazyLock},
};

pub type HttpResponse = Response<Full<Bytes>>;
pub struct Asset {
    pub bytes: Bytes,
    pub mime: String,
}
pub trait WebAssetProvider: Send + Sync {
    fn resolve(&self, path: &str) -> Option<Asset>;
}
impl<F: Fn(&str) -> Option<Asset> + Send + Sync> WebAssetProvider for F {
    fn resolve(&self, path: &str) -> Option<Asset> {
        self(path)
    }
}

pub struct Assets {
    embedded: Arc<dyn WebAssetProvider>,
    bundled_paths: Option<HashSet<String>>,
    #[cfg(debug_assertions)]
    dev: Option<(reqwest::Client, reqwest::Url)>,
}

fn clean_path(raw: &str) -> Result<String> {
    let path = percent_decode_str(raw).decode_utf8()?;
    let path = path.strip_prefix('/').unwrap_or(&path);
    if path.is_empty() {
        return Ok("index.html".into());
    }
    ensure!(
        !path.contains(['\\', '\0', '%', '?', '#']) && !path.starts_with('/'),
        "invalid path"
    );
    // Vite represents Windows absolute module paths as /@fs/C:/... .
    let drive_path = cfg!(all(windows, debug_assertions))
        && path.strip_prefix("@fs/").is_some_and(|p| {
            let bytes = p.as_bytes();
            bytes.len() >= 3
                && bytes[0].is_ascii_alphabetic()
                && &bytes[1..3] == b":/"
                && !p[2..].contains(':')
        });
    ensure!(!path.contains(':') || drive_path, "invalid path");
    let path = path.strip_suffix('/').unwrap_or(path);
    ensure!(
        path.split('/')
            .all(|part| !part.is_empty() && part != ".." && part != "."),
        "invalid path"
    );
    Ok(path.to_owned())
}

#[cfg(debug_assertions)]
fn dev_path(path: &str, spa: bool) -> Option<&str> {
    // Vite also exposes editor commands and its workspace filesystem. Only
    // forward resources used by the browser app, never arbitrary middleware.
    let desktop = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).parent()?;
    if let Some(module) = path.strip_prefix("@fs/") {
        #[cfg(windows)]
        let module = std::path::PathBuf::from(module);
        #[cfg(not(windows))]
        let module = std::path::Path::new("/").join(module);
        let file = module.canonicalize().ok()?;
        let workspace = desktop.parent()?.parent()?;
        return [
            desktop.join("src"),
            desktop.join("node_modules"),
            workspace.join("node_modules"),
            workspace.join("packages/shared"),
        ]
        .iter()
        .filter_map(|root| root.canonicalize().ok())
        .any(|root| file.starts_with(root))
        .then_some(path);
    }
    let first = path.split('/').next()?;
    if first.starts_with("__") || matches!(first, "src-tauri" | ".git") {
        return None;
    }
    if matches!(
        path,
        "index.html" | "@react-refresh" | "@vite/client" | "@vite/env"
    ) || matches!(first, "src" | "assets" | "node_modules" | "@id")
        || desktop.join("public").join(path).is_file()
    {
        return Some(path);
    }
    spa.then_some("index.html")
}

impl Assets {
    pub fn new(
        embedded: Arc<dyn WebAssetProvider>,
        _dev_url: Option<reqwest::Url>,
    ) -> Result<Self> {
        Ok(Self {
            embedded,
            bundled_paths: None,
            #[cfg(debug_assertions)]
            dev: if let Some(url) = _dev_url {
                Some((
                    reqwest::Client::builder()
                        .no_proxy()
                        .redirect(reqwest::redirect::Policy::none())
                        .timeout(std::time::Duration::from_secs(10))
                        .build()?,
                    url,
                ))
            } else {
                None
            },
        })
    }

    pub fn desktop(app: tauri::AppHandle) -> Result<Self> {
        let url = app
            .config()
            .build
            .dev_url
            .clone()
            .filter(|_| tauri::is_dev());
        // Tauri dev mode reads individual files from frontendDist. Its bundled
        // resolver instead falls back to index.html for every unknown path.
        let from_disk = url.is_some()
            && matches!(
                app.config().build.frontend_dist,
                Some(tauri::utils::config::FrontendDist::Directory(_))
            );
        let bundled_paths = (!from_disk).then(|| {
            app.asset_resolver()
                .iter()
                .map(|(key, _)| key.trim_start_matches('/').to_owned())
                .collect::<HashSet<_>>()
        });
        let mut assets = Self::new(
            Arc::new(move |path: &str| {
                let asset = app.asset_resolver().get(path.to_owned())?;
                Some(Asset {
                    bytes: Bytes::from(asset.bytes),
                    mime: asset.mime_type,
                })
            }),
            url,
        )?;
        assets.bundled_paths = bundled_paths;
        Ok(assets)
    }

    pub async fn serve(&self, method: &Method, uri: &Uri, host: Option<&str>) -> HttpResponse {
        let Ok(path) = clean_path(uri.path()) else {
            return empty(StatusCode::BAD_REQUEST);
        };
        if path == "__marisa_preview.html" {
            let bytes = if method == Method::HEAD {
                Bytes::new()
            } else {
                Bytes::from_static(crate::preview::BOOTSTRAP.as_bytes())
            };
            return crate::preview::response(Full::new(bytes));
        }
        let route = path != "assets"
            && !path.starts_with("assets/")
            && std::path::Path::new(&path).extension().is_none();
        #[cfg(debug_assertions)]
        if let Some((client, base)) = &self.dev {
            let mut url = base.clone();
            // set_path keeps the configured authority, including for unusual request targets.
            let Some(resource) = dev_path(&path, route) else {
                return empty(StatusCode::NOT_FOUND);
            };
            url.set_path(resource);
            url.set_query(uri.query());
            let mut request = client.request(method.clone(), url);
            if base
                .host_str()
                .is_some_and(|h| h.eq_ignore_ascii_case("localhost"))
            {
                let host = match base.port() {
                    Some(port) => format!("127.0.0.1:{port}"),
                    None => "127.0.0.1".into(),
                };
                request = request.header(header::HOST, host);
            }
            if route || path == "index.html" {
                request = request.header(header::ACCEPT, "text/html,*/*");
            } else {
                request = request.header(header::ACCEPT, "application/octet-stream");
            }
            if let Ok(response) = request.send().await {
                let status = response.status();
                if !status.is_success() {
                    return empty(status);
                }
                let mime = response
                    .headers()
                    .get(header::CONTENT_TYPE)
                    .and_then(|v| v.to_str().ok())
                    .unwrap_or("application/octet-stream")
                    .to_owned();
                let length = response
                    .headers()
                    .get(header::CONTENT_LENGTH)
                    .and_then(|value| value.to_str().ok()?.parse().ok());
                if let Ok(bytes) = response.bytes().await {
                    if !route && !path.ends_with(".html") && is_html(&mime) {
                        return empty(StatusCode::NOT_FOUND);
                    }
                    return render(method, &path, Asset { bytes, mime }, length, host, true);
                }
            }
        }
        let exact = self
            .bundled_paths
            .as_ref()
            .is_some_and(|paths| paths.contains(&path));
        let key = if route && !exact { "index.html" } else { &path };
        if self
            .bundled_paths
            .as_ref()
            .is_some_and(|paths| !paths.contains(key))
        {
            return empty(StatusCode::NOT_FOUND);
        }
        match self.embedded.resolve(key) {
            Some(asset) if key.ends_with(".html") || !is_html(&asset.mime) => {
                let length = asset.bytes.len() as u64;
                render(method, &path, asset, Some(length), host, false)
            }
            _ => empty(StatusCode::NOT_FOUND),
        }
    }
}

pub fn empty(status: StatusCode) -> HttpResponse {
    Response::builder()
        .status(status)
        .header(header::CACHE_CONTROL, "no-store")
        .body(Full::new(Bytes::new()))
        .unwrap()
}
fn is_html(mime: &str) -> bool {
    mime.split(';')
        .next()
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("text/html"))
}
const MARKER: &str = r#"<meta name="marisa-web-host" content="1">"#;
fn render(
    method: &Method,
    path: &str,
    asset: Asset,
    source_length: Option<u64>,
    host: Option<&str>,
    dev: bool,
) -> HttpResponse {
    let mut res = Response::builder()
        .header(header::CONTENT_TYPE, &asset.mime)
        .header("X-Content-Type-Options", "nosniff");
    let mut bytes = asset.bytes;
    let mut head_length = source_length;
    if is_html(&asset.mime) {
        head_length = head_length.and_then(|size| size.checked_add(MARKER.len() as u64));
        let html = String::from_utf8_lossy(&bytes);
        let offset = html
            .as_bytes()
            .windows(7)
            .position(|w| w.eq_ignore_ascii_case(b"</head>"))
            .unwrap_or(0);
        let html = format!("{}{MARKER}{}", &html[..offset], &html[offset..]);
        let policy = content_security_policy(&html, host, dev);
        bytes = Bytes::from(html);
        res = res
            .header(header::CACHE_CONTROL, "no-cache")
            .header("X-Frame-Options", "DENY")
            .header("Referrer-Policy", "same-origin")
            .header("Content-Security-Policy", policy);
    } else if path.starts_with("assets/") {
        res = res.header(header::CACHE_CONTROL, "public, max-age=31536000, immutable");
    }
    if method == Method::HEAD {
        if let Some(length) = head_length {
            res = res.header(header::CONTENT_LENGTH, length);
        }
        bytes = Bytes::new();
    } else {
        res = res.header(header::CONTENT_LENGTH, bytes.len());
    }
    res.body(Full::new(bytes)).unwrap()
}

fn websocket_authority(host: &str) -> Option<&str> {
    let authority: hyper::http::uri::Authority = host.parse().ok()?;
    let name = authority.host();
    let ipv6 = name
        .strip_prefix('[')
        .and_then(|s| s.strip_suffix(']'))
        .is_some_and(|s| s.parse::<std::net::Ipv6Addr>().is_ok());
    if !ipv6
        && !name
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'-'))
    {
        return None;
    }
    if host != name
        && host
            .strip_prefix(name)?
            .strip_prefix(':')?
            .parse::<u16>()
            .is_err()
    {
        return None;
    }
    Some(host)
}

fn content_security_policy(html: &str, host: Option<&str>, dev: bool) -> String {
    let mut connect = "'self'".to_owned();
    if let Some(host) = host.and_then(websocket_authority) {
        connect.push_str(&format!(" ws://{host} wss://{host}"));
    }
    let mut script = "'self'".to_owned();
    if dev {
        script.push_str(" 'unsafe-inline'");
    } else {
        // Scan trusted bundled markup, consuming comments and quoted attributes
        // so script-like text in either does not authorize extra code.
        static TAGS: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(concat!(
                r#"(?is)<!--.*?-->|<script((?:[\t\n\r /](?:[^>'"]|'[^']*'|"[^"]*")*)?)>"#,
                r#"(.*?)</script\s*>|<[a-z][\w:-]*(?:[^>'"]|'[^']*'|"[^"]*")*>"#
            ))
            .unwrap()
        });
        static ATTRIBUTES: LazyLock<regex::Regex> = LazyLock::new(|| {
            regex::Regex::new(r#"(?i)([^\s=/>]+)(?:\s*=\s*(?:"[^"]*"|'[^']*'|[^\s>]+))?"#).unwrap()
        });
        for tag in TAGS.captures_iter(html) {
            let Some(code) = tag.get(2) else { continue };
            if ATTRIBUTES
                .captures_iter(&tag[1])
                .any(|attr| attr[1].eq_ignore_ascii_case("src"))
            {
                continue;
            }
            let code = code.as_str().replace("\r\n", "\n").replace('\r', "\n");
            let hash = ring::digest::digest(&ring::digest::SHA256, code.as_bytes());
            script.push_str(&format!(" 'sha256-{}'", STANDARD.encode(hash)));
        }
    }
    format!("default-src 'self'; connect-src {connect}; img-src 'self' data: blob:; media-src 'self' blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src {script}")
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn embedded_manifest_rejects_tauri_fallback_and_html_hashes_match() {
        let html = "<head><!-- <script>fake</script> --><script>abc</script><SCRIPT data-hint='src=x'>\r\nx\r\n</SCRIPT><script src='/app.js'>ignored</script></head>";
        let mut assets = Assets::new(
            Arc::new(move |path: &str| {
                // Reproduce AssetResolver's SPA fallback with its requested file MIME.
                Some(Asset {
                    bytes: Bytes::from_static(html.as_bytes()),
                    mime: if path.ends_with(".html") {
                        "text/html"
                    } else {
                        "text/javascript"
                    }
                    .into(),
                })
            }),
            None,
        )
        .unwrap();
        assets.bundled_paths = Some(HashSet::from(["index.html".into()]));
        for method in [Method::GET, Method::HEAD] {
            for missing in [
                "/assets/missing-chunk.js",
                "/assets/no-extension",
                "/missing.html",
                "/missing.json",
            ] {
                let res = assets
                    .serve(&method, &missing.parse().unwrap(), Some("host.test:81"))
                    .await;
                assert_eq!(res.status(), StatusCode::NOT_FOUND, "{missing}");
                assert_eq!(res.headers()[header::CACHE_CONTROL], "no-store");
            }
            let res = assets
                .serve(&method, &"/settings".parse().unwrap(), Some("[::1]:81"))
                .await;
            assert_eq!(res.status(), 200);
            let csp = res.headers()["content-security-policy"].to_str().unwrap();
            let second = STANDARD.encode(ring::digest::digest(&ring::digest::SHA256, b"\nx\n"));
            assert_eq!(csp.split("; ").find(|s| s.starts_with("script-src")).unwrap(), format!("script-src 'self' 'sha256-ungWv48Bz+pBQUDeXa4iI7ADYaOWF3qctBD/YfIAFa0=' 'sha256-{second}'"));
            assert!(csp.contains("connect-src 'self' ws://[::1]:81 wss://[::1]:81;"));
        }
        for invalid in [
            "*.example",
            "local;script-src",
            "user@host",
            "host:65536",
            "host:",
        ] {
            assert!(websocket_authority(invalid).is_none(), "{invalid}");
        }
    }
}
