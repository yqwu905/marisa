//! Serve HTTP directly on forwarded SSH channels. The gateway never follows redirects.
use crate::{
    model_settings::{ModelSettings, CUSTOM_PREFIX},
    models::{AppSettings, ModelCatalogItem, ProxyMode},
};
use anyhow::{ensure, Context, Result};
use base64::Engine;
use bytes::Bytes;
use futures_util::TryStreamExt;
use http_body_util::{combinators::UnsyncBoxBody, BodyExt, Empty, Full, StreamBody};
use hyper::{
    body::{Frame, Incoming},
    client::conn::http1 as client,
    header::{HeaderMap, HeaderName, HeaderValue, HOST, PROXY_AUTHORIZATION},
    server::conn::http1 as server,
    service::service_fn,
    Method, Request, Response, StatusCode, Uri,
};
use hyper_util::{
    client::proxy::matcher::{Intercept, Matcher},
    rt::TokioIo,
};
use parking_lot::Mutex;
use rand::RngCore;
use reqwest::Url;
use serde_json::Value;
use std::{
    convert::Infallible,
    net::{IpAddr, SocketAddr},
    path::PathBuf,
    sync::Arc,
    time::Duration,
};
use subtle::ConstantTimeEq;
use tokio::{
    io::{AsyncRead, AsyncWrite},
    net::TcpStream,
};

type Body = UnsyncBoxBody<Bytes, anyhow::Error>;
fn plain(code: StatusCode, msg: &'static str) -> Response<Body> {
    Response::builder()
        .status(code)
        .body(
            Full::new(Bytes::from_static(msg.as_bytes()))
                .map_err(|e| match e {})
                .boxed_unsync(),
        )
        .unwrap()
}
#[derive(Clone)]
pub struct Proxy {
    route: Route,
    global_settings: Option<Arc<Mutex<AppSettings>>>,
    client: reqwest::Client,
    models: Option<ModelGateway>,
    closed: tokio_util::sync::CancellationToken,
    token: String,
    forward_password: String,
    forward_auth_digest: ring::digest::Digest,
    auth_path: PathBuf,
    #[cfg(test)]
    test_loopback_origin: Option<Url>,
}
#[derive(Clone)]
enum ModelGateway {
    Local {
        settings: Arc<ModelSettings>,
        defaults: Arc<Mutex<AppSettings>>,
    },
    Remote {
        settings: Arc<ModelSettings>,
        mode: ProxyMode,
        url: Option<String>,
    },
}

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub(crate) struct NetworkPolicy {
    no_proxy: String,
    skip_ssl_verification: bool,
}

impl From<&AppSettings> for NetworkPolicy {
    fn from(settings: &AppSettings) -> Self {
        Self {
            no_proxy: settings.proxy_no_proxy.clone(),
            skip_ssl_verification: !settings.verify_ssl,
        }
    }
}

struct ProxyBypass {
    all: bool,
    matcher: Matcher,
}

impl ProxyBypass {
    fn new(exclusions: &str) -> Self {
        Self {
            all: exclusions.split(',').any(|entry| entry.trim() == "*"),
            // An intercept indicates the host is not excluded. The URI is
            // a sentinel for matching and is never used as a network target.
            matcher: Matcher::builder()
                .all("http://localhost")
                .no(exclusions)
                .build(),
        }
    }

    fn contains(&self, dest: &Uri) -> bool {
        self.all || self.matcher.intercept(dest).is_none()
    }
}

#[derive(Clone)]
enum Route {
    Direct,
    System,
    Custom(Url),
    Global,
}

impl Route {
    // Only the local sidecar's fixed HTTPS search endpoints may delegate DNS to
    // an upstream proxy. SSH clients and arbitrary MCP hosts keep IP pinning.
    fn search_authority(&self, dest: &Uri) -> Option<&'static str> {
        if !matches!(self, Self::Global) || dest.scheme_str() != Some("https") {
            return None;
        }
        let authority = dest.authority()?;
        ["mcp.exa.ai:443", "api.you.com:443", "mcp.parallel.ai:443"]
            .into_iter()
            .find(|target| authority == *target)
    }
}

fn system_proxy_url(intercept: Intercept) -> Option<Url> {
    let mut url = Url::parse(&intercept.uri().to_string()).ok()?;
    if let Some(auth) = intercept.basic_auth() {
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(auth.as_bytes().strip_prefix(b"Basic ")?)
            .ok()?;
        let (user, password) = std::str::from_utf8(&decoded).ok()?.split_once(':')?;
        url.set_username(user).ok()?;
        url.set_password(Some(password)).ok()?;
    } else if let Some((user, password)) = intercept.raw_auth() {
        url.set_username(user).ok()?;
        url.set_password(Some(password)).ok()?;
    }
    Some(url)
}

pub(crate) fn upstream_client(
    mode: &ProxyMode,
    upstream: Option<&str>,
    policy: &NetworkPolicy,
) -> Result<reqwest::ClientBuilder> {
    let client = reqwest::Client::builder()
        .danger_accept_invalid_certs(policy.skip_ssl_verification)
        .redirect(reqwest::redirect::Policy::none())
        .connect_timeout(Duration::from_secs(15));
    let bypass = ProxyBypass::new(&policy.no_proxy);
    Ok(match mode {
        ProxyMode::Direct => client.no_proxy(),
        _ if bypass.all => client.no_proxy(),
        ProxyMode::System if policy.no_proxy.is_empty() => client,
        ProxyMode::System => {
            let system = Matcher::from_system();
            client.no_proxy().proxy(reqwest::Proxy::custom(move |url| {
                let dest = url.as_str().parse().ok()?;
                if bypass.contains(&dest) {
                    return None;
                }
                system.intercept(&dest).and_then(system_proxy_url)
            }))
        }
        ProxyMode::Custom => client.no_proxy().proxy(
            reqwest::Proxy::all(http_proxy_url(upstream)?.as_str())?
                .no_proxy(reqwest::NoProxy::from_string(&policy.no_proxy)),
        ),
    })
}

pub(crate) fn http_proxy_url(upstream: Option<&str>) -> Result<Url> {
    let url = Url::parse(upstream.context("custom proxy URL required")?)?;
    ensure!(
        url.scheme() == "http" && url.host_str().is_some(),
        "expected HTTP upstream proxy"
    );
    Ok(url)
}

pub(crate) fn provider_client(
    mode: &ProxyMode,
    upstream: Option<&str>,
    policy: &NetworkPolicy,
) -> Result<reqwest::ClientBuilder> {
    let client = upstream_client(mode, upstream, policy)?;
    Ok(client.dns_resolver(Arc::new(GatewayResolver {
        system_proxy: *mode != ProxyMode::Direct,
    })))
}

impl Proxy {
    pub fn new(
        mode: &ProxyMode,
        upstream: Option<&str>,
        home: &std::path::Path,
        closed: tokio_util::sync::CancellationToken,
    ) -> Result<Self> {
        let route = match mode {
            ProxyMode::Direct => Route::Direct,
            ProxyMode::System => Route::System,
            ProxyMode::Custom => Route::Custom(http_proxy_url(upstream)?),
        };
        let forward_password = random_token();
        let encoded =
            base64::engine::general_purpose::STANDARD.encode(format!("marisa:{forward_password}"));
        let forward_auth_digest = auth_digest(encoded.as_bytes());
        Ok(Self {
            route,
            global_settings: None,
            closed,
            client: provider_client(mode, upstream, &NetworkPolicy::default())?.build()?,
            models: None,
            token: random_token(),
            forward_password,
            forward_auth_digest,
            auth_path: home.join(".pi/agent/auth.json"),
            #[cfg(test)]
            test_loopback_origin: None,
        })
    }
    pub fn with_custom_models(
        mut self,
        settings: Arc<ModelSettings>,
        mode: &ProxyMode,
        upstream: Option<&str>,
        global: Arc<Mutex<AppSettings>>,
    ) -> Self {
        self.models = Some(ModelGateway::Remote {
            settings,
            mode: mode.clone(),
            url: upstream.map(str::to_owned),
        });
        self.with_global_settings(global)
    }

    pub fn with_global_settings(mut self, settings: Arc<Mutex<AppSettings>>) -> Self {
        self.global_settings = Some(settings);
        self
    }

    pub fn for_local_forward(
        settings: Arc<Mutex<AppSettings>>,
        home: &std::path::Path,
        closed: tokio_util::sync::CancellationToken,
    ) -> Result<Self> {
        let mut proxy =
            Self::new(&ProxyMode::Direct, None, home, closed)?.with_global_settings(settings);
        proxy.route = Route::Global;
        Ok(proxy)
    }

    pub fn for_local_models(
        settings: Arc<ModelSettings>,
        defaults: Arc<Mutex<AppSettings>>,
        home: &std::path::Path,
        closed: tokio_util::sync::CancellationToken,
    ) -> Result<Self> {
        let mut proxy = Self::new(&ProxyMode::Direct, None, home, closed)?;
        proxy.models = Some(ModelGateway::Local { settings, defaults });
        Ok(proxy)
    }

    pub fn forward_url(&self, port: u32) -> String {
        format!("http://marisa:{}@127.0.0.1:{port}", self.forward_password)
    }
    pub fn token(&self) -> &str {
        &self.token
    }
    pub async fn serve<S: AsyncRead + AsyncWrite + Unpin + Send + 'static>(
        self: Arc<Self>,
        stream: S,
        gateway: bool,
    ) {
        let closed = self.closed.clone();
        let svc = service_fn(move |req| {
            let this = self.clone();
            async move {
                let response = if gateway {
                    this.gateway(req).await
                } else {
                    this.forward(req).await
                };
                Ok::<_, Infallible>(
                    response
                        .unwrap_or_else(|_| plain(StatusCode::BAD_GATEWAY, "Upstream unavailable")),
                )
            }
        });
        let connection = server::Builder::new()
            .max_buf_size(65536)
            .serve_connection(TokioIo::new(stream), svc)
            .with_upgrades();
        tokio::select! { biased; _ = closed.cancelled() => {}, _ = connection => {} }
    }
    fn upstream(&self, dest: &Uri) -> Result<Option<(String, u16, Option<HeaderValue>)>> {
        let global = self
            .global_settings
            .as_ref()
            .map(|settings| settings.lock().clone());
        if global.as_ref().is_some_and(|settings| {
            !settings.proxy_no_proxy.is_empty()
                && ProxyBypass::new(&settings.proxy_no_proxy).contains(dest)
        }) {
            return Ok(None);
        }
        let route = match &self.route {
            Route::Global => {
                let global = global.as_ref().context("missing global proxy settings")?;
                match global.default_upstream_proxy_mode {
                    ProxyMode::Direct => Route::Direct,
                    ProxyMode::System => Route::System,
                    ProxyMode::Custom => Route::Custom(http_proxy_url(
                        global.default_upstream_proxy_url.as_deref(),
                    )?),
                }
            }
            route => route.clone(),
        };
        let matched = match route {
            Route::Direct => None,
            Route::System => Matcher::from_system().intercept(dest),
            Route::Custom(url) => Matcher::builder().all(url.as_str()).build().intercept(dest),
            Route::Global => unreachable!("global proxy route was resolved"),
        };
        let Some(proxy) = matched else {
            return Ok(None);
        };
        let uri = proxy.uri();
        ensure!(
            uri.scheme_str() == Some("http"),
            "expected HTTP upstream proxy"
        );
        Ok(Some((
            uri.host()
                .context("invalid proxy host")?
                .trim_matches(['[', ']'])
                .into(),
            uri.port_u16().unwrap_or(80),
            proxy.basic_auth().cloned(),
        )))
    }
    async fn forward(&self, req: Request<Incoming>) -> Result<Response<Body>> {
        let credential = req
            .headers()
            .get(PROXY_AUTHORIZATION)
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.split_once(' '))
            .filter(|(scheme, _)| scheme.eq_ignore_ascii_case("Basic"))
            .map_or("", |(_, value)| value);
        if !bool::from(
            auth_digest(credential.as_bytes())
                .as_ref()
                .ct_eq(self.forward_auth_digest.as_ref()),
        ) {
            let mut response = plain(
                StatusCode::PROXY_AUTHENTICATION_REQUIRED,
                "Proxy authentication required",
            );
            response.headers_mut().insert(
                hyper::header::PROXY_AUTHENTICATE,
                HeaderValue::from_static(r#"Basic realm="marisa""#),
            );
            return Ok(response);
        }
        let tunnel = req.method() == Method::CONNECT;
        let dest: Uri = if tunnel {
            format!(
                "https://{}/",
                req.uri()
                    .authority()
                    .context("CONNECT requires host:port")?
            )
            .parse()?
        } else {
            req.uri().clone()
        };
        ensure!(
            tunnel || dest.scheme_str() == Some("http"),
            "use CONNECT for TLS"
        );
        let host = dest
            .host()
            .context("absolute URL required")?
            .trim_matches(['[', ']']);
        let port = dest.port_u16().unwrap_or(if tunnel { 443 } else { 80 });
        ensure!(!host.contains('@') && port > 0, "invalid destination");
        let upstream = self.upstream(&dest)?;
        // Domain-based proxy rules need the hostname in both CONNECT and Host.
        if upstream.is_some() {
            if let Some(target) = self.route.search_authority(&dest) {
                return self.forward_to(req, dest, target, upstream).await;
            }
        }
        let addr = if matches!(self.route, Route::Global) && upstream.is_none() {
            // Only the local sidecar's forward socket may access private destinations.
            tokio::net::lookup_host((host, port))
                .await?
                .next()
                .context("host has no addresses")?
        } else {
            public_address(host, port).await?
        };
        self.forward_to(req, dest, &addr.to_string(), upstream)
            .await
    }
    async fn forward_to(
        &self,
        mut req: Request<Incoming>,
        dest: Uri,
        target: &str,
        mut upstream: Option<(String, u16, Option<HeaderValue>)>,
    ) -> Result<Response<Body>> {
        let tunnel = req.method() == Method::CONNECT;
        let tcp = if let Some((h, p, _)) = &upstream {
            connect((h.as_str(), *p)).await?
        } else {
            connect(target).await?
        };
        // Plain HTTP with a DNS name also needs a tunnel to preserve the
        // original Host while connecting to the pinned IP.
        let needs_tunnel = tunnel
            || dest
                .host()
                .is_some_and(|h| h.trim_matches(['[', ']']).parse::<IpAddr>().is_err());
        let remote: Box<dyn Duplex> = if needs_tunnel && upstream.is_some() {
            let (_, _, auth) = upstream.take().unwrap();
            let (mut sender, conn) = client::handshake(TokioIo::new(tcp)).await?;
            tokio::spawn(conn.with_upgrades());
            let mut r = Request::builder()
                .method(Method::CONNECT)
                .uri(target)
                .header(HOST, target);
            if let Some(h) = auth {
                r = r.header(PROXY_AUTHORIZATION, h)
            }
            let response = sender.send_request(r.body(Empty::<Bytes>::new())?).await?;
            ensure!(
                response.status().is_success(),
                "upstream proxy rejected CONNECT"
            );
            Box::new(TokioIo::new(hyper::upgrade::on(response).await?))
        } else {
            Box::new(tcp)
        };
        if tunnel {
            let upgrade = hyper::upgrade::on(&mut req);
            let closed = self.closed.clone();
            tokio::spawn(async move {
                let relay = async move {
                    if let Ok(up) = upgrade.await {
                        let mut r = remote;
                        let _ = tokio::io::copy_bidirectional(&mut TokioIo::new(up), &mut r).await;
                    }
                };
                tokio::select! { biased; _ = closed.cancelled() => {}, _ = relay => {} }
            });
            return Ok(plain(StatusCode::OK, ""));
        }
        let path = dest.path_and_query().map(|v| v.as_str()).unwrap_or("/");
        let (mut parts, body) = req.into_parts();
        strip(&mut parts.headers);
        parts.headers.remove("x-marisa-gateway-token");
        parts.headers.insert(
            HOST,
            HeaderValue::from_str(dest.authority().unwrap().as_str())?,
        );
        parts.uri = if let Some((_, _, auth)) = upstream {
            if let Some(h) = auth {
                parts.headers.insert(PROXY_AUTHORIZATION, h);
            }
            format!("http://{target}{path}").parse()?
        } else {
            path.parse()?
        };
        let (mut sender, conn) = client::handshake(TokioIo::new(remote)).await?;
        tokio::spawn(conn);
        let resp = sender
            .send_request(Request::from_parts(parts, body))
            .await?;
        let (mut parts, body) = resp.into_parts();
        strip(&mut parts.headers);
        Ok(Response::from_parts(
            parts,
            body.map_err(anyhow::Error::from).boxed_unsync(),
        ))
    }
    async fn gateway(&self, req: Request<Incoming>) -> Result<Response<Body>> {
        let token = req
            .headers()
            .get("x-marisa-gateway-token")
            .map(HeaderValue::as_bytes)
            .unwrap_or_default();
        if !bool::from(token.ct_eq(self.token.as_bytes())) {
            return Ok(plain(StatusCode::FORBIDDEN, "Invalid gateway token"));
        }
        let Some((provider, target)) = req
            .uri()
            .path()
            .strip_prefix("/llm/")
            .and_then(|p| p.split_once('/'))
        else {
            return Ok(plain(StatusCode::BAD_REQUEST, "Invalid gateway path"));
        };
        let url = match decode(target).and_then(|s| Ok(Url::parse(&s)?)) {
            Ok(u) => u,
            Err(_) => return Ok(plain(StatusCode::BAD_REQUEST, "Invalid target URL")),
        };
        let local = matches!(self.models, Some(ModelGateway::Local { .. }));
        if req.method() != Method::POST && !(local && req.method() == Method::GET) {
            return Ok(plain(
                StatusCode::METHOD_NOT_ALLOWED,
                "Unsupported model request method",
            ));
        }
        let custom = provider.starts_with(CUSTOM_PREFIX);
        let local_builtin = local && !custom;
        let auth = if custom {
            let Some(settings) = (match &self.models {
                Some(
                    ModelGateway::Local { settings, .. } | ModelGateway::Remote { settings, .. },
                ) => Some(settings),
                None => None,
            }) else {
                return Ok(plain(StatusCode::FORBIDDEN, "Custom providers unavailable"));
            };
            settings.auth_for(provider, &url)?
        } else if local_builtin {
            if !matches!(url.scheme(), "http" | "https")
                || url.host_str().is_none()
                || !url.username().is_empty()
                || url.password().is_some()
            {
                return Ok(plain(StatusCode::BAD_REQUEST, "Invalid model URL"));
            }
            // Only the desktop loopback listener accepts the local SDK's headers.
            // SSH gateways always replace caller credentials with desktop credentials.
            Some(HeaderMap::new())
        } else {
            self.auth_for(provider, &url).await?
        };
        let Some(auth) = auth else {
            return Ok(plain(
                StatusCode::FORBIDDEN,
                "Provider or credential unavailable",
            ));
        };
        let (parts, body) = req.into_parts();
        let mut headers = parts.headers;
        if custom {
            // A configured private endpoint only receives the headers the inference adapter needs.
            let mut allowed = HeaderMap::new();
            for name in ["content-type", "accept"] {
                if let Some(value) = headers.remove(name) {
                    allowed.insert(name, value);
                }
            }
            headers = allowed;
        }
        strip(&mut headers);
        for k in [
            "host",
            "x-marisa-gateway-token",
            "forwarded",
            "x-forwarded-for",
            "accept-encoding",
        ] {
            headers.remove(k);
        }
        // Keep the transport uncompressed so the runtime can stream the body directly.
        headers.insert("accept-encoding", HeaderValue::from_static("identity"));
        if !local_builtin {
            for k in [
                "authorization",
                "x-api-key",
                "api-key",
                "x-goog-api-key",
                "chatgpt-account-id",
                "cookie",
            ] {
                headers.remove(k);
            }
        }
        let mut url = url;
        if !local_builtin
            && url
                .query_pairs()
                .any(|(name, _)| matches!(name.as_ref(), "key" | "api_key" | "access_token"))
        {
            let query: Vec<_> = url
                .query_pairs()
                .filter(|(name, _)| !matches!(name.as_ref(), "key" | "api_key" | "access_token"))
                .map(|(k, v)| (k.into_owned(), v.into_owned()))
                .collect();
            url.set_query(None);
            if !query.is_empty() {
                url.query_pairs_mut().extend_pairs(query);
            }
        }
        #[cfg(test)]
        let url = self.test_loopback_origin.clone().unwrap_or(url);
        let client = match &self.models {
            Some(ModelGateway::Local { settings, defaults }) => {
                let defaults = defaults.lock().clone();
                settings
                    .proxy_client(
                        false,
                        Some((
                            &defaults.default_upstream_proxy_mode,
                            defaults.default_upstream_proxy_url.as_deref(),
                        )),
                        &NetworkPolicy::from(&defaults),
                    )?
                    .context("missing local model client")?
            }
            Some(ModelGateway::Remote {
                settings,
                mode,
                url,
            }) => {
                let policy = self
                    .global_settings
                    .as_ref()
                    .map(|global| NetworkPolicy::from(&*global.lock()))
                    .unwrap_or_default();
                settings
                    .proxy_client(!custom, Some((mode, url.as_deref())), &policy)?
                    .context("missing remote model client")?
            }
            None => self.client.clone(),
        };
        let r = client
            .request(parts.method, url)
            .headers(headers)
            .headers(auth)
            .body(reqwest::Body::wrap_stream(body.into_data_stream()))
            .send()
            .await?;
        let mut resp = Response::builder().status(r.status());
        let mut headers = r.headers().clone();
        strip(&mut headers);
        *resp.headers_mut().unwrap() = headers;
        let stream = r
            .bytes_stream()
            .map_ok(Frame::data)
            .map_err(anyhow::Error::from);
        Ok(resp.body(StreamBody::new(stream).boxed_unsync())?)
    }
    async fn auth_for(&self, p: &str, u: &Url) -> Result<Option<HeaderMap>> {
        if u.scheme() != "https"
            || u.port().is_some()
            || !u.username().is_empty()
            || u.password().is_some()
            || u.fragment().is_some()
        {
            return Ok(None);
        }
        let Some((domain, _)) = provider(p) else {
            return Ok(None);
        };
        if u.host_str() != Some(domain) {
            return Ok(None);
        }
        let allowed = match p {
            "anthropic" => u.path() == "/v1/messages",
            "openai" => matches!(u.path(), "/v1/chat/completions" | "/v1/responses"),
            "openai-codex" => u.path() == "/backend-api/codex/responses",
            "openrouter" => matches!(u.path(), "/api/v1/chat/completions" | "/api/v1/responses"),
            _ => {
                u.path().starts_with("/v1beta/models/")
                    && (u.path().ends_with(":generateContent")
                        || u.path().ends_with(":streamGenerateContent"))
            }
        };
        if !allowed {
            return Ok(None);
        }
        let auth = load_auth(&self.auth_path).await?;
        let Some((key, oauth)) = credential(p, &auth) else {
            return Ok(None);
        };
        let mut headers = HeaderMap::new();
        let (name, value) = match (p, oauth) {
            ("anthropic", false) => ("x-api-key", key.clone()),
            ("google" | "gemini", false) => ("x-goog-api-key", key.clone()),
            _ => ("authorization", format!("Bearer {key}")),
        };
        let mut value = HeaderValue::from_str(&value)?;
        value.set_sensitive(true);
        headers.insert(name, value);
        if p == "openai-codex" {
            let account = auth[p]["accountId"]
                .as_str()
                .map(str::to_owned)
                .or_else(|| {
                    let claims = base64::engine::general_purpose::URL_SAFE_NO_PAD
                        .decode(key.split('.').nth(1)?)
                        .ok()?;
                    let json: Value = serde_json::from_slice(&claims).ok()?;
                    json["https://api.openai.com/auth"]["chatgpt_account_id"]
                        .as_str()
                        .map(str::to_owned)
                });
            if let Some(account) = account {
                headers.insert("chatgpt-account-id", HeaderValue::from_str(&account)?);
            }
        }
        Ok(Some(headers))
    }
}
fn random_token() -> String {
    let mut token = [0; 32];
    rand::rngs::OsRng.fill_bytes(&mut token);
    hex::encode(token)
}
fn auth_digest(value: &[u8]) -> ring::digest::Digest {
    ring::digest::digest(&ring::digest::SHA256, value)
}
struct GatewayResolver {
    system_proxy: bool,
}
impl reqwest::dns::Resolve for GatewayResolver {
    fn resolve(&self, name: reqwest::dns::Name) -> reqwest::dns::Resolving {
        // With system proxying reqwest may resolve the configured proxy itself.
        // Direct gateway requests can only target the allowlisted provider hosts.
        let restrict =
            !self.system_proxy || PROVIDERS.iter().any(|(_, host, _)| *host == name.as_str());
        Box::pin(async move {
            let addrs: Vec<_> = tokio::net::lookup_host((name.as_str(), 0)).await?.collect();
            if restrict {
                require_public(&addrs)?;
            }
            Ok(Box::new(addrs.into_iter()) as reqwest::dns::Addrs)
        })
    }
}
const PROVIDERS: &[(&str, &str, &str)] = &[
    ("anthropic", "api.anthropic.com", "ANTHROPIC_API_KEY"),
    ("openai", "api.openai.com", "OPENAI_API_KEY"),
    ("openai-codex", "chatgpt.com", "OPENAI_CODEX_OAUTH_TOKEN"),
    (
        "google",
        "generativelanguage.googleapis.com",
        "GEMINI_API_KEY",
    ),
    (
        "gemini",
        "generativelanguage.googleapis.com",
        "GEMINI_API_KEY",
    ),
    ("openrouter", "openrouter.ai", "OPENROUTER_API_KEY"),
];
fn provider(id: &str) -> Option<(&'static str, &'static str)> {
    PROVIDERS
        .iter()
        .find(|(p, _, _)| *p == id)
        .map(|(_, host, env)| (*host, *env))
}
async fn load_auth(path: &std::path::Path) -> Result<Value> {
    match tokio::fs::read(path).await {
        Ok(b) => Ok(serde_json::from_slice(&b)?),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Value::Null),
        Err(e) => Err(e.into()),
    }
}
fn credential(p: &str, auth: &Value) -> Option<(String, bool)> {
    let (_, env) = provider(p)?;
    let r = &auth[p];
    if let Some(token) = r["access"].as_str().filter(|s| !s.is_empty()) {
        return Some((token.into(), true));
    }
    r["key"]
        .as_str()
        .filter(|s| !s.is_empty())
        .map(str::to_owned)
        .or_else(|| std::env::var(env).ok().filter(|s| !s.is_empty()))
        .map(|s| (s, false))
}
pub async fn hydrate_catalog(
    mut models: Vec<ModelCatalogItem>,
    home: &std::path::Path,
) -> Result<Vec<ModelCatalogItem>> {
    let snapshot = load_auth(&home.join(".pi/agent/auth.json")).await?;
    models.retain(|m| provider(&m.provider).is_some());
    let mut available = std::collections::HashMap::new();
    for m in &mut models {
        m.has_auth = *available
            .entry(m.provider.clone())
            .or_insert_with(|| credential(&m.provider, &snapshot).is_some());
    }
    Ok(models)
}
fn decode(s: &str) -> Result<String> {
    Ok(percent_encoding::percent_decode_str(s)
        .decode_utf8()?
        .into_owned())
}
trait Duplex: AsyncRead + AsyncWrite + Send + Unpin {}
impl<T: AsyncRead + AsyncWrite + Send + Unpin> Duplex for T {}
fn strip(headers: &mut HeaderMap) {
    let named: Vec<HeaderName> = headers
        .get_all("connection")
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .filter_map(|v| v.trim().parse().ok())
        .collect();
    for key in named {
        headers.remove(key);
    }
    for key in [
        "connection",
        "proxy-connection",
        "keep-alive",
        "proxy-authenticate",
        "proxy-authorization",
        "te",
        "trailer",
        "transfer-encoding",
        "upgrade",
    ] {
        headers.remove(key);
    }
}
async fn connect(a: impl tokio::net::ToSocketAddrs) -> Result<TcpStream> {
    Ok(tokio::time::timeout(Duration::from_secs(15), TcpStream::connect(a)).await??)
}
async fn public_address(host: &str, port: u16) -> Result<SocketAddr> {
    let addrs: Vec<_> = tokio::net::lookup_host((host, port)).await?.collect();
    require_public(&addrs)?;
    Ok(addrs[0])
}
fn require_public(addrs: &[SocketAddr]) -> std::io::Result<()> {
    if addrs.is_empty() || addrs.iter().any(|a| !public_ip(a.ip())) {
        return Err(std::io::Error::other("non-public destination"));
    }
    Ok(())
}
fn public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(a) => {
            let [x, y, ..] = a.octets();
            !(a.is_private()
                || a.is_loopback()
                || a.is_link_local()
                || a.is_multicast()
                || a.is_documentation()
                || x == 0
                || x >= 224
                || (x == 100 && (64..128).contains(&y))
                || (x == 198 && (y == 18 || y == 19))
                || (x == 192 && (y == 0 || (y == 88 && a.octets()[2] == 99))))
        }
        IpAddr::V6(a) => {
            let s = a.segments();
            s[0] & 0xe000 == 0x2000
                && s[0] != 0x2002
                && !(s[0] == 0x3fff && s[1] < 0x1000)
                && !(s[0] == 0x2001 && (s[1] <= 0x1ff || s[1] == 0xdb8))
        }
    }
}

/// Fetch public, textual pages only. Resolve once per hop and pin the direct
/// connection to the validated address. Never forward auth or browser state.
pub async fn web_fetch(
    raw: &str,
    mode: &ProxyMode,
    upstream: Option<&str>,
    policy: &NetworkPolicy,
) -> Result<Value> {
    const LIMIT: usize = 2 * 1024 * 1024;
    ensure!(raw.len() <= 8192, "URL too long");
    let mut url = Url::parse(raw)?;
    for _ in 0..=5 {
        ensure!(
            matches!(url.scheme(), "http" | "https")
                && url.username().is_empty()
                && url.password().is_none(),
            "expected public HTTP(S) URL without credentials"
        );
        let host = url
            .host_str()
            .context("missing host")?
            .trim_matches(['[', ']']);
        let addr =
            public_address(host, url.port_or_known_default().context("invalid port")?).await?;
        let client = upstream_client(mode, upstream, policy)?
            .resolve(host, addr)
            .build()?;
        let mut res = client
            .get(url.clone())
            .header(
                "accept",
                "text/html,text/plain,application/json,text/markdown,application/xhtml+xml",
            )
            .header("user-agent", "Marisa/1.0")
            .send()
            .await?;
        if res.status().is_redirection() {
            let next = url.join(
                res.headers()
                    .get("location")
                    .context("missing redirect location")?
                    .to_str()?,
            )?;
            ensure!(
                next.host_str() == url.host_str()
                    && (next.origin() == url.origin()
                        || (url.scheme() == "http"
                            && next.scheme() == "https"
                            && next.port().is_none())),
                "cross-origin redirect requires a new request: {next}"
            );
            url = next;
            continue;
        }
        res.error_for_status_ref()?;
        let mime = res
            .headers()
            .get("content-type")
            .context("missing Content-Type")?
            .to_str()?
            .split(';')
            .next()
            .unwrap_or("")
            .trim()
            .to_lowercase();
        ensure!(
            mime.starts_with("text/")
                || matches!(
                    mime.as_str(),
                    "application/json" | "application/xml" | "application/xhtml+xml"
                )
                || mime.ends_with("+json"),
            "unsupported media type: {mime}"
        );
        let mut body = vec![];
        let mut truncated = false;
        while let Some(chunk) = res.chunk().await? {
            let n = chunk.len().min(LIMIT - body.len());
            body.extend_from_slice(&chunk[..n]);
            if n < chunk.len() {
                truncated = true;
                break;
            }
        }
        return Ok(
            serde_json::json!({"url":url.as_str(),"mime":mime,"text":String::from_utf8_lossy(&body),"truncated":truncated}),
        );
    }
    anyhow::bail!("too many redirects")
}

#[cfg(test)]
mod tests {
    use super::*;
    #[tokio::test]
    async fn web_fetch_checks_each_target_and_bounds_text() -> Result<()> {
        let policy = NetworkPolicy::default();
        for raw in [
            "file:///etc/hosts",
            "http://127.0.0.1/",
            "http://[::1]/",
            "https://u:p@1.1.1.1",
        ] {
            assert!(web_fetch(raw, &ProxyMode::Direct, None, &policy)
                .await
                .is_err());
        }
        let listener = TcpListener::bind("127.0.0.1:0").await?;
        let endpoint = format!("http://{}", listener.local_addr()?);
        let serve = tokio::spawn(async move {
            for reply in [
                "302 Found\r\nLocation: /doc",
                "200 OK\r\nContent-Type: text/html; charset=utf-8",
                "302 Found\r\nLocation: http://127.0.0.1/",
                "200 OK\r\nContent-Type: image/png",
            ] {
                let (mut stream, _) = listener.accept().await.unwrap();
                let mut request = [0; 2048];
                let size = stream.read(&mut request).await.unwrap();
                assert!(request[..size].starts_with(b"GET "));
                stream.write_all(format!("HTTP/1.1 {reply}\r\nConnection: close\r\nContent-Length: 5\r\n\r\nhello").as_bytes()).await.unwrap();
            }
        });
        let get = || {
            web_fetch(
                "http://1.1.1.1/",
                &ProxyMode::Custom,
                Some(&endpoint),
                &policy,
            )
        };
        let result = get().await?;
        assert_eq!(result["text"], "hello");
        assert_eq!(result["url"], "http://1.1.1.1/doc");
        assert!(get().await.is_err());
        assert!(get().await.is_err());
        serve.await?;
        Ok(())
    }

    use tempfile::tempdir;
    use tokio::{
        io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader},
        net::TcpListener,
        sync::oneshot,
    };
    async fn headers<R: AsyncRead + Unpin>(rd: &mut BufReader<R>) -> Result<String> {
        let mut buf = String::new();
        loop {
            let mut s = String::new();
            let n = rd.read_line(&mut s).await?;
            ensure!(n > 0, "EOF");
            if s == "\r\n" {
                return Ok(buf);
            }
            buf.push_str(&s);
        }
    }
    async fn serve(p: Proxy, gateway: bool) -> Result<SocketAddr> {
        let l = TcpListener::bind("127.0.0.1:0").await?;
        let addr = l.local_addr()?;
        tokio::spawn(async move {
            let p = Arc::new(p);
            while let Ok((s, _)) = l.accept().await {
                tokio::spawn(p.clone().serve(s, gateway));
            }
        });
        Ok(addr)
    }
    #[tokio::test]
    async fn global_proxy_routes_and_bypasses_without_recreating_the_listener() -> Result<()> {
        let tmp = tempdir()?;
        let origin = TcpListener::bind("127.0.0.1:0").await?;
        let origin_url = format!("http://{}/", origin.local_addr()?);
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let settings = Arc::new(Mutex::new(AppSettings {
            default_upstream_proxy_mode: ProxyMode::Custom,
            default_upstream_proxy_url: Some(format!("http://{}", upstream.local_addr()?)),
            proxy_no_proxy: "127.0.0.1,.example.test,10.0.0.0/8".into(),
            ..crate::coordinator::defaults()
        }));
        let proxy = Proxy::for_local_forward(settings.clone(), tmp.path(), Default::default())?;
        let probe = |url: &str| proxy.upstream(&url.parse()?);
        assert!(probe("https://assets.example.test/")?.is_none());
        assert!(probe("https://10.1.2.3/")?.is_none());
        assert!(probe("https://other.test/")?.is_some());
        let forward = proxy.forward_password.clone();
        let addr = serve(proxy, false).await?;
        let agent = reqwest::Client::builder()
            .proxy(reqwest::Proxy::all(format!(
                "http://marisa:{forward}@{addr}"
            ))?)
            .build()?;
        let provider = {
            let current = settings.lock();
            upstream_client(
                &current.default_upstream_proxy_mode,
                current.default_upstream_proxy_url.as_deref(),
                &NetworkPolicy::from(&*current),
            )?
            .build()?
        };
        let origin_task = tokio::spawn(async move {
            for _ in 0..2 {
                let (stream, _) = origin.accept().await?;
                let mut reader = BufReader::new(stream);
                assert!(headers(&mut reader).await?.starts_with("GET / HTTP"));
                reader
                    .get_mut()
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 6\r\nConnection: close\r\n\r\ndirect",
                    )
                    .await?;
            }
            Ok::<_, anyhow::Error>(())
        });
        let upstream_task = tokio::spawn(async move {
            let (stream, _) = upstream.accept().await?;
            let mut reader = BufReader::new(stream);
            assert!(headers(&mut reader)
                .await?
                .starts_with("GET http://93.184.216.34:80/"));
            reader
                .get_mut()
                .write_all(
                    b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\nConnection: close\r\n\r\nproxy",
                )
                .await?;
            Ok::<_, anyhow::Error>(())
        });
        assert_eq!(
            provider.get(&origin_url).send().await?.text().await?,
            "direct"
        );
        assert_eq!(
            agent
                .get("http://93.184.216.34/")
                .send()
                .await?
                .text()
                .await?,
            "proxy"
        );

        {
            let mut current = settings.lock();
            current.default_upstream_proxy_mode = ProxyMode::Direct;
            current.proxy_no_proxy.clear();
        }
        assert_eq!(agent.get(&origin_url).send().await?.text().await?, "direct");
        origin_task.await??;
        upstream_task.await??;
        Ok(())
    }

    #[test]
    fn upstream_dns_requires_an_exact_local_search_authority() {
        for uri in [
            "https://mcp.exa.ai.other.test:443/",
            "https://proxy@mcp.exa.ai:443/",
            "https://mcp.exa.ai:8443/",
            "http://mcp.exa.ai:443/",
            "https://127.0.0.1:443/",
        ] {
            assert_eq!(Route::Global.search_authority(&Uri::from_static(uri)), None);
        }
        let exa = Uri::from_static("https://mcp.exa.ai:443/");
        assert_eq!(Route::System.search_authority(&exa), None);
        assert_eq!(Route::Direct.search_authority(&exa), None);
    }

    #[tokio::test]
    async fn local_search_keeps_the_provider_hostname_in_upstream_connect() -> Result<()> {
        let tmp = tempdir()?;
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let settings = Arc::new(Mutex::new(AppSettings {
            default_upstream_proxy_mode: ProxyMode::Custom,
            default_upstream_proxy_url: Some(format!("http://{}", upstream.local_addr()?)),
            ..crate::coordinator::defaults()
        }));
        let proxy = Proxy::for_local_forward(settings.clone(), tmp.path(), Default::default())?;
        let exa = Uri::from_static("https://mcp.exa.ai:443/");
        settings.lock().proxy_no_proxy = ".exa.ai".into();
        assert!(proxy.upstream(&exa)?.is_none());
        settings.lock().proxy_no_proxy.clear();
        let credential = base64::engine::general_purpose::STANDARD
            .encode(format!("marisa:{}", proxy.forward_password));
        let addr = serve(proxy, false).await?;
        for target in ["mcp.exa.ai:443", "api.you.com:443", "mcp.parallel.ai:443"] {
            let mut agent = BufReader::new(TcpStream::connect(addr).await?);
            agent.get_mut().write_all(format!(
                "CONNECT {target} HTTP/1.1\r\nHost: {target}\r\nProxy-Authorization: Basic {credential}\r\n\r\n"
            ).as_bytes()).await?;
            let (socket, _) =
                tokio::time::timeout(Duration::from_secs(3), upstream.accept()).await??;
            let mut reader = BufReader::new(socket);
            let head = headers(&mut reader).await?.to_ascii_lowercase();
            assert!(
                head.starts_with(&format!("connect {target} http/1.1\r\n")),
                "{head}"
            );
            assert!(head.contains(&format!("\r\nhost: {target}\r\n")));
            assert!(!head.contains("proxy-authorization"));
            reader
                .get_mut()
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await?;
            assert!(headers(&mut agent).await?.starts_with("HTTP/1.1 200"));
        }
        Ok(())
    }

    #[tokio::test]
    async fn authenticated_sse_starts_before_upstream_finishes() -> Result<()> {
        let home = tempdir()?;
        let origin = TcpListener::bind("127.0.0.1:0").await?;
        let url = Url::parse(&format!("http://{}/v1/responses", origin.local_addr()?))?;
        let mut proxy = Proxy::new(&ProxyMode::Direct, None, home.path(), Default::default())?;
        let token = proxy.token().to_owned();
        assert_eq!(token.len(), 64);
        assert_ne!(
            token,
            Proxy::new(&ProxyMode::Direct, None, home.path(), Default::default())?.token()
        );
        proxy.test_loopback_origin = Some(url);
        let url = Url::parse("https://api.openai.com/v1/responses")?;
        std::fs::create_dir_all(home.path().join(".pi/agent"))?;
        std::fs::write(
            &proxy.auth_path,
            r#"{"openai":{"type":"api_key","key":"test-key"}}"#,
        )?;
        let addr = serve(proxy, true).await?;
        let gateway = format!(
            "http://{addr}/llm/openai/{}",
            percent_encoding::utf8_percent_encode(url.as_str(), percent_encoding::NON_ALPHANUMERIC)
        );
        let client = reqwest::Client::builder().no_proxy().build()?;
        for key in ["", "incorrect"] {
            assert_eq!(
                client
                    .post(&gateway)
                    .header("X-Marisa-Gateway-Token", key)
                    .send()
                    .await?
                    .status(),
                403
            );
        }
        let (finish, wait) = oneshot::channel();
        let captured = tokio::spawn(async move {
            let (s, _) = origin.accept().await?;
            let mut r = BufReader::new(s);
            let raw = headers(&mut r).await?;
            r.get_mut().write_all(b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\ndata: first\n\n").await?;
            wait.await?;
            r.get_mut().write_all(b"data: final\n\n").await?;
            Ok::<_, anyhow::Error>(raw)
        });
        let mut resp = client
            .post(&gateway)
            .header("X-Marisa-Gateway-Token", &token)
            .header("authorization", "Bearer spoof")
            .header("x-api-key", "spoof-key")
            .send()
            .await?;
        assert_eq!(resp.status(), 200);
        assert_eq!(resp.headers()["content-type"], "text/event-stream");
        assert_eq!(resp.chunk().await?.unwrap(), "data: first\n\n");
        finish.send(()).unwrap();
        assert_eq!(resp.text().await?, "data: final\n\n");
        let raw = captured.await??.to_lowercase();
        assert!(raw.contains("authorization: bearer test-key"));
        assert!(
            !raw.contains(&token)
                && !raw.contains("spoof")
                && !raw.contains("x-marisa-gateway-token")
        );
        Ok(())
    }
    #[tokio::test]
    async fn model_proxy_overrides_local_and_ssh_model_requests() -> Result<()> {
        let root = tempdir()?;
        let settings = Arc::new(ModelSettings::new(root.path())?);
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let upstream_url = format!("http://{}", upstream.local_addr()?);
        let save_proxy = |proxy| {
            settings.save(serde_json::from_value(serde_json::json!({
                "builtinProviders": {}, "customProviders": [], "proxy": proxy,
            }))?)
        };
        assert_eq!(settings.public()?["proxy"]["mode"], serde_json::Value::Null);
        assert!(
            save_proxy(serde_json::json!({"mode":"custom","url":"socks5://localhost:8000"}))
                .is_err()
        );
        save_proxy(serde_json::json!({"mode":"custom", "url":upstream_url}))?;
        // Clients that predate the override can still save model selections.
        settings.save(serde_json::from_value(serde_json::json!({
            "builtinProviders": {}, "customProviders": [],
        }))?)?;
        assert_eq!(settings.public()?["proxy"]["url"], upstream_url);

        let defaults = Arc::new(Mutex::new(crate::coordinator::defaults()));
        // A valid override wins even if the fallback proxy is incomplete.
        defaults.lock().default_upstream_proxy_mode = ProxyMode::Custom;
        let desktop = Proxy::for_local_models(
            settings.clone(),
            defaults.clone(),
            root.path(),
            Default::default(),
        )?;
        let mut ssh = Proxy::new(&ProxyMode::Direct, None, root.path(), Default::default())?
            .with_custom_models(settings.clone(), &ProxyMode::Direct, None, defaults);
        // Keep SSH host and credential checks intact but make the authorized upstream observable.
        std::fs::create_dir_all(root.path().join(".pi/agent"))?;
        std::fs::write(
            &ssh.auth_path,
            r#"{"openai":{"type":"api_key","key":"desktop-key"}}"#,
        )?;
        ssh.test_loopback_origin = Some("http://unused.test/v1/responses".parse()?);

        let client = reqwest::Client::builder()
            .no_proxy()
            .timeout(Duration::from_secs(5))
            .build()?;
        let cases = [
            (
                desktop,
                "http://unused.test/v1/responses?key=sdk-query",
                "Bearer sdk-key",
            ),
            (
                ssh,
                "https://api.openai.com/v1/responses",
                "Bearer desktop-key",
            ),
        ];
        for (proxy, target, auth) in cases {
            let token = proxy.token().to_owned();
            let addr = serve(proxy, true).await?;
            let target =
                percent_encoding::utf8_percent_encode(target, percent_encoding::NON_ALPHANUMERIC);
            let request = client
                .post(format!("http://{addr}/llm/openai/{target}"))
                .header("X-Marisa-Gateway-Token", &token)
                .header("Authorization", "Bearer sdk-key")
                .header("Proxy-Authorization", "Basic hidden")
                .send();
            let observed = async {
                let (socket, _) = upstream.accept().await?;
                let mut socket = BufReader::new(socket);
                let request = headers(&mut socket).await?;
                socket
                    .get_mut()
                    .write_all(
                        b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
                    )
                    .await?;
                Ok::<_, anyhow::Error>(request)
            };
            let (response, request) = tokio::join!(
                request,
                tokio::time::timeout(Duration::from_secs(5), observed)
            );
            assert_eq!(response?.text().await?, "ok");
            let request = request??;
            assert!(request.starts_with("POST http://unused.test/v1/responses"));
            assert!(request.contains(&format!("authorization: {auth}")));
            assert_eq!(request.contains("key=sdk-query"), auth == "Bearer sdk-key");
            assert!(!request.contains(&token) && !request.contains("Basic hidden"));
        }
        save_proxy(serde_json::json!({"mode":null}))?;
        assert!(settings
            .proxy_client(false, None, &NetworkPolicy::default())?
            .is_none());
        Ok(())
    }

    #[tokio::test]
    async fn direct_gateway_resolver_rejects_local_and_mixed_answers() -> Result<()> {
        use reqwest::dns::Resolve;
        let resolver = GatewayResolver {
            system_proxy: false,
        };
        assert!(resolver.resolve("localhost".parse()?).await.is_err());
        assert!(require_public(&["8.8.8.8:443".parse()?, "[::1]:443".parse()?]).is_err());
        assert!(require_public(&["8.8.8.8:443".parse()?]).is_ok());
        Ok(())
    }
    #[tokio::test]
    async fn provider_credentials_are_bound_to_https_host_and_inference_route() -> Result<()> {
        let tmp = tempdir()?;
        let auth = tmp.path().join(".pi/agent");
        std::fs::create_dir_all(&auth)?;
        std::fs::write(
            auth.join("auth.json"),
            r#"{"anthropic":{"type":"api_key","key":"local-only"},"openai-codex":{"type":"oauth","access":"test-oauth","accountId":"test-account"}}"#,
        )?;
        let p = Proxy::new(&ProxyMode::Direct, None, tmp.path(), Default::default())?;
        assert_eq!(
            p.auth_for(
                "anthropic",
                &Url::parse("https://api.anthropic.com/v1/messages")?
            )
            .await?
            .unwrap()["x-api-key"],
            "local-only"
        );
        let h = p
            .auth_for(
                "openai-codex",
                &Url::parse("https://chatgpt.com/backend-api/codex/responses")?,
            )
            .await?
            .unwrap();
        assert_eq!(h["authorization"], "Bearer test-oauth");
        assert_eq!(h["chatgpt-account-id"], "test-account");
        for url in [
            "http://api.anthropic.com/v1/messages",
            "https://api.anthropic.com.evil.test/v1/messages",
            "https://api.anthropic.com:444/v1/messages",
            "https://127.0.0.1/v1/messages",
            "file:///etc/hosts",
            "https://u@api.anthropic.com/v1/messages",
            "https://api.anthropic.com/admin",
        ] {
            assert!(
                p.auth_for("anthropic", &Url::parse(url)?).await?.is_none(),
                "{url}"
            );
        }
        Ok(())
    }
    #[tokio::test]
    async fn forward_proxy_chains_http_and_connect_without_forwarding_gateway_secrets() -> Result<()>
    {
        let tmp = tempdir()?;
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let proxy = Proxy::new(
            &ProxyMode::Custom,
            Some(&format!("http://user:pass@{}", upstream.local_addr()?)),
            tmp.path(),
            Default::default(),
        )?;
        let credential = base64::engine::general_purpose::STANDARD
            .encode(format!("marisa:{}", proxy.forward_password));
        let addr = serve(proxy, false).await?;
        for request in ["GET http://93.184.216.34/page", "CONNECT 93.184.216.34:443"] {
            for authorization in ["", "Proxy-Authorization: Basic wrong\r\n"] {
                let mut socket = BufReader::new(TcpStream::connect(addr).await?);
                socket
                    .get_mut()
                    .write_all(
                        format!("{request} HTTP/1.1\r\nHost: example.test\r\n{authorization}\r\n")
                            .as_bytes(),
                    )
                    .await?;
                let response = headers(&mut socket).await?.to_ascii_lowercase();
                assert!(response.starts_with("http/1.1 407"));
                assert!(response.contains("proxy-authenticate: basic realm=\"marisa\""));
            }
        }
        let mock = tokio::spawn(async move {
            let (s, _) = upstream.accept().await?;
            let mut r = BufReader::new(s);
            let head = headers(&mut r).await?.to_lowercase();
            assert!(head.starts_with("get http://93.184.216.34:80/page "));
            assert!(head.contains(&format!(
                "proxy-authorization: basic {}",
                base64::engine::general_purpose::STANDARD
                    .encode("user:pass")
                    .to_lowercase()
            )));
            assert!(!head.contains("strip-this") && !head.contains("x-marisa"));
            r.get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 5\r\n\r\nhello")
                .await?;
            let (s, _) = upstream.accept().await?;
            let mut r = BufReader::new(s);
            assert!(headers(&mut r)
                .await?
                .starts_with("CONNECT 93.184.216.34:443 "));
            r.get_mut()
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\n")
                .await?;
            let mut buf = [0; 4];
            r.read_exact(&mut buf).await?;
            assert_eq!(&buf, b"ping");
            r.get_mut().write_all(b"pong").await?;
            Ok::<_, anyhow::Error>(())
        });
        let mut stream = TcpStream::connect(addr).await?;
        stream.write_all(format!("GET http://93.184.216.34/page HTTP/1.1\r\nProxy-Authorization: Basic {credential}\r\nHost: 93.184.216.34\r\nConnection: strip-this, close\r\nstrip-this: header\r\nX-Marisa-Gateway-Token: private\r\n\r\n").as_bytes()).await?;
        let mut response = String::new();
        stream.read_to_string(&mut response).await?;
        assert!(response.contains("hello"));
        let mut s = TcpStream::connect(addr).await?;
        s.write_all(format!("CONNECT 93.184.216.34:443 HTTP/1.1\r\nHost: 93.184.216.34:443\r\nProxy-Authorization: Basic {credential}\r\n\r\n").as_bytes())
            .await?;
        let mut r = BufReader::new(s);
        assert!(headers(&mut r).await?.starts_with("HTTP/1.1 200"));
        r.get_mut().write_all(b"ping").await?;
        let mut reply = [0; 4];
        r.read_exact(&mut reply).await?;
        assert_eq!(&reply, b"pong");
        mock.await??;
        assert!(public_address("127.0.0.1", 80).await.is_err());
        Ok(())
    }
    #[tokio::test]
    async fn direct_http_and_connect_use_the_selected_address() -> Result<()> {
        let tmp = tempdir()?;
        let origin = TcpListener::bind("127.0.0.1:0").await?;
        let selected = origin.local_addr()?;
        let proxy = Arc::new(Proxy::new(
            &ProxyMode::Direct,
            None,
            tmp.path(),
            Default::default(),
        )?);
        let (client_io, server_io) = tokio::io::duplex(8192);
        let svc = service_fn(move |req: Request<Incoming>| {
            let p = proxy.clone();
            async move {
                let dest = Uri::from_static("http://example.test/page");
                p.forward_to(req, dest, &selected.to_string(), None).await
            }
        });
        tokio::spawn(
            server::Builder::new()
                .serve_connection(TokioIo::new(server_io), svc)
                .with_upgrades(),
        );
        let upstream = tokio::spawn(async move {
            let (s, _) = origin.accept().await?;
            let mut r = BufReader::new(s);
            let req = headers(&mut r).await?;
            assert!(req.starts_with("GET /page HTTP/1.1"));
            assert!(req.to_ascii_lowercase().contains("host: example.test"));
            r.get_mut()
                .write_all(b"HTTP/1.1 200 OK\r\nContent-Length: 2\r\n\r\nok")
                .await?;
            let (mut echo, _) = origin.accept().await?;
            let mut bytes = [0; 3];
            echo.read_exact(&mut bytes).await?;
            echo.write_all(&bytes).await?;
            Ok::<_, anyhow::Error>(())
        });
        let mut client = BufReader::new(client_io);
        client
            .get_mut()
            .write_all(b"GET http://example.test/page HTTP/1.1\r\nHost: unused\r\n\r\n")
            .await?;
        assert!(headers(&mut client).await?.contains("200 OK"));
        let mut body = [0; 2];
        client.read_exact(&mut body).await?;
        assert_eq!(&body, b"ok");
        client
            .get_mut()
            .write_all(b"CONNECT example.test:443 HTTP/1.1\r\nHost: example.test:443\r\n\r\n")
            .await?;
        assert!(headers(&mut client).await?.contains("200 OK"));
        client.get_mut().write_all(b"TLS").await?;
        let mut echoed = [0; 3];
        client.read_exact(&mut echoed).await?;
        assert_eq!(&echoed, b"TLS");
        upstream.await??;
        Ok(())
    }
    #[tokio::test]
    async fn forward_proxy_blocks_loopback_and_rfc1918_in_all_proxy_modes() -> Result<()> {
        let tmp = tempdir()?;
        let upstream = TcpListener::bind("127.0.0.1:0").await?;
        let upstream_url = format!("http://{}", upstream.local_addr()?);
        let modes = [
            (ProxyMode::Direct, None),
            (ProxyMode::System, None),
            (ProxyMode::Custom, Some(upstream_url.as_str())),
        ];
        for (mode, custom_url) in modes {
            let proxy = Proxy::new(&mode, custom_url, tmp.path(), Default::default())?;
            let credential = base64::engine::general_purpose::STANDARD
                .encode(format!("marisa:{}", proxy.forward_password));
            let addr = serve(proxy, false).await?;
            for request in [
                "GET http://127.0.0.1:80/secret",
                "GET http://localhost:80/secret",
                "GET http://10.0.0.1:80/internal",
                "GET http://192.168.1.1:80/router",
                "CONNECT 127.0.0.1:443",
                "CONNECT 10.0.0.1:443",
                "CONNECT 192.168.1.1:443",
            ] {
                let mut socket = BufReader::new(TcpStream::connect(addr).await?);
                socket
                    .get_mut()
                    .write_all(
                        format!(
                            "{request} HTTP/1.1\r\nHost: blocked.test\r\nProxy-Authorization: Basic {credential}\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await?;
                let response = headers(&mut socket).await?.to_ascii_lowercase();
                assert!(
                    response.starts_with("http/1.1 502"),
                    "expected 502 for {request} in {mode:?}, got: {response}"
                );
            }
        }
        Ok(())
    }
}
