use anyhow::{ensure, Result};
use bytes::Bytes;
use http_body_util::Full;
use hyper::{header, Method, Response, StatusCode, Uri};
use percent_encoding::percent_decode_str;
use std::sync::Arc;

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
        let url = app.config().build.dev_url.clone();
        Self::new(
            Arc::new(move |path: &str| {
                let asset = app.asset_resolver().get(path.to_owned())?;
                Some(Asset {
                    bytes: Bytes::from(asset.bytes),
                    mime: asset.mime_type,
                })
            }),
            url,
        )
    }

    pub async fn serve(&self, method: &Method, uri: &Uri) -> HttpResponse {
        let Ok(path) = clean_path(uri.path()) else {
            return empty(StatusCode::BAD_REQUEST);
        };
        let route = std::path::Path::new(&path).extension().is_none();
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
                    return render(method, &path, Asset { bytes, mime }, length);
                }
            }
        }
        let key = if route { "index.html" } else { &path };
        match self.embedded.resolve(key) {
            Some(asset) if key.ends_with(".html") || !is_html(&asset.mime) => {
                let length = asset.bytes.len() as u64;
                render(method, &path, asset, Some(length))
            }
            _ => empty(StatusCode::NOT_FOUND),
        }
    }
}

pub fn empty(status: StatusCode) -> HttpResponse {
    Response::builder()
        .status(status)
        .body(Full::new(Bytes::new()))
        .unwrap()
}
fn is_html(mime: &str) -> bool {
    mime.split(';')
        .next()
        .is_some_and(|m| m.trim().eq_ignore_ascii_case("text/html"))
}
const MARKER: &str = r#"<meta name="marisa-web-host" content="1">"#;
fn render(method: &Method, path: &str, asset: Asset, source_length: Option<u64>) -> HttpResponse {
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
        bytes = Bytes::from(format!("{}{MARKER}{}", &html[..offset], &html[offset..]));
        res = res.header(header::CACHE_CONTROL, "no-cache")
            .header("X-Frame-Options", "DENY").header("Referrer-Policy", "same-origin")
            .header("Content-Security-Policy", "default-src 'self'; connect-src 'self' ws: wss:; img-src 'self' data: blob:; style-src 'self' 'unsafe-inline'; font-src 'self' data:; script-src 'self' 'unsafe-inline'");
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
